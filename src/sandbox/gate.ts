/**
 * Resource-limited host Git execution for the U16-C broker.
 *
 * Every host Git process runs inside a systemd user scope with verified cgroup-v2
 * limits. A tiny host-only gate binary starts inside the scope, sets RLIMIT_FSIZE and
 * reports its pid and cgroup path; the broker verifies the cgroup files and the
 * process's limits, then unlocks the gate, which alone execs Git. A scope that cannot
 * be verified never executes Git.
 *
 * Termination before releasing a reservation is conjunctive: the leader must be gone,
 * the whole scope cgroup subtree must be empty (or absent while leader and unit are
 * gone), the unit must not be active, and temp files must be removed.
 */
import { spawn as spawnChild } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import net from 'node:net'
import { join } from 'node:path'
import type { Readable } from 'node:stream'

export interface CommandResult { code: number; stdout: string; stderr: string }

/** Fixed host Git resource limits (specification revision 13). */
export const GATE_LIMITS = {
  memoryBytes: 1024 * 1024 * 1024,
  memorySwapBytes: 0,
  cpuQuotaPercent: 200,
  tasksMax: 64,
  fileSizeBytes: 256 * 1024 * 1024,
  timeoutSeconds: 120,
  readyTimeoutMs: 10_000,
  outputBytes: 1024 * 1024,
} as const

/** Expected cgroup-v2 values written by systemd for a scope. */
export interface ScopeLimits {
  memoryBytes: number
  memorySwapBytes: number
  cpuQuotaPercent: number
  tasksMax: number
  fileSizeBytes: number
}

export const DEFAULT_SCOPE_LIMITS: ScopeLimits = {
  memoryBytes: GATE_LIMITS.memoryBytes,
  memorySwapBytes: GATE_LIMITS.memorySwapBytes,
  cpuQuotaPercent: GATE_LIMITS.cpuQuotaPercent,
  tasksMax: GATE_LIMITS.tasksMax,
  fileSizeBytes: GATE_LIMITS.fileSizeBytes,
}

/** A refused gated execution, with a stable reason code for the audit. */
export class GateRefusalError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'GateRefusalError'
  }
}

/** Low-level child process handle used by the scope runner (injectable for tests). */
export interface GateChild {
  stdout: Readable
  stderr: Readable
  done: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  terminate(): void
}
export type GateSpawner = (argv: string[], options: { env: Record<string, string>; cwd: string; stdinPath?: string }) => GateChild

/** Spawns a host command for a scope (default: node:child_process). */
export const spawnGateChild: GateSpawner = (argv, options) => {
  // A broker-owned file, opened read-only, is the child's stdin and its descriptor 7, which Git reads as
  // its repository; no Worker path or Worker bytes ever reach this channel.
  const stdin: 'ignore' | number = options.stdinPath === undefined ? 'ignore' : openSync(options.stdinPath, 'r')
  let child: ReturnType<typeof spawnChild>
  try {
    child = spawnChild(argv[0]!, argv.slice(1), { env: options.env, cwd: options.cwd,
      stdio: [stdin, 'pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', stdin] })
  } finally {
    if (typeof stdin === 'number') closeSync(stdin)
  }
  const { stdout, stderr } = child
  if (!stdout || !stderr) throw new Error('a gated child needs piped output')
  let settled = false
  let grace: NodeJS.Timeout | undefined
  let resolveDone!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => { resolveDone = resolve })
  const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (settled) return
    settled = true
    clearTimeout(grace)
    stdout.destroy()
    stderr.destroy()
    resolveDone({ code, signal })
  }
  child.on('exit', (code, signal) => {
    // Give the pipes a brief moment to drain output, then stop waiting for descendants that inherited them.
    grace = setTimeout(() => finish(code, signal), 100)
    grace.unref?.()
  })
  child.on('close', (code, signal) => { clearTimeout(grace); finish(code, signal) })
  child.on('error', () => { clearTimeout(grace); finish(null, null) })
  return {
    stdout,
    stderr,
    done,
    terminate: () => { try { child.kill('SIGKILL') } catch { /* already gone */ } },
  }
}

/** The systemd unit name of one gated Git invocation. */
export function scopeUnitName(assignmentId: string, generation: number, opId: string): string {
  const safe = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40)
  return `dsh-git-${safe(assignmentId)}-${generation}-${safe(opId)}.scope`
}

