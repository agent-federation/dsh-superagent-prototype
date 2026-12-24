/**
 * A draft denial receipt for the G-spike (#221).
 *
 * A refusal must be attributable: who delegated, which delegation was denied, which reviewer was refused and why. The
 * receipt is data, not authority; it records a denial, it does not grant or restore anything.
 */
import type { ReviewRefusalReason } from '../../src/review/evidence.ts'
import type { DelegationScope, SignedDelegation } from './delegation.ts'

/** One attributable denial of a review delegation. */
export interface ReviewDenial {
  schemaVersion: 1
  kind: 'review.denial/0'
  delegationId: string
  /** The canonical digest of the delegation that was denied, so the denial cannot be moved to another envelope. */
  delegationDigest: string
  /** The issuer that delegated the review. */
  actor: string
  /** The reviewer identity the delegation named. */
  subject: string
  scope: DelegationScope
  reason: ReviewRefusalReason
  message: string
  at: string
}

/** Build the denial receipt from the signed delegation and the host's refusal. */
export function denialOf(delegation: SignedDelegation, refusal: { reason: ReviewRefusalReason; message: string }, at: string): ReviewDenial {
  return {
    schemaVersion: 1,
    kind: 'review.denial/0',
    delegationId: delegation.payload.delegationId,
    delegationDigest: delegation.digest,
    actor: delegation.payload.issuer.id,
    subject: delegation.payload.subject.id,
    scope: { ...delegation.payload.scope, paths: [...delegation.payload.scope.paths] },
    reason: refusal.reason,
    message: refusal.message,
    at,
  }
}
