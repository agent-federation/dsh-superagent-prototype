/**
 * The host's review engine seam: how a review job of `docs/016-reviewer-workflow.md` is actually run.
 *
 * The engine that produces findings (the Guardian adapter of #109) is wired behind this interface. Until it is
 * configured, the seam refuses every job rather than inventing a review, so a request is answered with a closed reason
 * and nothing is stored. The adapter this seam is given must not post, push or merge: the job it receives is data and
 * the result it returns is validated by the contract before anything is persisted.
 */
import type { ReviewJob, ReviewResult } from '../review/contracts.ts'
import type { ReviewOutcome } from '../review/evidence.ts'
import type { ReviewEngineConfig, ReviewModelAnswer } from '../review/service.ts'
import type { CheckoutSource } from '../review/head.ts'

/** The changed files of the reviewed head a run may read: their copies under `root`, and the paths they came from. */
export interface ReviewedHead { root: string; paths: string[] }
/** A review engine: it runs one head-pinned job and returns the result, or refuses without inventing one. */
export interface ReviewEngine {
  run(job: ReviewJob, head: ReviewedHead): Promise<ReviewOutcome<ReviewResult>>
}
/** The host's reviews: the configured engine, checkout and worktree root, and which pull requests are an agent's own. */
export interface ReviewHost {
  engine(): ReviewEngineConfig | undefined
  /**
   * The model reviews run on (#299), resolved from `review.model`, `REVIEW_MODEL` and the session default, or the sentence
   * explaining why a configured model cannot run. Undefined leaves the engine's own identity, as a deployment that
   * configures no review model does.
   */
  model?(): ReviewModelAnswer | { error: string } | undefined
  /** The variable names a review of `finderModel` resolves its credential under, or why its provider has none. */
  credentials?(finderModel: string): { names: string[] } | { error: string }
  /** The checkout that holds the reviewed head; the optional head is the one the request captured. */
  checkout(headSha?: string): CheckoutSource | undefined
  checkoutRoot(): string
  run(job: ReviewJob, head: ReviewedHead): Promise<ReviewOutcome<ReviewResult>>
}

/** Where a reviewed head is checked out, and from which repository, once reviews are configured. */
export const REVIEW_UNCONFIGURED = 'Reviews are not configured on this deployment: no review engine and repository checkout are set'
/** The seam before an engine is configured: it refuses every job with a closed reason, and stores nothing. */
export const unconfiguredReviewEngine: ReviewEngine = {
  run: async () => ({ ok: false, refusal: { reason: 'evidence_unavailable', message: REVIEW_UNCONFIGURED } }),
}
/** The read-only GitHub view a review reads its evidence through, re-exported for the composition root. */
export type { ReviewCommands as ReviewReadCommands } from '../review/evidence.ts'
