/** Telegram outbound Channel: conservative UTF-16 splitting, Bot API sending, permanent-error handling and links. */
import type { OutboundMessage } from '../core/index.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { sendMessage, TelegramError, type FetchLike } from './telegram-api.ts'
import { TelegramConfigSchema, type TelegramConfig } from './telegram-config.ts'
import { rememberTelegramMessage, telegramAddressIds, telegramTriggerId, type TelegramState } from './telegram-trigger.ts'

/** Conservative UTF-16 budget: Telegram documents 4096 characters after entity parsing; a UTF-16 length <= 4096 is always safe. */
export const TELEGRAM_TEXT_BUDGET = 4096

/**
 * Splits text into chunks whose UTF-16 length is at most `budget`, preserving grapheme clusters where possible and never
 * splitting a surrogate pair. The concatenation of the chunks is exactly the input text.
 */
export function splitTelegramText(text: string, budget = TELEGRAM_TEXT_BUDGET): string[] {
  if (text.length === 0) return []
  if (text.length <= budget) return [text]
  const chunks: string[] = []
  let current = ''
  const push = () => { if (current.length) { chunks.push(current); current = '' } }
  const addGrapheme = (segment: string) => {
    if (segment.length > budget) {
      // A single grapheme can exceed the budget (pathological combining/ZWJ text): fall back to code points.
      for (const codePoint of segment) {
        if (current.length + codePoint.length > budget) push()
        current += codePoint
      }
      return
    }
    if (current.length + segment.length > budget) push()
    current += segment
  }
  if (typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    for (const { segment } of segmenter.segment(text)) addGrapheme(segment)
  } else {
    for (const codePoint of text) addGrapheme(codePoint)
  }
  push()
  return chunks
}

/** True when Telegram reports the destination can never accept this reply; transient failures stay retryable. */
export function telegramGone(error: unknown): boolean {
  if (!(error instanceof TelegramError)) return false
  if (error.code === 403) return true
  return error.code === 400 && /(chat not found|bot was blocked|user is deactivated|peer_id_invalid|message thread not found|chat_write_forbidden|not enough rights)/i.test(error.message)
}

export interface TelegramSendOptions {
  config?: () => TelegramConfig | undefined
  state?: () => TelegramState | undefined
  fetch?: FetchLike
  apiBase?: string
  now?: () => number
  signal?: AbortSignal
}

/** Sends an OutboundMessage as one or more plain-text Telegram messages and remembers their ids for reply-thread mapping. */
export async function sendTelegram(host: Pick<SourceContext, 'commands'>, message: OutboundMessage,
  options: TelegramSendOptions = {}): Promise<'sent' | 'gone'> {
  const ids = telegramAddressIds(message.channel.address)
  if (!ids) throw new Error('Missing or invalid Telegram reply target')
  const config = options.config?.() ?? TelegramConfigSchema.parse({})
  const token = await host.commands.credential(config.tokenEnv)
  if (!token) throw new Error(`Telegram bot credential ${config.tokenEnv} is not set`)
  const chunks = splitTelegramText(message.text)
  if (!chunks.length) throw new Error('Missing Telegram reply text')
  const threadId = message.channel.thread.startsWith('telegram:') ? message.channel.thread.slice('telegram:'.length) : message.channel.thread
  let previous: string | undefined
  try {
    for (const [index, text] of chunks.entries()) {
      const replyTo = index === 0 ? ids.messageId : previous
      const sent = await sendMessage(token, {
        chatId: ids.chatId, text,
        ...(replyTo ? { replyToMessageId: replyTo } : {}),
        ...(ids.topicId ? { topicId: ids.topicId } : {}),
      }, { ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.apiBase ? { apiBase: options.apiBase } : {}),
        ...(options.signal ? { signal: options.signal } : {}) })
      previous = sent
      const state = options.state?.()
      if (state) rememberTelegramMessage(state, ids.chatId, sent, { threadId, at: new Date(options.now?.() ?? Date.now()).toISOString() })
    }
  } catch (error) {
    if (telegramGone(error)) return 'gone'
    throw error
  }
  return 'sent'
}

/** Links a Telegram address to its message when the chat id is a supergroup whose internal link can be formed. */
export const telegramLink = (address: Record<string, string>, _links: ChannelLinks): ChannelLink => ({
  url: address.chatId?.startsWith('-100') && address.messageId
    ? `https://t.me/c/${address.chatId.slice(4)}/${address.messageId}` : '',
  label: { zh: 'Telegram 消息', en: 'Telegram message' },
  ...address.chatId && address.messageId ? { triggerId: telegramTriggerId(address.chatId, address.messageId) } : {},
})