export interface ScopeCommandInput {
  systemdRunPath: string
  gatePath: string
  unit: string
  controlSocket: string
  gitPath: string
  gitArgs: readonly string[]
  childEnv: Readonly<Record<string, string>>
  limits?: ScopeLimits
  timeoutSeconds?: number
}

/** Builds the `systemd-run --user --scope` argv and its complete environment. */
export function buildScopeCommand(input: ScopeCommandInput): { argv: string[]; env: Record<string, string> } {
  const limits = input.limits ?? DEFAULT_SCOPE_LIMITS
  const timeoutSeconds = input.timeoutSeconds ?? GATE_LIMITS.timeoutSeconds
  const argv = [
    input.systemdRunPath, '--user', '--scope', '--quiet', `--unit=${input.unit}`,
    '-p', `MemoryMax=${limits.memoryBytes}`,
    '-p', `MemorySwapMax=${limits.memorySwapBytes}`,
    '-p', `CPUQuota=${limits.cpuQuotaPercent}%`,
    '-p', `TasksMax=${limits.tasksMax}`,
    '-p', 'KillMode=control-group',
    '-p', `RuntimeMaxSec=${timeoutSeconds}`,
    '--', input.gatePath, input.controlSocket, input.gitPath,
    ...input.gitArgs,
  ]
  const env: Record<string, string> = { ...input.childEnv, DSH_GIT_GATE_FSIZE: String(limits.fileSizeBytes) }
  return { argv, env }
}

const SYSTEMD_TIME_UNITS: Record<string, number> = {
  us: 1, ms: 1_000, s: 1_000_000, min: 60_000_000, h: 3_600_000_000, d: 86_400_000_000,
  w: 604_800_000_000, M: 2_629_800_000_000, y: 31_557_600_000_000,
}

/**
 * Parses a systemd time span as printed by `systemctl show` (for example `2min` or `1min 30s`)
 * into microseconds. Raw integer microseconds are accepted as-is; `infinity` and malformed spans
 * return undefined.
 */
export function parseSystemdTimespan(text: string): number | undefined {
  const value = text.trim()
  if (value === '' || value === 'infinity') return undefined
  if (/^\d+$/.test(value)) return Number(value)
  const isDigit = (character: string | undefined): boolean => character !== undefined && character >= '0' && character <= '9'
  const isLetter = (character: string | undefined): boolean =>
    character !== undefined && ((character >= 'a' && character <= 'z') || (character >= 'A' && character <= 'Z'))
  let total = 0
  let index = 0
  let tokens = 0
  while (index < value.length) {
    while (value[index] === ' ') index++
    if (index >= value.length) break
    const numberStart = index
    while (isDigit(value[index])) index++
    if (value[index] === '.') {
      index++
      while (isDigit(value[index])) index++
    }
    if (index === numberStart || value.slice(numberStart, index) === '.') return undefined
    const numberText = value.slice(numberStart, index)
    const unitStart = index
    while (isLetter(value[index])) index++
    const factor = SYSTEMD_TIME_UNITS[value.slice(unitStart, index)]
    if (factor === undefined) return undefined
    if (index < value.length && value[index] !== ' ') return undefined
    total += Math.round(Number(numberText) * factor)
    tokens++
  }
  return tokens > 0 ? total : undefined
}

/** Parses the soft and hard `Max file size` values (bytes) from `/proc/<pid>/limits`. */
export function parseFileSizeLimits(limitsText: string): { soft: number; hard: number } | undefined {
  const line = limitsText.split('\n').find(entry => entry.startsWith('Max file size'))
  if (!line) return undefined
  const fields = line.trim().split(/\s+/)
  const soft = Number(fields[3])
  const hard = Number(fields[4])
  if (!Number.isInteger(soft) || !Number.isInteger(hard)) return undefined
  return { soft, hard }
}

/** Checks that `cgroupPath` names a systemd user scope with our unit as its final component. */
export function isValidScopeCgroup(cgroupPath: string, unit: string): boolean {
  if (!cgroupPath.startsWith('/') || cgroupPath.includes('/../') || cgroupPath.endsWith('/..')) return false
  if (!/^\/user\.slice\/user-\d+\.slice\/user@\d+\.service\/.+/.test(cgroupPath)) return false
  return cgroupPath.endsWith(`/${unit}`)
}

