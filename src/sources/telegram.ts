/** Telegram Source kind definition, Policy part, settings form and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import { z } from 'zod'
import { telegramLink, sendTelegram } from './telegram-channel.ts'
import { TelegramConfigSchema, SOURCE, type TelegramConfig } from './telegram-config.ts'
import type { FetchLike } from './telegram-api.ts'
import { refreshTelegramLabels, runTelegram, type TelegramDeps } from './telegram-loops.ts'
import {
  telegramParentTriggerId, type TelegramState,
} from './telegram-trigger.ts'
import { sourceContext, type SourceContext } from './host.ts'
import type { Localized, SourceKind } from './kind.ts'

export { SOURCE, TelegramConfigSchema } from './telegram-config.ts'
export type { TelegramBot, TelegramConfig } from './telegram-config.ts'
export { splitTelegramText, sendTelegram, telegramGone, TELEGRAM_TEXT_BUDGET } from './telegram-channel.ts'
export {
  getMe, getUpdates, sendMessage, getChatLabel, resolveTelegramBot, TelegramError, redactTelegram,
} from './telegram-api.ts'
export {
  TelegramMessageSchema, telegramBootstrapCommand, telegramBootstrapReply, telegramTrigger, telegramTriggerId,
  telegramThreadForMessage, telegramThreadKey, telegramChannel, telegramMentions, telegramRootThreadId,
  telegramTopicThreadId, telegramAddressIds, rememberTelegramMessage, telegramParentTriggerId,
} from './telegram-trigger.ts'
export type { TelegramMessage, TelegramThreadEntry, TelegramThreadMap } from './telegram-trigger.ts'
export {
  runTelegram, processTelegramUpdates, refreshTelegramLabels, sweepTelegramThreads, telegramRetry, telegramThreadActive,
  TelegramMalformedError, THREAD_CAP, THREAD_TTL_MS, SWEEP_INTERVAL_MS,
} from './telegram-loops.ts'
export type { TelegramDeps } from './telegram-loops.ts'

const mentionsOptions = [
  { value: 'mentions', label: { zh: '仅 @', en: '@ only' } },
  { value: 'all', label: { zh: '全部消息', en: 'All' } },
] as const

const telegramIdHint = (botUsername?: string): Localized => botUsername
  ? {
      zh: `私聊里给机器人发送单独的 /id 或 /start；群或话题里要带上机器人的用户名，写作 /id@${botUsername} 或 /start@${botUsername}。它会回复群 id、话题 id 和发送者 id，不创建工单，也不触发评估。`,
      en: `In a private chat send the bot a bare /id or /start; in a group or forum topic address it by its username, as /id@${botUsername} or /start@${botUsername}. It replies with the chat id, topic id and sender id, and creates no ticket or evaluation.`,
    }
  : {
      zh: '私聊里给机器人发送单独的 /id 或 /start；群或话题里要带上上方“当前机器人”的用户名，写作 /id@bot_username 或 /start@bot_username。它会回复群 id、话题 id 和发送者 id，不创建工单，也不触发评估。',
      en: 'In a private chat send the bot a bare /id or /start; in a group or forum topic include the Current bot username shown above, as /id@bot_username or /start@bot_username. It replies with the chat id, topic id and sender id, and creates no ticket or evaluation.',
    }

export interface TelegramKindOptions {
  state?: () => TelegramState | undefined
  config?: () => TelegramConfig | undefined
  fetch?: FetchLike
  apiBase?: string
  now?: () => number
  /** Resolves the bot username shown in the group command hint once deployment setup has probed getMe. */
  botUsername?: () => string | undefined
}

