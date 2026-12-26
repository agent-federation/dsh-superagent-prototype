/**
 * `review.invocation/0`, `review.run/1` and `review.receipt/1`: the smallest CLI-facing slice of
 * `ops/019-review-invocation-contract.md`.
 *
 * The envelope is runner data, not pull-request data. The artifact keeps the engine's raw claim, the normalized result,
 * the job and the signed delegation apart; the receipt re-checks them offline. This slice supports `chain` for PR-Agent
 * only; `attested` and a GitHub Actions adapter are later work (#222).
 */
import { createHash, createPublicKey } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson } from '../packs/jcs.ts'
import { ReviewBudgetSchema, ReviewEngineSchema, ReviewGraphSchema, parseReviewJob,
  type ReviewJob, type ReviewResult } from './contracts.ts'
import { reviewDigest } from './records.ts'
import { parseReviewResult } from './contracts.ts'
import { mapPrAgentOutput } from './engines/pr-agent.ts'
import { verifyDelegation, type SignedDelegation, type VerificationCheck } from './delegation.ts'
import { strictDiffPaths } from './diff.ts'
import type { ReviewRefusalReason } from './evidence.ts'

const HEX_40 = /^[0-9a-f]{40}$/
const DIGEST = /^sha256:[0-9a-f]{64}$/
const digest = (value: string): string => `sha256:${createHash('sha256').update(value).digest('hex')}`

const TargetSchema = z.strictObject({
  repository: z.string().trim().regex(/^(?:[^/]+\/){1}[^/]+$/, 'target.repository must be owner/name'),
  repositoryId: z.number().int().positive().optional(),
  prNumber: z.number().int().positive(),
  baseRef: z.string().regex(HEX_40, 'target.baseRef must be a 40-character lowercase hex SHA'),
  baseSha: z.string().regex(HEX_40, 'target.baseSha must be a 40-character lowercase hex SHA'),
  headSha: z.string().regex(HEX_40, 'target.headSha must be a 40-character lowercase hex SHA'),
  mergeCommitSha: z.string().regex(HEX_40).nullable().optional(),
  event: z.enum(['opened', 'synchronize', 'reopened']),
})
const SourceSchema = z.strictObject({
  adapter: z.string().trim().min(1),
  runner: z.strictObject({ id: z.string().trim().min(1).optional(), runId: z.string().trim().min(1).optional() }).optional(),
})
const InvocationBudgetSchema = z.strictObject({
  timeoutMs: ReviewBudgetSchema.shape.timeoutMs,
  maxTokens: ReviewBudgetSchema.shape.maxTokens,
  maxCostUsd: z.number().nonnegative().optional(),
  toolCalls: z.number().int().min(0),
  onExceed: z.literal('refuse'),
})
const DelegationReferenceSchema = z.strictObject({
  ref: z.string().regex(DIGEST),
  authority: z.strictObject({
    mode: z.literal('advisory'),
    mayPost: z.literal(false),
    mayMerge: z.literal(false),
    mayApprove: z.literal(false),
  }),
})
const VerificationSchema = z.strictObject({
  mode: z.enum(['none', 'chain', 'attested']),
  trustAnchor: z.string().trim().min(1).nullable(),
})
const PublicationSchema = z.strictObject({
  mode: z.enum(['artifact', 'comment', 'check']),
  authority: z.string().trim().min(1),
})

