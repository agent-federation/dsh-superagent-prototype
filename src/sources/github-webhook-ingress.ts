/**
 * The GitHub webhook ingress plugin: the `github-webhook` row that owns the loopback `http.Server`, its settings form
 * and its health. It moves bytes between GitHub and `WebhookIngress`, which admits, records and wakes the GitHub
 * Source's poller; it reads no GitHub data and builds no Trigger (docs/018-github-webhooks.md).
 */
import type { Context } from '@deepseek-ai/cordis'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { credentialRef, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import { health, type Health, type SourceContext } from './host.ts'
import type { SourceRegistry } from './registry.ts'
import { DEFAULT_WEBHOOK_PORT, DELIVERY_MAX_RECORDS, DELIVERY_RETENTION_MS, MAX_BODY_BYTES, ROTATION_GRACE_MS,
  WebhookIngress as Delivery, WEBHOOK_HEALTH, type DeliveryAnswer, type DeliveryRequest } from './github-webhook.ts'
import { WebhookBlockSchema, webhookAdmission, type GithubWebhookSettings } from './github.ts'

/** Reads a stored or submitted `webhooks` block, refusing one an enabled ingress could not bind from. */
export function webhookBlock(value: unknown): GithubWebhookSettings {
  return WebhookBlockSchema.parse(value) as GithubWebhookSettings
}
/** Reads the GitHub Source's stored `webhooks` block, falling back to its defaults while it is unset or invalid. */
export function webhookSettings(sources: Pick<SourceRegistry, 'instance'>): GithubWebhookSettings {
  const parsed = WebhookBlockSchema.safeParse((sources.instance('github')?.config as Record<string, unknown> | undefined)?.webhooks ?? {})
  return parsed.success ? parsed.data as GithubWebhookSettings : webhookBlock({})
}
/**
 * Accepts a save of the `webhooks` block. A rotation the save makes keeps the old secret in the previous slot with a
 * fresh 24-hour grace; clearing that slot inside its grace needs the explicit `dropOverlap` acknowledgement.
 * @throws Error naming the grace end when the previous slot is cleared early without the acknowledgement.
 */
export function acceptWebhookSave(before: GithubWebhookSettings, value: unknown, now = Date.now(), topLevel?: string): GithubWebhookSettings {
  const next = webhookBlock(value)
  // A top-level reference names the current secret for this save: the block and the slot stay consistent.
  if (topLevel) next.secretRef = topLevel
  const until = Date.parse(before.secretPreviousUntil || '')
  if (before.secretPreviousRef && !next.secretPreviousRef && Number.isFinite(until) && now < until && next.dropOverlap !== true)
    throw new Error(`The previous webhook secret stays until ${before.secretPreviousUntil}; set dropOverlap to clear it early`)
  // A rotation can arrive as a top-level `secretRef` change of the Source settings: the save that moves it is the rotation,
  // so the old reference goes into the previous slot with its grace; a block-only change rotates the block's own slot.
  const rotated = (topLevel ?? next.secretRef) !== before.secretRef && before.secretRef !== ''
  const previous = next.secretPreviousRef || (rotated ? before.secretRef : '')
  return { ...next, secretPreviousRef: previous,
    secretPreviousUntil: previous ? (rotated ? new Date(now + ROTATION_GRACE_MS).toISOString() : next.secretPreviousUntil) : '' }
}
/** True when the rotation overlap ended and the operator should clear the previous slot. */
export function rotationExpired(settings: GithubWebhookSettings, now = Date.now()): boolean {
  const until = Date.parse(settings.secretPreviousUntil || '')
  return !!settings.secretPreviousRef && Number.isFinite(until) && now >= until
}
/** The largest body the transport reads before refusing a delivery, above the admission limit and far below GitHub's cap. */
/** The transport stops reading a body at the admission limit itself: no delivery makes the process buffer more. */
export const READ_LIMIT = MAX_BODY_BYTES
/** What the ingress reports under its own health entry. */
export type IngressState = 'off' | 'awaiting' | 'secretUnset' | 'bound' | 'bindFailed'
/** Host options one binding serves: where to bind, and the settings it admits deliveries with. */
export interface BindOptions { host: string; port: number; path: string }
/** A bound listener: the address it took, and a close that waits for it. */
export interface Listener { address: string; close(): Promise<void> }
/**
 * Binds a loopback HTTP server that answers the configured path with the admission result, and nothing else: another
 * path or method is `404`, the body is bounded before it is read, and a bind failure goes to `onError` rather than
 * throwing, so the Source's polling never stops because the ingress could not bind.
 */
export function listen(options: BindOptions, admit: (request: DeliveryRequest) => DeliveryAnswer,
  onError: (error: NodeJS.ErrnoException) => void): Promise<Listener | undefined> {
  const answer = (response: ServerResponse, status: number, body: Record<string, unknown>) => {
    const text = JSON.stringify(body)
    response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), connection: 'close' })
    response.end(text)
  }
  const server: Server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== 'POST' || (request.url ?? '/').split('?')[0] !== options.path) {
      response.writeHead(404, { connection: 'close' })
      response.end()
      return
    }
    const declared = Number(request.headers['content-length'] ?? '')
    if (Number.isFinite(declared) && declared > READ_LIMIT) { answer(response, 413, { reason: 'tooLarge' }); request.destroy(); return }
    // A client that disconnects mid-body aborts the stream: that is a refused delivery, never a thrown error that could
    // reach the process, so the read is contained and the request is destroyed.
    const chunks: Buffer[] = []
    let size = 0
    try {
      for await (const chunk of request) {
        const buffer = chunk as Buffer
        size += buffer.length
        if (size > READ_LIMIT) { answer(response, 413, { reason: 'tooLarge' }); request.destroy(); return }
        chunks.push(buffer)
      }
    } catch (error) {
      // A short body is the client's failure, not the listener's: it is answered and dropped, and reported on neither the
      // bind health nor as an internal error, because the listener is still serving and the next delivery is unaffected.
      request.destroy()
      if (!response.headersSent) answer(response, 400, { reason: 'malformed' })
      return
    }
    const header = (name: string): string => { const value = request.headers[name]; return typeof value === 'string' ? value : '' }
    try {
      const result = admit({ contentType: header('content-type'), delivery: header('x-github-delivery'), event: header('x-github-event'),
        targetType: header('x-github-hook-installation-target-type'), targetId: header('x-github-hook-installation-target-id'),
        signature: header('x-hub-signature-256'), body: Buffer.concat(chunks) })
      answer(response, result.status, { ...result.duplicate ? { duplicate: true } : {}, ...result.pending ? { pending: true } : {},
        ...result.reason ? { reason: result.reason } : {} })
    } catch (error) {
      // A storage failure answers retryably: GitHub retries the delivery, and the claim committed or did not.
      answer(response, 500, { reason: 'internal' })
      onError(Object.assign(new Error(String(error)), { code: 'EINTERNAL' }) as NodeJS.ErrnoException)
    }
  })
  return new Promise(resolve => {
    const failed = (error: NodeJS.ErrnoException) => { onError(error); resolve(undefined) }
    server.once('error', failed)
    server.listen(options.port, options.host, () => {
      server.off('error', failed)
      server.on('error', (error: NodeJS.ErrnoException) => onError(error))
      const address = server.address() as AddressInfo
      resolve({ address: `127.0.0.1:${address.port}`,
        close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()) }) })
    })
  })
}
/** The health one binding state reports; only `bound` is `ready`, and both failures carry their own code. */
export function ingressHealth(state: IngressState, detail: string, values: Record<string, string> = {}): Health {
  if (state === 'bindFailed') return health('error', 'webhookBindFailed', values)
  if (state === 'secretUnset') return health('error', 'webhookSecretUnset', values)
  return { state: state === 'bound' ? 'ready' : state === 'awaiting' ? 'starting' : 'paused', detail }
}
/**
 * Whether this process loaded the ingress for the store behind `ctx`: the Webhook entry is then the ingress's, and the
 * GitHub Source that declares it reports nothing there. The mark is set before the row binds and cleared after it stops,
 * so a pass that races a load reads `starting` and one that races an unload reads `absent`, never an entry no part updates.
 */
