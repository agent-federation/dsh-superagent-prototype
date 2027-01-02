import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { managementRouteAccess, managementRouteKeys, registerHttp } from '../src/app/http.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { Store } from '../src/app/store.ts'
import { CapabilityDenials } from '../src/app/capability-denials.ts'
import { DEFAULT_OPERATOR_TTL_MS, MANAGEMENT_SCOPES, ManagementPrincipals, ManagementToken, READ_SCOPES, type ManagementScope }
  from '../src/app/token.ts'
import { ManagementAudit, OperatorLifecycle } from '../src/app/audit.ts'
import { SettingsSchema } from '../src/policy.ts'
import { approvalDigest } from '../src/app/mutation-guard.ts'
import { SetupError } from '../src/setup.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
type MountedRoute = { kind: string; path: string; auth?: unknown; handler: Handler }
const TEST_TOKEN = Buffer.alloc(32, 7).toString('base64url')
/** The service credential the launcher, the panel and the export consumer present: the prefixed token file text. */
const SERVICE = `management-token-${TEST_TOKEN}`
/** The header by which a caller presents itself as a named operator rather than by the credential alone. */
const OPERATOR = { 'x-orchestrator-principal': 'operator' }
/**
 * The answer to an admitted principal that may not mutate: the read-only service principal, or an operator without the
 * route's mutation scope. It tells a caller holding a valid credential that the operation needs an operator credential.
 */
const OPERATOR_REQUIRED = { error: 'Operator credential required', code: 'operatorRequired' }
/**
 * A function whose every property is another such function, so calling it or reading any path already returns the same stub:
 * a call therefore chain-returns the stub, and a value read from it can be called, indexed or iterated further.
 */
function callable(value?: unknown): never {
  void value
  return new Proxy(function stub() {}, { get: () => callable(), apply: () => callable(), construct: () => callable() }) as never
}
/** A record of stubs: known keys keep their stub, every other key answers another stub. */
function readable(stubs: Record<string, unknown>): never {
  return new Proxy(stubs, { get: (target, property) => property in target ? Reflect.get(target, property) as never : callable() }) as never
}
/**
 * The route dependencies a Proxy cannot stand in for, because they validate the objects they receive (Prompts keeps its
 * Store in a registry, Sources registers kinds), plus the Store read paths every route needs.
 */
function defaults(): Partial<Record<keyof HttpHost, unknown>> {
  // Read paths every view starts from, so each route answers without a database.
  const read = { decisions: () => ({ items: [], more: false }), exportEntries: () => [], decisionsOfKinds: () => [],
    triggerStats: () => ({}), flow: () => ({ accepted: 0, stopped: 0, ignored: 0, unavailable: 0, replied: 0 }),
    droppedSince: () => 0, failingReplies: () => [], list: () => [] }
  return {
    // A view that reads an unstubbed store path gets another callable, so every route answers without a database.
    store: readable({ settings: () => SettingsSchema.parse({}), blockRevision: () => 0, baseRevision: () => 0,
      get: () => undefined, set: () => {}, atomic: (work: () => unknown) => work(), read: readable(read),
      tickets: { get: () => undefined, open: () => [], list: () => [], count: () => 0 },
      threads: { list: () => [], get: () => undefined }, triggers: { get: () => undefined } }),
    sources: { instances: () => [], environments: () => [], declarations: () => [] },
    // A save route's record belongs to the request guard, which asks the settings service who owns it and hands it the sink.
    settings: { save: async () => ({ saved: true, revision: 1, restarting: false }), pause: async (paused: boolean) => ({ paused }),
      sync: async () => ({ allowed: [] }), refreshLabels: async () => ({}), view: () => ({}), recordsItself: () => true },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    // Session notice delivery is awaited by the unsubscribe route; a resolved delivery keeps it dispatchable.
    sessions: { delivery: () => Promise.resolve('injected'), status: () => ({}), notify: () => {} },
    health: {}, executor: { activeCount: () => 0 }, versions: {},
    // Setup is unresolved, so routes that need the deployment report the missing setup rather than dereference it.
    configured: () => false, setupProblem: undefined, feishuProblem: undefined,
    machine: { stateDir: '/srv/dsh-superagent', promptMaxChars: { get: () => 100_000 },
      admissionContextMaxPages: { get: () => 1 }, admissionContextTimeoutMs: { get: () => 1000 } },
  }
}
/**
 * A host whose token file verifies the test service credential. Two operator principals are held besides: one with every
 * scope, one read-only. Dependencies the caller does not override come from `defaults`, so every route answers.
 */
function host(extra: Partial<Record<keyof HttpHost, unknown>> = {}) {
  const principals = new ManagementPrincipals()
  // A lifecycle with an in-memory audit: the routes that issue, rotate and revoke record what they did.
  const audit = new ManagementAudit(undefined, id => principals.digestOf(id))
  const lifecycle = new OperatorLifecycle(principals, audit, principals.digests)
  const operator = principals.issueOperator({ operatorId: 'zaebee', scopes: MANAGEMENT_SCOPES })
  const readOnly = principals.issueOperator({ operatorId: 'auditor', scopes: READ_SCOPES })
  const fakeToken = { read: () => TEST_TOKEN, verify: (presented: string | undefined) => presented === SERVICE }
  // Any call answers another anyCall, so chained reads such as `store.tickets.get(id)` resolve without throwing.
  const runtime = new Proxy({ ...defaults(), ready: Promise.resolve(), managementToken: fakeToken, principals, lifecycle, audit, ...extra },
    { get: (target, property) => property in target ? Reflect.get(target, property) : callable() })
  return { runtime: runtime as unknown as Partial<Record<keyof HttpHost, unknown>>, principals, operator, readOnly, audit }
}
/** Mount management HTTP routes on a fake web server and return a request helper that records status, headers and written chunks. */
function mount(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1', panelOrigin = () => `http://${host}:3082`) {
  const routes: MountedRoute[] = []
  const ctx = { webServer: { host, port: 3082, getOrigin: panelOrigin,
    register: (route: MountedRoute) => { routes.push(route); return () => {} } } }
  // The service credential is the token file's text behind the prefix the management API authenticates.
  const fakeToken = { read: () => TEST_TOKEN, verify: (presented: string | undefined) => presented === SERVICE }
  registerHttp(ctx as never, { ready: Promise.resolve(), managementToken: fakeToken, ...runtime } as unknown as HttpHost)
  const call = async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    const url = path.startsWith('/') ? path : `/orchestrator/api/${path}`
    const pathname = url.split('?')[0]!
    const route = routes.find(item => item.kind === 'exact' && item.path === pathname)
      ?? routes.filter(item => item.kind === 'prefix' && (pathname === item.path || pathname.startsWith(`${item.path}/`)))
        .sort((left, right) => right.path.length - left.path.length)[0]
    if (!route) throw new Error(`No registered route matches ${url}`)
    let status = 0, sentHeaders: Record<string, string> = {}
    const chunks: string[] = []
    const chunksIn = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1',
      authorization: `Bearer ${SERVICE}`, ...headers }).filter(([, value]) => value !== undefined))
    const req = { method, url, headers: sent, async *[Symbol.asyncIterator]() { yield* chunksIn } }
    const res = Object.assign(new Writable({
      write(chunk: string | Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
        chunks.push(String(chunk)); callback()
      },
    }), {
      writeHead: (code: number, headers: Record<string, string> = {}) => { status = code; sentHeaders = headers },
    })
    await route.handler(req, res)
    return { status, headers: sentHeaders, chunks, text: chunks.join('') }
  }
  return Object.assign(call, { routes })
}
/**
 * The answer to a credential that presents the instance token while claiming to be an operator. The token always means the
 * service principal, which has no other identity to claim, so the claim makes the credential unusable and it is refused like
 * an unknown one instead of being admitted as the service principal.
 */
