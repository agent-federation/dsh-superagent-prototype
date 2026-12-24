/**
 * The lifecycle evaluation of one federation announcement (#180, slice 2 of the #171 decision).
 *
 * #162 decides one announcement against a bare anchor and a last-seen generation ([`observeAnnouncement`](./verify.ts)). This module decides the
 * same announcement against the lifecycle: an accepted `federation-pin` ([`trust.ts`]), the state store ([`state.ts`]) and the fixed order of 018
 * section 5.3 — duplicate members and schema, instance, the signer's state, signature, time, scope, then the three revision operations of section
 * 5.4 and the generation ladder. It writes nothing: the receipt is evidence for a person, and the state it returns is the caller's to persist.
 *
 * A missing store is not a licence to accept: without an accepted content record nothing is admitted, and every well-formed announcement is
 * `state_missing` until an operator rebootstraps. The #162 receipt vocabulary and the #162 `contentDigest` are unchanged; the lifecycle adds the
 * operation, the epoch and the trust status a receipt names.
 */
import {
  announcementContent, announcementContentDigest, announcementEpochKey, boundContent, observedAnnouncementDigest, parseAnnouncement,
  verifyAnnouncementSignature, type Announcement, type AnnouncementFailure,
} from './announcement.ts'
import { duplicateMembers } from './dupjson.ts'
import { SEEN_STATEMENTS_MAX, type FederationInstanceState, type SeenStatement } from './state.ts'
import { isAccepted, isRevoked, type Pin } from './trust.ts'

/** Tolerated clock skew for `issuedAt`, as #162 states it. */
const ISSUED_SKEW_MS = 5 * 60 * 1000
/** The longest announcement lifetime A accepts, as #162 states it. */
const MAX_ANNOUNCEMENT_LIFETIME_MS = 24 * 60 * 60 * 1000
/** From four hours before expiry, a continuing announcement is reported as lagging, as #162 states it; the watcher reuses it. */
export const LAGGING_WINDOW_MS = 4 * 60 * 60 * 1000
/** How fresh an announcement is: `stale` means expired and never produces a suggestion. */
type Freshness = 'current' | 'lagging' | 'stale' | 'unknown'

/** The longest a transition window stays open after A first observed the transition (018 section 6; a local value, not a protocol one). */
export const ROTATION_GRACE_MS = 6 * 60 * 60 * 1000

/**
 * The decision of one announcement (018 sections 5.3 and 5.4): the #162 ladder (`suggested`, `idempotent`, `rollback`, `conflict`, `expired`,
 * `outside_scope`, `invalid`) plus what an epoch adds — a `content_update` by the key that owns the accepted epoch and a `rotation` by the successor an
 * accepted transition promoted — and the refusals those two operations make possible.
 */
export type LifecycleDecision = 'suggested' | 'content_update' | 'rotation' | 'idempotent' | 'rollback' | 'conflict' | 'expired'
  | 'outside_scope' | 'invalid' | 'duplicate_member' | 'untrusted_instance' | 'untrusted_key' | 'revoked_key' | 'expired_key'
  | 'rotated_key' | 'rotation_pending' | 'anchor_lapsed' | 'transition_mismatch'

/** The refusal vocabulary beyond #162's announcement codes: the evidence codes of 018 sections 5.3, 5.4 and 12. */
export type LifecycleFailure = AnnouncementFailure
  | 'duplicate_member' | 'state_missing' | 'state_unreadable' | 'untrusted_instance' | 'untrusted_key' | 'revoked_key' | 'expired_key'
  | 'rotated_key' | 'rotation_pending' | 'anchor_lapsed' | 'transition_mismatch'

/** The three revision operations of 018 section 5.4, as one receipt names them. */
export type RevisionOperation = 'heartbeat' | 'content_update' | 'rotation' | 'none'

/**
 * One lifecycle receipt. It is the #162 receipt extended rather than replaced: `suggested`, `authorized: false`, `freshness` and the observed-bytes
 * digest mean what they meant, and `epoch`, `operation` and `trustStatus` are what the lifecycle adds. It is evidence for a person, never authority.
 */
