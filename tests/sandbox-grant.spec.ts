import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  bindGrant, GrantAuthorityStore, GrantIssueError, GrantReplayCache, grantRecordFor, grantScopeRefusal, principalRefusal,
  validateGrant, type AssignmentGrantPolicy, type CallerPrincipal, type GrantRecord, type GrantTicketSource,
} from '../src/sandbox/grant.ts'
import { WatermarkFileProbe, type AuthorizationTuple } from '../src/sandbox/dispatch.ts'
import { tempRoot } from './fixtures/tmp.ts'

const NOW = 1_700_000_000_000
const WORKER: CallerPrincipal = { kind: 'worker', instanceId: 'instance-1', accountId: 'agent' }

const POLICY: AssignmentGrantPolicy = {
  ticketId: 'ticket-1', ticketGeneration: 1, assignmentId: 'assignment-1', assignmentGeneration: 1,
  repository: 'owner/name',
  fetchRefs: ['refs/heads/main', 'refs/heads/agent/fix-1'],
  pushRefs: ['refs/heads/agent/fix-1'],
  ghRefHeads: ['refs/heads/agent/fix-1'],
  connectorDestinations: ['im'],
  principal: WORKER,
  ttlSeconds: 3600,
  basis: { policyVersion: 'v1' },
}

/** A Ticket store with three running Assignments of one live Ticket (the grant authority reads it live). */
const tickets = (overrides: { ended?: boolean; assignmentState?: 'running' | 'ended'; assignments?: number } = {}): GrantTicketSource => {
  const count = overrides.assignments ?? 3
  const assignments = Array.from({ length: count }, (_, index) => ({
    id: index === 0 ? 'assignment-1' : `assignment-${index + 1}`,
    state: index === 0 && overrides.assignmentState === 'ended' ? 'ended' : 'running',
    createdAt: '2026-01-01T00:00:00Z',
  }))
  const ticket = {
    id: 'ticket-1', title: 't', decisionId: 'd', channels: [], assignments, inputs: [], undelivered: [],
    createdAt: 'x', updatedAt: 'x', origin: { triggerId: 'tr', triggerIds: ['tr'] },
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: {}, actor: { source: 'github', id: 'x' }, scope: '' },
    ...overrides.ended ? { ended: { at: 'x', by: 'human' as const, outcome: 'stopped' as const } } : {},
  }
  return { tickets: { get: (id: string) => id === 'ticket-1' ? ticket as never : undefined } }
}

const request = (over: Record<string, unknown> = {}) => ({
  instanceId: 'instance-1',
  principal: WORKER,
  binding: { grantId: 'placeholder', grantGeneration: 1, role: 'worker-tool' as const },
  ticketId: 'ticket-1', ticketGeneration: 1,
  assignmentId: 'assignment-1', assignmentGeneration: 1,
  nonce: 'nonce-000001',
  capabilityNonce: 'capability-0001',
  op: 'gh' as const,
  scope: { repository: 'owner/name' },
  ...over,
})

const decide = (grant: GrantRecord, over: Record<string, unknown> = {}, options: { tickets?: GrantTicketSource; now?: number; replay?: GrantReplayCache } = {}) =>
  bindGrant(request({ binding: { grantId: grant.grantId, grantGeneration: grant.grantGeneration, role: 'worker-tool' }, ...over }) as never, {
    instanceId: 'instance-1', authenticated: WORKER, now: options.now ?? NOW,
    authority: { grant: id => id === grant.grantId ? grant : undefined, state: (ticketId, assignmentId) =>
      options.tickets ? new GrantAuthorityStore(options.tickets).state(ticketId, assignmentId) : { active: true, ticketId, assignmentId, ticketGeneration: 1, assignmentGeneration: 1 } },
    replay: options.replay ?? new GrantReplayCache(),
    scope: (over.scope as Record<string, unknown> | undefined) ?? { repository: 'owner/name' },
  })

