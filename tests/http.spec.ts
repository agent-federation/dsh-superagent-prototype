import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { registerHttp } from '../src/app/http.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { Store } from '../src/app/store.ts'
import { CapabilityDenials } from '../src/app/capability-denials.ts'
import { ManagementToken } from '../src/app/token.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
type MountedRoute = { kind: string; path: string; auth?: unknown; handler: Handler }
const TEST_TOKEN = Buffer.alloc(32, 7).toString('base64url')
/** Mount management HTTP routes on a fake web server and return a request helper that records status, headers and written chunks. */
function mount(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1', panelOrigin = () => `http://${host}:3082`) {
  const routes: MountedRoute[] = []
  const ctx = { webServer: { host, port: 3082, getOrigin: panelOrigin,
    register: (route: MountedRoute) => { routes.push(route); return () => {} } } }
  const fakeToken = { read: () => TEST_TOKEN, verify: (presented: string | undefined) => presented === TEST_TOKEN }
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
      authorization: `Bearer ${TEST_TOKEN}`, ...headers }).filter(([, value]) => value !== undefined))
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
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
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
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: (key: string) => { calls.push(key); return true } } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  // Every request below carries the valid capability token by default, so these rejections prove the origin checks stay defense in depth.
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

it('refuses every management request without the valid capability token before dispatch, with the same 401 body', async () => {
  const calls: string[] = []
  const send = mount({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: () => { calls.push('read'); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { calls.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  const missing = await send('GET', 'decisions', undefined, { authorization: undefined })
  expect(missing.status).toBe(401)
  expect(missing.headers).toMatchObject({ 'cache-control': 'no-store' })
  expect(JSON.parse(missing.text)).toEqual({ error: 'Unauthorized' })
  const wrong = await send('GET', 'decisions', undefined, { authorization: `Bearer ${Buffer.alloc(32, 8).toString('base64url')}` })
  expect(wrong.status).toBe(401)
  expect(wrong.text).toBe(missing.text)
  // Reads, writes and unknown routes all fail identically before route lookup, and never invoke the operation.
  for (const [method, path] of [['GET', 'decisions'], ['POST', 'threads/github%3A1/unsubscribe'], ['GET', 'unknown/path']] as const) {
    for (const authorization of [undefined, 'Bearer wrong']) {
      const refused = await send(method, path, undefined, { authorization })
      expect(refused.status).toBe(401)
      expect(refused.text).toBe(missing.text)
    }
  }
  expect(calls).toEqual([])
  const read = await send('GET', 'decisions')
  expect(read).toMatchObject({ status: 200 })
  expect(read.text).not.toContain(TEST_TOKEN)
  expect(await send('POST', 'threads/github%3A1/unsubscribe')).toMatchObject({ status: 200 })
  expect(calls).toEqual(['read', 'github:1'])
  // The auth scheme is case-insensitive; only the presented token must match.
  for (const scheme of ['bearer', 'BEARER']) {
    expect(await send('GET', 'decisions', undefined, { authorization: `${scheme} ${TEST_TOKEN}` })).toMatchObject({ status: 200 })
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
    expect(token.verify(value)).toBe(true)
    expect(token.verify(`${value.slice(0, -1)}${value.endsWith('A') ? 'B' : 'A'}`)).toBe(false)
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
    expect(again.verify(rotated)).toBe(true)
    expect(again.verify(value)).toBe(false)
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
    const send = mount({
      managementToken: token,
      store: { settings: () => SettingsSchema.parse({}), read: { decisions: () => ({ items: [], more: false }) } },
      links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    })
    const authorization = `Bearer ${value}`
    expect((await send('GET', 'decisions', undefined, { authorization })).status).toBe(200)
    chmodSync(file, 0o644)
    const insecure = await send('GET', 'decisions', undefined, { authorization })
    expect(insecure.status).toBe(500)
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
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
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
