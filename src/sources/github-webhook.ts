/**
 * GitHub webhook ingress core: delivery admission, two-slot HMAC verification, the atomic delivery claim, the
 * `in_flight → wake → done` write order, 24-hour retention, and the wake hint. It verifies, admits, records and wakes
 * the GitHub Source's poller; it never builds a Trigger, calls `receive`, reads GitHub, or reconciles a lifecycle
 * (docs/018-github-webhooks.md).
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { sameName } from '../infra/text.ts'
import { KV, type Key } from '../kv.ts'
import type { Health, SourceContext } from './host.ts'
import type { GithubWebhookSettings, WebhookAdmission } from './github.ts'

/** The GitHub App events a delivery of which wakes the poller; any other admitted event is recorded as ignored. */
export const WAKE_EVENTS: ReadonlySet<string> = new Set(['issues', 'issue_comment', 'pull_request', 'pull_request_review', 'pull_request_review_comment'])
/** The events the ingress admits at all; anything else is refused before a record exists. */
export const ADMITTED_EVENTS: ReadonlySet<string> = new Set([...WAKE_EVENTS, 'ping'])
/** The loopback port docs/018 shows in its Funnel command; a deployment names its own fixed port. */
export const DEFAULT_WEBHOOK_PORT = 8137
/** `secretPreviousUntil` runs this long after the save that moved the previous secret into its slot. */
export const ROTATION_GRACE_MS = 24 * 3600_000
/** Longest body an accepted delivery may carry; GitHub's own cap is 25 MB and no woken event approaches this. */
export const MAX_BODY_BYTES = 1_048_576
/** How long a claimed delivery stays in flight before another delivery of the same id may re-claim it: one wake write. */
export const CLAIM_LEASE_MS = 60_000
/** How long a delivery record stays in storage after its claim; the expiry cleanup drops it afterwards. */
export const DELIVERY_RETENTION_MS = 24 * 3600_000
/** Largest number of delivery records the ingress keeps; at the cap it refuses new deliveries instead of evicting one. */
export const DELIVERY_MAX_RECORDS = 4096
/** How long a round waits between its sweep of the delivery family and the one it keeps, so a full family is pruned promptly. */
export const KEEPER_INTERVAL_MS = 60_000
/** How many claims the tracked listing holds: the cap plus the slack of one burst, so it is never the family's own limit. */
/** The cap of the in-process listing and ledger: the stored cap plus the slack a keeper pass may carry. */
export const TRACKED_RECORDS = DELIVERY_MAX_RECORDS + 64
/** The tracked-claim listing, as this process remembers it: bounded ids for the keeper's expiry pass. */
export interface TrackedClaims { digests: string[]; lastSweep: string }
/** Deliveries one process admits per minute; later ones are refused with `429` and write no record. */
export const DELIVERY_RATE_PER_MINUTE = 120
/** Width of one window of the per-minute admission limit. */
const RATE_WINDOW_MS = 60_000
/** The signature header GitHub sends: `sha256=` and 64 lowercase hex characters. */
const SIGNATURE = /^sha256=([0-9a-f]{64})$/
/** A delivery id must be usable as a record name part; it is kept whole in the record for audit. */
const DELIVERY_ID = /^[A-Za-z0-9-]{8,128}$/
/** The HTTP status each refusal answers with. */
const REFUSAL_STATUS: Record<WebhookRejection, number> = { badContentType: 415, tooLarge: 413, badSignature: 401, malformed: 400,
  unknownEvent: 400, wrongInstallation: 403, wrongScope: 403, rateLimited: 429, secretUnset: 503, atCapacity: 429 }

/** Why a delivery was refused. No reason names a clock: replay defense is the claim, never payload age. */
export type WebhookRejection = 'badContentType' | 'tooLarge' | 'badSignature' | 'malformed' | 'unknownEvent' | 'wrongInstallation'
  | 'wrongScope' | 'rateLimited' | 'secretUnset' | 'atCapacity'
