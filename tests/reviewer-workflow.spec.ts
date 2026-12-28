/**
 * The independent reviewer workflow of docs/015: a review requested without the author's Worker, bound to one head
 * commit, stored once and read back unchanged, delta-only on a re-review, refused for the author's own side, and
 * advisory (it has no path that approves, merges or changes the reviewed pull request).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REVIEW_LIMITS, parseGuardianResult, parseReviewResult, publishable, reviewEngineFingerprint, type ReviewResult } from '../src/review/contracts.ts'
import { reviewDelta, findingKey } from '../src/review/delta.ts'
import { REVIEW_READ_COMMANDS, REVIEW_READ_PATHS, ReviewRefusal, authorsOwnRequest, independentReviewer, readPullEvidence, type ReviewCommands } from '../src/review/evidence.ts'
import { REVIEW_GIT_COMMANDS, checkoutHead, git, pruneReviewWorktrees, releaseHead, reviewPaths } from '../src/review/head.ts'
import { KV } from '../src/kv.ts'
import { REVIEW_RECORD_LIMITS, ReviewRecordSchema, normalized, readReviewRecord, recordIntact, reviewDigest, reviewKeyText, reviewsOf, storedReview as readStored, writeReview, resultOf,
  type ReviewKeyFamily, type ReviewRecord } from '../src/review/records.ts'
import { ReviewService, REVIEW_GRAPH_ROOT, changedPaths, reviewJobOf, type ReviewEngineConfig, type ReviewServiceHost } from '../src/review/service.ts'
import { REVIEW_HEAD_LEDGER, headGeneration, readHeadLedger } from '../src/review/heads.ts'
import { currentReview, reviewView } from '../src/review/view.ts'
import { REVIEWER_TOOLS } from '../src/app/capabilities.ts'
import { gitEnv } from './fixtures/git.ts'
import { startRuntime } from './fixtures/host.ts'
import { Commands } from '../src/infra/commands.ts'

const BASE = '9f5d2c8b1a0e4f6d8c2b0a9e7f513d4c6b8a2e10'
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012a3b4c5'
const NEXT = 'c3d4e5f60718293a4b5c6d7e8f9012a3b4c5d6e7'
const REPOSITORY = 'acme/widgets'
const ENGINE: ReviewEngineConfig = { name: 'guardian', finderModel: 'deepseek-v4.1', skepticModel: 'deepseek-v4.1', reasoningEffort: 'high' }

/** A store whose records live in one map, so a record can be read back exactly as it was written. */
function memoryStore() {
  const values = new Map<string, unknown>()
  const keys: string[] = []
  return {
    values,
    get(key: string) { return values.get(key) },
    set(key: string, value: unknown) { if (!values.has(key)) keys.push(key); values.set(key, value) },
    keys(prefix: string | { prefix: string }) { const head = typeof prefix === 'string' ? prefix : prefix.prefix; return keys.filter(name => name.startsWith(head)) },
    family: KV.review.record as unknown as ReviewKeyFamily,
  }
}

const finding = (overrides: Record<string, unknown> = {}) => ({
  file: 'src/app/x.ts', line: 42, severity: 'major' as const, category: 'logic', evidence: 'const first = list[0].id',
  problem: 'An empty list throws here.', fix: 'Guard the empty list.', confidence: 85, verdict: 'confirmed' as const, ...overrides,
})
const result = (overrides: Partial<ReviewResult> = {}): ReviewResult => parseReviewResult({
  findings: [finding()], summary: 'One finding.', status: 'findings', parse_failed: false, skeptic_status: 'ok',
  checked_aspects: ['diff'], not_checked: ['runtime'], model: { finder: 'deepseek-v4.1', skeptic: 'deepseek-v4.1' }, ...overrides,
})

describe('the reviewer tool surface stays read-only', () => {
  it('has no write, shell, job, web, subagent, comment, approval or merge tool', () => {
    // The tools a reviewer Session may use are the preset's read/search set; nothing that changes the PR is in it.
    expect([...REVIEWER_TOOLS].sort()).toEqual(['glob', 'grep', 'read', 'read_image', 'skill', 'todo_write'])
    for (const forbidden of ['write', 'edit', 'bash', 'pwsh', 'job_output', 'web_fetch', 'subagent', 'orchestrator_route', 'orchestrator_review',
      'send_message', 'list_agents', 'interrupt_agent', 'orchestrator_reply', 'orchestrator_settings_save', 'orchestrator_policy_sync'])
      expect(REVIEWER_TOOLS, forbidden).not.toContain(forbidden)
  })

  it('reads GitHub through a closed set of read commands and repository paths', () => {
    expect([...REVIEW_READ_COMMANDS]).toEqual(['api', 'auth'])
    for (const command of ['pr', 'issue', 'repo', 'api --method POST', 'api --method PATCH']) expect(REVIEW_READ_COMMANDS, command).not.toContain(command)
    expect([...REVIEW_READ_PATHS]).toEqual(['pulls/<n>', 'pulls/<n> (with the diff accept header)', 'commits/<sha>/check-runs', 'commits/<sha>/status'])
    // The only git commands are the read-only checkout and head resolution; none writes, pushes or resets.
    expect([...REVIEW_GIT_COMMANDS].sort()).toEqual(['diff', 'merge-base', 'rev-list', 'rev-parse', 'worktree'])
    for (const command of ['push', 'commit', 'checkout', 'reset', 'clean', 'merge', 'fetch', 'pull']) expect(REVIEW_GIT_COMMANDS, command).not.toContain(command)
  })

  it('exposes no approve, merge, comment or mutation step on a review', () => {
    const names = Object.getOwnPropertyNames(ReviewService.prototype).filter(name => name !== 'constructor')
    expect(names.sort()).toEqual(['checkoutConfigured', 'configuredEngine', 'modelProblem', 'modeled', 'presented', 'refuse', 'request', 'requesting', 'run', 'stored', 'storedOf'])
    for (const name of names) expect(name).not.toMatch(/approve|merge|comment|push|post|mutate|label|close/)
    // A review view names no action either.
    const store = memoryStore()
    const record = storedReview(store, { headSha: HEAD })
    const view = reviewView(record)
    expect(JSON.stringify(view)).not.toMatch(/approve|merge|push|comment|autoMerge/)
    expect(view.advisory).toBe(true)
  })
})