export const ingressLoaded = (ctx: SourceContext): boolean => webhookOwned.has(storeOf(ctx))
/** The state stores whose process loaded the ingress, marked while its row lives. */
const webhookOwned = new WeakSet<object>()
/** The plugin's context by the store it reads, so the settings save path finds the save rule of the loaded row. */
const webhookSaveRules = new WeakMap<object, SourceContext>()
/** The store behind a context, as its state reads through to it; a context's `state` object is its only handle on it. */
const storeOf = (source: SourceContext): object => (source.state as unknown as { store?: object }).store ?? source.state
/**
 * The webhook save rule of a Source context, when the ingress plugin is loaded: a save of the GitHub Source's
 * `webhooks` block goes through it, so a rotation starts its grace and an early clear needs the acknowledgement.
 * @returns the rule, or nothing while the plugin row is not loaded (nothing can bind, so the block is inert).
 */
export const webhookSaveRule = (state: object): ((before: GithubWebhookSettings, value: unknown, now?: number, topLevel?: string) => GithubWebhookSettings) | undefined =>
  webhookSaveRules.has(state) ? acceptWebhookSave : undefined
/** The plugin entry: the row's activation alone is not enough, `webhooks.enabled` must be set as well. */
export const name = 'dsh-superagent-github-webhook'
/** The row's only dependency is the host; a bind failure is reported on health, never thrown. */
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => serve(ctx), 'github-webhook: ingress')
}
/**
 * Starts the ingress for one plugin load: the row's activation is the first switch, and it binds only while the GitHub
 * Source settings' `webhooks.enabled` is on and the secret reference resolves.
 * @returns a disposer that stops the listener.
 */