export interface VerifyScopeInput {
  readFile(path: string): string
  cgroupRoot?: string
  cgroupPath: string
  unit: string
  leaderPid: number
  limits?: ScopeLimits
}

/**
 * Verifies the running scope's cgroup values and the gate process's file-size limit.
 * Returns a refusal message, or undefined when everything matches.
 */
export function verifyScopeLimits(input: VerifyScopeInput): string | undefined {
  const limits = input.limits ?? DEFAULT_SCOPE_LIMITS
  if (!Number.isInteger(input.leaderPid) || input.leaderPid <= 0) return 'the gate reported no valid pid'
  if (!isValidScopeCgroup(input.cgroupPath, input.unit)) return `the reported cgroup ${input.cgroupPath} is not the ${input.unit} scope`
  const root = input.cgroupRoot ?? '/sys/fs/cgroup'
  const base = `${root}${input.cgroupPath}`
  const expected: [string, string][] = [
    ['memory.max', String(limits.memoryBytes)],
    ['memory.swap.max', String(limits.memorySwapBytes)],
    ['cpu.max', `${Math.round(limits.cpuQuotaPercent * 1000)} 100000`],
    ['pids.max', String(limits.tasksMax)],
  ]
  for (const [file, value] of expected) {
    let actual: string
    try {
      actual = input.readFile(`${base}/${file}`).trim()
    } catch (error) {
      return `${file} is unreadable: ${String(error)}`
    }
    if (actual !== value) return `${file} is ${actual}, expected ${value}`
  }
  let limitsText: string
  try {
    limitsText = input.readFile(`/proc/${input.leaderPid}/limits`)
  } catch (error) {
    return `the gate's /proc/<pid>/limits is unreadable: ${String(error)}`
  }
  const fileSize = parseFileSizeLimits(limitsText)
  if (!fileSize) return 'the gate process has no Max file size limit'
  if (fileSize.soft !== limits.fileSizeBytes || fileSize.hard !== limits.fileSizeBytes)
    return `the gate process has Max file size ${fileSize.soft}/${fileSize.hard}, expected ${limits.fileSizeBytes}`
  return undefined
}

export type CgroupState = 'empty' | 'nonempty' | 'unreadable' | 'absent'

/**
 * Classifies a scope cgroup subtree: `absent` when the path does not exist (ENOENT/ENOTDIR),
 * `unreadable` on any other read error, `nonempty` when any cgroup in the subtree lists a
 * process or thread, and `empty` only when the whole subtree is verifiably empty.
 */
export function classifyCgroup(cgroupPath: string, options: { readFile(path: string): string; readdir(path: string): string[];
  isDirectory?: (path: string) => boolean; cgroupRoot?: string }): Exclude<CgroupState, 'unreadable'> | 'unreadable' {
  if (!cgroupPath.startsWith('/') || cgroupPath.split('/').includes('..')) return 'unreadable'
  const root = options.cgroupRoot ?? '/sys/fs/cgroup'
  const start = `${root}${cgroupPath}`
  const readDirectory = (path: string): string[] | 'absent' | 'unreadable' => {
    try {
      return options.readdir(path)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unreadable'
    }
  }
  const rootList = readDirectory(start)
  if (rootList === 'absent') return 'absent'
  if (rootList === 'unreadable') return 'unreadable'
  const queue: { path: string; entries: string[] }[] = [{ path: start, entries: rootList }]
  let visited = 0
  while (queue.length > 0) {
    const item = queue.shift()!
    if (++visited > 4096) return 'unreadable'
    for (const file of ['cgroup.procs', 'cgroup.threads']) {
      try {
        if (options.readFile(join(item.path, file)).trim().length > 0) return 'nonempty'
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') continue
        return 'unreadable'
      }
    }
    for (const entry of item.entries) {
      const child = join(item.path, entry)
      // Only descend into sub-cgroup directories; control files are skipped without a syscall when isDirectory is given.
      if (options.isDirectory && !options.isDirectory(child)) continue
      const listing = readDirectory(child)
      if (listing === 'unreadable') return 'unreadable'
      if (listing !== 'absent') queue.push({ path: child, entries: listing })
    }
  }
  return 'empty'
}

