/**
 * Federation watch derivation (#181, slice 3 of the #171 decision): freshness and trust status stay separate, an alert is a derivation with a
 * `notBefore`, and nothing the watcher derives suggests, authorizes or acts.
 *
 * The cases run on the committed fixtures of `tests/fixtures/federation-lifecycle-state/`: the state documents are read by the ordinary state reader,
 * so the derivation is asserted against the bytes the verifier reads, not a reconstruction of them. What each decision *means* belongs to
 * `federation-lifecycle-state.spec.ts`; this file asserts what the watcher *says* about it.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { pinDigest, readPin, type Pin } from '../src/federation/trust.ts'
import { readInstanceState, readState, stateDigest, type FederationInstanceState, type TrustState } from '../src/federation/state.ts'
import { ROTATION_GRACE_MS } from '../src/federation/lifecycle.ts'
import { ALERT_HOLD_MS, alertKey, deriveWatch, evaluateWatch, unreadableRecord } from '../src/federation/watch.ts'

const DIR = join(import.meta.dirname, 'fixtures', 'federation-lifecycle-state')
const read = (id: string): string => readFileSync(join(DIR, `${id}.json`), 'utf8').trim()
const at = (instant: string): number => Date.parse(instant)
const keysFile = JSON.parse(readFileSync(join(DIR, 'KEYS.json'), 'utf8')) as { instanceId: string; keys: Record<string, string> }
const INSTANCE = keysFile.instanceId

/** A pin fixture, read by the ordinary reader: a fixture that no longer reads fails here rather than in a derivation. */
function pin(id: string): Pin {
  const parsed = readPin(read(id))
  if (!parsed.ok) throw new Error(`${id}: ${parsed.failure}: ${parsed.detail}`)
  return parsed.pin
}
const P1 = pin('P-1')
const P2 = pin('P-2')
const P3 = pin('P-3')

/** The committed state document of a fixture, as the store holds it. */
function document(id: string): TrustState {
  const parsed = readState(read(id))
  if (!parsed.ok) throw new Error(`${id}: ${parsed.detail}`)
  return parsed.state
}
const STORED_A1 = document('S-A1')
const STORED_A2 = document('S-A2')
const STORED_REBOOT = document('S-REBOOT')
const instanceOf = (stored: TrustState): FederationInstanceState => {
  const found = readInstanceState(stored, INSTANCE)
  if (!found.ok) throw new Error(found.detail)
  return found.instance
}
/** The accepted record of S-A1, as committed. */
const S_A1_RECORD = instanceOf(STORED_A1).lastAccepted!
/** The revision the lifecycle retains when it accepts A-1: S-A1 records the acceptance, and freshness needs the declaration's expiry. */
const revision = (expiresAt: string) => ({ generation: 1, contentDigest: S_A1_RECORD.contentDigest, keyId: 'k-2026-a', epoch: 1,
  issuedAt: '2026-12-24T00:00:00.000Z', expiresAt, acceptedAt: '2026-12-24T01:00:00.000Z', statementDigest: 'b'.repeat(64) })
const S_A1 = { ...instanceOf(STORED_A1), revisions: [revision('2026-12-25T00:00:00.000Z')] }
const S_A2 = instanceOf(STORED_A2)
const S_A3 = instanceOf(document('S-A3'))
const S_WINDOW = instanceOf(document('S-WINDOW'))
const S_REBOOT = instanceOf(STORED_REBOOT)

