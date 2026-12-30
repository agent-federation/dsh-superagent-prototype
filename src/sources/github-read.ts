/** Read-only GitHub repository, conversation, and CI check inspection for assessments and workers. */
import { z } from 'zod'
import type { ThreadFact } from '../core/index.ts'
import { CliError, validItems, type Commands, type Tally } from '../infra/commands.ts'
import { CommentSchema, IssueSchema, isHumanLogin, parseGithubThread, reviewPlace, type GithubComment } from './github-trigger.ts'
import type { ContextMessage, ThreadContext } from './kind.ts'

const CheckSchema = z.looseObject({ name: z.string(), status: z.string(), conclusion: z.string().nullable() })
const StatusSchema = z.looseObject({ context: z.string(), state: z.string() })
type Check = Pick<z.infer<typeof CheckSchema>, 'name' | 'status' | 'conclusion'>
type Status = Pick<z.infer<typeof StatusSchema>, 'context' | 'state'>

export interface CiSnapshot { head: string; checks: Check[]; statuses: Status[] }
/** Check conclusions and status states that count as failures; `success`, `neutral`, `skipped`, and `stale` do not. */
const FAILING = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'error'])
export function ciCounts(snapshot: CiSnapshot): { failed: number; running: number } {
  const statuses = snapshot.statuses ?? []
  return {
    failed: snapshot.checks.filter(check => FAILING.has(check.conclusion ?? '')).length + statuses.filter(status => FAILING.has(status.state)).length,
    running: snapshot.checks.filter(check => check.status !== 'completed').length + statuses.filter(status => status.state === 'pending').length,
  }
}
export function ciSummary(snapshot: CiSnapshot, where: string, read: string): string {
  const checks = snapshot.checks.map(check => ({ name: check.name, failed: FAILING.has(check.conclusion ?? ''), running: check.status !== 'completed' }))
  const statuses = (snapshot.statuses ?? []).map(status => ({ name: status.context, failed: FAILING.has(status.state), running: status.state === 'pending' }))
  const results = [...checks, ...statuses]
  const failed = results.filter(result => result.failed).map(result => result.name)
  const running = results.filter(result => result.running).map(result => result.name)
  const names = (list: string[]) => list.slice(0, 5).join(', ') + (list.length > 5 ? `, and ${list.length - 5} more` : '')
  const at = `on ${where} at ${snapshot.head.slice(0, 7)}`
  const still = running.length ? `; ${running.length} still running` : ''
  const line = failed.length ? `CI failed ${failed.length}/${results.length} ${at}: ${names(failed)}${still}`
    : running.length ? `CI running ${running.length}/${results.length} ${at}: ${names(running)}`
      : `CI passed ${results.length}/${results.length} ${at}`
  return `${line}\nRead ${read} for every check.`
}
export function ciFailures(snapshot: CiSnapshot): string[] {
  return [...snapshot.checks.filter(check => FAILING.has(check.conclusion ?? '')).map(check => check.name),
    ...(snapshot.statuses ?? []).filter(status => FAILING.has(status.state)).map(status => status.context)].sort()
}
export function ciFact(counts: { failed: number; running: number }): ThreadFact {
  if (counts.failed) return { label: { zh: 'CI 失败', en: 'CI failed' }, value: String(counts.failed), problem: true }
  if (counts.running) return { label: { zh: 'CI 进行中', en: 'CI running' }, value: String(counts.running) }
  return { label: 'CI', value: { zh: '通过', en: 'passed' } }
}

/** Reads a non-hidden file or directory listing from the repository's default branch via the GitHub API; hidden entries and `node_modules` are rejected. */
export async function readRepositoryPath(commands: Commands, path: string, kind: 'file' | 'directory'): Promise<string> {
  const parts = path.split('/').filter(part => part && part !== '.')
  if (parts.some(part => part === '..' || part.startsWith('.') || part === 'node_modules')) throw new Error('Only non-hidden repository source paths are available')
  const resource = `contents/${parts.map(encodeURIComponent).join('/')}`
  if (kind === 'file') return commands.api(resource, '-H', 'Accept: application/vnd.github.raw')
  // GitHub returns an entry array for a directory and a single object for a file.
  const entries = await commands.api(z.union([z.array(z.looseObject({ name: z.string() })), z.looseObject({})]), resource)
  if (!Array.isArray(entries)) throw new Error(`${path} is not a directory`)
  return entries.map(entry => entry.name).filter(name => !name.startsWith('.') && name !== 'node_modules').sort().join('\n')
}

