/**
 * The broker's one review-thread operation: resolving an *automated* review thread (#153).
 *
 * A Worker's argv never reaches GitHub as GraphQL. The Worker names a pull request and a root review
 * comment; this mediator derives everything else from GitHub itself with the deployment's own
 * credential, and performs exactly one constant `resolveReviewThread` mutation on the thread that owns
 * that comment. There is no caller-supplied document, variable or endpoint, so the operation cannot be
 * used as a general GraphQL proxy: the only variable the mutation sees is a thread id this host read.
 *
 * Order of decisions, each one a refusal with its own code before the next is read:
 *   1. the pull request read back from GitHub is the one the caller named and the grant allows;
 *   2. its head is the Ticket's own head, so the pull request is this Ticket's;
 *   3. the thread roots on the named comment and the root author is automated (`__typename: Bot`);
 *   4. an already resolved thread is an idempotent success and mutates nothing.
 */
import { z } from 'zod'
import { SandboxCommandError, type HostCommandResult } from './commands.ts'

/** The one task a review-thread request asks for; any other value is refused before GitHub is read. */
export const RESOLVE_REVIEW_THREAD_TASK = 'resolve-thread'

/** What the Worker names: a pull request of the grant's repository and the root review comment of its thread. */
export interface ReviewThreadRequest { task: string; pullNumber: number; commentId: number }

export interface ReviewThreadTarget {
  /** The deployment's GitHub CLI, as the deployment resolved it (an absolute path). */
  ghCli: string
  /** The grant's repository and the Ticket's head as a branch name (`agent/<ticket>`), without `refs/heads/`. */
  repository: string
  head: string
  /** Runs host `gh` under the broker's sanitized environment, with `GH_REPO` pinned to the repository. */
  run: (argv: readonly string[]) => Promise<HostCommandResult>
}

/** The outcome of one resolve attempt: what it learned from GitHub, and whether it was allowed. */
export interface ReviewThreadOutcome {
  allowed: boolean
  /** The refusal code; absent on an allowed attempt. */
  code?: string
  pullNumber: number
  commentId: number
  threadId?: string
  author?: string
  /** True when the thread was already resolved, so nothing was mutated: the idempotent success. */
  alreadyResolved?: boolean
}

/** Everything the audit row records; the refusal path fills only the fields it learned before refusing. */
export interface ReviewThreadAttempt {
  task: string
  pullNumber: number
  commentId: number
  threadId?: string
  author?: string
  alreadyResolved?: boolean
  code?: string
}