/** The wake families a delivery's event and action select; `notifications` is the account's notification stream. */
export type WakeFamily = 'notifications' | 'repository' | 'threads'
/** A scheduling hint for the next poll round: which families the delivered event can add work to. */
export interface WakeHint {
  /** `owner/name` in repository mode, the owner in organization mode; empty when the delivery named neither. */
  repository: string
  families: WakeFamily[]
  at: string
}
/** The claim states a delivery record takes on disk; the claim is not terminal, only `done` is. */
export type DeliveryState = 'in_flight' | 'done'
/** One delivery record, keyed by the full SHA-256 of its delivery id. */
export interface DeliveryRecord {
  /** The validated `X-GitHub-Delivery` id, kept whole for audit. */
  id: string
  /** SHA-256 of the delivery id, the record's key; stored inside too, so a listing needs no key parsing. */
  digest: string
  /** SHA-256 of the raw body, for audit only; never used for dedupe. */
  bodyDigest: string
  /** The signature that matched: the current slot or the previous one. */
  secret: 'secretRef' | 'secretPreviousRef'
  state: DeliveryState
  event: string
  action?: string
  appId: number
  installationId: number
  repository: string
  claimedAt: string
  /** Claim expiry: after this instant another delivery of the same id may re-claim the record. */
  expiresAt: string
  /** When the record is dropped from storage. */
  retentionUntil: string
  completedAt?: string
  wake?: WakeHint
}
/** What a claim attempt observed. */
export type ClaimOutcome = 'claimed' | 'duplicate' | 'in_flight' | 'full'
/** Counters the ingress publishes, so retention and refusals are visible rather than silent. */
export interface WebhookStatus {
  received: number
  woken: number
  duplicates: number
  ignored: number
  rejected: Partial<Record<WebhookRejection, number>>
  retention: { records: number; oldest: string; deleted: number; lastAt: string; cap: number }
  /** The last refusal's status and reason, so a closed refusal is observable after the fact. */
  last?: { status: number; reason: WebhookRejection; at: string }
}
/** Result of admitting one delivery: the HTTP status, whether it was a duplicate, and the reason a refusal gave. */
export interface DeliveryAnswer { status: number; duplicate?: boolean; pending?: boolean; reason?: WebhookRejection }

const hex = (value: Buffer): string => createHash('sha256').update(value).digest('hex')
/** The delivery record's key: the full SHA-256 of the delivery id, never a truncation. */
export const deliveryDigest = (id: string): string => hex(Buffer.from(id, 'utf8'))
/** The full SHA-256 of a body, stored for audit only. */
export const digestOf = (body: Buffer): string => hex(body)
/** True when a header value is a delivery id the ingress accepts. */
export const validDeliveryId = (id: string): boolean => DELIVERY_ID.test(id)
const parseInstant = (value: string | undefined): number | undefined => {
  const parsed = value === undefined ? NaN : Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}
/**
 * Verifies `sha256=` + HMAC-SHA256(digest) over the raw body against the configured secrets, without ever failing
 * open: a malformed header, no secret, or a digest of another algorithm is a refusal, and every secret is compared
 * with `crypto.timingSafeEqual` over equal-length MACs.
 */
export function verifySignature(body: Buffer, header: string, secrets: readonly string[]): boolean {
  const match = SIGNATURE.exec(header)
  if (!match || !secrets.length) return false
  const presented = Buffer.from(match[1]!, 'hex')
  // Every configured secret is compared and the results are combined afterwards, so the time taken does not say
  // which slot matched and no later comparison can undo an earlier match.
  const matches = secrets.map(secret => {
    const expected = createHmac('sha256', secret).update(body).digest()
    if (expected.length !== presented.length) return false
    return timingSafeEqual(expected, presented)
  })
  return matches.includes(true)
}
/**
 * Wake families of one admitted delivery, each event with its own actions: `pull_request/closed` and
 * `pull_request/reopened` are separate rows, and an action beyond the table keeps the families of its event rather than
 * guessing. The hint is a scheduling hint only: it never decides which Triggers exist (docs/018 §7).
 */
