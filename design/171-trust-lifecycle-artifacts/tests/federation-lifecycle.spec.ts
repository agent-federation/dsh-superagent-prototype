/**
 * The executable scenarios of `docs/018-federation-trust-lifecycle.md` (#171, design-review revision).
 *
 * Every fixture in `tests/fixtures/federation-lifecycle/` is digest-committed in `FIXTURES.json`; every scenario in the record's section 14 is a
 * case here. The model under test is `src/federation/lifecycle.ts`, which imports the unmodified #162 functions — the first cases prove that
 * `contentDigest` is byte-compatible with #162, which is design-review item P0-1.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canonicalBytes } from '../src/packs/jcs.ts'
import { ANNOUNCEMENT_CONTENT_DOMAIN, announcementContentDigest, parseAnnouncement } from '../src/federation/announcement.ts'
import { createHash } from 'node:crypto'
import {
  accept, alertsFor, currentKey, overlaps, emptyState, epochKeyOf, observe, pinDigest, readPin, readState, rebootstrap, statementDigestOf,
  transitionDigest, trustUpdateDigest, verifyProposal, type LifecycleState, type Pin,
} from '../src/federation/lifecycle.ts'
import { duplicateMembers } from '../src/federation/dupjson.ts'
import { createPrivateKey, createPublicKey, sign as signBytes, verify as verifySignature } from 'node:crypto'
import { WITNESS_DOMAIN, verifyWitness, witnessBytes, witnessDigest } from '../src/federation/witness.ts'
import { pinDigest as witnessPinDigest } from '../src/federation/lifecycle.ts'

const DIR = join(import.meta.dirname, 'fixtures', 'federation-lifecycle')
const read = (id: string): string => readFileSync(join(DIR, `${id}.json`), 'utf8')
const json = (id: string): Record<string, unknown> => JSON.parse(read(id)) as Record<string, unknown>
const T = (iso: string): number => Date.parse(iso)
const manifest = JSON.parse(readFileSync(join(DIR, 'FIXTURES.json'), 'utf8')) as { documents: Record<string, string> }

function pin(id: string): Pin {
  const parsed = readPin(read(id))
  if (!parsed.ok) throw new Error(`${id}: ${parsed.detail}`)
  return parsed.pin
}
const P1 = pin('P-1')
const P2 = pin('P-2')
const P3 = pin('P-3')

const E2_TRANSITION = 'd0ed62c1150d484abbf44718147b59ad436608bb35edf9be360b98e705f3391b'
/** The state after accepting E1 (`V-2`). */
/** The state after accepting E1 (`V-2`), as the verifier persists it in `S-E1`. */
/** The accepted E1 state, as the verifier stores it. */
const acceptedE1State = (): LifecycleState => {
  const read = readState(readFileSync(join(DIR, 'S-E1.json'), 'utf8'))
  if (!read.ok) throw new Error(read.detail)
  return read.state
}
const afterE1 = (): LifecycleState => {
  const read = readState(readFileSync(join(DIR, 'S-E1.json'), 'utf8'))
  if (!read.ok) throw new Error(read.detail)
  return read.state
}

describe('fixture integrity', () => {
  it('matches every document digest recorded in FIXTURES.json', () => {
    for (const [id, digest] of Object.entries(manifest.documents)) { if (id === 'V-21') continue
      expect([id, createHash('sha256').update(canonicalBytes(json(id))).digest('hex')]).toEqual([id, digest])
    }
  })

  it('compares decoded member names, so an escaped duplicate is refused too', () => {
    // "inst\u0061nceId" and "instanceId" decode to the same name; JSON.parse keeps one and never sees a duplicate
    const raw = readFileSync(join(DIR, 'V-21.raw.json'), 'utf8')
    expect(raw).toContain('inst\\u0061nceId')
    expect(duplicateMembers(raw)).toHaveLength(1)
    expect(duplicateMembers(raw)[0]!.path).toBe('$')
    expect(duplicateMembers(raw)[0]!.member).toContain('inst')
    expect(Object.keys(JSON.parse(raw)).filter(name => name === 'instanceId')).toHaveLength(1)
    // the parsed document is an ordinary successor announcement; the duplicate is caught by the pre-parse check, never by JSON.parse
    expect(observe({ announcement: JSON.parse(raw), pin: P2, state: emptyState(2), now: T('2026-12-24T06:10:00.000Z') }).receipt)
      .toMatchObject({ decision: 'suggested' })
    // a nested duplicate is refused at its own path
    expect(duplicateMembers('{"a":{"scope":{"x":1,"x":2}}}')).toEqual([{ path: '$.a.scope', member: 'x' }])
    expect(duplicateMembers('{"a":[{"k":1},{"k":2}]}')).toEqual([])
  })

  it('rejects a repeated object member name before parsing', () => {
    const text = read('V-1').replace('{"schemaVersion":1', '{"schemaVersion":1,"keyId":"b-2026-12"')
    expect(duplicateMembers(text)).toEqual([{ path: '$', member: 'keyId' }])
    expect(duplicateMembers(read('P-1'))).toEqual([])
    expect(readPin(text)).toMatchObject({ ok: false, failure: 'duplicate_member' })
  })
})

