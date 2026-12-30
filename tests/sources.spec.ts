import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, key, type Assessor, type Executor, type Thread, type Ticket, type Trigger } from '../src/core/index.ts'
import { backfillChat, consumerRetry, feishuKind, feishuTriggerId, feishuRef, feishuTime, feishuTrigger, historyEvent }
  from '../src/sources/feishu.ts'
import { KV } from '../src/kv.ts'
import { apply as applyFeishu, pollThreads as pollFeishuThreads } from '../src/sources/feishu.ts'
import { runFeishu } from '../src/sources/feishu-loops.ts'
import { commentTrigger, githubAddress, githubChannel, issueTrigger, type GithubComment, type GithubIssue } from '../src/sources/github-trigger.ts'
import { claimPull, observePull, pullEndNotices, pullOf, ticketBranch, type Pull } from '../src/sources/github-pull.ts'
import { ciCounts, ciFact, ciSummary } from '../src/sources/github-read.ts'
import { apply as applyGithub, githubKind, pollFailure, pollRound, REVERT_BOOTSTRAP_LOOKBACK_MS } from '../src/sources/github.ts'
import { pollThreads as pollGithubThreads } from '../src/sources/github.ts'
import { followWake, recordWake, WAKE_DETAIL_MAX, WAKE_RETRY_MS, WAKE_TRAIL_RECORDS, wakeDetail, wakeFoundNothing, type WakeFindings, type WakeTrail }
  from '../src/sources/github-wake.ts'
import { ringWake, watch } from '../src/sources/github.ts'
import { WAKE_POLL_MS } from '../src/sources/github.ts'
import { pause } from '../src/sources/poll.ts'
import { revertReferences } from '../src/sources/github-regret.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import type { SourceKind } from '../src/sources/kind.ts'
import { ACTIVE_POLL_MS, ACTIVE_WINDOW_MS, cursorAt, DORMANT_POLL_MS, POLL_CONCURRENCY, POLL_HORIZON_MS } from '../src/sources/poll.ts'
import { deferred } from './fixtures/async.ts'
import { Store } from '../src/app/store.ts'
import { Commands, commandError } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { SetupError, type SetupProblem } from '../src/setup.ts'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MEMBER = 'ou_alice'
function host(given: Partial<SourceContextDeps> = {}) {
  // The Executor's settings, which name the base clone a Ticket's branch is read from, are the fixtures' own unless a test says
  // otherwise.
  const overrides: Partial<SourceContextDeps> = { executor: { baseClone: '', baseCloneTemplate: '', baseCloneRoots: [] }, ...given }
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'sources-')), 'db.sqlite'))
  const settings = SettingsSchema.parse({ policy: { sources: { feishu: { allowed: [{ id: 'ou_alice', name: 'Alice' }], syncChat: 'oc_team' }, github: { allowed: [{ id: 'alice' }] } } }, eval: { mode: 'auto' }, sources: { feishu: { enabled: true, config: { chats: [{ chatId: 'oc_team', listen: 'mentions' }, { chatId: 'oc_observed', listen: 'all' }], directMessages: true } } } })
  store.saveSettings(settings)
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  // The deployment resolves before the Commands do, so an override reaches every scope check.
  const deployment = given.deployment ?? testDeployment()
  // The harness simulates a long-running deployment: its watermark predates every fixture timestamp, so seeded cursors
  // and fixture dates inside the simulated past are never clamped by the creation watermark.
  store.set(KV.migration.watermark, '2026-09-01T00:00:00.000Z')
  sources.register(feishuKind); sources.register(githubKind)
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const worker: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const outbox = { send: () => {}, status: () => undefined, dropped: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor: worker, outbox })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  // Record outbound messages in the store without sending them.
  const parts: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources, deployment,
    ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  // The Sources' functions take the context; plugin entries and kind callbacks take the host, which builds each kind's context.
  const value = { ...parts, context: (kind: SourceKind) => sourceContextOf(parts, { kind: kind.kind, health: sources.entryNames(kind) }) }
  const context = sourceContextOf(parts, { kind: 'feishu', health: ['github', 'feishu', 'history'] })
  const health = overrides.sources ? healthOf.get(overrides.sources)!.all : board.all
  // `worker` is the Executor the Engine drives; `executor` on the returned host is the Context's, the settings a Source reads.
  return { ...value, ...context, health, store, engine, commands: parts.commands, receive, worker }
}
const healthOf = new WeakMap<SourceRegistry, HealthBoard>()
function emptyRegistry(): SourceRegistry {
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => SettingsSchema.parse({}), board)
  healthOf.set(sources, board)
  return sources
}
const subscribed = (h: ReturnType<typeof host>, ref: { source: string; id: string }, meta: Record<string, unknown> = {}) =>
  h.store.threads.save({ key: `${ref.source}:${ref.id}`, ref, createdAt: new Date().toISOString(), subscriptions: ['ticket'], correlated: [], pending: [], meta })
const openTicket = (id: string): Ticket => ({ id, title: id, decisionId: `d-${id}`, mandate: { strength: 'explicit', policyVersion: '',
  basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' },
  channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '', origin: { triggerId: `source-${id}`, triggerIds: [] } })
const execution = (name: string) => ({ name, directory: `/w/${name}`, assignment: '' })
const pulled = (number: number) => ({ follows: [{ thread: `github:acme/widgets#${number}`, own: true }] })
const endedPull = (number: number, at: string, merged = true): Pull =>
  ({ ...openPull(number), state: 'closed', merged, ...merged ? { merged_at: at } : { closed_at: at } })
const agentsPull = (number: number, ref: string): Pull =>
  ({ ...openPull(number), user: { login: 'agent-bot' }, head: { sha: 'abc', ref, repo: { full_name: 'acme/widgets' } } })
const openPull = (number: number) => ({ repository: 'acme/widgets', number, title: 'Fix the margin', state: 'open',
  html_url: `https://github.com/acme/widgets/pull/${number}`, user: { login: 'carol' },
  head: { sha: 'abc', ref: 'fix', repo: { full_name: 'acme/widgets' } } })
const notification = (number: number, kind: 'issues' | 'pulls' = 'issues') => ({ id: `n${number}`, updated_at: '2026-09-09T00:00:00Z',
  reason: 'mention',
  repository: { full_name: 'acme/widgets' }, subject: { url: `https://api.github.com/repos/acme/widgets/${kind}/${number}`,
    type: kind === 'pulls' ? 'PullRequest' : 'Issue', title: '' } })
const refused = (status: number, text: string) => commandError({ stderr: `gh: ${text} (HTTP ${status})`, code: 1 })
/** Stubs `gh api` calls against `acme/widgets` and returns the requested paths in order. */
function github(h: ReturnType<typeof host>, routes: Record<string, unknown>): string[] {
  const reads: string[] = []
  vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
    reads.push(args[1]!.replace(/^repos\/acme\/widgets\//, ''))
    const path = reads.at(-1)!.split('?')[0]!
    const list = /\/(comments|reviews|statuses)$/.test(path) || path === 'commits' ? [] : refused(404, 'Not Found')
    const route = routes[path] ?? (path.endsWith('/check-runs') ? { check_runs: [] } : list)
    const value: unknown = typeof route === 'function' ? (route as () => unknown)() : route
    if (value instanceof Error) throw value
    if (args.includes('--include')) return `HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${JSON.stringify(value)}`
    return JSON.stringify(args.includes('--slurp') ? [value] : value)
  })
  return reads
}
const bare = (reads: string[]) => reads.map(path => path.split('?')[0])
const orgNotification = (full: string, number: number) => ({ ...notification(number), id: `n-${full}-${number}`,
  repository: { full_name: full }, subject: { ...notification(number).subject, url: `https://api.github.com/repos/${full}/issues/${number}` } })
const orgConfig = (h: ReturnType<typeof host>, config: Record<string, unknown>) =>
  h.store.saveSettings({ ...h.store.settings(), sources: { ...h.store.settings().sources, github: { enabled: true, config } } })
/** Stubs `gh api` for organization-mode notification admission against any repository; returns the requested paths. */
function orgGithub(h: ReturnType<typeof host>, notifications: unknown[]): string[] {
  const reads: string[] = []
  vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
    const path = String(args[1])
    reads.push(path)
    if (path.startsWith('notifications'))
      return args.includes('--include') ? `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(notifications)}` : JSON.stringify(notifications)
    if (path.startsWith('orgs/')) return args.includes('--include') ? 'HTTP/2.0 200 OK\r\n\r\n[]' : '[]'
    if (path.includes('/comments?') || path.endsWith('/comments')) return '[]'
    const match = /^repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(path)
    if (!match) return '[]'
    const [, repo, number] = match
    return JSON.stringify({ id: 1000 + Number(number), number: Number(number), title: 'Issue', body: 'details', state: 'open',
      created_at: '2026-09-09T00:00:00Z', html_url: `https://github.com/${repo}/issues/${number}`, user: { login: 'alice', type: 'User' } })
  })
  return reads
}
describe('feishu source', () => {
  it('registers its kind without a bot, and names on its health what setup still needs', async () => {
    const run = async (overrides: Partial<SourceContextDeps>) => {
      // The fixture's registry already holds the kind; this one starts empty so the plugin's registration shows.
      const value = host({ sources: emptyRegistry(), ...overrides })
      const disposers: (() => unknown)[] = []
      applyFeishu({ orchestrator: value, effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
      await vi.waitFor(() => expect(value.health.history).toBeDefined())
      const registered = value.sources.kind('feishu')
      // Snapshot health before disposal clears the registered entries.
      const health = { ...value.health }
      for (const dispose of disposers) await dispose()
      return { ...value, registered, health }
    }
    const unset = await run({ deployment: testDeployment({ feishu: undefined }) })
    expect(unset.registered).toBe(feishuKind)
    expect(unset.health).toMatchObject({ feishu: { state: 'paused', code: 'feishuCliUnset' }, history: { state: 'paused', code: 'feishuBotMissing' } })
    const problem = new SetupError('feishuBotNotReady', { app: 'cli_bot', status: 'missing' }).problem
    const refused = await run({ deployment: testDeployment({ feishu: undefined }), feishuProblem: problem })
    // A failed bot check waits for the operator's fix and a check; it does not retry by itself like a polling error.
    expect(refused.health.feishu).toEqual({ state: 'paused', detail: problem.detail })
    expect((await run({ configured: () => false })).health.feishu).toEqual({ state: 'paused', detail: 'Waiting for the deployment check', code: 'setupPending' })
  })
  it('translates live events into triggers keyed by root message, and drops the bot\'s own messages', () => {
    const trigger = feishuTrigger({ message_id: 'om_2', chat_id: 'oc_1', chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: 'hi', create_time: '1757376000000', mentions: [{ id: 'cli_bot' }], root_id: 'om_1', parent_id: 'om_1', thread_id: 'omt_1', message_app_link: 'https://applink/x' }, 'ou_bot', 'cli_bot')!
    expect(trigger).toMatchObject({ id: key('feishu', 'om_2'), source: 'feishu', threads: [{ source: 'feishu', id: 'oc_1:om_1' }], actor: { source: 'feishu', id: MEMBER }, human: true, at: '2025-09-09T00:00:00.000Z', url: 'https://applink/x', channel: { source: 'feishu', address: { chatId: 'oc_1', messageId: 'om_2' } }, meta: { chatId: 'oc_1', direct: false, mentioned: true, rootId: 'om_1', parentId: 'om_1', threadId: 'omt_1', messageId: 'om_2' } })
    expect(trigger.addressed).toBe('mention')
    expect(feishuTrigger({ message_id: 'om_5', chat_id: 'oc_2', chat_type: 'p2p', sender_id: MEMBER, sender_type: 'user', content: 'hi', create_time: '1' }, 'ou_bot', 'cli_bot')!.addressed).toBe('direct')
    expect(feishuTrigger({ message_id: 'om_6', chat_id: 'oc_1', chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: 'hi', create_time: '1' }, 'ou_bot', 'cli_bot')).not.toHaveProperty('addressed')
    expect(feishuRef(trigger)).toEqual({ triggerId: trigger.id, chatId: 'oc_1', messageId: 'om_2', at: trigger.at })
    expect(feishuTrigger({ message_id: 'om_3', chat_id: 'oc_1', chat_type: 'p2p', sender_id: 'ou_bot', sender_type: 'bot', content: 'me', create_time: '1' }, 'ou_bot', 'cli_bot')).toBeUndefined()
    expect(feishuTrigger(historyEvent({ message_id: 'om_4', chat_id: 'oc_1', create_time: '2', sender: { id: 'ou_x', sender_type: 'app' }, body: { content: '{"text":"from app"}' } }, 'oc_1', false), 'ou_bot', 'cli_bot')).toMatchObject({ human: false, text: 'from app', threads: [{ id: 'oc_1:om_4' }] })
  })
  it('polls subscribed threads and stores unseen replies as triggers on that thread', async () => {
    const h = host()
    const source = feishuTrigger({ message_id: 'om_root', chat_id: 'oc_1', chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: '@bot fix', create_time: '1', mentions: [{ id: 'ou_bot' }] }, 'ou_bot', 'cli_bot')!
    h.store.triggers.save(source)
    subscribed(h, source.threads[0]!, { chatId: 'oc_1', messageId: 'om_root', sourceTriggerId: source.id })
    h.store.threads.save({ ...h.store.threads.get('feishu:oc_1:om_root')!, createdAt: '2025-09-01T00:00:00Z',
      lastAt: new Date().toISOString() })
    const reply = { message_id: 'om_reply', chat_id: 'oc_1', msg_type: 'text', content: 'more details', sender: { id: 'ou_guest', sender_type: 'user' }, create_time: '1757376000000', thread_id: 'omt_1', root_id: 'om_root', mentions: [] }
    const mine = { ...reply, message_id: 'om_mine', sender: { id: 'ou_bot', sender_type: 'app', open_bot_id: 'ou_bot' } }
    const earlier = { ...reply, message_id: 'om_old', create_time: '1700000000000' }
    const lark = vi.spyOn(h.commands, 'lark').mockImplementation(async args => {
      if (args[0] === 'api') return { items: [{ message_id: 'om_root', chat_id: 'oc_1', thread_id: 'omt_1' }] }
      if (args[1] === '+messages-mget') return { messages: [] }
      return { thread_id: 'omt_1', has_more: false, messages: [mine, reply, earlier] }
    })
    await pollFeishuThreads(h)
    expect(h.receive).toHaveBeenCalledTimes(1)
    expect(h.receive.mock.calls[0]![0]).toMatchObject({ id: key('feishu', 'om_reply'), threads: [{ source: 'feishu', id: 'oc_1:om_root' }],
      actor: { id: 'ou_guest' }, human: true, text: 'more details', meta: expect.objectContaining({ threadId: 'omt_1' }) })
    expect(h.store.get('thread-seen:feishu:oc_1:om_root')).toEqual(expect.arrayContaining(['om_reply', 'om_mine', 'om_old']))
    expect(h.store.threads.get('feishu:oc_1:om_root')?.meta).toMatchObject({ threadId: 'omt_1', url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1', facts: { chat: { value: 'oc_1' } } })
    lark.mockRejectedValue(new Error('rate limited'))
    // A live ticket keeps the Thread polled every round, so the next attempt records its failure.
    h.store.tickets.save(openTicket('ticket'))
    await pollFeishuThreads(h)
    expect(h.store.threads.get('feishu:oc_1:om_root')?.meta.pollError).toContain('rate limited')
    h.store.close()
  })
  it('translates a polled topic reply as the event consumer translates the live event', async () => {
    const h = host()
    // A direct-message chat the bot knows from its events.
    h.store.set('feishu-chats', { oc_dm: true })
    const source = feishuTrigger({ message_id: 'om_root', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: MEMBER, sender_type: 'user',
      content: 'fix it', create_time: '1757376000000' }, 'ou_bot', 'cli_bot')!
    h.store.triggers.save(source)
    subscribed(h, source.threads[0]!)
    h.store.threads.save({ ...h.store.threads.get('feishu:oc_dm:om_root')!, createdAt: '2025-09-01T00:00:00Z',
      lastAt: new Date().toISOString() })
    const page = (message_id: string, sender: Record<string, string>, extra: Record<string, unknown> = {}) => ({ message_id,
      chat_id: 'oc_dm', msg_type: 'text', content: 'and the header', sender,
      create_time: '2026-09-11 12:00', thread_id: 'omt_dm', ...extra })
    vi.spyOn(h.commands, 'lark').mockImplementation(async args => {
      if (args[0] === 'api') return { items: [{ message_id: 'om_root', chat_id: 'oc_dm', thread_id: 'omt_dm' }] }
      if (args[1] === '+messages-mget') return { messages: [] }
      // The page lists the reply without its root, and the bot's own message by its app.
      const messages = [page('om_mine', { id: 'cli_bot', sender_type: 'app' }), page('om_reply', { id: MEMBER, sender_type: 'user' })]
      return { thread_id: 'omt_dm', has_more: false, messages }
    })
    await pollFeishuThreads(h)
    const live = feishuTrigger({ message_id: 'om_reply', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: MEMBER, sender_type: 'user',
      content: 'and the header',
      create_time: String(Date.parse('2026-09-11 12:00')), root_id: 'om_root', thread_id: 'omt_dm' }, 'ou_bot', 'cli_bot')
    expect(h.receive.mock.calls.map(([trigger]) => trigger)).toEqual([live])
    expect(live).toMatchObject({ addressed: 'direct', threads: [{ source: 'feishu', id: 'oc_dm:om_root' }] })
    h.store.close()
  })
  it('reads message times given as epoch milliseconds or as local times, and refuses others', () => {
    expect(feishuTime('1757376000000')).toBe('2025-09-09T00:00:00.000Z')
    expect(feishuTime('2026-09-11 12:00')).toBe(new Date(2026, 8, 11, 12, 0).toISOString())
    expect(() => feishuTime('soon')).toThrow('Unreadable Feishu message time')
  })
  it('polls a subscribed topic while a live ticket follows it or it had a message in the last two weeks', async () => {
    const h = host()
    const source = feishuTrigger({ message_id: 'om_root', chat_id: 'oc_1', chat_type: 'group', sender_id: MEMBER, sender_type: 'user',
      content: 'fix', create_time: '1' }, 'ou_bot', 'cli_bot')!
    h.store.triggers.save(source)
    subscribed(h, source.threads[0]!)
    h.store.threads.save({ ...h.store.threads.get('feishu:oc_1:om_root')!,
      lastAt: new Date(Date.now() - 15 * 24 * 3600_000).toISOString() })
    const lark = vi.spyOn(h.commands, 'lark').mockResolvedValue({ items: [] })
    await pollFeishuThreads(h)
    expect(lark).not.toHaveBeenCalled()
    h.store.tickets.save(openTicket('ticket'))
    await pollFeishuThreads(h)
    expect(lark).toHaveBeenCalled()
    h.store.close()
  })
  it('keeps a quiet topic in history recovery while a subscribed Thread that is polled follows it', async () => {
    const h = host()
    const day = 24 * 3600_000
    const source = feishuTrigger({ message_id: 'om_root', chat_id: 'oc_team', chat_type: 'group', sender_id: MEMBER, sender_type: 'user',
      content: 'fix', create_time: String(Date.now() - 30 * day), thread_id: 'omt_followed' }, 'ou_bot', 'cli_bot')!
    h.store.triggers.save(source)
    subscribed(h, source.threads[0]!)
    h.store.tickets.save(openTicket('ticket'))
    const old = new Date(Date.now() - 30 * day).toISOString()
    h.store.set('feishu-history-threads:oc_team', { omt_followed: old, omt_quiet: old })
    vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    vi.spyOn(h.commands, 'lark').mockResolvedValue({ has_more: false, items: [] })
    const now = new Date().toISOString()
    await backfillChat(h, 'oc_team', false, new Date(Date.now() - 60_000).toISOString(), now, new AbortController().signal)
    expect(h.store.get('feishu-history-threads:oc_team')).toEqual({ omt_followed: old })
    h.store.close()
  })
  it('refuses a history page with a message outside its chat or topic, and a page token that does not advance', async () => {
    const h = host()
    vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    const message = (fields: Record<string, unknown>) => ({ message_id: 'om_1', chat_id: 'oc_team', create_time: String(Date.now() - 1000),
      sender: { id: MEMBER, sender_type: 'user' }, body: { content: '{"text":"hi"}' }, ...fields })
    const lark = vi.spyOn(h.commands, 'lark')
    const now = new Date().toISOString()
    const recover = () => backfillChat(h, 'oc_team', false, new Date(Date.now() - 60_000).toISOString(), now, new AbortController().signal)
    lark.mockResolvedValueOnce({ has_more: false, items: [message({ chat_id: 'oc_other' })] })
    await expect(recover()).rejects.toThrow('outside the requested chat or thread')
    // A topic's page that holds a message of another topic.
    h.store.set('feishu-history-threads:oc_team', { omt_1: now })
    lark.mockResolvedValueOnce({ has_more: false, items: [] }).mockResolvedValueOnce({ has_more: false, items: [message({ thread_id: 'omt_2' })] })
    await expect(recover()).rejects.toThrow('outside the requested chat or thread')
    h.store.set('feishu-history-threads:oc_team', {})
    const stuck = { has_more: true, page_token: 'p1', items: [] }
    lark.mockResolvedValueOnce(stuck).mockResolvedValueOnce(stuck)
    await expect(recover()).rejects.toThrow('did not advance')
    lark.mockResolvedValueOnce({ has_more: true, items: [] })
    await expect(recover()).rejects.toThrow('did not advance')
    h.store.close()
  })
  it('stops reading a polled topic at the first message it knew, once the topic\'s first poll ran', async () => {
    const h = host()
    const source = feishuTrigger({ message_id: 'om_root', chat_id: 'oc_1', chat_type: 'group', sender_id: MEMBER, sender_type: 'user',
      content: '@bot fix', create_time: '1', mentions: [{ id: 'ou_bot' }] }, 'ou_bot', 'cli_bot')!
    h.store.triggers.save(source)
    subscribed(h, source.threads[0]!, { chatId: 'oc_1', messageId: 'om_root', sourceTriggerId: source.id })
    h.store.threads.save({ ...h.store.threads.get('feishu:oc_1:om_root')!, lastAt: new Date().toISOString() })
    h.store.set('thread-seen:feishu:oc_1:om_root', ['om_2'])
    h.store.set('thread-initialized:feishu:oc_1:om_root', true)
    const reply = (id: string) => ({ message_id: id, chat_id: 'oc_1', msg_type: 'text', content: `reply ${id}`, create_time: String(Date.now()),
      sender: { id: 'ou_guest', sender_type: 'user' }, thread_id: 'omt_1', root_id: 'om_root' })
    const lark = vi.spyOn(h.commands, 'lark').mockImplementation(async args => {
      if (args[0] === 'api') return { items: [{ message_id: 'om_root', chat_id: 'oc_1', thread_id: 'omt_1' }] }
      if (args[1] === '+messages-mget') return { messages: [] }
      // Newest first: a new reply, then the one the Thread knew, and an older page that is not read.
      return { thread_id: 'omt_1', has_more: true, page_token: 'older', messages: [reply('om_3'), reply('om_2')] }
    })
    await pollFeishuThreads(h)
    expect(h.receive.mock.calls.map(([trigger]) => trigger.meta.messageId)).toEqual(['om_3'])
    expect(lark.mock.calls.filter(([args]) => args[1] === '+threads-messages-list')).toHaveLength(1)
    h.store.close()
  })
  it('recovers the topics of a chat while they had a message in the last two weeks, and forgets quieter ones', async () => {
    const h = host()
    const day = 24 * 3600_000
    const start = Date.parse('2026-09-01T00:00:00.000Z')
    h.store.set('feishu-history-threads:oc_team', { omt_old: new Date(start).toISOString() })
    let round = 0
    const scans: string[] = []
    vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    vi.spyOn(h.commands, 'lark').mockImplementation(async args => {
      const params = JSON.parse(args[args.indexOf('--params') + 1]!) as { container_id_type: string; container_id: string }
      scans.push(params.container_id)
      // Each day's chat scan yields one new thread; thread scans return no further messages.
      return { has_more: false, items: params.container_id_type === 'chat' ? [{ message_id: `om_${round}`, chat_id: 'oc_team',
        create_time: String(start + round * day), thread_id: `omt_${round}`,
        sender: { id: 'ou_bob', sender_type: 'user' }, body: { content: '{"text":"hi"}' } }] : [] }
    })
    for (round = 0; round < 30; round++) {
      scans.length = 0
      const since = new Date(start + round * day - 60_000).toISOString()
      await backfillChat(h, 'oc_team', false, since, new Date(start + round * day + 60_000).toISOString(), new AbortController().signal)
      if (round === 0) expect(scans).toContain('omt_old')
    }
    // The chat, and the topics with a message in the last 14 days.
    expect(scans).toHaveLength(1 + 14)
    expect(Object.keys(h.store.get<Record<string, string>>('feishu-history-threads:oc_team')!)).toHaveLength(14)
    expect(h.store.get<Record<string, string>>('feishu-history-threads:oc_team')!.omt_29).toBe(new Date(start + 29 * day).toISOString())
    h.store.close()
  })
  it('skips and counts a history message it cannot read, and takes in the others', async () => {
    const h = host()
    vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    const item = (id: string) => ({ message_id: id, chat_id: 'oc_team', create_time: String(Date.now()), sender: { id: MEMBER,
      sender_type: 'user' },
      body: { content: '{"text":"@bot fix it"}' } })
    vi.spyOn(h.commands, 'lark').mockResolvedValue({ has_more: false, items: [item('om_good'), { message_id: 'om_bad',
      chat_id: 'oc_team' }] })
    const tally = { skipped: 0 }
    const since = new Date(Date.now() - 60_000).toISOString()
    await backfillChat(h, 'oc_team', false, since, new Date().toISOString(), new AbortController().signal, tally)
    expect(tally.skipped).toBe(1)
    expect(h.receive.mock.calls.map(([trigger]) => trigger.meta.messageId)).toEqual(['om_good'])
    h.store.close()
  })
  it('waits a second before restarting the event consumer after a run that stayed up for a minute, and backs off otherwise', () => {
    expect(consumerRetry(undefined, 0)).toBe(1000)
    expect(consumerRetry(1000, 500)).toBe(2000)
    expect(consumerRetry(32_000, 500)).toBe(60_000)
    expect(consumerRetry(60_000, 120_000)).toBe(1000)
  })
  it('syncs its part of the Policy from the sync chat: people who left are removed, names follow the chat, new people are appended', async () => {
    const h = host()
    // The sync reads the chat under its signal, so stopping the sync stops the read.
    const withSignal = vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    const lark = vi.spyOn(h.commands, 'lark').mockResolvedValue({ users: [{ member_id: 'ou_carol', name: 'Carol' }, { member_id: MEMBER, name: 'Alice Li' }], has_more: false })
    const sync = feishuKind.policy!.sync!
    expect(sync.ready({ allowed: [] })).toBe(false)
    const signal = new AbortController().signal
    expect(await sync.run(h, { allowed: [{ id: MEMBER, name: 'Alice' }, { id: 'ou_bob', name: 'Bob' }], syncChat: 'oc_team' }, signal))
      .toEqual({ allowed: [{ id: MEMBER, name: 'Alice Li' }, { id: 'ou_carol', name: 'Carol' }], syncChat: 'oc_team' })
    expect(withSignal).toHaveBeenCalledWith(signal)
    expect(lark.mock.calls[0]![0]).toEqual(expect.arrayContaining(['+chat-members-list', '--chat-id', 'oc_team']))
    lark.mockResolvedValue({ users: [], has_more: true })
    await expect(sync.run(h, { allowed: [], syncChat: 'oc_team' }, new AbortController().signal)).rejects.toThrow('incomplete member list')
    h.store.close()
  })
})
describe('a wake that finds nothing', () => {
  const wake = (families: readonly ('notifications' | 'repository' | 'threads')[], at = '2026-10-01T00:00:00Z'): WakeTrail => ({ families, at, looks: [] })
  /** A round that answers `answers` in order, recording the families it was asked to run first. */
  const rounds = (answers: (WakeFindings | undefined | Error)[]) => {
    const ran: (readonly string[])[] = []
    return { ran, round: async (families: readonly string[]) => {
      ran.push(families)
      const answer = answers[Math.min(ran.length, answers.length) - 1]
      if (answer instanceof Error) throw answer
      return answer
    } }
  }
  it('tells a wake that found nothing from one that found work, and judges only the families it ran', async () => {
    expect(wakeFoundNothing({ notifications: 0, repository: 0 }, ['notifications', 'repository'])).toBe(true)
    expect(wakeFoundNothing({ notifications: 0, repository: 2 }, ['notifications', 'repository'])).toBe(false)
    expect(wakeFoundNothing({ notifications: 1, repository: 0 }, ['notifications', 'repository'])).toBe(false)
    // A family the round did not run, or a read that failed, is no evidence that the wake found nothing.
    expect(wakeFoundNothing({ notifications: 0 }, ['notifications', 'repository'])).toBe(false)
    expect(wakeFoundNothing({}, [])).toBe(false)
    expect(wakeFoundNothing(undefined, ['notifications'])).toBe(false)
    // `threads` reports no count, so a pull request wake is judged by the families beside it.
    expect(wakeFoundNothing({ notifications: 0 }, ['notifications', 'threads'])).toBe(true)
    expect(wakeFoundNothing({ notifications: 2 }, ['notifications', 'threads'])).toBe(false)
    expect(wakeFoundNothing({ repository: 0 }, ['threads', 'repository'])).toBe(true)
  })
  it('does not judge, and so does not retry, a wake that points at threads alone', async () => {
    // A Thread's read reports no count yet, so a wake that points at `threads` and nothing countable cannot tell a round
    // that found nothing from one that failed to read: it runs one round and records no absence rather than retrying
    // blindly. The periodic round is what covers such a wake, since `pollTicketBranches` reads every open Ticket's branch on it.
    expect(wakeFoundNothing({}, ['threads'])).toBe(false)
    expect(wakeFoundNothing({ notifications: 0 }, ['threads'])).toBe(false)
    const h = host()
    const ran: (readonly string[])[] = []
    const trail = wake(['threads'], '2026-10-01T00:00:00Z')
    await followWake(h, trail, async families => { ran.push(families); return {} }, new AbortController().signal)
    expect(ran).toHaveLength(1)
    expect(trail.looks).toHaveLength(1)
    expect(h.store.get(KV.github.wakes)).toBeUndefined()
    h.store.close()
  })
  it('retries a pull request wake that found nothing, judged by the families beside its threads', async () => {
    vi.useFakeTimers()
    const h = host()
    const { ran, round } = rounds([{ notifications: 0 }, { notifications: 0 }])
    try {
      const followed = followWake(h, wake(['threads', 'notifications']), round as never, new AbortController().signal)
      for (const delay of WAKE_RETRY_MS) await vi.advanceTimersByTimeAsync(delay)
      await followed
      // Every round reads the wake's own families first, threads included: a pull request wake retries like any other.
      expect(ran.map(families => [...families])).toEqual(Array.from({ length: WAKE_RETRY_MS.length + 1 }, () => ['threads', 'notifications']))
      expect(h.store.get(KV.github.wakes)).toHaveLength(1)
    } finally { vi.useRealTimers(); h.store.close() }
  })
  it('runs the wake\'s families first, retrying them a few times within the first minute before it records an absence', async () => {
    vi.useFakeTimers()
    const h = host()
    const clock = { now: Date.parse('2026-10-01T00:00:00Z') }
    const { ran, round } = rounds([{ notifications: 0, repository: 0 }, { notifications: 0, repository: 0 }, { notifications: 0, repository: 0 }])
    const trail = wake(['notifications', 'repository'], '2026-09-30T23:59:58Z')
    try {
      const followed = followWake(h, trail, round as never, new AbortController().signal, () => clock.now)
      // Every round of the wake reads the families it pointed at first, so the notification it announced is looked for again.
      for (const delay of WAKE_RETRY_MS) {
        clock.now += delay
        await vi.advanceTimersByTimeAsync(delay)
      }
      await followed
      expect(ran.map(families => [...families])).toEqual(Array.from({ length: WAKE_RETRY_MS.length + 1 }, () => ['notifications', 'repository']))
      expect(WAKE_RETRY_MS.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(60_000)
      // The last look is the line's last instant: the record says when a wake was received and when it looked.
      const [line] = h.store.get(KV.github.wakes) ?? []
      expect(line).toMatch(/^wake received 2026-09-30T23:59:58\.000Z, looked 2026-10-01T00:00:00\.000Z, retried .+, found nothing$/)
      expect(line!.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g)).toHaveLength(WAKE_RETRY_MS.length + 2)
      expect(h.health.github).toMatchObject({ state: 'ready', detail: line })
    } finally { vi.useRealTimers(); h.store.close() }
  })
  it('stops at the round that finds work, and records no absence', async () => {
    vi.useFakeTimers()
    const h = host()
    const { ran, round } = rounds([{ notifications: 0, repository: 0 }, { notifications: 0, repository: 1 }])
    try {
      const followed = followWake(h, wake(['notifications', 'repository']), round as never, new AbortController().signal)
      await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS[0]!)
      await followed
      expect(ran).toHaveLength(2)
      expect(h.store.get(KV.github.wakes)).toBeUndefined()
    } finally { vi.useRealTimers(); h.store.close() }
  })
  it('records the wake as received when its retry rounds fail, never as a wake that found nothing', async () => {
    vi.useFakeTimers()
    const h = host()
    const { round } = rounds([{ notifications: 0, repository: 0 }, new Error('gh: Service Unavailable (HTTP 503)')])
    try {
      const followed = followWake(h, wake(['notifications', 'repository']), round as never, new AbortController().signal)
      await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS[0]!)
      await followed
      expect(h.store.get(KV.github.wakes)).toEqual([expect.stringMatching(/^wake received 2026-10-01T00:00:00\.000Z, looked .+, and its rounds then failed$/)])
      expect(h.store.get(KV.github.wakes)![0]).not.toContain('found nothing')
    } finally { vi.useRealTimers(); h.store.close() }
  })
  it('runs one round for a wake that asked for the whole round, and stops its retry when the loop ends', async () => {
    vi.useFakeTimers()
    const h = host()
    const { ran, round } = rounds([{ notifications: 0, repository: 0 }])
    const controller = new AbortController()
    try {
      await followWake(h, wake([], '2026-10-01T00:00:00Z'), round as never, controller.signal)
      expect(ran).toHaveLength(1)
      // An aborted loop ends a wake's pending retry without writing anything: it is neither a found nor an absence.
      const pending = followWake(h, wake(['notifications', 'repository']), round as never, controller.signal)
      controller.abort()
      await vi.advanceTimersByTimeAsync(WAKE_RETRY_MS[0]!)
      await pending
      expect(ran).toHaveLength(2)
      expect(h.store.get(KV.github.wakes)).toBeUndefined()
    } finally { vi.useRealTimers(); h.store.close() }
  })
  it('keeps a bounded series of the last wakes, newest last, and names its newest on an ordinary round', async () => {
    const h = host()
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
      const path = String(args[1]).split('?')[0]!
      return args.includes('--include') ? 'HTTP/2.0 200 OK\r\n\r\n[]' : JSON.stringify(path.endsWith('/comments') ? [] : {})
    })
    for (let index = 0; index < WAKE_TRAIL_RECORDS + 2; index += 1)
      recordWake(h, `wake received 2026-10-01T00:00:0${index % 10}.000Z, looked 2026-10-01T00:00:0${(index + 1) % 10}.000Z, found nothing`)
    const trail = h.store.get(KV.github.wakes)!
    expect(trail).toHaveLength(WAKE_TRAIL_RECORDS)
    // The newest is the one just written: the two oldest fell off the bounded series.
    expect(trail.at(-1)).toContain(`looked 2026-10-01T00:00:0${(WAKE_TRAIL_RECORDS + 2) % 10}.000Z`)
    await pollRound(h)
    // The round's own detail keeps its count and adds the trail, longest details trimmed to what the entry holds.
    const detail = (h.health.github as { detail: string }).detail
    expect(detail).toMatch(/^0 notifications; next poll ≥ 60s; /)
    expect(detail.length).toBeLessThanOrEqual(WAKE_DETAIL_MAX + 60)
    expect(detail).toBe(`0 notifications; next poll ≥ 60s; ${wakeDetail(trail)}`)
    h.store.close()
  })
})

