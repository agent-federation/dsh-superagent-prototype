import { describe, expect, it } from 'vitest'
import { executorTools } from '../src/app/tools/executor.ts'
import { SandboxCommandError, type HostCommandResult } from '../src/sandbox/commands.ts'
import { auditDetailOf, parseReviewThreadOutcome, resolveReviewThread, reviewThreadRefusal, type ReviewThreadTarget } from '../src/sandbox/review-threads.ts'
import { testTicket } from './fixtures/ticket.ts'

const REPO = 'owner/name'
const HEAD = 'agent/fix-it'
const PULL = 42
const BOT_ROOT = 9001
const HUMAN_ROOT = 9002
const REPLY = 9003

const thread = (options: { id: string; root: number; type: string | null; login?: string; resolved?: boolean }) => ({
  id: options.id, isResolved: options.resolved ?? false,
  comments: { nodes: [options.type === null ? { databaseId: options.root, author: null }
    : { databaseId: options.root, author: { login: options.login ?? 'gemini-code-assist', __typename: options.type } }] },
})
const DISCOVERY = {
  data: { repository: { pullRequest: { number: PULL, headRefName: HEAD, reviewThreads: { totalCount: 3, nodes: [
    thread({ id: 'PRRT_bot', root: BOT_ROOT, type: 'Bot' }),
    thread({ id: 'PRRT_human', root: HUMAN_ROOT, type: 'User', login: 'carol' }),
    thread({ id: 'PRRT_resolved', root: 9004, type: 'Bot', resolved: true }),
  ] } } } },
}
/** A host `gh` that answers the discovery read and the mutation, and records every argv it was given. */
function fakeGh(options: { discovery?: unknown; mutation?: unknown; discoveryCode?: number; mutationCode?: number } = {}) {
  const calls: string[][] = []
  /** Set once a discovery answer was chosen, so an explicit `undefined` or `null` is an answer and not "use the default". */
  const answered = 'discovery' in options
  const run = async (argv: readonly string[]): Promise<HostCommandResult> => {
    calls.push([...argv])
    // The discovery read is the only document that names `reviewThreads`; nothing else in this mediator does.
    if (argv.some(arg => arg.startsWith('query=') && arg.includes('reviewThreads')))
      return { code: options.discoveryCode ?? 0, stdout: JSON.stringify(answered ? options.discovery : DISCOVERY), stderr: '' }
    if (argv.some(arg => arg.startsWith('query=mutation(')))
      return { code: options.mutationCode ?? 0,
        stdout: JSON.stringify(options.mutation ?? { data: { resolveReviewThread: { thread: { id: 'PRRT_bot', isResolved: true } } } }), stderr: '' }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }
  const target: ReviewThreadTarget = { ghCli: '/usr/bin/gh-agent', repository: REPO, head: HEAD, run }
  return { calls, target, mutations: () => calls.filter(argv => argv.some(arg => arg.startsWith('query=mutation('))) }
}