const MISCLAIMED = { error: 'Unauthorized' }
/** Return a request helper that also parses the JSON response body for ordinary routes. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1', panelOrigin?: () => string) {
  const send = mount(runtime, host, panelOrigin)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    const { status, text } = await send(method, path, body, headers)
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const { runtime, operator } = host({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0,
      // The executor sends these values, which the instance already holds: a parameter change inside authority needs no reason.
      settings: () => SettingsSchema.parse({ executor: { directory: '', prepare: '', blockedCommands: [] } }) },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    }, recordsItself: () => true },
  })
  // Every mutation below is presented by an operator holding settings, tickets and executor scopes.
  const call = serve(runtime)
  const mutate = (method: string, path: string, body?: unknown) => call(method, path, body, { authorization: `Bearer ${operator}`, ...OPERATOR })
  expect(await mutate('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await mutate('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  // A Source's block is connector configuration: an enabled Source needs the approval reason before the setup check runs.
  expect(await mutate('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { code: 'approvalRequired' } })
  expect(await mutate('PUT', 'settings/source:github', { value: 'refused', revision: 0, approval: 'keep the connector as it is' }))
    .toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await mutate('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await mutate('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await mutate('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  // The four saves that reached the settings service: the stale, invalid and broken executor saves and the approved Source one.
  expect(saves).toHaveLength(4)
  expect(await mutate('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await mutate('POST', 'tickets/t9/continue')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  // An unknown route is refused like any failed credential, before the route table would answer it.
  expect(await call('GET', 'nothing/here')).toEqual({ status: 401, body: { error: 'Unauthorized' } })
  expect(await mutate('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const { runtime, operator } = host({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  const call = serve(runtime)
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`, undefined,
    { authorization: `Bearer ${operator}`, ...OPERATOR })).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('reports the panel origin lazily in GET settings, not at route registration', async () => {
  let calls = 0
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}), blockRevision: () => 0 },
    sources: { instances: () => [], environments: () => [], declarations: () => [] },
    health: {}, machine: { stateDir: '/srv/dsh-superagent' }, configured: () => false,
  }, '127.0.0.1', () => { calls++; return 'http://127.0.0.1:4000' })
  expect(calls).toBe(0)
  expect(await call('GET', 'settings')).toMatchObject({ status: 200, body: { panelUrl: 'http://127.0.0.1:4000' } })
  expect(calls).toBe(1)
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const calls: string[] = []
  const { runtime, operator } = host({ sessions: { delivery: async () => 'injected' },
    engine: { unsubscribe: (key: string) => { calls.push(key); return true } } })
  const call = serve(runtime)
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined,
    { authorization: `Bearer ${operator}`, ...OPERATOR, ...headers })
  // Every request below carries an operator credential that could mutate, so these rejections prove the origin checks stay defense in depth.
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  // A rejected request never reaches the management operation behind the route.
  expect(calls).toEqual([])
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  expect(calls).toEqual(['github:1'])
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})

it('refuses every management request without an admitted principal before dispatch, with the same 401 body', async () => {
  const calls: string[] = []
  const { runtime, operator } = host({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: () => { calls.push('read'); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { calls.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  const send = mount(runtime)
  const missing = await send('GET', 'decisions', undefined, { authorization: undefined })
  expect(missing.status).toBe(401)
  expect(missing.headers).toMatchObject({ 'cache-control': 'no-store' })
  expect(JSON.parse(missing.text)).toEqual({ error: 'Unauthorized' })
  const wrong = await send('GET', 'decisions', undefined, { authorization: `Bearer ${Buffer.alloc(32, 8).toString('base64url')}` })
  expect(wrong.status).toBe(401)
  expect(wrong.text).toBe(missing.text)
  // Reads, mutations and unknown routes all fail identically before route lookup, and never invoke the operation.
  for (const [method, path] of [['GET', 'decisions'], ['POST', 'threads/github%3A1/unsubscribe'], ['GET', 'unknown/path']] as const) {
    for (const headers of [{ authorization: undefined }, { authorization: 'Bearer wrong' }, { authorization: 'Bearer wrong', ...OPERATOR }]) {
      const refused = await send(method, path, undefined, headers)
      expect(refused.status).toBe(401)
      expect(refused.text).toBe(missing.text)
    }
  }
  expect(calls).toEqual([])
  const read = await send('GET', 'decisions')
  expect(read).toMatchObject({ status: 200 })
  expect(read.text).not.toContain(TEST_TOKEN)
  // A mutation needs an operator: the service principal's own credential is refused with the same body, and an operator
  // that mutates is admitted.
  // A mutation needs an operator: the service principal's own credential is admitted but refused for want of authority,
  // which is not the generic credential failure the requests above receive.
  const service = await send('POST', 'threads/github%3A1/unsubscribe')
  expect(service.status).toBe(403)
  expect(JSON.parse(service.text)).toEqual(OPERATOR_REQUIRED)
  expect(await send('POST', 'threads/github%3A1/unsubscribe', undefined,
    { authorization: `Bearer ${operator}`, ...OPERATOR })).toMatchObject({ status: 200 })
  expect(calls).toEqual(['read', 'github:1'])
  // The auth scheme is case-insensitive; only the presented credential must match.
  for (const scheme of ['bearer', 'BEARER']) {
    expect(await send('GET', 'decisions', undefined, { authorization: `${scheme} ${SERVICE}` })).toMatchObject({ status: 200 })
  }
})

it('delivers the capability token only through the Peer-authenticated bootstrap route with no-store', async () => {
  const send = mount({})
  expect(send.routes.find(route => route.path === '/orchestrator/capability')).toMatchObject({ kind: 'exact', auth: 'required' })
  expect(send.routes.find(route => route.path === '/orchestrator')).toMatchObject({ kind: 'prefix', auth: 'anonymous' })
  const capability = await send('GET', '/orchestrator/capability', undefined, { authorization: undefined })
  expect(capability.status).toBe(200)
  expect(capability.headers).toMatchObject({ 'cache-control': 'no-store' })
  expect(JSON.parse(capability.text)).toEqual({ token: TEST_TOKEN })
  const wrongMethod = await send('POST', '/orchestrator/capability')
  expect(wrongMethod.status).toBe(405)
  expect(wrongMethod.headers).toMatchObject({ allow: 'GET', 'cache-control': 'no-store' })
  // The anonymous management prefix never serves the token on a non-API path.
  expect(await send('GET', '/orchestrator/other')).toMatchObject({ status: 404, text: '' })
})

it('creates the management token atomically with mode 0600, never overwrites it, and rejects malformed or insecure files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-token-'))
  try {
    const token = new ManagementToken(directory)
    token.initialize()
    const file = join(directory, 'management-token')
    const stats = statSync(file)
    expect(stats.mode & 0o777).toBe(0o600)
    expect(stats.uid).toBe(process.getuid!())
    const value = readFileSync(file, 'utf8')
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(value, 'base64url')).toHaveLength(32)
    // Only the prefixed service credential verifies: the bare text is the secret but not a credential a caller may present.
    expect(token.verify(`management-token-${value}`)).toBe(true)
    expect(token.verify(value)).toBe(false)
    expect(token.verify(`management-operator-${value}`)).toBe(false)
    expect(token.verify(`management-token-${value.slice(0, -1)}${value.endsWith('A') ? 'B' : 'A'}`)).toBe(false)
    expect(token.verify(undefined)).toBe(false)
    // An ordinary startup validates and keeps the existing token.
    const again = new ManagementToken(directory)
    again.initialize()
    expect(readFileSync(file, 'utf8')).toBe(value)
    // Delete-and-restart rotation: a recreated file is read again and the old token is refused.
    rmSync(file)
    const rotated = Buffer.alloc(32, 9).toString('base64url')
    writeFileSync(file, rotated, { mode: 0o600 })
    chmodSync(file, 0o600)
    expect(again.read()).toBe(rotated)
    expect(again.verify(`management-token-${rotated}`)).toBe(true)
    expect(again.verify(`management-token-${value}`)).toBe(false)
    // A malformed token file is a startup failure.
    writeFileSync(file, 'not-a-token', { mode: 0o600 })
    chmodSync(file, 0o600)
    expect(() => new ManagementToken(directory).initialize()).toThrow(/malformed/i)
    // A 43-character value that is not canonical base64url of 32 bytes is malformed too.
    writeFileSync(file, `${'A'.repeat(42)}B`, { mode: 0o600 })
    chmodSync(file, 0o600)
    expect(() => new ManagementToken(directory).initialize()).toThrow(/malformed/i)
    // Group- or world-readable token files are refused.
    writeFileSync(file, value, { mode: 0o600 })
    chmodSync(file, 0o644)
    expect(() => new ManagementToken(directory).initialize()).toThrow(/insecure permissions/i)
    // A token file owned by another user is refused.
    chmodSync(file, 0o600)
    const uid = vi.spyOn(process, 'getuid').mockReturnValue(process.getuid!() + 1)
    try { expect(() => new ManagementToken(directory).initialize()).toThrow(/not owned by this user/i) }
    finally { uid.mockRestore() }
    // A pre-existing state directory with group/other permission bits fails closed rather than being trusted implicitly.
    for (const mode of [0o755, 0o770]) {
      chmodSync(directory, mode)
      expect(() => new ManagementToken(directory).initialize()).toThrow(/State directory .* has insecure permissions/i)
      chmodSync(directory, 0o700)
    }
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('fails closed when the token file becomes malformed or insecurely permissioned while the server runs', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-token-runtime-'))
  try {
    const token = new ManagementToken(directory)
    token.initialize()
    const file = join(directory, 'management-token')
    const value = readFileSync(file, 'utf8')
    const principals = new ManagementPrincipals()
    const operator = principals.issueOperator({ operatorId: 'zaebee', scopes: ['inspection:read'] })
    // A host whose token file is the real one under test, with the default stubs for every other dependency.
    const send = mount({
      ...host({ managementToken: token, principals }).runtime,
      store: { settings: () => SettingsSchema.parse({}), read: { decisions: () => ({ items: [], more: false }) } },
      links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    })
    const authorization = `Bearer management-token-${value}`
    expect((await send('GET', 'decisions', undefined, { authorization })).status).toBe(200)
    // Reads with the operator credential succeed while the token file is sound.
    const operatorRead = { authorization: `Bearer ${operator}`, ...OPERATOR }
    expect((await send('GET', 'decisions', undefined, operatorRead)).status).toBe(200)
    chmodSync(file, 0o644)
    const insecure = await send('GET', 'decisions', undefined, { authorization })
    expect(insecure.status).toBe(500)
    // Unusable token state refuses an operator credential too: no admission while the service credential cannot be checked.
    expect((await send('GET', 'decisions', undefined, operatorRead)).status).toBe(500)
    expect(insecure.headers).toMatchObject({ 'cache-control': 'no-store' })
    expect(JSON.parse(insecure.text)).toEqual({ error: 'Management authentication unavailable' })
    chmodSync(file, 0o600)
    writeFileSync(file, 'short', { mode: 0o600 })
    const malformed = await send('GET', 'decisions', undefined, { authorization })
    expect(malformed.status).toBe(500)
    expect(JSON.parse(malformed.text)).toEqual({ error: 'Management authentication unavailable' })
    expect(malformed.text).not.toContain(value)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const { runtime, operator } = host({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  // Prompt and settings writes are operator mutations: the operator holds every mutation scope.
  const call = serve(runtime)
  const mutate = (method: string, path: string, body?: unknown) => call(method, path, body, { authorization: `Bearer ${operator}`, ...OPERATOR })
  expect(await mutate('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await mutate('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

it('streams the decision log as JSON Lines within the requested inclusive date range', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-export-'))
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  try {
    const alice = { source: 'github', id: 'alice' }
    const trigger = (id: string, at: string, text: string) => ({ id, source: 'github', threads: [{ source: 'github', id: `acme/widgets#${id}` }],
      actor: alice, human: true, at, text, url: `https://github.com/acme/widgets/issues/${id}`, meta: {} })
    store.triggers.save(trigger('old', '2026-08-01T00:00:00.000Z', 'old request'))
    store.triggers.saveDisposition('old', { filtered: { code: 'not_a_member' }, fanout: [], at: '2026-08-01T00:00:01.000Z' })
    store.triggers.save(trigger('mid', '2026-09-10T00:00:00.000Z', 'fix the header'))
    store.triggers.saveDisposition('mid', { decisionId: 'd-mid', evalId: 'e-mid', fanout: ['t1'], at: '2026-09-10T00:00:01.000Z',
      regret: { at: '2026-09-11T00:00:00.000Z', ticketId: 't1', repository: 'acme/widgets', pr: 10, sha: 'a'.repeat(40),
        url: `https://github.com/acme/widgets/commit/${'a'.repeat(40)}`, message: 'Revert "fix the header" (#10)' } })
    store.decisions.save({ id: 'd-mid', evalId: 'e-mid', threadKey: 'github:acme/widgets#mid', triggerIds: ['mid'], policyVersion: 'p1',
      at: '2026-09-10T00:01:00.000Z', kind: 'accept', reason: [{ code: 'said', values: { text: 'please' } }], strength: 'explicit',
      ticketId: 't1', mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'mention' }, actor: alice,
        scope: 'Fix the header' } })
    store.triggers.save(trigger('new', '2026-10-20T00:00:00.000Z', 'later request'))
    store.decisions.save({ id: 'd-new', evalId: 'e-new', threadKey: 'github:acme/widgets#new', triggerIds: ['new'], policyVersion: 'p2',
      at: '2026-10-20T00:01:00.000Z', kind: 'ignore', reason: [{ code: 'noRuleMatched' }], strength: 'inferred' })
    const send = mount({ store })
    const range = await send('GET', 'decisions/export?since=2026-09-01T00:00:00.000Z&until=2026-10-01T00:00:00.000Z')
    expect(range.status).toBe(200)
    expect(range.headers).toMatchObject({ 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' })
    expect(range.chunks).toHaveLength(2)
    expect(range.chunks.every(chunk => chunk.endsWith('\n'))).toBe(true)
    expect(range.text.endsWith('\n')).toBe(true)
    expect(range.text).not.toContain('old request')
    expect(range.text).not.toContain('later request')
    expect(range.text.trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)).toEqual([
      expect.objectContaining({ schemaVersion: 2, type: 'disposition', at: '2026-09-10T00:00:01.000Z', triggerId: 'mid', actor: alice, outcome: 'accept',
        strength: 'explicit', policyVersion: 'p1', decisionId: 'd-mid', fanout: ['t1'],
        regret: expect.objectContaining({ ticketId: 't1', pr: 10, sha: 'a'.repeat(40) }),
        trigger: expect.objectContaining({ id: 'mid', text: 'fix the header', url: 'https://github.com/acme/widgets/issues/mid' }) }),
      expect.objectContaining({ schemaVersion: 2, type: 'decision', id: 'd-mid', at: '2026-09-10T00:01:00.000Z', outcome: 'accept', strength: 'explicit',
        policyVersion: 'p1', actor: alice, triggerIds: ['mid'], triggers: [expect.objectContaining({ id: 'mid', text: 'fix the header' })],
        ticketId: 't1' }),
    ])
    // Bounds are inclusive, and an empty range yields an empty stream.
    const edge = await send('GET', 'decisions/export?since=2026-09-10T00:01:00.000Z&until=2026-09-10T00:01:00.000Z')
    expect(edge.status).toBe(200)
    expect(edge.text.trimEnd().split('\n').map(line => (JSON.parse(line) as { id?: string }).id)).toEqual(['d-mid'])
    expect((await send('GET', 'decisions/export?since=2027-01-01T00:00:00Z')).text).toBe('')
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

it('requires the panel origin for the decision log export and rejects an invalid date bound', async () => {
  let reads = 0
  const send = mount({ store: { read: { exportEntries: () => { reads++; return [] } } } })
  const denied = await send('GET', 'decisions/export', undefined, { 'x-orchestrator-request': undefined })
  expect(denied.status).toBe(403)
  expect(JSON.parse(denied.text)).toEqual({ error: 'Same-origin management request required' })
  expect(reads).toBe(0)
  const bad = await send('GET', 'decisions/export?since=not-a-date')
  expect(bad.status).toBe(400)
  expect(JSON.parse(bad.text)).toEqual({ error: 'since must be an ISO 8601 timestamp' })
  expect(reads).toBe(0)
})

it('exports the per-admission-rule regret aggregate as JSON under the same management boundary', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-superagent-aggregate-'))
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  try {
    store.saveSettings(SettingsSchema.parse({ policy: { rules: [
      { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Fix copy' },
      { id: 'visual', name: 'Visual fixes', enabled: true, instruction: 'Fix visuals' },
    ] } }))
    const at = '2026-09-10T00:00:00.000Z'
    const add = (id: string, rules: string[], regret = false) => {
      store.tickets.save({ id, title: id, decisionId: `d-${id}`, channels: [], assignments: [], inputs: [], undelivered: [],
        createdAt: at, updatedAt: at, origin: { triggerId: `t-${id}`, triggerIds: [`t-${id}`] },
        mandate: { strength: 'explicit', policyVersion: 'v', basis: { via: 'admission', cell: 'unlistedAddressed', rules },
          actor: { source: 'github', id: 'alice' }, scope: '' } })
      store.triggers.saveDisposition(`t-${id}`, { fanout: [id], at, ...regret ? { regret: { at, ticketId: id,
        repository: 'acme/widgets', pr: 3, sha: 'b'.repeat(40), message: 'Reverts #3' } } : {} })
    }
    add('t1', ['copy'], true)
    add('t2', ['copy', 'visual'])
    const call = serve({ store })
    new CapabilityDenials(store).record('t1', 'read', 'outsideTicket', '2026-09-10T00:00:05.000Z')
    expect(await call('GET', 'decisions/aggregate')).toEqual({ status: 200, body: { schemaVersion: 2, rules: [
      { ruleId: 'copy', ruleName: 'Copy fixes', accepted: 2, regrets: 1 },
      { ruleId: 'visual', ruleName: 'Visual fixes', accepted: 1, regrets: 0 },
    ], capabilityDenied: { total: 1, tools: [{ tool: 'read', count: 1 }], tickets: [
      expect.objectContaining({ ticketId: 't1', total: 1, tools: [expect.objectContaining({ tool: 'read', count: 1 })] }),
    ] } } })
    const denied = await mount({ store })('GET', 'decisions/aggregate', undefined, { 'x-orchestrator-request': undefined })
    expect(denied.status).toBe(403)
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

/** Replace each route's path parameters with a fixed segment, leaving query strings off, to request the route itself. */
function routeRequest(key: string): [string, string] {
  const [method, pattern] = key.split(' ') as [string, string]
  return [method, pattern.replace(/:[A-Za-z]+/g, 'x')]
}

