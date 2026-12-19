/** Telegram polling loop, update ingestion, offset persistence and bounded message-thread retention. */
import { setTimeout as delay } from 'node:timers/promises'
import type { Trigger } from '../core/index.ts'
import { KV } from '../kv.ts'
import { health, type SourceContext } from './host.ts'
import { telegramGone } from './telegram-channel.ts'
import { getChatLabel, getMe, getUpdates, sendMessage, type FetchLike } from './telegram-api.ts'
import { SOURCE, TelegramConfigSchema, type TelegramBot, type TelegramConfig } from './telegram-config.ts'
import {
  TelegramMessageSchema, telegramBootstrapCommand, telegramBootstrapReply, telegramThreadForMessage, telegramThreadKey,
  telegramTrigger, type TelegramThreadEntry,
} from './telegram-trigger.ts'

export const THREAD_TTL_MS = 30 * 24 * 3600_000
export const THREAD_CAP = 50_000
export const SWEEP_INTERVAL_MS = 3600_000
export const SOURCE_POLL_RETRY_MS = 60_000
export const MALFORMED_COOLDOWN_THRESHOLD = 3

/** An update or getUpdates response whose shape makes advancing the offset unsafe. */
export class TelegramMalformedError extends Error {
  constructor(message: string) { super(message); this.name = 'TelegramMalformedError' }
}

