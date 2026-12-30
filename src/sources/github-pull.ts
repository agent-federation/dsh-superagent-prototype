/** Pull request binding, lifecycle observation, and terminal IM notification helpers. */
import { z } from 'zod'
import { key, liveTicket, threadKey, type Follow, type OutboundMessage, type ThreadFact, type Ticket } from '../core/index.ts'
import { baseCloneFor } from '../executor/base.ts'
import type { Deployment } from '../deployment.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { githubPage, githubRefId, parseGithubThread, SOURCE, UserSchema } from './github-trigger.ts'

const PullSchema = z.looseObject({
  title: z.string().optional(), state: z.string(), html_url: z.string(), user: UserSchema,
  body: z.string().nullish(), created_at: z.string().optional(),
  merged: z.boolean().optional(), merged_at: z.string().nullish(), closed_at: z.string().nullish(), auto_merge: z.unknown().optional(),
  head: z.looseObject({ sha: z.string(), ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
})
export type Pull = z.infer<typeof PullSchema> & { repository: string; number: number }
/** Reads one PR through a repository-scoped view and stamps it with the repository it was read from. */
export const readPull = async (ctx: SourceContext, ref: { repository: string; number: number }, signal?: AbortSignal): Promise<Pull> =>
  ({ ...await ctx.commands.at(ref.repository).withSignal(signal).api(PullSchema, `pulls/${ref.number}`), repository: ref.repository, number: ref.number })
/** Parses a GitHub thread key of an Issue or PR; CI thread keys are not PRs. */
export const pullRef = (thread: string): { repository: string; number: number } | undefined =>
  thread.startsWith(`${SOURCE}:`) ? parseGithubThread(thread.slice(SOURCE.length + 1)) : undefined
export const pullsOf = (ticket: Pick<Ticket, 'follows'>, open = false): { repository: string; number: number }[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => pullRef(item.thread) ?? [])
export const pullOf = (ticket: Pick<Ticket, 'follows'>): { repository: string; number: number } | undefined =>
  pullsOf(ticket, true).at(-1) ?? pullsOf(ticket).at(-1)
/** True when the PR was opened by the agent account from a branch in the watched repository (not a fork): the exact
 * repository in repository mode, or any repository of the organization in organization mode. */
export const agentPull = (pr: { user: { login: string }; head?: { repo?: { full_name: string } | null } | null },
  deployment: Pick<Deployment, 'github' | 'repository' | 'organization'>): boolean => {
  if (!sameName(pr.user.login, deployment.github.login)) return false
  const head = pr.head?.repo?.full_name ?? ''
  if (deployment.organization && !deployment.repository) return head.split('/')[0]!.toLowerCase() === deployment.organization.toLowerCase()
  return sameName(head, deployment.repository)
}
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `agent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
const AUTO_MERGE_ON: ThreadFact = { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } }
/** One open pull request of a repository, as the list that finds a branch's names it. */
const OpenPullsSchema = z.looseObject({ number: z.number(), head: z.looseObject({ ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }) })
/**
 * Listings of a repository's open pull requests, kept on the Source's state between polling rounds: what a Ticket's branch
 * opened, and the time that listing answered for, because opening a pull request moves nothing the list is sorted by (#362).
 */
const BranchListingsSchema = z.record(z.string(), z.object({ at: z.string(), branch: z.string(),
  pulls: z.array(z.object({ number: z.number(), head: z.string() })) }))
export type BranchListings = z.infer<typeof BranchListingsSchema>
/** Reads the branch listings kept between rounds, which a store that lost them leaves empty. */
export const BranchListings = { parse: (value: unknown): BranchListings => BranchListingsSchema.parse(value) }
/** How long a branch's listing answers: the Source's polling interval at least, so a pull request opened after a Ticket's
 * branch was recorded is found by the next round rather than by a poll of every branch every time. */
export const BRANCH_LISTING_MS = 5 * 60_000

/**
 * Validates and binds an open PR to a ticket when the PR is either the ticket's origin PR or an agent-authored PR on the ticket's branch, enforcing that one PR binds to at most one open ticket.
 * Returns an error message when binding is rejected, or undefined when the PR is bound or when the PR is not open (which is not an error).
 */
export function claimPull(ctx: SourceContext, ticketId: string, pr: Pull): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its PR was closed'
  const refId = githubRefId(pr.repository, pr.number)
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const started = source?.source === SOURCE && source.meta.isPr === true && source.threads[0]?.id === refId
  const opened = agentPull(pr, ctx.deployment) && ticketBranch(ticket, pr.head.ref)
  if (!started && !opened) {
    const { login } = ctx.deployment.github
    return `PR does not belong to this ticket: use the source PR or a PR by ${login} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit pr_number when no PR exists`
  }
  const owner = ctx.tickets.open().find(item => pullsOf(item, true).some(ref => ref.number === pr.number && sameName(ref.repository, pr.repository)))
  if (owner && owner.id !== ticketId) return 'PR already belongs to another active ticket'
  const follow = ticket.follows?.find(item => item.thread === threadKey({ source: SOURCE, id: refId }))
  if (pr.state === 'open' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, pr, opened)
  return undefined
}
/**
 * The open pull requests `ctx.commands` lists on `branch` of `repository`, or `undefined` when GitHub cannot be asked now.
 * @param listings - the listings kept between rounds; one that answered for `olderThan` answers again instead.
 */
export async function openPullsOn(ctx: SourceContext, repository: string, branch: string, signal?: AbortSignal,
  listings?: BranchListings, olderThan?: string): Promise<number[] | undefined> {
  const id = `${repository}#${branch}`
  const kept = listings?.[id]
  if (kept && olderThan !== undefined && kept.at >= olderThan) return kept.pulls.map(pull => pull.number)
  const path = `pulls?state=open&head=${encodeURIComponent(`${repository.split('/')[0]}:${branch}`)}&per_page=100`
  const listed = await ctx.commands.at(repository).withSignal(signal).api(z.array(OpenPullsSchema), path).catch(() => undefined)
  if (!listed) return undefined
  const pulls = listed.filter(pull => pull.head.ref === branch && (!pull.head.repo || sameName(pull.head.repo.full_name, repository)))
    .map(pull => ({ number: pull.number, head: pull.head.ref }))
    .filter(pull => Number.isSafeInteger(pull.number) && pull.number > 0)
  if (listings) listings[id] = { at: new Date().toISOString(), branch, pulls }
  return pulls.map(pull => pull.number)
}
/** The repository a Ticket's own branch is pushed to: the one its origin says, else the one its deployment watches. */
export function repositoryOf(origin: string, watched: string): string | undefined {
  const named = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(origin) ? origin : undefined
  return named ?? watched ?? undefined
}
/** The time a fact happened, or now when the Source states none, as a test's own clock may. */
const current = (signals?: { now?(): string }): string => signals?.now?.() ?? new Date().toISOString()
/** The one Git read that says a branch was pushed: the commit its remote-tracking ref names in the deployment's clone. */
export const REF = (branch: string): string[] => ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]
/**
 * The base clone the deployment prepares this repository's workspaces from: `executor.baseClone` when it is that repository's,
 * else the one `executor.baseCloneTemplate` expands to. Undefined when the deployment names none for it.
 */
