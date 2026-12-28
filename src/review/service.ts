/**
 * The host-side review path: an independent review of a pull request requested without the author's Worker, bound to
 * one head commit, stored once, and read back as an advisory report or as the delta from the previous review.
 *
 * The service reads evidence and writes records. It has no path to approve, merge, push, comment on or otherwise change
 * the reviewed pull request: the only GitHub calls are the reads of {@link readPullEvidence}, the only git commands are
 * the read-only checkout of {@link checkoutHead}, and nothing here takes a credential.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { parseReviewJob, publishable, reviewEngineFingerprint, type ReviewJob, type ReviewResult } from './contracts.ts'
import { changedPaths } from './diff-paths.ts'
export { changedPaths } from './diff-paths.ts'
import { reviewDelta } from './delta.ts'
import {
  ReviewRefusal, authorsOwnRequest, bounded, independentReviewer, readPullEvidence, type Requester, type ReviewCommands, type ReviewOutcome,
} from './evidence.ts'
import { ReviewGitError, checkoutHead, commitDiff, releaseHead, type CheckoutSource } from './head.ts'
import { ReviewReadConflict, normalized, readReviewRecord, recordIntact, reviewDigest, reviewKeyText, reviewsOf, reviewsOfEngine, writeReview,
  type ReviewKeyFamily, type ReviewRecord, type ReviewRecordStore } from './records.ts'
import { headGeneration } from './heads.ts'
import { currentReview, reviewView, type ReviewView } from './view.ts'

/** The budget every review runs with. */
export const REVIEW_BUDGET = { timeoutMs: 900_000, maxTokens: 200_000 } as const
/** The graph the reviewed head is handed as: a source root the review runtime builds from, never a prebuilt artifact. */
export const REVIEW_GRAPH_ROOT = 'review-head'
/** The model and effort one review runs on, and the place that decided the model. */
export interface ReviewModelAnswer { finderModel: string; reasoningEffort?: ReviewJob['engine']['reasoningEffort']; provider?: string;
  source: 'engine' | 'flag' | 'environment' | 'setting' | 'session' }
/** A request refused because the configured model cannot run: the review tool answers with this closed reason. */
const MODEL_REASON = 'review_model_invalid' as const
/** The refusal reason for a provider that has no credential a review can resolve. */
const CREDENTIAL_REASON = 'review_provider_unkeyed' as const
/** Why a review from the author's own side is refused: the two sentences a `not_independent` refusal carries. */
const NOT_INDEPENDENT = {
  unbound: 'This pull request is bound to no Ticket, so a Worker or Ticket Session cannot prove it is not its author; the main Session requests the review',
  ticket: "A Session of the author's Ticket is not independent of the change it would review",
} as const

