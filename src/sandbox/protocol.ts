/**
 * Wire protocol and capability tokens for the per-Assignment U16-C broker.
 *
 * Request framing (Worker container -> broker, through the host peer-identity helper):
 *   4 bytes  magic `DSHB`
 *   4 bytes  big-endian header length (at most 64 KiB)
 *   N bytes  UTF-8 JSON header ({ v, capability, peer, ticket, assignment, grant, nonce, scope, op, ... })
 *   P bytes  optional raw payload (git bundle for `git.push`, stdin for `gh`/`lark`),
 *             streamed straight to a host-owned temp file by the broker
 *
 * Protocol version 2 (ADR section 6.2.1, #119): every request carries the authenticated caller
 * principal, the Ticket/Assignment identity and generation, the grant binding, a fresh request
 * nonce and the operation scope, and the broker checks that binding at the point of use.
 *
 * One request per connection: a second request on the same connection is refused.
 * Responses are 4 bytes big-endian JSON length followed by UTF-8 JSON.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { MAX_BUNDLE_BYTES } from './bundle.ts'
import type { GrantRole, PrincipalKind } from './grant.ts'

export const REQUEST_MAGIC = Buffer.from('DSHB', 'latin1')
export const MAX_HEADER_BYTES = 64 * 1024
export const MAX_STDIN_BYTES = 1024 * 1024
export const MAX_RESPONSE_STREAM_BYTES = 1024 * 1024
export const MAX_ARGS = 256
export const MAX_ARG_BYTES = 8192
export const MAX_CAPABILITY_BYTES = 4096
/** The protocol version this build emits and accepts; version 1 requests are refused. */
export const PROTOCOL_VERSION = 2 as const

export interface GitPushRefspec { src: string; dst: string }
export interface GitPushLease { ref: string; expected: string }

/** The caller principal a request claims; the broker compares it with the derived peer identity. */
export interface ClaimedPrincipal { kind: PrincipalKind; instanceId: string; accountId: string }

/** The Ticket/Assignment identity and generation a request is bound to. */
export interface RequestBinding {
  ticketId: string
  ticketGeneration: number
  assignmentId: string
  assignmentGeneration: number
}

/** The grant a request names and the role it asks to act in. */
export interface RequestGrant { grantId: string; grantGeneration: number; role: GrantRole }

/** The scope a request declares; the broker evaluates it, and the payload's derived scope, against the grant. */
export interface RequestScope { repository?: string; refs?: string[]; head?: string; destination?: string }

/** Fields every broker request carries (ADR §6.2.1 normative envelope). */
export interface BrokerRequestEnvelope {
  v: typeof PROTOCOL_VERSION
  /** The per-Assignment capability (C-2). */
  capability: string
  /** The claimed caller principal. */
  peer: ClaimedPrincipal
  /** The Ticket and Assignment identity and generations. */
  ticket: { ticketId: string; ticketGeneration: number }
  assignment: { assignmentId: string; assignmentGeneration: number }
  /** The grant named by the caller and the role it asks for. */
  grant: RequestGrant
  /** A fresh per-request nonce; a reuse within the Assignment generation is a replay. */
  nonce: string
  /** The declared operation scope, echoed with the request. */
  scope: RequestScope
}

export type BrokerRequestHeader =
  | (BrokerRequestEnvelope & { op: 'git.fetch'; refs?: string[] })
  | (BrokerRequestEnvelope & { op: 'git.push'; refspecs: GitPushRefspec[]; lease?: GitPushLease; bundleBytes: number })
  | (BrokerRequestEnvelope & { op: 'gh'; argv: string[]; stdinBytes?: number })
  | (BrokerRequestEnvelope & { op: 'lark'; argv: string[]; stdinBytes?: number })
  | (BrokerRequestEnvelope & ReviewThreadOperation)

/**
 * The review-thread operation (#153): the Worker names only the root review comment of the thread it wants
 * resolved. There is no document, endpoint, variable or argv in the request, so a Worker cannot turn it into
 * another GraphQL operation; the pull request, the thread id and the mutation come from the host's own read.
 */
export interface ReviewThreadOperation {
  op: 'review.thread'
  task: string
  pullNumber: number
  commentId: number
}

/** The header of a `review.thread` request, narrowed from a parsed header. */
export interface ReviewThreadRequestHeader extends BrokerRequestEnvelope, ReviewThreadOperation {}

const REVIEW_TASK = /^[a-z][a-z0-9-]{0,63}$/
const POSITIVE_ID = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0

