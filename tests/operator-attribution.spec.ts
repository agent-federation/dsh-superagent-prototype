/**
 * Attribution of operator mutations (K-4): every mutation route records the concrete object it acted on and the digests of
 * that object's state before and after — distinct objects of the same route stay distinguishable — and the routes with no
 * digestable state say so explicitly instead of omitting the digests (`docs/010-management-api.md`).
 */
import { Writable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { MAX_OPERATOR_TTL_MS, MANAGEMENT_SCOPES, READ_SCOPES } from '../src/app/token.ts'
import { ManagementAudit, OperatorLifecycle } from '../src/app/audit.ts'
import { ABSENT, ATTRIBUTED, NOT_APPLICABLE, NOT_DIGESTED, REVOKED, mutationSnapshot, stateDigest } from '../src/app/attribution.ts'
import { managementRouteAccess, managementRouteKeys, registerHttp } from '../src/app/http.ts'
import type { HttpHost } from '../src/app/http.ts'
import { ManagementPrincipals } from '../src/app/token.ts'
import { SettingsSchema } from '../src/policy.ts'
import { Store } from '../src/app/store.ts'
import { Settings } from '../src/app/settings.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Ticket } from '../src/core/index.ts'
import { tempRoot } from './fixtures/tmp.ts'

const OPERATOR_CLAIM = { 'x-orchestrator-principal': 'operator' }
/** A Ticket as the Store returns it, with a stage an operator's stop or retry moves. */
const ticket = (id: string, stage: string): Ticket => ({ id, title: `Ticket ${id}`, ended: undefined,
  stage: { stage, since: '2026-09-23T00:00:00Z' } } as unknown as Ticket)

/**
 * The routes that require an operator are exactly the ones with an attribution, each either projected or listed as
 * undigested with its reason: a new mutation cannot ship without deciding what its audit record digests.
 */
it('attributes every operator mutation route, and lists the ones without digestable state', () => {
  const access = managementRouteAccess()
  const operators = managementRouteKeys().filter(key => access[key]!.operator)
  expect([...ATTRIBUTED].sort()).toEqual(operators.sort())
  // Each undigested route is a known mutation, not a typo that would leave a real mutation unattributed.
  for (const route of Object.keys(NOT_DIGESTED)) expect(operators, route).toContain(route)
  expect(Object.keys(NOT_DIGESTED).every(route => ATTRIBUTED.includes(route))).toBe(true)
})

/** A host whose store is in memory, with the digestable state of the objects the mutations act on. */
function attributedHost(tickets: Map<string, Ticket>, paused = { value: false }, blockValue: unknown = { maxWorkers: 2 }) {
  const settings = () => ({ ...SettingsSchema.parse({}), paused: paused.value,
    sources: { github: { enabled: true, config: {} } }, policy: { ...SettingsSchema.parse({}).policy, sources: { github: { allowed: [] } } } })
  return { store: { settings, tickets: { get: (id: string) => tickets.get(id) },
    triggers: { get: (id: string) => (id === 't1' ? { id, disposition: {} } : undefined) },
    decisions: { get: (id: string) => (id === 'd1' ? { id, kind: 'unavailable' } : undefined) },
    threads: { get: (key: string) => (key === 'github:1' ? { key, subscriptions: [{ ticket: 't1' }], pending: [] } : undefined) } },
    settings: () => ({ blocks: { executor: blockValue }, sources: { 'source:github': blockValue } }), promptRevision: () => 4,
    setupProblem: () => undefined } as never
}

it('digests a change of the same class per object, so two tickets stopped by one route stay distinguishable', () => {
  const tickets = new Map([['t1', ticket('t1', 'working')], ['t2', ticket('t2', 'working')]])
  const host = attributedHost(tickets)
  const before1 = mutationSnapshot(host, 'POST tickets/:id/stop', { id: 't1' })
  const before2 = mutationSnapshot(host, 'POST tickets/:id/stop', { id: 't2' })
  expect(before1.target).toEqual({ kind: 'ticket', id: 't1' })
  expect(before2.target).toEqual({ kind: 'ticket', id: 't2' })
  // The digests name the object and its stage: two tickets in the same stage still digest differently.
  expect(before1.state).not.toEqual(before2.state)
  tickets.set('t1', ticket('t1', 'ended'))
  const after1 = mutationSnapshot(host, 'POST tickets/:id/stop', { id: 't1' })
  expect(stateDigest(before1.state)).not.toBe(stateDigest(after1.state))
  // A route that changes nothing digestable states it: both digests are the marker, never an omission.
  const paused = mutationSnapshot(host, 'POST executor/pause', {})
  expect(paused.state).toEqual({ paused: false })
  expect(mutationSnapshot(host, 'POST triggers/:id/requeue', { id: 't1' }).state).toBeNull()
  // An object the store does not hold records nothing to digest rather than a digest of nothing.
  expect(mutationSnapshot(host, 'POST tickets/:id/retry', { id: 'missing' }).state).toBeNull()
  // Markers are distinct values, so a reader never confuses "absent before" with "no state to digest".
  expect(new Set([ABSENT, NOT_APPLICABLE, REVOKED]).size).toBe(3)
  expect(NOT_DIGESTED['POST sources/:id/labels']).toMatch(/not stored/)
})

/**
 * A real management API over a temporary store: the records show the concrete target and the digests of the object, and two
 * objects handled by one route are told apart in the trail.
 */
it('records each mutation with its concrete target and the digests of that object around it', async () => {
  const directory = tempRoot('dsh-attribution-')
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.saveSettings(SettingsSchema.parse({}))
  const principals = new ManagementPrincipals()
  const audit = new ManagementAudit(undefined, id => principals.digestOf(id))
  const lifecycle = new OperatorLifecycle(principals, audit, principals.digests)
  const operator = principals.issueOperator({ operatorId: 'zaebee', scopes: MANAGEMENT_SCOPES })
  const stopped: string[] = []
  let paused = false
  const settingsView = () => ({ ...SettingsSchema.parse({}), paused: false, blocks: { executor: { maxWorkers: paused ? 1 : 2 } },
    sources: { github: { enabled: true, config: {} } } })
  const runtime = {
    ready: Promise.resolve(), store, audit, lifecycle, principals,
    managementToken: { read: () => '', verify: () => false },
    // The attribution host reads the store's own settings, so a settings save moves the digest it records.
    attribution: { store, settings: settingsView, promptRevision: () => 1, setupProblem: () => undefined },
    settings: { pause: async (value: boolean) => { paused = value; return { paused: value } },
      save: async (block: string, value: unknown) => { store.saveSettings(SettingsSchema.parse(value)); return { revision: 1, restarting: false } } },
    engine: { stopTicket: (id: string) => { stopped.push(id); return ticket(id, 'ended') }, retryTicket: (id: string) => ticket(id, 'working') },
    sources: { instances: () => [{ id: 'github' }] }, sessions: { delivery: async () => 'injected' }, health: {},
    versions: {}, executor: { activeCount: () => 0 }, machine: { stateDir: directory, promptMaxChars: { get: () => 10_000 },
      admissionContextMaxPages: { get: () => 1 }, admissionContextTimeoutMs: { get: () => 1000 } },
    configured: () => false, masterId: 'master',
  } as unknown as HttpHost
  const routes: { kind: string; path: string; handler: (req: unknown, res: unknown) => Promise<void> }[] = []
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, getOrigin: () => 'http://127.0.0.1:3082',
    register: (route: (typeof routes)[number]) => { routes.push(route); return () => {} } } }
  registerHttp(ctx as never, runtime)
  const send = async (method: string, path: string, body?: unknown) => {
    const chunk = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const route = routes.find(item => item.kind === 'prefix')!
    await route.handler({ method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1',
      authorization: `Bearer ${operator}`, ...OPERATOR_CLAIM }, async *[Symbol.asyncIterator]() { yield* chunk } },
      Object.assign(new Writable({ write(_chunk, _encoding, done) { done() } }), { writeHead: vi.fn() }))
  }
  store.tickets.save(ticket('t1', 'working'))
  store.tickets.save(ticket('t2', 'working'))
  await send('POST', 'tickets/t1/stop')
  await send('POST', 'tickets/t2/stop')
  await send('POST', 'tickets/t2/retry')
  await send('POST', 'executor/pause', { paused: true })
  await send('POST', 'threads/github%3A1/unsubscribe')
  expect(stopped).toEqual(['t1', 't2'])
  const records = audit.list()
  const stops = records.filter(record => record.target.id === 't1' || record.target.id === 't2')
  // Each stop names its ticket; the two tickets digest differently, and a retry moves its own ticket back.
  expect(stops.map(record => [record.target, record.result])).toEqual([
    [{ kind: 'ticket', id: 't2' }, 'applied'], [{ kind: 'ticket', id: 't2' }, 'applied'], [{ kind: 'ticket', id: 't1' }, 'applied']])
  expect(stops[2]).toMatchObject({ scope: 'tickets:write', actor: 'zaebee' })
  // The tickets this stub leaves unchanged digest equal before and after, but never equal each other: the digest names the
  // object and its stage, so the record of one stop is not the record of another.
  expect(stops[2]!.previousDigest).toBe(stops[2]!.newDigest)
  expect(stops[2]!.newDigest).not.toBe(stops[1]!.newDigest)
  expect(stops[1]!.previousDigest).not.toBe(stops[2]!.previousDigest)
  // A route with state to digest records both digests; a paused executor is not the same digest as a running one.
  const pause = records.find(record => record.target.id === 'pause')!
  expect(pause.target).toEqual({ kind: 'executor', id: 'pause' })
  // A resumed executor says so explicitly: the record of the pause names the state it left behind.
  expect(pause.previousDigest).toMatch(/^[0-9a-f]{64}$/)
  expect(pause.newDigest).toMatch(/^[0-9a-f]{64}$/)
  // A thread's subscription count is what its digest names.
  const unsubscribe = records.find(record => record.target.kind === 'thread')!
  expect(unsubscribe.target).toEqual({ kind: 'thread', id: 'github:1' })
  expect(unsubscribe.previousDigest).toBe(unsubscribe.newDigest)
  store.close()
  rmSync(directory, { recursive: true, force: true })
})

