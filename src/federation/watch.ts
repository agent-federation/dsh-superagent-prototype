/**
 * The federation watch derivation (#181, slice 3 of the #171 decision; 018 section 6).
 *
 * A watcher is a reader, not a decision: it takes what the verifier observed and says, in two separate dimensions, how the instance stands.
 *
 * - **Freshness** — how recent the last accepted announcement is: `current`, `lagging` (within four hours of `expiresAt`), `stale` (expired) or
 *   `unknown` (nothing was ever accepted). It is read from that announcement and `now`, never inferred from the trust status.
 * - **Trust status** — what A believes about the instance under the accepted pin and its state: `active`, `rotation_pending`, `rotation_review`,
 *   `rotation_lapsed`, `revoked`, `expired` or `state_missing`. It is derived from the pin and the store's accept record, never from a proposal.
 *
 * The two are independent, and that is the point: a late publisher looks exactly like a publisher that is down (`stale` freshness says only "the
 * declaration was not refreshed"), and a fresh announcement never upgrades a provisional trust status. **Nothing in this module suggests,
 * authorizes or acts.** A `suggested` receipt in the evaluation is reported as `freshness: lagging` beside `trustStatus: rotation_pending`: the
 * promoted successor's revision is *observed*, and authorization remains a human acceptance of the pin.
 *
 * The alerts are derivations with no side effects. Each names the instance, the kind of alert and, for the transition alerts, the transition digest,
 * so that a reader can de-duplicate: `transition_proposed` fires once per (instance, transition), and `notBefore`, when present, is the instant before
 * which an identical alert is not repeated (the watch log in [`watch.ts`](./watch.ts) and the CLI apply it). Liveness is never claimed: the absence
 * of an alert is not evidence that a publisher is alive, reachable or correct.
 */
import { stateDigest, type FederationInstanceState, type TrustState } from './state.ts'
import { LAGGING_WINDOW_MS, ROTATION_GRACE_MS } from './lifecycle.ts'
import { isAccepted, isRevoked, overlaps, pinDigest, usableKeys, type Pin } from './trust.ts'

/** How fresh the last accepted announcement is; `unknown` when the store accepted none. */
export type WatchFreshness = 'current' | 'lagging' | 'stale' | 'unknown'
/**
 * The instance trust status of 018 section 5.2. The window statuses ({@link rotation_pending}, {@link rotation_review}, {@link rotation_lapsed})
 * come from the accept record, never from a proposal: a transition the pin merely records authorizes nothing and moves no status.
 */
export type WatchTrustStatus = 'active' | 'rotation_pending' | 'rotation_review' | 'rotation_lapsed' | 'revoked' | 'expired' | 'state_missing'
/** The watcher's log file, inside the pin directory of the instance it watches. */
export const WATCH_LOG_NAME = 'federation-watch.jsonl' as const
/** The alert kinds of 018 section 6, plus `anchor_revoked` for the one trust status the section names without an alert: keys that overlapped past the bound. */
export type WatchAlertKind = 'announcement_lagging' | 'announcement_stale' | 'anchor_expiring' | 'transition_proposed' | 'transition_effective'
  | 'anchor_lapsed' | 'anchor_expired' | 'key_revoked' | 'anchor_revoked'

/** From this close to a key's `until`, the accepted key is reported `expiring` (018 section 5.1; a local v1 value). */
export const ANCHOR_LAGGING_MS = 15 * 60 * 1000
/** The default minimum interval between identical alerts for one instance, unless one is already recorded for that transition. */
export const ALERT_HOLD_MS = 6 * 60 * 60 * 1000

/** One derived alert: its kind, the instance it belongs to, and the earliest instant it may be repeated. */
export interface WatchAlert {
  readonly instanceId: string
  readonly kind: WatchAlertKind
  /** The `trust-transition` the alert belongs to, for `transition_proposed` and `transition_effective`. */
  readonly transition?: string
  /** The instant the alert was derived; the watch log records it as `observedAt` and de-duplicates against it. */
  readonly at: string
}

/** What the derivation states about one instance: three independent dimensions and the alerts that follow from them. */
export interface WatchDerivation {
  readonly instanceId: string
  readonly freshness: WatchFreshness
  readonly trustStatus: WatchTrustStatus
  readonly alerts: readonly WatchAlert[]
  /** The instant the state last accepted content expires, when it did; the freshness dimension has no meaning without it. */
  readonly lastAcceptedExpiresAt?: string
  /** The transition digest the trust status belongs to, when it does. */
  readonly transition?: string
}

/** The state a watcher derives from: the accepted pin, the instance's state (when the store has one) and the instant. */
export interface WatchInput {
  readonly pin: Pin
  readonly state?: FederationInstanceState
  readonly now: number
}

