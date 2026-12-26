/**
 * `review.invocation/0`, the one-document `review.run/1` artifact and the offline `review.receipt/1` verifier.
 *
 * The PR-Agent raw claim is mapped by the same function the live adapter uses, so the positive case and every tamper
 * class exercise the real binding rather than a fixture that only this test understands.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canonicalJson } from '../src/packs/jcs.ts'
import { artifactDigest, invocationJob, parseReviewInvocation, verifyArtifact, VERIFIER_GATES, type ReviewArtifact,
  type ReviewInvocation } from '../src/review/invocation.ts'
import { mapPrAgentOutput } from '../src/review/engines/pr-agent.ts'
import { createDelegationKeys, signDelegation, verifyDelegation, type ReviewDelegationPayload,
  type SignedDelegation } from '../src/review/delegation.ts'
import { strictDiffPaths } from '../src/review/diff.ts'
import { reviewDigest } from '../src/review/records.ts'

const REPOSITORY = 'acme/widgets'
const FILE = 'src/math.ts'
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const NOW = new Date('2026-12-25T00:00:00.000Z')
const DIFF = [
  `diff --git a/${FILE} b/${FILE}`,
  `--- a/${FILE}`,
  `+++ b/${FILE}`,
  '@@ -1 +1 @@',
  '-export const add = (a, b) => a + b',
  '+export const add = (a, b) => a / b',
  '',
].join('\n')
const RAW = JSON.stringify({
  review: {
    key_issues_to_review: [{ relevant_file: FILE, issue_header: 'Wrong operator', issue_content: 'The function divides',
      start_line: 1, end_line: 1, existing_code: 'a / b', improved_code: 'a + b', confidence: 8 }],
    security_concerns: 'No', risk_level: 'medium', relevant_tests: 'No',
  },
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  coverage: { total_chunks: 1, failed_chunks: 0, files_not_reviewed: [], files_partially_reviewed: [] },
})
const paths = strictDiffPaths(DIFF)
const keys = createDelegationKeys()
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const digest = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`

function envelope(overrides: Partial<ReviewInvocation> = {}): ReviewInvocation {
  const review = { engine: { name: 'pr-agent' as const, version: '0.51.0', finderModel: 'gpt-4.1' },
    graph: { mode: 'build' as const, sourceRoot: 'src' }, configDigest: '' }
  const value: ReviewInvocation = {
    schemaVersion: 1, kind: 'review.invocation/0', invocationId: 'invocation-1', attempt: 1,
    source: { adapter: 'cli', runner: { id: 'test' } },
    target: { repository: REPOSITORY, prNumber: 42, baseRef: BASE, baseSha: BASE, headSha: HEAD, mergeCommitSha: null, event: 'opened' },
    review, budget: { timeoutMs: 600_000, maxTokens: 200_000, toolCalls: 0, onExceed: 'refuse' },
    delegation: { ref: '' , authority: { mode: 'advisory', mayPost: false, mayMerge: false, mayApprove: false } },
    verification: { mode: 'chain', trustAnchor: 'test' }, publication: { mode: 'artifact', authority: 'test' },
    ...overrides,
  }
  value.review = { ...review, ...overrides.review,
    configDigest: digest(canonicalJson({ engine: overrides.review?.engine ?? review.engine, graph: overrides.review?.graph ?? review.graph })) }
  return value
}

function delegationFor(invocation: ReviewInvocation): SignedDelegation {
  const payload: ReviewDelegationPayload = {
    schemaVersion: 1, kind: 'review.delegation/0',
    prototype: { name: 'review-micro-agent-g-spike', contract: 'review.delegation/0', status: 'draft',
      note: 'draft around the review contract; not a federation authority' },
    delegationId: 'delegation-1', nonce: 'nonce-1', issuedAt: '2026-12-24T00:00:00.000Z', expiresAt: '2026-12-26T00:00:00.000Z',
    issuer: { id: 'issuer:test', kind: 'person' },
    subject: { id: 'reviewer:test', engine: { name: 'pr-agent', version: '0.51.0', model: 'gpt-4.1' } },
    spawn: { kind: 'review.spawn/0', parent: 'issuer:test', child: 'reviewer:test', createdAt: '2026-12-24T00:00:00.000Z' },
    scope: { repository: REPOSITORY, prNumber: 42, baseSha: BASE, headSha: HEAD, paths },
    budget: { timeoutMs: 600_000, maxTokens: 200_000 },
    authority: { mode: 'advisory', mayPost: false, mayMerge: false, mayApprove: false },
    evidence: { required: [] },
  }
  return signDelegation(payload, keys.privateKey, keys.publicKey)
}

function artifact(overrides: Partial<ReviewArtifact> = {}): ReviewArtifact {
  const invocation = envelope()
  const signed = delegationFor(invocation)
  invocation.delegation = { ref: signed.digest, authority: signed.payload.authority }
  const job = invocationJob(invocation, { diff: DIFF })
  const mapped = mapPrAgentOutput(RAW, { changed: new Set(paths), model: 'gpt-4.1', engineVersion: '0.51.0' })
  if (!mapped.ok) throw new Error(mapped.refusal.message)
  const result = mapped.review
  return {
    schemaVersion: 1, kind: 'review.run/1', invocation, job,
    producer: { raw: RAW, digest: digest(RAW) }, result, findingsDigest: reviewDigest(result),
    usage: { ...result.usage!, durationMs: 10 },
    engine: { name: 'pr-agent', version: '0.51.0', engineName: result.engine, finderModel: 'gpt-4.1', configDigest: invocation.review.configDigest },
    checkout: { remote: REPOSITORY, remoteSource: 'origin', baseAncestor: true },
    limitations: [], delegation: signed, ...overrides,
  }
}

describe('review.invocation/0', () => {
  it('derives the job from the envelope and refuses a rewritten config digest', () => {
    const invocation = envelope()
    expect(invocationJob(invocation, { diff: DIFF })).toMatchObject({ repository: REPOSITORY, prNumber: 42, baseRef: BASE,
      headSha: HEAD, diff: DIFF, engine: invocation.review.engine })
    expect(() => parseReviewInvocation({ ...invocation, review: { ...invocation.review, configDigest: 'sha256:' + '0'.repeat(64) } }))
      .toThrow()
    expect(() => parseReviewInvocation({ ...invocation, target: { ...invocation.target, baseRef: 'c'.repeat(40) } })).toThrow()
  })
})

describe('verifyDelegation on a delegation that is JSON but not this shape (#283)', () => {
  // #283 reported a delegation whose payload was not an object: the verifier dereferenced it and threw, and the run
  // left its artifact with no receipt. These values must come back as failed checks, with a receipt still to be written.
  for (const payload of [{}, null, 'delegation', [], 42])
    it(`returns failed checks rather than throwing for a payload of ${JSON.stringify(payload)}`, () => {
      const broken = { ...delegationFor(envelope()), payload } as unknown as SignedDelegation
      let result: ReturnType<typeof verifyDelegation> | undefined
      expect(() => { result = verifyDelegation(broken, NOW) }).not.toThrow()
      expect(result!.ok).toBe(false)
      expect(result!.checks.map(check => check.id)).toEqual(['delegation/schema', 'delegation/prototype', 'delegation/spawn',
        'delegation/nonce', 'delegation/digest', 'delegation/signature', 'delegation/time', 'delegation/authority', 'delegation/scope'])
    })

  it('returns failed checks for a payload with no scope, and keeps a well-formed scope passing', () => {
    const signed = delegationFor(envelope())
    const withoutScope = { ...signed, payload: { ...signed.payload, scope: undefined } } as unknown as SignedDelegation
    expect(() => verifyDelegation(withoutScope, NOW)).not.toThrow()
    expect(verifyDelegation(withoutScope, NOW).checks.find(check => check.id === 'delegation/scope')).toMatchObject({ ok: false })
    expect(verifyDelegation(signed, NOW).checks.find(check => check.id === 'delegation/scope')).toMatchObject({ ok: true })
  })
})

describe('the verifier gate list', () => {
  it('names a check the verifier returns and the list lacks', () => {
    const invoice = artifact()
    delete invoice.result
    delete invoice.findingsDigest
    invoice.producer = {}
    invoice.refusal = { reason: 'evidence_unavailable', message: 'the engine timed out' }
    expect(VERIFIER_GATES)
      .toEqual(expect.arrayContaining(verifyArtifact(invoice, { now: NOW, trustedIssuerKey: publicKey }).checks.map(check => check.id)))
  })

  it('names every check a passing chain receipt holds, in the order the verifier runs them', () => {
    const receipt = verifyArtifact(artifact(), { now: NOW, trustedIssuerKey: publicKey })
    expect(receipt.verdict).toBe('pass')
    // The list is the verifier's whole set of checks: a passing receipt holds no check outside it, and the checks the
    // verifier runs before it reaches the pin are in the list's order.
    const ids = receipt.checks.map(check => check.id)
    expect(ids.filter(id => !VERIFIER_GATES.includes(id))).toEqual([])
    const positions = ids.map(id => VERIFIER_GATES.indexOf(id))
    expect(positions.slice(0, positions.indexOf(VERIFIER_GATES.indexOf('delegation/pin'))))
      .toEqual([...positions.slice(0, positions.indexOf(VERIFIER_GATES.indexOf('delegation/pin')))].sort((a, b) => a - b))
  })

  it('gives a receipt from an artifact whose delegation has no readable payload scope, rather than throwing', () => {
    const broken = artifact({ delegation: { ...artifact().delegation! } as SignedDelegation })
    delete (broken.delegation!.payload as { scope?: unknown }).scope
    const receipt = verifyArtifact(broken, { now: NOW, trustedIssuerKey: publicKey })
    expect(receipt.verdict).toBe('fail')
    // The delegation checks still report, as failed checks rather than as a thrown verifier: the payload no longer
    // hashes to its digest, its signature no longer covers it, and neither scope check finds a scope.
    expect(receipt.checks.filter(check => !check.ok).map(check => check.id))
      .toEqual(['delegation/digest', 'delegation/signature', 'delegation/scope', 'delegation/scope'])
  })
})

describe('review.receipt/1', () => {
  it('passes the unmodified artifact against the pinned issuer key', () => {
    const artifactValue = artifact()
    const receipt = verifyArtifact(artifactValue, { now: NOW, trustedIssuerKey: publicKey })
    expect(receipt.verdict).toBe('pass')
    expect(receipt.checks.find(check => check.id === 'producer/mapping')).toMatchObject({ ok: true })
    expect(receipt.checks.find(check => check.id === 'delegation/pin')).toMatchObject({ ok: true })
    expect(receipt.artifactDigest).toBe(artifactDigest(artifactValue))
  })

  it('fails when a normalized finding is edited and its digest is recomputed', () => {
    const tampered = artifact()
    tampered.result!.findings[0]!.problem = 'Edited after the fact'
    tampered.findingsDigest = reviewDigest(tampered.result!)
    const receipt = verifyArtifact(tampered, { now: NOW, trustedIssuerKey: publicKey })
    expect(receipt.verdict).toBe('fail')
    expect(receipt.checks.find(check => check.id === 'producer/mapping')).toMatchObject({ ok: false })
  })

  it('fails when only the raw claim changes or the usage is lowered', () => {
    const raw = artifact()
    raw.producer.raw = '{}'
    expect(verifyArtifact(raw, { now: NOW, trustedIssuerKey: publicKey }).checks.find(check => check.id === 'producer/digest'))
      .toMatchObject({ ok: false })
    const usage = artifact()
    usage.usage = { ...usage.usage!, totalTokens: 1 }
    expect(verifyArtifact(usage, { now: NOW, trustedIssuerKey: publicKey }).checks.find(check => check.id === 'budget/usage-consistency'))
      .toMatchObject({ ok: false })
  })

  it('fails on a smuggled diff path, a missing delegation and a wrong pin', () => {
    const diff = artifact()
    diff.job = { ...diff.job, diff: `${DIFF}\n+++ b/src/smuggled.ts\n` }
    expect(verifyArtifact(diff, { now: NOW, trustedIssuerKey: publicKey }).checks.find(check => check.id === 'diff/integrity'))
      .toMatchObject({ ok: false })
    const missing = artifact(); delete missing.delegation
    expect(verifyArtifact(missing, { now: NOW, trustedIssuerKey: publicKey }).checks.find(check => check.id === 'delegation/present'))
      .toMatchObject({ ok: false })
    const wrong = artifact()
    expect(verifyArtifact(wrong, { now: NOW, trustedIssuerKey: createDelegationKeys().publicKey.export({ type: 'spki', format: 'pem' }).toString() })
      .checks.find(check => check.id === 'delegation/pin')).toMatchObject({ ok: false })
  })

  it('is unverified, never a pass, when the envelope asks for no verification', () => {
    const value = artifact()
    value.invocation = { ...value.invocation, verification: { mode: 'none', trustAnchor: null } }
    const receipt = verifyArtifact(value, { now: NOW })
    expect(receipt.verdict).toBe('unverified')
  })

  it('binds the artifact to a caller-supplied target expectation', () => {
    const value = artifact()
    const expected = { repository: REPOSITORY, prNumber: 42, baseSha: BASE, headSha: HEAD }
    expect(verifyArtifact(value, { now: NOW, trustedIssuerKey: publicKey, expected }).checks.find(check => check.id === 'receipt/target'))
      .toMatchObject({ ok: true })
    const wrong = { ...expected, headSha: 'c'.repeat(40) }
    expect(verifyArtifact(value, { now: NOW, trustedIssuerKey: publicKey, expected: wrong }).checks.find(check => check.id === 'receipt/target'))
      .toMatchObject({ ok: false })
  })

  it('fails when the checkout remote or base ancestry does not match', () => {
    const remote = artifact()
    remote.checkout = { remote: 'other/repo', baseAncestor: true }
    expect(verifyArtifact(remote, { now: NOW, trustedIssuerKey: publicKey }).checks.find(check => check.id === 'checkout/remote'))
      .toMatchObject({ ok: false })
    const ancestry = artifact()
    ancestry.checkout = { remote: REPOSITORY, baseAncestor: false }
    expect(verifyArtifact(ancestry, { now: NOW, trustedIssuerKey: publicKey }).checks.find(check => check.id === 'checkout/ancestry'))
      .toMatchObject({ ok: false })
  })

  it('keeps an asserted --remote distinct from observed origin evidence', () => {
    const asserted = artifact()
    asserted.checkout = { remote: REPOSITORY, remoteSource: 'override', baseAncestor: true }
    const receipt = verifyArtifact(asserted, { now: NOW, trustedIssuerKey: publicKey })
    expect(receipt.verdict).toBe('pass')
    expect(receipt.checks.find(check => check.id === 'checkout/remote-source'))
      .toMatchObject({ ok: true, detail: expect.stringContaining('asserted --remote') })
  })

  it('returns a failed receipt for a malformed invocation instead of throwing', () => {
    const malformed = artifact()
    delete (malformed as { invocation?: unknown }).invocation
    const receipt = verifyArtifact(malformed, { now: NOW, trustedIssuerKey: publicKey })
    expect(receipt.verdict).toBe('fail')
    expect(receipt.checks.find(check => check.id === 'bundle/invocation')).toMatchObject({ ok: false })
  })

  it('returns unverified for a refusal artifact with no result', () => {
    const refused = artifact()
    delete refused.result
    delete refused.findingsDigest
    refused.producer = {}
    refused.refusal = { reason: 'evidence_unavailable', message: 'the engine timed out' }
    refused.limitations = ['the engine timed out']
    const receipt = verifyArtifact(refused, { now: NOW, trustedIssuerKey: publicKey })
    expect(receipt.verdict).toBe('unverified')
    expect(receipt.checks.find(check => check.id === 'refusal/engine')).toMatchObject({ ok: true })
  })

  it('fails a refusal artifact that contains a supplied secret', () => {
    const refused = artifact()
    delete refused.result
    delete refused.findingsDigest
    refused.producer = {}
    refused.refusal = { reason: 'evidence_unavailable', message: 'provider rejected sk-live-secret' }
    refused.limitations = [refused.refusal.message]
    const receipt = verifyArtifact(refused, { now: NOW, trustedIssuerKey: publicKey, suppliedSecrets: ['sk-live-secret'] })
    expect(receipt.verdict).toBe('fail')
    expect(receipt.checks.find(check => check.id === 'bundle/no-secrets')).toMatchObject({ ok: false })
  })

  it('returns a failed receipt rather than throwing for a missing producer', () => {
    const malformed = artifact()
    delete (malformed as { producer?: unknown }).producer
    expect(() => verifyArtifact(malformed, { now: NOW, trustedIssuerKey: publicKey })).not.toThrow()
    expect(verifyArtifact(malformed, { now: NOW, trustedIssuerKey: publicKey }).verdict).toBe('fail')
  })
})
