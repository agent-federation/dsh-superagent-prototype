/**
 * The acknowledgement a chat gets when its own message becomes work (`#365`), composed by the runtime at the moment the
 * Ticket starts — inside the accept's own transaction, before any worker runs — as one more kind of answer on `#361`'s seam:
 * an `answer` Decision of flavour `accepted`, queued on that message's own Channel under a receipt of its own and settled as a
 * card or a fallback line is. It creates nothing and claims no work beyond the Ticket it names.
 */
import { answerReceipt } from './answers.ts'
import { key } from './ids.ts'
import { threadKey, type Decision, type ThreadRef, type Trigger } from './model.ts'
import type { AcceptedAnswer, AnswerReceipt } from './ports.ts'
import { EnginePart } from './part.ts'

/** A message's acknowledgement, as the host composes it: the line the chat gets, what its Decision keeps beside it, and its language. */
export interface AcceptedLine { text: string; report: Record<string, unknown>; language: string }
/**
 * How a Source's chat is read where an acknowledgement is composed: whether an answer's Thread is the whole chat, which a
 * Source with one Thread per message (Telegram) has, and the chat an answer is recorded and counted per. A Source the host does
 * not know answers no, so a message there is never acknowledged by this line.
 */
export interface AcceptedChats {
  windowed(trigger: Trigger): boolean
  chatThread(trigger: Trigger): ThreadRef
}
/** The Ticket an accept makes, as the acknowledgement names it: its id, its title as the Ticket has it, and the accept's thread. */
export interface AcceptedTicket { decisionId: string; ticketId: string; threadKey: string; title: string }
/** What composes the line: the message whose language it is written in, the Ticket's id and its title as the Ticket has it. */
export type AcceptedVoice = (text: string, ticket: string, title: string) => AcceptedLine
/** The acknowledgement a Ticket's origin message has, which a worker's own acknowledgement of the same Ticket reuses. */
export const acceptedId = (triggerId: string): string => key('accepted', triggerId)

/**
 * The acknowledgement of a message that starts a Ticket: one line per Ticket, not per message.
 *
 * It is recorded where the Ticket starts, in the same transaction, so the line exists before any worker runs and names a Ticket
 * that exists; the host sends it once that accept is committed. A message that joins a Ticket already acknowledged adds none — a
 * person who wrote twice already knows it landed — and its Decision names the acknowledgement the Ticket has. Only a person's
 * direct message in a chat whose Thread is the whole conversation is acknowledged, and where a worker's own acknowledgement of the
 * same Ticket is already queued, the chat still reads one line: the worker's takes the line's place, and this one is recorded as
 * deferred to it.
 */
