/**
 * Host-side Git pipeline for U16-C: per-Assignment read-only mirror, data-only bundle
 * import into a host-owned temporary repository, and atomic force-with-lease push.
 *
 * Host Git never runs with cwd, GIT_DIR or GIT_WORK_TREE inside the Worker-writable
 * Assignment directory and never reads its config, hooks or remotes. The Worker sends
 * bundle bytes and refspecs over the broker socket; the broker validates them and runs
 * gated Git against host-owned directories only.
 *
 * A thin bundle is complete only with its prerequisites, which the mirror must supply. A
 * Worker's shallow prepare clone knows just its boundary commit, and a broker that restarted may
 * still have an empty mirror, so a push whose prerequisites are missing refreshes the mirror
 * from the pinned remote inside the push operation itself. Whatever stays unreadable after that
 * is a parent nobody holds, and the push is refused.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { credentialHelper } from '../infra/environment.ts'
import { BundleRefusal, isGrantedPushRef, isValidBranchRef, MAX_BUNDLE_BYTES, MAX_BUNDLE_HEADER_BYTES, MAX_BUNDLE_OBJECTS, parseBundleHeader, readTrailingShallow, validateBundleRefs,
  type BundleHeader } from './bundle.ts'
import { CAPACITY } from './capacity.ts'
import { hostGhConfigDir, hostGitEnvironment, HOST_GIT_CONFIG_ARGS, HOST_PATH, type HostCredentials } from './environment.ts'
import { scopeUnitName as scopeName, type GateRunResult, type TerminationVerdict } from './gate.ts'
import type { AssignmentLayout } from './layout.ts'
import { randomToken, type GitPushLease, type GitPushRefspec } from './protocol.ts'
import { ensurePrivateDirectory, OperationRecords, removeVerified } from './records.ts'

/** The Git runner the pipeline needs; ScopeRunner implements it, tests may use a direct runner. */
export interface GitGate {
  runGit(input: import('./gate.ts').GateRunInput): Promise<GateRunResult>
  confirmTermination(result: Pick<GateRunResult, 'unit' | 'leaderPid' | 'leaderStarttime' | 'cgroupPath'>): Promise<TerminationVerdict>
  killScope(unit: string): Promise<void>
}

/** Runs the deployment's credential helper as Git does, with `input` on stdin, to learn whether it holds GitHub credentials. */
export type CredentialProbe = (cli: string, args: readonly string[], env: Record<string, string>, input: string,
  report?: (message: string) => void, scopePath?: string, tools?: ScopeTools) => Promise<{ code: number; stdout: string; stderr: string }>

/** Absolute paths of the `systemd-run` and `systemctl` the probe uses for its scope: the host's, unless a test names others. */
export interface ScopeTools { systemdRun: string; systemctl: string }

/** The deployment's systemd user tools. */
export const HOST_SCOPE_TOOLS: ScopeTools = { systemdRun: '/usr/bin/systemd-run', systemctl: '/usr/bin/systemctl' }

/**
 * The seam through which `SandboxGit` runs a host Git child and confirms its scope. Production passes `ScopeRunner`,
 * which starts the child in its own systemd scope; `directTestGate` runs the same calls without scopes, for tests on
 * hosts with no systemd user bus. `SandboxGit` always calls the gate it is given — there is no mode that runs Git
 * outside one.
 */
export interface SandboxGitExecution extends GitGate {
  /** Replaces the credential probe; tests only, since production passes `ScopeRunner` itself. */
  probe?: CredentialProbe
}

/** How long the credential probe may run, and how long its process group may take to exit after it is stopped. */
const PROBE_TIMEOUT_MS = 15_000
const PROBE_KILL_GRACE_MS = 5_000
/** The most the probe may write to either stream; anything more is discarded, never buffered. */
const PROBE_MAX_BYTES = 64 * 1024

/**
 * Runs the deployment's credential helper the way Git runs it, as `sh <cli> auth-args` with the host Git child's own
 * environment and Git's request on stdin. It is contained separately from the gated Git children: its own process group
 * (`detached`), so the timeout stops the helper and any descendant it started as one group; bounded input and output;
 * and a small grace period during which the group's exit is `wait`ed for. Only then is it reported, and a group that
 * outlives the grace period is killed again and reported as unresolved — never as an answered probe. On a target host it
 * runs inside a transient systemd scope (`scopePath`), so the OS reaps it; elsewhere the process-group containment below
 * is what bounds it.
 */
const credentialProbe: CredentialProbe = async (cli, args, env, input, report, scopePath, tools = HOST_SCOPE_TOOLS) => {
  // Every probe gets its own unit: concurrent failures in different Assignments must not share, and reset, one scope.
  const scope = scopePath ? probeScopeUnit(scopePath) : undefined
  // Inside a scope, the scope is the session and its leader: the helper runs in it rather than in a group of its own.
  const command = scope ? scopeCommand(scope, cli, args, tools) : { program: '/bin/sh', args: [cli, ...args] }
  // A tool that cannot be run is a probe that cannot be made: it is reported as no answer, never as a credential.
  const spawnFailed = (): void => report?.(`the credential probe could not start ${command.program}`)
  const child = spawn(command.program, command.args, { env, detached: !scope, stdio: ['pipe', 'pipe', 'pipe'] })
  // A session leader gets its own process group, so the helper and everything it starts share one id to reap.
  const group = child.pid ?? 0
  let stdout = ''
  let stderr = ''
  // Bound what is buffered; the helper only needs to print a credential or an error, not a stream.
  child.stdout.on('data', (chunk: Buffer) => { if (stdout.length < PROBE_MAX_BYTES) stdout += chunk.toString('utf8').slice(0, PROBE_MAX_BYTES - stdout.length) })
  child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < PROBE_MAX_BYTES) stderr += chunk.toString('utf8').slice(0, PROBE_MAX_BYTES - stderr.length) })
  // A helper that stops reading its stdin closes the pipe: that must not raise an unhandled stream error.
  child.stdin.on('error', () => undefined)
  child.stdin.end(input)
  let timedOut = false
  const stop = (): void => {
    // The whole container: the group, or the scope systemd owns.
    if (scope) { scopeStop(scope, tools.systemctl); return }
    try { process.kill(-group, 'SIGKILL') } catch { /* the group is already gone */ }
  }
  // The timeout stops the container at once: a helper that hangs would otherwise keep `systemd-run` (or the group
  // leader) alive, and the exit this waits for would never come.
  const timer = setTimeout(() => { timedOut = true; stop() }, PROBE_TIMEOUT_MS)
  // Only the helper itself is awaited: its streams stay open while any descendant it left holds them, so a leader
  // that exits while its child lives must still be reported, after the group is reaped.
  const exited = await new Promise<boolean>(resolve => {
    child.once('error', () => { spawnFailed(); resolve(false) })
    child.once('exit', () => { child.stdout.destroy(); child.stderr.destroy(); resolve(true) })
  }).finally(() => clearTimeout(timer))
  // Whatever Git's helper started, its containment must be gone before this reports; one that survives is no answer.
  const reaped = scope
    ? await waitForScopeGone(scope, PROBE_KILL_GRACE_MS, stop, tools)
    : await waitForGroupGone(group, PROBE_KILL_GRACE_MS, stop)
  if (timedOut || !reaped) report?.(`the credential probe ${cli} had to be stopped: ${timedOut ? `it ran longer than ${PROBE_TIMEOUT_MS} ms` : 'its process group did not exit'}`)
  if (!exited || timedOut || !reaped) return { code: 1, stdout: '', stderr: '' }
  return { code: child.exitCode ?? 1, stdout, stderr }
}

/** Stopping a transient scope: `systemctl --user reset-failed` after a `kill` is the deployment's existing pattern. */
export function scopeStop(scope: string, systemctl = HOST_SCOPE_TOOLS.systemctl): void {
  // Only a tool that cannot run is skipped: any other outcome (`kill` on a scope that already exited, or a failed unit)
  // is systemd's business and the following state read decides.
  try { runTool(systemctl, ['--user', 'kill', '--signal=SIGKILL', scope], { stdio: 'ignore' }) } catch { /* gone */ }
  try { runTool(systemctl, ['--user', 'reset-failed', scope], { stdio: 'ignore' }) } catch { /* not failed */ }
}