const iso = (millis: number): string => new Date(millis).toISOString()

/**
 * The freshness of the last accepted announcement: how close to its own `expiresAt` the instant is, or `unknown` when the store has nothing it
 * observed. The expiry is the declaration's: a retained revision keeps the one its announcement carried, and a state that carries no such expiry
 * (a rebootstrap mark) is `unknown`, never guessed from the instant it was accepted.
 */
function freshnessOf(state: FederationInstanceState | undefined, now: number): { freshness: WatchFreshness; expiresAt?: string } {
  const expiresAt = state?.revisions?.[0]?.expiresAt
  if (expiresAt === undefined || state?.lastAccepted === undefined) return { freshness: 'unknown' }
  const at = Date.parse(expiresAt)
  if (!Number.isFinite(at)) return { freshness: 'unknown' }
  if (at <= now) return { freshness: 'stale', expiresAt }
  return { freshness: at - now <= LAGGING_WINDOW_MS ? 'lagging' : 'current', expiresAt }
}

/** How many keys of the pin are accepted at `now`: the anchor status hangs on whether any key can still sign. */
const acceptedNow = (pin: Pin, now: number): number => pin.keys.filter(key => isAccepted(pin, key, now)).length

/**
 * Derives the trust status of one instance from the pin and its state (018 section 5.2). The order is deliberate, and a later row never overrides an
 * earlier one: a pushed-back state and a fully retired key set are stated before any window is considered, because neither has a window to speak of.
 */
function trustStatusOf(pin: Pin, state: FederationInstanceState | undefined, now: number): { trustStatus: WatchTrustStatus; transition?: string } {
  if (state === undefined) return { trustStatus: 'state_missing' }
  const accepted = state.lastAccepted
  if (accepted === undefined) return { trustStatus: 'state_missing' }
  // every accepted key retired or ended, or the epoch owner revoked: nothing of the pin can decide a revision any more
  if (acceptedNow(pin, now) === 0) return { trustStatus: 'expired' }
  const owner = pin.keys.find(key => key.keyId === accepted.keyId)
  if (owner === undefined || isRevoked(pin, owner.keyId, now)) return { trustStatus: 'revoked' }
  // a window the operator opened by accepting a transition
  if (accepted.nextKeyId !== undefined && accepted.nextKeyId !== null) {
    if (accepted.closedAt !== undefined) return { trustStatus: 'rotation_review', ...(accepted.transition == null ? {} : { transition: accepted.transition }) }
    const openedAt = Date.parse(accepted.windowOpenedAt ?? '')
    const lapsed = Number.isFinite(openedAt) && openedAt + ROTATION_GRACE_MS <= now
    return { trustStatus: lapsed ? 'rotation_lapsed' : 'rotation_pending',
      ...(accepted.transition == null ? {} : { transition: accepted.transition }) }
  }
  return { trustStatus: 'active' }
}

/** `true` when some accepted key has already overlapped another for longer than the 72 h bound. */
const overlapExpired = (pin: Pin, now: number): boolean => overlaps(pin, now).expired.length > 0

/**
 * Derives freshness, trust status and the alerts of one instance. Pure: the pin and the state are read, never changed, and the alerts are statements
 * about the instant `now`, not actions.
 *
 * The derivation never reads a receipt's `suggested` as a trust status. A revision the lifecycle observed as `suggested` while the status is
 * `rotation_pending` leaves the status at `rotation_pending` with the `transition_proposed` alert: only an accepted pin moves trust.
 */
export function deriveWatch(input: WatchInput): WatchDerivation {
  const { pin, state, now } = input
  const { freshness, expiresAt } = freshnessOf(state, now)
  const { trustStatus, transition } = trustStatusOf(pin, state, now)
  const alerts: WatchAlert[] = []
  const alert = (kind: WatchAlertKind): void => {
    // the transition alerts carry the transition they are about; the others describe the instance and carry none
    const about = kind === 'transition_proposed' || kind === 'transition_effective' ? transition : undefined
    alerts.push({ instanceId: pin.instanceId, kind, at: iso(now), ...(about === undefined ? {} : { transition: about }) })
  }
  // freshness alerts describe the declaration, never the trust: a stale announcement under `active` trust is exactly what a late publisher looks like
  if (freshness === 'lagging') alert('announcement_lagging')
  if (freshness === 'stale') alert('announcement_stale')
  // trust alerts
  if (trustStatus === 'active' || trustStatus === 'rotation_pending') {
    const used = usableKeys(pin, now)
    if (used.some(key => key.until !== null && Date.parse(key.until) - now <= ANCHOR_LAGGING_MS)) alert('anchor_expiring')
  }
  if (trustStatus === 'rotation_pending') alert('transition_proposed')
  if (trustStatus === 'rotation_review') alert('transition_effective')
  if (trustStatus === 'rotation_lapsed') alert('anchor_lapsed')
  if (trustStatus === 'expired') alert('anchor_expired')
  if (trustStatus === 'revoked') alert('key_revoked')
  if (trustStatus !== 'state_missing' && trustStatus !== 'expired' && overlapExpired(pin, now)) alert('anchor_revoked')
  return { instanceId: pin.instanceId, freshness, trustStatus, alerts,
    ...(expiresAt === undefined ? {} : { lastAcceptedExpiresAt: expiresAt }),
    ...(transition === undefined ? {} : { transition }) }
}

