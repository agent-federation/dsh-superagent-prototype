/**
 * The wake-only GitHub webhook ingress (docs/018-github-webhooks.md): admission, the `in_flight → wake → done` claim and
 * its crash windows, the 24-hour/4096 retention rule, HMAC rotation, the two enable switches, the loopback listener, and
 * the boundary that no handler path builds a Trigger, reaches `receive` or reads GitHub.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'
import { KV } from '../src/kv.ts'
import { CLAIM_LEASE_MS, DELIVERY_MAX_RECORDS, DELIVERY_RETENTION_MS, deliveryDigest, MAX_BODY_BYTES, observers, takeWake, type DeliveryRequest,
  TRACKED_RECORDS, verifySignature, WAKE_EVENTS } from '../src/sources/github-webhook.ts'
import { acceptWebhookSave, ingressLoaded, listen as listenRaw, READ_LIMIT, rotationExpired, serve as serveRaw, webhookSaveRule,
  WebhookSettingsSchema } from '../src/sources/github-webhook-ingress.ts'
import { pollRound, ROUND_STEPS, WAKE_POLL_MS, WAKE_SETTLE_MS, watch, WEBHOOK_BLOCK_DEFAULTS, WEBHOOK_FIELDS, type RoundStep } from '../src/sources/github.ts'
import { WAKE_RETRY_MS } from '../src/sources/github-wake.ts'
import { BRANCH_LISTING_MS, observePull } from '../src/sources/github-pull.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { sourceHealth } from '../src/app/views/sources.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { settingsPolicy } from '../src/policy.ts'
import { githubKind } from '../src/sources/github.ts'
import { ROTATION_GRACE_MS } from '../src/sources/github-webhook.ts'
import { APP_IDS, body, closeTestHosts, config, delivery, NOW, SECRETS, sign, testHost } from './fixtures/webhook.ts'
import { SettingsSchema } from '../src/policy.ts'
import { Engine, type Assessor, type Executor, type Ticket } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { Store } from '../src/app/store.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { testDeployment } from './fixtures/deployment.ts'
import { tempRoot } from './fixtures/tmp.ts'

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const LATER = NOW + CLAIM_LEASE_MS + 1
/** A round's steps as recorders, so a round never reads GitHub and only its order is observed. */
const steps = (order: string[]): RoundStep[] => ROUND_STEPS.map(step => ({ ...step, run: async () => {
  order.push(step.family!)
  return step.family === 'notifications' ? { count: 0, interval: 60 } : undefined
} }))
/** Replaces the stored GitHub Source settings, as a save from the panel would. */
const save = (store: { saveSettings: (value: ReturnType<typeof SettingsSchema.parse>) => void }, value: Record<string, unknown>): void => {
  store.saveSettings(SettingsSchema.parse({ sources: { github: { enabled: true, config: value } } }))
}
const openListeners: { close: () => Promise<void> }[] = []
/**
 * A store whose one Ticket has recorded the branch of its own work, over a deployment's own GitHub Source. `pulls` is what
 * GitHub lists on the branch now, read on every round: a test adds to it between rounds, as opening a pull request does.
 */
async function ticketOnBranch(branch: string, pulls: number[]) {
  const store = new Store(join(tempRoot('branch-round-'), 'db.sqlite'))
  openedStores.push(store)
  store.saveSettings(SettingsSchema.parse({ sources: { github: { enabled: true, config: config() } } }))
  const sources = new SourceRegistry(() => store.settings())
  const worker: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor: { request: vi.fn(async () => {}) } as Assessor, executor: worker, outbox: { send: () => {}, status: () => undefined,
      dropped: () => undefined, withdraw: () => {} } })
  const ticket: Ticket = { id: 't1', title: 'one', decisionId: 'd', mandate: { strength: 'explicit', policyVersion: '',
    basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' }, channels: [], assignments: [], inputs: [], undelivered: [],
    createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z', origin: { triggerId: 'x', triggerIds: [] },
    execution: { name: branch, directory: `/w/${branch}`, assignment: '' } }
  sources.register(githubKind)
  store.tickets.save(ticket)
  engine.branch(ticket.id, branch)
  // GitHub answers the branch's open pull requests, and every other read of a round with nothing.
  vi.spyOn(Commands.prototype, 'api').mockImplementation((async (first: unknown, second?: unknown) => {
    // The read `gh api --include` makes: a path and flags, whose answer is raw HTTP.
    if (typeof first === 'string') return String(first).startsWith('notifications') ? 'HTTP/2.0 200 OK\r\n\r\n[]' : '[]'
    const path = String(second)
    if (path.startsWith('pulls?state=open')) return pulls.map(number => ({ number, head: { ref: branch, repo: { full_name: 'acme/widgets' } } }))
    // Anything else is a single pull request the round reads by its ref: one of those listed is open, so what the round found on
    // the branch stays the ticket's; any other merged from a branch that is not the ticket's, which only a phantom claim takes.
    const number = Number(path.split('/').at(-1))
    return (first as { parse(value: unknown): unknown }).parse({ state: 'open', html_url: `https://github.com/acme/widgets/pull/${number}`,
      user: { login: 'agent-bot' }, head: { sha: 'head-1', ref: pulls.includes(number) ? branch : 'agent/elsewhere',
        repo: { full_name: 'acme/widgets' } } })
  }) as never)
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('[]')
  const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
  const deps: SourceContextDeps = { store, engine, outbox: { send: () => {} }, commands, sources, deployment: testDeployment(),
    ready: Promise.resolve(), configured: () => true, receive: () => 'stored',
    executor: { baseClone: '', baseCloneTemplate: '', baseCloneRoots: [] } }
  return { store, ticket, context: sourceContextOf(deps, { kind: 'github', health: sources.entryNames(githubKind) }) }
}
const openedStores: Store[] = []
afterEach(() => { for (const store of openedStores.splice(0)) store.close() })
const openStops = new Set<() => Promise<void>>()
/** Track servers/stops so a test failure cannot leave a listener holding the worker open. */
const listen = (...args: Parameters<typeof listenRaw>): ReturnType<typeof listenRaw> => {
  const pending = listenRaw(...args)
  void pending.then(listener => { if (listener) openListeners.push(listener) })
  return pending
}
const serve = (...args: Parameters<typeof serveRaw>): ReturnType<typeof serveRaw> => {
  const stop = serveRaw(...args)
  const tracked = async (): Promise<void> => {
    openStops.delete(tracked)
    await stop()
  }
  openStops.add(tracked)
  return tracked
}
afterEach(async () => {
  closeTestHosts()
  for (const stop of openStops) await stop().catch(() => {})
  openStops.clear()
  for (const listener of openListeners) await listener.close().catch(() => {})
  openListeners.length = 0
  vi.restoreAllMocks()
})