export type TerminationVerdict =
  | { state: 'terminated' }
  | { state: 'running'; detail: string }
  | { state: 'ambiguous'; detail: string }

export interface TerminationInput {
  unit: string
  leaderPid: number
  leaderStarttime: string
  cgroupPath: string
  cgroupRoot?: string
  readFile(path: string): string
  readdir(path: string): string[]
  /** Returns true when `path` is a directory; without it every entry is probed with readdir. */
  isDirectory?: (path: string) => boolean
  /** Runs `systemctl --user ...` and resolves with its result. */
  systemctl(args: string[]): Promise<CommandResult>
}

/** Reads the state and starttime of a pid from /proc/<pid>/stat. */
export function readProcessState(pid: number, readFile: (path: string) => string): { state: string; starttime: string } | 'gone' | 'unreadable' {
  let text: string
  try {
    text = readFile(`/proc/${pid}/stat`)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ESRCH' || code === 'ENOTDIR' ? 'gone' : 'unreadable'
  }
  const close = text.lastIndexOf(')')
  if (close === -1) return 'unreadable'
  const fields = text.slice(close + 1).trim().split(/\s+/)
  const state = fields[0]
  const starttime = fields[19]
  if (!state || !starttime) return 'unreadable'
  return { state, starttime }
}

/** Reads the unit's LoadState and ActiveState through `systemctl --user show`. */
export async function readUnitState(input: Pick<TerminationInput, 'unit' | 'systemctl'>): Promise<{ load: string; active: string } | undefined> {
  const result = await input.systemctl(['show', input.unit, '-p', 'LoadState', '-p', 'ActiveState'])
  if (result.code !== 0) return undefined
  const values = new Map<string, string>()
  for (const line of result.stdout.split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) values.set(line.slice(0, eq), line.slice(eq + 1))
  }
  const load = values.get('LoadState'), active = values.get('ActiveState')
  return load !== undefined && active !== undefined ? { load, active } : undefined
}

/**
 * Decides whether the scope has ended. Release of a reservation is allowed only on
 * `terminated`; `running` and `ambiguous` both keep the reservation charged.
 */
export async function confirmScopeTerminated(input: TerminationInput): Promise<TerminationVerdict> {
  const leader = readProcessState(input.leaderPid, input.readFile)
  if (leader === 'unreadable') return { state: 'ambiguous', detail: `cannot read /proc/${input.leaderPid}/stat` }
  if (leader !== 'gone' && leader.state !== 'Z' && leader.state !== 'X' && leader.starttime === input.leaderStarttime)
    return { state: 'running', detail: `the leader process ${input.leaderPid} is still running` }
  const unit = await readUnitState(input)
  if (!unit) return { state: 'ambiguous', detail: `cannot read the state of unit ${input.unit}` }
  const unitInactive = unit.active === 'inactive' || unit.active === 'failed'
  if (!unitInactive) return { state: 'running', detail: `unit ${input.unit} is ${unit.active}` }
  const cgroup = classifyCgroup(input.cgroupPath, { readFile: input.readFile, readdir: input.readdir,
    ...input.isDirectory ? { isDirectory: input.isDirectory } : {}, ...input.cgroupRoot ? { cgroupRoot: input.cgroupRoot } : {} })
  if (cgroup === 'nonempty') return { state: 'running', detail: `the scope cgroup ${input.cgroupPath} still holds processes` }
  if (cgroup === 'unreadable') return { state: 'ambiguous', detail: `the scope cgroup ${input.cgroupPath} is unreadable` }
  // `empty` or `absent` with the leader gone and the unit inactive: terminated. Cgroup absence
  // alone is never enough; the leader and unit conditions were checked above.
  return { state: 'terminated' }
}

export interface ScopeRunnerOptions {
  systemdRunPath: string
  systemctlPath?: string
  gatePath: string
  controlDirectory: string
  runtimeDirectory: string
  busAddress?: string
  cgroupRoot?: string
  limits?: ScopeLimits
  timeoutSeconds?: number
  /** Host command runner for systemctl; defaults to node:child_process.execFile. */
  runCommand?: (argv: string[], options: { env: Record<string, string>; cwd: string; timeoutMs: number }) => Promise<CommandResult>
  /** Spawner for the scope command; tests inject a fake. */
  spawn?: GateSpawner
  readFile?: (path: string) => string
  readdir?: (path: string) => string[]
  isDirectory?: (path: string) => boolean
  /** Clock for expiry of the overall run. */
  now?: () => number
}