/** One line of `federation-watch.jsonl`: the derivation, the record that produced it and the pin it was read under. */
export interface WatchRecord {
  readonly kind: 'federation-watch'
  readonly schemaVersion: 1
  readonly instanceId: string
  readonly observedAt: string
  readonly freshness: WatchFreshness
  readonly trustStatus: WatchTrustStatus
  readonly pinVersion: number
  readonly pinDigest: string
  readonly stateDigest: string
  readonly lastAccepted?: { readonly generation: number; readonly epoch: number; readonly keyId: string; readonly contentDigest: string }
  readonly lastAcceptedExpiresAt?: string
  readonly transition?: string
  /** The alert derived at this evaluation, when one was; an alert is reported once and never acted on. */
  readonly alert?: { readonly kind: WatchAlertKind; readonly at: string; readonly notBefore: string }
}

/** What was evaluated: the pin, the instance state and the state document it belongs to. */
export interface WatchEvaluation {
  readonly pin: Pin
  readonly state?: FederationInstanceState
  readonly store?: TrustState
  readonly now: number
}

/** The store's own digest, or the empty marker when the watcher has no store to name (it never invents one). */
const digestOfStore = (store: TrustState | undefined): string => store === undefined ? '' : stateDigest(store)

/** The digest of a derivation's alert, for de-duplication: one alert per (instance, kind, transition). */
export const alertKey = (alert: { instanceId: string; kind: WatchAlertKind; transition?: string }): string =>
  `${alert.instanceId}\u0000${alert.kind}\u0000${alert.transition ?? ''}`

/**
 * Evaluates one instance into one record, holding every identical alert seen since its `notBefore`. `lastAlerts` maps an [alertKey] to the instant it
 * was last reported; an alert whose last report is inside the hold is not reported again, but the evaluation is still recorded: the record says how
 * the instance stands whether or not its alert was news.
 */
export function evaluateWatch(input: WatchEvaluation, lastAlerts: Readonly<Record<string, string>> = {},
  options: { holdMs?: number } = {}): { record: WatchRecord; lastAlerts: Record<string, string> } {
  const derived = deriveWatch({ pin: input.pin, ...(input.state === undefined ? {} : { state: input.state }), now: input.now })
  const holdMs = options.holdMs ?? ALERT_HOLD_MS
  const next = { ...lastAlerts }
  const due = derived.alerts.find(candidate => {
    const reported = next[alertKey(candidate)]
    return reported === undefined || Date.parse(candidate.at) - Date.parse(reported) >= holdMs
  })
  if (due !== undefined) next[alertKey(due)] = due.at
  const accepted = input.state?.lastAccepted
  const record: WatchRecord = {
    kind: 'federation-watch',
    schemaVersion: 1,
    instanceId: derived.instanceId,
    observedAt: iso(input.now),
    freshness: derived.freshness,
    trustStatus: derived.trustStatus,
    pinVersion: input.pin.version,
    pinDigest: pinDigest(input.pin),
    stateDigest: digestOfStore(input.store),
    ...(accepted === undefined ? {} : { lastAccepted: { generation: accepted.generation, epoch: accepted.epoch, keyId: accepted.keyId,
      contentDigest: accepted.contentDigest } }),
    ...(derived.lastAcceptedExpiresAt === undefined ? {} : { lastAcceptedExpiresAt: derived.lastAcceptedExpiresAt }),
    ...(derived.transition === undefined ? {} : { transition: derived.transition }),
    ...(due === undefined ? {} : { alert: { kind: due.kind, at: due.at, notBefore: iso(Date.parse(due.at) + holdMs) } }),
  }
  return { record, lastAlerts: next }
}

/** The record printed for an instance whose store cannot be read: it says so, and it names no freshness. */
export const unreadableRecord = (instanceId: string, now: number, failure: 'state_missing' | 'state_unreadable'): WatchRecord & { failure: string } => ({
  kind: 'federation-watch', schemaVersion: 1, instanceId, observedAt: iso(now), freshness: 'unknown', trustStatus: 'state_missing', pinVersion: 0,
  pinDigest: '', stateDigest: '', failure,
})

