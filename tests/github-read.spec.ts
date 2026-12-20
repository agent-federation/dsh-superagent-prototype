import { afterEach, expect, it, vi } from 'vitest'
import { Commands, commandError } from '../src/infra/commands.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { CI_TOPOLOGY_REVALIDATE_MS, readGithub, pullChecks, pullChecksConditional } from '../src/sources/github-read.ts'

const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
afterEach(() => vi.restoreAllMocks())

it('reads a bounded comment page and exposes the next page reference', async () => {
  const gh = vi.spyOn(commands, 'gh').mockResolvedValue(Array.from({ length: 20 }, (_, id) => ({ id, body: 'comment' })))
  expect(await readGithub(commands, 'github/issues/123/comments/2')).toMatchObject({ next_resource: 'github/issues/123/comments/3' })
  expect(gh).toHaveBeenCalledWith(['api', 'repos/acme/widgets/issues/123/comments?per_page=20&page=2'])
})

it('rejects unsupported or escaping paths without making a request', async () => {
  const gh = vi.spyOn(commands, 'gh')
  for (const resource of ['github/../outside', 'github/issues/1/reviews', 'github/pulls/1/checks/2', 'github/issues/1?repo=other']) {
    await expect(readGithub(commands, resource)).rejects.toThrow()
  }
  expect(gh).not.toHaveBeenCalled()
})

it('reads checks across pages and canonicalizes the latest status per context', async () => {
  vi.spyOn(commands, 'gh').mockResolvedValue([{ check_runs: [{ name: 'z', status: 'completed', conclusion: 'success' }] }, { check_runs: [{ name: 'a', status: 'in_progress', conclusion: null }] }])
  vi.spyOn(commands, 'pages').mockResolvedValue([{ context: 'build', state: 'success' }, { context: 'build', state: 'failure' }])
  const result = await pullChecks(commands, 'abc')
  expect(result.checks.map((check: { name: string }) => check.name)).toEqual(['a', 'z'])
  expect(result.statuses).toEqual([{ context: 'build', state: 'success' }])
})

