/**
 * A small post-run token-budget guard for the G-spike (#221).
 *
 * PR-Agent reports usage after the run; it cannot be stopped at the provider by this adapter. The guard refuses a result
 * that exceeded the delegated `maxTokens`, so the spike can state the budget failure instead of silently accepting an
 * over-budget review. This is a record-level check, not a provider-side spend cap.
 */
import type { ReviewEngine } from '../../src/app/review-engine.ts'
import type { ReviewOutcome } from '../../src/review/evidence.ts'
import type { ReviewResult } from '../../src/review/contracts.ts'

/** Refuse a successful result whose reported usage exceeds the job's token budget. */
export function budgetedEngine(engine: ReviewEngine): ReviewEngine {
  return {
    async run(job, head): Promise<ReviewOutcome<ReviewResult>> {
      const outcome = await engine.run(job, head)
      if (!outcome.ok) return outcome
      const used = outcome.review.usage?.totalTokens
      if (used !== undefined && used > job.budget.maxTokens) {
        return {
          ok: false,
          refusal: {
            reason: 'evidence_unavailable',
            message: `The review used ${used} tokens, more than the delegated budget of ${job.budget.maxTokens}; the result is refused`,
          },
        }
      }
      return outcome
    },
  }
}
