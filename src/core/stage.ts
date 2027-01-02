/** Ticket stage classification, retry eligibility and continue eligibility (docs/003). */
import { latestAssignment, waitsForPerson, type Ticket } from './model.ts'

/** High-level execution stage of a ticket: waiting on a person, actively working or queued, idle between turns, or ended. */
export type TicketStage = { stage: 'person'; action: 'delivery' | 'answer' | 'review' | 'blocked' | 'failed' | 'interrupted' | 'stalled' | 'timed_out' }
  | { stage: 'working'; action?: 'queued' } | { stage: 'idle' } | { stage: 'ended' }

/** Classifies a ticket's stage; the rules follow the table in docs/003 in order, where the first matching row wins. */
export function ticketStage(ticket: Ticket): TicketStage {
  if (ticket.ended) return { stage: 'ended' }
  if (ticket.delivery) return { stage: 'person', action: 'delivery' }
  if (ticket.attention) return { stage: 'person', action: 'answer' }
  const assignment = latestAssignment(ticket)
  const report = assignment?.report?.state
  if (report === 'ready') return { stage: 'person', action: 'review' }
  // A human follow-up after a blocked, failed or bounded-out report returns the ticket to the executor (#374).
  if ((report === 'blocked' || report === 'failed' || report === 'stalled' || report === 'timed_out') && waitsForPerson(ticket)) {
    return { stage: 'person', action: report }
  }
  // A restart recorded its Assignment interrupted: the Ticket is open and idle, waiting for a person to start it again.
  if (assignment?.state === 'ended' && assignment.endedReason === 'interrupted') return { stage: 'person', action: 'interrupted' }
  if (!assignment || assignment.state === 'pending') return { stage: 'working', action: 'queued' }
  if (report === 'waiting' || assignment.state === 'ended') return { stage: 'idle' }
  return { stage: 'working' }
}

/** True when an open ticket waits on a blocked, failed or bounded-out report without a newer human follow-up, or has a failed input delivery. */
export function canRetry(ticket: Ticket): boolean {
  return !ticket.ended && (waitsForPerson(ticket) || !!ticket.delivery)
}

/**
 * The states a `continue` may resume from (`#394`): a worker paused mid-work (`waiting`), or was blocked or bounded out of its
 * turn (`blocked`, `stalled`, `timed_out`). `failed` stays `retry`'s, and a turn that did not survive a restart keeps its
 * `interrupted` Assignment untouched.
 */
export const CONTINUABLE: readonly string[] = ['waiting', 'blocked', 'stalled', 'timed_out']
/** How many times a Ticket may be continued without a new report that changes its state (`#394`): a setting defaults to it. */
export const CONTINUE_BOUND = 2
/**
 * The report a `continue` would resume from: the latest one an Assignment of this Ticket made, when the Ticket is open and may
 * be continued at all. It is `undefined` for a Ticket that has ended, reported `failed` (which is `retry`'s), is still working on
 * a turn, or was ended by a restart (`interrupted`).
 */
export function continuable(ticket: Ticket): { state: string; at: string; summary: string } | undefined {
  if (ticket.delivery) return undefined
  const assignment = latestAssignment(ticket)
  const report = assignment?.report
  if (!assignment || assignment.state !== 'running' || !report || !CONTINUABLE.includes(report.state)) return undefined
  // A person's message after the report began a turn of its own, so the worker is not paused where it stopped.
  const busy = ticket.inputs.some(input => input.kind === 'trigger' && input.human && !input.context && input.at > report.at)
  return busy ? undefined : report
}
/**
 * How many `continue`s this Ticket has spent without a report that changed its state since: a worker that keeps pausing for
 * the same reason spends the bound, and a report of another state, such as `progress`, starts the count again after it.
 */
export function continuesSpent(ticket: Ticket): number {
  let spent = 0
  // Newest first, so the walk stops at the report that ended the stay the continues before it belonged to. The list is copied:
  // `reverse` in place would reorder the stored Assignments.
  for (const assignment of [...ticket.assignments].reverse()) {
    if (assignment.endedReason === 'continued') spent++
    // A report that is none of a continued state changes the ticket since: the count starts over after it.
    if (assignment.report && !CONTINUABLE.includes(assignment.report.state)) break
  }
  return spent
}
