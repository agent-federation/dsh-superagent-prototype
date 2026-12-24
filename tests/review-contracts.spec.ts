import { describe, expect, it } from 'vitest'
import {
  GuardianResultSchema, parseGuardianResult, parseReviewJob, parseReviewResult, publishable, readGuardianResult, reviewEngineFingerprint, reviewJobCanonical, reviewJobId, reviewJobKey, reviewJobKeyText,
  reviewJobText, reviewResultText, REVIEW_LIMITS, ReviewContractError, ReviewJobContract, ReviewResultContract, supersedes,
  type ReviewJob, type ReviewResult,
} from '../src/review/contracts.ts'

const BASE = '9f5d2c8b1a0e4f6d8c2b0a9e7f513d4c6b8a2e10'
const HEAD = '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d'
const NEXT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012a3b4c5'
const REPOSITORY = 'agent-federation/dsh-superagent-prototype'

const job = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  repository: REPOSITORY,
  prNumber: 110,
  baseRef: BASE,
  headSha: HEAD,
  diff: 'diff --git a/src/app/x.ts b/src/app/x.ts',
  issue: 'Slice 1 of #109',
  graph: { mode: 'artifact', path: 'graph/review.db' },
  engine: { name: 'guardian', finderModel: 'deepseek-v4.1', skepticModel: 'deepseek-v4.1', reasoningEffort: 'high' },
  budget: { timeoutMs: 900_000, maxTokens: 200_000 },
  ...overrides,
})

const errorsOf = (value: unknown): { path: string; message: string }[] => {
  const result = ReviewJobContract.validate(value)
  return result.ok ? [] : result.errors
}
const pathsOf = (value: unknown): string[] => errorsOf(value).map(error => error.path)