export function baseCloneOf(ctx: SourceContext, repository: string): string | undefined {
  const choice = ctx.executor ? baseCloneFor(repository, ctx.executor) : { kind: 'miss' as const }
  return choice.kind === 'base' ? choice.base.directory : undefined
}
/**
 * Whether the deployment holds the branch `branch` of `repository` as one of its own, which says the Ticket was pushed and its
 * pull request belongs to it whether or not anything reported that pull request. A clone the deployment prepares workspaces
 * from names it when it has `origin/<branch>`; a pull request GitHub lists on the branch names it otherwise, and only a listed
 * one does, because a list that names nothing is also what a query that stopped early says. A merged pull request names nothing
 * there, so the clone is what says its branch was the Ticket's.
 * @param options.clone - the directory of that clone, when the deployment's Executor names one for this repository.
 */
export async function branchVisible(ctx: SourceContext, repository: string, branch: string,
  options: { clone?: string; signal?: AbortSignal } = {}): Promise<boolean | undefined> {
  const { clone, signal } = options
  // The branch's ref, as the deployment's own Git reads its clone: the one the Worker pushed it to.
  if (clone && await ctx.commands.withSignal(signal).read(clone, REF(branch)).then(output => output?.trim() || undefined)) return true
  return openPullsOn(ctx, repository, branch, signal).then(numbers => numbers?.length ? true : undefined)
}
/**
 * Reconciles a polled PR's open/merged/closed state and auto-merge fact with any bound or branch-matching ticket.
 * An open agent PR auto-binds to the single open ticket on its branch unless that ticket already follows another open PR
 * (which only the Executor's report changes).
 * @returns whether the PR has ended.
 */
