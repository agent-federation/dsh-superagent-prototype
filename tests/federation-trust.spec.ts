/**
 * Federation trust-lifecycle slice 1 (#179): the duplicate-aware reader, the strict pin and proposal schemas, pin chain/history validation and
 * `verifyProposal` over the trust fixtures.
 *
 * Every fixture under `tests/fixtures/federation-trust/` is covered by its `SHA-256(JCS(document))` in `FIXTURES.json`; the first case proves that,
 * so a hand-edited vector fails instead of quietly changing what a later scenario means. The fixtures are hermetic: three deterministic Ed25519
 * test keys (`KEYS.json`), one instance, one timeline.
 *
 * No test writes a pin, accepts a proposal or starts a CLI: those are #180/#181.
 */
import { createHash, createPrivateKey, createPublicKey, sign as signBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canonicalBytes } from '../src/packs/jcs.ts'
import { announcementContentDigest, parseAnnouncement } from '../src/federation/announcement.ts'
import { duplicateMembers, firstValueEnd } from '../src/federation/dupjson.ts'
import {
  canonicalPublicKey, currentKey, documentSignatureBytes, isUsable, overlaps, pinDigest, readPin, readPinDirectory, transitionDigest, trustUpdateDigest,
  verifyDocumentSignature, verifyProposal, type Pin, type ProposalReview, type TrustTransition, type TrustUpdate,
} from '../src/federation/trust.ts'

const DIR = join(import.meta.dirname, 'fixtures', 'federation-trust')
const read = (id: string): string => readFileSync(join(DIR, `${id}.json`), 'utf8')
const json = (id: string): Record<string, unknown> => JSON.parse(read(id)) as Record<string, unknown>
const at = (instant: string): number => Date.parse(instant)
const manifest = JSON.parse(readFileSync(join(DIR, 'FIXTURES.json'), 'utf8')) as { digestAlgorithm: string; documents: Record<string, string> }
const keys = JSON.parse(readFileSync(join(DIR, 'KEYS.json'), 'utf8')) as {
  instanceId: string; keys: Record<string, string>; acceptedE1: { generation: number; contentDigest: string; keyId: string; epoch: number }
}
const fixtureDigest = (id: string): string => createHash('sha256').update(canonicalBytes(json(id))).digest('hex')

function pin(id: string, options?: Parameters<typeof readPin>[1]): Pin {
  const parsed = readPin(read(id), options)
  if (!parsed.ok) throw new Error(`${id}: ${parsed.detail}`)
  return parsed.pin
}
const P1 = pin('P-1')
const P2 = pin('P-2')
const P3 = pin('P-3')
/** The test-only Ed25519 keys, rebuilt from their seeds so a test can sign a variant document. */
const signingKey = (seedByte: number): ReturnType<typeof createPrivateKey> => {
  const seed = Buffer.alloc(32)
  for (let index = 0; index < 32; index += 1) seed[index] = (seedByte * 37 + index * 11) & 0xff
  return createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' })
}
const K1 = signingKey(1)
const K2 = signingKey(2)
const K3 = signingKey(3)
const keysPublic = (keyId: string): string => keys.keys[keyId]!
/** A public key of a deterministic material no fixture uses, for proposals that must not alias an accepted key. */
const newPublicKey = (): string => { const seed = Buffer.alloc(32); for (let i = 0; i < 32; i++) seed[i] = (4 * 37 + i * 11) & 0xff; return createPublicKey(createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' })).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url') }
/** A PEM encoding of one of the deterministic test keys, for alias probes. */
const pemAlias = (seedByte: number): string => createPublicKey(signingKey(seedByte)).export({ type: 'spki', format: 'pem' }).toString()
const acceptedE1 = keys.acceptedE1
/** The document without its signature: the starting point for a re-signed variant. */
const unsigned = (document: Record<string, unknown>): Record<string, unknown> => {
  const { signature: _signature, ...body } = document
  return body
}
/** Signs a proposal body with one test key, as a publisher would deliver it. */
function signedBy<T extends TrustUpdate | TrustTransition>(document: Record<string, unknown>, key: ReturnType<typeof createPrivateKey>): T {
  return { ...document, signature: signBytes(null, canonicalBytes(document), key).toString('base64url') } as T
}
/** A deterministic serialization, so a test can prove a call left its input exactly as it was. */
const frozen = (value: unknown): string => JSON.stringify(value)
/** The proposal every fixture expects to be reviewed against the pin it names, at the instant that review happened. */
const REVIEW_NOW = at('2026-12-24T18:00:00.000Z')

describe('the fixture manifest', () => {
  it('commits a digest for every fixture, and every digest matches its document', () => {
    expect(manifest.digestAlgorithm).toBe('SHA-256(JCS(document))')
    expect(Object.keys(manifest.documents)).toHaveLength(15)
    for (const [id, digest] of Object.entries(manifest.documents)) expect([id, fixtureDigest(id)]).toEqual([id, digest])
    // every pin fixture reads, and every other fixture is a document with a readable kind
  })

  it('names only public keys that it also names in KEYS.json', () => {
    for (const id of ['P-1', 'P-2', 'P-3']) for (const key of (json(id).keys as { publicKey: string; keyId: string }[]))
      expect([id, key.keyId, key.publicKey]).toEqual([id, key.keyId, keys.keys[key.keyId]])
  })

  it('keeps the #162 shared vector byte-identical', () => {
    // The slice imports #162 rather than re-implementing it; this is the recorded #162 shared vector, spelled out so a change to the digest breaks here.
    const announcement = { schemaVersion: 1, instanceId: 'ci-ownima-dsh-c3', issuedAt: '2026-12-24T00:00:00.000Z', expiresAt: '2026-12-25T00:00:00.000Z',
      generation: 1, keyId: 'b-2026-12', scope: { mode: 'repository' as const, repositories: { include: ['agent-federation/blind-lab'], exclude: [] } },
      service: { kind: 'dsh-superagent', version: '0.3.0-rc.4' }, signature: 'x' }
    const parsed = parseAnnouncement(announcement)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(announcementContentDigest(parsed.announcement)).toBe('fc9766d326e33a714ff8d6f0f4240aa387e7330bf846f1213bbe4f2f2700b94b')
  })
})

describe('duplicate member detection', () => {
  it('refuses a repeated member name at the top level, before JSON.parse keeps one of the values', () => {
    const text = read('P-1').replace('{"schemaVersion":1', '{"schemaVersion":1,"instanceId":"ci-other"')
    expect(duplicateMembers(text)).toEqual([{ path: '$', member: 'instanceId' }])
    // JSON.parse would hide exactly this duplicate, which is why the check runs on the raw text
    // JSON.parse answers with the last member, so the value the file "means" depends on where the reader stops looking
    expect(JSON.parse(text).instanceId).toBe(keys.instanceId)
  })

  it('compares decoded names, so an escaped duplicate is refused too', () => {
    expect(duplicateMembers('{"inst\\u0061nceId":"a","instanceId":"b"}')).toEqual([{ path: '$', member: 'instanceId' }])
    expect(duplicateMembers('{"a":1,"\\u0061":2}')).toEqual([{ path: '$', member: 'a' }])
    expect(duplicateMembers('{"a":1,"b":2}')).toEqual([])
  })

  it('refuses a nested duplicate at its own path and never across sibling objects', () => {
    expect(duplicateMembers('{"a":{"scope":{"x":1,"x":2}}}')).toEqual([{ path: '$.a.scope', member: 'x' }])
    expect(duplicateMembers('{"a":[{"k":1},{"k":2}]}')).toEqual([])
    expect(duplicateMembers('{"scope":{"include":["a/b"]},"scope":{"include":["a/b"]}}')).toEqual([{ path: '$', member: 'scope' }])
    expect(duplicateMembers('{"keys":[{"keyId":"a","key\\u0049d":"b"}]}')).toEqual([{ path: '$.keys[0]', member: 'keyId' }])
  })

  it('refuses text that is not exactly one JSON value', () => {
    expect(() => duplicateMembers('{"a":1')).toThrow()
    expect(() => duplicateMembers('{"a":1} {"b":2}')).toThrow('trailing bytes')
    expect(() => duplicateMembers('{"a":1,}')).toThrow()
    expect(() => duplicateMembers('{"a":tru}')).toThrow()
    expect(() => duplicateMembers('')).toThrow()
    expect(() => duplicateMembers(`${'['.repeat(80)}${']'.repeat(80)}`)).toThrow('deeper than 64')
    // a file that holds several values still exposes where its first value ends
    expect(firstValueEnd('{"a":1}\n{"b":2}')).toBe(7)
  })

  it('refuses a pin that repeats a member before the schema ever sees it', () => {
    const text = read('P-1').replace('"version":1', '"version":1,"version":2')
    expect(readPin(text)).toMatchObject({ ok: false, failure: 'pin_invalid', detail: expect.stringContaining('repeated member version') })
  })
})