type CiPageFixture = { etag?: string; items: unknown[]; next?: number }
type CiFixtures = { checks: Map<number, CiPageFixture>; statuses: Map<number, CiPageFixture> }
/** Two pages per endpoint with independent ETags, so tests can exercise a 304 on one page beside a 200 on another. */
function initialCi(): CiFixtures {
  return {
    checks: new Map([
      [1, { etag: '"c1"', items: [{ name: 'b', status: 'completed', conclusion: 'success' }], next: 2 }],
      [2, { etag: '"c2"', items: [{ name: 'a', status: 'completed', conclusion: 'failure' }] }],
    ]),
    statuses: new Map([
      [1, { etag: '"s1"', items: [{ context: 'build', state: 'success' }], next: 2 }],
      [2, { etag: '"s2"', items: [{ context: 'deploy', state: 'success' }] }],
    ]),
  }
}
/** Serves paginated CI endpoints with per-page ETags and records each page request and its If-None-Match. */
function serveCi(fixtures: CiFixtures) {
  const calls: { endpoint: 'check-runs' | 'statuses'; page: number; ifNone?: string }[] = []
  vi.spyOn(commands, 'run').mockImplementation(async (_program, args) => {
    const path = args[1]!
    const endpoint = path.includes('/check-runs?') ? 'check-runs' : path.includes('/statuses?') ? 'statuses' : undefined
    if (!endpoint) throw new Error(path)
    const page = Number(new URLSearchParams(path.split('?')[1] ?? '').get('page') ?? '1')
    const ifNone = args.find(arg => arg.startsWith('If-None-Match:'))?.slice('If-None-Match: '.length)
    calls.push({ endpoint, page, ...ifNone !== undefined ? { ifNone } : {} })
    const fixture = (endpoint === 'check-runs' ? fixtures.checks : fixtures.statuses).get(page)
    if (!fixture) return `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(endpoint === 'check-runs' ? { check_runs: [] } : [])}`
    if (fixture.etag && ifNone === fixture.etag) throw commandError({ stderr: 'gh: HTTP 304', code: 1 })
    const link = fixture.next
      ? `Link: <https://api.github.com/repos/acme/widgets/commits/abc/${endpoint}?per_page=100&page=${fixture.next}>; rel="next"\r\n` : ''
    const body = endpoint === 'check-runs' ? { check_runs: fixture.items } : fixture.items
    return `HTTP/2.0 200 OK\r\n${fixture.etag ? `ETag: ${fixture.etag}\r\n` : ''}${link}X-RateLimit-Remaining: 800\r\n\r\n${JSON.stringify(body)}`
  })
  return calls
}
const ciCalls = (calls: ReturnType<typeof serveCi>, endpoint: 'check-runs' | 'statuses') => calls.filter(call => call.endpoint === endpoint)
const pageEtags = (pages?: { etag?: string }[]) => pages?.map(page => page.etag)
/** Polls two fixture pages, applies `mutate`, then re-polls with the resulting page cache. */
async function pollAfterChange(mutate: (fixtures: CiFixtures) => void) {
  const fixtures = initialCi()
  const calls = serveCi(fixtures)
  const first = await pullChecksConditional(commands, 'abc')
  mutate(fixtures)
  calls.length = 0
  const next = await pullChecksConditional(commands, 'abc', first.cache)
  return { next, calls }
}
const twoPageCalls = (endpoint: 'check-runs' | 'statuses', first: string, second: string) => [
  { endpoint, page: 1, ifNone: first },
  { endpoint, page: 2, ifNone: second },
]
/** Re-polls after a second-page fixture change and checks the combined snapshot and per-page ETags. */
async function changeSecondPage(mutate: (fixtures: CiFixtures) => void,
  expected: { checks: unknown[]; statuses: unknown[]; checkTags: string[]; statusTags: string[] }) {
  const result = await pollAfterChange(mutate)
  expect(result.next.unchanged).toBe(false)
  expect(result.next.snapshot.checks).toEqual(expected.checks)
  expect(result.next.snapshot.statuses).toEqual(expected.statuses)
  expect(pageEtags(result.next.cache.checksPages)).toEqual(expected.checkTags)
  expect(pageEtags(result.next.cache.statusPages)).toEqual(expected.statusTags)
  return result
}

it('caches every CI page with its own ETag and only treats an endpoint as unchanged after all pages answer 304', async () => {
  const calls = serveCi(initialCi())
  const first = await pullChecksConditional(commands, 'abc')
  expect(first.snapshot).toEqual({ head: 'abc', checks: [
    { name: 'a', status: 'completed', conclusion: 'failure' }, { name: 'b', status: 'completed', conclusion: 'success' }],
  statuses: [{ context: 'build', state: 'success' }, { context: 'deploy', state: 'success' }] })
  expect(first.unchanged).toBe(false)
  expect(first.remaining).toBe(800)
  expect(first.cache.head).toBe('abc')
  expect(first.cache.checksPages?.map(page => [page.path, page.etag, page.next])).toEqual([
    ['commits/abc/check-runs?per_page=100', '"c1"', 'commits/abc/check-runs?per_page=100&page=2'],
    ['commits/abc/check-runs?per_page=100&page=2', '"c2"', undefined],
  ])
  expect(first.cache.statusPages?.map(page => [page.path, page.etag, page.next])).toEqual([
    ['commits/abc/statuses?per_page=100', '"s1"', 'commits/abc/statuses?per_page=100&page=2'],
    ['commits/abc/statuses?per_page=100&page=2', '"s2"', undefined],
  ])
  calls.length = 0
  const second = await pullChecksConditional(commands, 'abc', first.cache)
  expect(second.unchanged).toBe(true)
  expect(second.snapshot).toEqual(first.snapshot)
  expect(second.remaining).toBeUndefined()
  expect(calls).toEqual([
    { endpoint: 'check-runs', page: 1, ifNone: '"c1"' },
    { endpoint: 'check-runs', page: 2, ifNone: '"c2"' },
    { endpoint: 'statuses', page: 1, ifNone: '"s1"' },
    { endpoint: 'statuses', page: 2, ifNone: '"s2"' },
  ])
})