/**
 * The unit name of one credential probe: the deployment's scope name, `-probe`, and a token unique to this probe, so two
 * probes never share a unit that another one's `reset-failed` or `kill` would reach.
 */
export function probeScopeUnit(scopePath: string, token = randomToken(8)): string {
  return `${scopePath.slice(scopePath.lastIndexOf('/') + 1)}-probe-${token}`
}

/** The `systemd-run` command that starts `cli args` in the named transient user scope with no shell around it. */
export function scopeCommand(unit: string, cli: string, args: readonly string[], tools = HOST_SCOPE_TOOLS): { program: string; args: string[] } {
  return { program: tools.systemdRun, args: ['--user', '--scope', '--quiet', '--collect', '--unit', unit, '--', cli, ...args] }
}

/** Waits up to `graceMs` for a transient scope to disappear, stopping it while it waits; true once it is gone. */
export async function waitForScopeGone(scope: string, graceMs: number, stop: () => void, tools = HOST_SCOPE_TOOLS): Promise<boolean> {
  const read = (name: string): string => readScopeState(name, tools.systemctl)
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (!scopeActive(scope, read)) return true
    stop()
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return !scopeActive(scope, read)
}

/**
 * True while systemd still reports a scope, and on any failure to read that: a command that cannot run (a user-bus or
 * permission problem), or an empty answer, means "unknown", which is treated as still running so the bounded stop and
 * confirm loop continues and the probe ends unresolved rather than escaping with an unrelated error. `systemd-run
 * --scope` starts the unit as active, and systemd marks it inactive once its last process exits.
 */
/** True when a program can be run at all: present, and on a filesystem that allows execution. */
export function executable(program: string): boolean {
  try { execFileSync(program, ['--version'], { stdio: 'ignore' }) } catch (error) { return (error as { code?: string }).code !== 'EACCES' && (error as { code?: string }).code !== 'ENOENT' }
  return true
}

/** Runs a systemd tool: as given, or, when that is a script on a filesystem without execution, through `sh`. */
function runTool(tool: string, args: string[], options: { stdio: 'ignore' } | { encoding: 'utf8'; stdio: Array<'ignore' | 'pipe'> }): string {
  if (executable(tool)) return String(execFileSync(tool, args, options as never))
  return String(execFileSync('/bin/sh', [tool, ...args], options as never))
}

export function scopeActive(scope: string, run: (scope: string) => string = name => readScopeState(name)): boolean {
  let state: string
  try { state = run(scope).trim() } catch { return true }
  return state !== 'inactive' && state !== 'failed' && state !== ''
}

/** Reads a scope's `ActiveState` through `systemctl`; a non-zero exit is an error, never a state. */
export function readScopeState(scope: string, systemctl = HOST_SCOPE_TOOLS.systemctl): string {

  return runTool(systemctl, ['--user', 'show', '--property=ActiveState', '--value', scope],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
}

/** Waits up to `graceMs` for a process group to disappear, stopping it while it waits; true once it is gone. */
async function waitForGroupGone(group: number, graceMs: number, stop: () => void): Promise<boolean> {
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline) {
    if (!groupAlive(group)) return true
    stop()
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return !groupAlive(group)
}

/**
 * True while a member of the process group is still running. A signal-0 probe still succeeds for a member that has
 * exited but not yet been reaped (a child whose parent is gone is re-parented and stays a zombie until PID 1 reaps it),
 * so `/proc` decides. Only entries whose own process-group id is the target group count: an unrelated live process
 * shares neither the group nor its fate, and must not keep the probe waiting. A member whose state cannot be read is
 * treated as running, which keeps the probe fail-closed.
 */
function groupAlive(group: number): boolean {
  if (!group) return false
  try { process.kill(-group, 0) } catch (error) {
    return (error as { code?: string }).code === 'EPERM'
  }
  // That probe can only succeed while some member exists, only for a group the process may signal, and never for a
  // group of zombies alone; the scan below then ignores any entry that belongs to another group.
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid < group) continue
    const member = processGroupState(pid)
    if (member?.group !== group) continue
    if (member.state !== 'Z' && member.state !== 'X') return true
  }
  return false
}

/**
 * The state letter and process-group id of a process from `/proc/<pid>/stat`, or `undefined` when the entry is gone.
 * The second field, the command name, is parenthesized and may contain spaces and parentheses, so the fields after it
 * are read from the last `)`: state is field 3 and pgrp field 5, the first and third fields after the name.
 */
function processGroupState(pid: number): { state: string; group: number } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const afterName = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)
    return { state: afterName[0] ?? '', group: Number(afterName[2] ?? '') }
  } catch { return undefined }
}

/**
 * The test-only direct execution of a gate: a host Git child run by `spawnSync` under the environment it was given, with
 * no systemd scope around it, for hosts without a systemd user bus. Production never reaches it: `SandboxGit` always runs
 * the gate it is given — `ScopeRunner` in production — and only a test passing this runner as that gate and naming
 * `execution: 'direct'` runs Git without scopes.
 */
export const directTestGate: SandboxGitExecution = {
  runGit(input) {
    const result = spawnSync(input.gitPath, input.gitArgs, { cwd: input.cwd, env: input.env, encoding: 'utf8',
      maxBuffer: Math.max(1024 * 1024, input.maxStdoutBytes ?? 1024 * 1024), timeout: 600_000 })
    // A child killed by a signal reports no status; Git's own exit code is 128 for a fatal error.
    const code = result.status ?? 128
    const stdout = input.onStdout ? undefined : (result.stdout ?? '')
    if (input.onStdout && result.stdout) input.onStdout(result.stdout)
    return Promise.resolve({ code, stdout: stdout ?? '', stderr: result.stderr ?? '', unit: input.unit, leaderPid: result.pid ?? 0,
      leaderStarttime: '1', cgroupPath: '', stdoutAborted: false, stdoutBytes: result.stdout?.length ?? 0 })
  },
  confirmTermination() { return Promise.resolve({ state: 'terminated' }) },
  killScope() { return Promise.resolve() },
  probe: credentialProbe,
}

/** An object id no repository holds; it keeps a presence check reading its own input to the end. */
const PROBE_END_OBJECT = '0000000000000000000000000000000000000000'

/** Optional per-invocation settings of one gated Git child. */
interface GatedOptions {
  onStdout?: (chunk: string) => boolean | void
  maxStdoutBytes?: number
  /** Extra environment entries for this child only. */
  env?: Record<string, string>
  /** A broker-owned file fed to the child's stdin and made available as descriptor 7. */
  stdinFile?: string
}

export type SandboxGitErrorCode =
  | 'lease_mismatch' | 'lease_check_failed' | 'ref_not_granted' | 'bundle_ref_missing' | 'bundle_ref_not_granted'
  | 'bundle_invalid' | 'bundle_too_many_objects' | 'bundle_too_many_refs' | 'bundle_missing_prerequisite' | 'bundle_too_large'
  | 'mirror_too_large' | 'mirror_fetch_failed' | 'resource_budget_exhausted' | 'scope_limits_unverified' | 'resource_pressure'
  | 'scope_not_terminated' | 'record_unwritable' | 'cleanup_failed' | 'git_invalid' | 'remote_unavailable' | 'mirror_invalid'
  | 'host_credential_unresolved'

/** A refusal of the Git pipeline with a stable reason class. */
export class SandboxGitError extends Error {
  constructor(readonly code: SandboxGitErrorCode | string, message: string) {
    super(message)
    this.name = 'SandboxGitError'
  }
}

/** Per-Assignment Git authority: repository, refs and allowed push targets. */
export interface SandboxGitGrant {
  ticketId: string
  generation: number
  /** `owner/name` */
  repository: string
  /** Base branch whose tip is fetched but never pushed to. */
  baseBranch: string
  /** The Ticket's branch (e.g. `agent/<name>`); it may not exist on the remote yet. */
  headBranch?: string
  /** Optional `refs/pull/<n>/head` of a PR the Ticket started from. */
  pullRef?: string
  /** Explicit push refs in addition to the head branch. */
  allowedPushRefs?: readonly string[]
  /** Explicit fetch refs in addition to base/head/pull. */
  extraFetchRefs?: readonly string[]
}

