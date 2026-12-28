/**
 * Per-Assignment U16-C broker.
 *
 * The broker listens on a host-only internal Unix socket; the host-only
 * peer-identity helper daemon accepts the container-facing socket, captures
 * SO_PEERCRED, and forwards each connection with a fixed header naming the
 * kernel peer credentials. Before dispatching any operation the broker performs
 * the ordered point-of-use validation of ADR §6.2.1 for that request: the helper
 * secret, the derived caller principal (peer uid + cgroup, compared with the
 * claimed principal), the per-Assignment capability, the current Ticket/Assignment
 * generations, the grant (identity, generation, revocation, expiry, principal,
 * audience role, operation and scope), the request nonce against the host-owned
 * replay cache, and the payload's derived scope against the grant. The K-11.2
 * operation allowlist still checks every gh/lark argv afterwards. Every request is
 * audited with its caller, binding and grant identity.
 *
 * Freshness (ADR §6.2.2, K-11.4): an allowed decision mints a single-use dispatch ticket bound
 * to the authorization revision and the operation digest, and the operation starts only when the
 * dispatch authority accepts that ticket under the revocation barrier. That `started` commit is
 * the linearization point, so a concurrent revocation either precedes the start (and refuses it)
 * or observes it as already started; a crash between them leaves an unsettled start that is
 * reported as outcome unknown and blocks new tickets for the grant until an operator reconciles it.
 *
 * This is protocol-level authority in trusted code: not an OS or UID boundary (K-1/K-2
 * remain absent), and not a narrowed credential (K-11.3).
 *
 * One request per connection: the broker sends one response frame and closes.
 */
import { spawn } from 'node:child_process'
import { chmodSync, createWriteStream, existsSync, readFileSync, renameSync, rmSync, writeFileSync, type WriteStream } from 'node:fs'
import net from 'node:net'
import { timingSafeEqual } from 'node:crypto'
import { CapabilityError, encodeBrokerResponse, issueCapability, readBrokerRequest, readCapability, requestNonce, requestBindingOf,
  randomToken, verifyCapability, type BrokerRequestHeader, type BrokerResponse, type CapabilityClaims } from './protocol.ts'
import { bindGrant, grantScopeRefusal, principalRefusal, type CallerPrincipal, type GrantAcceptance, type GrantAuthority,
  type GrantReplayCache, type GrantScopeInput } from './grant.ts'
import { ghRequestScope, SandboxCommandError, type HostCommandResult } from './commands.ts'
import type { AssignmentLayout } from './layout.ts'
import { BrokerAudit, ensurePrivateDirectory } from './records.ts'
import { auditDetailOf, reviewThreadRefusal, type ReviewThreadOutcome, type ReviewThreadRequest } from './review-threads.ts'
import type { SandboxGit } from './git.ts'
import { HOST_PATH } from './environment.ts'
import { operationDigestOf, type DispatchAuthority, type DispatchTicketRecord } from './dispatch.ts'
import { helperStartFailure } from './peer-helper-guard.ts'

export const HELPER_MAGIC = 'DSHBHELPER1'
export const DEFAULT_CAPABILITY_TTL_SECONDS = 12 * 3600

/**
 * What the helper saw of the peer at `accept()`, carried inside the helper header. The client cannot set or omit it:
 * the helper writes the whole line, and the line is only trusted when its secret matches this broker's.
 */
export type HelperAttestation =
  | { available: true; starttime: string; cgroup: string }
  | { available: false; reason: string }

/** Header written by the peer helper before the request bytes. */
export interface HelperHeader { secretHex: string; pid: number; uid: number; gid: number; attestation?: HelperAttestation }

/** Parses `DSHBHELPER1 <secret> <pid> <uid> <gid> [starttime:<n>;cgroup:<text> | unavailable:<reason>]`. */
export function parseHelperHeader(line: string): HelperHeader | undefined {
  const match = /^DSHBHELPER1 ([0-9a-f]{32,128}) (\d{1,10}) (\d{1,10}) (\d{1,10})(?: (.+))?$/.exec(line.trim())
  if (!match) return undefined
  const header: HelperHeader = { secretHex: match[1]!, pid: Number(match[2]), uid: Number(match[3]), gid: Number(match[4]) }
  const field = match[5]
  if (field === undefined) return header
  const unavailable = /^unavailable:([a-z_]+:[A-Z_a-z]+)$/.exec(field)
  if (unavailable) return { ...header, attestation: { available: false, reason: unavailable[1]! } }
  const attested = /^starttime:(\d{1,20});cgroup:(.*)$/.exec(field)
  if (!attested || attested[2]!.trim() === '') return { ...header, attestation: { available: false, reason: 'malformed' } }
  return { ...header, attestation: { available: true, starttime: attested[1]!, cgroup: attested[2]! } }
}

export type PeerVerification =
  | { ok: true; starttime: string; cgroup: string }
  | { ok: false; code: string; message: string }

/** True when at least one cgroup line names `docker-<containerId>.scope` as an exact path segment. */
export function cgroupNamesContainer(cgroupText: string, containerId: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(containerId)) return false
  const scope = `docker-${containerId}.scope`
  for (const line of cgroupText.split('\n')) {
    const path = line.trim().split(':').slice(2).join(':')
    if (path.split('/').includes(scope)) return true
  }
  return false
}

/** Where `verifyPeerIdentity` records the steps of the pass it runs, while a caller has turned tracing on. */
let peerTrace: Record<string, unknown>[] | undefined

/**
 * Runs `verify` with tracing on and returns its verdict and every step it recorded. Concurrent verifications are not
 * traced (the sink is for one call at a time, as the broker's deny path uses it); a caller that finds no trace falls
 * back to the verifier's own message.
 */