it('reports a page-2 check-run change when page 1 answers 304, while statuses stay unchanged', async () => {
  const { calls } = await changeSecondPage(
    fixtures => fixtures.checks.set(2, { etag: '"c2b"', items: [{ name: 'a', status: 'completed', conclusion: 'success' }] }),
    { checks: [{ name: 'a', status: 'completed', conclusion: 'success' }, { name: 'b', status: 'completed', conclusion: 'success' }],
      statuses: [{ context: 'build', state: 'success' }, { context: 'deploy', state: 'success' }],
      checkTags: ['"c1"', '"c2b"'], statusTags: ['"s1"', '"s2"'] })
  expect(ciCalls(calls, 'check-runs')).toEqual(twoPageCalls('check-runs', '"c1"', '"c2"'))
  expect(ciCalls(calls, 'statuses')).toHaveLength(2)
})

it('reports a page-2 status change when page 1 answers 304, while check-runs stay unchanged', async () => {
  const { calls } = await changeSecondPage(
    fixtures => fixtures.statuses.set(2, { etag: '"s2b"', items: [{ context: 'deploy', state: 'failure' }] }),
    { checks: [{ name: 'a', status: 'completed', conclusion: 'failure' }, { name: 'b', status: 'completed', conclusion: 'success' }],
      statuses: [{ context: 'build', state: 'success' }, { context: 'deploy', state: 'failure' }],
      checkTags: ['"c1"', '"c2"'], statusTags: ['"s1"', '"s2b"'] })
  expect(ciCalls(calls, 'statuses')).toEqual(twoPageCalls('statuses', '"s1"', '"s2"'))
  expect(ciCalls(calls, 'check-runs')).toHaveLength(2)
})

it('reuses page 2 when page 1 returns 200 with a new ETag', async () => {
  const { next, calls } = await pollAfterChange(fixtures =>
    fixtures.checks.set(1, { etag: '"c1b"', items: [{ name: 'b', status: 'in_progress', conclusion: null }], next: 2 }))
  expect(next.unchanged).toBe(false)
  expect(next.snapshot.checks).toEqual([
    { name: 'a', status: 'completed', conclusion: 'failure' }, { name: 'b', status: 'in_progress', conclusion: null }])
  expect(pageEtags(next.cache.checksPages)).toEqual(['"c1b"', '"c2"'])
  expect(ciCalls(calls, 'check-runs')).toEqual(twoPageCalls('check-runs', '"c1"', '"c2"'))
})