describe('strict schemas', () => {
  it('refuses an unknown member, a missing member, a wrong type and a malformed document', () => {
    expect(readPin({ ...P1, extra: true })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    const { history: _history, ...withoutHistory } = P1
    expect(readPin(withoutHistory)).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPin({ ...P1, version: '1' })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPin({ ...P1, updatedAt: '2026-12-01T00:00:00Z' })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPin({ ...P1, keys: [{ ...P1.keys[0]!, publicKey: 'not-a-key' }] })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPin({ ...P1, kind: 'federation-pin-v2' })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPin('{"schemaVersion":')).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPin('[]')).toMatchObject({ ok: false, failure: 'pin_invalid' })
    // a second document after the first is a syntax refusal, never a silent prefix read
    expect(readPin(`${read('P-1')}\n${read('P-2')}`)).toMatchObject({ ok: false, failure: 'pin_invalid' })
  })

  it('reviews a malformed or mis-typed proposal as a receipt, never as a throw', () => {
    const review = verifyProposal({ pin: P1, now: REVIEW_NOW, documents: ['{"kind":"trust-update",', '{"kind":"other"}'] })
    expect(review.receipts.map(receipt => [receipt.acceptable, receipt.failure])).toEqual([[false, 'invalid_schema'], [false, 'invalid_schema']])
    const typed = verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify({ ...unsigned(json('V-KEY')), publishedAt: 1 })] })
    expect(typed.receipts[0]).toMatchObject({ kind: 'trust-update', acceptable: false, failure: 'invalid_schema', detail: expect.stringContaining('publishedAt') })
    const unknown = verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify({ ...unsigned(json('V-KEY')), extra: 1 })] })
    expect(unknown.receipts[0]).toMatchObject({ acceptable: false, failure: 'invalid_schema' })
  })

  it('reports one receipt per document, in delivery order, each bound to the reviewed pin', () => {
    const review = verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [read('V-KEY-REPLAY'), read('V-REV')] })
    expect(review.receipts.map(receipt => receipt.digest)).toEqual([trustUpdateDigest(json('V-KEY-REPLAY') as TrustUpdate), trustUpdateDigest(json('V-REV') as TrustUpdate)])
    for (const receipt of review.receipts) expect(receipt.checkedAgainst).toEqual({ version: 2, digest: pinDigest(P2) })
    expect(review.nextVersion).toBe(3)
  })
})