/** One cached page of a paginated CI endpoint: its request path, ETag, next-page path, and parsed items. */
export interface CiPage<T> {
  path: string
  etag?: string
  next?: string
  items: T[]
}
/** How often cached CI pages are refetched unconditionally to reconcile pagination `Link` topology. */
export const CI_TOPOLOGY_REVALIDATE_MS = 5 * 60_000
/** Page-aware ETag cache and head commit of the last conditional CI read. */
export interface CiCache {
  head?: string
  /** Instant (epoch ms) of the last unconditional topology revalidation of the cached pages. */
  validatedAt?: number
  checksPages?: CiPage<Check>[]
  statusPages?: CiPage<Status>[]
}
/** Result of reading one commit's CI snapshot conditionally. */
export interface CiSnapshotRead {
  snapshot: CiSnapshot
  cache: CiCache
  /** True when every cached page of both endpoints answered HTTP 304 and the page set is unchanged. */
  unchanged: boolean
  /** The latest `X-RateLimit-Remaining` observed on a non-304 response, when present. */
  remaining?: number
}
/** Splits `gh api --include` output into response headers and body. */
export function includedResponse(raw: string): { headers: string; body: string } {
  const split = raw.search(/\r?\n\r?\n/)
  if (split < 0) throw new Error('GitHub returned no HTTP headers')
  return { headers: raw.slice(0, split), body: raw.slice(split).trim() }
}
/** Reads one response header value by case-insensitive name. */
export function headerValue(headers: string, name: string): string | undefined {
  return new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*(.+)$`, 'im').exec(headers)?.[1]?.trim()
}
/** Reads GitHub's `X-RateLimit-Remaining` header as a non-negative integer. */
export function remainingRateLimit(headers: string): number | undefined {
  const raw = headerValue(headers, 'x-ratelimit-remaining')
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : undefined
}
/** Canonicalizes check runs and commit statuses: checks sorted by content, the latest status per context sorted by context. */
function canonicalSnapshot(head: string, checks: Check[], statuses: Status[]): CiSnapshot {
  const latest = new Map<string, string>()
  for (const status of statuses) if (!latest.has(status.context)) latest.set(status.context, status.state)
  return { head,
    checks: checks.map(({ name, status, conclusion }) => ({ name, status, conclusion }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    statuses: [...latest].map(([context, state]) => ({ context, state })).sort((a, b) => a.context.localeCompare(b.context)) }
}
/** Reads check runs and commit statuses for a commit without emitting a trigger. */
export async function pullChecks(commands: Commands, head: string, tally?: Tally): Promise<CiSnapshot> {
  const page = z.looseObject({ check_runs: z.array(z.unknown()) })
  const pages = await commands.api(z.array(page), `commits/${head}/check-runs?per_page=100`, '--paginate', '--slurp')
  const runs = validItems(CheckSchema, pages.flatMap(page => page.check_runs), tally)
  const statuses = await commands.pages(StatusSchema, `commits/${head}/statuses?per_page=100`, tally)
  return canonicalSnapshot(head, runs, statuses)
}
/** Reads one response with headers, extracting its ETag and rate-limit remaining. */
async function readPage(commands: Commands, path: string, conditional: string[]): Promise<{ headers: string; body: string; etag?: string; remaining?: number }> {
  const raw = await commands.api(path, '--include', ...conditional)
  const { headers, body } = includedResponse(raw)
  return { headers, body, etag: headerValue(headers, 'etag'), remaining: remainingRateLimit(headers) }
}
/** Builds the scoped relative path of GitHub's Link next page, refusing a link that leaves the requested commit endpoint. */
function nextPage(headers: string, head: string, endpoint: 'check-runs' | 'statuses'): string | undefined {
  const values = headers.split('\n').filter(line => line.toLowerCase().startsWith('link:'))
    .map(line => line.slice(line.indexOf(':') + 1))
  for (const value of values) {
    for (const part of value.split(',')) {
      if (!part.toLowerCase().includes('rel="next"')) continue
      const start = part.indexOf('<'), end = part.indexOf('>', start + 1)
      if (start < 0 || end < 0) continue
      let url: URL
      try { url = new URL(part.slice(start + 1, end).trim()) } catch { throw new Error(`GitHub returned an invalid next-page link for ${endpoint}`) }
      if (!url.pathname.toLowerCase().endsWith(`/commits/${head}/${endpoint}`.toLowerCase()))
        throw new Error(`GitHub returned an unexpected next page for ${endpoint}`)
      return `commits/${head}/${endpoint}${url.search}`
    }
  }
  return undefined
}
/** Parses one check-runs response page into normalized check runs. */
function parseCheckRunsPage(body: string, tally?: Tally): Check[] {
  const parsed: unknown = JSON.parse(body)
  const pages = z.array(z.looseObject({ check_runs: z.array(z.unknown()) }))
    .parse(Array.isArray(parsed) ? parsed : [parsed])
  return validItems(CheckSchema, pages.flatMap(page => page.check_runs), tally)
    .map(({ name, status, conclusion }) => ({ name, status, conclusion }))
}
/** Parses one commit-statuses response page into normalized statuses. */
function parseStatusesPage(body: string, tally?: Tally): Status[] {
  const parsed = z.array(z.unknown()).parse(JSON.parse(body))
  const items = parsed.every(item => Array.isArray(item)) ? parsed.flat() : parsed
  return validItems(StatusSchema, items, tally).map(({ context, state }) => ({ context, state }))
}
/**
 * Reads one endpoint's pages in Link order. Each cached page is requested with its own ETag; a page may answer 304
 * while another answers 200. When the Link chain changes, only the pages in the reported chain are kept and stale
 * cached pages are dropped.
 */
async function readPages<T>(commands: Commands, head: string, endpoint: 'check-runs' | 'statuses',
  cached: CiPage<T>[] | undefined, parse: (body: string, tally?: Tally) => T[], tally: Tally | undefined, unconditional: boolean):
Promise<{ pages: CiPage<T>[]; unchanged: boolean; remaining?: number }> {
  const byPath = new Map((cached ?? []).map(page => [page.path, page]))
  const pages: CiPage<T>[] = []
  const seen = new Set<string>()
  let path = `commits/${head}/${endpoint}?per_page=100`
  let remaining: number | undefined
  let allReused = true
  while (true) {
    if (seen.has(path)) throw new Error(`GitHub returned a cyclic next page for ${endpoint}`)
    seen.add(path)
    const prior = byPath.get(path)
    const conditional = !unconditional && prior?.etag ? ['-H', `If-None-Match: ${prior.etag}`] : []
    let items: T[]
    let etag: string | undefined
    let next: string | undefined
    let reused = false
    try {
      const response = await readPage(commands, path, conditional)
      if (response.remaining !== undefined) remaining = remaining === undefined ? response.remaining : Math.min(remaining, response.remaining)
      items = parse(response.body, tally)
      etag = response.etag
      next = nextPage(response.headers, head, endpoint)
    } catch (error) {
      if (!(error instanceof CliError) || error.code !== 304 || !prior?.etag) throw error
      items = prior.items
      etag = prior.etag
      next = prior.next
      reused = true
    }
    // A trailing empty page reached through a previous page's cached Link is stale after pagination shrank.
    if (pages.length > 0 && items.length === 0 && !next) break
    pages.push({ path, items, ...etag ? { etag } : {}, ...next ? { next } : {} })
    if (!reused) allReused = false
    if (!next) break
    path = next
  }
  const samePages = !!cached && cached.length === pages.length
    && cached.every((page, index) => page.path === pages[index]!.path && page.next === pages[index]!.next)
  return { pages, unchanged: allReused && samePages, ...remaining !== undefined ? { remaining } : {} }
}
/**
 * Reads a commit's CI snapshot page by page, conditionally per cached page: each known page sends its own ETag and a
 * 304 reuses that page's cached items without spending rate-limit budget. Every `CI_TOPOLOGY_REVALIDATE_MS` (or on
 * the first read) the known pages are fetched unconditionally, because an ETag validates a page's representation but
 * not its `Link` pagination chain; that pass discovers pages added or removed behind an unchanged first page and drops
 * stale cached pages. The snapshot is unchanged only when every page is reused and the page set stays the same. A
 * changed head is read unconditionally.
 */
export async function pullChecksConditional(commands: Commands, head: string, cache?: CiCache, tally?: Tally,
  now = Date.now()): Promise<CiSnapshotRead> {
  const known = cache?.head === head ? cache : undefined
  const revalidate = !known || known.validatedAt === undefined || now - known.validatedAt >= CI_TOPOLOGY_REVALIDATE_MS
  const checks = await readPages(commands, head, 'check-runs', known?.checksPages, parseCheckRunsPage, tally, revalidate)
  const statuses = await readPages(commands, head, 'statuses', known?.statusPages, parseStatusesPage, tally, revalidate)
  const snapshot = canonicalSnapshot(head, checks.pages.flatMap(page => page.items), statuses.pages.flatMap(page => page.items))
  const remaining = checks.remaining === undefined ? statuses.remaining
    : statuses.remaining === undefined ? checks.remaining : Math.min(checks.remaining, statuses.remaining)
  return { snapshot, cache: { head, validatedAt: revalidate ? now : known?.validatedAt ?? now,
    checksPages: checks.pages, statusPages: statuses.pages },
    unchanged: checks.unchanged && statuses.unchanged,
    ...remaining !== undefined ? { remaining } : {} }
}

/** Formats a GitHub comment, review, or issue as a model-facing ContextMessage, marking bots and GitHub Apps because bot messages never authorize work. */
function githubMessage(item: GithubComment, text: string, id: string): ContextMessage {
  const line = item.line ?? item.original_line
  return { id, from: item.user.login, at: item.created_at ?? item.submitted_at ?? '', text,
    ...!isHumanLogin(item.user) ? { bot: true } : {}, ...item.html_url ? { url: item.html_url } : {},
    ...item.path ? { path: item.path, ...line != null ? { line } : {} } : {} }
}
const reviewText = (review: GithubComment): string =>
  [review.state && review.state !== 'COMMENTED' ? review.state : '', review.body ?? ''].filter(Boolean).join('\n\n')
const DescriptionSchema = IssueSchema.extend({
  labels: z.array(z.looseObject({ name: z.string() })).nullish(), draft: z.boolean().nullish(), merged: z.boolean().nullish(),
  head: z.looseObject({ ref: z.string() }).nullish(), base: z.looseObject({ ref: z.string() }).nullish(),
})
async function reviewThread(commands: Commands, number: number, comment: number, tally?: Tally): Promise<GithubComment[]> {
  const comments = await commands.pages(CommentSchema, `pulls/${number}/comments?per_page=100`, tally)
  const root = comments.find(item => item.id === comment)?.in_reply_to_id ?? comment
  return comments.filter(item => item.id === root || item.in_reply_to_id === root)
    .sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))
}
function threadMessages(thread: GithubComment[], id: (comment: GithubComment) => string): ContextMessage[] {
  const [first] = thread
  return thread.map(item => item === first
    ? githubMessage(item, [reviewPlace(item), item.body ?? ''].filter(Boolean).join('\n\n'), id(item))
    : { ...githubMessage(item, item.body ?? '', id(item)), ...first ? { reply_to: id(first) } : {} })
}

/** Whether `resource` is the Worker's record of its Ticket branch (`github/branch`), which changes the Ticket and reads GitHub for nothing. */
export const recordsBranch = (resource: string): boolean => resource === 'github/branch'
/**
 * Reads an Issue or PR, a page of its comments or reviews, a review thread, or a CI snapshot as model-facing
 * `{ id, from, at, text, reply_to?, path?, line?, url }` messages rather than raw GitHub API records.
 */
export async function readGithub(commands: Commands, resource: string): Promise<unknown> {
  // A commit's CI, such as the default branch's, which no PR names.
  const commit = /^github\/commits\/([0-9a-f]{7,40})\/checks$/.exec(resource)
  if (commit) return pullChecks(commands, commit[1]!)
  if (resource === 'github/branch') {
    const branch = process.env.DSH_SUPERAGENT_NAME
    if (!branch) throw new Error('github/branch records the Ticket branch of this Worker Session, and this Session has no DSH_SUPERAGENT_NAME')
    const recorded = `Recorded: pull requests opened from ${branch} are this Ticket's, and this Ticket ends when that branch's pull request merges.`
    return { branch, recorded }
  }
  // The org form names its repository; the bare form reads the deployment's repository. Two simple patterns instead of one
  // with an optional group: `github/issues/9` can never read `issues` as an owner.
  const org = /^github\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(issues|pulls)\/([1-9]\d*)(?:\/(comments|reviews|checks|thread)(?:\/([1-9]\d*))?)?$/.exec(resource)
  const bare = org === null ? /^github\/(issues|pulls)\/([1-9]\d*)(?:\/(comments|reviews|checks|thread)(?:\/([1-9]\d*))?)?$/.exec(resource) : null
  if (!org && !bare) {
    throw new Error('Use github/issues/<number> or github/<owner>/<name>/issues/<number>, and append /comments/<page>, /reviews/<page>, /thread/<comment-id> or /checks; or github/commits/<sha>/checks')
  }
  const [owner, name, kind, number, section, page] = org ? org.slice(1) : [undefined, undefined, ...(bare?.slice(1) ?? [])]
  const scoped = owner && name ? commands.at(`${owner}/${name}`) : commands
  if (kind === 'issues' && (section === 'reviews' || section === 'checks' || section === 'thread')) {
    throw new Error('Reviews, review threads and checks require a pull request')
  }
  const path = `${kind}/${number}`
  if (section === 'checks') {
    if (page !== undefined) throw new Error('Checks do not take a page number')
    const pr = await scoped.api(z.looseObject({ head: z.looseObject({ sha: z.string() }) }), path)
    return pullChecks(scoped, pr.head.sha)
  }
  if (section === 'thread') {
    if (page === undefined) throw new Error('Name the review thread by one of its comments: github/pulls/<number>/thread/<comment-id>')
    const thread = await reviewThread(scoped, Number(number), Number(page))
    if (!thread.length) throw new Error('No review comment of this PR has that id')
    return { messages: threadMessages(thread, item => String(item.id)) }
  }
  if (!section) {
    const item = await scoped.api(DescriptionSchema, path)
    const branches = item.head && item.base ? { head: item.head.ref, base: item.base.ref } : {}
    const labels = item.labels?.length ? { labels: item.labels.map(label => label.name) } : {}
    return { number: item.number, title: item.title, state: item.state, ...item.merged ? { merged: true } : {},
      ...item.draft ? { draft: true } : {}, ...branches, ...labels, ...githubMessage(item, item.body ?? '', String(item.number)) }
  }
  const listed = await scoped.api(z.array(z.unknown()), `${path}/${section}?per_page=20&page=${Number(page ?? '1')}`)
  const tally = { skipped: 0 }
  const items = validItems(CommentSchema, listed, tally)
  const messages = items.map(item => section === 'reviews'
    ? githubMessage({ ...item, created_at: item.submitted_at ?? item.created_at }, reviewText(item), String(item.id))
    : { ...githubMessage(item, item.body ?? '', String(item.id)), ...item.in_reply_to_id ? { reply_to: String(item.in_reply_to_id) } : {} })
  return { messages, ...tally.skipped ? { skipped: tally.skipped } : {},
    ...listed.length === 20 ? { next_resource: `github/${kind}/${number}/${section}/${Number(page ?? '1') + 1}` } : {} }
}
/** Reads one page of an Issue or PR conversation (with the Issue/PR description first on page 1), using comment URLs as message IDs. */
async function conversationPage(commands: Commands, number: number, page: number) {
  const messages: ContextMessage[] = []
  if (page === 1) {
    const issue = await commands.api(IssueSchema, `issues/${number}`)
    messages.push(githubMessage(issue, `${issue.title}\n\n${issue.body ?? ''}`, issue.html_url))
  }
  const listed = await commands.api(z.array(z.unknown()), `issues/${number}/comments?per_page=100&page=${page}`)
  const tally = { skipped: 0 }
  const comments = validItems(CommentSchema, listed, tally)
  messages.push(...comments.map(comment => githubMessage(comment, comment.body ?? '', comment.html_url ?? String(comment.id))))
  return { messages, next_resource: listed.length === 100 ? String(page + 1) : null, ...tally.skipped ? { skipped: tally.skipped } : {} }
}
/**
 * Context reader for a GitHub Trigger: reads the review thread for an inline review comment (whose first comment is its
 * root and parent), or the Issue/PR conversation by page otherwise (whose first page is its root and parent).
 */
export const githubThreadContext: ThreadContext<unknown> = {
  messageId: trigger => trigger.url ?? '',
  read: async (commands, trigger, part, cursor) => {
    // The default branch's CI has no conversation; its Trigger is its context.
    if (typeof trigger.meta.branch === 'string') {
      const message = { id: trigger.url ?? trigger.id, from: 'CI', at: trigger.at, text: trigger.text, bot: true as const }
      return { messages: [message], body: { status: 'branch_ci', messages: [message] }, status: 'branch_ci' }
    }
    // Reads target the trigger's own repository through a scoped view (docs/009): the thread ref carries the repository.
    const ref = trigger.threads[0] ? parseGithubThread(trigger.threads[0].id) : undefined
    const scoped = ref ? commands.at(ref.repository) : commands
    const number = Number(trigger.meta.number)
    if (trigger.meta.kind === 'inline' && typeof trigger.meta.commentId === 'number') {
      const thread = await reviewThread(scoped, number, trigger.meta.commentId)
      const messages = threadMessages(thread, item => item.html_url ?? String(item.id))
      const read = part === 'thread' ? messages : messages.slice(0, 1)
      return { messages: read, body: { status: 'review_thread', messages: read }, status: 'review_thread' }
    }
    const body = await conversationPage(scoped, number, Number(cursor ?? '1'))
    return { messages: body.messages, next: body.next_resource ?? undefined, body }
  },
}
