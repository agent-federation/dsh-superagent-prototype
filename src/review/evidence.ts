/**
 * Read-only evidence of one pull request: the snapshot the host reads from GitHub before a review, the
 * authoring side of that work (which refuses a review the author requested itself), and the reviewed head.
 *
 * This module only reads. It names no GitHub write, no push, no merge, no comment and no checkout mutation;
 * everything it hands the reviewer is data, and the pull request text it carries is untrusted.
 */
import { z } from 'zod'
import type { Commands } from '../infra/commands.ts'
import { REVIEW_LIMITS, type ReviewJob } from './contracts.ts'

/** The read view this module needs: the deployment's GitHub command layer, whose every call is a read here. */
export type ReviewCommands = Pick<Commands, 'at'>

/** The `gh` surface a review reads: exactly these subcommands, so no write path exists here to call. */
export const REVIEW_READ_COMMANDS = ['api', 'auth'] as const
/**
 * The GitHub REST references a review reads, each a function of the pull request or of the reviewed commit: the pull
 * request, its diff, and the check evidence of the pinned head. A test checks that this closed list is every repository
 * path this module builds.
 */
export const REVIEW_READ_PATHS = ['pulls/<n>', 'pulls/<n> (with the diff accept header)', 'commits/<sha>/check-runs', 'commits/<sha>/status'] as const

/** A pull request as this module needs it: its side, the author, its head and base. */
const PullSnapshotSchema = z.looseObject({
  number: z.number().int().positive(),
  title: z.string().optional(),
  body: z.string().nullish(),
  user: z.looseObject({ login: z.string() }).nullish(),
  head: z.looseObject({ sha: z.string() }),
  base: z.looseObject({ sha: z.string().optional() }).nullish(),
  state: z.string().optional(),
  merged: z.boolean().nullish(),
})
/** What the host reads of a pull request, with the check snapshot of the same head. */
export interface PullSnapshot {
  repository: string
  prNumber: number
  headSha: string
  baseSha: string
  /** The pull request's author as GitHub reports it. */
  author: string
  title: string
  body: string
  diff: string
  diffTruncated: boolean
  /**
   * The evidence is one commit's only when it was read in one pass: the head captured before the diff and the checks
   * equals the head read after them. A snapshot is returned only then.
   */
  /** Whether the diff was read at the `headSha` this snapshot carries; false when GitHub's diff could not be read. */
  diffRead: boolean
  /** The check evidence of the pinned head, or `not read` when it could not be read. */
  checks: string
  /** Whether the checks were read at the pinned head; false is recorded in the review, never reported as passing. */
  checksRead: boolean
}

const LOWER_HEX_40 = /^[0-9a-f]{40}$/
/** The text one field keeps, and whether it was cut: the contract bounds a job, so a snapshot is never unbounded. */
export function bounded(value: string, limit = REVIEW_LIMITS.text): { text: string; truncated: boolean } {
  return value.length <= limit ? { text: value, truncated: false } : { text: value.slice(0, limit), truncated: true }
}

/**
 * Reads the evidence of one pull request through a read-only command view, bound to one head commit.
 *
 * GitHub answers the diff and the pull request for the pull request's current head, so neither is addressed by a SHA
 * captured before it. The head and base are captured, the diff and the checks are read, and the head and base are read
 * again: the evidence is of one commit only when the second read still names the captured pair. A pull request whose head
 * moved under the read is asked again, and a head still moving after that is refused rather than paired with a diff it
 * does not describe.
 */
export async function readPullEvidence(commands: ReviewCommands,
  ref: { repository: string; prNumber: number; attempts?: number }): Promise<PullSnapshot> {
  const attempts = Math.max(1, ref.attempts ?? PULL_EVIDENCE_ATTEMPTS)
  for (let attempt = 1; ; attempt++) {
    const before = await readPull(commands, ref)
    const read = await readDiff(commands, ref)
    const diff = bounded(read.text)
    const checks = await readChecks(commands, ref.repository, before.headSha)
    const after = await readPull(commands, ref)
    if (after.headSha === before.headSha && after.baseSha === before.baseSha) {
      const body = bounded(before.body)
      return {
        repository: before.repository, prNumber: ref.prNumber, headSha: before.headSha, baseSha: before.baseSha, author: before.author,
        title: before.title, body: body.text, diff: diff.text, diffTruncated: diff.truncated || body.truncated, diffRead: read.read,
        checks: checks.text, checksRead: checks.read,
      }
    }
    // The head moved under the reads, so this attempt's diff belongs to a commit that was never captured: nothing of it is used.
    if (attempt >= attempts)
      throw new ReviewRefusal('head_moved', `Pull request ${ref.repository}#${ref.prNumber} changed head while its evidence was read; request the review again`)
  }
}