export class Accepted extends EnginePart {
  constructor(options: ConstructorParameters<typeof EnginePart>[0], private readonly voice: AcceptedVoice) { super(options) }
  /**
   * Acknowledge the messages of `triggers` an accept made work: `opened` is the Eval's primary, whose accept started the Ticket
   * the accept names, and it alone gets the line — the one message whose accept is recorded on that chat. Every other message of
   * the batch joined that Ticket, and adds none — whether or not it is a chat's direct message, since a batch's messages make one
   * Ticket between them.
   */
  acknowledge(triggers: readonly Trigger[], opened: Trigger, accepted: AcceptedTicket, chats: AcceptedChats,
    started?: (answer: AcceptedAnswer) => void): void {



    for (const trigger of triggers) {
      if (!trigger.human || !trigger.channel || !chats.windowed(trigger)) continue
      if (trigger.id === opened.id) this.opened(trigger, accepted, chats, started)
      else this.joined(trigger, accepted, chats, opened)
    }
  }
  /** The line for the message `trigger`, whose accept opened the Ticket it names, where `started` is where it reports it. */
  private opened(trigger: Trigger, accepted: AcceptedTicket, chats: AcceptedChats, started?: (answer: AcceptedAnswer) => void): void {
    // The same accept recorded twice (a Decision replayed after a restart) keeps the line it recorded the first time.
    if (this.repo.decisions.get(acceptedId(trigger.id))) return
    const said = this.voice(trigger.text, accepted.ticketId, accepted.title)
    // A worker's acknowledgement of this Ticket already on its way is the chat's one line: this one defers to it.
    const worker = key('ack', trigger.id)
    // A worker's acknowledgement already queued is the one line. This line's Decision is recorded before that acknowledgement can
    // be queued (the accept queues it inside this transaction), so the worker's own path claims this line's place in the Outbox.
    const queued = this.options.outbox.status(worker) !== undefined && this.options.outbox.status(answerReceipt(trigger)) === undefined
    const receipt: AnswerReceipt = queued ? { status: 'throttled', last: Date.parse(trigger.at) } : { id: answerReceipt(trigger), status: 'pending' }
    this.record(trigger, accepted, chats, receipt, said, queued ? { deferredTo: worker } : {})
    // The host sends the line once the whole accept is committed, so one whose accept is refused is never delivered.
    if (receipt.status !== 'throttled') started?.({ receipt: receipt.id, decisionId: acceptedId(trigger.id) })
  }
  /**
   * A message that joined a Ticket acknowledged before adds no line: its Decision says which acknowledgement the Ticket has, and
   * sends nothing. It is recorded on the chat it came from, as every answer is, and names the line its Ticket's own message got.
   */
  private joined(trigger: Trigger, accepted: AcceptedTicket, chats: AcceptedChats, opened: Trigger): void {
    // The line the Ticket has is the one recorded for its accept's message, or, where the accept names a Ticket whose line this
    // cannot see, the one already recorded in the chat.
    const inChat = (decision: Decision): boolean => decision.kind === 'answer'
      && (decision.audit?.answer as { flavour?: unknown } | undefined)?.flavour === 'accepted'
    const line = this.repo.decisions.get(acceptedId(opened.id)) ?? this.repo.decisions.byThread(accepted.threadKey).findLast(inChat)
    // A chat the accept cannot see a line for is left alone: it is acknowledged by whichever accept made its Ticket's line.
    if (!line) return
    const said = line.audit?.answer as { text?: unknown; report?: unknown } | undefined
    this.record(trigger, accepted, chats, { status: 'throttled', last: Date.parse(line.at) },
      { text: typeof said?.text === 'string' ? said.text : '', report: {}, language: '' }, { joined: line.id })
  }
  /**
   * Record `trigger`'s acknowledgement as an `answer` Decision of its own, on the chat the answer is recorded on as every answer
   * is, under its receipt — a throttled one sends nothing, as every answer's throttle sends nothing.
   */
  private record(trigger: Trigger, accepted: AcceptedTicket, chats: AcceptedChats, receipt: AnswerReceipt, said: AcceptedLine,
    extra: Record<string, unknown>): void {
    const { ticketId, title } = accepted
    const report = { ...said.report, ...extra, ticketId, title }
    const reason = receipt.status === 'throttled'
      ? [{ code: 'acknowledgedBefore', values: { ticket: ticketId, ack: String(extra.joined ?? extra.deferredTo ?? '') } }]
      : [{ code: 'answeredAccepted', values: { ticket: ticketId, title, language: said.language, receipt: receipt.id,
        state: 'queued, not delivered yet' } }]
    const ref = chats.chatThread(trigger)
    const decision: Decision = { id: acceptedId(trigger.id), evalId: key('eval', threadKey(ref), 'accepted', trigger.id), threadKey: threadKey(ref),
      triggerIds: [trigger.id], policyVersion: this.policy().version, at: this.now(), kind: 'answer', reason, strength: 'explicit',
      audit: { answer: { flavour: 'accepted', text: said.text, report, receipt } } }
    this.repo.decisions.save(decision)
    this.emit('decision.recorded', { decisionId: decision.id, kind: decision.kind, threadKey: decision.threadKey })
  }
}