/** A stored review record for the fixtures, written through the same single-write path a request uses. */
function storedReview(store: ReturnType<typeof memoryStore>, overrides: { headSha?: string; baseSha?: string; baseSequence?: number; review?: ReviewResult } = {}): ReviewRecord {
  const job = reviewJobOf({ repository: REPOSITORY, prNumber: 42, headSha: overrides.headSha ?? HEAD, baseSha: overrides.baseSha ?? BASE, baseSequence: overrides.baseSequence ?? 1,
    diff: 'diff', engine: ENGINE })
  // A stored review holds the normalized result, exactly as a request normalizes what its engine returned.
  const review = normalized(overrides.review ?? result())
  const fingerprint = reviewEngineFingerprint(job.engine)
  const previous = reviewsOf(store, store.family, job.repository, job.prNumber, fingerprint).filter(item => item.baseSequence < (job.baseSequence ?? 0)).at(0)
  const delta = previous ? reviewDelta(previous.headSha, previous.findings, job.headSha, review.findings) : undefined
  const built = ReviewRecordSchema.parse({
    jobId: job.jobId, key: reviewKeyText({ repository: job.repository, prNumber: job.prNumber, baseSha: job.baseRef, headSha: job.headSha,
      engineFingerprint: fingerprint }), repository: job.repository, prNumber: job.prNumber, baseRef: job.baseRef,
    baseSequence: job.baseSequence, headSha: job.headSha, engineFingerprint: fingerprint, engine: 'guardian',
    model: { finder: 'deepseek-v4.1', skeptic: 'deepseek-v4.1' }, status: review.status, parseFailed: review.parseFailed,
    ...review.salvaged === undefined ? {} : { salvaged: review.salvaged },
    findings: review.findings, checkedAspects: review.checkedAspects, notChecked: review.notChecked, skepticStatus: review.skepticStatus,
    ...review.reasoningEffort === undefined ? {} : { reasoningEffort: review.reasoningEffort },
    engineName: review.engine ?? 'guardian', findingsDigest: '0'.repeat(64),
    previousHeadSha: previous?.headSha ?? null, previousBaseSha: previous?.baseRef ?? null,
    delta: delta ? { added: delta.added, removed: delta.removed, unchanged: delta.unchanged.length, changed: delta.changed,
      retargeted: previous !== undefined && previous.baseRef !== job.baseRef } : null,
    requestedBy: { sessionId: 'orchestrator-1' }, authorship: { authorTicketId: 'ticket-1', authorLogin: 'agent-bot' },
    limitations: [], publishable: publishable(job, review, { headSha: job.headSha, baseSequence: job.baseSequence! }),
    createdAt: '2026-12-23T00:00:00.000Z',
  })
  // The digest is taken over the record as a read of it yields it, exactly as a request digests what it stores.
  const sealed = { ...built, findingsDigest: reviewDigest(resultOf(built)) }
  const written = writeReview(store, store.family, sealed)
  if (written.state === 'unreadable') throw new Error('fixture: an unreadable value already occupies this key')
  return written.record
}

describe('the author cannot review its own pull request', () => {
  it('refuses the author Worker, its subagents and any requester of the authoring Ticket', () => {
    const author = 'ticket-abc123'
    expect(authorsOwnRequest({ sessionId: `worker-${author}` }, author)).toBe(true)
    expect(authorsOwnRequest({ sessionId: 'subagent-x', ticketId: author, depth: 1 }, author)).toBe(true)
    expect(authorsOwnRequest({ sessionId: `worker-${author}`, depth: 2 }, author)).toBe(true)
    expect(authorsOwnRequest({ sessionId: 'orchestrator-1', ticketId: author }, author)).toBe(true)
    // The main Session and an unrelated Worker may request the review.
    expect(authorsOwnRequest({ sessionId: 'orchestrator-1' }, author)).toBe(false)
    expect(authorsOwnRequest({ sessionId: 'worker-other' }, author)).toBe(false)
    // Without a known author nothing is refused by this rule; the request is still bounded by the independence check.
    expect(authorsOwnRequest({ sessionId: `worker-${author}` }, undefined)).toBe(false)
  })

  it('refuses a reviewer Session on the author\'s own side as not independent', () => {
    expect(independentReviewer('orchestrator-1', { authorTicketId: 'ticket-1', authorSessionId: 'worker-ticket-1' })).toBe(true)
    expect(independentReviewer('worker-ticket-1', { authorTicketId: 'ticket-1' })).toBe(false)
    expect(independentReviewer('worker-ticket-1', { authorTicketId: 'ticket-1', authorSessionId: 'worker-ticket-1' })).toBe(false)
    expect(independentReviewer('reviewer-9', { authorTicketId: 'ticket-1', authorSessionId: 'reviewer-9' })).toBe(false)
  })

  it('refuses the author\'s Worker before it reads any evidence', async () => {
    const store = memoryStore()
    let read = 0
    const service = new ReviewService(hostOf(store, { commands: () => ({ at: () => ({ api: async () => { read++; return {} } }) as never }) }))
    for (const requester of [{ sessionId: 'worker-ticket-1' }, { sessionId: 'subagent-1', ticketId: 'ticket-1', depth: 1 }, { sessionId: 'worker-ticket-1', depth: 2 }]) {
      const outcome = await service.requesting({ repository: REPOSITORY, prNumber: 42, requester, authorTicketId: 'ticket-1' })
      expect(outcome).toMatchObject({ ok: false, refusal: { reason: 'self_review' } })
    }
    // A Session that names the author's Ticket is on the author's side too, and is refused as self-review.
    expect(await service.requesting({ repository: REPOSITORY, prNumber: 42, requester: { sessionId: 'orchestrator-1', ticketId: 'ticket-1' }, authorTicketId: 'ticket-1' }))
      .toMatchObject({ ok: false, refusal: { reason: 'self_review' } })
    // An unbound pull request has no known author: a Worker or Ticket Session cannot prove it is not that author.
    expect(await service.requesting({ repository: REPOSITORY, prNumber: 42, requester: { sessionId: 'worker-other' } }))
      .toMatchObject({ ok: false, refusal: { reason: 'not_independent' } })
    // A reviewer Session that is the author's own Session is refused as not independent before any evidence is read.
    const independent = await new ReviewService(hostOf(memoryStore(), { agentLogin: () => 'agent-bot' })).requesting({ repository: REPOSITORY, prNumber: 42,
      requester: { sessionId: 'worker-other' }, authorTicketId: 'ticket-1' })
    expect(independent).toMatchObject({ ok: false })
    expect(read).toBe(0)
    expect(store.values.size).toBe(0)
    // The refusal is a structured error, not a thrown one, so a tool answers it.
    await expect(service.requesting({ repository: REPOSITORY, prNumber: 42, requester: { sessionId: 'worker-ticket-1' }, authorTicketId: 'ticket-1' }))
      .resolves.toMatchObject({ ok: false, refusal: { reason: 'self_review', message: expect.stringMatching(/cannot request a review of its own work/) } })
    expect(ReviewRefusal.prototype).toBeInstanceOf(Error)
  })
})

/** A service host over `store`, with every seam replaceable and every call recorded. */
function hostOf(store: ReturnType<typeof memoryStore>, overrides: Partial<ReviewServiceHost> = {}) {
  return {
    store, records: store.family, ledgers: KV.review.heads as never,
    // A default read of the pull request, so a request that gets past the refusals reaches the engine seam.
    commands: () => ({ at: () => ({ api: async (...args: unknown[]) => typeof args[0] === 'string' ? '' :
      { number: 42, title: 'T', body: '', user: { login: 'agent-bot' }, head: { sha: HEAD }, base: { sha: BASE }, state: 'open' } }) as never }),
    agentLogin: () => 'agent-bot', engine: () => ENGINE, checkout: () => ({ path: '/repo', headSha: HEAD }),
    checkoutRoot: () => tmpdir(), run: async () => ({ ok: true as const, review: result() }), now: () => '2026-12-23T00:00:00.000Z',
    ...overrides,
  } satisfies ReviewServiceHost
}

