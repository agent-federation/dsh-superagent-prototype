/** Minimal Telegram Bot API client: JSON calls, error classification, token redaction and getMe. */
import { z } from 'zod'
import type { TelegramBot, TelegramConfig } from './telegram-config.ts'

export const TELEGRAM_API_BASE = 'https://api.telegram.org'
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** One Bot API failure, carrying the API error code and optional retry_after without ever including the token. */
export class TelegramError extends Error {
  constructor(message: string, readonly code?: number, readonly retryAfter?: number) {
    super(message)
    this.name = 'TelegramError'
  }
}

/** Removes every occurrence of the bot token from a diagnostic string. */
export const redactTelegram = (text: string, token: string): string => token
  ? text.split(token).join('<redacted>').split(encodeURIComponent(token)).join('<redacted>')
  : text

const MeSchema = z.looseObject({ id: z.number().int(), is_bot: z.boolean(), username: z.string().min(1) })
const MessageResultSchema = z.looseObject({ message_id: z.number().int() })
const ChatSchema = z.looseObject({
  id: z.number().int(), type: z.string(), title: z.string().optional(), username: z.string().optional(), first_name: z.string().optional(),
})

function signalFor(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/** Removes trailing slashes without a backtracking regular expression. */
function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1
  return value.slice(0, end)
}

async function call<T>(
  fetchImpl: FetchLike,
  apiBase: string,
  token: string,
  method: string,
  body: Record<string, unknown> | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  const url = `${trimTrailingSlashes(apiBase)}/bot${token}/${method}`
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: signalFor(signal, timeoutMs),
    })
  } catch (error) {
    if (signal?.aborted) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new TelegramError(redactTelegram(`Telegram ${method} request failed: ${message}`, token))
  }
  let payload: unknown
  let text = ''
  try { text = await response.text() } catch { /* A body read failure is reported as a malformed response below. */ }
  try { payload = JSON.parse(text) } catch {
    throw new TelegramError(redactTelegram(`Telegram ${method} returned a non-JSON response (${response.status})`, token), response.status)
  }
  if (typeof payload !== 'object' || payload === null) {
    throw new TelegramError(redactTelegram(`Telegram ${method} returned a malformed response`, token), response.status)
  }
  const record = payload as Record<string, unknown>
  const parameters = typeof record.parameters === 'object' && record.parameters !== null ? record.parameters as Record<string, unknown> : undefined
  const retryAfter = typeof parameters?.retry_after === 'number' ? parameters.retry_after : undefined
  const errorCode = typeof record.error_code === 'number' ? record.error_code : undefined
  if (response.ok && record.ok === true) return record.result as T
  const code = errorCode ?? response.status
  const description = typeof record.description === 'string' ? record.description : 'request failed'
  throw new TelegramError(redactTelegram(`Telegram ${method}: ${description} (${code})`, token), code, retryAfter)
}

/** Calls getMe and returns the bot's numeric id and username as strings. */
export async function getMe(token: string, options: { fetch?: FetchLike; apiBase?: string; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<TelegramBot> {
  const result = await call<unknown>(options.fetch ?? fetch, options.apiBase ?? TELEGRAM_API_BASE, token, 'getMe', undefined,
    options.timeoutMs ?? 15_000, options.signal)
  const parsed = MeSchema.safeParse(result)
  if (!parsed.success || !parsed.data.is_bot) throw new TelegramError('Telegram getMe returned an unexpected response')
  return { id: String(parsed.data.id), username: parsed.data.username }
}

/** Probes getMe when a Telegram config and credential are available; returns undefined without a token. */
export async function resolveTelegramBot(config: TelegramConfig | undefined, resolveToken: (ref: string) => Promise<string | undefined>,
  options: { fetch?: FetchLike; apiBase?: string; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<TelegramBot | undefined> {
  if (!config) return undefined
  const token = await resolveToken(config.tokenEnv)
  if (!token) return undefined
  return getMe(token, options)
}

/** Long-polls getUpdates; the HTTP timeout includes the long-poll window plus a transport margin. */
export async function getUpdates(token: string, params: { offset?: number; timeout: number },
  options: { fetch?: FetchLike; apiBase?: string; signal?: AbortSignal } = {}): Promise<unknown> {
  const body = { timeout: params.timeout, allowed_updates: ['message'], ...(params.offset === undefined ? {} : { offset: params.offset }) }
  return call<unknown>(options.fetch ?? fetch, options.apiBase ?? TELEGRAM_API_BASE, token, 'getUpdates', body,
    params.timeout * 1000 + 10_000, options.signal)
}

/** Sends one plain-text message; returns Telegram's message id as a string. */
export async function sendMessage(token: string, body: { chatId: string; text: string; replyToMessageId?: string; topicId?: string },
  options: { fetch?: FetchLike; apiBase?: string; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
  const reply = body.replyToMessageId === undefined ? {} : {
    reply_parameters: { message_id: telegramInteger(body.replyToMessageId, 'reply message id'), allow_sending_without_reply: true },
  }
  const topic = body.topicId === undefined ? {} : { message_thread_id: telegramInteger(body.topicId, 'topic id') }
  const result = await call<unknown>(options.fetch ?? fetch, options.apiBase ?? TELEGRAM_API_BASE, token, 'sendMessage', {
    chat_id: body.chatId, text: body.text, link_preview_options: { is_disabled: true }, ...reply, ...topic,
  }, options.timeoutMs ?? 15_000, options.signal)
  const parsed = MessageResultSchema.safeParse(result)
  if (!parsed.success) throw new TelegramError('Telegram sendMessage returned an unexpected response')
  return String(parsed.data.message_id)
}

function telegramInteger(value: string, what: string): number {
  if (!/^-?\d+$/.test(value)) throw new TelegramError(`Invalid Telegram ${what}`)
  const number = Number(value)
  if (!Number.isSafeInteger(number)) throw new TelegramError(`Invalid Telegram ${what}`)
  return number
}

/** Reads a chat's display label through getChat, for the settings row chooser. */
export async function getChatLabel(token: string, chatId: string,
  options: { fetch?: FetchLike; apiBase?: string; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
  const result = await call<unknown>(options.fetch ?? fetch, options.apiBase ?? TELEGRAM_API_BASE, token, 'getChat',
    { chat_id: chatId }, options.timeoutMs ?? 15_000, options.signal)
  const parsed = ChatSchema.safeParse(result)
  if (!parsed.success) throw new TelegramError(`Telegram getChat returned an unexpected response for ${chatId}`)
  const chat = parsed.data
  return chat.title ?? (chat.username ? `@${chat.username}` : chat.first_name ?? String(chat.id))
}
