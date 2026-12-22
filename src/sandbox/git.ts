/**
 * Host-side Git pipeline for U16-C: per-Assignment read-only mirror, data-only bundle
 * import into a host-owned temporary repository, and atomic force-with-lease push.
 *
 * Host Git never runs with cwd, GIT_DIR or GIT_WORK_TREE inside the Worker-writable
 * Assignment directory and never reads its config, hooks or remotes. The Worker sends
 * bundle bytes and refspecs over the broker socket; the broker validates them and runs
 * gated Git against host-owned directories only.
 */
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { credentialHelper } from '../infra/environment.ts'
import { BundleRefusal, isGrantedPushRef, isValidBranchRef, MAX_BUNDLE_BYTES, MAX_BUNDLE_HEADER_BYTES, MAX_BUNDLE_OBJECTS, parseBundleHeader, validateBundleRefs,
  type BundleHeader } from './bundle.ts'
import { CAPACITY } from './capacity.ts'
import { hostGitEnvironment, HOST_GIT_CONFIG_ARGS, HOST_PATH } from './environment.ts'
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

export type SandboxGitErrorCode =
  | 'lease_mismatch' | 'lease_check_failed' | 'ref_not_granted' | 'bundle_ref_missing' | 'bundle_ref_not_granted'
  | 'bundle_invalid' | 'bundle_too_many_objects' | 'bundle_too_many_refs' | 'bundle_missing_prerequisite' | 'bundle_too_large'
  | 'mirror_too_large' | 'mirror_fetch_failed' | 'resource_budget_exhausted' | 'scope_limits_unverified' | 'resource_pressure'
  | 'scope_not_terminated' | 'record_unwritable' | 'cleanup_failed' | 'git_invalid' | 'remote_unavailable' | 'mirror_invalid'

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

export interface SandboxGitContext {
  layout: AssignmentLayout
  brokerFs: string
  grant: SandboxGitGrant
  /** Absolute path of the host Git binary. */
  gitPath: string
  gate: GitGate
  capacity: import('./capacity.ts').SandboxCapacity
  records: OperationRecords
  instanceId: string
  brokerPid: number
  brokerStarttime: string
  /** Absolute path of the deployment's GitHub CLI. */
  githubCli: string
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
  /** Test hook: overrides the 256 MiB mirror cap. */
  mirrorCapBytes?: number
  /** Test hook: overrides the pinned HTTPS remote URL. */
  remoteUrl?: string
}

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** The host-side Git pipeline of one Assignment. */
export class SandboxGit {
  private childCounter = 0

  constructor(private readonly ctx: SandboxGitContext) {}

  private get layout(): AssignmentLayout { return this.ctx.layout }
  private get grant(): SandboxGitGrant { return this.ctx.grant }