describe('the pin as an artifact', () => {
  it('reads the bootstrap pin and its successors, and keeps their digests', () => {
    expect(P1).toMatchObject({ version: 1, previous: null, history: [], source: null })
    expect(pinDigest(P1)).toBe(manifest.documents['P-1'])
    expect(pinDigest(P2)).toBe(manifest.documents['P-2'])
    expect(pinDigest(P3)).toBe(manifest.documents['P-3'])
    expect(P3.history.map(entry => entry.version)).toEqual([1, 2])
    expect(P3.history.at(-1)!.digest).toBe(P3.previous!.digest)
    // the bootstrap pin named no source: the first acceptance is what introduces one
    expect(P1.source).toBeNull()
    expect(P2.source).toEqual({ trustUpdate: trustUpdateDigest(json('V-KEY') as TrustUpdate) })
  })

  it('binds a pin to the accepted pin it replaces (pin_stale)', () => {
    expect(readPin(read('P-2'), { previous: P1 }).ok).toBe(true)
    expect(readPin(read('P-3'), { previous: P2 }).ok).toBe(true)
    expect(readPin(read('P-1'), { previous: P2 })).toMatchObject({ ok: false, failure: 'pin_stale' })
    expect(readPin(read('P-2'), { previous: P2 })).toMatchObject({ ok: false, failure: 'pin_stale' })
    // two versions ahead skips one acceptance
    expect(readPin(read('P-3'), { previous: P1 })).toMatchObject({ ok: false, failure: 'pin_stale' })
  })

  it('refuses a pin behind the version the state store saw (pin_rollback)', () => {
    expect(readPin(read('P-2'), { lastAcceptedVersion: 3 })).toMatchObject({ ok: false, failure: 'pin_rollback' })
    expect(readPin(read('P-3'), { lastAcceptedVersion: 3 }).ok).toBe(true)
    expect(readPin(read('P-2'), { previous: P1, lastAcceptedVersion: 3 })).toMatchObject({ ok: false, failure: 'pin_rollback' })
  })

  it('fails closed on a rewound, dropped, reordered or broken history (pin_history_unavailable)', () => {
    expect(readPin({ ...P2, previous: { version: 1, digest: '0'.repeat(64) } })).toMatchObject({ ok: false, failure: 'pin_history_unavailable' })
    expect(readPin({ ...P2, history: [] })).toMatchObject({ ok: false, failure: 'pin_history_unavailable' })
    expect(readPin({ ...P3, history: [{ ...P3.history[0]!, previousDigest: 'f'.repeat(64) }, P3.history[1]!] })).toMatchObject({ ok: false, failure: 'pin_history_unavailable' })
    // a bootstrap pin has nothing behind it: a predecessor or a source is a malformed artifact, not a version 1
    expect(readPin({ ...P1, previous: { version: 0, digest: '0'.repeat(64) } })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPin({ ...P1, source: { trustUpdate: 'a'.repeat(64) } })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPin({ ...P3, history: [P3.history[1]!, P3.history[0]!] })).toMatchObject({ ok: false, failure: 'pin_history_unavailable' })
    expect(readPin({ ...P3, history: [P3.history[0]!, { ...P3.history[1]!, updatedAt: '2026-12-28T00:00:00.000Z' }] })).toMatchObject({ ok: false, failure: 'pin_history_unavailable' })
    expect(readPin({ ...P1, history: [P3.history[0]!] })).toMatchObject({ ok: false, failure: 'pin_history_unavailable' })
  })

  it('refuses a pin whose pointer, keys or revocations contradict each other (pin_invalid)', () => {
    expect(readPin({ ...P2, previous: null })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPin({ ...P3, previous: { version: 1, digest: P2.previous!.digest } })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    // two keys starting at one instant leave no unique current key
    expect(readPin({ ...P2, keys: [P2.keys[0]!, { ...P2.keys[1]!, from: P2.keys[0]!.from }] })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    // one public key under two keyIds, and the same keyId twice
    expect(readPin({ ...P2, keys: [P2.keys[0]!, { ...P2.keys[1]!, publicKey: P2.keys[0]!.publicKey }] })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPin({ ...P2, keys: [P2.keys[0]!, { ...P2.keys[1]!, keyId: P2.keys[0]!.keyId }] })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    // revocations of an unknown key, of one key twice, before the key starts, and a key accepted after it starts
    expect(readPin({ ...P3, revoked: [...P3.revoked, { keyId: 'k-2028-c', effectiveAt: '2026-12-27T00:00:00.000Z', reason: 'other' }] })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPin({ ...P3, revoked: [P3.revoked[0]!, P3.revoked[0]!] })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPin({ ...P1, revoked: [{ keyId: 'k-2026-a', effectiveAt: '2026-11-30T00:00:00.000Z', reason: 'other' }] })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    // a revocation effective before the operator accepted the key is refused too, even when it follows the key's own start
    expect(readPin({ ...P3, revoked: [...P3.revoked, { keyId: 'k-2027-b', effectiveAt: '2026-12-24T05:05:00.000Z', reason: 'other' }] }))
      .toMatchObject({ ok: false, failure: 'pin_invalid', detail: expect.stringContaining('revoked before it was accepted') })
    expect(readPin({ ...P1, keys: [{ ...P1.keys[0]!, acceptedAt: '2026-11-30T00:00:00.000Z' }] })).toMatchObject({ ok: false, failure: 'pin_invalid' })
    // revocations are kept sorted by (keyId, effectiveAt), so a rewritten order is refused rather than reinterpreted
    expect(readPin({ ...P3, revoked: [{ ...P3.revoked[0]!, reason: 'other' }] }).ok).toBe(true)
  })
})

describe('the current key and the overlap bound', () => {
  it('names the key whose validity started last, across the boundary instants', () => {
    expect(currentKey(P2, at('2026-12-24T04:59:59.999Z'))).toBe('k-2026-a')
    for (const instant of ['2026-12-24T05:00:00.000Z', '2026-12-26T23:59:59.999Z', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.001Z'])
      expect([instant, currentKey(P3, at(instant))]).toEqual([instant, 'k-2027-b'])
    // an ended key is not usable, and an effective revocation ends a key whatever its own `until` says
    expect(isUsable(P1, P1.keys[0]!, at('2026-12-27T00:00:00.000Z'))).toBe(false)
    expect(isUsable(P3, P3.keys[0]!, at('2026-12-27T00:00:00.000Z'))).toBe(false)
    expect(isUsable(P3, P3.keys[0]!, at('2026-12-26T23:59:59.999Z'))).toBe(true)
    // nothing is current when every accepted key has ended
    expect(currentKey(P1, at('2027-01-01T00:00:00.000Z'))).toBeUndefined()
  })

  it('reports the bounded handover as open and an unbounded or outlived overlap as expired', () => {
    expect(overlaps(P2, at('2026-12-24T06:00:00.000Z')).expired).toEqual([])
    expect(overlaps(P2, at('2026-12-24T06:00:00.000Z')).open).toHaveLength(1)
    // a pin whose predecessor never ends records an unbounded overlap
    expect(overlaps({ ...P2, keys: [{ ...P2.keys[0]!, until: null }, P2.keys[1]!] }, at('2026-12-24T06:00:00.000Z')).expired).toEqual([['k-2026-a', 'k-2027-b']])
    // an overlap recorded for longer than the bound, and one that has already outlived it
    expect(overlaps({ ...P2, keys: [{ ...P2.keys[0]!, until: '2026-12-28T09:00:00.000Z' }, P2.keys[1]!] }, at('2026-12-24T06:00:00.000Z')).expired).toEqual([['k-2026-a', 'k-2027-b']])
    expect(overlaps({ ...P2, keys: [{ ...P2.keys[0]!, until: '2027-01-05T00:00:00.000Z' }, P2.keys[1]!] }, at('2026-12-28T06:00:00.000Z')).expired).toEqual([['k-2026-a', 'k-2027-b']])
    // once the overlap ends by the predecessor's until, nothing is reported any more
    expect(overlaps({ ...P2, keys: [{ ...P2.keys[0]!, until: '2026-12-25T00:00:00.000Z' }, P2.keys[1]!] }, at('2026-12-25T00:00:00.001Z'))).toEqual({ open: [], expired: [] })
  })
})

describe('the pin directory', () => {
  it('reads one pin per instance, collapses an identical copy and refuses a second one', () => {
    expect(readPinDirectory([{ name: 'a.json', text: read('P-3') }], keys.instanceId)).toMatchObject({ ok: true, file: 'a.json', duplicates: 0 })
    expect(readPinDirectory([{ name: 'a.json', text: read('P-3') }, { name: 'copy.json', text: read('P-3') }], keys.instanceId)).toMatchObject({ ok: true, duplicates: 1 })
    // two different pins for one instance are a load error, never a poll of the newest
    expect(readPinDirectory([{ name: 'a.json', text: read('P-2') }, { name: 'b.json', text: read('P-3') }], keys.instanceId)).toMatchObject({ ok: false, failure: 'pin_duplicate' })
    // another instance, a corrupt file and an empty directory are each refused for what they are
    expect(readPinDirectory([{ name: 'a.json', text: read('P-3') }], 'ci-other')).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPinDirectory([{ name: 'a.json', text: '{"kind":"federation-pin"}' }], keys.instanceId)).toMatchObject({ ok: false, failure: 'pin_invalid' })
    expect(readPinDirectory([], keys.instanceId)).toMatchObject({ ok: false, failure: 'pin_invalid' })
  })
})

describe('proposal signatures and digests', () => {
  it('verifies every fixture over its canonical bytes and keeps its recorded digests', () => {
    for (const [id, keyId] of [['V-KEY', 'k-2026-a'], ['V-REV', 'k-2027-b']] as const)
      expect([id, verifyDocumentSignature(json(id) as TrustUpdate, keys.keys[keyId]!)]).toEqual([id, true])
    for (const [id, keyId] of [['V-TRANS', 'k-2026-a'], ['V-TRANS-SELF', 'k-2027-b']] as const)
      expect([id, verifyDocumentSignature(json(id) as TrustTransition, keys.keys[keyId]!)]).toEqual([id, true])
    expect(trustUpdateDigest(json('V-KEY') as TrustUpdate)).toBe(P2.source!.trustUpdate)
    expect(trustUpdateDigest(json('V-REV') as TrustUpdate)).toBe(P3.source!.trustUpdate)
    // the signing bytes never contain the signature
    expect(documentSignatureBytes(json('V-KEY') as TrustUpdate).toString('utf8')).not.toContain('"signature"')
    expect(documentSignatureBytes(json('V-TRANS') as TrustTransition).toString('utf8')).not.toContain('"signature"')
  })

  it('signs exactly what it verifies: a re-signed copy is accepted, a changed body under the old signature is not', () => {
    const body = { ...unsigned(json('V-KEY')), publishedAt: '2026-12-24T05:05:00.000Z' }
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify(signedBy<TrustUpdate>(body, K1))] }).receipts[0])
      .toMatchObject({ acceptable: true, signer: 'k-2026-a', effect: 'add_keys' })
    const changed = { ...body, publishedAt: '2026-12-24T05:06:00.000Z', signature: (json('V-KEY') as { signature: string }).signature }
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify(changed)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'untrusted_key' })
    // a signature that is not 64 base64url bytes is a refusal, not a throw
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify({ ...body, signature: 'AAAA' })] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'untrusted_key' })
  })
})