const BRANCH_PREFIX = 'refs/heads/'
const PULL_REF = /^refs\/pull\/\d+\/head$/

/** All mirror/fetch refs for a grant (base, ticket head, PR head, extras). */
export function fetchRefsOf(grant: SandboxGitGrant): string[] {
  const refs = new Set<string>()
  if (grant.baseBranch) refs.add(`${BRANCH_PREFIX}${grant.baseBranch}`)
  if (grant.headBranch) refs.add(`${BRANCH_PREFIX}${grant.headBranch}`)
  if (grant.pullRef) refs.add(grant.pullRef)
  for (const ref of grant.extraFetchRefs ?? []) refs.add(ref)
  return [...refs].filter(ref => isValidBranchRef(ref) || PULL_REF.test(ref))
}

/** All push refs for a grant: the Ticket's head branch plus explicit extras; never the base branch. */
export function pushRefsOf(grant: SandboxGitGrant): string[] {
  const refs = new Set<string>()
  if (grant.headBranch) refs.add(`${BRANCH_PREFIX}${grant.headBranch}`)
  for (const ref of grant.allowedPushRefs ?? []) refs.add(ref)
  refs.delete(`${BRANCH_PREFIX}${grant.baseBranch}`)
  return [...refs].filter(isValidBranchRef)
}

/** Sum of regular-file sizes under `path`; 0 when the path does not exist. */
export function directoryBytes(path: string): number {
  let total = 0
  const visit = (dir: string): void => {
    let entries: import('node:fs').Dirent[]
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const child = join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) visit(child)
      else {
        try { total += statSync(child).size } catch { /* vanished */ }
      }
    }
  }
  visit(path)
  return total
}

/** Host Git subcommands that authenticate to a remote, where a missing credential is a host wiring failure. */
const REMOTE_COMMANDS: readonly string[] = ['push', 'fetch', 'pull', 'ls-remote']

export interface SandboxGitContext {
  layout: AssignmentLayout
  brokerFs: string
  grant: SandboxGitGrant
  /** Absolute path of the host Git binary. */
  gitPath: string
  /**
   * `scope` (the default) runs the gate's systemd scope machinery, as `ScopeRunner` provides it; `direct` is a test
   * opt-in that runs the gate as it is given, without scopes, on hosts with no systemd user bus. Neither mode runs Git
   * without a gate.
   */
  execution?: 'scope' | 'direct'
  gate: SandboxGitExecution
  capacity: import('./capacity.ts').SandboxCapacity
  records: OperationRecords
  instanceId: string
  brokerPid: number
  brokerStarttime: string
  /** Absolute path of the deployment's GitHub CLI. */
  githubCli: string
  /** The deployment's host GitHub CLI configuration; the credential helper resolves it, not the temp `HOME`. */
  host: HostCredentials
  /**
   * The transient-scope path the gate uses (`sandbox.socketRoot`), when the deployment runs `systemd` user scopes. The
   * credential probe then runs in a transient scope of its own so the OS reaps it; without it (tests, hosts without the
   * user bus) the probe's own process-group containment applies.
   */
  scopeRoot?: string
  /** Test hook: the `systemd-run`/`systemctl` the credential probe uses; production leaves it unset. */
  scopeTools?: ScopeTools
  /** Test hook: builds the environment for a Git child (never used in production). */
  environment?: (home: string) => Record<string, string>
  /** Called for non-fatal cleanup problems. */
  report?: (message: string) => void
  /** Called for every host Git argv and its result, for tests/audit. */
  onGit?: (info: { argv: string[]; result: GateRunResult }) => void
  /** Called at pipeline stage boundaries; AC-49 pauses here after the bundle import. */
  onStage?: (stage: 'imported', info: { opId: string }) => Promise<void> | void
  /** Test hook: delay between termination checks. */
  terminationDelayMs?: number
  /** Test hook: overrides the 200,000-object post-import reachable-object limit. */
  maxObjects?: number
  /** Test hook: overrides the 200,000-object pre-import pack-header limit. */
  maxPackObjects?: number
  /**
   * Test hook: leaves the layout directories' modes as found instead of requiring the broker's 0700. A fixture that
   * must let another user read the mirror through a bind mount sets them itself.
   */
  keepDirectoryModes?: boolean
  /** Test hook: overrides the 256 MiB mirror cap. */
  mirrorCapBytes?: number
  /** Test hook: overrides the pinned HTTPS remote URL. */
  remoteUrl?: string
}

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** The host-side Git pipeline of one Assignment. */
export class SandboxGit {
  private childCounter = 0
  private readonly runner: SandboxGitExecution
  /** The environment of the most recent host Git child of this operation, reused to question its credential helper. */
  private childEnvironment?: Record<string, string>

  constructor(private readonly ctx: SandboxGitContext) {
    // The gate always runs the child and confirms its termination; `execution: 'direct'` is a test opt-in that runs that
    // same gate without the systemd scope machinery, so no mode runs Git without a gate. `ScopeRunner` is the gate that
    // starts each child in its own systemd scope, so it stays the production default.
    const gate = ctx.gate
    this.runner = {
      // Binding to the gate object keeps its own `this` when the seam calls it.
      runGit: input => gate.runGit(input),
      confirmTermination: result => gate.confirmTermination(result),
      killScope: unit => gate.killScope(unit),
      probe: credentialProbe,
    }
  }

  private get layout(): AssignmentLayout { return this.ctx.layout }
  private get grant(): SandboxGitGrant { return this.ctx.grant }

  /** The Git grant this pipeline enforces (the broker's grant policy is derived from the same facts). */
  gitGrant(): SandboxGitGrant { return this.grant }

  /** The refs a fetch without explicit refs reads: exactly the grant's fetch scope. */
  fetchRefs(): string[] { return fetchRefsOf(this.grant) }

