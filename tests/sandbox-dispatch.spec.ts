import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DispatchAuthority, DispatchRefusal, WatermarkFileProbe, newDispatchNonce, newDispatchTicketId, operationDigestOf, sameSignature, sameTuple,
  signWatermark, type AuthorizationTuple, type DispatchLedgerEntry, type FreshnessProbe, type WatermarkBody,
} from '../src/sandbox/dispatch.ts'
import { tempRoot } from './fixtures/tmp.ts'

const NOW = 1_700_000_000_000
const KEY = Buffer.alloc(32, 5)
const tempDirs: string[] = []
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** The stable code a refused dispatch call throws, or `none` when the call did not throw. */
const refusalOf = (call: () => unknown): string => {
  try {
    call()
    return 'none'
  } catch (error) {
    return (error as { code?: string }).code ?? 'error'
  }
}

const tupleOf = (over: Partial<AuthorizationTuple> = {}): AuthorizationTuple => ({
  ticketId: 't-1', ticketGeneration: 1, assignmentGeneration: 1, grantId: 'g-1', grantGeneration: 1,
  mandateGeneration: 0, policyVersion: 'v1', revocationEpoch: 0, ...over,
})

/**
 * One instance's authorization state: the revision the coordinator publishes, the tuple, the signed
 * watermark file the authority reads under the barrier, and one dispatch authority over them.
 */
const world = (options: { now?: () => number; probe?: FreshnessProbe; ticketTtlMs?: number } = {}) => {
  const root = tempRoot('sandbox-dispatch-')
  tempDirs.push(root)
  const path = join(root, 'credentials', 'freshness-watermark.json')
  const watermark = new WatermarkFileProbe(path, KEY)
  const state = { revision: 0, s: tupleOf() }
  const ledger: DispatchLedgerEntry[] = []
  let clock = options.now ?? (() => NOW)
  const publish = (): void => { watermark.publish({ revision: state.revision, revocationEpoch: state.s.revocationEpoch }, clock()) }
  // Revision 0 is the initial authorization state; a start may read it, so it is published too.
  publish()
  const authority = new DispatchAuthority({
    current: () => ({ revision: state.revision, s: { ...state.s } }),
    freshness: options.probe ?? watermark,
    record: entry => { ledger.push(entry) },
    now: () => clock(),
    ...options.ticketTtlMs !== undefined ? { ticketTtlMs: options.ticketTtlMs } : {},
  })
  const advance = (over: Partial<AuthorizationTuple> = {}): void => {
    state.revision += 1
    state.s = { ...state.s, ...over }
    publish()
  }
  /** The coordinator's revocation: advance the revision, revoke outstanding tickets and publish, all under the barrier. */
  const revoke = (reason = 'operator revoke'): { revision: number; revoked: string[]; fenced: string[] } => {
    const revision = state.revision + 1
    const next = { ...state.s, revocationEpoch: state.s.revocationEpoch + 1 }
    const result = authority.revoke({ grantId: state.s.grantId, reason, next: { revision, s: next },
      publish: () => { state.revision = revision; state.s = next; publish() } })
    return result
  }
  /** The current assignment/commit sequence; assertions below count from it. */
  const revision = (): number => state.revision
  /** A broker decision: mint a ticket for one operation at the current revision. */
  const decide = (payload = 'argv:["pr","view","1"]', over: Partial<{ digest: string; revision: number; s: AuthorizationTuple }> = {}) => authority.issue({
    ticketId: newDispatchTicketId(), nonce: newDispatchNonce(), revision: over.revision ?? state.revision,
    s: over.s ?? { ...state.s }, operationDigest: over.digest ?? operationDigestOf({ op: 'gh', assignmentId: 'assignment-1',
      assignmentGeneration: state.s.assignmentGeneration, payload }), expiresAt: clock() + 60_000,
  })
  return { root, path, watermark, state, ledger, authority, advance, revoke, decide, revision,
    setClock: (next: () => number) => { clock = next }, clock: () => clock() }
}

