/** The domain Engine: the single entry point of the core, and the role interfaces its callers receive. */
import { UserError } from './errors.ts'
import { isoTime, liveTicket } from './model.ts'
import type { ChannelRef, Decision, PolicyEffect, Regret, ThreadRef, Ticket, Trigger } from './model.ts'
import type { AnswerReceipt, Candidate, DropReason, OperateOutcome, Policy, Repositories, ReplyStatus } from './ports.ts'
import type { Answer } from './answers.ts'
import type { EngineOptions } from './part.ts'
import { Assignments, type WorkerReport } from './assignments.ts'
import { Evals, type Outcome } from './evals.ts'
import { Intake, type ReceiveResult } from './intake.ts'
import { Replies, type Reply, type ReplyRequest } from './replies.ts'
import { Tickets } from './tickets.ts'

export type { EngineOptions } from './part.ts'
export type { WorkerReport } from './assignments.ts'
export type { Outcome } from './evals.ts'
export type { ReceiveResult } from './intake.ts'
export type { Reply, ReplyRequest } from './replies.ts'

/**
 * Single transactional entry point for mutating Triggers, Threads, Decisions, Tickets, and Assignments.
 * Coordinates Intake, Evals, Tickets, Assignments, and Replies inside synchronous repository transactions while queuing side
 * effects through ports. Callers receive role-scoped `Pick` interfaces rather than the full engine.
 */
export class Engine {
  private readonly repo: Repositories
  private readonly replies: Replies
  private readonly tickets: Tickets
  private readonly assignments: Assignments
  private readonly evals: Evals
  private readonly intake: Intake
  constructor(private readonly options: EngineOptions) {
    this.repo = options.repo
    this.replies = new Replies(options)
    this.tickets = new Tickets(options, this.replies)
    this.assignments = new Assignments(options, this.tickets, this.replies)
    this.evals = new Evals(options, this.tickets)
    this.intake = new Intake(options, this.tickets)
  }

  // Sources

  /**
   * A Source's request to take in a Trigger: store it once, fan it out to the tickets that subscribe to its Threads (to an
   * ended one only a person's message, which resumes it at once unless processing is paused, and to none a person stopped),
   * and queue it for Eval on its primary Thread unless a ticket's worker decides it (see `followupOwners`).
   * Triggers that arrive while an Eval of that Thread runs wait together for the next one.
   */
  receive(trigger: Trigger): ReceiveResult { return this.repo.atomic(() => this.intake.receive(trigger)) }
  /**
   * Record an operator command a chat carried out, which the host already applied through the checks of its management route,
   * and queue the reply the chat gets: an `operate` Decision that starts no Ticket (see `Evals.operate`).
   * @throws UserError when the Trigger is unknown, has no Channel, or `outcome.receipt` is not its reply.
   */
  operate(outcome: OperateOutcome): Decision { return this.evals.operate(outcome) }
  /**
   * A Source's request to make an open ticket follow one of its Threads, such as a pull request's, `own` when the ticket
   * opened it: the ticket subscribes to it, and a ready report ends it only once `followsDone` holds (see `Tickets.followsDone`).
   * @throws UserError when the ticket is unknown or has ended.
   */
  bindThread(ticketId: string, thread: ThreadRef, own: boolean): Ticket {
    return this.repo.atomic(() => this.tickets.bind(ticketId, thread, own))
  }
  /**
   * The branch a Ticket's own work is on, and the pull request it opened from that branch once that is known: a merge of that
   * pull request ends the Ticket whether or not anything followed it first (see `Tickets.merged`).
   */
  branch(ticketId: string, branch: string, prThread?: string): void {
    this.repo.atomic(() => { this.tickets.branch(ticketId, branch, prThread) })
  }
  /**
   * A Source's fact that `prThread` was opened from the branch `branch` that is an open Ticket's own work: the Ticket then
   * follows that pull request, so its merge ends the Ticket even when nothing followed it first.
   * @returns whether an open Ticket follows it now.
   */
  claim(prThread: string, branch: string): boolean {
    return this.repo.atomic(() => this.tickets.claim(prThread, branch))
  }
  /**
   * A Source's fact that a pull request `thread` closed merged, and that `claimed` says the branch `branch` it was opened from
   * is an open Ticket's own work: the Ticket that follows it, or that opened it from its branch, ends with it when its work is
   * finished. With nothing following it and `claimed` false, nothing changes.
   */
  merged(thread: ThreadRef, prThread: string, branch: string, at: string, claimed: boolean): void {
    this.repo.atomic(() => { this.tickets.merged(thread, prThread, branch, isoTime(at), claimed) })
  }
  /**
   * A Source's fact that a Thread closed, such as its pull request's merge, at the time it happened. An open ticket that
   * follows it ends once it is done with the Threads it follows, unless work resumed since the close has not finished, or
   * its worker took up a person's message the ticket decides after its latest report.
   */
  threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void {
    // Normalize source timestamps (such as GitHub whole seconds) to canonical ISO form.
    this.repo.atomic(() => { this.tickets.threadClosed(thread, outcome, isoTime(at)) })
  }
  /**
   * A Source's fact that a revert commit named a Ticket's pull request: recorded on the Ticket's disposition as a regret,
   * with no new Ticket, no notification and no other domain change.
   */
  recordRegret(ticketId: string, regret: Regret): void {
    this.repo.atomic(() => { this.tickets.recordRegret(ticketId, regret) })
  }