/** The binding fields of a parsed header, in the form the grant check consumes. */
export function requestBindingOf(header: BrokerRequestHeader): RequestBinding {
  return { ticketId: header.ticket.ticketId, ticketGeneration: header.ticket.ticketGeneration,
    assignmentId: header.assignment.assignmentId, assignmentGeneration: header.assignment.assignmentGeneration }
}

/** A malformed or refused request frame. */
export class ProtocolError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'ProtocolError'
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function stringArray(value: unknown, name: string, min = 0): string[] {
  if (!Array.isArray(value)) throw new ProtocolError('invalid_request', `${name} must be an array`)
  if (value.length < min || value.length > MAX_ARGS) throw new ProtocolError('invalid_request', `${name} has ${value.length} entries`)
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > MAX_ARG_BYTES || item.includes('\0'))
      throw new ProtocolError('invalid_request', `${name} contains an invalid entry`)
  }
  return value as string[]
}

const MAX_NONCE_BYTES = 128

const ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,128}$/
const NONCE_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

function idField(value: unknown, name: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new ProtocolError('invalid_request', `The request ${name} is missing or invalid`)
  return value
}

function generationField(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1_000_000)
    throw new ProtocolError('invalid_request', `The request ${name} is missing or invalid`)
  return value
}

function objectField(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ProtocolError('invalid_request', `The request ${name} is missing or invalid`)
  return value
}

/** Parses the caller principal, the Ticket/Assignment binding, the grant and the nonce of a v2 request. */
function parseEnvelope(value: Record<string, unknown>): BrokerRequestEnvelope {
  if (value.v !== PROTOCOL_VERSION) throw new ProtocolError('invalid_request', 'Unsupported protocol version')
  if (typeof value.capability !== 'string' || value.capability.length === 0 || value.capability.length > MAX_CAPABILITY_BYTES)
    throw new ProtocolError('invalid_request', 'The request capability is missing or invalid')
  const peer = objectField(value.peer, 'peer')
  if (peer.kind !== 'worker' && peer.kind !== 'coordinator') throw new ProtocolError('invalid_request', 'The request peer kind is missing or invalid')
  const ticket = objectField(value.ticket, 'ticket')
  const assignment = objectField(value.assignment, 'assignment')
  const grant = objectField(value.grant, 'grant')
  if (grant.role !== 'worker-tool' && grant.role !== 'control-plane') throw new ProtocolError('invalid_request', 'The request grant role is missing or invalid')
  if (typeof value.nonce !== 'string' || value.nonce.length > MAX_NONCE_BYTES || !NONCE_PATTERN.test(value.nonce))
    throw new ProtocolError('invalid_request', 'The request nonce is missing or invalid')
  const scope = value.scope === undefined ? {} : objectField(value.scope, 'scope')
  if (scope.repository !== undefined && (typeof scope.repository !== 'string' || !REPOSITORY.test(scope.repository)))
    throw new ProtocolError('invalid_request', 'The request scope repository is invalid')
  if (scope.head !== undefined && (typeof scope.head !== 'string' || scope.head.length === 0 || scope.head.length > MAX_ARG_BYTES))
    throw new ProtocolError('invalid_request', 'The request scope head is invalid')
  if (scope.destination !== undefined && (typeof scope.destination !== 'string' || scope.destination.length === 0 || scope.destination.length > MAX_ARG_BYTES))
    throw new ProtocolError('invalid_request', 'The request scope destination is invalid')
  const refs = scope.refs === undefined ? undefined : stringArray(scope.refs, 'scope.refs')
  return {
    v: PROTOCOL_VERSION,
    capability: value.capability,
    peer: { kind: peer.kind, instanceId: idField(peer.instanceId, 'peer.instanceId'), accountId: idField(peer.accountId, 'peer.accountId') },
    ticket: { ticketId: idField(ticket.ticketId, 'ticket.ticketId'), ticketGeneration: generationField(ticket.ticketGeneration, 'ticket.ticketGeneration') },
    assignment: { assignmentId: idField(assignment.assignmentId, 'assignment.assignmentId'),
      assignmentGeneration: generationField(assignment.assignmentGeneration, 'assignment.assignmentGeneration') },
    grant: { grantId: idField(grant.grantId, 'grant.grantId'), grantGeneration: generationField(grant.grantGeneration, 'grant.grantGeneration'), role: grant.role },
    nonce: value.nonce,
    scope: {
      ...scope.repository !== undefined ? { repository: scope.repository } : {},
      ...refs !== undefined ? { refs } : {},
      ...scope.head !== undefined ? { head: scope.head } : {},
      ...scope.destination !== undefined ? { destination: scope.destination } : {},
    },
  }
}