export function wakeFamilies(event: string, action?: string): WakeFamily[] {
  if (event === 'pull_request') return action === 'closed' ? ['threads', 'repository'] : ['notifications', 'threads']
  if (event === 'issues' || event === 'issue_comment') return ['notifications', 'repository']
  return ['notifications', 'threads']
}
/** True for an event-action pair that can add no work: a closed Issue, a deleted comment, or a deleted Issue. */
export function ignorable(event: string, action?: string): boolean {
  if (event === 'issues') return action === 'closed' || action === 'deleted'
  if (event === 'issue_comment' || event === 'pull_request_review_comment') return action === 'deleted'
  return false
}
const PayloadSchema = z.looseObject({
  installation: z.looseObject({ id: z.number(), app_id: z.number().optional() }).nullish(),
  repository: z.looseObject({ full_name: z.string().nullish(), owner: z.looseObject({ login: z.string().nullish() }).nullish() }).nullish(),
  action: z.string().nullish(),
  organization: z.looseObject({ login: z.string().nullish() }).nullish(),
})
/** The admission settings a delivery is checked against, built by the GitHub Source module. */
export type WebhookSettings = WebhookAdmission
/** One delivery's HTTP metadata, as the transport received it. */
export interface DeliveryRequest {
  contentType: string
  /** `X-GitHub-Delivery`. */
  delivery: string
  /** `X-GitHub-Event`. */
  event: string
  /** `X-GitHub-Hook-Installation-Target-Type`: `app` for an App delivery, `repository` for a per-repository hook. */
  targetType: string
  /** `X-GitHub-Hook-Installation-Target-ID`: the organization/user the App is installed on, not its App id. */
  targetId: string
  /** `X-Hub-Signature-256`. */
  signature: string
  body: Buffer
}
/** The health entry the ingress reports its counters and retention in. */
export const WEBHOOK_HEALTH = 'webhook'
/**
 * The wake ingress: admits a delivery in the order secret, rate, content type, size, signature, id, installation
 * context, scope and capacity, claims it atomically, writes the wake hint, marks the claim `done` and only then
 * answers `202`. A refusal writes no delivery record, so a junk delivery cannot hold an id or grow storage.
 */