export interface LifecycleReceipt {
  readonly decision: LifecycleDecision
  readonly suggested: boolean
  /** Always false: discovery never transfers execution authority. */
  readonly authorized: false
  readonly instanceId: string
  /** The key the announcement names, whether or not the pin accepts it. */
  readonly keyId: string
  /** The pinned key whose signature verified, once one did. */
  readonly signer?: string
  readonly observedAt: string
  readonly generation: number
  /** The #162 `contentDigest`, computed by the unmodified #162 function. */
  readonly contentDigest?: string
  /** The accepted epoch, once the receipt names accepted content. */
  readonly epoch?: number
  readonly operation: RevisionOperation
  /** `rotation_pending` while an accepted transition's window is open; `rotation_review` once the revision that closed it is accepted. */
  readonly trustStatus: 'active' | 'rotation_pending' | 'rotation_review'
  readonly issuedAt?: string
  readonly expiresAt?: string
  readonly freshness: Freshness
  /** What the state store held when the observation arrived: `missing` is the first run, or a lost store. */
  readonly state: 'missing' | 'unreadable' | 'present'
  /** SHA-256 of the exact received representation, including its signature: evidence for accepted and refused observations alike. */
  readonly observedAnnouncementDigest: string
  readonly failure?: LifecycleFailure
  readonly detail?: string
}

/** The result of one evaluation: the receipt, and the state the caller persists when the observation accepted something. */
export interface LifecycleObservation {
  readonly receipt: LifecycleReceipt
  /** The state to write; `undefined` when nothing changed (a heartbeat, a refusal) or the store could not be read. */
  readonly next?: FederationInstanceState
  /** The parsed announcement, when it parsed. */
  readonly announcement?: Announcement
}

/** The lifecycle evaluation input: the accepted pin, the store's record of the instance, the received bytes and the instant. */
export interface EvaluateInput {
  readonly pin: Pin
  /** The instance state as the store holds it; `undefined` is a store with no record of this instance. */
  readonly state: FederationInstanceState | undefined
  /** Why there is no readable state, when that is what happened: an unreadable store reports every observation and writes nothing. */
  readonly stateFailure?: 'state_missing' | 'state_unreadable'
  readonly raw: string
  readonly now: number
}

/** The statements list with one observation recorded: newest first, deduplicated by digest, bounded to `SEEN_STATEMENTS_MAX`. */
function remember(statements: readonly SeenStatement[], statement: SeenStatement): SeenStatement[] {
  return [statement, ...statements.filter(seen => seen.statementDigest !== statement.statementDigest)].slice(0, SEEN_STATEMENTS_MAX)
}

/** Two scope lists as the same set of repositories, compared case-insensitively, as #162 compares a repository. */
function sameScope(left: readonly string[], right: readonly string[]): boolean {
  const sorted = (values: readonly string[]): string[] => values.map(repository => repository.toLowerCase()).sort((a, b) => a.localeCompare(b))
  const [a, b] = [sorted(left), sorted(right)]
  return a.length === b.length && a.every((repository, index) => repository === b[index])
}

/** What a receipt is built from once the announcement, its signer and its time are established. */
interface Evidence {
  readonly announcement: Announcement
  readonly signer: string
  readonly issuedAt: string
  readonly expiresAt: string
  readonly contentDigest: string
  readonly freshness: Freshness
  readonly state: LifecycleReceipt['state']
  readonly observedAt: string
  readonly observed: string
}

/**
 * Evaluates one announcement against the accepted pin and the state store (018 sections 5.3 and 5.4; #180). Pure: it returns the receipt and, when the
 * observation accepted content, the next instance state; it writes nothing and never mutates its inputs.
 *
 * The order is fixed, and every step refuses rather than falls through:
 *
 * 1. duplicate member names on decoded names, then the strict #162 schema;
 * 2. the instance is the pin's instance (`untrusted_instance`);
 * 3. the signer is a key of the pin, and its state at `now` decides the refusal (`untrusted_key`, `revoked_key`, `expired_key`);
 * 4. the Ed25519 signature with that pinned key (`invalid_signature`), never one a proposal supplied;
 * 5. time, exactly as #162 states it (`issued_in_future`, `invalid_timestamp`, `too_long`, `expired`), and the freshness it implies;
 * 6. the scope equals the pin's (`outside_scope`): a publisher may publish anything, but it cannot widen what A pinned;
 * 7. the operation against the accepted content (section 5.4): a heartbeat of the accepted content by the key that published it (`idempotent`), a
 *    `content_update` by that same key, or a `rotation` by the successor an accepted transition promoted, inside its window. Any other key is
 *    `rotation_pending` (or `anchor_lapsed` once the window outlived `ROTATION_GRACE_MS`), and a revision of content the key never published is
 *    `rotated_key`;
 * 8. the generation ladder: higher is accepted, equal is `idempotent` or `conflict`, lower is `rollback`.
 *
 * A missing store is not a licence to accept: without a `lastAccepted` record nothing is admitted and every well-formed announcement is
 * `state_missing` (018 section 12), until an operator rebootstraps.
 */