describe('github source', () => {
  it('normalizes comments and reviews into triggers with review-thread channels, and marks only GitHub Apps and machine accounts as automated', () => {
    const trigger = commentTrigger({ id: 5, body: 'nit', user: { login: 'review-bot[bot]', type: 'Bot' }, html_url: 'https://github.com/acme/widgets/pull/7#discussion_r5', updated_at: '2026-09-01T00:00:00Z' }, { repository: 'acme/widgets', number: 7, isPr: true, prAuthor: 'agent-bot' }, 'inline', 'agent-bot')
    expect(trigger).toMatchObject({ source: 'github', threads: [{ source: 'github', id: 'acme/widgets#7' }], human: false, channel: { address: { number: '7', url: 'https://github.com/acme/widgets/pull/7#discussion_r5' } }, meta: { commentId: 5, kind: 'inline', prAuthor: 'agent-bot' } })
    // A review bot on an ordinary account counts as a person here; the prompts name it as automated.
    expect(commentTrigger({ id: 6, body: 'x', user: { login: 'review-bot', type: 'User' } }, { repository: 'acme/widgets', number: 7, isPr: false }, 'conversation', 'agent-bot').human).toBe(true)
    expect(commentTrigger({ id: 7, body: 'x', user: { login: 'ci[bot]', type: 'Bot' } }, { repository: 'acme/widgets', number: 7, isPr: false }, 'conversation', 'agent-bot').human).toBe(false)
    // A review decision reaches the ticket even without a body; a plain review comment carries only its body.
    const review = (fields: Partial<GithubComment>) => commentTrigger({ id: 8, user: { login: 'carol', type: 'User' }, submitted_at: '2026-09-01T00:00:00Z', ...fields }, { repository: 'acme/widgets', number: 7, isPr: true }, 'review', 'agent-bot').text
    expect(review({ state: 'APPROVED', commit_id: 'abc123' })).toBe('APPROVED review of commit abc123')
    expect(review({ state: 'CHANGES_REQUESTED', commit_id: 'abc123', body: 'Keep the margin' })).toBe('CHANGES_REQUESTED review of commit abc123\n\nKeep the margin')
    expect(review({ state: 'COMMENTED', commit_id: 'abc123' })).toBe('')
    // A mention of the agent addresses it, whatever the case; the agent's own messages are automated.
    expect(commentTrigger({ id: 9, body: '@Agent-Bot please fix', user: { login: 'alice', type: 'User' } }, { repository: 'acme/widgets', number: 7, isPr: true }, 'conversation', 'agent-bot')).toMatchObject({ human: true, addressed: 'mention' })
    expect(commentTrigger({ id: 10, body: 'mail@agent-bot.example', user: { login: 'alice', type: 'User' } }, { repository: 'acme/widgets', number: 7, isPr: true }, 'conversation', 'agent-bot')).not.toHaveProperty('addressed')
    expect(commentTrigger({ id: 11, body: 'pushed', user: { login: 'Agent-Bot', type: 'User' } }, { repository: 'acme/widgets', number: 7, isPr: true }, 'conversation', 'agent-bot').human).toBe(false)
  })
  it('reads the address of an Issue, a PR or a review comment of the repository, and nothing else', () => {
    expect(githubAddress('https://api.github.com/repos/acme/widgets/pulls/9', 'acme/widgets')).toEqual({ number: 9, pr: true })
    expect(githubAddress('https://api.github.com/repos/Acme/Widgets/issues/12', 'acme/widgets')).toEqual({ number: 12, pr: false })
    expect(githubAddress('https://github.com/acme/widgets/pull/7/#discussion_r5', 'acme/widgets')).toEqual({ number: 7, pr: true,
      discussion: 5 })
    expect(githubAddress('https://github.com/acme/widgets/issues/7#issuecomment-3', 'acme/widgets')).toEqual({ number: 7, pr: false })
    for (const url of ['https://github.com/acme/gadgets/pull/7', 'https://api.github.com/repos/acme/widgets/commits/abc',
      'https://github.com/acme/widgets/pull/7/files', '']) {
      expect(githubAddress(url, 'acme/widgets')).toBeUndefined()
    }
  })
  it('recognizes all three revert reference forms and ignores ordinary commit mentions', () => {
    expect(revertReferences('Revert "Fix the margin" #12', 'acme/widgets')).toEqual([{ repository: 'acme/widgets', number: 12 }])
    expect(revertReferences('Revert "Fix the margin (#12)"', 'acme/widgets')).toEqual([{ repository: 'acme/widgets', number: 12 }])
    expect(revertReferences('Reverts #12', 'acme/widgets')).toEqual([{ repository: 'acme/widgets', number: 12 }])
    expect(revertReferences('Revert "Fix the margin"\n\nThis reverts https://github.com/acme/widgets/pull/12', 'acme/widgets'))
      .toEqual([{ repository: 'acme/widgets', number: 12 }])
    expect(revertReferences('Reverts acme/widgets#12 and https://api.github.com/repos/acme/widgets/pulls/12', 'acme/widgets'))
      .toEqual([{ repository: 'acme/widgets', number: 12 }])
    expect(revertReferences('Reverts https://github.com/acme/widgets/pull/12', 'acme/other'))
      .toEqual([{ repository: 'acme/widgets', number: 12 }])
    // An issue number inside the quoted original title is not a pull request reference; only the trailing PR is.
    expect(revertReferences('Revert "Fix issue #17" (#42)', 'acme/widgets')).toEqual([{ repository: 'acme/widgets', number: 42 }])
    expect(revertReferences('Revert "Fix issue #17" #42', 'acme/widgets')).toEqual([{ repository: 'acme/widgets', number: 42 }])
    expect(revertReferences('Revert "Fix issue #17 (#42)"', 'acme/widgets')).toEqual([{ repository: 'acme/widgets', number: 42 }])
    expect(revertReferences('Revert "Fix issue #17"', 'acme/widgets')).toEqual([])
    expect(revertReferences('Revert "Fix issue #17"\n\nThis reverts #42', 'acme/widgets'))
      .toEqual([{ repository: 'acme/widgets', number: 42 }])
    expect(revertReferences('Fix the margin #12', 'acme/widgets')).toEqual([])
    expect(revertReferences('See https://github.com/acme/widgets/pull/12', 'acme/widgets')).toEqual([])
  })
  it('records a regret fact on each Ticket\'s disposition for revert commits, with no Trigger, Ticket or message', async () => {
    const h = host()
    const commit = (sha: string, date: string, message: string) => ({ sha, html_url: `https://github.com/acme/widgets/commit/${sha}`,
      commit: { message, author: { date } } })
    const closed = (number: number) => [{ thread: `github:acme/widgets#${number}`, own: true,
      closed: { at: '2026-09-09T00:00:00.000Z', outcome: 'merged' as const } }]
    const addTicket = (number: number) => {
      const id = `t${number}`
      h.store.tickets.save({ ...openTicket(id), ended: { at: '2026-09-09T00:00:00.000Z', by: 'executor', outcome: 'merged' },
        follows: closed(number) })
      h.store.triggers.save({ id: `source-${id}`, source: 'github', threads: [{ source: 'github', id: `acme/widgets#${number}` }],
        actor: { source: 'github', id: 'alice' }, human: true, at: '2026-09-08T00:00:00.000Z', text: `Fix ${number}`, meta: {} })
      h.store.triggers.saveDisposition(`source-${id}`, { fanout: [id], at: '2026-09-08T00:00:01.000Z' })
    }
    for (const number of [12, 13, 14, 17]) addTicket(number)
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    const routes: Record<string, unknown> = { notifications: [], commits: [
      commit('a'.repeat(40), '2026-09-10T00:00:00Z', 'Revert "Fix issue #17" #12'),
      commit('b'.repeat(40), '2026-09-10T00:01:00Z', 'Reverts #13'),
      commit('c'.repeat(40), '2026-09-10T00:02:00Z', 'Revert "Fix 14"\n\nThis reverts https://github.com/acme/widgets/pull/14'),
      commit('d'.repeat(40), '2026-09-10T00:03:00Z', 'docs: mention #12'),
    ] }
    const reads = github(h, routes)
    const message = vi.spyOn(h.store.receipts, 'add')
    await pollRound(h)
    expect(message).not.toHaveBeenCalled()
    expect(h.store.tickets.list()).toHaveLength(4)
    expect(h.store.triggers.disposition('source-t12')?.regret).toEqual({ at: '2026-09-10T00:00:00.000Z', ticketId: 't12',
      repository: 'acme/widgets', pr: 12, sha: 'a'.repeat(40), url: `https://github.com/acme/widgets/commit/${'a'.repeat(40)}`,
      message: 'Revert "Fix issue #17" #12' })
    // The issue number #17 in the quoted title is not a pull request reference.
    expect(h.store.triggers.disposition('source-t17')?.regret).toBeUndefined()
    expect(h.store.triggers.disposition('source-t13')?.regret).toMatchObject({ at: '2026-09-10T00:01:00.000Z', ticketId: 't13',
      pr: 13, sha: 'b'.repeat(40) })
    expect(h.store.triggers.disposition('source-t14')?.regret).toMatchObject({ at: '2026-09-10T00:02:00.000Z', ticketId: 't14',
      pr: 14, sha: 'c'.repeat(40) })
    expect(h.store.get('github-commits:acme/widgets')).toEqual({ since: '2026-09-10T00:03:00.000Z' })
    // A later revert for the same PR does not replace the earliest fact, and the read resumes from the stored cursor.
    routes.commits = [commit('e'.repeat(40), '2026-09-10T00:04:00Z', 'Reverts #12')]
    await pollRound(h)
    expect(reads.some(path => path === 'commits?per_page=100&since=2026-09-10T00%3A03%3A00.000Z')).toBe(true)
    expect(h.store.triggers.disposition('source-t12')?.regret?.sha).toBe('a'.repeat(40))
    h.store.close()
  })
  it('bounds the first revert commit scan to a lookback window and resumes from the persisted cursor', async () => {
    const h = host()
    const closed = [{ thread: 'github:acme/widgets#12', own: true,
      closed: { at: '2026-09-09T00:00:00.000Z', outcome: 'merged' as const } }]
    h.store.tickets.save({ ...openTicket('t12'), ended: { at: '2026-09-09T00:00:00.000Z', by: 'executor', outcome: 'merged' },
      follows: closed })
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    const reads = github(h, { notifications: [], commits: [] })
    const before = Date.now()
    await pollRound(h)
    const first = reads.find(path => path.startsWith('commits?per_page=100'))
    expect(first).toBeDefined()
    const firstSince = Date.parse(new URLSearchParams(first!.split('?')[1]).get('since')!)
    expect(Number.isFinite(firstSince)).toBe(true)
    expect(firstSince).toBeGreaterThanOrEqual(before - REVERT_BOOTSTRAP_LOOKBACK_MS - 1000)
    expect(firstSince).toBeLessThanOrEqual(Date.now() - REVERT_BOOTSTRAP_LOOKBACK_MS + 1000)
    const stored = h.store.get<{ since: string }>('github-commits:acme/widgets')
    expect(stored?.since).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    // The next poll resumes from the stored cursor rather than starting a fresh lookback.
    reads.length = 0
    await pollRound(h)
    const next = reads.find(path => path.startsWith('commits?per_page=100'))
    expect(new URLSearchParams(next!.split('?')[1]).get('since')).toBe(stored!.since)
    h.store.close()
  })
  it('matches a branch to a ticket by its short name as the last path segment', () => {
    expect(ticketBranch({ execution: execution('fix-title-1a2b3c') }, 'agent/fix-title-1a2b3c')).toBe(true)
    expect(ticketBranch({ execution: execution('fix-title-1a2b3c') }, 'fix-title-1a2b3c')).toBe(true)
    expect(ticketBranch({ execution: execution('fix-title-1a2b3c') }, 'agent/fix-title-1a2b3c-2')).toBe(false)
    expect(ticketBranch({}, 'agent/x')).toBe(false)
  })
  it('describes CI as one fact: failed checks first, then unfinished ones, otherwise passed', () => {
    const counts = ciCounts({ head: 'abc', checks: [{ name: 'e2e', status: 'completed', conclusion: 'failure' }, { name: 'lint', status: 'in_progress', conclusion: null }, { name: 'docs', status: 'completed', conclusion: 'skipped' }], statuses: [{ context: 'deploy', state: 'error' }, { context: 'preview', state: 'pending' }] })
    expect(counts).toEqual({ failed: 2, running: 2 })
    expect(ciFact(counts)).toEqual({ label: { zh: 'CI 失败', en: 'CI failed' }, value: '2', problem: true })
    expect(ciFact({ failed: 0, running: 1 })).toEqual({ label: { zh: 'CI 进行中', en: 'CI running' }, value: '1' })
    expect(ciFact({ failed: 0, running: 0 })).toEqual({ label: 'CI', value: { zh: '通过', en: 'passed' } })
  })
  it('starts a review comment\'s text with its file, line and diff lines, and keeps them and the comment it answers', () => {
    const comment: GithubComment = { id: 5, body: 'Use the theme token', user: { login: 'carol', type: 'User' }, path: 'src/render.ts', line: 43,
      diff_hunk: '@@ -40,6 +40,8 @@\n   const title = view.title\n   const margin = 12\n+  const padding = 8', in_reply_to_id: 4,
      html_url: 'https://github.com/acme/widgets/pull/9#discussion_r5', created_at: '2026-09-09T00:00:00Z' }
    const trigger = commentTrigger(comment, { repository: 'acme/widgets', number: 9, isPr: true }, 'inline', 'agent-bot')
    expect(trigger.text).toBe('src/render.ts:43\n   const title = view.title\n   const margin = 12\n+  const padding = 8\n\nUse the theme token')
    expect(trigger.meta).toMatchObject({ path: 'src/render.ts', line: 43, inReplyTo: 4, commentId: 5, kind: 'inline' })
  })
  it('gives an assessment of a review comment the earlier comments of its review thread', async () => {
    const h = host()
    const comment = (id: number, reply?: number) => ({ id, body: `comment ${id}`, user: { login: 'carol', type: 'User' }, path: 'src/render.ts',
      line: 43, html_url: `https://github.com/acme/widgets/pull/9#discussion_r${id}`, created_at: `2026-09-09T00:00:0${id}Z`,
      ...reply ? { in_reply_to_id: reply } : {} })
    vi.spyOn(h.commands, 'pages').mockResolvedValue([comment(1), comment(2, 1), comment(3), comment(4, 1)])
    const trigger = commentTrigger(comment(4, 1), { repository: 'acme/widgets', number: 9, isPr: true }, 'inline', 'agent-bot')
    const context = h.sources.threadContext(trigger)!
    const thread = await context.read(h.commands, 'thread')
    expect(thread).toMatchObject({ status: 'review_thread' })
    expect(thread.messages.map(message => message.id)).toEqual([1, 2, 4].map(id => `https://github.com/acme/widgets/pull/9#discussion_r${id}`))
    expect(context.messageId).toBe(thread.messages[2]!.id)
    expect((await context.read(h.commands, 'parent')).messages.map(message => message.id)).toEqual([thread.messages[0]!.id])
    h.store.close()
  })
  it('starts a CI Trigger\'s text with what failed or still runs, so its preview says it', () => {
    const check = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion })
    const failing = { head: 'abc1234def', checks: [check('lint', 'completed', 'failure'), check('e2e', 'completed', 'timed_out'),
      check('unit', 'completed', 'success'), check('docs', 'in_progress', null)], statuses: [] }
    const read = 'github/pulls/9/checks'
    expect(ciSummary(failing, 'PR #9',
      read)).toBe('CI failed 2/4 on PR #9 at abc1234: lint, e2e; 1 still running\nRead github/pulls/9/checks for every check.')
    expect(ciSummary({ ...failing, checks: [check('docs', 'queued', null)] }, 'PR #9',
      read)).toMatch(/^CI running 1\/1 on PR #9 at abc1234: docs/)
    expect(ciSummary({ ...failing, checks: [check('unit', 'completed', 'success')] }, 'PR #9',
      read)).toMatch(/^CI passed 1\/1 on PR #9 at abc1234/)
  })
  it('binds a PR to the unique live ticket on its branch and ends tickets when the PR closes', async () => {
    const h = host()
    const decisionId = 'd'
    const request = feishuTrigger({ message_id: 'om_1', chat_id: 'oc_1', chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: '@bot 修一下标题', create_time: '1', mentions: [{ id: 'ou_bot' }] }, 'ou_bot', 'cli_bot')!
    h.store.triggers.save(request)
    h.store.tickets.save({ id: 't1', title: 'one', decisionId, mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'feishu', id: MEMBER }, scope: '' }, channels: [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1', messageId: 'om_1' } }], assignments: [{ id: 'a', state: 'running', createdAt: '' }], inputs: [], undelivered: [], createdAt: '', updatedAt: '', execution: execution('one'), origin: { triggerId: request.id, triggerIds: [request.id] } })
    const agentsPull = (number: number): Pull => ({ ...openPull(number), user: { login: 'agent-bot' }, head: { sha: 'abc',
      ref: 'agent/one', repo: { full_name: 'acme/widgets' } } })
    await observePull(h, agentsPull(9))
    expect(pullOf(h.store.tickets.get('t1')!)).toEqual({ repository: 'acme/widgets', number: 9 })
    expect(h.store.threads.get('github:acme/widgets#9')?.subscriptions).toEqual(['t1'])
    // A ticket that follows a PR moves to another only by its Executor's report.
    await observePull(h, agentsPull(10))
    expect(pullOf(h.store.tickets.get('t1')!)).toEqual({ repository: 'acme/widgets', number: 9 })
    expect(await observePull(h, endedPull(9, '2026-09-02T00:00:00Z'))).toBe(true)
    expect(h.store.tickets.get('t1')).toMatchObject({ ended: { by: 'executor', outcome: 'merged', at: '2026-09-02T00:00:00.000Z' } })
    expect(h.store.threads.get('github:acme/widgets#9')?.subscriptions).toEqual(['t1'])
    // The notice its end gives follows the language of the source request.
    const notices = pullEndNotices(h.store.tickets.get('t1')!, request.text)
    expect(notices).toEqual([expect.objectContaining({ kind: 'notice', channel: expect.objectContaining({ source: 'feishu' }), text: expect.stringContaining('已合并') })])
    expect(h.worker.stop).toHaveBeenCalledOnce()
    // Resumed after the merge, the ticket works on: a later look at the merged PR reports nothing again.
    h.store.tickets.save({ ...h.store.tickets.get('t1')!, ended: undefined, assignments: [...h.store.tickets.get('t1')!.assignments, { id: 'a2', state: 'pending', createdAt: '2026-09-03T00:00:00Z' }] })
    expect(await observePull(h, endedPull(9, '2026-09-02T00:00:00Z'))).toBe(true)
    expect(h.store.tickets.get('t1')!.ended).toBeUndefined()
    // Once the resumed work reports ready, the ticket ends with the merged PR, at that time and without a second notice.
    h.engine.report('t1', { state: 'ready', summary: 'answered' })
    expect(h.store.tickets.get('t1')).toMatchObject({ ended: { outcome: 'merged' } })
    expect(Date.parse(h.store.tickets.get('t1')!.ended!.at)).toBeGreaterThan(Date.parse('2026-09-03T00:00:00Z'))
    // Its notice has the id of the first one, so it goes out once.
    expect(pullEndNotices(h.store.tickets.get('t1')!, request.text).map(notice => notice.id)).toEqual(notices.map(notice => notice.id))
    h.store.close()
  })
  it('keeps a ticket working on its other open PR when one of its PRs merges', async () => {
    const h = host()
    h.store.tickets.save({ id: 't3', title: 'three', decisionId: 'd3', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'feishu', id: MEMBER }, scope: '' }, channels: [], assignments: [{ id: 'a1', state: 'running', createdAt: '2026-09-01T00:00:00Z' }], inputs: [], undelivered: [], execution: execution('fix-3'), origin: { triggerId: 'x', triggerIds: [] }, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z' })
    expect(claimPull(h, 't3', agentsPull(21, 'agent/fix-3'))).toBeUndefined()
    expect(claimPull(h, 't3', agentsPull(22, 'agent/fix-3'))).toBeUndefined()
    expect(await observePull(h, endedPull(22, '2026-09-02T00:00:00Z'))).toBe(true)
    expect(h.store.tickets.get('t3')).toMatchObject({ follows: [{ thread: 'github:acme/widgets#21', own: true },
      { thread: 'github:acme/widgets#22', own: true, closed: { at: '2026-09-02T00:00:00.000Z', outcome: 'merged' } }] })
    expect(h.store.tickets.get('t3')).not.toHaveProperty('ended')
    expect(pullOf(h.store.tickets.get('t3')!)).toEqual({ repository: 'acme/widgets', number: 21 })
    expect(h.worker.stop).not.toHaveBeenCalled()
    expect(await observePull(h, endedPull(21, '2026-09-03T00:00:00Z'))).toBe(true)
    expect(h.store.tickets.get('t3')).toMatchObject({ ended: { outcome: 'merged', at: '2026-09-03T00:00:00.000Z' } })
    // A PR's end is kept on the tickets that follow it, so binding and closing write no key-value record.
    expect(h.store.keys('github-')).toEqual([])
    h.store.close()
  })
  it('follows a PR it opened again when it reopens, while another PR it opened is open', async () => {
    const h = host()
    h.store.tickets.save({ ...openTicket('t5'), execution: execution('fix-5'),
      follows: [{ thread: 'github:acme/widgets#21', own: true }, { thread: 'github:acme/widgets#22', own: true, closed: { at: '2026-09-02T00:00:00.000Z', outcome: 'closed' } }] })
    await observePull(h, agentsPull(22, 'agent/fix-5'))
    expect(h.store.tickets.get('t5')!.follows).toEqual([{ thread: 'github:acme/widgets#21', own: true }, { thread: 'github:acme/widgets#22', own: true }])
    h.store.close()
  })
  it('ends a ticket when its own PR merges, though the PR it started from is still open', async () => {
    const h = host()
    h.store.tickets.save({ id: 't4', title: 'four', decisionId: 'd4', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' }, channels: [githubChannel('acme/widgets', 30, 'https://github.com/acme/widgets/pull/30#issuecomment-1')], assignments: [{ id: 'a1', state: 'running', createdAt: '2026-09-01T00:00:00Z' }], inputs: [], undelivered: [], execution: execution('fix-4'), origin: { triggerId: 'x', triggerIds: [] }, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z' })
    h.store.threads.save({ key: 'github:acme/widgets#30', ref: { source: 'github', id: 'acme/widgets#30' }, createdAt: '', subscriptions: ['t4'], correlated: [], pending: [], meta: { number: 30, isPr: true } })
    expect(claimPull(h, 't4', agentsPull(31, 'agent/fix-4'))).toBeUndefined()
    expect(await observePull(h, endedPull(31, '2026-09-02T00:00:00Z'))).toBe(true)
    expect(h.store.tickets.get('t4')).toMatchObject({ ended: { outcome: 'merged' } })
    h.store.close()
  })
  it('writes the terminal notice in English for a request without Han characters', async () => {
    const h = host()
    const request = feishuTrigger({ message_id: 'om_2', chat_id: 'oc_1', chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: '@bot fix the title', create_time: '1', mentions: [{ id: 'ou_bot' }] }, 'ou_bot', 'cli_bot')!
    h.store.triggers.save(request)
    h.store.tickets.save({ id: 't2', title: 'two', decisionId: 'd2', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'feishu', id: MEMBER }, scope: '' }, channels: [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1', messageId: 'om_2' } }], assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '', ...pulled(12), origin: { triggerId: request.id, triggerIds: [request.id] } })
    expect(await observePull(h, endedPull(12, '2026-09-02T00:00:00Z', false))).toBe(true)
    expect(pullEndNotices(h.store.tickets.get('t2')!, request.text))
      .toEqual([expect.objectContaining({ text: '[PR #12](https://github.com/acme/widgets/pull/12) was closed without merging.' })])
    h.store.close()
  })
  it('gives same-numbered pull requests of different repositories their own terminal notices', async () => {
    const h = host()
    const request = feishuTrigger({ message_id: 'om_2', chat_id: 'oc_1', chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: '@bot fix the title', create_time: '1', mentions: [{ id: 'ou_bot' }] }, 'ou_bot', 'cli_bot')!
    h.store.triggers.save(request)
    const channel = [{ source: 'feishu', thread: 'feishu:oc_1', address: { chatId: 'oc_1', messageId: 'om_2' } }]
    h.store.tickets.save({ id: 't-frontend', title: 'one', decisionId: 'd1', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'feishu', id: MEMBER }, scope: '' }, channels: channel, assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '',
      follows: [{ thread: 'github:acme/frontend#12', own: true, closed: { at: '2026-09-02T00:00:00.000Z', outcome: 'merged' } }], ended: { at: '2026-09-02T00:00:00.000Z', by: 'executor', outcome: 'merged' }, origin: { triggerId: request.id, triggerIds: [request.id] } })
    h.store.tickets.save({ id: 't-backend', title: 'two', decisionId: 'd2', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'feishu', id: MEMBER }, scope: '' }, channels: channel, assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '',
      follows: [{ thread: 'github:acme/backend#12', own: true, closed: { at: '2026-09-02T00:00:00.000Z', outcome: 'merged' } }], ended: { at: '2026-09-02T00:00:00.000Z', by: 'executor', outcome: 'merged' }, origin: { triggerId: request.id, triggerIds: [request.id] } })
    const notices = [pullEndNotices(h.store.tickets.get('t-frontend')!, request.text), pullEndNotices(h.store.tickets.get('t-backend')!, request.text)]
    expect(notices).toHaveLength(2)
    const frontend = notices[0]![0]!
    const backend = notices[1]![0]!
    expect(frontend.text).toContain('https://github.com/acme/frontend/pull/12)')
    expect(backend.text).toContain('https://github.com/acme/backend/pull/12)')
    expect(frontend.id).not.toBe(backend.id)
    h.store.close()
  })

it('in organization mode reads account-wide notifications with pagination and scopes every repository read', async () => {
  const h = host({ deployment: testDeployment({ repository: '', organization: 'acme' }) })
  const notificationFor = (full: string, number: number, kind: 'issues' | 'pulls' = 'issues') => ({ ...notification(number, kind),
    id: `n${full}-${number}-${kind}`, repository: { full_name: full },
    subject: { ...notification(number, kind).subject, url: `https://api.github.com/repos/${full}/${kind}/${number}` } })
  const pages = [
    [notificationFor('acme/widgets', 12)],
    [notificationFor('acme/other', 55), notificationFor('acme/other', 66, 'pulls'),
      { ...notificationFor('elsewhere/x', 77), reason: 'mention' }],
  ]
  let page = 0
  const paths: string[] = []
  // The since cursor predates the fixture timestamps, so the notified Issues mint triggers.
  h.store.set('github-since', '2026-09-08T00:00:00.000Z')
  vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
    const path = String(args[1])
    paths.push(path)
    if (path.startsWith('notifications')) {
      // The --include call reads page 1 and sees rel="next"; the paginated slurp reads every page at once.
      if (args.includes('--include')) {
        page += 1
        return 'HTTP/2.0 200 OK\r\nLink: <https://api.github.com/notifications?page=2>; rel="next"\r\n\r\n' + JSON.stringify(pages[0])
      }
      return JSON.stringify(pages)
    }
    if (path.startsWith('orgs/')) return args.includes('--include') ? 'HTTP/2.0 200 OK\r\n\r\n[]' : '[]'
    const repo = /repos\/([^/]+\/[^/]+)\//.exec(path)?.[1] ?? ''
    const rest = path.slice(`repos/${repo}/`.length)
    const number = Number(/(?:issues|pulls)\/(\d+)/.exec(rest)?.[1])
    const conversation = rest.includes('/comments') || rest.includes('/reviews')
    if (conversation) return JSON.stringify([])
    if (rest.startsWith(`pulls/${number}`))
      return JSON.stringify({ number, state: 'open', html_url: `https://github.com/${repo}/pull/${number}`, user: { login: 'carol' },
        created_at: '2026-09-09T00:00:00Z', title: 'Fix', body: '@agent-bot please review',
        head: { sha: 'abc', ref: 'fix', repo: { full_name: repo } } })
    return JSON.stringify({ id: 100 + number, number, state: 'open', html_url: `https://github.com/${repo}/issues/${number}`,
      user: { login: 'carol' }, created_at: '2026-09-09T00:00:00Z', title: 'Issue', body: '@agent-bot please fix' })
  })
  await pollRound(h)
  // The account-wide stream: no repository prefix, both pages read.
  const notificationPaths = paths.filter(path => path.startsWith('notifications'))
  expect(notificationPaths).toHaveLength(2)
  expect(notificationPaths.every(path => !path.startsWith('repos/'))).toBe(true)
  // Same-numbered Issues of two watched repositories each read from their own repository, fully qualified.
  expect(paths).toContain('repos/acme/widgets/issues/12')
  expect(paths).toContain('repos/acme/other/issues/55')
  expect(paths).toContain('repos/acme/other/pulls/66')
  // The comment intake names the qualified repository; `since` is the round cursor. A PR conversation reads its
  // conversation comments, its inline review comments, and its reviews (docs/009 F1).
  expect(paths.some(path => path.startsWith('repos/acme/widgets/issues/12/comments?per_page=100&since='))).toBe(true)
  expect(paths.some(path => path.startsWith('repos/acme/other/issues/55/comments?per_page=100&since='))).toBe(true)
  // A PR conversation's comments go through the Issues API endpoint, distinct from the same-numbered Issue's conversation
  // above and from the inline review-comment endpoint below.
  expect(paths.some(path => path.startsWith('repos/acme/other/issues/66/comments?per_page=100&since='))).toBe(true)
  expect(paths.some(path => path.startsWith('repos/acme/other/pulls/66/comments?per_page=100&since='))).toBe(true)
  expect(paths.some(path => path.startsWith('repos/acme/other/pulls/66/reviews?per_page=100'))).toBe(true)
  // The second page\'s notification, from another repository of the same organization, was processed; a foreign owner was dropped.
  const received = h.receive.mock.calls.map(([trigger]) => trigger)
  console.log('RECEIVED', JSON.stringify(received.map(t => t.threads[0]?.id)))
  expect(received.map(trigger => trigger.threads[0]!.id).sort()).toEqual(['acme/other#55', 'acme/other#66', 'acme/widgets#12'])
  expect(received.every(trigger => trigger.threads[0]!.id !== 'elsewhere/x#77')).toBe(true)
  h.store.close()
})
  it('filters organization-mode notifications by repository allow-list and deny-list before reading a repository', async () => {
    const h = host({ deployment: testDeployment({ repository: '', organization: 'acme' }) })
    orgConfig(h, { repositories: [{ repository: 'ACME/Widgets' }, { repository: 'acme/other' }],
      excludedRepositories: [{ repository: 'acme/other' }] })
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    const reads = orgGithub(h, [orgNotification('acme/widgets', 12), orgNotification('acme/other', 55),
      orgNotification('acme/frontend', 77), orgNotification('elsewhere/x', 88)])
    await pollRound(h)
    // Only the listed repository outside the deny-list is admitted; matching is case-insensitive.
    expect(h.receive.mock.calls.map(([trigger]) => trigger.threads[0]!.id)).toEqual(['acme/widgets#12'])
    // Filtered notifications cause no reads of their repositories.
    expect(reads.filter(path => path.startsWith('repos/')).every(path => path.startsWith('repos/acme/widgets/'))).toBe(true)
    expect(reads.some(path => path.startsWith('repos/acme/widgets/issues/12'))).toBe(true)
    h.store.close()
  })
  it('keeps organization-wide admission when the repository lists are empty, and applies a deny-list alone', async () => {
    const empty = host({ deployment: testDeployment({ repository: '', organization: 'acme' }) })
    empty.store.set('github-since', '2026-09-08T00:00:00.000Z')
    orgGithub(empty, [orgNotification('acme/widgets', 12), orgNotification('acme/other', 55)])
    await pollRound(empty)
    expect(empty.receive.mock.calls.map(([trigger]) => trigger.threads[0]!.id).sort()).toEqual(['acme/other#55', 'acme/widgets#12'])
    empty.store.close()
    const denied = host({ deployment: testDeployment({ repository: '', organization: 'acme' }) })
    orgConfig(denied, { excludedRepositories: [{ repository: 'acme/other' }] })
    denied.store.set('github-since', '2026-09-08T00:00:00.000Z')
    orgGithub(denied, [orgNotification('acme/widgets', 12), orgNotification('acme/other', 55)])
    await pollRound(denied)
    expect(denied.receive.mock.calls.map(([trigger]) => trigger.threads[0]!.id)).toEqual(['acme/widgets#12'])
    denied.store.close()
  })
  it('ignores the repository lists in repository mode', async () => {
    const h = host()
    orgConfig(h, { repositories: [{ repository: 'acme/other' }], excludedRepositories: [{ repository: 'acme/widgets' }] })
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    github(h, { notifications: [notification(12)], 'issues/12': { id: 1012, number: 12, title: 'Issue', body: 'details', state: 'open',
      created_at: '2026-09-09T00:00:00Z', html_url: 'https://github.com/acme/widgets/issues/12', user: { login: 'alice', type: 'User' } } })
    await pollRound(h)
    expect(h.receive.mock.calls.map(([trigger]) => trigger.threads[0]!.id)).toEqual(['acme/widgets#12'])
    h.store.close()
  })
  it('discards a notification from an excluded repository without replaying it after the repository is admitted again', async () => {
    const h = host({ deployment: testDeployment({ repository: '', organization: 'acme' }) })
    orgConfig(h, { excludedRepositories: [{ repository: 'acme/other' }] })
    const initialSince = '2026-09-08T00:00:00.000Z'
    h.store.set('github-since', initialSince)
    const notifications = [orgNotification('acme/other', 55)]
    const reads: string[] = []
    // Like GitHub, return the notification only while the requested `since` cursor precedes it.
    vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
      const path = String(args[1])
      reads.push(path)
      if (path.startsWith('notifications')) {
        const since = new URLSearchParams(path.split('?')[1] ?? '').get('since') ?? ''
        const visible = Date.parse(since) < Date.parse('2026-09-09T00:00:00Z') ? notifications : []
        return args.includes('--include') ? `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(visible)}` : JSON.stringify(visible)
      }
      return '[]'
    })
    await pollRound(h)
    expect(h.store.tickets.list()).toEqual([])
    const excludedCursor = h.store.get<string>('github-since')
    expect(Date.parse(excludedCursor!)).toBeGreaterThan(Date.parse(initialSince))
    // Re-admitting the repository resumes from the current global cursor: the discarded notification is not replayed.
    orgConfig(h, { repositories: [{ repository: 'acme/other' }] })
    await pollRound(h)
    expect(reads.filter(path => path.startsWith('repos/'))).toEqual([])
    expect(Date.parse(h.store.get<string>('github-since')!)).toBeGreaterThanOrEqual(Date.parse(excludedCursor!))
    h.store.close()
  })
  it('drops pending notification retries for a repository that becomes excluded', async () => {
    const h = host({ deployment: testDeployment({ repository: '', organization: 'acme' }) })
    orgConfig(h, { repositories: [{ repository: 'acme/other' }] })
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    h.store.set('github-retry', { 'acme/other#55': { since: '2026-09-08T00:00:00.000Z', pr: false } })
    orgConfig(h, { excludedRepositories: [{ repository: 'acme/other' }] })
    const reads = orgGithub(h, [])
    await pollRound(h)
    expect(reads.filter(path => path.startsWith('repos/'))).toEqual([])
    expect(h.store.get('github-retry')).toEqual({})
    h.store.close()
  })
  describe('organization issue admission', () => {
    const at = (hour: number) => new Date(Math.floor(Date.now() / 86_400_000 - 2) * 86_400_000 + hour * 3_600_000).toISOString()
    const issue = (number: number, fields: Partial<GithubIssue> = {}, repository = 'acme/widgets'): GithubIssue => ({
      id: 1000 + number, number, title: `Issue ${number}`, body: 'details', state: 'open',
      created_at: at(0), updated_at: at(0), html_url: `https://github.com/${repository}/issues/${number}`,
      repository: { full_name: repository }, user: { login: 'alice', type: 'User' }, ...fields })
    const setup = (config: Record<string, unknown> = {}) => {
      const h = host({ deployment: testDeployment({ repository: '', organization: 'acme' }) })
      orgConfig(h, { organization: 'acme', labels: [{ label: 'ready-for-agent' }, { label: 'agent-ready' }], ...config })
      h.store.set('github-since', at(-24))
      h.store.set('github-stream:issues', { since: at(0), started: { issues: at(0) } })
      return h
    }
    function answer(h: ReturnType<typeof host>, issues: () => GithubIssue[]) {
      const reads: string[] = []
      vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
        const path = String(args[1])
        reads.push(path)
        if (path.startsWith('notifications')) return args.includes('--include') ? 'HTTP/2.0 200 OK\r\n\r\n[]' : '[]'
        if (path.startsWith('orgs/acme/issues')) {
          const list = issues()
          return args.includes('--include') ? `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify(list)}` : JSON.stringify(list)
        }
        return '[]'
      })
      return reads
    }
    type Page = { items: GithubIssue[]; next?: string; etag?: string; error?: Error }
    function paged(h: ReturnType<typeof host>, pages: Page[]) {
      const reads: string[] = []
      vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
        const path = String(args[1])
        reads.push(path)
        if (path.startsWith('notifications')) return args.includes('--include') ? 'HTTP/2.0 200 OK\r\n\r\n[]' : '[]'
        if (!path.startsWith('orgs/acme/issues')) return '[]'
        const page = Number(new URLSearchParams(path.split('?')[1] ?? '').get('page') ?? '1')
        const spec = pages[page - 1]
        if (!spec) return 'HTTP/2.0 200 OK\r\n\r\n[]'
        if (spec.error) throw spec.error
        const headers = [spec.etag ? `ETag: ${spec.etag}` : '', spec.next ? `Link: <${spec.next}>; rel="next"` : '']
          .filter(Boolean).join('\r\n')
        return `HTTP/2.0 200 OK\r\n${headers}${headers ? '\r\n' : ''}\r\n${JSON.stringify(spec.items)}`
      })
      return reads
    }
    const nextPage = (page: number) => `https://api.github.com/orgs/acme/issues?filter=all&state=all&sort=updated&direction=asc&per_page=100&page=${page}`
    const eligible = (number: number) => issue(number, { updated_at: at(1), labels: [{ name: 'ready-for-agent' }] })
    it('admits open organization Issues by label, suppresses needs-human, and ignores closed Issues and pull requests', async () => {
      const h = setup()
      const issues = [
        issue(4, { labels: [{ name: 'ready-for-agent' }] }),
        issue(5, { labels: [{ name: 'agent-ready' }] }),
        issue(6, { labels: [{ name: 'other' }] }),
        issue(7, { labels: [{ name: 'ready-for-agent' }, { name: 'needs-human' }] }),
        issue(8, { labels: [{ name: 'agent-ready' }], state: 'closed' }),
        issue(9, { labels: [{ name: 'ready-for-agent' }], pull_request: { url: 'x' } }),
      ]
      const reads = answer(h, () => issues)
      await pollRound(h)
      const received = h.receive.mock.calls.map(([trigger]) => trigger)
      expect(received.map(trigger => trigger.meta.number)).toEqual([4, 5])
      expect(received[0]).toMatchObject({ id: key('github-issue', 'acme/widgets#4'), threads: [{ source: 'github', id: 'acme/widgets#4' }],
        actor: { source: 'github', id: 'alice' }, human: true, meta: { number: 4, isPr: false, kind: 'issue' } })
      expect(received[0]).not.toHaveProperty('addressed')
      // The organization issue stream observes the issues row, so an allowed sender's unaddressed Issue is an inferred candidate.
      expect(h.engine.candidate(key('github-issue', 'acme/widgets#4'))?.strength).toBe('inferred')
      expect(reads.some(path => path.startsWith('orgs/acme/issues?'))).toBe(true)
      const listed = reads.find(path => path.startsWith('orgs/acme/issues?'))!
      expect(listed).toContain('filter=all')
      expect(listed).toContain('state=all')
      expect(listed).toContain('sort=updated')
      expect(listed).toContain('direction=asc')
      h.store.close()
    })
    it('admits organization Issues only from admitted repositories of the organization', async () => {
      const excluded = setup({ excludedRepositories: [{ repository: 'acme/legacy' }] })
      const issues = [
        issue(4, { labels: [{ name: 'ready-for-agent' }] }),
        issue(5, { labels: [{ name: 'ready-for-agent' }] }, 'acme/legacy'),
        issue(6, { labels: [{ name: 'ready-for-agent' }] }, 'elsewhere/widgets'),
      ]
      answer(excluded, () => issues)
      await pollRound(excluded)
      expect(excluded.receive.mock.calls.map(([trigger]) => trigger.threads[0]!.id)).toEqual(['acme/widgets#4'])
      excluded.store.close()
      const limited = setup({ repositories: [{ repository: 'acme/allowed' }] })
      answer(limited, () => [issue(4, { labels: [{ name: 'ready-for-agent' }] }, 'acme/allowed'),
        issue(5, { labels: [{ name: 'ready-for-agent' }] }, 'acme/other')])
      await pollRound(limited)
      expect(limited.receive.mock.calls.map(([trigger]) => trigger.threads[0]!.id)).toEqual(['acme/allowed#4'])
      limited.store.close()
    })
    it('keeps one Trigger for an edited organization Issue and stops admitting new work after its label is removed', async () => {
      const h = setup()
      let current = [issue(4, { labels: [{ name: 'ready-for-agent' }] })]
      answer(h, () => current)
      await pollRound(h)
      const id = key('github-issue', 'acme/widgets#4')
      expect(await h.receive.mock.results[0]!.value).toBe('stored')
      h.store.tickets.save({ ...openTicket('t4'), origin: { triggerId: id, triggerIds: [id] } })
      // An edit is read again but keeps the same Trigger ID, so no second Trigger or Ticket is created.
      current = [issue(4, { title: 'Edited', body: 'more details', updated_at: at(1), labels: [{ name: 'ready-for-agent' }] })]
      await pollRound(h)
      expect(h.receive).toHaveBeenCalledTimes(2)
      expect(await h.receive.mock.results[1]!.value).toBe('duplicate')
      expect(h.store.read.threadTriggers('github:acme/widgets#4', 10).map(trigger => trigger.id)).toEqual([id])
      expect(h.store.tickets.list().map(ticket => ticket.id)).toEqual(['t4'])
      // Removing the label stops admission and leaves the live Ticket untouched.
      current = [issue(4, { title: 'Edited', body: 'more details', updated_at: at(2), labels: [{ name: 'other' }] })]
      await pollRound(h)
      expect(h.receive).toHaveBeenCalledTimes(2)
      expect(h.store.tickets.get('t4')?.ended).toBeUndefined()
      // Re-adding the label yields the same Trigger ID again and starts no new work.
      current = [issue(4, { title: 'Edited', body: 'more details', updated_at: at(3), labels: [{ name: 'ready-for-agent' }] })]
      await pollRound(h)
      expect(h.receive).toHaveBeenCalledTimes(3)
      expect(await h.receive.mock.results[2]!.value).toBe('duplicate')
      expect(h.store.read.threadTriggers('github:acme/widgets#4', 10).map(trigger => trigger.id)).toEqual([id])
      h.store.close()
    })
    it('reads every page of the organization issue window before advancing the cursor', async () => {
      const h = setup()
      const all = Array.from({ length: 150 }, (_, index) => eligible(index + 1))
      const reads = paged(h, [
        { items: all.slice(0, 100), next: nextPage(2), etag: '"page-one"' },
        { items: all.slice(100) },
      ])
      await pollRound(h)
      // More than 100 eligible Issues sharing one updated_at are all admitted in the same window, not just page one.
      expect(h.receive.mock.calls.map(([trigger]) => trigger.meta.number)).toEqual(all.map(item => item.number))
      const orgReads = reads.filter(path => path.startsWith('orgs/acme/issues'))
      expect(orgReads).toHaveLength(2)
      expect(orgReads[0]).toContain('per_page=100')
      expect(orgReads[1]).toContain('page=2')
      // A multi-page window's ETag covers only page one, so it is not persisted for conditional requests.
      expect(h.store.get('github-stream:issues')).toEqual({ since: cursorAt(at(1)), started: { issues: at(0) } })
      h.store.close()
    })
    it('keeps the organization issue cursor when a later page fails and resumes without skipping it', async () => {
      const h = setup()
      const pages: Page[] = [
        { items: [eligible(1), eligible(2)], next: nextPage(2) },
        { items: [eligible(3)], error: refused(502, 'Bad Gateway') },
      ]
      paged(h, pages)
      await expect(pollRound(h)).rejects.toThrow(/issues: .*502/)
      expect(h.store.get('github-stream:issues')).toEqual({ since: at(0), started: { issues: at(0) } })
      expect(h.store.triggers.get(key('github-issue', 'acme/widgets#1'))).toBeDefined()
      expect(h.store.triggers.get(key('github-issue', 'acme/widgets#3'))).toBeUndefined()
      // The next poll re-reads both pages and admits the Issue from the failed page; earlier Triggers deduplicate.
      delete pages[1]!.error
      h.receive.mockClear()
      await pollRound(h)
      expect(h.receive.mock.calls.map(([trigger]) => trigger.meta.number)).toEqual([1, 2, 3])
      expect(await h.receive.mock.results[0]!.value).toBe('duplicate')
      expect(await h.receive.mock.results[2]!.value).toBe('stored')
      expect(h.store.get('github-stream:issues')).toEqual({ since: cursorAt(at(1)), started: { issues: at(0) } })
      h.store.close()
    })
    it('keeps the organization issue cursor when a round stops between pages', async () => {
      const h = setup()
      const gate = deferred<void>()
      let secondStarted = false
      vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
        const path = String(args[1])
        if (path.startsWith('notifications')) return 'HTTP/2.0 200 OK\r\n\r\n[]'
        if (!path.startsWith('orgs/acme/issues')) return '[]'
        const page = Number(new URLSearchParams(path.split('?')[1] ?? '').get('page') ?? '1')
        if (page === 2) {
          secondStarted = true
          await gate.promise
          return `HTTP/2.0 200 OK\r\n\r\n${JSON.stringify([eligible(2)])}`
        }
        return `HTTP/2.0 200 OK\r\nLink: <${nextPage(2)}>; rel="next"\r\n\r\n${JSON.stringify([eligible(1)])}`
      })
      const controller = new AbortController()
      const round = pollRound(h, controller.signal)
      await vi.waitFor(() => expect(secondStarted).toBe(true))
      controller.abort()
      gate.resolve()
      await expect(round).resolves.toBe(60)
      expect(h.store.get('github-stream:issues')).toEqual({ since: at(0), started: { issues: at(0) } })
      expect(h.store.triggers.get(key('github-issue', 'acme/widgets#1'))).toBeDefined()
      expect(h.store.triggers.get(key('github-issue', 'acme/widgets#2'))).toBeUndefined()
      // A later round reads both pages again and admits the Issue from the stopped page.
      h.receive.mockClear()
      await pollRound(h)
      expect(h.receive.mock.calls.map(([trigger]) => trigger.meta.number)).toEqual([1, 2])
      expect(h.store.get('github-stream:issues')).toEqual({ since: cursorAt(at(1)), started: { issues: at(0) } })
      h.store.close()
    })
  })
  it('keeps polling a subscribed thread whose repository is filtered out of notifications', async () => {
    const h = host({ deployment: testDeployment({ repository: '', organization: 'acme' }) })
    orgConfig(h, { repositories: [{ repository: 'acme/widgets' }] })
    const thread: Thread = { key: 'github:acme/other#7', ref: { source: 'github', id: 'acme/other#7' }, createdAt: '2026-09-01T00:00:00Z',
      lastAt: new Date().toISOString(), subscriptions: ['t'], correlated: [], pending: [], meta: { number: 7, isPr: false, title: 'Other issue' } }
    h.store.threads.save(thread)
    const reads: string[] = []
    vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
      const path = String(args[1])
      reads.push(path)
      if (path.startsWith('notifications')) return 'HTTP/2.0 200 OK\r\n\r\n[]'
      if (path.startsWith('repos/acme/other/issues/7/comments')) {
        const comments = [{ id: 5, body: '@agent-bot please look', user: { login: 'alice', type: 'User' },
          html_url: 'https://github.com/acme/other/issues/7#issuecomment-5', created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z' }]
        return JSON.stringify(args.includes('--slurp') ? [comments] : comments)
      }
      return '[]'
    })
    await pollGithubThreads(h)
    expect(h.receive.mock.calls.map(([trigger]) => trigger.threads[0]!.id)).toEqual(['acme/other#7'])
    expect(reads.some(path => path.startsWith('repos/acme/other/issues/7/comments'))).toBe(true)
    h.store.close()
  })
  it('never reads a same-numbered pull request of a repository it does not watch, and says so loudly', async () => {
    const h = host()
    const ticket = (id: string, thread: string) => h.store.tickets.save({ id, title: id, decisionId: `d-${id}`, mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'github', id: 'alice' }, scope: '' }, channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '', follows: [{ thread, own: true }], origin: { triggerId: 'x', triggerIds: [] } })
    ticket('watched', 'github:acme/widgets#12')
    ticket('foreign', 'github:acme/other#12')
    const paths: string[] = []
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
      const path = String(args[1]).replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
      paths.push(path)
      if (path === 'notifications') return 'HTTP/2.0 200 OK\r\n\r\n[]'
      if (path.startsWith('pulls/')) {
        const number = path.split('/')[1]!
        return JSON.stringify({ number: Number(number), state: 'open', html_url: `https://github.com/acme/widgets/pull/${number}`, user: { login: 'carol' }, head: { sha: 'abc', ref: 'fix', repo: { full_name: 'acme/widgets' } } })
      }
      return JSON.stringify([])
    })
    // The foreign reference fails its read by name; the watched same-numbered PR is read exactly once.
    await expect(pollRound(h)).rejects.toThrow(/acme\/other#12 belongs to acme\/other/)
    expect(paths.filter(path => path.startsWith('pulls/'))).toEqual(['pulls/12'])
    h.store.close()
  })
  it('polls subscribed PR threads since their checkpoint and skips the bot\'s own comments', async () => {
    const h = host()
    const thread: Thread = { key: 'github:acme/widgets#7', ref: { source: 'github', id: 'acme/widgets#7' }, createdAt: '2026-09-01T00:00:00Z',
      lastAt: new Date().toISOString(), subscriptions: ['t'], correlated: [], pending: [], meta: { number: 7, isPr: true } }
    h.store.threads.save(thread)
    const comment = (id: number, login: string, at: string, body: string) => ({ id, body, user: { login }, created_at: at, updated_at: at })
    github(h, { 'issues/7': { ...issue(7, { title: 'Fix the margin' }), pull_request: { url: 'x' } }, 'pulls/7': openPull(7),
      'issues/7/comments': [comment(1, 'agent-bot', '2026-09-01T01:00:00Z', 'mine'), comment(2, 'a', '2026-08-01T00:00:00Z', 'old'),
        comment(3, 'b', '2026-09-01T02:00:00Z', 'new')] })
    await pollGithubThreads(h)
    expect(h.receive).toHaveBeenCalledTimes(1)
    expect(h.receive.mock.calls[0]![0]).toMatchObject({ actor: { id: 'b' }, text: 'new', threads: [{ source: 'github', id: 'acme/widgets#7' }] })
    expect(h.store.get('github-cursor:acme/widgets#7')).toBeDefined()
    // A Thread whose title the Source had not read yet is named by its number and title, with its number as a fact.
    expect(h.store.threads.get('github:acme/widgets#7')!.meta).toMatchObject({ title: 'Fix the margin', label: 'acme/widgets#7 Fix the margin', facts: { number: { value: 'acme/widgets#7' } } })
    h.store.close()
  })
  it('polls a subscribed Thread for two weeks after the Ticket that follows it ended', async () => {
    const h = host()
    const day = 24 * 3600_000
    h.store.threads.save({ key: 'github:acme/widgets#7', ref: { source: 'github', id: 'acme/widgets#7' }, createdAt: '2026-09-01T00:00:00Z',
      lastAt: new Date(Date.now() - 30 * day).toISOString(), subscriptions: ['t1'], correlated: [], pending: [],
      meta: { number: 7, isPr: false, title: 'Login fails' } })
    const ended = (ago: number) => h.store.tickets.save({ ...openTicket('t1'),
      ended: { at: new Date(Date.now() - ago).toISOString(), by: 'executor', reason: 'merged', outcome: 'merged' } })
    const reads = github(h, {})
    ended(3 * day)
    await pollGithubThreads(h)
    expect(bare(reads)).toEqual(['issues/7/comments'])
    ended(15 * day)
    await pollGithubThreads(h)
    expect(bare(reads)).toEqual(['issues/7/comments'])
    h.store.close()
  })
  it('does not poll a PR thread once every ticket that follows it has ended', async () => {
    const h = host()
    const day = 24 * 3600_000
    h.store.threads.save({ key: 'github:acme/widgets#9', ref: { source: 'github', id: 'acme/widgets#9' }, createdAt: '2026-09-01T00:00:00Z',
      lastAt: new Date(Date.now() - 3 * day).toISOString(), subscriptions: ['t1'], correlated: [], pending: [],
      meta: { number: 9, isPr: true, title: 'Fix the margin' } })
    // The ticket that followed the PR merged three days ago, well inside the two-week horizon.
    h.store.tickets.save({ ...openTicket('t1'),
      ended: { at: new Date(Date.now() - 3 * day).toISOString(), by: 'executor', reason: 'merged', outcome: 'merged' } })
    const reads = github(h, {})
    await pollGithubThreads(h)
    // A merged PR is not re-read every round: a later human comment arrives through the notification stream.
    expect(bare(reads)).toEqual([])
    // A live ticket keeps the same PR polled.
    h.store.tickets.save({ ...openTicket('t2'), ...pulled(9) })
    h.store.threads.save({ key: 'github:acme/widgets#9', ref: { source: 'github', id: 'acme/widgets#9' }, createdAt: '2026-09-01T00:00:00Z',
      lastAt: new Date(Date.now() - 3 * day).toISOString(), subscriptions: ['t1', 't2'], correlated: [], pending: [],
      meta: { number: 9, isPr: true, title: 'Fix the margin' } })
    await pollGithubThreads(h)
    expect(bare(reads).filter(path => path?.startsWith('pulls/9'))).not.toEqual([])
    h.store.close()
  })
  it('polls a subscribed Thread while a live ticket follows it or its last Trigger is under two weeks old', async () => {
    const h = host()
    const day = 24 * 3600_000
    const thread = (lastAt: number, subscriptions = ['t']) => h.store.threads.save({ key: 'github:acme/widgets#7', ref: { source: 'github', id: 'acme/widgets#7' },
      createdAt: '2026-09-01T00:00:00Z', lastAt: new Date(Date.now() - lastAt).toISOString(),
      subscriptions, correlated: [], pending: [], meta: { number: 7, isPr: false, title: 'Login fails' } })
    const reads = github(h, {})
    thread(15 * day)
    await pollGithubThreads(h)
    expect(reads).toEqual([])
    thread(13 * day)
    await pollGithubThreads(h)
    expect(bare(reads)).toEqual(['issues/7/comments'])
    // A live ticket keeps a quiet Thread polled.
    h.store.tickets.save(openTicket('t9'))
    thread(15 * day, ['t9'])
    await pollGithubThreads(h)
    expect(bare(reads)).toEqual(['issues/7/comments', 'issues/7/comments'])
    h.store.close()
  })
  it('takes in a review decision without a body and skips a plain review comment without one', async () => {
    const h = host()
    h.store.threads.save({ key: 'github:acme/widgets#7', ref: { source: 'github', id: 'acme/widgets#7' }, createdAt: '2026-09-01T00:00:00Z',
      lastAt: new Date().toISOString(), subscriptions: ['t'], correlated: [], pending: [], meta: { number: 7, isPr: true,
      title: 'Fix the margin' } })
    github(h, { 'pulls/7': openPull(7), 'pulls/7/reviews': [
      { id: 4, state: 'APPROVED', commit_id: 'abc123', user: { login: 'carol', type: 'User' }, submitted_at: '2026-09-02T00:00:00Z' },
      { id: 5, state: 'COMMENTED', commit_id: 'abc123', body: '', user: { login: 'dave', type: 'User' }, submitted_at: '2026-09-02T00:01:00Z' },
    ] })
    await pollGithubThreads(h)
    expect(h.receive).toHaveBeenCalledTimes(1)
    expect(h.receive.mock.calls[0]![0]).toMatchObject({ actor: { id: 'carol' }, text: 'APPROVED review of commit abc123', meta: { kind: 'review' } })
    h.store.close()
  })
  it('reads each PR once per round and takes its end, auto-merge and CI from that read', async () => {
    const h = host()
    h.store.tickets.save({ ...openTicket('t9'), ...pulled(9) })
    h.store.threads.save({ key: 'github:acme/widgets#9', ref: { source: 'github', id: 'acme/widgets#9' }, createdAt: '', lastAt: new Date().toISOString(),
      subscriptions: ['t9'], correlated: [], pending: [], meta: { number: 9, isPr: true, title: 'Fix' } })
    const pr = { number: 9, title: 'Fix', state: 'open', auto_merge: { merge_method: 'merge' } as unknown,
      html_url: 'https://github.com/acme/widgets/pull/9', user: { login: 'agent-bot' },
      head: { sha: 'abc', ref: 'agent/nine', repo: { full_name: 'acme/widgets' } } }
    const checks = { check_runs: [{ name: 'test', status: 'in_progress', conclusion: null }] }
    const routes: Record<string, unknown> = { notifications: [notification(9, 'pulls')], 'pulls/9': pr, 'commits/abc/check-runs': checks }
    const reads = github(h, routes)
    await pollRound(h)
    // The notification, the ticket's PR and the subscribed Thread share one read of the PR.
    expect(reads.filter(path => path === 'pulls/9')).toHaveLength(1)
    const facts = () => h.store.threads.get('github:acme/widgets#9')!.meta.facts as Record<string, unknown>
    expect(facts()).toMatchObject({ autoMerge: { label: { zh: '自动合并', en: 'Auto-merge' } }, ci: { value: '1' } })
    routes['pulls/9'] = { ...pr, auto_merge: null }
    routes['commits/abc/check-runs'] = { check_runs: [{ name: 'test', status: 'completed', conclusion: 'failure' }] }
    await pollRound(h)
    expect(facts()).not.toHaveProperty('autoMerge')
    // Only a change after the first look is a Trigger.
    expect(h.receive.mock.calls.map(([trigger]) => trigger.meta)).toEqual([expect.objectContaining({ ci: true, revision: 1 })])
    routes['pulls/9'] = { ...pr, state: 'closed', merged: true, merged_at: '2026-09-09T00:00:00Z' }
    await pollRound(h)
    expect(h.store.tickets.get('t9')).toMatchObject({ ended: { outcome: 'merged' } })
    h.store.close()
  })
  it('polls a PR CI snapshot conditionally, treats 304 as unchanged, and reports a changed check', async () => {
    const h = host()
    h.store.tickets.save({ ...openTicket('t9'), ...pulled(9) })
    const pr = openPull(9)
    let checkRuns: unknown[] = [{ name: 'test', status: 'in_progress', conclusion: null }]
    let checkTag = '"checks-1"'
    const statuses: unknown[] = []
    const statusTag = '"statuses-1"'
    const reads: string[][] = []
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
      reads.push(args)
      const path = args[1]!.replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
      const conditional = args.find(flag => flag.startsWith('If-None-Match:'))
      const reply = (value: unknown, tag?: string) => {
        if (tag && conditional === `If-None-Match: ${tag}`) throw commandError({ stderr: 'gh: HTTP 304', code: 1 })
        return `HTTP/2.0 200 OK\r\n${tag ? `ETag: ${tag}\r\n` : ''}X-Poll-Interval: 60\r\nX-RateLimit-Remaining: 4000\r\n\r\n${JSON.stringify(value)}`
      }
      if (path === 'notifications') return reply([])
      if (path === 'pulls/9') return JSON.stringify(pr)
      if (path === 'commits/abc/check-runs') return reply({ check_runs: checkRuns }, checkTag)
      if (path === 'commits/abc/statuses') return reply(statuses, statusTag)
      return JSON.stringify([])
    })
    await pollRound(h)
    type CachedPage = { etag?: string; path: string; items: unknown[]; next?: string }
    const stored = h.store.get<{ fingerprint: string; revision: number; head?: string; checksPages?: CachedPage[]; statusPages?: CachedPage[] }>('github-ci:acme/widgets#9')!
    expect(stored).toMatchObject({ revision: 0, head: 'abc' })
    expect(stored.checksPages).toHaveLength(1)
    expect(stored.checksPages?.[0]).toMatchObject({ path: 'commits/abc/check-runs?per_page=100', etag: '"checks-1"',
      items: [{ name: 'test', status: 'in_progress', conclusion: null }] })
    expect(stored.statusPages?.[0]).toMatchObject({ path: 'commits/abc/statuses?per_page=100', etag: '"statuses-1"', items: [] })
    expect(reads.filter(args => args[1]!.includes('/check-runs')).every(args => !args.includes('-H'))).toBe(true)
    // The next round asks for both endpoints with their stored ETags; both answer 304 and nothing changes.
    reads.length = 0
    await pollRound(h)
    expect(reads.find(args => args[1]!.includes('/check-runs'))).toEqual(expect.arrayContaining(['-H', 'If-None-Match: "checks-1"']))
    expect(reads.find(args => args[1]!.includes('/statuses'))).toEqual(expect.arrayContaining(['-H', 'If-None-Match: "statuses-1"']))
    expect(h.store.get('github-ci:acme/widgets#9')).toEqual(stored)
    // One changed endpoint (statuses 304) still builds the changed snapshot and emits one Trigger.
    checkRuns = [{ name: 'test', status: 'completed', conclusion: 'failure' }]
    checkTag = '"checks-2"'
    reads.length = 0
    await pollRound(h)
    expect(h.receive).toHaveBeenCalledTimes(1)
    expect(h.receive.mock.calls[0]![0]).toMatchObject({ meta: { ci: true, number: 9, isPr: true, revision: 1 } })
    expect(h.receive.mock.calls[0]![0].text).toContain('CI failed 1/1 on PR #9 at abc: test')
    const changed = h.store.get<{ revision: number; head?: string; checksPages?: CachedPage[]; statusPages?: CachedPage[] }>('github-ci:acme/widgets#9')!
    expect(changed).toMatchObject({ revision: 1, head: 'abc' })
    expect(changed.checksPages?.[0]).toMatchObject({ etag: '"checks-2"', items: [{ name: 'test', status: 'completed', conclusion: 'failure' }] })
    expect(changed.statusPages?.[0]?.etag).toBe('"statuses-1"')
    expect(reads.find(args => args[1]!.includes('/statuses'))).toEqual(expect.arrayContaining(['-H', 'If-None-Match: "statuses-1"']))
    // The refreshed ETag is used on the next idle round, which emits nothing.
    reads.length = 0
    await pollRound(h)
    expect(reads.find(args => args[1]!.includes('/check-runs'))).toEqual(expect.arrayContaining(['-H', 'If-None-Match: "checks-2"']))
    expect(h.receive).toHaveBeenCalledTimes(1)
    h.store.close()
  })
  it('reads each notified Issue alone and reads a failed one again next round, from where it was', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    h.store.threads.save({ key: 'github:acme/widgets#12', ref: { source: 'github', id: 'acme/widgets#12' }, createdAt: '', subscriptions: [], correlated: [],
      pending: [], meta: {} })
    const mention = (id: number, number: number, at: string): GithubComment => ({ id, body: '@agent-bot take this',
      user: { login: 'alice', type: 'User' }, html_url: `https://github.com/acme/widgets/issues/${number}#issuecomment-${id}`,
      created_at: at, updated_at: at })
    const routes: Record<string, unknown> = { notifications: [notification(12), notification(13)], 'issues/12': refused(502, 'Bad Gateway'),
      'issues/13': issue(13, { created_at: '2026-08-01T00:00:00Z' }),
      'issues/13/comments': [mention(1, 13, '2026-09-08T01:00:00Z')] }
    github(h, routes)
    // A read that failed for another reason than a missing Issue fails the round once every step ran.
    await expect(pollRound(h)).rejects.toThrow('#12: Error: gh: Bad Gateway (HTTP 502)')
    expect(h.receive.mock.calls.map(([trigger]) => trigger.meta.number)).toEqual([13])
    // The cursor moved together with the Issue it does not cover yet.
    expect(Date.parse(h.store.get<string>('github-since')!)).toBeGreaterThan(Date.parse('2026-09-08T00:00:00.000Z'))
    expect(h.store.get('github-retry')).toEqual({ 'acme/widgets#12': { since: '2026-09-08T00:00:00.000Z', pr: false, attempts: 1, failedAt: expect.any(String) } })
    expect(h.store.threads.get('github:acme/widgets#12')!.meta.pollError).toContain('Bad Gateway')
    Object.assign(routes, { notifications: [], 'issues/12': issue(12, { created_at: '2026-08-01T00:00:00Z' }),
      'issues/12/comments': [mention(2, 12, '2026-09-08T02:00:00Z')] })
    await pollRound(h)
    expect(h.receive.mock.calls.map(([trigger]) => trigger.meta.number)).toEqual([13, 12])
    expect(h.store.get('github-retry')).toEqual({})
    expect(h.store.threads.get('github:acme/widgets#12')!.meta).not.toHaveProperty('pollError')
    h.store.close()
  })
  it('drops an Issue GitHub reports as deleted after recording it, and reads one it answers 404 for again', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    h.store.tickets.save(openTicket('t14'))
    h.store.threads.save({ key: 'github:acme/widgets#14', ref: { source: 'github', id: 'acme/widgets#14' }, createdAt: '', lastAt: new Date().toISOString(),
      subscriptions: ['t14'], correlated: [], pending: [], meta: { number: 14, isPr: false, title: 'Gone' } })
    const deleted = refused(410, 'This issue was deleted')
    github(h, { notifications: [notification(14), notification(15)], 'issues/14': deleted, 'issues/15': deleted })
    await pollRound(h)
    expect(h.store.get('github-retry')).toEqual({})
    // Dropping a read moves no read position.
    expect(h.store.get('github-cursor:acme/widgets#14')).toBeUndefined()
    expect(h.store.threads.get('github:acme/widgets#14')!.meta.pollError).toContain('deleted')
    // Without a Thread to keep it, the Source's health names it.
    expect(h.health.github).toMatchObject({ state: 'ready', detail: '2 notifications; next poll ≥ 60s; deleted on GitHub: acme/widgets#14, acme/widgets#15' })
    // GitHub also answers 404 for a private repository the agent lost access to: that is a failure read again.
    github(h, { notifications: [notification(16)] })
    await expect(pollRound(h)).rejects.toThrow('#acme/widgets#16: Error: gh: Not Found (HTTP 404)')
    expect(h.store.get('github-retry')).toEqual({ 'acme/widgets#16': expect.objectContaining({ pr: false }) })
    h.store.close()
  })
  it('skips and counts a notification or comment it cannot read, and names the count in the health', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    const comment = { id: 3, body: '@agent-bot please fix', user: { login: 'alice', type: 'User' },
      html_url: 'https://github.com/acme/widgets/issues/12#issuecomment-3', created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z' }
    github(h, { notifications: [notification(12), { id: 'n-odd', subject: {} }], 'issues/12': issue(12,
      { created_at: '2026-08-01T00:00:00Z' }),
      'issues/12/comments': [comment, { body: 'no id' }] })
    await pollRound(h)
    expect(h.receive.mock.calls.map(([trigger]) => trigger.text)).toEqual(['@agent-bot please fix'])
    expect(h.health.github).toMatchObject({ state: 'ready', detail: '1 notifications; next poll ≥ 60s; 2 unreadable items skipped' })
    h.store.close()
  })
  it('reads every page of the notifications when GitHub says there are more, and waits as long as GitHub asks', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    const calls: string[][] = []
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
      calls.push(args)
      const path = args[1]!.replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
      if (path === 'notifications' && args.includes('--include')) {
        return 'HTTP/2.0 200 OK\r\nLink: <https://api.github.com/notifications?page=2>; rel="next"\r\nX-Poll-Interval: 120\r\n\r\n[]'
      }
      if (path === 'notifications') return JSON.stringify([[notification(12)], [notification(13)]])
      if (/^issues\/\d+$/.test(path)) return JSON.stringify(issue(Number(path.split('/')[1]), { created_at: '2026-08-01T00:00:00Z' }))
      return JSON.stringify(args.includes('--slurp') ? [[]] : [])
    })
    expect(await pollRound(h)).toBe(120)
    const notifications = calls.filter(args => args[1]!.includes('/notifications'))
    expect(notifications.map(args => args.includes('--paginate'))).toEqual([false, true])
    const paths = calls.map(args => args[1]!.split('?')[0])
    expect(paths).toEqual(expect.arrayContaining(['repos/acme/widgets/issues/12', 'repos/acme/widgets/issues/13']))
    expect(h.health.github).toMatchObject({ state: 'ready', detail: '2 notifications; next poll ≥ 120s' })
    h.store.close()
  })
  it('drops a notified Issue whose reads fail for a day, so the Source leaves the error, and keeps its read position', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    h.store.threads.save({ key: 'github:acme/widgets#16', ref: { source: 'github', id: 'acme/widgets#16' }, createdAt: '', subscriptions: [], correlated: [], pending: [],
      meta: {} })
    h.store.set('github-cursor:acme/widgets#16', '2026-09-01T00:00:00.000Z')
    github(h, { notifications: [notification(16)] })
    await expect(pollRound(h)).rejects.toThrow('#acme/widgets#16: Error: gh: Not Found (HTTP 404)')
    const first = h.store.get<Record<string, { failedAt: string; attempts: number }>>('github-retry')!['acme/widgets#16']!
    expect(first).toMatchObject({ attempts: 1, failedAt: expect.any(String) })
    // However many reads failed, a day of failures has not passed: the read is retried, and the round still fails.
    h.store.set('github-retry', { 'acme/widgets#16': { ...first, attempts: 99 } })
    github(h, { notifications: [] })
    await expect(pollRound(h)).rejects.toThrow('#acme/widgets#16')
    // A day after the first failed read, it is dropped: its Thread keeps the error, the health names it, and the round does not
    // fail. Its read position stays, so a later read takes in what the failed reads missed.
    h.store.set('github-retry', { 'acme/widgets#16': { ...first, failedAt: new Date(Date.now() - 25 * 3600_000).toISOString() } })
    await pollRound(h)
    expect(h.store.get('github-retry')).toEqual({})
    expect(h.store.get('github-cursor:acme/widgets#16')).toBe('2026-09-01T00:00:00.000Z')
    expect(h.store.threads.get('github:acme/widgets#16')?.meta.pollError).toContain('Not Found')
    expect(h.health.github).toMatchObject({ state: 'ready',
      detail: '0 notifications; next poll ≥ 60s; dropped after their reads kept failing: acme/widgets#16' })
    h.store.close()
  })
  it('polls the PRs of open tickets and subscribed Threads although the notifications fail, and then fails the round', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    h.store.threads.save({ key: 'github:acme/widgets#7', ref: { source: 'github', id: 'acme/widgets#7' }, createdAt: '2026-09-01T00:00:00Z',
      lastAt: new Date().toISOString(), subscriptions: ['t'], correlated: [], pending: [], meta: { number: 7, isPr: false,
      title: 'Login fails' } })
    github(h, { notifications: refused(503, 'Service Unavailable'), 'issues/7/comments': [{ id: 3, body: 'still broken',
      user: { login: 'b', type: 'User' }, created_at: '2026-09-02T00:00:00Z', updated_at: '2026-09-02T00:00:00Z' }] })
    await expect(pollRound(h)).rejects.toThrow('HTTP 503')
    expect(h.receive).toHaveBeenCalledWith(expect.objectContaining({ text: 'still broken' }))
    expect(h.store.get('github-since')).toBe('2026-09-08T00:00:00.000Z')
    h.store.close()
  })
  it('takes in the description of a notified PR someone opened since the cursor, as a new PR\'s stream does', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    const pr = { ...openPull(9), body: '@agent-bot please review', created_at: '2026-09-09T00:00:00Z' }
    github(h, { notifications: [notification(9, 'pulls')], 'pulls/9': pr })
    await pollRound(h)
    const opened = h.receive.mock.calls.map(([trigger]) => trigger).filter(trigger => trigger.meta.kind === 'pull')
    const id = issueTrigger({ ...pr, id: 9 } as unknown as GithubIssue, 'agent-bot', 'acme/widgets').id
    expect(opened).toEqual([expect.objectContaining({ id, addressed: 'mention', actor: { source: 'github', id: 'carol' },
      meta: expect.objectContaining({ number: 9, isPr: true, prAuthor: 'carol' }) })])
    // The agent's own PR, and one opened before the cursor, bring no description.
    h.receive.mockClear()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    github(h, { notifications: [notification(9, 'pulls')], 'pulls/9': { ...pr, user: { login: 'agent-bot' } } })
    await pollRound(h)
    h.store.set('github-since', '2026-09-10T00:00:00.000Z')
    github(h, { notifications: [{ ...notification(9, 'pulls'), updated_at: '2026-09-11T00:00:00Z' }], 'pulls/9': pr })
    await pollRound(h)
    expect(h.receive.mock.calls.filter(([trigger]) => trigger.meta.kind === 'pull')).toEqual([])
    h.store.close()
  })
  it('reads a subscribed default-branch CI Thread as no Issue, and keeps no poll error on it', async () => {
    const h = host()
    h.store.tickets.save(openTicket('ticket'))
    subscribed(h, { source: 'github', id: 'ci:main' })
    h.store.threads.save({ ...h.store.threads.get('github:ci:main')!, lastAt: new Date().toISOString() })
    const reads = github(h, {})
    await pollGithubThreads(h)
    expect(reads).toEqual([])
    expect(h.store.threads.get('github:ci:main')!.meta).not.toHaveProperty('pollError')
    h.store.close()
  })
  it('drops an Issue or a ticket\'s PR that GitHub answers 410 for, and keeps a failed PR read on its Thread', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    h.store.tickets.save({ ...openTicket('ticket'), follows: [{ thread: 'github:acme/widgets#7', own: true }, { thread: 'github:acme/widgets#8', own: true }] })
    subscribed(h, { source: 'github', id: 'acme/widgets#5' }, { repository: 'acme/widgets', number: 5, isPr: false, title: 'Gone' })
    h.store.threads.save({ ...h.store.threads.get('github:acme/widgets#5')!, lastAt: new Date().toISOString() })
    // The PRs' Threads, which nothing subscribes to, so only the ticket's PR reads reach them.
    for (const number of [7, 8]) {
      h.store.threads.save({ key: `github:acme/widgets#${number}`, ref: { source: 'github', id: `acme/widgets#${number}` }, createdAt: '', subscriptions: [],
        correlated: [], pending: [], meta: {} })
    }
    github(h, { notifications: [], 'issues/5/comments': refused(410, 'Gone'), 'pulls/7': refused(410, 'Gone') })
    // Every PR read but #8's succeeds or is dropped; #8 fails like a network error.
    vi.mocked(h.commands.run).mockImplementation(async (_program, args) => {
      const path = args[1]!.replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
      if (path === 'notifications') return 'HTTP/2.0 200 OK\r\n\r\n[]'
      if (path === 'issues/5/comments' || path === 'pulls/7') throw refused(410, 'Gone')
      if (path === 'pulls/8') throw refused(502, 'Bad Gateway')
      return JSON.stringify(args.includes('--slurp') ? [[]] : [])
    })
    await expect(pollRound(h)).rejects.toThrow(/#8: .*502/)
    expect(h.store.threads.get('github:acme/widgets#8')!.meta.pollError).toContain('502')
    expect(h.store.threads.get('github:acme/widgets#7')!.meta.pollError).toContain('410')
    vi.mocked(h.commands.run).mockImplementation(async (_program, args) => {
      const path = args[1]!.replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
      if (path === 'notifications') return 'HTTP/2.0 200 OK\r\n\r\n[]'
      if (path === 'issues/5/comments' || path === 'pulls/7' || path === 'pulls/8') throw refused(410, 'Gone')
      return JSON.stringify(args.includes('--slurp') ? [[]] : [])
    })
    // With every failure a 410, the round succeeds and names what GitHub deleted.
    await pollRound(h)
    expect(h.health.github).toMatchObject({ state: 'ready', detail: expect.stringContaining('deleted on GitHub: acme/widgets#5, acme/widgets#7, acme/widgets#8') })
    h.store.close()
  })
  it('waits for setup, pauses while the Source is off, and counts only consecutive failed polls towards an error', async () => {
    vi.useFakeTimers()
    try {
      const start = async (overrides: Partial<SourceContextDeps>,
        github: { enabled: boolean; config: Record<string, unknown> } = { enabled: true, config: {} }) => {
        const board = new HealthBoard()
        const settings = SettingsSchema.parse({ sources: { github } })
        const sources = new SourceRegistry(() => settings, board)
        healthOf.set(sources, board)
        const value = host({ sources, ...overrides })
        const disposers: (() => unknown)[] = []
        applyGithub({ orchestrator: value, effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
        return { value, stop: async () => { for (const dispose of disposers) await dispose(); value.store.close() } }
      }
      const pending = await start({ configured: () => false })
      await vi.waitFor(() => expect(pending.value.health.github).toMatchObject({ state: 'paused', code: 'setupPending' }))
      await pending.stop()
      const off = await start({}, { enabled: false, config: {} })
      await vi.waitFor(() => expect(off.value.health.github).toMatchObject({ state: 'paused', code: 'sourceOff' }))
      await off.stop()
      // Rounds fail, succeed, fail, fail: only the last two in a row make the error. A round reads through a Commands of its own.
      const outcomes = [false, true, false, false]
      let round = 0
      const run = vi.spyOn(Commands.prototype, 'run').mockImplementation(async () => {
        if (!outcomes[round++]) throw refused(502, 'Bad Gateway')
        return 'HTTP/2.0 200 OK\r\n\r\n[]'
      })
      const flaky = await start({}, { enabled: true, config: { failuresBeforeError: 2 } })
      // Each round reads its notifications once, then waits a minute for the next.
      const until = async (count: number) => {
        while (round < count) {
          await vi.waitFor(() => expect(round).toBeGreaterThan(0))
          if (round < count) await vi.advanceTimersByTimeAsync(60_000)
        }
      }
      await until(3)
      expect(flaky.value.health.github).toMatchObject({ state: 'ready' })
      await until(4)
      await vi.waitFor(() => expect(flaky.value.health.github).toMatchObject({ state: 'error', code: 'pollFailures', values: { count: '2' } }))
      await flaky.stop()
      run.mockRestore()
    } finally { vi.useRealTimers() }
  })
  it('the round a wake\'s retry runs takes in the notification the wake\'s first poll missed, with no second wake', async () => {
    // A dispatch comment is written right after the merge that wakes the Source, so the wake's first poll can run before
    // GitHub has created the notification for it (#369). The retry round is an ordinary round, run again.
    const h = host()
    h.store.saveSettings(SettingsSchema.parse({ sources: { github: { enabled: true, config: { repository: 'acme/widgets', pollSeconds: 3600 } } } }))
    let appeared = false
    const calls: string[] = []
    vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
      const path = String(args[1])
      calls.push(path.split('?')[0]!)
      const item = { id: 'n1', updated_at: new Date().toISOString(), reason: 'mention', repository: { full_name: 'acme/widgets' },
        subject: { title: 'One', url: 'https://api.github.com/repos/acme/widgets/issues/1', type: 'Issue' } }
      const issue = { id: 1001, number: 1, title: 'One', state: 'open', created_at: '2026-12-30T00:00:00Z',
        html_url: 'https://github.com/acme/widgets/issues/1', user: { login: 'carol', type: 'User' } }
      const body = JSON.stringify(path.startsWith('repos/acme/widgets/notifications') ? appeared ? [item] : []
        : /^repos\/acme\/widgets\/issues\/1$/.test(path) ? issue
        : /issues\/1\/comments/.test(path) ? [{ id: 9, html_url: 'https://github.com/acme/widgets/issues/1#issuecomment-9',
          body: '@agent-bot please fix', user: { login: 'carol', type: 'User' },
          created_at: new Date().toISOString(), updated_at: new Date().toISOString() }] : [])
      return args.includes('--include') ? `HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${body}`
        : args.includes('--slurp') ? JSON.stringify([JSON.parse(body)]) : body
    })
    // The wake's round, as the loop runs it, found nothing in the families the wake pointed at.
    const found: { family?: string; count: number }[] = []
    await pollRound(h, undefined, undefined, ['notifications', 'repository'], { found: (family, count) => found.push({ family, count }) })
    expect(found.filter(item => item.family === 'notifications')).toEqual([{ family: 'notifications', count: 0 }])
    expect(h.receive).not.toHaveBeenCalled()
    // GitHub creates the notification a moment later; the retry round, the same families first, reads it and its comment.
    appeared = true
    found.length = 0
    await pollRound(h, undefined, undefined, ['notifications', 'repository'], { found: (family, count) => found.push({ family, count }) })
    expect(found.filter(item => item.family === 'notifications')).toEqual([{ family: 'notifications', count: 1 }])
    expect(found[0]!.family).toBe('notifications')
    // One Trigger, read once: no second wake arrived, and no retry took the mention twice.
    expect(h.receive).toHaveBeenCalledTimes(1)
    expect(String(h.receive.mock.calls[0]![0].text)).toContain('@agent-bot please fix')
    expect(h.store.get(KV.github.wakes)).toBeUndefined()
  })
  it('keeps a periodic round with no webhook at all, and takes in what appeared since the last round', async () => {
    // The loop's rounds are its only reader: no delivery ever writes a wake hint here, so the interval is what reads GitHub
    // again. Without that periodic round (#369) the mention below would wait for an unrelated wake that never comes.
    vi.useFakeTimers()
    const controller = new AbortController()
    try {
      const h = host()
      h.store.saveSettings(SettingsSchema.parse({ sources: { github: { enabled: true, config: { repository: 'acme/widgets', pollSeconds: 60 } } } }))
      let appeared = false
      const listed: string[] = []
      const reads = vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
        const path = String(args[1])
        if (path.startsWith('repos/acme/widgets/notifications')) listed.push(new Date().toISOString())
        const item = { id: 'n1', updated_at: new Date().toISOString(), reason: 'mention', repository: { full_name: 'acme/widgets' },
          subject: { title: 'One', url: 'https://api.github.com/repos/acme/widgets/issues/1', type: 'Issue' } }
        // The mention appears after the first poll and is stamped then, so the second round's window covers it.
        const issue = { id: 1001, number: 1, title: 'One', state: 'open', created_at: '2026-12-30T00:00:00Z',
          html_url: 'https://github.com/acme/widgets/issues/1', user: { login: 'carol', type: 'User' } }
        const body = JSON.stringify(path.startsWith('repos/acme/widgets/notifications') ? appeared ? [item] : []
          : /^repos\/acme\/widgets\/issues\/1$/.test(path) ? issue
          : /issues\/1\/comments/.test(path) && appeared ? [{ id: 9, html_url: 'https://github.com/acme/widgets/issues/1#issuecomment-9', body: '@agent-bot please fix', user: { login: 'carol', type: 'User' },
            created_at: new Date().toISOString(), updated_at: new Date().toISOString() }] : [])
        // The notification list is read with `--include`: its answer carries the HTTP headers, then the list. A page
        // list is read with `--slurp`, which answers a page of pages.
        return args.includes('--include') ? `HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${body}`
          : args.includes('--slurp') ? JSON.stringify([JSON.parse(body)]) : body
      })
      const running = watch(h, controller.signal)
      running.catch(() => {})
      await vi.waitFor(() => expect(h.health.github).toMatchObject({ state: 'ready', detail: expect.stringContaining('0 notifications') }))
      expect(h.receive).not.toHaveBeenCalled()
      expect(h.store.get(KV.webhook.wake)).toBeUndefined()
      appeared = true
      // A minute on, the next round is due; nothing rang the poller.
      const before = reads.mock.calls.length
      // Rounds read more than the notification list each time; the list itself shows the second round ran.
      const polls = listed.length
      // A round reads its Issue before its comments: step on until the comment the round reads becomes a Trigger.
      for (let step = 0; step < 400 && vi.mocked(h.receive).mock.calls.length === 0; step += 1) await vi.advanceTimersByTimeAsync(250)
      expect(listed.length).toBeGreaterThan(polls)
      expect(reads.mock.calls.length).toBeGreaterThan(before)
      expect(h.receive).toHaveBeenCalledTimes(1)
      expect(h.store.get(KV.github.wakes)).toBeUndefined()
    } finally {
      controller.abort()
      await vi.advanceTimersByTimeAsync(WAKE_POLL_MS * 2)
      vi.useRealTimers()
    }
  }, 30_000)
  it('doubles the round interval on low rate-limit headroom, reports a health note, and recovers when headroom returns', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    let remaining = 120
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
      if (String(args[1]).includes('/notifications'))
        return `HTTP/2.0 200 OK\r\nX-Poll-Interval: 120\r\nX-RateLimit-Remaining: ${remaining}\r\n\r\n[]`
      return JSON.stringify([])
    })
    expect(await pollRound(h)).toBe(240)
    expect(h.store.get(KV.github.budget)).toBe(120)
    expect(h.health.github).toEqual({ state: 'paused', code: 'budgetGuard', values: { remaining: '120', interval: '240' },
      detail: 'GitHub rate-limit headroom is low (120 remaining); polling every 240s', at: expect.any(String) })
    remaining = 4200
    expect(await pollRound(h)).toBe(120)
    expect(h.store.get(KV.github.budget)).toBe(4200)
    expect(h.health.github).toMatchObject({ state: 'ready', detail: '0 notifications; next poll ≥ 120s' })
    expect(h.health.github).not.toHaveProperty('code')
    h.store.close()
  })
  it('uses the lowest remaining headroom seen in a round', async () => {
    const h = host()
    h.store.tickets.save({ ...openTicket('t9'), ...pulled(9) })
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    const pr = openPull(9)
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
      const path = args[1]!.replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
      if (path === 'pulls/9') return JSON.stringify(pr)
      if (path === 'notifications') return 'HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\nX-RateLimit-Remaining: 450\r\n\r\n[]'
      if (path === 'commits/abc/check-runs') return `HTTP/2.0 200 OK\r\nETag: "c1"\r\nX-RateLimit-Remaining: 350\r\n\r\n${JSON.stringify({ check_runs: [] })}`
      if (path === 'commits/abc/statuses') return 'HTTP/2.0 200 OK\r\nETag: "s1"\r\nX-RateLimit-Remaining: 400\r\n\r\n[]'
      return JSON.stringify([])
    })
    expect(await pollRound(h)).toBe(120)
    expect(h.store.get(KV.github.budget)).toBe(350)
    expect(h.health.github).toMatchObject({ state: 'paused', code: 'budgetGuard', values: { remaining: '350', interval: '120' } })
    h.store.close()
  })
  it('reuses stored rate-limit headroom when a round reports none', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    h.store.set(KV.github.budget, 350)
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
      if (String(args[1]).includes('/notifications')) return 'HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n[]'
      return 'HTTP/2.0 200 OK\r\n\r\n[]'
    })
    expect(await pollRound(h)).toBe(120)
    expect(h.health.github).toMatchObject({ state: 'paused', code: 'budgetGuard', values: { remaining: '350', interval: '120' } })
    h.state.set(KV.github.budget, undefined)
    expect(await pollRound(h)).toBe(60)
    expect(h.health.github).toMatchObject({ state: 'ready', detail: '0 notifications; next poll ≥ 60s' })
    h.store.close()
  })
  it('waits twice as long between watcher rounds while guarded and resumes normal pacing once headroom returns', async () => {
    vi.useFakeTimers()
    try {
      const board = new HealthBoard()
      const settings = SettingsSchema.parse({ sources: { github: { enabled: true, config: {} } } })
      const sources = new SourceRegistry(() => settings, board)
      healthOf.set(sources, board)
      const value = host({ sources })
      let rounds = 0
      vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
        if (String(args[1]).includes('/notifications')) {
          rounds += 1
          const remaining = rounds === 1 ? 100 : 4000
          return `HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\nX-RateLimit-Remaining: ${remaining}\r\n\r\n[]`
        }
        return 'HTTP/2.0 200 OK\r\n\r\n[]'
      })
      const disposers: (() => unknown)[] = []
      applyGithub({ orchestrator: value, effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
      await vi.waitFor(() => expect(rounds).toBe(1))
      await vi.waitFor(() => expect(value.health.github).toMatchObject({ state: 'paused', code: 'budgetGuard' }))
      await vi.advanceTimersByTimeAsync(0)
      // Guard active: one normal 60s interval is not enough; the doubled 120s interval fires the second round.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(rounds).toBe(1)
      await vi.advanceTimersByTimeAsync(60_000)
      await vi.waitFor(() => expect(rounds).toBe(2))
      await vi.waitFor(() => expect(value.health.github).toMatchObject({ state: 'ready' }))
      await vi.advanceTimersByTimeAsync(0)
      // Headroom returned: the next round is due after the normal 60s interval.
      await vi.advanceTimersByTimeAsync(60_000)
      await vi.waitFor(() => expect(rounds).toBe(3))
      for (const dispose of disposers) await dispose()
      value.store.close()
    } finally { vi.useRealTimers() }
  })
  it('reports a failure that escapes the polling loop as its health instead of an unhandled rejection', async () => {
    // The fixture's registry already holds the kind; this one starts empty so the plugin can register it.
    const value = host({ sources: emptyRegistry(), ready: Promise.reject(new Error('lock held')) })
    const disposers: (() => unknown)[] = []
    applyGithub({ orchestrator: value, effect: (effect: () => () => unknown) => { disposers.push(effect()) } } as never)
    await vi.waitFor(() => expect(value.health.github).toMatchObject({ state: 'error', detail: expect.stringContaining('lock held') }))
    for (const dispose of disposers) await dispose()
    value.store.close()
  })
  /** An Issue as GitHub returns it, opened by alice. */
  const issue = (number: number, fields: Partial<GithubIssue> = {}): GithubIssue => ({ id: 1000 + number, number, title: 'Login fails',
    body: 'details', state: 'open', created_at: '2026-09-09T00:00:00Z', html_url: `https://github.com/acme/widgets/issues/${number}`,
    user: { login: 'alice', type: 'User' }, ...fields })
  /** GitHub as `pollRound` reads it after `since`: one notification per Issue, the Issues, and their conversation comments by number. */
  function notify(h: ReturnType<typeof host>, issues: GithubIssue[], comments: Record<number, GithubComment[]> = {},
    since = '2026-09-08T00:00:00.000Z') {
    h.store.set('github-since', since)
    // A notification is as new as the latest change it reports: the Issue or its newest comment.
    const updated = (item: GithubIssue) => [item.updated_at ?? item.created_at,
      ...(comments[item.number] ?? []).map(comment => comment.updated_at ?? '')].sort().at(-1)!
    const notifications = issues.map(item => ({ id: `n${item.number}`, updated_at: updated(item), reason: 'mention',
      repository: { full_name: 'acme/widgets' },
      subject: { url: `https://api.github.com/repos/acme/widgets/issues/${item.number}`, type: 'Issue', title: item.title } }))
    // An Issue that is a PR also answers as the PR.
    const routes: Record<string, unknown> = { notifications, ...Object.fromEntries(issues.flatMap(item => [[`issues/${item.number}`, item],
      [`pulls/${item.number}`, openPull(item.number)],
      [`issues/${item.number}/comments`, comments[item.number] ?? []]])) }
    return { routes, reads: github(h, routes) }
  }
  it('takes in a new Issue from its notification as a Trigger with its body, addressed to the agent when the body mentions it', async () => {
    const h = host()
    // A pull request reported at its Issue address, and an Issue the agent opened itself, add nothing.
    const agents = { user: { login: 'agent-bot', type: 'User' } }
    notify(h, [issue(12, { body: '@agent-bot please fix the login' }), issue(13, { pull_request: { url: 'x' } }), issue(14, agents)])
    await pollRound(h)
    expect(h.receive).toHaveBeenCalledOnce()
    const id = key('github-issue', 'acme/widgets#12')
    const url = 'https://github.com/acme/widgets/issues/12'
    expect(h.receive.mock.calls[0]![0]).toEqual({ id, source: 'github', threads: [{ source: 'github', id: 'acme/widgets#12' }],
      actor: { source: 'github', id: 'alice' }, human: true, at: '2026-09-09T00:00:00Z',
      text: 'Login fails\n\n@agent-bot please fix the login', addressed: 'mention', channel: githubChannel('acme/widgets', 12, url), url,
      meta: { number: 12, isPr: false, kind: 'issue' } })
    // An allowed sender's mention is an explicit request on that poll.
    expect(h.engine.candidate(id)?.strength).toBe('explicit')
    expect(h.store.threads.get('github:acme/widgets#12')!.meta).toMatchObject({ title: 'Login fails', label: 'acme/widgets#12 Login fails' })
    h.store.close()
  })
  it('takes in a comment on an earlier Issue from its notification, without the Issue body', async () => {
    const h = host()
    const url = 'https://github.com/acme/widgets/issues/12'
    const comment: GithubComment = { id: 5, body: '@agent-bot can you take this?', user: { login: 'alice', type: 'User' },
      html_url: `${url}#issuecomment-5`, created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z' }
    const { reads } = notify(h, [issue(12, { created_at: '2026-08-01T00:00:00Z' })], { 12: [comment] })
    await pollRound(h)
    const expected = commentTrigger(comment, { repository: 'acme/widgets', number: 12, isPr: false, url }, 'conversation', 'agent-bot')
    expect(h.receive.mock.calls.map(([trigger]) => trigger)).toEqual([expected])
    // An Issue has only its conversation; the comments are read since the notification cursor.
    const since = encodeURIComponent('2026-09-08T00:00:00.000Z')
    expect(reads.filter(path => path.includes('/comments'))).toEqual([`issues/12/comments?per_page=100&since=${since}`])
    h.store.close()
  })
  it('reads a mention whose notification updated_at is later than the comment it announces', async () => {
    const h = host()
    // The cursor has already moved past the comment when its delayed notification arrives.
    h.store.set('github-since', '2026-09-09T00:00:06.000Z')
    const url = 'https://github.com/acme/widgets/issues/12'
    const comment: GithubComment = { id: 5, body: '@agent-bot take this', user: { login: 'alice', type: 'User' },
      html_url: `${url}#issuecomment-5`, created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z' }
    const reads = github(h, { notifications: [{ ...notification(12), updated_at: '2026-09-09T00:00:10.000Z' }],
      'issues/12': issue(12, { created_at: '2026-08-01T00:00:00Z' }), 'issues/12/comments': [comment] })
    await pollRound(h)
    expect(h.receive.mock.calls.map(([trigger]) => trigger)).toEqual([
      commentTrigger(comment, { repository: 'acme/widgets', number: 12, isPr: false, url }, 'conversation', 'agent-bot')])
    const since = new URLSearchParams(reads.find(path => path.includes('/comments'))!.split('?')[1]).get('since')!
    expect(Date.parse(since)).toBeLessThanOrEqual(Date.parse(comment.created_at!))
    h.store.close()
  })
  it('reads a later ping older than an existing per-thread cursor when its notification is newer', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    // A previous notification or Thread poll advanced this Thread past the comment the new ping announces.
    h.store.set('github-cursor:acme/widgets#12', '2026-09-09T00:00:06.000Z')
    const url = 'https://github.com/acme/widgets/issues/12'
    const comment: GithubComment = { id: 6, body: '@agent-bot ping again', user: { login: 'alice', type: 'User' },
      html_url: `${url}#issuecomment-6`, created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z' }
    const reads = github(h, { notifications: [{ ...notification(12), updated_at: '2026-09-09T00:00:10.000Z' }],
      'issues/12': issue(12, { created_at: '2026-08-01T00:00:00Z' }), 'issues/12/comments': [comment] })
    await pollRound(h)
    expect(h.receive.mock.calls.map(([trigger]) => trigger)).toEqual([
      commentTrigger(comment, { repository: 'acme/widgets', number: 12, isPr: false, url }, 'conversation', 'agent-bot')])
    const since = new URLSearchParams(reads.find(path => path.includes('/comments'))!.split('?')[1]).get('since')!
    expect(Date.parse(since)).toBeLessThanOrEqual(Date.parse(comment.created_at!))
    // The per-thread cursor still advances past what the read covered.
    expect(Date.parse(h.store.get<string>('github-cursor:acme/widgets#12')!)).toBeGreaterThan(Date.parse('2026-09-09T00:00:10Z'))
    h.store.close()
  })
  it('bounds the notification lookback and keeps the cursor window without a readable notification time', async () => {
    const url = 'https://github.com/acme/widgets/issues/12'
    const comment = (id: number, at: string): GithubComment => ({ id, body: '@agent-bot look', user: { login: 'alice', type: 'User' },
      html_url: `${url}#issuecomment-${id}`, created_at: at, updated_at: at })
    const bounded = host()
    bounded.store.set('github-since', '2026-09-09T00:00:06.000Z')
    // An implausibly old notification steps back only one hour from the cursor, not to its own timestamp.
    const reads = github(bounded, { notifications: [{ ...notification(12), updated_at: '2026-09-01T00:00:00.000Z' }],
      'issues/12': issue(12, { created_at: '2026-08-01T00:00:00Z' }),
      'issues/12/comments': [comment(1, '2026-09-08T22:00:00Z'), comment(2, '2026-09-08T23:30:00Z')] })
    await pollRound(bounded)
    expect(bounded.receive.mock.calls.map(([trigger]) => trigger.meta.commentId)).toEqual([2])
    expect(new URLSearchParams(reads.find(path => path.includes('/comments'))!.split('?')[1]).get('since'))
      .toBe('2026-09-08T23:00:06.000Z')
    bounded.store.close()
    // Without updated_at the existing cursor window applies: an older comment is not re-read.
    const unreadable = host()
    unreadable.store.set('github-since', '2026-09-09T00:00:06.000Z')
    github(unreadable, { notifications: [{ id: 'n12', repository: { full_name: 'acme/widgets' },
      subject: { url: 'https://api.github.com/repos/acme/widgets/issues/12' } }],
      'issues/12': issue(12, { created_at: '2026-08-01T00:00:00Z' }),
      'issues/12/comments': [comment(1, '2026-09-09T00:00:00Z')] })
    await pollRound(unreadable)
    expect(unreadable.receive).not.toHaveBeenCalled()
    unreadable.store.close()
  })
  it('keeps one body Trigger for an Issue that a later poll reads again', async () => {
    const h = host()
    // Opened just before the poll, the Issue is still after the cursor the next poll reads from.
    notify(h, [issue(12, { created_at: new Date(Date.now() - 1000).toISOString() })], {}, new Date(Date.now() - 60_000).toISOString())
    await pollRound(h)
    await pollRound(h)
    expect(h.receive).toHaveBeenCalledTimes(2)
    expect(h.store.read.threadTriggers('github:acme/widgets#12', 10).map(trigger => trigger.id)).toEqual([key('github-issue', 'acme/widgets#12')])
    expect(h.store.decisions.byThread('github:acme/widgets#12').map(decision => decision.triggerIds)).toEqual([[key('github-issue', 'acme/widgets#12')]])
    h.store.close()
  })
  it('takes in an Issue without a mention as a Trigger that is not addressed, and a bot\'s Issue as automated', async () => {
    const h = host()
    notify(h, [issue(12, { body: 'Login fails on Safari' }), issue(15, { user: { login: 'dependabot[bot]', type: 'Bot' } })])
    await pollRound(h)
    const taken = (number: number) => h.receive.mock.calls.map(([trigger]) => trigger).find(trigger => trigger.meta.number === number)
    const [plain, bot] = [taken(12), taken(15)]
    expect(plain).toMatchObject({ id: key('github-issue', 'acme/widgets#12'), human: true })
    expect(plain).not.toHaveProperty('addressed')
    expect(bot).toMatchObject({ id: key('github-issue', 'acme/widgets#15'), human: false })
    // The Issue's own read position moves past what this round read.
    expect(Date.parse(h.store.get<string>('github-cursor:acme/widgets#12')!)).toBeGreaterThan(Date.parse('2026-09-08T00:00:00.000Z'))
    h.store.close()
  })
  it('keeps an Issue body the unclaimed-Issue Source stored before as the one Trigger of that body', async () => {
    const h = host()
    const stored: Trigger = { id: key('github-issue', 'acme/widgets#12'), source: 'github-issue', threads: [{ source: 'github', id: 'acme/widgets#12' }],
      actor: { source: 'github', id: 'alice' },
      human: true, at: '2026-09-09T00:00:00Z', text: 'Login fails\n\n@agent-bot please fix the login', meta: { number: 12, isPr: false,
        eligibleAt: '' } }
    h.store.triggers.save(stored)
    notify(h, [issue(12, { body: '@agent-bot please fix the login' })])
    await pollRound(h)
    expect(await h.receive.mock.results[0]!.value).toBe('duplicate')
    expect(h.store.read.threadTriggers('github:acme/widgets#12', 10)).toEqual([stored])
    h.store.close()
  })
  it('takes in an Issue body only when the Issue was opened since the cursor, not when an edit or a comment changed it', async () => {
    const h = host()
    // Whoever edits the body, its author would be the actor, so a mention added by an edit is not read.
    const edited = issue(12, { created_at: '2026-08-01T00:00:00Z', updated_at: '2026-09-09T00:00:00Z',
      body: 'Login fails. @agent-bot can you look?' })
    notify(h, [edited])
    await pollRound(h)
    h.store.close()
  })
  it('reads a PR that a notification names by its Issue address as the PR', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    const review = { id: 4, state: 'APPROVED', commit_id: 'abc', user: { login: 'carol', type: 'User' },
      submitted_at: '2026-09-09T00:00:00Z' }
    const reads = github(h, { notifications: [notification(9)], 'issues/9': { ...issue(9), pull_request: { url: 'x' } },
      'pulls/9/reviews': [review],
      'pulls/9': { title: 'Fix', state: 'open', html_url: 'https://github.com/acme/widgets/pull/9', user: { login: 'carol' },
        head: { sha: 'abc', ref: 'fix', repo: null } } })
    await pollRound(h)
    expect(bare(reads)).toEqual(['notifications', 'issues/9', 'pulls/9', 'issues/9/comments', 'pulls/9/comments', 'pulls/9/reviews'])
    expect(h.receive.mock.calls.map(([trigger]) => trigger)).toEqual([expect.objectContaining({ text: 'APPROVED review of commit abc',
      meta: expect.objectContaining({ isPr: true }) })])
    h.store.close()
  })
  it('moves no read position when the Source is turned off during a read', async () => {
    const h = host()
    const comment: GithubComment = { id: 5, body: 'more', user: { login: 'alice', type: 'User' }, created_at: '2026-09-09T00:00:00Z',
      updated_at: '2026-09-09T00:00:00Z' }
    const { routes } = notify(h, [issue(12, { created_at: '2026-08-01T00:00:00Z' })], { 12: [comment] })
    routes['issues/12/comments'] = () => {
      h.store.saveSettings({ ...h.store.settings(), sources: { ...h.store.settings().sources, github: { enabled: false, config: {} } } })
      return [comment]
    }
    await pollRound(h)
    expect(h.store.get('github-cursor:acme/widgets#12')).toBeUndefined()
    expect(h.store.get('github-since')).toBe('2026-09-08T00:00:00.000Z')
    h.store.close()
  })
  it('lets a ticket follow its source PR or the agent\'s PR from its branch, and refuses others', async () => {
    const h = host()
    const source = commentTrigger({ id: 1, body: '@agent-bot fix', user: { login: 'alice' },
      html_url: 'https://github.com/acme/widgets/pull/30#issuecomment-1' }, { repository: 'acme/widgets', number: 30, isPr: true }, 'conversation', 'agent-bot')
    h.store.triggers.save(source)
    h.store.tickets.save({ ...openTicket('t1'), execution: execution('fix-1'), origin: { triggerId: source.id, triggerIds: [source.id] } })
    h.store.tickets.save({ ...openTicket('t2'), execution: execution('other-2'), ...pulled(41) })
    const agents = (number: number, ref: string, repo = 'acme/widgets'): Pull => ({ ...openPull(number), user: { login: 'agent-bot' },
      head: { sha: 'abc', ref, repo: { full_name: repo } } })
    expect(claimPull(h, 't1', agents(40, 'agent/fix-1', 'someone/fork'))).toContain('PR does not belong to this ticket')
    expect(claimPull(h, 't1', { ...openPull(31), head: { sha: 'abc', ref: 'agent/fix-1',
      repo: { full_name: 'acme/widgets' } } })).toContain('PR does not belong to this ticket')
    expect(claimPull(h, 't1', agents(41, 'agent/fix-1'))).toBe('PR already belongs to another active ticket')
    // A PR that is not open is not bound, and that is no refusal.
    expect(claimPull(h, 't1', { ...agents(42, 'agent/fix-1'), state: 'closed' })).toBeUndefined()
    expect(pullOf(h.store.tickets.get('t1')!)).toBeUndefined()
    expect(claimPull(h, 't1', openPull(30))).toBeUndefined()
    expect(h.store.tickets.get('t1')!.follows).toEqual([{ thread: 'github:acme/widgets#30', own: false }])
    expect(claimPull(h, 't1', agents(43, 'agent/fix-1'))).toBeUndefined()
    expect(h.store.tickets.get('t1')).toMatchObject({ follows: [{ thread: 'github:acme/widgets#30', own: false }, { thread: 'github:acme/widgets#43', own: true }], channels: [] })
    expect(pullOf(h.store.tickets.get('t1')!)).toEqual({ repository: 'acme/widgets', number: 43 })
    expect(h.store.threads.get('github:acme/widgets#43')).toMatchObject({ subscriptions: ['t1'], meta: { isPr: true, prAuthor: 'agent-bot' } })
    // The PR the ticket started from is not one it opened: when its own PR merges, the ticket ends instead of following it.
    expect(await observePull(h, endedPull(43, '2026-09-02T00:00:00Z'))).toBe(true)
    expect(h.store.tickets.get('t1')).toMatchObject({ ended: { outcome: 'merged' } })
    expect(claimPull(h, 't1', openPull(30))).toBe('Ticket ended because its PR was closed')
    h.store.close()
  })
})