/** Builds a Telegram SourceKind; the plugin supplies state/config closures so the Channel can remember sent message ids. */
export function createTelegramKind(options: TelegramKindOptions = {}): SourceKind<TelegramConfig> {
  const kind: SourceKind<TelegramConfig> = {
    kind: SOURCE,
    title: { zh: 'Telegram', en: 'Telegram' },
    description: { zh: '接收下列群和私聊中发给机器人的消息，并回复到原来的 Telegram 会话。', en: 'Receives messages to the bot in these chats and direct messages, and replies in the original Telegram conversation.' },
    schema: TelegramConfigSchema,
    get fields(): SourceKind<TelegramConfig>['fields'] {
      const idHint = telegramIdHint(options.botUsername?.())
      return [
        { key: 'tokenEnv', type: 'text', label: { zh: '机器人 Token 引用', en: 'Bot token reference' }, pattern: '[A-Za-z_][A-Za-z0-9_]*',
          hint: { zh: 'DSH 凭据引用名，而不是 token 本身；把 token 存在 DSH 凭据存储里，保存后重启生效。', en: 'A DSH credential reference name, not the token itself; store the token in the DSH credential store, and saving restarts the service.' } },
        { key: 'bot', type: 'fact', label: { zh: '当前机器人', en: 'Current bot' } },
        { key: 'chats', type: 'rows', label: { zh: '接收的群', en: 'Chats' },
          hint: {
            zh: '“仅 @”只接收 @ 机器人的消息和已有工单的线程；“全部消息”也接收其余消息，评估可以按规则从中推断工作。' + idHint.zh,
            en: '"@ only" receives messages that mention the bot and Threads that have Tickets; "All" also receives the rest, from which Eval may infer work under the rules. ' + idHint.en,
          },
          columns: [
            { key: 'chatId', type: 'text', label: { zh: '群', en: 'Chat' }, pattern: '-?\\d+' },
            { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [...mentionsOptions] },
          ] },
        { key: 'otherChats', type: 'select', label: { zh: '其他群', en: 'Other chats' },
          options: [{ value: 'none', label: { zh: '不接收', en: 'Not received' } }, { value: 'mentions', label: { zh: '仅 @', en: '@ only' } }],
          hint: { zh: '机器人已加入、但没列在上面的群。“仅 @”接收那里 @ 机器人的消息；谁的消息能发起工作看策略里的准入。', en: 'Chats the bot has joined that are not listed above. "@ only" receives messages there that mention the bot; whose messages may originate work is the Policy\'s admission.' } },
        { key: 'directMessages', type: 'switch', label: { zh: '接收私聊', en: 'Direct messages' } },
        { key: 'pollTimeoutSeconds', type: 'number', advanced: true, min: 0, max: 50,
          label: { zh: '长轮询超时 / 秒', en: 'Long-poll timeout / seconds' } },
      ]
    },
    health: ['telegram'],
    scope({ meta }, config) {
      if (meta.direct === true) return config.directMessages ? { listened: true, observed: false, row: 'direct' } : { listened: false, reason: 'direct_messages_not_allowed' }
      const chat = config.chats.find(item => item.chatId === meta.chatId)
      if (chat) return { listened: true, observed: chat.listen === 'all', row: chat.chatId }
      return config.otherChats === 'mentions' ? { listened: true, observed: false, row: 'other' } : { listened: false, reason: 'chat_not_allowed' }
    },
    channel: {
      allowed: (address, config) =>
        kind.scope!({ meta: { chatId: address.chatId ?? '', direct: address.direct === 'true' } }, config).listened,
      send: (host, message) => sendTelegram(host, message, options),
      link: telegramLink,
    },
    refreshLabels: (host, signal) => refreshTelegramLabels(sourceContext(host, kind), {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.apiBase ? { apiBase: options.apiBase } : {}),
      ...(signal ? { signal } : {}),
    }),
    repliesTo: telegramParentTriggerId,
    facts: (deployment): Record<string, Localized | string> => deployment?.telegram
      ? { bot: `@${deployment.telegram.username} (${deployment.telegram.id})` } : {},
    policy: {
      unnamed: { person: { zh: 'Telegram 用户', en: 'Telegram user' }, bot: { zh: 'Telegram 机器人', en: 'Telegram bot' } },
      schema: z.object({
        allowed: z.array(z.object({ id: z.string().regex(/^\d+$/, 'A numeric Telegram user id'), name: z.string().trim().max(100).optional() }).strict())
          .refine(users => new Set(users.map(user => user.id)).size === users.length, 'Duplicate user ids').default([]),
        bots: z.array(z.object({ id: z.string().regex(/^\d+$/, 'A numeric Telegram bot id'), name: z.string().trim().max(100).optional() }).strict())
          .refine(bots => new Set(bots.map(bot => bot.id)).size === bots.length, 'Duplicate bot ids').optional(),
      }).strict(),
      get fields(): NonNullable<SourceKind<TelegramConfig>['policy']>['fields'] {
        const idHint = telegramIdHint(options.botUsername?.())
        return [
          { key: 'allowed', type: 'rows', label: { zh: '能发起工作的 Telegram 用户', en: 'Telegram users who may originate work' },
            hint: idHint,
            columns: [{ key: 'id', type: 'text', label: { zh: '用户 ID', en: 'User id' }, pattern: '\\d+' },
              { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
          { key: 'bots', type: 'rows', label: { zh: '消息可以成为候选的机器人', en: 'Bots whose messages may become candidates' },
            hint: { zh: '名单里的机器人在接收的群里发的消息成为推断的候选，交给评估；它们不能发起明确的请求，也不能停止工单。其他机器人的消息不接收。', en: 'Messages of a bot on this list, in chats the Source receives, become inferred candidates for an assessment; they never make an explicit request or stop a ticket. Other bots\' messages are not admitted.' },
            columns: [{ key: 'id', type: 'text', label: { zh: '机器人 ID', en: 'Bot id' }, pattern: '\\d+' },
              { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] },
        ]
      },
      explicit: { zh: '名单内的人 @ 机器人、回复机器人消息或私聊机器人，总是明确的请求，不需要配置。', en: 'Someone on the list who mentions the bot, replies to a bot message, or messages it directly always makes an explicit request; that needs no setting.' },
      rows(stored) {
        const config = TelegramConfigSchema.parse(stored)
        const mentions = { zh: '仅 @', en: '@ only' }
        return [
          ...config.chats.map(chat => ({ id: chat.chatId, label: chat.name || chat.chatId,
            note: chat.listen === 'all' ? { zh: '全部消息', en: 'All' } : mentions,
            cells: { listedUnaddressed: chat.listen === 'all', unlistedAddressed: true, unlistedUnaddressed: chat.listen === 'all' } })),
          { id: 'other', label: { zh: '其他群', en: 'Other chats' }, note: config.otherChats === 'mentions' ? mentions : { zh: '不接收', en: 'Not received' },
            cells: { listedUnaddressed: false, unlistedAddressed: config.otherChats === 'mentions', unlistedUnaddressed: false } },
          { id: 'direct', label: { zh: '私聊', en: 'Direct messages' }, note: config.directMessages ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
            cells: { listedUnaddressed: false, unlistedAddressed: config.directMessages, unlistedUnaddressed: false } },
        ]
      },
    },
  }
  return kind
}

/** Static kind used by registry tests and callers that do not need sent-message state capture. */
export const telegramKind = createTelegramKind()

export const name = 'dsh-superagent-telegram'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  const access: { state?: TelegramState; config?: () => TelegramConfig | undefined; context?: SourceContext } = {}
  const fetchImpl: FetchLike = (input, init) => fetch(input, init)
  const kind = createTelegramKind({
    state: () => access.state,
    config: () => access.config?.(),
    fetch: fetchImpl,
    botUsername: () => {
      try { return access.context?.deployment.telegram?.username } catch { return undefined }
    },
  })
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'telegram: source kind')
  ctx.effect(() => {
    const context = sourceContext(ctx.orchestrator, kind)
    access.context = context
    access.state = context.state
    access.config = () => context.config<TelegramConfig>(SOURCE)
    const controller = new AbortController()
    const deps: TelegramDeps = {
      resolveToken: ref => resolveCredentialRef(ctx, credentialRef(ref)),
      fetch: fetchImpl,
    }
    const running = runTelegram(context, deps, controller.signal).catch(error => {
      context.report('telegram', { state: 'error', detail: error instanceof Error ? error.message : String(error) })
    })
    return async () => { controller.abort(); await running }
  })
}