it('classifies every management route by principal kind and scope', async () => {
  const keys = managementRouteKeys()
  const access = managementRouteAccess()
  // Every route declares its access, and every declaration names a route.
  expect(Object.keys(access).sort()).toEqual([...keys].sort())
  // Reads need inspection only; every mutation is an operator-only write under a declared mutation scope. `POST
  // prompts/preview` is a read that composes a candidate prompt and persists nothing.
  const READ_POST = ['POST prompts/preview']
  for (const key of keys) {
    const entry = access[key]!
    if (key.startsWith('GET ') || READ_POST.includes(key)) expect(entry, key).toEqual({ scope: 'inspection:read', operator: false })
    else expect(entry, key).toMatchObject({ operator: true, scope: expect.stringMatching(/:write$/) })
    expect(MANAGEMENT_SCOPES, key).toContain(entry.scope)
  }
  // Each mutation scope names a resource, and the two read scopes stay distinguishable so a diagnostics-only credential
  // cannot inspect the panel's state.
  expect(new Set(Object.values(access).map(entry => entry.scope)).size).toBeGreaterThanOrEqual(10)
  expect(READ_SCOPES).toEqual(['inspection:read', 'diagnostics:read'])
})

it('admits both principal kinds on every read route and only an operator on every mutation route', async () => {
  const { runtime, principals, operator, readOnly } = host()
  const send = mount(runtime)
  // Operator credentials are presented with the operator claim; any other claim arrives as an operator header value.
  // A claim of `undefined` omits the header, so the credential is presented without the operator claim.
  // The operator claim is presented unless a case passes `null`, which sends the credential without it, as the panel and the
  // launcher present the service token.
  const as = (credential: string, claim: string | null = 'operator') => ({ authorization: `Bearer ${credential}`,
    ...claim === null ? {} : { 'x-orchestrator-principal': claim } })
  const refused = (text: string) => JSON.parse(text) as Record<string, unknown>
  // Credentials that are already unusable (expired at issue instant, revoked after issue) and one that cannot lapse during
  // the run: all three must answer like an absent credential.
  const lapsed = principals.issueOperator({ operatorId: 'lapsed', scopes: MANAGEMENT_SCOPES, expiresAt: Date.now() })
  const revoked = principals.issueOperator({ operatorId: 'exited', scopes: MANAGEMENT_SCOPES })
  // A credential is revoked by the id it was issued under, so the test names it from the grant it holds.
  principals.revoke(principals.operator(revoked)!.credentialId!, { operatorId: 'zaebee', credentialId: 'operator-auditor' })
  const expiring = principals.issueOperator({ operatorId: 'temp', scopes: MANAGEMENT_SCOPES, expiresAt: Date.now() + 86_400_000 })
  const body = { value: {}, revision: 0, paused: false, config: {}, baseRevision: 0, operatorId: '' }
  for (const key of managementRouteKeys()) {
    const [method, path] = routeRequest(key)
    const entry = managementRouteAccess()[key]!
    // Positive: the service principal reads, an operator holding the route's scope may call every route.
    if (entry.scope === 'inspection:read') {
      expect((await send(method, path)).status, key).not.toBe(401)
    }
    // 401 never follows an admitted principal, so any other answer is one of the route's own outcomes. The status is kept
    // for the read-only operator below, whose answer a granted route must match exactly.
    const admitted = (await send(method, path, body, as(operator))).status
    expect(admitted, key).not.toBe(401)
    // The service principal may read with its own credential and must never mutate, claim or not.
    if (entry.operator) {
      // Presented plainly, the service credential is admitted and refused for want of an operator; presented with the
      // operator claim, it is no usable credential at all.
      const serviceMutation = await send(method, path, body, as(SERVICE, null))
      expect(serviceMutation.status, key).toBe(403)
      expect(refused(serviceMutation.text), key).toEqual(OPERATOR_REQUIRED)
      const serviceClaim = await send(method, path, body, as(SERVICE))
      expect(serviceClaim.status, key).toBe(401)
      expect(refused(serviceClaim.text), key).toEqual(MISCLAIMED)
    }
    // Negative: an operator without the route's scope fails closed with the same generic body as an absent credential.
    // A scope name contains a colon, which an operator name may not, so the name is derived from the prefix only.
    const narrow = principals.issueOperator({ operatorId: `narrow-${entry.scope.split(':')[0]}`, scopes: [entry.scope === 'inspection:read'
      ? 'diagnostics:read' : 'inspection:read'] })
    const unequipped = await send(method, path, body, as(narrow))
    expect(unequipped.status, key).toBe(entry.operator ? 403 : 401)
    expect(refused(unequipped.text), key).toEqual(entry.operator ? OPERATOR_REQUIRED : { error: 'Unauthorized' })
    // Negative: a bare credential without the operator claim is not admitted even though it is a valid operator credential.
    expect((await send(method, path, body, as(operator, 'service'))).status, key).toBe(401)
    // Negative: missing, malformed, unknown, expired and revoked credentials all answer the same generic 401.
    for (const headers of [{ authorization: undefined }, { authorization: 'Bearer' }, { authorization: 'Bearer not-a-credential' },
      { authorization: `Bearer management-operator-${'A'.repeat(43)}`, ...OPERATOR }, as(lapsed, null), as(revoked),
      { authorization: `Bearer management-token-${'B'.repeat(43)}` }, { authorization: `Bearer ${TEST_TOKEN}` }]) {
      const denied = await send(method, path, body, { ...headers, authorization: headers.authorization })
      expect(denied.status, `${key} ${JSON.stringify(headers)}`).toBe(401)
      expect(refused(denied.text), key).toEqual({ error: 'Unauthorized' })
    }
    // The read-only operator keeps its reads and loses every mutation.
    const readOnlyAnswer = await send(method, path, body, as(readOnly))
    expect(readOnlyAnswer.status, key).toBe(entry.scope === 'inspection:read' ? admitted : 403)
    // A live credential that expires only much later is admitted exactly where the unexpiring one is.
    expect((await send(method, path, body, as(expiring))).status, key).toBe(admitted)
  }
})