describe('tiered thread polling', () => {
  const day = 24 * 3600_000
  const start = Date.parse('2026-09-15T12:00:00.000Z')
  /** Runs `work` at a fixed instant under a deterministic clock and restores real timers afterwards. */
  async function atTime<T>(work: (advance: (ms: number) => void) => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(start)
    try {
      return await work(ms => vi.setSystemTime(Date.now() + ms))
    } finally {
      vi.useRealTimers()
    }
  }
  it('polls live-ticket Threads every round, active ones every five minutes, dormant ones hourly until the horizon', async () => {
    await atTime(async advance => {
      expect([ACTIVE_WINDOW_MS, ACTIVE_POLL_MS, DORMANT_POLL_MS]).toEqual([48 * 3600_000, 5 * 60_000, 60 * 60_000])
      const h = host()
      const issueThread = (number: number, lastAt: number, subscriptions = ['t']) =>
        h.store.threads.save({ key: `github:acme/widgets#${number}`, ref: { source: 'github', id: `acme/widgets#${number}` },
          createdAt: new Date(start - 30 * day).toISOString(), lastAt: new Date(start - lastAt).toISOString(),
          subscriptions, correlated: [], pending: [], meta: { number, isPr: false, title: `Issue ${number}` } })
      const reads = github(h, {})
      const count = (number: number) => bare(reads).filter(path => path === `issues/${number}/comments`).length
      const counts = () => [7, 8, 9, 10].map(count)
      issueThread(7, day) // active
      issueThread(8, 3 * day) // dormant, inside the horizon
      issueThread(9, 15 * day) // past the horizon
      issueThread(10, 20 * day, ['live']) // a live ticket ignores both the horizon and the pace
      h.store.tickets.save(openTicket('live'))
      await pollGithubThreads(h)
      expect(counts()).toEqual([1, 1, 0, 1])
      await pollGithubThreads(h)
      expect(counts()).toEqual([1, 1, 0, 2])
      advance(ACTIVE_POLL_MS - 1)
      await pollGithubThreads(h)
      expect(counts()).toEqual([1, 1, 0, 3])
      advance(1)
      await pollGithubThreads(h)
      expect(counts()).toEqual([2, 1, 0, 4])
      advance(DORMANT_POLL_MS - ACTIVE_POLL_MS - 1)
      await pollGithubThreads(h)
      expect(counts()).toEqual([3, 1, 0, 5])
      advance(1)
      await pollGithubThreads(h)
      expect(counts()).toEqual([3, 2, 0, 6])
      expect(h.store.get(KV.poll.at('github:acme/widgets#10'))).toBeUndefined()
      expect(h.store.get(KV.poll.at('github:acme/widgets#7'))).toBeDefined()
      h.store.close()
    })
  })
  it('treats a Ticket end within 48 hours as activity and keeps a live Ticket polled outside the horizon', async () => {
    await atTime(async advance => {
      const h = host()
      h.store.threads.save({ key: 'github:acme/widgets#11', ref: { source: 'github', id: 'acme/widgets#11' },
        createdAt: new Date(start - 30 * day).toISOString(), lastAt: new Date(start - 30 * day).toISOString(),
        subscriptions: ['ended'], correlated: [], pending: [], meta: { number: 11, isPr: false, title: 'Ended issue' } })
      h.store.tickets.save({ ...openTicket('ended'), ended: { at: new Date(start - day).toISOString(), by: 'executor',
        reason: 'merged', outcome: 'merged' } })
      const reads = github(h, {})
      const count = () => bare(reads).filter(path => path === 'issues/11/comments').length
      await pollGithubThreads(h)
      expect(count()).toBe(1)
      await pollGithubThreads(h)
      expect(count()).toBe(1)
      advance(ACTIVE_POLL_MS)
      await pollGithubThreads(h)
      expect(count()).toBe(2)
      // Past the horizon, an open Ticket still polls its Thread every round.
      h.store.threads.save({ ...h.store.threads.get('github:acme/widgets#11')!, subscriptions: ['ended', 'open'] })
      h.store.tickets.save(openTicket('open'))
      advance(15 * day)
      await pollGithubThreads(h)
      await pollGithubThreads(h)
      expect(count()).toBe(4)
      h.store.close()
    })
  })
  it('paces a failed poll attempt and clears pollError only after a later poll succeeds', async () => {
    await atTime(async advance => {
      const h = host()
      h.store.threads.save({ key: 'github:acme/widgets#12', ref: { source: 'github', id: 'acme/widgets#12' },
        createdAt: new Date(start - 30 * day).toISOString(), lastAt: new Date(start - 3600_000).toISOString(),
        subscriptions: ['t'], correlated: [], pending: [], meta: { number: 12, isPr: false, title: 'Flaky issue' } })
      const routes: Record<string, unknown> = { 'issues/12/comments': refused(502, 'Bad Gateway') }
      const reads = github(h, routes)
      const count = () => bare(reads).filter(path => path === 'issues/12/comments').length
      await pollGithubThreads(h)
      expect(count()).toBe(1)
      expect(h.store.threads.get('github:acme/widgets#12')!.meta.pollError).toContain('502')
      await pollGithubThreads(h)
      expect(count()).toBe(1)
      expect(h.store.threads.get('github:acme/widgets#12')!.meta.pollError).toContain('502')
      advance(ACTIVE_POLL_MS)
      routes['issues/12/comments'] = []
      await pollGithubThreads(h)
      expect(count()).toBe(2)
      expect(h.store.threads.get('github:acme/widgets#12')!.meta).not.toHaveProperty('pollError')
      h.store.close()
    })
  })
  it('forgets poll times when a Thread leaves the horizon or is unsubscribed, and records none for live Threads', async () => {
    await atTime(async () => {
      const h = host()
      const save = (number: number, lastAt: number, subscriptions = ['t']) =>
        h.store.threads.save({ key: `github:acme/widgets#${number}`, ref: { source: 'github', id: `acme/widgets#${number}` },
          createdAt: new Date(start - 30 * day).toISOString(), lastAt: new Date(start - lastAt).toISOString(),
          subscriptions, correlated: [], pending: [], meta: { number, isPr: false, title: `Issue ${number}` } })
      save(13, 3600_000)
      save(14, 3600_000)
      save(15, 20 * day, ['live'])
      h.store.tickets.save(openTicket('live'))
      // Another Source's record must stay untouched by this Source's cleanup.
      h.store.set(KV.poll.at('feishu:oc_1:om_root'), 1)
      const reads = github(h, {})
      await pollGithubThreads(h)
      expect(h.store.get(KV.poll.at('github:acme/widgets#13'))).toBeDefined()
      expect(h.store.get(KV.poll.at('github:acme/widgets#14'))).toBeDefined()
      expect(h.store.get(KV.poll.at('github:acme/widgets#15'))).toBeUndefined()
      expect(h.store.get(KV.poll.at('feishu:oc_1:om_root'))).toBe(1)
      // #13 leaves the horizon; #14 is unsubscribed.
      h.store.threads.save({ ...h.store.threads.get('github:acme/widgets#13')!, lastAt: new Date(start - 15 * day).toISOString() })
      h.store.threads.save({ ...h.store.threads.get('github:acme/widgets#14')!, subscriptions: [] })
      await pollGithubThreads(h)
      expect(h.store.get(KV.poll.at('github:acme/widgets#13'))).toBeUndefined()
      expect(h.store.get(KV.poll.at('github:acme/widgets#14'))).toBeUndefined()
      expect(h.store.get(KV.poll.at('feishu:oc_1:om_root'))).toBe(1)
      // A Thread back within the horizon starts fresh and is polled on the next round.
      h.store.threads.save({ ...h.store.threads.get('github:acme/widgets#13')!, lastAt: new Date(start - 3600_000).toISOString() })
      const before = bare(reads).filter(path => path === 'issues/13/comments').length
      await pollGithubThreads(h)
      expect(bare(reads).filter(path => path === 'issues/13/comments').length).toBe(before + 1)
      expect(h.store.get(KV.poll.at('github:acme/widgets#13'))).toBeDefined()
      h.store.close()
    })
  })
  it('paces subscribed Feishu topics by activity while a live ticket keeps every round', async () => {
    await atTime(async advance => {
      const h = host()
      const root = (id: string, lastAt: number, subscriptions = ['ticket']) => {
        const source = feishuTrigger({ message_id: id, chat_id: 'oc_1', chat_type: 'group', sender_id: MEMBER, sender_type: 'user',
          content: 'fix', create_time: String(start - lastAt) }, 'ou_bot', 'cli_bot')!
        h.store.triggers.save(source)
        subscribed(h, source.threads[0]!, { chatId: 'oc_1', messageId: id, sourceTriggerId: source.id })
        h.store.threads.save({ ...h.store.threads.get(`feishu:oc_1:${id}`)!,
          createdAt: new Date(start - 30 * day).toISOString(), lastAt: new Date(start - lastAt).toISOString(), subscriptions })
      }
      root('om_active', day)
      root('om_dormant', 3 * day)
      root('om_live', 20 * day, ['live'])
      h.store.tickets.save(openTicket('live'))
      const counts: Record<string, number> = {}
      vi.spyOn(h.commands, 'lark').mockImplementation(async args => {
        if (args[0] === 'api') {
          const params = JSON.parse(args[args.indexOf('--params') + 1]!) as { message_ids?: string[] }
          const id = params.message_ids?.[0] ?? ''
          return { items: [{ message_id: id, chat_id: 'oc_1', thread_id: `omt_${id}` }] }
        }
        if (args[1] === '+messages-mget') return { messages: [] }
        const thread = String(args[args.indexOf('--thread') + 1])
        const id = thread.replace(/^omt_/, '')
        counts[id] = (counts[id] ?? 0) + 1
        return { thread_id: thread, has_more: false, messages: [] }
      })
      const snapshot = () => ({ ...counts })
      await pollFeishuThreads(h)
      expect(snapshot()).toEqual({ om_active: 1, om_dormant: 1, om_live: 1 })
      await pollFeishuThreads(h)
      expect(snapshot()).toEqual({ om_active: 1, om_dormant: 1, om_live: 2 })
      advance(ACTIVE_POLL_MS)
      await pollFeishuThreads(h)
      expect(snapshot()).toEqual({ om_active: 2, om_dormant: 1, om_live: 3 })
      advance(DORMANT_POLL_MS - ACTIVE_POLL_MS)
      await pollFeishuThreads(h)
      expect(snapshot()).toEqual({ om_active: 3, om_dormant: 2, om_live: 4 })
      h.store.close()
    })
  })
  it('does not re-read a dormant PR Thread and still delivers a later human comment through notifications', async () => {
    await atTime(async advance => {
      const h = host()
      h.store.set('github-since', new Date(start - 3600_000).toISOString())
      h.store.threads.save({ key: 'github:acme/widgets#9', ref: { source: 'github', id: 'acme/widgets#9' },
        createdAt: new Date(start - 30 * day).toISOString(), lastAt: new Date(start - 5 * day).toISOString(),
        subscriptions: ['t1'], correlated: [], pending: [], meta: { number: 9, isPr: true, title: 'Fix the margin' } })
      h.store.tickets.save({ ...openTicket('t1'), ended: { at: new Date(start - 5 * day).toISOString(), by: 'executor',
        reason: 'merged', outcome: 'merged' } })
      h.store.threads.save({ key: 'github:acme/widgets#10', ref: { source: 'github', id: 'acme/widgets#10' },
        createdAt: new Date(start - 30 * day).toISOString(), lastAt: new Date(start - 5 * day).toISOString(),
        subscriptions: ['t2'], correlated: [], pending: [], meta: { number: 10, isPr: false, title: 'Old issue' } })
      h.store.tickets.save({ ...openTicket('t2'), ended: { at: new Date(start - 5 * day).toISOString(), by: 'executor',
        reason: 'closed', outcome: 'closed' } })
      const comment = (id: number, body: string, url: string) => ({ id, body, user: { login: 'alice', type: 'User' }, html_url: url,
        created_at: new Date(start + 60_000).toISOString(), updated_at: new Date(start + 60_000).toISOString() })
      const prComment = comment(5, '@agent-bot please look', 'https://github.com/acme/widgets/pull/9#issuecomment-5')
      const issueComment = comment(6, '@agent-bot check this issue', 'https://github.com/acme/widgets/issues/10#issuecomment-6')
      const routes: Record<string, unknown> = {
        notifications: [],
        'pulls/9': { ...openPull(9), state: 'closed', merged: true, merged_at: new Date(start - 5 * day).toISOString() },
        'issues/9/comments': [],
        'issues/10': { id: 1010, number: 10, title: 'Old issue', body: 'details', state: 'open',
          created_at: new Date(start - 10 * day).toISOString(), updated_at: new Date(start - 10 * day).toISOString(),
          html_url: 'https://github.com/acme/widgets/issues/10', user: { login: 'carol', type: 'User' } },
        'issues/10/comments': [],
      }
      const reads = github(h, routes)
      await pollGithubThreads(h)
      expect(bare(reads)).toEqual(['issues/10/comments'])
      await pollGithubThreads(h)
      expect(bare(reads)).toEqual(['issues/10/comments'])
      // Later human comments on either dormant Thread arrive through the notification stream, not its thread poll.
      routes.notifications = [notification(9, 'pulls'), notification(10)]
      routes['issues/9/comments'] = [prComment]
      routes['issues/10/comments'] = [issueComment]
      advance(120_000)
      await pollRound(h)
      expect(h.receive.mock.calls.map(([trigger]) => trigger.text)).toEqual(expect.arrayContaining([prComment.body, issueComment.body]))
      expect(bare(reads).filter(path => path === 'pulls/9')).toEqual(['pulls/9'])
      expect(bare(reads).filter(path => path === 'issues/10/comments')).toHaveLength(2)
      h.store.close()
    })
  })
})

