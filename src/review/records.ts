/**
 * Persisted reviews: one record per (repository, pull request, base commit, reviewed head, engine), written once and read back
 * through the contract's canonical form. The record carries the reviewed head and its generation, the findings with
 * their file/line anchors in the stable severity and verdict vocabulary, what the engine did and did not check, and
 * for a re-review the previous head and the delta from its findings.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { EVIDENCE_KINDS, REVIEW_ENGINES, REVIEW_LIMITS, REVIEW_OUTCOMES, REVIEW_REASONING_EFFORTS, SEVERITIES, SKEPTIC_STATUSES, VERDICTS, parseReviewResult,
  reviewEngineFingerprint, reviewResultText, type ReviewEngineName, type ReviewJob, type ReviewResult } from './contracts.ts'

/**
 * The identity of one review: the pull request, the exact commit pair it compared, and the engine that compared them.
 *
 * The base commit is part of it because a retargeted pull request reviews different changes at the same head: reusing a
 * `B1..H1` result for `B2..H1` would report a review of a comparison that was never made.
 */
export interface ReviewIdentity { repository: string; prNumber: number; baseSha: string; headSha: string; engineFingerprint: string }

/** The canonical store key of one review: lowercase repository, then the pull request, base and head commits and engine. */
export const reviewKeyText = (identity: ReviewIdentity): string =>
  `${identity.repository.toLowerCase()}#${identity.prNumber}@${identity.baseSha}..${identity.headSha}:${identity.engineFingerprint}`

/** Bounds of a stored review: the text fields are already bounded by the contract, and these bound the lists. */
export const REVIEW_RECORD_LIMITS = { findings: 500, notChecked: 100, aspects: 100, reviewsPerPull: 1_000 } as const

/** One finding as stored: the contract's normalized shape, whose severity, verdict and line anchor are the stable ones. */
const FindingSchema = z.strictObject({
  file: z.string(), line: z.number().int().min(1).nullable(), severity: z.enum(SEVERITIES), category: z.string(),
  evidence: z.string(), problem: z.string(), fix: z.string(), confidence: z.number().int().min(0).max(100),
  anchor: z.string().nullish(), verdict: z.enum(VERDICTS).nullish(),
  impactScore: z.number().int().nullish(), evidenceKind: z.enum(EVIDENCE_KINDS).nullish(),
  reproCommand: z.string().nullish(), evidenceRef: z.string().nullish(),
})

/** A stored review. Every field of the outcome the engine reported survives, so a re-read changes nothing. */
export const ReviewRecordSchema = z.strictObject({
  jobId: z.string().min(1),
  key: z.string().min(1),
  repository: z.string().min(1),
  prNumber: z.number().int().positive(),
  baseRef: z.string(),
  baseSequence: z.number().int().min(0),
  headSha: z.string(),
  engineFingerprint: z.string(),
  engine: z.enum(REVIEW_ENGINES),
  /** The configured engine version, when the deployment set one. It is configuration, not part of the review digest. */
  engineVersion: z.string().trim().min(1).max(REVIEW_LIMITS.model).optional(),
  model: z.strictObject({ finder: z.string().nullish(), skeptic: z.string().nullish() }),
  /**
   * The models a run that produced no usable review was launched with (#299), so its record names them next to the review
   * it returns. Absent in a record written before review models were configurable, which is a forward-compatible read.
   */
  failedModel: z.strictObject({ finder: z.string().nullish(), skeptic: z.string().nullish() }).optional(),
  status: z.enum(REVIEW_OUTCOMES),
  parseFailed: z.boolean(),
  salvaged: z.boolean().optional(),
  summary: z.string().optional(),
  findings: z.array(FindingSchema).max(REVIEW_RECORD_LIMITS.findings),
  checkedAspects: z.array(z.string()).max(REVIEW_RECORD_LIMITS.aspects),
  notChecked: z.array(z.string()).max(REVIEW_RECORD_LIMITS.notChecked),
  skepticStatus: z.enum(SKEPTIC_STATUSES),
  reasoningEffort: z.enum(REVIEW_REASONING_EFFORTS).nullish(),
  usage: z.strictObject({ promptTokens: z.number().int().min(0), completionTokens: z.number().int().min(0), totalTokens: z.number().int().min(0) }).optional(),
  durationMs: z.number().int().min(0).optional(),
  reviewFingerprint: z.string().optional(),
  engineName: z.string(),
  error: z.string().optional(),
  /** SHA-256 over the canonical serialization of the result, so a re-read provably matches what was stored. */
  findingsDigest: z.string().regex(/^[0-9a-f]{64}$/),
  /**
   * The previous review of this pull request under the same engine, named by both of its commits: after a retarget a
   * delta can compare two reviews of the same head, and the base is what tells them apart.
   */
  previousHeadSha: z.string().nullish(),
  previousBaseSha: z.string().nullish(),
  delta: z.strictObject({
    added: z.array(FindingSchema).max(REVIEW_RECORD_LIMITS.findings),
    removed: z.array(FindingSchema).max(REVIEW_RECORD_LIMITS.findings),
    unchanged: z.number().int().min(0),
    changed: z.boolean(),
    /**
     * Whether the previous review compared another base: then this delta spans a retarget, not only new commits. Absent in
     * a record written before the flag existed, which is a forward-compatible read and never a guessed `false`.
     */
    retargeted: z.boolean().optional(),
  }).nullish(),
  /** Who asked for the review, and whether a request was made from the author's own Worker tree. */
  requestedBy: z.strictObject({ sessionId: z.string().optional(), ticketId: z.string().optional(), depth: z.number().int().min(0).optional() }),
  /** The authoring side recorded at review time, for the independence check of a later reviewer. */
  authorship: z.strictObject({ authorSessionId: z.string().optional(), authorTicketId: z.string().optional(), authorLogin: z.string().optional() }),
  /** What the review did not use: a diff or check snapshot that could not be read. */
  limitations: z.array(z.string()).max(REVIEW_RECORD_LIMITS.aspects),
  /** Whether the review is publishable as the review of its head, by the contract's own gate. */
  publishable: z.boolean(),
  createdAt: z.string().min(1),
})
/** A persisted review. */
export type ReviewRecord = z.infer<typeof ReviewRecordSchema>

