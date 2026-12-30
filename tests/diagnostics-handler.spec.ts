import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import type { Ticket } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { managementRouteKeys, registerHttp, sameOrigin } from '../src/app/http.ts'
import { DiagnosticsGate } from '../src/app/diagnostics/gate.ts'
import { createDiagnosticsBinding, DiagnosticsHandler, disabledDiagnosticsBinding } from '../src/app/diagnostics/handler.ts'
import { DiagnosticsService } from '../src/app/diagnostics/service.ts'
import { DIAGNOSTICS_QUERY_IDS, DIAGNOSTICS_QUERY_PATH } from '../src/app/diagnostics/types.ts'
import { TestSqliteExecutor } from './fixtures/diagnostics.ts'
import {
  FakeDiagnosticsVerifier, TEST_DIAGNOSTIC_TOKEN, TEST_INSTANCE_ID, TEST_PROFILE, gateFactState, validGateOptions,
} from './fixtures/diagnostics-gate.ts'
import { tempRoot } from './fixtures/tmp.ts'

const NOW = new Date('2026-12-21T12:00:00.000Z')
const MANAGEMENT_TOKEN = 'management-token-SENTINEL_DO_NOT_USE'
const PORT = 3082

type Headers = Record<string, string | undefined>

/** The operator claim #35 M2 requires beside a credential and the S1 handler requires by default. */
const CLAIM = { 'x-orchestrator-principal': 'operator' }

function request(method: string, url: string, headers: Headers = {}) {
  const sent = Object.fromEntries(Object.entries({
    host: `127.0.0.1:${PORT}`, 'x-orchestrator-request': '1',
    authorization: `Bearer ${TEST_DIAGNOSTIC_TOKEN}`, ...CLAIM, ...headers,
  }).filter(([, value]) => value !== undefined))
  const req = { method, url, headers: sent }
  let status = 0
  let sentHeaders: Record<string, string> = {}
  const chunks: string[] = []
  const res = Object.assign(new Writable({
    write(chunk: string | Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      chunks.push(String(chunk)); callback()
    },
  }), {
    writeHead: (code: number, headers: Record<string, string> = {}) => { status = code; sentHeaders = headers },
  })
  return { req, res, result: () => ({ status, headers: sentHeaders, text: chunks.join(''),
    body: (() => { try { return JSON.parse(chunks.join('')) as Record<string, unknown> } catch { return undefined } })() }) }
}

let dir: string
let dbPath: string
let store: Store
let gate: DiagnosticsGate
let service: DiagnosticsService
let verifier: FakeDiagnosticsVerifier
let handler: DiagnosticsHandler
let executor: TestSqliteExecutor
const querySpy = vi.fn()

beforeEach(async () => {
  dir = tempRoot('diagnostics-handler-')
  dbPath = join(dir, 'orchestrator.sqlite')
  store = new Store(dbPath)
  const ticket: Ticket = {
    id: 'ticket-1', title: 'SENTINEL_TITLE', decisionId: 'decision:ok', channels: [],
    mandate: { strength: 'explicit', policyVersion: 'p', basis: { via: 'listed' }, actor: { source: 'github', id: 'actor-SENTINEL' }, scope: 's' },
    assignments: [], inputs: [], undelivered: [], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    origin: { triggerId: 'trigger:missing-SENTINEL', triggerIds: [] },
  }
  store.tickets.save(ticket)
  const valid = validGateOptions(dbPath)
  verifier = valid.verifier
  executor = valid.executor
  gate = new DiagnosticsGate(valid.options)
  expect(await gate.verifyStartup()).toEqual({ enabled: true })
  const realService = new DiagnosticsService({ executor, sessionProbe: () => 'present', health: () => ({}), now: () => NOW })
  querySpy.mockReset()
  service = Object.assign(Object.create(realService) as DiagnosticsService, {
    query: (queryId: string, params: Record<string, string>) => { querySpy(queryId, params); return realService.query(queryId, params) },
  })
  handler = new DiagnosticsHandler({ gate, service, verifier, sameOrigin, port: PORT, now: () => NOW })
  querySpy.mockReset()
})