export async function observePull(ctx: SourceContext, pr: Pull,
  signals?: { branchHeld?(repository: string, branch: string): Promise<boolean | undefined>; now?(): string }): Promise<boolean> {
  const ended = pr.state === 'closed' || !!pr.merged
  if (ended) await closePull(ctx, pr, signals)
  else {
    const candidates = agentPull(pr, ctx.deployment) ? ctx.tickets.open().filter(ticket => ticketBranch(ticket, pr.head.ref)) : []
    const ticket = candidates.length === 1 ? candidates[0]! : undefined
    // A PR the ticket followed until it closed, and that is open again, is followed again.
    const refId = githubRefId(pr.repository, pr.number)
    const reopened = ticket?.follows?.some(item => item.thread === threadKey({ source: SOURCE, id: refId }) && item.closed)
    if (ticket && (reopened || pullsOf(ticket, true).every(ref => ref.number === pr.number && sameName(ref.repository, pr.repository)))) claimPull(ctx, ticket.id, pr)
  }
  const refId = githubRefId(pr.repository, pr.number)
  ctx.threads.describe(threadKey({ source: SOURCE, id: refId }), { facts: { autoMerge: !ended && pr.auto_merge != null ? AUTO_MERGE_ON : null } })
  return ended
}
function bind(ctx: SourceContext, ticketId: string, pr: Pull, own: boolean): void {
  const refId = githubRefId(pr.repository, pr.number)
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: refId }, own)
    ctx.threads.patch(threadKey({ source: SOURCE, id: refId }), { number: pr.number, isPr: true, url: pr.html_url, prAuthor: pr.user.login })
  })
}
/**
 * Reports a merged or closed PR once to the open tickets that follow it, and to the ticket whose own branch it was opened
 * from, which is done through it whether or not anybody followed it first (#362). Their subscription to the PR stays so a
 * later human comment there resumes the ticket.
 */
async function closePull(ctx: SourceContext, pr: Pull,
  signals?: { branchHeld?(repository: string, branch: string): Promise<boolean | undefined>; now?(): string }): Promise<void> {
  const thread = threadKey({ source: SOURCE, id: githubRefId(pr.repository, pr.number) })
  const branch = pr.head.ref
  const at = pr.merged_at ?? pr.closed_at ?? current(signals)
  // A branch the Ticket's own work is on makes this PR the one that Ticket is done through, and binds the Ticket to it here so
  // that its end is decided against that PR, as a followed one's is. Only a merge says so: a closed, unmerged pull request of a
  // branch may be a draft the Worker abandoned, and the Ticket goes on with what its worker reports.
  const claimed = pr.merged === true && ctx.tickets.branches().includes(branch)
    && await (signals?.branchHeld?.(pr.repository, branch) ?? branchVisible(ctx, pr.repository, branch,
      { clone: baseCloneOf(ctx, pr.repository) })) === true
  if (pr.merged) ctx.tickets.merged({ source: SOURCE, id: githubRefId(pr.repository, pr.number) }, thread, branch, at, claimed)
  // Otherwise a Ticket that follows it keeps the close, which is the fact its unfinished work ends with later.
  else ctx.tickets.threadClosed({ source: SOURCE, id: githubRefId(pr.repository, pr.number) }, 'closed', at)
}
/**
 * Builds idempotent outbound notices for IM conversations when a ticket ends with its PR (selecting the last-closed PR it
 * opened, else the last one it followed). The notice language follows the ticket's source request: Chinese when it contains
 * Han characters and no kana, otherwise English.
 */
export function pullEndNotices(ticket: Ticket, request: string): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed && pullRef(item.thread) !== undefined)
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow) return []
  const ref = pullRef(follow.thread)!
  const url = githubPage(ref.repository, ref.number, true)
  const number = ref.number
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[PR #${number}](${url}) 已合并。` : `[PR #${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[PR #${number}](${url}) has merged.` : `[PR #${number}](${url}) was closed without merging.`
  // GitHub timelines and linked issues already show the merge or closure, so GitHub channels are skipped.
  // The id includes the repository: same-numbered PRs of different repositories are different notices.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('pr-terminal', ref.repository, String(number), channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
