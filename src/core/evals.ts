/** Evals: the Thread-level assessments of queued Triggers, and the Decisions they end with. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { liveTicket, threadKey } from './model.ts'
import type { Decision, DecisionKind, Evaluation, Mandate, MandateBasis, Strength, Thread, Trigger } from './model.ts'
import type { AssessmentOutcome, AnswerReceipt, Candidate, OperateOutcome, Policy } from './ports.ts'
import { answerReason, answerReceipt, isAnswerFlavour, type Answer, type AnswerFlavour, type AnswerRecord, type Effect } from './answers.ts'
import { said, type Reason } from './reasons.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Tickets } from './tickets.ts'

/** An outcome for the Eval that holds a Trigger; `evalId` names the Eval it was judged for, so a later Eval refuses it. */
export type Outcome = Exclude<AssessmentOutcome, { kind: 'answer' } | { kind: 'operate' }> & { evalId?: string }
/**
 * The key an answer's record takes in its Decision's audit, before `#361`: the receipt `#354` kept a bare answer code beside.
 */
const ANSWER_CODE = 'answerCode'
/**
 * What an answer records beside its text and report, which a settlement keeps: the flavour its answer took, so the Decision
 * restated after delivery still says what answered the message — a status card, or `#354`'s fallback line.
 */
export const ANSWER_FLAVOUR = 'flavour'
/** What an Eval ends with, as its Decision records it. */
interface Finished { kind: DecisionKind; reason: Reason[]; audit?: Record<string, unknown>; ticketId?: string; mandate?: Mandate }
/** An outcome's reason: a code it carries, else the words its assessor or person wrote. */
const reasonOf = (reason: string | Reason): Reason[] => [typeof reason === 'string' ? said(reason) : reason]
const stronger = (a: Strength, b: Strength): Strength => a === 'explicit' || b === 'explicit' ? 'explicit' : 'inferred'
/** A finished Eval's outcome with the id its Decision takes, which an answer names before it is recorded. */
const completed = <T extends { kind: DecisionKind }>(outcome: T, id?: string): T & { id?: string } => id ? { ...outcome, id } : outcome
/** How many times in a row an expired Eval queues its Triggers again before it is recorded unavailable. */
const REQUEUES = 2
/**
 * The id a composed reply to `trigger` is queued under: an operator command's reply has one of its own, plain and readable in
 * the Outbox (`chat-command-…`), and a status answer keeps the one its Decision has always named (`answer-…`). The host marks
 * a command before it records the reply, so this reads one decision rather than a chat's syntax.
 */
export const replyId = (trigger: Trigger): string => trigger.meta.command === true ? `chat-command-${trigger.id}` : key('answer', trigger.id)
/**
 * Whether the host answered an Eval's direct message itself with `#354`'s fallback line, where the assessment would otherwise
 * have ended it as an `ignore`: a host without a fallback, or a Trigger no Eval holds, answers no.
 */
const answered = (options: EngineOptions, triggerId: string): boolean => {
  if (!options.assessor.answers) return false
  try { return options.assessor.answers(triggerId) } catch (error) { if (error instanceof UserError) return false; throw error }
}

/**
 * Evals runs the Evals of Threads: it batches a Thread's queued Triggers into one Eval, takes its strength, actor, and basis
 * from the gate, asks the assessor, keeps its deadline through a pause, and records the Decision it ends with: accept, stop,
 * ignore, or unavailable. It depends on Tickets to create the ticket an accept decides and to end the one a stop names; the
 * Engine routes the main Session's decisions, people's replays, worker handbacks, and the pass's Eval work here.
 */