export function tracePeerVerification<T>(verify: () => T): { result: T; steps: Record<string, unknown>[] } {
  const previous = peerTrace
  const steps: Record<string, unknown>[] = []
  peerTrace = steps
  try {
    return { result: verify(), steps }
  } finally {
    peerTrace = previous
  }
}

/**
 * Decides on the helper's accept-time attestation. Every refusal is closed: a peer the helper could not attest (the
 * process was unreadable, or not there at all) is refused with the reason the helper gave, and an attestation whose
 * cgroup does not name the attested container is refused. The helper's own identity proves only the provenance of
 * this record — that it came from the helper process this broker started — never that the client was in the container.
 */
function verifyAttestation(input: PeerIdentityInput, attestation: HelperAttestation,
  record: (outcome: string, more?: Record<string, unknown>) => void): PeerVerification {
  const base = { peerPid: input.pid, peerUid: input.uid, peerGid: input.gid, expectedHostUid: input.expectedHostUid, containerId: input.containerId }
  if (!attestation.available) {
    record('peer_identity_unreadable', { ...base, attested: false, attestationError: attestation.reason, rule: 'helper could not attest at accept' })
    return { ok: false, code: 'peer_identity_unreadable', message: `The peer helper could not attest the peer at accept (${attestation.reason})` }
  }
  const named = cgroupNamesContainer(attestation.cgroup, input.containerId)
  const trace = { ...base, attested: true, attestedStarttime: attestation.starttime, procCgroup: attestation.cgroup.trim(), cgroupNamesContainer: named }
  if (!named) {
    record('peer_not_in_container', { ...trace, rule: 'attested cgroup does not name the container' })
    return { ok: false, code: 'peer_not_in_container', message: 'The peer process is not inside the attested Assignment container' }
  }
  if (input.uid !== input.expectedHostUid) {
    record('peer_uid_mismatch', { ...trace, rule: 'uid differs from the host uid' })
    return { ok: false, code: 'peer_uid_mismatch', message: 'The peer process runs as an unexpected host user' }
  }
  record('ok', trace)
  return { ok: true, starttime: attestation.starttime, cgroup: attestation.cgroup }
}

/** The errno the last `/proc/<pid>/stat` read reported, for the trace only (never part of a decision). */
let statErrno = ''

function readStat(pid: number, readFile: (path: string) => string): { state: string; starttime: string } | 'gone' | 'unreadable' {
  let text: string
  try {
    text = readFile(`/proc/${pid}/stat`)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    statErrno = code ?? 'unknown'
    return code === 'ENOENT' || code === 'ESRCH' || code === 'ENOTDIR' ? 'gone' : 'unreadable'
  }
  const close = text.lastIndexOf(')')
  if (close === -1) return 'unreadable'
  const fields = text.slice(close + 1).trim().split(/\s+/)
  const state = fields[0], starttime = fields[19]
  if (!state || !starttime) return 'unreadable'
  return { state, starttime }
}

export interface PeerIdentityInput {
  pid: number
  uid: number
  gid: number
  expectedHostUid: number
  containerId: string
  readFile?: (path: string) => string
  /** What the helper attested at accept(), when the header carried it. Preferred over any /proc read here. */
  attestation?: HelperAttestation
}

/**
 * Verifies that the kernel-reported peer process is inside the attested
 * Assignment container: PID/starttime is bracketed around the cgroup read, the
 * cgroup visibly names the container's scope, and the peer uid equals the
 * expected host uid. Any ambiguity fails closed.
 */
export function verifyPeerIdentity(input: PeerIdentityInput): PeerVerification {
  const started = Date.now()
  const record = (outcome: string, more: Record<string, unknown> = {}): void => {
    if (!peerTrace) return
    peerTrace.push({ verdict: outcome, peerPid: input.pid, peerUid: input.uid, peerGid: input.gid,
      expectedHostUid: input.expectedHostUid, containerId: input.containerId, elapsedMs: Date.now() - started, ...more })
  }
  statErrno = ''
  return verifyPeerIdentityRecorded(input, record)
}

/**
 * One verification pass, recording every observable step through `record`: the before stat (state and starttime, or
 * the errno), the cgroup read (path, errno or text, and whether it names the container), the after stat, and the
 * branch that returned. Nothing is read twice, so a trace never disagrees with the decision it explains.
 */