/** The canonical serialization of a result: the exact bytes its digest is taken over. */
export const reviewDigest = (result: ReviewResult): string => createHash('sha256').update(reviewResultText(normalized(result))).digest('hex')

/**
 * A result in the one form that survives a canonical round trip. The contract's default fields appear on a parsed
 * result and are dropped when it is parsed again, so a stored review is re-read from its own canonical text first: then
 * serializing the stored record reproduces exactly the bytes its digest was taken over, whichever reader produced it.
 */
export function normalized(result: ReviewResult): ReviewResult {
  return parseReviewResult(JSON.parse(reviewResultText(result)))
}

/**
 * What a store holds at one review key: nothing, a record this version reads, or a value it cannot read (written by a
 * later version, or corrupted). The distinction matters: `writeReview` must never replace an unreadable value, because
 * the review it describes still exists and overwriting it would destroy evidence this version cannot even parse.
 */
export type StoredReview =
  | { state: 'absent' }
  | { state: 'record'; record: ReviewRecord }
  | { state: 'unreadable'; raw: unknown }

/** The store operations a review record needs. */
export interface ReviewRecordStore<S = never> {
  get(key: S): unknown
  set(key: S, value: unknown): void
  keys(prefix: string | { prefix: string }): string[]
}
/** The key family of stored reviews, by the canonical job key. */
export interface ReviewKeyFamily<S = never> { (key: string): S; readonly prefix: string }

/**
 * Reads back a stored review and checks that it still matches its digest: a record whose stored findings no longer
 * serialize to the digest it was written with is refused rather than shown as the review.
 */
export function readReviewRecord(store: ReviewRecordStore, family: ReviewKeyFamily, key: string): ReviewRecord | undefined {
  const stored = storedReview(store, family, key)
  return stored.state === 'record' ? stored.record : undefined
}

/** What is stored at one review key, which tells a missing review apart from one this version cannot read. */
export function storedReview(store: ReviewRecordStore, family: ReviewKeyFamily, key: string): StoredReview {
  const raw = store.get(family(key))
  if (raw === undefined) return { state: 'absent' }
  const parsed = ReviewRecordSchema.safeParse(raw)
  return parsed.success ? { state: 'record', record: parsed.data } : { state: 'unreadable', raw }
}

/** A read that met a value this version cannot parse: it is refused as a conflict, never silently treated as absent. */
export class ReviewReadConflict extends Error {
  readonly keys: readonly string[]
  constructor(keys: readonly string[]) {
    super(`A stored review on this line cannot be read by this version; it was not treated as missing (${keys.length} key${keys.length === 1 ? '' : 's'}: ${keys.slice(0, 5).join(', ')})`)
    this.name = 'ReviewReadConflict'
    this.keys = [...keys]
  }
}

/** Whether a stored review's findings still serialize to its digest, the proof a re-read is the review that was stored. */
export function recordIntact(record: ReviewRecord): boolean {
  return reviewDigest(resultOf(record)) === record.findingsDigest
}

/**
 * The result a record holds, in the contract's shape, for re-serialization and comparison.
 *
 * The optional fields are spelled out with their null default wherever the canonical form always writes them, and left
 * out where it writes them only when they were set: then a stored review serializes to exactly the text its digest was
 * taken over, whichever fields the engine left out.
 */