export interface GateRunInput {
  unit: string
  gitPath: string
  gitArgs: string[]
  env: Record<string, string>
  cwd: string
  /**
   * Called after the scope limits and gate identity are verified and before UNLOCK; the broker
   * persists the gate's pid/starttime/cgroup path here so a crash before the final update still
   * leaves the full termination identity in the operation record.
   */
  onVerified?: (info: { unit: string; leaderPid: number; leaderStarttime: string; cgroupPath: string }) => Promise<void> | void
  /** Called after limits are verified and before UNLOCK; return a reason to refuse. */
  beforeUnlock?: () => Promise<string | undefined> | string | undefined
  /** Observes stdout chunks; returning false stops the scope at once (streaming object-count abort). */
  onStdout?: (chunk: string) => boolean | void
  /** In-memory stdout cap, default 1 MiB. */
  maxStdoutBytes?: number
  /**
   * A broker-owned regular file fed to the child's stdin and, while it is open, on descriptor 7. Only the
   * broker creates and names such a file; Worker bytes reach Git as an argv path, never through here.
   */
  stdinFile?: string
}

export interface GateRunResult extends CommandResult {
  unit: string
  leaderPid: number
  leaderStarttime: string
  cgroupPath: string
  /** True when `onStdout` asked to stop and the scope was killed before the child finished. */
  stdoutAborted: boolean
  /** Total stdout bytes produced, even when the in-memory stdout was capped. */
  stdoutBytes: number
}

/** Reads one line from a socket, bounded. */
function readLine(socket: net.Socket, limit: number, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => { cleanup(); reject(new GateRefusalError('scope_ready_timeout', 'the gate did not report readiness in time')) }, timeoutMs)
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      if (buffer.length > limit) { cleanup(); reject(new GateRefusalError('scope_ready_invalid', 'the gate reported an oversized readiness line')) }
      const newline = buffer.indexOf('\n')
      if (newline !== -1) {
        cleanup()
        socket.pause()
        resolve(buffer.slice(0, newline))
      }
    }
    const onClose = () => { cleanup(); reject(new GateRefusalError('scope_ready_eof', 'the gate closed the control socket before reporting readiness')) }
    const cleanup = () => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('close', onClose)
      socket.off('error', onClose)
    }
    socket.on('data', onData)
    socket.on('close', onClose)
    socket.on('error', onClose)
  })
}

/** Runs host Git children under verified systemd scopes. */
export class ScopeRunner {
  private readonly limits: ScopeLimits
  private readonly timeoutSeconds: number
  private readonly systemctlPath: string
  private readonly spawner: GateSpawner
  private readonly runHost: NonNullable<ScopeRunnerOptions['runCommand']>
  private readonly readFile: (path: string) => string
  private readonly readdir: (path: string) => string[]
  private readonly isDirectory: (path: string) => boolean

  constructor(private readonly options: ScopeRunnerOptions) {
    this.limits = options.limits ?? DEFAULT_SCOPE_LIMITS
    this.timeoutSeconds = options.timeoutSeconds ?? GATE_LIMITS.timeoutSeconds
    this.systemctlPath = options.systemctlPath ?? '/usr/bin/systemctl'
    this.spawner = options.spawn ?? spawnGateChild
    this.readFile = options.readFile ?? (path => readFileSync(path, 'utf8'))
    this.readdir = options.readdir ?? (path => readdirSync(path))
    this.isDirectory = options.isDirectory ?? (path => { try { return lstatSync(path).isDirectory() } catch { return false } })
    this.runHost = options.runCommand ?? defaultRunCommand
  }

  private busEnv(): Record<string, string> {
    return {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      XDG_RUNTIME_DIR: this.options.runtimeDirectory,
      DBUS_SESSION_BUS_ADDRESS: this.options.busAddress ?? `unix:path=${this.options.runtimeDirectory}/bus`,
      LANG: 'C', LC_ALL: 'C',
    }
  }

  /** Runs a `systemctl --user` command with the explicit user-bus environment. */
  systemctl(args: string[]): Promise<CommandResult> {
    return this.runHost([this.systemctlPath, '--user', ...args], { env: this.busEnv(), cwd: '/', timeoutMs: 15_000 })
  }

