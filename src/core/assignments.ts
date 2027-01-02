/** What the Executor and its workers report about the Assignments that run tickets. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { latestAssignment, liveTicket, runningAssignment } from './model.ts'
import type { ReportState, Ticket } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Replies } from './replies.ts'
import { automatic, type Tickets } from './tickets.ts'

/** What an Assignment reports: a worker's report, or the Executor's own (`waiting` after an idle turn, `failed` after an error). */
export interface WorkerReport {
  state: ReportState
  summary: string
  /** Open question for a person: a string asks it, `null` clears an open one, and `undefined` keeps the current one. */
  question?: string | null
  /** The person's message whose request raised the question; routes the question to the channel where it was written. */
  askedBy?: string
  /** The person's question this report answers, which the worker thereby takes up; authorizes the main Session to send an answer reply. */
  answers?: string
}
const RECOVERY_NOTE = 'The host restarted during this ticket. Inspect the current worktree, git history and GitHub state before continuing. Do not repeat an already completed external operation. Finish the original assignment and report its status.'
/**
 * The states a `continue` may resume from (`#394`): a worker paused mid-work (`waiting`), or was blocked or bounded out of its
 * turn (`blocked`, `stalled`, `timed_out`). `failed` stays `retry`'s, and a turn that did not survive a restart keeps its
 * `interrupted` Assignment untouched.
 */
export const CONTINUABLE: readonly string[] = ['waiting', 'blocked', 'stalled', 'timed_out']
/** The state each halted report names, as the sentence a person reads says it. */
const HALTED: Readonly<Partial<Record<ReportState, string>>> = { waiting: 'paused mid-work', blocked: 'blocked', stalled: 'stalled',
  timed_out: 'timed out' }
/**
 * What a report that stops the work says a person can do about it (`#394`): the verbs that resume the Ticket from where the
 * worker stopped, and, for a pause, the third way a person has — a new work order on its thread. Every other report says
 * nothing, so a summary that reads fine to its author still tells the person what to type.
 */
export function resumptionNote(state: ReportState): string | undefined {
  const named = HALTED[state]
  if (!named) return undefined
  const verbs = state === 'waiting' ? 'a person can continue this Ticket where it stopped: by a work order on its thread, or an operator\'s `/continue`'
    : 'a person can continue this Ticket where it stopped: by a work order on its thread, an operator\'s `/continue`, or `/retry`'
  return `This Ticket is ${named}: ${verbs}.`
}

/**
 * Assignments records what the Executor and its workers report about the Assignments that run tickets: one started, Inputs
 * reached it or failed to, its worker's Session took Inputs into a step, a turn of its worker ended, a host restart
 * interrupted it, and a worker's report with its question for a person. It depends on
 * Tickets to restart or end a ticket and on Replies to withdraw a question a report replaced; the Engine routes the
 * Executor's lifecycle callbacks and its workers' reports here.
 */