  // The clock

  /**
   * Requeues overdue Evals up to `REQUEUES` times before recording `unavailable` (undelivered Evals never expire), starts the
   * Evals of Threads whose queued Triggers wait, and resumes ended tickets a person's message reached while processing was
   * paused. While processing is paused, nothing expires: each Eval in progress notes when the pause began, and its deadline
   * moves forward by the pause's length once processing resumes. Each Eval and each ticket update takes one transaction.
   */
  evaluateDue(): void {
    const policy = this.options.policy()
    for (const thread of this.repo.threads.active()) if (thread.evaluating) this.repo.atomic(() => { this.evals.due(thread, policy) })
    if (policy.paused) return
    for (const ticket of this.repo.tickets.active()) {
      if (!liveTicket(ticket) && ticket.undelivered.length) this.repo.atomic(() => { this.tickets.wake(ticket.id) })
    }
    for (const thread of this.repo.threads.active()) {
      if (thread.pending.length && !thread.evaluating) this.repo.atomic(() => { this.evals.start(thread.key, policy) })
    }
    // One Eval starts per pass, so a pass that composed a chat answer ends with the effects the answer queued.
  }

  /**
   * Have the host carry out the commands a chat typed and no pass has carried out, in the order they came: a command is an
   * operator's own action on the runtime, which a pause holds nowhere, so a `/resume` in a chat reaches it while nothing else
   * does. They are taken before any outcome is awaited and are no longer waiting, so a transaction never holds a decision it
   * has not committed; what waits is the host's record of each outcome, which keeps two in a chat in the order they came. A host
   * that composes no commands leaves them for nobody, and the runtime without one answers at once.
   */
  async commandDue(): Promise<void> {
    const due = this.intake.commands.splice(0)
    if (due.length) await this.options.assessor.commandsDue?.(due)
  }

  // The main Session

  /**
   * The answer the host built with `answerTo` for a person's message: recorded as an `answer` Decision that keeps that value
   * and its receipt, and sent to the Channel the message came from. `text` says already what the reason says about a delivery
   * that could not happen, so a chat learns the failure from this single message and not only from a Decision's reason.
   * @throws UserError when the Trigger or its Channel is unknown, `answer.receipt.id` is not what the message's answer is
   * queued under, the gate refuses the message, or an Eval holds another Trigger of its batch with it.
   */
  answer(answer: Answer): Decision { return this.repo.atomic(() => this.evals.answer(answer)) }

  /**
   * Record what became of an answer's delivery on the Decision that answered the message, stating the receipt and the reason its
   * stored flavour takes for it (`#361`): a settlement states the receipt, never a freshly composed answer.
   */
  settleAnswer(decision: Decision, receipt: AnswerReceipt): Decision {
    return this.evals.settleAnswer(decision, receipt)
  }

  /** Whether `id` was queued with the Outbox, and what became of it; a delivery's receipt is settled by the sender later. */
  replyStatus(id: string): ReplyStatus | undefined { return this.options.outbox.status(id) }
  /** Why the message queued as `id` dropped, when it did: its conversation can never receive it, or the Source stopped listening. */
  replyDropped(id: string): DropReason | undefined { return this.options.outbox.dropped(id) }

