/**
 * A-side federation discovery (#162): canonical bytes, Ed25519 signatures, freshness, scope and the local rollback ladder.
 * These tests use generated keys and a local announcement; they never contact B.
 */
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync, sign as signBytes, type KeyObject } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { canonicalJson } from '../src/packs/jcs.ts'
import { ANNOUNCEMENT_CONTENT_DOMAIN, AnnouncementSchema, announcementContentDigest, observedAnnouncementDigest, parseAnnouncement,
  signedBody, signatureBytes, verifyAnnouncementSignature, type Announcement } from '../src/federation/announcement.ts'
import { MemoryFederationState, observeAnnouncement, type FederationTrust } from '../src/federation/verify.ts'
import { main } from '../scripts/federation-verify.ts'
import { tempRoot } from './fixtures/tmp.ts'

const NOW = Date.parse('2026-12-24T01:00:00.000Z')
const ISSUED = '2026-12-24T00:00:00.000Z'
const EXPIRES = '2026-12-25T00:00:00.000Z'

interface Keys { privateKey: KeyObject; publicKey: string }
function keys(): Keys {
  const pair = generateKeyPairSync('ed25519')
  return { privateKey: pair.privateKey, publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString() }
}

function base(): Omit<Announcement, 'signature'> {
  return {
    schemaVersion: 1, instanceId: 'ci-ownima-dsh-c3', issuedAt: ISSUED, expiresAt: EXPIRES, generation: 1, keyId: 'b-2026-12',
    scope: { mode: 'repository', repositories: { include: ['agent-federation/blind-lab'], exclude: [] } },
    service: { kind: 'dsh-superagent', version: '0.3.0-rc.4' },
  }
}

function signed(k: Keys, overrides: Partial<Omit<Announcement, 'signature'>> = {}): Announcement {
  const body = { ...base(), ...overrides }
  const signature = signBytes(null, signatureBytes({ ...body, signature: 'placeholder' } as Announcement), k.privateKey).toString('base64url')
  return AnnouncementSchema.parse({ ...body, signature })
}

function trust(k: Keys, overrides: Partial<FederationTrust> = {}): FederationTrust {
  return { instanceId: 'ci-ownima-dsh-c3', keyId: 'b-2026-12', publicKey: k.publicKey, repository: 'agent-federation/blind-lab', ...overrides }
}

describe('canonical announcement bytes', () => {
  it('sorts keys and excludes the signature from the signed bytes', () => {
    const k = keys()
    const announcement = signed(k)
    const raw = JSON.parse(JSON.stringify(announcement)) as Record<string, unknown>
    raw.signature = 'not-the-real-signature'
    const reordered = Object.fromEntries(Object.entries(raw).reverse())
    expect(canonicalJson(signedBody(reordered as unknown as Announcement))).toBe(canonicalJson(signedBody(announcement)))
    expect(canonicalJson({ b: 1, a: 'x' })).toBe('{"a":"x","b":1}')
    expect(canonicalJson(signedBody(announcement))).toBe('{"expiresAt":"2026-12-25T00:00:00.000Z","generation":1,'
      + '"instanceId":"ci-ownima-dsh-c3","issuedAt":"2026-12-24T00:00:00.000Z","keyId":"b-2026-12","schemaVersion":1,'
      + '"scope":{"mode":"repository","repositories":{"exclude":[],"include":["agent-federation/blind-lab"]}},'
      + '"service":{"kind":"dsh-superagent","version":"0.3.0-rc.4"}}')
    expect(signatureBytes(reordered as never)).toEqual(signatureBytes(announcement))
    expect(verifyAnnouncementSignature(announcement, k.publicKey)).toBe(true)
  })

  it('keeps the content digest stable when only freshness changes', () => {
    const k = keys()
    const first = signed(k)
    const second = signed(k, { issuedAt: '2026-12-24T00:30:00.000Z', expiresAt: '2026-12-25T00:30:00.000Z' })
    expect(announcementContentDigest(first)).toBe(announcementContentDigest(second))
    expect(first.signature).not.toBe(second.signature)
    expect(announcementContentDigest(first)).toMatch(/^[0-9a-f]{64}$/)
    expect(ANNOUNCEMENT_CONTENT_DOMAIN).toBe('dsh-federation-announcement:v1')
  })
})