describe('ReviewJob contract', () => {
  it('accepts a complete job and derives the job id from the key', () => {
    const parsed = parseReviewJob(job())
    expect(parsed.repository).toBe(REPOSITORY)
    expect(parsed.headSha).toBe(HEAD)
    expect(parsed.engine.name).toBe('guardian')
    expect(parsed.jobId).toBe(reviewJobId(reviewJobKey(parsed)))
    expect(parsed.jobId).toMatch(/^review-agent-federation-dsh-superagent-prototype-110-[0-9a-f]{40}-[0-9a-f]{16}$/)
  })

  it('accepts the derived id and refuses a foreign one', () => {
    const derived = parseReviewJob(job()).jobId
    expect(parseReviewJob(job({ jobId: derived })).jobId).toBe(derived)
    expect(parseReviewJob.bind(null, job({ jobId: 'review-custom' }))).toThrow(/jobId must be the id the key derives/)
    expect(pathsOf(job({ jobId: 'review-custom' }))).toEqual(['jobId'])
    // parse and serialize agree, so a round trip cannot change the id.
    expect(reviewJobText(parseReviewJob(job()))).toBe(reviewJobText(parseReviewJob(job({ jobId: derived }))))
  })

  it('requires headSha', () => {
    const missing = job()
    delete missing.headSha
    expect(pathsOf(missing)).toContain('headSha')
    expect(parseReviewJob.bind(null, missing)).toThrow(/headSha/)
  })

  it('refuses a head that is not an exact 40-character lowercase hex SHA', () => {
    for (const headSha of ['', 'main', HEAD.toUpperCase(), HEAD.slice(0, 39), `${HEAD}0`, ` ${HEAD}`, 'g'.repeat(40)]) {
      expect(pathsOf(job({ headSha })), headSha).toContain('headSha')
    }
    expect(pathsOf(job({ baseRef: 'main' }))).toContain('baseRef')
    expect(pathsOf(job({ baseRef: HEAD.toUpperCase() }))).toContain('baseRef')
  })

  it('refuses a repository that is not owner/name', () => {
    for (const repository of ['', 'widgets', 'acme/', '/widgets', 'acme/widgets/extra', 'acme widgets', '-acme/widgets']) {
      expect(pathsOf(job({ repository })), repository).toContain('repository')
    }
    expect(pathsOf(job({ repository: 'acme/.github' }))).not.toContain('repository')
  })

  it('refuses a prNumber that is not a positive integer', () => {
    for (const prNumber of [0, -1, 1.5, '110', Number.NaN]) expect(pathsOf(job({ prNumber })), String(prNumber)).toContain('prNumber')
  })

  it('refuses unknown fields at every level', () => {
    expect(pathsOf(job({ budgetMs: 1 }))).toContain('budgetMs')
    expect(pathsOf(job({ graph: { mode: 'artifact', path: 'g.db', coverage: 0.5 } }))).toContain('graph.coverage')
    expect(pathsOf(job({ engine: { name: 'guardian', temperature: 0.2 } }))).toContain('engine.temperature')
    expect(pathsOf(job({ budget: { timeoutMs: 900_000, maxTokens: 200_000, retries: 2 } }))).toContain('budget.retries')
  })

  it('refuses a graph layout that does not match its mode', () => {
    expect(pathsOf(job({ graph: { mode: 'artifact' } }))).toContain('graph.path')
    expect(pathsOf(job({ graph: { mode: 'artifact', path: 'g.db', sourceRoot: 'src' } }))).toContain('graph.sourceRoot')
    expect(pathsOf(job({ graph: { mode: 'build' } }))).toContain('graph.sourceRoot')
    expect(pathsOf(job({ graph: { mode: 'build', sourceRoot: 'checkout', path: 'g.db' } }))).toContain('graph.path')
    expect(pathsOf(job({ graph: { mode: 'remote', path: 'g.db' } }))).toContain('graph.mode')
    expect(errorsOf(job({ graph: { mode: 'build' } }))[0]?.message).toBe('graph.mode=build requires sourceRoot')
  })

  it('refuses a graph path that is absolute, escapes its root or uses backslashes', () => {
    for (const path of ['/var/run/graph.db', '../graph.db', 'graph/../../etc/graph.db', 'graph\\review.db', 'C:/graph.db', '']) {
      expect(pathsOf(job({ graph: { mode: 'artifact', path } })), path).toContain('graph.path')
    }
    for (const sourceRoot of ['/srv/checkout', '..', 'checkout/../..', 'checkout\\src']) {
      expect(pathsOf(job({ graph: { mode: 'build', sourceRoot } })), sourceRoot).toContain('graph.sourceRoot')
    }
    expect(pathsOf(job({ graph: { mode: 'build', sourceRoot: 'checkout/src' } }))).toEqual([])
  })

  it('refuses a budget outside its explicit bounds', () => {
    const outOfRange = [
      { timeoutMs: 0, maxTokens: 1_000 }, { timeoutMs: REVIEW_LIMITS.timeoutMs.max + 1, maxTokens: 1_000 },
      { timeoutMs: 1.5, maxTokens: 1_000 }, { timeoutMs: 60_000, maxTokens: 0 }, { timeoutMs: 60_000, maxTokens: REVIEW_LIMITS.maxTokens.max + 1 },
      { timeoutMs: 60_000, maxTokens: 'lots' }, { timeoutMs: Number.POSITIVE_INFINITY, maxTokens: 1_000 },
    ]
    for (const budget of outOfRange) expect(pathsOf(job({ budget })), JSON.stringify(budget)).toContain(budget.maxTokens === 1_000 ? 'budget.timeoutMs' : 'budget.maxTokens')
    expect(pathsOf(job({ budget: { maxTokens: 2_000 } }))).toContain('budget.timeoutMs')
    expect(errorsOf(job({ budget: { timeoutMs: -1, maxTokens: -1 } })).length).toBe(2)
  })

  it('refuses an engine outside the contract', () => {
    expect(pathsOf(job({ engine: { name: 'claude-review' } }))).toContain('engine.name')
    expect(pathsOf(job({ engine: { name: 'guardian', reasoningEffort: 'extreme' } }))).toContain('engine.reasoningEffort')
    expect(pathsOf(job({ engine: { name: 'guardian', finderModel: 'not a model' } }))).toContain('engine.finderModel')
  })

  it('reports every broken field at once with a clear sentence', () => {
    const error = (() => { try { parseReviewJob(job({ repository: 'widgets', headSha: 'main' })) } catch (caught) { return caught } })()
    expect(error).toBeInstanceOf(ReviewContractError)
    const refused = error as ReviewContractError
    expect(refused.errors.map(field => field.path).sort()).toEqual(['headSha', 'repository'])
    expect(refused.message).toMatch(/^Invalid ReviewJob: repository: /)
    expect(refused.message).toContain('headSha: headSha must be a 40-character lowercase hex SHA')
  })
})

