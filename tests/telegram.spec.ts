import { afterEach, describe, expect, it, vi } from 'vitest'
import { credentialRef, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import { Engine, key, type Assessor, type Executor, type OutboundMessage, type Ticket, type Trigger } from '../src/core/index.ts'
import { Store } from '../src/app/store.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Commands } from '../src/infra/commands.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import {
  apply as applyTelegram, createTelegramKind, resolveTelegramBot, sendTelegram, splitTelegramText, telegramBootstrapCommand,
  telegramBootstrapReply, telegramChannel, telegramGone, telegramKind, telegramMentions, telegramParentTriggerId,
  telegramThreadForMessage, telegramTopicThreadId, telegramTrigger, telegramTriggerId, TelegramConfigSchema, type TelegramMessage,
} from '../src/sources/telegram.ts'
import {
  processTelegramUpdates, runTelegram, sweepTelegramThreads, telegramRetry, telegramThreadActive, TelegramMalformedError, THREAD_TTL_MS,
} from '../src/sources/telegram-loops.ts'
import { TelegramError, redactTelegram } from '../src/sources/telegram-api.ts'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tempRoot } from './fixtures/tmp.ts'

const TEST_TOKEN = '123456:TEST-TOKEN'
const BOT = { id: '999', username: 'dsh_bot' }
const stores: Store[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })

const user = (id = 100, extra: Record<string, unknown> = {}) => ({ id, is_bot: false, username: 'alice', first_name: 'Alice', ...extra })
const chat = (id = 1001, type = 'private', extra: Record<string, unknown> = {}) => ({ id, type, ...extra })
const message = (overrides: Record<string, unknown> = {}): TelegramMessage => ({
  message_id: 10, date: 1700000000, chat: chat(), from: user(), text: 'hello', ...overrides,
}) as TelegramMessage

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function makeHost(options: { empty?: boolean; configured?: () => boolean; receive?: SourceContextDeps['receive']; deployment?: ReturnType<typeof testDeployment> } = {}) {
  const store = new Store(join(tempRoot('telegram-'), 'db.sqlite'))
  stores.push(store)
  store.saveSettings(SettingsSchema.parse({
    sources: { telegram: { enabled: true, config: { chats: [{ chatId: '-100123', listen: 'mentions' }], directMessages: true } } },
    policy: { sources: { telegram: { allowed: [{ id: '100', name: 'Alice' }] } } },
    eval: { mode: 'auto' },
  }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  if (!options.empty) sources.register(telegramKind)
  const deployment = options.deployment ?? testDeployment()
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const outbox = { send: (item: OutboundMessage) => { store.receipts.add(item) }, status: () => undefined,
    dropped: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor, outbox })
  const commands = new Commands(() => deployment, {}, new AbortController().signal, undefined,
    async ref => ref === 'TELEGRAM_BOT_TOKEN' ? TEST_TOKEN : undefined)
  const receive = options.receive ?? vi.fn(async (trigger: Trigger) => {
    const result = engine.receive(trigger); engine.evaluateDue(); return result
  })
  const parts: SourceContextDeps = { store, engine, outbox, commands, sources, deployment, ready: Promise.resolve(),
    configured: options.configured ?? (() => true), receive }
  const context = sourceContextOf(parts, { kind: 'telegram', health: ['telegram'] })
  return {
    store, board, sources, engine, commands, receive, parts, context, health: board.all, deployment,
    orchestrator: { sources, context: (kind: { kind: string; health: readonly string[] }) => sourceContextOf(parts, kind) },
  }
}

const openTicket = (id: string, thread?: string): Ticket => ({
  id, title: id, decisionId: `d-${id}`, mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' },
    actor: { source: 'telegram', id: '100' }, scope: '' }, channels: thread ? [{ source: 'telegram', thread, address: { chatId: '1001', messageId: '1' } }] : [],
  assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '', origin: { triggerId: `source-${id}`, triggerIds: [] },
})

