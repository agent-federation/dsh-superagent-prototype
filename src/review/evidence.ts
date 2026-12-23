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
 * The GitHub REST references a review reads, each as a function of the pull request: the pull request itself and
 * its diff. A test checks that this closed list is the only repository path this module builds.
 */
export const REVIEW_READ_PATHS = ['pulls/<n>', 'pulls/<n> (with the diff accept header)'] as const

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
  /** Whether the diff was read at the `headSha` this snapshot carries; false when GitHub's diff could not be read. */
  diffRead: boolean
  checks: string
}

const LOWER_HEX_40 = /^[0-9a-f]{40}$/
/** The text one field keeps, and whether it was cut: the contract bounds a job, so a snapshot is never unbounded. */
export function bounded(value: string, limit = REVIEW_LIMITS.text): { text: string; truncated: boolean } {
  return value.length <= limit ? { text: value, truncated: false } : { text: value.slice(0, limit), truncated: true }
}

/**
 * Reads the evidence of one pull request through a read-only command view.
 * The head is read from the pull request itself, so the job pins a commit rather than a moving branch.
 */
export async function readPullEvidence(commands: ReviewCommands,
  ref: { repository: string; prNumber: number }): Promise<PullSnapshot> {
  const pull = PullSnapshotSchema.parse(await commands.at(ref.repository).api(PullSnapshotSchema, `pulls/${ref.prNumber}`))
  const headSha = pull.head.sha.trim()
  if (!LOWER_HEX_40.test(headSha)) throw new ReviewRefusal('unknown_head', `Pull request ${ref.repository}#${ref.prNumber} has no readable head commit`)
  const baseSha = pull.base?.sha?.trim()
  if (!baseSha || !LOWER_HEX_40.test(baseSha)) throw new ReviewRefusal('unknown_head', `Pull request ${ref.repository}#${ref.prNumber} has no readable base commit`)
  if (pull.merged === true || pull.state === 'closed')
    throw new ReviewRefusal('pr_closed', `Pull request ${ref.repository}#${ref.prNumber} is not open; its review is final`)
  // The diff is read at the head this snapshot names: a diff for another commit is not this pull request's evidence.
  let diff = '', diffRead = false
  try {
    diff = String(await commands.at(ref.repository).api(`pulls/${ref.prNumber}`, '-H', 'Accept: application/vnd.github.diff'))
    diffRead = true
  } catch { diffRead = false }
  const diffText = bounded(diff)
  const body = bounded(pull.body ?? '')
  return {
    repository: ref.repository.toLowerCase(), prNumber: ref.prNumber, headSha, baseSha,
    author: pull.user?.login ?? 'unknown', title: pull.title ?? '', body: body.text,
    diff: diffText.text, diffTruncated: diffText.truncated || body.truncated, diffRead,
    // Checks are a snapshot the reviewer reads, never a gate: an unreadable snapshot is recorded as such.
    checks: 'not read',
  }
}

/** The closed reason codes a review can be refused with, before any job or record exists. */
export const REVIEW_REFUSALS = ['unknown_pr', 'unknown_head', 'pr_closed', 'self_review', 'not_independent', 'ticket_mismatch', 'evidence_unavailable', 'stale'] as const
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
export type ReviewOutcome<T> = { ok: true; review: T } | { ok: false; refusal: { reason: ReviewRefusalReason; message: string } }