/** How many times the evidence of one pull request is read before a moving head is refused. */
export const PULL_EVIDENCE_ATTEMPTS = 2

/** The pull request as one read reports it: the commits this request may be bound to, and the text it carries. */
interface PullRead { repository: string; headSha: string; baseSha: string; author: string; title: string; body: string }

/** Reads the pull request itself and pins the head and base commit it names. */
async function readPull(commands: ReviewCommands, ref: { repository: string; prNumber: number }): Promise<PullRead> {
  const pull = PullSnapshotSchema.parse(await commands.at(ref.repository).api(PullSnapshotSchema, `pulls/${ref.prNumber}`))
  const headSha = pull.head.sha.trim()
  if (!LOWER_HEX_40.test(headSha)) throw new ReviewRefusal('unknown_head', `Pull request ${ref.repository}#${ref.prNumber} has no readable head commit`)
  const baseSha = pull.base?.sha?.trim()
  if (!baseSha || !LOWER_HEX_40.test(baseSha)) throw new ReviewRefusal('unknown_head', `Pull request ${ref.repository}#${ref.prNumber} has no readable base commit`)
  if (pull.merged === true || pull.state === 'closed')
    throw new ReviewRefusal('pr_closed', `Pull request ${ref.repository}#${ref.prNumber} is not open; its review is final`)
  return { repository: ref.repository.toLowerCase(), headSha, baseSha, author: pull.user?.login ?? 'unknown', title: pull.title ?? '', body: pull.body ?? '' }
}

/** Reads the pull request's diff, and records whether GitHub answered it at all. */
async function readDiff(commands: ReviewCommands, ref: { repository: string; prNumber: number }): Promise<{ text: string; read: boolean }> {
  try {
    return { text: String(await commands.at(ref.repository).api(`pulls/${ref.prNumber}`, '-H', 'Accept: application/vnd.github.diff')), read: true }
  } catch {
    return { text: '', read: false }
  }
}

/**
 * Reads the check evidence of one commit: its check runs and its commit statuses, counted by conclusion. It is a
 * snapshot for the reviewer, never a gate, and an unreadable snapshot is recorded as not read rather than as passing.
 */
async function readChecks(commands: ReviewCommands, repository: string, headSha: string): Promise<{ text: string; read: boolean }> {
  try {
    const view = commands.at(repository)
    const runs = CheckRunsSchema.parse(await view.api(CheckRunsSchema, `commits/${headSha}/check-runs`))
    const statuses = StatusesSchema.parse(await view.api(StatusesSchema, `commits/${headSha}/status`))
    return { text: checkSummary(headSha, runs, statuses), read: true }
  } catch {
    return { text: 'not read', read: false }
  }
}

/** A page of commit check runs, of which the checks of one commit are summarized. */
const CheckRunsSchema = z.looseObject({
  total_count: z.number().int().min(0).optional(),
  check_runs: z.array(z.looseObject({
    name: z.string().optional(),
    status: z.string().optional(),
    conclusion: z.string().nullish(),
  })).optional(),
})
/** The combined commit status of one commit. */
const StatusesSchema = z.looseObject({
  state: z.string().optional(),
  total_count: z.number().int().min(0).optional(),
})
/** What the reviewer's check evidence says: which commit it describes, and the counts a reader needs. */
export function checkSummary(headSha: string, runs: z.infer<typeof CheckRunsSchema>, statuses: z.infer<typeof StatusesSchema>): string {
  const conclusions = new Map<string, number>()
  for (const run of runs.check_runs ?? []) {
    const key = run.status === 'completed' ? (run.conclusion ?? 'completed') : (run.status ?? 'unknown')
    conclusions.set(key, (conclusions.get(key) ?? 0) + 1)
  }
  const tally = [...conclusions].sort(([a], [b]) => a.localeCompare(b)).map(([name, count]) => `${name}: ${count}`).join(', ')
  const total = runs.total_count ?? runs.check_runs?.length ?? 0
  const page = runs.check_runs?.length ?? 0
  // GitHub reports the commit's total and the page read here: the counts below describe the page, never the total.
  return `checks of ${headSha}: ${total} check runs${page < total ? `, of which ${page} read` : ''}${tally ? ` (${tally})` : ''}; commit status ${statuses.state ?? 'unknown'}`
}

