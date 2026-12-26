/**
 * The failure receipt of #283: a run whose verification throws still leaves a receipt, and that receipt says so. The
 * artifact here is the refusal artifact the CLI's catch path shapes, carrying a delegation whose payload is not an
 * object — the shape that used to make `verifyArtifact` throw instead of returning a verdict.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canonicalJson } from '../src/packs/jcs.ts'
import { createDelegationKeys, signDelegation, verifyDelegation } from '../src/review/delegation.ts'
import { artifactDigest, invocationJob, parseReviewInvocation, VERIFIER_GATES, type ReviewArtifact } from '../src/review/invocation.ts'
import { failureReceipt, runDocuments } from '../src/review/runner-cli.ts'

const NOW = new Date('2026-12-26T15:00:00.000Z')
const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const digestOf = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`

/** The refusal artifact the CLI's catch path writes when the run failed after the envelope was accepted. */
function refusalArtifact(): ReviewArtifact {
  const keys = createDelegationKeys()
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const invocation = parseReviewInvocation({
    schemaVersion: 1, kind: 'review.invocation/0', invocationId: 'invocation-283', attempt: 1, source: { adapter: 'cli' },
    target: { repository: 'acme/widgets', prNumber: 42, baseRef: BASE, baseSha: BASE, headSha: HEAD, mergeCommitSha: null, event: 'opened' },
    review: { engine: { name: 'pr-agent', version: '0.51.0', finderModel: 'gpt-4.1' }, graph: { mode: 'build', sourceRoot: 'src' },
      configDigest: digestOf(canonicalJson({ engine: { name: 'pr-agent', version: '0.51.0', finderModel: 'gpt-4.1' }, graph: { mode: 'build', sourceRoot: 'src' } })) },
    budget: { timeoutMs: 600_000, maxTokens: 200_000, toolCalls: 0, onExceed: 'refuse' },
    delegation: { ref: digestOf('delegation'), authority: { mode: 'advisory', mayPost: false, mayMerge: false, mayApprove: false } },
    verification: { mode: 'chain', trustAnchor: 'test' }, publication: { mode: 'artifact', authority: 'test' },
  })
  const signed = signDelegation({
    schemaVersion: 1, kind: 'review.delegation/0', prototype: { name: 'review-micro-agent-g-spike', contract: 'review.delegation/0',
      status: 'draft', note: 'draft around the review contract; not a federation authority' },
    delegationId: 'delegation-283', nonce: 'nonce-283', issuedAt: '2026-12-26T14:00:00.000Z', expiresAt: '2026-12-27T14:00:00.000Z',
    issuer: { id: 'issuer:test', kind: 'person' }, subject: { id: 'reviewer:test', engine: { name: 'pr-agent', version: '0.51.0', model: 'gpt-4.1' } },
    spawn: { kind: 'review.spawn/0', parent: 'issuer:test', child: 'reviewer:test', createdAt: '2026-12-26T14:00:00.000Z' },
    scope: { repository: 'acme/widgets', prNumber: 42, baseSha: BASE, headSha: HEAD, paths: ['src/math.ts'] },
    budget: { timeoutMs: 600_000, maxTokens: 200_000 }, authority: { mode: 'advisory', mayPost: false, mayMerge: false, mayApprove: false },
    evidence: { required: [] },
  }, keys.privateKey, keys.publicKey)
  const original: ReviewArtifact = {
    schemaVersion: 1, kind: 'review.run/1', invocation, job: invocationJob(invocation, { diff: '' }), producer: {},
    refusal: { reason: 'evidence_unavailable', message: 'the run failed after the envelope' },
    engine: { name: 'pr-agent', version: '0.51.0', finderModel: 'gpt-4.1', configDigest: invocation.review.configDigest },
    limitations: ['the run failed after the envelope'], delegation: signed,
  }
  return original
}

const lastCheck = (checks: { id: string }[]): string | undefined => checks.at(-1)?.id