export class WebhookIngress {
  /** Admission instants of the current per-minute window. */
  private window = { start: 0, count: 0 }
  constructor(readonly ctx: SourceContext, private readonly settings: WebhookSettings) {}
  /** Reports the ingress health entry. */
  report(state: Health['state'], detail: string, code?: Health['code'], values?: Record<string, string>): void {
    this.ctx.report(WEBHOOK_HEALTH, { state, detail, ...code ? { code } : {}, ...values ? { values } : {} })
  }
  /** Reads the stored counters, defaulting to zero on a fresh deployment. */
  status(): WebhookStatus {
    return this.ctx.state.get(KV.webhook.status) ?? { received: 0, woken: 0, duplicates: 0, ignored: 0, rejected: {},
      retention: { records: 0, oldest: '', deleted: 0, lastAt: '', cap: DELIVERY_MAX_RECORDS } }
  }
  private save(status: WebhookStatus): void { this.ctx.state.set(KV.webhook.status, status) }
  /** Adds one refusal to the counters; a refused delivery writes no delivery record. */
  private reject(reason: WebhookRejection, at = Date.now()): DeliveryAnswer {
    const status = this.status()
    this.save({ ...status, received: status.received + 1, rejected: { ...status.rejected, [reason]: (status.rejected[reason] ?? 0) + 1 },
      last: { status: REFUSAL_STATUS[reason], reason, at: new Date(at).toISOString() } })
    return { status: REFUSAL_STATUS[reason], reason }
  }
  /** True while this process is inside its per-minute admission budget. */
  private rateAllows(now: number): boolean {
    if (now - this.window.start >= RATE_WINDOW_MS) this.window = { start: now, count: 0 }
    this.window.count += 1
    return this.window.count <= DELIVERY_RATE_PER_MINUTE
  }
  /**
   * Admits and records one delivery.
   * @param now - admission instant, for the claim, its expiry and retention.
   * @returns the answer to send: `202`, `202` with `duplicate` or `pending` when another request owns the claim, or a
   * refusal. The wake hint is written and the claim marked done before a successful answer is returned.
   */
  admit(request: DeliveryRequest, now = Date.now()): DeliveryAnswer {
    const settings = this.settings
    const secrets = settings.secrets.flatMap(slot => slot.value === undefined ? [] : [{ name: slot.name, value: slot.value }])
    // An unresolved secret reference is a setup problem, not an operator error: nothing can be verified.
    if (!secrets.length) return this.reject('secretUnset', now)
    if (!this.rateAllows(now)) return this.reject('rateLimited', now)
    if (!/^application\/json\s*(?:;|$)/i.test(request.contentType)) return this.reject('badContentType', now)
    if (request.body.length > MAX_BODY_BYTES) return this.reject('tooLarge', now)
    const matched = secrets.find(slot => verifySignature(request.body, request.signature, [slot.value]))
    if (!matched) return this.reject('badSignature', now)
    if (!validDeliveryId(request.delivery)) return this.reject('malformed', now)
    if (!ADMITTED_EVENTS.has(request.event)) return this.reject('unknownEvent', now)
    let parsed: unknown
    try { parsed = JSON.parse(request.body.toString('utf8')) }
    catch { return this.reject('malformed', now) }
    const payload = PayloadSchema.safeParse(parsed)
    if (!payload.success) return this.reject('malformed', now)
    const content = payload.data
    // Installation context: our own App and its installation, before any record exists. The installation-target header
    // carries the organization/user id, not the App id, so the App identity is read from the signed payload instead.
    // A `ping` may carry no installation object; the HMAC already proves it came from this App's hook, and a ping only
    // records an ignored delivery. When a ping does carry one, it is checked like any other delivery.
    const ping = request.event === 'ping'
    const installation = content.installation
    const targetType = request.targetType.toLowerCase()
    const targetId = /^\d+$/.test(request.targetId.trim()) ? Number(request.targetId.trim()) : undefined
    // GitHub delivers App hooks with target type `integration` (and older/compatible names use `app`); the target id
    // is the App id. A ping may carry no installation object: the HMAC already proves it came from this App's hook.
    if (!settings.appId || !settings.installationId || (targetType !== 'integration' && targetType !== 'app')
      || targetId !== settings.appId
      || (!ping && installation === null) || (!ping && installation === undefined)
      || (installation !== null && installation !== undefined
        && (installation.id !== settings.installationId
          || (installation.app_id !== undefined && installation.app_id !== settings.appId))))
      return this.reject('wrongInstallation', now)
    // Scope: the repository or owner the poller watches, evaluated with the poller's own admission rule. A ping may
    // carry neither; it records an ignored delivery and wakes nothing, so it does not need a scope.
    const full = content.repository?.full_name ?? ''
    const owner = content.repository?.owner?.login ?? content.organization?.login ?? ''
    if (!ping) {
      if (!settings.scope) return this.reject('wrongScope', now)
      if (settings.organization) {
        // A delivery without its repository, for another owner, or from a repository the Source does not read is refused.
        if (!full || !owner || !sameName(owner, settings.scope) || !settings.admitted(full)) return this.reject('wrongScope', now)
      } else if (!full || !sameName(full, settings.scope)) return this.reject('wrongScope', now)
    }
    const event = request.event
    const action = typeof content.action === 'string' ? content.action : undefined
    const id = request.delivery
    const digest = deliveryDigest(id)
    const record: DeliveryRecord = { id, digest, bodyDigest: digestOf(request.body), secret: matched.name,
      state: 'in_flight', event, ...action ? { action } : {}, appId: settings.appId, installationId: settings.installationId,
      repository: full || owner, claimedAt: new Date(now).toISOString(), expiresAt: new Date(now + CLAIM_LEASE_MS).toISOString(),
      retentionUntil: new Date(now + DELIVERY_RETENTION_MS).toISOString() }
    // Expiry, capacity and the claim commit as one transaction: two concurrent deliveries can never both see the last
    // free slot, and an unexpired record is never evicted to make room for a new delivery.
    const outcome = this.ctx.atomic((): ClaimOutcome => {
      const key = KV.webhook.delivery(digest)
      const current = this.ctx.state.get(key)
      if (current) {
        if (current.state === 'done') return 'duplicate'
        // A live claim belongs to a request still working; an expired one died with its attempt and is re-claimed.
        if ((parseInstant(current.expiresAt) ?? 0) > now) return 'in_flight'
      }
      if (this.atCapacityNow(now)) return 'full'
      // The id is tracked before its record exists, so the keeper never sees a record it cannot expire.
      this.track(digest)
      this.ctx.state.set(key, record)
      return 'claimed'
    })
    if (outcome === 'full') {
      this.throttled(now)
      return this.reject('atCapacity', now)
    }
    if (outcome !== 'claimed') {
      const status = this.status()
      this.save({ ...status, received: status.received + 1, duplicates: status.duplicates + 1 })
      return outcome === 'duplicate' ? { status: 202, duplicate: true } : { status: 202, duplicate: true, pending: true }
    }
    // Wake, then done: the record never reads done without its wake write, so a delivery is never lost by marking it
    // processed before its effect is durable (docs/018 §3).
    const wake: WakeHint = { repository: record.repository, families: wakeFamilies(event, action), at: record.claimedAt }
    const woke = WAKE_EVENTS.has(event) && !ignorable(event, action)
    this.ctx.atomic(() => {
      if (woke) {
        this.ctx.state.set(KV.webhook.wake, wake)
        // After the hint commits, ring the sleeping poller; the hint itself remains the durable signal.
        this.ctx.ringWake?.()
      }
      this.ctx.state.set(KV.webhook.delivery(digest), { ...record, state: 'done', completedAt: new Date(now).toISOString(), wake })
      const status = this.status()
      this.save({ ...status, received: status.received + 1, woken: status.woken + (woke ? 1 : 0), ignored: status.ignored + (woke ? 0 : 1) })
    })
    this.keep(now)
    this.report('ready', `${woke ? 'woken' : 'ignored'}: ${event}${action ? `/${action}` : ''}`)
    return { status: 202 }
  }
  /** Records stored now, expired and in-flight ones included until the expiry cleanup runs. */
  records(): DeliveryRecord[] {
    return this.pruneTracked().flatMap(digest => { const record = this.ctx.state.get(KV.webhook.delivery(digest)); return record ? [record] : [] })
  }
  /** True when the family holds its cap in unexpired records, after the expiry cleanup had its chance. */
  atCapacity(now = Date.now(), cap = DELIVERY_MAX_RECORDS): boolean {
    // The check and the expiry it may trigger commit together with the listing they read.
    return this.ctx.atomic(() => this.atCapacityNow(now, cap))
  }
  /** The capacity check itself; its caller owns the transaction, so a claim can share it with this check. */
  private atCapacityNow(now: number, cap = DELIVERY_MAX_RECORDS): boolean {
    // Only expired records are dropped to make room, so an accepted delivery is never evicted by a new one.
    this.keepNow(now, cap, false)
    return new Set(this.tracked()).size >= cap
  }
  /** Reports a refusal at the cap as a visible health error, with the instant after which a retry can succeed. */
  private throttled(now: number): void {
    const retryAt = Math.min(...this.records().map(record => parseInstant(record.retentionUntil) ?? 0), now + DELIVERY_RETENTION_MS)
    this.report('error', 'atCapacity', 'webhookAtCapacity', { cap: String(DELIVERY_MAX_RECORDS), retryAt: new Date(retryAt).toISOString() })
  }
  /**
   * Expiry cleanup of the delivery family: drops records past their retention, keeping a claim still in flight. Nothing
   * else is ever deleted: a full family refuses new deliveries rather than evicting an unexpired record, and a deleted
   * delivery id can only re-claim and re-wake.
   * @returns how many records were dropped.
   */
  keep(now = Date.now(), cap = DELIVERY_MAX_RECORDS, reportRetention = true): number {
    // One transaction for the expiry pass and its write-back: a claim that commits meanwhile can never be overwritten
    // by a listing read before it, because the store serializes the two.
    return this.ctx.atomic(() => this.keepNow(now, cap, reportRetention))
  }
  /** The expiry pass itself; its caller owns the transaction. */
  private keepNow(now: number, cap: number, reportRetention: boolean): number {
    // The tracked listing holds the ids this process saw, bounded to the cap; records it does not track are found by
    // the periodic full expiry sweep. A claim writes into the tracked list before the record itself, so no record is
    // ever in flight without its id here, and the listing bounds the memory a flood can cost.
    const tracked = this.tracked()
    let deleted = 0
    const kept: DeliveryRecord[] = []
    const removed: string[] = []
    for (const digest of tracked) {
      const key = KV.webhook.delivery(digest)
      const record = this.ctx.state.get(key)
      if (!record) continue
      const inFlight = record.state === 'in_flight' && (parseInstant(record.expiresAt) ?? 0) > now
      if (inFlight || (parseInstant(record.retentionUntil) ?? 0) > now) { kept.push(record); continue }
      this.ctx.state.set(key, undefined)
      removed.push(digest)
      deleted += 1
    }
    if (removed.length) this.forget(removed)
    this.setClaims({ ...this.claims(), digests: [...new Set(tracked.filter(digest => kept.some(record => record.digest === digest)))] })
    if (!reportRetention) return deleted
    observers.cleaned?.(kept.length)
    const status = this.status()
    this.save({ ...status, retention: { records: kept.length, oldest: kept.map(record => record.claimedAt).reduce((a, b) => a < b ? a : b, ''),
      deleted: status.retention.deleted + deleted, lastAt: new Date(now).toISOString(), cap } })
    return deleted
  }
  /** The claim keys this process tracks, oldest first, bounded to `TRACKED_RECORDS`; stale ids are pruned on write. */
  private claims(): TrackedClaims {
    return this.ctx.state.get(KV.webhook.tracked) ?? { digests: [], lastSweep: '' }
  }
  private tracked(): string[] { return this.claims().digests }
  private setClaims(claims: TrackedClaims): void { this.ctx.state.set(KV.webhook.tracked, claims) }
  /** The claim ledger of this source's store, shared by every admission and every sweep over it. */
  ledger(): Map<string, true> { return ledger(this.ctx.state) }
  /** Records one claim in the ledger, dropping the oldest ids once it reaches the stored listing's own bound. */
  private remember(digest: string): void {
    const known = this.ledger()
    known.delete(digest)
    known.set(digest, true)
    for (const oldest of known.keys()) {
      if (known.size <= TRACKED_RECORDS) break
      known.delete(oldest)
    }
  }
  /** Drops the digests a cleanup removed from the store, so the ledger never outlives its records. */
  private forget(digests: readonly string[]): void {
    if (!digests.length) return
    const known = this.ledger()
    for (const digest of digests) known.delete(digest)
    observers.ledger?.(known.size)
  }
  /** Appends one claim key to the tracked listing. */
  private track(digest: string): void {
    this.remember(digest)
    this.trackedAdd(digest)
  }
  /** Appends one claim key to the tracked listing, dropping the oldest ids when it is full. */
  private trackedAdd(digest: string): void {
    const claims = this.claims()
    this.setClaims({ ...claims, digests: [...claims.digests.filter(item => item !== digest), digest] })
  }
  /**
   * A tracked id whose record is gone is dropped from the listing first. Only when the listing is still full is the
   * oldest unexpired claim dropped to make room, so memory stays bounded and the family's own cap is what refuses.
   */
  private pruneTracked(): string[] {
    return this.ctx.atomic(() => {
      const tracked = this.tracked().filter(digest => this.ctx.state.get(KV.webhook.delivery(digest)) !== undefined)
      const kept = tracked.length > TRACKED_RECORDS ? tracked.slice(-TRACKED_RECORDS) : tracked
      if (kept.length !== this.tracked().length) {
        const gone = this.tracked().filter(digest => !kept.includes(digest))
        this.forget(gone)
        this.setClaims({ ...this.claims(), digests: kept })
      }
      return kept
    })
  }
  /**
   * The periodic full expiry sweep, run by the keeper on the GitHub poller's own round: it lists every record in the
   * family, including one a crash left untracked, and drops every expired record.
   * @returns how many records it dropped.
   */
  sweep(now = Date.now()): number {
    return this.ctx.atomic(() => this.sweepNow(now))
  }
  /** The full sweep; its caller owns the transaction. */
  private sweepNow(now: number): number {
    const deleted = this.keepNow(now, DELIVERY_MAX_RECORDS, false)
    const known = this.ledger()
    let untracked = 0
    for (const key of this.ctx.state.keys(KV.webhook.delivery)) {
      const digest = key.slice(KV.webhook.delivery('').length)
      // A claim this process made is already swept by `keep`; only a stranger's record needs reading and expiring.
      if (known.has(digest)) continue
      const record = this.ctx.state.get(key)
      if (!record) continue
      if (record.state === 'in_flight' && (parseInstant(record.expiresAt) ?? 0) > now) continue
      if ((parseInstant(record.retentionUntil) ?? 0) > now) continue
      this.ctx.state.set(key, undefined)
      this.forget([digest])
      untracked += 1
    }
    this.setClaims({ ...this.claims(), lastSweep: new Date(now).toISOString() })
    return deleted + untracked
  }
}
/**
 * Consumes the wake hint the poller has not acted on yet and clears it in one transaction, so two rounds cannot both
 * consume one hint and a crashed round loses nothing (polling still reaches the event). Without a hint the round runs
 * in full.
 * @param now - round start. A hint older than the claim lease is stale: it still names the wake the poller must answer
 * for, but its families no longer order the round, so it answers with none of them rather than the full round's.
 */
