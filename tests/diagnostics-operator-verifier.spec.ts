/**
 * The #35 M2 consumer adapter: S1's credential verifier over the operator credentials #35 M2 holds, the claim-gated handler
 * that uses it, and the refusal a `diagnostics:read`-only credential gets on every management route. Nothing here enables the
 * Runtime's diagnostics binding: it stays disabled and mounts no route.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { managementRouteAccess, managementRouteKeys, registerHttp, sameOrigin } from '../src/app/http.ts'
import type { HttpHost } from '../src/app/http.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { DiagnosticsGate } from '../src/app/diagnostics/gate.ts'
import { claimRequired, createDiagnosticsBinding, DiagnosticsHandler, disabledDiagnosticsBinding } from '../src/app/diagnostics/handler.ts'
import { DiagnosticsService } from '../src/app/diagnostics/service.ts'
import { DIAGNOSTICS_QUERY_PATH, DIAGNOSTICS_READ_SCOPE } from '../src/app/diagnostics/types.ts'
import { DiagnosticsOperatorCredentialVerifier, type DiagnosticsCredentialVerifier } from '../src/app/diagnostics/verifier.ts'
import { MANAGEMENT_SCOPES, ManagementPrincipals, READ_SCOPES, type ManagementScope } from '../src/app/token.ts'
import { TestSqliteExecutor } from './fixtures/diagnostics.ts'
import { FakeDiagnosticsVerifier, gateFactState, validGateOptions } from './fixtures/diagnostics-gate.ts'
import { tempRoot } from './fixtures/tmp.ts'

/** Canonical 32-byte base64url secrets, the only form #35 M2 issues and adopts. */
const ok = (byte: number) => Buffer.alloc(32, byte).toString('base64url')
/** The instance token this host serves; never a diagnostics credential and refused by the S1 adapter. */
const SERVICE_SECRET = ok(1)
const SERVICE = `management-token-${SERVICE_SECRET}`
const INSTANCE = 'instance-1'
const PORT = 3082
const CLAIM = { 'x-orchestrator-principal': 'operator' }
const CONTEXT = { instanceId: INSTANCE, requiredScope: DIAGNOSTICS_READ_SCOPE } as const
const SENTINEL_CATALOG = { schemaVersion: 1 }

interface Sent { status: number; headers: Record<string, string>; body?: unknown }

function request(method: string, url: string, headers: Record<string, string | undefined> = {}) {
  const sent = Object.fromEntries(Object.entries({ host: `127.0.0.1:${PORT}`, 'x-orchestrator-request': '1', ...headers })
    .filter(([, value]) => value !== undefined))
  let status = 0
  let sentHeaders: Record<string, string> = {}
  const chunks: string[] = []
  const res = Object.assign(new Writable({
    write(chunk: string | Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
      chunks.push(String(chunk)); callback()
    },
  }), { writeHead: (code: number, headers: Record<string, string> = {}) => { status = code; sentHeaders = headers } })
  const result = (): Sent => {
    let body: unknown
    try { body = JSON.parse(chunks.join('')) } catch { body = undefined }
    return { status, headers: sentHeaders, body }
  }
  return { req: { method, url, headers: sent }, res, result }
}

/** The adapter over one instance's #35 M2 credentials, as a verified deployment would hand it over. */
const adapter = (principals: ManagementPrincipals, overrides: Partial<{ scope: string; instanceId: string; isolationVerified: boolean }> = {}) =>
  new DiagnosticsOperatorCredentialVerifier(principals, { scope: DIAGNOSTICS_READ_SCOPE, instanceId: INSTANCE, isolationVerified: true,
    ...overrides })

let dir: string
let dbPath: string
let principals: ManagementPrincipals
let diagnosticsOnly: string
let bootstrap: string

beforeEach(() => {
  dir = tempRoot('diagnostics-verifier-')
  dbPath = join(dir, 'orchestrator.sqlite')
  new Store(dbPath)
  principals = new ManagementPrincipals()
  diagnosticsOnly = principals.issueOperator({ operatorId: 'auditor', scopes: [DIAGNOSTICS_READ_SCOPE] })
  bootstrap = principals.adopt({ operatorId: 'deployer', scopes: [DIAGNOSTICS_READ_SCOPE], credential: `management-bootstrap-${ok(2)}` })
})

afterEach(() => { principals.dispose(); rmSync(dir, { recursive: true, force: true }) })

