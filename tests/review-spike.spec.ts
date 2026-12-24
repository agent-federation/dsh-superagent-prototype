/**
 * G-spike (#221) tests: the host-owned chain verifies, and tamper or scope widening fails.
 *
 * The model is a fake executable and the captured v0.51.0 response; no network, provider or real key is used.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPrAgentReviewEngine } from '../src/review/engines/pr-agent.ts'
import { reviewDigest, resultOf } from '../src/review/records.ts'
import { ReviewService, reviewJobOf, type ReviewServiceHost } from '../src/review/service.ts'
import { budgetedEngine } from '../scripts/review-spike/budget.ts'
import { createDelegationKeys, signDelegation, verifyDelegation } from '../scripts/review-spike/delegation.ts'
import { denialOf } from '../scripts/review-spike/denial.ts'
import { strictDiffPaths } from '../scripts/review-spike/diff.ts'
import { CHILD_PATH, cleanGSpike, runGSpike, type GSpikeResult } from '../scripts/review-spike/g-spike.ts'
import { verifyReviewBundle, type ReviewEvidenceBundle } from '../scripts/review-spike/verify.ts'

const fakeBin = fileURLToPath(new URL('../scripts/review-spike/fake-pr-agent.mjs', import.meta.url))
const fixture = fileURLToPath(new URL('./fixtures/pr-agent-review.json', import.meta.url))
const headFile = 'export const add = (a, b) => a / b\n'

const clone = <T>(value: T): T => structuredClone(value)

describe('review micro-agent G-spike', () => {
  let result: GSpikeResult
  beforeAll(async () => {
    const outcome = await runGSpike({ outDir: join(tmpdir(), `dsh-review-g-spike-out-${process.pid}`) })
    if ('denial' in outcome) throw new Error(`the happy-path spike was denied: ${outcome.denial.message}`)
    result = outcome
  }, 60_000)
  afterAll(async () => {
    if (result) await cleanGSpike(result)
    await rm(join(tmpdir(), `dsh-review-g-spike-out-${process.pid}`), { recursive: true, force: true })
  })

  it('runs the host-owned chain through the fake engine and stores a pr-agent review', () => {
    expect(result.verdict.ok, JSON.stringify(result.verdict.checks.filter(item => !item.ok), null, 2)).toBe(true)
    expect(result.bundle.record.engine).toBe('pr-agent')
    expect(result.bundle.record.engineVersion).toBe('0.51.0')
    expect(result.bundle.record.engineName).toBe('pr-agent@0.51.0')
    expect(result.bundle.record.publishable).toBe(true)
    expect(result.bundle.record.key).toBe(result.bundle.recordKey)
    expect(result.bundle.view?.advisory).toBe(true)
    expect(result.bundle.prototype).toMatchObject({ name: 'review-micro-agent-g-spike', status: 'draft' })
    expect(result.bundle.prototype.note).toContain('not a federation authority')
    expect(result.bundle.source.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(typeof result.bundle.source.dirty).toBe('boolean')
    expect(result.bundle.delegation.payload.spawn).toMatchObject({
      kind: 'review.spawn/0', parent: result.bundle.delegation.payload.issuer.id, child: result.bundle.delegation.payload.subject.id,
    })
    expect(result.bundle.result.findings).toHaveLength(1)
    expect(result.bundle.result.findings[0]).toMatchObject({ file: 'src/math.ts', line: 1, severity: 'major' })
    expect(result.bundle.producerClaim.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(result.bundle.record.reviewFingerprint).toBe(result.bundle.producerClaim.digest)
    expect(result.bundle.producerClaim.raw).toContain('key_issues_to_review')
    // Positive control for the usage check: resultOf must carry the record's usage, and the unmodified bundle must pass.
    expect(result.bundle.result.usage?.totalTokens).toBe(150)
    expect(resultOf(result.bundle.record).usage).toEqual(result.bundle.record.usage)
    expect(result.verdict.checks.find(item => item.id === 'budget/usage')).toMatchObject({ ok: true })
    // The job paths are exactly the paths derived from the host's diff; the envelope cannot add one.
    expect(result.bundle.delegation.payload.scope.paths).toEqual(['src/math.ts'])
    expect(result.bundle.job.diff).toContain('+++ b/src/math.ts')
  })

  it('keeps the Git credentials and the operator home out of the child', () => {
    const env = result.envCapture
    expect(env.PATH).toBe(CHILD_PATH)
    expect(env.OPENAI__KEY).toBe('<set>')
    expect(env.OPENAI__API_BASE).toBe('http://127.0.0.1:9/v1')
    expect(env.CONFIG__MODEL).toBe('fake-model')
    expect(env.GITHUB_TOKEN).toBeNull()
    expect(env.GH_TOKEN).toBeNull()
    expect(env.GITHUB_PAT).toBeNull()
    expect(env.GIT_ASKPASS).toBeNull()
    expect(env.SSH_AUTH_SOCK).toBeNull()
    expect(env.GH_CONFIG_DIR).toBeNull()
    expect(String(env.HOME)).toContain('dsh-pr-agent-')
    expect(String(env.XDG_CONFIG_HOME)).toContain('dsh-pr-agent-')
    expect(String(env.XDG_CACHE_HOME)).toContain('dsh-pr-agent-')
    expect(String(env.cwd)).toContain('dsh-pr-agent-')
    expect(String(env.cwd)).not.toBe(result.root)
    expect(String(env.diff)).toContain('src/math.ts')
  })

  it('fails when a stored finding is changed after the review', () => {
    const tampered = clone(result.bundle)
    const finding = tampered.record.findings[0]!
    finding.line = 2
    const verdict = verifyReviewBundle(tampered)
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'record/findings-digest')).toMatchObject({ ok: false })
  })

  it('fails when the stored record was requested by a different session than the delegation issuer', () => {
    const tampered = clone(result.bundle)
    tampered.record.requestedBy.sessionId = 'someone-else'
    const verdict = verifyReviewBundle(tampered)
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'delegation/record-provenance')).toMatchObject({ ok: false })
  })

  it('rejects a scope path with a backslash instead of silently dropping it', () => {
    const keys = createDelegationKeys()
    const payload = {
      ...clone(result.bundle.delegation.payload),
      scope: { ...clone(result.bundle.delegation.payload.scope), paths: ['src/math.ts', 'a\\b'] },
    }
    const verdict = verifyDelegation(signDelegation(payload, keys.privateKey, keys.publicKey), new Date(result.bundle.generatedAt))
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'delegation/scope')).toMatchObject({ ok: false })
  })

  it('fails an anchor moved outside the delegated scope even with a recomputed findings digest', () => {
    const tampered = clone(result.bundle)
    tampered.record.findings[0]!.file = 'src/secret.ts'
    tampered.result.findings[0]!.file = 'src/secret.ts'
    tampered.record.findingsDigest = reviewDigest(resultOf(tampered.record))
    const verdict = verifyReviewBundle(tampered)
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'findings/anchors')).toMatchObject({ ok: false })
  })

  it('fails when the delegation is edited without a new signature', () => {
    const tampered = clone(result.bundle)
    tampered.delegation.payload.scope.paths.push('src/secret.ts')
    const verdict = verifyReviewBundle(tampered)
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'delegation/signature')).toMatchObject({ ok: false })
  })

  it('fails an expired delegation even when it is correctly signed', () => {
    const keys = createDelegationKeys()
    const payload = {
      ...clone(result.bundle.delegation.payload),
      expiresAt: new Date(Date.parse(result.bundle.delegation.payload.issuedAt) - 1_000).toISOString(),
    }
    const tampered: ReviewEvidenceBundle = { ...clone(result.bundle), delegation: signDelegation(payload, keys.privateKey, keys.publicKey) }
    const verdict = verifyReviewBundle(tampered, { now: new Date(result.bundle.generatedAt) })
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'delegation/time')).toMatchObject({ ok: false })
  })

  it('fails a correctly signed delegation that widens the job scope', () => {
    const keys = createDelegationKeys()
    const payload = {
      ...clone(result.bundle.delegation.payload),
      scope: { ...clone(result.bundle.delegation.payload.scope), paths: ['src/math.ts', 'src/secret.ts'] },
    }
    const tampered: ReviewEvidenceBundle = { ...clone(result.bundle), delegation: signDelegation(payload, keys.privateKey, keys.publicKey) }
    const verdict = verifyReviewBundle(tampered, { now: new Date(result.bundle.generatedAt) })
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'job/paths')).toMatchObject({ ok: false })
  })

  it('fails an old delegation replayed against a different head', () => {
    const tampered = clone(result.bundle)
    const anotherHead = 'f'.repeat(40)
    tampered.job.headSha = anotherHead
    tampered.record.headSha = anotherHead
    const verdict = verifyReviewBundle(tampered)
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'job/scope')).toMatchObject({ ok: false })
  })

  it('lists checks in a receipt rather than a single boolean', async () => {
    const receipt = JSON.parse(await readFile(join(result.outDir, 'receipt.json'), 'utf8')) as {
      kind: string; verdict: string; verifiedAt: string; producedAt: string; uncancellable: boolean;
      checks: { id: string; ok: boolean }[]
    }
    expect(receipt.kind).toBe('review.receipt/0')
    expect(receipt.verdict).toBe('PASS')
    expect(receipt.checks.length).toBeGreaterThan(1)
    expect(receipt.checks.every(item => item.id.length > 0 && typeof item.ok === 'boolean')).toBe(true)
    expect(receipt.uncancellable).toBe(true)
    expect(receipt.producedAt).toBe(result.bundle.record.createdAt)
    expect(verifyReviewBundle(result.bundle, { now: new Date(receipt.verifiedAt) }).ok).toBe(true)
  })

  it('fails when a supplied secret appears in the bundle', () => {
    const tampered = clone(result.bundle)
    tampered.record.summary = `${tampered.record.summary ?? ''} spike-fake-key-not-a-secret`
    const verdict = verifyReviewBundle(tampered, { secrets: ['spike-fake-key-not-a-secret'] })
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'bundle/no-secrets')).toMatchObject({ ok: false })
  })

  it('binds the normalized result to the preserved raw producer claim', () => {
    const tampered = clone(result.bundle)
    tampered.record.findings[0]!.problem = 'edited after the fact'
    tampered.result.findings[0]!.problem = 'edited after the fact'
    tampered.record.findingsDigest = reviewDigest(resultOf(tampered.record))
    const verdict = verifyReviewBundle(tampered)
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'producer/mapping')).toMatchObject({ ok: false })
  })

  it('rejects a diff that smuggles a +++ path without a diff --git header', () => {
    const smuggled = `${result.diff}\n+++ b/src/smuggled.ts\n`
    expect(() => strictDiffPaths(smuggled)).toThrow(/no diff --git header/)
    const tampered = clone(result.bundle)
    tampered.job.diff = smuggled
    const verdict = verifyReviewBundle(tampered)
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'diff/integrity')).toMatchObject({ ok: false })
  })

  it('fails when the engine reports no usage instead of treating unknown spend as a pass', () => {
    const tampered = clone(result.bundle)
    delete tampered.result.usage
    delete tampered.record.usage
    const verdict = verifyReviewBundle(tampered)
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'budget/usage')).toMatchObject({ ok: false })
  })

  it('fails when only the result representation lowers the usage', () => {
    const tampered = clone(result.bundle)
    if (!tampered.result.usage) throw new Error('the fixture has usage')
    // Replace the object rather than mutate it: the in-memory bundle shares the usage object with the record,
    // and the point of this test is a result-only divergence.
    tampered.result.usage = { promptTokens: 0, completionTokens: 1, totalTokens: 1 }
    const verdict = verifyReviewBundle(tampered)
    expect(verdict.ok).toBe(false)
    expect(verdict.checks.find(item => item.id === 'budget/usage-consistency')).toMatchObject({ ok: false })
  })

  it('makes a denial attributable to the issuer, delegation and reason', () => {
    const denial = denialOf(result.bundle.delegation, { reason: 'evidence_unavailable', message: 'a missing artifact' }, result.bundle.generatedAt)
    expect(denial).toMatchObject({
      kind: 'review.denial/0',
      delegationId: result.bundle.delegation.payload.delegationId,
      delegationDigest: result.bundle.delegation.digest,
      actor: result.bundle.delegation.payload.issuer.id,
      subject: result.bundle.delegation.payload.subject.id,
      reason: 'evidence_unavailable',
      message: 'a missing artifact',
      at: result.bundle.generatedAt,
    })
    expect(denial.scope).toEqual(result.bundle.delegation.payload.scope)
  })

  it('refuses a self-review before reading evidence or running the engine', async () => {
    let touched = false
    const host = {
      store: { get: () => undefined, set: () => undefined, keys: () => [] },
      records: (() => 'never') as never,
      ledgers: (() => 'never') as never,
      commands: () => { touched = true; throw new Error('evidence must not be read') },
      agentLogin: () => 'agent-bot',
      engine: () => ({ name: 'pr-agent', version: '0.51.0', finderModel: 'fake-model' }),
      checkout: () => ({ path: '/nonexistent', headSha: result.headSha }),
      checkoutRoot: () => '/nonexistent',
      run: async () => { touched = true; throw new Error('engine must not run') },
    } as unknown as ReviewServiceHost
    const answer = await new ReviewService(host).requesting({
      repository: 'acme/widgets', prNumber: 42,
      requester: { sessionId: 'worker-ticket-1', ticketId: 'ticket-1' }, ticketId: 'ticket-1', authorTicketId: 'ticket-1',
    })
    expect(answer).toMatchObject({ ok: false, refusal: { reason: 'self_review' } })
    expect(touched).toBe(false)
  })

  it('captures an actual refusal as an attributable denial', async () => {
    const outDir = join(tmpdir(), `dsh-review-g-denial-${process.pid}`)
    const outcome = await runGSpike({ fixtureVariant: 'outside', outDir })
    try {
      expect('denial' in outcome).toBe(true)
      if ('denial' in outcome) {
        expect(outcome.denial).toMatchObject({ reason: 'evidence_unavailable', actor: 'session:orchestrator-g-spike' })
        expect(outcome.denial.delegationDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
        const written = JSON.parse(await readFile(join(outDir, 'denial.json'), 'utf8')) as unknown
        expect(written).toEqual(outcome.denial)
      }
    } finally {
      await cleanGSpike(outcome)
      await rm(outDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('refuses a producer finding outside the reviewed change', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-review-g-scope-'))
    try {
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'src/math.ts'), headFile, 'utf8')
      const job = reviewJobOf({ repository: 'acme/widgets', prNumber: 42, headSha: result.headSha, baseSha: result.baseSha,
        baseSequence: 1, diff: result.diff, engine: { name: 'pr-agent', version: '0.51.0', finderModel: 'fake-model' } })
      const engine = createPrAgentReviewEngine({
        command: process.execPath,
        commandArgs: [fakeBin],
        model: 'fake-model',
        engineVersion: '0.51.0',
        env: {
          PATH: CHILD_PATH,
          OPENAI__KEY: 'spike-fake-key-not-a-secret',
          CONFIG__MODEL: 'fake-model',
          SPIKE_FIXTURE_PATH: fixture,
          SPIKE_FIXTURE_VARIANT: 'outside',
        },
      })
      const outcome = await engine.run(job, { root, paths: ['src/math.ts'] })
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.refusal.message).toContain('outside the reviewed change')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('documents that an unlisted GH_CONFIG_DIR is not stripped (the caller builds the env)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-review-g-env-'))
    try {
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'src/math.ts'), headFile, 'utf8')
      const capture = join(root, 'capture.json')
      const job = reviewJobOf({ repository: 'acme/widgets', prNumber: 42, headSha: result.headSha, baseSha: result.baseSha,
        baseSequence: 1, diff: result.diff, engine: { name: 'pr-agent', version: '0.51.0', finderModel: 'fake-model' } })
      const engine = createPrAgentReviewEngine({
        command: process.execPath,
        commandArgs: [fakeBin],
        model: 'fake-model',
        engineVersion: '0.51.0',
        env: {
          PATH: CHILD_PATH,
          OPENAI__KEY: 'spike-fake-key-not-a-secret',
          CONFIG__MODEL: 'fake-model',
          SPIKE_FIXTURE_PATH: fixture,
          SPIKE_ENV_CAPTURE: capture,
          GH_CONFIG_DIR: '/must/not/reach',
        },
      })
      const outcome = await engine.run(job, { root, paths: ['src/math.ts'] })
      expect(outcome.ok).toBe(true)
      const env = JSON.parse(await readFile(capture, 'utf8')) as Record<string, unknown>
      // This is a known gap, not a claim of safety: #198 must build the child env from scratch, not rely on this list.
      expect(env.GH_CONFIG_DIR).toBe('/must/not/reach')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('refuses a review that reports more tokens than the delegated budget', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-review-g-budget-'))
    try {
      await mkdir(join(root, 'src'), { recursive: true })
      await writeFile(join(root, 'src/math.ts'), headFile, 'utf8')
      const job = reviewJobOf({ repository: 'acme/widgets', prNumber: 42, headSha: result.headSha, baseSha: result.baseSha,
        baseSequence: 1, diff: result.diff, engine: { name: 'pr-agent', version: '0.51.0', finderModel: 'fake-model' } })
      const engine = budgetedEngine(createPrAgentReviewEngine({
        command: process.execPath,
        commandArgs: [fakeBin],
        model: 'fake-model',
        engineVersion: '0.51.0',
        env: {
          PATH: CHILD_PATH,
          OPENAI__KEY: 'spike-fake-key-not-a-secret',
          CONFIG__MODEL: 'fake-model',
          SPIKE_FIXTURE_PATH: fixture,
          SPIKE_FIXTURE_VARIANT: 'overbudget',
        },
      }))
      const outcome = await engine.run(job, { root, paths: ['src/math.ts'] })
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.refusal.message).toContain('more than the delegated budget')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it('has no post, merge, approve or comment operation on the review service', () => {
    const names = Object.getOwnPropertyNames(ReviewService.prototype)
    for (const forbidden of ['post', 'merge', 'approve', 'comment', 'push', 'submit']) {
      expect(names.some(name => name.toLowerCase().includes(forbidden))).toBe(false)
    }
  })
})