it('refuses alternate methods and unknown routes with the authentication answer, before route dispatch', async () => {
  const { runtime, operator } = host({ engine: { unsubscribe: vi.fn(() => true) } })
  const send = mount(runtime)
  const asOperator = { authorization: `Bearer ${operator}`, ...OPERATOR }
  // A valid operator credential does not turn a wrong method into an operation: the route table has no such route.
  for (const [method, path] of [['DELETE', 'tickets/x/stop'], ['GET', 'tickets/x/stop'], ['POST', 'tickets'], ['PUT', 'threads/x'],
    ['PATCH', 'state'], ['HEAD', 'decisions'], ['GET', 'unknown/path'], ['POST', 'unknown/path']] as const) {
    const answer = await send(method, path, undefined, asOperator)
    expect(answer.status, `${method} ${path}`).toBe(401)
    expect(JSON.parse(answer.text), `${method} ${path}`).toEqual({ error: 'Unauthorized' })
  }
  // Route handlers never run for a refused request.
  expect((await send('POST', 'threads/github%3A1/unsubscribe', undefined, asOperator)).status).toBe(200)
})

it('continues a paused ticket through its own route, and answers with the state it resumed and the bound it spent', async () => {
  const waiting = { id: 't1', title: 'Fix', ended: undefined, inputs: [],
    assignments: [{ id: 'a1', state: 'running', createdAt: '2026-09-23T00:00:00Z', report: { state: 'waiting', summary: 'paused', at: '2026-09-23T00:01:00Z' } }] }
  const continueTicket = vi.fn()
  const { runtime, operator, readOnly } = host({ engine: { continueTicket },
    store: readable({ settings: () => SettingsSchema.parse({}), tickets: { get: (id: string) => id === 't1' ? waiting : undefined,
      open: () => [waiting], list: () => [waiting], count: () => 1 } }) })
  const call = serve(runtime)
  const asOperator = { authorization: `Bearer ${operator}`, ...OPERATOR }
  // A Ticket whose latest report is `waiting` is admitted: the route answers what it resumed and how many continues are left.
  expect(await call('POST', 'tickets/t1/continue', undefined, asOperator)).toEqual({ status: 200,
    body: { continued: true, state: 'waiting', spent: 1, bound: 2 } })
  expect(continueTicket).toHaveBeenCalledWith('t1')
  // The service principal may not continue anything, and neither may an operator without `tickets:write`.
  expect(await call('POST', 'tickets/t1/continue')).toMatchObject({ status: 403, body: OPERATOR_REQUIRED })
  expect(await call('POST', 'tickets/t1/continue', undefined, { authorization: `Bearer ${readOnly}`, ...OPERATOR })).toMatchObject({ status: 403 })
  expect(continueTicket).toHaveBeenCalledTimes(1)
})