describe('the broker review-thread resolve (#153)', () => {
  it('resolves an automated thread rooted at the named comment with one constant mutation', async () => {
    const gh = fakeGh()
    const outcome = await resolveReviewThread(gh.target, { task: 'resolve-thread', pullNumber: PULL, commentId: BOT_ROOT })
    expect(outcome).toMatchObject({ allowed: true, alreadyResolved: false, threadId: 'PRRT_bot', author: 'gemini-code-assist', pullNumber: PULL, commentId: BOT_ROOT })
    // Exactly one mutation, and the only value that varies is the thread id the host read.
    expect(gh.mutations()).toHaveLength(1)
    const mutation = gh.mutations()[0]!
    expect(mutation).toEqual(['/usr/bin/gh-agent', 'api', 'graphql', '-f',
      'query=mutation($threadId: ID!) { resolveReviewThread(input: {threadId: $threadId}) { thread { id isResolved } } }', '-f', 'threadId=PRRT_bot'])
    // The discovery read names the grant's repository and the requested pull request, and selects the author's type.
    expect(gh.calls[0]!.slice(0, 3)).toEqual(['/usr/bin/gh-agent', 'api', 'graphql'])
    expect(gh.calls[0]).toEqual(expect.arrayContaining(['owner=owner', 'name=name', 'number=42']))
    expect(gh.calls[0]!.find(arg => arg.startsWith('query='))).toContain('__typename')
  })

  it('refuses a task it does not serve before GitHub is read at all', async () => {
    const gh = fakeGh()
    const outcome = await resolveReviewThread(gh.target, { task: 'delete-thread', pullNumber: PULL, commentId: BOT_ROOT })
    expect(outcome).toMatchObject({ allowed: false, code: 'review_thread_task_unknown' })
    expect(gh.calls).toEqual([])
  })

  it('refuses a human-authored thread before any mutation and says which thread was looked at', async () => {
    const gh = fakeGh()
    const outcome = await resolveReviewThread(gh.target, { task: 'resolve-thread', pullNumber: PULL, commentId: HUMAN_ROOT })
    expect(outcome).toMatchObject({ allowed: false, code: 'review_thread_human_author', author: 'carol', threadId: 'PRRT_human' })
    expect(gh.mutations()).toEqual([])
  })

  it('refuses a comment that roots no thread, which is what an issue or review-summary comment is here', async () => {
    const gh = fakeGh()
    const outcome = await resolveReviewThread(gh.target, { task: 'resolve-thread', pullNumber: PULL, commentId: REPLY })
    expect(outcome).toMatchObject({ allowed: false, code: 'review_thread_not_found' })
    expect(gh.mutations()).toEqual([])
  })

  it('refuses a thread whose root comment carries no author, rather than guessing it is automated', async () => {
    const gh = fakeGh({ discovery: { data: { repository: { pullRequest: { number: PULL, headRefName: HEAD, reviewThreads: { totalCount: 1,
      nodes: [thread({ id: 'PRRT_anon', root: BOT_ROOT, type: null })] } } } } } })
    expect(await resolveReviewThread(gh.target, { task: 'resolve-thread', pullNumber: PULL, commentId: BOT_ROOT }))
      .toMatchObject({ allowed: false, code: 'review_thread_human_author' })
    expect(gh.mutations()).toEqual([])
  })

  it('treats a regular account a review bot runs under as human: a `User` typename is not a bot to GitHub', async () => {
    const gh = fakeGh({ discovery: { data: { repository: { pullRequest: { number: PULL, headRefName: HEAD, reviewThreads: { totalCount: 1,
      nodes: [thread({ id: 'PRRT_sonar', root: BOT_ROOT, type: 'User', login: 'sonarcloud' })] } } } } } })
    expect(await resolveReviewThread(gh.target, { task: 'resolve-thread', pullNumber: PULL, commentId: BOT_ROOT }))
      .toMatchObject({ allowed: false, code: 'review_thread_human_author', author: 'sonarcloud' })
    expect(gh.mutations()).toEqual([])
  })

  it('is idempotent: an already resolved thread mutates nothing and reports alreadyResolved', async () => {
    const gh = fakeGh()
    const outcome = await resolveReviewThread(gh.target, { task: 'resolve-thread', pullNumber: PULL, commentId: 9004 })
    expect(outcome).toMatchObject({ allowed: true, alreadyResolved: true, threadId: 'PRRT_resolved' })
    expect(gh.mutations()).toEqual([])
  })

  it('refuses a pull request whose head is not the Ticket head, so another PR is never touched', async () => {
    const gh = fakeGh({ discovery: { data: { repository: { pullRequest: { number: PULL, headRefName: 'someone/else', reviewThreads: { totalCount: 1,
      nodes: [thread({ id: 'PRRT_bot', root: BOT_ROOT, type: 'Bot' })] } } } } } })
    expect(await resolveReviewThread(gh.target, { task: 'resolve-thread', pullNumber: PULL, commentId: BOT_ROOT }))
      .toMatchObject({ allowed: false, code: 'review_thread_not_ticket_head' })
    expect(gh.mutations()).toEqual([])
  })

  it('refuses a pull request GitHub answered with a different number, and a missing pull request', async () => {
    const other = fakeGh({ discovery: { data: { repository: { pullRequest: { number: 43, headRefName: HEAD, reviewThreads: { totalCount: 0, nodes: [] } } } } } })
    expect(await resolveReviewThread(other.target, { task: 'resolve-thread', pullNumber: PULL, commentId: BOT_ROOT }))
      .toMatchObject({ allowed: false, code: 'review_thread_mismatch' })
    const missing = fakeGh({ discovery: { data: null } })
    expect(await resolveReviewThread(missing.target, { task: 'resolve-thread', pullNumber: PULL, commentId: BOT_ROOT }))
      .toMatchObject({ allowed: false, code: 'review_thread_unavailable' })
    expect([...other.mutations(), ...missing.mutations()]).toEqual([])
  })

  it('refuses when the read did not scan every thread, instead of reading absence as "no thread"', async () => {
    const truncated = { data: { repository: { pullRequest: { number: PULL, headRefName: HEAD, reviewThreads: { totalCount: 150,
      nodes: [thread({ id: 'PRRT_bot', root: BOT_ROOT, type: 'Bot' })] } } } } }
    const gh = fakeGh({ discovery: truncated })
    expect(await resolveReviewThread(gh.target, { task: 'resolve-thread', pullNumber: PULL, commentId: HUMAN_ROOT }))
      .toMatchObject({ allowed: false, code: 'review_thread_unscanned' })
    expect(gh.mutations()).toEqual([])
  })

  it('reports a failed or malformed read and an unconfirmed mutation as errors, never as a policy refusal', async () => {
    // A non-zero exit, and a document GitHub declined to serve, are both read failures rather than decisions.
    for (const gh of [fakeGh({ discoveryCode: 1 }), fakeGh({ discoveryCode: 0, discovery: { errors: [{ message: 'nope' }] } })]) {
      await expect(resolveReviewThread(gh.target, { task: 'resolve-thread', pullNumber: PULL, commentId: BOT_ROOT }))
        .rejects.toBeInstanceOf(SandboxCommandError)
      expect(gh.mutations()).toEqual([])
    }
    // The mutation ran but GitHub did not confirm it: that is the one case that must never look like a refusal.
    for (const mutation of [{ mutationCode: 1 }, { mutation: { data: { resolveReviewThread: { thread: { id: 'PRRT_bot', isResolved: false } } } } },
      { mutation: { data: null } }]) {
      await expect(resolveReviewThread(fakeGh(mutation).target, { task: 'resolve-thread', pullNumber: PULL, commentId: BOT_ROOT }))
        .rejects.toMatchObject({ code: expect.stringMatching(/^review_thread_(resolve_failed|unconfirmed)$/) })
    }
  })

  it('formats the audit row and the reported code from the outcome alone', () => {
    expect(auditDetailOf({ allowed: true, pullNumber: PULL, commentId: BOT_ROOT, threadId: 'PRRT_bot', author: 'gemini-code-assist', alreadyResolved: false }))
      .toBe('review_thread task=resolve-thread pull=42 comment=9001 thread=PRRT_bot author=gemini-code-assist already=false')
    expect(reviewThreadRefusal({ allowed: false, code: 'review_thread_human_author', pullNumber: PULL, commentId: HUMAN_ROOT })).toBe('review_thread_human_author')
    expect(reviewThreadRefusal({ allowed: false, pullNumber: PULL, commentId: HUMAN_ROOT })).toBe('review_thread_refused')
    expect(parseReviewThreadOutcome(JSON.stringify({ allowed: true, pullNumber: PULL, commentId: BOT_ROOT, threadId: 'PRRT_bot', author: 'x', alreadyResolved: true })))
      .toEqual({ allowed: true, pullNumber: PULL, commentId: BOT_ROOT, threadId: 'PRRT_bot', author: 'x', alreadyResolved: true })
    expect(parseReviewThreadOutcome('not json')).toBeUndefined()
    expect(parseReviewThreadOutcome(JSON.stringify({ allowed: 'yes' }))).toBeUndefined()
  })
})


