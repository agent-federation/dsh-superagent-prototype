/** Normalizes Telegram Bot API messages into domain Triggers, Thread ids and Channel addresses. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { KV, type Key } from '../kv.ts'
import { SOURCE, type TelegramBot } from './telegram-config.ts'

export const TelegramUserSchema = z.looseObject({
  id: z.number().int(),
  is_bot: z.boolean().optional(),
  username: z.string().optional(),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
})
export type TelegramUser = z.infer<typeof TelegramUserSchema>

export const TelegramChatSchema = z.looseObject({
  id: z.number().int(),
  type: z.enum(['private', 'group', 'supergroup', 'channel']),
  title: z.string().optional(),
  username: z.string().optional(),
})
export type TelegramChat = z.infer<typeof TelegramChatSchema>

export const TelegramEntitySchema = z.looseObject({
  type: z.string(),
  offset: z.number().int().nonnegative(),
  length: z.number().int().nonnegative(),
  user: TelegramUserSchema.optional(),
})
export type TelegramEntity = z.infer<typeof TelegramEntitySchema>

const ReplySchema = z.looseObject({
  message_id: z.number().int(),
  from: TelegramUserSchema.optional(),
})

export const TelegramMessageSchema = z.looseObject({
  message_id: z.number().int(),
  date: z.number().int(),
  chat: TelegramChatSchema,
  from: TelegramUserSchema.optional(),
  message_thread_id: z.number().int().optional(),
  is_topic_message: z.boolean().optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  entities: z.array(TelegramEntitySchema).optional(),
  caption_entities: z.array(TelegramEntitySchema).optional(),
  reply_to_message: ReplySchema.optional(),
})
export type TelegramMessage = z.infer<typeof TelegramMessageSchema>

/** One remembered Telegram message mapped to its Thread; both received and bot-sent messages use the same map. */
export interface TelegramThreadEntry { threadId: string; triggerId?: string; at: string }
export type TelegramThreadMap = Record<string, TelegramThreadEntry>
export interface TelegramState {
  get<V>(key: Key<V>): V | undefined
  set<V>(key: Key<V>, value: V | undefined): void
}

export const telegramTriggerId = (chatId: string, messageId: string): string => key('telegram', chatId, messageId)
export const telegramThreadKey = (threadId: string): string => `${SOURCE}:${threadId}`
export const telegramTopicThreadId = (chatId: string, topicId: string): string => `${chatId}:topic:${topicId}`
export const telegramRootThreadId = (chatId: string, rootMessageId: string): string => `${chatId}:${rootMessageId}`

export const telegramChannel = (threadId: string, chatId: string, messageId: string,
  options: { direct?: boolean; topicId?: string } = {}): ChannelRef => ({
  source: SOURCE,
  thread: telegramThreadKey(threadId),
  address: { chatId, messageId, ...(options.topicId ? { topicId: options.topicId } : {}), ...(options.direct ? { direct: 'true' } : {}) },
})

/** Resolves the Thread ref id for a message: its forum topic, its replied-to message's Thread when known, or itself. */
export function telegramThreadForMessage(message: TelegramMessage,
  lookup: (chatId: string, messageId: string) => TelegramThreadEntry | undefined = () => undefined): string {
  const chatId = String(message.chat.id)
  if (message.message_thread_id !== undefined) return telegramTopicThreadId(chatId, String(message.message_thread_id))
  const reply = message.reply_to_message
  if (reply) {
    const known = lookup(chatId, String(reply.message_id))
    if (known) return known.threadId
    return telegramRootThreadId(chatId, String(reply.message_id))
  }
  return telegramRootThreadId(chatId, String(message.message_id))
}

/** True when a group message addresses the bot by mention, text_mention, or a reply to a bot message. */
export function telegramMentions(message: TelegramMessage, bot: TelegramBot): boolean {
  const text = message.text ?? message.caption ?? ''
  const entities = message.text !== undefined ? message.entities ?? [] : message.caption_entities ?? []
  for (const entity of entities) {
    if (entity.type === 'mention') {
      const value = text.slice(entity.offset, entity.offset + entity.length)
      if (value.toLowerCase() === `@${bot.username}`.toLowerCase()) return true
    }
    if (entity.type === 'text_mention' && entity.user && String(entity.user.id) === bot.id) return true
  }
  const replyFrom = message.reply_to_message?.from
  return replyFrom !== undefined && String(replyFrom.id) === bot.id
}

