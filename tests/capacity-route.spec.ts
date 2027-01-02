/**
 * `GET /orchestrator/api/capacity`, the read-only per-instance fleet capacity route (`docs/023-fleet-capacity.md`,
 * section 2): the payload schema, the slot arithmetic and its clamp, pause and setup blockers, the `unknown` budget, the
 * ordinary inspection scope every caller needs, and the absence of any secret, host path, prompt or host metric.
 */
import { expect, it, vi } from 'vitest'
import { managementRouteAccess, managementRouteKeys, registerHttp } from '../src/app/http.ts'
import type { HttpHost } from '../src/app/http.ts'
import { availableSlots, capacityView, instanceId, INSTANCE_CAPACITY_SCHEMA, type CapacityHost } from '../src/app/views/capacity.ts'
import { SettingsSchema } from '../src/policy.ts'
import { ManagementPrincipals } from '../src/app/token.ts'
import type { Health } from '../src/sources/host.ts'
import { testDeployment, testMachine } from './fixtures/deployment.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type MountedRoute = { kind: string; path: string; auth?: unknown; handler: Handler }
const TEST_TOKEN = Buffer.alloc(32, 9).toString('base64url')
const SERVICE = `management-token-${TEST_TOKEN}`
const READY: Health = { state: 'ready', detail: '', at: '2026-12-25T08:00:00.000Z' }
/** Every environment value a leak test plants, so the sentinel search never depends on the test's own paths. */
const SENTINELS = { GITHUB_TOKEN: 'ghp_sentinel0000000000000000000000000000', DEEPSEEK_API_KEY: 'sk-sentinel-provider-key',
  STATE_DIR: '/srv/sentinel/private/state', PROMPT: 'sentinel prompt text the route must never echo' }
type Options = Partial<{ maxWorkers: number; paused: boolean; running: number; queued: number; health: Record<string, Health>
  configured: boolean; deployment: ReturnType<typeof testDeployment>; setupProblem: Parameters<typeof capacityView>[0]['setupProblem']
  id: string | null; port: number; runtime: Health | undefined; stateDir: string }>
/**
 * The host a route test mounts: a Store whose settings are the test's, an executor with the test's running count, the test's
 * health board, a deployment naming `acme/widgets`, and one open queued Ticket per requested queued slot.
 */