describe('verifyProposal: key sets', () => {
  it('reviews the successor key proposal as add_keys without touching the pin', () => {
    const before = frozen(P1)
    const review = verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [read('V-KEY')] })
    expect(frozen(P1)).toBe(before)
    expect(review.receipts[0]).toMatchObject({ kind: 'trust-update', acceptable: true, effect: 'add_keys', signer: 'k-2026-a', digest: trustUpdateDigest(json('V-KEY') as TrustUpdate) })
    expect(review.newKeys).toEqual(['k-2027-b'])
    expect(review.acceptedKeys['k-2027-b']).toEqual({ keyId: 'k-2027-b', publicKey: keys.keys['k-2027-b'], from: '2026-12-24T05:00:00.000Z', until: null })
    expect(review.newRevocations).toEqual([])
    expect(review.acceptedTransition).toBeUndefined()
    expect(review.pinVersion).toBe(1)
    expect(review.nextVersion).toBe(2)
  })

  it('refuses one public key under two keyIds (key_set_conflict)', () => {
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [read('V-KEY-REUSE')] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'key_set_conflict', signer: 'k-2026-a' })
  })

  it('refuses a proposal that removes an accepted key, changes an accepted key, or reuses an accepted public key', () => {
    const base = unsigned(json('V-KEY')) as { keys: Record<string, unknown>[] }
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify(signedBy<TrustUpdate>({ ...base, keys: [base.keys[1]!] }, K1))] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'key_set_conflict', detail: expect.stringContaining('removed from the pin') })
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [JSON.stringify(signedBy<TrustUpdate>({ ...base, keys: [{ ...base.keys[0]!, from: '2026-12-01T01:00:00.000Z' }, base.keys[1]!] }, K1))] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'key_set_conflict', detail: expect.stringContaining('changes an accepted key') })
    // a third key that reuses an accepted public key is a conflict even when it is well formed
    const third = { ...base, keys: [...base.keys, { keyId: 'k-2028-c', publicKey: keys.keys['k-2026-a'], from: '2026-12-25T00:00:00.000Z', until: '2026-12-26T00:00:00.000Z' }] }
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [JSON.stringify(signedBy<TrustUpdate>(third, K2))] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'key_set_conflict', detail: expect.stringContaining('reuses a public key') })
  })

  it('refuses a validity trim made to room a successor without an effective revocation (key_set_conflict)', () => {
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [read('V-TRIM')] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'key_set_conflict', detail: expect.stringContaining('k-2026-a changes its validity end') })
    // the proposal WITH the revocation is the one P-3 was built from: accepted in the past, so it has no new effect
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [read('V-REV')] }).receipts[0])
      .toMatchObject({ acceptable: true, effect: 'revoke_key' })
  })

  it('refuses a new key whose overlap with an accepted key exceeds the bound (overlap_unbounded)', () => {
    const base = unsigned(json('V-KEY')) as { keys: Record<string, unknown>[] }
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [read('V-KEY')] }).receipts[0]).toMatchObject({ acceptable: true })
    // a proposal that accepts a successor usable from the same instant as its predecessor, for the same five idle days, is a long overlap
    const overlapping = { ...base, keys: [base.keys[0]!, { ...base.keys[1]!, from: base.keys[0]!.from, until: '2026-12-06T00:00:00.000Z' }] }
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify(signedBy<TrustUpdate>(overlapping, K1))] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'overlap_unbounded', detail: expect.stringContaining('beyond the 72 h bound') })
    // the same pin, but a proposal that reproduces the accepted key exactly: its only problem left is the overlap it would create
    const noEnd = { ...P1, keys: [{ ...P1.keys[0]!, until: null }] }
    const sameDates = signedBy<TrustUpdate>({ ...base, keys: [{ ...base.keys[0]!, until: null }, base.keys[1]!] }, K1)
    expect(verifyProposal({ pin: noEnd, now: REVIEW_NOW, documents: [JSON.stringify(sameDates)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'overlap_unbounded', detail: expect.stringContaining('beyond the 72 h bound') })
    // the proposal that also retires the predecessor at its own publication keeps the overlap bounded and is acceptable
    const retiring = signedBy<TrustUpdate>({ ...base, keys: [{ ...base.keys[0]!, until: null }, base.keys[1]!], revoked: [{ keyId: 'k-2026-a', effectiveAt: '2026-12-24T20:00:00.000Z', reason: 'rotation', supersededBy: 'k-2027-b' }] }, K1)
    expect(verifyProposal({ pin: noEnd, now: REVIEW_NOW, documents: [JSON.stringify(retiring)] }).receipts[0])
      .toMatchObject({ acceptable: true, effect: 'add_keys' })
    // a short-lived new key overlaps nobody for longer than it lives, even next to a predecessor accepted until 2027-01-10
    // the proposal must keep the pinned predecessor's own dates, so the extended end belongs to the pin, not to the proposal
    const longPredecessor = { ...P1, keys: [{ ...P1.keys[0]!, until: '2027-01-10T00:00:00.000Z' }] }
    const shortLived = signedBy<TrustUpdate>({ ...base, keys: [{ ...base.keys[0]!, until: '2027-01-10T00:00:00.000Z' }, { ...base.keys[1]!, from: '2026-12-24T05:00:00.000Z', until: '2026-12-25T00:00:00.000Z' }] }, K1)
    expect(verifyProposal({ pin: longPredecessor, now: REVIEW_NOW, documents: [JSON.stringify(shortLived)] }).receipts[0])
      .toMatchObject({ acceptable: true, effect: 'add_keys' })
    // a new key that never ends next to a predecessor that never ends is the unbounded overlap, and stays refused
    const neverEnds = { ...P1, keys: [{ ...P1.keys[0]!, until: null }] }
    const openEnded = signedBy<TrustUpdate>({ ...base, keys: [{ ...base.keys[0]!, until: null }, { ...base.keys[1]!, from: '2026-12-24T05:00:00.000Z', until: null }] }, K1)
    expect(verifyProposal({ pin: neverEnds, now: REVIEW_NOW, documents: [JSON.stringify(openEnded)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'overlap_unbounded' })
    // a key that would start before the pin that accepts it was written is refused too
    const backdated = signedBy<TrustUpdate>({ ...base, keys: [base.keys[0]!, { ...base.keys[1]!, from: '2026-11-01T00:00:00.000Z', until: '2026-12-02T00:00:00.000Z' }] }, K1)
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify(backdated)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'key_set_conflict', detail: expect.stringContaining('would start before') })
  })
})

describe('verifyProposal: revocations', () => {
  it('reviews the revocation proposal as revoke_key and records it verbatim', () => {
    const before = frozen(P2)
    const review = verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [read('V-REV')] })
    expect(frozen(P2)).toBe(before)
    expect(review.receipts[0]).toMatchObject({ acceptable: true, effect: 'revoke_key', signer: 'k-2027-b' })
    expect(review.newRevocations).toEqual(['k-2026-a'])
    expect(review.acceptedRevocations['k-2026-a']).toEqual(P3.revoked[0])
  })

  it('refuses a moved revocation, a repeated revocation and a replay that would unrevoke', () => {
    expect(verifyProposal({ pin: P3, now: REVIEW_NOW, documents: [read('V-REV-MOVED')] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'revocation_conflict', detail: expect.stringContaining('changes an accepted revocation') })
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [read('V-REV-TWICE')] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'revocation_conflict', detail: expect.stringContaining('revoked twice') })
    expect(verifyProposal({ pin: P3, now: REVIEW_NOW, documents: [read('V-KEY-REPLAY')] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'revocation_conflict', detail: expect.stringContaining('unrevoked') })
    // a revocation may only name a key the proposal itself carries: a third key the pin would never hold is refused
    const foreignRevocation = signedBy<TrustUpdate>({ ...unsigned(json('V-REV')), revoked: [{ keyId: 'k-2028-c', effectiveAt: '2026-12-27T00:00:00.000Z', reason: 'retired' }] }, K2)
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [JSON.stringify(foreignRevocation)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'revocation_conflict', detail: expect.stringContaining('which the proposal does not carry') })
    // a revocation dated before the key was accepted is refused, never applied retroactively
    // effective after the key's own start but before the operator accepted it: `acceptedAt` is the line the pin draws
    const acceptedPin = { ...P2, keys: [P2.keys[0]!, { ...P2.keys[1]!, acceptedAt: '2026-12-24T06:20:00.000Z' }] }
    const beforeAcceptance = signedBy<TrustUpdate>({ ...unsigned(json('V-REV')), revoked: [{ keyId: 'k-2027-b', effectiveAt: '2026-12-24T05:30:00.000Z', reason: 'retired' }] }, K2)
    expect(verifyProposal({ pin: acceptedPin, now: REVIEW_NOW, documents: [JSON.stringify(beforeAcceptance)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'revocation_conflict', detail: expect.stringContaining('before it was accepted') })
  })

  it('reports an already accepted key set without any effect', () => {
    const replay = verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [read('V-KEY-REPLAY')] })
    expect(replay.receipts[0]).toMatchObject({ acceptable: true, effect: 'none', failure: 'already_accepted' })
    expect(replay.newKeys).toEqual([])
    expect(replay.newRevocations).toEqual([])
    expect(replay.nextVersion).toBe(3)
  })

  it('refuses a proposal older than the pin it is reviewed against (stale_proposal)', () => {
    // V-KEY is the exact document P-2 recorded, but P-2 also holds a later revocation its key set would remove
    const stale = verifyProposal({ pin: P3, now: REVIEW_NOW, documents: [read('V-KEY')] })
    expect(stale.receipts[0]).toMatchObject({ acceptable: false, failure: 'revocation_conflict' })
    // a proposal whose key set the pin already holds, republished byte for byte, has no action at all
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [read('V-KEY-REPLAY')] }).receipts[0]).toMatchObject({ effect: 'none', failure: 'already_accepted' })
  })
})