describe('freshness × trust status', () => {
  it('reads freshness from the accepted announcement alone: current, lagging, stale, or nothing to report', () => {
    // S-A1 is the stored acceptance of the heartbeat A-1, which expires 2026-12-25T00:00:00.000Z; the other fixtures retain no revision
    expect(deriveWatch({ pin: P1, state: S_A1, now: at('2026-12-24T08:00:00.000Z') }))
      .toMatchObject({ freshness: 'current', trustStatus: 'active', alerts: [], lastAcceptedExpiresAt: '2026-12-25T00:00:00.000Z' })
    // inside the four-hour lagging window the declaration is lagging; the trust is untouched
    expect(deriveWatch({ pin: P1, state: S_A1, now: at('2026-12-24T21:00:00.000Z') }))
      .toMatchObject({ freshness: 'lagging', alerts: [{ kind: 'announcement_lagging' }] })
    // an expired declaration is stale and the trust is still active: a late publisher, never an untrusted key
    const stale = deriveWatch({ pin: P1, state: S_A1, now: at('2026-12-25T00:30:00.000Z') })
    expect(stale).toMatchObject({ freshness: 'stale', alerts: [{ kind: 'announcement_stale' }] })
    expect(stale.trustStatus).toBe('active')
    // a state whose acceptance is a rebootstrap mark and retains no revision has no declaration to be fresh about: `unknown`, not stale
    expect(S_REBOOT.revisions).toBeUndefined()
    expect(deriveWatch({ pin: P1, state: S_REBOOT, now: at('2026-12-25T00:30:00.000Z') }).freshness).toBe('unknown')
    // and a store it cannot name at all is `unknown` beside `state_missing`
    expect(deriveWatch({ pin: P1, now: at('2026-12-24T08:00:00.000Z') })).toMatchObject({ freshness: 'unknown', trustStatus: 'state_missing', alerts: [] })
  })

  it('states the trust status from the accept record, and the transition it belongs to', () => {
    const now = at('2026-12-24T08:00:00.000Z')
    // T-1 opened a window over A-2 that the promoted successor has not closed
    expect(deriveWatch({ pin: P2, state: S_WINDOW, now })).toMatchObject({ trustStatus: 'rotation_pending',
      alerts: expect.arrayContaining([expect.objectContaining({ kind: 'transition_proposed', transition: S_WINDOW.lastAccepted!.transition })]) })
    // T-2 opened the next window, after the epoch advanced: still a window, still provisional
    expect(deriveWatch({ pin: P3, state: S_A3, now: at('2026-12-24T10:00:00.000Z') })).toMatchObject({ trustStatus: 'rotation_pending',
      transition: S_A3.lastAccepted!.transition })
    // the same window after its grace: the operator has to accept the successor or retire the instance
    expect(deriveWatch({ pin: P2, state: S_WINDOW, now: at('2026-12-24T12:30:00.000Z') }))
      .toMatchObject({ trustStatus: 'rotation_lapsed', alerts: [expect.objectContaining({ kind: 'anchor_lapsed' })] })
    expect(ROTATION_GRACE_MS).toBe(6 * 60 * 60 * 1000)
    // a window the successor closed: the review is stated once, then ordinary evaluations see the advanced epoch
    const closed = { ...S_WINDOW, lastAccepted: { ...S_WINDOW.lastAccepted!, closedAt: '2026-12-24T07:00:00.000Z' } }
    expect(deriveWatch({ pin: P2, state: closed, now })).toMatchObject({ trustStatus: 'rotation_review',
      alerts: expect.arrayContaining([expect.objectContaining({ kind: 'transition_effective' })]) })
    // an epoch owner the accepted pin revoked: nothing it publishes decides anything
    const revoked = deriveWatch({ pin: P3, state: S_A1, now: at('2026-12-27T06:00:00.000Z') })
    expect(revoked.trustStatus).toBe('revoked')
    expect(revoked.alerts).toContainEqual(expect.objectContaining({ kind: 'key_revoked' }))
    // nothing of the store can decide a revision at all: expired, and of its own kind rather than the revocation above
    expect(deriveWatch({ pin: P3, now: at('2027-01-02T06:00:00.000Z') })).toMatchObject({ trustStatus: 'state_missing' })
    expect(deriveWatch({ pin: P3, state: { pinVersion: 3, seenStatements: [] }, now: at('2027-01-02T06:00:00.000Z') }).trustStatus).toBe('state_missing')
  })

  it('never upgrades a provisional status to authorization', () => {
    // the pinned key's heartbeat is decided `suggested` by the lifecycle while the window is open (rotated_key is the successor's alone);
    // the watcher reports the window, and no receipt field can move it
    const derived = deriveWatch({ pin: P2, state: S_WINDOW, now: at('2026-12-24T08:00:00.000Z') })
    expect(derived.trustStatus).toBe('rotation_pending')
    expect(JSON.stringify(derived)).not.toMatch(/suggested|authorized/)
  })

  it('reports an expiring anchor inside the fifteen-minute window', () => {
    // the accepted keys of P-1 end at 2026-12-27T00:00:00.000Z
    expect(deriveWatch({ pin: P1, state: S_A1, now: at('2026-12-26T23:44:00.000Z') }).alerts.map(alert => alert.kind)).not.toContain('anchor_expiring')
    expect(deriveWatch({ pin: P1, state: S_A1, now: at('2026-12-26T23:50:00.000Z') }).alerts.map(alert => alert.kind)).toContain('anchor_expiring')
  })

  it('states a store it cannot read rather than inventing one', () => {
    expect(unreadableRecord(INSTANCE, at('2026-12-24T08:00:00.000Z'), 'state_unreadable')).toEqual({ kind: 'federation-watch',
      schemaVersion: 1, instanceId: INSTANCE, observedAt: '2026-12-24T08:00:00.000Z', freshness: 'unknown', trustStatus: 'state_missing',
      pinVersion: 0, pinDigest: '', stateDigest: '', failure: 'state_unreadable' })
  })
})