it('reconciles changed page counts, dropping stale cached pages and fetching newly linked pages', async () => {
  const fixtures = initialCi()
  const calls = serveCi(fixtures)
  const first = await pullChecksConditional(commands, 'abc')
  // Shrink to one page: page 1 is unchanged (304), page 2 is out of range (empty 200), and stale cached pages are dropped.
  fixtures.checks.delete(2)
  fixtures.statuses.delete(2)
  calls.length = 0
  const shrunk = await pullChecksConditional(commands, 'abc', first.cache)
  expect(shrunk.unchanged).toBe(false)
  expect(shrunk.cache.checksPages).toHaveLength(1)
  expect(shrunk.cache.statusPages).toHaveLength(1)
  expect(shrunk.snapshot).toEqual({ head: 'abc',
    checks: [{ name: 'b', status: 'completed', conclusion: 'success' }],
    statuses: [{ context: 'build', state: 'success' }] })
  expect(calls).toEqual([
    { endpoint: 'check-runs', page: 1, ifNone: '"c1"' },
    { endpoint: 'check-runs', page: 2, ifNone: '"c2"' },
    { endpoint: 'statuses', page: 1, ifNone: '"s1"' },
    { endpoint: 'statuses', page: 2, ifNone: '"s2"' },
  ])
  // Grow back to two pages through a changed Link on page 1; the new page 2 is fetched without a cached ETag.
  fixtures.checks.set(1, { etag: '"c1g"', items: [{ name: 'b', status: 'completed', conclusion: 'success' }], next: 2 })
  fixtures.checks.set(2, { etag: '"c2g"', items: [{ name: 'a', status: 'completed', conclusion: 'failure' }] })
  fixtures.statuses.set(1, { etag: '"s1g"', items: [{ context: 'build', state: 'success' }], next: 2 })
  fixtures.statuses.set(2, { etag: '"s2g"', items: [{ context: 'deploy', state: 'failure' }] })
  calls.length = 0
  const grown = await pullChecksConditional(commands, 'abc', shrunk.cache)
  expect(grown.unchanged).toBe(false)
  expect(grown.cache.checksPages).toHaveLength(2)
  expect(grown.cache.statusPages).toHaveLength(2)
  expect(grown.cache.checksPages?.[1]?.etag).toBe('"c2g"')
  expect(grown.snapshot.checks).toEqual([
    { name: 'a', status: 'completed', conclusion: 'failure' }, { name: 'b', status: 'completed', conclusion: 'success' }])
  expect(grown.snapshot.statuses).toEqual([{ context: 'build', state: 'success' }, { context: 'deploy', state: 'failure' }])
  expect(calls).toEqual([
    { endpoint: 'check-runs', page: 1, ifNone: '"c1"' },
    { endpoint: 'check-runs', page: 2 },
    { endpoint: 'statuses', page: 1, ifNone: '"s1"' },
    { endpoint: 'statuses', page: 2 },
  ])
})
it('revalidates cached pages on the topology interval and discovers a new page behind an unchanged first page', async () => {
  const checks = [{ name: 'lint', status: 'completed', conclusion: 'success' }]
  const statuses = [{ context: 'build', state: 'success' }]
  const fixtures: CiFixtures = {
    checks: new Map([[1, { etag: '"c1"', items: checks }]]),
    statuses: new Map([[1, { etag: '"s1"', items: statuses }]]),
  }
  const calls = serveCi(fixtures)
  const t0 = 1_000_000
  const first = await pullChecksConditional(commands, 'abc', undefined, undefined, t0)
  expect(first.cache.validatedAt).toBe(t0)
  calls.length = 0
  const idle = await pullChecksConditional(commands, 'abc', first.cache, undefined, t0 + CI_TOPOLOGY_REVALIDATE_MS - 1)
  expect(idle.unchanged).toBe(true)
  expect(calls).toEqual([
    { endpoint: 'check-runs', page: 1, ifNone: '"c1"' },
    { endpoint: 'statuses', page: 1, ifNone: '"s1"' },
  ])
  // Page 1 keeps its items and ETag but gains a Link to a new page 2.
  fixtures.checks.set(1, { etag: '"c1"', items: checks, next: 2 })
  fixtures.checks.set(2, { etag: '"c2"', items: [{ name: 'e2e', status: 'completed', conclusion: 'failure' }] })
  fixtures.statuses.set(1, { etag: '"s1"', items: statuses, next: 2 })
  fixtures.statuses.set(2, { etag: '"s2"', items: [{ context: 'deploy', state: 'failure' }] })
  calls.length = 0
  const changedAt = t0 + CI_TOPOLOGY_REVALIDATE_MS
  const next = await pullChecksConditional(commands, 'abc', idle.cache, undefined, changedAt)
  expect(next).toMatchObject({ unchanged: false, cache: { validatedAt: changedAt } })
  expect(next.snapshot.checks).toEqual([
    { name: 'e2e', status: 'completed', conclusion: 'failure' }, { name: 'lint', status: 'completed', conclusion: 'success' }])
  expect(next.snapshot.statuses).toEqual([{ context: 'build', state: 'success' }, { context: 'deploy', state: 'failure' }])
  expect(next.cache.checksPages).toHaveLength(2)
  expect(next.cache.statusPages).toHaveLength(2)
  expect(calls).toEqual([
    { endpoint: 'check-runs', page: 1 },
    { endpoint: 'check-runs', page: 2 },
    { endpoint: 'statuses', page: 1 },
    { endpoint: 'statuses', page: 2 },
  ])
})
it('reconciles a changed or shortened Link chain on revalidation and removes stale cached pages', async () => {
  const fixtures = initialCi()
  const calls = serveCi(fixtures)
  const t0 = 2_000_000
  const first = await pullChecksConditional(commands, 'abc', undefined, undefined, t0)
  fixtures.checks.set(1, { etag: '"c1"', items: [{ name: 'b', status: 'completed', conclusion: 'success' }], next: 3 })
  fixtures.checks.set(3, { etag: '"c3"', items: [{ name: 'c', status: 'completed', conclusion: 'failure' }] })
  fixtures.statuses.set(1, { etag: '"s1"', items: [{ context: 'build', state: 'success' }] })
  calls.length = 0
  const next = await pullChecksConditional(commands, 'abc', first.cache, undefined, t0 + CI_TOPOLOGY_REVALIDATE_MS)
  expect(next.unchanged).toBe(false)
  expect(next.snapshot.checks).toEqual([
    { name: 'b', status: 'completed', conclusion: 'success' }, { name: 'c', status: 'completed', conclusion: 'failure' }])
  expect(next.snapshot.statuses).toEqual([{ context: 'build', state: 'success' }])
  expect(next.cache.checksPages?.map(page => page.path)).toEqual([
    'commits/abc/check-runs?per_page=100',
    'commits/abc/check-runs?per_page=100&page=3',
  ])
  expect(next.cache.statusPages?.map(page => page.path)).toEqual(['commits/abc/statuses?per_page=100'])
  expect(calls).toEqual([
    { endpoint: 'check-runs', page: 1 },
    { endpoint: 'check-runs', page: 3 },
    { endpoint: 'statuses', page: 1 },
  ])
})
it('never treats a page without an ETag as conditionally reusable', async () => {
  const fixtures: CiFixtures = {
    checks: new Map([[1, { items: [{ name: 'lint', status: 'completed', conclusion: 'success' }] }]]),
    statuses: new Map([[1, { items: [{ context: 'build', state: 'success' }] }]]),
  }
  const calls = serveCi(fixtures)
  const t0 = 3_000_000
  const first = await pullChecksConditional(commands, 'abc', undefined, undefined, t0)
  expect(first.unchanged).toBe(false)
  expect(first.cache.checksPages?.[0]?.etag).toBeUndefined()
  expect(first.cache.statusPages?.[0]?.etag).toBeUndefined()
  calls.length = 0
  const second = await pullChecksConditional(commands, 'abc', first.cache, undefined, t0 + 1000)
  expect(second.unchanged).toBe(false)
  expect(calls).toEqual([
    { endpoint: 'check-runs', page: 1 },
    { endpoint: 'statuses', page: 1 },
  ])
})
it('fails loudly on a foreign or cyclic next-page Link', async () => {
  const run = vi.spyOn(commands, 'run')
  run.mockImplementation(async (_program, args) => {
    if (args[1]!.includes('/check-runs')) {
      const tag = /page=(\d+)/.exec(args[1]!)?.[1] ?? '1'
      const next = tag === '1' ? 2 : 1
      return `HTTP/2.0 200 OK\r\nLink: <https://api.github.com/repos/acme/widgets/commits/abc/check-runs?per_page=100&page=${next}>; rel="next"\r\n\r\n${JSON.stringify({ check_runs: [] })}`
    }
    return 'HTTP/2.0 200 OK\r\n\r\n[]'
  })
  await expect(pullChecksConditional(commands, 'abc')).rejects.toThrow('cyclic next page for check-runs')
  run.mockReset()
  run.mockImplementation(async () => `HTTP/2.0 200 OK\r\nLink: <https://api.github.com/repos/acme/widgets/commits/other/check-runs?page=2>; rel="next"\r\n\r\n${JSON.stringify({ check_runs: [] })}`)
  await expect(pullChecksConditional(commands, 'abc')).rejects.toThrow('unexpected next page for check-runs')
})
it('reads any requested PR’s CI on demand without restricting the author', async () => {
  const gh = vi.spyOn(commands, 'gh').mockResolvedValueOnce({ head: { sha: 'abc' }, user: { login: 'another-author' } }).mockResolvedValueOnce([{ check_runs: [] }])
  vi.spyOn(commands, 'pages').mockResolvedValue([])
  expect(await readGithub(commands, 'github/pulls/123/checks')).toEqual({ head: 'abc', checks: [], statuses: [] })
  expect(gh).toHaveBeenCalledTimes(2)
})