export function evaluateAnnouncement(input: EvaluateInput): LifecycleObservation {
  const { pin, now, raw } = input
  const observedAt = new Date(now).toISOString()
  const state: LifecycleReceipt['state'] = input.stateFailure === 'state_unreadable' ? 'unreadable'
    : input.stateFailure === 'state_missing' || input.state === undefined ? 'missing' : 'present'
  const observed = observedAnnouncementDigest(raw)
  /** A receipt for an announcement that has not parsed: only what the pin and the instant can state. */
  const bare = (decision: LifecycleDecision, failure: LifecycleFailure, detail: string): LifecycleObservation => ({
    receipt: { decision, suggested: false, authorized: false, instanceId: pin.instanceId, keyId: '', observedAt, generation: -1, operation: 'none',
      trustStatus: 'active', freshness: 'unknown', state, observedAnnouncementDigest: observed, failure, detail },
  })

  if (input.stateFailure === 'state_unreadable')
    return bare('invalid', 'state_unreadable', 'the state store cannot be read, so nothing is decided and nothing is written')
  // 1. the raw text before any parser: a repeated member name is refused, not resolved by whichever value JSON.parse keeps
  let duplicates
  try { duplicates = duplicateMembers(raw) } catch (error) {
    return bare('invalid', 'invalid_schema', `unreadable announcement: ${(error as Error).message}`)
  }
  if (duplicates.length > 0) return bare('duplicate_member', 'duplicate_member', `repeated member ${duplicates[0]!.member} at ${duplicates[0]!.path}`)
  let value: unknown
  try { value = JSON.parse(raw) } catch (error) { return bare('invalid', 'invalid_schema', `unreadable announcement: ${(error as Error).message}`) }
  const parsed = parseAnnouncement(value)
  if (!parsed.ok) return bare('invalid', parsed.failure, parsed.detail)
  const announcement = parsed.announcement
  /** A receipt for an announcement that parsed but is not (yet) signed off. */
  const reject = (decision: LifecycleDecision, failure: LifecycleFailure, detail: string, freshness: Freshness = 'unknown',
    extra: Partial<LifecycleReceipt> = {}): LifecycleObservation => ({
    announcement,
    receipt: { decision, suggested: false, authorized: false, instanceId: pin.instanceId, keyId: announcement.keyId, observedAt,
      generation: announcement.generation, operation: 'none', trustStatus: 'active', freshness, state, observedAnnouncementDigest: observed, failure, detail,
      ...extra },
  })

  // 2. the instance
  if (announcement.instanceId !== pin.instanceId)
    return reject('untrusted_instance', 'untrusted_instance', `the announcement names ${announcement.instanceId}; the pin names ${pin.instanceId}`)

  // 3. the signer and its state at `now` (018 section 5.1)
  const key = pin.keys.find(candidate => candidate.keyId === announcement.keyId)
  if (key === undefined) return reject('untrusted_key', 'untrusted_key', `${announcement.keyId} is not a key of the accepted pin`)
  if (isRevoked(pin, key.keyId, now)) return reject('revoked_key', 'revoked_key', `${key.keyId} is revoked at now`, 'unknown', { signer: key.keyId })
  if (!isAccepted(pin, key, now)) return reject('expired_key', 'expired_key', `${key.keyId} is not accepted at now`, 'unknown', { signer: key.keyId })
  const signer = key.keyId

  // 4. the signature, verified with the key the pin holds
  if (!verifyAnnouncementSignature(announcement, key.publicKey))
    return reject('invalid', 'invalid_signature', 'the announcement signature is not valid for the pinned key', 'unknown', { signer })

  // 5. time, in the #162 order and with its bounds
  const issuedAt = Date.parse(announcement.issuedAt)
  const expiresAt = Date.parse(announcement.expiresAt)
  const timed = { signer, issuedAt: announcement.issuedAt, expiresAt: announcement.expiresAt }
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= issuedAt)
    return reject('invalid', 'invalid_timestamp', 'issuedAt/expiresAt are not a valid interval', 'unknown', timed)
  if (issuedAt > now + ISSUED_SKEW_MS) return reject('invalid', 'issued_in_future', 'issuedAt is in the future', 'unknown', timed)
  if (expiresAt - issuedAt > MAX_ANNOUNCEMENT_LIFETIME_MS)
    return reject('invalid', 'too_long', 'the announcement lifetime exceeds the maximum', 'unknown', timed)
  const freshness: Freshness = expiresAt - now <= LAGGING_WINDOW_MS ? 'lagging' : 'current'
  const contentDigest = announcementContentDigest(announcement)
  const dated = { ...timed, contentDigest }
  if (expiresAt <= now) return reject('expired', 'expired', 'the announcement has expired', 'stale', dated)

  // 6. the scope equals the pin's
  if (!sameScope(announcement.scope.repositories.include, pin.scope.include) || !sameScope(announcement.scope.repositories.exclude, pin.scope.exclude))
    return reject('outside_scope', 'outside_scope', "the announcement scope is not the pin's scope", freshness, dated)

  // 7. the operation, and 8. the ladder, against the accepted content
  const instance = input.state
  const accepted = instance?.lastAccepted
  if (instance === undefined || accepted === undefined)
    return reject('invalid', 'state_missing', 'no accepted content for this instance: read-only until a rebootstrap', freshness, dated)
  const owns = accepted.keyId === key.keyId
  const promotes = accepted.nextKeyId === key.keyId
  const windowOpen = promotes && accepted.closedAt === undefined && Date.parse(accepted.windowOpenedAt ?? '') + ROTATION_GRACE_MS > now
  const windowStatus: LifecycleReceipt['trustStatus'] = windowOpen ? 'rotation_pending'
    : promotes && accepted.closedAt !== undefined ? 'rotation_review' : 'active'
  /** A refusal of a well-formed, signed announcement: it names the operation the announcement attempted and the status it leaves behind. */
  const verdict = (decision: LifecycleDecision, failure: LifecycleFailure, detail: string, operation: RevisionOperation,
    trustStatus: LifecycleReceipt['trustStatus']): LifecycleObservation => ({
    announcement,
    receipt: { decision, suggested: false, authorized: false, instanceId: pin.instanceId, keyId: key.keyId, signer: key.keyId, observedAt,
      generation: announcement.generation, epoch: accepted.epoch, operation, trustStatus, freshness, state, observedAnnouncementDigest: observed,
      failure, detail, issuedAt: announcement.issuedAt, expiresAt: announcement.expiresAt, contentDigest },
  })

  if (announcement.generation < accepted.generation)
    return owns || promotes
      ? verdict('rollback', 'rollback', `generation ${announcement.generation} is older than the accepted ${accepted.generation}`,
        owns ? 'content_update' : 'rotation', windowStatus)
      : verdict('rotated_key', 'rotated_key',
        `generation ${announcement.generation} is older than the accepted ${accepted.generation}, and ${key.keyId} published no accepted content of its own`,
        'none', windowStatus)
  if (announcement.generation === accepted.generation) {
    if (!owns)
      return verdict('rotated_key', 'rotated_key', `${key.keyId} published no accepted content at generation ${announcement.generation}`, 'none', windowStatus)
    if (contentDigest !== accepted.contentDigest)
      return verdict('conflict', 'conflict', `generation ${announcement.generation} has content the accepted content does not`, 'content_update', windowStatus)
    return { announcement, receipt: { ...verdict('idempotent', 'rollback', 'the same generation and content were already accepted', 'heartbeat',
      windowStatus).receipt, failure: undefined } }
  }
  // a higher generation: the epoch's own key updates the content, or the promoted successor closes the window
  if (!owns && !promotes)
    return verdict('rotation_pending', 'rotation_pending', `${key.keyId} holds no revision authority over the accepted epoch`, 'none', windowStatus)
  if (promotes && accepted.closedAt !== undefined)
    return verdict('rotation_pending', 'rotation_pending', `${key.keyId} already closed the accepted window`, 'none', 'rotation_review')
  if (promotes && !windowOpen)
    return verdict('anchor_lapsed', 'anchor_lapsed', `the window opened for ${key.keyId} outlived the ${ROTATION_GRACE_MS / 3_600_000} h grace`, 'none',
      'rotation_pending')
  // the transition binds the content A stored at the next epoch: content the store did not keep is a mismatch, never an implicit yes
  if (promotes && (instance.content === undefined || accepted.epochKey === undefined
    || announcementEpochKey(boundContent(instance.content), accepted.epoch + 1) !== accepted.epochKey))
    return verdict('transition_mismatch', 'transition_mismatch', 'the transition does not bind the accepted content at the next epoch', 'rotation',
      'rotation_pending')
  return accept({ announcement, signer, issuedAt: announcement.issuedAt, expiresAt: announcement.expiresAt, contentDigest, freshness, state,
    observedAt, observed }, instance, accepted, promotes)
}