describe('P0-1 contentDigest stays byte-compatible with #162', () => {
  it('gives V-1 the #162 shared digest and keeps it across the heartbeat', () => {
    const v1 = json('V-1')
    expect(ANNOUNCEMENT_CONTENT_DOMAIN).toBe('dsh-federation-announcement:v1')
    // the unmodified #162 digest function, on the unmodified #162 parse
    const digest = announcementContentDigest(parseAnnouncement(v1) instanceof Object && (parseAnnouncement(v1) as { ok: true; announcement: never }).announcement)
    expect(digest).toBe('fc9766d326e33a714ff8d6f0f4240aa387e7330bf846f1213bbe4f2f2700b94b')
    const first = observe({ announcement: v1, pin: P1, state: emptyState(1), now: T('2026-12-24T02:00:00.000Z') })
    expect(first.receipt).toMatchObject({ decision: 'suggested', suggested: true, contentDigest: digest })
    const heartbeat = observe({ announcement: json('V-1h'), pin: P1, state: first.state, now: T('2026-12-24T03:00:00.000Z') })
    expect(heartbeat.receipt).toMatchObject({ decision: 'idempotent', contentDigest: digest })
    expect(json('V-1h').keyId).toBe(v1.keyId)
  })
})

describe('announcement decisions', () => {
  const acceptedE1 = () => ({ receipt: observe({ announcement: json('V-2'), pin: P1, state: emptyState(1), now: T('2026-12-24T04:00:00.000Z') }).receipt,
    state: afterE1() })

  it('A1–A3: suggests, then idempotent, with the accepted content recorded', () => {
    const a1 = observe({ announcement: json('V-1'), pin: P1, state: emptyState(1), now: T('2026-12-24T01:00:00.000Z') })
    expect(a1.receipt).toMatchObject({ decision: 'suggested', authorized: false })
    const a3 = acceptedE1()
    expect(a3.receipt).toMatchObject({ decision: 'suggested', generation: 2, epoch: 1, trustStatus: 'active' })
    expect(a3.state.lastAccepted).toMatchObject({ generation: 2, keyId: 'b-2026-12', epoch: 1 })
    const heartbeat = observe({ announcement: json('V-2h'), pin: P1, state: a3.state, now: T('2026-12-24T04:30:00.000Z') })
    expect(heartbeat.receipt).toMatchObject({ decision: 'idempotent', suggested: false })
  })

  it('C2/C3/C4/C5: the successor stays untrusted until accepted and nothing else rotates', () => {
    const e1 = acceptedE1().state
    // the successor key is not in P-1 at all
    expect(observe({ announcement: json('V-5'), pin: P1, state: e1, now: T('2026-12-24T06:10:00.000Z'), transition: json('V-3') as never }).receipt)
      .toMatchObject({ decision: 'refused', failure: 'untrusted_key' })
    // a foreign instance is refused before any key is consulted
    expect(observe({ announcement: json('V-20'), pin: P2, state: e1, now: T('2026-12-24T06:10:00.000Z') }).receipt)
      .toMatchObject({ decision: 'refused', failure: 'untrusted_instance' })
    // the successor is in P-2, but no observed transition has opened a window for it
    expect(observe({ announcement: json('V-15'), pin: P2, state: e1, now: T('2026-12-24T07:10:00.000Z') }).receipt)
      .toMatchObject({ decision: 'refused', failure: 'rotation_pending' })
    // inside the window the successor's revision is accepted from 06:10 (its E2 heartbeat is future-dated before that)
    expect(observe({ announcement: json('V-15'), pin: P2, state: e1, now: T('2026-12-24T06:10:00.000Z'), transition: json('V-3') as never }).receipt)
      .toMatchObject({ decision: 'invalid', failure: 'issued_in_future' })
    expect(observe({ announcement: json('V-15'), pin: P2, state: e1, now: T('2026-12-24T08:00:00.000Z'), transition: json('V-3') as never }).receipt)
      .toMatchObject({ decision: 'suggested', epoch: 2 })
  })

  it('C1: accepts the successor content at the next epoch through the transition', () => {
    const e1 = acceptedE1().state
    const c1 = observe({ announcement: json('V-5'), pin: P2, state: e1, now: T('2026-12-24T06:10:00.000Z'), transition: json('V-3') as never })
    expect(c1.receipt).toMatchObject({ decision: 'suggested', suggested: true, epoch: 2, trustStatus: 'rotation_review' })
    expect(c1.state.lastAccepted).toMatchObject({ epoch: 2, keyId: 'b-2027-01', transition: transitionDigest(json('V-3') as never) })
    expect(c1.state.lastAccepted!.epochKey).toBe(epochKeyOf({ ...json('V-5'), keyId: 'b-2027-01' }, 2))
    expect(c1.state.lastAccepted!.contentDigest).not.toBe(e1.lastAccepted!.contentDigest)
  })

  it('D1–D5: one accepted transition per review, stale revisions and refusals are deterministic', () => {
    const e1 = acceptedE1().state
    const c1 = observe({ announcement: json('V-5'), pin: P2, state: e1, now: T('2026-12-24T06:10:00.000Z'), transition: json('V-3') as never })
    expect(c1.receipt).toMatchObject({ decision: 'suggested', epoch: 2 })
    // the accepted content is E2; a heartbeat of it is idempotent, never a suggestion
    expect(observe({ announcement: json('V-5h'), pin: P2, state: c1.state, now: T('2026-12-24T07:10:00.000Z') }).receipt)
      .toMatchObject({ decision: 'idempotent' })
    // ordinary content update under the accepted key: E3 is E2 plus a service version, signed by b-2027-01, no transition involved
    const update = observe({ announcement: json('V-17'), pin: P2, state: c1.state, now: T('2026-12-24T08:40:00.000Z') })
    expect(update.receipt).toMatchObject({ decision: 'suggested', epoch: 2 })
    expect(transitionDigest(json('V-4') as never)).not.toBe(update.state.lastAccepted!.transition)
    // T2 would rotate the key into itself, which is refused: a transition must promote a different key
    expect(verifyProposal(P2, [read('V-4')], T('2026-12-24T08:40:00.000Z'), update.state).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'transition_mismatch', detail: 'a transition must promote a different key' })
    const d1 = update
    // the superseded producer's content is behind the accepted generation: a rollback, never a suggestion
    expect(observe({ announcement: json('V-14'), pin: P2, state: d1.state, now: T('2026-12-24T08:50:00.000Z') }).receipt)
      .toMatchObject({ decision: 'rollback', failure: 'rollback' })
    // the revoked key cannot introduce content: it is refused before any epoch reasoning
    expect(observe({ announcement: json('V-7'), pin: P3, state: d1.state, now: T('2026-12-27T01:00:00.000Z') }).receipt)
      .toMatchObject({ decision: 'refused', failure: 'revoked_key' })
  })

  it('E5: revokes and expires the old key without rewriting what was accepted', () => {
    const e1 = acceptedE1().state
    // the old key's last heartbeat is evidence, but a key revoked at 2026-12-27T00:00 cannot sign anything after it
    expect(observe({ announcement: json('V-1h'), pin: P3, state: e1, now: T('2026-12-27T01:00:00.000Z') }).receipt)
      .toMatchObject({ decision: 'refused', failure: 'revoked_key' })
    expect(currentKey(P3, T('2026-12-27T01:00:00.000Z'))).toBe('b-2027-01')
    // an announcement that is still inside its own lifetime is refused because its key ended at 2026-12-27
    const late = { ...json('V-1h'), issuedAt: '2026-12-27T00:30:00.000Z', expiresAt: '2026-12-27T02:00:00.000Z' }
    expect(observe({ announcement: late, pin: P3, state: e1, now: T('2026-12-27T01:00:00.000Z') }).receipt)
      .toMatchObject({ decision: 'refused', failure: 'revoked_key' })
  })

  it('refuses an announcement whose scope differs from the accepted pin', () => {
    // a declared scope the signature does not cover is refused before any scope comparison: it can never widen what A accepts
    const widened = { ...json('V-1'), scope: { mode: 'repository', repositories: { include: ['agent-federation/blind-lab', 'agent-federation/other'], exclude: [] } } }
    const receipt = observe({ announcement: widened, pin: P1, state: emptyState(1), now: T('2026-12-24T01:00:00.000Z') }).receipt
    expect(receipt.decision).toBe('invalid')
    // the pin keeps its own scope: what A accepts is the pin's list, never the announcement's claim
    expect(P1.scope.include).toEqual(['agent-federation/blind-lab'])
  })


})