export function serve(ctx: Context): () => Promise<void> {
  // The save rule belongs to the loaded plugin row, not to a running listener: it must protect a rotation even while
  // the ingress is disabled or its credential reference is temporarily unresolved.
  const initialSource = ctx.orchestrator.webhookContext?.()
  if (initialSource) webhookSaveRules.set(storeOf(initialSource), initialSource)
  // The Webhook entry is this row's while it lives: the GitHub Source declares the entry and reports it only as `absent`,
  // so marking the row as loaded before anything binds keeps the Source's pass out of the entry the ingress writes (#333).
  if (initialSource) webhookOwned.add(storeOf(initialSource))
  const controller = new AbortController()
  let serving: Listener | undefined
  // The admission is built from the port, path and both credential references; a save that changes any of them
  // must rebuild the listener instead of leaving the old secret set in memory.
  let mounted: { port: number; path: string; secretRef: string; secretPreviousRef: string } | undefined
  let stopped = false
  const stopListener = async (): Promise<void> => {
    const current = serving
    serving = undefined
    mounted = undefined
    await current?.close()
  }
  /** Binds, or reports why it cannot: the plugin reports into the Webhook entry of the host's context. */
  const start = async (): Promise<void> => {
    // Without a host context there is no Webhook entry to report into: the row binds only through such a host.
    const source = ctx.orchestrator.webhookContext?.()
    if (!source) return
    const settings = webhookSettings(ctx.orchestrator.sources)
    const report = (state: IngressState, detail: string, values: Record<string, string> = {}) =>
      source.report(WEBHOOK_HEALTH, ingressHealth(state, detail, values))
    // The row is the first switch; the setting is the second, and while it is off nothing is resolved or bound.
    if (!settings.enabled) { report('off', 'Off'); return }
    report('awaiting', 'starting')
    const secrets: Partial<Record<'secretRef' | 'secretPreviousRef', string>> = {}
    for (const slot of ['secretRef', 'secretPreviousRef'] as const) {
      const ref = settings[slot]
      if (!ref) continue
      // A reference resolves once per load; an unresolved one never falls back to an empty secret.
      const value = await resolveCredentialRef(ctx, credentialRef(ref)).catch(() => undefined)
      if (value !== undefined) secrets[slot] = value
    }
    // The current secret is required; the previous slot is optional and only widens verification during a rotation.
    if (!settings.secretRef || secrets.secretRef === undefined) { report('secretUnset', settings.secretRef, { ref: settings.secretRef }); return }
    if (settings.secretPreviousRef && secrets.secretPreviousRef === undefined) delete secrets.secretPreviousRef
    if (controller.signal.aborted) return
    // The admission settings are the GitHub Source's own: its scope, the App's ids and the secrets just resolved.
    // The save rule travels with the plugin's context, because the settings service builds fresh contexts per view.
    const ingress = new Delivery(source, webhookAdmission(ctx.orchestrator.sources, secrets))
    serving = await listen({ host: '127.0.0.1', port: settings.port, path: settings.path }, request => ingress.admit(request),
      error => report('bindFailed', `${error.code ?? ''} ${error.message}`.trim(), { port: String(settings.port), error: error.code ?? error.message }))
    mounted = serving ? { port: settings.port, path: settings.path, secretRef: settings.secretRef, secretPreviousRef: settings.secretPreviousRef } : undefined
    if (serving) report('bound', `listening on ${serving.address}`)
  }
  /** Reports \`Off\` without a host context, which would mean the plugin has no Webhook entry to write. */
  const reportOff = (): void => {
    const source = ctx.orchestrator.webhookContext?.()
    source?.report(WEBHOOK_HEALTH, ingressHealth('off', 'Off'))
  }
  /**
   * Re-reads the settings after a save and moves the listener to match: it binds when the ingress was switched on,
   * stops when it was switched off, and rebinds when its port or path changed. The poller is never interrupted.
   */
  const reconfigure = async (): Promise<void> => {
    if (stopped) return
    const settings = webhookSettings(ctx.orchestrator.sources)
    if (!settings.enabled) {
      if (serving) await stopListener()
      reportOff()
      return
    }
    if (!serving) { await start(); return }
    if (mounted && (mounted.port !== settings.port || mounted.path !== settings.path
      || mounted.secretRef !== settings.secretRef || mounted.secretPreviousRef !== settings.secretPreviousRef)) {
      await stopListener()
      await start()
    }
  }
  const running = start().catch((error: unknown) => ctx.logger.warn('dsh-superagent webhook ingress: %s', String(error)))
  // A save of the GitHub Source's settings reaches the listener through the host's settings notification.
  const unwatch = ctx.orchestrator.onWebhookSettings?.(() => {
    void reconfigure().catch((error: unknown) => { ctx.logger.warn('dsh-superagent webhook ingress reconfigure: %s', String(error)) })
  })
  return async () => {
    stopped = true
    unwatch?.()
    controller.abort()
    await running
    await stopListener()
    if (initialSource) {
      webhookSaveRules.delete(storeOf(initialSource))
      webhookOwned.delete(storeOf(initialSource))
    }
  }
}
export { DEFAULT_WEBHOOK_PORT, DELIVERY_MAX_RECORDS, DELIVERY_RETENTION_MS, MAX_BODY_BYTES, ROTATION_GRACE_MS, WebhookBlockSchema as WebhookSettingsSchema }