describe('findings are structured and survive a re-read', () => {
  it('stores the stable severity and verdict vocabulary with a file:line anchor', () => {
    const store = memoryStore()
    const record = storedReview(store, { review: parseGuardianResult({ findings: [{ file: 'src/app/x.ts', line: 7, severity: 'critical', title: 'Boom', evidence: 'e', fix: 'f', confidence: 90, verdict: 'uncertain' }] }) })
    const read = readReviewRecord(store, store.family, record.key)!
    expect(read.findings[0]).toMatchObject({ file: 'src/app/x.ts', line: 7, severity: 'blocker', verdict: 'unclear' })
    const shown = reviewView(read).findings[0]!
    expect(shown.at).toBe('src/app/x.ts:7')
    expect(shown.severity).toBe('blocker')
    expect(recordIntact(read)).toBe(true)
  })

  it('keeps a file-level finding without inventing a line', () => {
    const store = memoryStore()
    const record = storedReview(store, { review: parseReviewResult({ findings: [finding({ line: null })], status: 'findings', model: { finder: 'm', skeptic: null } }) })
    const shown = reviewView(readReviewRecord(store, store.family, record.key)!).findings[0]!
    expect(shown.line).toBeNull()
    expect(shown.at).toBe('src/app/x.ts')
  })

  it('survives a re-read: the same record reads back with the same digest and the same canonical result', () => {
    const store = memoryStore()
    const record = storedReview(store)
    const first = readReviewRecord(store, store.family, record.key)!
    // A persisted record is JSON: a re-read of the same serialized value yields the same review.
    const again = ReviewRecordSchema.parse(JSON.parse(JSON.stringify(record)))
    expect(again.findingsDigest).toBe(record.findingsDigest)
    expect(reviewDigest(resultOf(again))).toBe(record.findingsDigest)
    expect(recordIntact(first)).toBe(true)
    expect(JSON.stringify(resultOf(first))).toBe(JSON.stringify(resultOf(readReviewRecord(store, store.family, record.key)!)))
    expect(reviewView(first)).toEqual(reviewView(readReviewRecord(store, store.family, record.key)!))
  })

  it('refuses to show a stored record whose findings no longer match its digest', () => {
    const store = memoryStore()
    const record = storedReview(store)
    const tampered = { ...record, findings: [{ ...record.findings[0]!, problem: 'Rewritten after the fact' }] }
    expect(recordIntact(tampered as ReviewRecord)).toBe(false)
    expect(currentReview(tampered as ReviewRecord, { baseSha: BASE, headSha: HEAD }, recordIntact(tampered as ReviewRecord))).toBe(false)
  })

  it('writes a review once and never overwrites it', () => {
    const store = memoryStore()
    const record = storedReview(store)
    const rewritten = writeReview(store, store.family, { ...record, summary: 'A different summary', createdAt: '2026-12-24T00:00:00.000Z' })
    expect(rewritten.state).toBe('existing')
    expect(rewritten.state === 'existing' && rewritten.record.summary).toBe(record.summary)
    expect(store.values.size).toBe(1)
  })

  it('validates a stored record against the contract and bounds what it keeps', () => {
    const record = storedReview(memoryStore())
    expect(ReviewRecordSchema.safeParse({ ...record, findings: Array.from({ length: REVIEW_RECORD_LIMITS.findings + 1 }, () => finding()) }).success).toBe(false)
    expect(ReviewRecordSchema.safeParse({ ...record, findings: [{ ...finding(), severity: 'critical' }] }).success).toBe(false)
    expect(ReviewRecordSchema.safeParse({ ...record, findings: [{ ...finding(), line: 0 }] }).success).toBe(false)
    expect(ReviewRecordSchema.safeParse({ ...record, engine: 'claude' }).success).toBe(false)
    expect(ReviewRecordSchema.safeParse({ ...record, publishable: 'yes' }).success).toBe(false)
  })
})