/**
 * Accepts one revision: a `content_update` keeps the epoch and any open transition; the `rotation` that closes an open window advances the epoch by one,
 * closes the window and keeps the binding the transition introduced. The retained content, the statements and the retained revisions move together, and
 * the returned state is a new object.
 */
function accept(evidence: Evidence, instance: FederationInstanceState, accepted: NonNullable<FederationInstanceState['lastAccepted']>,
  rotation: boolean): LifecycleObservation {
  const { announcement, contentDigest } = evidence
  const epoch = rotation ? accepted.epoch + 1 : accepted.epoch
  const preservedWindow = {
    ...(accepted.epochKey === undefined ? {} : { epochKey: accepted.epochKey }),
    ...(accepted.nextKeyId === undefined ? {} : { nextKeyId: accepted.nextKeyId }),
    ...(accepted.transition === undefined ? {} : { transition: accepted.transition }),
    ...(accepted.windowOpenedAt === undefined ? {} : { windowOpenedAt: accepted.windowOpenedAt }),
  }
  const lastAccepted: NonNullable<FederationInstanceState['lastAccepted']> = {
    generation: announcement.generation,
    contentDigest,
    keyId: evidence.signer,
    epoch,
    acceptedAt: evidence.observedAt,
    ...(rotation ? { ...(accepted.epochKey === undefined ? {} : { epochKey: accepted.epochKey }), nextKeyId: null,
      transition: accepted.transition ?? null, ...(accepted.windowOpenedAt === undefined ? {} : { windowOpenedAt: accepted.windowOpenedAt }),
      closedAt: evidence.observedAt } : preservedWindow),
  }
  return {
    announcement,
    receipt: { decision: rotation ? 'rotation' : 'content_update', suggested: true, authorized: false, instanceId: announcement.instanceId,
      keyId: evidence.signer, signer: evidence.signer, observedAt: evidence.observedAt, generation: announcement.generation, contentDigest, epoch,
      operation: rotation ? 'rotation' : 'content_update', trustStatus: rotation ? 'rotation_review' : 'active', issuedAt: evidence.issuedAt,
      expiresAt: evidence.expiresAt, freshness: evidence.freshness, state: evidence.state, observedAnnouncementDigest: evidence.observed },
    next: {
      ...instance,
      lastAccepted,
      content: announcementContent(announcement),
      seenStatements: remember(instance.seenStatements, { statementDigest: evidence.observed, generation: announcement.generation, contentDigest,
        keyId: evidence.signer, decision: 'suggested', observedAt: evidence.observedAt }),
      revisions: [{ generation: announcement.generation, contentDigest, keyId: evidence.signer, epoch, issuedAt: evidence.issuedAt,
        expiresAt: evidence.expiresAt, acceptedAt: evidence.observedAt, statementDigest: evidence.observed },
      ...(instance.revisions ?? []).filter(revision => revision.statementDigest !== evidence.observed)].slice(0, SEEN_STATEMENTS_MAX),
    },
  }
}