  /**
   * Verifies the unit's RuntimeMaxSec through the user manager, so a systemd-run that silently
   * drops or changes the property is refused before the gate is unlocked.
   */
  private async verifyRuntimeLimit(unit: string): Promise<string | undefined> {
    const result = await this.systemctl(['show', unit, '-p', 'RuntimeMaxUSec'])
    if (result.code !== 0) return `the scope RuntimeMaxSec is unavailable: ${result.stderr.trim() || `systemctl exited ${result.code}`}`
    const line = result.stdout.split('\n').find(entry => entry.startsWith('RuntimeMaxUSec='))
    if (!line) return 'the scope has no RuntimeMaxUSec property'
    const actualText = line.slice('RuntimeMaxUSec='.length).trim()
    const actual = parseSystemdTimespan(actualText)
    const expected = this.timeoutSeconds * 1_000_000
    if (actual !== expected) return `the scope RuntimeMaxSec is ${actualText}, expected ${this.timeoutSeconds}s`
    return undefined
  }

  /** Best-effort scope kill using systemd's user manager. */
  async killScope(unit: string): Promise<void> {
    await this.systemctl(['kill', '--kill-whom=all', unit]).catch(() => undefined)
    await this.systemctl(['stop', unit]).catch(() => undefined)
  }

  /** Re-checks the scope termination predicate with this runner's filesystem and systemctl. */
  confirmTermination(result: Pick<GateRunResult, 'unit' | 'leaderPid' | 'leaderStarttime' | 'cgroupPath'>): Promise<TerminationVerdict> {
    return confirmScopeTerminated({
      unit: result.unit, leaderPid: result.leaderPid, leaderStarttime: result.leaderStarttime, cgroupPath: result.cgroupPath,
      ...this.options.cgroupRoot ? { cgroupRoot: this.options.cgroupRoot } : {},
      readFile: this.readFile, readdir: this.readdir, isDirectory: this.isDirectory, systemctl: args => this.systemctl(args),
    })
  }

