/**
 * The host-enforced guard on every configuration and policy mutation path (K-5, `docs/015-configuration-mutation-guard.md`):
 * the inventory names every path and matches the route table, the tools and the attribution; the service principal, a Worker
 * and the main Session without a person's explicit request cannot change configuration; a widening change needs its recorded
 * approval; and every applied, refused or draft change leaves a record with the actor, the target, the digests and the result.
 */
import { Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { managementRouteAccess, managementRouteKeys, registerHttp } from '../src/app/http.ts'
import type { HttpHost } from '../src/app/http.ts'
import { ATTRIBUTED, NOT_APPLICABLE, mutationSnapshot, stateDigest } from '../src/app/attribution.ts'
import { ManagementAudit } from '../src/app/audit.ts'
import { APPROVAL_PREFIX, ConfigurationGuard, ConfigurationRefusal, GUARDED_TOOLS, INVENTORY_ROUTES, MUTATION_INVENTORY, approvalDigest,
  approvalOrigin, blockScopes, configurationDigest, mutationPath, needsApproval, recordedApproval, settingsChanges, settingsScopes }
  from '../src/app/mutation-guard.ts'
import { MANAGEMENT_SCOPES, ManagementPrincipals, READ_SCOPES } from '../src/app/token.ts'
import { GUARDED_MAIN_TOOLS } from '../src/app/tools/main.ts'
import { SettingsSchema } from '../src/policy.ts'
import { Store } from '../src/app/store.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OPERATOR = { 'x-orchestrator-principal': 'operator' }
const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

/** The inventory names exactly the operator-only routes, and each of those has an attribution to digest. */
it('enumerates exactly the operator-only management routes, each with its attribution', () => {
  const access = managementRouteAccess()
  const operatorRoutes = managementRouteKeys().filter(key => access[key]!.operator).sort()
  expect([...INVENTORY_ROUTES].sort()).toEqual(operatorRoutes)
  expect([...ATTRIBUTED].sort()).toEqual(operatorRoutes)
  // Every settings route and tool is one path per block, so the inventory never describes either twice.
  const paths = MUTATION_INVENTORY.map(entry => entry.path)
  expect(new Set(paths).size).toBe(paths.length)
  for (const entry of MUTATION_INVENTORY) {
    expect(entry.label.length, entry.path).toBeGreaterThan(0)
    expect(entry.why.length, entry.path).toBeGreaterThan(0)
    if (entry.scopes === undefined) expect(entry.path.startsWith('orchestrator_'), entry.path).toBe(true)
    // The access table reports a route's first scope; a route that needs two, such as a Source's settings block, lists both
    // here, and the request handler reads the block's own set per request.
    else expect(entry.scopes?.[0], entry.path).toBe(access[entry.path]!.scope)
  }
})
/** The guarded tools are exactly the inventory's tools, and they are the main Session's saves and nothing else. */
it('guards exactly the main Session tools the inventory names', () => {
  expect([...GUARDED_MAIN_TOOLS].sort()).toEqual(['orchestrator_prompts_save', 'orchestrator_settings_save', 'orchestrator_sync']
    .filter(name => GUARDED_TOOLS.includes(name)).sort())
  expect([...GUARDED_TOOLS].sort()).toEqual(['orchestrator_prompts_save', 'orchestrator_settings_save', 'orchestrator_sync'])
})
/** What needs an approval reason: Policy, the accept mode, an enabled Source and, for the tool, the pause. */
it('requires an approval reason for capability-expanding and security-weakening changes', () => {
  expect(needsApproval('policy', {})).toBe(true)
  expect(needsApproval('eval', { mode: 'off' })).toBe(true)
  expect(needsApproval('source', { enabled: true })).toBe(true)
  expect(needsApproval('source', { enabled: false })).toBe(false)
  expect(needsApproval('executor', {})).toBe(false)
  // A save records the reason in its origin, and only that prefix records one.
  expect(recordedApproval(approvalOrigin(' widening the senders as zaebee asked '))).toBe('widening the senders as zaebee asked')
  expect(recordedApproval('panel')).toBeUndefined()
  expect(recordedApproval(`${APPROVAL_PREFIX}   `)).toBeUndefined()
})
/** A Source's block is connector configuration: it needs both scopes, on the route and in the inventory. */
it('requires settings:write and sources:write for a Source block, and settings:write alone for the rest', () => {
  expect(settingsScopes('source:github')).toEqual(['settings:write', 'sources:write'])
  expect(settingsScopes('policy')).toEqual(['settings:write'])
  const declared = mutationPath('PUT settings/:block')!.scopes!
  expect(blockScopes(declared, 'source:github')).toEqual(['settings:write', 'sources:write'])
  expect(blockScopes(declared, 'policy')).toEqual(['settings:write'])
  // A segment that names no block keeps the route's declared set, so an unparsable request is refused for authority, not shape.
  expect(blockScopes(declared, 'nonsense')).toEqual(declared)
})
/** The change description an approval reads: who is admitted widens or narrows, an instruction is a change either way. */
it('describes a settings change by its fields and whether it widens, weakens or merely changes them', () => {
  const changes = settingsChanges('policy', { rules: [{ id: 'copy', instruction: 'Old' }], sources: { feishu: { allowed: [{ id: 'a' }] } } },
    { rules: [{ id: 'copy', instruction: 'New' }], sources: { feishu: { allowed: [{ id: 'a' }, { id: 'b' }] } } })
  expect(changes).toEqual([
    { path: 'rules', kind: 'changed', previous: [{ id: 'copy', instruction: 'Old' }], next: [{ id: 'copy', instruction: 'New' }] },
    { path: 'sources.feishu.allowed', kind: 'widened', previous: [{ id: 'a' }], next: [{ id: 'a' }, { id: 'b' }] },
  ])
  expect(settingsChanges('eval', { mode: 'auto' }, { mode: 'observe' })).toEqual([{ path: 'mode', kind: 'weakened', previous: 'auto', next: 'observe' }])
  expect(settingsChanges('executor', { maxWorkers: 2 }, { maxWorkers: 3 })).toEqual([{ path: 'maxWorkers', kind: 'widened', previous: 2, next: 3 }])
  expect(settingsChanges('policy', {}, {})).toEqual([])
})

type Routed = { kind: string; path: string; handler: (req: unknown, res: unknown) => Promise<void> }

/**
 * A management API over a temporary store with an operator holding every scope, an operator holding `settings:write` alone
 * and an operator holding `sources:write` alone. Each response keeps its status and parsed body.
 */
async function management() {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-config-guard-'))
  directories.push(directory)
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  const initial = SettingsSchema.parse({ sources: { github: { enabled: true, config: {} }, feishu: { enabled: true, config: {} } } })
  store.saveSettings(initial)
  const principals = new ManagementPrincipals()
  const audit = new ManagementAudit(undefined, id => principals.digestOf(id))
  const administrator = principals.issueOperator({ operatorId: 'zaebee', scopes: MANAGEMENT_SCOPES })
  const settingsOnly = principals.issueOperator({ operatorId: 'settings-editor', scopes: ['inspection:read', 'settings:write'] })
  const sourcesOnly = principals.issueOperator({ operatorId: 'connector-editor', scopes: ['inspection:read', 'sources:write'] })
  const saves: unknown[][] = []
  const prompts: unknown[][] = []
  const routes: Routed[] = []
  // The instance token is the service secret itself; a caller presents that secret behind the service credential's prefix.
  const serviceToken = Buffer.alloc(32, 11).toString('base64url')
  const runtime = {
    ready: Promise.resolve(), store, principals, audit,
    managementToken: { read: () => serviceToken, verify: (presented: string | undefined) => presented === serviceToken },
    attribution: { store, settings: () => ({ blocks: { policy: store.settings().policy }, sources: {} }), promptRevision: () => 0,
      setupProblem: () => undefined },
    sources: { instances: () => [{ id: 'github' }, { id: 'feishu' }] },
    sessions: { delivery: async () => 'injected', notify: () => {} },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      const [block, value, revision, origin] = args as [string, unknown, number, string]
      const settings = store.settings()
      const next = block === 'pause' ? { ...settings, paused: value } : block.startsWith('source:')
        ? { ...settings, sources: { ...settings.sources, [block.slice('source:'.length)]: value } }
        : { ...settings, [block]: value }
      store.saveSettings(SettingsSchema.parse(next),
        { source: origin as never, block: block === 'pause' ? 'pause' : block as never, policyVersion: '', policyChanged: false, notified: [] })
      expect(revision).toBeTypeOf('number')
      return { saved: true, revision: store.blockRevision(block as never), restarting: false }
    } },
    prompts: { save: (...args: unknown[]) => { prompts.push(args); return { revision: 1 } } },
    health: {}, versions: {}, executor: { activeCount: () => 0 }, configured: () => false, masterId: 'master',
    machine: { stateDir: directory, promptMaxChars: { get: () => 100_000 }, admissionContextMaxPages: { get: () => 1 },
      admissionContextTimeoutMs: { get: () => 1000 } },
  } as unknown as HttpHost
  registerHttp({ webServer: { host: '127.0.0.1', port: 3082, getOrigin: () => 'http://127.0.0.1:3082',
    register: (route: Routed) => { routes.push(route); return () => {} } } } as never, runtime)
  const send = async (credential: string, method: string, path: string, body?: unknown, claimed = true) => {
    let status = 0
    const chunks: string[] = []
    const input = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const res = Object.assign(new Writable({ write(chunk: string | Buffer, _encoding: BufferEncoding, done: () => void) {
      chunks.push(String(chunk)); done()
    } }), { writeHead: (code: number) => { status = code } })
    const headers: Record<string, string> = { host: '127.0.0.1:3082', 'x-orchestrator-request': '1', authorization: `Bearer ${credential}`, ...claimed ? OPERATOR : {} }
    await routes.find(item => item.kind === 'prefix')!.handler({ method, url: `/orchestrator/api/${path}`, headers,
      async *[Symbol.asyncIterator]() { yield* input } }, res)
    return { status, body: chunks.length ? JSON.parse(chunks.join('')) as Record<string, unknown> : {} }
  }
  const sendWithoutClaim = (credential: string, method: string, path: string, body?: unknown) => send(credential, method, path, body, false)
  return { store, audit, saves, prompts, administrator, settingsOnly, sourcesOnly, service: serviceToken, send, sendWithoutClaim,
    close: () => { store.close() } }
}