function host(options: Options = {}) {
  const settings = SettingsSchema.parse({ paused: options.paused ?? false,
    executor: { maxWorkers: options.maxWorkers ?? 3 } })
  const queued = Array.from({ length: options.queued ?? 0 }, (_, index) => ({ id: `t${index}`, ended: false,
    open: true, assignments: [{ id: `a${index}`, state: 'pending' }] }))
  const principals = new ManagementPrincipals()
  const runtime = {
    // `get` answers the denial aggregate 'GET state' reads; every other key is absent, which reads as no denials.
    store: { settings: () => settings, get: () => undefined, tickets: { open: () => queued, list: () => queued, get: () => undefined } },
    executor: { activeCount: () => options.running ?? 0 },
    health: options.health ?? { github: READY, delivery: READY, relay: READY, notice: READY },
    machine: testMachine({ stateDir: options.stateDir ?? SENTINELS.STATE_DIR }),
    configured: () => options.configured ?? true,
    get deployment() { return options.deployment ?? testDeployment() },
    setupProblem: options.setupProblem,
    capacity: { port: options.port ?? 3086, id: options.id === undefined ? 'superagent-dev' : options.id,
      runtime: 'runtime' in options ? { get: () => options.runtime } : { get: () => READY } },
    ready: Promise.resolve(), masterId: 'master', principals, sourceLinks: { entries: () => [] },
    managementToken: { read: () => TEST_TOKEN, verify: (presented: string | undefined) => presented === SERVICE },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
  }
  return runtime as unknown as Partial<Record<keyof HttpHost, unknown>>
}
/** Mount the routes on a fake Web server and return a caller that records the status, headers and body text. */
function mount(runtime: Partial<Record<keyof HttpHost, unknown>>) {
  const mounted: MountedRoute[] = []
  const ctx = { webServer: { host: '127.0.0.1', port: 3086, getOrigin: () => 'http://127.0.0.1:3086',
    register: (route: MountedRoute) => { mounted.push(route); return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, headers: Record<string, string | undefined> = {}) => {
    const route = mounted.filter(item => item.kind === 'prefix').find(item => true)!
    let status = 0
    const chunks: string[] = []
    const req = { method, url: `/orchestrator/api/${path}`, headers: Object.fromEntries(Object.entries({ host: '127.0.0.1:3086',
      'x-orchestrator-request': '1', authorization: `Bearer ${SERVICE}`, ...headers }).filter(([, value]) => value !== undefined)) }
    const res = { writeHead: (code: number) => { status = code }, end: (text?: string) => { chunks.push(text ?? '') } }
    await route.handler(req, res)
    return { status, text: chunks.join('') }
  }
}
/** The route host behind `host()`, for the view's own unit tests. */
const capacityHost = (options: Options = {}) => host(options) as unknown as CapacityHost
const body = (text: string) => JSON.parse(text) as Record<string, unknown>
const instanceOf = (text: string) => body(text).instance as Record<string, unknown>

it('registers the capacity route as a read-only route under the ordinary inspection scope', () => {
  expect(managementRouteKeys()).toContain('GET capacity')
  expect(managementRouteAccess()['GET capacity']).toEqual({ scope: 'inspection:read', operator: false })
  // The route is a read: no method other than GET reaches it, and no mutation route was added for capacity.
  expect(managementRouteKeys().filter(key => key.endsWith('capacity'))).toEqual(['GET capacity'])
})

it('answers the dsh-fleet-instance-capacity/v1 payload with the instance load and the remaining slots', async () => {
  const call = mount(host({ maxWorkers: 3, running: 1, queued: 0 }))
  const answer = await call('GET', 'capacity')
  expect(answer.status).toBe(200)
  expect(body(answer.text)).toEqual({ schema: INSTANCE_CAPACITY_SCHEMA, instance: {
    id: 'superagent-dev', mode: 'repo', target: 'acme/widgets', service: { state: 'ready', port: 3086 },
    load: { running: 1, queued: 0, maxWorkers: 3, available: 2 }, paused: false, setup_problem: null,
    health: { github: 'ready', delivery: 'ready', relay: 'ready', notice: 'ready' },
    budget: { state: 'unknown', remaining: null, source: null },
  } })
})

it('clamps available at zero when running and queued Tickets fill or overrun the slots', async () => {
  // A queued Ticket is one whose assignment has not started yet.
  const full = await mount(host({ maxWorkers: 3, running: 1, queued: 2 }))('GET', 'capacity')
  expect(instanceOf(full.text)).toMatchObject({ load: { running: 1, queued: 2, maxWorkers: 3, available: 0 } })
  const over = await mount(host({ maxWorkers: 2, running: 3, queued: 1 }))('GET', 'capacity')
  expect(instanceOf(over.text)).toMatchObject({ load: { running: 3, queued: 1, maxWorkers: 2, available: 0 } })
  // The arithmetic itself, at the clamp boundary and above it.
  expect([availableSlots(3, 1, 0), availableSlots(3, 2, 1), availableSlots(3, 3, 0), availableSlots(3, 4, 2), availableSlots(1, 0, 0)])
    .toEqual([2, 0, 0, 0, 1])
})

it('returns a paused instance as paused rather than hiding it', async () => {
  const answer = await mount(host({ paused: true, maxWorkers: 2, running: 0 }))('GET', 'capacity')
  expect(answer.status).toBe(200)
  expect(instanceOf(answer.text)).toMatchObject({ paused: true, load: { available: 2 } })
})

it('returns a setup problem as its place and code, never its detail text', async () => {
  const call = mount(host({ configured: false, setupProblem: { place: 'github', code: 'agentCliUnset', values: { cli: 'gh-agent' },
    detail: `Install ${SENTINELS.STATE_DIR}/bin/gh-agent and retry` } }))
  const answer = await call('GET', 'capacity')
  expect(answer.status).toBe(200)
  expect(instanceOf(answer.text)).toMatchObject({ setup_problem: { place: 'github', code: 'agentCliUnset' }, target: null,
    mode: 'repo', service: { state: 'starting', port: 3086 } })
  // The detail, which may quote a host path, stays out of the payload.
  expect(answer.text).not.toContain(SENTINELS.STATE_DIR)
  expect(Object.keys(instanceOf(answer.text).setup_problem as object).sort()).toEqual(['code', 'place'])
})

it('reports budget.state unknown and never invents a remaining amount', async () => {
  const answer = await mount(host())('GET', 'capacity')
  expect(instanceOf(answer.text).budget).toEqual({ state: 'unknown', remaining: null, source: null })
})

it('reports each summarized health entry, and off for one no part has claimed', async () => {
  const answer = await mount(host({ health: { github: { state: 'error', detail: 'rate limited' }, relay: READY } }))('GET', 'capacity')
  expect(instanceOf(answer.text).health).toEqual({ github: 'error', delivery: 'off', relay: 'ready', notice: 'off' })
})

it('reports a stopped runtime as an error and one still starting as starting', async () => {
  const stopped = await mount(host({ runtime: { state: 'error', detail: 'The state directory is held by another process' } }))('GET', 'capacity')
  expect(instanceOf(stopped.text)).toMatchObject({ service: { state: 'error' } })
  // Startup reports 'starting' until setup finishes, which keeps a fleet from dispatching into a booting instance.
  const booting = await mount(host({ runtime: { state: 'starting', detail: '' } }))('GET', 'capacity')
  expect(instanceOf(booting.text)).toMatchObject({ service: { state: 'starting' } })
})

it('names the watched owner in organization mode and reports no id when the deployment names none', async () => {
  const org = await mount(host({ deployment: testDeployment({ repository: '', organization: 'acme' }), id: null }))('GET', 'capacity')
  expect(instanceOf(org.text)).toMatchObject({ id: null, mode: 'org', target: 'acme' })
})

it('falls back to the configured profile name for the instance id and reports null when nothing names it', () => {
  expect(instanceId({ DSH_SUPERAGENT_INSTANCE: 'c3-dev', DSH_PROFILE: 'superagent' })).toBe('c3-dev')
  expect(instanceId({ DSH_PROFILE: 'superagent' })).toBe('superagent')
  expect(instanceId({ DSH_SUPERAGENT_INSTANCE: '  ', DSH_PROFILE: '' })).toBeNull()
  expect(instanceId({})).toBeNull()
  // The runtime resolves its id this way and the route reports what the host resolved: the profile fallback, never a secret.
  expect(capacityView({ ...capacityHost(), capacity: { port: 3086, id: instanceId({ DSH_PROFILE: 'superagent' }) } }).instance.id)
    .toBe('superagent')
})

it('refuses a caller with no credential or the wrong scope and admits none of the planted secrets', async () => {
  const call = mount(host())
  // An unauthenticated caller and a credential without the inspection scope receive the same generic 401.
  const anonymous = await call('GET', 'capacity', { authorization: undefined })
  expect(anonymous.status).toBe(401)
  expect(body(anonymous.text)).toEqual({ error: 'Unauthorized' })
  const narrow = await call('GET', 'capacity', { authorization: `Bearer management-operator-${'A'.repeat(43)}` })
  expect(narrow.status).toBe(401)
  expect(narrow.text).toBe(anonymous.text)
  // An unknown route answers exactly as a refused credential does, and the capacity route's own answer is unchanged.
  expect((await call('GET', 'capacity/nothing')).status).toBe(401)
  expect((await call('GET', 'capacity')).status).toBe(200)
})

it('answers no token, host path, prompt or host metric, even when the process environment holds them', async () => {
  vi.stubEnv('GITHUB_TOKEN', SENTINELS.GITHUB_TOKEN)
  vi.stubEnv('DEEPSEEK_API_KEY', SENTINELS.DEEPSEEK_API_KEY)
  try {
    const answer = await mount(host({ stateDir: SENTINELS.STATE_DIR, running: 1, maxWorkers: 3 }))('GET', 'capacity')
    const payload = instanceOf(answer.text)
    expect(payload).toMatchObject({ id: 'superagent-dev', target: 'acme/widgets' })
    for (const sentinel of [TEST_TOKEN, SERVICE, SENTINELS.GITHUB_TOKEN, SENTINELS.DEEPSEEK_API_KEY, SENTINELS.STATE_DIR,
      SENTINELS.PROMPT, 'management-operator-']) expect(answer.text, sentinel).not.toContain(sentinel)
    // The payload is the contract's shape and nothing else: no host metric, prompt, token or credential field.
    expect(Object.keys(payload).sort()).toEqual(['budget', 'health', 'id', 'load', 'mode', 'paused', 'service', 'setup_problem', 'target'])
    const flat = JSON.stringify(payload).toLowerCase()
    for (const forbidden of ['token', 'secret', 'password', 'prompt', 'cpu', 'memory', 'disk', 'cores', 'load1']) {
      expect(flat, forbidden).not.toContain(forbidden)
    }
    expect(Object.keys(payload.load as object).sort()).toEqual(['available', 'maxWorkers', 'queued', 'running'])
  } finally { vi.unstubAllEnvs() }
})

/** The host `GET state` reads: the same fixtures, with the settings, sessions and versions services it uses. */
function stateHost(options: Options = {}) {
  return { ...host(options), settings: { view: () => ({}), recordsItself: () => true, save: async () => undefined, pause: async () => undefined,
    sync: async () => ({}), refreshLabels: async () => ({}) }, sources: { instances: () => [], environments: () => [], declarations: () => [] },
    sessions: { status: () => ({}), delivery: async () => 'injected', notify: () => {} }, versions: {},
    // The accept mode the state reports (#398), as the Runtime reads it from the saved settings.
    mode: { mode: 'auto', revision: 1 } } as Partial<Record<keyof HttpHost, unknown>>
}

it('leaves /state unchanged: the capacity route adds no field to it', async () => {
  const call = mount(stateHost())
  const state = await call('GET', 'state')
  expect(state.status).toBe(200)
  expect(Object.keys(body(state.text)).sort()).toEqual(['capabilityDenied', 'health', 'load', 'masterId', 'mode', 'paused', 'principal', 'setup', 'versions'])
  expect(body(state.text).load).toEqual({ running: 0, queued: 0, maxWorkers: 3 })
  expect(body(state.text).mode).toEqual({ mode: 'auto', revision: 1 })
})