/** Validates a parsed header and returns the exact number of payload bytes it declares. */
export function parseBrokerRequestHeader(value: unknown): { header: BrokerRequestHeader; payloadBytes: number } {
  if (!isRecord(value)) throw new ProtocolError('invalid_request', 'The request header must be an object')
  const envelope = parseEnvelope(value)
  switch (value.op) {
    case 'git.fetch': {
      if (value.refs !== undefined && stringArray(value.refs, 'refs').length > 32) throw new ProtocolError('invalid_request', 'Too many refs')
      const refs = value.refs === undefined ? undefined : stringArray(value.refs, 'refs')
      return { header: { ...envelope, op: 'git.fetch', ...refs ? { refs } : {} }, payloadBytes: 0 }
    }
    case 'git.push': {
      if (!Array.isArray(value.refspecs) || value.refspecs.length === 0 || value.refspecs.length > 32)
        throw new ProtocolError('invalid_request', 'git.push needs 1 to 32 refspecs')
      const refspecs: GitPushRefspec[] = value.refspecs.map((item) => {
        if (!isRecord(item) || typeof item.src !== 'string' || typeof item.dst !== 'string' || item.src.length === 0
          || !item.dst.startsWith('refs/heads/') || item.dst.length > MAX_ARG_BYTES)
          throw new ProtocolError('invalid_request', 'Invalid refspec')
        return { src: item.src, dst: item.dst }
      })
      let lease: GitPushLease | undefined
      if (value.lease !== undefined) {
        if (!isRecord(value.lease) || typeof value.lease.ref !== 'string' || !value.lease.ref.startsWith('refs/heads/')
          || typeof value.lease.expected !== 'string' || !/^([0-9a-f]{40})?$/.test(value.lease.expected))
          throw new ProtocolError('invalid_request', 'Invalid force-with-lease')
        lease = { ref: value.lease.ref, expected: value.lease.expected }
      }
      if (typeof value.bundleBytes !== 'number' || !Number.isInteger(value.bundleBytes) || value.bundleBytes < 1)
        throw new ProtocolError('invalid_request', 'bundleBytes must be a positive integer')
      if (value.bundleBytes > MAX_BUNDLE_BYTES) throw new ProtocolError('bundle_too_large', `The bundle exceeds ${MAX_BUNDLE_BYTES} bytes`)
      return { header: { ...envelope, op: 'git.push', refspecs, ...lease ? { lease } : {}, bundleBytes: value.bundleBytes }, payloadBytes: value.bundleBytes }
    }
    case 'gh':
    case 'lark': {
      const argv = stringArray(value.argv, 'argv', 1)
      const stdinBytes = value.stdinBytes
      if (stdinBytes !== undefined && (typeof stdinBytes !== 'number' || !Number.isInteger(stdinBytes) || stdinBytes < 0 || stdinBytes > MAX_STDIN_BYTES))
        throw new ProtocolError('invalid_request', 'stdinBytes is invalid')
      return { header: { ...envelope, op: value.op, argv, ...stdinBytes !== undefined ? { stdinBytes } : {} }, payloadBytes: stdinBytes ?? 0 }
    }
    case 'review.thread': {
      if (typeof value.task !== 'string' || !REVIEW_TASK.test(value.task))
        throw new ProtocolError('invalid_request', 'The review-thread task is missing or invalid')
      // Comment ids are GitHub's numeric ids; a zero or negative one can name no thread, so it is refused here.
      if (!POSITIVE_ID(value.pullNumber)) throw new ProtocolError('invalid_request', 'pullNumber is missing or invalid')
      if (!POSITIVE_ID(value.commentId)) throw new ProtocolError('invalid_request', 'commentId is missing or invalid')
      return { header: { ...envelope, op: 'review.thread', task: value.task, pullNumber: value.pullNumber, commentId: value.commentId }, payloadBytes: 0 }
    }
    default:
      throw new ProtocolError('invalid_request', `Unknown broker operation: ${String(value.op)}`)
  }
}

/** Encodes one broker request with its optional raw payload. */
export function encodeBrokerRequest(header: BrokerRequestHeader, payload?: Uint8Array): Buffer {
  const { header: parsed, payloadBytes } = parseBrokerRequestHeader(header)
  if (payloadBytes === 0 && payload !== undefined && payload.length > 0) throw new ProtocolError('invalid_request', 'This operation takes no payload')
  if (payloadBytes > 0 && (payload === undefined || payload.length !== payloadBytes)) throw new ProtocolError('invalid_request', 'Payload length differs from the header')
  const json = Buffer.from(JSON.stringify(parsed), 'utf8')
  if (json.length > MAX_HEADER_BYTES) throw new ProtocolError('invalid_request', 'The request header is too large')
  const prefix = Buffer.alloc(8)
  REQUEST_MAGIC.copy(prefix, 0)
  prefix.writeUInt32BE(json.length, 4)
  return payload === undefined || payload.length === 0 ? Buffer.concat([prefix, json]) : Buffer.concat([prefix, json, Buffer.from(payload)])
}

