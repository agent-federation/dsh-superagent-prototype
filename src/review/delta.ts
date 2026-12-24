/**
 * The delta of a re-review: what changed between the findings of the previous review of a pull request and the
 * findings of the review of its new head. Findings match on the anchor that identifies them (file, line, severity and
 * problem), so a moved or reworded finding is reported as changed rather than silently kept.
 */
import type { ReviewFinding } from './contracts.ts'

/** Findings that the new review reports and the previous one did not, no longer reports, and still reports unchanged. */
export interface ReviewDelta {
  /** The reviewed head of the earlier review this one is compared with. */
  fromHeadSha: string
  /** The reviewed head of this review. */
  toHeadSha: string
  added: ReviewFinding[]
  removed: ReviewFinding[]
  unchanged: ReviewFinding[]
  /** Whether the set of findings changed at all, so an unchanged re-review is stated as such. */
  changed: boolean
}

/** The identity of a finding across reviews: its file and line anchor, severity and problem text. */
export const findingKey = (finding: ReviewFinding): string =>
  JSON.stringify([finding.file, finding.line, finding.severity, finding.problem])

/** Compares the findings of the previous review at `fromHeadSha` with those of `findings` at `toHeadSha`. */
export function reviewDelta(fromHeadSha: string, previous: readonly ReviewFinding[], toHeadSha: string, findings: readonly ReviewFinding[]): ReviewDelta {
  const before = new Map(previous.map(finding => [findingKey(finding), finding]))
  const after = new Map(findings.map(finding => [findingKey(finding), finding]))
  const added = [...after].filter(([key]) => !before.has(key)).map(([, finding]) => finding)
  const removed = [...before].filter(([key]) => !after.has(key)).map(([, finding]) => finding)
  const unchanged = [...after].filter(([key]) => before.has(key)).map(([, finding]) => finding)
  return { fromHeadSha, toHeadSha, added, removed, unchanged, changed: added.length > 0 || removed.length > 0 }
}