describe('dispatch ticket lifecycle (ADR §6.2.2, K-11.4)', () => {
  it('mints a single-use ticket bound to the authorization revision and starts it exactly once', () => {
    const w = world()
    const ticket = w.decide()
    expect(ticket).toMatchObject({ state: 'issued', revision: 0, grantId: 'g-1', grantGeneration: 1, expiresAt: NOW + 60_000 })
    expect(w.ledger.map(entry => entry.event)).toEqual(['issued'])
    const started = w.authority.start({ nonce: ticket.nonce, operationDigest: ticket.operationDigest })
    expect(started.ok).toBe(true)
    expect(started.ticket).toMatchObject({ state: 'started', linearizedAt: NOW })
    // The ticket is consumed: presenting the same nonce again is a replay, never a second start.
    expect(refusalOf(() => w.authority.start({ nonce: ticket.nonce, operationDigest: ticket.operationDigest }))).toBe('replay_detected')
    expect(w.ledger.map(entry => entry.event)).toEqual(['issued', 'started', 'refused'])
    // A settled ticket cannot be replayed either.
    expect(w.authority.settle(ticket.ticketId, { ok: true }, NOW + 10)).toMatchObject({ state: 'settled', settledAt: NOW + 10 })
    expect(w.authority.get(ticket.ticketId)?.state).toBe('settled')
    expect(refusalOf(() => w.authority.start({ nonce: ticket.nonce, operationDigest: ticket.operationDigest }))).toBe('replay_detected')
    expect(w.ledger.map(entry => entry.event)).toEqual(['issued', 'started', 'refused', 'settled', 'refused'])
  })

  it('refuses an unknown, expired or other-operation ticket without starting anything', () => {
    const w = world()
    expect(refusalOf(() => w.authority.start({ nonce: 'nonce-unknown-0001', operationDigest: 'a'.repeat(64) }))).toBe('ticket_unknown')
    const ticket = w.decide()
    // A ticket is never valid for another operation's digest.
    expect(refusalOf(() => w.authority.start({ nonce: ticket.nonce, operationDigest: 'b'.repeat(64) }))).toBe('ticket_stale')
    expect(w.authority.get(ticket.ticketId)?.state).toBe('issued')
    // Expiry is checked in addition to the revision, so a skewed clock can neither extend nor revive a ticket.
    w.setClock(() => NOW + 60_000)
    expect(refusalOf(() => w.authority.start({ nonce: ticket.nonce, operationDigest: ticket.operationDigest }))).toBe('ticket_expired')
    // An issued ticket never waits past its own TTL, whatever expiry the decision asked for.
    const short = world({ ticketTtlMs: 1_000 })
    const ttlTicket = short.decide()
    expect(ttlTicket.expiresAt).toBe(NOW + 1_000)
  })

  it('refuses a replayed ticket id or nonce at decision time', () => {
    const w = world()
    const ticket = w.decide()
    const digest = operationDigestOf({ op: 'gh', assignmentId: 'assignment-1', assignmentGeneration: 1, payload: 'reused' })
    expect(refusalOf(() => w.authority.issue({ ticketId: ticket.ticketId, nonce: newDispatchNonce(), revision: 0, s: tupleOf(),
      operationDigest: digest, expiresAt: NOW + 1_000 }))).toBe('replay_detected')
    expect(refusalOf(() => w.authority.issue({ ticketId: newDispatchTicketId(), nonce: ticket.nonce, revision: 0, s: tupleOf(),
      operationDigest: digest, expiresAt: NOW + 1_000 }))).toBe('replay_detected')
    // A fresh id and nonce for a fresh operation is accepted.
    expect(() => w.decide('fresh')).not.toThrow()
  })
})