afterEach(() => {
  try { store.close() } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true })
})

async function call(method: string, url: string, headers: Headers = {}) {
  const { req, res, result } = request(method, url, headers)
  await handler.handle(req as never, res as never)
  return result()
}

describe('diagnostics handler authentication and private sink', () => {
  it('serves the closed catalog and a query only to a valid diagnostics:read credential with no-store', async () => {
    const catalog = await call('GET', DIAGNOSTICS_QUERY_PATH)
    expect(catalog.status).toBe(200)
    expect(catalog.headers).toMatchObject({ 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
    expect(catalog.body).toEqual({ schemaVersion: 1, executionMode: 'instrumented-binding',
      identifierPolicy: 'operator-private-allowlist', queries: [...DIAGNOSTICS_QUERY_IDS] })
    expect(querySpy).not.toHaveBeenCalled()
    const result = await call('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants?limit=5`)
    expect(result.status).toBe(200)
    expect(result.headers).toMatchObject({ 'cache-control': 'no-store' })
    expect(result.body).toMatchObject({ schemaVersion: 1, query: 'ticket_invariants', status: 'ok', complete: true, total: 3 })
    expect(result.text).not.toContain('SENTINEL')
    expect(result.text).not.toContain(TEST_DIAGNOSTIC_TOKEN)
    expect(result.text).not.toContain(MANAGEMENT_TOKEN)
    expect(querySpy).toHaveBeenCalledWith('ticket_invariants', { limit: '5' })
    const health = await call('GET', `${DIAGNOSTICS_QUERY_PATH}/operational_queue?limit=1`)
    expect(health.status).toBe(200)
    expect(health.text).not.toContain('SENTINEL')
  })

  it('allows only GET and rejects every other method before auth or query dispatch', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
      const result = await call(method, `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants`)
      expect(result.status, method).toBe(405)
      expect(result.headers).toMatchObject({ allow: 'GET', 'cache-control': 'no-store' })
    }
    expect(verifier.calls).toEqual([])
    expect(querySpy).not.toHaveBeenCalled()
  })

  it('rejects requests without loopback same-origin headers even with a valid diagnostic credential', async () => {
    for (const headers of [
      { 'x-orchestrator-request': undefined },
      { host: 'evil.example:3082' },
      { host: '127.0.0.1:9999' },
      { origin: 'http://evil.example' },
    ]) {
      const result = await call('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants`, headers)
      expect(result.status).toBe(403)
      expect(result.headers).toMatchObject({ 'cache-control': 'no-store' })
      expect(result.body).toEqual({ error: 'Same-origin request required' })
    }
    expect(verifier.calls).toEqual([])
    expect(querySpy).not.toHaveBeenCalled()
  })

  it('fails closed for missing, malformed, wrong-scope, wrong-instance, expired, revoked, unavailable and throwing verifier results', async () => {
    const cases: [Headers, number, string][] = [
      [{ authorization: undefined }, 401, 'Unauthorized'],
      [{ authorization: 'Basic abc' }, 401, 'Unauthorized'],
      [{ authorization: 'Bearer' }, 401, 'Unauthorized'],
      [{ authorization: 'Bearer diagnostic-token-wrong-scope' }, 403, 'Forbidden'],
      [{ authorization: 'Bearer diagnostic-token-wrong-instance' }, 403, 'Forbidden'],
      [{ authorization: 'Bearer diagnostic-token-expired' }, 401, 'Unauthorized'],
      [{ authorization: 'Bearer diagnostic-token-revoked' }, 401, 'Unauthorized'],
      [{ authorization: 'Bearer diagnostic-token-unknown' }, 401, 'Unauthorized'],
      [{ authorization: 'Bearer diagnostic-token-bad-instance' }, 403, 'Forbidden'],
      [{ authorization: 'Bearer diagnostic-token-past-expiry' }, 401, 'Unauthorized'],
      [{ authorization: 'Bearer diagnostic-token-revoked-authorize' }, 401, 'Unauthorized'],
      [{ authorization: 'Bearer diagnostic-token-unavailable' }, 503, 'Diagnostics authentication unavailable'],
      [{ authorization: 'Bearer diagnostic-token-throw' }, 503, 'Diagnostics authentication unavailable'],
      [{ authorization: `Bearer ${MANAGEMENT_TOKEN}` }, 401, 'Unauthorized'],
    ]
    for (const [headers, status, error] of cases) {
      const result = await call('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants`, headers)
      expect(result.status, JSON.stringify(headers)).toBe(status)
      expect(result.headers).toMatchObject({ 'cache-control': 'no-store' })
      expect(result.body).toEqual({ error })
      expect(result.text).not.toContain('SENTINEL')
      expect(result.text).not.toContain(TEST_DIAGNOSTIC_TOKEN)
      expect(result.text).not.toContain(MANAGEMENT_TOKEN)
    }
    expect(querySpy).not.toHaveBeenCalled()
    // An unavailable verifier fails closed even with the right loopback headers and a management token.
    verifier.availableState = false
    const unavailable = await call('GET', DIAGNOSTICS_QUERY_PATH, { authorization: `Bearer ${TEST_DIAGNOSTIC_TOKEN}` })
    expect(unavailable.status).toBe(503)
    expect(unavailable.body).toEqual({ error: 'Diagnostics unavailable' })
    expect(querySpy).not.toHaveBeenCalled()
  })

  it('maps invalid parameters, unknown queries and source failures to fixed generic errors without findings or details', async () => {
    expect(await call('GET', `${DIAGNOSTICS_QUERY_PATH}/unknown_query`)).toEqual(expect.objectContaining({ status: 404, body: { error: 'Unknown diagnostics query' } }))
    expect(await call('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants/extra`)).toEqual(expect.objectContaining({ status: 404, body: { error: 'Unknown diagnostics query' } }))
    expect(await call('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants?limit=51`)).toEqual(expect.objectContaining({ status: 400, body: { error: 'Invalid diagnostics parameters' } }))
    expect(await call('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants?sql=DROP`)).toEqual(expect.objectContaining({ status: 400, body: { error: 'Invalid diagnostics parameters' } }))
    expect(await call('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants?limit=1&limit=2`)).toEqual(expect.objectContaining({ status: 400, body: { error: 'Invalid diagnostics parameters' } }))
    expect(await call('GET', `${DIAGNOSTICS_QUERY_PATH}?limit=1`)).toEqual(expect.objectContaining({ status: 400, body: { error: 'Invalid diagnostics parameters' } }))
    store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('capability-denied:t-corrupt', '{not-json')
    const failed = await call('GET', `${DIAGNOSTICS_QUERY_PATH}/capability_denials`)
    expect(failed).toEqual(expect.objectContaining({ status: 503, body: { error: 'Diagnostics unavailable' } }))
    expect(failed.text).not.toContain('JSON')
    expect(failed.text).not.toContain('capability-denied')
    expect(querySpy).toHaveBeenCalled()
  })

  it('fails closed with 503 and does not execute a query when disabled or when the gate fails per request', async () => {
    const disabledHandler = new DiagnosticsHandler({
      gate: DiagnosticsGate.disabled(), service, verifier, sameOrigin, port: PORT, now: () => NOW,
    })
    const blocked = request('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants`)
    await disabledHandler.handle(blocked.req as never, blocked.res as never)
    expect(blocked.result()).toEqual(expect.objectContaining({ status: 503, body: { error: 'Diagnostics unavailable' } }))
    expect(querySpy).not.toHaveBeenCalled()

    const valid = validGateOptions(dbPath)
    const gated = new DiagnosticsGate(valid.options)
    expect(await gated.verifyStartup()).toEqual({ enabled: true })
    const gatedHandler = new DiagnosticsHandler({ gate: gated, service, verifier: valid.verifier, sameOrigin, port: PORT, now: () => NOW })
    valid.state.throwOn = 'routes'
    const broken = request('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants`)
    await gatedHandler.handle(broken.req as never, broken.res as never)
    expect(broken.result()).toEqual(expect.objectContaining({ status: 503, body: { error: 'Diagnostics unavailable' } }))
    expect(querySpy).not.toHaveBeenCalled()
  })

  it('mounts only when the gate verified at startup and serves requests on the mounted route', async () => {
    const routes: { kind: string; path: string; auth: string; handler: (req: unknown, res: unknown) => Promise<void> }[] = []
    const webServer = { register: (route: typeof routes[number]) => { routes.push(route); return () => {} } }
    const binding = createDiagnosticsBinding({ gate, service, verifier, sameOrigin, now: () => NOW })
    const disposers = binding.mount(webServer as never, PORT)
    expect(disposers).toHaveLength(1)
    expect(routes).toHaveLength(1)
    expect(routes[0]).toMatchObject({ kind: 'prefix', path: DIAGNOSTICS_QUERY_PATH, auth: 'anonymous' })
    const { req, res, result } = request('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants`)
    await routes[0]!.handler(req, res)
    expect(result().status).toBe(200)
    for (const dispose of disposers) dispose()

    // An unverified gate mounts nothing.
    const unverified = new DiagnosticsGate(validGateOptions(dbPath).options)
    const unverifiedRoutes: unknown[] = []
    expect(createDiagnosticsBinding({ gate: unverified, service, verifier, sameOrigin }).mount(
      { register: (route: unknown) => { unverifiedRoutes.push(route); return () => {} } } as never, PORT)).toEqual([])
    expect(unverifiedRoutes).toEqual([])
  })
})

describe('diagnostics credential rejection on every management route', () => {
  it('rejects a diagnostics:read bearer credential at every management route and every mutation route in the table', async () => {
    const keys = managementRouteKeys()
    for (const required of [
      'POST sources/:id/labels', 'POST threads/:key/unsubscribe', 'POST triggers/:id/requeue', 'POST decisions/:id/dismiss',
      'POST tickets/:id/retry', 'POST tickets/:id/stop', 'POST executor/pause', 'PUT settings/:block', 'POST policy-sync/:id',
      'POST setup/check', 'PUT prompts', 'POST prompts/preview',
    ]) expect(keys, required).toContain(required)
    const mutationKeys = keys.filter(key => !key.startsWith('GET '))
    expect(mutationKeys.length).toBeGreaterThanOrEqual(12)

    const routes: { kind: string; path: string; auth?: unknown; handler: (req: unknown, res: unknown) => Promise<void> }[] = []
    const ctx = { webServer: { host: '127.0.0.1', port: PORT, getOrigin: () => `http://127.0.0.1:${PORT}`,
      register: (route: typeof routes[number]) => { routes.push(route); return () => {} } } }
    const runtime = {
      ready: Promise.resolve(),
      store: new Proxy({}, { get: () => { throw new Error('SENTINEL_OPERATION_REACHED') } }),
      diagnostics: disabledDiagnosticsBinding(),
      // The instance token is the service credential behind its prefix; a diagnostics:read credential is a different principal.
      managementToken: { read: () => { throw new Error('SENTINEL_READ_TOKEN') },
        verify: (presented: string | undefined) => presented === `management-token-${MANAGEMENT_TOKEN}` },
    }
    registerHttp(ctx as never, runtime as never)
    const prefix = routes.find(route => route.kind === 'prefix' && route.path === '/orchestrator')!
    expect(prefix).toBeDefined()
    for (const key of keys) {
      const [method, pattern] = key.split(' ') as [string, string]
      const path = `/orchestrator/api/${pattern.replace(/:[A-Za-z]+/g, 'x')}`
      const { req, res, result } = request(method, path, { authorization: `Bearer ${TEST_DIAGNOSTIC_TOKEN}` })
      await prefix.handler(req, res)
      expect(result().status, key).toBe(401)
      expect(result().body, key).toEqual({ error: 'Unauthorized' })
      expect(result().headers, key).toMatchObject({ 'cache-control': 'no-store' })
    }
  })
})
