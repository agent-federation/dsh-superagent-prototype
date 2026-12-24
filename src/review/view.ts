/**
 * The advisory view of a stored review: what the main Session and a person read. It names no action the review can take:
 * there is no approve, merge, push, comment or label here, so a review's only effect is the report it carries.
 */
import type { ReviewEngineName, ReviewFinding } from './contracts.ts'
import type { ReviewRecord } from './records.ts'

/** One finding as a reader sees it: the anchor, the stable severity and verdict, and the advisory text. */
export interface ReviewFindingView {
  file: string
  line: number | null
  severity: ReviewFinding['severity']
  verdict: ReviewFinding['verdict']
  category: string
  problem: string
  evidence: string
  fix: string
  confidence: number
  /** The one-line anchor a person can jump to, or the file alone for a file-level finding. */
  at: string
}
const view = (finding: ReviewFinding): ReviewFindingView => ({
  file: finding.file, line: finding.line, severity: finding.severity, verdict: finding.verdict ?? null,
  category: finding.category, problem: finding.problem, evidence: finding.evidence, fix: finding.fix, confidence: finding.confidence,
  at: finding.line === null ? finding.file : `${finding.file}:${finding.line}`,
})

/** The reading form of one review, with its head binding and its delta from the previous review of the pull request. */
export interface ReviewView {
  id: string
  repository: string
  prNumber: number
  headSha: string
  baseSequence: number
  status: string
  parseFailed: boolean
  salvaged?: boolean
  /** Whether the review as stored still matches its digest; false means the record is not shown as a review. */
  intact: boolean
  /** Always false: a review is advisory and never approves, merges or changes the reviewed pull request. */
  advisory: true
  publishable: boolean
  /** Whether a newer head has been reviewed on this engine's line: then this record is not that line's current review. */
  stale: boolean
  /** The engine that produced this review, and the configured version when the record carries one. */
  engine: { name: ReviewEngineName; version: string | null }
  summary?: string
  findings: ReviewFindingView[]
  /**
   * The findings a re-review added and no longer reports, and how many it carried over; absent for a first review. The
   * previous comparison is named by both commits, and `retargeted` says whether the base differs: `true` when it does,
   * `false` when the two reviews compared the same base, and `null` when the record predates the flag and the previous
   * base is unknown. `null` is never reported as `false`.
   */
  delta?: { fromBaseSha: string | null; fromHeadSha: string; retargeted: boolean | null; added: ReviewFindingView[];
    removed: ReviewFindingView[]; unchanged: number; changed: boolean }
  checkedAspects: string[]
  notChecked: string[]
  /** What the review could not use, such as an unreadable diff or check snapshot. */
  limitations: string[]
  model: { finder: string | null; skeptic: string | null }
  createdAt: string
}

/** Renders a stored review for reading, given the newest review of the same pull request (to mark it stale). */
export function reviewView(record: ReviewRecord, newest?: ReviewRecord, intact = true): ReviewView {
  const result: ReviewView = {
    id: record.jobId, repository: record.repository, prNumber: record.prNumber, headSha: record.headSha, baseSequence: record.baseSequence,
    status: record.status, parseFailed: record.parseFailed, intact, advisory: true, publishable: record.publishable,
    engine: { name: record.engine, version: record.engineVersion ?? null },
    // A newer comparison of the same pull request supersedes this one, whether or not its head changed.
    stale: newest !== undefined && newest.key !== record.key && newest.baseSequence > record.baseSequence,
    findings: record.findings.map(view), checkedAspects: [...record.checkedAspects], notChecked: [...record.notChecked],
    limitations: [...record.limitations], model: { finder: record.model.finder ?? null, skeptic: record.model.skeptic ?? null },
    createdAt: record.createdAt,
  }
  if (record.summary !== undefined) result.summary = record.summary
  if (record.salvaged !== undefined) result.salvaged = record.salvaged
  if (record.previousHeadSha && record.delta) {
    // A record written before the flag existed reports its delta with an unknown origin, unless both bases are known.
    const known = record.delta.retargeted ?? (record.previousBaseSha == null ? null : record.previousBaseSha !== record.baseRef)
    result.delta = { fromBaseSha: record.previousBaseSha ?? null, fromHeadSha: record.previousHeadSha, retargeted: known,
      added: record.delta.added.map(view), removed: record.delta.removed.map(view), unchanged: record.delta.unchanged, changed: record.delta.changed }
  }
  return result
}

/**
 * Whether a stored review may be presented as the current review of the pull request as it stands at `current`: the
 * review must be of that exact base and head and still intact. A retargeted base or an advanced head makes it stale, and
 * it is then read only as history or a delta.
 */
export function currentReview(record: ReviewRecord, current: { baseSha: string; headSha: string }, intact: boolean): boolean {
  return intact && record.baseRef === current.baseSha && record.headSha === current.headSha
}