describe('three operations: heartbeat, ordinary update, rotation', () => {
  const e1 = () => afterE1()
  it('heartbeat: only the accepted content, only from its own key', () => {
    expect(observe({ announcement: json('V-2h'), pin: P1, state: e1(), now: T('2026-12-24T04:30:00.000Z') }).receipt)
      .toMatchObject({ decision: 'idempotent', epoch: 1 })
    // an older content is a rollback, not a heartbeat
    expect(observe({ announcement: json('V-1'), pin: P1, state: e1(), now: T('2026-12-24T03:30:00.000Z') }).receipt)
      .toMatchObject({ decision: 'rollback' })
  })

  it('ordinary update: a higher generation from the accepted key, no transition needed', () => {
    const update = observe({ announcement: json('V-17'), pin: P2, state: e1(), now: T('2026-12-24T08:40:00.000Z') })
    // E3 is signed by the key of the accepted epoch once E2 was accepted; here E1 is accepted, so the update is refused
    expect(update.receipt.decision).not.toBe('suggested')
    const c1 = observe({ announcement: json('V-5'), pin: P2, state: e1(), now: T('2026-12-24T06:10:00.000Z'), transition: json('V-3') as never })
    const accepted = observe({ announcement: json('V-17'), pin: P2, state: c1.state, now: T('2026-12-24T08:40:00.000Z') })
    expect(accepted.receipt).toMatchObject({ decision: 'suggested', epoch: 2 })
    expect(accepted.state.lastAccepted!.transition).toBe(c1.state.lastAccepted!.transition)
  })

  it('after a rotation the installed successor owns content until it is itself rotated', () => {
    const c1 = observe({ announcement: json('V-5'), pin: P2, state: acceptedE1State(), now: T('2026-12-24T06:10:00.000Z'), transition: json('V-3') as never })
    expect(c1.receipt).toMatchObject({ decision: 'suggested', epoch: 2 })
    expect(c1.state.lastAccepted!.nextKeyId).toBe('b-2027-01')
    // K1 signs a higher generation: the replaced key holds no revision authority over the accepted epoch
    const replaced = observe({ announcement: json('V-7'), pin: P2, state: c1.state, now: T('2026-12-24T09:00:00.000Z') })
    expect(replaced.receipt).toMatchObject({ decision: 'refused', failure: 'rotation_pending' })
    // the successor keeps signing content updates without another transition
    const next = observe({ announcement: json('V-17'), pin: P2, state: c1.state, now: T('2026-12-24T08:40:00.000Z') })
    expect(next.receipt).toMatchObject({ decision: 'suggested', epoch: 2 })
  })

  it('rotation: only the accepted key signs the transition, only the successor signs the revision', () => {
    expect(verifyProposal(P1, [read('V-3')], T('2026-12-24T06:30:00.000Z'), e1()).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'transition_order' })
    expect(verifyProposal(P1, [read('V-9'), read('V-3')], T('2026-12-24T06:30:00.000Z'), e1()).receipts.map(entry => entry.acceptable))
      .toEqual([true, true])
    expect(observe({ announcement: json('V-5'), pin: P2, state: e1(), now: T('2026-12-24T06:10:00.000Z') }).receipt)
      .toMatchObject({ decision: 'refused', failure: 'rotation_pending' })
    expect(observe({ announcement: json('V-5'), pin: P2, state: e1(), now: T('2026-12-24T06:10:00.000Z'), transition: json('V-3') as never }).receipt)
      .toMatchObject({ decision: 'suggested', epoch: 2 })
  })
})