describe('ReviewJob idempotency', () => {
  const parsed = parseReviewJob(job())

  it('derives a deterministic key', () => {
    const key = reviewJobKey(parsed)
    expect(reviewJobKey(parseReviewJob(job()))).toEqual(key)
    expect(reviewJobKeyText(key)).toBe(`${REPOSITORY.toLowerCase()}#110@${HEAD}:${key.engineFingerprint}`)
    expect(reviewJobId(key)).toBe(reviewJobId(reviewJobKey(parsed)))
  })

  it('includes the engine fingerprint', () => {
    const skepticOff = parseReviewJob(job({ engine: { name: 'guardian', finderModel: 'deepseek-v4.1' } }))
    expect(reviewJobKey(skepticOff).engineFingerprint).not.toBe(reviewJobKey(parsed).engineFingerprint)
    const otherEngine = parseReviewJob(job({ engine: { name: 'guardian', finderModel: 'deepseek-v4.1', skepticModel: 'other-model', reasoningEffort: 'high' } }))
    expect(reviewJobKey(otherEngine).engineFingerprint).not.toBe(reviewJobKey(parsed).engineFingerprint)
    expect(reviewEngineFingerprint(parsed.engine)).toMatch(/^[0-9a-f]{16}$/)
    // A different engine configuration is a different job, even at the same head.
    expect(reviewJobId(reviewJobKey(otherEngine))).not.toBe(reviewJobId(reviewJobKey(parsed)))
  })

  it('ignores what does not change the review', () => {
    const elsewhere = parseReviewJob(job({ diff: 'different diff', budget: { timeoutMs: 600_000, maxTokens: 50_000 }, graph: { mode: 'build', sourceRoot: 'checkout' } }))
    expect(reviewJobKey(elsewhere)).toEqual(reviewJobKey(parsed))
  })

  it('gives a newer head its own key', () => {
    const newer = parseReviewJob(job({ headSha: NEXT, baseSequence: 2 }))
    expect(reviewJobKey(newer).headSha).toBe(NEXT)
    expect(reviewJobId(reviewJobKey(newer))).not.toBe(reviewJobId(reviewJobKey(parsed)))
  })

  it('supersedes only a strictly newer head generation of the same line', () => {
    const older = parseReviewJob(job({ baseSequence: 1 }))
    const newer = parseReviewJob(job({ headSha: NEXT, baseSequence: 2 }))
    expect(supersedes(newer, older)).toBe(true)
    // Completion order proves nothing: a stale candidate never displaces the newer job.
    expect(supersedes(older, newer)).toBe(false)
    expect(supersedes(older, older)).toBe(false)
    expect(supersedes(parseReviewJob(job({ baseSequence: 1 })), older)).toBe(false)
    // Without a trusted generation on both sides the order is unproven.
    expect(supersedes(newer, parsed)).toBe(false)
    expect(supersedes(parseReviewJob(job({ headSha: NEXT, baseSequence: 2 })), parsed)).toBe(false)
    // A different line never supersedes, however new its head.
    expect(supersedes(parseReviewJob(job({ prNumber: 111, baseSequence: 9 })), older)).toBe(false)
    expect(supersedes(parseReviewJob(job({ headSha: NEXT, baseSequence: 9, engine: { name: 'guardian', finderModel: 'other' } })), older)).toBe(false)
    expect(pathsOf(job({ baseSequence: -1 }))).toContain('baseSequence')
    expect(pathsOf(job({ baseSequence: 1.5 }))).toContain('baseSequence')
  })

  it('publishes a result only for the head and generation it pinned', () => {
    const head = parseReviewJob(job({ baseSequence: 1 }))
    const ok = parseReviewResult({ findings: [], status: 'ok', model: { finder: 'm', skeptic: null } })
    const findings = parseReviewResult({ findings: [finding()], status: 'findings', model: { finder: 'm', skeptic: null } })
    const failed = parseReviewResult({ findings: [], status: 'timeout', model: { finder: 'm', skeptic: null } })
    expect(publishable(head, ok, { headSha: HEAD, baseSequence: 1 })).toBe(true)
    expect(publishable(head, findings, { headSha: HEAD, baseSequence: 1 })).toBe(true)
    expect(publishable(head, failed, { headSha: HEAD, baseSequence: 1 })).toBe(false)
    expect(publishable(head, ok, { headSha: NEXT, baseSequence: 2 })).toBe(false)
    expect(publishable(head, ok, { headSha: HEAD, baseSequence: 2 })).toBe(false)
    // Fail closed: without the generation on both sides nothing is published.
    expect(publishable(parsed, ok, { headSha: HEAD, baseSequence: 1 })).toBe(false)
    expect(publishable(head, ok, { headSha: HEAD })).toBe(false)
    expect(publishable(parseReviewJob(job()), ok, { headSha: HEAD })).toBe(false)
    // A salvaged parse stays available for display but never passes the publish gate.
    const salvaged = parseGuardianResult(guardianResult({ parse_failed: true, skeptic_judged: 0, skeptic_total: 1 }))
    expect(salvaged.status).toBe('findings')
    expect(publishable(head, salvaged, { headSha: HEAD, baseSequence: 1 })).toBe(false)
    const failedParse = parseReviewResult(result({ status: 'parse_failed', findings: [], parseFailed: true, parse_failed: undefined }))
    expect(publishable(head, failedParse, { headSha: HEAD, baseSequence: 1 })).toBe(false)
  })

  it('serializes one job to one canonical text', () => {
    expect(reviewJobText(parsed)).toBe(reviewJobText(parseReviewJob(job())))
    // A stale caller id is refused rather than silently rewritten; the derived id is accepted.
    expect(() => parseReviewJob(job({ jobId: 'review-stale' }))).toThrow(/jobId must be the id the key derives/)
    expect(reviewJobText(parseReviewJob(job({ jobId: parsed.jobId })))).toBe(reviewJobText(parsed))
    expect(JSON.parse(reviewJobText(reviewJobCanonical(parsed)))).toMatchObject({ jobId: parsed.jobId, graph: { mode: 'artifact', path: 'graph/review.db' } })
    const built = parseReviewJob(job({ graph: { mode: 'build', sourceRoot: 'checkout' } }))
    expect(Object.keys(reviewJobCanonical(built).graph)).toEqual(['mode', 'sourceRoot'])
  })
})

