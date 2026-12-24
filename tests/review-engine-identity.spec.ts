/**
 * The engine identity contract of #188: a closed backend union, an optional version that keeps unversioned keys
 * byte-identical, a persisted identity, and an engine-scoped read path.
 */
import { describe, expect, it } from 'vitest'
import {
  REVIEW_ENGINES, parseReviewJob, reviewEngineFingerprint, reviewJobCanonical, reviewJobId, reviewJobKey, reviewJobText,
  type ReviewEngineName, type ReviewJob,
} from '../src/review/contracts.ts'
import {
  ReviewReadConflict, ReviewRecordSchema, reviewDigest, resultOf, reviewKeyText, reviewsOf, reviewsOfEngine, writeReview, type ReviewKeyFamily, type ReviewRecord,
} from '../src/review/records.ts'
import { ReviewService, type ReviewEngineConfig, type ReviewServiceHost } from '../src/review/service.ts'

const BASE = '9f5d2c8b1a0e4f6d8c2b0a9e7f513d4c6b8a2e10'
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012a3b4c5'
const REPOSITORY = 'acme/widgets'
const PR = 42

const job = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  repository: REPOSITORY, prNumber: PR, baseRef: BASE, headSha: HEAD,
  graph: { mode: 'build', sourceRoot: 'review-head' },
  engine: { name: 'guardian', finderModel: 'deepseek-v4.1', skepticModel: 'deepseek-v4.1', reasoningEffort: 'high' },
  budget: { timeoutMs: 900_000, maxTokens: 200_000 },
  ...overrides,
})

/** A store whose records live in one map, so a record can be read back exactly as it was written. */
function memoryStore() {
  const values = new Map<string, unknown>()
  const order: string[] = []
  const family = Object.assign((key: string) => `review:${key}`, { prefix: 'review:' }) as ReviewKeyFamily
  return {
    values, family,
    get(key: string) { return values.get(key) },
    set(key: string, value: unknown) { if (!values.has(key)) order.push(key); values.set(key, value) },
    keys(prefix: string | { prefix: string }) { const head = typeof prefix === 'string' ? prefix : prefix.prefix; return order.filter(name => name.startsWith(head)) },
  }
}

function hostOf(store: ReturnType<typeof memoryStore>, engine: ReviewEngineConfig | undefined): ReviewServiceHost {
  return {
    store, records: store.family,
    ledgers: (() => { throw new Error('unused ledger') }) as never,
    commands: () => ({}) as never,
    agentLogin: () => 'agent-bot',
    engine: () => engine,
    checkout: () => undefined,
    checkoutRoot: () => '',
    run: async () => { throw new Error('unused engine') },
    now: () => '2026-12-24T00:00:00.000Z',
  }
}

/** A valid record for one engine/version line, sealed with the digest a re-read checks. */
function recordFor(options: { engine: ReviewEngineName; version?: string; engineName?: string; headSha?: string; baseSequence?: number }): ReviewRecord {
  const headSha = options.headSha ?? HEAD
  const engine = { name: options.engine, ...options.version === undefined ? {} : { version: options.version } }
  const fingerprint = reviewEngineFingerprint(engine)
  const built = ReviewRecordSchema.parse({
    jobId: reviewJobId({ repository: REPOSITORY, prNumber: PR, headSha, engineFingerprint: fingerprint }),
    key: reviewKeyText({ repository: REPOSITORY, prNumber: PR, baseSha: BASE, headSha, engineFingerprint: fingerprint }),
    repository: REPOSITORY, prNumber: PR, baseRef: BASE, baseSequence: options.baseSequence ?? 1, headSha, engineFingerprint: fingerprint,
    engine: options.engine, ...options.version === undefined ? {} : { engineVersion: options.version },
    engineName: options.engineName ?? options.engine, model: { finder: null, skeptic: null }, status: 'ok', parseFailed: false,
    findings: [], checkedAspects: [], notChecked: [], skepticStatus: 'off', ...options.version === undefined ? {} : { reasoningEffort: 'high' },
    findingsDigest: '0'.repeat(64), previousHeadSha: null, previousBaseSha: null, delta: null,
    requestedBy: { sessionId: 'orchestrator-1' }, authorship: { authorLogin: 'agent-bot' }, limitations: [], publishable: true,
    createdAt: '2026-12-24T00:00:00.000Z',
  })
  return { ...built, findingsDigest: reviewDigest(resultOf(built)) }
}