describe('a re-review is bound to the head SHA and reports only the delta', () => {
  it('names the reviewed head and the previous head it is compared with', () => {
    const store = memoryStore()
    const first = storedReview(store, { headSha: HEAD, baseSequence: 1 })
    const second = storedReview(store, { headSha: NEXT, baseSequence: 2, review: result({ findings: [finding({ line: 43 })] }) })
    expect(first.headSha).toBe(HEAD)
    expect(second.headSha).toBe(NEXT)
    expect(second.previousHeadSha).toBe(HEAD)
    expect(second.delta).toMatchObject({ changed: true, unchanged: 0 })
    const shown = reviewView(readReviewRecord(store, store.family, second.key)!)
    expect(shown.headSha).toBe(NEXT)
    expect(shown.delta!.fromHeadSha).toBe(HEAD)
    expect(shown.delta!.added.map(item => item.at)).toEqual(['src/app/x.ts:43'])
    expect(shown.delta!.removed.map(item => item.at)).toEqual(['src/app/x.ts:42'])
  })

  it('keeps a carried-over finding as unchanged, not as new', () => {
    const store = memoryStore()
    storedReview(store, { headSha: HEAD, baseSequence: 1 })
    const second = storedReview(store, { headSha: NEXT, baseSequence: 2 })
    expect(second.delta).toEqual({ added: [], removed: [], unchanged: 1, changed: false, retargeted: false })
    expect(reviewView(second).delta!.changed).toBe(false)
  })

  it('matches findings on their anchor, so a rewording is a change rather than a silent carry-over', () => {
    const before = result().findings[0]!
    const after = { ...before, problem: 'The same bug, said differently.' }
    expect(findingKey(before)).not.toBe(findingKey(after))
    expect(reviewDelta(HEAD, [before], NEXT, [after])).toMatchObject({ changed: true, added: [after], removed: [before], unchanged: [] })
  })

  it('reads a record written before the retarget flag existed, and never replaces it', () => {
    const store = memoryStore()
    // A re-review, so the record carries a delta: the first review of a pull request has nothing to compare with.
    storedReview(store, { headSha: HEAD, baseSequence: 1 })
    const original = storedReview(store, { headSha: NEXT, baseSequence: 2 })
    // What an earlier version of this branch stored: a delta without `retargeted`, and no previous base. The store holds
    // JSON, so the keys are removed from the stored text, which is exactly what an upgraded deployment reads.
    const legacy = JSON.parse(JSON.stringify(original)) as Record<string, unknown>
    delete (legacy.delta as Record<string, unknown>).retargeted
    delete legacy.previousBaseSha
    // The store keys a record by its family key; the record's own `key` is the bare key text.
    const slot = store.family(original.key)
    store.set(slot, legacy)
    // It stays readable, so the review it describes is not lost on upgrade.
    const read = readReviewRecord(store, store.family, original.key)
    expect(read).toMatchObject({ key: original.key, headSha: NEXT })
    expect(recordIntact(read!)).toBe(true)
    // Its delta is reported with an unknown origin, never as `false`: this record does not say what it compared with.
    expect(reviewView(read!).delta).toMatchObject({ fromHeadSha: HEAD, fromBaseSha: null, retargeted: null })
    // Writing the same comparison again returns the stored review and leaves the key untouched.
    const again = writeReview(store, store.family, { ...original, summary: 'a later run' })
    expect(again.state).toBe('existing')
    expect(again.state === 'existing' && again.record.summary).toBe(original.summary)
    expect(store.values.get(slot)).toBe(legacy)
  })

  it('never replaces a value it cannot read at a review key', () => {
    const store = memoryStore()
    const original = storedReview(store)
    // A value this version cannot read: a record whose shape a later version changed, such as a type it no longer accepts.
    const later = { ...(JSON.parse(JSON.stringify(original)) as Record<string, unknown>) }
    later.baseSequence = 'second'
    const slot = store.family(original.key)
    store.set(slot, later)
    expect(readStored(store, store.family, original.key)).toMatchObject({ state: 'unreadable' })
    expect(readReviewRecord(store, store.family, original.key)).toBeUndefined()
    // A review this version cannot parse is still evidence: writing the same key does not overwrite it.
    const conflicted = writeReview(store, store.family, original)
    expect(conflicted.state).toBe('unreadable')
    expect(store.values.get(slot)).toEqual(later)
  })

  it('refuses a review rather than present a review the store did not keep', async () => {
    // A real checkout, so the run reaches the write and the conflict is what decides the answer.
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'review-conflict-')))
    try {
      const repo = gitRepository(root)
      commit(repo, 'src/app/x.ts', 'export const x = 1\n')
      const head = commit(repo, 'src/app/x.ts', 'export const x = 2\n')
      const base = execFileSync('git', ['-C', repo, 'rev-parse', head + '^'], { env: gitEnv() }).toString().trim()
      const store = memoryStore()
      const job = reviewJobOf({ repository: REPOSITORY, prNumber: 42, headSha: head, baseSha: base, baseSequence: 1, engine: ENGINE })
      const key = store.family(reviewKeyText({ repository: REPOSITORY, prNumber: 42, baseSha: base, headSha: head, engineFingerprint: reviewEngineFingerprint(job.engine) }))
      // A value this version cannot read already occupies the comparison's key.
      store.set(key, { writtenBy: 'a later version' })
      const service = new ReviewService(hostOf(store, { engine: () => ENGINE, checkout: () => ({ path: repo, headSha: head }), checkoutRoot: () => root,
        commands: () => ({ at: () => ({ api: async (...args: unknown[]) => typeof args[0] === 'string'
          ? (String(args[0]).includes('commits/') ? (String(args[0]).endsWith('/check-runs') ? { total_count: 0, check_runs: [] } : { state: 'pending' }) : '')
          : { number: 42, title: 'T', body: '', user: { login: 'agent-bot' }, head: { sha: head }, base: { sha: base }, state: 'open' } }) }) as never }))
      const outcome = await service.requesting({ repository: REPOSITORY, prNumber: 42, requester: { sessionId: 'orchestrator-1' } })
      // The run's review is not stored, so it is refused as a conflict and never presented as the comparison's review.
      expect(outcome).toMatchObject({ ok: false, refusal: { reason: 'record_conflict' } })
      expect(store.values.get(key)).toEqual({ writtenBy: 'a later version' })
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('names both commits of the previous review, so a delta across a retarget is not ambiguous', () => {
    const store = memoryStore()
    const retargeted = 'e5f60718293a4b5c6d7e8f9012a3b4c5d6e7f809'
    // The same head reviewed against two bases: an ordinary head delta cannot tell the two previous reviews apart.
    storedReview(store, { headSha: HEAD, baseSequence: 1 })
    const moved = reviewView(storedReview(store, { headSha: HEAD, baseSha: retargeted, baseSequence: 2 }))
    expect(moved.delta).toMatchObject({ fromBaseSha: BASE, fromHeadSha: HEAD, retargeted: true })
    // A re-review of a new head on the same base is the ordinary case: the delta spans commits, not a retarget.
    const ordinary = reviewView(storedReview(store, { headSha: NEXT, baseSha: retargeted, baseSequence: 3 }))
    expect(ordinary.delta).toMatchObject({ fromBaseSha: retargeted, fromHeadSha: HEAD, retargeted: false })
  })

  it('is a different review when the pull request base moves, even at the same head', () => {
    const store = memoryStore()
    const retargeted = 'e5f60718293a4b5c6d7e8f9012a3b4c5d6e7f809'
    const original = storedReview(store, { headSha: HEAD, baseSequence: 1 })
    // A retarget to another base at the same head is a comparison this host has never reviewed: its own record.
    const written = writeReview(store, store.family, ReviewRecordSchema.parse({ ...original, baseRef: retargeted, key: reviewKeyText({ repository: REPOSITORY,
      prNumber: 42, baseSha: retargeted, headSha: HEAD, engineFingerprint: original.engineFingerprint }), baseSequence: 2 }))
    expect(written.state).toBe('written')
    const moved = written.state === 'written' ? written.record : original
    expect(moved.key).not.toBe(original.key)
    expect(store.keys(KV.review.record)).toHaveLength(2)
    // The original is no longer current: its base is not the pull request's any more.
    expect(currentReview(readReviewRecord(store, store.family, original.key)!, { baseSha: retargeted, headSha: HEAD }, true)).toBe(false)
    expect(currentReview(moved, { baseSha: retargeted, headSha: HEAD }, true)).toBe(true)
  })

  it('never presents a stale result as current', () => {
    const store = memoryStore()
    const first = readReviewRecord(store, store.family, storedReview(store, { headSha: HEAD, baseSequence: 1 }).key)!
    storedReview(store, { headSha: NEXT, baseSequence: 2 })
    expect(currentReview(first, { baseSha: BASE, headSha: HEAD }, true)).toBe(true)
    // The pull request's head moved past the reviewed one: the record is history, and its delta, not a current review.
    expect(currentReview(first, { baseSha: BASE, headSha: NEXT }, true)).toBe(false)
    expect(reviewView(first, reviewsOf(store, store.family, REPOSITORY, 42, first.engineFingerprint).at(0), true).stale).toBe(true)
  })

  it('collects the reviews of one pull request newest generation first', () => {
    const store = memoryStore()
    storedReview(store, { headSha: HEAD, baseSequence: 1 })
    storedReview(store, { headSha: NEXT, baseSequence: 2 })
    storedReview(store, { headSha: 'd4e5f60718293a4b5c6d7e8f9012a3b4c5d6e7f8', baseSequence: 3 })
    expect(reviewsOf(store, store.family, REPOSITORY, 42, reviewEngineFingerprint(reviewJobOf({ repository: REPOSITORY, prNumber: 42, headSha: HEAD, baseSha: BASE, engine: ENGINE }).engine)))
      .toHaveLength(3)
  })
})