export const ReviewInvocationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal('review.invocation/0'),
  invocationId: z.string().trim().min(1),
  attempt: z.number().int().min(1),
  source: SourceSchema,
  target: TargetSchema,
  review: z.strictObject({
    engine: ReviewEngineSchema,
    graph: ReviewGraphSchema,
    configDigest: z.string().regex(DIGEST),
  }),
  budget: InvocationBudgetSchema,
  delegation: DelegationReferenceSchema,
  verification: VerificationSchema,
  publication: PublicationSchema,
}).superRefine((value, ctx) => {
  if (value.target.baseRef !== value.target.baseSha) {
    ctx.addIssue({ code: 'custom', path: ['target', 'baseRef'], message: 'target.baseRef must equal target.baseSha' })
  }
  const expected = digest(canonicalJson({ engine: value.review.engine, graph: value.review.graph }))
  if (value.review.configDigest !== expected) {
    ctx.addIssue({ code: 'custom', path: ['review', 'configDigest'], message: `review.configDigest must be ${expected}` })
  }
})
export type ReviewInvocation = z.infer<typeof ReviewInvocationSchema>

/** Parse one invocation envelope; every malformed field is a refusal, never a default. */
export function parseReviewInvocation(value: unknown): ReviewInvocation {
  return ReviewInvocationSchema.parse(value)
}

/** The review job the envelope describes, with the runner-derived diff and optional metadata. */
export function invocationJob(invocation: ReviewInvocation, evidence: { diff: string; issue?: string; checks?: string }): ReviewJob {
  return parseReviewJob({
    repository: invocation.target.repository,
    prNumber: invocation.target.prNumber,
    baseRef: invocation.target.baseSha,
    headSha: invocation.target.headSha,
    diff: evidence.diff,
    ...evidence.issue === undefined ? {} : { issue: evidence.issue },
    ...evidence.checks === undefined ? {} : { checks: evidence.checks },
    graph: invocation.review.graph,
    engine: invocation.review.engine,
    budget: { timeoutMs: invocation.budget.timeoutMs, maxTokens: invocation.budget.maxTokens },
  })
}

/** The artifact's usage. It must equal the normalized result's usage; duration and cost are runner observations. */
export interface ReviewArtifactUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
  durationMs?: number
  costUsd?: number
}
/** One `review.run/1` artifact. The CLI writes it as one canonical JSON document. */
export interface ReviewArtifact {
  schemaVersion: 1
  kind: 'review.run/1'
  invocation: ReviewInvocation
  job: ReviewJob
  producer: { raw?: string; digest?: string }
  result?: ReviewResult
  findingsDigest?: string
  refusal?: { reason: ReviewRefusalReason; message: string }
  usage?: ReviewArtifactUsage
  engine: { name: string; version?: string; engineName?: string; finderModel?: string; configDigest: string }
  /** Facts the runner resolved from the checkout, checked against the envelope by the receipt. */
  checkout?: { remote?: string; remoteSource?: 'origin' | 'override'; baseAncestor: boolean }
  limitations: string[]
  delegation?: SignedDelegation
}

/** One verification receipt. A receipt is a list of checks, never a bare boolean. */
export interface ReviewReceipt {
  schemaVersion: 1
  kind: 'review.receipt/1'
  mode: 'none' | 'chain' | 'attested'
  verdict: 'pass' | 'fail' | 'unverified'
  artifactDigest: string
  checks: VerificationCheck[]
  authority: { mode: 'artifact'; basis: 'none' | 'chain' }
  createdAt: string
}

/**
 * The receipt's checks in the order `verifyArtifact` pushes them: the envelope gates come first and end the receipt when
 * they fail; every later group (checkout, job, diff, delegation, producer, record, secrets) runs after a chain delegation
 * verifies. A failure receipt names each of these, so a check the verifier never reached is a failed check, never an
 * omission. `review-invocation.spec.ts` holds this list to the verifier.
 */
export const VERIFIER_GATES: readonly string[] = [
  'bundle/schema', 'bundle/invocation', 'refusal/engine', 'bundle/no-secrets', 'bundle/authority',
  'verification/attested', 'receipt/target', 'checkout/remote', 'checkout/remote-source', 'checkout/ancestry',
  'job/schema', 'job/scope', 'job/engine', 'job/budget', 'diff/integrity', 'job/paths', 'delegation/present',
  'delegation/schema', 'delegation/prototype', 'delegation/spawn', 'delegation/nonce', 'delegation/digest',
  'delegation/signature', 'delegation/time', 'delegation/authority', 'delegation/scope', 'delegation/pin', 'delegation/ref',
  'producer/digest', 'result/contract', 'producer/mapping', 'record/findings-digest', 'record/result', 'record/parse',
  'budget/usage-consistency', 'budget/usage', 'budget/timeout', 'findings/anchors',
]

