import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { BundleRefusal } from '../src/sandbox/bundle.ts'
import { CapabilityError, encodeBrokerRequest, encodeBrokerResponse, issueCapability, parseBrokerRequestHeader, ProtocolError,
  randomToken, readBrokerRequest, readBrokerResponse, verifyCapability, type BrokerRequestHeader, type CapabilityClaims } from '../src/sandbox/protocol.ts'

const secret = Buffer.alloc(32, 7)
const claims = (over: Partial<CapabilityClaims> = {}): CapabilityClaims => ({
  v: 1, instanceId: 'instance-1', ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1,
  containerId: 'container-1', nonce: 'nonce-1', expiresAt: 1_000_000, ...over,
})
const streamOf = (buffer: Buffer, chunkSize = 7): Readable => {
  const chunks: Buffer[] = []
  for (let offset = 0; offset < buffer.length; offset += chunkSize) chunks.push(buffer.subarray(offset, offset + chunkSize))
  return Readable.from(chunks)
}
const cap = issueCapability(claims(), secret)

describe('capability tokens', () => {
  it('verifies a token for its own Assignment generation', () => {
    expect(verifyCapability(cap, secret, { instanceId: 'instance-1', ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1, containerId: 'container-1' }, 999_999))
      .toMatchObject({ ticketId: 'ticket-1', generation: 1, containerId: 'container-1' })
  })
  it('refuses tampered, foreign, expired and mismatched tokens', () => {
    const refuse = (token: string, expected: Parameters<typeof verifyCapability>[2], now: number, code: string) => {
      try {
        verifyCapability(token, secret, expected, now)
        throw new Error('expected refusal')
      } catch (error) {
        expect(error).toBeInstanceOf(CapabilityError)
        expect((error as CapabilityError).code).toBe(code)
      }
    }
    const expected = { instanceId: 'instance-1', assignmentId: 'assignment-1', generation: 1, containerId: 'container-1' }
    const [body, signature] = cap.split('.')
    const tampered = Buffer.from(JSON.stringify(claims({ generation: 2 }))).toString('base64url')
    refuse(`${tampered}.${signature}`, expected, 0, 'capability_signature')
    refuse(cap, expected, 1_000_000, 'capability_expired')
    refuse(cap, { ...expected, generation: 2 }, 0, 'capability_mismatch')
    refuse(cap, { ...expected, containerId: 'other' }, 0, 'capability_mismatch')
    refuse(cap, { ...expected, assignmentId: 'other' }, 0, 'capability_mismatch')
    refuse(cap, { ...expected, instanceId: 'other' }, 0, 'capability_mismatch')
    refuse(`${body}`, expected, 0, 'capability_malformed')
    refuse(`abc.def.ghi`, expected, 0, 'capability_malformed')
    refuse('', expected, 0, 'capability_malformed')
    const other = issueCapability(claims(), Buffer.alloc(32, 8))
    refuse(other, expected, 0, 'capability_signature')
  })
})