describe('S1 consumes the #35 M2 operator credential lifecycle', () => {
  it('admits a diagnostics:read-only operator credential, without ever seeing its secret leave #35 M2', () => {
    const verifier = adapter(principals)
    expect(verifier.available()).toBe(true)
    expect(verifier.verify(diagnosticsOnly, CONTEXT)).toEqual({ status: 'authorized', scope: DIAGNOSTICS_READ_SCOPE,
      instanceId: INSTANCE, operatorId: 'auditor', expiresAt: '9999-12-31T23:59:59.999Z', revoked: false })
    // A deployment-provisioned bootstrap credential is the same narrow principal.
    expect(verifier.verify(bootstrap, CONTEXT)).toMatchObject({ status: 'authorized', operatorId: 'deployer' })
  })

  it('has no broad-token fallback: the instance token, its secret and every wider scope set are refused', () => {
    const verifier = adapter(principals)
    for (const presented of [SERVICE, SERVICE_SECRET, diagnosticsOnly.replace('management-operator-', 'management-token-'),
      `management-operator-${ok(3)}`, 'management-operator-short', '']) {
      expect(verifier.verify(presented, CONTEXT), presented.slice(0, 24))
        .toEqual({ status: 'denied', reason: presented === '' ? 'malformed' : 'invalid' })
    }
    // Exactly the narrow scope: a credential that also reads inspection or mutates stays the management API's principal.
    for (const [operatorId, scopes] of [['read-only', [...READ_SCOPES]], ['mutator', [DIAGNOSTICS_READ_SCOPE, 'tickets:write']],
      ['admin', [...MANAGEMENT_SCOPES]], ['inspector', ['inspection:read']]] as [string, ManagementScope[]][]) {
      const credential = principals.issueOperator({ operatorId, scopes })
      expect(verifier.verify(credential, CONTEXT), operatorId).toEqual({ status: 'denied', reason: 'wrong_scope' })
    }
  })

  it('refuses another scope context or another instance instead of narrowing to its own', () => {
    const verifier = adapter(principals)
    expect(verifier.verify(diagnosticsOnly, { instanceId: INSTANCE, requiredScope: 'inspection:read' as never }))
      .toEqual({ status: 'denied', reason: 'wrong_scope' })
    expect(verifier.verify(diagnosticsOnly, { instanceId: 'other-instance', requiredScope: DIAGNOSTICS_READ_SCOPE }))
      .toEqual({ status: 'denied', reason: 'wrong_instance' })
  })

  it('follows #35 M2 through rotation and revocation without a restart, and writes nothing to it', () => {
    const life = new ManagementPrincipals()
    const credential = life.issueOperator({ operatorId: 'auditor', scopes: [DIAGNOSTICS_READ_SCOPE] })
    const held = life.list().find(status => status.operatorId === 'auditor')!.credentialId
    const verifier = adapter(life)
    expect(verifier.verify(credential, CONTEXT)).toMatchObject({ status: 'authorized' })
    const before = life.list()
    // Rotation hands the replacement out provisionally; the caller that records it commits the change in the same flow.
    const rotated = life.rotate(held, { actor: 'issuer', operatorId: 'auditor', credentialId: 'narrow-next',
      scopes: [DIAGNOSTICS_READ_SCOPE] }, Date.now() + 60 * 60 * 1000)
    life.commitRotation(held, 'narrow-next')
    expect(verifier.verify(credential, CONTEXT)).toEqual({ status: 'denied', reason: 'invalid' })
    expect(verifier.verify(rotated.credential, CONTEXT)).toMatchObject({ status: 'authorized', operatorId: 'auditor' })
    life.revoke('narrow-next', { operatorId: 'issuer', credentialId: 'issuer-1' })
    expect(verifier.verify(rotated.credential, CONTEXT)).toEqual({ status: 'denied', reason: 'invalid' })
    // The adapter consumes decisions and makes none: the lifecycle holds only what its own issue calls left in it.
    expect(life.list()).toHaveLength(before.length + 1)
    expect(life.status(held)?.state).toBe('rotated')
    expect(life.status('narrow-next')?.state).toBe('revoked')
    life.dispose()
  })

  it('fails closed when the verifier itself cannot be verified', () => {
    expect(adapter(principals, { scope: 'inspection:read' }).available()).toBe(false)
    expect(adapter(principals, { scope: 'inspection:read' }).verify(diagnosticsOnly, CONTEXT)).toEqual({ status: 'unavailable' })
    expect(adapter(principals, { instanceId: '' }).available()).toBe(false)
    expect(adapter(principals, { isolationVerified: false }).available()).toBe(false)
    expect((adapter(principals, { isolationVerified: undefined }) as unknown as { available(): boolean }).available()).toBe(false)
    // A credential source that throws, or a verifier handed nothing, authorizes nobody.
    const throwing = new DiagnosticsOperatorCredentialVerifier({ operator: () => { throw new Error('SENTINEL_STORE_FAILURE') } },
      { scope: DIAGNOSTICS_READ_SCOPE, instanceId: INSTANCE, isolationVerified: true })
    expect(throwing.verify(diagnosticsOnly, CONTEXT)).toEqual({ status: 'unavailable' })
    expect(new DiagnosticsOperatorCredentialVerifier(undefined as never,
      { scope: DIAGNOSTICS_READ_SCOPE, instanceId: INSTANCE, isolationVerified: true }).available()).toBe(false)
  })
})

