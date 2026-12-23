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
import { ghRequestScope, type HostCommandResult } from './commands.ts'
import type { AssignmentLayout } from './layout.ts'
import { BrokerAudit, ensurePrivateDirectory } from './records.ts'
import type { SandboxGit } from './git.ts'
import { HOST_PATH } from './environment.ts'

export const HELPER_MAGIC = 'DSHBHELPER1'
export const DEFAULT_CAPABILITY_TTL_SECONDS = 12 * 3600

/** Header written by the peer helper before the request bytes. */
export interface HelperHeader { secretHex: string; pid: number; uid: number; gid: number }

/** Parses `DSHBHELPER1 <secret> <pid> <uid> <gid>`. */
export function parseHelperHeader(line: string): HelperHeader | undefined {
  const match = /^DSHBHELPER1 ([0-9a-f]{32,128}) (\d{1,10}) (\d{1,10}) (\d{1,10})$/.exec(line.trim())
  if (!match) return undefined
  return { secretHex: match[1]!, pid: Number(match[2]), uid: Number(match[3]), gid: Number(match[4]) }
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

function readStat(pid: number, readFile: (path: string) => string): { state: string; starttime: string } | 'gone' | 'unreadable' {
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
}

/**
 * Verifies that the kernel-reported peer process is inside the attested
 * Assignment container: PID/starttime is bracketed around the cgroup read, the
 * cgroup visibly names the container's scope, and the peer uid equals the
 * expected host uid. Any ambiguity fails closed.
 */
export function verifyPeerIdentity(input: PeerIdentityInput): PeerVerification {
  if (!Number.isInteger(input.pid) || input.pid <= 0) return { ok: false, code: 'peer_not_found', message: 'The peer process does not exist' }
  if (!/^[0-9a-f]{64}$/.test(input.containerId)) return { ok: false, code: 'peer_not_in_container', message: 'The Assignment has no valid container id' }
  const readFile = input.readFile ?? (path => readFileSync(path, 'utf8'))
  const before = readStat(input.pid, readFile)
  if (before === 'gone') return { ok: false, code: 'peer_not_found', message: 'The peer process has exited' }
  if (before === 'unreadable') return { ok: false, code: 'peer_identity_unreadable', message: 'The peer process identity is unreadable' }
  if (before.state === 'Z' || before.state === 'X') return { ok: false, code: 'peer_not_found', message: 'The peer process is not running' }
  let cgroup: string
  try {
    cgroup = readFile(`/proc/${input.pid}/cgroup`)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ESRCH' || code === 'ENOTDIR'
      ? { ok: false, code: 'peer_not_found', message: 'The peer process has exited' }
      : { ok: false, code: 'peer_identity_unreadable', message: 'The peer process cgroup is unreadable' }
  }
  if (!cgroupNamesContainer(cgroup, input.containerId))
    return { ok: false, code: 'peer_not_in_container', message: 'The peer process is not inside the attested Assignment container' }
  const after = readStat(input.pid, readFile)
  if (after === 'gone') return { ok: false, code: 'peer_not_found', message: 'The peer process has exited' }
  if (after === 'unreadable') return { ok: false, code: 'peer_identity_unreadable', message: 'The peer process identity is unreadable' }
  if (after.starttime !== before.starttime) return { ok: false, code: 'peer_changed', message: 'The peer process changed during identity verification' }
  if (input.uid !== input.expectedHostUid) return { ok: false, code: 'peer_uid_mismatch', message: 'The peer process runs as an unexpected host user' }
  return { ok: true, starttime: before.starttime, cgroup }
}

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
  /** Runs one allowlisted gh command; `scope` carries the head the request declared, for target checks. */
  runGh(argv: readonly string[], stdin: string, scope?: { head?: string }): Promise<HostCommandResult>
  runLark(argv: readonly string[], stdin: string): Promise<HostCommandResult>
}