/** The canonical bytes of the artifact, and their digest. */
export const artifactText = (artifact: ReviewArtifact): string => canonicalJson(artifact)
export const artifactDigest = (artifact: ReviewArtifact): string => digest(artifactText(artifact))

// A value with no canonical form (undefined, a function) equals nothing: a comparison, never an exception.
const canon = (value: unknown): string | undefined => { try { return canonicalJson(value) } catch { return undefined } }
const same = (left: unknown, right: unknown): boolean => { const a = canon(left); return a !== undefined && a === canon(right) }

/** Verify one artifact offline. Nothing is repaired into a pass. */
export function verifyArtifact(artifact: ReviewArtifact, options: { now?: Date; trustedIssuerKey?: string;
  suppliedSecrets?: readonly string[]; expected?: { repository: string; prNumber: number; baseSha: string; headSha: string } } = {}): ReviewReceipt {
  const checks: VerificationCheck[] = []
  const check = (id: string, ok: boolean, detail: string): void => { checks.push({ id, ok, detail }) }
  check('bundle/schema', artifact.schemaVersion === 1 && artifact.kind === 'review.run/1', 'the artifact is schemaVersion 1 and kind review.run/1')
  const parsedInvocation = ReviewInvocationSchema.safeParse(artifact.invocation)
  check('bundle/invocation', parsedInvocation.success, parsedInvocation.success ? 'the invocation parses against review.invocation/0'
    : `the invocation does not parse: ${parsedInvocation.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`)
  if (!parsedInvocation.success) {
    return { schemaVersion: 1, kind: 'review.receipt/1', mode: 'none', verdict: 'fail', artifactDigest: artifactDigest(artifact), checks,
      authority: { mode: 'artifact', basis: 'none' }, createdAt: (options.now ?? new Date()).toISOString() }
  }
  const invocation = parsedInvocation.data
  const mode = invocation.verification.mode
  const checkBundle = (): void => {
    const secrets = options.suppliedSecrets ?? []
    const leaked = secrets.filter(secret => secret.length > 0 && JSON.stringify(artifact).includes(secret))
    check('bundle/no-secrets', leaked.length === 0, leaked.length ? `the artifact contains ${leaked.length} supplied secret(s)` : 'no supplied secret appears in the artifact')
    check('bundle/authority', invocation.publication.mode === 'artifact', 'this slice allows artifact publication only')
  }
  if (artifact.refusal) {
    check('refusal/engine', true, `${artifact.refusal.reason}: ${artifact.refusal.message}`)
    const raw = artifact.producer?.raw ?? ''
    if (raw.length > 0 || artifact.producer?.digest !== undefined) {
      check('producer/digest', raw.length > 0 && artifact.producer?.digest === digest(raw), 'the refused raw claim hashes to its digest')
    }
    checkBundle()
    return { schemaVersion: 1, kind: 'review.receipt/1', mode,
      verdict: checks.every(item => item.ok) ? 'unverified' : 'fail', artifactDigest: artifactDigest(artifact), checks,
      authority: { mode: 'artifact', basis: 'none' }, createdAt: (options.now ?? new Date()).toISOString() }
  }
  if (mode === 'none') {
    checkBundle()
    return { schemaVersion: 1, kind: 'review.receipt/1', mode,
      verdict: checks.every(item => item.ok) ? 'unverified' : 'fail', artifactDigest: artifactDigest(artifact), checks,
      authority: { mode: 'artifact', basis: 'none' }, createdAt: (options.now ?? new Date()).toISOString() }
  }
  if (mode === 'attested') check('verification/attested', false, 'attested mode has no implementation in this slice')
  if (options.expected) {
    check('receipt/target', invocation.target.repository === options.expected.repository
      && invocation.target.prNumber === options.expected.prNumber
      && invocation.target.baseSha === options.expected.baseSha
      && invocation.target.headSha === options.expected.headSha,
    'the invocation target equals the caller expectation')
  }
  const remote = artifact.checkout?.remote
  const remoteSource = artifact.checkout?.remoteSource
  check('checkout/remote', remote === invocation.target.repository,
    remote === undefined ? 'the checkout resolved no GitHub remote; pass --remote or use a GitHub clone' : remote === invocation.target.repository
      ? `the checkout remote is ${remote}` : `the checkout remote is ${remote}, not ${invocation.target.repository}`)
  check('checkout/remote-source', remoteSource === undefined || remoteSource === 'origin' || remoteSource === 'override',
    remoteSource === 'override' ? 'the remote is an asserted --remote value, not observed origin evidence'
      : remoteSource === 'origin' ? 'the remote came from remote.origin.url' : 'the artifact predates remoteSource')
  check('checkout/ancestry', artifact.checkout?.baseAncestor === true, artifact.checkout?.baseAncestor === true
    ? 'the delegated base is an ancestor of the head' : 'the delegated base is not an ancestor of the head')
  let job: ReviewJob | undefined
  try { job = parseReviewJob(artifact.job) } catch (error) { check('job/schema', false, `the job does not parse: ${String(error)}`) }
  if (job) {
    check('job/scope', job.repository === invocation.target.repository && job.prNumber === invocation.target.prNumber
      && job.baseRef === invocation.target.baseSha && job.headSha === invocation.target.headSha
      && same(job.engine, invocation.review.engine) && same(job.graph, invocation.review.graph)
      && same(job.budget, { timeoutMs: invocation.budget.timeoutMs, maxTokens: invocation.budget.maxTokens }),
    'the job repository, commits, engine and budget equal the invocation')
    check('job/engine', same(job.engine, invocation.review.engine), 'the job engine equals the invocation engine')
    check('job/budget', same(job.budget, { timeoutMs: invocation.budget.timeoutMs, maxTokens: invocation.budget.maxTokens }),
      'the job budget equals the invocation budget')
  }
  let paths: string[] = []
  try { paths = strictDiffPaths(job?.diff ?? '') } catch (error) {
    check('diff/integrity', false, `the diff paths cannot be trusted: ${String(error)}`)
  }
  if (paths.length > 0) check('diff/integrity', true, 'the diff declares one path per changed file')
  check('job/paths', paths.length > 0, 'the job has at least one declared changed path')

  if (!artifact.delegation) check('delegation/present', false, 'chain mode requires the signed delegation')
  else {
    const delegation = verifyDelegation(artifact.delegation, options.now)
    checks.push(...delegation.checks)
    if (options.trustedIssuerKey === undefined) {
      check('delegation/pin', false, 'chain mode requires a pinned issuer public key')
    } else {
      let pinned = false
      try {
        const expected = createPublicKey(options.trustedIssuerKey).export({ type: 'spki', format: 'pem' })
        const actual = createPublicKey(artifact.delegation.publicKey).export({ type: 'spki', format: 'pem' })
        pinned = expected === actual
      } catch { /* an unreadable pin is a failed check, not an exception */ }
      check('delegation/pin', pinned, 'the delegation public key equals the pinned issuer key')
    }
    // An unreadable payload — no scope, or no object at all — is a failed check here, as it is in `verifyDelegation`,
    // never a thrown verifier: the receipt beside the artifact is the attribution.
    const payload = artifact.delegation.payload as Partial<SignedDelegation['payload']> | null | undefined
    const scope = payload?.scope
    const scopeOk = scope !== undefined && scope.repository === invocation.target.repository
      && scope.prNumber === invocation.target.prNumber && scope.baseSha === invocation.target.baseSha
      && scope.headSha === invocation.target.headSha && same(scope.paths, paths)
    check('delegation/scope', scopeOk, scopeOk ? 'the signed scope names this comparison and these diff paths'
      : 'the signed delegation carries no readable payload scope for this comparison')
    check('delegation/authority', same(invocation.delegation.authority, payload?.authority),
      'the invocation authority equals the signed authority')
    check('delegation/ref', invocation.delegation.ref === artifact.delegation.digest,
      'the invocation delegation ref equals the signed delegation digest')
  }

  const raw = artifact.producer?.raw ?? ''
  check('producer/digest', raw.length > 0 && artifact.producer?.digest === digest(raw), 'the raw claim hashes to its digest')
  let result: ReviewResult | undefined
  try {
    if (artifact.result === undefined) throw new Error('the artifact has no result')
    result = parseReviewResult(artifact.result)
  } catch (error) { check('result/contract', false, `the result does not parse: ${String(error)}`) }
  if (result) {
    const mapped = job?.engine.name === 'pr-agent'
      ? mapPrAgentOutput(raw, { changed: new Set(paths), model: job.engine.finderModel, engineVersion: job.engine.version ?? '0.51.0' })
      : undefined
    const matches = mapped?.ok === true && same(mapped.review.findings, result.findings)
      && mapped.review.status === result.status && mapped.review.parseFailed === result.parseFailed
      && mapped.review.skepticStatus === result.skepticStatus
      && same(mapped.review.checkedAspects, result.checkedAspects) && same(mapped.review.notChecked, result.notChecked)
      && same(mapped.review.model, result.model) && same(mapped.review.usage, result.usage)
      && mapped.review.summary === result.summary && mapped.review.engine === result.engine
      && mapped.review.reviewFingerprint === result.reviewFingerprint
    check('producer/mapping', matches, mapped?.ok === true
      ? 'the normalized result is exactly the mapping of the raw claim'
      : `the raw claim cannot be mapped: ${mapped?.ok === false ? mapped.refusal.message : 'only PR-Agent mapping is supported in this slice'}`)
    check('record/findings-digest', artifact.findingsDigest === reviewDigest(result), 'findingsDigest recomputes from the normalized result')
    check('record/result', result.status === 'ok' || result.status === 'findings', 'the result has a publishable status')
    check('record/parse', result.parseFailed === false && result.salvaged !== true, 'the result was parsed cleanly and not salvaged')
    const usage = artifact.usage
    const consistent = usage !== undefined && result.usage !== undefined
      && usage.promptTokens === result.usage.promptTokens && usage.completionTokens === result.usage.completionTokens
      && usage.totalTokens === result.usage.totalTokens
    check('budget/usage-consistency', consistent, 'the artifact usage equals the normalized result usage')
    const total = usage?.totalTokens
    check('budget/usage', total !== undefined && Number.isInteger(total) && total >= 0 && total <= invocation.budget.maxTokens,
      total === undefined ? 'the engine reported no usage' : `the engine reported ${total} of ${invocation.budget.maxTokens} delegated tokens`)
    check('budget/timeout', usage?.durationMs === undefined || usage.durationMs <= invocation.budget.timeoutMs,
      'the observed duration is inside the delegated timeout')
    check('findings/anchors', result.findings.every(finding => finding.file !== undefined && paths.includes(finding.file)),
      'every finding is anchored inside the delegated paths')
  }
  checkBundle()
  const ok = checks.every(item => item.ok)
  return { schemaVersion: 1, kind: 'review.receipt/1', mode, verdict: ok ? 'pass' : 'fail', artifactDigest: artifactDigest(artifact),
    checks, authority: { mode: 'artifact', basis: ok ? 'chain' : 'none' }, createdAt: (options.now ?? new Date()).toISOString() }
}