describe('the watch record and alert de-duplication', () => {
  const now = at('2026-12-24T21:00:00.000Z')

  it('writes one record with both dimensions, the pin and the state it read', () => {
    const { record } = evaluateWatch({ pin: P1, state: S_A1, store: STORED_A1, now })
    expect(record).toEqual({
      kind: 'federation-watch', schemaVersion: 1, instanceId: INSTANCE, observedAt: '2026-12-24T21:00:00.000Z',
      freshness: 'lagging', trustStatus: 'active', pinVersion: 1, pinDigest: pinDigest(P1), stateDigest: stateDigest(STORED_A1),
      lastAccepted: { generation: 1, epoch: 1, keyId: 'k-2026-a', contentDigest: S_A1.lastAccepted!.contentDigest },
      lastAcceptedExpiresAt: '2026-12-25T00:00:00.000Z',
      alert: { kind: 'announcement_lagging', at: '2026-12-24T21:00:00.000Z', notBefore: '2026-12-25T03:00:00.000Z' },
    })
    expect(ALERT_HOLD_MS).toBe(6 * 60 * 60 * 1000)
  })

  it('holds an identical alert until its notBefore, and records the evaluation either way', () => {
    const first = evaluateWatch({ pin: P1, state: S_A1, store: STORED_A1, now })
    expect(first.record.alert?.kind).toBe('announcement_lagging')
    const key = alertKey({ instanceId: INSTANCE, kind: 'announcement_lagging' })
    expect(first.lastAlerts[key]).toBe('2026-12-24T21:00:00.000Z')
    // an hour later the same alert is not news, but the record still says how the instance stands
    const second = evaluateWatch({ pin: P1, state: S_A1, store: STORED_A1, now: now + 60 * 60 * 1000 }, first.lastAlerts)
    expect(second.record.alert).toBeUndefined()
    expect(second.record).toMatchObject({ freshness: 'lagging', trustStatus: 'active', observedAt: '2026-12-24T22:00:00.000Z' })
    expect(second.lastAlerts).toEqual(first.lastAlerts)
    // once the hold has passed, `announcement_lagging` is news again; by then the declaration has expired, so `announcement_stale` is the alert
    const third = evaluateWatch({ pin: P1, state: S_A1, store: STORED_A1, now: now + ALERT_HOLD_MS }, second.lastAlerts)
    expect(third.record.alert).toMatchObject({ kind: 'announcement_stale', notBefore: '2026-12-25T09:00:00.000Z' })
  })

  it('takes the hold from its caller', () => {
    const { record } = evaluateWatch({ pin: P1, state: S_A1, store: STORED_A1, now }, {}, { holdMs: 30 * 60 * 1000 })
    expect(record.alert!.notBefore).toBe('2026-12-24T21:30:00.000Z')
  })

  it('keys an alert by instance, kind and transition, so a new transition is news at once', () => {
    expect(alertKey({ instanceId: INSTANCE, kind: 'transition_proposed', transition: 'a' }))
      .not.toBe(alertKey({ instanceId: INSTANCE, kind: 'transition_proposed', transition: 'b' }))
    expect(alertKey({ instanceId: INSTANCE, kind: 'announcement_lagging' })).not.toBe(alertKey({ instanceId: INSTANCE, kind: 'announcement_stale' }))
    expect(deriveWatch({ pin: P2, state: S_WINDOW, now: at('2026-12-24T08:00:00.000Z') }).transition).toBe(S_WINDOW.lastAccepted!.transition)
  })
})
