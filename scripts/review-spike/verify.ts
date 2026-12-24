/**
 * Offline verifier for the G-spike (#221) review bundle.
 *
 * It imports the review contract and the record digest code, but it makes no network call, starts no engine and reads no
 * secret. A verifier that shares the producer's imports is not independent in the federation sense; this spike is about
 * the chain and the checks, and the report says so.
 */
import { createHash } from 'node:crypto'
import { SEVERITIES, VERDICTS, reviewEngineFingerprint, type ReviewJob, type ReviewResult } from '../../src/review/contracts.ts'
import { recordKey, resultOf, reviewDigest, type ReviewRecord } from '../../src/review/records.ts'
import { mapPrAgentOutput } from '../../src/review/engines/pr-agent.ts'
import type { ReviewView } from '../../src/review/view.ts'
import { strictDiffPaths } from './diff.ts'
import { verifyDelegation, type DelegationPrototype, type SignedDelegation } from './delegation.ts'

/** One artifact chain: delegation, job, raw producer claim, normalized result and the stored review record. */
export interface ReviewEvidenceBundle {
  schemaVersion: 1
  kind: 'review.evidence/0'
  generatedAt: string
  /** The draft-envelope label, repeated outside the signature for a reader of the bundle. */
  prototype: DelegationPrototype
  /** The repository state the run was produced from; a clean rerun records `dirty: false`. */
  source: { branch: string; commit: string; dirty: boolean }
  delegation: SignedDelegation
  job: ReviewJob
  producerClaim: { raw: string; digest: string; source: string }
  result: ReviewResult
  record: ReviewRecord
  recordKey: string
  view?: ReviewView
}

/** A verifier check with a stable id. */
export interface BundleCheck { id: string; ok: boolean; detail: string }

/** The verifier's verdict over one bundle. */
export interface BundleVerdict { ok: boolean; checks: BundleCheck[]; checkedAt: string }