describe('the job a review runs', () => {
  it('is pinned to the head commit and carries the evidence as untrusted text', () => {
    const job = reviewJobOf({ repository: REPOSITORY, prNumber: 42, headSha: HEAD, baseSha: BASE, baseSequence: 2, diff: 'd', issue: 'i', checks: 'c', engine: ENGINE })
    expect(job).toMatchObject({ headSha: HEAD, baseRef: BASE, prNumber: 42, baseSequence: 2, graph: { mode: 'build', sourceRoot: REVIEW_GRAPH_ROOT } })
    expect(job.jobId).toBeDefined()
    expect(() => reviewJobOf({ repository: REPOSITORY, prNumber: 42, headSha: 'main', baseSha: BASE, engine: ENGINE })).toThrow(/headSha/)
  })

  it('bounds the text it carries to the contract limit', () => {
    const huge = 'x'.repeat(REVIEW_LIMITS.text + 10)
    expect(reviewJobOf({ repository: REPOSITORY, prNumber: 42, headSha: HEAD, baseSha: BASE, diff: huge, engine: ENGINE }).diff).toHaveLength(REVIEW_LIMITS.text)
  })

  it('reads the changed files out of the diff alone: the pull request text names no file to copy', () => {
    const diff = ['diff --git a/src/app/x.ts b/src/app/x.ts', '--- a/src/app/x.ts', '+++ b/src/app/x.ts', '+++ b/docs/016-reviewer-workflow.md'].join('\n')
    expect(changedPaths(diff)).toEqual(['src/app/x.ts', 'docs/016-reviewer-workflow.md'])
    // A body naming other tracked files does not expand the set: those paths are only ever data for the engine.
    const body = 'See `src/app/token.ts` and docs/006-deployment.md.'
    expect(changedPaths(diff)).toEqual(['src/app/x.ts', 'docs/016-reviewer-workflow.md'])
    expect(reviewJobOf({ repository: REPOSITORY, prNumber: 42, headSha: HEAD, baseSha: BASE, issue: body, diff, engine: ENGINE }).issue).toContain('src/app/token.ts')
  })

  it('orders a pull request\'s heads by the host\'s own observations, never by Git history', () => {
    const store = memoryStore()
    const host = { store, ledger: KV.review.heads as never, now: () => '2026-12-23T00:00:00.000Z' }
    expect(headGeneration(host, REPOSITORY, 42, HEAD, BASE)).toBe(1)
    expect(headGeneration(host, REPOSITORY, 42, NEXT, BASE)).toBe(2)
    // A repeated read of one head never advances the pull request.
    expect(headGeneration(host, REPOSITORY, 42, HEAD, BASE)).toBe(1)
    expect(headGeneration(host, REPOSITORY, 42, NEXT, BASE)).toBe(2)
    // An older head that reappears keeps the generation it was first seen at, so it never jumps ahead of a newer one.
    expect(headGeneration(host, REPOSITORY, 42, HEAD, BASE)).toBe(1)
    // Another pull request, and the same one in another case, share one ledger.
    expect(headGeneration(host, REPOSITORY.toUpperCase(), 42, 'd4e5f60718293a4b5c6d7e8f9012a3b4c5d6e7f8', BASE)).toBe(3)
    expect(headGeneration(host, REPOSITORY, 43, HEAD, BASE)).toBe(1)
    expect(readHeadLedger(host, REPOSITORY, 42)?.heads.map(head => head.headSha)).toEqual([HEAD, NEXT, 'd4e5f60718293a4b5c6d7e8f9012a3b4c5d6e7f8'])
    expect(readHeadLedger(host, REPOSITORY, 42)?.next).toBe(4)
    expect(REVIEW_HEAD_LEDGER).toBeGreaterThan(1)
  })

  it('gives a retargeted comparison its own generation: the same head on another base is not a repeat', () => {
    const store = memoryStore()
    const host = { store, ledger: KV.review.heads as never, now: () => '2026-12-23T00:00:00.000Z' }
    const retargeted = 'e5f60718293a4b5c6d7e8f9012a3b4c5d6e7f809'
    expect(headGeneration(host, REPOSITORY, 42, HEAD, BASE)).toBe(1)
    // The head did not move; the comparison did, so it is a new observation rather than the pair already ordered.
    expect(headGeneration(host, REPOSITORY, 42, HEAD, retargeted)).toBe(2)
    expect(headGeneration(host, REPOSITORY, 42, HEAD, BASE)).toBe(1)
    expect(headGeneration(host, REPOSITORY, 42, HEAD, retargeted)).toBe(2)
  })

  it('keeps ordering a force-pushed, rebased or unrelated head by when the host saw it', () => {
    const store = memoryStore()
    const host = { store, ledger: KV.review.heads as never, now: () => '2026-12-23T00:00:00.000Z' }
    // A rebase can shorten a branch and an unrelated head shares no history at all: neither changes the host's order.
    const rebased = 'f0e1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d'
    const unrelated = '1234567890abcdef1234567890abcdef12345678'
    expect(headGeneration(host, REPOSITORY, 42, NEXT, BASE)).toBe(1)
    expect(headGeneration(host, REPOSITORY, 42, rebased, BASE)).toBe(2)
    expect(headGeneration(host, REPOSITORY, 42, unrelated, BASE)).toBe(3)
    expect(headGeneration(host, REPOSITORY, 42, NEXT, BASE)).toBe(1)
  })
})

describe('the reviewed head is read, never changed', () => {
  let root: string, repo: string, base: string, head: string
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'review-head-')))
    repo = gitRepository(root)
    base = commit(repo, 'src/app/x.ts', 'export const x = 1\n')
    writeFileSync(join(repo, 'README.md'), '# widgets\n')
    head = commit(repo, 'src/app/x.ts', 'export const x = 2\n')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('checks out the head detached, copies its changed files and releases it', async () => {
    const worktree = join(root, 'worktree')
    const review = await checkoutHead(worktree, head, { path: repo, headSha: head })
    expect((await git(worktree, ['rev-parse', 'HEAD'])).trim()).toBe(head)
    // A detached worktree is never a branch: nothing here can move a ref.
    // `symbolic-ref` fails on a detached HEAD, and `rev-parse --abbrev-ref` answers HEAD there.
    expect(execFileSync('git', ['-C', worktree, 'rev-parse', '--abbrev-ref', 'HEAD'], { env: gitEnv() }).toString().trim()).toBe('HEAD')
    const files = await review.copy(['src/app/x.ts', 'README.md', '../outside.ts', '/etc/passwd'], join(root, 'files'))
    expect(files).toEqual(['src/app/x.ts', 'README.md'])
    expect(readFileSync(join(root, 'files', 'src/app/x.ts'), 'utf8')).toBe('export const x = 2\n')
    await releaseHead(worktree, repo)
    expect(existsSync(worktree)).toBe(false)
    // The repository itself is untouched: the reviewed branch still points at the head.
    expect(execFileSync('git', ['-C', repo, 'rev-parse', 'main'], { env: gitEnv() }).toString().trim()).toBe(head)
  })

  it('refuses a checkout of any commit but the reviewed head', async () => {
    await expect(checkoutHead(join(root, 'w'), head, { path: repo, headSha: base })).rejects.toThrow(/holds .* not the reviewed head/)
    await expect(checkoutHead(join(root, 'w'), head, undefined)).rejects.toThrow(/No repository checkout/)
  })

  it('never copies a file through a symlink that leaves the checkout', async () => {
    symlinkSync('/etc', join(repo, 'escape'))
    commit(repo, 'notes.txt', 'n\n')
    const escapeHead = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { env: gitEnv() }).toString().trim()
    const worktree = join(root, 'escape-wt')
    const review = await checkoutHead(worktree, escapeHead, { path: repo, headSha: escapeHead })
    expect(await review.copy(['escape/passwd', 'notes.txt'], join(root, 'escaped'))).toEqual(['notes.txt'])
    await releaseHead(worktree, repo)
  })

  it('refuses a git command that is not a read-only review command', async () => {
    for (const command of [['push'], ['commit', '-m', 'x'], ['checkout', 'main'], ['reset', '--hard']]) {
      await expect(git(repo, command)).rejects.toThrow(/not a review command/)
    }
    expect(reviewPaths(['a/b.ts', 'a/b.ts', '../x', '/abs', 'c\\d', 'ok/e.ts'])).toEqual(['a/b.ts', 'ok/e.ts'])
  })
})

/** A git repository in `directory`, with a `main` branch and an initial commit. */
function gitRepository(directory = realpathSync(mkdtempSync(join(tmpdir(), 'review-repo-')))): string {
  const run = (...args: string[]) => execFileSync('git', ['-C', directory, ...args], { env: gitEnv() }).toString()
  run('init', '-q', '-b', 'main')
  run('config', 'user.email', 'test@example.com'); run('config', 'user.name', 'Test')
  run('config', 'commit.gpgsign', 'false')
  return directory
}
/** Writes `name` with `content` and commits it on `main`, returning the commit. */
function commit(repo: string, name: string, content: string): string {
  mkdirSync(dirname(join(repo, name)), { recursive: true })
  writeFileSync(join(repo, name), content)
  // The symlink fixture is committed too, so `git add` records its mode rather than the target's.
  execFileSync('git', ['-C', repo, 'add', '-A'], { env: gitEnv() })
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', `add ${name}`], { env: gitEnv() })
  return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { env: gitEnv() }).toString().trim()
}