describe('engine identity contract', () => {
  it('admits the closed backend union and an optional version', () => {
    expect(REVIEW_ENGINES).toEqual(['guardian', 'pr-agent'])
    const parsed = parseReviewJob(job({ engine: { name: 'pr-agent', version: '0.51.0', finderModel: 'deepseek-v4.1', skepticModel: 'deepseek-v4.1', reasoningEffort: 'high' } }))
    expect(parsed.engine).toMatchObject({ name: 'pr-agent', version: '0.51.0' })
    expect(() => parseReviewJob(job({ engine: { name: 'claude-review' } }))).toThrow(/engine\.name/)
    expect(() => parseReviewJob(job({ engine: { name: 'guardian', version: 'not a version' } }))).toThrow(/engine\.version/)
  })

  it('keeps the unversioned fingerprint literal and moves it only for a version', () => {
    const unversioned = { name: 'guardian', finderModel: 'deepseek-v4.1', skepticModel: 'deepseek-v4.1', reasoningEffort: 'high' } as const
    expect(reviewEngineFingerprint(unversioned)).toBe('0594e4ed2907c956')
    const versioned = { ...unversioned, version: '1.4' }
    expect(reviewEngineFingerprint(versioned)).not.toBe(reviewEngineFingerprint(unversioned))
    expect(reviewEngineFingerprint({ ...unversioned, version: '1.5' })).not.toBe(reviewEngineFingerprint(versioned))
  })

  it('round-trips a version through the canonical job and its derived id', () => {
    const parsed = parseReviewJob(job({ engine: { name: 'guardian', version: '1.4', finderModel: 'deepseek-v4.1', skepticModel: 'deepseek-v4.1', reasoningEffort: 'high' } }))
    const canonical = reviewJobCanonical(parsed)
    expect(canonical.engine.version).toBe('1.4')
    const reparsed = parseReviewJob(JSON.parse(reviewJobText(parsed)))
    expect(reparsed.engine.version).toBe('1.4')
    expect(reparsed.jobId).toBe(parsed.jobId)
    expect(reviewJobKey(reparsed)).toEqual(reviewJobKey(parsed))
    const unversioned = parseReviewJob(job())
    expect(unversioned.jobId).not.toBe(parsed.jobId)
  })
})

describe('persisted engine identity', () => {
  it('round-trips old and new records and keeps engineVersion out of the digest', () => {
    const old = recordFor({ engine: 'guardian' })
    const versioned = recordFor({ engine: 'pr-agent', version: '0.51.0', engineName: 'pr-agent@0.51.0' })
    expect(ReviewRecordSchema.parse(JSON.parse(JSON.stringify(old))).engineVersion).toBeUndefined()
    expect(ReviewRecordSchema.parse(JSON.parse(JSON.stringify(versioned)))).toMatchObject({ engine: 'pr-agent', engineVersion: '0.51.0', engineName: 'pr-agent@0.51.0' })
    expect(reviewDigest(resultOf({ ...old, engineVersion: '9.9' }))).toBe(old.findingsDigest)
    expect(reviewDigest(resultOf(versioned))).toBe(versioned.findingsDigest)
    expect(ReviewRecordSchema.safeParse({ ...versioned, engine: 'claude-review' }).success).toBe(false)
  })

  it('filters by engine family and by exact fingerprint', () => {
    const store = memoryStore()
    const guardianV1 = recordFor({ engine: 'guardian' })
    const guardianV2 = recordFor({ engine: 'guardian', version: '2.0', engineName: 'guardian@2.0' })
    const prAgent = recordFor({ engine: 'pr-agent', version: '0.51.0', engineName: 'pr-agent@0.51.0' })
    for (const record of [guardianV1, guardianV2, prAgent]) expect(writeReview(store, store.family, record).state).toBe('written')
    expect(reviewsOfEngine(store, store.family, REPOSITORY, PR, 'guardian').map(record => record.key).sort()).toEqual([guardianV1.key, guardianV2.key].sort())
    expect(reviewsOfEngine(store, store.family, REPOSITORY, PR, 'pr-agent')).toEqual([prAgent])
    expect(reviewsOf(store, store.family, REPOSITORY, PR, prAgent.engineFingerprint)).toEqual([prAgent])
  })
})

describe('unreadable records on a read path', () => {
  it('fails a family read instead of reporting the line as empty', () => {
    const store = memoryStore()
    const record = recordFor({ engine: 'pr-agent', version: '0.51.0', engineName: 'pr-agent@0.51.0' })
    expect(writeReview(store, store.family, record).state).toBe('written')
    // A value written by a later schema: valid JSON, but not a record this version can read.
    const key = `${REPOSITORY.toLowerCase()}#${PR}@${BASE}..${HEAD}:${record.engineFingerprint}`
    store.set(store.family(key), { engine: 'pr-agent', format: 'later' })
    expect(() => reviewsOfEngine(store, store.family, REPOSITORY, PR, 'pr-agent')).toThrow(ReviewReadConflict)
    expect(() => reviewsOf(store, store.family, REPOSITORY, PR, record.engineFingerprint)).toThrow(ReviewReadConflict)
    const service = new ReviewService(hostOf(store, { name: 'pr-agent', version: '0.51.0' }))
    expect(() => service.storedOf(REPOSITORY, PR, HEAD, { name: 'pr-agent' })).toThrow(ReviewReadConflict)
    try { reviewsOfEngine(store, store.family, REPOSITORY, PR, 'pr-agent') } catch (error) {
      expect(error).toMatchObject({ name: 'ReviewReadConflict', keys: [key] })
    }
  })
})