it('reads with a service credential but refuses every service mutation, whatever the request claims', async () => {
  const pause = vi.fn(async (paused: boolean) => ({ paused }))
  const retry = vi.fn()
  const { runtime } = host({ settings: { ...((host().runtime as { settings?: object }).settings ?? {}), pause }, engine: { retryTicket: retry } })
  const send = mount(runtime)
  expect((await send('GET', 'state')).status).toBe(200)
  // The service principal is refused every mutation, unclaimed or claimed: it can read, never write.
  expect(await send('POST', 'executor/pause', { paused: true })).toMatchObject({ status: 403, text: JSON.stringify(OPERATOR_REQUIRED) })
  expect(await send('POST', 'tickets/t1/retry')).toMatchObject({ status: 403, text: JSON.stringify(OPERATOR_REQUIRED) })
  // A caller that presents the instance token while claiming to be an operator is refused as an unusable credential: the
  // token never acquires an operator's identity, whatever it claims.
  for (const claim of [{ 'x-orchestrator-principal': 'operator' }, { 'x-orchestrator-principal': 'service' }]) {
    expect(await send('POST', 'executor/pause', { paused: true }, claim)).toMatchObject({ status: 401, text: JSON.stringify(MISCLAIMED) })
    expect(await send('POST', 'tickets/t1/retry', undefined, claim)).toMatchObject({ status: 401 })
  }
  expect(pause).not.toHaveBeenCalled()
  expect(retry).not.toHaveBeenCalled()
})

it('admits an expiry only while it is in the future and stops admitting a revoked operator credential', () => {
  // One clock for the whole test: issuing on the real clock while evaluating on a captured one makes the lifetime
  // depend on how long the test takes, and a loaded CI runner then reads a credential as already expired.
  let now = Date.now()
  const principals = new ManagementPrincipals(() => now)
  const credential = principals.issueOperator({ operatorId: 'zaebee', scopes: ['inspection:read', 'tickets:write'], expiresAt: now + 60_000 })
  expect(credential).toMatch(/^management-operator-[A-Za-z0-9_-]{43}$/)
  expect(principals.operator(credential, now)).toEqual({ operatorId: 'zaebee', credentialId: expect.stringMatching(/^issued-/),
    scopes: ['inspection:read', 'tickets:write'] })
  // The credential is unusable at and after its expiry, and revocation takes effect on the next lookup.
  expect(principals.operator(credential, now + 60_000)).toBeUndefined()
  const lasting = principals.issueOperator({ operatorId: 'auditor', scopes: ['inspection:read'] })
  // A deployment-issued credential without an expiry lives for the default bounded lifetime, never indefinitely.
  expect(principals.operator(lasting, now + 60_000)).toEqual({ operatorId: 'auditor', credentialId: expect.stringMatching(/^issued-/),
    scopes: ['inspection:read'] })
  expect(principals.operator(lasting, now + DEFAULT_OPERATOR_TTL_MS + 1)).toBeUndefined()
  // Revocation names the credential by its issued id, never by its secret.
  const lastingId = principals.operator(lasting)?.credentialId
  expect(lastingId).toMatch(/^issued-/)
  expect(principals.revoke(lastingId!, { operatorId: 'zaebee', credentialId: 'operator-auditor' })).toMatchObject({ state: 'revoked' })
  expect(principals.operator(lasting, now)).toBeUndefined()
  // Revoking a credential that is already gone changes nothing and is refused rather than recorded a second time.
  expect(() => principals.revoke(lastingId!, { operatorId: 'zaebee', credentialId: 'operator-auditor' })).toThrow(/not active/)
  // Issuance refuses an unusable grant instead of producing a credential that could never be used.
  expect(() => principals.issueOperator({ operatorId: 'zaebee', scopes: [] })).toThrow(/at least one scope/)
  expect(() => principals.issueOperator({ operatorId: 'zaebee', scopes: ['tickets:read'] as never })).toThrow(/Unknown management scope/)
  expect(() => principals.issueOperator({ operatorId: 'zaebee', scopes: ['inspection:read', 'inspection:read'] })).toThrow(/repeat/)
  expect(() => principals.issueOperator({ operatorId: '', scopes: ['inspection:read'] })).toThrow(/operator name/)
  expect(() => principals.issueOperator({ operatorId: 'zaebee', scopes: ['inspection:read'], expiresAt: Number.NaN })).toThrow(/finite timestamp/)
  // An expiry in the past issues a credential that is unusable at once, never a usable one.
  expect(principals.operator(principals.issueOperator({ operatorId: 'zaebee', scopes: ['inspection:read'], expiresAt: now - 1 }), now))
    .toBeUndefined()
  // Credentials are distinct, the operator store never admits a service credential or a foreign one, and it holds no
  // token state of its own: nothing is written next to the service token (custody stays K-3.b).
  expect(principals.issueOperator({ operatorId: 'zaebee', scopes: ['inspection:read'] }))
    .not.toBe(principals.issueOperator({ operatorId: 'zaebee', scopes: ['inspection:read'] }))
  expect(principals.operator(`management-token-${'C'.repeat(43)}`, now)).toBeUndefined()
  expect(principals.size).toBeGreaterThan(0)
})