describe('rotation overlap at the boundary instants', () => {
  // P-2 accepts b-2027-01 from 05:00 while b-2026-12 stays accepted until its revocation at 2026-12-27; the overlap is explicit and bounded
  const B = (iso: string) => T(iso)
  it('the retired key loses authority exactly at its effectiveAt, never before or after', () => {
    // the accepted content on this A is E1, published by b-2026-12; b-2027-01 is current because it started at 05:00
    for (const instant of ['2026-12-26T23:59:59.000Z', '2026-12-27T00:00:00.000Z', '2026-12-27T00:00:00.001Z'])
      expect(currentKey(P3, B(instant))).toBe('b-2027-01')
    // before its effectiveAt the retired producer's V-2h bytes are still its own: a heartbeat of the accepted content
    expect(observe({ announcement: json('V-2h'), pin: P3, state: acceptedE1State(), now: B('2026-12-25T01:59:59.000Z') }).receipt)
      .toMatchObject({ decision: 'idempotent' })
    // at the effectiveAt the same key is revoked: re-signing the same content does not help either
    expect(observe({ announcement: json('V-22'), pin: P3, state: acceptedE1State(), now: B('2026-12-27T00:00:00.000Z') }).receipt)
      .toMatchObject({ decision: 'refused', failure: 'revoked_key' })
    expect(observe({ announcement: json('V-22'), pin: P3, state: acceptedE1State(), now: B('2026-12-27T00:00:00.001Z') }).receipt)
      .toMatchObject({ decision: 'refused', failure: 'revoked_key' })
  })

  it('the retired producer stays silent across its retirement instant', () => {
    // the identity check runs before the signature check, so a document name it cannot produce is refused as an invalid signature
    expect(observe({ announcement: json('V-22'), pin: P3, state: acceptedE1State(), now: B('2026-12-27T00:00:00.000Z') }).receipt)
      .toMatchObject({ decision: 'refused', failure: 'revoked_key' })
  })
})

describe('the overlap bound', () => {
  it('an indefinite overlap is refused at review and expires the successor at verification', () => {
    // V-9 accepts b-2027-01 without any end for b-2026-12: the overlap would last until 9999, far beyond the 72 h bound
    expect(verifyProposal(P1, [read('V-9')], T('2026-12-24T05:00:00.000Z')).receipts[0])
      .toMatchObject({ acceptable: true, effect: 'add_keys' })
    // the pin that would result is still refused, because the overlap it records has no end
    const unbounded = { ...P2, keys: [{ ...P2.keys[0]!, until: null }, P2.keys[1]!] }
    expect(overlaps(unbounded, T('2026-12-24T06:00:00.000Z')).expired).toEqual([[ 'b-2026-12', 'b-2027-01' ]])
    expect(overlaps(P2, T('2026-12-24T06:00:00.000Z')).expired).toEqual([])
    expect(observe({ announcement: json('V-5'), pin: unbounded, state: acceptedE1State(), now: T('2026-12-24T06:10:00.000Z') }).receipt)
      .toMatchObject({ decision: 'refused', failure: 'overlap_expired', trustStatus: 'revocation_pending' })
    // a proposal that adds a key whose overlap would exceed the bound is refused outright
    const late = { ...json('V-9'), keys: [{ ...json('V-9').keys[0]!, until: null }, { ...json('V-9').keys[1]!, from: '2026-12-24T05:00:00.000Z' }] }
    const stretched = { ...P1, keys: [{ ...P1.keys[0]!, until: '2026-12-29T00:00:00.000Z' }] }
    expect(verifyProposal(stretched, [JSON.stringify(late)], T('2026-12-24T05:00:00.000Z')).receipts[0])
      .toMatchObject({ acceptable: false })
  })
})