/** One request for a review, as the calling Session, the pull request and the requesting Ticket describe it. */
export interface ReviewRequestInput {
  repository: string
  prNumber: number
  requester: Requester
  /** The Ticket the request comes from or names. */
  ticketId?: string
  /** The Ticket whose Worker wrote the pull request, when the host has bound it. */
  authorTicketId?: string
}
/** The engine a review runs: the contract's own engine selection, so a configuration cannot name what a job refuses. */
export type ReviewEngineConfig = Pick<ReviewJob['engine'], 'name'> & Omit<ReviewJob['engine'], 'name'>
/** Everything the service needs from the host. */
export interface ReviewServiceHost {
  readonly store: ReviewRecordStore & { keys(prefix: string | { prefix: string }): string[] }
  readonly records: ReviewKeyFamily
  /** The host's own observation of pull request heads, which orders a pull request's heads without trusting Git. */
  readonly ledgers: (repository: string, prNumber: number) => never
  /** Reviews use no git command to infer order: the ledger is the only record of a pull request's head history. */
  /** The read-only GitHub command layer a request's evidence is read through. */
  commands(): ReviewCommands
  /** The deployment's GitHub login, the account an agent pull request is authored by. */
  agentLogin(): string
  /** The configured engine, or undefined while reviews are not configured. */
  engine(): ReviewEngineConfig | undefined
  /**
   * The model a review of this engine runs on, resolved from `review.model`, `REVIEW_MODEL` and the session default (#299),
   * or the sentence explaining why a configured model cannot run. Undefined leaves the engine's own identity, which is the
   * behaviour of a deployment that configures no review model.
   */
  model?(): ReviewModelAnswer | { error: string } | undefined
  /** The variable names a review of `finderModel` resolves its credential under, or why its provider has none. */
  credentials?(finderModel: string): { names: string[] } | { error: string }
  /**
   * The reviewed head's checkout source, or undefined while no repository checkout is configured. The review service reads
   * it once the pull request's head is known, because a checkout holds one commit: the host resolves it for `headSha`, the
   * head this request captured, so a review never reads a commit the checkout no longer holds by construction.
   */
  checkout(headSha?: string): CheckoutSource | undefined
  checkoutRoot(): string
  /** Runs the review engine on `job` with the changed files of its reviewed head in `head.root`. */
  run(job: ReviewJob, head: { root: string; paths: string[] }): Promise<ReviewOutcome<ReviewResult>>
  now?(): string
}
/** The review as a caller reads it, with whether it is still the review of the pull request's head. */
export interface ReviewAnswer { review: ReviewRecord; view: ReviewView; current: boolean }

/** The engine of a job, as the job reads it back, so a fingerprint taken before a job exists matches the job's own. */
function engineOf(engine: ReviewEngineConfig): ReviewJob['engine'] {
  return { name: engine.name,
    ...engine.version === undefined ? {} : { version: engine.version },
    ...engine.finderModel === undefined ? {} : { finderModel: engine.finderModel },
    ...engine.skepticModel === undefined ? {} : { skepticModel: engine.skepticModel },
    ...engine.reasoningEffort === undefined ? {} : { reasoningEffort: engine.reasoningEffort } }
}

/** The job one review runs: the pull request's evidence, pinned to the head commit it was read at. */
export function reviewJobOf(input: { repository: string; prNumber: number; headSha: string; baseSha: string; baseSequence?: number;
  diff?: string; issue?: string; checks?: string; engine: ReviewEngineConfig }): ReviewJob {
  const issue = input.issue === undefined ? undefined : bounded(input.issue)
  return parseReviewJob({
    repository: input.repository, prNumber: input.prNumber, baseRef: input.baseSha,
    ...input.baseSequence === undefined ? {} : { baseSequence: input.baseSequence },
    headSha: input.headSha,
    ...input.diff === undefined ? {} : { diff: bounded(input.diff).text },
    ...issue === undefined ? {} : { issue: issue.text },
    ...input.checks === undefined ? {} : { checks: bounded(input.checks).text },
    graph: { mode: 'build', sourceRoot: REVIEW_GRAPH_ROOT },
    engine: engineOf(input.engine),
    budget: { timeoutMs: REVIEW_BUDGET.timeoutMs, maxTokens: REVIEW_BUDGET.maxTokens },
  })
}

/**
 * Requests an independent review of one pull request.
 *
 * The request is refused before any evidence is read when the requester is the author's own Worker tree, when it names
 * a Ticket whose pull request is not the agent's, or when the reviewing Session is not independent of the author. A
 * head that was already reviewed returns that stored review; a new head records the delta from the previous review of
 * the same pull request under the same engine.
 */