describe('revocation and start ordering', () => {
  it('refuses the start when a revocation commits between the decision and the start (decide N, revoke N+1, start)', () => {
    const w = world()
    w.advance()
    const ticket = w.decide()
    const revision = w.revision()
    const revocation = w.revoke()
    expect(revocation.revision).toBe(revision + 1)
    expect(revocation.revoked).toEqual([ticket.ticketId])
    expect(revocation.fenced).toEqual([])
    // The already-minted ticket is revoked, so the operation never starts.
    expect(refusalOf(() => w.authority.start({ nonce: ticket.nonce, operationDigest: ticket.operationDigest }))).toBe('ticket_revoked')
    const revoked = w.authority.get(ticket.ticketId)
    expect(revoked).toMatchObject({ state: 'revoked', fencedBy: 'operator revoke' })
    expect(revoked?.linearizedAt).toBeUndefined()
    // A decision made after the revocation against a stale revision is refused as stale, not as a ticket code.
    const stale = world()
    stale.advance({ revocationEpoch: 1 })
    expect(() => stale.decide('before the revocation')).not.toThrow()
    stale.advance({ revocationEpoch: 2 })
    expect(refusalOf(() => stale.authority.issue({ ticketId: newDispatchTicketId(), nonce: newDispatchNonce(), revision: 0, s: tupleOf(),
      operationDigest: 'e'.repeat(64), expiresAt: NOW + 1_000 }))).toBe('authorization_stale')
  })

  it('lets a start that took the barrier first complete, and the later revocation observes it as started', () => {
    const w = world()
    const ticket = w.decide()
    const started = w.authority.start({ nonce: ticket.nonce, operationDigest: ticket.operationDigest })
    const revocation = w.revoke('operator revoked the grant')
    // The revocation cannot deny the started call retroactively: it fences it instead.
    expect(revocation.revoked).toEqual([])
    expect(revocation.fenced).toEqual([ticket.ticketId])
    expect(w.authority.get(ticket.ticketId)).toMatchObject({ state: 'started', linearizedAt: NOW, fencedBy: 'operator revoked the grant' })
    // The in-flight call still settles; the fence stays on the record so an operator sees what it interrupted.
    expect(w.authority.settle(ticket.ticketId, { ok: true }, NOW + 5)).toMatchObject({ state: 'settled', fencedBy: 'operator revoked the grant' })
    // The linearization point is the started commit, which is before the external call in every case.
    expect(started.linearizedAt).toBe(NOW)
  })

  it('serializes the two events: whichever reaches the barrier first wholly precedes the other', () => {
    const w = world()
    // Run the start from inside the revocation's publish hook: it must observe the revocation as complete.
    const ticket = w.decide()
    const revision = w.state.revision + 1
    const next = { ...w.state.s, revocationEpoch: 1 }
    let startOutcome: unknown
    w.authority.revoke({ grantId: 'g-1', reason: 'inner revoke', next: { revision, s: next }, publish: () => {
      w.state.revision = revision
      w.state.s = next
      try { w.authority.start({ nonce: ticket.nonce, operationDigest: ticket.operationDigest }) } catch (error) { startOutcome = error }
    } })
    expect((startOutcome as { code?: string }).code).toBe('ticket_revoked')
    // Nested acquisition never deadlocks and never lets a start in between the revocation's steps.
    expect(w.authority.barrierHeld).toBe(false)
  })

  it('refuses a revocation that does not advance the revision', () => {
    const w = world()
    expect(refusalOf(() => w.authority.revoke({ grantId: 'g-1', reason: 'no-op', next: { revision: w.state.revision, s: { ...w.state.s, revocationEpoch: 1 } }, publish: () => undefined }))).toBe('authorization_stale')
  })

  it('does not invalidate one grant when another Assignment advances the coordinator', () => {
    const w = world()
    const a = w.decide()
    // Another Assignment's authorization event moves the coordinator tuple and revision to another grant; the ticket
    // for grant A was minted against A's state and must still start.
    w.advance({ ticketId: 't-2', grantId: 'g-2', grantGeneration: 2, ticketGeneration: 2, assignmentGeneration: 2 })
    expect(w.revision()).toBe(1)
    expect(w.authority.start({ nonce: a.nonce, operationDigest: a.operationDigest }).ok).toBe(true)
  })

  it('refuses a ticket whose Assignment generation was superseded even when the coordinator grant changed', () => {
    const w = world()
    const ticket = w.decide()
    // The new Assignment of the same Ticket has a new grant id and generation. Its advance bumps the shared
    // revocation epoch, so the old ticket is stale rather than silently accepted under the replacement grant.
    w.advance({ ticketId: 't-1', grantId: 'g-2', grantGeneration: 2, ticketGeneration: 2, assignmentGeneration: 2, revocationEpoch: 1 })
    expect(refusalOf(() => w.authority.start({ nonce: ticket.nonce, operationDigest: ticket.operationDigest }))).toBe('authorization_stale')
  })

  it('refuses a start whose authorization state changed under an unchanged revision', () => {
    const w = world()
    const ticket = w.decide()
    // For example an Assignment generation bump that reached the coordinator without a new revision must not start:
    // the same revision now describes a different state, so the ticket's authorization state is stale.
    w.state.s = { ...w.state.s, assignmentGeneration: 2 }
    expect(refusalOf(() => w.authority.start({ nonce: ticket.nonce, operationDigest: ticket.operationDigest }))).toBe('authorization_stale')
    expect(sameTuple(tupleOf(), tupleOf({ assignmentGeneration: 2 }))).toBe(false)
  })
})