describe('telegram source', () => {
  it('translates direct messages, group mentions/replies, captions and forum topics with string ids and stable threads', () => {
    const direct = telegramTrigger(message(), BOT, telegramThreadForMessage(message()))!
    expect(direct).toMatchObject({
      id: key('telegram', '1001', '10'), source: 'telegram', threads: [{ source: 'telegram', id: '1001:10' }],
      actor: { source: 'telegram', id: '100' }, human: true, addressed: 'direct', text: 'hello', at: '2023-11-14T22:13:20.000Z',
      channel: { source: 'telegram', thread: 'telegram:1001:10', address: { chatId: '1001', messageId: '10', direct: 'true' } },
      meta: { chatId: '1001', messageId: '10', threadId: '1001:10', direct: true, mentioned: false },
    })
    const group = { ...chat(-100123, 'supergroup'), title: 'Team' }
    const mentionMessage = message({ chat: group, text: '@dsh_bot fix', entities: [{ type: 'mention', offset: 0, length: 8 }] })
    expect(telegramMentions(mentionMessage, BOT)).toBe(true)
    expect(telegramTrigger(mentionMessage, BOT, telegramThreadForMessage(mentionMessage))).toMatchObject({ addressed: 'mention',
      meta: { chatId: '-100123', direct: false, mentioned: true } })
    const textMention = message({ chat: group, text: 'fix', entities: [{ type: 'text_mention', offset: 0, length: 3, user: user(999, { is_bot: true }) }] })
    expect(telegramMentions(textMention, BOT)).toBe(true)
    const replyToBot = message({ chat: group, text: 'continue', reply_to_message: { message_id: 5, from: user(999, { is_bot: true }) } })
    expect(telegramMentions(replyToBot, BOT)).toBe(true)
    const caption = message({ chat: group, text: undefined, caption: '@dsh_bot see image', caption_entities: [{ type: 'mention', offset: 0, length: 8 }] })
    expect(telegramMentions(caption, BOT)).toBe(true)
    expect(telegramTrigger(caption, BOT, 'x')).toMatchObject({ text: '@dsh_bot see image', addressed: 'mention' })
    expect(telegramTrigger(message({ chat: group, text: 'no mention' }), BOT, 'x')).not.toHaveProperty('addressed')
    expect(telegramTrigger(message({ from: user(999, { is_bot: true }) }), BOT, 'x')).toBeUndefined()
    expect(telegramTrigger(message({ text: '' }), BOT, 'x')).toBeUndefined()
    expect(telegramTrigger(message({ date: 9e18 }), BOT, 'x')).toBeUndefined()
    const topic = message({ chat: group, message_id: 11, message_thread_id: 55, text: '@dsh_bot topic' })
    const topicId = telegramThreadForMessage(topic)
    expect(topicId).toBe(telegramTopicThreadId('-100123', '55'))
    expect(telegramTrigger(topic, BOT, topicId)).toMatchObject({
      threads: [{ source: 'telegram', id: '-100123:topic:55' }],
      channel: { thread: 'telegram:-100123:topic:55', address: { chatId: '-100123', messageId: '11', topicId: '55' } },
      meta: { topicId: '55', threadId: '-100123:topic:55' },
    })
    // A reply to a known message reuses its Thread; an unknown reply's own id is the deterministic root fallback.
    const lookup = (chatId: string, messageId: string) => chatId === '-100123' && messageId === '10'
      ? { threadId: '-100123:5', at: '2023-11-14T22:13:20.000Z' } : undefined
    expect(telegramThreadForMessage(message({ chat: group, message_id: 12, reply_to_message: { message_id: 10 } }), lookup)).toBe('-100123:5')
    expect(telegramThreadForMessage(message({ chat: group, message_id: 12, reply_to_message: { message_id: 77 } }), lookup)).toBe('-100123:77')
    expect(telegramParentTriggerId(direct)).toBeUndefined()
    expect(telegramParentTriggerId(telegramTrigger(replyToBot, BOT, 'x')!)).toBe(key('telegram', '-100123', '5'))
  })

  it('applies scope, admission rows and channel allowed rules without mixing direct and group chats', () => {
    const config = TelegramConfigSchema.parse({ chats: [{ chatId: '-100123', listen: 'all' }, { chatId: '-100456', listen: 'mentions' }],
      otherChats: 'mentions', directMessages: true })
    expect(telegramKind.scope!({ meta: { chatId: '1001', direct: true } }, config)).toEqual({ listened: true, observed: false, row: 'direct' })
    expect(telegramKind.scope!({ meta: { chatId: '-100123', direct: false } }, config)).toEqual({ listened: true, observed: true, row: '-100123' })
    expect(telegramKind.scope!({ meta: { chatId: '-100456', direct: false } }, config)).toEqual({ listened: true, observed: false, row: '-100456' })
    expect(telegramKind.scope!({ meta: { chatId: '-999', direct: false } }, config)).toEqual({ listened: true, observed: false, row: 'other' })
    expect(telegramKind.scope!({ meta: { chatId: '1001', direct: true } }, { ...config, directMessages: false })).toEqual({ listened: false, reason: 'direct_messages_not_allowed' })
    expect(telegramKind.scope!({ meta: { chatId: '-999', direct: false } }, { ...config, otherChats: 'none' })).toEqual({ listened: false, reason: 'chat_not_allowed' })
    expect(telegramKind.channel!.allowed!({ chatId: '-100123' }, config)).toBe(true)
    expect(telegramKind.channel!.allowed!({ chatId: '1001', direct: 'true' }, config)).toBe(true)
    expect(telegramKind.channel!.allowed!({ chatId: '-999' }, { ...config, otherChats: 'none' })).toBe(false)
    const sources = new SourceRegistry(() => SettingsSchema.parse({}))
    sources.register(telegramKind)
    expect(sources.validatePolicy({ telegram: { allowed: [{ id: '100', name: 'Alice' }], bots: [{ id: '999' }] } }))
      .toEqual({ telegram: { allowed: [{ id: '100', name: 'Alice' }], bots: [{ id: '999' }], admission: {} } })
    expect(() => sources.validatePolicy({ telegram: { allowed: [{ id: 'alice' }] } })).toThrow()
    expect(telegramKind.policy!.rows!(config).map(row => row.id)).toEqual(['-100123', '-100456', 'other', 'direct'])
    expect(telegramKind.policy!.unnamed).toEqual({ person: { zh: 'Telegram 用户', en: 'Telegram user' }, bot: { zh: 'Telegram 机器人', en: 'Telegram bot' } })
  })

  it('splits long text conservatively by UTF-16 units without breaking emoji or surrogate pairs', () => {
    const simple = 'a'.repeat(4095) + '😀'
    const parts = splitTelegramText(simple)
    expect(parts).toEqual(['a'.repeat(4095), '😀'])
    expect(parts.join('')).toBe(simple)
    expect(parts.every(part => part.length <= 4096)).toBe(true)
    const family = '👨‍👩‍👧‍👦'
    const text = 'a'.repeat(4090) + family + 'z'
    const split = splitTelegramText(text)
    expect(split.join('')).toBe(text)
    expect(split.every(part => part.length <= 4096)).toBe(true)
    expect(split[1]).toBe(family + 'z')
    expect(splitTelegramText('')).toEqual([])
    expect(splitTelegramText('short')).toEqual(['short'])
  })

  it('sends replies with reply/topic targets, remembers sent message ids, splits long text and classifies permanent errors', async () => {
    const h = makeHost()
    const trigger = telegramTrigger(message(), BOT, '1001:10')!
    const sentBodies: Record<string, unknown>[] = []
    const sent = [71, 72]
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)))
      return json({ ok: true, result: { message_id: sent[sentBodies.length - 1]! } })
    })
    const outbound = (text: string): OutboundMessage => ({ id: 'm1', channel: trigger.channel!, text, kind: 'reply' })
    expect(await sendTelegram(h.context, outbound('hello'), {
      config: () => TelegramConfigSchema.parse({}), state: () => h.context.state, fetch: fetchImpl, now: () => 0,
    })).toBe('sent')
    expect(sentBodies[0]).toMatchObject({ chat_id: '1001', text: 'hello', reply_parameters: { message_id: 10, allow_sending_without_reply: true },
      link_preview_options: { is_disabled: true } })
    expect(h.store.get('telegram-thread:1001:71')).toEqual({ threadId: '1001:10', at: '1970-01-01T00:00:00.000Z' })
    // A long message uses multiple sends and chains the later chunks to the previous sent id.
    sentBodies.length = 0
    const long = 'x'.repeat(4096) + 'tail'
    expect(await sendTelegram(h.context, outbound(long), {
      config: () => TelegramConfigSchema.parse({}), state: () => h.context.state, fetch: fetchImpl, now: () => 0,
    })).toBe('sent')
    expect(sentBodies).toHaveLength(2)
    expect(sentBodies[0]!.reply_parameters).toEqual({ message_id: 10, allow_sending_without_reply: true })
    expect(sentBodies[1]!.reply_parameters).toEqual({ message_id: 71, allow_sending_without_reply: true })
    expect(h.store.get<{ threadId: string }>('telegram-thread:1001:72')).toMatchObject({ threadId: '1001:10' })
    // A forum topic includes message_thread_id.
    sentBodies.length = 0
    const topicTrigger = telegramTrigger(message({ chat: chat(-100123, 'supergroup'), message_id: 11, message_thread_id: 55, text: '@dsh_bot hi' }), BOT, '-100123:topic:55')!
    await sendTelegram(h.context, { id: 'm2', channel: topicTrigger.channel!, text: 'reply', kind: 'reply' }, {
      config: () => TelegramConfigSchema.parse({}), state: () => h.context.state, fetch: fetchImpl, now: () => 0,
    })
    expect(sentBodies[0]).toMatchObject({ chat_id: '-100123', message_thread_id: 55 })
    // Permanent errors settle as gone; transient errors throw; errors never echo the token.
    const goneFetch = vi.fn(async () => json({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }, 403))
    expect(await sendTelegram(h.context, outbound('hello'), { config: () => TelegramConfigSchema.parse({}), fetch: goneFetch })).toBe('gone')
    expect(telegramGone(new TelegramError('Telegram sendMessage: chat not found (400)', 400))).toBe(true)
    expect(telegramGone(new TelegramError('Telegram sendMessage: Too Many Requests (429)', 429))).toBe(false)
    const badFetch = vi.fn(async () => json({ ok: false, error_code: 500, description: `bad ${TEST_TOKEN}` }, 500))
    await expect(sendTelegram(h.context, outbound('hello'), { config: () => TelegramConfigSchema.parse({}), fetch: badFetch }))
      .rejects.toThrow(/bad <redacted> \(500\)/)
    await expect(sendTelegram(h.context, outbound('hello'), { config: () => TelegramConfigSchema.parse({ tokenEnv: 'MISSING_ENV' }), fetch: fetchImpl }))
      .rejects.toThrow('MISSING_ENV is not set')
    expect(redactTelegram(`bot${TEST_TOKEN} ${TEST_TOKEN}`, TEST_TOKEN)).toBe('bot<redacted> <redacted>')
  })

  it('recognizes bare /id and /start commands and formats chat, topic and sender ids', () => {
    const topic = message({ chat: chat(-100123, 'supergroup'), from: user(777), message_id: 12, message_thread_id: 55, text: '/id' })
    expect(telegramBootstrapCommand(topic, BOT)).toBe('id')
    expect(telegramBootstrapReply(topic)).toBe('Chat id: -100123\nTopic id: 55\nSender id: 777')
    expect(telegramBootstrapCommand(message({ text: '/start' }), BOT)).toBe('start')
    expect(telegramBootstrapCommand(message({ text: '  /ID@dsh_bot  ' }), BOT)).toBe('id')
    expect(telegramBootstrapCommand(message({ text: '/start@dsh_bot' }), BOT)).toBe('start')
    expect(telegramBootstrapReply(message())).toBe('Chat id: 1001\nTopic id: none\nSender id: 100')
    expect(telegramBootstrapCommand(message({ text: '/start payload' }), BOT)).toBeUndefined()
    expect(telegramBootstrapCommand(message({ text: '/id extra' }), BOT)).toBeUndefined()
    expect(telegramBootstrapCommand(message({ text: '/id@other_bot' }), BOT)).toBeUndefined()
    expect(telegramBootstrapCommand(message({ text: 'hello /id' }), BOT)).toBeUndefined()
    expect(telegramBootstrapCommand(message({ text: undefined, caption: '/id' }), BOT)).toBeUndefined()
    expect(telegramBootstrapCommand(message({ text: '/id', from: user(999, { is_bot: true }) }), BOT)).toBeUndefined()
    expect(telegramBootstrapCommand(message({ text: '/id', from: undefined }), BOT)).toBeUndefined()
  })

  it('answers bare /id and /start through the fake Bot API without creating records', async () => {
    const h = makeHost()
    const calls: { url: string; body: Record<string, unknown> }[] = []
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return json({ ok: true, result: { message_id: 500 + calls.length } })
    })
    const deps = { resolveToken: async () => TEST_TOKEN, fetch: fetchImpl }
    const updates = [
      { update_id: 120, message: message({ message_id: 21, chat: chat(-100999, 'supergroup'), from: user(777),
        message_thread_id: 55, text: '/id' }) },
      { update_id: 121, message: message({ message_id: 22, chat: chat(888, 'private'), from: user(777), text: '/start' }) },
    ]
    expect(await processTelegramUpdates(h.context, updates, BOT, deps)).toEqual({ received: 0, skipped: 0 })
    expect(calls).toEqual([
      { url: `https://api.telegram.org/bot${TEST_TOKEN}/sendMessage`,
        body: { chat_id: '-100999', text: 'Chat id: -100999\nTopic id: 55\nSender id: 777',
          link_preview_options: { is_disabled: true }, message_thread_id: 55 } },
      { url: `https://api.telegram.org/bot${TEST_TOKEN}/sendMessage`,
        body: { chat_id: '888', text: 'Chat id: 888\nTopic id: none\nSender id: 777',
          link_preview_options: { is_disabled: true } } },
    ])
    expect(h.store.get('telegram-offset')).toBe(122)
    expect(h.receive).not.toHaveBeenCalled()
    expect(h.store.read.recentTriggers()).toEqual([])
    expect(h.store.read.recentDecisions()).toEqual([])
    expect(h.store.tickets.open()).toEqual([])
    expect(h.store.keys('telegram-thread:')).toEqual([])
    expect(h.store.db.prepare('SELECT COUNT(*) AS n FROM thread').get()).toEqual({ n: 0 })
    // A bare command is not a normal message, but /id with arguments is.
    const ordinary = { update_id: 122, message: message({ message_id: 23, text: '/id extra' }) }
    expect(await processTelegramUpdates(h.context, [ordinary], BOT, deps)).toEqual({ received: 1, skipped: 0 })
    expect(h.store.read.recentTriggers()).toHaveLength(1)
    expect(calls).toHaveLength(2)
    // A transient reply failure leaves the offset untouched for retry and still creates no Trigger.
    h.store.set('telegram-offset', 200)
    const failing = vi.fn(async () => json({ ok: false, error_code: 500, description: 'temporary' }, 500))
    await expect(processTelegramUpdates(h.context, [{ update_id: 200, message: message({ message_id: 24, text: '/id' }) }], BOT,
      { resolveToken: async () => TEST_TOKEN, fetch: failing })).rejects.toThrow('temporary')
    expect(h.store.get('telegram-offset')).toBe(200)
    expect(h.store.read.recentTriggers()).toHaveLength(1)
    expect(h.receive).toHaveBeenCalledTimes(1)
    // A permanent gone error skips the reply and advances the offset so it cannot block the poller.
    const blocked = vi.fn(async () => json({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }, 403))
    expect(await processTelegramUpdates(h.context, [{ update_id: 201, message: message({ message_id: 25, text: '/id' }) }], BOT,
      { resolveToken: async () => TEST_TOKEN, fetch: blocked })).toEqual({ received: 0, skipped: 0 })
    expect(blocked).toHaveBeenCalledTimes(1)
    expect(h.store.get('telegram-offset')).toBe(202)
    expect(h.store.read.recentTriggers()).toHaveLength(1)
    expect(h.receive).toHaveBeenCalledTimes(1)
    // An unset credential fails without calling the Bot API or advancing the offset.
    const tokenlessFetch = vi.fn()
    await expect(processTelegramUpdates(h.context, [{ update_id: 202, message: message({ message_id: 26, text: '/start' }) }], BOT,
      { resolveToken: async () => undefined, fetch: tokenlessFetch })).rejects.toThrow('TELEGRAM_BOT_TOKEN is not set')
    expect(tokenlessFetch).not.toHaveBeenCalled()
    expect(h.store.get('telegram-offset')).toBe(202)
    expect(h.store.read.recentTriggers()).toHaveLength(1)
    expect(h.receive).toHaveBeenCalledTimes(1)
  })

  it('localizes the settings hint that explains how to get Telegram ids', () => {
    const chats = telegramKind.fields.find(field => field.key === 'chats')!
    expect(chats.hint?.en).toContain('bare /id or /start')
    expect(chats.hint?.en).toContain('group or forum topic')
    expect(chats.hint?.en).toContain('/id@bot_username')
    expect(chats.hint?.en).toContain('/start@bot_username')
    expect(chats.hint?.en).toMatch(/chat id.*topic id.*sender id/i)
    expect(chats.hint?.zh).toContain('单独的 /id 或 /start')
    expect(chats.hint?.zh).toContain('群或话题')
    expect(chats.hint?.zh).toContain('/id@bot_username')
    expect(chats.hint?.zh).toContain('/start@bot_username')
    expect(chats.hint?.zh).toMatch(/群 id.*话题 id.*发送者 id/)
    expect(chats.hint?.zh).not.toBe(chats.hint?.en)
    const allowed = telegramKind.policy!.fields.find(field => field.key === 'allowed')!
    expect(allowed.hint).toEqual(chats.hint ? expect.objectContaining({ zh: expect.stringContaining('/id'), en: expect.stringContaining('/id') }) : undefined)
    expect(telegramKind.fields.find(field => field.key === 'bot')?.type).toBe('fact')
    expect(telegramKind.facts!(testDeployment({ telegram: { id: '999', username: 'dsh_bot' } }))).toEqual({ bot: '@dsh_bot (999)' })
    // Once getMe resolves the bot, the hint shows the actual username for group commands.
    const named = createTelegramKind({ botUsername: () => 'dsh_bot' })
    for (const hint of [named.fields.find(field => field.key === 'chats')?.hint, named.policy?.fields.find(field => field.key === 'allowed')?.hint]) {
      expect(hint?.en).toContain('/id@dsh_bot')
      expect(hint?.en).toContain('/start@dsh_bot')
      expect(hint?.zh).toContain('/id@dsh_bot')
      expect(hint?.en).not.toContain('bot_username')
    }
  })

  it('ingests updates, skips unsupported messages with valid ids, and never advances past unreadable updates', async () => {
    const h = makeHost()
    const verify = makeHost()
    const bot = BOT
    const deps = { resolveToken: async () => TEST_TOKEN, fetch: vi.fn() as never }
    const good = { update_id: 40, message: message() }
    const unsupported = { update_id: 41, message: { message_id: 11, date: 1700000000, chat: chat(), from: user(), text: '' } }
    const result = await processTelegramUpdates(h.context, [good, unsupported], bot, deps)
    expect(result).toEqual({ received: 1, skipped: 1 })
    expect(h.store.get('telegram-offset')).toBe(42)
    expect(h.store.get<{ threadId: string; triggerId: string }>('telegram-thread:1001:10'))
      .toMatchObject({ threadId: '1001:10', triggerId: key('telegram', '1001', '10') })
    expect(h.receive).toHaveBeenCalledTimes(1)
    expect(h.store.read.recentTriggers(0, 10)).toHaveLength(1)
    // Redelivering the same update keeps one stored Trigger and the same offset.
    await processTelegramUpdates(h.context, [good], bot, deps)
    expect(h.store.read.recentTriggers(0, 10)).toHaveLength(1)
    expect(h.store.get('telegram-offset')).toBe(41)
    // A valid id with a malformed message is skipped and advances; an update without update_id is rejected and does not advance.
    h.store.set('telegram-offset', 5)
    expect(await processTelegramUpdates(h.context, [{ update_id: 50, message: {} }], bot, deps)).toEqual({ received: 0, skipped: 1 })
    expect(h.store.get('telegram-offset')).toBe(51)
    await expect(processTelegramUpdates(h.context, [{ message: message() }], bot, deps)).rejects.toBeInstanceOf(TelegramMalformedError)
    expect(h.store.get('telegram-offset')).toBe(51)
    await expect(processTelegramUpdates(h.context, { not: 'an array' }, bot, deps)).rejects.toBeInstanceOf(TelegramMalformedError)
    // A transient receive failure leaves both the offset and the message map untouched.
    const failing = makeHost({ receive: vi.fn(async () => { throw new Error('database unavailable') }) })
    failing.store.set('telegram-offset', 7)
    await expect(processTelegramUpdates(failing.context, [{ update_id: 70, message: message() }], bot, deps)).rejects.toThrow('database unavailable')
    expect(failing.store.get('telegram-offset')).toBe(7)
    expect(failing.store.keys('telegram-thread:')).toEqual([])
    expect(verify.store.get('telegram-offset')).toBeUndefined()
  })

  it('protects active/pending thread mappings from TTL and cap eviction', () => {
    const h = makeHost()
    const now = Date.parse('2026-12-19T00:00:00.000Z')
    const old = new Date(now - THREAD_TTL_MS - 1000).toISOString()
    const fresh = new Date(now - 1000).toISOString()
    const activeKey = 'telegram:1001:topic:55'
    h.store.threads.save({ key: activeKey, ref: { source: 'telegram', id: '1001:topic:55' }, createdAt: old, subscriptions: [], correlated: [],
      pending: ['trigger-pending'], meta: {} })
    h.store.tickets.save(openTicket('t1', 'telegram:1001:20'))
    h.store.set('telegram-thread:1001:1', { threadId: '1001:1', at: old })
    h.store.set('telegram-thread:1001:2', { threadId: '1001:topic:55', at: old })
    h.store.set('telegram-thread:1001:3', { threadId: '1001:20', at: old })
    h.store.set('telegram-thread:1001:4', { threadId: '1001:4', at: fresh })
    expect(telegramThreadActive(h.context, '1001:topic:55')).toBe(true)
    expect(telegramThreadActive(h.context, '1001:20')).toBe(true)
    expect(telegramThreadActive(h.context, '1001:1')).toBe(false)
    const result = sweepTelegramThreads(h.context, now)
    expect(result).toEqual({ removed: 1, kept: 3, protected: 2 })
    expect(h.store.keys('telegram-thread:').sort()).toEqual(['telegram-thread:1001:2', 'telegram-thread:1001:3', 'telegram-thread:1001:4'])
    // Cap eviction removes oldest inactive entries only, never protected ones.
    for (const key of h.store.keys('telegram-thread:')) h.store.delete(key)
    h.store.set('telegram-thread:1001:10', { threadId: '1001:10', at: new Date(now - 3000).toISOString() })
    h.store.set('telegram-thread:1001:11', { threadId: '1001:11', at: new Date(now - 2000).toISOString() })
    h.store.set('telegram-thread:1001:12', { threadId: '1001:12', at: new Date(now - 1000).toISOString() })
    h.store.set('telegram-thread:1001:2', { threadId: '1001:topic:55', at: old })
    const capped = sweepTelegramThreads(h.context, now, 2)
    expect(capped.protected).toBe(1)
    expect(h.store.keys('telegram-thread:').sort()).toEqual(['telegram-thread:1001:12', 'telegram-thread:1001:2'])
    // A miss after eviction resolves deterministically from the replied-to message id.
    expect(telegramThreadForMessage(message({ chat: chat(1001, 'supergroup'), message_id: 30, reply_to_message: { message_id: 10 } })))
      .toBe('1001:10')
  })

  it('sweeps many mappings with one Ticket snapshot and one Thread lookup per distinct Thread', () => {
    const h = makeHost()
    const now = Date.parse('2026-12-19T00:00:00.000Z')
    const fresh = new Date(now - 1000).toISOString()
    const activeThread = '1001:topic:55'
    h.store.threads.save({ key: 'telegram:1001:topic:55', ref: { source: 'telegram', id: activeThread }, createdAt: fresh,
      subscriptions: [], correlated: [], pending: ['trigger-pending'], meta: {} })
    for (let i = 0; i < 200; i++) {
      const threadId = i < 50 ? activeThread : i % 2 === 0 ? '1001:inactive-a' : '1001:inactive-b'
      h.store.set(`telegram-thread:1001:${i}`, { threadId, at: fresh })
    }
    const openSpy = vi.spyOn(h.context.tickets, 'open')
    const threadSpy = vi.spyOn(h.context.threads, 'get')
    const result = sweepTelegramThreads(h.context, now, 1000)
    expect(result).toEqual({ removed: 0, kept: 200, protected: 50 })
    expect(openSpy).toHaveBeenCalledTimes(1)
    expect(threadSpy).toHaveBeenCalledTimes(3)
  })

  it('polls Telegram, reports health, persists the offset and avoids leaking the token in health', async () => {
    const h = makeHost()
    const controller = new AbortController()
    let polls = 0
    let secondOffset: number | undefined
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/getMe')) return json({ ok: true, result: { id: 999, is_bot: true, username: 'dsh_bot' } })
      if (url.endsWith('/getUpdates')) {
        polls += 1
        if (polls === 1) return json({ ok: true, result: [{ update_id: 90, message: message() }] })
        secondOffset = (JSON.parse(String(init?.body)) as { offset?: number }).offset
        controller.abort()
        throw new DOMException('aborted', 'AbortError')
      }
      throw new Error(`Unexpected Telegram method ${url}`)
    })
    await runTelegram(h.context, { resolveToken: async () => TEST_TOKEN, fetch: fetchImpl, sleep: async () => {} }, controller.signal)
    expect(polls).toBe(2)
    expect(secondOffset).toBe(91)
    expect(h.receive).toHaveBeenCalledTimes(1)
    expect(h.store.get('telegram-offset')).toBe(91)
    expect(h.health.telegram).toMatchObject({ state: 'ready', detail: expect.stringContaining('Listening as @dsh_bot') })
    expect(JSON.stringify(h.health.telegram)).not.toContain(TEST_TOKEN)
  })

  it('reports missing credentials, source off and polling conflicts, and backs off malformed responses', async () => {
    const h = makeHost()
    const abortSleep = (controller: AbortController) => async () => { controller.abort() }
    const missing = new AbortController()
    const fetchMissing = vi.fn()
    await runTelegram(h.context, { resolveToken: async () => undefined, fetch: fetchMissing, sleep: abortSleep(missing) }, missing.signal)
    expect(fetchMissing).not.toHaveBeenCalled()
    expect(h.health.telegram).toMatchObject({ state: 'paused', code: 'telegramCredentialUnset', values: { ref: 'TELEGRAM_BOT_TOKEN' } })
    // Disabled Source reports off without calling the API.
    h.store.saveSettings(SettingsSchema.parse({ ...h.store.settings(), sources: { telegram: { enabled: false, config: h.store.settings().sources.telegram!.config } } }))
    const off = new AbortController()
    const fetchOff = vi.fn()
    await runTelegram(h.context, { resolveToken: async () => TEST_TOKEN, fetch: fetchOff, sleep: abortSleep(off) }, off.signal)
    expect(fetchOff).not.toHaveBeenCalled()
    expect(h.health.telegram).toMatchObject({ state: 'paused', code: 'sourceOff' })
    // Re-enable and return a 409 polling conflict.
    h.store.saveSettings(SettingsSchema.parse({ ...h.store.settings(), sources: { telegram: { enabled: true, config: h.store.settings().sources.telegram!.config } } }))
    const conflict = new AbortController()
    const conflictFetch = vi.fn(async (url: string) => url.endsWith('/getMe')
      ? json({ ok: true, result: { id: 999, is_bot: true, username: 'dsh_bot' } })
      : json({ ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' }, 409))
    await runTelegram(h.context, { resolveToken: async () => TEST_TOKEN, fetch: conflictFetch, sleep: abortSleep(conflict) }, conflict.signal)
    expect(h.health.telegram).toMatchObject({ state: 'error', code: 'pollFailures', values: expect.objectContaining({ count: '1' }) })
    expect(h.health.telegram!.detail).toContain('Conflict')
    // A malformed getUpdates result reports an error and does not advance the offset.
    h.store.set('telegram-offset', 12)
    const malformed = new AbortController()
    const malformedFetch = vi.fn(async (url: string) => url.endsWith('/getMe')
      ? json({ ok: true, result: { id: 999, is_bot: true, username: 'dsh_bot' } })
      : json({ ok: true, result: { not: 'an array' } }))
    await runTelegram(h.context, { resolveToken: async () => TEST_TOKEN, fetch: malformedFetch, sleep: abortSleep(malformed) }, malformed.signal)
    expect(h.health.telegram).toMatchObject({ state: 'error', code: 'pollFailures' })
    expect(h.health.telegram!.detail).toContain('not an array')
    expect(h.store.get('telegram-offset')).toBe(12)
    expect(telegramRetry(undefined, 0)).toBe(1000)
    expect(telegramRetry(1000, 0)).toBe(2000)
    expect(telegramRetry(60_000, 120_000)).toBe(1000)
  })

  it('resolves credentials through the DSH seam, exposes no token in config/environment, and exposes bot identity as a fact', async () => {
    const h = makeHost()
    const fakeCtx = { get: (name: string) => name === 'credentials'
      ? { resolve: async (ref: string) => ref === 'TELEGRAM_BOT_TOKEN' ? { value: 'super-secret-token', source: 'file' } : undefined }
      : undefined }
    expect(await resolveCredentialRef(fakeCtx as never, credentialRef('TELEGRAM_BOT_TOKEN'))).toBe('super-secret-token')
    expect(await h.commands.credential('TELEGRAM_BOT_TOKEN')).toBe(TEST_TOKEN)
    expect(await h.commands.credential('OTHER')).toBeUndefined()
    expect(JSON.stringify(h.store.settings())).not.toContain(TEST_TOKEN)
    expect(telegramKind.environment).toBeUndefined()
    expect(telegramKind.facts!(testDeployment({ telegram: { id: '999', username: 'dsh_bot' } }))).toEqual({ bot: '@dsh_bot (999)' })
    const fetchImpl = vi.fn(async () => json({ ok: true, result: { id: 999, is_bot: true, username: 'dsh_bot' } }))
    const config = TelegramConfigSchema.parse({ tokenEnv: 'TELEGRAM_BOT_TOKEN' })
    expect(await resolveTelegramBot(config, async () => TEST_TOKEN, { fetch: fetchImpl })).toEqual(BOT)
    expect(await resolveTelegramBot(config, async () => undefined, { fetch: fetchImpl })).toBeUndefined()
  })

  it('sends through SourceRegistry and refreshes chat labels through the kind', async () => {
    const h = makeHost()
    const config = TelegramConfigSchema.parse({ chats: [{ chatId: '-100123', listen: 'mentions' }, { chatId: '-100200', listen: 'mentions' }] })
    h.store.saveSettings(SettingsSchema.parse({ ...h.store.settings(), sources: { telegram: { enabled: true, config } } }))
    h.store.set('source-labels:telegram', { '-100200': 'Old name', '-100999': 'Keep me' })
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/getChat')) {
        const body = JSON.parse(String(init?.body)) as { chat_id: string }
        if (body.chat_id === '-100200') return json({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }, 400)
        return json({ ok: true, result: { id: -100123, type: 'supergroup', title: 'Team' } })
      }
      return json({ ok: true, result: { message_id: 81 } })
    })
    const kind = createTelegramKind({ state: () => h.context.state, config: () => config, fetch: fetchImpl })
    const registry = new SourceRegistry(() => h.store.settings(), new HealthBoard())
    registry.register(kind)
    const outbound: OutboundMessage = { id: 'r1', text: 'hi', kind: 'reply',
      channel: { source: 'telegram', thread: 'telegram:-100123:topic:55', address: { chatId: '-100123', messageId: '12', topicId: '55' } } }
    expect(await registry.send(outbound, h.commands)).toBe('sent')
    expect(h.store.get<{ threadId: string }>('telegram-thread:-100123:81')).toMatchObject({ threadId: '-100123:topic:55' })
    expect(await kind.refreshLabels!(h.orchestrator as never, new AbortController().signal)).toEqual({
      '-100123': 'Team', '-100200': 'Old name', '-100999': 'Keep me',
    })
    expect(h.store.get('source-labels:telegram')).toEqual({ '-100123': 'Team', '-100200': 'Old name', '-100999': 'Keep me' })
    expect(fetchImpl.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual(['sendMessage', 'getChat', 'getChat'])
  })

  it('registers its kind and health entry without colliding with Feishu, and reports setup pending', async () => {
    const h = makeHost({ empty: true, configured: () => false })
    const disposers: (() => unknown)[] = []
    applyTelegram({ orchestrator: h.orchestrator, effect: (effect: () => () => unknown) => { disposers.push(effect()) }, get: () => undefined } as never)
    await vi.waitFor(() => expect(h.health.telegram).toBeDefined())
    expect(h.sources.kind('telegram')).toBeDefined()
    expect(h.health.telegram).toMatchObject({ state: 'paused', code: 'setupPending' })
    expect(() => h.sources.register(feishuKind)).not.toThrow()
    for (const dispose of disposers) await dispose()
    expect(h.sources.kind('telegram')).toBeUndefined()
  })
})

describe('telegram helpers', () => {
  it('builds explicit channel refs', () => {
    expect(telegramChannel('1001:10', '1001', '10', { direct: true })).toEqual({
      source: 'telegram', thread: 'telegram:1001:10', address: { chatId: '1001', messageId: '10', direct: 'true' },
    })
    expect(telegramTriggerId('1001', '10')).toBe(key('telegram', '1001', '10'))
    expect(splitTelegramText('ok')).toEqual(['ok'])
  })
})