describe('the claim-gated S1 handler over the real #35 M2 verifier', () => {
  let service: DiagnosticsService
  let gate: DiagnosticsGate

  beforeEach(async () => {
    // A test-double executor behind the fixtures' valid gate facts; this suite is about who reaches the handler.
    const valid = validGateOptions(dbPath, gateFactState(), new FakeDiagnosticsVerifier())
    gate = new DiagnosticsGate(valid.options)
    expect(await gate.verifyStartup()).toEqual({ enabled: true })
    service = Object.assign(Object.create(DiagnosticsService.prototype) as DiagnosticsService, {
      query: () => Promise.resolve(SENTINEL_CATALOG),
    })
  })

  const handlerFor = (verifier: DiagnosticsCredentialVerifier = adapter(principals), requirePrincipalClaim?: boolean) =>
    new DiagnosticsHandler({ gate, service, verifier, ...(requirePrincipalClaim === undefined ? {} : { requirePrincipalClaim }),
      sameOrigin, port: PORT })

  const query = async (handler: DiagnosticsHandler, headers: Record<string, string | undefined>) => {
    const sent = request('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants`, headers)
    await handler.handle(sent.req as never, sent.res as never)
    return sent.result()
  }

  it('admits a diagnostics:read-only operator credential only with its principal claim, and never the service token', async () => {
    const handler = handlerFor()
    expect(await query(handler, { authorization: `Bearer ${diagnosticsOnly}`, ...CLAIM })).toEqual({ status: 200,
      headers: expect.objectContaining({ 'cache-control': 'no-store' }), body: SENTINEL_CATALOG })
    // The claim is #35 M2's: a credential presented without it is not classified, so it is refused before verification.
    expect(await query(handler, { authorization: `Bearer ${diagnosticsOnly}` })).toMatchObject({ status: 401, body: { error: 'Unauthorized' } })
    expect(await query(handler, { authorization: `Bearer ${diagnosticsOnly}`, 'x-orchestrator-principal': 'service' }))
      .toMatchObject({ status: 401 })
    // A repeated claim header arrives as an array, never as the one plain claim #35 M2 requires.
    const repeated = request('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants`, { authorization: `Bearer ${diagnosticsOnly}` })
    repeated.req.headers['x-orchestrator-principal'] = ['operator', 'operator'] as never
    await handler.handle(repeated.req as never, repeated.res as never)
    expect(repeated.result()).toMatchObject({ status: 401, body: { error: 'Unauthorized' } })
    // No broad-token fallback: the instance token is not a diagnostics credential, with or without the claim.
    expect(await query(handler, { authorization: `Bearer ${SERVICE}`, ...CLAIM })).toMatchObject({ status: 401 })
    expect(await query(handler, { authorization: `Bearer ${SERVICE}` })).toMatchObject({ status: 401 })
    // The claim is the default, whatever a host says: unset, inherited or malformed still requires it.
    for (const option of [undefined, 0 as never, 'yes' as never, null as never]) {
      const defaulted = new DiagnosticsHandler({ gate, service, verifier: adapter(principals), requirePrincipalClaim: option,
        sameOrigin, port: PORT })
      expect(await query(defaulted, { authorization: `Bearer ${diagnosticsOnly}` }), String(option))
        .toMatchObject({ status: 401, body: { error: 'Unauthorized' } })
      expect(await query(defaulted, { authorization: `Bearer ${diagnosticsOnly}`, ...CLAIM })).toMatchObject({ status: 200 })
    }
    expect(claimRequired(undefined)).toBe(true)
    expect(claimRequired(true)).toBe(true)
    expect(claimRequired(false)).toBe(false)
    // Only a host that opts out by exactly `false` reaches the verifier without the claim, and even then every credential the
    // adapter refuses stays refused.
    expect(await query(handlerFor(adapter(principals), false), { authorization: `Bearer ${diagnosticsOnly}` })).toMatchObject({ status: 200 })
    // It grants nothing by itself: the verifier still refuses the instance token and every credential it does not admit.
    const permissive = handlerFor(adapter(principals), false)
    expect(await query(permissive, { authorization: `Bearer ${SERVICE}` })).toMatchObject({ status: 401 })
    expect(await query(permissive, { authorization: `Bearer ${diagnosticsOnly}`, ...CLAIM })).toMatchObject({ status: 200 })
  })

  it('refuses a wider credential, a retired one and an unavailable verifier with generic answers', async () => {
    const handler = handlerFor()
    // A verifier answer carrying another scope is refused by the handler's own scope check, not merely trusted.
    const widerVerifier = new FakeDiagnosticsVerifier({ [diagnosticsOnly]: context => ({ status: 'authorized', scope: 'inspection:read',
      instanceId: context.instanceId, operatorId: 'auditor', expiresAt: '2030-01-01T00:00:00.000Z', revoked: false }) as never })
    expect(await query(handlerFor(widerVerifier), { authorization: `Bearer ${diagnosticsOnly}`, ...CLAIM }))
      .toMatchObject({ status: 403, body: { error: 'Forbidden' } })
    expect(await query(handler, { authorization: `Bearer ${bootstrap}`, ...CLAIM })).toMatchObject({ status: 200 })
    const held = principals.list().find(status => status.operatorId === 'auditor')!.credentialId
    principals.revoke(held, { operatorId: 'nobody', credentialId: 'nobody' })
    expect(await query(handler, { authorization: `Bearer ${diagnosticsOnly}`, ...CLAIM })).toMatchObject({ status: 401 })
    // A verifier that cannot answer fails closed as unavailable, never as authorized.
    expect(await query(handlerFor(adapter(principals, { isolationVerified: false })), { authorization: `Bearer ${bootstrap}`, ...CLAIM }))
      .toMatchObject({ status: 503, body: { error: 'Diagnostics authentication unavailable' } })
  })

  it('mounts the claim-gated handler only once the gate verified, and the runtime binding stays disabled', async () => {
    const routes: { kind: string; path: string; handler: (req: unknown, res: unknown) => Promise<void> }[] = []
    const webServer = { register: (route: typeof routes[number]) => { routes.push(route); return () => {} } }
    // The binding requires the claim by default: omitting the option mounts a handler that refuses a credential without it.
    const binding = createDiagnosticsBinding({ gate, service, verifier: adapter(principals), sameOrigin })
    expect(binding.mount(webServer as never, PORT)).toHaveLength(1)
    expect(routes[0]).toMatchObject({ kind: 'prefix', path: DIAGNOSTICS_QUERY_PATH, auth: 'anonymous' })
    const withoutClaim = request('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants`, { authorization: `Bearer ${diagnosticsOnly}` })
    await routes[0]!.handler(withoutClaim.req, withoutClaim.res)
    expect(withoutClaim.result()).toMatchObject({ status: 401 })
    const withClaim = request('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants`, { authorization: `Bearer ${diagnosticsOnly}`, ...CLAIM })
    await routes[0]!.handler(withClaim.req, withClaim.res)
    expect(withClaim.result()).toMatchObject({ status: 200, body: SENTINEL_CATALOG })
    // Only an explicit `false` mounts a binding that lets the credential through unclaimed, and it is never the default.
    const relaxed: typeof routes = []
    createDiagnosticsBinding({ gate, service, verifier: adapter(principals), requirePrincipalClaim: false, sameOrigin })
      .mount({ register: (route: typeof routes[number]) => { relaxed.push(route); return () => {} } } as never, PORT)
    const unclaimed = request('GET', `${DIAGNOSTICS_QUERY_PATH}/ticket_invariants`, { authorization: `Bearer ${diagnosticsOnly}` })
    await relaxed[0]!.handler(unclaimed.req, unclaimed.res)
    expect(unclaimed.result()).toMatchObject({ status: 200 })
    // The Runtime's own binding mounts nothing, so no route exists while diagnostics are disabled.
    expect(disabledDiagnosticsBinding().mount(webServer as never, PORT)).toEqual([])
    // An unverified gate mounts nothing at all, whatever it is handed.
    const unverified = new DiagnosticsGate(validGateOptions(dbPath).options)
    expect(createDiagnosticsBinding({ gate: unverified, service, verifier: adapter(principals), sameOrigin }).mount(webServer as never, PORT))
      .toEqual([])
  })
})

describe('a diagnostics:read-only credential on the management API', () => {
  const TOKEN_SECRET = ok(4)
  const TOKEN = `management-token-${TOKEN_SECRET}`

  function mountManagement(audit: unknown[]) {
    // The real Store and HealthBoard: a route that ran would answer from them, and the point is that none does.
    const routes: { kind: string; path: string; handler: (req: unknown, res: unknown) => Promise<void> }[] = []
    const ctx = { webServer: { host: '127.0.0.1', port: PORT, getOrigin: () => `http://127.0.0.1:${PORT}`,
      register: (route: typeof routes[number]) => { routes.push(route); return () => {} } } }
    const base: Record<string, unknown> = { ready: Promise.resolve(), principals,
      managementToken: { read: () => TOKEN_SECRET, verify: (presented: string | undefined) => presented === TOKEN },
      diagnostics: disabledDiagnosticsBinding(), store: new Store(dbPath), health: new HealthBoard(),
      sources: { instances: () => [], environments: () => [], declarations: () => [] },
      machine: { stateDir: dir }, configured: () => false, masterId: 'master',
      audit: { record: (...args: unknown[]) => audit.push(args), durable: () => true, list: () => [] } }
    registerHttp(ctx as never, new Proxy(base, {
      get: (target, property) => property in target ? Reflect.get(target, property) : undefined,
    }) as unknown as HttpHost)
    return routes.find(route => route.kind === 'prefix' && route.path === '/orchestrator')!
  }

  it('is refused on every route and every mutation, and no mutation ever runs for it', async () => {
    const audit: unknown[] = []
    const prefix = mountManagement(audit)
    const keys = managementRouteKeys()
    expect(keys.filter(key => !key.startsWith('GET ')).length).toBeGreaterThanOrEqual(12)
    for (const key of keys) {
      const [method, pattern] = key.split(' ') as [string, string]
      const refused = request(method, `/orchestrator/api/${pattern.replace(/:[A-Za-z]+/g, 'x')}`, {
        authorization: `Bearer ${diagnosticsOnly}`, ...CLAIM })
      await prefix.handler(refused.req, refused.res)
      // A read answers the one generic refusal the management API gives any credential short of its scope, and names nothing
      // of the route. A mutation is refused for want of an operator credential rather than for the narrow scope it holds; a
      // POST that is a read by the scope table (a prompt preview) is a read here and answers the generic refusal.
      const mutation = managementRouteAccess()[key]!.operator
      if (mutation) {
        expect(refused.result(), key).toMatchObject({ status: 403, body: { error: 'Operator credential required', code: 'operatorRequired' } })
      } else expect(refused.result(), key).toMatchObject({ status: 401, body: { error: 'Unauthorized' } })
      expect(refused.result().headers, key).toMatchObject({ 'cache-control': 'no-store' })
    }
    // #35 M2 still knows the credential as an operator, so the trail names it as the actor of each refused mutation and the
    // scopes the path needs rather than the ones it holds. Every one of those records is a refusal: none is applied.
    const records = audit.map(entry => (entry as [unknown, { result?: string }])[1])
    expect(records.length).toBeGreaterThan(0)
    expect(records.every(record => record.result === 'refused')).toBe(true)
    // Without the claim it is not a principal either, as every operator credential is without it.
    const plain = request('GET', '/orchestrator/api/state', { authorization: `Bearer ${diagnosticsOnly}` })
    await prefix.handler(plain.req, plain.res)
    expect(plain.result().status).toBe(401)
    // The service token keeps reading with its own credential: the adapter narrows credentials, not the management API.
    const service = request('GET', '/orchestrator/api/state', { authorization: `Bearer ${TOKEN}` })
    await prefix.handler(service.req, service.res)
    expect(service.result().status).not.toBe(401)
  })
})