export interface ReadRequestOptions {
  /** Called after the header is parsed and before any payload byte is read; may refuse by throwing. */
  onHeader?: (header: BrokerRequestHeader) => void | Promise<void>
  /** Receives payload bytes in order as they arrive; used to stream a bundle to a host-owned temp file. */
  onPayload?: (chunk: Buffer) => void | Promise<void>
  maxHeaderBytes?: number
}

/** Incremental request reader over any async byte stream (a net.Socket is one). */
export async function readBrokerRequest(stream: AsyncIterable<Buffer>, options: ReadRequestOptions = {}): Promise<{ header: BrokerRequestHeader; payloadBytes: number }> {
  const maxHeaderBytes = options.maxHeaderBytes ?? MAX_HEADER_BYTES
  let pending: Buffer = Buffer.alloc(0)
  const iterator = stream[Symbol.asyncIterator]()
  const pull = async (): Promise<boolean> => {
    const next = await iterator.next()
    if (next.done) return false
    const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value)
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
    return true
  }
  while (pending.length < 8) if (!await pull()) throw new ProtocolError('truncated_request', 'The request ended before its header')
  if (!pending.subarray(0, 4).equals(REQUEST_MAGIC)) throw new ProtocolError('invalid_request', 'The request magic is wrong')
  const headerLength = pending.readUInt32BE(4)
  if (headerLength > maxHeaderBytes) throw new ProtocolError('invalid_request', 'The request header exceeds its size limit')
  while (pending.length < 8 + headerLength) if (!await pull()) throw new ProtocolError('truncated_request', 'The request ended inside its header')
  let parsed: unknown
  try {
    parsed = JSON.parse(pending.subarray(8, 8 + headerLength).toString('utf8'))
  } catch {
    throw new ProtocolError('invalid_request', 'The request header is not valid JSON')
  }
  const { header, payloadBytes } = parseBrokerRequestHeader(parsed)
  pending = pending.subarray(8 + headerLength)
  if (options.onHeader) await options.onHeader(header)
  let remaining = payloadBytes
  const emit = async (chunk: Buffer): Promise<void> => {
    if (chunk.length > remaining) throw new ProtocolError('invalid_request', 'The request carries bytes beyond its declared payload')
    remaining -= chunk.length
    if (options.onPayload) await options.onPayload(chunk)
  }
  if (pending.length > 0) await emit(pending)
  pending = Buffer.alloc(0)
  while (remaining > 0) {
    if (!await pull()) throw new ProtocolError('truncated_request', 'The request ended inside its payload')
    await emit(pending)
    pending = Buffer.alloc(0)
  }
  // Trailing bytes already received in the same read are a protocol violation. Later bytes are
  // ignored: one request per connection, and the broker closes the connection after its response.
  if (pending.length > 0) throw new ProtocolError('invalid_request', 'The request carries bytes beyond its declared payload')
  return { header, payloadBytes }
}

export interface BrokerResponse {
  ok: boolean
  exitCode?: number | null
  stdout?: string
  stderr?: string
  /**
   * The refusal. `outcome: 'unknown'` marks an operation that had already linearized (its dispatch ticket
   * was started) when the broker could not establish whether it ran: it is never retried silently.
   */
  error?: { code: string; message: string; outcome?: 'unknown' }
}

/** Encodes a broker response as a length-prefixed JSON frame. */
export function encodeBrokerResponse(response: BrokerResponse): Buffer {
  const json = Buffer.from(JSON.stringify(response), 'utf8')
  const prefix = Buffer.alloc(4)
  prefix.writeUInt32BE(json.length, 0)
  return Buffer.concat([prefix, json])
}

/** Reads one framed broker response from a stream. */
export async function readBrokerResponse(stream: AsyncIterable<Buffer>): Promise<BrokerResponse> {
  let pending: Buffer = Buffer.alloc(0)
  for await (const chunk of stream) {
    pending = Buffer.concat([pending, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)])
    if (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE(0)) break
  }
  if (pending.length < 4) throw new ProtocolError('truncated_response', 'The broker response is empty')
  const length = pending.readUInt32BE(0)
  if (length > MAX_RESPONSE_STREAM_BYTES) throw new ProtocolError('invalid_response', 'The broker response is too large')
  if (pending.length < 4 + length) throw new ProtocolError('truncated_response', 'The broker response is incomplete')
  return JSON.parse(pending.subarray(4, 4 + length).toString('utf8')) as BrokerResponse
}

