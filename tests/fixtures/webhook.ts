/**
 * Fixture for the webhook ingress tests: the real `SourceRegistry`, the registry-shaped `SourceContext` an admission
 * reads, the Webhook context the plugin reports into, a delivery builder with a valid signature, and a DSH-shaped context
 * the plugin loads in. It depends on source modules only, so it never loads the application graph beside a runtime test.
 */
import { createHmac } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'
import { Store } from '../../src/app/store.ts'
import type { ApiKeyRecord } from '@deepseek-ai/dsh-credentials'
import { KV, type Key } from '../../src/kv.ts'
import { SettingsSchema } from '../../src/policy.ts'
import { githubKind, WEBHOOK_BLOCK_DEFAULTS, webhookAdmission } from '../../src/sources/github.ts'
import { keepDeliveries, WebhookIngress, WEBHOOK_HEALTH, type DeliveryRecord, type DeliveryRequest } from '../../src/sources/github-webhook.ts'
import { onWake } from '../../src/sources/github.ts'
import { SourceRegistry } from '../../src/sources/registry.ts'
import { listen } from '../../src/sources/github-webhook-ingress.ts'
import type { SourceContext } from '../../src/sources/host.ts'

/** The App and installation ids the fixture's settings expect. */
export const APP_IDS = { app: 1234, other: 4321, installation: 77 }
/** The secret values the fixture resolves for its two slots. */
export const SECRETS = { secretRef: 'first-secret', secretPreviousRef: 'second-secret' } as const
const openStores = new Set<Store>()
/** Close stores a test host opened; a test may close its own store first, so closing is idempotent here. */
export function closeTestHosts(): void {
  for (const store of openStores) { try { store.close() } catch { /* already closed */ } }
  openStores.clear()
  for (const stop of openRings.splice(0)) stop()
}
/** Stops the wake rings open hosts registered, so no ring of one test reaches a context of the next. */
const openRings: (() => void)[] = []
/** The admission instant every test works from. */
export const NOW = Date.parse('2026-10-01T00:00:00Z')
/** GitHub Source settings: repository mode on `acme/widgets`, the App's ids, the ingress on, fixed port. */
export const config = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({ repository: 'acme/widgets', cli: '/opt/bin/gh',
  webhooks: { ...WEBHOOK_BLOCK_DEFAULTS, enabled: true, secretRef: 'WEBHOOK_CURRENT', secretPreviousRef: 'WEBHOOK_PREVIOUS',
    secretPreviousUntil: '2026-10-02T00:00:00.000Z', appId: APP_IDS.app, installationId: APP_IDS.installation }, ...overrides })
/** The delivery body GitHub would send for an Issue touched in `repository` by the App's installation. */
export const body = (installation = APP_IDS.installation, repository = 'acme/widgets', action = 'created', app: number | null = APP_IDS.app) =>
  JSON.stringify({ action, installation: { id: installation, ...app !== null ? { app_id: app } : {} },
    ...repository ? { repository: { full_name: repository, owner: { login: repository.split('/')[0] } } } : {} })
/** HMAC-SHA256 of `text`, as GitHub's `X-Hub-Signature-256` header carries it. */
export const sign = (text: string, secret: string = SECRETS.secretRef) => `sha256=${createHmac('sha256', secret).update(text).digest('hex')}`
/** Delivery metadata: a valid App delivery of `acme/widgets`, signed with the current secret unless overridden. */
export function delivery(overrides: Partial<DeliveryRequest> = {}): DeliveryRequest {
  const text = overrides.body?.toString('utf8') ?? body()
  return { contentType: 'application/json', delivery: '0f8fad5b-d9cb-469f-a165-70867728950e', event: 'issues', targetType: 'integration',
    targetId: String(APP_IDS.app), body: Buffer.from(text), signature: sign(text), ...overrides }
}
/**
 * The Webhook health entry's owner: a `SourceContext` shaped like the one the host builds, over the registry's stored
 * settings, whose `report` writes the entry and whose state IS the store's KV.
 */