describe('bounded poll concurrency', () => {
  afterEach(() => { vi.restoreAllMocks() })
  const issue = (number: number, fields: Partial<GithubIssue> = {}): GithubIssue => ({ id: 1000 + number, number, title: `Issue ${number}`,
    body: '@agent-bot fix it', state: 'open', created_at: '2026-09-09T00:00:00Z', updated_at: '2026-09-09T00:00:00Z',
    html_url: `https://github.com/acme/widgets/issues/${number}`, user: { login: 'alice', type: 'User' }, ...fields })
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  const rejected = (promise: Promise<unknown>): Promise<Error> =>
    promise.then(() => { throw new Error('Expected the poll round to fail') }, (error: unknown) => error as Error)

  it('runs notified reference reads concurrently within the bound and finishes a round in a fraction of sequential time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const h = host()
      h.store.set('github-since', '2026-09-08T00:00:00.000Z')
      const numbers = Array.from({ length: 12 }, (_, index) => 12 + index)
      const notifications = numbers.map(number => notification(number))
      const delayMs = 50
      let inFlight = 0, peak = 0
      vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
        const path = args[1]!.replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
        if (path === 'notifications')
          return `HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${JSON.stringify(notifications)}`
        if (/^issues\/\d+$/.test(path)) {
          inFlight += 1; peak = Math.max(peak, inFlight)
          await wait(delayMs)
          inFlight -= 1
          return JSON.stringify(issue(Number(path.split('/')[1])))
        }
        return JSON.stringify(args.includes('--slurp') ? [[]] : [])
      })
      const sequential = numbers.length * delayMs
      const started = Date.now()
      const round = pollRound(h)
      let done = false
      void round.then(() => { done = true }, () => { done = true })
      while (!done && Date.now() - started < sequential) await vi.advanceTimersByTimeAsync(delayMs)
      await round
      const elapsed = Date.now() - started
      expect(peak).toBe(POLL_CONCURRENCY)
      // Twelve 50 ms reads at concurrency four finish in three waves (150 ms), against 600 ms one after another.
      expect(elapsed).toBe(3 * delayMs)
      expect(elapsed / sequential).toBeLessThan(0.5)
      expect(h.receive.mock.calls.map(([trigger]) => Number(trigger.meta.number)).sort((a, b) => a - b)).toEqual(numbers)
      expect(Date.parse(h.store.get<string>('github-since')!)).toBeGreaterThan(Date.parse('2026-09-08T00:00:00.000Z'))
      h.store.close()
    } finally { vi.useRealTimers() }
  })
  it('records each failed notification independently and advances only the cursors of completed reads', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    const numbers = [12, 13, 14, 15]
    for (const number of numbers) {
      h.store.threads.save({ key: `github:acme/widgets#${number}`, ref: { source: 'github', id: `acme/widgets#${number}` },
        createdAt: '', subscriptions: [], correlated: [], pending: [], meta: {} })
    }
    const failed = new Set([12, 14])
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
      const path = args[1]!.replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
      if (path === 'notifications')
        return `HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${JSON.stringify(numbers.map(number => notification(number)))}`
      if (/^issues\/\d+$/.test(path)) {
        const number = Number(path.split('/')[1])
        if (failed.has(number!)) throw refused(502, `Bad Gateway ${number}`)
        return JSON.stringify(issue(number!))
      }
      return JSON.stringify(args.includes('--slurp') ? [[]] : [])
    })
    const error = await rejected(pollRound(h))
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toMatch(/^2 GitHub reads failed:/)
    expect(error.message).toContain('#acme/widgets#12')
    expect(error.message).toContain('#acme/widgets#14')
    expect(error.message).not.toContain('#acme/widgets#13')
    expect(h.receive.mock.calls.map(([trigger]) => Number(trigger.meta.number)).sort((a, b) => a - b)).toEqual([13, 15])
    expect(h.store.get('github-retry')).toEqual({
      'acme/widgets#12': expect.objectContaining({ pr: false, attempts: 1 }),
      'acme/widgets#14': expect.objectContaining({ pr: false, attempts: 1 }),
    })
    for (const number of [13, 15]) {
      expect(Date.parse(h.store.get<string>(`github-cursor:acme/widgets#${number}`)!)).toBeGreaterThan(Date.parse('2026-09-08T00:00:00.000Z'))
      expect(h.store.threads.get(`github:acme/widgets#${number}`)!.meta).not.toHaveProperty('pollError')
    }
    for (const number of [12, 14]) {
      expect(h.store.get(`github-cursor:acme/widgets#${number}`)).toBeUndefined()
      expect(h.store.threads.get(`github:acme/widgets#${number}`)!.meta.pollError).toContain('Bad Gateway')
    }
    expect(Date.parse(h.store.get<string>('github-since')!)).toBeGreaterThan(Date.parse('2026-09-08T00:00:00.000Z'))
    h.store.close()
  })
  it('advances each subscribed thread cursor only after its reads finish, and isolates a failing thread', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    const old = '2026-09-02T00:00:00.000Z'
    for (const number of [21, 22, 23]) {
      h.store.threads.save({ key: `github:acme/widgets#${number}`, ref: { source: 'github', id: `acme/widgets#${number}` },
        createdAt: '2026-09-01T00:00:00.000Z', lastAt: new Date().toISOString(), subscriptions: ['t'], correlated: [], pending: [],
        meta: { number, isPr: false, title: `Issue ${number}` } })
      h.store.set(`github-cursor:acme/widgets#${number}`, old)
    }
    const gate = deferred<void>()
    let gateStarted = false
    const comment = (id: number, body: string) => ({ id, body, user: { login: 'bob', type: 'User' },
      created_at: '2026-09-03T00:00:00Z', updated_at: '2026-09-03T00:00:00Z' })
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
      const path = args[1]!.replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
      if (path === 'notifications') return 'HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n[]'
      if (path === 'issues/21/comments') return JSON.stringify([[comment(1, 'one')]])
      if (path === 'issues/22/comments') throw refused(502, 'Bad Gateway')
      if (path === 'issues/23/comments') {
        gateStarted = true
        await gate.promise
        return JSON.stringify([[comment(2, 'three')]])
      }
      return JSON.stringify(args.includes('--slurp') ? [[]] : [])
    })
    const failure = rejected(pollRound(h))
    await vi.waitFor(() => {
      expect(gateStarted).toBe(true)
      expect(Date.parse(h.store.get<string>('github-cursor:acme/widgets#21')!)).toBeGreaterThan(Date.parse(old))
      expect(h.store.threads.get('github:acme/widgets#22')!.meta.pollError).toContain('Bad Gateway')
    })
    // Thread 23's read is still in flight: neither its Trigger nor its cursor is recorded yet.
    expect(h.store.get('github-cursor:acme/widgets#23')).toBe(old)
    expect(h.receive.mock.calls.map(([trigger]) => trigger.meta.number)).toEqual([21])
    gate.resolve()
    const error = await failure
    expect(error.message).toMatch(/^1 GitHub reads failed:/)
    expect(error.message).toContain('github:acme/widgets#22')
    expect(h.receive.mock.calls.map(([trigger]) => Number(trigger.meta.number)).sort((a, b) => a - b)).toEqual([21, 23])
    expect(Date.parse(h.store.get<string>('github-cursor:acme/widgets#23')!)).toBeGreaterThan(Date.parse(old))
    expect(h.store.threads.get('github:acme/widgets#23')!.meta).not.toHaveProperty('pollError')
    expect(h.store.get('github-cursor:acme/widgets#22')).toBe(old)
    expect(h.store.threads.get('github:acme/widgets#22')!.meta.pollError).toContain('Bad Gateway')
    h.store.close()
  })
  it('records a failed ticket pull without stopping the other pull requests', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    for (const number of [31, 32]) {
      h.store.threads.save({ key: `github:acme/widgets#${number}`, ref: { source: 'github', id: `acme/widgets#${number}` },
        createdAt: '', subscriptions: [], correlated: [], pending: [], meta: {} })
    }
    h.store.tickets.save({ ...openTicket('t31'), ...pulled(31) })
    h.store.tickets.save({ ...openTicket('t32'), ...pulled(32) })
    const reads = github(h, { notifications: [], 'pulls/31': refused(502, 'Bad Gateway'), 'pulls/32': openPull(32) })
    await expect(pollRound(h)).rejects.toThrow(/#acme\/widgets#31: .*502/)
    expect(bare(reads)).toContain('pulls/32')
    expect(bare(reads)).toContain('commits/abc/check-runs')
    expect(h.store.threads.get('github:acme/widgets#31')!.meta.pollError).toContain('502')
    expect(h.store.get('github-ci:acme/widgets#32')).toBeDefined()
    expect(h.store.threads.get('github:acme/widgets#32')!.meta).not.toHaveProperty('pollError')
    h.store.close()
  })
  it('stops starting queued notification reads once aborted and records no cursors or failures for in-flight reads', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    const numbers = [12, 13, 14, 15, 16, 17]
    for (const number of numbers) {
      h.store.threads.save({ key: `github:acme/widgets#${number}`, ref: { source: 'github', id: `acme/widgets#${number}` },
        createdAt: '', subscriptions: [], correlated: [], pending: [], meta: {} })
    }
    const gate = deferred<void>()
    let started = 0, comments = 0
    vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
      const path = args[1]!.replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
      if (path === 'notifications')
        return `HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n${JSON.stringify(numbers.map(number => notification(number)))}`
      if (/^issues\/\d+$/.test(path)) {
        started += 1
        await gate.promise
        return JSON.stringify(issue(Number(path.split('/')[1])))
      }
      if (/\/comments$/.test(path)) comments += 1
      return JSON.stringify(args.includes('--slurp') ? [[]] : [])
    })
    const controller = new AbortController()
    const round = pollRound(h, controller.signal)
    await vi.waitFor(() => expect(started).toBe(POLL_CONCURRENCY))
    controller.abort()
    gate.resolve()
    await expect(round).resolves.toBe(60)
    expect(started).toBe(POLL_CONCURRENCY)
    expect(comments).toBe(0)
    expect(h.store.get('github-since')).toBe('2026-09-08T00:00:00.000Z')
    expect(h.store.get('github-retry')).toBeUndefined()
    for (const number of numbers) {
      expect(h.store.get(`github-cursor:acme/widgets#${number}`)).toBeUndefined()
      expect(h.store.threads.get(`github:acme/widgets#${number}`)!.meta).not.toHaveProperty('pollError')
    }
    h.store.close()
  })
  it('keeps a thread cursor and records no failure when the round stops during its read', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    const old = '2026-09-02T00:00:00.000Z'
    h.store.threads.save({ key: 'github:acme/widgets#26', ref: { source: 'github', id: 'acme/widgets#26' },
      createdAt: '2026-09-01T00:00:00.000Z', lastAt: new Date().toISOString(), subscriptions: ['t'], correlated: [], pending: [],
      meta: { number: 26, isPr: false, title: 'Issue 26' } })
    h.store.set('github-cursor:acme/widgets#26', old)
    const gate = deferred<void>()
    let started = false
    vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
      const path = args[1]!.replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
      if (path === 'notifications') return 'HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n[]'
      if (path === 'issues/26/comments') {
        started = true
        await gate.promise
        return JSON.stringify([[{ id: 1, body: 'more', user: { login: 'bob', type: 'User' },
          created_at: '2026-09-03T00:00:00Z', updated_at: '2026-09-03T00:00:00Z' }]])
      }
      return JSON.stringify(args.includes('--slurp') ? [[]] : [])
    })
    const controller = new AbortController()
    const round = pollRound(h, controller.signal)
    await vi.waitFor(() => expect(started).toBe(true))
    controller.abort()
    gate.resolve()
    await expect(round).resolves.toBe(60)
    expect(h.store.get('github-cursor:acme/widgets#26')).toBe(old)
    expect(h.store.threads.get('github:acme/widgets#26')!.meta).not.toHaveProperty('pollError')
    h.store.close()
  })
  it('does not observe a fetched PR after the round stopped during its read', async () => {
    const h = host()
    h.store.set('github-since', '2026-09-08T00:00:00.000Z')
    h.store.tickets.save({ ...openTicket('t41'), ...pulled(41) })
    const facts = { autoMerge: { label: { zh: '自动合并', en: 'Auto-merge' }, value: { zh: '已开启', en: 'on' } } }
    h.store.threads.save({ key: 'github:acme/widgets#41', ref: { source: 'github', id: 'acme/widgets#41' },
      createdAt: '', subscriptions: [], correlated: [], pending: [], meta: { number: 41, isPr: true, title: 'PR 41', facts } })
    const gate = deferred<void>()
    let started = false
    vi.spyOn(Commands.prototype, 'run').mockImplementation(async (_program, args) => {
      const path = args[1]!.replace(/^repos\/acme\/widgets\//, '').split('?')[0]!
      if (path === 'notifications') return 'HTTP/2.0 200 OK\r\nX-Poll-Interval: 60\r\n\r\n[]'
      if (path === 'pulls/41') {
        started = true
        await gate.promise
        return JSON.stringify({ ...openPull(41), state: 'closed', merged: true, merged_at: '2026-09-09T00:00:00Z' })
      }
      return JSON.stringify(args.includes('--slurp') ? [[]] : [])
    })
    const controller = new AbortController()
    const round = pollRound(h, controller.signal)
    await vi.waitFor(() => expect(started).toBe(true))
    controller.abort()
    gate.resolve()
    await expect(round).resolves.toBe(60)
    // observePull() must not end the ticket or clear the PR thread's auto-merge fact after the stop.
    expect(h.store.tickets.get('t41')!.ended).toBeUndefined()
    expect(h.store.threads.get('github:acme/widgets#41')!.meta.facts).toEqual(facts)
    h.store.close()
  })
})