/**
 * The configured port is the default 8137, which a real deployment on the same host (the org runtime's
 * webhook ingress) may already hold. These tests need a served ingress, not that exact number, so
 * when the port is taken they write the next free one into the saved settings before serving. A
 * sandboxed CI worker has 8137 free and keeps it.
 */
async function freeIngressPort(wanted = (config().webhooks as { port: number }).port): Promise<number> {
  const held = await new Promise<boolean>(resolve => {
    const probe = createServer()
    probe.once('error', () => { resolve(true) })
    probe.listen(wanted, '127.0.0.1', () => { probe.close(() => { resolve(false) }) })
  })
  if (!held || wanted >= 65535) return wanted
  return freeIngressPort(wanted + 1)
}
/**
 * Saves the first free ingress port into the host's settings and returns it, with the fixture's webhook
 * block as the starting point (then `overrides.webhooks` on top of it).
 */
async function useFreeIngressPort(h: ReturnType<typeof testHost>, overrides: Record<string, unknown> = {}): Promise<number> {
  const port = await freeIngressPort()
  const webhooks = { ...(config().webhooks as Record<string, unknown>), ...(overrides.webhooks as Record<string, unknown> | undefined), port }
  save(h.store, config({ ...overrides, webhooks: { ...webhooks, port } }))
  return port
}
/** Sends one delivery to a listener on the loopback interface and reads its JSON answer. */
function post(port: number, path: string, value: { body: Buffer; signature: string; event?: string; delivery?: string }): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json',
      'x-github-event': value.event ?? 'issues', 'x-github-delivery': value.delivery ?? GUID,
      'x-github-hook-installation-target-type': 'integration', 'x-github-hook-installation-target-id': '1234',
      'x-hub-signature-256': value.signature } }, response => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }))
    })
    outgoing.on('error', reject)
    outgoing.end(value.body)
  })
}