  /** Creates the layout directories (never the mirror itself, which only a fetch creates). */
  ensureLayout(): void {
    for (const path of [this.layout.socketDirectory, this.layout.gitDirectory, this.layout.work, this.layout.tmp,
      this.layout.control]) {
      if (!this.ctx.keepDirectoryModes) { ensurePrivateDirectory(path, 0o700); continue }
      if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 })
    }
  }

  /** The pinned HTTPS remote URL, built from the validated repository name only. */
  remoteUrl(): string {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(this.grant.repository))
      throw new SandboxGitError('git_invalid', `Invalid repository identifier: ${this.grant.repository}`)
    return this.ctx.remoteUrl ?? `https://github.com/${this.grant.repository}.git`
  }

  private mirrorPresent(): boolean {
    return existsSync(join(this.layout.mirror, 'HEAD')) && existsSync(join(this.layout.mirror, 'objects'))
  }

  /** True when the mirror directory exists and is a Git repository. */
  hasMirror(): boolean { return this.mirrorPresent() }

  /** Current mirror size in bytes (0 when absent). */
  mirrorBytes(): number { return existsSync(this.layout.mirror) ? directoryBytes(this.layout.mirror) : 0 }

  /**
   * True for a host Git command that authenticates to the remote. Its credential helper is a deployment setting, so
   * a failure to read credentials is a host wiring problem rather than a refusal of the Worker's request.
   */
  static remoteCommand(gitArgs: readonly string[]): boolean {
    // Skip global options and their values (`-c name=value`, `--git-dir <path>`): those values are not commands.
    const withValue = ['-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '-C']
    for (let index = 0; index < gitArgs.length; index++) {
      const arg = gitArgs[index]!
      if (withValue.includes(arg)) { index++; continue }
      if (arg.startsWith('-')) continue
      return REMOTE_COMMANDS.includes(arg)
    }
    return false
  }

  private configArgs(): string[] {
    return [...HOST_GIT_CONFIG_ARGS, '-c', `credential.https://github.com.helper=${credentialHelper(this.ctx.githubCli)}`]
  }

  /** The broker-owned temp home of an operation's Git children. */
  private homeOf(opId: string): string { return join(this.layout.tmp, opId, 'home') }

  /** Runs one host Git invocation through the gate under the operation's record and reservations. */
  private async gated(opId: string, gitArgs: string[], options: GatedOptions = {}): Promise<GateRunResult> {
    const home = this.homeOf(opId)
    ensurePrivateDirectory(home, 0o700)
    const env = this.ctx.environment
      ? this.ctx.environment(home)
      : hostGitEnvironment({ home, path: HOST_PATH, hostHome: this.ctx.host.hostHome,
        ...this.ctx.host.ghConfigDir ? { ghConfigDir: this.ctx.host.ghConfigDir } : {} })
    // The credential probe later questions the helper under exactly the environment this child ran with.
    this.childEnvironment = env
    const unit = scopeName(this.layout.assignmentId, this.grant.generation, `${opId}-${++this.childCounter}`)
    try {
      this.ctx.records.update(opId, { unit })
    } catch (error) {
      throw new SandboxGitError('record_unwritable', `Cannot record the Git scope ${unit}: ${String(error)}`)
    }
    this.ctx.capacity.reserveChild(opId)
    let gitStarted = false
    try {
      const result = await this.runner.runGit({
        unit, gitPath: this.ctx.gitPath, gitArgs: [...this.configArgs(), ...gitArgs], env,
        cwd: home,
        ...options.onStdout ? { onStdout: options.onStdout } : {},
        ...options.maxStdoutBytes ? { maxStdoutBytes: options.maxStdoutBytes } : {},
        ...options.env ? { env: { ...env, ...options.env } } : {},
        ...options.stdinFile ? { stdinFile: options.stdinFile } : {},
        // Persist the full termination identity (unit, leader pid/starttime, cgroup path) BEFORE
        // the gate is unlocked, so a crash after Git starts cannot leave a unit-only record.
        onVerified: (info) => {
          try {
            this.ctx.records.update(opId, { unit: info.unit, gatePid: info.leaderPid, gateStarttime: info.leaderStarttime,
              cgroupPath: info.cgroupPath })
          } catch (error) {
            throw new SandboxGitError('record_unwritable', `Cannot record the Git scope identity: ${String(error)}`)
          }
        },
        beforeUnlock: () => this.ctx.capacity.pressureOk(),
      })
      gitStarted = true
      this.ctx.onGit?.({ argv: gitArgs, result })
      await this.awaitTermination(result)
      // The scope is confirmed terminated; only now is the child's memory reservation released.
      this.ctx.capacity.releaseChild(opId)
      return result
    } catch (error) {
      // A refusal before unlock means Git never ran and the runner killed the gate scope.
      if (!gitStarted) this.ctx.capacity.releaseChild(opId)
      throw mapGitError(error)
    }
  }

  /**
   * Runs one host Git command that authenticates to the remote. Git reports a credential it could not read by asking
   * for a username, even when the helper's own exit status is what Git reports, so a run whose output says so is
   * reported as the credential failure it is — the host wiring problem this deployment owns, not a Git result.
   */
  private async remote(opId: string, gitArgs: string[], options: { onStdout?: (chunk: string) => boolean | void; maxStdoutBytes?: number } = {}): Promise<GateRunResult> {
    const result = await this.gated(opId, gitArgs, options)
    const output = `${result.stdout}\n${result.stderr}`
    if (!isHostCredentialFailure(output)) return result
    // The helper is questioned under the very environment Git ran in: a temp HOME, the configured GH_CONFIG_DIR.
    const refusal = await credentialRefusal(this.runner, this.ctx, this.homeOf(opId), this.childEnvironment)
    if (!refusal) return result
    // The temp directory of a fetch or push is removed by its caller, so nothing is left to release here.
    try {
      this.ctx.records.update(opId, { state: 'quarantined', detail: refusal.message })
    } catch { /* the caller removes the record with the operation */ }
    throw refusal
  }

  /** Waits for the whole scope to be confirmed empty; kills it and fails closed otherwise. */
  private async awaitTermination(result: Pick<GateRunResult, 'unit' | 'leaderPid' | 'leaderStarttime' | 'cgroupPath'>): Promise<void> {
    const pause = this.ctx.terminationDelayMs ?? 50
    for (let attempt = 0; attempt < 12; attempt++) {
      const verdict = await this.runner.confirmTermination(result)
      if (verdict.state === 'terminated') return
      if (attempt === 0 || attempt === 4) await this.runner.killScope(result.unit)
      await delay(pause * Math.min(attempt + 1, 5))
    }
    throw new SandboxGitError('scope_not_terminated', `The Git scope ${result.unit} could not be confirmed empty; reservation kept`)
  }

  /**
   * Starts a push operation: reserves disk and writes the durable operation record before the
   * incoming bundle is streamed. The caller then writes the bundle to `bundlePath` and calls
   * {@link push}, or {@link abortPush} on failure.
   */
  preparePush(opId: string): { tempDirectory: string; bundlePath: string } {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(opId)) throw new SandboxGitError('git_invalid', `Invalid operation id: ${opId}`)
    this.ensureLayout()
    this.ctx.capacity.reserveOperation(opId, this.layout.assignmentId)
    const tempDirectory = join(this.layout.tmp, opId)
    const bundlePath = join(tempDirectory, 'incoming.bundle')
    try {
      mkdirSync(tempDirectory, { mode: 0o700 })
      ensurePrivateDirectory(join(tempDirectory, 'home'), 0o700)
      const now = new Date().toISOString()
      this.ctx.records.create({
        version: 1, opId, kind: 'git.push', assignmentId: this.layout.assignmentId, ticketId: this.grant.ticketId,
        generation: this.grant.generation, instanceId: this.ctx.instanceId, brokerPid: this.ctx.brokerPid,
        brokerStarttime: this.ctx.brokerStarttime, tempDirectory, state: 'running', createdAt: now, updatedAt: now,
      })
      return { tempDirectory, bundlePath }
    } catch (error) {
      if (removeVerified(tempDirectory)) this.ctx.capacity.releaseOperation(opId)
      if (error instanceof SandboxGitError) throw error
      throw new SandboxGitError('record_unwritable', `Cannot prepare the Git push operation: ${String(error)}`)
    }
  }

  /** Drops a prepared push that never started a Git child. */
  abortPush(opId: string): void {
    const tempDirectory = join(this.layout.tmp, opId)
    if (removeVerified(tempDirectory)) {
      this.ctx.capacity.releaseOperation(opId)
      try { this.ctx.records.remove(opId) } catch (error) { this.ctx.report?.(`Could not remove operation record ${opId}: ${String(error)}`) }
      return
    }
    try {
      this.ctx.records.update(opId, { state: 'quarantined', detail: 'push aborted; temp directory could not be removed' })
    } catch (error) { this.ctx.report?.(`Could not quarantine operation ${opId}: ${String(error)}`) }
  }

  /**
   * Completes a prepared push: validates the bundle header against the grant, imports it into a
   * host-owned temp repo (using the mirror through alternates), counts new reachable objects,
   * checks the lease, and pushes atomically with `--force-with-lease=<ref>:<expected>`.
   */
  async push(opId: string, request: { refspecs: readonly GitPushRefspec[]; lease?: GitPushLease }): Promise<{ code: number; stdout: string; stderr: string }> {
    const record = this.ctx.records.get(opId)
    if (!record?.tempDirectory || record.kind !== 'git.push') throw new SandboxGitError('git_invalid', 'No prepared push operation')
    const tempDirectory = record.tempDirectory
    const bundlePath = join(tempDirectory, 'incoming.bundle')
    let result: { code: number; stdout: string; stderr: string } | undefined
    let failure: unknown
    try {
      result = await this.runPush(opId, tempDirectory, bundlePath, request)
    } catch (error) {
      failure = error
    }
    if (isScopeNotTerminated(failure)) {
      // An unconfirmed scope must never cause temp data to be deleted or the reservation to
      // be released: the process may still be running and holding those files. Quarantine and
      // block further admissions until an operator or the startup sweep resolves it.
      this.ctx.capacity.block(`scope termination was not confirmed for operation ${opId}`)
      try {
        this.ctx.records.update(opId, { state: 'quarantined', detail: (failure as Error).message })
      } catch (error) { this.ctx.report?.(`Could not quarantine operation ${opId}: ${String(error)}`) }
      throw failure
    }
    if (!removeVerified(tempDirectory)) {
      try {
        this.ctx.records.update(opId, { state: 'quarantined', detail: 'temp directory could not be removed after the push' })
      } catch (error) { this.ctx.report?.(`Could not quarantine operation ${opId}: ${String(error)}`) }
      throw new SandboxGitError('cleanup_failed', `Could not remove temp directory ${tempDirectory}; reservation kept`)
    }
    this.ctx.capacity.releaseOperation(opId)
    try { this.ctx.records.remove(opId) } catch (error) { this.ctx.report?.(`Could not remove operation record ${opId}: ${String(error)}`) }
    if (failure !== undefined) throw mapGitError(failure)
    return result!
  }

  private async runPush(opId: string, tempDirectory: string, bundlePath: string, request: { refspecs: readonly GitPushRefspec[]; lease?: GitPushLease }): Promise<{ code: number; stdout: string; stderr: string }> {
    if (request.refspecs.length === 0) throw new SandboxGitError('ref_not_granted', 'No refspecs were requested')
    const granted = pushRefsOf(this.grant)
    for (const refspec of request.refspecs) {
      if (!granted.includes(refspec.dst) || !isGrantedPushRef(refspec.dst, { allowedRefs: granted, baseRef: this.grant.baseBranch }))
        throw new SandboxGitError('ref_not_granted', `Pushing ${refspec.dst} is not granted to this Assignment`)
    }
    if (request.lease !== undefined) {
      if (!isValidBranchRef(request.lease.ref) || !granted.includes(request.lease.ref))
        throw new SandboxGitError('ref_not_granted', `The lease ref ${request.lease.ref} is not granted to this Assignment`)
      if (!request.refspecs.some(refspec => refspec.dst === request.lease!.ref))
        throw new SandboxGitError('lease_mismatch', `The lease ref ${request.lease.ref} is not one of the pushed refs`)
    }
    let header: BundleHeader
    try {
      header = this.parseReceivedBundle(bundlePath)
      validateBundleRefs(header, { allowedRefs: granted, baseRef: this.grant.baseBranch })
    } catch (error) {
      throw mapGitError(error)
    }
    const bundleRefs = new Set(header.refs.map(item => item.ref))
    for (const refspec of request.refspecs) {
      if (!bundleRefs.has(refspec.dst)) throw new SandboxGitError('bundle_ref_missing', `The bundle does not contain ${refspec.dst}`)
    }
    for (const ref of bundleRefs) {
      if (!request.refspecs.some(refspec => refspec.dst === ref)) throw new SandboxGitError('ref_not_granted', `The bundle names unrequested ref ${ref}`)
    }
    // A thin bundle is complete only with its prerequisites, which the mirror must supply: a shallow
    // prepare clone names its boundary commit, and a restarted broker may have no mirror at all. A
    // missing prerequisite therefore first refreshes the mirror from the pinned remote inside this very
    // operation; whatever remains unreadable afterwards is a parent nobody holds, and the push is refused.
    const refreshed = await this.refreshMirrorForPush(opId, tempDirectory, header.prerequisites)
    const mirrorTips = await this.mirrorTips(opId)
    const repoGit = join(tempDirectory, 'repo.git')
    const template = join(tempDirectory, 'template')
    ensurePrivateDirectory(template, 0o700)
    const init = await this.gated(opId, ['init', '--bare', `--template=${template}`, repoGit])
    if (init.code !== 0) throw new SandboxGitError('git_invalid', `git init failed: ${init.stderr.trim()}`)
    if (this.mirrorPresent()) writeFileSync(join(repoGit, 'objects', 'info', 'alternates'), `${join(this.layout.mirror, 'objects')}\n`, { mode: 0o600 })
    // The checkout's own shallow boundary travels with the bundle. Honouring it stops the import from
    // walking into parents the pack does not carry; validating it first stops a forged entry from cutting
    // ancestry short inside the host repository.
    await this.applyShallow(opId, repoGit, tempDirectory, header.shallow)
    const listed = await this.gated(opId, ['--git-dir', repoGit, 'bundle', 'list-heads', bundlePath])
    if (listed.code !== 0) throw new SandboxGitError('bundle_invalid', `git bundle list-heads failed: ${listed.stderr.trim()}`)
    const listedMap = new Map(listed.stdout.split('\n').filter(Boolean).map(line => {
      const [oid, ref] = line.split(' ')
      return [ref, oid] as const
    }))
    for (const ref of header.refs) {
      if (listedMap.get(ref.ref) !== ref.oid) throw new SandboxGitError('bundle_invalid', `The bundle refs changed between header and list-heads (${ref.ref})`)
    }
    const verified = await this.gated(opId, ['--git-dir', repoGit, 'bundle', 'verify', bundlePath])
    if (verified.code !== 0) {
      const text = `${verified.stdout}\n${verified.stderr}`
      const code = /lacks these prerequisite|requires this ref|prerequisite/i.test(text) ? 'bundle_missing_prerequisite' : 'bundle_invalid'
      throw new SandboxGitError(code, `The bundle was refused: ${text.trim()}`)
    }
    const mappings = header.refs.map(item => ({ source: item.ref, importRef: `refs/import/${item.ref.slice(BRANCH_PREFIX.length)}` }))
    const imported = await this.gated(opId, ['--git-dir', repoGit, 'fetch', '--no-tags', bundlePath, ...mappings.map(item => `+${item.source}:${item.importRef}`)])
    if (imported.code !== 0) {
      const text = imported.stderr.trim()
      if (isFileSizeLimitFailure(text))
        throw new SandboxGitError('bundle_too_large', `git fetch from the bundle hit the file size limit (EFBIG/SIGXFSZ): ${text}`)
      throw new SandboxGitError('bundle_invalid', `git fetch from the bundle failed: ${text}`)
    }
    try { rmSync(bundlePath, { force: true }) } catch { /* checked below */ }
    if (existsSync(bundlePath)) throw new SandboxGitError('cleanup_failed', 'Could not remove the incoming bundle')
    await this.ctx.onStage?.('imported', { opId })
    await this.countNewObjects(opId, repoGit, header.refs.map(item => item.oid), mirrorTips)
    if (request.lease !== undefined) await this.checkLease(opId, request.lease)
    const pushArgs = ['--git-dir', repoGit, 'push', '--no-verify']
    if (request.lease !== undefined) pushArgs.push(`--force-with-lease=${request.lease.ref}:${request.lease.expected}`)
    pushArgs.push(this.remoteUrl(), ...mappings.map(item => `${item.importRef}:${item.source}`))
    const pushed = await this.remote(opId, pushArgs, { maxStdoutBytes: 1024 * 1024 })
    // A refresh is part of this push's own operation; noting it keeps the Worker's output explanatory.
    const note = refreshed.length > 0
      ? `dsh-broker: refreshed the Assignment mirror first (the bundle needed prerequisites the mirror lacked): ${refreshed.join(' ')}\n` : ''
    return {
      code: pushed.code,
      stdout: scrubHostPaths(pushed.stdout, [this.layout.root, this.ctx.brokerFs]),
      stderr: note + scrubHostPaths(pushed.stderr, [this.layout.root, this.ctx.brokerFs]),
    }
  }

  /**
   * Parses the bundle header of a received bundle file, and the shallow boundary that follows its pack
   * when the whole bundle fits in one bounded read.
   */
  parseReceivedBundle(bundlePath: string): BundleHeader {
    const size = statSync(bundlePath).size
    if (size > MAX_BUNDLE_BYTES) throw new SandboxGitError('bundle_too_large', `The bundle is ${size} bytes, above the ${MAX_BUNDLE_BYTES} byte limit`)
    const limit = Math.min(size, MAX_BUNDLE_HEADER_BYTES)
    const buffer = Buffer.alloc(limit)
    const fd = openSync(bundlePath, 'r')
    try {
      const read = readSync(fd, buffer, 0, limit, 0)
      const header = parseBundleHeader(buffer.subarray(0, read), { maxObjects: this.ctx.maxPackObjects ?? MAX_BUNDLE_OBJECTS })
      // The boundary list is the bundle's trailing bytes, so it is read from the end of the file rather than
      // from the header window: a bundle larger than that window still carries one, and a shallow clone's
      // push must have it validated and honoured however large its pack is.
      return { ...header, shallow: readTrailingShallow(fd, size) }
    } finally {
      closeSync(fd)
    }
  }

  /** Resolves the OIDs of every ref currently in the host-owned mirror (the exclusion set). */
  async mirrorTips(opId: string): Promise<string[]> {
    if (!this.mirrorPresent()) return []
    const listed = await this.gated(opId, ['--git-dir', this.layout.mirror, 'show-ref'])
    if (listed.code === 1 && listed.stdout.trim() === '') return []
    if (listed.code !== 0) throw new SandboxGitError('mirror_invalid', `Cannot read the mirror refs: ${listed.stderr.trim()}`)
    const tips: string[] = []
    for (const line of listed.stdout.split('\n')) {
      const oid = line.split(' ')[0]
      if (!oid) continue
      if (!/^[0-9a-f]{40}$/.test(oid)) throw new SandboxGitError('mirror_invalid', 'The mirror lists a malformed ref')
      tips.push(oid)
    }
    return [...new Set(tips)]
  }

  /**
   * Counts new reachable objects (commits, trees, blobs) explicitly with
   * `rev-list --objects --no-object-names <tips> --not <mirror tips>` and aborts the scope as soon
   * as the count exceeds the limit. It never relies on `--count`.
   */
  private async countNewObjects(opId: string, repoGit: string, importedTips: string[], mirrorTips: string[]): Promise<void> {
    const maxObjects = this.ctx.maxObjects ?? MAX_BUNDLE_OBJECTS
    const args = ['--git-dir', repoGit, 'rev-list', '--objects', '--no-object-names']
    for (const tip of importedTips) args.push(tip)
    if (mirrorTips.length > 0) {
      args.push('--not')
      for (const tip of mirrorTips) args.push(tip)
    }
    let count = 0
    let pending = ''
    let exceeded = false
    const onStdout = (chunk: string): boolean | void => {
      pending += chunk
      for (;;) {
        const newline = pending.indexOf('\n')
        if (newline === -1) break
        pending = pending.slice(newline + 1)
        count++
        if (count > maxObjects) {
          exceeded = true
          return false
        }
      }
      return true
    }
    const counted = await this.gated(opId, args, { onStdout, maxStdoutBytes: 16 * 1024 * 1024 })
    if (exceeded || counted.stdoutAborted)
      throw new SandboxGitError('bundle_too_many_objects', `The bundle adds more than ${maxObjects} reachable objects`)
    if (counted.code !== 0) throw new SandboxGitError('bundle_invalid', `Object counting failed: ${counted.stderr.trim()}`)
    if (pending.trim().length > 0) count++
    if (count > maxObjects) throw new SandboxGitError('bundle_too_many_objects', `The bundle adds more than ${maxObjects} reachable objects`)
  }

  /** Checks the expected remote OID for `--force-with-lease`; the final push repeats it atomically. */
  private async checkLease(opId: string, lease: GitPushLease): Promise<void> {
    const listed = await this.remote(opId, ['ls-remote', '--refs', this.remoteUrl(), lease.ref])
    if (listed.code !== 0) throw new SandboxGitError('lease_check_failed', `Cannot read the remote ref ${lease.ref}: ${listed.stderr.trim()}`)
    const line = listed.stdout.split('\n').find(entry => entry.endsWith(`\t${lease.ref}`))
    const remoteOid = line?.split('\t')[0] ?? ''
    if (lease.expected === '') {
      if (remoteOid !== '') throw new SandboxGitError('lease_mismatch', `The remote ref ${lease.ref} exists (${remoteOid}); the lease expects it to be absent`)
      return
    }
    if (remoteOid === '') throw new SandboxGitError('lease_mismatch', `The remote ref ${lease.ref} does not exist; the lease expects ${lease.expected}`)
    if (remoteOid !== lease.expected) throw new SandboxGitError('lease_mismatch', `The remote ref ${lease.ref} is ${remoteOid}, not the expected ${lease.expected}`)
  }

  /**
   * Refreshes the per-Assignment mirror from the pinned remote for granted refs only.
   *
   * `mount` keeps the directory the container mounts at the mirror destination (`<gitDirectory>`), which only
   * the swap step of a fetch ever creates: the sandbox workspace preparation (#304) fetches into a mirror the
   * container will read before the container exists, so it asks for that directory to exist with the mirror.
   * The Worker's own `git fetch` never passes it.
   */
  async fetch(requestedRefs?: readonly string[], options: { mount?: boolean } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    this.ensureLayout()
    if (options.mount && !existsSync(this.layout.gitDirectory)) mkdirSync(this.layout.gitDirectory, { mode: 0o700 })
    const opId = `fetch-${randomToken(8)}`
    this.ctx.capacity.reserveOperation(opId, this.layout.assignmentId)
    const tempDirectory = join(this.layout.tmp, opId)
    // Staging and the previous mirror live inside the operation directory, so a quarantine keeps all
    // of the operation's data together and the startup sweep can find it.
    const staging = join(tempDirectory, 'staging.git')
    const backup = join(tempDirectory, 'old.git')
    let failure: unknown
    let result: { code: number; stdout: string; stderr: string } | undefined
    try {
      mkdirSync(tempDirectory, { mode: 0o700 })
      ensurePrivateDirectory(join(tempDirectory, 'home'), 0o700)
      this.writeFetchRecord(opId, tempDirectory)
      const granted = fetchRefsOf(this.grant)
      const refs = requestedRefs && requestedRefs.length > 0 ? [...requestedRefs] : granted
      for (const ref of refs) {
        if (!granted.includes(ref)) throw new SandboxGitError('ref_not_granted', `Fetching ${ref} is not granted to this Assignment`)
      }
      const template = join(tempDirectory, 'template')
      ensurePrivateDirectory(template, 0o700)
      const init = await this.gated(opId, ['init', '--bare', `--template=${template}`, staging])
      if (init.code !== 0) throw new SandboxGitError('mirror_fetch_failed', `git init failed: ${init.stderr.trim()}`)
      // One ls-remote and one fetch for all granted refs instead of 2*N roundtrips.
      const fetched = await this.remoteRefs(opId, refs)
      if (fetched.length > 0) {
        const fetchedRef = await this.remote(opId, ['--git-dir', staging, 'fetch', '--no-tags', this.remoteUrl(), ...fetched.map(ref => `+${ref}:${ref}`)])
        if (fetchedRef.code !== 0) {
          const text = fetchedRef.stderr.trim()
          if (isFileSizeLimitFailure(text))
            throw new SandboxGitError('mirror_too_large', `mirror fetch hit the file size limit (EFBIG/SIGXFSZ): ${text}`)
          throw new SandboxGitError('mirror_fetch_failed', `fetch failed: ${text}`)
        }
      }
      const size = directoryBytes(staging)
      const mirrorCap = this.ctx.mirrorCapBytes ?? CAPACITY.mirrorCapBytes
      if (size > mirrorCap)
        throw new SandboxGitError('mirror_too_large', `The refreshed mirror is ${size} bytes, above the ${mirrorCap} byte cap`)
      // Swap the staging mirror into place; the container only ever sees the parent mount.
      // The marker lets startup recovery tell a crash between the two renames (staging is complete
      // and must be restored) from a fetch that failed before the swap (staging may be partial).
      // It is fsynced (file and directory) before the renames so a power loss cannot reorder it.
      await this.swapMirror({ opId, tempDirectory, staging, backup })
      result = { code: 0, stdout: fetched.length ? `fetch: ${fetched.join(' ')}` : 'fetch: no granted ref exists yet', stderr: '' }
    } catch (error) {
      failure = error
    }
    if (isScopeNotTerminated(failure)) {
      // Keep the staging/backup directories, the operation record and the disk reservation.
      this.ctx.capacity.block(`scope termination was not confirmed for operation ${opId}`)
      try {
        this.ctx.records.update(opId, { state: 'quarantined', detail: (failure as Error).message })
      } catch (error) { this.ctx.report?.(`Could not quarantine operation ${opId}: ${String(error)}`) }
      throw failure
    }
    if (!removeVerified(tempDirectory)) {
      try { this.ctx.records.update(opId, { state: 'quarantined', detail: 'fetch temp directory could not be removed' }) } catch { /* reported below */ }
      throw new SandboxGitError('cleanup_failed', `Could not remove fetch temp directory ${tempDirectory}; reservation kept`)
    }
    this.ctx.capacity.releaseOperation(opId)
    try { this.ctx.records.remove(opId) } catch (error) { this.ctx.report?.(`Could not remove operation record ${opId}: ${String(error)}`) }
    if (failure !== undefined) throw mapGitError(failure)
    return result!
  }

  /**
   * Answers which of `objects` the host cannot read: through `searchPath` (object directories) or,
   * when given, from the bundle's own pack.
   *
   * The question runs in a throw-away repository whose SHA-1 object directory is empty and whose only
   * alternates are `searchPath`, and `git cat-file` prints a request only after reading it, so exactly the
   * objects nobody holds stay unprinted. All requests go in at once on a host-owned file; the answers
   * either arrive or the check fails closed. Nothing is written.
   */
  private async unreadable(opId: string, tempDirectory: string, objects: readonly string[], searchPath: readonly string[]): Promise<string[]> {
    const wanted = [...new Set(objects)]
    if (wanted.length === 0) return []
    const probe = await this.bareRepository(opId, tempDirectory, 'readable')
    try {
      // The requests are a broker-owned file: the wanted objects, then one throw-away id no repository
      // holds, which is what tells `cat-file` where its input ends. `cat-file` only reads object names
      // from its input, never a pack, so what a bundle carries is decided by the import alone.
      const query = join(tempDirectory, `readable-query-${randomToken(6)}.txt`)
      writeFileSync(query, `${wanted.join('\n')}\n${PROBE_END_OBJECT}\n`)
      const pending = new Set(wanted)
      const read = await this.gated(opId, ['--git-dir', probe, 'cat-file', '--batch-check'], {
        env: { GIT_OBJECT_DIRECTORY: join(probe, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: searchPath.join('\n') },
        stdinFile: query, onStdout: (chunk) => { for (const line of chunk.split('\n')) pending.delete(line.split(' ')[0] ?? '') },
        maxStdoutBytes: 16 * 1024 * 1024,
      })
      if (read.stdoutAborted) throw new SandboxGitError('resource_budget_exhausted', 'The object check was stopped by the resource budget')
      if (read.code !== 0) throw new SandboxGitError('git_invalid', `The object check failed: ${read.stderr.trim() || `exit ${read.code}`}`)
      return [...pending]
    } finally {
      rmSync(probe, { recursive: true, force: true })
    }
  }

  /**
   * Copies the checkout's shallow boundary into a host temporary repository after proving every listed
   * commit is readable there. Without the boundary, Git follows a boundary commit into parents the pack
   * does not carry; with an unverified one, a forged entry could cut ancestry short inside the broker.
   */
  private async applyShallow(opId: string, repoGit: string, tempDirectory: string, boundary: string): Promise<void> {
    if (boundary === '') return
    const lines = boundary.split('\n').filter(line => line.length > 0)
    for (const line of lines) {
      if (!/^[0-9a-f]{40}$/.test(line)) throw new SandboxGitError('bundle_invalid', 'The bundle records a malformed shallow boundary')
    }
    const unreadable = await this.unreadable(opId, tempDirectory, lines, [repoGit, this.layout.mirror])
    if (unreadable.length > 0)
      throw new SandboxGitError('bundle_invalid', `The bundle records shallow boundaries the broker cannot read: ${unreadable.join(', ')}`)
    writeFileSync(join(repoGit, 'shallow'), `${lines.join('\n')}\n`, { mode: 0o600 })
  }

  /**
   * Refreshes the mirror for a push whose bundle names prerequisites the mirror cannot supply, and returns
   * the refs it fetched (empty when nothing had to be done).
   *
   * A shallow prepare clone names its boundary commit, and a broker that restarted may have no mirror yet,
   * so the refresh runs inside the push operation: the push already holds the admission and the record, and
   * the refresh uses its temp directory and reservation instead of a second operation of its own. The new
   * mirror is a private copy of the previous one with the remote's granted refs fetched at full history, so
   * it keeps every ref the mirror served, including one the remote does not serve yet (the Ticket's branch
   * before its first push), and adds the history the bundle needs. It must hold the bundle's prerequisites
   * before it is allowed to replace the old mirror, and the old mirror stays inside the operation directory
   * for the rest of the push, where the import reads it through alternates.
   */
  private async refreshMirrorForPush(opId: string, tempDirectory: string, prerequisites: readonly string[]): Promise<string[]> {
    const before = await this.unreadable(opId, tempDirectory, prerequisites, [this.layout.mirror])
    if (before.length === 0) return []
    const granted = fetchRefsOf(this.grant)
    const served = this.mirrorPresent() ? (await this.mirrorRefs(opId)).filter(entry => granted.includes(entry.ref)) : []
    const refs = await this.remoteRefs(opId, granted)
    // A private copy of everything the mirror holds when it holds anything. The copy cannot change under
    // the refresh, and its objects stay reachable however the mirror mount changes meanwhile. Nothing is
    // hard-linked: a local clone that leaves out the mirror's last branch still needs it as proxy alternate.
    const staging = served.length > 0
      ? join(tempDirectory, `refresh-${randomToken(6)}.git`)
      : await this.bareRepository(opId, tempDirectory, 'refresh')
    if (served.length > 0) {
      const copied = await this.gated(opId, ['clone', '--bare', '--local', '--no-hardlinks', '--quiet', this.layout.mirror, staging])
      if (copied.code !== 0) throw new SandboxGitError('mirror_fetch_failed', `Cannot copy the current mirror: ${copied.stderr.trim()}`)
    }
    if (refs.length > 0) {
      const fetched = await this.remote(opId, ['--git-dir', staging, 'fetch', '--no-tags', this.remoteUrl(), ...refs.map(ref => `+${ref}:${ref}`)])
      if (fetched.code !== 0) {
        const text = fetched.stderr.trim()
        if (isFileSizeLimitFailure(text))
          throw new SandboxGitError('mirror_too_large', `mirror fetch hit the file size limit (EFBIG/SIGXFSZ): ${text}`)
        throw new SandboxGitError('mirror_fetch_failed', `fetch failed: ${text}`)
      }
    }
    const size = directoryBytes(staging)
    const mirrorCap = this.ctx.mirrorCapBytes ?? CAPACITY.mirrorCapBytes
    if (size > mirrorCap)
      throw new SandboxGitError('mirror_too_large', `The refreshed mirror is ${size} bytes, above the ${mirrorCap} byte cap`)
    const unreadableBefore = await this.unreadable(opId, tempDirectory, prerequisites, [staging])
    if (unreadableBefore.length > 0)
      throw new SandboxGitError('bundle_missing_prerequisite',
        `The bundle needs ${unreadableBefore.join(', ')}, which neither the mirror nor the pinned remote holds`)
    await this.swapMirror({ opId, tempDirectory, staging, backup: join(tempDirectory, `refresh-${randomToken(6)}.old`) })
    return refs
  }

  /** Writes a `git.fetch` operation record, refusing the operation when it cannot be persisted. */
  private writeFetchRecord(opId: string, tempDirectory: string): void {
    const now = new Date().toISOString()
    try {
      this.ctx.records.create({
        version: 1, opId, kind: 'git.fetch', assignmentId: this.layout.assignmentId, ticketId: this.grant.ticketId,
        generation: this.grant.generation, instanceId: this.ctx.instanceId, brokerPid: this.ctx.brokerPid,
        brokerStarttime: this.ctx.brokerStarttime, tempDirectory, state: 'running', createdAt: now, updatedAt: now,
      })
    } catch (error) {
      throw new SandboxGitError('record_unwritable', `Cannot record the Git fetch operation: ${String(error)}`)
    }
  }

  /** A bare repository for a throw-away query, created with the operation's template and no refs. */
  private async bareRepository(opId: string, tempDirectory: string, name: string): Promise<string> {
    const repository = join(tempDirectory, `${name}-${randomToken(6)}.git`)
    const init = await this.gated(opId, ['init', '--bare', `--template=${join(tempDirectory, 'template')}`, repository])
    if (init.code !== 0) throw new SandboxGitError('git_invalid', `git init failed: ${init.stderr.trim()}`)
    return repository
  }

  /** The refs the pinned remote serves among `refs`, in one bounded `ls-remote`. */
  private async remoteRefs(opId: string, refs: readonly string[]): Promise<string[]> {
    if (refs.length === 0) return []
    const listed = await this.remote(opId, ['ls-remote', '--refs', this.remoteUrl(), ...refs])
    if (listed.code !== 0) throw new SandboxGitError('mirror_fetch_failed', `ls-remote failed: ${listed.stderr.trim()}`)
    const present = new Set(listed.stdout.split('\n').map(line => line.split('\t')[1]).filter((ref): ref is string => ref !== undefined))
    return refs.filter(ref => present.has(ref))
  }

  /** The refs the current mirror serves, as name and object id. */
  private async mirrorRefs(opId: string): Promise<{ ref: string; oid: string }[]> {
    if (!this.mirrorPresent()) return []
    const listed = await this.gated(opId, ['--git-dir', this.layout.mirror, 'show-ref'])
    if (listed.code !== 0) throw new SandboxGitError('mirror_invalid', `Cannot read the mirror refs: ${listed.stderr.trim()}`)
    const refs: { ref: string; oid: string }[] = []
    for (const line of listed.stdout.split('\n')) {
      const [oid = '', ref = ''] = line.split(' ')
      if (ref.startsWith('refs/') && /^[0-9a-f]{40}$/.test(oid)) refs.push({ ref, oid })
    }
    return refs
  }

  /**
   * Swaps a complete staging mirror into place. The container only ever sees the parent mount, and the
   * marker lets startup recovery tell a crash between the two renames (staging is complete and must be
   * restored) from a fetch that failed before the swap (staging may be partial). It is fsynced (file and
   * directory) before the renames so a power loss cannot reorder it.
   */
  private async swapMirror(input: { opId: string; tempDirectory: string; staging: string; backup: string }): Promise<void> {
    const { opId, tempDirectory, staging, backup } = input
    const swapFd = openSync(join(tempDirectory, 'swap'), 'wx', 0o600)
    try {
      writeSync(swapFd, `${new Date().toISOString()}\n`)
      fsyncSync(swapFd)
    } finally { closeSync(swapFd) }
    try {
      const directoryFd = openSync(tempDirectory, 'r')
      try { fsyncSync(directoryFd) } finally { closeSync(directoryFd) }
    } catch { /* directory fsync is best effort on filesystems that do not support it */ }
    if (existsSync(this.layout.mirror)) renameSync(this.layout.mirror, backup)
    try {
      renameSync(staging, this.layout.mirror)
    } catch (error) {
      if (existsSync(backup) && !existsSync(this.layout.mirror)) renameSync(backup, this.layout.mirror)
      throw error
    }
    rmSync(backup, { recursive: true, force: true })
    void opId
  }
}