describe('crash between the start and the external call', () => {
  it('reports an unsettled start as outcome unknown and refuses new tickets for the grant', () => {
    const w = world()
    w.advance({ revocationEpoch: 1 })
    const crashed = w.decide('argv:["pr","merge","7"]')
    w.authority.start({ nonce: crashed.nonce, operationDigest: crashed.operationDigest })
    // The process died here: the ledger keeps a started entry with no settled one.
    expect(w.authority.get(crashed.ticketId)).toMatchObject({ state: 'started' })
    expect(w.authority.get(crashed.ticketId)?.settledAt).toBeUndefined()
    expect(w.authority.unresolved('g-1')?.ticketId).toBe(crashed.ticketId)
    expect(refusalOf(() => w.decide('argv:["pr","merge","8"]'))).toBe('outcome_unknown')
    expect(() => w.decide()).toThrow(/outcome is unknown/)
    // There is no automatic "assume it did not run": even after the started ticket's expiry the grant stays blocked.
    w.setClock(() => NOW + 10 * 60_000)
    expect(refusalOf(() => w.decide())).toBe('outcome_unknown')
    // Another grant is unaffected.
    w.state.s = { ...w.state.s, grantId: 'g-2' }
    expect(refusalOf(() => w.decide('other guild'))).toBe('none')
  })

  it('leaves the unresolved entry visible for an operator and keeps the settled ones from blocking', () => {
    const w = world()
    w.advance({ revocationEpoch: 1 })
    const first = w.decide()
    w.authority.start({ nonce: first.nonce, operationDigest: first.operationDigest })
    w.authority.settle(first.ticketId, { ok: false, failure: 'the CLI exited 1' }, NOW + 1)
    expect(w.authority.unresolved('g-1')).toBeUndefined()
    expect(w.authority.get(first.ticketId)).toMatchObject({ state: 'failed', failure: 'the CLI exited 1' })
    expect(() => w.decide('next')).not.toThrow()
  })
})