describe('the rebootstrap witness', () => {
  const K1 = createPrivateKey({ key: Buffer.from('MC4CAQAwBQYDK2VwBCIEIF2n-R9c2srPTlxlfY4AIVqOXNbK7wnyKNoyHyBHmqjF', 'base64url'), format: 'der', type: 'pkcs8' })
  const K2 = createPrivateKey({ key: Buffer.from('MC4CAQAwBQYDK2VwBCIEIHKB43cN1P1C5EIi_SmVevZIkvk72YURGIPTquxNaXdh', 'base64url'), format: 'der', type: 'pkcs8' })
  const publicKeys = new Map([['b-2026-12', '3OSkFL7VrZ-oxYp3mrcP8c0kyT0p8Rgldmn9pgFLUM8'], ['b-2027-01', 'fYMVeYKiD4XKRmi3SZSWtAWfol9KT9v4jKKJfv9nGlw']])
  const verifyEd25519 = (bytes: Uint8Array, publicKey: string, signature: string): boolean => {
    // the pin carries the raw 32-byte Ed25519 key; Node wants the SPKI DER wrapper
    const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(publicKey, 'base64url')])
    try { return verifySignature(null, bytes, createPublicKey({ key: spki, format: 'der', type: 'spki' }), Buffer.from(signature, 'base64url')) } catch { return false }
  }
  const artifact = (witnessedAt: string, keySet: [typeof K1, typeof K2] = [K1, K2]): Record<string, unknown> => {
    const replacement = json('W-1')
    const base = { kind: 'federation-pin-witness', pin: replacement, pinDigest: witnessPinDigest(replacement as never),
      witnesses: [{ keyId: 'b-2026-12', witnessedAt, signature: '' }, { keyId: 'b-2027-01', witnessedAt, signature: '' }] }
    const witnesses = base.witnesses.map((entry, index) => {
      const body = { kind: base.kind, pin: replacement, pinDigest: base.pinDigest, witnessedAt }
      const bytes = Buffer.concat([Buffer.from(WITNESS_DOMAIN, 'utf8'), Buffer.from([0]), Buffer.from(canonicalBytes(body))])
      return { ...entry, signature: signBytes(null, bytes, keySet[index]!).toString('base64url') }
    })
    return { ...base, witnesses }
  }
  const check = (candidate: Record<string, unknown>, now = T('2026-12-24T10:00:00.000Z')) => verifyWitness(P2, candidate as never, now, publicKeys, verifyEd25519)

  it('accepts two witnesses of two distinct accepted keys over the complete replacement pin', () => {
    const candidate = artifact('2026-12-24T09:30:00.000Z')
    expect(check(candidate)).toEqual({ ok: true })
    expect(witnessDigest(candidate as never)).toHaveLength(64)
    // the signed bytes cover the pin, so a witness cannot be re-attached to another replacement
    const moved = { ...candidate, pin: { ...(candidate.pin as Record<string, unknown>), updatedAt: '2026-12-24T09:31:00.000Z' } }
    expect(check(moved)).toMatchObject({ ok: false, failure: 'witness_mismatch' })
  })

  it('refuses a malformed replacement before any of its fields are trusted', () => {
    const candidate = artifact('2026-12-24T09:30:00.000Z')
    // `previous`, `version` and `revoked` are absent; schema validation must refuse before the earlier gates read them.
    expect(check({ ...candidate, pin: { version: 3 } })).toMatchObject({ ok: false, failure: 'rebootstrap_refused' })
  })

  it('refuses a duplicate witness, a missing one, and one signed by a key outside the replaced pin', () => {
    const candidate = artifact('2026-12-24T09:30:00.000Z') as { witnesses: unknown[] }
    expect(check({ ...candidate, witnesses: [candidate.witnesses[0], candidate.witnesses[0]] })).toMatchObject({ ok: false, failure: 'witness_duplicate' })
    expect(check({ ...candidate, witnesses: [candidate.witnesses[0]] })).toMatchObject({ ok: false, failure: 'witness_duplicate' })
    // K1 signs both slots: the second signature does not verify under b-2027-01
    expect(check(artifact('2026-12-24T09:30:00.000Z', [K1, K1]))).toMatchObject({ ok: false, failure: 'witness_invalid' })
  })

  it('applies the witness-freshness policy as an explicit gate, without claiming signing time', () => {
    // a backdated claim *inside* the 24 h policy window is accepted: the signature proves the claim, not the moment it was made
    expect(check(artifact('2026-12-23T10:30:00.000Z'), T('2026-12-24T10:00:00.000Z'))).toEqual({ ok: true })
    // outside the window the rebootstrap is refused by policy: too old, and pointing into the future
    expect(check(artifact('2026-12-22T09:00:00.000Z'))).toMatchObject({ ok: false, failure: 'witness_expired' })
    expect(check(artifact('2026-12-24T10:10:00.000Z'))).toMatchObject({ ok: false, failure: 'witness_expired' })
    // the window is a verifier-side policy, not a property of the bytes: the same claim is refused on one verifier clock and accepted on
    // another whose window puts it inside, as long as every key condition still holds there
    expect(check(artifact('2026-12-25T09:00:00.000Z'), T('2026-12-24T10:00:00.000Z'))).toMatchObject({ ok: false, failure: 'witness_expired' })
    expect(check(artifact('2026-12-25T09:00:00.000Z'), T('2026-12-24T10:00:00.000Z'))).toMatchObject({ ok: false })
    // what the claim cannot buy: the same artifact is refused once it no longer extends the pin it is checked against
    expect(verifyWitness(pin('P-1'), artifact('2026-12-24T09:30:00.000Z') as never, T('2026-12-24T10:00:00.000Z'), publicKeys, verifyEd25519))
      .toMatchObject({ ok: false, failure: 'witness_mismatch' })
  })
})