  /** Creates the layout directories (never the mirror itself, which only a fetch creates). */
  ensureLayout(): void {
    for (const path of [this.layout.socketDirectory, this.layout.gitDirectory, this.layout.work, this.layout.tmp,
      this.layout.control]) ensurePrivateDirectory(path, 0o700)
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

  private configArgs(): string[] {
    return [...HOST_GIT_CONFIG_ARGS, '-c', `credential.https://github.com.helper=${credentialHelper(this.ctx.githubCli)}`]
  }

  /** Runs one host Git invocation through the gate under the operation's record and reservations. */
  private async gated(opId: string, gitArgs: string[], options: { onStdout?: (chunk: string) => boolean | void; maxStdoutBytes?: number } = {}): Promise<GateRunResult> {
    const home = join(this.layout.tmp, opId, 'home')
    ensurePrivateDirectory(home, 0o700)
    const env = this.ctx.environment ? this.ctx.environment(home) : hostGitEnvironment({ home, path: HOST_PATH })
    const unit = scopeName(this.layout.assignmentId, this.grant.generation, `${opId}-${++this.childCounter}`)
    try {
      this.ctx.records.update(opId, { unit })
    } catch (error) {
      throw new SandboxGitError('record_unwritable', `Cannot record the Git scope ${unit}: ${String(error)}`)
    }
    this.ctx.capacity.reserveChild(opId)
    let gitStarted = false
    try {
      const result = await this.ctx.gate.runGit({
        unit, gitPath: this.ctx.gitPath, gitArgs: [...this.configArgs(), ...gitArgs], env,
        cwd: home,
        ...options.onStdout ? { onStdout: options.onStdout } : {},
        ...options.maxStdoutBytes ? { maxStdoutBytes: options.maxStdoutBytes } : {},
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

  /** Waits for the whole scope to be confirmed empty; kills it and fails closed otherwise. */
  private async awaitTermination(result: Pick<GateRunResult, 'unit' | 'leaderPid' | 'leaderStarttime' | 'cgroupPath'>): Promise<void> {
    const pause = this.ctx.terminationDelayMs ?? 50
    for (let attempt = 0; attempt < 12; attempt++) {
      const verdict = await this.ctx.gate.confirmTermination(result)
      if (verdict.state === 'terminated') return
      if (attempt === 0 || attempt === 4) await this.ctx.gate.killScope(result.unit)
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
    const mirrorTips = await this.mirrorTips(opId)
    const repoGit = join(tempDirectory, 'repo.git')
    const template = join(tempDirectory, 'template')
    ensurePrivateDirectory(template, 0o700)
    const init = await this.gated(opId, ['init', '--bare', `--template=${template}`, repoGit])
    if (init.code !== 0) throw new SandboxGitError('git_invalid', `git init failed: ${init.stderr.trim()}`)
    if (this.mirrorPresent()) writeFileSync(join(repoGit, 'objects', 'info', 'alternates'), `${join(this.layout.mirror, 'objects')}\n`, { mode: 0o600 })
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
    const pushed = await this.gated(opId, pushArgs, { maxStdoutBytes: 1024 * 1024 })
    return {
      code: pushed.code,
      stdout: scrubHostPaths(pushed.stdout, [this.layout.root, this.ctx.brokerFs]),
      stderr: scrubHostPaths(pushed.stderr, [this.layout.root, this.ctx.brokerFs]),
    }
  }

  /** Parses the bundle header of a received bundle file; reads at most 64 KiB. */
  parseReceivedBundle(bundlePath: string): BundleHeader {
    const size = statSync(bundlePath).size
    if (size > MAX_BUNDLE_BYTES) throw new SandboxGitError('bundle_too_large', `The bundle is ${size} bytes, above the ${MAX_BUNDLE_BYTES} byte limit`)
    const limit = Math.min(size, MAX_BUNDLE_HEADER_BYTES)
    const buffer = Buffer.alloc(limit)
    const fd = openSync(bundlePath, 'r')
    try {
      const read = readSync(fd, buffer, 0, limit, 0)
      return parseBundleHeader(buffer.subarray(0, read), { maxObjects: this.ctx.maxPackObjects ?? MAX_BUNDLE_OBJECTS })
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
    const listed = await this.gated(opId, ['ls-remote', '--refs', this.remoteUrl(), lease.ref])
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

  /** Refreshes the per-Assignment mirror from the pinned remote for granted refs only. */
  async fetch(requestedRefs?: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    this.ensureLayout()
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
      const granted = fetchRefsOf(this.grant)
      const refs = requestedRefs && requestedRefs.length > 0 ? [...requestedRefs] : granted
      for (const ref of refs) {
        if (!granted.includes(ref)) throw new SandboxGitError('ref_not_granted', `Fetching ${ref} is not granted to this Assignment`)
      }
      const template = join(tempDirectory, 'template')
      ensurePrivateDirectory(template, 0o700)
      const init = await this.gated(opId, ['init', '--bare', `--template=${template}`, staging])
      if (init.code !== 0) throw new SandboxGitError('mirror_fetch_failed', `git init failed: ${init.stderr.trim()}`)
      const url = this.remoteUrl()
      // One ls-remote and one fetch for all granted refs instead of 2*N roundtrips.
      const listed = await this.gated(opId, ['ls-remote', '--refs', url, ...refs])
      if (listed.code !== 0) throw new SandboxGitError('mirror_fetch_failed', `ls-remote failed: ${listed.stderr.trim()}`)
      const existing = new Set(listed.stdout.split('\n').map(line => line.split('\t')[1]).filter((ref): ref is string => ref !== undefined))
      const fetched = refs.filter(ref => existing.has(ref))
      if (fetched.length > 0) {
        const fetchedRef = await this.gated(opId, ['--git-dir', staging, 'fetch', '--no-tags', url, ...fetched.map(ref => `+${ref}:${ref}`)])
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

/** Maps low-level refusals to the stable broker error codes. */
export function mapGitError(error: unknown): SandboxGitError {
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