/** Fake GitHub REST API pull request review comment payload. */
const reviewComment = (id: number, reply?: number) => ({ id, url: `https://api.github.com/repos/acme/widgets/pulls/comments/${id}`,
  pull_request_review_id: 77, node_id: 'PRRC_x', path: 'src/render.ts', line: 43, original_line: 43, side: 'RIGHT', commit_id: 'abc',
  diff_hunk: '@@ -40,6 +40,8 @@\n   const title = view.title\n   const margin = 12\n+  const padding = 8',
  user: { login: id === 2 ? 'review-bot[bot]' : 'carol', id: 5, type: id === 2 ? 'Bot' : 'User', avatar_url: 'https://avatars/5', html_url: 'https://github.com/carol' },
  body: `comment ${id}`, created_at: `2026-09-09T00:00:0${id}Z`, updated_at: `2026-09-09T00:00:0${id}Z`,
  html_url: `https://github.com/acme/widgets/pull/9#discussion_r${id}`, author_association: 'MEMBER', reactions: { total_count: 0 },
  _links: { self: { href: 'x' } }, ...reply ? { in_reply_to_id: reply } : {} })
it('reads a page of review comments as messages: id, author, time, text, the comment each answers, and the file and line', async () => {
  vi.spyOn(commands, 'gh').mockResolvedValue([reviewComment(1), reviewComment(2, 1)])
  expect(await readGithub(commands, 'github/pulls/9/comments/1')).toEqual({ messages: [
    { id: '1', from: 'carol', at: '2026-09-09T00:00:01Z', text: 'comment 1', url: 'https://github.com/acme/widgets/pull/9#discussion_r1',
      path: 'src/render.ts', line: 43 },
    { id: '2', from: 'review-bot[bot]', at: '2026-09-09T00:00:02Z', text: 'comment 2', bot: true, reply_to: '1',
      url: 'https://github.com/acme/widgets/pull/9#discussion_r2', path: 'src/render.ts', line: 43 }] })
})
it('reads a review thread from any of its comments, the first with its file, line and diff lines', async () => {
  vi.spyOn(commands, 'pages').mockResolvedValue([reviewComment(3), reviewComment(2, 1), reviewComment(1), reviewComment(4, 3)].map(item => ({
    ...item, user: { login: item.user.login, type: item.user.type } })))
  const thread = await readGithub(commands, 'github/pulls/9/thread/2') as { messages: { id: string; text: string; reply_to?: string }[] }
  expect(thread.messages.map(message => [message.id, message.reply_to])).toEqual([['1', undefined], ['2', '1']])
  expect(thread.messages[0]!.text).toBe('src/render.ts:43\n   const title = view.title\n   const margin = 12\n+  const padding = 8\n\ncomment 1')
  await expect(readGithub(commands, 'github/issues/9/thread/2')).rejects.toThrow('require a pull request')
})
it('reads an Issue or PR as its author, time, title, state, description and a PR\'s branches', async () => {
  vi.spyOn(commands, 'gh').mockResolvedValue({ number: 9, id: 1, title: 'Fix the margin', state: 'open', body: 'Details', draft: true,
    user: { login: 'carol', type: 'User' }, created_at: '2026-09-09T00:00:00Z', html_url: 'https://github.com/acme/widgets/pull/9',
    head: { ref: 'agent/fix', sha: 'abc', repo: {} }, base: { ref: 'main' }, labels: [{ name: 'ui', color: 'fff' }], node_id: 'x', _links: {} })
  expect(await readGithub(commands, 'github/pulls/9')).toEqual({ number: 9, title: 'Fix the margin', state: 'open', draft: true, head: 'agent/fix',
    base: 'main', labels: ['ui'], id: '9', from: 'carol', at: '2026-09-09T00:00:00Z', text: 'Details', url: 'https://github.com/acme/widgets/pull/9' })
})