  /** The candidate of the Eval that holds a Trigger, as its assessor sees it; undefined while no Eval holds it. */
  candidate(triggerId: string): Candidate | undefined { return this.evals.candidate(triggerId) }
  /**
   * Decide a Trigger: the Eval that holds it, or a direct Eval of it alone when none does, such as a person's explicit
   * request the main Session routes. A proactive candidate is accepted only in `auto` mode with enabled rules its assessment
   * matched, and a Trigger that already started a ticket returns that ticket's Decision. An invalid stop is recorded as
   * `ignore`; one judged under an older Policy as `unavailable`.
   * @throws UserError when the Trigger is unknown or not admissible, `outcome.evalId` names an Eval that has finished, a
   * ticket's worker still decides the Trigger and the outcome is not a stop, or an inferred candidate is accepted outside `auto`
   * mode or without enabled matching rules.
   */
  decide(triggerId: string, outcome: Outcome): Decision {
    return this.repo.atomic(() => this.evals.decide(triggerId, outcome))
  }
  /**
   * Attach a Trigger to a ticket that the message points at: the ticket follows the Trigger's Threads and receives it as an
   * Input with the routing note, and the Eval that holds the Trigger ends, since the ticket has it now; the other Triggers of
   * its batch wait for a fresh Eval. A note for an Input the worker already received goes out as a new Input, and so does a
   * message the ticket let go, read for context only, or had before it ended. An ended ticket resumes under its Mandate, at
   * once unless processing is paused.
   * @throws UserError for a ticket a person stopped, which withdrew its Mandate, or one whose Mandate the Policy no longer holds.
   */
  attach(ticketId: string, triggerId: string, note?: string): Ticket {
    return this.repo.atomic(() => {
      // A message this ticket's worker handed back is not its work: attached here, no worker would decide it, and it could not be handed back again.
      const handedBack = this.repo.triggers.disposition(triggerId)?.handbacks?.some(item => item.ticketId === ticketId)
      if (handedBack) throw new UserError('handedBackHere')
      const trigger = this.tickets.attachable(ticketId, triggerId)
      this.evals.withdraw(trigger)
      this.tickets.attach(ticketId, trigger, note)
      this.evals.routed(triggerId, ticketId)
      this.tickets.wake(ticketId)
      return this.repo.tickets.get(ticketId)!
    })
  }
  /**
   * Ask a running worker that waits in `waiting` state for its status; any other worker is left alone.
   * @returns whether the worker was asked.
   * @throws UserError when the ticket is unknown.
   */
  requestStatus(ticketId: string): boolean { return this.repo.atomic(() => this.tickets.requestStatus(ticketId)) }
  /**
   * Queue a message for the Channel its purpose names: an acknowledgement or an answer goes where the person's message was
   * written, attention where the message that raised the question was, else, like a result or a status, to the conversation the
   * ticket started in. A message queued before is not queued again (see `Replies.reply`).
   * @throws UserError when the ticket or trigger is unknown or the purpose's rule refuses it, such as a result of a ticket that
   * is not ready, completed, merged, or dropped, or a status of a ticket whose latest report is neither failed nor blocked.
   */
  reply(request: ReplyRequest): Reply { return this.repo.atomic(() => this.replies.reply(request)) }

  // People, through the panel or the main Session

  /** The assessor delivered an Eval's candidate to its Session: the Eval's deadline counts from now. */
  candidateDelivered(evalId: string): void { this.repo.atomic(() => { this.evals.delivered(evalId, this.options.policy()) }) }
  /**
   * Queue a stored Trigger for a fresh Eval, such as a person's replay; returns false while an Eval holds it.
   * @throws UserError when the trigger is unknown.
   */
  reevaluate(triggerId: string): boolean { return this.repo.atomic(() => this.evals.reevaluate(triggerId)) }
  /**
   * A person dismisses the problem an unavailable Decision shows: the overview lists it no more.
   * @throws UserError for a Decision that is unknown or not unavailable.
   */
  dismiss(decisionId: string): Decision { return this.repo.atomic(() => this.evals.dismiss(decisionId)) }
  /**
   * Drop every ticket's Subscription to a Thread, until a new Decision subscribes one again.
   * @returns whether a Subscription was dropped.
   */
  unsubscribe(thread: string): boolean { return this.repo.atomic(() => this.tickets.dropSubscriptions(thread, 'person')) }
  /**
   * A person stops a ticket, which withdraws its Mandate: it ends and receives nothing more.
   * @throws UserError when the ticket is unknown.
   */
  stopTicket(ticketId: string, reason?: string): Ticket { return this.repo.atomic(() => this.tickets.stop(ticketId, reason)) }
  /**
   * A person retries a ticket whose worker reported failed or blocked (or whose input delivery failed): the stalled
   * Assignment ends and a new one starts under the same Mandate.
   * @throws UserError when the ticket is unknown, has ended, or is not retryable.
   */
  retryTicket(ticketId: string): Ticket { return this.repo.atomic(() => this.tickets.retry(ticketId)) }
  /**
   * A person continues a ticket whose worker paused mid-work — `waiting`, `blocked`, `stalled` or `timed_out` — so it resumes
   * where it stopped: a new Assignment in the ticket's own worktree, which the worker's last report leads (`#394`). A `failed`
   * ticket is retried and an ended one takes neither.
   * @throws UserError when the ticket is unknown, is not continuable, or its bound of continues is spent.
   */
  continueTicket(ticketId: string): Ticket { return this.repo.atomic(() => this.tickets.continue(ticketId)) }