it('lets an authorized operator mutation succeed while the same mutation with the service credential is denied', async () => {
  // End to end through the real route handler: the same request, first as the service principal, then as an operator that
  // holds exactly the scope the route declares.
  const paused = vi.fn(async (value: boolean) => ({ paused: value }))
  const { runtime, principals, operator } = host({ settings: { pause: paused } })
  const send = mount(runtime)
  const body = { paused: true }
  const asService = await send('POST', 'executor/pause', body, { authorization: `Bearer ${SERVICE}` })
  expect(asService.status).toBe(403)
  expect(JSON.parse(asService.text)).toEqual(OPERATOR_REQUIRED)
  expect(paused).not.toHaveBeenCalled()
  // An operator without the route's scope is refused the same way: authority, not credential, is what is missing.
  const unequipped = principals.issueOperator({ operatorId: 'auditor', scopes: ['inspection:read'] })
  const narrow = await send('POST', 'executor/pause', body, { authorization: `Bearer ${unequipped}`, ...OPERATOR })
  expect(narrow.status).toBe(403)
  expect(paused).not.toHaveBeenCalled()
  // The operator holding `executor:write` performs the same mutation, and the state changes.
  const authorized = await send('POST', 'executor/pause', body, { authorization: `Bearer ${operator}`, ...OPERATOR })
  expect(authorized.status).toBe(200)
  expect(JSON.parse(authorized.text)).toEqual({ paused: true })
  // The mock takes the request's own record sink besides: the record belongs to that request, not to the service.
  expect(paused).toHaveBeenCalledWith(true, 'panel', expect.any(Function))
  // A read with the service credential still works, and a mutation with a revoked operator credential is refused.
  expect((await send('GET', 'state')).status).toBe(200)
  principals.revoke(principals.operator(operator)!.credentialId!, { operatorId: 'zaebee', credentialId: 'operator-issuer' })
  expect((await send('POST', 'executor/pause', body, { authorization: `Bearer ${operator}`, ...OPERATOR })).status).toBe(401)
})

it('records two concurrent settings saves each under its own request\'s principal, scope and approval', async () => {
  // The settings service hands each save's digests to the request that made it: two saves in flight at once never take each
  // other's record, actor, reason or target.
  const saves: { block: string; origin: string; approval?: string }[] = []
  const save = async (block: string, _value: unknown, _revision: number, origin: string,
    record?: (block: string, origin: string, digests: { previousDigest: string; newDigest: string }) => void) => {
    const approval = origin.startsWith('approval:') ? origin.slice('approval:'.length) : undefined
    saves.push({ block, origin, approval })
    // Each save waits for the other to start, so both requests are in flight when their records are written.
    await new Promise(resolve => setTimeout(resolve, 5))
    record?.(block, origin, { previousDigest: 'a'.repeat(64), newDigest: 'b'.repeat(64) })
    return { saved: true, revision: 1, restarting: false }
  }
  const { runtime, principals, audit, operator } = host({ settings: { save, recordsItself: () => false },
    sources: { instances: () => [{ id: 'github' }] },
    store: { settings: () => SettingsSchema.parse({}), blockRevision: () => 0, tickets: { get: () => undefined } } })
  const send = mount(runtime)
  // Two operators, each with the levels a Source's block needs, saving at the same moment.
  const scopes = [...READ_SCOPES, 'settings:write', 'sources:write'] as const
  const alice = principals.issueOperator({ operatorId: 'alice', scopes: [...scopes] })
  const bob = principals.issueOperator({ operatorId: 'bob', scopes: [...scopes] })
  const [first, second] = await Promise.all([
    send('PUT', 'settings/source:github', { value: { enabled: false, config: {} }, revision: 0, approval: 'alice disabled github' },
      { authorization: `Bearer ${alice}`, ...OPERATOR }),
    send('PUT', 'settings/source:github', { value: { enabled: true, config: {} }, revision: 0, approval: 'bob enabled github' },
      { authorization: `Bearer ${bob}`, ...OPERATOR }),
  ])
  expect([first.status, second.status]).toEqual([200, 200])
  const records = audit.list({ after: 0, limit: 100 }).filter(entry => entry.result === 'applied' && entry.action === 'mutation')
  expect(records).toHaveLength(2)
  // Each record names its own operator, and keeps the digest of the reason that request gave, not the other request's.
  const byActor = new Map(records.map(entry => [entry.actor, entry]))
  expect([...byActor.keys()].sort()).toEqual(['alice', 'bob'])
  const digest = (reason: string) => approvalDigest(reason)
  expect(byActor.get('alice')!.authorization).toMatchObject({ principal: 'operator', approval: digest('alice disabled github') })
  expect(byActor.get('bob')!.authorization).toMatchObject({ principal: 'operator', approval: digest('bob enabled github') })
  // The target names the block, never the reason: the trail keeps only the reason's digest, and a reader of `GET audit` — the
  // service principal included — must not learn what was said.
  expect(byActor.get('alice')!.target).toEqual({ kind: 'source', id: 'source:github' })
  expect(byActor.get('bob')!.target).toEqual({ kind: 'source', id: 'source:github' })
  for (const reason of ['alice disabled github', 'bob enabled github']) expect(JSON.stringify(records)).not.toContain(reason)
  // The service principal's own view is unchanged: one record per change, never one shared between the two.
  expect(records.filter(entry => entry.authorization?.approval === digest('alice disabled github'))).toHaveLength(1)
})

it('answers a policy sync that cites no approval with 400, and records an approved one once', async () => {
  const synced: { id: string; approval?: boolean }[] = []
  const sync = async (id: string, record?: (block: string, origin: string, digests: { previousDigest: string; newDigest: string }) => void) => {
    synced.push({ id, approval: record !== undefined })
    record?.('policy', 'approval:zaebee asked to sync', { previousDigest: 'c'.repeat(64), newDigest: 'd'.repeat(64) })
    return { allowed: [] }
  }
  const { runtime, audit, operator } = host({ settings: { sync, recordsItself: () => false } })
  const send = mount(runtime)
  const asOperator = { authorization: `Bearer ${operator}`, ...OPERATOR }
  // A sync replaces the senders the Policy admits: without the reason the route refuses it and nothing runs.
  expect(await send('POST', 'policy-sync/feishu', { approval: '' }, asOperator))
    .toMatchObject({ status: 400, text: expect.stringContaining('"approvalRequired"') as unknown as string })
  expect(synced).toEqual([])
  // With the reason it runs, and its change leaves one record that keeps the reason's digest.
  expect((await send('POST', 'policy-sync/feishu', { approval: 'zaebee asked to sync' }, asOperator)).status).toBe(200)
  expect(synced).toEqual([{ id: 'feishu', approval: true }])
  const records = audit.list({ after: 0, limit: 100 }).filter(entry => entry.result === 'applied' && entry.action === 'mutation')
  expect(records).toHaveLength(1)
  expect(records[0]!.authorization).toMatchObject({ principal: 'operator', approval: approvalDigest('zaebee asked to sync') })
  // The record's target is the block, and the reason's text never reaches the trail, which a service principal can read.
  expect(records[0]!.target).toEqual({ kind: 'settings', id: 'policy' })
  expect(JSON.stringify(records)).not.toContain('zaebee asked to sync')
})

it('lets the read-only service credential preview a prompt while only an operator may save one', async () => {
  // Preview composes the prompt of a candidate config and persists nothing, so it is an inspection route.
  const preview = vi.fn(() => ({ orchestrator: 'o', worker: 'w', parts: {}, skills: {}, scope: 's' }))
  const saved: unknown[] = []
  const { runtime, operator } = host({ prompts: { preview, save: (...args: unknown[]) => { saved.push(args); return { revision: 2 } } } })
  const send = mount(runtime)
  const config = { sections: {}, skills: {} }
  const asService = await send('POST', 'prompts/preview', config)
  expect(asService.status).toBe(200)
  expect(preview).toHaveBeenCalledTimes(1)
  const asOperator = await send('POST', 'prompts/preview', config, { authorization: `Bearer ${operator}`, ...OPERATOR })
  expect(asOperator.status).toBe(200)
  expect(preview).toHaveBeenCalledTimes(2)
  // Saving is still an operator mutation: the service credential is refused and the save never runs.
  const refused = await send('PUT', 'prompts', { config, baseRevision: 0 })
  expect(refused.status).toBe(403)
  expect(JSON.parse(refused.text)).toEqual(OPERATOR_REQUIRED)
  expect(saved).toEqual([])
  expect((await send('PUT', 'prompts', { config, baseRevision: 0 }, { authorization: `Bearer ${operator}`, ...OPERATOR })).status)
    .toBe(200)
  expect(saved).toHaveLength(1)
})