describe('announcement verification', () => {
  it('suggests a fresh, signed announcement in the approved repository without transferring authority', () => {
    const k = keys()
    const observation = observeAnnouncement(signed(k), trust(k), new MemoryFederationState(), NOW)
    expect(observation.receipt).toMatchObject({
      decision: 'suggested', suggested: true, authorized: false, instanceId: 'ci-ownima-dsh-c3',
      repository: 'agent-federation/blind-lab', generation: 1, freshness: 'current',
    })
    expect(observation.receipt.contentDigest).toBe(announcementContentDigest(signed(k)))
    expect(observation.announcement).toBeDefined()
  })

  it('refuses a tampered signature, wrong instance, wrong key, invalid key and unsupported schema', () => {
    const k = keys()
    const good = signed(k)
    const bytes = Buffer.from(good.signature, 'base64url')
    bytes[0] = bytes[0]! ^ 1
    const bad = { ...good, signature: bytes.toString('base64url') }
    const raw = JSON.stringify(bad)
    expect(observeAnnouncement(bad, trust(k), undefined, NOW, raw).receipt).toMatchObject({
      decision: 'invalid', failure: 'invalid_signature', observedAnnouncementDigest: observedAnnouncementDigest(raw) })
    expect(observeAnnouncement(good, trust(k, { instanceId: 'other' }), undefined, NOW).receipt)
      .toMatchObject({ decision: 'invalid', failure: 'wrong_instance' })
    expect(observeAnnouncement(good, trust(k, { keyId: 'other' }), undefined, NOW).receipt)
      .toMatchObject({ decision: 'invalid', failure: 'wrong_key' })
    expect(observeAnnouncement(good, trust(k, { publicKey: 'not-a-key' }), undefined, NOW).receipt)
      .toMatchObject({ decision: 'invalid', failure: 'invalid_signature' })
    expect(observeAnnouncement({ ...good, schemaVersion: 2 }, trust(k), undefined, NOW).receipt)
      .toMatchObject({ decision: 'invalid', failure: 'unsupported_schema' })
  })

  it('reports expiry and future issuance without suggesting', () => {
    const k = keys()
    expect(observeAnnouncement(signed(k), trust(k), undefined, Date.parse('2026-12-25T00:00:00.001Z')).receipt)
      .toMatchObject({ decision: 'expired', suggested: false, freshness: 'stale', failure: 'expired' })
    expect(observeAnnouncement(signed(k, { issuedAt: '2026-12-24T02:00:00.000Z' }), trust(k), undefined, NOW).receipt)
      .toMatchObject({ decision: 'invalid', failure: 'issued_in_future' })
    expect(observeAnnouncement(signed(k, { issuedAt: EXPIRES, expiresAt: ISSUED }), trust(k), undefined, NOW).receipt)
      .toMatchObject({ decision: 'invalid', failure: 'invalid_timestamp' })
    expect(observeAnnouncement(signed(k, { expiresAt: '2026-12-27T00:00:00.000Z' }), trust(k), undefined, NOW).receipt)
      .toMatchObject({ decision: 'invalid', failure: 'too_long' })
  })

  it('refuses a repository outside the declared scope, and a matching exclude wins', () => {
    const k = keys()
    const other = signed(k, { scope: { mode: 'repository', repositories: { include: ['agent-federation/other'], exclude: [] } } })
    expect(observeAnnouncement(other, trust(k), undefined, NOW).receipt)
      .toMatchObject({ decision: 'outside_scope', suggested: false, failure: 'outside_scope' })
    const excluded = signed(k, { scope: { mode: 'repository', repositories: {
      include: ['agent-federation/blind-lab'], exclude: ['agent-federation/blind-lab'] } } })
    expect(observeAnnouncement(excluded, trust(k), undefined, NOW).receipt).toMatchObject({ decision: 'outside_scope' })
  })

  it('classifies a short remaining lifetime as lagging but still suggests', () => {
    const k = keys()
    const observation = observeAnnouncement(signed(k, { expiresAt: '2026-12-24T04:00:00.000Z' }), trust(k), undefined, NOW)
    expect(observation.receipt).toMatchObject({ decision: 'suggested', freshness: 'lagging' })
  })
})

describe('rollback and conflict state', () => {
  it('accepts the first and a higher generation, treats the same record as idempotent and the same generation with other content as conflict', () => {
    const k = keys()
    const state = new MemoryFederationState()
    const first = signed(k)
    const second = signed(k, { generation: 2 })
    const changed = signed(k, { generation: 2, service: { kind: 'dsh-superagent', version: '0.3.0-rc.5' } })
    expect(observeAnnouncement(first, trust(k), state, NOW).receipt).toMatchObject({ decision: 'suggested' })
    expect(observeAnnouncement(first, trust(k), state, NOW).receipt).toMatchObject({ decision: 'idempotent', suggested: false })
    expect(observeAnnouncement(second, trust(k), state, NOW).receipt).toMatchObject({ decision: 'suggested', generation: 2 })
    expect(observeAnnouncement(changed, trust(k), state, NOW).receipt).toMatchObject({ decision: 'conflict', suggested: false, failure: 'conflict' })
  })

  it('rejects a lower generation and does not advance the stored state', () => {
    const k = keys()
    const state = new MemoryFederationState()
    const first = signed(k, { generation: 2 })
    const lower = signed(k, { generation: 1 })
    expect(observeAnnouncement(first, trust(k), state, NOW).receipt).toMatchObject({ decision: 'suggested', generation: 2 })
    expect(observeAnnouncement(lower, trust(k), state, NOW).receipt).toMatchObject({ decision: 'rollback', suggested: false, failure: 'rollback', generation: 1 })
    expect(state.get('ci-ownima-dsh-c3')).toEqual({ generation: 2, contentDigest: announcementContentDigest(first) })
  })

  it('does not advance state for expired, out-of-scope or invalid records', () => {
    const k = keys()
    const state = new MemoryFederationState()
    expect(observeAnnouncement(signed(k), trust(k), state, Date.parse('2026-12-25T00:00:00.001Z')).receipt.decision).toBe('expired')
    expect(observeAnnouncement(signed(k, { scope: { mode: 'repository', repositories: {
      include: ['agent-federation/other'], exclude: [] } } }), trust(k), state, NOW).receipt.decision).toBe('outside_scope')
    expect(observeAnnouncement({ nonsense: true }, trust(k), state, NOW).receipt.decision).toBe('invalid')
    expect(state.get('ci-ownima-dsh-c3')).toBeUndefined()
  })
})