describe('authorization freshness and the watermark', () => {
  it('a restarted authority that adopted the published floor refuses a rolled-back watermark and then decides at N+1', () => {
    const w = world()
    w.advance()
    w.advance()
    const persisted = w.watermark.read()
    expect(persisted.ok && persisted.revision).toBe(2)
    // Simulate the restart: a fresh authority over the same state and probe, seeded exactly as
    // WorkerSandboxes seeds it from the one watermark read (#300).
    const restarted = new DispatchAuthority({
      current: () => ({ revision: w.state.revision, s: { ...w.state.s } }),
      freshness: w.watermark,
      record: () => {},
      now: () => NOW,
    })
    if (persisted.ok) expect(restarted.adoptAcceptedRevision(persisted.revision)).toBe(true)
    expect(restarted.acceptedRevision).toBe(2)
    // A floor that does not move forward is not adopted, and the caller can tell.
    expect(restarted.adoptAcceptedRevision(2)).toBe(false)
    const issue = () => restarted.issue({
      ticketId: newDispatchTicketId(), nonce: newDispatchNonce(), revision: 3, s: { ...w.state.s },
      operationDigest: operationDigestOf({ op: 'gh', assignmentId: 'assignment-1', assignmentGeneration: 1, payload: 'argv:[true]' }),
      expiresAt: NOW + 60_000,
    })
    // An older watermark restored across the restart is a rollback, not freshness.
    const rolledBack: WatermarkBody = { v: 1, revision: 1, revocationEpoch: 0, updatedAt: NOW }
    writeFileSync(w.path, `${JSON.stringify({ body: rolledBack, signature: signWatermark(rolledBack, KEY) })}\n`, { mode: 0o600 })
    expect(issue).toThrowError(/older than a revision this authority already accepted/)
    // The same authority still decides once the watermark moves forward.
    w.state.revision = 3
    w.watermark.publish({ revision: 3, revocationEpoch: 0 }, NOW)
    expect(issue().revision).toBe(3)
  })

  it('refuses when the watermark is missing, unreadable, malformed, unsigned, misowned or insecurely permissioned', () => {
    const w = world()
    const probe = new WatermarkFileProbe(w.path, KEY)
    const other = new WatermarkFileProbe(w.path, Buffer.alloc(32, 9))
    expect(probe.read().ok).toBe(true)
    // A different signing key is not this watermark.
    expect(other.read()).toMatchObject({ ok: false, code: 'authorization_stale' })
    // Malformed content refuses.
    const body: WatermarkBody = { v: 1, revision: 3, revocationEpoch: 0, updatedAt: NOW }
    writeFileSync(w.path, '{"body":', { mode: 0o600 })
    expect(probe.read()).toMatchObject({ ok: false, code: 'authorization_stale' })
    // A tampered revision with the original signature does not verify.
    writeFileSync(w.path, `${JSON.stringify({ body: { ...body, revision: 99 }, signature: signWatermark(body, KEY) })}\n`, { mode: 0o600 })
    expect(probe.read()).toMatchObject({ ok: false, code: 'authorization_stale' })
    // A watermark another user can read is not trustworthy.
    writeFileSync(w.path, `${JSON.stringify({ body, signature: signWatermark(body, KEY) })}\n`)
    chmodSync(w.path, 0o644)
    expect(probe.read()).toMatchObject({ ok: false, code: 'authorization_stale' })
    // A missing file refuses.
    rmSync(w.path)
    expect(probe.read()).toMatchObject({ ok: false, code: 'authorization_stale' })
  })

  it('compares watermark signatures in constant time and refuses a malformed or truncated one', () => {
    expect(sameSignature('hmac-sha256:abc', 'hmac-sha256:abc')).toBe(true)
    expect(sameSignature('hmac-sha256:abc', 'hmac-sha256:abd')).toBe(false)
    expect(sameSignature('hmac-sha256:abc', 'hmac-sha256:ab')).toBe(false)
    expect(sameSignature('hmac-sha256:abc', '')).toBe(false)
    expect(sameSignature('', '')).toBe(false)
    // A truncated signature in the file refuses like any other mismatch.
    const w = world()
    const text = JSON.parse(readFileSync(w.path, 'utf8')) as { body: unknown; signature: string }
    writeFileSync(w.path, `${JSON.stringify({ ...text, signature: text.signature.slice(0, -2) })}\n`, { mode: 0o600 })
    chmodSync(w.path, 0o600)
    expect(w.watermark.read()).toMatchObject({ ok: false, code: 'authorization_stale' })
  })

  it('confines the watermark to an absolute path without parent segments', () => {
    const w = world()
    // A relative or traversal path is not a watermark location: it would read or replace a file elsewhere.
    for (const path of ['credentials/freshness-watermark.json', `${w.root}/credentials/../../etc/passwd`, `${w.root}/credentials/`])
      expect(new WatermarkFileProbe(path, KEY).read()).toMatchObject({ ok: false, code: 'authorization_stale' })
    expect(() => new WatermarkFileProbe(`${w.root}/../x.json`, KEY).publish({ revision: 9, revocationEpoch: 0 }, NOW))
      .toThrow(/absolute path/)
    // The legitimate location still reads and writes, and its temp file never escapes the directory.
    expect(w.watermark.read()).toMatchObject({ ok: true })
    expect(w.watermark.publish({ revision: 5, revocationEpoch: 0 }, NOW + 1)).toMatchObject({ ok: true, revision: 5 })
    expect(readdirSync(dirname(w.path)).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('a failed freshness probe refuses the decision and the start, and never extends a ticket', () => {
    let failing = false
    const w = world()
    const ticket = w.decide()
    const fragile: FreshnessProbe = { read: () => failing ? { ok: false, code: 'authorization_stale', message: 'probe failed' } : w.watermark.read() }
    const authority = new DispatchAuthority({ current: () => ({ revision: w.state.revision, s: { ...w.state.s } }), freshness: fragile, record: () => undefined, now: () => NOW })
    const ticket2 = authority.issue({ ticketId: newDispatchTicketId(), nonce: newDispatchNonce(), revision: 0, s: tupleOf(),
      operationDigest: operationDigestOf({ op: 'gh', assignmentId: 'assignment-1', assignmentGeneration: 1, payload: 'f' }), expiresAt: NOW + 1_000 })
    failing = true
    expect(refusalOf(() => authority.start({ nonce: ticket2.nonce, operationDigest: ticket2.operationDigest }))).toBe('authorization_stale')
    expect(refusalOf(() => authority.issue({ ticketId: newDispatchTicketId(), nonce: newDispatchNonce(), revision: 0, s: tupleOf(),
      operationDigest: operationDigestOf({ op: 'gh', assignmentId: 'assignment-1', assignmentGeneration: 1, payload: 'g' }), expiresAt: NOW + 1_000 })))
      .toBe('authorization_stale')
    // The ticket stays issued: a probe failure neither starts it nor silently drops it.
    expect(authority.get(ticket2.ticketId)?.state).toBe('issued')
    expect(w.authority.get(ticket.ticketId)?.state).toBe('issued')
  })

  it('refuses a rollback of the watermark behind an accepted revision', () => {
    const w = world()
    // Advance to revision 1, then bring the grant back to a usable state so the decision reaches the watermark.
    w.advance({ revocationEpoch: 1 })
    const ticket = w.decide()
    w.authority.start({ nonce: ticket.nonce, operationDigest: ticket.operationDigest })
    w.authority.settle(ticket.ticketId, { ok: true }, NOW + 1)
    // An attacker replays the previous, correctly signed watermark body as if the revision had gone back.
    const old: WatermarkBody = { v: 1, revision: 0, revocationEpoch: 0, updatedAt: NOW - 1_000 }
    writeFileSync(w.path, `${JSON.stringify({ body: old, signature: signWatermark(old, KEY) })}\n`, { mode: 0o600 })
    expect(refusalOf(() => w.decide())).toBe('authorization_stale')
  })

  it('orders by revision, not by the clock: a skewed clock neither reorders events nor revives a ticket', () => {
    const w = world()
    // The clock jumps backwards; a correctly signed watermark at the higher revision still refuses the stale start.
    const ticket = w.decide()
    w.advance({ revocationEpoch: 1 })
    w.setClock(() => NOW - 86_400_000)
    expect(refusalOf(() => w.authority.start({ nonce: ticket.nonce, operationDigest: ticket.operationDigest }))).toBe('authorization_stale')
  })

  it('publishes a monotonic, signed watermark and refuses a revision that does not move forward', () => {
    const w = world()
    const first = w.watermark.read()
    expect(first.ok && first.revision).toBe(0)
    w.watermark.publish({ revision: 2, revocationEpoch: 1 }, NOW + 5)
    expect(w.watermark.read()).toMatchObject({ ok: true, revision: 2 })
    expect(refusalOf(() => w.watermark.publish({ revision: 2, revocationEpoch: 1 }, NOW + 6))).toBe('authorization_stale')
    // The previous digest is bound into the record, so a rollback cannot pass as a new watermark.
    const text = JSON.parse(readFileSync(w.path, 'utf8')) as { previous?: string; signature?: string }
    expect(typeof text.previous).toBe('string')
  })
})

describe('decision-time refusals', () => {
  it('reports each refusal with its stable code', () => {
    const w = world()
    const digest = operationDigestOf({ op: 'gh', assignmentId: 'assignment-1', assignmentGeneration: 1, payload: 'malformed' })
    expect(refusalOf(() => w.authority.issue({ ticketId: 'bad id', nonce: newDispatchNonce(), revision: 0, s: tupleOf(),
      operationDigest: digest, expiresAt: NOW + 1_000 }))).toBe('ticket_malformed')
    expect(refusalOf(() => w.authority.issue({ ticketId: newDispatchTicketId(), nonce: 'short', revision: 0, s: tupleOf(),
      operationDigest: digest, expiresAt: NOW + 1_000 }))).toBe('ticket_malformed')
    expect(refusalOf(() => w.authority.issue({ ticketId: newDispatchTicketId(), nonce: newDispatchNonce(), revision: 0, s: tupleOf({ grantId: '' }),
      operationDigest: digest, expiresAt: NOW + 1_000 }))).toBe('ticket_malformed')
    // One operation's digest never covers another operation.
    const a = operationDigestOf({ op: 'gh', assignmentId: 'assignment-1', assignmentGeneration: 1, payload: 'pr view 1' })
    const b = operationDigestOf({ op: 'gh', assignmentId: 'assignment-1', assignmentGeneration: 1, payload: 'pr merge 1' })
    const c = operationDigestOf({ op: 'gh', assignmentId: 'assignment-1', assignmentGeneration: 2, payload: 'pr view 1' })
    expect(new Set([a, b, c]).size).toBe(3)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  it('serves the ledger as copies an operator cannot mutate', () => {
    const w = world()
    const ticket = w.decide()
    const listed = w.authority.list()[0]!
    listed.state = 'settled'
    listed.s.grantId = 'forged'
    listed.revision = 99
    expect(w.authority.get(ticket.ticketId)).toMatchObject({ state: 'issued', revision: 0 })
    expect(w.authority.list()[0]!.s.grantId).toBe('g-1')
  })
})