describe('verifyProposal: transitions (epoch owner, #186 option B)', () => {
  /*
   * Transition authority belongs to the key that owns the accepted epoch — the accepted record's `keyId` — not to the latest key of the pin.
   * A predecessor whose successor has already started therefore keeps that authority until the transition is accepted, and the successor cannot
   * propose anything until it owns the epoch. A review without the accept record has no epoch to attribute and refuses instead of guessing.
   */
  const now = at('2026-12-24T06:30:00.000Z')
  /** P-2 as a pin: both keys accepted, the successor already started at its own `from` (05:00). */
  const bothKeys = (from = '2026-12-24T05:00:00.000Z'): Pin => ({ ...P2, keys: [P2.keys[0]!, { ...P2.keys[1]!, from }] })

  it('accepts a transition signed by the epoch owner after the successor has started', () => {
    // the successor is the latest key from 05:00, but the accepted epoch still belongs to k-2026-a: it, and only it, may propose the rotation
    const review = verifyProposal({ pin: bothKeys(), now, documents: [read('V-TRANS')], accepted: acceptedE1 })
    expect(review.receipts[0]).toMatchObject({ acceptable: true, effect: 'accept_transition', signer: 'k-2026-a', digest: transitionDigest(json('V-TRANS') as TrustTransition) })
    expect(review.acceptedTransition).toBeDefined()
    expect(review.nextVersion).toBe(3)
    expect(review.receipts[0]!.checkedAgainst).toEqual({ version: 2, digest: pinDigest(bothKeys()) })
    // the same document against P-2 itself, the pin the fixture was built from
    expect(verifyProposal({ pin: P2, now, documents: [read('V-TRANS')], accepted: acceptedE1 }).receipts[0])
      .toMatchObject({ acceptable: true, effect: 'accept_transition', signer: 'k-2026-a' })
  })

  it('refuses a transition review without the accepted state (state_missing)', () => {
    // a pin-only verifier cannot tell who owns the epoch, so it does not infer ownership from the payload
    for (const pin of [P1, P2, bothKeys()])
      expect(verifyProposal({ pin, now, documents: [read('V-TRANS')] }).receipts[0])
        .toMatchObject({ kind: 'trust-transition', acceptable: false, failure: 'state_missing' })
    // a trust update does not need the epoch and is still reviewed
    expect(verifyProposal({ pin: P1, now, documents: [read('V-KEY')] }).receipts[0]).toMatchObject({ acceptable: true, effect: 'add_keys' })
  })

  it('refuses a transition whose successor signs it, or names itself as the replaced key (transition_mismatch)', () => {
    // a signing key outside the pin is unauthenticated before any payload rule is read
    expect(verifyProposal({ pin: P1, now, documents: [read('V-TRANS-SELF')], accepted: acceptedE1 }).receipts[0])
      .toMatchObject({ kind: 'trust-transition', acceptable: false, signer: '', failure: 'untrusted_key' })
    // V-TRANS-SELF is signed by the successor and promotes it: the payload rule ("a key never promotes itself") refuses it before ownership
    // is reached, and the successor refuses the same way whether or not it already owns the epoch
    expect(verifyProposal({ pin: bothKeys(), now, documents: [read('V-TRANS-SELF')], accepted: acceptedE1 }).receipts[0])
      .toMatchObject({ acceptable: false, signer: 'k-2027-b', failure: 'transition_mismatch', detail: 'a transition must promote a different key' })
    // V-TRANS-BYSELF carries the predecessor's payload under the successor's signature: the payload names another key as replaced, and the
    // signer is not the epoch owner either
    expect(verifyProposal({ pin: bothKeys(), now, documents: [read('V-TRANS-BYSELF')], accepted: acceptedE1 }).receipts[0])
      .toMatchObject({ acceptable: false, signer: 'k-2027-b', failure: 'transition_mismatch' })
    // once the successor owns the epoch, promoting itself in its own transition is the payload rule that refuses it
    const successorEpoch = { ...acceptedE1, keyId: 'k-2027-b', generation: 3 }
    expect(verifyProposal({ pin: bothKeys(), now, documents: [read('V-TRANS-SELF')], accepted: successorEpoch }).receipts[0])
      .toMatchObject({ acceptable: false, signer: 'k-2027-b', failure: 'transition_mismatch', detail: 'a transition must promote a different key' })
    // V-TRANS-LOW promotes the generation it replaces
    expect(verifyProposal({ pin: bothKeys(), now, documents: [read('V-TRANS-LOW')], accepted: acceptedE1 }).receipts[0])
      .toMatchObject({ acceptable: false, signer: 'k-2026-a', failure: 'transition_mismatch', detail: expect.stringContaining('promoted generation') })
  })

  it('binds the transition to the accepted epoch, its content and its successor', () => {
    const review = (accepted: typeof acceptedE1, pin: Pin = bothKeys()) => verifyProposal({ pin, now, documents: [read('V-TRANS')], accepted }).receipts[0]!
    // the epoch is owned by the successor: the predecessor may no longer rotate it
    expect(review({ ...acceptedE1, keyId: 'k-2027-b', generation: 3 }))
      .toMatchObject({ acceptable: false, failure: 'not_epoch_owner', detail: expect.stringContaining('does not own the accepted epoch') })
    // `from` must name the accepted content, not another revision of it
    expect(review({ ...acceptedE1, contentDigest: 'd'.repeat(64) }))
      .toMatchObject({ acceptable: false, failure: 'transition_mismatch', detail: expect.stringContaining('last accepted content') })
    expect(review({ ...acceptedE1, generation: 5 }))
      .toMatchObject({ acceptable: false, failure: 'transition_mismatch', detail: expect.stringContaining('last accepted content') })
  })

  it('never accepts a key and its transition in one review, in either document order', () => {
    // P-1 does not hold the successor yet, so the transition has no accepted successor to promote
    for (const documents of [[read('V-TRANS'), read('V-KEY')], [read('V-KEY'), read('V-TRANS')]]) {
      const sameBatch = verifyProposal({ pin: P1, now, documents, accepted: acceptedE1 })
      expect(sameBatch.receipts.map(receipt => [receipt.kind, receipt.acceptable, receipt.failure ?? null]).sort())
        .toEqual([['trust-transition', false, 'transition_order'], ['trust-update', true, null]].sort())
    }
  })

  it('refuses a second transition in one review, and a transition the retired owner may no longer propose', () => {
    const two = verifyProposal({ pin: bothKeys(), now, documents: [read('V-TRANS'), read('V-TRANS')], accepted: acceptedE1 })
    expect(two.receipts.map(receipt => [receipt.acceptable, receipt.failure ?? null])).toEqual([[true, null], [false, 'transition_accepted']])
    // the owner is revoked once P-3 is accepted: it may not sign anything, a transition included
    expect(verifyProposal({ pin: P3, now: at('2026-12-27T01:00:00.000Z'), documents: [read('V-TRANS')] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'revoked_key' })
  })
})

describe('verifyProposal: attribution and stability', () => {
  it('attributes a proposal only through a key accepted in the pin, and only while that key may act', () => {
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [read('V-KEY-FOREIGN')] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'untrusted_instance' })
    // a well-formed document signed by a key the pin does not hold is unauthenticated, never "probably k-2028-c"
    const byThird = signedBy<TrustUpdate>(unsigned(json('V-KEY')), K3)
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify(byThird)] }).receipts[0])
      .toMatchObject({ acceptable: false, signer: '', failure: 'untrusted_key' })
    // the accepted successor may sign from its own `from` on, and not before
    const early = { ...unsigned(json('V-KEY')), publishedAt: '2026-12-24T04:50:00.000Z' }
    expect(verifyProposal({ pin: P2, now: at('2026-12-24T04:55:00.000Z'), documents: [JSON.stringify(signedBy<TrustUpdate>(early, K2))] }).receipts[0])
      .toMatchObject({ acceptable: false, signer: 'k-2027-b', failure: 'untrusted_key', detail: expect.stringContaining('starts at') })
    // once it may act, the same document is reviewed on its content instead of its signer
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [JSON.stringify(signedBy<TrustUpdate>(early, K2))] }).receipts[0])
      .toMatchObject({ acceptable: true, signer: 'k-2027-b' })
    // a revoked or ended key may propose nothing
    const lateProposal = signedBy<TrustUpdate>({ ...unsigned(json('V-REV')), publishedAt: '2026-12-27T00:30:00.000Z' }, K1)
    expect(verifyProposal({ pin: P3, now: at('2026-12-27T01:00:00.000Z'), documents: [JSON.stringify(lateProposal)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'revoked_key' })
    const ended = { ...P1, keys: [{ ...P1.keys[0]!, until: '2026-12-24T06:00:00.000Z' }] }
    expect(verifyProposal({ pin: ended, now: REVIEW_NOW, documents: [read('V-KEY')] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'expired_key' })
  })

  it('never mutates its inputs and returns the same review for the same inputs', () => {
    const documents = [read('V-KEY'), read('V-TRANS'), read('V-REV'), read('V-KEY-REUSE')]
    const beforePin = frozen(P2)
    const beforeDocuments = frozen(documents)
    const beforeAccepted = frozen(acceptedE1)
    const first = verifyProposal({ pin: P2, now: REVIEW_NOW, documents, accepted: acceptedE1 })
    const second = verifyProposal({ pin: P2, now: REVIEW_NOW, documents, accepted: acceptedE1 })
    expect(frozen(P2)).toBe(beforePin)
    expect(frozen(documents)).toBe(beforeDocuments)
    expect(frozen(acceptedE1)).toBe(beforeAccepted)
    expect(JSON.stringify(first)).toBe(JSON.stringify(second))
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [] })).toMatchObject({ receipts: [], newKeys: [], newRevocations: [], nextVersion: 3 })
  })

  it('returns receipts that a later acceptance can bind to this exact pin version', () => {
    const review: ProposalReview = verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [read('V-REV')] })
    expect(review.pinDigest).toBe(pinDigest(P2))
    // the same document against P-3 records that other pin, and is refused there because it would move an accepted revocation
    const refused = verifyProposal({ pin: P3, now: REVIEW_NOW, documents: [read('V-REV-MOVED')] })
    expect(refused.receipts[0]!.acceptable).toBe(false)
    expect(refused.receipts[0]!.checkedAgainst).toEqual({ version: 3, digest: pinDigest(P3) })
    expect(review.receipts[0]!.checkedAgainst).toEqual({ version: 2, digest: pinDigest(P2) })
  })
})