export class Evals extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets) { super(options) }

  /**
   * Expire a Thread's Eval past its deadline (see `expire`), unless processing is paused: then the Eval notes when the
   * processing pause began, and once processing resumes its deadline moves forward by the pause's length. An Eval whose
   * candidate has not reached the assessor's Session does not expire.
   */
  due(thread: Thread, policy: Policy): void {
    const evaluation = thread.evaluating
    if (!evaluation || (policy.paused && evaluation.pausedAt)) return
    const now = this.now()
    if (policy.paused) evaluation.pausedAt = now
    else if (evaluation.pausedAt) {
      evaluation.deadline = new Date(Date.parse(evaluation.deadline) + Date.parse(now) - Date.parse(evaluation.pausedAt)).toISOString()
      delete evaluation.pausedAt
    } else if (evaluation.delivered && evaluation.deadline <= now) { this.expire(thread); return }
    else return
    this.repo.threads.save(thread)
  }
  /** An Eval's candidate reached the assessor's Session: its deadline counts from now. */
  delivered(evalId: string, policy: Policy): void {
    const thread = this.repo.threads.active().find(item => item.evaluating?.id === evalId)
    if (!thread?.evaluating || thread.evaluating.delivered) return
    const now = this.now()
    thread.evaluating.delivered = now
    thread.evaluating.deadline = new Date(Date.parse(now) + policy.evalTimeoutMs).toISOString()
    this.repo.threads.save(thread)
  }
  /**
   * An Eval past its deadline queues its Triggers again for a fresh Eval, up to `REQUEUES` times in a row, so a busy
   * assessor does not drop requests; after that it is recorded unavailable.
   */
  private expire(thread: Thread): void {
    const expired = (thread.expired ?? 0) + 1
    if (expired > REQUEUES) { this.finish(thread, thread.evaluating!, { kind: 'unavailable', reason: [{ code: 'timeout' }] }); return }
    const { id, triggerIds } = thread.evaluating!
    delete thread.evaluating
    thread.expired = expired
    thread.pending = [...triggerIds, ...thread.pending.filter(item => !triggerIds.includes(item))]
    this.repo.threads.save(thread)
    this.options.assessor.release?.(id)
  }
  /**
   * Start one Eval of the Triggers queued on a Thread, judged by the gate, and ask the host whether it answers one of them in its
   * chat from the runtime's own state: if it does, that ends the Eval and its card never reaches the assessor.
   */
  start(threadKeyValue: string, policy: Policy): void {
    const thread = this.repo.threads.get(threadKeyValue)!
    const at = this.now()
    // A person's follow-up a ticket still decides is that ticket's: one an older version queued leaves the queue without a Decision.
    const delivered = (id: string) => {
      const trigger = this.repo.triggers.get(id)
      return !!trigger && this.owners(trigger).length > 0
    }
    if (thread.pending.some(delivered)) {
      const followups = thread.pending.filter(delivered)
      thread.pending = thread.pending.filter(id => !followups.includes(id))
      this.repo.threads.save(thread)
      for (const triggerId of followups) this.emit('trigger.followup', { triggerId })
      if (!thread.pending.length) return
    }
    // Triggers that already originated a ticket cannot lend authority to a new evaluation or spawn a duplicate ticket.
    const accepted = this.accepted(thread.key)
    const started = thread.pending.filter(id => accepted.has(id))
    const startedTicket = (id: string): Reason => ({ code: 'startedTicket', triggerId: id, values: { ticket: accepted.get(id)!.ticketId! } })
    if (started.length) this.ignore(thread, started, started.map(startedTicket), policy, at)
    const triggers = thread.pending.flatMap(id => { const trigger = this.repo.triggers.get(id); return trigger ? [trigger] : [] })
    const tickets = this.ticketsOnThread(thread)
    const reasons: Reason[] = []
    let strongest: { trigger: Trigger; strength: Strength; basis: MandateBasis } | undefined
    for (const trigger of triggers) {
      const gate = policy.gate(trigger, thread, tickets)
      if (!gate.admissible) { reasons.push({ code: gate.reason, triggerId: trigger.id }); continue }
      const later = gate.strength === strongest?.strength && trigger.at >= strongest.trigger.at
      const weaker = !strongest || stronger(strongest.strength, gate.strength) !== strongest.strength
      if (weaker || later) strongest = { trigger, strength: gate.strength, basis: gate.basis }
    }
    if (!strongest) {
      // A chat command is answered in its own chat (see `Evals.operate`) even when the gate admits nothing: the host is asked to
      // refuse it there, and what it decided for those Triggers replaces the single ignore the batch would have recorded.
      const commands = triggers.flatMap(trigger => this.options.assessor.commands?.(trigger) ? [trigger.id] : [])
      if (commands.length) {
        this.refuse(thread, triggers, reasons, policy, at, commands)
        return
      }
      if (thread.pending.length) this.ignore(thread, [...thread.pending], reasons.length ? reasons : [{ code: 'noAdmissible' }], policy, at)
      this.repo.threads.save(thread)
      return
    }
    const evalId = key('eval', thread.key, policy.version, at, ...thread.pending)
    const deadline = new Date(Date.parse(at) + policy.evalTimeoutMs).toISOString()
    const { strength, trigger: { actor }, basis } = strongest
    thread.evaluating = { id: evalId, threadKey: thread.key, triggerIds: thread.pending, primary: strongest.trigger.id, strength, actor, basis,
      policyVersion: policy.version, startedAt: at, deadline }
    thread.pending = []
    this.repo.threads.save(thread)
    for (const trigger of triggers) {
      this.repo.triggers.saveDisposition(trigger.id, { ...(this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at }), evalId })
    }
    this.emit('eval.started', { evalId, threadKey: thread.key, triggerIds: thread.evaluating.triggerIds, strength: strongest.strength })
    const candidate = this.candidateOf(thread)
    this.options.assessor.answered?.(candidate)
    // An answer ends the Eval at once, with its Decision; a Eval still held here keeps its card for the assessor, as it always did.
    if (!this.holding(candidate.triggers[0]!.id)) return
    this.options.assessor.request(candidate)
  }
  /** The candidate of the Eval that holds `triggerId`, or undefined while no Eval holds it. */
  candidate(triggerId: string): Candidate | undefined {
    const thread = this.holding(triggerId)
    return thread && this.candidateOf(thread)
  }
  /**
   * Decide a Trigger: the Eval that holds it, or a direct Eval of it alone when none does.
   * @throws UserError when the Trigger is unknown or not admissible, `outcome.evalId` names an Eval that has finished, a
   * ticket's worker still decides the Trigger and the outcome is not a stop, or an inferred candidate is accepted outside `auto`
   * mode or without enabled matching rules.
   */
  decide(triggerId: string, outcome: Outcome): Decision {
    const trigger = this.repo.triggers.get(triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    const held = this.holding(triggerId)
    if (outcome.evalId && held?.evaluating?.id !== outcome.evalId) throw new UserError('evalFinished', { eval: outcome.evalId })
    // Prevent a replayed trigger that already created a ticket from spawning a second one.
    const earlier = outcome.kind === 'accept' ? this.accepted(threadKey(trigger.threads[0]!)).get(triggerId) : undefined
    if (earlier) {
      // Only an Eval started by an earlier version can still hold it; reassess the remaining triggers without it, or ignore it if alone.
      const others = held?.evaluating?.triggerIds.filter(id => id !== triggerId) ?? []
      if (held && others.length) this.reassess(held, { code: 'acceptedBefore', values: { trigger: triggerId } }, [triggerId])
      else if (held) {
        this.finish(held, held.evaluating!, { kind: 'ignore', reason: [{ code: 'startedTicket', triggerId, values: { ticket: earlier.ticketId! } }] })
      }
      return earlier
    }
    // A follow-up that reached a ticket is its worker's to judge: the main Session may only stop the work on it.
    if (outcome.kind !== 'stop') this.leftToWorkers(trigger)
    const thread = held ?? this.thread(trigger.threads[0]!)
    const evaluation = held?.evaluating ?? this.directEval(thread, trigger, outcome.kind, outcome.kind === 'stop' ? outcome.ticketId : undefined)
    // An inferred candidate is accepted only on enabled rules its assessment matched, while assessments may accept.
    if (outcome.kind === 'accept' && evaluation.strength !== 'explicit' && !this.policy().admitsInferred(outcome.rules ?? [])) {
      throw new UserError('notExplicit')
    }
    return this.decideEval(thread, evaluation, outcome, triggerId)
  }
  /**
   * Queue a stored Trigger for a fresh Eval on its primary Thread and emit `trigger.requeued`; returns false while an Eval holds it.
   * @throws UserError when the Trigger is unknown.
   */
  reevaluate(triggerId: string): boolean {
    if (!this.requeue(triggerId)) return false
    this.emit('trigger.requeued', { triggerId })
    return true
  }
  /** Queue a Trigger for a fresh Eval on its primary Thread; false while an Eval holds it. */
  private requeue(triggerId: string): boolean {
    const trigger = this.repo.triggers.get(triggerId)
    if (!trigger) throw new UserError('unknownTrigger')
    if (this.holding(triggerId)) return false
    this.queueForEval(trigger)
    const disposition = this.repo.triggers.disposition(triggerId) ?? { fanout: [], at: this.now() }
    this.repo.triggers.saveDisposition(triggerId, { ...disposition, requeued: true })
    return true
  }
  /**
   * Record that a ticket's Executor hands back a Trigger that reached it as beyond the ticket, and queue it for a fresh Eval
   * when the ticket decided it and no other ticket still does (see `handBack`): the gate judges it as any message on its
   * Thread, and its candidate carries the reasons, so no requeue notice comes before it. The ticket keeps its Subscription,
   * and hands a Trigger back once.
   * @returns whether it was queued: false while another ticket decides it, and for one the ticket did not decide.
   */
  handback(ticketId: string, triggerId: string, reason: string): boolean {
    const ticket = this.require(ticketId)
    if (!ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === triggerId)) throw new UserError('notReached')
    if (this.repo.triggers.disposition(triggerId)?.handbacks?.some(item => item.ticketId === ticketId)) throw new UserError('handedBack')
    return this.handBack(ticketId, this.repo.triggers.get(triggerId)!, reason)
  }
  /**
   * Marks an `unavailable` Decision dismissed so the overview lists it no more.
   * @throws UserError when the Decision is unknown or not `unavailable`.
   */
  dismiss(decisionId: string): Decision {
    const decision = this.repo.decisions.get(decisionId)
    if (decision?.kind !== 'unavailable') throw new UserError('unknownProblem')
    decision.dismissed = true
    this.repo.decisions.save(decision)
    return decision
  }
  /** Take a Trigger out of its Thread's queue because it was routed by hand. */
  withdraw(trigger: Trigger): void {
    const thread = this.repo.threads.get(threadKey(trigger.threads[0]!))
    if (!thread?.pending.includes(trigger.id)) return
    thread.pending = thread.pending.filter(id => id !== trigger.id)
    this.repo.threads.save(thread)
  }
  /**
   * End the Eval that holds a Trigger routed to a ticket, since the ticket has it now: one that holds other Triggers too
   * queues them again for a fresh Eval without it.
   */
  routed(triggerId: string, ticketId: string): void {
    const held = this.holding(triggerId)
    const reason: Reason = { code: 'routed', values: { ticket: ticketId } }
    if (held?.evaluating?.triggerIds.length === 1) this.finish(held, held.evaluating, { kind: 'ignore', reason: [reason] })
    else if (held) this.reassess(held, { ...reason, triggerId }, [triggerId])
  }
  /** Start the Evals in progress again under the new Policy version, and say that it changed. */
  policyChanged(from: string, to: string): void {
    for (const thread of this.repo.threads.active()) if (thread.evaluating) this.reassess(thread, { code: 'policyChanged' })
    this.emit('policy.changed', { from, to })
  }
  /** End a Thread's Eval as unavailable for `reason` and queue its Triggers, except `without`, for a new Eval ahead of the others. */
  private reassess(thread: Thread, reason: Reason, without: string[] = []): Decision {
    const ids = thread.evaluating!.triggerIds.filter(id => !without.includes(id))
    const decision = this.finish(thread, thread.evaluating!, { kind: 'unavailable', reason: [reason] })
    const current = this.repo.threads.get(thread.key)!
    current.pending = [...ids, ...current.pending.filter(id => !ids.includes(id))]
    this.repo.threads.save(current)
    return decision
  }
  /** The Thread whose Eval holds a Trigger: an Eval runs on the primary Thread of each Trigger it holds. */
  private holding(triggerId: string): Thread | undefined {
    const trigger = this.repo.triggers.get(triggerId)
    const thread = trigger && this.repo.threads.get(threadKey(trigger.threads[0]!))
    return thread?.evaluating?.triggerIds.includes(triggerId) ? thread : undefined
  }
  private candidateOf(thread: Thread): Candidate {
    const evaluation = thread.evaluating!
    const triggers = evaluation.triggerIds.flatMap(id => { const trigger = this.repo.triggers.get(id); return trigger ? [trigger] : [] })
    const { id: evalId, strength, policyVersion } = evaluation
    return { evalId, thread, triggers, strength, policyVersion, tickets: this.ticketsOnThread(thread) }
  }
  /**
   * Record that the queued Triggers `ids` of a Thread start no Eval, for `reason`, and take them out of its queue. Its id
   * differs from an Eval's, so it never replaces the Decision of an earlier Eval of the same Triggers.
   */
  private ignore(thread: Thread, ids: string[], reason: Reason[], policy: Policy, at: string): void {
    const evaluation = { id: key('eval', thread.key, 'ignored', policy.version, at, ...ids), threadKey: thread.key, triggerIds: ids, strength: 'inferred' as const,
      actor: { source: thread.ref.source, id: '' }, basis: { via: 'followup' as const }, policyVersion: policy.version, startedAt: at, deadline: at }
    this.record(thread, evaluation, { kind: 'ignore', reason })
    thread.pending = thread.pending.filter(id => !ids.includes(id))
    delete thread.expired
  }
  /**
   * The accept Decisions of the Triggers whose primary Thread is `threadKey`, by Trigger: what each one started. An Eval and
   * its Decision run on its Triggers' primary Thread, so the Thread's Decisions, read by their index, hold them all.
   */
  private accepted(threadKey: string): Map<string, Decision> {
    const accepted = new Map<string, Decision>()
    for (const decision of this.repo.decisions.byThread(threadKey)) {
      if (decision.kind !== 'accept' || !decision.ticketId) continue
      for (const id of decision.triggerIds) if (!accepted.has(id)) accepted.set(id, decision)
    }
    return accepted
  }
  /**
   * A gate-only Eval of one Trigger, for an outcome decided without a queued Eval, such as on a follow-up that reached a
   * ticket. It is decided at once, beside an Eval its Thread may have in progress, and takes the Trigger out of the queue.
   * Its id names the outcome's kind, so a stop and an accept of one message at the same moment are two Decisions.
   */
  private directEval(thread: Thread, trigger: Trigger, kind: AssessmentOutcome['kind'], ticketId?: string): Evaluation {
    const policy = this.policy()
    const gate = policy.gate(trigger, thread, this.ticketsOnThread(thread))
    if (!gate.admissible) throw new UserError('notAdmissible', { reason: gate.reason })
    const at = this.now()
    if (thread.pending.includes(trigger.id)) { thread.pending = thread.pending.filter(id => id !== trigger.id); this.repo.threads.save(thread) }
    const id = key('eval', thread.key, 'direct', trigger.id, kind, ...ticketId ? [ticketId] : [], at)
    return { id, threadKey: thread.key, triggerIds: [trigger.id], primary: trigger.id,
      strength: gate.strength, actor: trigger.actor, basis: gate.basis, policyVersion: policy.version, startedAt: at, deadline: at }
  }
  /** Apply an outcome to an Eval of a Thread: the one in progress, or a gate-only one. */
  private decideEval(thread: Thread, evaluation: Evaluation, outcome: Exclude<AssessmentOutcome, { kind: 'answer' } | { kind: 'operate' }>,
    triggerId?: string): Decision {
    const audit = outcome.audit ? { audit: outcome.audit } : {}
    // Requeue if Policy changed without a live policyChanged call (such as across an upgrade or restart).
    if (this.policy().version !== evaluation.policyVersion) {
      if (thread.evaluating?.id === evaluation.id) return this.reassess(thread, { code: 'policyChanged' })
      return this.finish(thread, evaluation, { kind: 'unavailable', reason: [{ code: 'policyChanged' }], ...audit })
    }
    // An inferred candidate ignored without an assessment, from its card, says so beside the reason given.
    const unassessed = outcome.kind === 'ignore' && evaluation.strength !== 'explicit' && !outcome.audit ? [{ code: 'ignoredFromCard' }] : []
    // An ignore an assessment would record for a direct message from an admitted sender is the silence `#354` ends: the host
    // answers that message with the fallback line, which is the message's Decision too. `answers` returns whether the host did,
    // including the second time the Engine decides the same Eval, so the assessment's own ignore is kept only where it could not.
    if (outcome.kind === 'ignore' && answered(this.options, evaluation.triggerIds[0]!)) {
      return this.finish(thread, evaluation, { kind: 'ignore', reason: [...unassessed, ...reasonOf(outcome.reason)], ...audit })
    }
    if (outcome.kind === 'ignore' || outcome.kind === 'unavailable') return this.finish(thread, evaluation, { kind: outcome.kind,
      reason: [...unassessed, ...reasonOf(outcome.reason)], ...audit })

    if (outcome.kind === 'stop') {
      const ticket = this.repo.tickets.get(outcome.ticketId)
      if (!ticket || !liveTicket(ticket)) return this.finish(thread, evaluation, { kind: 'ignore', reason: [{ code: 'stopUnknown' }],
        ...audit })
      if (evaluation.strength !== 'explicit') return this.finish(thread, evaluation, { kind: 'ignore',
        reason: [{ code: 'stopNotExplicit' }], ...audit })
      const decision = this.finish(thread, evaluation, { kind: 'stop', reason: reasonOf(outcome.reason), ticketId: ticket.id, ...audit })
      this.tickets.end(ticket.id, 'human', 'stopped', this.now(), typeof outcome.reason === 'string' ? outcome.reason : undefined)
      return decision
    }
    return this.accept(thread, evaluation, outcome, triggerId)
  }
  /**
   * The host's composed answer to a person's message, as `answerTo` built it: an `answer` Decision that keeps the `answer` value
   * with the Decision, and, when its receipt is not `throttled`, the message sent to the Trigger's Channel under that receipt. The
   * host composes it only where it decided the answer is due; this holds the delivery to the Trigger: only a message the gate
   * admits from a listed sender who addresses the instance is answered, its Channel is where the answer goes, and a Trigger a
   * ticket's worker still decides is not answered. The reason is the answer's own, read from its flavour and its receipt here.
   * @throws UserError when the Trigger is unknown, `answer.receipt.id` is not this message's receipt, the gate refuses it, no
   * ticket's worker decides it, or its Thread is unknown.
   */
  answer(answer: Answer): Decision {
    return this.repo.atomic(() => {
      const trigger = this.repo.triggers.get(answer.trigger_id)
      if (!trigger) throw new UserError('unknownTrigger')
      const { receipt } = answer
      const messageId = answerReceipt(trigger)
      if (receipt.status !== 'throttled' && receipt.id !== messageId) throw new UserError('answerReceipt', { receipt: receipt.id })
      this.leftToWorkers(trigger)
      const held = this.holding(trigger.id)
      const gate = this.policy().gate(trigger, this.thread(trigger.threads[0]!), this.ticketsOnThread(held ?? this.thread(trigger.threads[0]!)))
      if (!gate.admissible || gate.strength !== 'explicit') throw new UserError('notExplicit')
      // An answer is recorded where the chat reads its Decisions, which is not the Eval's Thread when the chat spans its messages:
      // that answer stands alone, and the Eval the batch is in goes on without it.
      const thread = held?.evaluating && !answer.thread ? held : this.thread(answer.thread ?? trigger.threads[0]!)
      const own = held?.evaluating && thread.key === held.key ? held.evaluating : undefined
      const evaluation = own ?? this.directEval(thread, trigger, 'answer')
      const finished = { kind: 'answer' as const, reason: [this.settledReason(answer)], audit: { answer: this.answerRecord(answer) } }
      const alone = receipt.status === 'throttled' || !own || own.triggerIds.length > 1
      const decisionId = alone ? key('decision', evaluation.id, 'answer', trigger.id) : key('decision', evaluation.id)
      const existing = this.repo.decisions.get(decisionId)
      if (existing) {
        // A later settlement of the same answer updates what it recorded, and never replaces it with another answer.
        const previous = (existing.audit as { answer?: { receipt?: { id?: string } } } | undefined)?.answer?.receipt?.id
        if (previous !== undefined && receipt.status !== 'throttled' && previous !== receipt.id) throw new UserError('answerReceipt', { receipt: receipt.id })
        if (previous !== undefined || receipt.status === 'throttled') return this.restate(existing, finished)
      }
      // Alone: answered in place of the Eval its Thread has in progress, or of none at all.
      const decision = alone ? this.answerAlone(held ?? thread, trigger, completed(finished, decisionId), thread) : this.finish(thread, evaluation, completed(finished))
      if (receipt.status !== 'throttled') {
        const channel = trigger.channel
        if (!channel) throw new UserError('noChannel')
        this.options.outbox.send({ id: messageId, channel, text: answer.text, kind: 'answer', decisionId: decision.id })
      }
      return decision
    })
  }
  /**
   * Record that the Triggers `triggers` of a Thread start no Eval because the gate admits none, after the host refused, in its
   * chat, each command among them: a command's Triggers already carry the `operate` Decisions the host recorded for them, so
   * only the Triggers that are no command get the ignore, and the queue empties either way.
   */
  private refuse(thread: Thread, triggers: Trigger[], reasons: Reason[], policy: Policy, at: string, commands: string[]): void {
    const ignored = triggers.flatMap(trigger => commands.includes(trigger.id) ? [] : [trigger.id])
    if (ignored.length) {
      this.ignore(thread, ignored, reasons.filter(reason => !reason.triggerId || ignored.includes(reason.triggerId)).length
        ? reasons.filter(reason => !reason.triggerId || ignored.includes(reason.triggerId)) : [{ code: 'noAdmissible' }], policy, at)
    }
    thread.pending = thread.pending.filter(id => !triggers.some(trigger => trigger.id === id))
    this.repo.threads.save(thread)
  }
  /**
   * Record an operator command a chat carried out on the runtime (`#350`) as an `operate` Decision: the chat gets the reply the
   * outcome composed, under one id per command, and the audit keeps who asked, what was commanded, what was done and the receipt.
   * It starts no Ticket and leaves the Trigger it names out of the Eval its Thread may have in progress, as an answer does. This
   * only records what the host did after its own checks: the command's effect already stands, and the route that made it holds
   * that effect's audit record.
   * @throws UserError when the Trigger is unknown or has no Channel to answer in, or `outcome.receipt.id` is not this
   * command's reply.
   */
  operate(outcome: OperateOutcome): Decision {
    return this.repo.atomic(() => {
      const trigger = this.repo.triggers.get(outcome.answer.trigger_id)
      if (!trigger) throw new UserError('unknownTrigger')
      const channel = trigger.channel
      if (!channel) throw new UserError('noChannel')
      // The reply is queued under the receipt the host composed for this command, which is the command's own reply id.
      const { answer } = outcome
      const messageId = replyId({ ...trigger, meta: { ...trigger.meta, command: true } })
      const { receipt } = answer
      if (receipt.status !== 'pending' || receipt.id !== messageId) throw new UserError('answerReceipt',
        { receipt: receipt.status === 'throttled' ? messageId : receipt.id })
      this.leftToWorkers(trigger)
      const recorded = this.thread(answer.thread ?? trigger.threads[0]!)
      const held = this.holding(trigger.id)
      const own = held?.evaluating && recorded.key === held.key ? held.evaluating : undefined
      const finished = completed({ kind: 'operate' as const, reason: [this.settledReason(answer, outcome)],
        audit: { operate: { who: outcome.who, what: outcome.what, did: outcome.did, outcome: outcome.outcome, text: answer.text,
          receipt: answer.receipt, ...outcome.audit ?? {} } } }, key('decision', 'operate', trigger.id))
      const decision = this.answerAlone(held ?? recorded, trigger, finished, recorded)
      // A refusal with no text is a silence: a sender the Policy does not admit learned nothing, so nothing is queued for it.
      if (answer.text !== '') {
        // `/stop all` names every Ticket it stopped, which the reply's own inputs keep beside the command it answers.
        const tickets = outcome.audit?.stopped
        this.options.outbox.send({ id: messageId, channel, text: answer.text, kind: 'answer', decisionId: decision.id,
          ...Array.isArray(tickets) ? { tickets: tickets.filter((id): id is string => typeof id === 'string') } : {} })
      }
      return decision
    })
  }
  /**
   * Record what became of an answer's delivery on the Decision that already records it (`#361`): the receipt takes the state it
   * settled as, and the text, the report and the flavour the answer took stay as the chat received them. The reason is read from
   * that stored flavour and `settled`, so this composes nothing: a status card cannot be written over a fallback line, nor a line
   * over a card, and the message keeps the one answer its chat's window counts.
   */
  settleAnswer(decision: Decision, settled: AnswerReceipt): Decision {
    return this.repo.atomic(() => {
      const record = this.recorded(decision)
      if (decision.kind !== 'answer' || !record) return decision
      // Only the receipt changes: the text, the report and the flavour the answer took stay as the chat received them, so the trail
      // keeps naming what was sent however long the delivery took to settle.
      return this.restate(decision, { kind: 'answer', reason: [this.settledReason({ flavour: this.flavourOf(record), receipt: settled })],
        audit: { ...decision.audit, answer: { ...record, receipt: settled } } })
    })
  }
  /**
   * Record what an answer later learned about its delivery on the Decision that already records it: the receipt it settled
   * with and the reason that now says so. A throttled answer is only recorded once, at composition, so it is left as it is.
   */
  private restate(decision: Decision, finished: Finished): Decision {
    if (finished.kind !== 'answer' || !finished.audit) return decision
    decision.reason = finished.reason
    decision.audit = finished.audit
    this.repo.decisions.save(decision)
    this.emit('decision.recorded', { decisionId: decision.id, kind: decision.kind, threadKey: decision.threadKey })
    return decision
  }
  /** The record an `answer` Decision keeps of the answer it sent: its text, its report, its receipt, and its flavour. */
  private recorded(decision: Decision): Record<string, unknown> | undefined {
    return decision.kind === 'answer' ? (decision.audit as { answer?: Record<string, unknown> } | undefined)?.answer : undefined
  }
  /**
   * The flavour an answer's record names. A record `#354` kept keeps no flavour but the bare answer code a settlement read back,
   * which named the card unless it said otherwise; a record of a command's reply has its own.
   */
  private flavourOf(record: Record<string, unknown>): AnswerFlavour {
    const flavour = record[ANSWER_FLAVOUR]
    if (isAnswerFlavour(flavour)) return flavour
    return record[ANSWER_CODE] === 'answeredFallback' ? 'fallback' : 'status'
  }
  /** Why the answer reached the state its receipt names: read from the answer, never composed for it. */
  private settledReason(answer: { flavour: AnswerFlavour; receipt: AnswerReceipt }, effect?: Effect): Reason {
    return answerReason(answer.flavour, answer.receipt, Date.parse(this.now()), this.policy().answerWindow, effect)
  }
  /** What the Decision that records `answer` keeps of it: the value as it was built, minus where it goes rather than what it says. */
  private answerRecord({ flavour, text, report, receipt }: Answer): AnswerRecord {
    return { flavour, text, report, receipt }
  }
  /**
   * Record `finished` for `trigger` alone, in place of the Eval `thread` has in progress, and queue that Eval's other Triggers
   * for a fresh Eval ahead of the ones already waiting.
   */
  private answerAlone(held: Thread, trigger: Trigger, finished: Finished & { id?: string }, recorded: Thread): Decision {
    const current = held.evaluating
    const others = current?.triggerIds.filter(id => id !== trigger.id) ?? []
    const at = this.now()
    const decision: Decision = { id: finished.id ?? (current ? key('decision', current.id, 'answer', trigger.id) : key('decision', 'answer', trigger.id)),
      evalId: current?.id ?? key('eval', recorded.key, 'direct', trigger.id, 'answer'), threadKey: recorded.key, triggerIds: [trigger.id],
      policyVersion: current?.policyVersion ?? this.policy().version, at, kind: finished.kind, reason: finished.reason, strength: current?.strength ?? 'explicit',
      ...(finished.audit ? { audit: finished.audit } : {}) }
    this.repo.decisions.save(decision)
    const disposition = this.repo.triggers.disposition(trigger.id) ?? { fanout: [], at }
    this.repo.triggers.saveDisposition(trigger.id, { ...disposition, evalId: decision.evalId, decisionId: decision.id })
    this.emit('decision.recorded', { decisionId: decision.id, kind: decision.kind, threadKey: decision.threadKey })
    // An Eval that held the answered Trigger goes on with its others; one that held nothing is not touched.
    if (current) {
      delete held.evaluating
      delete held.expired
      held.pending = [...others, ...held.pending.filter(id => !others.includes(id))]
      this.repo.threads.save(held)
      this.options.assessor.release?.(current.id)
    }
    return decision
  }
  /** Record an accept with the Mandate the Eval gives, and have Tickets create its ticket. */
  private accept(thread: Thread, evaluation: Evaluation, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>,
    acceptedBy?: string): Decision {
    const at = this.now()
    const basis = { ...evaluation.basis, ...(outcome.rules ? { rules: outcome.rules } : {}) }
    const { strength, policyVersion, actor } = evaluation
    const mandate: Mandate = { strength, policyVersion, basis, actor, scope: outcome.scope }
    const ticketId = key('ticket', evaluation.id)
    const audit = outcome.audit ? { audit: outcome.audit } : {}
    // The message whose accept this is: the one the Decision was made for, which `execute` passes, or, where the caller names
    // none, the Eval's primary as its Trigger. It is the message that gets the Ticket's acknowledgement, and no other of its batch.
    const opened = this.repo.triggers.get(acceptedBy ?? evaluation.primary ?? evaluation.triggerIds.at(-1)!)
    const triggers = () => evaluation.triggerIds.map(id => this.repo.triggers.get(id)).filter((item): item is Trigger => !!item)
    // A chat's message that started this Ticket is acknowledged here, while the accept is being recorded, before any worker
    // runs (`#365`) — and while the Ticket is not yet saved, so a Decision replayed after a restart records no second line.
    if (opened) this.options.accepted?.part.acknowledge(triggers(), opened, { decisionId: key('decision', evaluation.id), ticketId,
      threadKey: thread.key, title: outcome.title }, this.options.accepted.chats, this.options.accepted.started)
    const decision = this.finish(thread, evaluation, { kind: 'accept', reason: reasonOf(outcome.reason), ...audit, mandate, ticketId })
    this.tickets.create(ticketId, decision.id, mandate, evaluation, outcome, at)
    return decision
  }
  /** Record an Eval's Decision; the Thread's own Eval ends with it, while a gate-only one leaves the Thread's Eval going. */
  private finish(thread: Thread, evaluation: Evaluation, outcome: Finished & { id?: string }): Decision {
    const decision = this.record(thread, evaluation, outcome)
    // Direct (gate-only) evaluations do not clear the thread's active evaluation.
    if (thread.evaluating?.id !== evaluation.id) return decision
    delete thread.evaluating; delete thread.expired
    this.repo.threads.save(thread)
    this.options.assessor.release?.(evaluation.id)
    return decision
  }
  private record(thread: Thread, evaluation: Evaluation, outcome: Finished & { id?: string }): Decision {
    const at = this.now()
    const decision: Decision = { id: outcome.id ?? key('decision', evaluation.id), evalId: evaluation.id, threadKey: thread.key, triggerIds: evaluation.triggerIds,
      policyVersion: evaluation.policyVersion, at, kind: outcome.kind, reason: outcome.reason, strength: evaluation.strength,
      ...(outcome.ticketId ? { ticketId: outcome.ticketId } : {}), ...(outcome.mandate ? { mandate: outcome.mandate } : {}), ...(outcome.audit ? { audit: outcome.audit } : {}) }
    this.repo.decisions.save(decision)
    for (const id of evaluation.triggerIds) {
      const disposition = this.repo.triggers.disposition(id) ?? { fanout: [], at }
      this.repo.triggers.saveDisposition(id, { ...disposition, evalId: evaluation.id, decisionId: decision.id })
    }
    this.emit('decision.recorded', { decisionId: decision.id, kind: decision.kind, threadKey: thread.key })
    return decision
  }
}