  // The Executor

  /**
   * The Executor's fact that an Assignment runs; the Inputs that wait for it go out.
   * @throws UserError when the ticket is unknown.
   */
  assignmentStarted(ticketId: string, assignmentId: string): void {
    this.repo.atomic(() => { this.assignments.started(ticketId, assignmentId) })
  }
  /**
   * The Executor's fact that Inputs reached the Assignment that runs the ticket, which clears a failed delivery. A fact about
   * an Assignment that no longer runs is dropped. Its worker reads each once its Session takes it into a step (`inputsRead`).
   */
  inputsDelivered(ticketId: string, assignmentId: string, inputIds: string[]): void {
    this.repo.atomic(() => { this.assignments.delivered(ticketId, assignmentId, inputIds) })
  }
  /**
   * The Executor's fact that the worker's Session of an open ticket took the messages that carried Inputs into a step, from
   * which its model reads them: a report or the end of a turn after that counts them as read at the ticket's end.
   * @throws UserError when the ticket is unknown.
   */
  inputsRead(ticketId: string, inputIds: string[]): void {
    this.repo.atomic(() => { this.assignments.read(ticketId, inputIds) })
  }
  /** The Executor's fact that a turn of the worker of the Assignment that runs the ticket ended, after a report too. */
  turnEnded(ticketId: string, assignmentId: string): void {
    this.repo.atomic(() => { this.assignments.turnEnded(ticketId, assignmentId) })
  }
  /**
   * The Executor's fact that a message reached the turn of the worker of the Assignment that runs the ticket, and whether it
   * began that turn: a person's message or a wake-up after the previous turn ended, unlike the launch's own (#374).
   */
  turnMessage(ticketId: string, begun: boolean): void {
    this.repo.atomic(() => { this.assignments.turnMessage(ticketId, begun) })
  }
  /**
   * The Executor's fact that a bound caught the turn of the Assignment that runs the ticket (#374): `stalled` for a turn that
   * showed nothing past the silence bound with no shell job or subagent holding it, `timed_out` for one that ran past its
   * budget. The Assignment ends with that word as its reason and records one report saying so, in one transaction; a turn that
   * already ended is not ended again.
   * @returns whether this call ended the turn.
   */
  turnStopped(ticketId: string, assignmentId: string, bound: 'stalled' | 'timed_out', summary: string): boolean {
    return this.repo.atomic(() => this.assignments.turnStopped(ticketId, assignmentId, bound, summary))
  }
  /** The Executor's fact that delivering Inputs to the Assignment that runs the ticket failed; the ticket shows it until a delivery succeeds. */
  deliveryFailed(ticketId: string, assignmentId: string, error: string): void {
    this.repo.atomic(() => { this.assignments.deliveryFailed(ticketId, assignmentId, error) })
  }
  /**
   * A worker's request, through its Executor, to mark a Thread attached to its ticket unrelated, for `reason`: only that
   * ticket's Subscription drops, until a new Decision subscribes it again.
   * @throws UserError when the ticket is unknown, or for the Thread the ticket started on, one a Source bound it to (such as
   * its pull request's), or one it does not follow.
   */
  markUnrelated(ticketId: string, thread: string, reason: string): void {
    this.repo.atomic(() => { this.tickets.markUnrelated(ticketId, thread, reason) })
  }
  /**
   * An Executor's Subscription to a Thread it found related, for context: see `Tickets.followForContext` and `Thread.context`.
   * @returns false when the ticket already follows the Thread.
   * @throws UserError when the ticket is unknown or has ended.
   */
  followForContext(ticketId: string, thread: ThreadRef): boolean {
    return this.repo.atomic(() => this.tickets.followForContext(ticketId, thread))
  }
  /**
   * A fact the main Session gives an open ticket's Executor: see `Tickets.note`.
   * @throws UserError when the ticket is unknown or has ended.
   */
  note(ticketId: string, text: string): Ticket { return this.repo.atomic(() => this.tickets.note(ticketId, text)) }
  /**
   * An Executor's hand-back of a message that reached its ticket but asks for more than it: see `Evals.handback`.
   * @returns whether it was queued for Eval: false while another ticket still decides it, and for one this ticket did not decide (see `Evals.handback`).
   * @throws UserError when the ticket or trigger is unknown, the trigger did not reach the ticket, or the ticket already handed it back.
   */
  handback(ticketId: string, triggerId: string, reason: string): boolean {
    return this.repo.atomic(() => this.evals.handback(ticketId, triggerId, reason))
  }
  /**
   * Record a report on an open ticket's current Assignment. Its question for a person (`attention`) is asked, kept, or
   * cleared (`null` or a `ready` report), and a replaced attention question whose reply has not been sent yet is withdrawn
   * from the outbox. A `blocked` or `failed` report holds back automated inputs until a human message arrives. A `dropped`
   * report ends the ticket, and a `ready` report ends it: `completed` without followed Threads, else with the `followsDone`
   * outcome once `followsDone` holds.
   * @throws UserError for an unknown or ended ticket, an ended assignment, a question that comes with a ready result or an
   * answer, or a question or answer that names a message that is not a person's or did not reach the ticket.
   */
  report(ticketId: string, report: WorkerReport): Ticket { return this.repo.atomic(() => this.assignments.report(ticketId, report)) }
  /**
   * Handles an Assignment recorded running when the runtime started, with whether a turn of it verifiably survived that start
   * (`survived`): one that did not is ended as `interrupted` with its Ticket open and idle, and one that did is restarted with a
   * recovery note unless its latest report is `waiting`, `ready`, `blocked`, or `failed` and no Input reached its worker after
   * that report, in which case it keeps its Session and state and gets the Inputs that wait for it (#380).
   */
  assignmentInterrupted(ticketId: string, assignmentId: string, survived: boolean): void {
    this.repo.atomic(() => { this.assignments.interrupted(ticketId, assignmentId, survived) })
  }
  /**
   * Whether startup reconciliation may end an open Ticket's running Assignment because its followed Threads are all
   * closed: `threadMerged` or `threadClosed` once its work is finished, or undefined while a followed Thread is open or
   * the unfinished work after the close (or a later unfinished Assignment) must still run.
   */
  closedThreadReason(ticketId: string, assignmentId: string): 'threadMerged' | 'threadClosed' | undefined {
    return this.tickets.closedThreadReason(ticketId, assignmentId)
  }
  /**
   * The Executor's fact that startup reconciliation found an open Ticket's running Assignment stale, because its followed
   * Threads closed with its work finished or its worker Session no longer exists: ends the Assignment with the explicit
   * `reason`, stopping its worker and leaving the Ticket open and idle.
   * @returns whether that Assignment was running and ended.
   */
  assignmentReconciled(ticketId: string, assignmentId: string, reason: string): boolean {
    return this.repo.atomic(() => this.assignments.reconciled(ticketId, assignmentId, reason))
  }