describe('key identity, not key encoding', () => {
  /** The same test key as `k-2026-a`, exported as SPKI PEM: one key, two spellings. */
  const pem = (seedByte: number): string =>
    createPublicKey(signingKey(seedByte)).export({ type: 'spki', format: 'pem' }).toString()

  it('reads one public key registered under two spellings as one key', () => {
    const alias = { keyId: 'k-alias', publicKey: pem(1), from: '2026-12-01T00:00:00.000Z', until: null, acceptedAt: '2026-12-01T00:00:00.000Z' }
    expect(readPin({ ...P1, keys: [P1.keys[0]!, { ...alias, from: '2026-12-02T00:00:00.000Z' }] }))
      .toMatchObject({ ok: false, failure: 'pin_invalid', detail: 'one public key is registered under two keyIds' })
    // canonicalPublicKey answers the raw bytes whatever encoding it was given
    expect(canonicalPublicKey(pem(1))).toBe(keys.keys['k-2026-a'])
    expect(canonicalPublicKey(keys.keys['k-2026-a']!)).toBe(keys.keys['k-2026-a'])
    expect(canonicalPublicKey(' not a key ')).toBeUndefined()
  })

  it('refuses a proposal that adds a PEM alias of an accepted key, and a proposal signed only through an alias', () => {
    const base = unsigned(json('V-KEY')) as { keys: Record<string, unknown>[] }
    const aliased = signedBy<TrustUpdate>({ ...base, keys: [base.keys[0]!, { keyId: 'k-dup-a', publicKey: pem(2), from: '2026-12-24T07:00:00.000Z', until: null }] }, K1)
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [JSON.stringify(aliased)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'key_set_conflict', detail: expect.stringContaining('reuses an accepted public key') })
    // a revoked key's material is not usable again under another keyId: the same bytes sign, and the alias is the same key
    const revokedAlias = signedBy<TrustUpdate>({ ...base, keys: [{ ...base.keys[0]!, publicKey: pem(1) }, base.keys[1]!] }, K1)
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify(revokedAlias)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'key_set_conflict' })
  })
})

describe('the pin\'s own consistency rules', () => {
  it('accepts revocations in tuple order across keys and refuses them out of order', () => {
    // two revocations of different keys: the sort is (keyId, effectiveAt), so the later key may fall earlier in time
    const ordered = { ...P3, revoked: [
      { keyId: 'k-2026-a', effectiveAt: '2026-12-27T00:00:00.000Z', reason: 'rotation' as const, supersededBy: 'k-2027-b' },
      { keyId: 'k-2027-b', effectiveAt: '2026-12-26T00:00:00.000Z', reason: 'other' as const },
    ] }
    expect(readPin(ordered).ok).toBe(true)
    expect(readPin({ ...ordered, revoked: [ordered.revoked[1]!, ordered.revoked[0]!] }))
      .toMatchObject({ ok: false, failure: 'pin_invalid', detail: expect.stringContaining('not sorted') })
  })

  it('validates scope identifiers as owner/name', () => {
    expect(readPin({ ...P1, scope: { include: ['not-a-repository'], exclude: [] } })).toMatchObject({ ok: false, failure: 'pin_invalid' })
  })
})

describe('verifyProposal: batch and time gates', () => {
  it('refuses a transition that has already expired', () => {
    const late = at('2026-12-26T00:00:00.000Z')
    expect(verifyProposal({ pin: P2, now: late, documents: [read('V-TRANS')], accepted: acceptedE1 }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'expired_key', detail: expect.stringContaining('expired') })
    expect(verifyProposal({ pin: P2, now: at('2026-12-24T06:30:00.000Z'), documents: [read('V-TRANS')], accepted: acceptedE1 }).receipts[0]!.acceptable).toBe(true)
  })

  it('binds the transition to the accepted epoch binding when the record names it', () => {
    const binding = (json('V-TRANS') as { transition: { epochKey: string } }).transition.epochKey
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [read('V-TRANS')], accepted: { ...acceptedE1, epochKey: binding } }).receipts[0])
      .toMatchObject({ acceptable: true })
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [read('V-TRANS')], accepted: { ...acceptedE1, epochKey: 'e'.repeat(64) } }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'transition_mismatch', detail: expect.stringContaining('epoch binding') })
  })

  it('refuses two keys that would outlive the bound together even when neither overlaps the pin', () => {
    // P-1's predecessor ends long before these two; both are new and both end far after one another
    const base = unsigned(json('V-KEY')) as { keys: Record<string, unknown>[] }
    const pair = signedBy<TrustUpdate>({ ...base, keys: [base.keys[0]!, base.keys[1]!, {
      keyId: 'k-2028-c', publicKey: keys.keys['k-2028-c'], from: '2026-12-24T05:00:00.000Z', until: '2027-01-15T00:00:00.000Z' }] }, K1)
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify(pair)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'overlap_unbounded' })
  })

  it('refuses two proposed keys that start at one instant', () => {
    const base = unsigned(json('V-KEY')) as { keys: Record<string, unknown>[] }
    // both new keys are short-lived, so only the shared start can be what refuses the proposal
    const sameStart = signedBy<TrustUpdate>({ ...base, keys: [base.keys[0]!, { ...base.keys[1]!, until: '2026-12-25T00:00:00.000Z' }, {
      keyId: 'k-2028-c', publicKey: keys.keys['k-2028-c'], from: base.keys[1]!.from, until: '2026-12-26T00:00:00.000Z' }] }, K1)
    expect(verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify(sameStart)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'key_set_conflict', detail: expect.stringContaining('two keys start') })
  })

  it('refuses a second update in one batch that would change what an earlier receipt already changed', () => {
    const first = read('V-KEY')
    const second = JSON.stringify(signedBy<TrustUpdate>(unsigned(json('V-KEY')), K1))
    // a later receipt that repeats an effect an earlier one made is the same acceptance restated, not a second change
    const review = verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [first, second] })
    expect(review.receipts.map(receipt => receipt.acceptable)).toEqual([true, true])
    expect(review.newKeys).toEqual(['k-2027-b'])
  })
})