/** The fixed discovery read: one pull request's first 100 review threads, with each thread's root comment author. */
const REVIEW_THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      headRefName
      reviewThreads(first: 100) {
        totalCount
        nodes {
          id
          isResolved
          comments(first: 1) { nodes { databaseId author { login __typename } } }
        }
      }
    }
  }
}`

/** The fixed mutation: a thread id and nothing else. Not a template, so nothing can be spliced into it. */
const RESOLVE_THREAD_MUTATION = 'mutation($threadId: ID!) { resolveReviewThread(input: {threadId: $threadId}) { thread { id isResolved } } }'

const ThreadSchema = z.object({
  id: z.string().min(1),
  isResolved: z.boolean(),
  comments: z.object({ nodes: z.array(z.object({ databaseId: z.number().nullable().optional(),
    author: z.object({ login: z.string(), __typename: z.string() }).nullable().optional() })) }),
})
// The `data` key is required: a document GitHub answered with an error has no `data` at all, and reading that as
// "the pull request is absent" would turn a failed read into a decision about the thread.
const DiscoverySchema = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({
  number: z.number(), headRefName: z.string(), reviewThreads: z.object({ totalCount: z.number(), nodes: z.array(ThreadSchema) }),
}) }).nullable() }).nullable() })
const MutationSchema = z.object({ data: z.object({ resolveReviewThread: z.object({ thread: z.object({ id: z.string(), isResolved: z.boolean() }) }) }).nullable() })

/** Parses the `gh api graphql` stdout of a document, as a refusal when GitHub answered with an error or nothing. */
function graphqlResult<T>(schema: z.ZodType<T>, result: HostCommandResult, what: string): { ok: true; value: T } | { ok: false; code: string } {
  if (result.code !== 0) return { ok: false, code: `${what}_failed` }
  let parsed: unknown
  try { parsed = JSON.parse(result.stdout) } catch { return { ok: false, code: `${what}_unreadable` } }
  const checked = schema.safeParse(parsed)
  if (!checked.success) return { ok: false, code: `${what}_unreadable` }
  return { ok: true, value: checked.data }
}
const pullRequestOf = (value: z.infer<typeof DiscoverySchema>) => value.data?.repository?.pullRequest

/** True when the author GitHub reports is a bot or GitHub App, which is the only kind of thread this operation resolves. */
const automated = (typeName: string | undefined): boolean => typeName === 'Bot'

/**
 * Resolves the automated review thread whose root is `commentId`, or refuses with a code that says why.
 *
 * A refusal is reported in the return value when it is a decision about GitHub's data (another pull
 * request, a human author, a comment that roots no thread), and thrown as a `SandboxCommandError`
 * carrying GitHub's own exit status when the read or the mutation itself failed. The caller audits
 * either one, so a mutation that may have run is never reported as a policy refusal.
 */
export async function resolveReviewThread(target: ReviewThreadTarget, request: ReviewThreadRequest): Promise<ReviewThreadOutcome> {
  const attempt: ReviewThreadAttempt = { task: request.task, pullNumber: request.pullNumber, commentId: request.commentId }
  const refuse = (code: string): ReviewThreadOutcome => ({ ...attempt, allowed: false, code })
  // The protocol admits any well-formed task name so a future task needs no protocol change; this mediator serves exactly
  // one, and a name it does not serve is refused here rather than falling through to the resolve.
  if (request.task !== RESOLVE_REVIEW_THREAD_TASK) return refuse('review_thread_task_unknown')
  const [owner, name] = target.repository.split('/') as [string, string]
  const found = graphqlResult(DiscoverySchema, await target.run([target.ghCli, 'api', 'graphql',
    '-f', `query=${REVIEW_THREADS_QUERY}`,
    '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${request.pullNumber}`]), 'review_threads')
  if (!found.ok) throw new SandboxCommandError(found.code, 'The review threads of this pull request could not be read')
  const pull = pullRequestOf(found.value)
  if (!pull) return refuse('review_thread_unavailable')
  // The pull request GitHub answered with must be the one asked for; the number is echoed so a redirect or a
  // stale read cannot resolve a thread on another pull request.
  if (pull.number !== request.pullNumber) return refuse('review_thread_mismatch')
  if (pull.headRefName !== target.head) return refuse('review_thread_not_ticket_head')
  const { nodes, totalCount } = pull.reviewThreads
  // A thread list that does not hold every thread is not evidence about this comment: a thread beyond the page
  // would read as "the comment roots none", and refusing on absence would be a guess.
  if (totalCount > nodes.length) return refuse('review_thread_unscanned')
  const thread = nodes.find(node => node.comments.nodes[0]?.databaseId === request.commentId)
  if (!thread) return refuse('review_thread_not_found')
  const root = thread.comments.nodes[0]!
  attempt.threadId = thread.id
  if (root.author) attempt.author = root.author.login
  // Automated means what GitHub says it is. The login suffix cannot decide it: an App's login carries no `[bot]`,
  // and a review bot running under a regular user account is not a bot to GitHub.
  if (!automated(root.author?.__typename)) return refuse('review_thread_human_author')
  if (thread.isResolved) return { ...attempt, allowed: true, alreadyResolved: true, threadId: thread.id, pullNumber: request.pullNumber, commentId: request.commentId, author: attempt.author! }
  const resolved = graphqlResult(MutationSchema, await target.run([target.ghCli, 'api', 'graphql',
    '-f', `query=${RESOLVE_THREAD_MUTATION}`, '-f', `threadId=${thread.id}`]), 'review_thread_resolve')
  if (!resolved.ok) throw new SandboxCommandError(resolved.code, 'GitHub did not confirm the review thread resolve')
  const answered = resolved.value.data?.resolveReviewThread.thread
  if (!answered || answered.id !== thread.id || !answered.isResolved) throw new SandboxCommandError('review_thread_unconfirmed', 'GitHub answered the resolve without the resolved thread')
  return { ...attempt, allowed: true, alreadyResolved: false, threadId: thread.id, pullNumber: request.pullNumber, commentId: request.commentId, author: attempt.author! }
}

/**
 * The audit row of one attempt, as the broker appends it: the pull request, the root comment, the thread and its
 * author the host read, and the refusal code. It names no token and no caller-supplied text.
 */
export function auditDetailOf(outcome: ReviewThreadOutcome): string {
  const fields = [`task=${RESOLVE_REVIEW_THREAD_TASK}`, `pull=${outcome.pullNumber}`, `comment=${outcome.commentId}`,
    ...outcome.threadId ? [`thread=${outcome.threadId}`] : [], ...outcome.author ? [`author=${outcome.author}`] : [],
    ...outcome.code ? [`code=${outcome.code}`] : outcome.allowed ? [`already=${outcome.alreadyResolved === true}`] : []]
  return `review_thread ${fields.join(' ')}`
}

/** The error code a refused attempt is reported and audited as: the refusal itself, never a generic one. */
export const reviewThreadRefusal = (outcome: ReviewThreadOutcome): string => outcome.code ?? 'review_thread_refused'

/** Reads a `review.thread` outcome back from the operation's stdout, refusing anything that is not one. */
export function parseReviewThreadOutcome(text: string): ReviewThreadOutcome | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined }
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.allowed !== 'boolean' || typeof record.pullNumber !== 'number' || typeof record.commentId !== 'number') return undefined
  return { allowed: record.allowed, pullNumber: record.pullNumber, commentId: record.commentId,
    ...typeof record.code === 'string' ? { code: record.code } : {},
    ...typeof record.threadId === 'string' ? { threadId: record.threadId } : {},
    ...typeof record.author === 'string' ? { author: record.author } : {},
    ...typeof record.alreadyResolved === 'boolean' ? { alreadyResolved: record.alreadyResolved } : {} }
}
