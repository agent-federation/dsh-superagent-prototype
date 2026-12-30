/**
 * What became of a webhook wake (#369): the retry rounds that follow it, the periodic round that keeps polling no
 * matter what wakes it, and the trail of wakes that found nothing. A wake only brings reads forward, so this module
 * never reads GitHub, builds a Trigger or touches the ingress; it says when the poller looks and what it saw, and the
 * poller itself does the looking (docs/018-github-webhooks.md §6).
 */
import { KV } from '../kv.ts'
import type { SourceContext } from './host.ts'
import { pause } from './poll.ts'
import type { WakeFamily } from './github-webhook.ts'

/** Rounds a wake that finds nothing runs before it gives up: the wake itself is the first one. */
export const WAKE_RETRY_ROUNDS = 4
/** Delay before the second round of a wake; each later delay doubles it, so a wake settles within half a minute. */
export const WAKE_RETRY_FIRST_MS = 3000
/** Delay before each retry round of a wake, in order: the notification can lag the event it announces by a second or two. */
export const WAKE_RETRY_MS: readonly number[] = [WAKE_RETRY_FIRST_MS, WAKE_RETRY_FIRST_MS * 2, WAKE_RETRY_FIRST_MS * 4]
/** Longest series of wake lines the trail keeps; the oldest fall off, so an absence stays a gap in a series. */
export const WAKE_TRAIL_RECORDS = 100
/** Longest detail the trail may put on the `github` health entry, so the entry stays readable in the panel. */
export const WAKE_DETAIL_MAX = 240

/** What one round of a wake found among the families the wake pointed at. */
export interface WakeFindings { notifications?: number; repository?: number }
/**
 * The families whose reads answer with what they found: the notification stream and the repository streams. A wake that
 * points at nothing else has a countable round.
 */
const COUNTED: ReadonlySet<WakeFamily> = new Set(['notifications', 'repository'])
/**
 * The countable families of `wake`: a `threads` wake, the common `pull_request` case, is judged by its other families.
 */
export const wakeCounted = (wake: readonly WakeFamily[]): WakeFamily[] => wake.filter(family => COUNTED.has(family))
/**
 * True when the round ran a counted family of `wake` and every one of them found nothing. A `threads` step reports no count
 * yet, so a `pull_request` wake is judged by the families beside its threads, and a wake that points at threads alone is not
 * judged at all: it runs one round and records no absence rather than retrying blindly. Such a wake is not lost meanwhile,
 * because the periodic round runs regardless and `pollTicketBranches` reads every open Ticket's branch on it. A family the
 * round did not run (its read failed) is not judged either, so a failure is never mistaken for a wake that found nothing.
 */
export function wakeFoundNothing(findings: WakeFindings | undefined, wake: readonly WakeFamily[]): boolean {
  const counted = wakeCounted(wake)
  if (!findings || !counted.length) return false
  return counted.every(family => family === 'notifications' ? findings.notifications === 0 : findings.repository === 0)
}
/** Joins the trail lines into one entry detail, keeping the newest lines when all of them would exceed `WAKE_DETAIL_MAX`. */
export function wakeDetail(lines: readonly string[]): string {
  const all = lines.join('; ')
  if (all.length <= WAKE_DETAIL_MAX) return all
  const kept: string[] = []
  for (const line of [...lines].reverse()) {
    const next = [line, ...kept].join('; ')
    if (next.length > WAKE_DETAIL_MAX - 2) break
    kept.unshift(line)
  }
  return `…; ${kept.join('; ')}`
}
/**
 * Appends one line to the wake trail, keeping the newest `WAKE_TRAIL_RECORDS`, and answers the trail.
 * @returns the whole trail, oldest first.
 */
export function recordWake(ctx: SourceContext, line: string): string[] {
  return ctx.atomic(() => {
    const lines = [...ctx.state.get(KV.github.wakes) ?? [], line].slice(-WAKE_TRAIL_RECORDS)
    ctx.state.set(KV.github.wakes, lines)
    return lines
  })
}
/** The wake trail as it stands, oldest first. */
export function emptyWakes(ctx: SourceContext): string[] { return [...ctx.state.get(KV.github.wakes) ?? []] }
/** One wake, as the loop follows it from its first round to the wake's end. */
export interface WakeTrail {
  /** The families the wake pointed at; empty for a wake that asked for the whole round. */
  families: readonly WakeFamily[]
  /** When the wake arrived, as the hint stamped it; absent for a wake without a stamp. */
  at: string
  /** When the loop first looked; absent while it has not looked. */
  looked?: string
  /** Every look of this wake, in order. */
  looks: string[]
}
/**
 * The rounds one wake runs, and the line it leaves when they all find nothing: the first runs the families the wake
 * pointed at, and each of the next `WAKE_RETRY_MS.length` runs that many milliseconds later while those families keep
 * reporting nothing, stopping as soon as one finds work. A wake that pointed at no family (the whole round) runs one
 * round, like a call without a hint. A round that threw is not a wake that found nothing: the loop reports its failure,
 * and the wake ends there, the trail saying its rounds failed.
 */
export async function followWake(ctx: SourceContext, trail: WakeTrail,
  round: (families: readonly WakeFamily[]) => Promise<WakeFindings | undefined>, signal: AbortSignal, now: () => number = Date.now): Promise<void> {
  // A wake that points at no countable family has nothing to judge its rounds by: it runs one round, like a call without a hint.
  const retry = wakeCounted(trail.families).length ? Math.min(WAKE_RETRY_ROUNDS, WAKE_RETRY_MS.length + 1) : 1
  const stamp = (): string => new Date(now()).toISOString()
  try {
    for (let index = 0; index < retry; index += 1) {
      if (index) await pause(WAKE_RETRY_MS[index - 1]!, signal)
      if (signal.aborted) return
      const looked = stamp()
      trail.looked ??= looked
      trail.looks.push(looked)
      // Every round of a wake reads it in its normal order but those families first: the round after the wake re-reads
      // them, so the notification it announced is taken in as soon as GitHub has created it.
      const families = trail.families
      const findings = await round(families)
      if (signal.aborted) return
      if (!wakeFoundNothing(findings, families)) return
    }
    const lines = recordWake(ctx, wakeLine(trail))
    ctx.report('github', { state: 'ready', detail: wakeDetail(lines), at: trail.looked })
  } catch (error) {
    if (!signal.aborted) recordWake(ctx, `wake received ${instant(trail.at)}, looked ${instant(trail.looked)}, and its rounds then failed`)
  }
}
/** An instant as the trail writes it: the ISO form, with the milliseconds it was stamped at. */
const instant = (value: string | undefined): string => {
  const at = Date.parse(value ?? '')
  return Number.isFinite(at) ? new Date(at).toISOString() : 'never'
}
/** The trail line of a wake that found nothing: when it was received, when it looked, and that there was nothing to find. */
export function wakeLine(trail: Pick<WakeTrail, 'at' | 'looked' | 'looks'>): string {
  const [first, ...rest] = trail.looks
  return `wake received ${instant(trail.at)}, looked ${instant(first ?? trail.looked)}${rest.length ? `, retried ${rest.map(look => instant(look)).join(', ')}` : ''}, found nothing`
}