export class Assignments extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets, private readonly replies: Replies) { super(options) }

  /** Marks a non-ended assignment running, queues delivery of waiting undelivered inputs on an open ticket, and emits `assignment.started`. */
  started(ticketId: string, assignmentId: string): void {
    const ticket = this.require(ticketId)
    const assignment = ticket.assignments.find(item => item.id === assignmentId)
    if (!assignment || assignment.state === 'ended') return
    assignment.state = 'running'; assignment.startedAt ??= this.now()
    ticket.updatedAt = this.now()
    this.repo.tickets.save(ticket)
    if (liveTicket(ticket) && ticket.undelivered.length) this.options.executor.deliver(ticket, assignment)
    this.emit('assignment.started', { ticketId, assignmentId })
  }
  /**
   * Marks `inputIds` delivered on the ticket's running assignment and clears any prior `delivery` failure; ignored if no
   * longer running. Its worker reads each once its Session takes it into a step (see `read`).
   */
  delivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    ticket.undelivered = ticket.undelivered.filter(id => !inputIds.includes(id)); ticket.updatedAt = this.now()
    runningAssignment(ticket)!.deliveredAt = ticket.updatedAt
    for (const input of ticket.inputs) {
      if (input.kind === 'trigger' && inputIds.includes(input.id)) { input.readAt ??= null; input.deliveredTo = assignmentId }
    }
    delete ticket.delivery
    this.repo.tickets.save(ticket)
  }
  /** Records when the worker's Session of an open ticket took `inputIds` into a step, from which its model reads them. */
  read(ticketId: string, inputIds: string[]): void {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) return
    for (const input of ticket.inputs) if (input.kind === 'trigger' && inputIds.includes(input.id)) input.readAt ||= this.now()
    this.repo.tickets.save(ticket)
  }
  /**
   * Records that a turn of the worker ended: the Assignment's `idleAt`, and the runtime that ran the turn, as its last one
   * ending now (`turn.turnEndedAt`, which replaces when that turn began). A start of this runtime reads it to tell a turn
   * that survived it from one that did not.
   */
  turnEnded(ticketId: string, assignmentId: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    const assignment = runningAssignment(ticket)!, at = this.now()
    assignment.idleAt = at
    assignment.turn = { turnEndedAt: at }
    this.repo.tickets.save(ticket)
  }
  /**
   * A message reached the worker, and whether it begins a turn of its own (`begun`): the turn then records when it began
   * (`turn.turnAt`) and when the message reached it (`turn.turnMessageAt`). A turn the Assignment's launch starts records
   * only its first message, and one this runtime begins waits (`begunAt`) until the runtime records its previous turn's end.
   * A message that reaches a turn already open moves none of its facts: it is the turn's activity, not its beginning. The one
   * brought forward is a `begunAt` still standing beside no `turnAt`, which recorded where the open turn began.
   */
  turnMessage(ticketId: string, begun: boolean): void {
    const ticket = this.require(ticketId)
    const assignment = liveTicket(ticket) ? runningAssignment(ticket) : undefined
    if (!assignment) return
    const at = this.now(), turn = assignment.turn
    // A message that reaches a running turn leaves the turn where it is, whatever the record around it: an earlier
    // `turnMessage` for an older span may still have recorded where such a turn began (`begunAt`), which was this turn's.
    if (!begun) assignment.turn = { ...turn, turnMessageAt: at, ...turn?.begunAt !== undefined && turn?.turnAt === undefined
      ? { turnAt: turn.begunAt } : {} }
    else if (turn?.turnEndedAt !== undefined) assignment.turn = { turnAt: at, turnMessageAt: at }
    else assignment.turn = { begunAt: at, turnMessageAt: at }
    this.repo.tickets.save(ticket)
  }
  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return
    ticket.delivery = { error: error.slice(0, 300), at: this.now() }
    this.repo.tickets.save(ticket)
  }
  /**
   * Handles an Assignment that was recorded running when the runtime started, with whether a turn of it verifiably survived
   * that start (`survived`). A turn does not survive the runtime: one that did not is recorded `interrupted`, and its Ticket
   * is left open and idle for a deliberate start (#380). One that survived, whose runtime the Executor stops before it
   * restarts the Assignment, is restarted here with a recovery note unless its latest report is `waiting`, `ready`,
   * `blocked`, or `failed` with no input delivered after it, in which case it keeps its Session and gets the waiting
   * undelivered inputs. A message this runtime took in after that turn ended began a turn it did not see end.
   */
  interrupted(ticketId: string, assignmentId: string, survived: boolean): void {
    const ticket = this.running(ticketId, assignmentId)
    const running = ticket && runningAssignment(ticket)
    if (!ticket || !running) return
    const turn = running.turn
    const later = !survived || (turn?.turnEndedAt !== undefined && turn.turnMessageAt !== undefined && turn.turnMessageAt > turn.turnEndedAt)
    if (later) { this.tickets.interrupted(ticket.id, running.id, 'interrupted'); return }
    const report = running.report
    const busy = !!running.deliveredAt && !!report && running.deliveredAt >= report.at
    const settled = !!report && ['waiting', 'ready', 'blocked', 'failed', 'stalled', 'timed_out'].includes(report.state) && !busy
    if (!settled) this.tickets.restart(ticket, running, 'hostRestarted', RECOVERY_NOTE)
    else if (ticket.undelivered.length) this.options.executor.deliver(ticket, running)
  }
  /**
   * Ends a running Assignment that startup reconciliation found stale, recording `reason` on it and leaving the open
   * Ticket idle; ignored unless that Assignment still runs the Ticket.
   */
  reconciled(ticketId: string, assignmentId: string, reason: string): boolean {
    return this.tickets.reconciled(ticketId, assignmentId, reason)
  }
  /**
   * Ends the turn the Assignment `assignmentId` runs with the bound that caught it (`stalled` or `timed_out`): the end of the
   * Assignment is recorded with `bound` as its reason, and its report says the same as one transaction, so a completion racing
   * it sees an ended Assignment and nothing there is resurrected (#374). The Ticket stays open and waits for a person, as it
   * does after `blocked`; a person's message, or a retry, starts the work again.
   * @returns false when that Assignment no longer runs the Ticket, or the Ticket ended: nothing is recorded then.
   */
  turnStopped(ticketId: string, assignmentId: string, bound: 'stalled' | 'timed_out', summary: string): boolean {
    const ticket = this.running(ticketId, assignmentId)
    if (!ticket) return false
    const running = runningAssignment(ticket)!, at = this.now()
    running.state = 'ended'; running.endedAt = at; running.endedReason = bound
    running.report = { state: bound, summary, at }
    ticket.updatedAt = at
    this.repo.tickets.save(ticket)
    this.emit('assignment.ended', { ticketId, assignmentId, reason: bound })
    return true
  }
  /**
   * Records a worker status report on an open ticket's current assignment, updating `attention`, `answers`, held automated
   * inputs, and ending the ticket when `dropped` or when `ready` and not waiting on followed threads (`followsDone`).
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question combined with a ready result or answer,
   * or a question/answer referencing a non-human or unreached trigger.
   */
  report(ticketId: string, report: WorkerReport): Ticket {
    const ticket = this.require(ticketId)
    if (!liveTicket(ticket)) throw new UserError('ticketEnded')
    if (report.question && (report.state === 'ready' || report.answers)) throw new UserError('questionWithResult')
    if (report.askedBy && !report.question) throw new UserError('askerWithoutQuestion')
    const person = (id: string, channel: boolean) => {
      const trigger = this.repo.triggers.get(id)
      return !!trigger?.human && (!channel || !!trigger.channel) && this.reaches(ticket, trigger, false)
    }
    if (report.askedBy && !person(report.askedBy, true)) throw new UserError('notAsker')
    if (report.answers && !person(report.answers, false)) throw new UserError('notAnswerable')
    const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
    if (!assignment) throw new UserError('unknownAssignment')
    if (assignment.state === 'ended') throw new UserError('assignmentEnded')
    const at = this.now()
    const previous = ticket.attention
    const ask = (question: string) => ({ id: key('attention', ticketId, question, at), question, ...(report.askedBy ? { triggerId: report.askedBy } : {}) })
    const asked = report.question && report.question !== previous?.question ? ask(report.question) : previous
    const attention = report.question === null || report.state === 'ready' ? undefined : asked
    if (attention) ticket.attention = attention
    else delete ticket.attention
    // A replaced or cleared attention question withdraws any pending unsent reply for the previous question from the outbox.
    if (previous && previous.id !== attention?.id) this.replies.withdrawAttention(previous.id)
    // The summary a person reads carries what may resume the Ticket, whatever its author wrote (`#394`); a summary that says it
    // already keeps one sentence.
    const note = resumptionNote(report.state)
    const summary = !note || report.summary.includes(note) ? report.summary : `${report.summary}\n\n${note}`
    assignment.report = { state: report.state, summary, at }
    // A later report replaces this one on the Assignment, so a state a `continue` cannot resume from is recorded beside it:
    // a worker that made progress and paused again keeps that fact, and its bound of continues starts over (`#394`).
    if (!CONTINUABLE.includes(report.state)) assignment.movedOn = true
    ticket.updatedAt = at
    if (report.answers && !ticket.answers?.includes(report.answers)) ticket.answers = [...ticket.answers ?? [], report.answers]
    if (report.answers) this.takeUp(ticketId, report.answers)
    // A blocked, failed or bounded-out turn holds automated work back: a person decides whether it goes on.
    if (report.state === 'blocked' || report.state === 'failed' || report.state === 'stalled' || report.state === 'timed_out') {
      ticket.undelivered = ticket.undelivered.filter(id => !automatic(ticket.inputs.find(input => input.id === id)))
    }
    this.repo.tickets.save(ticket)
    // A ticket that follows Threads ends with them: a ready report ends it only once followsDone holds, with that outcome.
    const ready = !ticket.follows?.length ? 'completed' : this.tickets.followsDone(ticket)?.outcome
    // A dropped report after a close the ticket deferred ends it as the close did, which its final notice tells.
    const outcome = report.state === 'dropped' ? this.tickets.followsDone(ticket)?.outcome ?? 'dropped' : report.state === 'ready' ? ready : undefined
    if (outcome) this.tickets.end(ticketId, 'executor', outcome, at)
    return this.require(ticketId)
  }
  /** The ticket, while it is open and `assignmentId` runs it. */
  private running(ticketId: string, assignmentId: string): Ticket | undefined {
    const ticket = this.require(ticketId)
    return liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined
  }
}