function verifyPeerIdentityRecorded(input: PeerIdentityInput, record: (outcome: string, more?: Record<string, unknown>) => void): PeerVerification {
  if (!Number.isInteger(input.pid) || input.pid <= 0) {
    record('peer_not_found', { rule: 'pid not positive' })
    return { ok: false, code: 'peer_not_found', message: 'The peer process does not exist' }
  }
  if (!/^[0-9a-f]{64}$/.test(input.containerId)) return { ok: false, code: 'peer_not_in_container', message: 'The Assignment has no valid container id' }
  const readFile = input.readFile ?? (path => readFileSync(path, 'utf8'))
  // The helper attested the peer at accept(); when it did, that attestation is the evidence and there is no /proc
  // read here at all — the client may be gone by now, which is exactly why the helper read it when it was alive.
  if (input.attestation !== undefined) return verifyAttestation(input, input.attestation, record)
  const before = readStat(input.pid, readFile)
  const beforeStat = before === 'gone' || before === 'unreadable'
    ? ({ stat: before, errno: statErrno } as Record<string, unknown>)
    : ({ stat: 'read', state: before.state, starttime: before.starttime } as Record<string, unknown>)
  if (before === 'gone') {
    record('peer_not_found', { ...beforeStat, rule: 'stat before: gone' })
    return { ok: false, code: 'peer_not_found', message: 'The peer process has exited' }
  }
  if (before === 'unreadable') {
    record('peer_identity_unreadable', { ...beforeStat, rule: 'stat before: unreadable' })
    return { ok: false, code: 'peer_identity_unreadable', message: 'The peer process identity is unreadable' }
  }
  if (before.state === 'Z' || before.state === 'X') {
    record('peer_not_found', { ...beforeStat, rule: 'stat before: not running' })
    return { ok: false, code: 'peer_not_found', message: 'The peer process is not running' }
  }
  let cgroup: string
  try {
    cgroup = readFile(`/proc/${input.pid}/cgroup`)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    record(code === 'ENOENT' || code === 'ESRCH' || code === 'ENOTDIR' ? 'peer_not_found' : 'peer_identity_unreadable',
      { ...beforeStat, cgroupRead: `error ${code ?? 'unknown'}`, rule: 'cgroup read failed' })
    return code === 'ENOENT' || code === 'ESRCH' || code === 'ENOTDIR'
      ? { ok: false, code: 'peer_not_found', message: 'The peer process has exited' }
      : { ok: false, code: 'peer_identity_unreadable', message: 'The peer process cgroup is unreadable' }
  }
  const named = cgroupNamesContainer(cgroup, input.containerId)
  const cgroupTrace = { ...beforeStat, cgroupRead: 'ok', procCgroup: cgroup.trim(), cgroupNamesContainer: named }
  if (!named) {
    record('peer_not_in_container', { ...cgroupTrace, rule: 'cgroup does not name the container' })
    return { ok: false, code: 'peer_not_in_container', message: 'The peer process is not inside the attested Assignment container' }
  }
  const after = readStat(input.pid, readFile)
  if (after === 'gone') {
    record('peer_not_found', { ...cgroupTrace, afterStat: 'gone', afterErrno: statErrno, rule: 'stat after: gone' })
    return { ok: false, code: 'peer_not_found', message: 'The peer process has exited' }
  }
  if (after === 'unreadable') {
    record('peer_identity_unreadable', { ...cgroupTrace, afterStat: 'unreadable', afterErrno: statErrno, rule: 'stat after: unreadable' })
    return { ok: false, code: 'peer_identity_unreadable', message: 'The peer process identity is unreadable' }
  }
  if (after.starttime !== before.starttime) {
    record('peer_changed', { ...cgroupTrace, afterStarttime: after.starttime, rule: 'starttime changed' })
    return { ok: false, code: 'peer_changed', message: 'The peer process changed during identity verification' }
  }
  if (input.uid !== input.expectedHostUid) {
    record('peer_uid_mismatch', { ...cgroupTrace, rule: 'uid differs from the host uid' })
    return { ok: false, code: 'peer_uid_mismatch', message: 'The peer process runs as an unexpected host user' }
  }
  record('ok', { ...cgroupTrace })
  return { ok: true, starttime: before.starttime, cgroup }
}

/**
 * The variable that makes the broker log why it refused a Worker's connection, naming the peer facts it received.
 * It is unset in production: a diagnostic that is always on would put per-connection identity data in the service log.
 */
export const PEER_DIAGNOSTIC_VARIABLE = 'DSH_BROKER_PEER_DIAGNOSTIC'

/** Host-side services of one active Assignment that the broker may invoke. */
export interface AssignmentServices {
  assignmentId: string
  ticketId: string
  generation: number
  /** The Ticket generation the Assignment belongs to (the sandbox generation fence). */
  ticketGeneration: number
  containerId: string
  /** The account the Assignment acts for; part of the caller principal and of the grant. */
  accountId: string
  expectedHostUid?: number
  git: SandboxGit
  /** Runs one allowlisted gh command; `scope` carries the head the request declared. */
  runGh(argv: readonly string[], stdin: string, scope?: { head?: string }): Promise<HostCommandResult>
  runLark(argv: readonly string[], stdin: string): Promise<HostCommandResult>
  /**
   * Resolves the automated review thread the request names (#153), deriving everything else from GitHub
   * under the grant's repository and the Ticket's head. Absent on a host that does not configure it, which
   * refuses every `review.thread` request rather than running one unbound.
   */
  resolveReviewThread?(request: ReviewThreadRequest): Promise<ReviewThreadOutcome>
}

export interface BrokerHost {
  assignment(assignmentId: string): AssignmentServices | undefined
  audit: BrokerAudit
  /**
   * Whether the peer diagnostic is on for this broker. Read once from `PEER_DIAGNOSTIC_VARIABLE` by the runtime and
   * passed in, so the broker and the helper it starts agree, and the helper's environment stays fixed.
   */
  peerDiagnostic?: boolean
  /** The host grant authority (K-11.1): current grant records, Ticket/Assignment state, and the grant each capability was issued for. */
  grants: GrantAuthority & { capabilityGrant?(capabilityNonce: string): { grantId: string; grantGeneration: number } | undefined }
  /** The host-owned replay cache of request nonces. */
  replay: GrantReplayCache
  /**
   * The dispatch authority (K-11.4). A broker without one refuses every operation: an allowed
   * decision must be able to mint and start a dispatch ticket, and there is no "check then dispatch".
   */
  dispatch?(): DispatchAuthority | undefined
  /**
   * How this broker derives the caller principal from the transport. The Worker mode verifies
   * the helper-reported peer against the attested container (SO_PEERCRED + cgroup); the host
   * (control-plane) mode verifies that the request came from the broker's own process and
   * accepts only a `coordinator` principal. Defaults to `worker`.
   */
  mode?: 'worker' | 'control-plane'
  report?: (message: string) => void
  now?: () => number
  capabilityTtlSeconds?: number
  /** Test hook: peer /proc reader. */
  readFile?: (path: string) => string
}