describe('broker request framing', () => {
  it('round-trips every operation through a chunked stream', async () => {
    const bundle = Buffer.alloc(100, 0x41)
    const headers: BrokerRequestHeader[] = [
      { v: 1, capability: cap, op: 'git.fetch' },
      { v: 1, capability: cap, op: 'git.fetch', refs: ['refs/heads/main'] },
      { v: 1, capability: cap, op: 'git.push', refspecs: [{ src: 'refs/heads/agent/x', dst: 'refs/heads/agent/x' }], lease: { ref: 'refs/heads/agent/x', expected: 'a'.repeat(40) }, bundleBytes: bundle.length },
      { v: 1, capability: cap, op: 'gh', argv: ['pr', 'view', '1', '--json', 'baseRefName'] },
      { v: 1, capability: cap, op: 'gh', argv: ['api', 'graphql'], stdinBytes: 0 },
      { v: 1, capability: cap, op: 'lark', argv: ['api', 'GET', '/x'], stdinBytes: 4 },
    ]
    for (const header of headers) {
      const payload = header.op === 'git.push' ? bundle : header.op === 'lark' ? Buffer.from('body') : undefined
      const encoded = encodeBrokerRequest(header, payload)
      const received: Buffer[] = []
      let seenHeader: BrokerRequestHeader | undefined
      const result = await readBrokerRequest(streamOf(encoded, 5), {
        onHeader: header => { seenHeader = header },
        onPayload: chunk => { received.push(chunk) },
      })
      expect(seenHeader).toEqual(header)
      expect(result.header).toEqual(header)
      expect(result.payloadBytes).toBe(payload?.length ?? 0)
      expect(Buffer.concat(received)).toEqual(payload ?? Buffer.alloc(0))
    }
  })

  it('accepts a complete empty payload and refuses trailing bytes', async () => {
    const header: BrokerRequestHeader = { v: 1, capability: cap, op: 'git.fetch' }
    const encoded = encodeBrokerRequest(header)
    await expect(readBrokerRequest(streamOf(encoded))).resolves.toMatchObject({ payloadBytes: 0 })
    const withTrailing = Buffer.concat([encoded, Buffer.from('x')])
    await expect(readBrokerRequest(streamOf(withTrailing))).rejects.toMatchObject({ code: 'invalid_request' })
  })

  it('refuses malformed frames, unknown operations and oversized/negative values', async () => {
    const refuse = async (bytes: Buffer, code: string) => {
      try { await readBrokerRequest(streamOf(bytes)); throw new Error('expected refusal') }
      catch (error) { expect(error).toBeInstanceOf(ProtocolError); expect((error as ProtocolError).code).toBe(code) }
    }
    await refuse(Buffer.from('NOPE0000'), 'invalid_request')
    await refuse(Buffer.from('DSHB'), 'truncated_request')
    const hugeHeader = Buffer.alloc(8); hugeHeader.write('DSHB', 0, 'latin1'); hugeHeader.writeUInt32BE(70 * 1024, 4)
    await refuse(hugeHeader, 'invalid_request')
    const badJson = Buffer.concat([Buffer.from('DSHB'), Buffer.from([0, 0, 0, 3]), Buffer.from('{x}')])
    await refuse(badJson, 'invalid_request')
    const header = (value: unknown) => {
      const json = Buffer.from(JSON.stringify(value))
      const prefix = Buffer.alloc(8); prefix.write('DSHB', 0, 'latin1'); prefix.writeUInt32BE(json.length, 4)
      return Buffer.concat([prefix, json])
    }
    await refuse(header({ v: 2, capability: cap, op: 'git.fetch' }), 'invalid_request')
    await refuse(header({ v: 1, capability: cap, op: 'exec', argv: ['x'] }), 'invalid_request')
    await refuse(header({ v: 1, capability: cap, op: 'gh', argv: [] }), 'invalid_request')
    await refuse(header({ v: 1, capability: cap, op: 'gh', argv: ['x', ''] }), 'invalid_request')
    await refuse(header({ v: 1, capability: cap, op: 'git.push', refspecs: [], bundleBytes: 1 }), 'invalid_request')
    await refuse(header({ v: 1, capability: cap, op: 'git.push', refspecs: [{ src: 'a', dst: 'refs/tags/v1' }], bundleBytes: 1 }), 'invalid_request')
    await refuse(header({ v: 1, capability: cap, op: 'git.push', refspecs: [{ src: 'a', dst: 'refs/heads/x' }], lease: { ref: 'refs/heads/x', expected: 'not-a-sha' }, bundleBytes: 1 }), 'invalid_request')
    await refuse(header({ v: 1, capability: cap, op: 'git.push', refspecs: [{ src: 'a', dst: 'refs/heads/x' }], bundleBytes: 65 * 1024 * 1024 }), 'bundle_too_large')
    await refuse(header({ v: 1, capability: '', op: 'git.fetch' }), 'invalid_request')
    const truncated = encodeBrokerRequest({ v: 1, capability: cap, op: 'gh', argv: ['pr', 'view'], stdinBytes: 4 }, Buffer.from('body'))
    await refuse(truncated.subarray(0, truncated.length - 2), 'truncated_request')
  })

  it('refuses bundle size mismatch at encode time', () => {
    expect(() => encodeBrokerRequest({ v: 1, capability: cap, op: 'git.push', refspecs: [{ src: 'a', dst: 'refs/heads/x' }], bundleBytes: 10 }, Buffer.alloc(9))).toThrow(ProtocolError)
    expect(() => parseBrokerRequestHeader({ v: 1, capability: cap, op: 'git.push', refspecs: [{ src: 'a', dst: 'refs/heads/x' }], bundleBytes: 0 })).toThrow(ProtocolError)
  })

  it('round-trips responses', async () => {
    const response = { ok: true, exitCode: 0, stdout: 'out', stderr: '' }
    expect(await readBrokerResponse(Readable.from([encodeBrokerResponse(response)]))).toEqual(response)
    const error = { ok: false, error: { code: 'ref_not_granted', message: 'no' } }
    expect(await readBrokerResponse(Readable.from([encodeBrokerResponse(error)]))).toEqual(error)
  })
})

describe('random tokens', () => {
  it('produces distinct hex tokens', () => {
    expect(randomToken(16)).toMatch(/^[0-9a-f]{32}$/)
    expect(randomToken(16)).not.toBe(randomToken(16))
  })
})

// Keep the bundle error type imported for the type checker; no bundle parsing happens here.
void BundleRefusal