describe('engine-scoped read path', () => {
  it('reads the configured line by default and another engine by name', () => {
    const store = memoryStore()
    const guardian = recordFor({ engine: 'guardian' })
    const prAgent = recordFor({ engine: 'pr-agent', version: '0.51.0', engineName: 'pr-agent@0.51.0' })
    for (const record of [guardian, prAgent]) expect(writeReview(store, store.family, record).state).toBe('written')
    const service = new ReviewService(hostOf(store, { name: 'pr-agent', version: '0.51.0' }))
    const configured = service.storedOf(REPOSITORY, PR, HEAD, { name: 'pr-agent' })
    expect(configured.map(answer => answer.review.engine)).toEqual(['pr-agent'])
    expect(configured[0]!.view.engine).toEqual({ name: 'pr-agent', version: '0.51.0' })
    const other = service.storedOf(REPOSITORY, PR, HEAD, { name: 'guardian' })
    expect(other.map(answer => answer.review.engine)).toEqual(['guardian'])
    expect(other[0]!.view.engine).toEqual({ name: 'guardian', version: null })
    // Both records are current on their own line; neither makes the other stale.
    expect(configured[0]!.current).toBe(true)
    expect(other[0]!.current).toBe(true)
    expect(service.storedOf(REPOSITORY, PR, HEAD, { name: 'pr-agent', version: '9.9' })).toEqual([])
  })

  it('keeps an unversioned configured engine on its exact unversioned line', () => {
    const store = memoryStore()
    const unversioned = recordFor({ engine: 'guardian' })
    const versioned = recordFor({ engine: 'guardian', version: '2.0', engineName: 'guardian@2.0' })
    for (const record of [unversioned, versioned]) expect(writeReview(store, store.family, record).state).toBe('written')
    const service = new ReviewService(hostOf(store, { name: 'guardian' }))
    // The configured engine has no version: its own read is the unversioned fingerprint, not a family read that would
    // silently mix a later version's record into the configured line.
    expect(service.storedOf(REPOSITORY, PR, HEAD, { name: 'guardian' }).map(answer => answer.review.engineVersion ?? null)).toEqual([null])
    expect(reviewsOfEngine(store, store.family, REPOSITORY, PR, 'guardian')).toHaveLength(2)
  })

  it('keeps two versions of one backend on separate lines', () => {
    const store = memoryStore()
    const v1 = recordFor({ engine: 'guardian', version: '1.0', engineName: 'guardian@1.0' })
    const v2 = recordFor({ engine: 'guardian', version: '2.0', engineName: 'guardian@2.0' })
    for (const record of [v1, v2]) expect(writeReview(store, store.family, record).state).toBe('written')
    const service = new ReviewService(hostOf(store, { name: 'guardian', version: '2.0' }))
    expect(service.storedOf(REPOSITORY, PR, HEAD, { name: 'guardian', version: '1.0' }).map(answer => answer.review.engineVersion)).toEqual(['1.0'])
    expect(service.storedOf(REPOSITORY, PR, HEAD, { name: 'guardian', version: '2.0' }).map(answer => answer.review.engineVersion)).toEqual(['2.0'])
    expect(service.storedOf(REPOSITORY, PR, HEAD, { name: 'guardian' }).map(answer => answer.review.engineVersion)).toEqual(['2.0'])
    expect(reviewsOfEngine(store, store.family, REPOSITORY, PR, 'guardian').map(record => record.engineVersion).sort()).toEqual(['1.0', '2.0'])
    expect(service.stored(REPOSITORY, PR, BASE, HEAD, { name: 'guardian', version: '1.0' })?.review.engineVersion).toBe('1.0')
    expect(service.stored(REPOSITORY, PR, BASE, HEAD, { name: 'guardian', version: '2.0' })?.review.engineVersion).toBe('2.0')
  })
})

describe('engine identity in the job helpers', () => {
  it('keeps the engine version in the canonical job type', () => {
    const parsed: ReviewJob = parseReviewJob(job({ engine: { name: 'pr-agent', version: '0.51.0' } }))
    expect(parsed.engine.version).toBe('0.51.0')
    expect(reviewJobCanonical(parsed).engine.version).toBe('0.51.0')
  })
})
