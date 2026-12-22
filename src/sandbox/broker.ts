/**
 * Per-Assignment U16-C broker.
 *
 * The broker listens on a host-only internal Unix socket; the host-only
 * peer-identity helper daemon accepts the container-facing socket, captures
 * SO_PEERCRED, and forwards each connection with a fixed header naming the
 * kernel peer credentials. The broker verifies the helper secret, the
 * per-Assignment capability, the Assignment ledger record, and that the peer
 * process is inside the attested container's cgroup before dispatching an
 * allowlisted operation. Every request is audited.
 *
 * One request per connection: the broker sends one response frame and closes.
 */
import { spawn } from 'node:child_process'
import { chmodSync, createWriteStream, existsSync, readFileSync, renameSync, rmSync, writeFileSync, type WriteStream } from 'node:fs'
import net from 'node:net'
import { timingSafeEqual } from 'node:crypto'
import { CapabilityError, encodeBrokerResponse, issueCapability, randomToken, readBrokerRequest, readCapability, verifyCapability,
  type BrokerRequestHeader, type BrokerResponse, type CapabilityClaims } from './protocol.ts'
import type { AssignmentLayout } from './layout.ts'
import { BrokerAudit, ensurePrivateDirectory } from './records.ts'
import type { HostCommandResult } from './commands.ts'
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
  containerId: string
  expectedHostUid?: number
  git: SandboxGit
  runGh(argv: readonly string[], stdin: string): Promise<HostCommandResult>
  runLark(argv: readonly string[], stdin: string): Promise<HostCommandResult>
}

export interface BrokerHost {
  assignment(assignmentId: string): AssignmentServices | undefined
  audit: BrokerAudit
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

  /** Issues a signed capability for one Assignment generation. */
  issueCapability(input: { ticketId: string; assignmentId: string; generation: number; containerId: string; expiresAt?: number }): string {
    const ttl = this.options.host.capabilityTtlSeconds ?? DEFAULT_CAPABILITY_TTL_SECONDS
    const claims: CapabilityClaims = {
      v: 1, instanceId: this.options.instanceId, ticketId: input.ticketId, assignmentId: input.assignmentId,
      generation: input.generation, containerId: input.containerId, nonce: randomToken(16),
      expiresAt: input.expiresAt ?? this.now() + ttl * 1000,
    }
    return issueCapability(claims, this.options.secret)
  }

  private async handleConnection(socket: net.Socket): Promise<void> {
    let header: BrokerRequestHeader | undefined
    let assignment: AssignmentServices | undefined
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
          const claims = readCapability(value.capability, this.options.secret, now)
          if (claims.instanceId !== this.options.instanceId)
            throw new CapabilityError('capability_mismatch', 'The capability belongs to another broker instance')
          assignment = this.options.host.assignment(claims.assignmentId)
          if (!assignment) throw new CapabilityError('capability_mismatch', `No active Assignment ${claims.assignmentId}`)
          verifyCapability(value.capability, this.options.secret, {
            instanceId: this.options.instanceId, ticketId: assignment.ticketId, assignmentId: assignment.assignmentId,
            generation: assignment.generation, containerId: assignment.containerId,
          }, now)
          const peer = verifyPeerIdentity({
            pid: helper.pid, uid: helper.uid, gid: helper.gid,
            expectedHostUid: assignment.expectedHostUid ?? (process.getuid?.() ?? 0),
            containerId: assignment.containerId,
            ...this.options.host.readFile ? { readFile: this.options.host.readFile } : {},
          })
          if (!peer.ok) throw new BrokerRefusal(peer.code, peer.message)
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
          const result = await assignment!.runGh(header!.argv, Buffer.concat(chunks).toString('utf8'))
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