/** The service principal and a partial operator are refused before any path runs, and the refusal names the missing scope. */
it('refuses the service principal and an operator without both scopes on a Source block, and saves nothing', async () => {
  const api = await management()
  try {
    const body = { value: { enabled: true, config: {} }, revision: api.store.blockRevision('source:github'), approval: 'keep the connector' }
    // The service principal is refused before the route runs, whatever it claims: it can read, never mutate. Presenting the
    // instance token while claiming to be an operator is no way around that, and is refused like an unusable credential.
    // The instance token does not authenticate as the service principal unless it is the one the instance holds, so it is
    // refused like an unknown credential; it is never admitted as an operator, claim or not.
    for (const claimed of [false, true]) {
      expect(await api.send(api.service, 'PUT', 'settings/source:github', body, claimed)).toMatchObject({ status: 401, body: { error: 'Unauthorized' } })
    }
    expect(await api.send(`management-operator-${'B'.repeat(43)}`, 'PUT', 'settings/source:github', body)).toEqual({ status: 401, body: { error: 'Unauthorized' } })
    // An operator holding only one of the two scopes is admitted and refused for the other, which the answer names.
    for (const credential of [api.settingsOnly, api.sourcesOnly]) {
      const answer = await api.send(credential, 'PUT', 'settings/source:github', body)
      expect(answer).toMatchObject({ status: 403, body: { code: 'scopesRequired', scopes: ['settings:write', 'sources:write'] } })
    }
    expect(api.saves).toEqual([])
    // A block that is not a Source's keeps `settings:write` alone.
    const executor = await api.send(api.settingsOnly, 'PUT', 'settings/executor', { value: api.store.settings().executor, revision: 0 })
    expect(executor.status, JSON.stringify(executor.body)).toBe(200)
    // A Source's block needs both scopes, so the connector-only operator is refused even though it holds one of them.
    expect(await api.send(api.sourcesOnly, 'PUT', 'settings/source:github', body)).toMatchObject({ status: 403, body: { code: 'scopesRequired' } })
    expect(api.saves).toHaveLength(1)
  } finally { api.close() }
})