export interface HelperProcess {
  done: Promise<{ code: number | null }>
  kill(signal?: NodeJS.Signals): void
  stderrText?: () => string
}
export type HelperSpawner = (argv: string[], env: Record<string, string>) => HelperProcess

export interface BrokerOptions {
  layout: AssignmentLayout
  instanceId: string
  /** 32-byte secret used to sign capabilities. */
  secret: Buffer
  /** Absolute path of the host-only peer-identity helper daemon (`dsh-peer-helper`). */
  helperPath: string
  host: BrokerHost
  /** Test hook: replaces the helper spawner. */
  spawnHelper?: HelperSpawner
}

const defaultSpawnHelper: HelperSpawner = (argv, env) => {
  const child = spawn(argv[0]!, argv.slice(1), { env, cwd: '/', stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-8192) })
  return {
    done: new Promise(resolve => {
      child.on('close', code => resolve({ code }))
      child.on('error', () => resolve({ code: null }))
    }),
    kill: signal => { try { child.kill(signal) } catch { /* gone */ } },
    stderrText: () => stderr,
  }
}

function readHelperLine(socket: net.Socket, limit: number, timeoutMs: number): Promise<{ line: string; rest: Buffer } | undefined> {
  return new Promise(resolve => {
    let buffer = Buffer.alloc(0)
    const finish = (value: { line: string; rest: Buffer } | undefined): void => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('close', onClose)
      socket.off('error', onClose)
      socket.pause()
      resolve(value)
    }
    const timer = setTimeout(() => finish(undefined), timeoutMs)
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk])
      const newline = buffer.indexOf(0x0a)
      if (newline === -1) {
        if (buffer.length > limit) finish(undefined)
        return
      }
      finish({ line: buffer.subarray(0, newline).toString('utf8'), rest: buffer.subarray(newline + 1) })
    }
    const onClose = (): void => finish(undefined)
    socket.on('data', onData)
    socket.on('close', onClose)
    socket.on('error', onClose)
  })
}

async function* prefixedStream(rest: Buffer, socket: net.Socket): AsyncGenerator<Buffer> {
  if (rest.length > 0) yield rest
  for await (const chunk of socket) yield chunk as Buffer
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8'), b = Buffer.from(right, 'utf8')
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b)
}

/**
 * The operation's payload as the dispatch ticket's digest sees it. A git push is described by its
 * refspecs and its bundle size rather than by the bundle's bytes: the digest is computed from the header,
 * before the payload streams in, and the broker reads one request per connection.
 */
export function payloadTextOf(header: BrokerRequestHeader): string {
  const json = JSON.parse(JSON.stringify(header)) as Record<string, unknown>
  const { v: _v, capability: _capability, peer: _peer, ticket: _ticket, assignment: _assignment, grant: _grant, nonce: _nonce, ...operation } = json
  return JSON.stringify(operation)
}

/** The stable code an error carries, or `broker_error` for one that carries none. */
const errorCodeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && code.length > 0 ? code : 'broker_error'
}

/** A broker refusal carrying a stable reason code. */
export class BrokerRefusal extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'BrokerRefusal'
  }
}

/** The per-Assignment broker service. */
export class SandboxBroker {
  private server: net.Server | undefined
  private helper: HelperProcess | undefined
  private stopped = false
  private readonly secretHex: string

  constructor(private readonly options: BrokerOptions) {
    if (options.secret.length !== 32) throw new Error('The broker secret must be 32 bytes')
    this.secretHex = options.secret.toString('hex')
  }

  private get layout(): AssignmentLayout { return this.options.layout }

  /** The capability nonce of a capability this broker issued, which the host binds to its grant. */
  capabilityNonce(capability: string): string { return readCapability(capability, this.options.secret, this.now()).nonce }

  private now(): number { return this.options.host.now?.() ?? Date.now() }