/**
 * True when Git was stopped by the OS per-process file size limit (`RLIMIT_FSIZE`): the kernel sends
 * SIGXFSZ, index-pack dies of signal 25 (or Git reports EFBIG / "File too large").
 */
export function isFileSizeLimitFailure(text: string): boolean {
  return /File too large|EFBIG|SIGXFSZ|died of signal 25\b/i.test(text)
}

/** True when the failure is an unconfirmed Git scope termination (must keep data and reservations). */
export function isScopeNotTerminated(error: unknown): boolean {
  return (error instanceof SandboxGitError ? error.code : (error as { code?: unknown } | null)?.code) === 'scope_not_terminated'
}

/**
 * The probe asks the configured GitHub CLI for the credential of this host, the way Git asks it: on stdin. It runs
 * with the host Git child's own environment, so it reads exactly the configuration Git read.
 */
const CREDENTIAL_PROBE_ARGS: readonly string[] = ['auth', 'git-credential', 'get']
const CREDENTIAL_PROBE_INPUT = 'protocol=https\nhost=github.com\n\n'
const CREDENTIAL_OK = /^(?:username|password)=/m

/**
 * Matches the host Git failures that mean the deployment's GitHub credential could not be read: Git asking for a
 * username, or its helper exiting without an answer. A broker refusal never produces this output, because it is
 * decided before host Git starts.
 */