const finding = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  file: 'src/app/x.ts', line: 42, severity: 'major', category: 'logic', title: 'Null dereference on an empty list',
  evidence: 'const first = list[0].id', problem: 'An empty list makes the first access throw.', fix: 'Guard the empty list.',
  confidence: 85, anchor: 'const first = list[0].id', verdict: 'confirmed', impact_score: 6, ...overrides,
})

const result = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  findings: [finding()], summary: 'One blocking logic problem.', status: 'findings', parse_failed: false, skeptic_status: 'ok',
  checked_aspects: ['tests', 'diff', 'graph'], not_checked: ['runtime'], model: { finder: 'deepseek-v4.1', skeptic: 'deepseek-v4.1' },
  usage: { prompt_tokens: 1_200, completion_tokens: 300, total_tokens: 1_500 }, duration_ms: 41_000,
  review_fingerprint: 'sha256:0123456789abcdef', ...overrides,
})

describe('ReviewResult contract', () => {
  it('refuses a finding path that is not repository-relative', () => {
    const refuse = (file: string) => { const checked = ReviewResultContract.validate(result({ findings: [finding({ file })] })); return checked.ok ? [] : checked.errors.map(error => error.path) }
    for (const file of ['', '.', './src/app/x.ts', '../outside.ts', 'src/../../outside.ts', '/etc/passwd', 'C:/x.ts', 'c:\\x.ts', '\\\\server\\share\\x.ts',
      'src\\app\\x.ts', 'src//x.ts', 'src/app/', 'src/app/x.ts/']) {
      expect(refuse(file), JSON.stringify(file)).toContain('findings.0.file')
    }
    for (const file of ['src/app/x.ts', '.github/workflows/ci.yml', 'a/b c/d.ts']) expect(refuse(file), file).toEqual([])
  })

  it('refuses contradicting outcome and finding states', () => {
    const refuse = (value: unknown) => { const checked = ReviewResultContract.validate(value); return checked.ok ? [] : checked.errors.map(error => error.path) }
    expect(refuse(result({ status: 'ok' }))).toContain('status')
    expect(refuse(result({ status: 'findings', findings: [] }))).toContain('findings')
    expect(refuse(result({ status: 'parse_failed', findings: [], parseFailed: true, parse_failed: undefined }))).toEqual([])
    expect(refuse(result({ status: 'parse_failed', findings: [], parseFailed: false }))).toContain('parseFailed')
    expect(refuse(result({ status: 'parse_failed', findings: [], parse_failed: false }))).toContain('parseFailed')
    expect(refuse(result({ status: 'parse_failed', findings: [], parseFailed: false, parse_failed: false }))).toContain('parseFailed')
    expect(refuse(result({ status: 'parse_failed', findings: [], parseFailed: true, parse_failed: true }))).toEqual([])
    expect(refuse(result({ status: 'parse_failed', findings: [], parseFailed: undefined, parse_failed: undefined }))).toEqual([])
    expect(refuse(result({ status: 'parse_failed', findings: [], parseFailed: true, parse_failed: false }))).toContain('parseFailed')
    expect(refuse(result({ status: 'timeout', findings: [], parseFailed: true, parse_failed: undefined }))).toContain('status')
    expect(refuse(result({ status: 'ok', findings: [finding()], parse_failed: true }))).toEqual(expect.arrayContaining(['status', 'findings']))
    expect(refuse(result({ status: 'parse_failed', findings: [finding()], parse_failed: true }))).toContain('findings')
  })

  it('refuses conflicting alias fields instead of preferring one', () => {
    const refuse = (value: unknown) => { const checked = ReviewResultContract.validate(value); return checked.ok ? [] : checked.errors.map(error => error.path) }
    expect(refuse(result({ findings: [finding({ impactScore: 3, impact_score: 6 })] }))).toEqual(expect.arrayContaining(['findings.0.impactScore']))
    expect(refuse(result({ findings: [finding({ evidenceKind: 'static', evidence_kind: 'repro' })] }))).toEqual(expect.arrayContaining(['findings.0.evidenceKind']))
    expect(refuse(result({ findings: [finding({ reproCommand: 'a', repro_command: 'b' })] }))).toEqual(expect.arrayContaining(['findings.0.reproCommand']))
    expect(refuse(result({ findings: [finding({ evidenceRef: 'a', evidence_ref: 'b' })] }))).toEqual(expect.arrayContaining(['findings.0.evidenceRef']))
    expect(refuse(result({ findings: [finding({ problem: undefined })] }))).toEqual([])
    expect(parseReviewResult(result({ findings: [finding({ problem: undefined })] })).findings[0]?.problem).toBe('Null dereference on an empty list')
    expect(refuse(result({ findings: [finding({ title: undefined, problem: undefined })] }))).toEqual(['findings.0.problem'])
    expect(refuse(result({ usage: { prompt_tokens: 1, promptTokens: 2, completion_tokens: 3, total_tokens: 4 } }))).toContain('usage.promptTokens')
    expect(refuse(result({ usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 99 } }))).toContain('usage.totalTokens')
    expect(refuse(result({ checkedAspects: ['diff'], checked_aspects: ['tests'] }))).toEqual(expect.arrayContaining(['checkedAspects']))
    expect(refuse(result({ notChecked: ['runtime'], not_checked: ['tests'] }))).toEqual(expect.arrayContaining(['notChecked']))
    expect(refuse(result({ durationMs: 1, duration_ms: 2 }))).toEqual(expect.arrayContaining(['durationMs']))
    expect(refuse(result({ reviewFingerprint: 'a', review_fingerprint: 'b' }))).toEqual(expect.arrayContaining(['reviewFingerprint']))
    expect(refuse(result({ skepticStatus: 'ok', skeptic_status: 'failed' }))).toEqual(expect.arrayContaining(['skepticStatus']))
    expect(refuse(result({ checkedAspects: ['diff'], checked_aspects: ['diff'], durationMs: 3, duration_ms: 3 }))).toEqual([])
    expect(refuse(result({ findings: [finding({ impactScore: 3, impact_score: 3 })] }))).toEqual([])
  })
  it('normalizes a finding from the engine snake_case report', () => {
    const parsed = parseReviewResult(result())
    expect(parsed.status).toBe('findings')
    expect(parsed.parseFailed).toBe(false)
    expect(parsed.skepticStatus).toBe('ok')
    expect(parsed.checkedAspects).toEqual(['diff', 'graph', 'tests'])
    expect(parsed.findings[0]).toMatchObject({ file: 'src/app/x.ts', line: 42, severity: 'major', impactScore: 6, verdict: 'confirmed' })
    expect(parsed.usage).toEqual({ promptTokens: 1_200, completionTokens: 300, totalTokens: 1_500 })
    expect(parsed.durationMs).toBe(41_000)
    expect(parsed.reviewFingerprint).toBe('sha256:0123456789abcdef')
  })

  it('supports every outcome', () => {
    for (const status of ['ok', 'findings', 'parse_failed', 'provider_error', 'timeout', 'cancelled', 'graph_missing'] as const) {
      const found = status === 'findings' ? [finding()] : []
      const parsed = parseReviewResult(result({ status, findings: found, ...status === 'parse_failed' ? { parseFailed: true, parse_failed: undefined } : {} }))
      expect(parsed.status).toBe(status)
    }
    // The base fixture sets parse_failed: false, so the derived default is checked on a result without it.
    const { parse_failed: _omitted, ...derived } = result({ status: 'parse_failed', findings: [] })
    expect(parseReviewResult(derived).parseFailed).toBe(true)
    expect(parseReviewResult(result({ status: 'timeout', findings: [] })).parseFailed).toBe(false)
    expect(() => parseReviewResult(result({ status: 'bogus' }))).toThrow(ReviewContractError)
  })

  it('carries execution evidence ready for the codegraph-brain contract', () => {
    const parsed = parseReviewResult(result({ findings: [finding({ evidence_kind: 'repro', repro_command: 'pnpm exec vitest run tests/review-contracts.spec.ts', evidence_ref: 'artifact://review/42' })] }))
    expect(parsed.findings[0]).toMatchObject({ evidenceKind: 'repro', reproCommand: 'pnpm exec vitest run tests/review-contracts.spec.ts', evidenceRef: 'artifact://review/42' })
    const omitted = parseReviewResult(result())
    expect(omitted.findings[0]?.evidenceKind).toBeNull()
    expect(omitted.findings[0]?.reproCommand).toBeNull()
    expect(omitted.findings[0]?.evidenceRef).toBeNull()
  })

  it('accepts the camelCase form too', () => {
    const parsed = parseReviewResult({
      findings: [{ ...finding({ impactScore: 4, evidenceKind: 'static' }), impact_score: undefined, evidence_kind: undefined }], status: 'findings', parseFailed: false, skepticStatus: 'partial',
      checkedAspects: ['diff'], notChecked: [], model: { finder: 'm', skeptic: null }, usage: { promptTokens: 1, completionTokens: 2 }, durationMs: 5,
      reviewFingerprint: 'fp', reasoningEffort: 'high',
    })
    expect(parsed.skepticStatus).toBe('partial')
    expect(parsed.usage).toEqual({ promptTokens: 1, completionTokens: 2, totalTokens: 3 })
    expect(parsed.findings[0]).toMatchObject({ impactScore: 4, evidenceKind: 'static' })
  })

  it('refuses a result that breaks the contract', () => {
    const refuse = (value: unknown) => { const checked = ReviewResultContract.validate(value); return checked.ok ? [] : checked.errors.map(error => error.path) }
    expect(refuse(result({ findings: [finding({ confidence: 101 })] }))).toEqual(['findings.0.confidence'])
    expect(refuse(result({ findings: [finding({ line: 1.5 })] }))).toEqual(['findings.0.line'])
    expect(refuse(result({ findings: [{ ...finding(), extra: true }] }))).toEqual(['findings.0.extra'])
    expect(refuse(result({ status: 'findings', reviewer: 'someone' }))).toEqual(['reviewer'])
    expect(refuse(result({ skeptic_status: 'maybe' }))).toEqual(['skeptic_status'])
    expect(() => parseReviewResult(result({ findings: [finding({ severity: 'fatal' })] }))).toThrow(ReviewContractError)
  })

  it('serializes equal findings equally whatever their order', () => {
    const first = parseReviewResult(result({ findings: [finding(), finding({ file: 'src/app/y.ts', line: 7, title: 'Another', problem: undefined })] }))
    const reversed = parseReviewResult(result({ findings: [finding({ file: 'src/app/y.ts', line: 7, title: 'Another', problem: undefined }), finding()] }))
    expect(reviewResultText(first)).toBe(reviewResultText(reversed))
    expect(JSON.parse(reviewResultText(reversed)).findings.map((item: { file: string }) => item.file)).toEqual(['src/app/x.ts', 'src/app/y.ts'])
  })

  it('serializes to canonical JSON: sorted lists, fixed key order, stable across equal results', () => {
    const parsed = parseReviewResult(result())
    const reordered = parseReviewResult(result({ checked_aspects: ['graph', 'tests', 'diff'] }))
    expect(reviewResultText(parsed)).toBe(reviewResultText(reordered))
    const text = reviewResultText(parsed)
    expect(Object.keys(JSON.parse(text))).toEqual(['findings', 'summary', 'status', 'parseFailed', 'skepticStatus', 'checkedAspects', 'notChecked',
      'model', 'usage', 'durationMs', 'reviewFingerprint'])
    expect(JSON.parse(text).checkedAspects).toEqual(['diff', 'graph', 'tests'])
    const checked = ReviewResultContract.validate(result())
    expect(checked.ok && reviewResultText(checked.value)).toBe(reviewResultText(parsed))
  })
})

