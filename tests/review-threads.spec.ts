import { describe, expect, it, vi } from 'vitest'
import { resolveAutomatedReviewThread } from '../src/app/tools/review-threads.ts'
import type { Commands } from '../src/infra/commands.ts'

const thread = (overrides: Record<string, unknown> = {}) => ({
  data: { repository: { pullRequest: { reviewThreads: { nodes: [{
    id: 'PRRT_kwDOVki_Fs7IK7sv', isResolved: false,
    comments: { nodes: [{ databaseId: 5034505027, author: { login: 'gemini-code-assist[bot]', type: 'Bot' } }] },
    ...overrides,
  }] } } } },
})
const commands = (...responses: unknown[]) => {
  const gh = vi.fn(async () => responses.shift())
  return { gh } as unknown as Pick<Commands, 'gh'> & { gh: typeof gh }
}

describe('automated review-thread resolution', () => {
  it('finds the thread by its root comment and resolves it through GraphQL', async () => {
    const gh = commands(thread(), { data: { resolveReviewThread: { thread: { id: 'PRRT_kwDOVki_Fs7IK7sv', isResolved: true } } } })
    await expect(resolveAutomatedReviewThread(gh, { repository: 'acme/widgets', number: 7 }, 5034505027))
      .resolves.toEqual({ thread_id: 'PRRT_kwDOVki_Fs7IK7sv', resolved: true, already: false })
    expect(gh.gh).toHaveBeenCalledTimes(2)
    expect(gh.gh).toHaveBeenLastCalledWith(expect.arrayContaining(['api', 'graphql', '-f', 'threadId=PRRT_kwDOVki_Fs7IK7sv']))
  })

  it('does not resolve a human finding', async () => {
    const gh = commands(thread({ comments: { nodes: [{ databaseId: 7, author: { login: 'alice', type: 'User' } }] } }))
    await expect(resolveAutomatedReviewThread(gh, { repository: 'acme/widgets', number: 7 }, 7))
      .rejects.toThrow('from a human')
    expect(gh.gh).toHaveBeenCalledTimes(1)
  })

  it('is idempotent for an already resolved thread and refuses an unknown comment', async () => {
    const already = commands(thread({ isResolved: true }))
    await expect(resolveAutomatedReviewThread(already, { repository: 'acme/widgets', number: 7 }, 5034505027))
      .resolves.toEqual({ thread_id: 'PRRT_kwDOVki_Fs7IK7sv', resolved: true, already: true })
    expect(already.gh).toHaveBeenCalledTimes(1)
    const missing = commands(thread())
    await expect(resolveAutomatedReviewThread(missing, { repository: 'acme/widgets', number: 7 }, 1))
      .rejects.toThrow('was not found')
  })

  it('fails closed when GitHub returns unreadable threads or does not confirm the mutation', async () => {
    await expect(resolveAutomatedReviewThread(commands({}), { repository: 'acme/widgets', number: 7 }, 7))
      .rejects.toThrow('no readable review threads')
    const unresolved = commands(thread(), { data: { resolveReviewThread: { thread: { id: 'PRRT_kwDOVki_Fs7IK7sv', isResolved: false } } } })
    await expect(resolveAutomatedReviewThread(unresolved, { repository: 'acme/widgets', number: 7 }, 5034505027))
      .rejects.toThrow('did not confirm')
  })
})