/** Claims carried by a per-Assignment capability token. */
export interface CapabilityClaims {
  v: 1
  instanceId: string
  ticketId: string
  assignmentId: string
  generation: number
  containerId: string
  nonce: string
  expiresAt: number
  /** The grant the capability was issued for (K-11.1); a capability without one authorizes nothing. */
  grant?: { grantId: string; grantGeneration: number }
}

export type CapabilityErrorCode = 'capability_malformed' | 'capability_signature' | 'capability_expired' | 'capability_mismatch'

/** A refused capability token, with a stable reason class. */
export class CapabilityError extends Error {
  constructor(readonly code: CapabilityErrorCode, message: string) {
    super(message)
    this.name = 'CapabilityError'
  }
}

const sign = (secret: Buffer, body: string): Buffer => createHmac('sha256', secret).update(body).digest()

/** Issues a signed capability token: base64url(JSON claims) + '.' + base64url(HMAC-SHA256). */
export function issueCapability(claims: CapabilityClaims, secret: Buffer): string {
  const body = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  return `${body}.${sign(secret, body).toString('base64url')}`
}

/** Expected Assignment binding a capability must match. */
export interface CapabilityExpectation {
  instanceId: string
  ticketId?: string
  assignmentId: string
  generation: number
  containerId: string
}

/**
 * Verifies a capability token's signature, shape and expiry, without an Assignment expectation.
 * Used by the broker to learn which Assignment a request names before looking it up.
 */
export function readCapability(token: string, secret: Buffer, now: number): CapabilityClaims {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_CAPABILITY_BYTES) throw new CapabilityError('capability_malformed', 'The capability is malformed')
  const dot = token.indexOf('.')
  if (dot <= 0 || dot !== token.lastIndexOf('.') || dot === token.length - 1) throw new CapabilityError('capability_malformed', 'The capability is malformed')
  const body = token.slice(0, dot)
  let signature: Buffer
  try {
    signature = Buffer.from(token.slice(dot + 1), 'base64url')
  } catch {
    throw new CapabilityError('capability_malformed', 'The capability signature is not base64url')
  }
  const expectedSignature = sign(secret, body)
  if (signature.length !== expectedSignature.length || !timingSafeEqual(signature, expectedSignature))
    throw new CapabilityError('capability_signature', 'The capability signature does not verify')
  let claims: unknown
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    throw new CapabilityError('capability_malformed', 'The capability claims are not valid JSON')
  }
  if (!isRecord(claims) || claims.v !== 1 || typeof claims.instanceId !== 'string' || typeof claims.ticketId !== 'string'
    || typeof claims.assignmentId !== 'string' || typeof claims.containerId !== 'string' || typeof claims.nonce !== 'string'
    || typeof claims.generation !== 'number' || typeof claims.expiresAt !== 'number')
    throw new CapabilityError('capability_malformed', 'The capability claims are incomplete')
  const rawGrant = (claims as Record<string, unknown>).grant
  if (rawGrant !== undefined && (!isRecord(rawGrant) || typeof rawGrant.grantId !== 'string' || typeof rawGrant.grantGeneration !== 'number'))
    throw new CapabilityError('capability_malformed', 'The capability grant claim is malformed')
  const parsed = claims as unknown as CapabilityClaims
  if (parsed.expiresAt <= now) throw new CapabilityError('capability_expired', 'The capability has expired')
  return parsed
}

/** Verifies signature, shape, expiry and Assignment binding in constant time; anything malformed fails closed. */
export function verifyCapability(token: string, secret: Buffer, expected: CapabilityExpectation, now: number): CapabilityClaims {
  const parsed = readCapability(token, secret, now)
  if (parsed.instanceId !== expected.instanceId || parsed.assignmentId !== expected.assignmentId
    || parsed.generation !== expected.generation || parsed.containerId !== expected.containerId
    || (expected.ticketId !== undefined && parsed.ticketId !== expected.ticketId))
    throw new CapabilityError('capability_mismatch', 'The capability does not belong to this Assignment generation')
  return parsed
}

/** A fresh random token string (hex) for nonces, secrets and operation ids. */
export const randomToken = (bytes = 16): string => randomBytes(bytes).toString('hex')

/** A fresh per-request nonce (the replay-cache key alongside the Assignment generation). */
export const requestNonce = (): string => randomToken(18)