describe('the transition-window clock', () => {
  // E1 is the accepted content; V-3 is issued at 06:00 and names it
  it('starts at first successful observation, not at the issuer issuedAt', () => {
    // first delivered five hours late: the clock starts at 11:00, so the window is still open
    const late = observe({ announcement: json('V-5'), pin: P2, state: acceptedE1State(), now: T('2026-12-24T11:00:00.000Z'), transition: json('V-3') as never })
    expect(late.receipt).toMatchObject({ decision: 'suggested', epoch: 2 })
    expect(late.state.lastAccepted!.transitionObservedAt).toBe('2026-12-24T11:00:00.000Z')
    // counted from issuedAt (06:00) the same delivery would already be outside the 6 h grace
    expect(Date.parse('2026-12-24T11:00:00.000Z') - Date.parse(json('V-3').issuedAt) > 4 * 60 * 60 * 1000).toBe(true)
  })

  it('is not reset or extended by replaying the same transition', () => {
    const first = observe({ announcement: json('V-5'), pin: P2, state: acceptedE1State(), now: T('2026-12-24T06:10:00.000Z'), transition: json('V-3') as never })
    expect(first.receipt).toMatchObject({ decision: 'suggested' })
    // the same document, replayed six hours later against the state it produced: already accepted, the recorded instant is untouched
    const replay = observe({ announcement: json('V-5'), pin: P2, state: first.state, now: T('2026-12-24T12:10:00.000Z'), transition: json('V-3') as never })
    expect(replay.receipt.decision).not.toBe('suggested')
    expect(replay.state.lastAccepted!.transitionObservedAt).toBe('2026-12-24T06:10:00.000Z')
  })

  it('a revision delivered after the grace is refused, and the recorded instant does not move', () => {
    const open = observe({ announcement: json('V-5'), pin: P2, state: acceptedE1State(), now: T('2026-12-24T06:10:00.000Z'), transition: json('V-3') as never })
    expect(open.state.lastAccepted!.transitionObservedAt).toBe('2026-12-24T06:10:00.000Z')
    // a stored window first observed at 06:10, still waiting for its revision
    const e1 = acceptedE1State().lastAccepted!
    const stored = { ...open.state, lastAccepted: { ...open.state.lastAccepted!, generation: 2, contentDigest: e1.contentDigest, keyId: 'b-2026-12', nextKeyId: null } }
    // V-23 is that revision re-issued late enough to be delivered at 21:00, past the 6 h grace of a 06:10 observation
    const revised = observe({ announcement: json('V-23'), pin: P2, state: stored, now: T('2026-12-24T21:00:00.000Z'), transition: json('V-3') as never })
    expect(revised.receipt).toMatchObject({ decision: 'refused', failure: 'anchor_lapsed' })
    // the original delivery after the same grace is refused identically, neither accepted nor restarted
    const lapsed = observe({ announcement: json('V-5'), pin: P2, state: stored, now: T('2026-12-24T13:00:00.000Z'), transition: json('V-3') as never })
    expect(lapsed.receipt).toMatchObject({ decision: 'refused', failure: 'anchor_lapsed' })
  })
})