describe('the Executor Session tool that reaches the operation (#153)', () => {
  /** A host with just the seams the review-thread tool reads; anything else it touches would throw. */
  const tools = (reviewThreads: Parameters<typeof executorTools>[0]['reviewThreads']) =>
    executorTools({ reviewThreads, github: { deployment: { github: { login: 'it-start' } } } } as unknown as Parameters<typeof executorTools>[0],
      testTicket('t1', '/tmp/t1')).find(tool => tool.name === 'orchestrator_review_resolve')
  const tool = tools({ brokerConnection: () => ({ socketPath: '/run/b.sock', capabilityPath: '/run/cap' }),
    resolve: async () => ({ code: 0, stdout: '{}', stderr: '', outcome: { allowed: true, pullNumber: 7, commentId: 501, threadId: 'PRRT_bot', author: 'gemini-code-assist', alreadyResolved: false } }) })

  it('is offered only where a broker exists, and its schema names a pull request and a comment and nothing else', () => {
    expect(tools(undefined)).toBeUndefined()
    expect(tool).toBeDefined()
    // No argv, document, repository, head or token is an argument: the tool cannot name anything the host does not derive.
    const shape = (tool!.schema as unknown as { shape: Record<string, unknown> }).shape
    expect(Object.keys(shape).sort()).toEqual(['comment_id', 'pr_number'])
    expect(JSON.stringify(shape)).not.toMatch(/graphql|argv|repository|token/i)
  })

  it('reports what the broker decided, including a refusal the broker allowed-then-refused', async () => {
    if (!tool) throw new Error('the tool must exist')
    expect(await tool.execute({ pr_number: 7, comment_id: 501 }, new AbortController().signal))
      .toMatchObject({ resolved: true, allowed: true, threadId: 'PRRT_bot', alreadyResolved: false })
    const refused = tools({ brokerConnection: () => ({ socketPath: '/run/b.sock', capabilityPath: '/run/cap' }),
      resolve: async () => ({ code: 1, stdout: '{}', stderr: '',
        outcome: { allowed: false, code: 'review_thread_human_author', pullNumber: 7, commentId: 502, author: 'carol' } }) })!
    expect(await refused.execute({ pr_number: 7, comment_id: 502 }, new AbortController().signal))
      .toMatchObject({ resolved: false, code: 'review_thread_human_author', author: 'carol' })
  })

  it('says no sandbox broker exists instead of reaching GitHub itself', async () => {
    const noSandbox = tools({ brokerConnection: () => undefined, resolve: async () => { throw new Error('must not be called') } })!
    expect(await noSandbox.execute({ pr_number: 7, comment_id: 501 }, new AbortController().signal)).toMatchObject({ resolved: false, code: 'no_sandbox' })
  })
})