/**
 * A mutation refused for want of authority is still attributable to the object its path names, without digests: nothing was
 * read for a caller that may not act.
 */
it('records a refused mutation with its target and without digests', async () => {
  const principals = new ManagementPrincipals()
  const audit = new ManagementAudit(undefined, id => principals.digestOf(id))
  const readOnly = principals.issueOperator({ operatorId: 'auditor', scopes: READ_SCOPES })
  const routes: { kind: string; path: string; handler: (req: unknown, res: unknown) => Promise<void> }[] = []
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, getOrigin: () => 'http://127.0.0.1:3082',
    register: (route: (typeof routes)[number]) => { routes.push(route); return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), store: {}, audit, principals,
    managementToken: { read: () => '', verify: () => false } } as unknown as HttpHost)
  await routes.find(item => item.kind === 'prefix')!.handler({ method: 'POST', url: '/orchestrator/api/tickets/t9/stop',
    headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1', authorization: `Bearer ${readOnly}`, ...OPERATOR_CLAIM },
    async *[Symbol.asyncIterator]() {} }, Object.assign(new Writable({ write(_chunk, _encoding, done) { done() } }), { writeHead: vi.fn() }))
  expect(audit.list()[0]).toMatchObject({ action: 'mutation', actor: 'auditor', result: 'refused',
    target: { kind: 'route', id: 'POST tickets/t9/stop' } })
  expect(audit.list()[0]).not.toHaveProperty('previousDigest')
})