export function takeWake(ctx: SourceContext, now = Date.now()): WakeHint | undefined {
  return ctx.atomic(() => {
    const key: Key<WakeHint> = KV.webhook.wake
    const hint = ctx.state.get(key)
    if (!hint) return undefined
    ctx.state.set(key, undefined)
    const at = parseInstant(hint.at) ?? 0
    return now - at <= CLAIM_LEASE_MS ? hint : { ...hint, families: [] }
  })
}

/**
 * The keeper: the expiry sweep of the delivery family, run once per GitHub polling round and at its start, so an
 * instance that was stopped still tidies its storage and a record a crash left untracked is found.
 * @returns how many records the sweep dropped.
 */
export function keepDeliveries(ctx: SourceContext, now = Date.now()): number {
  return new WebhookIngress(ctx, contextless).sweep(now)
}
/** The keeper needs no admission settings: it only expires expired records, and never a live claim. */
const contextless: WebhookAdmission = { secrets: [], appId: 0, installationId: 0, scope: '', organization: false, admitted: () => false }
/**
 * Claimed digests, per store, shared by the admission and its sweeps: a claim that succeeded is recorded here once, so a
 * full sweep over the family only parses the records it has to expire, and deleting one needs no read of it at all.
 * It is bounded exactly like the stored listing — at most `TRACKED_RECORDS` ids, the oldest dropped first — so a
 * long-running instance accumulates no memory per delivery.
 */
const claimLedgers = new WeakMap<object, Map<string, true>>()
/** Test hooks: the family's size, and the in-process claim ledger's size, after every cleanup. */
export const observers: { cleaned?: (size: number) => void; ledger?: (size: number) => void } = {}
const ledger = (key: object): Map<string, true> => { const found = claimLedgers.get(key); if (found) return found; const created = new Map<string, true>(); claimLedgers.set(key, created); return created }