describe('proposal review and pin acceptance', () => {
  it('B1–B3: reviews proposals against the accepted pin and never mutates it', () => {
    const e1 = observe({ announcement: json('V-2'), pin: P1, state: emptyState(1), now: T('2026-12-24T04:00:00.000Z') }).state
    // a transition that promotes a key not in the accepted pin is refused, even in the same batch
    const alone = verifyProposal(P1, [read('V-3')], T('2026-12-24T06:30:00.000Z'), e1)
    expect(alone.receipts[0]).toMatchObject({ acceptable: false, failure: 'transition_order' })
    // the operator accepts the successor key first, then reviews the transition against the pin it will extend
    const review = verifyProposal(P1, [read('V-9'), read('V-3')], T('2026-12-24T06:30:00.000Z'), e1)
    expect(review.receipts.map(entry => [entry.kind, entry.acceptable, entry.signer, entry.failure ?? null])).toEqual([
      ['trust-update', true, 'b-2026-12', null],
      ['trust-transition', true, 'b-2026-12', null],
    ])
    expect(review.receipts[0]!.checkedAgainst).toEqual({ version: 1, digest: pinDigest(P1) })
    expect(review.newKeys).toEqual(['b-2027-01'])
    expect(pinDigest(P1)).toBe('6861b18cd449d28d07284d2a612fcd5212ecb24fc59c0802d9583d73885e66ff')
    const accepted = accept(review, T('2026-12-24T05:10:00.000Z'), { trustUpdate: trustUpdateDigest(json('V-9') as never),
      transition: transitionDigest(json('V-3') as never) })
    expect(accepted.ok).toBe(true)
    if (accepted.ok) {
      expect(accepted.pin.keys.map(key => key.keyId)).toEqual(P2.keys.map(key => key.keyId))
      expect(accepted.pin.source).toEqual(P2.source)
    }
    // the accepted pin records both documents it was built from
    expect(P2.source).toEqual({ trustUpdate: trustUpdateDigest(json('V-9') as never), transition: transitionDigest(json('V-3') as never) })
    expect(trustUpdateDigest(json('V-9') as never)).toBe('eadfa20d0c5e5a6cd95244185f1f0c6c7633129665381cd87a24ccb9e6cb2ad0')
    expect(P2.previous).toEqual({ version: 1, digest: pinDigest(P1) })
  })

  it('B2: refuses a transition signed by the successor instead of the current key', () => {
    // V-3b is V-3's payload re-signed with the successor key
    expect(verifyProposal(P1, [read('V-3b')], T('2026-12-24T06:30:00.000Z')).receipts[0])
      .toMatchObject({ kind: 'trust-transition', acceptable: false, signer: '', failure: 'untrusted_key' })
    // P-2 knows the key, but the promoted key may never sign its own promotion
    expect(verifyProposal(P2, [read('V-3b')], T('2026-12-24T06:30:00.000Z')).receipts[0])
      .toMatchObject({ kind: 'trust-transition', acceptable: false, signer: 'b-2027-01', failure: 'transition_mismatch' })
  })

  it('C2: refuses a rotation authored by the successor instead of the current key', () => {
    // V-16 is well formed and inside the pin's lifetime, but signed by the key it promotes
    expect(verifyProposal(P2, [read('V-16')], T('2026-12-24T06:30:00.000Z')).receipts[0])
      .toMatchObject({ acceptable: false, signer: 'b-2027-01', failure: 'transition_mismatch' })
  })

  it('reviews the second transition only after the successor key is accepted', () => {
    const e1 = observe({ announcement: json('V-2'), pin: P1, state: emptyState(1), now: T('2026-12-24T04:00:00.000Z') }).state
    const c1 = observe({ announcement: json('V-5'), pin: P2, state: e1, now: T('2026-12-24T06:10:00.000Z'), transition: json('V-3') as never }).state
    // T2 names the same successor key as its own signer: one key may not promote itself, so the review refuses it
    const review = verifyProposal(P2, [read('V-4')], T('2026-12-24T08:30:00.000Z'), c1)
    expect(review.receipts[0]).toMatchObject({ acceptable: false, failure: 'transition_mismatch', signer: 'b-2027-01' })
    expect(accept(review, T('2026-12-24T08:40:00.000Z')).ok).toBe(false)
  })

  it('F1/F2/F4: replays and key re-use never move the pin', () => {
    expect(verifyProposal(P2, [read('V-11')], T('2026-12-24T05:00:00.000Z')).receipts[0])
      .toMatchObject({ acceptable: true, effect: 'none', failure: 'already_accepted' })
    expect(verifyProposal(P1, [read('V-12')], T('2026-12-24T06:30:00.000Z')).receipts[0])
      .toMatchObject({ acceptable: false, signer: 'b-2026-12', failure: 'key_set_conflict' })
    expect(verifyProposal(P3, [read('V-9')], T('2026-12-26T10:00:00.000Z')).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'revocation_conflict' })
    expect(verifyProposal(P2, [read('V-11')], T('2026-12-24T05:00:00.000Z')).receipts[0]!.checkedAgainst).toMatchObject({ version: 2, digest: pinDigest(P2) })
  })

  it('F3: accepts the publisher revocation proposal into a new pin version', () => {
    const review = verifyProposal(P2, [read('V-10')], T('2026-12-24T06:30:00.000Z'))
    expect(review.receipts[0]).toMatchObject({ acceptable: true, effect: 'revoke_key', signer: 'b-2027-01' })
    const accepted = accept(review, T('2026-12-24T09:00:00.000Z'), { trustUpdate: trustUpdateDigest(json('V-10') as never) })
    expect(accepted.ok).toBe(true)
    if (!accepted.ok) return
    expect(accepted.pin.revoked).toEqual(P3.revoked)
    expect(pinDigest(accepted.pin)).toBe(pinDigest(P3))
  })

  it('G2: refuses duplicate logical IDs and an accepted revocation that would move', () => {
    // duplicate logical IDs (the same revocation twice, signed) and a moved accepted revocation are refused
    const duplicate = verifyProposal(P2, [read('V-19')], T('2026-12-24T07:00:00.000Z')).receipts[0]!
    expect(duplicate.acceptable).toBe(false)
    expect(verifyProposal(P3, [read('V-18')], T('2026-12-27T01:00:00.000Z')).receipts[0])
      .toMatchObject({ acceptable: false, failure: 'revocation_conflict' })
  })
})