  // Settings

  /**
   * The Policy changed: each open ticket in `effects` is told how the change bears on it, and Evals in progress start again
   * under the new version.
   */
  policyChanged(from: string, to: string, effects: ReadonlyMap<string, PolicyEffect> = new Map()): void {
    this.repo.atomic(() => { this.tickets.policyChanged(from, to, effects); this.evals.policyChanged(from, to) })
  }
}

/** What Sources ask and tell the Engine. */
export type EngineForSources = Pick<Engine, 'receive' | 'bindThread' | 'threadClosed' | 'recordRegret' | 'branch' | 'claim' | 'merged'>
/** What the main Session asks of the Engine. */
/** What the main Session and its assessor ask of the Engine: the Evals, routing, replies, and a chat status answer's delivery. */
export type EngineForMainSession = Pick<Engine, 'candidate' | 'candidateDelivered' | 'decide' | 'attach' | 'reply' | 'requestStatus' | 'note'
  | 'answer' | 'settleAnswer' | 'operate' | 'replyStatus' | 'replyDropped'>
/** What people ask of the Engine, through the panel, the main Session or a chat's operator command. */
export type EngineForPeople = Pick<Engine, 'stopTicket' | 'retryTicket' | 'continueTicket' | 'reevaluate' | 'unsubscribe' | 'dismiss' | 'operate'>
/** What Settings tells the Engine. */
export type EngineForSettings = Pick<Engine, 'policyChanged'>
/** What the Executor tells the Engine, and what its workers ask of it. */
export type EngineForExecutor = Pick<Engine, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'turnMessage' | 'turnStopped' | 'deliveryFailed'
  | 'assignmentInterrupted' | 'closedThreadReason' | 'assignmentReconciled' | 'report' | 'markUnrelated' | 'handback' | 'followForContext' | 'reply'>