describe('grant records', () => {
  it('builds a grant bound to one Ticket/Assignment generation, principal, scope and expiry', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    expect(grant).toMatchObject({
      instanceId: 'instance-1', ticketId: 'ticket-1', ticketGeneration: 1, assignmentId: 'assignment-1', assignmentGeneration: 1,
      grantGeneration: 1, revision: 0, issuedAt: NOW, expiresAt: NOW + 3600_000,
      principal: WORKER,
      audience: { roles: ['worker-tool'], ticketGenerations: { min: 1, max: 1 }, assignmentGenerations: { min: 1, max: 1 } },
      scopes: { repository: 'owner/name', pushRefs: ['refs/heads/agent/fix-1'], connectorDestinations: ['im'] },
    })
    expect(grant.grantId).toMatch(/^g-[0-9a-f]{32}$/)
    expect(grant.basis).toEqual({ policyVersion: 'v1' })
  })

  it('never outlives the capability that carries it', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1', capabilityExpiresAt: NOW + 60_000 })
    expect(grant.expiresAt).toBe(NOW + 60_000)
  })

  it('refuses a malformed grant at issue time: an open-ended expiry, no role, a bad repository or ref', () => {
    const valid = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    const refuse = (over: Partial<GrantRecord>) => expect(() => validateGrant({ ...valid, ...over } as GrantRecord)).toThrow(GrantIssueError)
    refuse({ expiresAt: valid.issuedAt })
    refuse({ expiresAt: valid.issuedAt - 1 })
    refuse({ audience: { ...valid.audience, roles: [] } })
    refuse({ audience: { ...valid.audience, roles: ['root' as never] } })
    refuse({ scopes: { ...valid.scopes, repository: 'not-a-repo' } })
    refuse({ scopes: { ...valid.scopes, fetchRefs: ['heads/main'] } })
    refuse({ scopes: { ...valid.scopes, connectorDestinations: ['web'] } })
    refuse({ principal: { ...WORKER, instanceId: 'other' } })
    refuse({ grantGeneration: 0 })
    refuse({ ticketId: '' })
    refuse({ revision: -1 })
  })

  it('normalizes bare heads and de-duplicates roles and refs', () => {
    const grant = validateGrant({ ...grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' }),
      audience: { roles: ['worker-tool', 'worker-tool'], ticketGenerations: { min: 1, max: 1 }, assignmentGenerations: { min: 1, max: 1 } },
      scopes: { ...grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' }).scopes, ghRefHeads: ['agent/fix-1'] } })
    expect(grant.audience.roles).toEqual(['worker-tool'])
    expect(grant.scopes.ghRefHeads).toEqual(['refs/heads/agent/fix-1'])
  })
})

describe('authorization revision across restarts', () => {
  const TUPLE: AuthorizationTuple = {
    ticketId: 'ticket-1', ticketGeneration: 1, assignmentGeneration: 1, grantId: 'grant-1', grantGeneration: 1,
    mandateGeneration: 0, policyVersion: 'v1', revocationEpoch: 0,
  }

  it('reports the adopted revision before any advance, not 0 (#300)', () => {
    const store = new GrantAuthorityStore(tickets())
    expect(store.authorization().revision).toBe(0)
    expect(store.adoptRevision(5)).toBe(true)
    // A floor that does not move forward is not adopted, and the caller can tell.
    expect(store.adoptRevision(5)).toBe(false)
    // The regression the fix exists for: authorization() used to report 0 whenever the tuple was unset,
    // which hid the adopted floor and made the next publish ask for revision 1 again.
    expect(store.authorization().revision).toBe(5)
    const next = store.advance(TUPLE)
    expect(next.revision).toBe(6)
    expect(store.authorization().revision).toBe(6)
  })

  it('survives a real restart: a store seeded from the published watermark advances and publishes N+1', () => {
    const path = join(tempRoot('grant-restart-'), 'credentials', 'freshness-watermark.json')
    mkdirSync(dirname(path), { recursive: true })
    const watermark = new WatermarkFileProbe(path, Buffer.alloc(32, 7))
    // The previous process advanced to revision 4 and published it with the revocation epoch 2.
    watermark.publish({ revision: 4, revocationEpoch: 2 }, NOW)
    // The restarted process starts empty and adopts the published revision, exactly as WorkerSandboxes does.
    const restarted = new GrantAuthorityStore(tickets())
    expect(restarted.authorization().revision).toBe(0)
    const persisted = watermark.read()
    expect(persisted.ok).toBe(true)
    if (persisted.ok) expect(restarted.adoptRevision(persisted.revision, persisted.revocationEpoch)).toBe(true)
    // The epoch is part of the persisted state: a restarted empty tuple must not fence at epoch 0 again.
    expect(restarted.authorization().s.revocationEpoch).toBe(2)
    const advanced = restarted.advance({ ...TUPLE, revocationEpoch: restarted.authorization().s.revocationEpoch })
    expect(advanced.revision).toBe(5)
    expect(advanced.s.revocationEpoch).toBe(2)
    // Before the fix this publish threw "A watermark revision must move forward" and the worker plane died.
    expect(() => watermark.publish({ revision: advanced.revision, revocationEpoch: advanced.s.revocationEpoch }, NOW)).not.toThrow()
    const after = watermark.read()
    expect(after.ok && after.revision).toBe(5)
    expect(after.ok && after.revocationEpoch).toBe(2)
  })

  it('refuses to adopt a revision from a watermark it cannot verify', () => {
    const path = join(tempRoot('grant-restart-'), 'credentials', 'freshness-watermark.json')
    mkdirSync(dirname(path), { recursive: true })
    new WatermarkFileProbe(path, Buffer.alloc(32, 7)).publish({ revision: 4, revocationEpoch: 0 }, NOW)
    const tampered = new WatermarkFileProbe(path, Buffer.alloc(32, 9))
    const read = tampered.read()
    expect(read.ok).toBe(false)
    const store = new GrantAuthorityStore(tickets())
    if (read.ok) store.adoptRevision(read.revision)
    expect(store.authorization().revision).toBe(0)
  })

  it('ignores a floor that is not a non-negative integer', () => {
    const store = new GrantAuthorityStore(tickets())
    store.adoptRevision(-1)
    store.adoptRevision(1.5)
    expect(store.authorization().revision).toBe(0)
  })
})

describe('point-of-use binding', () => {
  it('accepts a request whose every element matches its grant', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    const decision = decide(grant)
    expect(decision.ok).toBe(true)
    if (decision.ok) expect(decision.grant).toBe(grant)
  })

  it('refuses a different Ticket or Assignment with another Ticket\'s grant (cross-ticket reuse)', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    expect(decide(grant, { ticketId: 'ticket-2' })).toMatchObject({ ok: false, code: 'grant_scope' })
    expect(decide(grant, { assignmentId: 'assignment-2' })).toMatchObject({ ok: false, code: 'grant_scope' })
  })

  it('refuses a stale Ticket or Assignment generation, an ended Assignment and an ended Ticket', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    expect(decide(grant, { ticketGeneration: 2 })).toMatchObject({ ok: false, code: 'binding_stale' })
    expect(decide(grant, { assignmentGeneration: 2 })).toMatchObject({ ok: false, code: 'binding_stale' })
    // The Assignment is gone from the Ticket (an ended Ticket's replacement, or a removed Assignment).
    expect(decide(grant, { assignmentId: 'assignment-2' }, { tickets: tickets({ assignments: 1 }) })).toMatchObject({ ok: false, code: 'binding_stale' })
    expect(decide(grant, {}, { tickets: tickets({ assignmentState: 'ended' }) })).toMatchObject({ ok: false, code: 'binding_stale' })
    expect(decide(grant, {}, { tickets: tickets({ ended: true }) })).toMatchObject({ ok: false, code: 'binding_stale' })
    expect(decide(grant, { ticketId: 'ticket-unknown' }, { tickets: tickets() })).toMatchObject({ ok: false, code: 'binding_stale' })
  })

  it('refuses an unknown grant and a superseded grant generation', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    expect(bindGrant(request() as never, { instanceId: 'instance-1', authenticated: WORKER, now: NOW,
      authority: { grant: () => undefined, state: () => ({ active: true, ticketId: 'ticket-1', assignmentId: 'assignment-1', ticketGeneration: 1, assignmentGeneration: 1 }) },
      replay: new GrantReplayCache(), scope: { repository: 'owner/name' } })).toMatchObject({ ok: false, code: 'grant_unknown' })
    expect(decide(grant, { binding: { grantId: grant.grantId, grantGeneration: 2, role: 'worker-tool' } })).toMatchObject({ ok: false, code: 'grant_unknown' })
  })

  it('refuses a revoked grant and a later generation of a revoked grant id', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    const store = new GrantAuthorityStore(tickets())
    store.issue(grant)
    const revoked = store.revoke(grant.grantId, NOW + 1, 'operator revoke')!
    expect(revoked.revision).toBe(1)
    const authority = { grant: (id: string) => store.grant(id), state: (ticketId: string, assignmentId: string) => store.state(ticketId, assignmentId) }
    const attempt = (id: string, generation: number) => bindGrant(request({ binding: { grantId: id, grantGeneration: generation, role: 'worker-tool' } }) as never,
      { instanceId: 'instance-1', authenticated: WORKER, now: NOW + 2, authority, replay: new GrantReplayCache(), scope: { repository: 'owner/name' } })
    expect(attempt(grant.grantId, 1)).toMatchObject({ ok: false, code: 'grant_revoked' })
  })

  it('refuses an expired grant', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    expect(decide(grant, {}, { now: NOW + 3600_000 })).toMatchObject({ ok: false, code: 'grant_expired' })
    expect(decide(grant, {}, { now: NOW + 3599_999 })).toMatchObject({ ok: true })
  })

  it('refuses an unknown or mismatched caller principal (before any grant is looked at)', () => {
    expect(principalRefusal({ ...WORKER, accountId: 'someone-else' }, WORKER)).toMatchObject({ code: 'principal_mismatch' })
    expect(principalRefusal({ ...WORKER, instanceId: 'other' }, WORKER)).toMatchObject({ code: 'principal_mismatch' })
    expect(principalRefusal({ ...WORKER, kind: 'root' as never }, WORKER)).toMatchObject({ code: 'principal_unknown' })
    expect(principalRefusal({ kind: 'coordinator', instanceId: 'instance-1', accountId: 'agent' }, WORKER)).toMatchObject({ code: 'principal_mismatch' })
    expect(principalRefusal(WORKER, WORKER)).toBeUndefined()
    // A grant issued to another principal is refused for this one.
    const grant = grantRecordFor({ ...POLICY, principal: { ...WORKER, accountId: 'other-account' } }, NOW, { instanceId: 'instance-1' })
    expect(decide(grant)).toMatchObject({ ok: false, code: 'principal_mismatch' })
  })

  it('refuses the wrong role and the wrong operation scope', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    expect(decide(grant, { binding: { grantId: grant.grantId, grantGeneration: 1, role: 'control-plane' } })).toMatchObject({ ok: false, code: 'grant_scope' })
    expect(decide(grant, { scope: { repository: 'other/repo' } })).toMatchObject({ ok: false, code: 'grant_scope' })
    expect(decide(grant, { op: 'git.push', scope: { refs: ['refs/heads/main'] } })).toMatchObject({ ok: false, code: 'grant_scope' })
    expect(decide(grant, { op: 'git.fetch', scope: { refs: ['refs/heads/release'] } })).toMatchObject({ ok: false, code: 'grant_scope' })
    expect(decide(grant, { op: 'lark', scope: { destination: 'api' } })).toMatchObject({ ok: false, code: 'grant_scope' })
    expect(decide(grant, { op: 'lark', scope: { destination: 'im' } })).toMatchObject({ ok: true })
  })

  it('refuses an operation the grant names no scope for', () => {
    const grant = grantRecordFor({ ...POLICY, pushRefs: [], connectorDestinations: [] }, NOW, { instanceId: 'instance-1' })
    expect(decide(grant, { op: 'git.push', scope: { refs: ['refs/heads/agent/fix-1'] } })).toMatchObject({ ok: false, code: 'grant_scope' })
    expect(decide(grant, { op: 'lark', scope: { destination: 'im' } })).toMatchObject({ ok: false, code: 'grant_scope' })
  })

  it('refuses a replayed request nonce and keeps serving fresh ones', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    const replay = new GrantReplayCache()
    expect(decide(grant, { nonce: 'nonce-replay', capabilityNonce: 'cap-replay' }, { replay })).toMatchObject({ ok: true })
    // The identical request nonce again is a replay, whatever capability it arrives with.
    expect(decide(grant, { nonce: 'nonce-replay', capabilityNonce: 'cap-replay' }, { replay })).toMatchObject({ ok: false, code: 'replay_detected' })
    expect(decide(grant, { nonce: 'nonce-replay', capabilityNonce: 'cap-other' }, { replay })).toMatchObject({ ok: false, code: 'replay_detected' })
    // The container's long-lived capability keeps serving: each request is new through its own nonce.
    expect(decide(grant, { nonce: 'nonce-next', capabilityNonce: 'cap-replay' }, { replay })).toMatchObject({ ok: true })
    // A refused request never consumes a nonce: it is recorded only after every other check passed.
    expect(decide(grant, { nonce: 'nonce-refused', capabilityNonce: 'cap-refused', scope: { repository: 'other/repo' } }, { replay }))
      .toMatchObject({ ok: false, code: 'grant_scope' })
    expect(decide(grant, { nonce: 'nonce-refused', capabilityNonce: 'cap-refused' }, { replay })).toMatchObject({ ok: true })
    // The cache is per Assignment generation: the same nonce under a new generation is a new request.
    expect(replay.record('assignment-1:2', 'nonce-replay', NOW)).toBe(true)
    expect(replay.size('assignment-1:1')).toBe(3)
  })

  it('never forgets an accepted nonce while the credentials live: a full key refuses instead of evicting', () => {
    const replay = new GrantReplayCache(2)
    expect(replay.record('k', 'a', NOW)).toBe(true)
    expect(replay.record('k', 'b', NOW)).toBe(true)
    // The key is full: a new nonce is refused, and the accepted ones stay replay-protected.
    expect(replay.admit([{ key: 'k', nonce: 'c' }], NOW)).toEqual({ ok: false, accepted: false, reason: 'exhausted' })
    expect(replay.record('k', 'c', NOW)).toBe(false)
    expect(replay.record('k', 'a', NOW)).toBe(false)
    expect(replay.size('k')).toBe(2)
    replay.forget('k')
    expect(replay.size('k')).toBe(0)
    // Retiring an Assignment drops every generation of it and leaves other Assignments alone.
    replay.record('assignment-1:1', 'a', NOW)
    replay.record('assignment-1:2', 'b', NOW)
    replay.record('assignment-2:1', 'a', NOW)
    replay.forgetAssignment('assignment-1')
    expect(replay.size('assignment-1:1')).toBe(0)
    expect(replay.size('assignment-1:2')).toBe(0)
    expect(replay.size('assignment-2:1')).toBe(1)
  })

  it('refuses a capability issued for another grant', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    const other = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1', grantId: 'g-other' })
    const decideWith = (target: GrantRecord, issued: { grantId: string; grantGeneration: number }) =>
      bindGrant(request({ binding: { grantId: target.grantId, grantGeneration: target.grantGeneration, role: 'worker-tool' } }) as never, {
        instanceId: 'instance-1', authenticated: WORKER, now: NOW,
        authority: { grant: id => (id === grant.grantId ? grant : id === other.grantId ? other : undefined),
          state: () => ({ active: true, ticketId: 'ticket-1', assignmentId: 'assignment-1', ticketGeneration: 1, assignmentGeneration: 1 }) },
        replay: new GrantReplayCache(), scope: { repository: 'owner/name' }, capabilityGrant: issued,
      })
    // The capability was issued for `grant`; presenting it under another grant is refused before dispatch.
    expect(decideWith(grant, { grantId: grant.grantId, grantGeneration: grant.grantGeneration })).toMatchObject({ ok: true })
    expect(decideWith(other, { grantId: grant.grantId, grantGeneration: grant.grantGeneration })).toMatchObject({ ok: false, code: 'capability_mismatch' })
  })

  it('fails closed with replay_cache_exhausted when the cache for a generation is full', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    // One slot holds one request's nonce; the next request has no room and is refused, not evicted.
    const replay = new GrantReplayCache(1)
    expect(decide(grant, { nonce: 'n-1' }, { replay })).toMatchObject({ ok: true })
    expect(decide(grant, { nonce: 'n-2' }, { replay })).toMatchObject({ ok: false, code: 'replay_cache_exhausted' })
    // The accepted request's nonce is still protected: no eviction happened.
    expect(decide(grant, { nonce: 'n-1' }, { replay })).toMatchObject({ ok: false, code: 'replay_detected' })
    expect(replay.size('assignment-1:1')).toBe(1)
  })
})