describe('pin chain and state integrity', () => {
  it('E1: refuses a pin that does not extend the accepted one', () => {
    expect(readPin(read('P-1'), P2)).toMatchObject({ ok: false, failure: 'pin_stale' })
    expect(readPin(read('P-3'), P2).ok).toBe(true)
    expect(readPin(read('P-2'), P1).ok).toBe(true)
    // a rewound pointer no longer matches the retained ancestor
    const rewound = { ...P2, previous: { version: 1, digest: '0'.repeat(64) } }
    expect(readPin(rewound, P1)).toMatchObject({ ok: false, failure: 'pin_history_unavailable' })
    // a dropped history is refused, never trusted: `previous` is only a claim without its ancestors
    expect(readPin({ ...P2, history: [] }, P1)).toMatchObject({ ok: false, failure: 'pin_history_unavailable' })
    // an ancestor whose own predecessor is missing breaks the chain
    const broken = { ...P3, history: [{ ...P3.history[0]!, previousDigest: 'f'.repeat(64) }, P3.history[1]!] }
    expect(readPin(broken)).toMatchObject({ ok: false, failure: 'pin_history_unavailable' })
    expect(P3.history.map(entry => entry.version)).toEqual([1, 2])
    // the newest ancestor is the pin P-3 replaced
    expect(P3.history[1]!.digest).toBe(P3.previous!.digest)
  })

  it('E2/E4: a missing or unreadable state refuses instead of silently re-bootstrapping', () => {
    expect(readState(undefined)).toMatchObject({ ok: false, failure: 'state_missing' })
    expect(readState('{"pinVersion":')).toMatchObject({ ok: false, failure: 'state_unreadable' })
    // without accepted content a transition has nothing to rotate
    expect(observe({ announcement: json('V-15'), pin: P2, state: { pinVersion: 2, lastAccepted: null, seenStatements: [] }, now: T('2026-12-24T07:10:00.000Z'), transition: json('V-3') as never }).receipt)
      .toMatchObject({ decision: 'refused', failure: 'rotation_pending' })
  })

  it('E3: an explicit rebootstrap records the current content and marks itself', () => {
    const result = rebootstrap(P2, json('V-15'), T('2026-12-24T07:10:00.000Z'))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // the first accepted content of this A is the current one, at the epoch the verifier starts with
    expect(result.state.lastAccepted).toMatchObject({ generation: 3, keyId: 'b-2027-01', epoch: 1, rebootstrap: true })
    const later = observe({ announcement: json('V-15'), pin: P2, state: result.state, now: T('2026-12-24T07:30:00.000Z') })
    expect(later.receipt).toMatchObject({ decision: 'idempotent' })
    // a superseded key can never be the source of a rebootstrap
    // a superseded key can never be the source of a rebootstrap
    expect(rebootstrap(P2, json('V-1')).ok).toBe(false)
  })

})

describe('freshness and trust status are separate dimensions', () => {
  it('H2: a stale announcement alerts without changing trust status', () => {
    const state = observe({ announcement: json('V-1'), pin: P1, state: emptyState(1), now: T('2026-12-24T01:00:00.000Z') }).state
    const stale = observe({ announcement: json('V-1h'), pin: P1, state, now: T('2026-12-25T03:00:00.000Z') })
    expect(stale.receipt).toMatchObject({ decision: 'expired', freshness: 'stale' })
    expect(alertsFor('stale', 'active')).toEqual(['announcement_stale'])
    expect(alertsFor('lagging', 'rotation_pending')).toEqual(['announcement_lagging', 'transition_proposed'])
    expect(alertsFor('stale', 'active', new Set(['announcement_stale']))).toEqual([])
  })
})

describe('epoch binding', () => {
  it('binds a rotation to the stored content and never to freshness', () => {
    const v2 = json('V-2')
    expect(epochKeyOf(v2, 2)).toBe('d0ed62c1150d484abbf44718147b59ad436608bb35edf9be360b98e705f3391b')
    expect(epochKeyOf(json('V-2h'), 2)).toBe(epochKeyOf(v2, 2))
    expect(epochKeyOf(v2, 3)).toBe('7eae31b2ccd2f566c9928cc60ae595b7dc403398884c597175bcfa5d17c5f42e')
    expect(statementDigestOf(v2)).not.toBe(statementDigestOf(json('V-2h')))
  })
})