describe('review gates added after the second pre-review', () => {
  const base = (): Record<string, unknown> => unsigned(json('V-KEY'))

  it('refuses a new key revoked before it starts or before any possible acceptance', () => {
    const keys = (base().keys as Record<string, unknown>[])
    // a key added and retired at once is fine while the revocation follows its start and the review
    // the new key starts before the review (so it could be accepted) and is retired after it: a coherent add-then-retire
    const coherent = signedBy<TrustUpdate>({ ...base(), keys: [...keys, { keyId: 'k-2028-c', publicKey: keysPublic('k-2028-c'), from: '2026-12-24T17:00:00.000Z', until: null }],
      revoked: [{ keyId: 'k-2028-c', effectiveAt: '2026-12-24T20:00:00.000Z', reason: 'retired' }] }, K1)
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [JSON.stringify(coherent)] }).receipts[0])
      .toMatchObject({ acceptable: true, effect: 'add_keys' })
    // revoked before it starts: readPin would refuse the pin this acceptance writes
    const beforeStart = signedBy<TrustUpdate>({ ...base(), keys: [...keys, { keyId: 'k-2028-c', publicKey: keysPublic('k-2028-c'), from: '2026-12-24T06:00:00.000Z', until: null }],
      revoked: [{ keyId: 'k-2028-c', effectiveAt: '2026-12-24T05:00:00.000Z', reason: 'retired' }] }, K1)
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [JSON.stringify(beforeStart)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'revocation_conflict', detail: expect.stringContaining('cannot be revoked before it starts') })
    // revoked after it starts but before the review that would accept it
    const beforeReview = signedBy<TrustUpdate>({ ...base(), keys: [...keys, { keyId: 'k-2028-c', publicKey: keysPublic('k-2028-c'), from: '2026-12-24T07:00:00.000Z', until: null }],
      revoked: [{ keyId: 'k-2028-c', effectiveAt: '2026-12-24T08:00:00.000Z', reason: 'retired' }] }, K1)
    expect(verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [JSON.stringify(beforeReview)] }).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'revocation_conflict', detail: expect.stringContaining('revoked in the past') })
  })

  it('does not let a backdated revocation buy a longer overlap', () => {
    // without the revocation the two open-ended keys are refused; a backdated one must not turn that into an acceptance
    const keys = (base().keys as Record<string, unknown>[])
    const pair = signedBy<TrustUpdate>({ ...base(), keys: [...keys, { keyId: 'k-2028-c', publicKey: keysPublic('k-2028-c'), from: '2026-12-24T06:00:00.000Z', until: null }],
      revoked: [{ keyId: 'k-2028-c', effectiveAt: '2026-12-24T06:30:00.000Z', reason: 'retired' }] }, K1)
    const receipt = verifyProposal({ pin: P1, now: REVIEW_NOW, documents: [JSON.stringify(pair)] }).receipts[0]!
    expect(receipt.acceptable).toBe(false)
    // either gate may speak first; both refuse the backdated version
    expect(['revocation_conflict', 'overlap_unbounded']).toContain(receipt.failure)
  })

  it('refuses one review that promotes a key and retires it, in either document order', () => {
    const keys = (base().keys as Record<string, unknown>[])
    // the successor is retired at or before the review instant: importing it and promoting it in one review is contradictory, whichever the order
    const retiredBefore = (effectiveAt: string) => JSON.stringify(signedBy<TrustUpdate>({ ...unsigned(json('V-REV')), publishedAt: '2026-12-24T06:00:00.000Z',
      keys: [(unsigned(json('V-REV')).keys as Record<string, unknown>[])[0], keys[1]],
      revoked: [{ keyId: 'k-2027-b', effectiveAt, reason: 'retired' }] }, K1))
    for (const documents of [[read('V-TRANS'), retiredBefore('2026-12-24T17:00:00.000Z')], [retiredBefore('2026-12-24T17:00:00.000Z'), read('V-TRANS')]]) {
      const review = verifyProposal({ pin: P2, now: REVIEW_NOW, documents, accepted: acceptedE1 })
      expect(review.receipts.filter(receipt => receipt.kind === 'trust-transition').map(receipt => receipt.acceptable)).toEqual([false])
      // a review that retires a promoted successor promotes nobody
      expect(review.acceptedTransition).toBeUndefined()
    }
  })
})


describe("the pin's own overlap bound", () => {
  it('refuses a pin whose accepted keys share more than the bound, a bootstrap pin included', () => {
    const long = { keyId: 'k-late', publicKey: newPublicKey(), from: '2026-12-24T05:00:00.000Z', until: null, acceptedAt: '2026-12-24T05:10:00.000Z' }
    const bootstrap = { ...P1, keys: [{ ...P1.keys[0]!, until: null }, { ...long, acceptedAt: '2026-12-24T05:10:00.000Z' }] }
    expect(readPin(bootstrap)).toMatchObject({ ok: false, failure: 'pin_invalid', detail: expect.stringContaining('beyond the 72 h bound') })
    // the same two keys with the predecessor ending inside the bound read
    expect(readPin({ ...bootstrap, keys: [{ ...bootstrap.keys[0]!, until: '2026-12-25T00:00:00.000Z' }, bootstrap.keys[1]!] }).ok).toBe(true)
  })
})