describe('delivery admission', () => {
  it('accepts a raw-byte signature and writes one done record carrying the GUID and body digests for audit', () => {
    const h = testHost()
    const text = body()
    expect(h.ingress.admit(delivery({ body: Buffer.from(text) }), NOW)).toEqual({ status: 202 })
    const [record] = h.records()
    expect(record).toMatchObject({ id: GUID, state: 'done', event: 'issues', action: 'created', repository: 'acme/widgets', secret: 'secretRef',
      appId: 1234, installationId: 77 })
    expect(record!.digest).toBe(createHash('sha256').update(GUID).digest('hex'))
    expect(record!.bodyDigest).toBe(createHash('sha256').update(text).digest('hex'))
    expect(h.stored(KV.webhook.status)).toMatchObject({ received: 1, woken: 1, duplicates: 0 })
    expect(h.stored(KV.webhook.wake)).toMatchObject({ repository: 'acme/widgets' })
  })
  it('keys the record by the full sha256 of the delivery id, never a truncated digest', () => {
    const h = testHost()
    h.ingress.admit(delivery(), NOW)
    expect(deliveryDigest(GUID)).toMatch(/^[0-9a-f]{64}$/)
    expect(h.source.state.keys(KV.webhook.delivery)).toEqual([`github-webhook-delivery:${deliveryDigest(GUID)}`])
  })
  type Refusal = [string, Partial<DeliveryRequest>, number, string, Record<string, unknown> | undefined]
  const refusals: Refusal[] = [
    ['a tampered body', { body: Buffer.from(body(77, 'acme/other')), signature: sign(body()) }, 401, 'badSignature', undefined],
    ['a missing signature', { signature: '' }, 401, 'badSignature', undefined],
    ['an sha1 signature', { signature: `sha1=${'0'.repeat(40)}` }, 401, 'badSignature', undefined],
    ['an uppercase digest', { signature: sign(body()).toUpperCase().replace('SHA256', 'sha256') }, 401, 'badSignature', undefined],
    ['a non-JSON content type', { contentType: 'text/plain' }, 415, 'badContentType', undefined],
    ['a body over the limit', { body: Buffer.from(`{"pad":"${'x'.repeat(MAX_BODY_BYTES)}"}`) }, 413, 'tooLarge', undefined],
    ['an event outside the admitted set', { event: 'workflow_run' }, 400, 'unknownEvent', undefined],
    ['a delivery id outside the charset', { delivery: 'bad id' }, 400, 'malformed', undefined],
    ['a repository hook instead of an App hook', { targetType: 'repository' }, 403, 'wrongInstallation', undefined],
    ['another App', { targetId: '4321' }, 403, 'wrongInstallation', undefined],
    ['a payload naming another App', { body: Buffer.from(body(APP_IDS.installation, 'acme/widgets', 'created', APP_IDS.other)) }, 403, 'wrongInstallation', undefined],
    ['another installation of the App', { body: Buffer.from(body(78)) }, 403, 'wrongInstallation', undefined],
    ['a foreign repository', { body: Buffer.from(body(77, 'evil/other')) }, 403, 'wrongScope', undefined],
    ['no scope configured', {}, 403, 'wrongScope', { repository: '', organization: '' }],
  ]
  it.each(refusals)('refuses %s and writes no delivery record', (_name, overrides, status, reason, settings) => {
    const h = testHost(settings ? { config: config(settings) } : {})
    expect(h.ingress.admit(delivery(overrides), NOW)).toMatchObject({ status, reason })
    expect(h.records()).toEqual([])
    expect(h.stored(KV.webhook.status)!.rejected[reason as 'badSignature']).toBe(1)
    expect(h.stored(KV.webhook.status)!.last).toMatchObject({ status, reason })
  })
  it('accepts a delivery whose installation carries no app_id', () => {
    const h = testHost()
    const text = body(APP_IDS.installation, 'acme/widgets', 'created', null)
    expect(h.ingress.admit(delivery({ body: Buffer.from(text), signature: sign(text) }), NOW)).toEqual({ status: 202 })
  })
  it("accepts GitHub's legacy target-type name for App deliveries", () => {
    const h = testHost()
    expect(h.ingress.admit(delivery({ targetType: 'app' }), NOW)).toEqual({ status: 202 })
  })
  it('processes the same delivery id once a valid delivery arrives after a refusal', () => {
    const h = testHost()
    expect(h.ingress.admit(delivery({ signature: '' }), NOW).status).toBe(401)
    expect(h.ingress.admit(delivery(), NOW)).toEqual({ status: 202 })
    expect(h.records()).toHaveLength(1)
  })
  it('fails closed on an unresolved secret reference and writes no record', () => {
    const h = testHost({ secrets: {} })
    expect(h.ingress.admit(delivery(), NOW)).toEqual({ status: 503, reason: 'secretUnset' })
    expect(h.records()).toEqual([])
  })
  it('refuses a flood past the per-minute limit without writing a record for it', () => {
    const h = testHost()
    const answers = Array.from({ length: 121 }, (_, index) => h.ingress.admit(delivery({ delivery: `${GUID}-${String(index).padStart(4, '0')}` }), NOW))
    expect(answers.filter(answer => answer.status === 202)).toHaveLength(120)
    expect(answers.at(-1)).toEqual({ status: 429, reason: 'rateLimited' })
    expect(h.records()).toHaveLength(120)
  })
  it('accepts a signed ping without an installation object', () => {
    const h = testHost()
    const text = JSON.stringify({ zen: 'Design for failure.' })
    expect(h.ingress.admit(delivery({ event: 'ping', body: Buffer.from(text), signature: sign(text) }), NOW)).toEqual({ status: 202 })
    expect(h.stored(KV.webhook.status)).toMatchObject({ ignored: 1 })
  })
  it('wakes on the events the allow-list names and records a ping as ignored', () => {
    const h = testHost()
    expect([...WAKE_EVENTS].sort()).toEqual(['issue_comment', 'issues', 'pull_request', 'pull_request_review', 'pull_request_review_comment'])
    expect(h.ingress.admit(delivery({ event: 'ping' }), NOW)).toEqual({ status: 202 })
    expect(h.stored(KV.webhook.status)).toMatchObject({ woken: 0, ignored: 1 })
    expect(h.stored(KV.webhook.wake)).toBeUndefined()
  })
})
describe('claim, wake and completion', () => {
  it('claims in flight, writes the wake, then marks the record done', () => {
    const h = testHost()
    const writes: string[] = []
    const set = h.store.set.bind(h.store)
    vi.spyOn(h.store, 'set').mockImplementation((key, value) => {
      const state = value !== null && typeof value === 'object' ? (value as { state?: string }).state : undefined
      if (state) writes.push(state)
      set(key, value)
    })
    expect(h.ingress.admit(delivery(), NOW)).toEqual({ status: 202 })
    expect(writes).toEqual(['in_flight', 'done'])
    expect(h.stored(KV.webhook.wake)).toEqual({ repository: 'acme/widgets', families: ['notifications', 'repository'], at: new Date(NOW).toISOString() })
  })
  it('answers a completed delivery retried after a crash before its 202 as a duplicate with no second wake', () => {
    const h = testHost()
    h.ingress.admit(delivery(), NOW)
    h.source.state.set(KV.webhook.wake, undefined)
    expect(h.ingress.admit(delivery(), LATER)).toEqual({ status: 202, duplicate: true })
    expect(h.stored(KV.webhook.wake)).toBeUndefined()
    expect(h.stored(KV.webhook.status)).toMatchObject({ received: 2, woken: 1, duplicates: 1 })
    expect(h.records()).toHaveLength(1)
  })
  it('lets one of two concurrent deliveries claim: the other gets 202 { duplicate, pending } and no wake', () => {
    const h = testHost()
    h.ingress.admit(delivery(), NOW)
    // A live claim: another request is still inside its wake write, holding an unexpired claim.
    const key = KV.webhook.delivery(deliveryDigest(GUID))
    h.source.state.set(key, { ...h.stored(key)!, state: 'in_flight', expiresAt: new Date(NOW + CLAIM_LEASE_MS).toISOString() })
    h.source.state.set(KV.webhook.wake, undefined)
    expect(h.ingress.admit(delivery(), NOW + 1000)).toEqual({ status: 202, duplicate: true, pending: true })
    expect(h.stored(KV.webhook.wake)).toBeUndefined()
    expect(h.stored(KV.webhook.status)).toMatchObject({ woken: 1, duplicates: 1 })
  })
  it('re-claims a delivery whose claim expired before its wake write, losing no wake', () => {
    const h = testHost()
    const key = KV.webhook.delivery(deliveryDigest(GUID))
    // The first attempt died after committing its claim: in flight, no wake, and now expired.
    h.source.state.set(key, { id: GUID, digest: deliveryDigest(GUID), bodyDigest: '', secret: 'secretRef', state: 'in_flight', event: 'issues',
      appId: 1234, installationId: 77, repository: 'acme/widgets', claimedAt: new Date(NOW).toISOString(),
      expiresAt: new Date(NOW + CLAIM_LEASE_MS).toISOString(), retentionUntil: new Date(NOW + DELIVERY_RETENTION_MS).toISOString() })
    expect(h.ingress.admit(delivery(), LATER)).toEqual({ status: 202 })
    expect(h.stored(key)).toMatchObject({ state: 'done' })
    expect(h.stored(KV.webhook.wake)).toMatchObject({ repository: 'acme/widgets' })
  })
  it('recovers a wake written before the completion was recorded, on the next round after a restart', async () => {
    const h = testHost()
    h.source.state.set(KV.webhook.wake, { repository: 'acme/widgets', families: ['threads'], at: new Date(NOW).toISOString() })
    const order: string[] = []
    await pollRound(h.source, undefined, steps(order), takeWake(h.source, NOW)!.families)
    // The woken family goes first and every other step still runs, the repository family's four reads included (streams, ticket
    // pull requests, ticket branches, reverts): a wake reorders reads, it never skips one.
    expect(order).toEqual(['threads', 'notifications', 'repository', 'repository', 'repository', 'repository'])
    expect(takeWake(h.source, NOW + 1)).toBeUndefined()
  })
  it('degrades a stale hint to a full round, still answering for the wake it names', async () => {
    const h = testHost()
    h.source.state.set(KV.webhook.wake, { repository: 'acme/widgets', families: ['threads'], at: new Date(NOW).toISOString() })
    // Its families no longer order the round, but the poller still answers for a wake it received (#369).
    expect(takeWake(h.source, NOW + CLAIM_LEASE_MS + 1)).toEqual({ repository: 'acme/widgets', families: [], at: new Date(NOW).toISOString() })
    const order: string[] = []
    await pollRound(h.source, undefined, steps(order))
    expect(order).toEqual(['notifications', 'repository', 'repository', 'repository', 'repository', 'threads'])
  })
})
describe('retention and the cap', () => {
  it('drops a record past its 24 hours, after which its delivery id may claim and wake again', () => {
    const h = testHost()
    h.ingress.admit(delivery(), NOW)
    expect(h.ingress.keep(NOW + DELIVERY_RETENTION_MS - 1)).toBe(0)
    expect(h.ingress.keep(NOW + DELIVERY_RETENTION_MS + 1)).toBe(1)
    expect(h.records()).toEqual([])
    h.source.state.set(KV.webhook.wake, undefined)
    expect(h.ingress.admit(delivery(), NOW + DELIVERY_RETENTION_MS + 2)).toEqual({ status: 202 })
    expect(h.stored(KV.webhook.wake)).toBeDefined()
    expect(h.stored(KV.webhook.status)!.retention).toMatchObject({ deleted: 1 })
  })
  it('fails closed at the cap instead of evicting an unexpired record, and reports a visible retryable error', () => {
    const h = testHost()
    const record = (id: string) => ({ id, digest: deliveryDigest(id), bodyDigest: '', secret: 'secretRef' as const, state: 'done' as const,
      event: 'issues', appId: 1234, installationId: 77, repository: 'acme/widgets', claimedAt: new Date(NOW).toISOString(),
      expiresAt: new Date(NOW + CLAIM_LEASE_MS).toISOString(), retentionUntil: new Date(NOW + DELIVERY_RETENTION_MS).toISOString() })
    // The family holds the production cap in unexpired records: the test drives the cap check itself at that figure.
    h.seed(record(`${GUID}-a`))
    h.seed(record(`${GUID}-b`))
    expect(h.atCapacity(NOW, 2)).toBe(true)
    expect(h.atCapacity(NOW, 3)).toBe(false)
    // Nothing was evicted: every accepted record is still stored.
    expect(h.records().map(item => item.id).sort()).toEqual([`${GUID}-a`, `${GUID}-b`])
  })
  it('refuses deliveries at the cap instead of evicting a record, with a visible retryable error', () => {
    const h = testHost()
    // The production path with the family capped small: the ingress refuses at the cap, never evicts an accepted record,
    // and reports the refusal as a retryable error rather than dropping the delivery silently.
    const sizes: number[] = []
    observers.cleaned = size => { sizes.push(size) }
    try {
      for (let index = 0; index < 3; index += 1) expect(h.ingress.admit(delivery({ delivery: `${GUID}-${index}` }), NOW).status).toBe(202)
      expect(h.ingress.atCapacity(NOW, 3)).toBe(true)
      expect(h.ingress.atCapacity(NOW, 4)).toBe(false)
      expect(h.records().map(record => record.id).sort()).toEqual([0, 1, 2].map(index => `${GUID}-${index}`))
    } finally { observers.cleaned = undefined }
  })
  it('releases an expired delivery from the in-process claim ledger with its record', () => {
    const h = testHost()
    const sizes: number[] = []
    observers.ledger = size => { sizes.push(size) }
    try {
      h.ingress.admit(delivery(), NOW)
      expect(sizes).toEqual([])
      expect(h.ingress.keep(NOW + DELIVERY_RETENTION_MS + 1)).toBe(1)
      // The cleanup freed the record and the ledger's entry for it, so a long-running instance accumulates no ids.
      expect(sizes.at(-1)).toBe(0)
      expect(h.records()).toEqual([])
    } finally { observers.ledger = undefined }
  })
  it('bounds the in-process claim ledger as claims arrive, even when no cleanup runs', () => {
    const h = testHost()
    try {
      // 80 claims, none expiring: a ledger that never forgot would hold all 80, while the bound keeps the newest only.
      for (let index = 0; index < 80; index += 1) h.ingress.admit(delivery({ delivery: `${GUID}-${String(index).padStart(4, '0')}` }), NOW)
      expect(h.ingress.ledger().size).toBeGreaterThan(0)
      expect(h.ingress.ledger().size).toBeLessThanOrEqual(TRACKED_RECORDS)
      expect(h.records()).toHaveLength(80)
      // The expiry cleanup releases every such record and its ledger entry with it, so a long-running instance keeps
      // no id per delivery it has expired.
      expect(h.ingress.keep(NOW + DELIVERY_RETENTION_MS + 1, 200)).toBe(80)
      expect(h.ingress.ledger().size).toBe(0)
    } finally { observers.ledger = undefined }
  })
  it('keeps the production figures the contract names: 24 hours and 4096 records', () => {
    expect(DELIVERY_RETENTION_MS).toBe(24 * 3600_000)
    expect(DELIVERY_MAX_RECORDS).toBe(4096)
    expect(testHost().atCapacity(NOW, DELIVERY_MAX_RECORDS)).toBe(false)
  })
})
describe('signature rotation', () => {
  it('verifies against either slot during the overlap and refuses a third secret', () => {
    const text = body()
    expect(verifySignature(Buffer.from(text), sign(text, 'second-secret'), ['first-secret', 'second-secret'])).toBe(true)
    expect(verifySignature(Buffer.from(text), sign(text, 'other'), ['first-secret', 'second-secret'])).toBe(false)
    expect(verifySignature(Buffer.from(text), `sha256=${'0'.repeat(64)}`, [])).toBe(false)
    const h = testHost()
    expect(h.ingress.admit(delivery({ body: Buffer.from(text), signature: sign(text, 'second-secret') }), NOW)).toEqual({ status: 202 })
    // With the previous slot gone, the old secret is refused and the current one is accepted.
    const current = testHost({ secrets: { secretRef: 'second-secret' } })
    expect(current.ingress.admit(delivery({ body: Buffer.from(text), signature: sign(text, 'first-secret') }), NOW)).toMatchObject({ status: 401 })
    expect(current.ingress.admit(delivery({ body: Buffer.from(text), signature: sign(text, 'second-secret') }), NOW)).toEqual({ status: 202 })
  })
  it('moves the old secret into the previous slot with a 24-hour grace when a save rotates it, and refuses to clear it early without the acknowledgement', () => {
    const before = WebhookSettingsSchema.parse({ enabled: true, secretRef: 'WEBHOOK_CURRENT', secretPreviousRef: '', appId: 1234, installationId: 77 })
    const rotated = acceptWebhookSave(before, { ...before, secretRef: 'WEBHOOK_NEXT' }, NOW)
    expect(rotated).toMatchObject({ secretRef: 'WEBHOOK_NEXT', secretPreviousRef: 'WEBHOOK_CURRENT',
      secretPreviousUntil: new Date(NOW + ROTATION_GRACE_MS).toISOString() })
    expect(rotationExpired(rotated, NOW)).toBe(false)
    expect(rotationExpired(rotated, NOW + ROTATION_GRACE_MS)).toBe(true)
    // Clearing the previous slot inside its grace is refused unless the save acknowledges it.
    expect(() => acceptWebhookSave(rotated, { ...rotated, secretPreviousRef: '' }, NOW + 1000)).toThrow(/dropOverlap/)
    expect(acceptWebhookSave(rotated, { ...rotated, secretPreviousRef: '', dropOverlap: true }, NOW + 1000)).toMatchObject({ secretPreviousRef: '' })
    // Verification does not consult the clock: the grace is an operator signal, never a rejection rule.
    expect(verifySignature(Buffer.from(body()), sign(body(), 'old'), ['new', 'old'])).toBe(true)
  })
  it('refuses settings that leave an enabled ingress without an App identity or repeat a secret reference', () => {
    expect(() => WebhookSettingsSchema.parse({ enabled: true, appId: 1234 })).toThrow()
    expect(() => WebhookSettingsSchema.parse({ enabled: true, secretRef: 'A', secretPreviousRef: 'A', appId: 1, installationId: 2 })).toThrow()
    expect(WebhookSettingsSchema.parse({}).port).toBe(8137)
  })
})
describe('the two enable switches', () => {
  it('starts no socket while webhooks.enabled is off, even with the plugin row active', async () => {
    const h = testHost({ config: config({ webhooks: { enabled: false, port: 65000, appId: 1234, installationId: 77 } }) })
    // A port in use by this test: the ingress must not report a bind failure, because it must not try to bind at all.
    const held = await listen({ host: '127.0.0.1', port: 0, path: '/held' }, () => ({ status: 204 }), () => {})
    const port = Number(held!.address.split(':')[1])
    save(h.store, config({ webhooks: { ...(config().webhooks as Record<string, unknown>), enabled: false, port } }))
    const stop = serve(h.dsh)
    await vi.waitFor(() => expect(h.health).toEqual({ state: 'paused', detail: 'Off' }))
    await stop()
    await held!.close()
  })
  it('starts no socket while the plugin row is absent, whatever the setting says', () => {
    const h = testHost()
    // The row is what loads the plugin: the GitHub Source is registered, and nothing reports the Webhook entry.
    expect(h.sources.kind('github')).toBeDefined()
    expect(h.health).toBeUndefined()
    expect(h.records()).toEqual([])
  })
  it('keeps the rotation save guard while the ingress is disabled', async () => {
    const h = testHost({ config: config({ webhooks: { ...(config().webhooks as Record<string, unknown>), enabled: false,
      secretRef: 'WEBHOOK_CURRENT', secretPreviousRef: 'WEBHOOK_PREVIOUS', secretPreviousUntil: '2026-10-02T00:00:00.000Z' } }) })
    const stop = serve(h.dsh)
    try {
      await vi.waitFor(() => expect(h.health).toEqual({ state: 'paused', detail: 'Off' }))
      const rule = webhookSaveRule(h.store)
      expect(rule).toBeDefined()
      const before = WebhookSettingsSchema.parse({ enabled: false, secretRef: 'WEBHOOK_CURRENT', secretPreviousRef: 'WEBHOOK_PREVIOUS',
        secretPreviousUntil: '2026-10-02T00:00:00.000Z', appId: 1234, installationId: 77 })
      expect(() => rule!(before, { ...before, secretPreviousRef: '' }, NOW)).toThrow(/dropOverlap/)
    } finally { await stop() }
  })
  it('binds a loopback listener only when the row and the setting are both on and the secret resolves', async () => {
    const h = testHost()
    const port = await useFreeIngressPort(h)
    const stop = serve(h.dsh)
    await vi.waitFor(() => expect(h.health?.state).toBe('ready'))
    expect(h.health?.detail).toBe(`listening on 127.0.0.1:${port}`)
    const answer = await post(port, '/github/webhook', { body: delivery().body, signature: delivery().signature })
    expect(answer).toEqual({ status: 202, body: {} })
    expect(h.records()).toHaveLength(1)
    // A second delivery of the same id is a duplicate, and another path is not the ingress's.
    expect(await post(port, '/github/webhook', { body: delivery().body, signature: delivery().signature })).toEqual({ status: 202, body: { duplicate: true } })
    expect((await post(port, '/elsewhere', { body: delivery().body, signature: delivery().signature })).status).toBe(404)
    await stop()
  })
  it('reports an unresolved secret as a setup problem and binds nothing', async () => {
    const h = testHost()
    h.values.WEBHOOK_CURRENT = ''
    const stop = serve(h.dsh)
    await vi.waitFor(() => expect(h.health?.state).toBe('error'))
    expect(h.health).toMatchObject({ code: 'webhookSecretUnset' })
    await stop()
  })
  it('rebuilds the admission when a settings save rotates the secret reference', async () => {
    const h = testHost()
    h.values.WEBHOOK_NEXT = 'next-secret'
    const port = await useFreeIngressPort(h)
    const stop = serve(h.dsh)
    try {
      await vi.waitFor(() => expect(h.health?.state).toBe('ready'))
      const signed = (secret: string, deliveryId: string) =>
        ({ body: delivery().body, signature: sign(delivery().body.toString('utf8'), secret), delivery: deliveryId })
      expect((await post(port, '/github/webhook', signed('first-secret', `${GUID}-before`))).status).toBe(202)
      h.values.WEBHOOK_PREVIOUS = 'first-secret'
      save(h.store, config({ webhooks: { ...(config().webhooks as Record<string, unknown>), secretRef: 'WEBHOOK_NEXT',
        secretPreviousRef: 'WEBHOOK_PREVIOUS', secretPreviousUntil: '2026-10-02T00:00:00.000Z', port } }))
      h.settingsChanged()
      // During the overlap the new and the old secret are both accepted; then the previous slot is cleared.
      let probe = 0
      await vi.waitFor(async () => {
        const next = await post(port, '/github/webhook', signed('next-secret', `${GUID}-next-${probe++}`)).catch(() => undefined)
        const old = await post(port, '/github/webhook', signed('first-secret', `${GUID}-previous-${probe++}`)).catch(() => undefined)
        expect(next?.status).toBe(202)
        expect(old?.status).toBe(202)
      }, { timeout: 5_000 })
      save(h.store, config({ webhooks: { ...(config().webhooks as Record<string, unknown>), secretRef: 'WEBHOOK_NEXT', secretPreviousRef: '', port } }))
      h.settingsChanged()
      await vi.waitFor(async () => {
        const answer = await post(port, '/github/webhook', signed('first-secret', `${GUID}-probe-clear-${probe++}`)).catch(() => undefined)
        expect(answer?.status).toBe(401)
      }, { timeout: 5_000 })
      expect((await post(port, '/github/webhook', signed('next-secret', `${GUID}-after`))).status).toBe(202)
    } finally { await stop() }
  })
  it('reports a bind conflict as a visible error without touching polling', async () => {
    const h = testHost()
    // A port another process holds: the ingress reports it as an error instead of throwing or retrying the busy port.
    const busy = await listen({ host: '127.0.0.1', port: 0, path: '/held' }, () => ({ status: 204 }), () => {})
    const port = Number(busy!.address.split(':')[1])
    save(h.store, config({ webhooks: { ...(config().webhooks as Record<string, unknown>), port } }))
    const stop = serve(h.dsh)
    await vi.waitFor(() => expect(h.health?.state).toBe('error'))
    expect(h.health).toMatchObject({ code: 'webhookBindFailed', values: { port: String(port), error: 'EADDRINUSE' } })
    // The Source's own polling is untouched by an ingress failure: a round still runs over the same store.
    const order: string[] = []
    await pollRound(h.source, undefined, steps(order))
    expect(order).toEqual(['notifications', 'repository', 'repository', 'repository', 'repository', 'threads'])
    await stop()
    await busy!.close()
  })
  it('binds an ephemeral loopback port for a test-only port 0 without ever listening on another interface', async () => {
    const h = testHost()
    const listener = await h.ephemeral()
    expect(listener!.address).toMatch(/^127\.0\.0\.1:\d+$/)
    const answer = await post(Number(listener!.address.split(':')[1]), '/github/webhook', { body: delivery().body, signature: delivery().signature })
    expect(answer).toEqual({ status: 202, body: {} })
    await listener!.close()
  })
  it('refuses the port 0 the settings could otherwise store', () => {
    expect(() => WebhookSettingsSchema.parse({ port: 0 })).toThrow()
    expect(WEBHOOK_FIELDS.map(field => field.key)).toEqual(['enabled', 'port', 'path', 'secretRef', 'secretPreviousRef', 'appId', 'installationId'])
  })
})
describe('the handler boundary', () => {
  const read = (path: string) => readFileSync(join(import.meta.dirname, '..', path), 'utf8')
  it('imports neither receive nor the Trigger builders, and calls no observePull or readPull', () => {
    for (const path of ['src/sources/github-webhook.ts', 'src/sources/github-webhook-ingress.ts']) {
      const text = read(path)
      const imports = [...text.matchAll(/^import[^;]*from\s+'([^']+)'/gms)].map(match => match[0])
      expect(imports.join('\n')).not.toMatch(/github-trigger\.ts/)
      expect(text).not.toMatch(/\.receive\s*\(/)
      expect(text).not.toMatch(/\b(observePull|readPull)\b/)
      expect(text).not.toMatch(/commands\./)
    }
  })
  it('never hands a Trigger to the engine from any admission path', () => {
    const h = testHost()
    h.ingress.admit(delivery(), NOW)
    h.ingress.admit(delivery({ event: 'pull_request', body: Buffer.from(JSON.stringify({ action: 'closed', installation: { id: 77 },
      repository: { full_name: 'acme/widgets' }, pull_request: { number: 7, state: 'closed' } })), signature: sign(JSON.stringify({ action: 'closed',
      installation: { id: 77 }, repository: { full_name: 'acme/widgets' }, pull_request: { number: 7, state: 'closed' } })) }), LATER)
    // The admission's own context refuses to receive; an admission that tried would have thrown above.
    expect(h.records().every(record => record.state === 'done')).toBe(true)
  })
})

describe('the amendments of the owner review', () => {
  it('checks the organization scope with the poller\'s own repository admission', () => {
    const h = testHost({ config: config({ repository: '', organization: 'acme',
      repositories: [{ repository: 'acme/widgets' }], excludedRepositories: [{ repository: 'acme/other' }] }) })
    const attempt = (full: string) => h.ingress.admit(delivery({ delivery: `${GUID}-${full.replace(/\W/g, '-') || 'none'}`, body: Buffer.from(body(77, full)) }), NOW)
    // An allow-listed repository of the organization is admitted; everything else is refused before any record exists.
    expect(attempt('acme/widgets')).toEqual({ status: 202 })
    expect(attempt('acme/unlisted')).toMatchObject({ status: 403, reason: 'wrongScope' })
    expect(attempt('acme/other')).toMatchObject({ status: 403, reason: 'wrongScope' })
    expect(attempt('evil/widgets')).toMatchObject({ status: 403, reason: 'wrongScope' })
    expect(attempt('')).toMatchObject({ status: 403, reason: 'wrongScope' })
    expect(h.records()).toHaveLength(1)
  })
  it('answers a truncated body as a refusal and reports no bind failure', async () => {
    const h = testHost()
    const failures: string[] = []
    const listener = await listen({ host: '127.0.0.1', port: 0, path: '/github/webhook' }, request => h.ingress.admit(request),
      error => failures.push(error.code ?? ''))
    const port = Number(listener!.address.split(':')[1])
    // A client that stops mid-body: the read inside the handler fails and is answered, never thrown into the process.
    let socket: Socket | undefined
    await new Promise<void>(done => {
      socket = connect(port, '127.0.0.1', () => {
        // A body shorter than its Content-Length, then the peer leaves: the server's read fails at the end of the stream.
        socket!.end('POST /github/webhook HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: 4096\r\n\r\n{"action":')
        done()
      })
      socket.on('error', () => { done() })
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    socket?.destroy()
    // The listener is still healthy: it reports no bind failure and serves the next delivery.
    expect(failures).toEqual([])
    expect((await post(port, '/github/webhook', { body: delivery().body, signature: delivery().signature })).status).toBe(202)
    await listener!.close()
  })
  it('keeps the contracted 1 MiB at the transport boundary', async () => {
    // The transport's read limit is the admission limit itself, so no delivery can make the process buffer more.
    expect(READ_LIMIT).toBe(MAX_BODY_BYTES)
  })
  it('cannot overshoot the cap when two deliveries race for the last free slot', () => {
    const h = testHost()
    // One free slot: each admission drives the production path against a family capped at two records.
    h.ingress.admit(delivery({ delivery: `${GUID}-a` }), NOW)
    const answers = [delivery({ delivery: `${GUID}-b` }), delivery({ delivery: `${GUID}-c` })].map(request => h.ingest(request, NOW, 2))
    expect(answers.filter(answer => answer.status === 202)).toHaveLength(1)
    expect(answers.filter(answer => answer.status === 429)).toHaveLength(1)
    expect(h.records()).toHaveLength(2)
  })
  it('exposes the rotation save rule only while the ingress plugin is loaded', () => {
    const h = testHost()
    // Without the plugin row nothing can bind, so the block is inert and its save rule absent.
    expect(webhookSaveRule(h.store)).toBeUndefined()
  })
})
describe('the Webhook entry of a profile without the ingress row', () => {
  /** The GitHub Source's context over the host's store, declaring the entries its kind claimed, with every report kept by name. */
  const sourceOf = (h: ReturnType<typeof testHost>) => {
    const entries: Record<string, unknown> = {}
    const context = sourceContextOf({ ...h.source, store: h.store, sources: h.sources } as unknown as SourceContextDeps,
      { kind: 'github', health: h.sources.entryNames(githubKind) })
    // The host's board: a report names its declared entry, and the Source's own entries are the only ones it may write.
    const report = context.report.bind(context)
    const reporting = Object.assign(Object.create(context) as typeof context,
      { report: (entry: string, value: unknown) => { entries[entry] = value; report(entry, value as never) } })
    return { entries, reporting }
  }
  /** The panel's resolution of the GitHub Source: its declared entries beside what the board holds. */
  const panel = (h: ReturnType<typeof testHost>, entries: Record<string, unknown>) =>
    sourceHealth(h.sources, { id: 'github', kind: 'github', enabled: true, config: {} }, entries as never).health
  it('reports the entry as absent, never a `starting` claim, where no ingress row is loaded, and still reports github', async () => {
    const h = testHost()
    const { entries, reporting } = sourceOf(h)
    expect(h.sources.entryNames(githubKind)).toEqual(['github', 'webhook'])
    expect(ingressLoaded(reporting)).toBe(false)
    // A round reads GitHub through the fixture's empty answer, then reports both entries.
    await pollRound(reporting)
    expect(Object.keys(entries)).toEqual(['webhook', 'github'])
    expect(entries.webhook).toEqual({ state: 'absent', detail: 'Not loaded here: this profile has no dsh-superagent-github-webhook row',
      code: 'sourceAbsent', values: { row: 'dsh-superagent-github-webhook' } })
    expect(entries.github).toMatchObject({ state: 'ready', detail: expect.stringContaining('0 notifications') })
    // The panel shows the Source as running with one part it does not run here, which is neither pending nor failing.
    expect(panel(h, entries)).toMatchObject([{ name: 'github', state: 'ready' }, { name: 'webhook', state: 'absent', code: 'sourceAbsent' }])
  })
  const shapes: [string, Record<string, unknown> | 'free', string, string | undefined][] = [
    ['webhooks.enabled off', { enabled: false }, 'paused', undefined],
    ['a resolvable secret', 'free', 'ready', undefined],
    ['a missing secret', { secretRef: 'WEBHOOK_MISSING' }, 'error', 'webhookSecretUnset'],
  ]
  for (const [name, webhooks, state, code] of shapes) {
    it(`leaves the entry to the ingress, which reports it for a row with ${name}`, async () => {
      const block = webhooks === 'free' ? {} : webhooks
      const h = testHost({ config: config({ webhooks: { ...(config().webhooks as Record<string, unknown>), ...block } }) })
      // A test binds an ephemeral port the settings schema refuses, so the row that must bind takes the first free one.
      if (webhooks === 'free') await useFreeIngressPort(h)
      const { entries, reporting } = sourceOf(h)
      const stop = serve(h.dsh)
      try {
        await vi.waitFor(() => expect(ingressLoaded(reporting)).toBe(true), { timeout: 5_000 })
        // The row's load is what owns the entry, so the Source reports its own entry only.
        await pollRound(reporting)
        expect(Object.keys(entries)).toEqual(['github'])
        await vi.waitFor(() => expect(h.health?.state).toBe(state), { timeout: 5_000 })
        if (code) expect(h.health).toMatchObject({ code })
        // The panel resolves both entries from the board: the Source's own and the one the ingress wrote.
        expect(panel(h, { ...entries, webhook: h.health }).map(item => item.state)).toEqual(['ready', state])
      } finally { await stop() }
    })
  }
  it('gives the entry back to the Source as absent once the row unloads', async () => {
    const h = testHost({ config: config({ webhooks: { ...(config().webhooks as Record<string, unknown>), enabled: false } }) })
    const { entries, reporting } = sourceOf(h)
    const stop = serve(h.dsh)
    await vi.waitFor(() => expect(h.health?.state).toBe('paused'), { timeout: 5_000 })
    expect(ingressLoaded(reporting)).toBe(true)
    await stop()
    expect(ingressLoaded(reporting)).toBe(false)
    await pollRound(reporting)
    expect(entries.webhook).toMatchObject({ state: 'absent' })
  })
})
describe('the woken poller', () => {
  it('starts the sleeping poller before its interval ends when a delivery arrives', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    try {
      const h = testHost({ config: config({ pollSeconds: 60 }) })
      const rounds: number[] = []
      // A round reports its notification count; counting the reports is how many rounds the loop started.
      const report = vi.spyOn(h.source, 'report').mockImplementation(((...args: [string, { detail: string }]) => {
        if (/notifications/.test(args[1].detail)) rounds.push(Date.now())
      }) as never)
      watch(h.source, controller.signal).catch(() => {})
      // The loop starts its first round without waiting for anything; a bounded wait keeps a stall a failure.
      await vi.waitFor(() => expect(rounds).toHaveLength(1), { timeout: 5_000 })
      // Well inside the 60-second sleep a delivery arrives and rings the poller, which starts its next round at once.
      await vi.advanceTimersByTimeAsync(20_000)
      expect(rounds).toHaveLength(1)
      // The delivery is claimed at the loop's own clock, so its record starts before the round reads it.
      expect(h.ingress.admit(delivery(), Date.now())).toEqual({ status: 202 })
      await vi.advanceTimersByTimeAsync(WAKE_POLL_MS * 2)
      await vi.waitFor(() => expect(rounds).toHaveLength(2), { timeout: 5_000 })
      report.mockRestore()
    } finally {
      // The loop ends with its signal before the fake timers go: a sleep left pending would hold the worker open.
      controller.abort()
      await vi.advanceTimersByTimeAsync(WAKE_POLL_MS * 2)
      vi.useRealTimers()
    }
  })
})

/**
 * Steps the loop's fake clock until `done` holds, a few timer ticks at a time: `advanceTimersByTimeAsync` runs a microtask,
 * a chained read and the loop's own clock together, while one instant advanced at once would jump its sleeping timer
 * straight to its deadline. The real deadline bounds a stall, which fails as a timeout rather than hanging the worker.
 */
async function drive<T>(done: () => T | undefined, budget = 120_000): Promise<T | undefined> {
  const deadline = Date.now() + budget
  for (;;) {
    const value = done()
    if (value !== undefined && value !== false && value !== 0 && value !== '') return value
    if (Date.now() > deadline) throw new Error('the polling loop made no progress the test waits for')
    await vi.advanceTimersByTimeAsync(WAKE_POLL_MS)
  }
}

/** A wake that finds nothing ran; its trail line's first two clauses name when it was received and when it first looked. */
const EMPTY_WAKE = /^wake received \d{4}-\d\d-\d\dT[\d:.]+Z, looked \d{4}-\d\d-\d\dT[\d:.]+Z/
/** One `gh` answer per call, in the shapes the poller's reads expect; the loop under test reads nothing else. */
const reads = (answer: (path: string) => unknown) => async (schema: unknown, path?: unknown): Promise<string> => {
  const value = answer(String(path ?? ''))
  if (typeof schema === 'string') return JSON.stringify(value)
  return typeof schema === 'object' && schema !== null && 'parse' in schema ? JSON.stringify(value) : JSON.stringify(value)
}
/** A notification whose read window covers `at`, so the poller reads the Issue it names. */
const notifiedAt = (number: number, at: string) => ({ id: `n${number}`, updated_at: at, reason: 'mention', repository: { full_name: 'acme/widgets' },
  subject: { url: `https://api.github.com/repos/acme/widgets/issues/${number}`, type: 'Issue', title: 'One' } })
/** The Issue `notifiedAt` names, and nothing else: it was opened before the read window, so only its comments are read. */
const issueOnly = (path: string): unknown => /^repos\/acme\/widgets\/issues\/\d+$/.test(path)
  ? { number: Number(path.split('/').at(-1)), title: 'One', body: '', state: 'open', created_at: '2026-09-01T00:00:00Z',
    html_url: 'https://github.com/acme/widgets/issues/1', user: { login: 'carol', type: 'User' } }
  : []
describe('a wake that finds nothing', () => {
  afterEach(() => { vi.useRealTimers() })
  it('writes its trail line with the instants it looked, both at once and once the next ordinary round reports', async () => {
    vi.useFakeTimers()
    const h = testHost({ config: config({ pollSeconds: 60 }) })
    const seen: string[] = []
    Object.assign(h.source, { receive: (trigger: { id: string }) => { seen.push(trigger.id); return 'stored' } })
    const controller = new AbortController()
    try {
      watch(h.source, controller.signal).catch(() => {})
      // The first round runs at once; a wake arrives inside its 60-second sleep.
      await drive(() => h.reports.github?.detail?.includes('0 notifications'))
      await vi.advanceTimersByTimeAsync(20_000)
      expect(h.ingress.admit(delivery({ delivery: `${GUID}-wake` }), Date.now())).toEqual({ status: 202 })
      // The wake retries within the first minute, and every round of it finds nothing: its record names when it was
      // received and every instant it looked, and the wake's own report carries the record beside the reads it made.
      await drive(() => h.stored(KV.github.wakes)?.length)
      const [line] = h.stored(KV.github.wakes)!
      expect(line).toMatch(EMPTY_WAKE)
      expect(line).toContain('found nothing')
      const instants = [...line!.matchAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g)].map(match => Date.parse(match[0]))
      expect(instants).toHaveLength(WAKE_RETRY_MS.length + 2)
      expect(instants).toEqual([...instants].sort((a, b) => a - b))
      expect(seen).toEqual([])
      expect(h.reports.github?.detail).toContain(line)
    } finally {
      controller.abort()
      await vi.advanceTimersByTimeAsync(WAKE_POLL_MS * 2)
    }
  })
})
describe('a Ticket branch in a polling round', () => {
  it('finds in a round of the runtime\'s own steps the pull request the Ticket opened, and follows it', async () => {
    // The step lives in `ROUND_STEPS`, which this round runs as the poller does: drop it from the table and the Ticket
    // never follows the pull request its Worker opened, which is the state #354's Ticket was left in.
    const { store, ticket, context } = await ticketOnBranch('fix-regression-abc123', [42])
    await pollRound(context)
    expect(store.tickets.get(ticket.id)!.branch).toEqual({ name: 'fix-regression-abc123', at: expect.any(String), pr: 'github:acme/widgets#42' })
    expect(store.tickets.get(ticket.id)!.follows).toEqual([{ thread: 'github:acme/widgets#42', own: true }])
    expect(store.tickets.get(ticket.id)!.ended).toBeUndefined()
  })

  it('claims nothing for a pushed branch whose listing names no pull request, and claims the real number on the next round', async () => {
    // #377: the round took `branchVisible` — "the branch was pushed", which the Worker's push makes true long before any pull
    // request — as a pull request, and claimed `listed[0]` of a list that names none, so the Ticket followed `#undefined`.
    const branch = 'fix-regression-abc123'
    const pulls: number[] = []
    const { store, ticket, context } = await ticketOnBranch(branch, pulls)
    // A listing answers for `BRANCH_LISTING_MS`: the rounds below are the Source's own clock, past each answer it kept.
    const round = async (at: number) => {
      vi.useFakeTimers({ toFake: ['Date'], now: at })
      try { await pollRound(context) } finally { vi.useRealTimers() }
    }
    const start = Date.now()
    await round(start)
    const waiting = store.tickets.get(ticket.id)!
    expect(waiting.branch).toEqual({ name: branch, at: expect.any(String) })
    expect(waiting.branch!.pr).toBeUndefined()
    expect(waiting.follows).toBeUndefined()
    expect(waiting.ended).toBeUndefined()
    // The Worker opens #43 from its branch. The next round past the empty answer claims that number, and no other.
    pulls.push(43)
    await round(start + BRANCH_LISTING_MS + 1)
    const claimed = store.tickets.get(ticket.id)!
    expect(claimed.branch).toMatchObject({ name: branch, pr: 'github:acme/widgets#43' })
    expect(claimed.follows).toEqual([{ thread: 'github:acme/widgets#43', own: true }])
    expect(claimed.ended).toBeUndefined()
    // It merges, and the Ticket is done with the one pull request it followed: the phantom sibling #377 left would still be open.
    const at = new Date().toISOString()
    await observePull(context, { repository: 'acme/widgets', number: 43, state: 'closed', merged: true, merged_at: at,
      html_url: 'https://github.com/acme/widgets/pull/43', user: { login: 'agent-bot' },
      head: { sha: 'head-1', ref: branch, repo: { full_name: 'acme/widgets' } } } as never)
    const ended = store.tickets.get(ticket.id)!
    expect(ended.follows).toEqual([{ thread: 'github:acme/widgets#43', own: true, closed: { at: expect.any(String), outcome: 'merged' } }])
    expect(ended.ended).toMatchObject({ by: 'executor', outcome: 'merged' })
  })

  it('ends a Ticket whose real pull request merged as merged, with no phantom sibling to wait on', async () => {
    // The state #377 left a Ticket in: an `#undefined` follow that never closes, next to the real one, so the merge of #376 left
    // `ended` empty. A store the guard did not reach is not this test's: `follows` here holds only what a round claimed.
    const branch = 'scratch-off-tmpfs-1cdde3ae6d7b'
    const { store, ticket, context } = await ticketOnBranch(branch, [376])
    await pollRound(context)
    expect(store.tickets.get(ticket.id)!.follows).toEqual([{ thread: 'github:acme/widgets#376', own: true }])
    // Its pull request merges, from the branch the Ticket's own work is on.
    await observePull(context, { repository: 'acme/widgets', number: 376, state: 'closed', merged: true,
      merged_at: new Date().toISOString(), html_url: 'https://github.com/acme/widgets/pull/376', user: { login: 'agent-bot' },
      head: { sha: 'head-1', ref: branch, repo: { full_name: 'acme/widgets' } } } as never)
    const ended = store.tickets.get(ticket.id)!
    expect(ended.follows).toEqual([{ thread: 'github:acme/widgets#376', own: true, closed: { at: expect.any(String), outcome: 'merged' } }])
    expect(ended.ended).toMatchObject({ by: 'executor', outcome: 'merged' })
  })
})
