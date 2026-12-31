/**
 * The bound on one turn (#374). The installed DSH exposes no liveness for the runtime a Worker launched (`Agent.status` is the
 * wrapper, and the job registry holds DSH's own jobs), so a turn that stopped making progress can only be recognised by its
 * silence. Two bounds ask two different questions, and the silence one is asked first:
 *
 * - **silence**: the wrapper still runs, nothing appeared in the Session for the bound, and no shell job or subagent holds the
 *   turn. That is the shape of a hung wrapper, recorded `stalled`;
 * - **budget**: the turn has run for the bound since it began, recorded `timed_out`. Activity refreshes nothing here: a turn
 *   that never converges is cut however busy it looks.
 *
 * The watcher owns its timer. It is started once the turn's facts are recorded, swept on one cadence for every followed turn,
 * and never aborted by its own worker's status events: a wake of that worker is exactly what it must survive, and the momentary
 * `idle` DSH reports between a background job ending and the turn waking again is no stall. Nobody ends a turn twice: an ending
 * closes the watch, and an ending that finds no running turn changes nothing.
 *
 * A person's turn is never bounded: a message typed into a worker's Session, and the wait for one, is not work the runtime may cut.
 * A turn a person began is one their message began after this Assignment did; a message typed while the worker's own turn runs
 * reaches that turn and begins none.
 */
import type { Assignment } from '../core/index.ts'

/** The two bounds, in minutes, as the deployment configures them. */
export interface TurnBounds {
  /** How long a running turn may show nothing at all before it is recorded `stalled`. */
  readonly stallTimeoutMinutes: number
  /** How long a turn may run from its beginning, whatever it does, before it is recorded `timed_out`. */
  readonly turnTimeoutMinutes: number
}

/** The two outcomes the watcher ends a turn with; each is its own word in the report and the Ticket's stage. */
export type TurnBound = 'stalled' | 'timed_out'

/** What the watcher asks of the turns it follows, and what it does when a bound fires. */
export interface TurnSubject {
  /** The running turn of `ticketId`, or undefined once its Assignment ended or another took the Ticket. */
  readonly running: (ticketId: string) => Assignment | undefined
  /** Whether shell jobs or subagents of the Ticket's worker hold its turn: background work is never a stall. */
  readonly holds: (ticketId: string) => boolean
  /** When a person last typed a message into the Ticket's worker Session, as ISO time. */
  readonly personAt: (ticketId: string) => string | undefined
  /**
   * Ends the turn with the bound that fired: it records the end and the report in one transaction, so a completion racing it
   * sees an ended Assignment. Returns false when the turn was no longer running, and then changes nothing.
   */
  readonly end: (ticketId: string, assignment: Assignment, bound: TurnBound) => boolean
  /** How often the watcher looks, in milliseconds. */
  readonly intervalMs: number
  /** The clock the bounds are read against. */
  readonly now: () => number
  /** The watcher's own failure on one Ticket: recorded where a person can see it, and the watch kept for the next sweep. */
  readonly failed?: (ticketId: string, error: unknown) => void
  /** The deployment's bounds, read on each sweep so a saved setting applies to the turns that run now. */
  readonly bounds: () => TurnBounds
}

const minutes = (value: number): number => value * 60_000
const time = (value: string | undefined): number | undefined => {
  const at = value === undefined ? Number.NaN : Date.parse(value)
  return Number.isNaN(at) ? undefined : at
}
/** When the turn's last activity was recorded: the later of its beginning and the last message that reached it. */
export function turnActivity(assignment: Assignment): number | undefined {
  const began = time(assignment.turn?.turnAt) ?? time(assignment.startedAt) ?? time(assignment.createdAt)
  const spoke = time(assignment.turn?.turnMessageAt)
  if (began === undefined) return spoke
  return spoke === undefined ? began : Math.max(began, spoke)
}
/**
 * The earliest moment the turn can have begun: a turn of its own (`turnAt`), one a message began before the runtime recorded
 * the previous turn ending (`begunAt`), or the Assignment's start, which the launch's own message began. The budget counts from
 * the earliest, so a turn whose start the record only approximates is never given longer than it recorded.
 */
export function turnBegan(assignment: Assignment): number | undefined {
  const moments = [time(assignment.turn?.turnAt), time(assignment.turn?.begunAt), time(assignment.startedAt), time(assignment.createdAt)]
    .filter((at): at is number => at !== undefined)
  return moments.length ? Math.min(...moments) : undefined
}