/** The closed reason codes a review can be refused with, before any job or record exists. */
export const REVIEW_REFUSALS = ['unknown_pr', 'unknown_head', 'pr_closed', 'head_moved', 'self_review', 'not_independent', 'ticket_mismatch', 'evidence_unavailable', 'stale',
  'record_conflict',
  // The configured review model or its provider cannot run (#299): the deployment names a model the job refuses, or a
  // provider whose key the credential store does not hold. Both are decided before the pull request's evidence is read.
  'review_model_invalid', 'review_provider_unkeyed'] as const
/** A review refusal reason. */
export type ReviewRefusalReason = (typeof REVIEW_REFUSALS)[number]
/** A refused review request: the closed code, and the sentence the caller reads. */
export class ReviewRefusal extends Error {
  constructor(readonly reason: ReviewRefusalReason, message: string) {
    super(message)
    this.name = 'ReviewRefusal'
  }
}

/** A Session that asked for a review, as DSH identifies it, and the Ticket whose worker tree it may belong to. */
export interface Requester {
  /** The requesting Session's id, such as `worker-<ticketId>` for a Worker or `orchestrator-...` for the main Session. */
  sessionId?: string
  /** The Ticket that owns the requesting Session, when the caller knows it (a Worker route always does). */
  ticketId?: string
  /** Hops from a Worker Session to the requester: 0 for a Worker itself, 1 or more for its subagents. */
  depth?: number
}

/**
 * The review an author-side Worker tree may not request: the Worker of `ticketId` itself, any of its subagents, and
 * any requester whose Ticket is the author's. The main Session and other independent Sessions pass.
 */
export function authorsOwnRequest(requester: Requester, authorTicketId: string | undefined): boolean {
  if (!authorTicketId) return false
  if (requester.ticketId !== undefined && requester.ticketId === authorTicketId) return true
  const sessionId = requester.sessionId
  return sessionId !== undefined && sessionId.startsWith('worker-') && sessionId.slice('worker-'.length) === authorTicketId
}

/**
 * The author-side facts a reviewed job carries, so a reviewer Session can later prove it is not reviewing a change it
 * wrote. They are recorded beside the job, never inside it: the job stays the engine's input.
 */
export interface ReviewAuthorship { authorSessionId?: string; authorTicketId?: string; authorLogin?: string }

/**
 * Whether a reviewer Session is independent of the change it reviews: it may not be the author's Session, a Session of
 * the author's Ticket, or a worker Session at all for a change authored by that worker's Ticket.
 */
export function independentReviewer(reviewerSessionId: string, authorship: ReviewAuthorship): boolean {
  if (authorship.authorSessionId !== undefined && reviewerSessionId === authorship.authorSessionId) return false
  const ticket = authorship.authorTicketId
  if (ticket !== undefined && reviewerSessionId.startsWith('worker-') && reviewerSessionId.slice('worker-'.length) === ticket) return false
  return true
}

/** What a review needs to run: the evidence above, the linked issue text, and the job built from both. */
export interface ReviewRequest {
  repository: string
  prNumber: number
  requester: Requester
  /** The Ticket the request comes from or names, when it names one. */
  ticketId?: string
  /** The authoring Worker's Ticket, when the pull request is bound to one. */
  authorTicketId?: string
  /** The pull request's changed files: what the reviewed head checkout is scoped to. */
  changedPaths?: string[]
}
/** The outcome of a review request: a stored review, or a refusal naming why none was produced. */
export type ReviewOutcome<T> = { ok: true; review: T; /** The engine's own output bytes, when the adapter kept them. */ raw?: string }
  | { ok: false; refusal: { reason: ReviewRefusalReason; message: string } }