describe('source context', () => {
  it('gives each kind the setup problem whose place it is', () => {
    const feishu: SetupProblem = { place: 'feishu', code: 'feishuNoBot', values: {}, detail: 'No bot' }
    const github: SetupProblem = { place: 'github', code: 'agentCliUnset', values: {}, detail: 'No CLI' }
    const h = host({ feishuProblem: feishu, setupProblem: github })
    expect(h.context(feishuKind).problem).toBe(feishu)
    expect(h.context(githubKind).problem).toBe(github)
    expect(sourceContextOf(h, { kind: 'probe', health: [] }).problem).toBeUndefined()
    h.store.close()
  })
  it('lets a kind report only its own health entries', () => {
    const h = host()
    const github = h.context(githubKind)
    github.report('github', { state: 'ready', detail: 'ok' })
    expect(h.health.github).toEqual({ state: 'ready', detail: 'ok' })
    expect(() => github.report('feishu', { state: 'error', detail: 'x' })).toThrow('no health entry feishu')
    h.store.close()
  })
  it('patches a Thread\'s meta as it is now, so a change another writer made meanwhile stays', () => {
    const h = host()
    h.store.threads.save({ key: 'github:acme/widgets#7', ref: { source: 'github', id: 'acme/widgets#7' }, createdAt: '', subscriptions: [], correlated: [],
      pending: [], meta: { title: 'old', pollError: 'boom' } })
    const snapshot = h.store.threads.get('github:acme/widgets#7')!
    h.store.threads.save({ ...snapshot, subscriptions: ['t'], meta: { ...snapshot.meta, label: '#7 old' } })
    h.threads.patch('github:acme/widgets#7', { title: 'new', pollError: undefined })
    expect(h.store.threads.get('github:acme/widgets#7')).toMatchObject({ subscriptions: ['t'], meta: { title: 'new', label: '#7 old' } })
    expect(h.store.threads.get('github:acme/widgets#7')!.meta).not.toHaveProperty('pollError')
    // A Thread that does not exist is not created.
    h.threads.patch('github:acme/widgets#8', { title: 'x' })
    expect(h.store.threads.get('github:acme/widgets#8')).toBeUndefined()
    h.store.close()
  })
  it('reads the configuration of an instance that is on, removes a record set to undefined, and merges ticket meta', () => {
    const h = host()
    expect(h.config('feishu')).toMatchObject({ directMessages: true })
    h.store.saveSettings({ ...h.store.settings(), sources: { ...h.store.settings().sources, feishu: { enabled: false, config: {} } } })
    expect(h.config('feishu')).toBeUndefined()
    h.state.set('github-retry', { 'acme/widgets#1': {} })
    h.state.set('github-retry', undefined)
    expect(h.store.keys('github-retry')).toEqual([])
    h.store.tickets.save({ ...openTicket('t1'), execution: execution('one') })
    h.tickets.bindThread('t1', { source: 'github', id: 'acme/widgets#4' }, true)
    // The ticket follows the Thread; its other fields stay as they were.
    expect(h.store.tickets.get('t1')).toMatchObject({ follows: [{ thread: 'github:acme/widgets#4', own: true }], execution: execution('one'),
      origin: { triggerId: 'source-t1' } })
    h.store.close()
  })
})
it('reports GitHub as failing only after the configured number of consecutive failed polls', () => {
  const eof = new Error('Get "https://api.github.com/x": EOF')
  expect(pollFailure(1, 3, eof)).toBeUndefined()
  expect(pollFailure(2, 3, eof)).toBeUndefined()
  expect(pollFailure(3, 3, eof)).toEqual({ state: 'error', detail: '3 consecutive failed polls; last: Error: Get "https://api.github.com/x": EOF', code: 'pollFailures', values: { count: '3', error: 'Error: Get "https://api.github.com/x": EOF' } })
  expect(githubKind.schema.parse({})).toEqual({ repository: '', cli: '', secretRef: '', pollSeconds: 60, failuresBeforeError: 3, observeIssues: false,
    observePulls: false, observeComments: false, observeCi: false, organization: '', labels: [{ label: 'ready-for-agent' }, { label: 'agent-ready' }],
    repositories: [], excludedRepositories: [],
    // The webhook ingress is off by default and names its secret as a reference, never as a value (docs/018).
    webhooks: { enabled: false, port: 8137, path: '/github/webhook', secretRef: 'GITHUB_WEBHOOK_SECRET', secretPreviousRef: '',
      secretPreviousUntil: '' } })
})
it('reports a rate-limit poll failure loudly on the first hit, not after the threshold', () => {
  const limited = commandError({ stderr: 'gh: API rate limit exceeded for user ID 199481349 (HTTP 403)', code: 1 })
  expect(pollFailure(1, 3, limited)).toEqual({ state: 'error', detail: `GitHub rate limit exceeded: ${String(limited)}`, code: 'rateLimit',
    values: { error: String(limited) } })
})
describe('feishu event consumer', () => {
  let dir: string
  let controller: AbortController
  let running: Promise<unknown> | undefined
  // The fake CLI is a real process, which starts slower while the whole suite runs.
  const until = { timeout: 10_000 }
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'feishu-consumer-')); controller = new AbortController() })
  afterEach(async () => {
    controller.abort()
    await running
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  })
  /**
   * A bot CLI whose `event consume` behaves as `mode` says: `never` gets ready, `warn` warns once ready, `ready` stays up,
   * and `flaky` exits after its first ready. It records each run and the PID of the latest.
   */
  // The `events` and `late` modes hold `ready` before printing, so the consumer's health shows the ready report first and
  // a malformed line's error report last: stdout and stderr are separate pipes, and their delivery order is not guaranteed.
  function cli(mode: 'never' | 'warn' | 'ready' | 'flaky' | 'events' | 'late'): string {
    const path = join(dir, 'lark-bot')
    writeFileSync(path, `#!/bin/sh
  [ "$1" = event ] || { echo '{"ok":true,"data":{}}'; exit 0; }
  n=$(cat '${dir}/runs' 2>/dev/null || echo 0); n=$((n + 1)); echo $n > '${dir}/runs'; echo $$ > '${dir}/pid'
  case ${mode} in
    never) exec sleep 60 ;;
    warn) echo '[event] ready' >&2; echo 'WARN the connection was reset' >&2; exec sleep 60 ;;
    ready) echo '[event] ready' >&2; exec sleep 60 ;;
    flaky) echo '[event] ready' >&2; [ "$n" -gt 1 ] && exec sleep 60; exit 1 ;;
    events) echo '[event] ready' >&2; sleep 1; cat '${dir}/events'; touch '${dir}/printed'; exec sleep 60 ;;
    late) echo '[event] ready' >&2; sleep 1; cat '${dir}/events'; touch '${dir}/printed'; exec sleep 60 ;;
  esac
  `, { mode: 0o755 })
    return path
  }
  const runs = () => existsSync(join(dir, 'runs')) ? Number(readFileSync(join(dir, 'runs'), 'utf8')) : 0
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  /** The Feishu Source's context, on a fresh Store whose Feishu Source is on, with `cli` as the bot CLI. */
  function consumerSource(path: string, config: Record<string, unknown> = { chats: [] }) {
    const store = new Store(join(dir, 'db.sqlite'))
    store.saveSettings(SettingsSchema.parse({ sources: { feishu: { enabled: true, config } } }))
    const board = new HealthBoard()
    const sources = new SourceRegistry(() => store.settings(), board)
    sources.register(feishuKind)
    const assessor: Assessor = { request: vi.fn(async () => {}) }
    const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
    const outbox = { send: () => {}, status: () => undefined, dropped: () => undefined, withdraw: () => {} }
    const policy = () => settingsPolicy(store.settings(), sources)
    const engine = new Engine({ repo: store, scope: sources, policy, assessor, executor, outbox })
    const deployment = testDeployment({ feishu: { ...testDeployment().feishu!, cli: path } })
    const health = board.all
    const commands = new Commands(() => deployment, {}, controller.signal)
    const deps: SourceContextDeps = { store, engine, outbox: { send: () => {} }, commands, sources, deployment, ready: Promise.resolve(), configured: () => true,
      receive: (trigger: Trigger) => engine.receive(trigger) }
    const turnOff = () => store.saveSettings(SettingsSchema.parse({ sources: { feishu: { enabled: false, config: { chats: [] } } } }))
    return { ctx: sourceContextOf(deps, { kind: feishuKind.kind, health: sources.entryNames(feishuKind) }), health, store, turnOff }
  }

  /** A message event line as `event consume` prints it; a group message mentions the bot. */
  const event = (id: string, chat: string, type: 'group' | 'p2p') => JSON.stringify({ message_id: id, chat_id: chat, chat_type: type,
    sender_id: 'ou_alice', sender_type: 'user', content: 'fix it', create_time: String(Date.now()),
    ...type === 'group' ? { mentions: [{ id: 'ou_bot', name: 'Bot' }] } : {} })
  it('takes in the event lines it reads, records each chat as direct or not, and reports a malformed line without stopping', async () => {
    writeFileSync(join(dir, 'events'), [event('om_1', 'oc_group', 'group'), event('om_2', 'oc_dm', 'p2p'), 'not json',
      event('om_3', 'oc_group', 'group')].join('\n') + '\n')
    const { ctx, health, store } = consumerSource(cli('events'))
    running = runFeishu(ctx, controller.signal)
    await vi.waitFor(() => expect(store.triggers.get(feishuTriggerId('om_3'))).toBeDefined(), until)
    expect(['om_1', 'om_2'].map(id => store.triggers.get(feishuTriggerId(id))?.meta.direct)).toEqual([false, true])
    expect(store.get(KV.feishu.chats)).toEqual({ oc_group: false, oc_dm: true })
    expect(health.feishu).toMatchObject({ state: 'error', detail: expect.stringContaining('JSON') })
    controller.abort(); await running; store.close()
  }, 20_000)
  it('drops the events it reads once the Source is off', async () => {
    writeFileSync(join(dir, 'events'), event('om_9', 'oc_group', 'group') + '\n')
    const { ctx, health, store, turnOff } = consumerSource(cli('late'))
    running = runFeishu(ctx, controller.signal)
    await vi.waitFor(() => expect(health.feishu).toMatchObject({ state: 'ready' }), until)
    turnOff()
    // The CLI prints the event a second after it is ready, before the consumer stops for the Source being off.
    await vi.waitFor(() => expect(existsSync(join(dir, 'printed'))).toBe(true), until)
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(store.triggers.get(feishuTriggerId('om_9'))).toBeUndefined()
    controller.abort(); await running; store.close()
  }, 20_000)
  it('keeps a chat\'s history cursor when its read fails, and recovers known direct chats only while direct messages are on', async () => {
    const hour = new Date(Date.now() - 3_600_000).toISOString()
    const recovered = async (directMessages: boolean) => {
      const chat = (chatId: string) => ({ chatId, listen: 'mentions' })
      const { ctx, health, store } = consumerSource(cli('ready'), { chats: [chat('oc_a'), chat('oc_b')], directMessages })
      store.set(KV.feishu.chats, { oc_dm: true, oc_a: false })
      for (const chat of ['oc_a', 'oc_b', 'oc_dm']) store.set(KV.feishu.history(chat), hour)
      const chats: string[] = []
      const lark = vi.spyOn(Commands.prototype, 'lark').mockImplementation(async args => {
        const params = args[2] === '/open-apis/im/v1/messages' ? JSON.parse(args.at(-1)!) as { container_id: string } : undefined
        if (params) chats.push(params.container_id)
        if (params?.container_id === 'oc_a') throw new Error('rate limited')
        return { has_more: false, items: [] }
      })
      const stop = new AbortController()
      const loops = runFeishu(ctx, AbortSignal.any([stop.signal, controller.signal]))
      await vi.waitFor(() => expect(['ready', 'error']).toContain(health.history?.state), until)
      stop.abort(); await loops; lark.mockRestore()
      const cursors = Object.fromEntries(['oc_a', 'oc_b', 'oc_dm'].map(chat => [chat, store.get(KV.feishu.history(chat))]))
      const result = { chats, cursors, history: health.history }
      store.close(); rmSync(join(dir, 'db.sqlite'), { force: true }); rmSync(join(dir, 'db.sqlite-wal'), { force: true })
      rmSync(join(dir, 'db.sqlite-shm'), { force: true })
      return result
    }
    const on = await recovered(true)
    expect(on.chats).toEqual(['oc_a', 'oc_b', 'oc_dm'])
    expect(on.history).toMatchObject({ state: 'error', detail: expect.stringContaining('oc_a: Error: rate limited') })
    expect(on.cursors.oc_a).toBe(hour)
    expect(Date.parse(on.cursors.oc_b!)).toBeGreaterThan(Date.parse(hour))
    expect(Date.parse(on.cursors.oc_dm!)).toBeGreaterThan(Date.parse(hour))
    const off = await recovered(false)
    expect(off.chats).toEqual(['oc_a', 'oc_b'])
    expect(off.cursors.oc_dm).toBe(hour)
  }, 20_000)
  it('reports an error when the consumer is not ready within 45 seconds', async () => {
    vi.useFakeTimers()
    const { ctx, health, store } = consumerSource(cli('never'))
    running = runFeishu(ctx, controller.signal)
    await vi.waitFor(() => expect(runs()).toBe(1), until)
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    await vi.advanceTimersByTimeAsync(45_000)
    await vi.waitFor(() => expect(health.feishu).toMatchObject({ state: 'error',
      detail: expect.stringContaining('did not become ready within 45 seconds') }), until)
    expect(alive(pid)).toBe(false)
    controller.abort(); await running; store.close()
  }, 20_000)
  it('reports a warning the consumer prints as an error', async () => {
    const { ctx, health, store } = consumerSource(cli('warn'))
    running = runFeishu(ctx, controller.signal)
    await vi.waitFor(() => expect(health.feishu).toMatchObject({ state: 'error', detail: 'WARN the connection was reset' }), until)
    controller.abort(); await running; store.close()
  }, 20_000)
  it('stops the consumer within five seconds once the Source is off', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const { ctx, health, store, turnOff } = consumerSource(cli('ready'))
    running = runFeishu(ctx, controller.signal)
    await vi.waitFor(() => expect(health.feishu).toMatchObject({ state: 'ready', detail: 'Listening for bot events' }), until)
    const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
    turnOff()
    await vi.advanceTimersByTimeAsync(5000)
    await vi.waitFor(() => expect(health.feishu).toMatchObject({ state: 'paused', code: 'sourceOff' }), until)
    expect(alive(pid)).toBe(false)
    controller.abort(); await running; store.close()
  }, 20_000)
  it('starts the consumer again after it exits, and is ready once the next run listens', async () => {
    const { ctx, health, store } = consumerSource(cli('flaky'))
    running = runFeishu(ctx, controller.signal)
    const exited = { state: 'error', detail: expect.stringContaining('exited (1, ready=true)') }
    await vi.waitFor(() => expect(health.feishu).toMatchObject(exited), until)
    // The first restart waits a second.
    await vi.waitFor(() => expect(runs()).toBe(2), until)
    await vi.waitFor(() => expect(health.feishu).toMatchObject({ state: 'ready' }), until)
    controller.abort(); await running; store.close()
  }, 20_000)
})