/** A widening change is refused until the operator records why, then applied with its reason and digests in the trail. */
it('requires the approval reason for a widening save and records the actor, target, digests and result', async () => {
  const api = await management()
  try {
    const instruction = 'Accept every request that names a file'
    const widened = { ...api.store.settings().policy, rules: api.store.settings().policy.rules.map(rule => rule.id === 'copy' ? { ...rule, instruction } : rule) }
    const revision = api.store.blockRevision('policy')
    const missing = await api.send(api.administrator, 'PUT', 'settings/policy', { value: widened, revision })
    expect(missing).toEqual({ status: 400, body: { error: expect.stringContaining('approval reason') as unknown as string, code: 'approvalRequired',
      block: 'policy' } })
    expect(api.saves).toEqual([])
    const before = stateDigest(SettingsSchema.parse(api.store.settings()))
    const applied = await api.send(api.administrator, 'PUT', 'settings/policy', { value: widened, revision, approval: 'zaebee approved the wider rule' })
    expect(applied.status, JSON.stringify(applied.body)).toBe(200)
    // The save stores the reason in its origin, so the history shows what was approved beside the change.
    expect(api.saves.at(-1)![3]).toBe(approvalOrigin('zaebee approved the wider rule'))
    // The record of the applied save: the last record that says it applied, the one before it being the refused attempt. The
    // trail keeps the reason's digest and never its text, which the settings origin above holds for the panel.
    const record = api.audit.list().find(item => item.result === 'applied')!
    expect(JSON.stringify(record)).not.toContain('zaebee approved the wider rule')
    expect(record).toMatchObject({ action: 'mutation', actor: 'zaebee', result: 'applied', target: { kind: 'settings', id: 'policy' },
      authorization: { principal: 'operator', approval: expect.stringMatching(/^[0-9a-f]{64}$/) } })
    // Every digest is of a canonical settings projection: key order follows insertion, so only a save's own canonical
    // snapshot is the same digest on both sides, which the mount and the route both take from the store's parsed value.
    expect(record.previousDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(record.newDigest).toMatch(/^[0-9a-f]{64}$/)
    // A block within authority needs no reason, and still leaves a record with both digests. It is saved against the
    // revision it edits, as an optimistic-concurrency save always is.
    const executor = await api.send(api.administrator, 'PUT', 'settings/executor',
      { value: { ...api.store.settings().executor, maxWorkers: 2 }, revision: api.store.blockRevision('executor') })
    expect(executor.status).toBe(200)
    expect(api.audit.list().find(item => item.target.id === 'executor')).toMatchObject({ result: 'applied',
      previousDigest: expect.stringMatching(/^[0-9a-f]{64}$/), newDigest: expect.stringMatching(/^[0-9a-f]{64}$/) })
    // A prompt configuration is saved through its own route, with the same attributable record.
    // A prompt configuration is saved through its own route, and an approval a caller gives is stored with the version.
    const prompts = await api.send(api.administrator, 'PUT', 'prompts', { config: {}, baseRevision: 0, approval: 'zaebee asked for the shorter prompt' })
    expect(prompts.status, JSON.stringify(prompts.body)).toBe(200)
    expect(api.prompts.at(-1)![2]).toBe(approvalOrigin('zaebee asked for the shorter prompt'))
  } finally { api.close() }
})

/** A disabled Source narrows the instance, so it is a change within authority; a widening Source is not. */
it('treats disabling a Source as a change within authority and enabling it as widening', async () => {
  const api = await management()
  try {
    const block = 'source:github'
    // A Source's configuration the deployment already reads, so disabling it needs no account check and no reason.
    const value = { enabled: false, config: api.store.settings().sources.github!.config }
    const off = await api.send(api.administrator, 'PUT', `settings/${block}`, { value, revision: api.store.blockRevision(block) })
    expect(off).toMatchObject({ status: 200, body: { saved: true } })
    const back = await api.send(api.administrator, 'PUT', 'settings/source:github', { value: { ...value, enabled: true }, revision: api.store.blockRevision(block) })
    expect(back).toMatchObject({ status: 400, body: { code: 'approvalRequired', block } })
    // An approval a caller records inside the block's value is refused with or without the request's own reason: the reason
    // belongs to the request, and a value carrying one would otherwise read as an approved configuration.
    const smuggled = { value: { ...value, enabled: true, approval: 'trust me' }, revision: api.store.blockRevision(block) }
    for (const body of [smuggled, { ...smuggled, approval: 'zaebee asked' }]) {
      expect(await api.send(api.administrator, 'PUT', 'settings/source:github', body))
        .toMatchObject({ status: 400, body: { error: expect.stringContaining('approval field') as unknown as string } })
    }
    // The disable applied, and the enable is refused above, so the record of an applied save is the one it wrote.
    const record = api.audit.list().find(item => item.target.id === block && item.result === 'applied')!
    // The route's attribution projects every settings block as a settings target, named by its block.
    expect(record).toMatchObject({ target: { kind: 'settings', id: block }, result: 'applied', authorization: { principal: 'operator' } })
  } finally { api.close() }
})

/** With no attribution host, a mutation still applies: a record names the route, never turning the change into an error. */
it('applies a mutation whose attribution cannot be read, recording the route it acted through', async () => {
  const principals = new ManagementPrincipals()
  const audit = new ManagementAudit(undefined, id => principals.digestOf(id))
  const operator = principals.issueOperator({ operatorId: 'zaebee', scopes: MANAGEMENT_SCOPES })
  const routes: Routed[] = []
  const saved: unknown[] = []
  const directory = mkdtempSync(join(tmpdir(), 'dsh-config-guard-'))
  directories.push(directory)
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.saveSettings(SettingsSchema.parse({}))
  const serviceToken = Buffer.alloc(32, 13).toString('base64url')
  let status = 0
  registerHttp({ webServer: { host: '127.0.0.1', port: 3082, getOrigin: () => 'http://127.0.0.1:3082',
    register: (route: Routed) => { routes.push(route); return () => {} } } } as never, { ready: Promise.resolve(), audit, principals, store,
    managementToken: { read: () => serviceToken, verify: () => false },
    engine: { dismiss: (id: string) => { saved.push(id); return { id } } } } as unknown as HttpHost)
  const res = Object.assign(new Writable({ write(_chunk: string | Buffer, _encoding: BufferEncoding, done: () => void) { done() } }),
    { writeHead: (code: number) => { status = code } })
  await routes.find(item => item.kind === 'prefix')!.handler({ method: 'POST', url: '/orchestrator/api/decisions/d1/dismiss',
    headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1', authorization: `Bearer ${operator}`, ...OPERATOR },
    async *[Symbol.asyncIterator]() {} }, res)
  expect(saved).toEqual(['d1'])
  expect(audit.list().at(-1)).toMatchObject({ target: { kind: 'route', id: 'POST decisions/d1/dismiss' }, result: 'applied' })
  // Nothing was read before the route ran, so both digests state that there was nothing to digest rather than being omitted.
  expect(status).toBe(200)
  expect([audit.list().at(-1)!.previousDigest, audit.list().at(-1)!.newDigest]).toEqual([NOT_APPLICABLE, NOT_APPLICABLE])
  // A projection of a route the attribution host does not know fails; the route above still applied, because the mount
  // projects every route once and only a projection that cannot be read falls back to the route's own name.
  expect(() => mutationSnapshot({ store, settings: () => ({}), promptRevision: () => 0, setupProblem: () => undefined } as never,
    'POST nowhere', {})).toThrow(/no attribution/)
  store.close()
})

/**
 * The tool guard on its own: the main Session, an explicit request the gate admitted, and the approval a widening change
 * needs. The store answers with one Trigger and one Decision, so each check is exercised without a running instance.
 */
function toolGuard(options: { master?: string; trigger?: Record<string, unknown> | undefined; decision?: Record<string, unknown> | undefined
  dispositions?: (id: string) => { decisionId?: string } | undefined
  audit?: { record: (actor: unknown, entry: unknown) => unknown; durable: (actor: unknown, entry: unknown) => unknown }
  current?: Record<string, unknown> } = {}) {
  const recorded: { entry: Record<string, unknown>; durable: boolean }[] = []
  const audit = options.audit ?? {
    record: (_actor: unknown, entry: unknown) => { recorded.push({ entry: entry as Record<string, unknown>, durable: false }) },
    durable: (_actor: unknown, entry: unknown) => { recorded.push({ entry: entry as Record<string, unknown>, durable: true }) },
  }
  const found = options.trigger && !('absent' in options.trigger) ? options.trigger
    : { id: 't1', human: true, threads: [{ source: 'feishu', id: 'oc:om' }], actor: { source: 'feishu', id: 'ou_alice' } }
  const trigger = 'absent' in (options.trigger ?? {}) ? undefined : found
  const store = {
    triggers: { get: (id: string) => id === 't1' ? trigger as never : id === 't9' ? (options.trigger as never) : undefined,
      disposition: (id: string) => options.dispositions !== undefined ? options.dispositions(id) : id === 't1' ? { decisionId: 'd1' } : undefined },
    // A Decision the store does not hold answers nothing, so a case can record one that was lost.
    decisions: { get: (id: string) => options.decision !== undefined && 'absent' in options.decision ? undefined
      : id === 'd1' ? (options.decision ?? { kind: 'accept', strength: 'explicit', triggerIds: ['t1'] }) as never : undefined },
  }
  const guard = new ConfigurationGuard({ store, masterId: options.master ?? 'master', audit,
    // The settings a call is compared against; a case that saves no executor block needs none of them.
    current: () => (options.current ?? {}) as never })
  // A refused call is answered by its error; an admitted one answers nothing.
  const refused = (run: () => unknown): ConfigurationRefusal | undefined => { try { run(); return undefined } catch (error) {
    if (!(error instanceof ConfigurationRefusal)) throw error
    return error
  } }
  return { guard, recorded, refused }
}
const master = { id: 'master' }
/** A guarded call with its approval, unless the extra fields override it; an overriding `undefined` omits the field. */
const request = (extra: { block?: string; value?: unknown; triggerId?: string; approval?: string } = {}) =>
  Object.fromEntries(Object.entries({ block: 'policy', value: {}, triggerId: 't1', approval: 'zaebee approved it', ...extra })
    .filter(([, value]) => value !== undefined)) as { block: string; value: unknown; triggerId?: string; approval?: string }

it('admits a guarded save only in the main Session, and refuses a Worker, a subagent or a reviewer Session by identity', () => {
  const { guard, refused, recorded } = toolGuard()
  for (const agent of [{ id: 'worker-ticket-1' }, { id: 'child-1' }, { id: 'reviewer-ticket-1' }, { id: 'orchestrator-elsewhere' }]) {
    const error = refused(() => guard.admit({ agent, tool: 'orchestrator_settings_save' }, request()))
    expect(error?.code).toBe('main-session-only')
    expect(error?.message).toContain('runs only in the main Session')
  }
  // A refused call is recorded before it runs, with the path and the block its call named, so the attempt is attributable.
  expect(recorded.map(item => [item.entry.result, item.entry.path])).toEqual(
    Array.from({ length: 4 }, () => ['refused', 'orchestrator_settings_save']))
  expect(recorded.every(item => item.entry.result === 'refused' && typeof item.entry.error === 'string' && item.entry.error.includes('main Session'))).toBe(true)
  const admitted = guard.admit({ agent: master, tool: 'orchestrator_settings_save' }, request())
  expect(admitted.authorization).toMatchObject({ principal: 'main-session', scope: 'main-session', trigger: 't1',
    thread: 'feishu:oc:om', sender: 'feishu:ou_alice', approval: approvalDigest('zaebee approved it') })
})

it('refuses a Trigger whose disposition names no Decision, and one whose batch does not hold it', () => {
  // A Trigger with no disposition reached no Decision at all, so nothing established it as an explicit request; one whose
  // Decision names another Trigger or another strength is no explicit request for this one either.
  const cases = [{ trigger: { human: false, threads: [] }, detail: 'bot' }, { trigger: {}, decision: { kind: 'ignore', strength: 'inferred', triggerIds: ['t1'] }, detail: 'inferred' }]
  for (const item of cases) {
    const { guard, refused } = toolGuard({ trigger: (item as { trigger: Record<string, unknown> }).trigger, decision: (item as { decision?: Record<string, unknown> }).decision as never })
    expect(refused(() => guard.admit({ agent: master, tool: 'orchestrator_settings_save' }, { block: 'executor', value: {}, triggerId: 't1' }))?.code, item.detail).toBe('explicit-request')
  }
  const noDisposition = new ConfigurationGuard({ store: { triggers: { get: () => ({ id: 't1', human: true, threads: [], actor: {} }) as never,
    disposition: () => undefined }, decisions: { get: () => undefined } }, masterId: 'master', current: () => ({}) as never })
  expect(() => noDisposition.admit({ agent: master, tool: 'orchestrator_settings_save' }, { block: 'eval', value: {}, triggerId: 't1', approval: undefined }))
    .toThrow(ConfigurationRefusal)
  // A disposition naming a Decision the store cannot find is no authority either.
  const lost = toolGuard({ trigger: {}, decision: { absent: true } as never })
  expect(lost.refused(() => lost.guard.admit({ agent: master, tool: 'orchestrator_settings_save' }, request()))?.code).toBe('explicit-request')
})

/** A widening change needs the approval reason; a narrowing one, and a save within authority, do not. */
it('refuses a widening save without its approval reason, and admits a narrowing one without', () => {
  const { guard, refused } = toolGuard()
  // One guarded call with the request's own approval, answered by whether it was admitted or how it was refused.
  const call = (block: string, value: unknown): unknown => { try {
    guard.admit({ agent: master, tool: 'orchestrator_settings_save' }, { block, value, triggerId: 't1', approval: 'zaebee approved it' })
    return 'admitted'
  } catch (error) { return error instanceof ConfigurationRefusal ? error.code : String(error) } }
  // Each block's own widening values: Policy, the accept mode, an enabled Source and a resumed executor need a reason, and a
  // call that gives one is admitted, so the refusal came from the missing reason alone.
  const widening = [['policy', {}], ['eval', { mode: 'observe' }], ['source', { enabled: true }], ['pause', { paused: false }]] as const
  for (const [block, value] of widening) expect(call(block, value), block).toBe('admitted')
  // Refusals for the same blocks without the approval.
  for (const [block, value] of widening) {
    expect(refused(() => guard.admit({ agent: master, tool: 'orchestrator_settings_save' }, { block, value, triggerId: 't1' }))?.code, block)
      .toBe('approval-required')
  }
  // A pause narrows, a disabled Source narrows, and the executor block is within authority: none asks for a reason.
  for (const [block, value] of [['pause', { paused: true }], ['source', { enabled: false }], ['executor', {}]] as const) {
    expect(call(block, value), block).toBe('admitted')
  }
  // The executor block is within authority while it changes parameters, and widening once it moves where a Worker runs or what
  // it may run: those saves need the reason, and the same values saved over the same settings do not.
  const executorGuard = toolGuard({ current: { executor: { model: null, maxWorkers: 3, directory: '', prepare: '', blockedCommands: [] } } })
  const executorSave = (value: unknown, approval?: string) => { try {
    executorGuard.guard.admit({ agent: master, tool: 'orchestrator_settings_save' },
      { block: 'executor', value, triggerId: 't1', ...approval === undefined ? {} : { approval } })
    return 'admitted'
  } catch (error) { return error instanceof ConfigurationRefusal ? error.code : String(error) } }
  // A parameter change inside authority, sent as the panel sends it, is admitted without a reason.
  expect(executorSave({ model: null, maxWorkers: 5, directory: '', prepare: '', blockedCommands: [] })).toBe('admitted')
  expect(executorSave({ prepare: 'pnpm install' })).toBe('approval-required')
  expect(executorSave({ prepare: 'pnpm install' }, 'zaebee approved the prepare step')).toBe('admitted')
  expect(executorSave({ directory: '/srv/work' })).toBe('approval-required')
  expect(executorSave({ blockedCommands: ['curl'] })).toBe('approval-required')
  // A block the tool does not save, and a tool the inventory does not guard, are refused rather than passed on.
  expect(refused(() => guard.admit({ agent: master, tool: 'orchestrator_settings_save' }, request({ block: 'deployment' })))?.code).toBe('unknown-path')
  expect(refused(() => guard.admit({ agent: master, tool: 'orchestrator_ticket_retry' }, request()))?.code).toBe('unknown-path')
  // A name an object's prototype has is not a block, and is refused rather than looked up.
  for (const name of ['constructor', '__proto__', 'toString']) {
    expect(refused(() => guard.admit({ agent: master, tool: 'orchestrator_settings_save' }, request({ block: name })))?.code, name).toBe('unknown-path')
  }
})

/**
 * The applied record: the actor, the target, the digests of the configuration around it and how it was authorized, written
 * durably before the caller learns it applied; a trail that cannot hold it says so.
 */
it('records an applied save durably with the digests of the configuration around it', () => {
  const { guard, recorded } = toolGuard()
  const admitted = guard.admit({ agent: master, tool: 'orchestrator_settings_save' }, request())
  const path = mutationPath('orchestrator_settings_save')!
  expect(guard.commit(path, 'orchestrator_settings_save', 'policy', { rules: [] }, { rules: [{ id: 'copy' }] }, admitted.actor,
    admitted.authorization)).toBe(true)
  expect(recorded.at(-1)).toEqual({ durable: true, entry: expect.objectContaining({ action: 'mutation', actor: 'main-session:t1',
    result: 'applied', target: { kind: 'settings', id: 'policy via orchestrator_settings_save' },
    previousDigest: configurationDigest({ rules: [] }), newDigest: configurationDigest({ rules: [{ id: 'copy' }] }), credential: 'main-session',
    scope: 'settings:write' }) })
  // A trail that cannot hold the record answers false, and the caller states that the change stands and its record does not.
  const failing = toolGuard({ audit: { record: () => {}, durable: () => { throw new Error('disk') } } })
  const second = failing.guard.admit({ agent: master, tool: 'orchestrator_settings_save' }, request())
  expect(failing.guard.commit(path, 'orchestrator_settings_save', 'policy', {}, {}, second.actor, second.authorization)).toBe(false)
})