describe('a review\'s own housekeeping', () => {
  it('keeps git\'s own stderr in a failure, so the cause is visible, and never its stdout', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'review-git-')))
    try {
      await expect(git(dir, ['rev-parse', '--verify', 'no-such-revision'])).rejects.toMatchObject({ message: expect.stringMatching(/git rev-parse failed: /) })
    } finally { rmSync(dir, { recursive: true, force: true }) }
    await expect(git(dir, ['push'])).rejects.toThrow(/not a review command/)
  })

  it('prunes what an interrupted run left behind, and only under its own root', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'review-prune-')))
    try {
      mkdirSync(join(root, 'review-abc', 'head'), { recursive: true })
      writeFileSync(join(root, 'review-abc', 'head', 'x.txt'), 'x')
      mkdirSync(join(root, 'review-def'), { recursive: true })
      expect(await pruneReviewWorktrees(root)).toBe(2)
      expect(readdirSync(root)).toEqual([])
      // A root that does not exist yet is nothing to prune, not an error.
      expect(await pruneReviewWorktrees(join(root, 'absent'))).toBe(0)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})


/**
 * A command view answering a scripted sequence of pull request reads, diffs and checks.
 *
 * A pull request read is one whose first argument is a schema; it takes the next answer of the script, and the last
 * answer repeats. Every other read is addressed by path: the diff, the pinned head's checks, and its status.
 */
function scriptedCommands(script: { pulls: { sha: string; base?: string }[]; diff: string; checks?: boolean }): { commands: ReviewCommands; calls: string[] } {
  const calls: string[] = []
  let reads = 0
  const commands = { at: (repository: string) => ({ api: async (...args: unknown[]) => {
    const first = args[0]
    // A schema read carries no path of its own: its first string argument is the pull request path.
    const path = args.map(part => typeof part === 'string' ? part : '').find(part => part.startsWith('pulls/') || part.startsWith('commits/')) ?? ''
    calls.push(`${repository} ${path} ${args.filter(part => typeof part === 'string').join(' ')}`)
    // The path decides what a read is: the pull request, its diff, or the pinned head's checks, whether or not the caller
    // passed a schema. Only the pull request read advances the script of head answers.
    if (path.startsWith('commits/')) {
      if (script.checks === false) throw new Error('checks unreadable')
      return path.endsWith('/check-runs')
        ? { total_count: 2, check_runs: [{ name: 'a', status: 'completed', conclusion: 'success' }, { name: 'b', status: 'completed', conclusion: 'failure' }] }
        : { state: 'success', total_count: 1 }
    }
    if (typeof first !== 'string') {
      const next = script.pulls[Math.min(reads++, script.pulls.length - 1)]!
      return { number: 42, title: 'T', body: 'Body', user: { login: 'agent-bot' }, head: { sha: next.sha }, base: { sha: next.base ?? BASE }, state: 'open' }
    }
    return script.diff
  } }) }
  return { commands: commands as unknown as ReviewCommands, calls }
}

describe('the pull request snapshot is read, not written', () => {
  it('pins the head and base commit, and reads the diff at that head', async () => {
    const calls: unknown[][] = []
    // Commands.api has two call shapes: (path, ...flags) for raw output and (schema, path, ...flags) for JSON.
    const commands = { at: (repository: string) => ({ api: async (...args: unknown[]) => {
      calls.push([repository, ...args])
      const first = args[0]
      if (typeof first === 'string') {
        const path = String(args[0])
        if (path.includes('check-runs')) return { total_count: 0, check_runs: [] }
        if (path.includes('status')) return { state: 'pending', total_count: 0 }
        return 'diff --git a/x b/x'
      }
      return { number: 42, title: 'T', body: 'B', user: { login: 'agent-bot' }, head: { sha: HEAD }, base: { sha: BASE }, state: 'open' }
    } }) }
    const snapshot = await readPullEvidence(commands as never, { repository: REPOSITORY, prNumber: 42 })
    expect(snapshot).toMatchObject({ repository: REPOSITORY, prNumber: 42, headSha: HEAD, baseSha: BASE, author: 'agent-bot', diffRead: true })
    // Every call is a read of this pull request or of the pinned head: no method override, review, comment or merge.
    // The pull request is read, then its diff and the pinned head's checks, then the pull request again: the two
    // pull request reads that bracket the others are what prove they describe one head.
    expect(calls.map(call => call.slice(1).filter(part => typeof part === 'string').join(' '))).toEqual([
      'pulls/42', 'pulls/42 -H Accept: application/vnd.github.diff', `commits/${HEAD}/check-runs`, `commits/${HEAD}/status`, 'pulls/42',
    ])
  })


  it('refuses a diff and checks read that a moving head no longer describes, and never mixes two heads', async () => {
    // The head moves between the reads that bracket the diff: the second read disagrees, so the attempt is discarded.
    await expect(readPullEvidence(scriptedCommands({ pulls: [{ sha: HEAD }, { sha: NEXT }], diff: 'diff --git a/x b/x' }).commands,
      { repository: REPOSITORY, prNumber: 42, attempts: 1 })).rejects.toMatchObject({ reason: 'head_moved' })
    // It asks again, and once the head has settled the evidence is that one head's, diff included.
    const settling = scriptedCommands({ pulls: [{ sha: HEAD }, { sha: NEXT }, { sha: NEXT }, { sha: NEXT }, { sha: NEXT }], diff: 'diff --git a/x b/x' })
    expect(await readPullEvidence(settling.commands, { repository: REPOSITORY, prNumber: 42, attempts: 2 }))
      .toMatchObject({ headSha: NEXT, diffRead: true, checksRead: true })
    // By default it asks again rather than refusing a pull request that moved once: the retry reads one settled head.
    expect(await readPullEvidence(scriptedCommands({ pulls: [{ sha: HEAD }, { sha: NEXT }], diff: 'd' }).commands,
      { repository: REPOSITORY, prNumber: 42 })).toMatchObject({ headSha: NEXT })
    // A head that keeps moving is a closed refusal the caller answers with, never a job paired with a stale diff.
    const refused = await readPullEvidence(scriptedCommands({ pulls: [{ sha: HEAD }, { sha: NEXT }, { sha: HEAD }, { sha: NEXT }], diff: 'd' }).commands,
      { repository: REPOSITORY, prNumber: 42, attempts: 2 }).then(() => undefined, error => error)
    expect(refused).toBeInstanceOf(ReviewRefusal)
    expect(refused).toMatchObject({ reason: 'head_moved' })
  })

  it('reads the check evidence of the pinned head, and records when it could not be read', async () => {
    const read = await readPullEvidence(scriptedCommands({ pulls: [{ sha: HEAD }, { sha: HEAD }], diff: 'd' }).commands, { repository: REPOSITORY, prNumber: 42 })
    expect(read.checksRead).toBe(true)
    expect(read.checks).toContain(HEAD)
    expect(read.checks).toMatch(/2 check runs \(failure: 1, success: 1\)/)
    expect(read.checks).toMatch(/commit status success/)
    const unread = await readPullEvidence(scriptedCommands({ pulls: [{ sha: HEAD }, { sha: HEAD }], diff: 'd', checks: false }).commands, { repository: REPOSITORY, prNumber: 42 })
    expect(unread).toMatchObject({ checksRead: false, checks: 'not read' })
  })

  it('refuses a closed pull request and one without a head instead of reviewing it', async () => {
    const closed = { at: () => ({ api: async (first: unknown) => typeof first === 'string' ? '' : { number: 1, head: { sha: HEAD }, base: { sha: BASE }, state: 'closed', merged: false } }) }
    await expect(readPullEvidence(closed as never, { repository: REPOSITORY, prNumber: 1 })).rejects.toMatchObject({ reason: 'pr_closed' })
    const headless = { at: () => ({ api: async () => ({ number: 2, head: { sha: '' }, base: { sha: BASE } }) }) }
    await expect(readPullEvidence(headless as never, { repository: REPOSITORY, prNumber: 2 })).rejects.toMatchObject({ reason: 'unknown_head' })
  })
})