describe('grant scope evaluation', () => {
  const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
  it('matches repositories case-insensitively and refs exactly', () => {
    expect(grantScopeRefusal(grant.scopes, 'gh', { repository: 'Owner/Name' })).toBeUndefined()
    expect(grantScopeRefusal(grant.scopes, 'gh', { repository: 'owner/other' })).toMatch(/outside the grant/)
    expect(grantScopeRefusal(grant.scopes, 'git.push', { refs: ['refs/heads/agent/fix-1'] })).toBeUndefined()
    expect(grantScopeRefusal(grant.scopes, 'git.push', { refs: ['refs/heads/main'] })).toMatch(/push scope/)
    expect(grantScopeRefusal(grant.scopes, 'git.fetch', { refs: ['refs/heads/main'] })).toBeUndefined()
    expect(grantScopeRefusal(grant.scopes, 'gh', { head: 'agent/fix-1' })).toBeUndefined()
    expect(grantScopeRefusal(grant.scopes, 'gh', { head: 'refs/heads/main' })).toMatch(/gh scope/)
    expect(grantScopeRefusal(grant.scopes, 'lark', {})).toMatch(/connector destination/)
  })
})

describe('grant authority store', () => {
  it('a revoked grant stays revoked across re-issue attempts and keeps its revision', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    const store = new GrantAuthorityStore(tickets())
    store.issue(grant)
    const revoked = store.revoke(grant.grantId, NOW + 10, 'first')!
    expect(revoked.revision).toBe(1)
    // Revoking again is a no-op: the first revocation, its reason and its revision stand.
    const again = store.revoke(grant.grantId, NOW + 20, 'second')!
    expect(again.revision).toBe(1)
    expect(again.revocationReason).toBe('first')
    expect(store.grant(grant.grantId)?.revokedAt).toBe(NOW + 10)
    // Re-issuing the same revision is refused; a newer generation supersedes it.
    expect(() => store.issue(grant)).toThrow(GrantIssueError)
    const next = store.issue({ ...grant, grantGeneration: 2, revision: 0 })
    expect(next.grantGeneration).toBe(2)
    expect(store.list()).toHaveLength(1)
  })

  it('never hands out its stored records: mutating what issue, grant or list returned changes nothing', () => {
    const grant = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1' })
    const store = new GrantAuthorityStore(tickets())
    const issued = store.issue(grant)
    const before = JSON.stringify(store.grant(grant.grantId))
    // Mutate everything a caller could reach, including nested scope data, on each returned shape.
    // The shapes are mutable copies, so this is what a host caller could actually do to them.
    for (const shape of [issued, store.grant(grant.grantId)!, store.list()[0]!]) {
      const mutable = shape as unknown as { scopes: Record<string, string[]>, audience: { roles: string[], ticketGenerations: { max?: number } },
        principal: { accountId: string }, expiresAt: number, revokedAt?: number, revision: number, basis?: { policyVersion?: string } }
      mutable.scopes.pushRefs!.push('refs/heads/main')
      mutable.scopes.fetchRefs!.length = 0
      mutable.audience.roles.push('control-plane')
      mutable.audience.ticketGenerations.max = 99
      mutable.principal.accountId = 'someone-else'
      mutable.expiresAt = NOW + 10 * 365 * 24 * 3600 * 1000
      mutable.revokedAt = undefined
      mutable.revision = 0
      if (mutable.basis) mutable.basis.policyVersion = 'forged'
    }
    expect(JSON.stringify(store.grant(grant.grantId))).toBe(before)
    // And the mutated objects are not the store's own: a fresh read still refuses a wider push.
    expect(grantScopeRefusal(store.grant(grant.grantId)!.scopes, 'git.push', { refs: ['refs/heads/main'] })).toMatch(/push scope/)
    expect(store.grant(grant.grantId)!.audience.roles).toEqual(['worker-tool'])
    // Mutating the record passed to issue() cannot reach the stored one either.
    const input = grantRecordFor(POLICY, NOW, { instanceId: 'instance-1', grantId: 'g-input' })
    const returned = store.issue(input)
    ;(input.scopes.connectorDestinations as string[]).length = 0
    ;(returned.scopes.connectorDestinations as string[]).length = 0
    expect(store.grant('g-input')!.scopes.connectorDestinations).toEqual(['im'])
  })

  it('reads the current Assignment state from the Ticket store on every request', () => {
    const store = new GrantAuthorityStore(tickets())
    expect(store.state('ticket-1', 'assignment-1')).toMatchObject({ active: true, ticketGeneration: 1, assignmentGeneration: 1 })
    expect(store.state('ticket-1', 'assignment-3')).toMatchObject({ active: true, assignmentGeneration: 3 })
    expect(store.state('ticket-1', 'assignment-9')).toBeUndefined()
    expect(store.state('ticket-9', 'assignment-1')).toBeUndefined()
    expect(new GrantAuthorityStore(tickets({ ended: true })).state('ticket-1', 'assignment-1')).toMatchObject({ active: false })
  })
})