  /** Starts the internal socket and spawns the peer-identity helper. */
  async start(): Promise<void> {
    if (this.stopped) throw new Error('The broker is stopped')
    ensurePrivateDirectory(this.layout.work, 0o700)
    ensurePrivateDirectory(this.layout.control, 0o700)
    ensurePrivateDirectory(this.layout.socketDirectory, 0o700)
    try { rmSync(this.layout.internalSocket, { force: true }) } catch { /* absent */ }
    const secretTemp = `${this.layout.helperSecret}.tmp`
    writeFileSync(secretTemp, `${this.secretHex}\n`, { mode: 0o600 })
    renameSync(secretTemp, this.layout.helperSecret)
    chmodSync(this.layout.helperSecret, 0o600)
    try { rmSync(this.layout.socketPath, { force: true }) } catch { /* absent */ }
    // allowHalfOpen: a Worker client may close its write side after sending a request; the broker
    // must still be able to write its response instead of Node ending the socket and raising EPIPE.
    this.server = net.createServer({ allowHalfOpen: true }, socket => {
      // A persistent error listener keeps an abrupt peer reset/EPIPE from becoming an uncaught exception.
      socket.on('error', (error: Error) => {
        try { this.options.host.report?.(`broker connection error: ${String(error)}`) } catch { /* never mask */ }
      })
      void this.handleConnection(socket)
    })
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(this.layout.internalSocket, () => resolve())
    })
    try { chmodSync(this.layout.internalSocket, 0o600) } catch { /* best effort */ }
    const spawner = this.options.spawnHelper ?? defaultSpawnHelper
    // The helper's environment is fixed, not inherited: only what it needs to run, plus the diagnostic when the
    // deployment named it, so a diagnostic run can reach the helper's own measurement and production never can.
    const diagnostic = this.options.host.peerDiagnostic === true
    this.helper = spawner([this.options.helperPath, this.layout.socketPath, this.layout.internalSocket, this.layout.helperSecret],
      { PATH: HOST_PATH, HOME: this.layout.control, LANG: 'C', LC_ALL: 'C', ...diagnostic ? { [PEER_DIAGNOSTIC_VARIABLE]: '1' } : {} })
    // Wait for the helper to publish its socket. The helper binds and listens on a private temporary
    // name and renames it to this path only after listen(), so the path appearing means the socket
    // already accepts connections (no ECONNREFUSED window).
    const deadline = Date.now() + 5000
    let exited: { code: number | null } | undefined
    void this.helper.done.then(outcome => { exited = outcome })
    while (!existsSync(this.layout.socketPath)) {
      // The helper's own diagnostics are read before `stop()`: stopping clears it, and the message must say what the
      // helper printed rather than nothing.
      if (exited !== undefined) {
        const failure = { socketPath: this.layout.socketPath, internalSocket: this.layout.internalSocket,
          socketDirectory: this.layout.socketDirectory, code: exited.code, stderr: this.helper?.stderrText?.() ?? '' }
        await this.stop()
        throw new Error(helperStartFailure(failure)
          ?? `The peer helper exited before creating its socket (code ${failure.code ?? 'null'}): ${failure.stderr}`)
      }
      if (Date.now() > deadline) {
        const stderr = this.helper?.stderrText?.() ?? ''
        await this.stop()
        throw new Error(`The peer helper did not create ${this.layout.socketPath}: ${stderr}`)
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }

  /** Stops the helper, the internal server and removes host-only control files. */
  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    const helper = this.helper
    this.helper = undefined
    if (helper) {
      helper.kill('SIGTERM')
      const outcome = await Promise.race([helper.done, new Promise<{ code: number | null }>(resolve => setTimeout(() => resolve({ code: null }), 2000))])
      if (outcome.code === null) helper.kill('SIGKILL')
      await helper.done.catch(() => undefined)
    }
    const server = this.server
    this.server = undefined
    if (server) await new Promise<void>(resolve => { try { server.close(() => resolve()) } catch { resolve() } })
    for (const path of [this.layout.internalSocket, this.layout.socketPath, this.layout.helperSecret]) {
      try { rmSync(path, { force: true }) } catch { /* absent */ }
    }
  }

  /**
   * Issues a signed capability for one Assignment generation, at most for the lifetime of the
   * grant it carries: the capability is the transport credential, the grant is the authority,
   * and an operation is authorized by the grant, never by the capability alone.
   */
  issueCapability(input: { ticketId: string; assignmentId: string; generation: number; containerId: string; expiresAt?: number
    grant: { grantId: string; grantGeneration: number } }): string {
    const ttl = this.options.host.capabilityTtlSeconds ?? DEFAULT_CAPABILITY_TTL_SECONDS
    const claims: CapabilityClaims = {
      v: 1, instanceId: this.options.instanceId, ticketId: input.ticketId, assignmentId: input.assignmentId,
      generation: input.generation, containerId: input.containerId, nonce: randomToken(16),
      expiresAt: input.expiresAt ?? this.now() + ttl * 1000,
      grant: { grantId: input.grant.grantId, grantGeneration: input.grant.grantGeneration },
    }
    return issueCapability(claims, this.options.secret)
  }

  /**
   * The scope a request's payload derives, which the grant must cover. The declared `scope` the
   * caller echoed is checked too, but it is never the source of truth: the repository, refs, head
   * and destination are derived here from the payload itself.
   */
  private derivedScope(header: BrokerRequestHeader, assignment: AssignmentServices): { scope: GrantScopeInput; refusal?: string } {
    switch (header.op) {
      case 'git.fetch': {
        const refs = header.refs && header.refs.length > 0 ? header.refs : assignment.git.fetchRefs()
        const outside = refs.find(ref => !header.scope.refs?.includes(ref))
        if (outside !== undefined) return { scope: {}, refusal: `the request scope does not declare the fetched ref ${outside}` }
        return { scope: { refs } }
      }
      case 'git.push': {
        const refs = header.refspecs.map(refspec => refspec.dst)
        const outside = refs.find(ref => !header.scope.refs?.includes(ref))
        if (outside !== undefined) return { scope: {}, refusal: `the request scope does not declare the pushed ref ${outside}` }
        return { scope: { refs } }
      }
      case 'gh': {
        const derived = ghRequestScope(header.argv)
        if (!derived.ok) return { scope: {}, refusal: derived.message }
        // The caller's echoed declaration is compared with the derived head in either spelling
        // (`fix` or `refs/heads/fix`); the derived, normalized head is what the grant is checked against.
        if (derived.scope.head !== undefined && header.scope.head !== undefined
          && header.scope.head.replace(/^refs\/heads\//, '') !== derived.scope.head.replace(/^refs\/heads\//, ''))
          return { scope: {}, refusal: 'the declared scope head differs from the head the payload names' }
        if (derived.scope.repository !== undefined && header.scope.repository !== undefined
          && header.scope.repository.toLowerCase() !== derived.scope.repository.toLowerCase())
          return { scope: {}, refusal: 'the declared scope repository differs from the repository the payload names' }
        return { scope: derived.scope }
      }
      case 'review.thread': {
        // Nothing in the request is an argv, ref, head or destination to derive: the operation names a pull request and
        // a comment, and the host binds both to the grant's repository and the Ticket's head when it reads them back
        // from GitHub (`resolveReviewThread`), refusing a pull request whose head is not the Ticket's own.
        return { scope: {} }
      }
      case 'lark': {
        const destination = header.argv[0]
        if (destination === undefined || header.scope.destination !== destination)
          return { scope: {}, refusal: 'the declared scope destination does not match the connector operation' }
        return { scope: { destination } }
      }
    }
  }

  /**
   * Derives the authenticated caller principal from the transport and returns it with the bound
   * Assignment. In Worker mode the peer must be inside the attested container; in the
   * control-plane mode the request comes from the broker's own host process.
   */
  private authenticate(helper: HelperHeader, header: BrokerRequestHeader, now: number):
  { ok: true; assignment: AssignmentServices; principal: CallerPrincipal; claims: CapabilityClaims } | { ok: false; code: string; message: string } {
    const claims = readCapability(header.capability, this.options.secret, now)
    if (claims.instanceId !== this.options.instanceId)
      throw new CapabilityError('capability_mismatch', 'The capability belongs to another broker instance')
    const assignment = this.options.host.assignment(claims.assignmentId)
    if (!assignment) throw new CapabilityError('capability_mismatch', 'No active Assignment for the request')
    verifyCapability(header.capability, this.options.secret, {
      instanceId: this.options.instanceId, ticketId: assignment.ticketId, assignmentId: assignment.assignmentId,
      generation: assignment.generation, containerId: assignment.containerId,
    }, now)
    // The capability names the grant it was issued for; a capability without one authorizes nothing.
    if (!claims.grant || claims.grant.grantId !== header.grant.grantId || claims.grant.grantGeneration !== header.grant.grantGeneration)
      throw new CapabilityError('capability_mismatch', 'The capability was not issued for this grant')
    if ((this.options.host.mode ?? 'worker') === 'control-plane') {
      // The host-plane broker is reached in process: its helper reports the calling peer, and a caller
      // inside the broker process reports the broker's pid. The helper's pid is the container-side pid
      // of a Worker peer, so this mode is a host-plane invariant only: a container socket is always a
      // different process (and in production a different broker instance in Worker mode).
      if (helper.pid !== process.pid) return { ok: false, code: 'principal_unknown', message: 'The host plane caller is not the broker process' }
      return { ok: true, assignment, claims, principal: { kind: 'coordinator', instanceId: this.options.instanceId, accountId: assignment.accountId } }
    }
    const peerInput: PeerIdentityInput = {
      pid: helper.pid, uid: helper.uid, gid: helper.gid,
      expectedHostUid: assignment.expectedHostUid ?? (process.getuid?.() ?? 0),
      containerId: assignment.containerId,
      ...this.options.host.readFile ? { readFile: this.options.host.readFile } : {},
      // From the helper's secret-authenticated header, which only the helper this broker started can write.
      ...helper.attestation !== undefined ? { attestation: helper.attestation } : {},
    }
    // The helper this broker starts always attests; a header without one did not come from it (or came from an older
    // helper), so the peer is refused rather than verified by a /proc read that races the client's exit.
    if (helper.attestation === undefined)
      return { ok: false, code: 'peer_identity_unreadable', message: 'The peer helper did not attest the peer at accept' }
    // With the diagnostic on, the same verification pass records why it refused (never a second read: a trace that
    // disagreed with the decision it explains would be useless). Off by default, and only peers of Worker connections.
    const diagnose = this.options.host.peerDiagnostic === true
    const { result: peer, steps } = diagnose ? tracePeerVerification(() => verifyPeerIdentity(peerInput)) : { result: verifyPeerIdentity(peerInput), steps: [] }
    if (!peer.ok) {
      if (diagnose)
        try { process.stderr.write(`dsh-broker peer refusal ${JSON.stringify({ code: peer.code, steps })}\n`) } catch { /* never mask */ }
      return { ok: false, code: peer.code, message: peer.message }
    }
    return { ok: true, assignment, claims, principal: { kind: 'worker', instanceId: this.options.instanceId, accountId: assignment.accountId } }
  }

  /**
   * Performs the external operation of one started request. Once the dispatch ticket is started the
   * operation runs exactly once: a throwing operation is a failure of an already-started call, which its
   * caller settles and never retries under the same ticket.
   */
  private async act(header: BrokerRequestHeader, assignment: AssignmentServices, opId: string | undefined, chunks: Buffer[],
    onPushInvoked: () => void, record: (outcome: ReviewThreadOutcome) => void = () => undefined): Promise<HostCommandResult> {
    switch (header.op) {
      case 'git.push': {
        // The bundle is complete and the ticket started: from here the push is an already-started call.
        onPushInvoked()
        return assignment.git.push(opId!, { refspecs: header.refspecs, ...header.lease ? { lease: header.lease } : {} })
      }
      case 'git.fetch': return assignment.git.fetch(header.refs)
      case 'gh': {
        return assignment.runGh(header.argv, Buffer.concat(chunks).toString('utf8'),
          header.scope.head !== undefined ? { head: header.scope.head } : undefined)
      }
      case 'lark': return assignment.runLark(header.argv, Buffer.concat(chunks).toString('utf8'))
      case 'review.thread': {
        if (!assignment.resolveReviewThread)
          throw new SandboxCommandError('review_thread_unavailable', 'This deployment does not configure the review-thread operation')
        const outcome = await assignment.resolveReviewThread({ task: header.task, pullNumber: header.pullNumber, commentId: header.commentId })
        record(outcome)
        return { code: outcome.allowed ? 0 : 1, stdout: JSON.stringify(outcome), stderr: '' }
      }
    }
  }

  private async handleConnection(socket: net.Socket): Promise<void> {
    let header: BrokerRequestHeader | undefined
    let assignment: AssignmentServices | undefined
    let acceptance: GrantAcceptance | undefined
    let principal: CallerPrincipal | undefined
    let opId: string | undefined
    let pushPrepared = false
    let pushInvoked = false
    /** The operation stopped without a trustworthy outcome: never settled, always reported as unknown. */
    let outcomeUnknown = false
    /** The dispatch authority and the ticket whose start was accepted: the linearization of this request. */
    let dispatch: DispatchAuthority | undefined
    let dispatchTicket: DispatchTicketRecord | undefined
    let operationDigest: string | undefined
    let authorizationRevision: number | undefined
    let linearizedAt: number | undefined
    let fencedBy: string | undefined
    let settledAt: number | undefined
    let started: { authority: DispatchAuthority; ticketId: string } | undefined
    let bundleStream: WriteStream | undefined
    let bundleError: Error | undefined
    let writtenBytes = 0
    let audited = false
    let authenticated = false
    /** What a `review.thread` attempt decided, for its audit row: set by `act` whichever way the operation ended. */
    let auditDetail: string | undefined
    let auditCode: string | undefined

    const audit = async (result: 'allow' | 'deny', code: string | undefined, exitCode?: number | null): Promise<void> => {
      if (audited) return
      audited = true
      try {
        await this.options.host.audit.append({
          at: new Date(linearizedAt ?? this.now()).toISOString(), op: header?.op ?? 'unknown', result,
          ...assignment ? { assignmentId: assignment.assignmentId, ticketId: assignment.ticketId, generation: assignment.generation } : {},
          ...principal ? { principal: { kind: principal.kind, accountId: principal.accountId } } : {},
          ...header ? { ticketGeneration: header.ticket.ticketGeneration, assignmentGeneration: header.assignment.assignmentGeneration,
            grantId: header.grant.grantId, grantGeneration: header.grant.grantGeneration, role: header.grant.role } : {},
          ...acceptance ? { grantRevision: acceptance.grant.revision } : {},
          ...authorizationRevision !== undefined ? { authorizationRevision } : {},
          ...dispatchTicket ? { dispatchTicketId: dispatchTicket.ticketId } : {},
          ...operationDigest !== undefined ? { operationDigest } : {},
          ...linearizedAt !== undefined ? { linearizedAt: new Date(linearizedAt).toISOString() } : {},
          ...settledAt !== undefined ? { settledAt: new Date(settledAt).toISOString() } : {},
          ...fencedBy !== undefined ? { fencedBy } : {},
          ...code !== undefined ? { code } : {}, ...exitCode !== undefined ? { exitCode } : {}, bytes: writtenBytes,
          ...auditDetail !== undefined ? { detail: auditDetail } : {},
        })
      } catch { /* audit failure never changes the decision */ }
    }
    const closeBundle = async (): Promise<void> => {
      const stream = bundleStream
      bundleStream = undefined
      if (!stream) return
      if (bundleError) {
        try { stream.destroy() } catch { /* closed */ }
        throw bundleError
      }
      await new Promise<void>((resolve, reject) => {
        stream.once('error', reject)
        stream.end(() => resolve())
      })
    }
    let response: BrokerResponse | undefined
    try {
      const helperLine = await readHelperLine(socket, 4096, 10_000)
      if (!helperLine) {
        socket.destroy()
        return
      }
      const helper = parseHelperHeader(helperLine.line)
      if (!helper || !constantTimeEquals(helper.secretHex, this.secretHex)) {
        // Unauthenticated helper: close without sending anything.
        socket.destroy()
        return
      }
      authenticated = true
      const chunks: Buffer[] = []
      await readBrokerRequest(prefixedStream(helperLine.rest, socket), {
        onHeader: async (value) => {
          header = value
          const now = this.now()
          // Steps 1–3: helper transport, the derived peer identity and the capability.
          const auth = this.authenticate(helper, value, now)
          if (!auth.ok) throw new BrokerRefusal(auth.code, auth.message)
          const claims = auth.claims
          assignment = auth.assignment
          principal = auth.principal
          const mismatch = principalRefusal(value.peer, auth.principal)
          if (mismatch) throw new BrokerRefusal(mismatch.code, mismatch.message)
          if (value.ticket.ticketId !== assignment.ticketId || value.assignment.assignmentId !== assignment.assignmentId)
            throw new BrokerRefusal('binding_stale', 'The request names another Ticket or Assignment than its capability')
          // Step 7's derivation runs before the grant is looked at, so the grant is always checked
          // against the scope the payload really has and never against the caller's declaration alone.
          const derived = this.derivedScope(value, assignment)
          if (derived.refusal !== undefined) throw new BrokerRefusal('grant_scope', derived.refusal)
          // Steps 4–8: claimed principal, current generations, the grant, role/operation/scope and the
          // nonce recorded last, so a refused request never consumes a nonce it was not entitled to.
          const capabilityGrant = this.options.host.grants.capabilityGrant?.(claims.nonce)
          dispatch = this.options.host.dispatch?.()
          if (!dispatch)
            throw new BrokerRefusal('authorization_stale', 'No dispatch authority is available; an operation starts only under an accepted dispatch ticket')
          // The ticket covers exactly this operation: its kind, its Assignment generation and its payload.
          operationDigest = operationDigestOf({ op: value.op, assignmentId: value.assignment.assignmentId,
            assignmentGeneration: value.assignment.assignmentGeneration, payload: payloadTextOf(value) })
          authorizationRevision = dispatch.options.current().revision
          const decision = bindGrant({
            instanceId: this.options.instanceId,
            principal: auth.principal,
            binding: { grantId: value.grant.grantId, grantGeneration: value.grant.grantGeneration, role: value.grant.role },
            ...requestBindingOf(value),
            nonce: value.nonce,
            capabilityNonce: claims.nonce,
            op: value.op,
            scope: derived.scope,
          }, { instanceId: this.options.instanceId, authenticated: auth.principal, now,
            authority: this.options.host.grants, replay: this.options.host.replay, scope: derived.scope,
            dispatch, operationDigest: operationDigest!,
            ...capabilityGrant !== undefined ? { capabilityGrant } : {} })
          if (!decision.ok) throw new BrokerRefusal(decision.code, decision.message)
          acceptance = decision
          dispatchTicket = decision.ticket
          opId = `${value.op === 'git.push' ? 'push' : value.op === 'git.fetch' ? 'fetch' : value.op}-${randomToken(8)}`
          if (value.op === 'git.push') {
            const prepared = assignment.git.preparePush(opId)
            pushPrepared = true
            // Stream the incoming bundle to the host-owned temp file asynchronously. The persistent
            // error listener records ENOSPC/EIO instead of letting an unhandled stream error crash the broker.
            const stream: WriteStream = createWriteStream(prepared.bundlePath, { flags: 'wx', mode: 0o600 })
            bundleStream = stream
            stream.on('error', (error: Error) => {
              bundleError = error
              try { this.options.host.report?.(`bundle write error: ${error.message}`) } catch { /* never mask */ }
            })
            await new Promise<void>((resolve, reject) => {
              stream.once('open', () => resolve())
              stream.once('error', reject)
            })
          }
        },
        onPayload: async (chunk) => {
          writtenBytes += chunk.length
          if (bundleStream) {
            if (bundleError) throw bundleError
            if (!bundleStream.write(chunk)) {
              await new Promise<void>((resolve, reject) => {
                const onDrain = (): void => { cleanup(); resolve() }
                const onError = (error: Error): void => { cleanup(); reject(error) }
                const cleanup = (): void => {
                  bundleStream?.off('drain', onDrain)
                  bundleStream?.off('error', onError)
                }
                bundleStream!.once('drain', onDrain)
                bundleStream!.once('error', onError)
              })
            }
            return
          }
          chunks.push(chunk)
        },
      })
      await closeBundle()
      // The binding was accepted at the point of use above; nothing the caller sent since can
      // change which Assignment, Ticket or grant this dispatch runs under.
      // ADR §6.2.2 step 2: the operation starts only when the dispatch authority accepts the ticket
      // minted for this decision. That commit is the linearization point: a revocation that committed
      // first refuses here, and a revocation that commits later observes this operation as started.
      const ticket = dispatchTicket
      if (!dispatch || !ticket)
        throw new BrokerRefusal('authorization_stale', 'The allowed decision minted no dispatch ticket, so the operation cannot start')
      let start
      try {
        start = dispatch.start({ nonce: ticket.nonce, operationDigest: operationDigest! })
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        throw new BrokerRefusal(typeof code === 'string' ? code : 'authorization_stale',
          error instanceof Error ? error.message : String(error))
      }
      started = { authority: dispatch, ticketId: start.ticket.ticketId }
      linearizedAt = start.linearizedAt
      fencedBy = start.ticket.fencedBy
      let reviewOutcome: ReviewThreadOutcome | undefined
      const outcome = await this.act(header!, assignment!, opId, chunks, () => { pushInvoked = true }, value => { reviewOutcome = value })
        .then(result => ({ ok: true as const, result }), (error: unknown) => ({ ok: false as const, error }))
      // A review-thread attempt carries its own decision in the audit row, whichever way the operation ended.
      if (reviewOutcome !== undefined) {
        auditDetail = auditDetailOf(reviewOutcome)
        if (!reviewOutcome.allowed) auditCode = reviewThreadRefusal(reviewOutcome)
      }
      settledAt = this.now()
      const settled = started.authority.settle(started.ticketId, outcome.ok
        ? { ok: true }
        : { ok: false, failure: outcome.error instanceof Error ? outcome.error.message : String(outcome.error) })
      if (settled?.fencedBy !== undefined) fencedBy = settled.fencedBy
      if (!outcome.ok) {
        // The ticket was already started, so the failure is settled as a failure of a started call. It is
        // reported as an unknown outcome unless the payload was refused before the external command ran
        // (the K-11.2 allowlist runs inside the gh mediator, so its refusal is that case).
        outcomeUnknown = errorCodeOf(outcome.error) !== 'gh_operation_refused'
        throw outcome.error
      }
      await audit('allow', auditCode, outcome.result.code)
      response = { ok: true, exitCode: outcome.result.code, stdout: outcome.result.stdout, stderr: outcome.result.stderr }
    } catch (error) {
      if (bundleStream) {
        try { bundleStream.destroy() } catch { /* closed */ }
        bundleStream = undefined
      }
      if (pushPrepared && !pushInvoked && assignment && opId) {
        try { assignment.git.abortPush(opId) } catch { /* best effort */ }
      }
      const errorCode = errorCodeOf(error)
      const message = error instanceof Error ? error.message : String(error)
      response = { ok: false, error: { code: errorCode, message, ...outcomeUnknown ? { outcome: 'unknown' as const } : {} } }
      try { this.options.host.report?.(`broker refused ${header?.op ?? 'request'}: ${errorCode}: ${message}`) } catch { /* never mask */ }
      // A refused payload never ran, so it is a plain policy denial; a started call that threw is reported
      // with its own code and flagged as an unknown outcome, and one that ran is settled as allow.
      await audit(outcomeUnknown ? 'allow' : 'deny', auditCode ?? errorCode)
    }
    if (bundleStream) {
      try { bundleStream.destroy() } catch { /* closed */ }
    }
    if (authenticated) {
      try {
        const frame = encodeBrokerResponse(response ?? { ok: false, error: { code: 'broker_error', message: 'The broker produced no response' } })
        // Bound how long a peer may keep a half-open connection after its response.
        socket.setTimeout(10_000, () => { socket.destroy() })
        // The persistent socket error listener above turns a peer reset into a reported event, never an uncaught EPIPE.
        socket.end(frame)
      } catch {
        socket.destroy()
      }
    }
  }
}
