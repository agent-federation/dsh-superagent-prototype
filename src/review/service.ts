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
import { parseReviewJob, publishable, reviewEngineFingerprint, reviewJobKey, reviewJobKeyText, type ReviewJob, type ReviewResult } from './contracts.ts'
import { reviewDelta } from './delta.ts'
import {
  ReviewRefusal, authorsOwnRequest, bounded, independentReviewer, readPullEvidence, type Requester, type ReviewCommands, type ReviewOutcome,
} from './evidence.ts'
import { ReviewGitError, checkoutHead, git, releaseHead, type CheckoutSource } from './head.ts'
import { normalized, readReviewRecord, recordIntact, reviewDigest, reviewsOf, writeReview, type ReviewKeyFamily, type ReviewRecord, type ReviewRecordStore } from './records.ts'
import { currentReview, reviewView, type ReviewView } from './view.ts'

/** The budget every review runs with. */
export const REVIEW_BUDGET = { timeoutMs: 900_000, maxTokens: 200_000 } as const
/** The graph the reviewed head is handed as: a source root the review runtime builds from, never a prebuilt artifact. */
export const REVIEW_GRAPH_ROOT = 'review-head'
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
  /** The read-only GitHub command layer a request's evidence is read through. */
  commands(): ReviewCommands
  /** The deployment's GitHub login, the account an agent pull request is authored by. */
  agentLogin(): string
  /** The configured engine, or undefined while reviews are not configured. */
  engine(): ReviewEngineConfig | undefined
  /** The reviewed head's checkout source, or undefined while no repository checkout is configured. */
  checkout(): CheckoutSource | undefined
  checkoutRoot(): string
  /** Runs the review engine on `job` with the changed files of its reviewed head in `head.root`. */
  run(job: ReviewJob, head: { root: string; paths: string[] }): Promise<ReviewOutcome<ReviewResult>>
  now?(): string
}
/** The review as a caller reads it, with whether it is still the review of the pull request's head. */
export interface ReviewAnswer { review: ReviewRecord; view: ReviewView; current: boolean }

/** The files a diff changes, as its `+++ b/<path>` lines name them. */
export function changedPaths(diff: string): string[] {
  const kept = new Set<string>()
  for (const line of diff.split('\n')) {
    const added = /^\+\+\+ b\/(.+?)\s*$/.exec(line)
    if (added) kept.add(added[1]!)
  }
  return [...kept]
}

