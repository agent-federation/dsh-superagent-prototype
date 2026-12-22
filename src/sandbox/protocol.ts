/**
 * Wire protocol and capability tokens for the per-Assignment U16-C broker.
 *
 * Request framing (Worker container -> broker, through the host peer-identity helper):
 *   4 bytes  magic `DSHB`
 *   4 bytes  big-endian header length (at most 64 KiB)
 *   N bytes  UTF-8 JSON header ({ v, capability, op, ... })
 *   P bytes  optional raw payload (git bundle for `git.push`, stdin for `gh`/`lark`),
 *             streamed straight to a host-owned temp file by the broker
 *
 * One request per connection: a second request on the same connection is refused.
 * Responses are 4 bytes big-endian JSON length followed by UTF-8 JSON.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { MAX_BUNDLE_BYTES } from './bundle.ts'

export const REQUEST_MAGIC = Buffer.from('DSHB', 'latin1')
export const MAX_HEADER_BYTES = 64 * 1024
export const MAX_STDIN_BYTES = 1024 * 1024
export const MAX_RESPONSE_STREAM_BYTES = 1024 * 1024
export const MAX_ARGS = 256
export const MAX_ARG_BYTES = 8192
export const MAX_CAPABILITY_BYTES = 4096
export const PROTOCOL_VERSION = 1 as const

export interface GitPushRefspec { src: string; dst: string }
export interface GitPushLease { ref: string; expected: string }

export type BrokerRequestHeader =
  | { v: 1; capability: string; op: 'git.fetch'; refs?: string[] }
  | { v: 1; capability: string; op: 'git.push'; refspecs: GitPushRefspec[]; lease?: GitPushLease; bundleBytes: number }
  | { v: 1; capability: string; op: 'gh'; argv: string[]; stdinBytes?: number }
  | { v: 1; capability: string; op: 'lark'; argv: string[]; stdinBytes?: number }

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

/** Validates a parsed header and returns the exact number of payload bytes it declares. */
export function parseBrokerRequestHeader(value: unknown): { header: BrokerRequestHeader; payloadBytes: number } {
  if (!isRecord(value)) throw new ProtocolError('invalid_request', 'The request header must be an object')
  if (value.v !== PROTOCOL_VERSION) throw new ProtocolError('invalid_request', 'Unsupported protocol version')
  if (typeof value.capability !== 'string' || value.capability.length === 0 || value.capability.length > MAX_CAPABILITY_BYTES)
    throw new ProtocolError('invalid_request', 'The request capability is missing or invalid')
  switch (value.op) {
    case 'git.fetch': {
      if (value.refs !== undefined && stringArray(value.refs, 'refs').length > 32) throw new ProtocolError('invalid_request', 'Too many refs')
      const refs = value.refs === undefined ? undefined : stringArray(value.refs, 'refs')
      return { header: { v: 1, capability: value.capability, op: 'git.fetch', ...refs ? { refs } : {} }, payloadBytes: 0 }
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
      return { header: { v: 1, capability: value.capability, op: 'git.push', refspecs, ...lease ? { lease } : {}, bundleBytes: value.bundleBytes }, payloadBytes: value.bundleBytes }
    }
    case 'gh':
    case 'lark': {
      const argv = stringArray(value.argv, 'argv', 1)
      const stdinBytes = value.stdinBytes
      if (stdinBytes !== undefined && (typeof stdinBytes !== 'number' || !Number.isInteger(stdinBytes) || stdinBytes < 0 || stdinBytes > MAX_STDIN_BYTES))
        throw new ProtocolError('invalid_request', 'stdinBytes is invalid')
      return { header: { v: 1, capability: value.capability, op: value.op, argv, ...stdinBytes !== undefined ? { stdinBytes } : {} }, payloadBytes: stdinBytes ?? 0 }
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
  error?: { code: string; message: string }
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