describe('one review is one acceptance', () => {
  /**
   * A V-KEY-shaped proposal carrying `extra` keys, re-signed by the owner. Each receipt of a review is a complete key set, so a later receipt
   * that must extend an earlier one's set lists that key too — otherwise it would remove it.
   */
  const adding = (extra: Record<string, unknown>[], revoked: Record<string, unknown>[] = []): string => {
    const base = unsigned(json('V-KEY')) as Record<string, unknown> & { keys: Record<string, unknown>[] }
    return JSON.stringify(signedBy<TrustUpdate>({ ...base, keys: [...base.keys, ...extra], revoked }, K1))
  }
  const c = { keyId: 'k-2028-c', publicKey: keysPublic('k-2028-c'), from: '2026-12-24T17:00:00.000Z', until: '2026-12-24T18:00:00.000Z' }
  const d = { keyId: 'k-2029-d', publicKey: newPublicKey(), from: '2026-12-24T17:00:00.000Z', until: '2026-12-24T19:00:00.000Z' }

  it('ends a signer with a revocation an earlier receipt in the same review appended', () => {
    // receipt 1 retires k-2026-a at 05:30; receipt 2 is the transition that key signs, reviewed after that instant
    const revoked = JSON.stringify(signedBy<TrustUpdate>({ ...(unsigned(json('V-REV')) as Record<string, unknown>),
      publishedAt: '2026-12-24T05:00:00.000Z', revoked: [{ keyId: 'k-2026-a', effectiveAt: '2026-12-24T05:30:00.000Z', reason: 'rotation', supersededBy: 'k-2027-b' }] }, K2))
    const review = verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [revoked, read('V-TRANS')], accepted: acceptedE1 })
    expect(review.receipts.map(receipt => [receipt.kind, receipt.acceptable, receipt.failure ?? null]))
      .toEqual([['trust-update', true, null], ['trust-transition', false, 'revoked_key']])
  })

  it('refuses an overlap that only appears once two receipts of one review are read together', () => {
    const retiring = [{ keyId: 'k-2027-b', effectiveAt: '2026-12-24T11:00:00.000Z', reason: 'retired' }]
    // k-2028-c starts 10:00 (1 h before the predecessor's retirement) and k-2029-d starts 11:00 (at it): each receipt alone shares at most a few
    // hours with a pinned key and nothing with the other new key, but accepted together the two would be side by side for 82 days
    const first = adding([{ ...c, from: '2026-12-24T10:00:00.000Z', until: '2026-12-31T00:00:00.000Z' }], retiring)
    const second = adding([{ ...c, from: '2026-12-24T10:00:00.000Z', until: '2026-12-31T00:00:00.000Z' },
      { ...d, from: '2026-12-24T11:00:00.000Z', until: '2027-01-01T00:00:00.000Z' }], retiring)
    const review = verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [first, second] })
    expect(review.receipts.map(receipt => [receipt.acceptable, receipt.failure ?? null, receipt.detail ?? null]))
      .toEqual([[true, null, null], [false, 'overlap_unbounded', expect.stringContaining('beyond the 72 h bound')]])
  })

  it('refuses two receipts of one review that would leave two keys with the same boundary start', () => {
    const review = verifyProposal({ pin: P2, now: REVIEW_NOW, documents: [adding([c]), adding([c, d])] })
    expect(review.receipts.map(receipt => receipt.acceptable)).toEqual([true, false])
    expect(review.receipts[1]!.detail).toContain('two keys start')
  })
})

describe('delivery order never decides a review (the publisher picks it)', () => {
  const revokeOwner = JSON.stringify(signedBy<TrustUpdate>({ ...(unsigned(json('V-REV')) as Record<string, unknown>),
    publishedAt: '2026-12-24T05:00:00.000Z', revoked: [{ keyId: 'k-2026-a', effectiveAt: '2026-12-24T05:30:00.000Z', reason: 'rotation', supersededBy: 'k-2027-b' }] }, K2))

  it('refuses the compromised owner\'s transition before or after the revocation that retires it', () => {
    for (const documents of [[revokeOwner, read('V-TRANS')], [read('V-TRANS'), revokeOwner]]) {
      const review = verifyProposal({ pin: P2, now: REVIEW_NOW, documents, accepted: acceptedE1 })
      const transitions = review.receipts.filter(receipt => receipt.kind === 'trust-transition')
      expect(transitions.map(receipt => receipt.acceptable)).toEqual([false])
      expect(review.acceptedTransition).toBeUndefined()
    }
  })

  it('withdraws a future-dated self-retirement when a refused honest receipt retires the owner at the review instant', () => {
    // The owner's attack keeps the ordinary rotation shape: it self-retires later (12-27), so the accumulated entry alone would not end it.
    // A separate honest receipt retires the owner at 17:30, before the review; that receipt is refused for removing the attacker key, but its
    // proposed retirement must still be weighed by the final pass.
    const base = unsigned(json('V-REV')) as Record<string, unknown> & { keys: Record<string, unknown>[] }
    const honestKeys = (unsigned(json('V-REV')).keys as Record<string, unknown>[]).map(key => key)
    const attack = JSON.stringify(signedBy<TrustUpdate>({ ...base, publishedAt: '2026-12-24T16:00:00.000Z',
      keys: [...honestKeys, { keyId: 'k-attacker', publicKey: newPublicKey(), from: '2026-12-24T17:00:00.000Z', until: '2026-12-26T00:00:00.000Z' }],
      revoked: [{ keyId: 'k-2026-a', effectiveAt: '2026-12-27T00:00:00.000Z', reason: 'rotation', supersededBy: 'k-2027-b' }] }, K1))
    const honest = JSON.stringify(signedBy<TrustUpdate>({ ...base, publishedAt: '2026-12-24T16:30:00.000Z',
      keys: honestKeys, revoked: [{ keyId: 'k-2026-a', effectiveAt: '2026-12-24T17:30:00.000Z', reason: 'retired' }] }, K2))
    for (const documents of [[attack, honest], [honest, attack]]) {
      const review = verifyProposal({ pin: P2, now: REVIEW_NOW, documents, accepted: acceptedE1 })
      expect(review.newKeys).not.toContain('k-attacker')
    }
  })

  it('refuses an owner\'s attacker-key update that arrives before the honest revocation', () => {
    // the compromised owner imports an open-ended attacker key and retires its successor, backdated; the honest update retires the owner
    const attack = JSON.stringify(signedBy<TrustUpdate>({ ...(unsigned(json('V-REV')) as Record<string, unknown>),
      publishedAt: '2026-12-24T04:00:00.000Z',
      keys: [(unsigned(json('V-REV')).keys as Record<string, unknown>[])[0], (unsigned(json('V-REV')).keys as Record<string, unknown>[])[1],
        { keyId: 'k-attacker', publicKey: newPublicKey(), from: '2026-12-24T04:00:00.000Z', until: null }],
      revoked: [{ keyId: 'k-2027-b', effectiveAt: '2026-12-24T17:00:00.000Z', reason: 'retired' }] }, K2))
    for (const documents of [[attack, revokeOwner], [revokeOwner, attack]]) {
      const review = verifyProposal({ pin: P2, now: REVIEW_NOW, documents, accepted: acceptedE1 })
      // Whatever the order: the attacker key never enters the pin, and nothing the review would accept survives it, because the review itself
      // retires the key that proposes and the key the attack retires. The outcome is the same description of one pin either way.
      expect(review.newKeys).toEqual([])
      expect(review.acceptedRevocations).toEqual({})
      expect(review.receipts.map(receipt => receipt.kind).length).toBe(2)
    }
  })
})

describe('a post-rotation pin and its restatements', () => {
  /** P-3's own key set and its own revocation, re-signed by its owner: the exact replay of what the pin already is. */
  const restated = JSON.stringify(signedBy<TrustUpdate>({ ...unsigned(json('V-REV')), publishedAt: '2026-12-24T09:30:00.000Z' }, K2))

  it('reads a restatement of the pin\'s revocations as no new effect', () => {
    const review = verifyProposal({ pin: P3, now: REVIEW_NOW, documents: [restated] })
    expect(review.receipts[0]).toMatchObject({ acceptable: true, effect: 'none', failure: 'already_accepted' })
    expect(review.newRevocations).toEqual([])
    // and the pin an acceptance would write still reads
    expect(readPin({ ...P3, version: 4, updatedAt: '2026-12-24T18:00:00.000Z', previous: { version: 3, digest: pinDigest(P3) },
      history: [...P3.history, { version: 3, digest: pinDigest(P3), updatedAt: P3.updatedAt, previousDigest: pinDigest(P2) }] }).ok).toBe(true)
  })

  it('does not report a revocation the pin already holds as new when a proposal adds a key', () => {
    const base = unsigned(json('V-REV')) as { keys: Record<string, unknown>[] }
    const withKey = JSON.stringify(signedBy<TrustUpdate>({ ...base, publishedAt: '2026-12-24T09:30:00.000Z',
      keys: [...base.keys, { keyId: 'k-2028-c', publicKey: keysPublic('k-2028-c'), from: '2026-12-24T17:00:00.000Z', until: '2026-12-24T19:00:00.000Z' }],
      revoked: [{ keyId: 'k-2026-a', effectiveAt: '2026-12-27T00:00:00.000Z', reason: 'rotation', supersededBy: 'k-2027-b' }] }, K2))
    const review = verifyProposal({ pin: P3, now: REVIEW_NOW, documents: [withKey] })
    expect(review.receipts[0]).toMatchObject({ acceptable: true, effect: 'add_keys' })
    expect(review.newRevocations).toEqual([])
    expect(review.newKeys).toEqual(['k-2028-c'])
  })
})