describe('observing the GitHub repository', () => {
  /** Hour `hour` of the day before yesterday, well within the polling horizon. */
  const at = (hour: number) => new Date(Math.floor(Date.now() / 86_400_000 - 2) * 86_400_000 + hour * 3_600_000).toISOString()
  const issue = (number: number, fields: Partial<GithubIssue> = {}): GithubIssue => ({ id: 1000 + number, number, title: `Issue ${number}`,
    body: 'details', state: 'open', created_at: at(0), updated_at: at(0),
    html_url: `https://github.com/acme/widgets/issues/${number}`, user: { login: 'carol', type: 'User' }, ...fields })
  const observe = (h: ReturnType<typeof host>, config: Record<string, unknown>) =>
    h.store.saveSettings({ ...h.store.settings(), sources: { ...h.store.settings().sources, github: { enabled: true, config } } })
  /** GitHub as the repository's lists and its default branch answer; a request with the ETag of an unchanged list answers 304. */
  function repository(h: ReturnType<typeof host>, answers: { issues?: unknown[]; comments?: unknown[]; reviewComments?: unknown[];
    branch?: { sha: string; checks: unknown[] } }) {
    const calls: string[][] = []
    const tag = (value: unknown) => `"ci-${JSON.stringify(value).replace(/"/g, "'")}"`
    vi.spyOn(h.commands, 'run').mockImplementation(async (_program, args) => {
      calls.push(args)
      const bare = args[1]!.replace(/^repos\/acme\/widgets\/?/, '').split('?')[0]!
      const ifNone = args.find(flag => flag.startsWith('If-None-Match:'))
      const reply = (value: unknown, etag = '"same"') => {
        if (ifNone === `If-None-Match: ${etag}`) throw commandError({ stderr: 'gh: HTTP 304', code: 1 })
        return `HTTP/2.0 200 OK\r\nETag: ${etag}\r\n\r\n${JSON.stringify(value)}`
      }
      if (bare === 'notifications') return 'HTTP/2.0 200 OK\r\n\r\n[]'
      if (bare === 'issues') return reply(answers.issues ?? [])
      if (bare === 'issues/comments') return reply(answers.comments ?? [])
      if (bare === 'pulls/comments') return reply(answers.reviewComments ?? [])
      if (bare === '') return JSON.stringify({ default_branch: 'main' })
      if (bare === 'commits/main') return JSON.stringify({ sha: answers.branch!.sha })
      if (bare.endsWith('/check-runs')) {
        const value = [{ check_runs: answers.branch!.checks }]
        return reply(value, tag(value))
      }
      if (bare.endsWith('/statuses')) return reply([], tag([]))
      return JSON.stringify(args.includes('--slurp') ? [[]] : [])
    })
    return calls
  }
  it('takes in the new Issues and PRs from when it started observing them, and asks again with the ETag while nothing is newer',
    async () => {
    const h = host()
    observe(h, { observeIssues: true, observePulls: true, labels: [] })
    h.store.set('github-since', at(-24))
    h.store.set('github-stream:issues', { since: at(0), started: { issues: at(0), pulls: at(0) } })
    const calls = repository(h, { issues: [issue(3, { created_at: at(-24), updated_at: at(1) }),
      issue(4, { created_at: at(2), updated_at: at(2) }),
      { ...issue(5, { created_at: at(3), updated_at: at(3) }), pull_request: { url: 'x' } },
      issue(6, { created_at: at(4), updated_at: at(4), user: { login: 'agent-bot', type: 'User' } })] })
    await pollRound(h)
    // #3 was opened before the Source observed Issues, and #6 is the agent's own.
    expect(h.receive.mock.calls.map(([trigger]) => [trigger.meta.number, trigger.meta.kind, trigger.id]))
      .toEqual([[4, 'issue', issueTrigger(issue(4), 'agent-bot', 'acme/widgets').id], [5, 'pull', issueTrigger(issue(5), 'agent-bot', 'acme/widgets').id]])
    const started = { issues: at(0), pulls: at(0) }
    expect(h.store.get('github-stream:issues')).toEqual({ since: cursorAt(at(4)), started })
    const list = () => calls.filter(args => args[1]!.startsWith('repos/acme/widgets/issues?'))
    expect(list()[0]![1]).toContain(`since=${encodeURIComponent(at(0))}`)
    // The next round repeats the request at the newest Issue, whose ETag the round after sends, which GitHub answers 304 for.
    await pollRound(h)
    expect(h.store.get('github-stream:issues')).toEqual({ since: cursorAt(at(4)), started, etag: '"same"' })
    h.receive.mockClear()
    await pollRound(h)
    expect(list().at(-1)).toEqual(expect.arrayContaining(['-H', 'If-None-Match: "same"']))
    // Switched off, the stream forgets where it was, so it starts afresh once switched on again.
    observe(h, {})
    await pollRound(h)
    expect(h.store.get('github-stream:issues')).toBeUndefined()
    h.store.close()
  })
  it('takes in the repository\'s conversation and review comments, on the Issue or PR each is on', async () => {
    const h = host()
    observe(h, { observeComments: true })
    h.store.set('github-since', at(-24))
    for (const stream of ['comments', 'review-comments']) {
      h.store.set(`github-stream:${stream}`, { since: at(0), started: { comments: at(0) } })
    }
    const comment = (id: number, fields: Record<string, unknown>) => ({ id, body: `comment ${id}`, user: { login: 'carol', type: 'User' },
      created_at: at(1), updated_at: at(1), ...fields })
    repository(h, {
      comments: [comment(1, { issue_url: 'https://api.github.com/repos/acme/widgets/issues/7',
        html_url: 'https://github.com/acme/widgets/issues/7#issuecomment-1' }),
        comment(2, { issue_url: 'https://api.github.com/repos/acme/widgets/issues/9',
          html_url: 'https://github.com/acme/widgets/pull/9#issuecomment-2',
          user: { login: 'dependabot[bot]', type: 'Bot' } })],
      reviewComments: [comment(3, { pull_request_url: 'https://api.github.com/repos/acme/widgets/pulls/9', path: 'src/a.ts', line: 4,
        html_url: 'https://github.com/acme/widgets/pull/9#discussion_r3' })] })
    await pollRound(h)
    expect(h.receive.mock.calls.map(([trigger]) => [trigger.meta.number, trigger.meta.isPr, trigger.meta.kind, trigger.human]))
      .toEqual([[7, false, 'conversation', true], [9, true, 'conversation', false], [9, true, 'inline', true]])
    h.store.close()
  })
  it('admits an observed Issue only with an admitting label, unless it mentions the agent', async () => {
    const h = host()
    h.store.saveSettings({ ...h.store.settings(), sources: { ...h.store.settings().sources,
      github: { enabled: true, config: { observeIssues: true, labels: [{ label: 'ready-for-agent' }, { label: 'agent-ready' }] } } } })
    h.store.set('github-since', at(-24))
    h.store.set('github-stream:issues', { since: at(0), started: { issues: at(0) } })
    const issues = [
      issue(4, { labels: [{ name: 'ready-for-agent' }] }),
      issue(5, { labels: [{ name: 'other' }] }),
      issue(6), // no labels
      issue(7, { body: '@agent-bot please take this', labels: [{ name: 'other' }] }),
    ]
    repository(h, { issues })
    await pollRound(h)
    // Only the labeled Issue and the mentioning Issue are ingested; the unlabeled ones are not.
    expect(h.receive.mock.calls.map(([trigger]) => trigger.meta.number)).toEqual([4, 7])
    h.store.close()
  })
  it('ingests every observed Issue when the label filter is empty', async () => {
    const h = host()
    h.store.saveSettings({ ...h.store.settings(), sources: { ...h.store.settings().sources,
      github: { enabled: true, config: { observeIssues: true, labels: [] } } } })
    h.store.set('github-since', at(-24))
    h.store.set('github-stream:issues', { since: at(0), started: { issues: at(0) } })
    repository(h, { issues: [issue(4), issue(5, { labels: [{ name: 'other' }] })] })
    await pollRound(h)
    expect(h.receive.mock.calls.map(([trigger]) => trigger.meta.number)).toEqual([4, 5])
    h.store.close()
  })
  it('fails the round for a stream whose read fails, keeps its cursor, and still reads the other streams', async () => {
    const h = host()
    observe(h, { observeIssues: true, observeComments: true })
    h.store.set('github-since', at(-24))
    const kind = (stream: string) => stream === 'issues' ? 'issues' : 'comments'
    for (const stream of ['issues', 'comments', 'review-comments']) {
      h.store.set(`github-stream:${stream}`, { since: at(0), started: { [kind(stream)]: at(0) } })
    }
    const comment = { id: 1, body: 'looks off', user: { login: 'carol', type: 'User' }, created_at: at(1), updated_at: at(1),
      issue_url: 'https://api.github.com/repos/acme/widgets/issues/7', html_url: 'https://github.com/acme/widgets/issues/7#issuecomment-1' }
    repository(h, { comments: [comment] })
    const run = h.commands.run as unknown as { getMockImplementation(): (program: string, args: string[]) => Promise<string> }
    const answer = run.getMockImplementation()
    vi.mocked(h.commands.run).mockImplementation(async (program, args) => {
      if (args[1]!.startsWith('repos/acme/widgets/issues?')) throw refused(502, 'Bad Gateway')
      return answer(program, args)
    })
    await expect(pollRound(h)).rejects.toThrow(/issues: .*502/)
    expect(h.store.get('github-stream:issues')).toEqual({ since: at(0), started: { issues: at(0) } })
    expect(h.receive).toHaveBeenCalledWith(expect.objectContaining({ text: 'looks off' }))
    expect(h.store.get('github-stream:comments')).toEqual({ since: cursorAt(at(1)), started: { comments: at(0) } })
    h.store.close()
  })
  it('reads a stream whose cursor is older than the polling horizon from the horizon, without the ETag of the older request', async () => {
    const h = host()
    observe(h, { observeIssues: true })
    h.store.set('github-since', at(-24))
    const old = new Date(Date.now() - 20 * 86_400_000).toISOString()
    h.store.set('github-stream:issues', { since: old, started: { issues: old }, etag: '"same"' })
    const calls = repository(h, {})
    await pollRound(h)
    const list = calls.find(args => args[1]!.startsWith('repos/acme/widgets/issues?'))!
    expect(list).not.toContain('-H')
    const since = Date.parse(decodeURIComponent(/since=([^&]+)/.exec(list[1]!)![1]!))
    // The horizon, on the hour.
    expect(Date.now() - POLL_HORIZON_MS - since).toBeGreaterThanOrEqual(0)
    expect(Date.now() - POLL_HORIZON_MS - since).toBeLessThan(3_600_000)
    h.store.close()
  })
  it('starts the default branch\'s CI afresh when the default branch is renamed, without a Trigger', async () => {
    const h = host()
    observe(h, { observeCi: true })
    h.store.set('github-since', at(-24))
    h.store.set('github-branch-ci', { branch: 'master', failures: [], revision: 2 })
    const answers = { branch: { sha: 'ddd4444', checks: [{ name: 'lint', status: 'completed', conclusion: 'failure' }] } }
    repository(h, answers)
    await pollRound(h)
    expect(h.store.get('github-branch-ci')).toMatchObject({ repository: 'acme/widgets', branch: 'main', failures: ['lint'], revision: 2 })
    h.store.close()
  })
  it('takes in new PRs only from when their switch turned on, apart from when new Issues were', async () => {
    const h = host()
    observe(h, { observeIssues: true, observePulls: true, labels: [] })
    h.store.set('github-since', at(-24))
    // The stream took in Issues from hour 0; PRs were switched on only now.
    h.store.set('github-stream:issues', { since: at(0), started: { issues: at(0) } })
    repository(h, { issues: [{ ...issue(5, { created_at: at(2), updated_at: at(2) }), pull_request: { url: 'x' } },
      issue(6, { created_at: at(3), updated_at: at(3) })] })
    await pollRound(h)
    expect(h.receive.mock.calls.map(([trigger]) => [trigger.meta.number, trigger.meta.kind])).toEqual([[6, 'issue']])
    expect(h.store.get<{ started: Record<string, string> }>('github-stream:issues')!.started).toEqual({ issues: at(0), pulls: expect.any(String) })
    // Switched off, a kind forgets its start.
    observe(h, { observePulls: true })
    await pollRound(h)
    expect(Object.keys(h.store.get<{ started: Record<string, string> }>('github-stream:issues')!.started)).toEqual(['pulls'])
    h.store.close()
  })
  it('keeps a stream\'s cursor five seconds before its newest item, and a stale cursor on the hour, so the ETag is sent again', async () => {
    const h = host()
    observe(h, { observeIssues: true })
    h.store.set('github-since', at(-24))
    h.store.set('github-stream:issues', { since: at(0), started: { issues: at(0) } })
    repository(h, { issues: [issue(6, { created_at: at(3), updated_at: at(3) })] })
    await pollRound(h)
    expect(h.store.get<{ since: string }>('github-stream:issues')!.since).toBe(new Date(Date.parse(at(3)) - 5000).toISOString())
    // A cursor behind the horizon reads from the horizon on the hour, the same in the next round, which sends the ETag.
    const old = new Date(Date.now() - 20 * 86_400_000).toISOString()
    h.store.set('github-stream:issues', { since: old, started: { issues: old } })
    const calls = repository(h, {})
    await pollRound(h); await pollRound(h)
    const lists = calls.filter(args => args[1]!.startsWith('repos/acme/widgets/issues?'))
    const since = (args: string[]) => decodeURIComponent(/since=([^&]+)/.exec(args[1]!)![1]!)
    expect(since(lists[0]!)).toBe(since(lists[1]!))
    expect(Date.parse(since(lists[0]!)) % 3_600_000).toBe(0)
    expect(lists[1]).toEqual(expect.arrayContaining(['-H', 'If-None-Match: "same"']))
    h.store.close()
  })
  it('gives each change of the default branch\'s CI its own id, also when one commit fails, passes and fails again', async () => {
    const h = host()
    observe(h, { observeCi: true })
    h.store.set('github-since', at(-24))
    const check = (name: string, conclusion: string) => ({ name, status: 'completed', conclusion })
    const answers = { branch: { sha: 'eee5555', checks: [check('lint', 'success')] } }
    repository(h, answers)
    await pollRound(h)
    for (const conclusion of ['failure', 'success', 'failure']) {
      answers.branch = { sha: 'eee5555', checks: [check('lint', conclusion)] }
      await pollRound(h)
    }
    const ids = h.receive.mock.calls.map(([trigger]) => trigger.id)
    expect(ids).toHaveLength(3)
    expect(new Set(ids).size).toBe(3)
    // Switched off and on again, the CI starts from a new first look, and its ids keep counting.
    observe(h, {})
    await pollRound(h)
    observe(h, { observeCi: true })
    await pollRound(h)
    answers.branch = { sha: 'eee5555', checks: [check('lint', 'success')] }
    await pollRound(h)
    expect(new Set(h.receive.mock.calls.map(([trigger]) => trigger.id)).size).toBe(4)
    h.store.close()
  })
  it('tells of the default branch\'s CI when its failed checks change and once it passes again, after a first look', async () => {
    const h = host()
    observe(h, { observeCi: true })
    h.store.set('github-since', at(-24))
    const check = (name: string, conclusion: string | null) => ({ name, status: conclusion ? 'completed' : 'in_progress', conclusion })
    const answers = { branch: { sha: 'aaa1111', checks: [check('lint', 'success'), check('e2e', 'success')] } }
    repository(h, answers)
    const texts = () => h.receive.mock.calls.map(([trigger]) => trigger.text.split('\n')[0])
    await pollRound(h)
    expect(texts()).toEqual([])
    answers.branch = { sha: 'bbb2222', checks: [check('lint', 'failure'), check('e2e', null)] }
    await pollRound(h)
    answers.branch = { sha: 'bbb2222', checks: [check('lint', 'failure'), check('e2e', 'success')] }
    await pollRound(h)
    // A rerun that still runs is no recovery yet; the recovery is told once every check passes.
    answers.branch = { sha: 'ccc3333', checks: [check('lint', null), check('e2e', null)] }
    await pollRound(h)
    answers.branch = { sha: 'ccc3333', checks: [check('lint', 'success'), check('e2e', 'success')] }
    await pollRound(h)
    expect(texts()).toEqual(['CI failed 1/2 on main at bbb2222: lint; 1 still running', 'CI passed 2/2 on main at ccc3333'])
    expect(h.receive.mock.calls[0]![0]).toMatchObject({ human: false, actor: { id: '' }, threads: [{ source: 'github', id: 'ci:main' }],
      meta: { ci: true, branch: 'main', sha: 'bbb2222' }, url: 'https://github.com/acme/widgets/commit/bbb2222' })
    expect(h.receive.mock.calls[0]![0].text).toContain('Read github/commits/bbb2222/checks for every check.')
    h.store.close()
  })

  it('asks for the default branch CI snapshot conditionally and reuses it on 304', async () => {
    const h = host()
    observe(h, { observeCi: true })
    h.store.set('github-since', at(-24))
    const answers = { branch: { sha: 'abc1234', checks: [{ name: 'lint', status: 'completed', conclusion: 'success' }] } }
    const calls = repository(h, answers)
    await pollRound(h)
    type CachedPage = { etag?: string; path: string; items: unknown[]; next?: string }
    const stored = h.store.get<{ head?: string; checksPages?: CachedPage[]; statusPages?: CachedPage[] }>('github-branch-ci')!
    expect(stored).toMatchObject({ repository: 'acme/widgets', branch: 'main', failures: [], revision: 0, head: 'abc1234' })
    expect(stored.checksPages?.[0]?.items).toEqual([{ name: 'lint', status: 'completed', conclusion: 'success' }])
    const checksTag = stored.checksPages![0]!.etag!
    const statusesTag = stored.statusPages![0]!.etag!
    expect(checksTag).toBeDefined()
    expect(statusesTag).toBeDefined()
    expect(calls.filter(args => args[1]!.includes('/commits/abc1234/')).every(args => !args.includes('-H'))).toBe(true)
    const start = calls.length
    await pollRound(h)
    const second = calls.slice(start).filter(args => args[1]!.includes('/commits/abc1234/'))
    expect(second.find(args => args[1]!.includes('/check-runs'))).toEqual(expect.arrayContaining(['-H', `If-None-Match: ${checksTag}`]))
    expect(second.find(args => args[1]!.includes('/statuses'))).toEqual(expect.arrayContaining(['-H', `If-None-Match: ${statusesTag}`]))
    // A changed check at the same head still reaches the Source through the conditional read.
    answers.branch.checks = [{ name: 'lint', status: 'completed', conclusion: 'failure' }]
    await pollRound(h)
    expect(h.receive.mock.calls.map(([trigger]) => trigger.text.split('\n')[0])).toEqual(['CI failed 1/1 on main at abc1234: lint'])
    h.store.close()
  })
  it('seeds a fresh notification cursor with a bounded catch-up, and clamps a rewind below the migration watermark', async () => {
    // A fresh cursor reaches one hour back: the requests made just before the Source went live are still read. The round
    // advances the stored cursor past itself, so the catch-up is asserted on the request the wire saw.
    const h = host()
    const reads = github(h, { notifications: [] })
    await pollRound(h)
    const notificationsPath = reads.find(path => path.includes('since='))!
    const wire = decodeURIComponent(/since=([^&\r]+)/.exec(notificationsPath)![1]!)
    expect(Date.parse(wire)).toBeLessThanOrEqual(Date.now() - 55 * 60_000)
    expect(Date.parse(wire)).toBeGreaterThan(Date.now() - 65 * 60_000)
    h.store.close()
    // A rewind that wrote a cursor below the migration watermark is clamped to the watermark.
    const rewound = host()
    rewound.store.set(KV.migration.watermark, '2026-09-01T00:00:00.000Z')
    rewound.store.set(KV.github.since, '2026-08-01T00:00:00.000Z')
    const rewoundReads = github(rewound, { notifications: [] })
    await pollRound(rewound)
    const rewoundSince = decodeURIComponent(/since=([^&\r]+)/.exec(rewoundReads.find(path => path.includes('since='))!)![1]!)
    expect(rewoundSince).toBe('2026-09-01T00:00:00.000Z')
    // After the round the cursor advances past itself, never back below the watermark.
    expect(Date.parse(rewound.store.get(KV.github.since)!)).toBeGreaterThanOrEqual(Date.parse('2026-09-01T00:00:00.000Z'))
    rewound.store.close()
    // A garbage cursor with a valid watermark falls back to the catch-up seed, clamped to the watermark: no crossing.
    const garbageCursor = host()
    garbageCursor.store.set(KV.migration.watermark, new Date(Date.now() - 30 * 60_000).toISOString())
    garbageCursor.store.set(KV.github.since, 'also-not-a-date')
    const garbageReads = github(garbageCursor, { notifications: [] })
    await pollRound(garbageCursor)
    const garbageSince = decodeURIComponent(/since=([^&\r]+)/.exec(garbageReads.find(path => path.includes('since='))!)![1]!)
    expect(Date.parse(garbageSince)).toBeGreaterThanOrEqual(Date.now() - 31 * 60_000)
    expect(Date.parse(garbageSince)).toBeLessThanOrEqual(Date.now() - 29 * 60_000)
    garbageCursor.store.close()
    // A missing or malformed watermark is corruption in a migrated database: the round fails loudly, reading nothing.
    for (const watermark of [undefined, 'not-a-date']) {
      const corrupt = host()
      if (watermark === undefined) corrupt.store.delete(KV.migration.watermark)
      else corrupt.store.set(KV.migration.watermark, watermark)
      const corruptPaths: string[] = []
      vi.spyOn(corrupt.commands, 'run').mockImplementation(async (_program, args) => { corruptPaths.push(String(args[1])); return 'HTTP/2.0 200 OK\r\n\r\n[]' })
      await expect(pollRound(corrupt)).rejects.toThrow(/migration watermark is missing or unreadable/)
      expect(corruptPaths).toEqual([])
      corrupt.store.close()
    }
  })
})