it('issues, rotates and revokes an operator credential over the API without a restart, refusing the service principal', async () => {
  const { runtime, principals, operator } = host({ store: { settings: () => SettingsSchema.parse({}),
    read: { decisions: () => ({ items: [], more: false }) } } })
  const paths: string[] = []
  const served = serve(runtime)
  // Every request is remembered by its path alone, so a test can assert that no secret ever travels in one.
  const send = async (method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}) => {
    paths.push(path)
    return await served(method, path, body, headers)
  }
  const asOperator = { authorization: `Bearer ${operator}`, ...OPERATOR }
  // The service principal cannot reach the lifecycle at all: it is refused every mutation of it, including issuance.
  for (const [method, path, body] of [['POST', 'operator/credentials', { operator_id: 'zaebee', credential_id: 'c', scopes: ['inspection:read'] }],
    ['POST', 'operator/credentials/x/rotate', { operator_id: 'zaebee', credential_id: 'n', scopes: ['inspection:read'] }],
    ['POST', 'operator/credentials/x/revoke', undefined]] as const) {
    expect(await send(method, path, body), `${method} ${path}`).toEqual({ status: 403, body: OPERATOR_REQUIRED })
  }
  // An operator without `credentials:write` is refused the same way.
  const narrow = principals.issueOperator({ operatorId: 'narrow', scopes: ['inspection:read'] })
  expect(await send('POST', 'operator/credentials', { operator_id: 'zaebee', credential_id: 'c', scopes: ['inspection:read'] },
    { authorization: `Bearer ${narrow}`, ...OPERATOR })).toEqual({ status: 403, body: OPERATOR_REQUIRED })
  // A name the trail cannot canonicalize is refused for the request alone — by the request shape or by the audit, whichever sees
  // it first — and nothing is numbered or written, so the trail the instance keeps has no gap where a refused credential would
  // have been.
  const loneSurrogate = `surrogate-${String.fromCharCode(0xd800)}`
  expect(await send('POST', 'operator/credentials',
    { operator_id: 'zaebee', credential_id: loneSurrogate, scopes: ['inspection:read'] }, asOperator)).toMatchObject({ status: 400 })
  // A name past the identifier bound is refused by the request shape, before the lifecycle is reached.
  expect(await send('POST', 'operator/credentials',
    { operator_id: 'zaebee', credential_id: 'c'.repeat(257), scopes: ['inspection:read'] }, asOperator)).toMatchObject({ status: 400 })
  // The issued credential works on the next request, carrying exactly the scopes it was issued with.
  const issued = await send('POST', 'operator/credentials', { operator_id: 'zaebee', credential_id: 'c1', scopes: ['inspection:read'], ttl_ms: 60_000 },
    asOperator)
  expect(issued.status).toBe(200)
  const credential = issued.body.credential as string
  expect(credential).toMatch(/^management-operator-[A-Za-z0-9_-]{43}$/)
  expect(issued.body).toMatchObject({ status: { credentialId: 'c1', operatorId: 'zaebee', scopes: ['inspection:read'], state: 'active' }, audit: expect.any(Number) })
  expect(await send('GET', 'decisions', undefined, { authorization: `Bearer ${credential}`, ...OPERATOR })).toMatchObject({ status: 200 })
  // It holds no mutation scope, so a mutation is refused for authority, not for the credential.
  expect(await send('POST', 'executor/pause', { paused: true }, { authorization: `Bearer ${credential}`, ...OPERATOR }))
    .toEqual({ status: 403, body: OPERATOR_REQUIRED })
  // Rotation names the credential by its secret: the old one is refused on its next request and the new one is admitted at once.
  // Rotation and revocation name the credential by its id, so the secret never appears in a URL.
  const rotated = await send('POST', 'operator/credentials/c1/rotate',
    { operator_id: 'zaebee', credential_id: 'c2', scopes: ['inspection:read'] }, asOperator)
  expect(rotated.status).toBe(200)
  expect(rotated.body).toMatchObject({ previous: { credentialId: 'c1', state: 'rotated' }, status: { credentialId: 'c2', supersedes: 'c1' } })
  expect(await send('GET', 'decisions', undefined, { authorization: `Bearer ${credential}`, ...OPERATOR })).toMatchObject({ status: 401 })
  expect(await send('GET', 'decisions', undefined, { authorization: `Bearer ${rotated.body.credential as string}`, ...OPERATOR })).toMatchObject({ status: 200 })
  // A rotated credential is gone, so its secret no longer rotates; revocation may name any credential by the secret it leaked.
  expect(await send('POST', 'operator/credentials/c1/rotate',
    { operator_id: 'zaebee', credential_id: 'c3', scopes: ['inspection:read'] }, asOperator)).toMatchObject({ status: 400 })
  const revoked = await send('POST', 'operator/credentials/c2/revoke', undefined, asOperator)
  expect(revoked).toMatchObject({ status: 200, body: { status: { credentialId: 'c2', state: 'revoked' } } })
  expect(await send('GET', 'decisions', undefined, { authorization: `Bearer ${rotated.body.credential as string}`, ...OPERATOR }))
    .toMatchObject({ status: 401 })
  // The lifecycle names credentials by id, so no request URL carried a secret at any step.
  expect(paths.every(path => !path.includes(credential) && !path.includes(rotated.body.credential as string))).toBe(true)
  // The listing reports state only: no secret and no digest is ever served.
  const listed = await send('GET', 'operator/credentials')
  expect(listed.status).toBe(200)
  expect((listed.body.credentials as Record<string, unknown>[]).map(entry => [entry.credentialId, entry.state])).toEqual(
    expect.arrayContaining([['c1', 'rotated'], ['c2', 'revoked']]))
  expect(JSON.stringify(listed.body)).not.toContain(credential)
  expect(JSON.stringify(listed.body)).not.toContain(rotated.body.credential as string)
})

it('records an attributable audit record for every operator mutation and for the lifecycle it changed', async () => {
  const paused: boolean[] = []
  const { runtime, audit, operator } = host({ settings: { pause: async (value: boolean) => { paused.push(value); return { paused: value } } } })
  const send = serve(runtime)
  const asOperator = { authorization: `Bearer ${operator}`, ...OPERATOR }
  await send('POST', 'operator/credentials', { operator_id: 'zaebee', credential_id: 'c1', scopes: ['inspection:read'] }, asOperator)
  expect(await send('GET', 'decisions')).toMatchObject({ status: 200 })
  // The lifecycle owns the audit of its own routes: an issuance leaves its intent and its applied record, and no generic
  // mutation record repeats them with a less concrete target.
  expect(audit.list().map(record => [record.action, record.result])).toEqual([
    ['credential.issue', 'applied'], ['credential.issue', 'intent']])
  await send('POST', 'executor/pause', { paused: true }, asOperator)
  await send('POST', 'executor/pause', 'not json', asOperator)
  // A mutation refused for authority is recorded as a refusal: same shape, same actor, `refused`.
  await send('POST', 'executor/pause', { paused: true })
  expect(paused).toEqual([true])
  const records = audit.list()
  // Newest first: the refused service attempt, then the operator's refused and applied pauses, and the issuance's own records.
  expect(records.map(record => [record.action, record.actor, record.result])).toEqual([
    ['mutation', 'service', 'refused'], ['mutation', 'zaebee', 'refused'], ['mutation', 'zaebee', 'applied'],
    ['credential.issue', 'zaebee', 'applied'], ['credential.issue', 'zaebee', 'intent']])
  expect(records[0]!.target).toEqual({ kind: 'route', id: 'POST executor/pause' })
  expect(records[0]!.scope).toBe('executor:write')
  expect(records[1]!.error).toBe('The request body is not JSON')
  // This host mounts no attribution store, so its mutations record the route target; attribution.spec covers concrete targets.
  expect(records[2]!.target).toEqual({ kind: 'route', id: 'POST executor/pause' })
  // Every record names the credential the caller presented, by id and digest, and never the credential itself.
  for (const record of records) expect(record.via.credential).toMatch(/^[0-9a-f]{64}$/)
  // The audit route reads newest first and pages by sequence number.
  const page = await send('GET', 'audit?limit=2')
  expect(page).toMatchObject({ status: 200 })
  expect((page.body.records as Record<string, unknown>[]).map(record => record.seq)).toEqual([records[0]!.seq, records[1]!.seq])
  expect(page.body.next).toBe(records[1]!.seq)
  expect((await send('GET', `audit?after=${records[1]!.seq}`)).body).toMatchObject({ records: [expect.objectContaining({ seq: records[0]!.seq })] })
})