describe('the failure receipt of a run whose verification threw (#283)', () => {
  it('names the throw and every gate the verifier never reached, binding the receipt to the artifact', () => {
    const artifact = refusalArtifact()
    // The failure is the one #283 reported: the verifier dereferences a payload that is not there and throws. The
    // artifact is the run's own refusal artifact, whose delegation record the verifier reads on its chain path.
    const error = new TypeError("Cannot read properties of undefined (reading 'name')")
    const receipt = failureReceipt(artifact, error, {}, NOW)
    expect(receipt).toMatchObject({ schemaVersion: 1, kind: 'review.receipt/1', verdict: 'fail', mode: 'chain',
      authority: { mode: 'artifact', basis: 'none' }, artifactDigest: artifactDigest(artifact), createdAt: NOW.toISOString() })
    expect(lastCheck(receipt.checks)).toBe('receipt/failure')
    expect(receipt.checks.at(-1)).toMatchObject({ ok: false,
      detail: "the verifier threw instead of returning a verdict: Cannot read properties of undefined (reading 'name')" })
    // Every gate is named, so the receipt cannot be read as one that simply omits a check it did not need, and its
    // verdict is the failure the run saw, never the refusal's own `unverified`; the gates the failure receipt's own
    // pass reported are marked checked.
    expect(receipt.checks.slice(0, -1).map(check => check.id)).toEqual(VERIFIER_GATES)
    expect(receipt.verdict).not.toBe('unverified')
    // The refusal gates in front of the throw ran and passed; nothing after them did.
    expect(receipt.checks.filter(check => check.ok).map(check => check.id))
      .toEqual(['bundle/schema', 'bundle/invocation', 'refusal/engine', 'bundle/no-secrets', 'bundle/authority'])
    // A failure receipt binds the artifact it refused, not some other document.
    expect(receipt.artifactDigest).toBe(artifactDigest(artifact))
    // The error's sentence is kept; a stack is not.
    expect(JSON.stringify(receipt)).not.toContain('at ')
  })

  it('keeps the same reason when the throw is not an Error, and bounds a long one', () => {
    const artifact = refusalArtifact()
    expect(lastCheck(failureReceipt(artifact, 'the verifier returned nothing', {}, NOW).checks)).toBe('receipt/failure')
    expect(failureReceipt(artifact, 'the verifier returned nothing', {}, NOW).checks.at(-1)!.detail)
      .toContain('the verifier returned nothing')
    expect(failureReceipt(artifact, new Error('x'.repeat(5_000)), {}, NOW).checks.at(-1)!.detail.length).toBeLessThan(600)
  })

  it('turns a null scope and a non-string nonce into failed checks instead of a throw', () => {
    const signed = structuredClone(refusalArtifact().delegation!) as unknown as {
      payload: { scope: unknown; nonce: unknown }
    }
    signed.payload.scope = null
    signed.payload.nonce = 42
    const result = verifyDelegation(signed as never)
    expect(result.checks.find(check => check.id === 'delegation/scope')).toMatchObject({ ok: false })
    expect(result.checks.find(check => check.id === 'delegation/nonce')).toMatchObject({ ok: false })
  })

  it('turns a non-array scope path list into a failed scope check instead of a throw', () => {
    const signed = structuredClone(refusalArtifact().delegation!) as unknown as {
      payload: { scope: { paths: unknown } }
    }
    signed.payload.scope.paths = {}
    const result = verifyDelegation(signed as never)
    expect(result.checks.find(check => check.id === 'delegation/scope')).toMatchObject({ ok: false })
  })

  it('writes a failure receipt when the artifact has no invocation, instead of crashing', () => {
    const broken = { ...refusalArtifact(), invocation: undefined } as unknown as ReviewArtifact
    const receipt = failureReceipt(broken, new TypeError('x'), {}, NOW)
    expect(receipt.mode).toBe('none')
    expect(receipt.artifactDigest).toBe('unavailable')
    expect(lastCheck(receipt.checks)).toBe('receipt/failure')
  })

  it('writes the failure receipt beside the refusal artifact when the verifier throws, and never a stack', () => {
    const artifact = refusalArtifact()
    // The verifier the run would have used, replaced by one that throws on this artifact: the #283 failure, delivered
    // through the run's own document producer rather than through any flag or environment variable.
    const docs = runDocuments(artifact, undefined, {}, () => { throw new TypeError("Cannot read properties of undefined (reading 'name')") })
    expect(docs.artifact).toBe(canonicalJson(artifact))
    const receipt = JSON.parse(docs.receipt) as { verdict: string; artifactDigest: string; checks: { id: string; detail: string }[] }
    expect(receipt.verdict).toBe('fail')
    expect(receipt.artifactDigest).toBe(artifactDigest(artifact))
    expect(lastCheck(receipt.checks)).toBe('receipt/failure')
    expect(receipt.checks.at(-1)!.detail).toContain("Cannot read properties of undefined (reading 'name')")
    expect(docs.receipt).not.toContain('\n    at ')
  })

  it('keeps the receipt the run verified instead of rebuilding it', () => {
    const artifact = refusalArtifact()
    const verified = JSON.stringify({ schemaVersion: 1, kind: 'review.receipt/1', verdict: 'unverified' })
    expect(runDocuments(artifact, verified, {}).receipt).toBe(verified)
  })

  it('reports a failed envelope gate as checked rather than not reached', () => {
    const artifact = refusalArtifact()
    const malformed = { ...artifact, invocation: { ...artifact.invocation, kind: 'review.invocation/9' } }
    const receipt = failureReceipt(malformed as typeof artifact, new TypeError('x'), {}, NOW)
    expect(receipt.checks.find(check => check.id === 'bundle/schema')).toMatchObject({ id: 'bundle/schema' })
    expect(receipt.checks.find(check => check.id === 'bundle/invocation')).toMatchObject({ id: 'bundle/invocation' })
    // The failure receipt's own pass reports what it could check on the artifact it was given.
    expect(receipt.checks.filter(check => check.ok).map(check => check.id)).toEqual(['bundle/schema'])
  })
})