/**
 * Waits on the silence bound and the turn budget of each followed turn. It holds a timer of its own, sweeps on the interval,
 * and subscribes to no Agent's status: what it reads is the stored turn facts and the worker's background work.
 */
export class TurnWatcher {
  private timer?: ReturnType<typeof setInterval>
  /** The Tickets whose running turn the watcher follows. */
  private readonly tickets = new Set<string>()
  /** The Tickets whose turn an ending is handling, so a sweep that overlaps it does not end it again. */
  private readonly ending = new Set<string>()
  constructor(private readonly subject: TurnSubject) {}

  /** Follows the Ticket's running turn from now on; idempotent, so a wake or a launch may call it again. */
  watch(ticketId: string): void {
    if (this.tickets.has(ticketId)) return
    this.tickets.add(ticketId)
    if (this.timer === undefined) {
      const timer = setInterval(() => { this.sweep() }, this.subject.intervalMs)
      timer.unref?.()
      this.timer = timer
    }
  }
  /** Stops following the Ticket: its turn ended, a person's turn began, or its Assignment ended. */
  forget(ticketId: string): void {
    this.tickets.delete(ticketId)
    this.ending.delete(ticketId)
    if (!this.tickets.size && this.timer !== undefined) { clearInterval(this.timer); this.timer = undefined }
  }
  /** Whether the watcher follows the Ticket's turn now. */
  watching(ticketId: string): boolean { return this.tickets.has(ticketId) }
  /** Stops every timer; a runtime that closes ends no turn of its own. */
  dispose(): void {
    this.tickets.clear(); this.ending.clear()
    if (this.timer !== undefined) { clearInterval(this.timer); this.timer = undefined }
  }
  /**
   * The bound the Ticket's running turn has passed, or undefined while it may run on. The silence bound is asked first: a turn
   * that showed nothing for it is `stalled` whatever its total time. Both bounds read the same clock.
   */
  passed(ticketId: string, assignment: Assignment, at: number): TurnBound | undefined {
    // Background work holds the turn.
    if (this.subject.holds(ticketId)) return undefined
    // A person's turn: one the person answered the worker in, which began after this Assignment did. A message typed while the
    // worker's own turn runs, such as the person's typing as a launch starts, is not one.
    const person = time(this.subject.personAt(ticketId))
    if (person !== undefined && person >= (time(assignment.startedAt) ?? time(assignment.createdAt) ?? 0)) return undefined
    const { stallTimeoutMinutes, turnTimeoutMinutes } = this.subject.bounds()
    // The silence bound: activity refreshes this one alone.
    const activity = turnActivity(assignment)
    if (activity !== undefined && at - activity >= minutes(stallTimeoutMinutes)) return 'stalled'
    // The budget: total time from the turn's beginning, which no activity refreshes.
    const began = turnBegan(assignment)
    return began !== undefined && at - began >= minutes(turnTimeoutMinutes) ? 'timed_out' : undefined
  }
  /**
   * One sweep of every followed turn. It runs on a timer, where a throw would end the process rather than one look: a ticket
   * whose facts cannot be read ends its watch there, and the other turns are swept as usual, so one bad record never stops
   * the bound on the rest.
   */
  sweep(): void {
    const at = this.subject.now()
    // A failure keeps the watch: one unreadable look must not drop the bound from a turn that is still running, and the next
    // sweep reads it again. What it does not do is stay silent — a bound the watcher could not read is a fact a person sees.
    for (const ticketId of [...this.tickets]) try { this.look(ticketId, at) }
    catch (error) { this.subject.failed?.(ticketId, error) }
  }
  /** The look at one followed turn: what has to hold, and the ending when a bound has passed. */
  private look(ticketId: string, at: number): void {
    const assignment = this.subject.running(ticketId)
    // An Assignment that ended or was replaced ends the look: nothing is left here for the watcher to bound.
    if (!assignment) { this.forget(ticketId); return }
    if (this.ending.has(ticketId)) return
    const bound = this.passed(ticketId, assignment, at)
    if (!bound) return
    // The watch ends with the ending, whether or not it found the turn still running: nothing feeds back into it.
    this.ending.add(ticketId)
    try { this.subject.end(ticketId, assignment, bound) }
    finally { this.forget(ticketId) }
  }
}
