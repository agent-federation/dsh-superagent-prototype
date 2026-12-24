/**
 * A-side discovery verification for the two-instance PoC (#162).
 *
 * This module verifies a signed announcement against one out-of-band trust anchor and one local last-seen record. It never
 * calls the peer, opens a socket, creates a Ticket, changes Policy or transfers authority. The receipt says `suggested`, not
 * `authorized`; a human decides whether to follow it and the destination performs its own admission.
 *
 * This module is #162 exactly as it shipped: the anchor, the receipt and `observeAnnouncement` are unchanged, so the trust files that predate the
 * pin keep their reader. The lifecycle of #171 decides the same announcement against an accepted pin and a state store in
 * [`lifecycle.ts`](./lifecycle.ts).
 */
import { announcementContentDigest, observedAnnouncementDigest, parseAnnouncement, verifyAnnouncementSignature, type Announcement,
  type AnnouncementFailure } from './announcement.ts'

/** The A-side trust anchor: an expected instance, key and repository, pinned out of band. */
export interface FederationTrust {
  readonly instanceId: string
  readonly keyId: string
  /** PEM, or 32 raw Ed25519 bytes encoded as base64url. */
  readonly publicKey: string
  /** The only repository this A will accept in B's declared scope. */
  readonly repository: string
}

/** The last accepted semantic content for one instance, used to detect rollback and torn records. */
export interface SeenGeneration {
  readonly generation: number
  readonly contentDigest: string
}

/** A local store for last-seen generations. The CLI backs this with a JSON file; tests use memory. */
export interface FederationState {
  get(instanceId: string): SeenGeneration | undefined
  set(instanceId: string, seen: SeenGeneration): void
}

/** In-memory state, sufficient for one verifier process and for tests. */
export class MemoryFederationState implements FederationState {
  private readonly seen = new Map<string, SeenGeneration>()
  get(instanceId: string): SeenGeneration | undefined { return this.seen.get(instanceId) }
  set(instanceId: string, seen: SeenGeneration): void { this.seen.set(instanceId, seen) }
}

/** How fresh a verified announcement is. `stale` means expired and never produces a suggestion. */
export type Freshness = 'current' | 'lagging' | 'stale' | 'unknown'
/** The closed verifier decision vocabulary. */
export type ObservationDecision = 'suggested' | 'idempotent' | 'rollback' | 'conflict'
  | 'expired' | 'outside_scope' | 'invalid'

/** What A observed and decided. It is evidence, not authority. */
export interface FederationReceipt {
  readonly decision: ObservationDecision
  readonly suggested: boolean
  /** Always false: discovery never transfers execution authority. */
  readonly authorized: false
  readonly instanceId: string
  readonly repository: string
  readonly observedAt: string
  readonly keyId?: string
  readonly generation?: number
  /** The semantic digest, stored with the last-seen generation for rollback evidence. */
  readonly contentDigest?: string
  /** SHA-256 of the exact received representation, including signature; evidence for rejected observations too. */
  readonly observedAnnouncementDigest?: string
  readonly issuedAt?: string
  readonly expiresAt?: string
  readonly freshness: Freshness
  readonly failure?: AnnouncementFailure
  readonly detail?: string
}

/** A complete observation: the receipt, and the parsed announcement when parsing succeeded. */
export interface FederationObservation {
  readonly receipt: FederationReceipt
  readonly announcement?: Announcement
}

/** The default point at which a continuing announcement is reported as lagging: four hours before expiry. */
export const LAGGING_WINDOW_MS = 4 * 60 * 60 * 1000
/** The longest announcement lifetime A accepts; a long expiry is not a liveness signal. */
export const MAX_ANNOUNCEMENT_LIFETIME_MS = 24 * 60 * 60 * 1000
/** Tolerated clock skew for `issuedAt`. */
export const ISSUED_SKEW_MS = 5 * 60 * 1000

const iso = (millis: number): string => new Date(millis).toISOString()
const includes = (values: readonly string[], repository: string): boolean =>
  values.some(value => value.toLowerCase() === repository.toLowerCase())

/** The base receipt for an announcement that failed before it could be suggested. */
function refused(trust: FederationTrust, now: number, decision: ObservationDecision, freshness: Freshness,
  failure: AnnouncementFailure, detail: string, extra: Partial<FederationReceipt> = {}): FederationReceipt {
  return { decision, suggested: false, authorized: false, instanceId: trust.instanceId, repository: trust.repository,
    observedAt: iso(now), freshness, failure, detail, ...extra }
}

/**
 * Verifies one announcement and applies the local rollback/conflict ladder.
 *
 * Order is deliberate: schema, identity, signature, time, scope, then generation. A malformed or unauthenticated record is never
 * allowed to advance `state`, and only a `suggested` result updates the last-seen generation.
 */