/** The engine of a job, as the job reads it back, so a fingerprint taken before a job exists matches the job's own. */
function engineOf(engine: ReviewEngineConfig): ReviewJob['engine'] {
  return { name: engine.name,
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
 * The pull request's generation: how many commits its head carries beyond its base, as `rev-list --count` reports it.
 *
 * The command stays inside the review's read-only git set and prints only a count. A base git does not hold, or a range it
 * cannot walk, yields undefined rather than a guessed number, because an unproven generation cannot bind a review.
 */
export async function baseSequenceOf(repositoryPath: string, headSha: string, baseSha: string): Promise<number | undefined> {
  try {
    const count = Number((await git(repositoryPath, ['rev-list', '--count', `${baseSha}..${headSha}`])).trim())
    return Number.isInteger(count) && count >= 0 ? count : undefined
  } catch (error) {
    if (error instanceof ReviewGitError) return undefined
    throw error
  }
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
      throw error
    }
  }
  /** The engine reviews run with, or undefined while reviews are not configured. */
  configuredEngine(): ReviewEngineConfig | undefined {
    return this.host.engine()
  }
  /**
   * The stored review of one head, when there is one. It is current when no newer review of the same pull request is
   * stored, and an intact record when its findings still match its digest.
   */
  stored(repository: string, prNumber: number, headSha: string, engine: ReviewEngineConfig): ReviewAnswer | undefined {
    const key = reviewJobKeyText({ repository: repository.toLowerCase(), prNumber, headSha, engineFingerprint: reviewEngineFingerprint(engineOf(engine)) })
    const record = readReviewRecord(this.host.store, this.host.records, key)
    if (!record) return undefined
    const newest = reviewsOf(this.host.store, this.host.records, record.repository, record.prNumber, record.engineFingerprint).at(0)
    const intact = recordIntact(record)
    return { review: record, view: reviewView(record, newest, intact), current: intact && (newest === undefined || newest.headSha === record.headSha) }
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
    const engine = this.host.engine()
    if (!engine) throw new ReviewRefusal('evidence_unavailable', 'Reviews are not configured on this deployment')
    const source = this.host.checkout()
    if (!source) throw new ReviewRefusal('evidence_unavailable', 'No repository checkout is configured for reviews')
    const snapshot = await readPullEvidence(this.host.commands(), { repository: input.repository, prNumber: input.prNumber })
    // A review covers the agent's own pull request: one authored by anyone else is not this workflow's to review.
    if (snapshot.author.toLowerCase() !== this.host.agentLogin().toLowerCase())
      throw new ReviewRefusal('ticket_mismatch', `Pull request ${input.repository}#${input.prNumber} is not authored by ${this.host.agentLogin()}`)
    // The same head under the same engine is the same review: it is read back, never produced again.
    const stored = this.stored(snapshot.repository, snapshot.prNumber, snapshot.headSha, engine)
    if (stored) return stored
    const baseSequence = await baseSequenceOf(source.path, snapshot.headSha, snapshot.baseSha)
    if (baseSequence === undefined)
      throw new ReviewRefusal('unknown_head', 'The reviewed head has no known generation, so a review of it could not be bound to one')
    const job = reviewJobOf({ repository: snapshot.repository, prNumber: snapshot.prNumber, headSha: snapshot.headSha, baseSha: snapshot.baseSha,
      baseSequence, diff: snapshot.diff, issue: [snapshot.title, snapshot.body].filter(Boolean).join('\n\n'), checks: snapshot.checks, engine })
    const outcome = await this.run(job, source.path, changedPaths(snapshot.diff))
    // A refused run produces no review: nothing is stored, so no partial or unbound result can be read back later.
    if (!outcome.ok) throw new ReviewRefusal('evidence_unavailable', outcome.refusal.message)
    const fingerprint = reviewEngineFingerprint(job.engine)
    const previous = reviewsOf(this.host.store, this.host.records, job.repository, job.prNumber, fingerprint)
      .filter(record => record.baseSequence < baseSequence).at(0)
    // A run's result is normalized to the form a stored review reads back as, so its digest is reproducible.
    const review = normalized(outcome.review)
    const delta = previous ? reviewDelta(previous.headSha, previous.findings, job.headSha, review.findings) : undefined
    const record: ReviewRecord = {
      jobId: job.jobId!, key: reviewJobKeyText(reviewJobKey(job)), repository: job.repository, prNumber: job.prNumber,
      baseRef: job.baseRef, baseSequence, headSha: job.headSha, engineFingerprint: fingerprint, engine: 'guardian',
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
      previousHeadSha: previous?.headSha ?? null,
      delta: delta ? { added: delta.added, removed: delta.removed, unchanged: delta.unchanged.length, changed: delta.changed } : null,
      requestedBy: { ...input.requester.sessionId === undefined ? {} : { sessionId: input.requester.sessionId },
        ...input.requester.ticketId === undefined ? {} : { ticketId: input.requester.ticketId },
        ...input.requester.depth === undefined ? {} : { depth: input.requester.depth } },
      authorship: { authorTicketId: input.authorTicketId, authorLogin: this.host.agentLogin() },
      limitations: [...snapshot.diffRead ? [] : ['The pull request diff could not be read, so the review read the head without it'],
        ...snapshot.diffTruncated ? ['The pull request text was truncated to the review limit'] : []],
      // The contract's own publish gate: a salvaged, failed-parse or unverifiable review is never publishable.
      publishable: publishable(job, review, { headSha: snapshot.headSha, baseSequence }),
      createdAt: (this.host.now ?? (() => new Date().toISOString()))(),
    }
    return this.presented(writeReview(this.host.store, this.host.records, record), snapshot.headSha)
  }
  /** Checks the reviewed head out beside the request, hands the engine its changed files, and releases the checkout. */
  private async run(job: ReviewJob, source: string, paths: string[]): Promise<ReviewOutcome<ReviewResult>> {
    // The worktree root is host state, created on demand so a first review never fails on a missing directory.
    const root = this.host.checkoutRoot()
    await mkdir(root, { recursive: true })
    const worktree = await mkdtemp(join(root, 'review-'))
    try {
      const head = await checkoutHead(join(worktree, 'head'), job.headSha, { path: source, headSha: job.headSha })
      // The reviewer receives copies of the changed files of the head: nothing of the host's working tree is exposed.
      const copied = await head.copy([...paths, ...filesOf(job.issue)], join(worktree, 'files'))
      return await this.host.run(job, { root: join(worktree, 'files'), paths: copied })
    } catch (error) {
      if (error instanceof ReviewGitError) throw new ReviewRefusal('evidence_unavailable', `The reviewed head could not be checked out: ${error.message}`)
      throw error
    } finally {
      await releaseHead(join(worktree, 'head'), source).catch(() => undefined)
      await rm(worktree, { recursive: true, force: true }).catch(() => undefined)
    }
  }
  /** The review as it is read now, with whether it is still the review of the pull request's head. */
  presented(record: ReviewRecord, currentHeadSha: string): ReviewAnswer {
    const newest = reviewsOf(this.host.store, this.host.records, record.repository, record.prNumber, record.engineFingerprint).at(0)
    const intact = recordIntact(record)
    return { review: record, view: reviewView(record, newest, intact), current: currentReview(record, currentHeadSha, intact) }
  }
}

/** Whether a value is a repository path a review copies (no absolute path, no traversal). */
const isPath = (value: string): boolean => value !== '' && !value.startsWith('/') && !value.includes('\\') && !value.split('/').includes('..')
/** The repository paths an issue or pull request body names, so a reviewer can read the files it discusses. */
export function filesOf(text: string | undefined): string[] {
  if (!text) return []
  const found = new Set<string>()
  for (const match of text.matchAll(/(?:^|[\s(`'"[<])((?:docs|src|tests|prompts|scripts|skills|locale)\/[A-Za-z0-9_./-]*[A-Za-z0-9_/-])/g))
    if (isPath(match[1]!)) found.add(match[1]!)
  return [...found]
}

/**
 * The reasoning effort a record keeps: the contract's own value, null when the review reported null, and nothing when it
 * reported none, because a null effort and an unset one serialize differently.
 */
const effortOf = (effort: string | null | undefined): { reasoningEffort?: ReviewJob['engine']['reasoningEffort'] | null } =>
  effort === undefined ? {} : { reasoningEffort: effort === 'low' || effort === 'medium' || effort === 'high' ? effort : null }