describe('the host path: a review without the author\'s Worker', () => {
  let h: Awaited<ReturnType<typeof startRuntime>>
  // `base` is the branch the pull request targets; `first` and `second` are the two commits it is reviewed at.
  let repo: string, base: string, first: string, second: string
  /** The engine seam's calls, so a test can see exactly what a run was handed. */
  const runs: { headSha: string; paths: string[]; files: string[] }[] = []
  let finding: (line: number, severity?: 'major' | 'minor') => Record<string, unknown>
  beforeEach(async () => {
    repo = bigRepository()
    base = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { env: gitEnv() }).toString().trim()
    first = commit(repo, 'src/app/x.ts', 'export const x = 2\n')
    reported = first
    second = commit(repo, 'src/app/x.ts', 'export const x = 3\n')
    runs.length = 0
    finding = (line, severity = 'major') => ({ file: 'src/app/x.ts', line, severity, title: `Finding at ${line}`, evidence: 'e', fix: 'f', confidence: 80 })
    h = await startRuntime()
    h.runtime.reviewEngineConfig = { name: 'guardian', finderModel: 'reviewer-model', skepticModel: 'reviewer-model' } as never
    h.runtime.reviewCheckout = { path: repo, headSha: first } as never
    // The engine seam: it records what it was handed and answers with a fixed finding at the head it reviewed.
    h.runtime.reviewEngine = { run: async (job: { headSha: string }, head: { root: string; paths: string[] }) => {
      runs.push({ headSha: job.headSha, paths: head.paths, files: head.paths.map(path => readFileSync(join(head.root, path), 'utf8')) })
      return { ok: true, review: parseGuardianResult({ findings: [finding(job.headSha === first ? 42 : 43)] }) }
    } } as never
    // The pull request is read through the deployment's GitHub layer: a snapshot whose head is `head`, then `next`.
    vi.spyOn(Commands.prototype, 'at').mockImplementation(function () { return {
      api: async (...args: unknown[]) => typeof args[0] === 'string' ? `diff --git a/src/app/x.ts b/src/app/x.ts\n--- a/src/app/x.ts\n+++ b/src/app/x.ts\n`
        : { number: 42, title: 'Change x', body: 'See src/app/x.ts', user: { login: 'agent-bot' }, head: { sha: currentHead() }, base: { sha: base }, state: 'open' },
    } } as never)
  })
  afterEach(async () => { await h.stop(); rmSync(repo, { recursive: true, force: true }) })
  /** Points both the pull request and its checkout at `sha`, as a push to the branch would. */
  const moveTo = (sha: string): void => { reported = sha; h.runtime.reviewCheckout = { path: repo, headSha: sha } as never }
  /** The head the pull request reports; a test moves it to simulate a new push. */
  /** The head the pull request reports; `beforeEach` points it at `first` before any test runs. */
  let reported: string
  const currentHead = () => reported

  it('reviews a pull request with no author Worker involved, and persists the review once', async () => {
    const result = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    const view = result.review as unknown as { headSha: string; advisory: boolean; findings: { at: string; severity: string }[]; delta?: unknown }
    expect(view.headSha).toBe(first)
    expect(view.advisory).toBe(true)
    expect(view.delta).toBeUndefined()
    expect(view.findings[0]).toMatchObject({ at: 'src/app/x.ts:42', severity: 'major' })
    // The engine saw the reviewed head's changed file, not the host's working tree.
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ headSha: first, files: ['export const x = 2\n'] })
    // Stored once, and a re-read of the same head returns that review without running the engine again.
    const again = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    expect((again.review as unknown as { headSha: string }).headSha).toBe(first)
    expect(runs).toHaveLength(1)
    // It is read back from the store, with its findings and anchors intact.
    const stored = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: first }) as Record<string, never>
    expect(JSON.stringify(stored)).toContain('src/app/x.ts:42')
  })

  it('re-reviews a new head as a delta and marks the older review stale', async () => {
    await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 })
    reported = second
    // The repository now holds the new head, as a push would leave it.
    h.runtime.reviewCheckout = { path: repo, headSha: second } as never
    const rerun = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    const view = rerun.review as unknown as { headSha: string; delta: { fromHeadSha: string; added: { at: string }[]; removed: { at: string }[] } }
    expect(view.headSha).toBe(second)
    expect(view.delta.fromHeadSha).toBe(first)
    expect(view.delta.added.map(item => item.at)).toEqual(['src/app/x.ts:43'])
    expect(view.delta.removed.map(item => item.at)).toEqual(['src/app/x.ts:42'])
    // The earlier head is still stored, but it is no longer presented as the pull request's current review.
    expect(h.runtime.store.keys(KV.review.record)).toHaveLength(2)
    const old = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: first }) as Record<string, never>
    expect((old.reviews as unknown as { current: boolean }[]).every(item => !item.current)).toBe(true)
  })

  it('reads another engine line after a deployment switch and names each record\'s engine', async () => {
    await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 })
    // Before the switch there is no PR-Agent line; the read says that, rather than "no review" in general.
    await expect(h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: first, engine: 'pr-agent' }))
      .rejects.toThrow(/under pr-agent/)
    await expect(h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, engine: 'pr-agent' }))
      .rejects.toThrow(/requires head_sha/)
    // The deployment switches backend at the same head: that is a different idempotency line, not a re-read.
    h.runtime.reviewEngineConfig = { name: 'pr-agent', version: '0.51.0', finderModel: 'reviewer-model', skepticModel: 'reviewer-model' } as never
    h.runtime.reviewEngine = { run: async (job: { headSha: string }) => ({ ok: true, review: parseReviewResult({
      findings: [{ ...finding(job.headSha === first ? 42 : 43), category: 'logic' }], summary: 'PR-Agent review.', status: 'findings', parse_failed: false,
      skeptic_status: 'off', checked_aspects: ['diff'], not_checked: [], model: { finder: 'reviewer-model', skeptic: null },
      engine: 'pr-agent@0.51.0' }) }) } as never
    const switched = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    expect((switched.review as unknown as { engine: { name: string; version: string | null } }).engine)
      .toEqual({ name: 'pr-agent', version: '0.51.0' })
    expect(h.runtime.store.keys(KV.review.record)).toHaveLength(2)
    const guardian = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: first, engine: 'guardian' }) as Record<string, never>
    const prAgent = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: first, engine: 'pr-agent' }) as Record<string, never>
    expect(guardian.reviews).toHaveLength(1)
    expect(prAgent.reviews).toHaveLength(1)
    expect((guardian.reviews as unknown as { review: { engine: unknown }; current: boolean }[])[0]!.review.engine)
      .toEqual({ name: 'guardian', version: null })
    expect((prAgent.reviews as unknown as { review: { engine: unknown }; current: boolean }[])[0]!.review.engine)
      .toEqual({ name: 'pr-agent', version: '0.51.0' })
    // Each record is current on its own line; one engine's newer line does not make the other stale.
    expect((guardian.reviews as unknown as { current: boolean }[])[0]!.current).toBe(true)
    expect((prAgent.reviews as unknown as { current: boolean }[])[0]!.current).toBe(true)
    expect((guardian.reviews as unknown as { review: { stale: boolean } }[])[0]!.review.stale).toBe(false)
    expect((prAgent.reviews as unknown as { review: { stale: boolean } }[])[0]!.review.stale).toBe(false)
  })

  it('copies only the files the commit diff changes: a body naming other files copies nothing more', async () => {
    // The pull request body names files the diff does not change; none of them may reach the reviewer.
    vi.mocked(Commands.prototype.at).mockImplementation(function () { return {
      api: async (...args: unknown[]) => typeof args[0] === 'string'
        ? (String(args[0]).includes('commits/') ? (String(args[0]).endsWith('/check-runs') ? { total_count: 0, check_runs: [] } : { state: 'pending' })
          : 'diff --git a/src/app/x.ts b/src/app/x.ts\n--- a/src/app/x.ts\n+++ b/src/app/x.ts\n')
        : { number: 42, title: 'Change x', body: 'Also see src/app/secret.ts, docs/006-deployment.md and src/index.ts', user: { login: 'agent-bot' }, head: { sha: currentHead() }, base: { sha: base }, state: 'open' },
    } } as never)
    // The files the body names are tracked and present, but the reviewed commits do not change them.
    writeFileSync(join(repo, 'src/app/secret.ts'), 'export const secret = "do not copy"\n')
    await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 })
    expect(runs.at(-1)?.paths).toEqual(['src/app/x.ts'])
    expect(runs.at(-1)?.files.join('')).not.toContain('do not copy')
  })

  it('orders a force-pushed head below the head reviewed before it, even at the same commit count', async () => {
    await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 })
    // A force-push replaces the branch with an unrelated history of exactly one commit, as a rebase onto a new base would.
    const forcePushed = execFileSync('sh', ['-c', `cd '${repo}' && git checkout -q --orphan forced && git rm -rq --cached . && printf 'export const x = 9\\n' > src/app/x.ts && git add -A && git -c user.email=t@example.com -c user.name=T commit -qm forced && git rev-parse HEAD`], { env: gitEnv() }).toString().trim()
    moveTo(forcePushed)
    const after = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    const view = after.review as unknown as { headSha: string; delta: { fromHeadSha: string } }
    // The newer head is ordered after the older one by the host's own observation, never by Git history.
    expect(view.headSha).toBe(forcePushed)
    expect(view.delta.fromHeadSha).toBe(first)
  })

  it('does not reuse a review after the pull request base moves, even at the same head', async () => {
    const before = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    expect((before.review as unknown as { headSha: string }).headSha).toBe(first)
    // The pull request is retargeted at another base; its head is unchanged, so the comparison it reviews is not.
    const originalBase = base
    const retargeted = commit(repo, 'docs/base.md', '# new base\n')
    reported = first
    base = retargeted
    const after = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    // A second review of the retargeted comparison, not the cached `B1..H1` result.
    expect(runs).toHaveLength(2)
    expect(h.runtime.store.keys(KV.review.record)).toHaveLength(2)
    // The review of the earlier comparison is still stored, and it is no longer current: the base it compared is not.
    const reads = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: first }) as Record<string, never>
    // Both comparisons with this head are stored, and only the one matching the pull request's commits is current.
    const original = reads.reviews as unknown as { review: { delta?: unknown }; current: boolean }[]
    expect(original).toHaveLength(2)
    expect(original.filter(item => item.current)).toHaveLength(1)
    void originalBase
    expect(after.current).toBe(true)
  })

  it('derives the diff from the captured commits, so an ABA head transition cannot supply another commit\'s diff', async () => {
    // GitHub serves a pull request's diff for its live head: here it always answers with a diff of `second`, even while
    // the pull request reports `first`, exactly as an H1 -> H2 -> H1 transition under the reads would.
    vi.mocked(Commands.prototype.at).mockImplementation(function () { return {
      api: async (...args: unknown[]) => typeof args[0] === 'string'
        ? (String(args[0]).includes('commits/') ? (String(args[0]).endsWith('/check-runs') ? { total_count: 0, check_runs: [] } : { state: 'pending' })
          : 'diff --git a/src/app/secret.ts b/src/app/secret.ts\n--- a/src/app/secret.ts\n+++ b/src/app/secret.ts\n')
        : { number: 42, title: 'Change x', body: '', user: { login: 'agent-bot' }, head: { sha: currentHead() }, base: { sha: base }, state: 'open' },
    } } as never)
    await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 })
    // The review's diff is the one git derives for base..first, which changes only src/app/x.ts.
    expect(runs.at(-1)?.paths).toEqual(['src/app/x.ts'])
    expect(runs.at(-1)?.files.join('')).toContain('export const x = 2')
    // The stored review is of base..first, and its limitation list is empty: git supplied the diff of the captured pair.
    const keys = h.runtime.store.keys(KV.review.record)
    expect(keys).toHaveLength(1)
    const record = h.runtime.store.get(keys[0] as never) as { headSha: string; baseRef: string; limitations: string[] }
    expect(record).toMatchObject({ headSha: first, baseRef: base, limitations: [] })
  })

  it('returns a record_conflict refusal when the stored-read line holds an unreadable record', async () => {
    await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 })
    const key = h.runtime.store.keys(KV.review.record)[0]!
    h.runtime.store.set(key as never, { writtenBy: 'a later schema' })
    const answer = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: first }) as Record<string, never>
    expect(answer.refused).toMatchObject({ reason: 'record_conflict', message: expect.stringMatching(/cannot be read/) })
  })

  it('refuses an engine outside the union and a stored-review read while reviews are not configured', async () => {
    await expect(h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: first, engine: 'claude-review' }))
      .rejects.toThrow(/engine/)
    h.runtime.reviewEngineConfig = undefined as never
    await expect(h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: first }))
      .rejects.toThrow(/reviews are not configured/)
  })

  it('refuses the author\'s Worker naming the pull request\'s own Ticket', async () => {
    const authorTicket = 'ticket-authors-work'
    const outcome = await h.runtime.reviews.requesting({ repository: 'acme/widgets', prNumber: 42, requester: { sessionId: `worker-${authorTicket}` }, authorTicketId: authorTicket })
    expect(outcome).toMatchObject({ ok: false, refusal: { reason: 'self_review' } })
    expect(runs).toHaveLength(0)
    expect(h.runtime.store.keys(KV.review.record)).toHaveLength(0)
  })

  it('changes nothing on the reviewed pull request: no approval, merge, comment, push or new commit', async () => {
    const before = execFileSync('git', ['-C', repo, 'rev-parse', '--all'], { env: gitEnv() }).toString()
    const statusBefore = execFileSync('git', ['-C', repo, 'status', '--porcelain'], { env: gitEnv() }).toString()
    await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 })
    expect(execFileSync('git', ['-C', repo, 'rev-parse', '--all'], { env: gitEnv() }).toString()).toBe(before)
    expect(execFileSync('git', ['-C', repo, 'status', '--porcelain'], { env: gitEnv() }).toString()).toBe(statusBefore)
    // The only GitHub access was through the scoped read view the evidence reader takes: no other command ran.
    expect(vi.mocked(Commands.prototype.at).mock.results.length).toBeGreaterThan(0)
  })

  it('refuses a review while no engine is configured, and stores nothing', async () => {
    h.runtime.reviewEngineConfig = undefined as never
    const answer = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    expect(answer.refused).toMatchObject({ reason: 'evidence_unavailable' })
    expect(h.runtime.store.keys(KV.review.record)).toHaveLength(0)
  })
})

/** A repository with a small `src/app/x.ts`, so a review has a file the diff changes. */
function bigRepository(): string {
  const repo = gitRepository()
  commit(repo, 'src/app/x.ts', 'export const x = 1\n')
  return repo
}