export interface BrokerHost {
  assignment(assignmentId: string): AssignmentServices | undefined
  audit: BrokerAudit
  /** The host grant authority (K-11.1): current grant records, Ticket/Assignment state, and the grant each capability was issued for. */
  grants: GrantAuthority & { capabilityGrant?(capabilityNonce: string): { grantId: string; grantGeneration: number } | undefined }
  /** The host-owned replay cache of request nonces. */
  replay: GrantReplayCache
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
    this.helper = spawner([this.options.helperPath, this.layout.socketPath, this.layout.internalSocket, this.layout.helperSecret],
      { PATH: HOST_PATH, HOME: this.layout.control, LANG: 'C', LC_ALL: 'C' })
    // Wait for the helper to publish its socket. The helper binds and listens on a private temporary
    // name and renames it to this path only after listen(), so the path appearing means the socket
    // already accepts connections (no ECONNREFUSED window).
    const deadline = Date.now() + 5000
    let exited: { code: number | null } | undefined
    void this.helper.done.then(outcome => { exited = outcome })
    while (!existsSync(this.layout.socketPath)) {
      if (exited !== undefined) {
        await this.stop()
        throw new Error(`The peer helper exited before creating its socket (code ${exited.code ?? 'null'}): ${this.helper?.stderrText?.() ?? ''}`)
      }
      if (Date.now() > deadline) {
        await this.stop()
        throw new Error(`The peer helper did not create ${this.layout.socketPath}: ${this.helper?.stderrText?.() ?? ''}`)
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
    const peer = verifyPeerIdentity({
      pid: helper.pid, uid: helper.uid, gid: helper.gid,
      expectedHostUid: assignment.expectedHostUid ?? (process.getuid?.() ?? 0),
      containerId: assignment.containerId,
      ...this.options.host.readFile ? { readFile: this.options.host.readFile } : {},
    })
    if (!peer.ok) return { ok: false, code: peer.code, message: peer.message }
    return { ok: true, assignment, claims, principal: { kind: 'worker', instanceId: this.options.instanceId, accountId: assignment.accountId } }
  }

  private async handleConnection(socket: net.Socket): Promise<void> {
    let header: BrokerRequestHeader | undefined
    let assignment: AssignmentServices | undefined
    let acceptance: GrantAcceptance | undefined
    let principal: CallerPrincipal | undefined
    let opId: string | undefined
    let pushPrepared = false
    let pushInvoked = false
    let bundleStream: WriteStream | undefined
    let bundleError: Error | undefined
    let writtenBytes = 0
    let audited = false
    let authenticated = false
    const audit = async (result: 'allow' | 'deny', code: string | undefined, exitCode?: number | null): Promise<void> => {
      if (audited) return
      audited = true
      try {
        await this.options.host.audit.append({
          at: new Date(this.now()).toISOString(), op: header?.op ?? 'unknown', result,
          ...assignment ? { assignmentId: assignment.assignmentId, ticketId: assignment.ticketId, generation: assignment.generation } : {},
          ...principal ? { principal: { kind: principal.kind, accountId: principal.accountId } } : {},
          ...header ? { ticketGeneration: header.ticket.ticketGeneration, assignmentGeneration: header.assignment.assignmentGeneration,
            grantId: header.grant.grantId, grantGeneration: header.grant.grantGeneration, role: header.grant.role } : {},
          ...acceptance ? { grantRevision: acceptance.grant.revision } : {},
          ...code !== undefined ? { code } : {}, ...exitCode !== undefined ? { exitCode } : {}, bytes: writtenBytes,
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
            ...capabilityGrant !== undefined ? { capabilityGrant } : {} })
          if (!decision.ok) throw new BrokerRefusal(decision.code, decision.message)
          acceptance = decision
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
      switch (header!.op) {
        case 'git.push': {
          pushInvoked = true
          const result = await assignment!.git.push(opId!, { refspecs: header!.refspecs, ...header!.lease ? { lease: header!.lease } : {} })
          response = { ok: true, exitCode: result.code, stdout: result.stdout, stderr: result.stderr }
          await audit('allow', undefined, result.code)
          break
        }
        case 'git.fetch': {
          const result = await assignment!.git.fetch(header!.refs)
          response = { ok: true, exitCode: result.code, stdout: result.stdout, stderr: result.stderr }
          await audit('allow', undefined, result.code)
          break
        }
        case 'gh': {
          const result = await assignment!.runGh(header!.argv, Buffer.concat(chunks).toString('utf8'),
            header!.scope.head !== undefined ? { head: header!.scope.head } : undefined)
          response = { ok: true, exitCode: result.code, stdout: result.stdout, stderr: result.stderr }
          await audit('allow', undefined, result.code)
          break
        }
        case 'lark': {
          const result = await assignment!.runLark(header!.argv, Buffer.concat(chunks).toString('utf8'))
          response = { ok: true, exitCode: result.code, stdout: result.stdout, stderr: result.stderr }
          await audit('allow', undefined, result.code)
          break
        }
      }
    } catch (error) {
      if (bundleStream) {
        try { bundleStream.destroy() } catch { /* closed */ }
        bundleStream = undefined
      }
      if (pushPrepared && !pushInvoked && assignment && opId) {
        try { assignment.git.abortPush(opId) } catch { /* best effort */ }
      }
      const code = (error as { code?: unknown } | null)?.code
      const errorCode = typeof code === 'string' ? code : 'broker_error'
      const message = error instanceof Error ? error.message : String(error)
      response = { ok: false, error: { code: errorCode, message } }
      try { this.options.host.report?.(`broker refused ${header?.op ?? 'request'}: ${errorCode}: ${message}`) } catch { /* never mask */ }
      await audit('deny', errorCode)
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