it('fails closed when a credential expires, is rotated or is revoked, on the very next request', async () => {
  const { runtime, operator } = host({ store: { settings: () => SettingsSchema.parse({}), read: { decisions: () => ({ items: [], more: false }) } } })
  const send = serve(runtime)
  // The credential is issued under its default lifetime, then the instance's clock moves past the expiry it reports: the
  // next request is refused, without the test waiting on a real clock.
  const issued = await send('POST', 'operator/credentials', { operator_id: 'zaebee', credential_id: 't1', scopes: ['inspection:read'] },
    { authorization: `Bearer ${operator}`, ...OPERATOR })
  expect(issued.status).toBe(200)
  const principals = (runtime as { principals: ManagementPrincipals }).principals
  const expiresAt = (issued.body.status as { expiresAt: number }).expiresAt
  const reader = { authorization: `Bearer ${issued.body.credential as string}`, ...OPERATOR }
  expect(await send('GET', 'decisions', undefined, reader)).toMatchObject({ status: 200 })
  expect(principals.operator(issued.body.credential as string, expiresAt)).toBeUndefined()
  expect(principals.operator(issued.body.credential as string, expiresAt - 1)).toBeDefined()
  // The expiry instant is the first refused moment, and the route answers the same generic 401 as an absent credential.
  const past = vi.spyOn(principals, 'operator').mockImplementation((credential: string) => undefined)
  expect(await send('GET', 'decisions', undefined, reader)).toEqual({ status: 401, body: { error: 'Unauthorized' } })
  past.mockRestore()
})

/**
 * Ordinary delegation is bound to the issuer's identity and to its own authority: a credential is issued only under the
 * issuing operator's own id and only with scopes that operator holds, so lifecycle administration is neither impersonation nor
 * a path to a wider credential.
 */
it('refuses an issuance for another operator id or for a scope the issuer does not hold', async () => {
  const { runtime, principals, operator } = host()
  const send = serve(runtime)
  const asOperator = { authorization: `Bearer ${operator}`, ...OPERATOR }
  // The full administrator issues for itself, and the credential carries exactly the scopes it holds.
  const self = await send('POST', 'operator/credentials', { operator_id: 'zaebee', credential_id: 'lead-1', scopes: ['tickets:write'] }, asOperator)
  expect(self.status).toBe(200)
  // Issuing under another operator's name is refused: the record of what that operator did cannot be forged this way.
  const impostor = await send('POST', 'operator/credentials', { operator_id: 'admin', credential_id: 'admin-1', scopes: ['tickets:write'] }, asOperator)
  expect(impostor).toMatchObject({ status: 403 })
  expect(String(impostor.body.error)).toMatch(/issuer's own operator id/)
  expect(principals.status('admin-1')).toBeUndefined()
  // Rotation is held to the same two rules: the administrator rotates its own credential, and a narrow administrator may not
  // rotate into a scope it does not hold.
  expect(await send('POST', 'operator/credentials/lead-1/rotate',
    { operator_id: 'zaebee', credential_id: 'lead-2', scopes: ['tickets:write', 'credentials:write'] }, asOperator)).toMatchObject({ status: 200 })
  // The narrow administrator is that rotation's replacement: it holds ticket and credential authority only.
  const asNarrow = { authorization: `Bearer ${(await send('POST', 'operator/credentials/lead-2/rotate',
    { operator_id: 'zaebee', credential_id: 'lead-3', scopes: ['tickets:write', 'credentials:write'] }, asOperator)).body.credential as string}`, ...OPERATOR }
  const beyond = await send('POST', 'operator/credentials/lead-3/rotate',
    { operator_id: 'zaebee', credential_id: 'w2', scopes: ['tickets:write', 'settings:write'] }, asNarrow)
  expect(beyond).toMatchObject({ status: 403 })
  expect(String(beyond.body.error)).toMatch(/only scopes it holds.*settings:write/)
})

/** A lifecycle request the lifecycle never saw — an unparsable body — is still attributable to the operator that sent it. */
it('records a lifecycle request refused before the lifecycle ran', async () => {
  const { runtime, audit, operator } = host()
  const send = serve(runtime)
  const refused = await send('POST', 'operator/credentials', 'not json', { authorization: `Bearer ${operator}`, ...OPERATOR })
  expect(refused).toMatchObject({ status: 400 })
  // No lifecycle record exists for a body it never parsed, so the route records the refusal itself: once, naming the target.
  expect(audit.list()).toHaveLength(1)
  expect(audit.list()[0]).toMatchObject({ action: 'mutation', actor: 'zaebee', result: 'refused',
    target: { kind: 'route', id: 'POST operator/credentials' } })
  expect(audit.list()[0]!.error).toMatch(/not JSON/)
  // Shorthand bodies are refused the same way, with the shape problem named.
  expect((await send('POST', 'operator/credentials', { credential_id: 'x' }, { authorization: `Bearer ${operator}`, ...OPERATOR })).status).toBe(400)
  expect(audit.list()[1]).toMatchObject({ action: 'mutation', result: 'refused' })
})

/**
 * A mutation whose state change committed and whose follow-up delivery then failed is applied with an error, not refused: the
 * trail must not say a change did not happen when it did, and the caller must not retry it as though nothing had changed.
 */
it('records a mutation whose delivery failed after it committed as applied with errors', async () => {
  const unsubscribed: string[] = []
  const { runtime, audit, operator } = host({ engine: { unsubscribe: (key: string) => { unsubscribed.push(key); return true } },
    sessions: { delivery: async () => { throw new Error('main session unreachable') } } })
  const send = serve(runtime)
  const answer = await send('POST', 'threads/github%3A1/unsubscribe', undefined, { authorization: `Bearer ${operator}`, ...OPERATOR })
  // The subscription was dropped, so the answer reports the change and the delivery error rather than a refusal.
  expect(unsubscribed).toEqual(['github:1'])
  expect(answer).toMatchObject({ status: 200, body: { removed: true, applied: true, deliveryError: 'main session unreachable' } })
  expect(audit.list()[0]).toMatchObject({ action: 'mutation', result: 'appliedWithErrors', error: 'main session unreachable',
    target: { kind: 'route', id: 'POST threads/github:1/unsubscribe' } })
  // It is recorded through the durable path like any applied mutation: a trail that cannot store it yields the degraded marker
  // beside the committed change, never an applied-with-errors answer that reads as recorded.
  const blocked = host({ engine: { unsubscribe: () => true }, sessions: { delivery: async () => { throw new Error('main session unreachable') } },
    audit: { record: () => ({}) as never, durable: () => { throw new Error('the trail is unwritable') }, list: () => [] } as never })
  const unstored = await serve(blocked.runtime)('POST', 'threads/github%3A1/unsubscribe', undefined,
    { authorization: `Bearer ${blocked.operator}`, ...OPERATOR })
  expect(unstored).toMatchObject({ status: 200, body: { removed: true, applied: true, audit: 'degraded' } })
})

/** The lifecycle owns its routes' audit: one refusal record for a refused issuance, and no generic mutation record beside it. */
it('records exactly one refusal record for an issuance the lifecycle refuses', async () => {
  const { runtime, audit, operator } = host()
  const send = serve(runtime)
  // A lifetime of nothing is refused before anything is issued, and the lifecycle records that refusal itself.
  const refused = await send('POST', 'operator/credentials', { operator_id: 'zaebee', credential_id: 'x', scopes: ['inspection:read'], ttl_ms: 0 },
    { authorization: `Bearer ${operator}`, ...OPERATOR })
  expect(refused).toMatchObject({ status: 400 })
  expect(audit.list().map(record => [record.action, record.result])).toEqual([['credential.issue.refused', 'refused']])
})

/**
 * An applied mutation is recorded durably before its answer; when that record cannot be written, the state change still
 * stands and the answer says so with an explicit degraded marker instead of presenting it as fully attributable.
 */
it('answers an applied mutation with a degraded audit marker when its record cannot be stored', async () => {
  const paused: boolean[] = []
  const { runtime, operator } = host({ settings: { pause: async (value: boolean) => { paused.push(value); return { paused: value } } } })
  // The host's audit accepts the record in memory but cannot store it.
  runtime.audit = { record: (actor: never, entry: never) => ({ actor, entry }) as never, list: () => [],
    durable: () => { throw new Error('the trail is unwritable') } } as never
  const send = serve(runtime)
  const answer = await send('POST', 'executor/pause', { paused: true }, { authorization: `Bearer ${operator}`, ...OPERATOR })
  // The pause happened, and the answer reports that while marking the record as not stored.
  expect(paused).toEqual([true])
  expect(answer).toMatchObject({ status: 200, body: { paused: true, audit: 'degraded' } })
})