/** A Guardian finding in the shape `codegraph-brain` emits (`guardian/findings.py`). */
const guardianFinding = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  file: 'src/cgis/guardian/findings.py', line: 88, severity: 'critical', category: 'security',
  title: 'The sanitizer trusts a caller-supplied path', problem: 'A path from the diff reaches an open() call.',
  evidence: 'open(spec.root / entry)', fix: 'Resolve the path and refuse anything outside the root.', confidence: 91,
  anchor: 'open(spec.root / entry)', verdict: 'uncertain', impact_score: 8, ...overrides,
})
/** A Guardian result in the shape `codegraph-brain` emits. */
const guardianResult = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  // The engine's own result: findings, the skeptic counters and the fingerprint, and no model or usage metadata.
  findings: [guardianFinding()], summary: 'One security problem.', parse_failed: false, skeptic_status: 'ok',
  skeptic_judged: 1, skeptic_total: 1, checked_aspects: ['graph', 'diff'], not_checked: ['runtime'],
  duration_ms: 12_000, review_fingerprint: 'sha256:abc', engine: 'guardian', reasoning_effort: 'high', ...overrides,
})
/** What the adapter records beside the engine's result. */
const guardianMetadata = { model: { finder: 'deepseek-v4.1', skeptic: 'deepseek-v4.1' },
  usage: { prompt_tokens: 900, completion_tokens: 100, total_tokens: 1_000 } }