export class ReviewService {
  constructor(private readonly host: ReviewServiceHost) {}
  /** Requests a review: the stored or new review, or the closed reason it was refused with. */
  async requesting(input: ReviewRequestInput): Promise<ReviewOutcome<ReviewAnswer>> {
    try {
      return { ok: true, review: await this.request(input) }
    } catch (error) {
      if (error instanceof ReviewRefusal) return { ok: false, refusal: { reason: error.reason, message: error.message } }
      // A read that meets a value this version cannot parse is a conflict, not a missing review: fail the request closed
      // with the same reason a write conflict uses, and leave the stored value untouched.
      if (error instanceof ReviewReadConflict) return { ok: false, refusal: { reason: 'record_conflict', message: error.message } }
      throw error
    }
  }
  /** The engine reviews run with, or undefined while reviews are not configured. */
  configuredEngine(): ReviewEngineConfig | undefined {
    return this.host.engine()
  }
  /**
   * Whether a repository checkout is configured. A review request reads the reviewed head from it; the head is named only
   * once the pull request is read, so this answers whether one is configured at all, without naming a commit.
   */
  checkoutConfigured(): boolean {
    // The host resolves a checkout from the configured directory and a well-formed head; only whether one exists is used
    // here, not the source. The real request below passes the head it just read.
    return this.host.checkout('0'.repeat(40)) !== undefined
  }
  /**
   * The stored reviews of one head, one per comparison the host has reviewed it in: after a retarget the same head is
   * reviewed against another base, and that is a second review rather than a replacement of the first.
   */
  storedOf(repository: string, prNumber: number, headSha: string, engine: ReviewEngineConfig): ReviewAnswer[] {
    // A read with no version stays on the configured engine's own line. A name-only read of another engine is a
    // family read across its versions, so a caller can reach the other line after a deployment switches engines.
    const configured = this.host.engine()
    const sameEngine = configured?.name === engine.name
    const selected = engine.version === undefined && sameEngine ? configured : engine
    // A read of the configured engine stays on its exact line even when neither side has a version. Only a name-only
    // read of another engine is a family read across versions.
    const exact = selected.version !== undefined || sameEngine
    const fingerprint = exact ? reviewEngineFingerprint(engineOf(selected)) : undefined
    const records = fingerprint === undefined
      ? reviewsOfEngine(this.host.store, this.host.records, repository, prNumber, selected.name)
      : reviewsOf(this.host.store, this.host.records, repository, prNumber, fingerprint)
    return records
      .filter(record => record.headSha === headSha)
      .map(record => this.presented(record, { baseSha: record.baseRef, headSha }))
  }
  /**
   * The stored review of one comparison, when there is one. It is current when its commits are the pull request's and no
   * newer review of the same pull request is stored, and its record still matches its digest.
   */
  stored(repository: string, prNumber: number, baseSha: string, headSha: string, engine: ReviewEngineConfig): ReviewAnswer | undefined {
    const configured = this.host.engine()
    const selected = engine.version === undefined && configured?.name === engine.name ? configured : engine
    const identity = { repository, prNumber, baseSha, headSha, engineFingerprint: reviewEngineFingerprint(engineOf(selected)) }
    const record = readReviewRecord(this.host.store, this.host.records, reviewKeyText(identity))
    return record ? this.presented(record, { baseSha, headSha }) : undefined
  }
  /**
   * Refuses a request made from the author's own side, before any evidence is read.
   *
   * When the pull request is bound to no Ticket, the author is unknown, and a Worker Session or a Ticket Session cannot
   * prove it is not the author: it is refused. The main Session and Sessions outside a Ticket are not an author's tree.
   */
  private refuse(input: ReviewRequestInput, authorTicketId: string | undefined): void {
    const sessionId = input.requester.sessionId
    if (authorTicketId === undefined) {
      const authorSide = input.requester.ticketId !== undefined || sessionId === undefined || sessionId.startsWith('worker-')
      if (authorSide) throw new ReviewRefusal('not_independent', NOT_INDEPENDENT.unbound)
      return
    }
    if (authorsOwnRequest(input.requester, authorTicketId))
      throw new ReviewRefusal('self_review', 'The Worker that wrote the pull request cannot request a review of its own work; an independent Session requests it')
    if (sessionId !== undefined && !independentReviewer(sessionId, { authorTicketId }))
      throw new ReviewRefusal('not_independent', NOT_INDEPENDENT.ticket)
  }
  private async request(input: ReviewRequestInput): Promise<ReviewAnswer> {
    this.refuse(input, input.authorTicketId)
    if (input.ticketId && input.authorTicketId && input.ticketId !== input.authorTicketId)
      throw new ReviewRefusal('ticket_mismatch', `Pull request ${input.repository}#${input.prNumber} does not belong to the named Ticket`)
    const composed = this.host.engine()
    if (!composed) throw new ReviewRefusal('evidence_unavailable', 'Reviews are not configured on this deployment')
    // The configured model is applied to a copy of the engine before any evidence is read: a model the job would refuse, or
    // a provider whose credential cannot be resolved, is one closed sentence at the start of the request — never a
    // contract error after the diff was read, and never a provider error inside the engine (#299).
    const engine = this.modeled(composed)
    const snapshot = await readPullEvidence(this.host.commands(), { repository: input.repository, prNumber: input.prNumber })
    const source = this.host.checkout(snapshot.headSha)
    if (!source) throw new ReviewRefusal('evidence_unavailable', 'No repository checkout is configured for reviews')
    // A review covers the agent's own pull request: one authored by anyone else is not this workflow's to review.
    if (snapshot.author.toLowerCase() !== this.host.agentLogin().toLowerCase())
      throw new ReviewRefusal('ticket_mismatch', `Pull request ${input.repository}#${input.prNumber} is not authored by ${this.host.agentLogin()}`)
    // The same head under the same engine is the same review: it is read back, never produced again.
    const stored = this.stored(snapshot.repository, snapshot.prNumber, snapshot.baseSha, snapshot.headSha, engine)
    if (stored) return stored
    // The generation is this host's own count of the pull request's observed heads, never a Git ordering.
    const now = this.host.now ?? (() => new Date().toISOString())
    const generation = headGeneration({ store: this.host.store, ledger: this.host.ledgers, now },  snapshot.repository, snapshot.prNumber,
      snapshot.headSha, snapshot.baseSha)
    // The diff is read from the two captured commits: it belongs to that pair even if the pull request moved and moved
    // back while its snapshot was read, and it is the same text GitHub would serve for an unchanged pull request.
    let diff: string, diffRead: boolean
    try {
      diff = bounded(await commitDiff(source.path, snapshot.baseSha, snapshot.headSha)).text
      diffRead = true
    } catch {
      // Without the objects there is no diff of this pair: the review runs without one and records that limitation.
      diff = ''
      diffRead = false
    }
    const job = reviewJobOf({ repository: snapshot.repository, prNumber: snapshot.prNumber, headSha: snapshot.headSha, baseSha: snapshot.baseSha,
      baseSequence: generation, diff, issue: [snapshot.title, snapshot.body].filter(Boolean).join('\n\n'), checks: snapshot.checks, engine })
    const outcome = await this.run(job, source.path, changedPaths(diff))
    // A refused run produces no review: nothing is stored, so no partial or unbound result can be read back later.
    // A run refused for its model or its provider's credential keeps that reason: the two are configuration, not evidence, and
    // a caller acting on the refusal needs to know which setting to open.
    if (!outcome.ok) throw new ReviewRefusal(outcome.refusal.reason === MODEL_REASON ? MODEL_REASON
      : outcome.refusal.reason === CREDENTIAL_REASON ? CREDENTIAL_REASON : 'evidence_unavailable', outcome.refusal.message)
    const fingerprint = reviewEngineFingerprint(job.engine)
    const previous = reviewsOf(this.host.store, this.host.records, job.repository, job.prNumber, fingerprint)
      .filter(record => record.baseSequence < generation).at(0)
    // A run's result is normalized to the form a stored review reads back as, so its digest is reproducible.
    const review = normalized(outcome.review)
    const delta = previous ? reviewDelta(previous.headSha, previous.findings, job.headSha, review.findings) : undefined
    const record: ReviewRecord = {
      jobId: job.jobId!, key: reviewKeyText({ repository: job.repository, prNumber: job.prNumber, baseSha: job.baseRef, headSha: job.headSha, engineFingerprint: fingerprint }), repository: job.repository, prNumber: job.prNumber,
      baseRef: job.baseRef, baseSequence: generation, headSha: job.headSha, engineFingerprint: fingerprint, engine: job.engine.name,
      ...job.engine.version === undefined ? {} : { engineVersion: job.engine.version },
      model: { finder: review.model.finder ?? null, skeptic: review.model.skeptic ?? null },
      status: review.status, parseFailed: review.parseFailed,
      // The flag is kept whichever way it reads: it is part of the result's canonical text and of its digest.
      ...review.salvaged === undefined ? {} : { salvaged: review.salvaged },
      ...review.summary === undefined ? {} : { summary: review.summary },
      findings: review.findings, checkedAspects: [...review.checkedAspects], notChecked: [...review.notChecked],
      skepticStatus: review.skepticStatus, ...effortOf(review.reasoningEffort),
      ...review.usage === undefined ? {} : { usage: review.usage },
      ...review.durationMs === undefined ? {} : { durationMs: review.durationMs },
      ...review.reviewFingerprint === undefined ? {} : { reviewFingerprint: review.reviewFingerprint },
      engineName: review.engine ?? job.engine.name,
      ...review.error === undefined ? {} : { error: review.error },
      findingsDigest: reviewDigest(review),
      previousHeadSha: previous?.headSha ?? null, previousBaseSha: previous?.baseRef ?? null,
      delta: delta ? { added: delta.added, removed: delta.removed, unchanged: delta.unchanged.length, changed: delta.changed,
        retargeted: previous !== undefined && previous.baseRef !== job.baseRef } : null,
      requestedBy: { ...input.requester.sessionId === undefined ? {} : { sessionId: input.requester.sessionId },
        ...input.requester.ticketId === undefined ? {} : { ticketId: input.requester.ticketId },
        ...input.requester.depth === undefined ? {} : { depth: input.requester.depth } },
      authorship: { authorTicketId: input.authorTicketId, authorLogin: this.host.agentLogin() },
      limitations: [...diffRead ? [] : ['The diff of the captured commits could not be read, so the review read the head without one'],
        ...snapshot.checksRead ? [] : ['The check evidence of the reviewed head could not be read; no CI result was considered'],
        ...snapshot.diffTruncated ? ['The pull request text was truncated to the review limit'] : []],
      // The contract's own publish gate: a salvaged, failed-parse or unverifiable review is never publishable.
      publishable: publishable(job, review, { headSha: snapshot.headSha, baseSequence: generation }),
      createdAt: now(),
    }
    const written = writeReview(this.host.store, this.host.records, record)
    // The comparison's key holds a value this version cannot read: this run's review is not stored, so it is not presented
    // as the review of that comparison. The stored value is left for a version that can read it.
    if (written.state === 'unreadable')
      throw new ReviewRefusal('record_conflict', `A stored review of ${snapshot.repository}#${snapshot.prNumber} this version cannot read already occupies this comparison; it was left untouched and this run's review is not stored`)
    return this.presented(written.record, { baseSha: snapshot.baseSha, headSha: snapshot.headSha })
  }
  /**
   * The engine identity one request reviews under: the composed engine with the configured model and effort, or the composed
   * engine itself when the deployment configures no review model.
   */
  modeled(engine: ReviewEngineConfig): ReviewEngineConfig {
    const answer = this.host.model?.()
    // No answer means the deployment configures no review model: the composed engine is the one it would have run anyway, and
    // nothing about the request changes, including the credential its engine resolves for itself. An answer that names no
    // model says the same thing, so a host need not have two ways to spell "unconfigured".
    if (answer === undefined || !('error' in answer) && answer.finderModel === '') return engine
    if ('error' in answer) throw new ReviewRefusal(MODEL_REASON, answer.error)
    const model = answer
    // The credential of a configured model is checked here, by asking the host for the variable names it would resolve, so a
    // provider no review can authenticate to fails closed before the pull request is read.
    // Only a provider this build has no credential variable for is refused here. A variable that merely holds no value yet
    // is left to the run, whose engine may authenticate another way and which refuses closed with its own sentence if it
    // cannot; refusing every request over it would break a deployment that never asked a review for a key.
    const credentials = this.host.credentials?.(model.finderModel)
    if (credentials !== undefined && 'error' in credentials) throw new ReviewRefusal(CREDENTIAL_REASON, credentials.error)
    return { ...engine, finderModel: model.finderModel, ...model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort } }
  }
  /**
   * The closed refusal a configured model or provider would produce right now, or undefined when the configuration is usable.
   * `orchestrator_review` asks it before it checks anything else, so a setting an operator has to fix is named first.
   */
  modelProblem(): { reason: 'review_model_invalid'; message: string } | undefined {
    const engine = this.host.engine()
    if (!engine) return undefined
    try { this.modeled(engine) } catch (error) {
      if (error instanceof ReviewRefusal && error.reason === MODEL_REASON) return { reason: MODEL_REASON, message: error.message }
      if (error instanceof ReviewRefusal && error.reason === CREDENTIAL_REASON) return undefined
      throw error
    }
    return undefined
  }
  /** Checks the reviewed head out beside the request, hands the engine its changed files, and releases the checkout. */
  private async run(job: ReviewJob, source: string, paths: string[]): Promise<ReviewOutcome<ReviewResult>> {
    // The worktree root is host state, created on demand so a first review never fails on a missing directory.
    const root = this.host.checkoutRoot()
    await mkdir(root, { recursive: true })
    const worktree = await mkdtemp(join(root, 'review-'))
    try {
      const head = await checkoutHead(join(worktree, 'head'), job.headSha, { path: source, headSha: job.headSha })
      // The reviewer receives copies of the files the diff changes, and only those. The pull request's title and body are
      // data the author controls: a path they name grants no read, so the copied set cannot be widened by untrusted text.
      const copied = await head.copy(paths, join(worktree, 'files'))
      return await this.host.run(job, { root: join(worktree, 'files'), paths: copied })
    } catch (error) {
      if (error instanceof ReviewGitError) throw new ReviewRefusal('evidence_unavailable', `The reviewed head could not be checked out: ${error.message}`)
      throw error
    } finally {
      await releaseHead(join(worktree, 'head'), source).catch(() => undefined)
      await rm(worktree, { recursive: true, force: true }).catch(() => undefined)
    }
  }
  /**
   * The review as it is read now, with whether it is still current on its own engine fingerprint line: its record
   * intact, its commit pair still the one the pull request holds, and no newer review of that line stored since.
   */
  presented(record: ReviewRecord, current: { baseSha: string; headSha: string }): ReviewAnswer {
    const newest = reviewsOf(this.host.store, this.host.records, record.repository, record.prNumber, record.engineFingerprint).at(0)
    const intact = recordIntact(record)
    const latest = newest === undefined || newest.headSha === record.headSha && newest.baseSequence <= record.baseSequence
    return { review: record, view: reviewView(record, newest, intact), current: currentReview(record, current, intact) && latest }
  }
}

/**
 * The reasoning effort a record keeps: the contract's own value, null when the review reported null, and nothing when it
 * reported none, because a null effort and an unset one serialize differently.
 */
const effortOf = (effort: string | null | undefined): { reasoningEffort?: ReviewJob['engine']['reasoningEffort'] | null } =>
  effort === undefined ? {} : { reasoningEffort: effort === 'low' || effort === 'medium' || effort === 'high' ? effort : null }