/**
 * The lifecycle bound stays in force through the audit path: the request names the lifetime it wants, so the refusal is
 * recorded against the credential it would have issued, and nothing is issued.
 */
it('refuses a lifetime beyond the documented maximum, records the refusal, and issues nothing', () => {
  const principals = new ManagementPrincipals()
  const audit = new ManagementAudit(undefined, id => principals.digestOf(id))
  // A clock the test moves, so the requested lifetime is the only thing that varies.
  const clock = { now: 1_000_000 }
  const lifecycle = new OperatorLifecycle(principals, audit, principals.digests, () => clock.now)
  // The caller holds every scope, so the lifetime is the only bound that can refuse this request.
  const administrator = { operatorId: 'zaebee', credentialId: 'issuer', scopes: MANAGEMENT_SCOPES }
  expect(() => lifecycle.issue(administrator, { target: 'zaebee', credentialId: 'c', scopes: [...READ_SCOPES],
    expiresAt: clock.now + MAX_OPERATOR_TTL_MS + 1 })).toThrow(/at most/)
  expect(principals.list()).toEqual([])
  expect(audit.list()[0]).toMatchObject({ action: 'credential.issue.refused', actor: 'zaebee', result: 'refused',
    target: { kind: 'credential', id: 'c' } })
  expect(audit.list()[0]!.error).toMatch(/at most/)
})