export interface TelegramDeps {
  resolveToken: (ref: string) => Promise<string | undefined>
  fetch: FetchLike
  apiBase?: string
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  delay(ms, undefined, { signal }).then(() => {}, () => {})

/** Backoff for consecutive polling failures: 1s after a successful/long run, doubling to 60s. */
export const telegramRetry = (previous: number | undefined, ranMs: number): number =>
  previous === undefined || ranMs >= 60_000 ? 1000 : Math.min(previous * 2, 60_000)

/** Whether a Thread must keep its message mappings: it has pending work or a non-ended Ticket, or an open Ticket names it. */
export function telegramThreadActive(ctx: SourceContext, threadId: string): boolean {
  const threadKey = telegramThreadKey(threadId)
  const thread = ctx.threads.get(threadKey)
  if (thread && (thread.pending.length > 0 || thread.evaluating !== undefined)) return true
  if (thread?.subscriptions.some(id => { const ticket = ctx.tickets.get(id); return ticket !== undefined && ticket.ended === undefined })) return true
  return ctx.tickets.open().some(ticket => ticket.channels.some(channel => channel.thread === threadKey)
    || ticket.follows?.some(follow => follow.thread === threadKey) === true)
}

/** Evicts expired/capped inactive message mappings row by row; active/pending Thread mappings are never evicted. */
export function sweepTelegramThreads(ctx: SourceContext, now = Date.now(), cap = THREAD_CAP): { removed: number; kept: number; protected: number } {
  const keys = ctx.state.keys(KV.telegram.thread)
  if (!keys.length) return { removed: 0, kept: 0, protected: 0 }
  // One snapshot of open Tickets and one state read per distinct Thread keeps the sweep O(rows + Threads), not O(rows × Tickets).
  const entries: { key: typeof keys[number]; entry: TelegramThreadEntry }[] = []
  const threadIds = new Set<string>()
  for (const key of keys) {
    const entry = ctx.state.get(key)
    if (!entry) continue
    entries.push({ key, entry })
    threadIds.add(entry.threadId)
  }
  const openTickets = ctx.tickets.open()
  const openIds = new Set(openTickets.map(ticket => ticket.id))
  const protectedThreads = new Set<string>()
  const protectKey = (thread: string) => {
    if (thread.startsWith(`${SOURCE}:`)) protectedThreads.add(thread.slice(SOURCE.length + 1))
  }
  for (const ticket of openTickets) {
    for (const channel of ticket.channels) protectKey(channel.thread)
    for (const follow of ticket.follows ?? []) protectKey(follow.thread)
  }
  for (const threadId of threadIds) {
    if (protectedThreads.has(threadId)) continue
    const thread = ctx.threads.get(telegramThreadKey(threadId))
    if (thread && (thread.pending.length > 0 || thread.evaluating !== undefined
      || thread.subscriptions.some(id => openIds.has(id)))) protectedThreads.add(threadId)
  }
  const candidates: { key: typeof keys[number]; entry: TelegramThreadEntry }[] = []
  const expired: typeof keys = []
  let protectedCount = 0
  for (const { key, entry } of entries) {
    if (protectedThreads.has(entry.threadId)) { protectedCount += 1; continue }
    const at = Date.parse(entry.at)
    if (!Number.isFinite(at) || now - at > THREAD_TTL_MS) { expired.push(key); continue }
    candidates.push({ key, entry })
  }
  const allowed = Math.max(0, cap - protectedCount)
  const toRemove: typeof keys = [...expired]
  let keptCandidates = candidates
  if (candidates.length > allowed) {
    candidates.sort((a, b) => Date.parse(a.entry.at) - Date.parse(b.entry.at))
    const drop = candidates.length - allowed
    toRemove.push(...candidates.slice(0, drop).map(item => item.key))
    keptCandidates = candidates.slice(drop)
  }
  if (toRemove.length) ctx.atomic(() => { for (const key of toRemove) ctx.state.set(key, undefined) })
  return { removed: toRemove.length, kept: protectedCount + keptCandidates.length, protected: protectedCount }
}

/** Processes a getUpdates result sequentially, persisting `update_id + 1` only after receive or a documented skip. */
export async function processTelegramUpdates(ctx: SourceContext, updates: unknown, bot: TelegramBot, deps: TelegramDeps): Promise<{ received: number; skipped: number }> {
  if (!Array.isArray(updates)) throw new TelegramMalformedError('Telegram getUpdates response is not an array')
  let received = 0
  let skipped = 0
  const now = deps.now ?? Date.now
  for (const raw of updates) {
    if (typeof raw !== 'object' || raw === null || !Number.isSafeInteger((raw as { update_id?: unknown }).update_id)) {
      throw new TelegramMalformedError('Telegram update has no readable update_id')
    }
    const update = raw as { update_id: number; message?: unknown }
    const advance = () => { ctx.state.set(KV.telegram.offset, update.update_id + 1) }
    if (typeof update.message !== 'object' || update.message === null) { advance(); skipped += 1; continue }
    const parsed = TelegramMessageSchema.safeParse(update.message)
    if (!parsed.success) { advance(); skipped += 1; continue }
    const message = parsed.data
    if (telegramBootstrapCommand(message, bot)) {
      const config = ctx.config<TelegramConfig>(SOURCE) ?? TelegramConfigSchema.parse({})
      const token = await deps.resolveToken(config.tokenEnv)
      if (!token) throw new Error(`Telegram bot credential ${config.tokenEnv} is not set`)
      const chatId = String(message.chat.id)
      const topicId = message.message_thread_id === undefined ? undefined : String(message.message_thread_id)
      try {
        await sendMessage(token, {
          chatId, text: telegramBootstrapReply(message), ...(topicId ? { topicId } : {}),
        }, { fetch: deps.fetch, ...(deps.apiBase ? { apiBase: deps.apiBase } : {}) })
      } catch (error) {
        if (!telegramGone(error)) throw error
        advance()
        continue
      }
      advance()
      continue
    }
    const threadId = telegramThreadForMessage(message, (chatId, messageId) => ctx.state.get(KV.telegram.thread(chatId, messageId)))
    const trigger: Trigger | undefined = telegramTrigger(message, bot, threadId)
    if (!trigger) { advance(); skipped += 1; continue }
    // A transient receive failure must leave the offset untouched so the same update is retried.
    await ctx.receive(trigger)
    const chatId = String(message.chat.id)
    const messageId = String(message.message_id)
    ctx.atomic(() => {
      ctx.state.set(KV.telegram.thread(chatId, messageId), { threadId, triggerId: trigger.id, at: new Date(now()).toISOString() })
      ctx.state.set(KV.telegram.offset, update.update_id + 1)
    })
    received += 1
  }
  return { received, skipped }
}

/** Refreshes configured chat labels through getChat and stores them in the shared Source labels family. */
export async function refreshTelegramLabels(ctx: SourceContext,
  options: { fetch?: FetchLike; apiBase?: string; signal?: AbortSignal } = {}): Promise<Record<string, string>> {
  const config = ctx.config<TelegramConfig>(SOURCE)
  if (!config || !config.chats.length) return {}
  const token = await ctx.commands.credential(config.tokenEnv)
  if (!token) throw new Error(`Telegram bot credential ${config.tokenEnv} is not set`)
  const names: Record<string, string> = { ...ctx.state.get(KV.sources.labels(SOURCE)) }
  for (const chat of config.chats) {
    try {
      names[chat.chatId] = await getChatLabel(token, chat.chatId, {
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.apiBase ? { apiBase: options.apiBase } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } catch {
      names[chat.chatId] = names[chat.chatId] ?? chat.name ?? chat.chatId
    }
  }
  ctx.state.set(KV.sources.labels(SOURCE), names)
  return names
}

/** Runs the Telegram long-poll loop while the Source is enabled; credentials are re-resolved per operation/poll. */
export async function runTelegram(ctx: SourceContext, deps: TelegramDeps, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!ctx.configured()) { ctx.report('telegram', health('paused', 'setupPending')); return }
  const sleep = deps.sleep ?? defaultSleep
  const now = deps.now ?? Date.now
  let token: string | undefined
  let bot: TelegramBot | undefined
  let failures = 0
  let retry: number | undefined
  let lastSweep = 0
  while (!signal.aborted) {
    const config = ctx.config<TelegramConfig>(SOURCE)
    if (!config) {
      bot = undefined; token = undefined; failures = 0; retry = undefined
      ctx.report('telegram', health('paused', 'sourceOff'))
      await sleep(5000, signal)
      continue
    }
    if (now() - lastSweep >= SWEEP_INTERVAL_MS) {
      sweepTelegramThreads(ctx, now())
      lastSweep = now()
    }
    const started = now()
    try {
      const resolved = await deps.resolveToken(config.tokenEnv)
      if (!resolved) {
        bot = undefined; token = undefined; failures = 0; retry = undefined
        ctx.report('telegram', health('paused', 'telegramCredentialUnset', { ref: config.tokenEnv }))
        await sleep(5000, signal)
        continue
      }
      if (resolved !== token) { token = resolved; bot = undefined }
      if (!bot) {
        bot = await getMe(token, { fetch: deps.fetch, ...(deps.apiBase ? { apiBase: deps.apiBase } : {}), signal })
      }
      const offset = ctx.state.get(KV.telegram.offset)
      const updates = await getUpdates(token, { ...(offset === undefined ? {} : { offset }), timeout: config.pollTimeoutSeconds }, {
        fetch: deps.fetch, ...(deps.apiBase ? { apiBase: deps.apiBase } : {}), signal,
      })
      const result = await processTelegramUpdates(ctx, updates, bot, deps)
      failures = 0; retry = undefined
      const count = ctx.state.keys(KV.telegram.thread).length
      const skipped = result.skipped ? `; skipped ${result.skipped} unsupported updates` : ''
      const cap = count > THREAD_CAP ? `; message map has ${count} entries (cap ${THREAD_CAP})` : ''
      ctx.report('telegram', { state: 'ready', detail: `Listening as @${bot.username}${skipped}${cap}`, at: new Date(now()).toISOString() })
      if (config.pollTimeoutSeconds === 0 && !signal.aborted) await sleep(1000, signal)
    } catch (error) {
      if (signal.aborted) break
      failures += 1
      const message = error instanceof Error ? error.message : String(error)
      ctx.report('telegram', health('error', 'pollFailures', { count: String(failures), error: message }))
      const wait = telegramRetry(retry, now() - started)
      retry = wait
      await sleep(error instanceof TelegramMalformedError && failures >= MALFORMED_COOLDOWN_THRESHOLD ? SOURCE_POLL_RETRY_MS : wait, signal)
    }
  }
}