function webhookSource(store: Store, sources: SourceRegistry, health: { value?: unknown }, commands: object, ring: () => void,
  /** Every report by entry, the GitHub Source's own included, as a polling loop writes it (#369). */
  reports: Record<string, unknown> = {}): SourceContext {
  return {
    get deployment() { return { repository: 'acme/widgets', github: { cli: '', login: 'agent-bot', noreply: '' } } as never },
    commands: commands as never,
    // The wake ring the host wires to its poller: the plugin rings it after a wake hint commits.
    ringWake: ring,
    ready: Promise.resolve(),
    configured: () => true,
    config: <C extends Record<string, unknown>>(id: string) => sources.instance(id)?.config as C | undefined,
    receive: () => { throw new Error('the webhook path must not receive a Trigger') },
    atomic: work => store.atomic(work),
    state: { store, get: name => store.get(name), set: (name, value) => { if (value === undefined) store.delete(name); else store.set(name, value) },
      keys: family => store.keys(family) as never },
    threads: { get: () => undefined, subscribed: () => [], describe: () => {}, patch: () => {} },
    tickets: { get: () => undefined, open: () => [], list: () => [], bindThread: () => {}, threadClosed: () => {}, recordRegret: () => {},
      branch: () => {}, claim: () => false, merged: () => {}, branches: () => [] },
    triggers: { get: () => undefined, latest: () => undefined },
    notify: () => {},
    // The GitHub Source's own entries are not this fixture's: a pass reporting them is ignored, and the Webhook entry is
    // the one this context owns.
    report: (entry, value) => { reports[entry] = value; if (entry === WEBHOOK_HEALTH) health.value = value },
  }
}
/** A webhook test host over one store: the registry, the admission, the Webhook context, and helpers over the family. */
export function testHost(options: { config?: Record<string, unknown>; secrets?: Partial<Record<'secretRef' | 'secretPreviousRef', string>> } = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'webhook-')), 'db.sqlite'))
  openStores.add(store)
  store.set(KV.migration.watermark, '2026-09-01T00:00:00.000Z')
  store.saveSettings(SettingsSchema.parse({ sources: { github: { enabled: true, config: options.config ?? config() } } }))
  const sources = new SourceRegistry(() => store.settings())
  sources.register(githubKind)
  const values: Record<string, string> = { WEBHOOK_CURRENT: SECRETS.secretRef, WEBHOOK_PREVIOUS: SECRETS.secretPreviousRef, ...options.secrets }
  const health: { value?: unknown } = {}
  // DSH's context shape: `get('credentials')` answers the fixture's credential store, which the ingress resolves into.
  const credentials = { resolve: vi.fn(async (ref: string) => {
    const value = values[String(ref)]
    return value === undefined || value === '' ? undefined : { value, source: 'file' } as unknown as ApiKeyRecord }) }
  // The wake ring the host would wire to its poller: the plugin rings these listeners after a wake hint commits.
  const wakeListeners = new Set<() => void>()
  // The poller's reads answer an empty page, so a round of the real loop touches no network and no account.
  const empty = async (_schema?: unknown, _path?: string): Promise<'HTTP/2.0 200 OK\r\n\r\n[]'> => 'HTTP/2.0 200 OK\r\n\r\n[]'
  const commands = { run: vi.fn(empty), api: vi.fn(empty), apiAccount: vi.fn(empty),
    withSignal: vi.fn(function (this: unknown) { return this }) }
  const ring = (): void => { for (const listener of wakeListeners) listener() }
  let settingsChanged: (() => void) | undefined
  /** Every report by entry, so a test reads the GitHub Source's own entries as its loop wrote them. */
  const reports: Record<string, { state?: string; detail?: string; code?: string }> = {}
  const source = webhookSource(store, sources, health, commands, ring, reports)
  // The plugin's wake ring reaches the pollers a host started: a delivery rings them the way the real host does.
  const stopRinging = onWake(source, ring)
  openRings.push(stopRinging)
  const secrets = options.secrets ?? SECRETS
  const ingress = new WebhookIngress(source, webhookAdmission(sources, secrets))
  // DSH's context shape: `get('credentials')` answers the fixture's credential store, which the ingress resolves into.
  const dsh = { orchestrator: { sources, webhookContext: () => source,
    onWebhookSettings: (listener: () => void) => { settingsChanged = listener; return () => { if (settingsChanged === listener) settingsChanged = undefined } } },
    get: (name: string) => name === 'credentials' ? credentials : undefined,
    logger: { warn: vi.fn(), info: vi.fn() } }
  return {
    sources, source, ingress, store, dsh: dsh as never, values, commands, wakeListeners, reports, stopRinging,
    /** Rings the settings notification the host sends after a save, as the real settings service does. */
    settingsChanged: (): void => { settingsChanged?.() },
    records: (): DeliveryRecord[] => store.keys(KV.webhook.delivery).flatMap(key => { const record = store.get(key); return record ? [record] : [] }),
    stored: <V,>(key: Key<V>) => store.get(key),
    keep: (now: number, cap: number) => ingress.keep(now, cap),
    /** The keeper the poller runs: the full expiry sweep of the delivery family. */
    tick: (now = Date.now()) => keepDeliveries(source, now),
    /** Seeds one claim as if another process had made it, for a cap or expiry test. */
    seed: (record: DeliveryRecord) => {
      const claims = store.get(KV.webhook.tracked) ?? { digests: [], lastSweep: '' }
      store.set(KV.webhook.tracked, { ...claims, digests: [...claims.digests, record.digest] })
      store.set(KV.webhook.delivery(record.digest), record)
    },
    atCapacity: (now: number, cap: number) => ingress.atCapacity(now, cap),
    /** The in-process claim ledger, which bounds itself at the stored listing's cap. */
    ledger: () => ingress.ledger().size,
    /** One admission through the production path against a family capped small, as the contract tests drive it. */
    // The production admission uses its fixed 4096 cap; this seam applies the small test cap without retrying an
    // unexpired full family forever.
    ingest: (request: DeliveryRequest, now: number, cap: number) =>
      ingress.atCapacity(now, cap) ? { status: 429, reason: 'atCapacity' as const } : ingress.admit(request, now),
    /** Serves the ingress on an ephemeral loopback port, as a test listener does instead of a fixed one. */
    ephemeral: () => listen({ host: '127.0.0.1', port: 0, path: '/github/webhook' }, request => ingress.admit(request), () => {}),
    /** The Webhook health entry as the plugin wrote it. */
    get health() { return health.value as { state?: string; code?: string; detail?: string; values?: Record<string, string> } | undefined },
  }
}