export const TELEGRAM_BOOTSTRAP_COMMANDS = ['id', 'start'] as const
export type TelegramBootstrapCommand = typeof TELEGRAM_BOOTSTRAP_COMMANDS[number]

/**
 * Returns the bootstrap command when a human's message text is a bare `/id` or `/start`
 * (optionally addressed to this bot as `/id@username`); anything else is not a bootstrap command.
 */
export function telegramBootstrapCommand(message: TelegramMessage, bot: TelegramBot): TelegramBootstrapCommand | undefined {
  const from = message.from
  if (!from || from.is_bot === true || String(from.id) === bot.id) return undefined
  const text = message.text?.trim()
  if (!text) return undefined
  const match = /^\/(id|start)(?:@([A-Za-z0-9_]+))?$/i.exec(text)
  if (!match) return undefined
  const command = match[1]!.toLowerCase() as TelegramBootstrapCommand
  const addressee = match[2]
  if (addressee !== undefined && addressee.toLowerCase() !== bot.username.toLowerCase()) return undefined
  return command
}

/** Static plain-text reply with the chat, topic and sender ids for configuring the Source. */
export function telegramBootstrapReply(message: TelegramMessage): string {
  const chatId = String(message.chat.id)
  const topicId = message.message_thread_id === undefined ? 'none' : String(message.message_thread_id)
  const senderId = message.from === undefined ? 'unknown' : String(message.from.id)
  return `Chat id: ${chatId}\nTopic id: ${topicId}\nSender id: ${senderId}`
}

/** Converts a Telegram message into a Trigger; the bot's own messages and content-less messages produce none. */
export function telegramTrigger(message: TelegramMessage, bot: TelegramBot, threadId: string): Trigger | undefined {
  const from = message.from
  if (!from) return undefined
  const actorId = String(from.id)
  if (actorId === bot.id) return undefined
  const text = message.text ?? message.caption ?? ''
  if (!text.trim()) return undefined
  const chatId = String(message.chat.id)
  const messageId = String(message.message_id)
  const direct = message.chat.type === 'private'
  const mentioned = direct ? false : telegramMentions(message, bot)
  const topicId = message.message_thread_id === undefined ? undefined : String(message.message_thread_id)
  const replyTo = message.reply_to_message === undefined ? undefined : String(message.reply_to_message.message_id)
  const ms = message.date * 1000
  if (!Number.isFinite(ms) || ms < -8.64e15 || ms > 8.64e15) return undefined
  const at = new Date(ms).toISOString()
  return {
    id: telegramTriggerId(chatId, messageId),
    source: SOURCE,
    threads: [{ source: SOURCE, id: threadId }],
    actor: { source: SOURCE, id: actorId },
    human: from.is_bot !== true,
    ...(direct ? { addressed: 'direct' as const } : mentioned ? { addressed: 'mention' as const } : {}),
    at,
    text,
    channel: telegramChannel(threadId, chatId, messageId, { ...(direct ? { direct: true } : {}), ...(topicId ? { topicId } : {}) }),
    meta: {
      chatId, messageId, threadId, direct, mentioned,
      ...(topicId ? { topicId } : {}),
      ...(replyTo ? { replyToMessageId: replyTo } : {}),
    },
  }
}

/** Stores one message-to-Thread row in the bounded family; each mapping is one KV row, not one large JSON document. */
export function rememberTelegramMessage(state: TelegramState, chatId: string, messageId: string, entry: TelegramThreadEntry): void {
  state.set(KV.telegram.thread(chatId, messageId), entry)
}

/** The Trigger id of the message this Trigger replies to, when Telegram supplied a reply. */
export function telegramParentTriggerId(trigger: Trigger): string | undefined {
  if (trigger.source !== SOURCE) return undefined
  const { chatId, replyToMessageId } = trigger.meta
  return typeof chatId === 'string' && typeof replyToMessageId === 'string' ? telegramTriggerId(chatId, replyToMessageId) : undefined
}

/** Returns the Telegram message id in a Channel address when it is usable as a reply target. */
export const telegramAddressIds = (address: Record<string, string>): { chatId: string; messageId: string; topicId?: string } | undefined => {
  const { chatId, messageId, topicId } = address
  if (!chatId || !/^-?\d+$/.test(chatId) || !messageId || !/^\d+$/.test(messageId)) return undefined
  if (topicId !== undefined && !/^\d+$/.test(topicId)) return undefined
  return { chatId, messageId, ...(topicId === undefined ? {} : { topicId }) }
}