const sha256 = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`
const sorted = (values: readonly string[]): string[] => [...values].sort((left, right) => left.localeCompare(right))

/**
 * Verify one bundle offline. Every check is reported; `ok` is true only when all pass. The verifier deliberately does
 * not decide whether the review is *good*: it checks that the chain is the chain that was delegated and stored.
 */
export function verifyReviewBundle(bundle: ReviewEvidenceBundle, options: { now?: Date; secrets?: readonly string[] } = {}): BundleVerdict {
  const checks: BundleCheck[] = []
  const check = (id: string, ok: boolean, detail: string): void => { checks.push({ id, ok, detail }) }
  const now = options.now ?? new Date()

  check('bundle/schema', bundle.schemaVersion === 1 && bundle.kind === 'review.evidence/0', 'schemaVersion 1 and kind review.evidence/0')
  const delegation = verifyDelegation(bundle.delegation, now)
  for (const item of delegation.checks) checks.push(item)
  const payload = bundle.delegation.payload
  check('prototype/label', bundle.prototype.status === 'draft' && bundle.prototype.note.includes('not a federation authority')
    && JSON.stringify(bundle.prototype) === JSON.stringify(payload.prototype),
  'the bundle labels the envelope as a draft, not a federation authority format')
  check('source/format', bundle.source.branch !== '' && /^[0-9a-f]{40}$/.test(bundle.source.commit) && typeof bundle.source.dirty === 'boolean',
    'the bundle names the source branch, commit and clean/dirty state')

  const sameRepository = bundle.job.repository.toLowerCase() === payload.scope.repository.toLowerCase()
  check('job/scope', sameRepository && bundle.job.prNumber === payload.scope.prNumber
    && bundle.job.baseRef === payload.scope.baseSha && bundle.job.headSha === payload.scope.headSha,
  'the job compares the repository, pull request and commit pair the delegation names')

  const engine = bundle.job.engine
  check('job/engine', engine.name === payload.subject.engine.name && engine.version === payload.subject.engine.version
    && engine.finderModel === payload.subject.engine.model,
  `the job runs ${payload.subject.engine.name}@${payload.subject.engine.version} with ${payload.subject.engine.model}`)

  check('job/budget', bundle.job.budget.timeoutMs === payload.budget.timeoutMs && bundle.job.budget.maxTokens === payload.budget.maxTokens,
    'the job budget is the delegated budget')
  // The record is the authoritative stored copy; the normalized result must carry exactly the same usage.
  const recordUsage = bundle.record.usage
  const resultUsage = bundle.result.usage
  const sameUsage = recordUsage !== undefined && resultUsage !== undefined
    && recordUsage.promptTokens === resultUsage.promptTokens
    && recordUsage.completionTokens === resultUsage.completionTokens
    && recordUsage.totalTokens === resultUsage.totalTokens
  check('budget/usage-consistency', sameUsage, 'the record and the normalized result carry the same usage')
  const usedTokens = recordUsage?.totalTokens
  check('budget/usage', usedTokens !== undefined && Number.isInteger(usedTokens) && usedTokens >= 0
    && usedTokens <= bundle.job.budget.maxTokens,
  usedTokens === undefined ? 'the engine reported no usage; an unknown spend is refused'
    : `the engine reported ${usedTokens} of ${bundle.job.budget.maxTokens} delegated tokens`)

  let jobPaths: string[] = []
  let diffProblem: string | undefined
  try {
    jobPaths = strictDiffPaths(bundle.job.diff ?? '')
  } catch (error) {
    diffProblem = String(error)
  }
  const scopePaths = sorted(payload.scope.paths)
  check('diff/integrity', diffProblem === undefined, diffProblem ?? 'the diff has one declared path per changed file')
  check('job/paths', diffProblem === undefined && jobPaths.length > 0 && JSON.stringify(jobPaths) === JSON.stringify(scopePaths),
    'the changed paths of the job are exactly the delegated paths')

  const record = bundle.record
  check('record/identity', record.repository.toLowerCase() === payload.scope.repository.toLowerCase()
    && record.prNumber === payload.scope.prNumber && record.baseRef === payload.scope.baseSha && record.headSha === payload.scope.headSha
    && record.engine === payload.subject.engine.name && record.engineVersion === payload.subject.engine.version,
  'the record names the delegated comparison and the delegated engine')
  check('record/fingerprint', record.engineFingerprint === reviewEngineFingerprint(bundle.job.engine),
    'the record fingerprint is the job engine fingerprint')
  check('record/key', bundle.recordKey === recordKey(bundle.job) && record.key === bundle.recordKey,
    'the bundle and the record name the same canonical key')
  const issuerSession = payload.issuer.id.startsWith('session:') ? payload.issuer.id.slice('session:'.length) : undefined
  const createdAt = Date.parse(record.createdAt)
  check('delegation/record-provenance', issuerSession !== undefined && record.requestedBy.sessionId === issuerSession
    && record.requestedBy.ticketId === undefined && record.authorship.authorTicketId === undefined
    && Number.isFinite(createdAt) && createdAt >= Date.parse(payload.issuedAt) && createdAt < Date.parse(payload.expiresAt),
  'the stored record was requested by the delegation issuer inside the delegation validity window')

  const result = resultOf(record)
  check('record/findings-digest', record.findingsDigest === reviewDigest(result),
    'the stored findings still serialize to their digest')
  check('producer/digest', bundle.producerClaim.digest === sha256(bundle.producerClaim.raw),
    'the producer claim is exactly the bytes that were hashed')
  check('producer/binding', record.reviewFingerprint === bundle.producerClaim.digest && bundle.result.reviewFingerprint === bundle.producerClaim.digest,
    'the stored record and the normalized result carry the raw producer claim digest')
  const mapped = mapPrAgentOutput(bundle.producerClaim.raw, { changed: new Set(jobPaths), model: payload.subject.engine.model, engineVersion: payload.subject.engine.version })
  const mappedMatches = mapped.ok
    && JSON.stringify(mapped.review.findings) === JSON.stringify(bundle.result.findings)
    && mapped.review.status === bundle.result.status
    && mapped.review.parseFailed === bundle.result.parseFailed
    && mapped.review.skepticStatus === bundle.result.skepticStatus
    && JSON.stringify(mapped.review.checkedAspects) === JSON.stringify(bundle.result.checkedAspects)
    && JSON.stringify(mapped.review.notChecked) === JSON.stringify(bundle.result.notChecked)
    && JSON.stringify(mapped.review.model) === JSON.stringify(bundle.result.model)
    && JSON.stringify(mapped.review.usage) === JSON.stringify(bundle.result.usage)
    && mapped.review.summary === bundle.result.summary
    && mapped.review.engine === bundle.result.engine
    && mapped.review.reviewFingerprint === bundle.result.reviewFingerprint
  check('producer/mapping', mappedMatches, mapped.ok
    ? 'the normalized result is exactly the mapping of the raw producer claim'
    : `the raw producer claim does not map to a result: ${mapped.refusal.message}`)

  const anchors = bundle.result.findings
  const anchorChecks = anchors.map((finding, index) => {
    const inScope = scopePaths.includes(finding.file)
    const allowedSeverity = (SEVERITIES as readonly string[]).includes(finding.severity)
    const allowedVerdict = finding.verdict === null || finding.verdict === undefined
      || (VERDICTS as readonly string[]).includes(finding.verdict)
    const lineOk = finding.line === null || (Number.isInteger(finding.line) && finding.line > 0)
    return { index, inScope, allowedSeverity, allowedVerdict, lineOk }
  })
  check('findings/anchors', anchorChecks.every(item => item.inScope && item.allowedSeverity && item.allowedVerdict && item.lineOk),
    'every finding is anchored in the delegated scope with a contract severity and verdict')
  check('findings/count', record.findings.length === result.findings.length, 'the record and the normalized result hold the same findings')

  check('record/publishable', record.publishable === true && (record.status === 'ok' || record.status === 'findings') && record.parseFailed === false,
    'the review is publishable and has a clean parse')
  if (bundle.view) {
    check('view/advisory', bundle.view.advisory === true && bundle.view.publishable === record.publishable
      && bundle.view.engine.name === record.engine && bundle.view.engine.version === (record.engineVersion ?? null),
    'the readable view is advisory and names the stored engine')
  }
  const serialized = JSON.stringify(bundle)
  const leaked = (options.secrets ?? []).filter(secret => secret.length > 0 && serialized.includes(secret))
  check('bundle/no-secrets', leaked.length === 0, leaked.length === 0
    ? 'no supplied secret value appears in the bundle'
    : `${leaked.length} supplied secret value(s) appear in the bundle`)

  return { ok: checks.every(item => item.ok), checks, checkedAt: now.toISOString() }
}