export function resultOf(record: ReviewRecord): ReviewResult {
  const result: ReviewResult = {
    findings: record.findings.map(finding => ({ ...finding, anchor: finding.anchor ?? null, verdict: finding.verdict ?? null,
      impactScore: finding.impactScore ?? null, evidenceKind: finding.evidenceKind ?? null, reproCommand: finding.reproCommand ?? null,
      evidenceRef: finding.evidenceRef ?? null })),
    status: record.status, parseFailed: record.parseFailed, skepticStatus: record.skepticStatus,
    // A stored list is already in canonical order, so it serializes to the same text it was read from.
    checkedAspects: record.checkedAspects, notChecked: record.notChecked,
    model: { finder: record.model.finder ?? null, skeptic: record.model.skeptic ?? null },
  }
  // A null effort and an unset one serialize differently, so the record repeats whichever the review carried.
  if (record.reasoningEffort !== undefined) result.reasoningEffort = record.reasoningEffort
  // The record's own engine name is the result's `engine` only when the engine did not report one. `engineVersion` is a
  // separate, configured value and never participates in this rule or in the canonical result text.
  if (record.engineName !== record.engine) result.engine = record.engineName
  if (record.summary !== undefined) result.summary = record.summary
  if (record.salvaged !== undefined) result.salvaged = record.salvaged
  if (record.usage !== undefined) result.usage = record.usage
  if (record.durationMs !== undefined) result.durationMs = record.durationMs
  if (record.reviewFingerprint !== undefined) result.reviewFingerprint = record.reviewFingerprint
  if (record.error !== undefined) result.error = record.error
  return result
}

/** The stored reviews of one pull request under one engine, newest head generation first. */
export function reviewsOf(store: ReviewRecordStore, family: ReviewKeyFamily, repository: string, prNumber: number, engineFingerprint: string): ReviewRecord[] {
  const prefix = `${repository.toLowerCase()}#${prNumber}@`
  const records: ReviewRecord[] = []
  const unreadable: string[] = []
  // The store scans only this pull request's keys; the engine suffix then narrows them in memory.
  for (const name of store.keys(`${family.prefix}${prefix}`)) {
    const key = name.slice(family.prefix.length)
    if (!key.endsWith(`:${engineFingerprint}`)) continue
    const stored = storedReview(store, family, key)
    if (stored.state === 'unreadable') unreadable.push(key)
    else if (stored.state === 'record') records.push(stored.record)
  }
  if (unreadable.length) throw new ReviewReadConflict(unreadable)
  return records.sort((a, b) => b.baseSequence - a.baseSequence || a.headSha.localeCompare(b.headSha))
}

/**
 * The stored reviews of one pull request under one engine family, across its versions, newest head generation first.
 * A name-only read is how a caller reaches the other engine's line after a deployment switches engines; a versioned read
 * stays on the fingerprint line.
 */
export function reviewsOfEngine(store: ReviewRecordStore, family: ReviewKeyFamily, repository: string, prNumber: number,
  engine: ReviewEngineName): ReviewRecord[] {
  const prefix = `${repository.toLowerCase()}#${prNumber}@`
  const records: ReviewRecord[] = []
  const unreadable: string[] = []
  for (const name of store.keys(`${family.prefix}${prefix}`)) {
    const key = name.slice(family.prefix.length)
    const stored = storedReview(store, family, key)
    // An unreadable value cannot prove which engine or version wrote it, so a family read fails closed instead of
    // dropping it and reporting the line as empty.
    if (stored.state === 'unreadable') unreadable.push(key)
    else if (stored.state === 'record' && stored.record.engine === engine) records.push(stored.record)
  }
  if (unreadable.length) throw new ReviewReadConflict(unreadable)
  return records.sort((a, b) => b.baseSequence - a.baseSequence || a.headSha.localeCompare(b.headSha))
}

/**
 * The outcome of writing one review, which always says what the store holds afterwards:
 *
 * - `written`: this review was stored and is now the record at its key;
 * - `existing`: the key already held this review, which was returned and not written again;
 * - `unreadable`: the key holds a value this version cannot read, which was left untouched. The review passed in was
 *   `computed` but is NOT stored, and callers must not present it as the stored review of that comparison.
 */
export type ReviewWriteOutcome =
  | { state: 'written'; record: ReviewRecord }
  | { state: 'existing'; record: ReviewRecord }
  | { state: 'unreadable'; computed: ReviewRecord }

/**
 * Writes a review once and reports what the store holds: a record for the same key is not written again, and a value this
 * version cannot read is never replaced, so a re-read cannot change what a review said.
 */
export function writeReview(store: ReviewRecordStore, family: ReviewKeyFamily, record: ReviewRecord): ReviewWriteOutcome {
  const checked = ReviewRecordSchema.parse(record)
  const key = reviewKeyText({ repository: checked.repository, prNumber: checked.prNumber, baseSha: checked.baseRef, headSha: checked.headSha, engineFingerprint: checked.engineFingerprint })
  const existing = storedReview(store, family, key)
  // A record already at this key is the review; a value this version cannot read is evidence and is left in place.
  if (existing.state === 'record') return { state: 'existing', record: existing.record }
  if (existing.state === 'unreadable') return { state: 'unreadable', computed: checked }
  store.set(family(key), checked)
  return { state: 'written', record: checked }
}

/** Builds the key of `job`, so a record and its job name the same line; the job's `baseRef` is its base commit. */
export const recordKey = (job: ReviewJob): string => reviewKeyText({ repository: job.repository, prNumber: job.prNumber,
  baseSha: job.baseRef, headSha: job.headSha, engineFingerprint: reviewEngineFingerprint(job.engine) })
/** The engine fingerprint of `job`. */
export const recordEngine = (job: ReviewJob): string => reviewEngineFingerprint(job.engine)
