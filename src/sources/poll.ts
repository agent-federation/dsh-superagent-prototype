/** Shared polling helpers for subscribed threads, overlap-safe cursors, and timer-friendly delays. */
import { liveTicket, type Thread } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { SourceContext } from './host.ts'

/** How long a subscribed Thread with no live Ticket continues to be polled after its last Trigger or Ticket end. */
export const POLL_HORIZON_MS = 14 * 24 * 3600_000
/** How long after its last activity a subscribed Thread keeps the active polling pace. */
export const ACTIVE_WINDOW_MS = 48 * 3600_000
/** Delay between polls of a subscribed Thread active within `ACTIVE_WINDOW_MS`. */
export const ACTIVE_POLL_MS = 5 * 60_000
/** Delay between polls of a dormant subscribed Thread still within `POLL_HORIZON_MS`. */
export const DORMANT_POLL_MS = 60 * 60_000
/** Polling pace of a subscribed Thread: every round while a live Ticket follows it, active, or dormant. */
export type PollTier = 'live' | 'active' | 'dormant'
/**
 * Tier of a subscribed Thread at `now`: `'live'` while any subscribed Ticket is live, `'active'` for
 * `ACTIVE_WINDOW_MS` after its latest activity (last Trigger, creation, or subscribed Ticket end), then
 * `'dormant'` until `POLL_HORIZON_MS` ends.
 */
export function pollTier(ctx: SourceContext, thread: Thread, now = Date.now()): PollTier | undefined {
  const tickets = thread.subscriptions.map(id => ctx.tickets.get(id))
  if (tickets.some(ticket => !!ticket && liveTicket(ticket))) return 'live'
  const times = [thread.lastAt ?? thread.createdAt, ...tickets.map(ticket => ticket?.ended?.at ?? '')]
    .map(Date.parse).filter(Number.isFinite)
  const activity = times.length ? Math.max(...times) : Number.NEGATIVE_INFINITY
  const age = now - activity
  if (!(age < POLL_HORIZON_MS)) return undefined
  return age < ACTIVE_WINDOW_MS ? 'active' : 'dormant'
}
/** True when a subscribed thread has a live ticket or recent activity/completion within `POLL_HORIZON_MS`. */
export function polled(ctx: SourceContext, thread: Thread, now = Date.now()): boolean {
  return pollTier(ctx, thread, now) !== undefined
}
/** Minimum interval between polls of a tier: none for a live Ticket, five minutes while active, an hour when dormant. */
export function pollInterval(tier: PollTier): number {
  return tier === 'live' ? 0 : tier === 'active' ? ACTIVE_POLL_MS : DORMANT_POLL_MS
}
/** True when a poll of `tier` is due at `now`, given its previous poll time; a live Ticket is always due. */
function due(tier: PollTier, lastPolled: number | undefined, now: number): boolean {
  return tier === 'live' || lastPolled === undefined || now - lastPolled >= pollInterval(tier)
}
/** True when a subscribed Thread is due to poll at `now`, given its previous poll time; a live Ticket is always due. */
export function pollDue(ctx: SourceContext, thread: Thread, lastPolled: number | undefined, now = Date.now()): boolean {
  const tier = pollTier(ctx, thread, now)
  return tier !== undefined && due(tier, lastPolled, now)
}
/** Steps a poll start timestamp back by 5 seconds so late-arriving remote events are not missed; deterministic trigger IDs deduplicate overlaps. */
export const cursorAt = (started: string): string => new Date(Date.parse(started) - 5000).toISOString()
/** Maximum independent per-reference reads in flight during one poll round (four, like the Effects delivery queue). */
export const POLL_CONCURRENCY = 4
/**
 * Runs independent reads with at most `limit` in flight, checking `stopped()` before starting each one. Tasks that fail
 * are expected to record their own failure; an unexpected rejection stops new work, waits for the in-flight reads, and
 * is rethrown once they settle.
 */
export async function bounded<T>(items: readonly T[], limit: number, stopped: () => boolean, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  let failure: { error: unknown } | undefined
  const worker = async (): Promise<void> => {
    while (!stopped() && !failure) {
      const index = next
      if (index >= items.length) return
      next += 1
      try { await run(items[index]!) }
      catch (error) { failure ??= { error } }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker))
  if (failure) throw failure.error
}
/**
 * Polls each subscribed Thread of `source` within its tier pace independently, with at most `concurrency` reads in
 * flight; records failures on the Thread as `pollError` (unless `stopped()`) and clears `pollError` on success. Each
 * poll attempt, including a failed one, is timestamped so active and dormant Threads are not read again before their
 * interval passes.
 */
export async function pollThreads(ctx: SourceContext, source: string, stopped: () => boolean, poll: (thread: Thread) => Promise<void>,
  skip: (thread: Thread) => boolean = () => false, now: () => number = Date.now, concurrency = 1): Promise<void> {
  const threads = ctx.threads.subscribed(source)
  if (stopped()) return
  const subscribed = new Set(threads.map(thread => thread.key))
  // Drop poll times of Threads this Source no longer subscribes to (unsubscribed or deleted); other Sources' stay.
  const recorded = new Set<string>()
  for (const key of ctx.state.keys(KV.poll.at)) {
    const record = key.slice(KV.poll.at.prefix.length)
    if (!record.startsWith(`${source}:`)) continue
    if (subscribed.has(record)) recorded.add(record)
    else ctx.state.set(key, undefined)
  }
  await bounded(threads, concurrency, stopped, async thread => {
    const at = now()
    const tier = pollTier(ctx, thread, at)
    if (!tier) {
      // Forget a Thread's pace once it leaves the horizon; a later resubscription starts fresh.
      if (recorded.has(thread.key)) ctx.state.set(KV.poll.at(thread.key), undefined)
      return
    }
    if (skip(thread)) return
    if (tier !== 'live') {
      const last = ctx.state.get(KV.poll.at(thread.key))
      if (!due(tier, last, at)) return
    }
    try {
      await poll(thread)
      if (!stopped()) ctx.threads.patch(thread.key, { pollError: undefined })
    } catch (error) {
      if (stopped()) return
      ctx.threads.patch(thread.key, { pollError: String(error) })
    } finally {
      // Live Tickets poll every round and ignore the pace, so recording them would only add writes.
      if (!stopped() && tier !== 'live') ctx.state.set(KV.poll.at(thread.key), at)
    }
  })
}
/** Waits `ms` or until `signal` aborts using global `setTimeout` so test fake timers can drive polling loops. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const stop = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
    signal.addEventListener('abort', stop, { once: true })
  })
}
