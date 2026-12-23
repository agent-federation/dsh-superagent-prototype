/** Host-side resolution of one automated review thread, addressed by the root review-comment id a Worker already read. */
import { z } from 'zod'
import type { Commands } from '../../infra/commands.ts'
import { isHumanLogin } from '../../sources/github-trigger.ts'

const ReviewThreadsSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        reviewThreads: z.object({
          nodes: z.array(z.object({
            id: z.string().min(1),
            isResolved: z.boolean(),
            comments: z.object({
              nodes: z.array(z.object({
                databaseId: z.number().int().positive(),
                author: z.object({ login: z.string(), type: z.string().optional() }),
              }).loose()),
            }),
          }).loose()),
        }),
      }),
    }),
  }),
})
const ResolveSchema = z.object({
  data: z.object({
    resolveReviewThread: z.object({
      thread: z.object({ id: z.string().min(1), isResolved: z.boolean() }),
    }),
  }),
})
const THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    pullRequest(number:$number){
      reviewThreads(first:100){
        nodes{id isResolved comments(first:1){nodes{databaseId author{login type}}}}
      }
    }
  }
}`
const RESOLVE_MUTATION = `mutation($threadId:ID!){
  resolveReviewThread(input:{threadId:$threadId}){thread{id isResolved}}
}`

/** Resolve the review thread whose root comment is `commentId`; `already` is true when it was already resolved. */
export async function resolveAutomatedReviewThread(commands: Pick<Commands, 'gh'>,
  ref: { repository: string; number: number }, commentId: number): Promise<{ thread_id: string; resolved: true; already: boolean }> {
  const [owner, name] = ref.repository.split('/')
  if (!owner || !name) throw new Error(`"${ref.repository}" is not a repository identifier (owner/name)`)
  const threads = ReviewThreadsSchema.safeParse(await commands.gh([
    'api', 'graphql', '-f', `query=${THREADS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${ref.number}`,
  ]))
  if (!threads.success) throw new Error('GitHub returned no readable review threads')
  const thread = threads.data.data.repository.pullRequest.reviewThreads.nodes
    .find(item => item.comments.nodes[0]?.databaseId === commentId)
  if (!thread) throw new Error(`Review thread for comment ${commentId} was not found on ${ref.repository}#${ref.number}`)
  if (thread.isResolved) return { thread_id: thread.id, resolved: true, already: true }
  const author = thread.comments.nodes[0]?.author
  if (!author || isHumanLogin(author))
    throw new Error('This review thread is from a human; a Worker resolves only automated review threads')
  const resolved = ResolveSchema.safeParse(await commands.gh([
    'api', 'graphql', '-f', `query=${RESOLVE_MUTATION}`, '-f', `threadId=${thread.id}`,
  ]))
  if (!resolved.success || !resolved.data.data.resolveReviewThread.thread.isResolved)
    throw new Error('GitHub did not confirm the review thread as resolved')
  return { thread_id: thread.id, resolved: true, already: false }
}