describe('Guardian adapter boundary', () => {
  it('accepts the result the engine actually emits', () => {
    // No model, no usage, and the skeptic counters: the raw result parses.
    expect(GuardianResultSchema.safeParse(guardianResult()).success).toBe(true)
    expect(readGuardianResult(guardianResult()).errors).toEqual([])
    const parsed = parseGuardianResult(guardianResult(), guardianMetadata)
    expect(parsed.model).toEqual({ finder: 'deepseek-v4.1', skeptic: 'deepseek-v4.1' })
    expect(parsed.usage).toEqual({ promptTokens: 900, completionTokens: 100, totalTokens: 1_000 })
  })

  it('maps the Guardian vocabulary onto the contract', () => {
    const parsed = parseGuardianResult(guardianResult(), guardianMetadata)
    expect(parsed.status).toBe('findings')
    expect(parsed.parseFailed).toBe(false)
    expect(parsed.findings[0]).toMatchObject({ severity: 'blocker', verdict: 'unclear', line: 88, impactScore: 8, confidence: 91 })
    expect(parsed.findings[0]?.problem).toBe('A path from the diff reaches an open() call.')
    expect(parsed.skepticStatus).toBe('ok')
    expect(parsed.checkedAspects).toEqual(['diff', 'graph'])
    expect(parsed.reasoningEffort).toBe('high')
    expect(parsed.model.finder).toBe('deepseek-v4.1')
  })

  it('maps every Guardian severity and verdict', () => {
    expect(parseGuardianResult(guardianResult({ findings: [guardianFinding({ severity: 'major', verdict: 'confirmed' })] })).findings[0])
      .toMatchObject({ severity: 'major', verdict: 'confirmed' })
    expect(parseGuardianResult(guardianResult({ findings: [guardianFinding({ severity: 'minor', verdict: 'refuted' })] })).findings[0])
      .toMatchObject({ severity: 'minor', verdict: 'refuted' })
    expect(parseGuardianResult(guardianResult({ findings: [guardianFinding({ severity: 'critical', verdict: 'uncertain' })] })).findings[0])
      .toMatchObject({ severity: 'blocker', verdict: 'unclear' })
  })

  it('keeps a file-level finding, which has no line', () => {
    const parsed = parseGuardianResult(guardianResult({ findings: [guardianFinding({ line: null }), guardianFinding({ line: undefined })] }))
    expect(parsed.findings.map(item => item.line)).toEqual([null, null])
    expect(() => parseGuardianResult(guardianResult())).not.toThrow()
  })

  it('keeps findings salvaged from a truncated response', () => {
    const salvaged = parseGuardianResult(guardianResult({ parse_failed: true, skeptic_judged: 0, skeptic_total: 1 }))
    expect(salvaged.parseFailed).toBe(true)
    expect(salvaged.status).toBe('findings')
    expect(salvaged.findings).toHaveLength(1)
    expect(salvaged.summary).toMatch(/salvaged/)
    expect(salvaged.salvaged).toBe(true)
    // A parse failure that salvaged nothing is still its own outcome.
    const empty = parseGuardianResult(guardianResult({ findings: [], parse_failed: true, skeptic_judged: 0, skeptic_total: 0 }))
    expect(empty).toMatchObject({ status: 'parse_failed', parseFailed: true })
    expect(empty.findings).toEqual([])
    expect(parseGuardianResult(guardianResult({ findings: [], parse_failed: true }))).toMatchObject({ status: 'parse_failed', parseFailed: true })
    expect(parseGuardianResult(guardianResult({ findings: [] }))).toMatchObject({ status: 'ok', parseFailed: false })
  })

  it('fills what Guardian leaves out and refuses what it gets wrong', () => {
    const bare = parseGuardianResult(guardianResult({ findings: [{ file: 'a/b.ts', severity: 'major', line: 3 }] }))
    expect(bare.findings[0]).toMatchObject({ category: 'general', confidence: 0, problem: 'Guardian reported no problem text' })
    expect(bare.usage).toBeUndefined()
    const refuse = (value: unknown): string[] => { try { parseGuardianResult(value); return [] } catch (error) { return error instanceof ReviewContractError ? error.errors.map(field => field.path) : ['unexpected'] } }
    expect(refuse(guardianResult({ findings: [guardianFinding({ severity: 'fatal' })] }))).toContain('findings.0.severity')
    expect(refuse(guardianResult({ findings: [guardianFinding({ verdict: 'maybe' })] }))).toContain('findings.0.verdict')
    // The engine's result is read loosely, so a field this contract does not name is ignored, not refused.
    expect(readGuardianResult(guardianResult({ skeptic_note: 'kept by the engine' })).errors).toEqual([])
    expect(refuse(guardianResult({ findings: [{ file: 'a/b.ts', severity: 'major', line: 'three' }] }))).toContain('findings.0.line')
    // A line the contract cannot carry is refused at the boundary, not admitted and repaired.
    for (const line of [0, -3, 1.5]) expect(refuse(guardianResult({ findings: [guardianFinding({ line })] })), String(line)).toContain('findings.0.line')
    // The adapter's salvaged mark must agree with the engine's parse failure.
    expect(() => parseGuardianResult(guardianResult(), { salvaged: true })).toThrow(/salvaged/)
  })

  it('does not accept raw Guardian JSON as a contract result', () => {
    // The boundary is explicit: the engine's words are not the contract's.
    expect(ReviewResultContract.validate(guardianResult()).ok).toBe(false)
    expect(() => parseReviewResult(guardianResult())).toThrow(ReviewContractError)
    // `critical` and `uncertain` are refused by name, not silently rewritten.
    expect(ReviewResultContract.validate(guardianResult({ findings: [guardianFinding()] })).ok).toBe(false)
    expect(ReviewResultContract.validate(guardianResult({ findings: [guardianFinding({ severity: 'major', verdict: 'confirmed' })] })).ok).toBe(false)
  })
})
