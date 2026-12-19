import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { registerHttp } from '../src/app/http.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that records status, headers and written chunks. */
function mount(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1') {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host, port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, sentHeaders: Record<string, string> = {}
    const chunks: string[] = []
    const chunksIn = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: '127.0.0.1:3082', 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunksIn } }
    const res = Object.assign(new Writable({
      write(chunk: string | Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
        chunks.push(String(chunk)); callback()
      },
    }), {
      writeHead: (code: number, headers: Record<string, string> = {}) => { status = code; sentHeaders = headers },
    })
    await handler(req, res)
    return { status, headers: sentHeaders, chunks, text: chunks.join('') }
  }
}
/** Return a request helper that also parses the JSON response body for ordinary routes. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1') {
  const send = mount(runtime, host)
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

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const calls: string[] = []
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: (key: string) => { calls.push(key); return true } } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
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
    store.triggers.saveDisposition('mid', { decisionId: 'd-mid', evalId: 'e-mid', fanout: ['t1'], at: '2026-09-10T00:00:01.000Z' })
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
      expect.objectContaining({ type: 'disposition', at: '2026-09-10T00:00:01.000Z', triggerId: 'mid', actor: alice, outcome: 'accept',
        strength: 'explicit', policyVersion: 'p1', decisionId: 'd-mid', fanout: ['t1'],
        trigger: expect.objectContaining({ id: 'mid', text: 'fix the header', url: 'https://github.com/acme/widgets/issues/mid' }) }),
      expect.objectContaining({ type: 'decision', id: 'd-mid', at: '2026-09-10T00:01:00.000Z', outcome: 'accept', strength: 'explicit',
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