  /**
   * Runs one Git command under a verified scope. Throws GateRefusalError when the scope
   * cannot be verified or the operation is refused before Git starts.
   */
  async runGit(input: GateRunInput): Promise<GateRunResult> {
    const controlDirectory = this.options.controlDirectory
    mkdirSync(controlDirectory, { recursive: true, mode: 0o700 })
    // A short random name: the unit name plus the deployment path can exceed the 108-byte AF_UNIX limit.
    const controlSocket = join(controlDirectory, `${randomBytes(6).toString('hex')}.sock`)
    try { rmSync(controlSocket, { force: true }) } catch { /* absent */ }
    let connection: net.Socket | undefined
    const server = net.createServer(socket => {
      connection = socket
      // readLine removes its temporary listeners; keep an error listener so a later peer reset never crashes the host.
      socket.on('error', () => { /* connection closed by the gate */ })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(controlSocket, () => resolve())
    })
    const readyPromise = new Promise<{ pid: number; cgroupPath: string }>((resolve, reject) => {
      const wait = () => {
        if (connection) {
          readLine(connection, 4096, GATE_LIMITS.readyTimeoutMs).then((line) => {
            const match = /^READY (\d+) (\/\S+)$/.exec(line)
            if (!match) { reject(new GateRefusalError('scope_ready_invalid', 'the gate reported a malformed readiness line')); return }
            resolve({ pid: Number(match[1]), cgroupPath: match[2]! })
          }, reject)
        } else {
          server.once('connection', wait)
        }
      }
      wait()
    })
    const { argv, env } = buildScopeCommand({ systemdRunPath: this.options.systemdRunPath, gatePath: this.options.gatePath,
      unit: input.unit, controlSocket, gitPath: input.gitPath, gitArgs: input.gitArgs, childEnv: input.env,
      limits: this.limits, timeoutSeconds: this.timeoutSeconds })
    const child = this.spawner(argv, { env: { ...env, ...this.busEnv() }, cwd: input.cwd,
      ...input.stdinFile === undefined ? {} : { stdinPath: input.stdinFile } })
    const maxStdout = input.maxStdoutBytes ?? GATE_LIMITS.outputBytes
    let stdout = '', stderr = '', stdoutAborted = false, stdoutBytes = 0
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk, 'utf8')
      if (stdoutAborted) return
      if (input.onStdout) {
        const keep = input.onStdout(chunk)
        if (keep === false) {
          stdoutAborted = true
          void this.killScope(input.unit)
          child.terminate()
          return
        }
      }
      if (stdout.length < maxStdout) stdout += chunk.slice(0, maxStdout - stdout.length)
    })
    child.stderr.on('data', (chunk: string) => { if (stderr.length < GATE_LIMITS.outputBytes) stderr += chunk.slice(0, GATE_LIMITS.outputBytes - stderr.length) })
    const closed = child.done
    let settled = false
    const finish = (): Promise<{ code: number | null; signal: NodeJS.Signals | null }> => new Promise(resolve => { void closed.then(resolve) })
    try {
      const ready = await Promise.race([
        readyPromise,
        closed.then(outcome => { throw new GateRefusalError('scope_exited', `the scope exited before readiness (code ${outcome.code ?? 'null'})`) }),
      ])
      const refusal = verifyScopeLimits({ readFile: this.readFile, cgroupPath: ready.cgroupPath, unit: input.unit,
        leaderPid: ready.pid, ...this.options.cgroupRoot ? { cgroupRoot: this.options.cgroupRoot } : {}, limits: this.limits })
      if (refusal) throw new GateRefusalError('scope_limits_unverified', refusal)
      const runtimeRefusal = await this.verifyRuntimeLimit(input.unit)
      if (runtimeRefusal) throw new GateRefusalError('scope_limits_unverified', runtimeRefusal)
      const leader = readProcessState(ready.pid, this.readFile)
      if (leader === 'unreadable') throw new GateRefusalError('scope_identity_unreadable', `cannot read /proc/${ready.pid}/stat`)
      if (leader === 'gone') throw new GateRefusalError('scope_exited', `the gate process ${ready.pid} exited before unlock`)
      if (input.onVerified) await input.onVerified({ unit: input.unit, leaderPid: ready.pid, leaderStarttime: leader.starttime, cgroupPath: ready.cgroupPath })
      if (input.beforeUnlock) {
        const why = await input.beforeUnlock()
        if (why) throw new GateRefusalError('resource_pressure', why)
      }
      if (!connection) throw new GateRefusalError('scope_ready_eof', 'the gate connection is gone before unlock')
      connection.write('UNLOCK\n')
      connection.end()
      settled = true
      const timer = setTimeout(() => { child.terminate() }, (this.timeoutSeconds + 15) * 1000)
      const outcome = await finish()
      clearTimeout(timer)
      return { code: outcome.code ?? 1, stdout, stderr, unit: input.unit, leaderPid: ready.pid, leaderStarttime: leader.starttime,
        cgroupPath: ready.cgroupPath, stdoutAborted, stdoutBytes }
    } catch (error) {
      if (!settled) {
        try { connection?.write('DENY\n') } catch { /* closed */ }
        try { connection?.end() } catch { /* closed */ }
        await this.killScope(input.unit)
        child.terminate()
        await closed.catch(() => undefined)
      }
      throw error
    } finally {
      server.close()
      try { rmSync(controlSocket, { force: true }) } catch { /* absent */ }
    }
  }
}

/** Default command runner for systemctl: absolute argv, full env, bounded output. */
async function defaultRunCommand(argv: string[], options: { env: Record<string, string>; cwd: string; timeoutMs: number }): Promise<CommandResult> {
  const { execFile } = await import('node:child_process')
  return new Promise(resolve => {
    execFile(argv[0]!, argv.slice(1), { env: options.env, cwd: options.cwd, timeout: options.timeoutMs, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error && typeof (error as { code?: unknown }).code !== 'number') resolve({ code: 1, stdout, stderr: stderr || String(error) })
        else resolve({ code: (error as { code?: number } | null)?.code ?? 0, stdout, stderr })
      })
  })
}

/** True when both systemd-run and the user bus the deployment needs are present on this host. */
export function systemdUserScopeAvailable(runtimeDirectory = `/run/user/${process.getuid?.() ?? 0}`): boolean {
  return existsSync('/usr/bin/systemd-run') && existsSync(join(runtimeDirectory, 'bus'))
}