describe('parsing', () => {
  it('rejects malformed announcements and accepts a 32-byte base64url public key', () => {
    const k = keys()
    const announcement = signed(k)
    expect(parseAnnouncement({ schemaVersion: 1 })).toMatchObject({ ok: false, failure: 'invalid_schema' })
    expect(parseAnnouncement({ ...base(), signature: 'x', scope: { mode: 'repository', repositories: { include: ['agent-federation/blind-lab'] } } }))
      .toMatchObject({ ok: false, failure: 'invalid_schema' })
    expect(parseAnnouncement(null)).toMatchObject({ ok: false, failure: 'invalid_schema' })
    expect(parseAnnouncement({ schemaVersion: 2 })).toMatchObject({ ok: false, failure: 'unsupported_schema' })
    // The trust accepts PEM; the raw-key form is the same key exported as the last 32 DER bytes.
    const pair = generateKeyPairSync('ed25519')
    const der = pair.publicKey.export({ type: 'spki', format: 'der' })
    const rawKey = der.subarray(-32).toString('base64url')
    const rawSig = signBytes(null, signatureBytes({ ...base(), signature: 'placeholder' } as Announcement), pair.privateKey).toString('base64url')
    expect(verifyAnnouncementSignature(AnnouncementSchema.parse({ ...base(), signature: rawSig }), rawKey)).toBe(true)
  })
})


describe('operator CLI', () => {
  it('prints a suggested receipt and persists the observed content digest', () => {
    const k = keys()
    const dir = tempRoot('federation-cli-')
    const announcementPath = join(dir, 'announcement.json')
    const trustPath = join(dir, 'trust.json')
    const statePath = join(dir, 'state.json')
    writeFileSync(announcementPath, JSON.stringify(signed(k, { generation: 3 })))
    writeFileSync(trustPath, JSON.stringify(trust(k)))
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      expect(main([announcementPath, '--trust', trustPath, '--state', statePath, '--now', '2026-12-24T01:00:00.000Z'])).toBe(0)
      const receipt = JSON.parse(out.mock.calls.map(call => String(call[0])).join(''))
      expect(receipt).toMatchObject({ decision: 'suggested', suggested: true, authorized: false, generation: 3,
        observedAnnouncementDigest: observedAnnouncementDigest(readFileSync(announcementPath, 'utf8')) })
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toMatchObject({ 'ci-ownima-dsh-c3': {
        generation: 3, contentDigest: receipt.contentDigest } })
      // A second verifier may not read/check/write the same state file while the lock exists.
      writeFileSync(`${statePath}.lock`, 'held')
      expect(main([announcementPath, '--trust', trustPath, '--state', statePath, '--now', '2026-12-24T01:00:00.000Z'])).toBe(2)
      rmSync(`${statePath}.lock`, { force: true })
      writeFileSync(statePath, 'not-json')
      expect(main([announcementPath, '--trust', trustPath, '--state', statePath, '--now', '2026-12-24T01:00:00.000Z'])).toBe(2)
    } finally {
      out.mockRestore(); err.mockRestore(); rmSync(dir, { recursive: true, force: true })
    }
  })
})


const nativeTypeScript = Number(process.versions.node.split('.')[0]) >= 24
const nativeSuite = nativeTypeScript ? describe : describe.skip

/** The package supports Node ^24.22.3 || >=26.13.1; older loaders are outside the supported range. */
nativeSuite('native TypeScript execution', () => {
  it('starts the operator CLI under the current Node type-stripping loader', () => {
    const script = fileURLToPath(new URL('../scripts/federation-verify.ts', import.meta.url))
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 10_000 })
    expect(result.stderr).not.toContain('ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX')
    expect(result.stderr).toContain('usage: federation-verify.ts')
    expect(result.status).toBe(2)
  })
})