export function observeAnnouncement(value: unknown, trust: FederationTrust, state: FederationState = new MemoryFederationState(),
  now: number = Date.now(), observed: string | Uint8Array | undefined = undefined): FederationObservation {
  const observedDigest = observed === undefined ? undefined : observedAnnouncementDigest(observed)
  const withObserved = (receipt: FederationReceipt): FederationReceipt =>
    observedDigest === undefined ? receipt : { ...receipt, observedAnnouncementDigest: observedDigest }
  const parsed = parseAnnouncement(value)
  if (!parsed.ok) return { receipt: withObserved(refused(trust, now, 'invalid', 'unknown', parsed.failure, parsed.detail)) }
  const announcement = parsed.announcement

  if (announcement.instanceId !== trust.instanceId)
    return { receipt: withObserved(refused(trust, now, 'invalid', 'unknown', 'wrong_instance',
      `announcement names ${announcement.instanceId}, trust expects ${trust.instanceId}`, { keyId: announcement.keyId })) }
  if (announcement.keyId !== trust.keyId)
    return { receipt: withObserved(refused(trust, now, 'invalid', 'unknown', 'wrong_key',
      `announcement names ${announcement.keyId}, trust expects ${trust.keyId}`, { keyId: announcement.keyId })) }
  if (!verifyAnnouncementSignature(announcement, trust.publicKey))
    return { receipt: withObserved(refused(trust, now, 'invalid', 'unknown', 'invalid_signature',
      'the announcement signature is not valid for the pinned key', { keyId: announcement.keyId })) }

  const issuedAt = Date.parse(announcement.issuedAt)
  const expiresAt = Date.parse(announcement.expiresAt)
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= issuedAt)
    return { receipt: withObserved(refused(trust, now, 'invalid', 'unknown', 'invalid_timestamp',
      'issuedAt/expiresAt are not a valid interval', { keyId: announcement.keyId, issuedAt: announcement.issuedAt,
        expiresAt: announcement.expiresAt })) }
  if (issuedAt > now + ISSUED_SKEW_MS)
    return { receipt: withObserved(refused(trust, now, 'invalid', 'unknown', 'issued_in_future',
      'issuedAt is in the future', { keyId: announcement.keyId, issuedAt: announcement.issuedAt, expiresAt: announcement.expiresAt })) }
  if (expiresAt - issuedAt > MAX_ANNOUNCEMENT_LIFETIME_MS)
    return { receipt: withObserved(refused(trust, now, 'invalid', 'unknown', 'too_long',
      'the announcement lifetime exceeds the maximum', { keyId: announcement.keyId, issuedAt: announcement.issuedAt,
        expiresAt: announcement.expiresAt })) }
  if (expiresAt <= now)
    return { receipt: withObserved(refused(trust, now, 'expired', 'stale', 'expired', 'the announcement has expired',
      { keyId: announcement.keyId, issuedAt: announcement.issuedAt, expiresAt: announcement.expiresAt,
        generation: announcement.generation, contentDigest: announcementContentDigest(announcement) })) }

  const freshness: Freshness = expiresAt - now <= LAGGING_WINDOW_MS ? 'lagging' : 'current'
  const scope = announcement.scope.repositories
  if (!includes(scope.include, trust.repository) || includes(scope.exclude, trust.repository))
    return { receipt: withObserved(refused(trust, now, 'outside_scope', freshness, 'outside_scope',
      `${trust.repository} is not in the declared scope`, { keyId: announcement.keyId, issuedAt: announcement.issuedAt,
        expiresAt: announcement.expiresAt, generation: announcement.generation,
        contentDigest: announcementContentDigest(announcement) })) }

  const contentDigest = announcementContentDigest(announcement)
  const seen = state.get(announcement.instanceId)
  const base: FederationReceipt = { decision: 'suggested', suggested: true, authorized: false, instanceId: announcement.instanceId,
    repository: trust.repository, observedAt: iso(now), keyId: announcement.keyId, generation: announcement.generation,
    contentDigest, ...(observedDigest === undefined ? {} : { observedAnnouncementDigest: observedDigest }),
    issuedAt: announcement.issuedAt, expiresAt: announcement.expiresAt, freshness }
  if (!seen) {
    state.set(announcement.instanceId, { generation: announcement.generation, contentDigest })
    return { receipt: base, announcement }
  }
  if (announcement.generation < seen.generation)
    return { receipt: { ...base, decision: 'rollback', suggested: false, failure: 'rollback',
      detail: `generation ${announcement.generation} is older than the last seen ${seen.generation}` }, announcement }
  if (announcement.generation === seen.generation) {
    if (contentDigest !== seen.contentDigest)
      return { receipt: { ...base, decision: 'conflict', suggested: false, failure: 'conflict',
        detail: `generation ${announcement.generation} has different content than the last seen record` }, announcement }
    return { receipt: { ...base, decision: 'idempotent', suggested: false,
      detail: 'the same generation and content were already observed' }, announcement }
  }
  state.set(announcement.instanceId, { generation: announcement.generation, contentDigest })
  return { receipt: base, announcement }
}