export function isHostCredentialFailure(text: string): boolean {
  return /could not read (Username|Password)|unable to read askpass response|terminal prompts disabled/i.test(text)
}

/**
 * The refusal for a host Git command that failed for want of a GitHub credential: `host_credential_unresolved` when the
 * configured helper confirms it holds none, and `undefined` when the output is a plain Git result. The message names
 * the helper, the config directory it read and its own report, so the failure cannot be read as a broker refusal.
 */
async function credentialRefusal(runner: SandboxGitExecution, ctx: SandboxGitContext, home: string,
  childEnvironment?: Record<string, string>): Promise<SandboxGitError | undefined> {
  // A helper's own exit status can hide Git's remark about the username it could not read, so this does not trust
  // `auth status` — which reports only what Git already authenticated with. It asks the helper the way Git asks it,
  // for the host a push targets: a helper that returns no credential is this deployment's wiring failure.
  const base = childEnvironment ?? hostGitEnvironment({ home, path: HOST_PATH, hostHome: ctx.host.hostHome,
    ...ctx.host.ghConfigDir ? { ghConfigDir: ctx.host.ghConfigDir } : {} })
  const env = { ...base, PATH: base.PATH || HOST_PATH }
  // The scope path is the deployment's transient-scope location: present, the probe runs in a scope systemd reaps.
  const answered = await runner.probe!(ctx.githubCli, CREDENTIAL_PROBE_ARGS, env, CREDENTIAL_PROBE_INPUT, ctx.report, ctx.scopeRoot, ctx.scopeTools)
  // A helper that returned a credential leaves the failure to Git to report as it is.
  if (answered.code === 0 && CREDENTIAL_OK.test(answered.stdout)) return undefined
  const report = answered.stderr.trim() || answered.stdout.trim() || 'it returned no credential and no message'
  return new SandboxGitError('host_credential_unresolved',
    `The host Git could not read a GitHub credential, and the configured credential helper ${ctx.githubCli} returned none for github.com, so this is host credential wiring and not a broker refusal. It read ${hostGhConfigDir(ctx.host) ?? 'the default config directory'}; its report: ${report}`)
}

/** Maps low-level refusals to the stable broker error codes. */
export function mapGitError(error: unknown): SandboxGitError {
  // Already classified, including the host credential refusals, which must never be reduced to `git_invalid`.
  if (error instanceof SandboxGitError) return error
  if (error instanceof BundleRefusal) return new SandboxGitError(error.code, error.message)
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code: unknown }).code)
    if (code === 'resource_budget_exhausted' || code.startsWith('scope_') || code === 'resource_pressure' || code === 'bundle_too_large')
      return new SandboxGitError(code, error instanceof Error ? error.message : String(error))
  }
  return new SandboxGitError('git_invalid', error instanceof Error ? error.message : String(error))
}

/** Replaces host-only broker paths in text returned to the Worker. */
export function scrubHostPaths(text: string, paths: readonly string[]): string {
  let result = text
  for (const path of paths) if (path) result = result.split(path).join('<broker>')
  return result
}

/** Disk reservation still needed for mirrors of the given Assignments. */
export function mirrorFutureReserve(mirrors: readonly { bytes: number }[]): number {
  let total = 0
  for (const mirror of mirrors) total += Math.max(0, CAPACITY.mirrorCapBytes - mirror.bytes)
  return total
}
