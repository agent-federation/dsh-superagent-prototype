/** The answers a chat gets from the runtime's own state, as one value: what it says, why, and where its delivery stands. */
import { key } from './ids.ts'
import type { ThreadRef, Trigger } from './model.ts'
import type { AnswerReceipt, OperateOutcome } from './ports.ts'
import type { Reason, ReasonCode } from './reasons.ts'

/**
 * The kind of answer a chat gets, which is all that tells one from another: a status question's card, `#354`'s fallback line,
 * the verbs line an unknown slash command gets, an operator command's reply, `#359`'s standing line for one named Ticket, and
 * `#365`'s acknowledgement of the Ticket a message started. A further kind is a member of this union and its entry in `SAYS`
 * below, and nothing else.
 */
export type AnswerFlavour = 'status' | 'fallback' | 'verb' | 'operate' | 'ticket' | 'accepted'
/**
 * What each flavour of answer says: the reason code it takes for each way its delivery can end. One table, so an answer's kind
 * is carried nowhere else, and a flavour missing from it is a type error rather than a code that falls through at runtime.
 */
const SAYS: Readonly<Record<AnswerFlavour, { sent: ReasonCode; gone: ReasonCode; failed: ReasonCode }>> = {
  status: { sent: 'answeredStatus', gone: 'answerGone', failed: 'answerFailed' },
  fallback: { sent: 'answeredFallback', gone: 'fallbackGone', failed: 'fallbackFailed' },
  // A standing line is read from the Store as the card is, and is no claim of work: it says how one named Ticket stands.
  ticket: { sent: 'answeredTicket', gone: 'ticketGone', failed: 'ticketFailed' },
  // An acknowledgement reports the Ticket a message started, at the moment it starts: it claims no work beyond that.
  accepted: { sent: 'answeredAccepted', gone: 'acknowledgedGone', failed: 'acknowledgedFailed' },
  // A verbs line is the fallback's own sentence in its other shape: a person asking for a command learns what this runtime does.
  verb: { sent: 'answeredFallback', gone: 'fallbackGone', failed: 'fallbackFailed' },
  // A command's reply stands whatever its delivery settles as: what it did is the `operate` Decision's to say, and its own
  // reason says that from the start, in each state. These describe only the delivery; the code a command's own effect takes is
  // `OPERATED`'s, and the reason is the effect's, never overwritten by how the reply travelled.
  operate: { sent: 'operatedChat', gone: 'operatedChat', failed: 'operatedChat' },
}
/**
 * The reason a command's own effect takes: `applied` what it did, `already` nothing, because the runtime stood where the command
 * would put it, and `refused` nothing, for the `why` that answer carries. What the reply's delivery then did is kept beside it,
 * in the reason's `values` and in `audit.operate`, and never replaces it.
 */
const OPERATED: Readonly<Record<OperateOutcome['outcome'], ReasonCode>> = {
  applied: 'operatedChat', already: 'operatedAlready', refused: 'operatedRefused',
}
/**
 * Where an answer goes, which only a Trigger whose own Thread ends with it needs to say, such as a direct message: the chat it
 * is written in, rather than the Thread the Decision is recorded on.
 */
export type AnswerPlace = { trigger_id: string; thread?: ThreadRef }
/**
 * One answer to a person's message, as the Engine records it and the Outbox sends it: the Trigger it replies to (and the chat it
 * is written in, where that is not the Trigger's own Thread), its flavour, the `text` the chat gets, the `report` it records
 * beside it, and the `receipt` where its delivery stands.
 */
export type Answer = AnswerPlace & { flavour: AnswerFlavour; text: string; report: Record<string, unknown>; receipt: AnswerReceipt }
/**
 * What the Engine keeps of an answer in its Decision's audit, `audit.answer`: the text, the report and the receipt as the Engine
 * recorded them, and `flavour` the kind of answer the chat got. A record `#354` kept has a bare `answerCode` instead, which only
 * a settlement of it reads.
 */
export type AnswerRecord = Omit<Answer, 'trigger_id' | 'thread'>
/**
 * Build the one answer a chat gets, whatever kind it is: the value `Evals` records and sends, and the only place an answer's
 * fields are assembled. `where` names the Trigger it replies to (and the chat, where the Trigger's own Thread is not it), its
 * flavour and text, the report kept beside it, and where its delivery stands.
 */
export const answerTo = (flavour: AnswerFlavour, where: AnswerPlace, text: string, report: Record<string, unknown>,
  receipt: AnswerReceipt): Answer => ({ ...where, flavour, text, report, receipt })
/** The receipt every composed answer is queued and settled under: one per message answered. */
export const answerReceipt = (trigger: Trigger): string => key('answer', trigger.id)
/** The reason codes an answer of `flavour` takes, by how its delivery ended. */
export const answerCodes = (flavour: AnswerFlavour): (typeof SAYS)[AnswerFlavour] => SAYS[flavour]
/**
 * How long one Thread's chat goes without a second answer of the same flavour after one was composed: a re-ask within half a
 * minute gets none, so a stuck loop or a doubled command cannot turn into a stream of messages, while a person who asks again
 * once the work has moved still hears back promptly.
 */
export const WINDOW_MS = 30_000
/** A throttled answer's window: its length in milliseconds, as the Policy states it. */
export interface AnswerWindow { windowMs: number }
/** What a command did, which its Decision's reason names: who sent it, which command, and what `did` says of it. */
export interface Effect { outcome: OperateOutcome['outcome']; who: string; what: string; did: string }
/**
 * Why a command's own effect stands as it does: what it did, or — for an `already` or a `refused` one — that nothing changed and,
 * when refused, `why`. The code comes from `OPERATED`, and the delivery's state is nowhere in it.
 */
const operatedReason = (effect: Effect): Reason => ({ code: OPERATED[effect.outcome],
  values: effect.outcome === 'refused' ? { what: effect.what, who: effect.who, why: effect.did }
    : { what: effect.what, who: effect.who, did: effect.did } })
/**
 * Why an answer of `flavour` ended as `receipt` says, in the words that flavour's code has: the receipt it names and its state,
 * or how far off a throttled answer was from the one before it. It reads the answer's flavour, its receipt and the window it was
 * answered in, nothing else, so a settlement states what an answer took rather than composing another one.
 */
export function answerReason(flavour: AnswerFlavour, receipt: AnswerReceipt, now: number, window?: AnswerWindow, effect?: Effect): Reason {
  const says = answerCodes(flavour)
  // A command's effect is its own: what it did is the reason, and the delivery's state goes beside it, never over it.
  if (effect) return operatedReason(effect)
  if (receipt.status === 'throttled') return { code: 'answerThrottled', values: { seconds: `${Math.round((now - receipt.last) / 1000)}`,
    at: new Date(receipt.last).toISOString(), window: `${(window?.windowMs ?? WINDOW_MS) / 1000}` } }
  if (receipt.status === 'sent' || receipt.status === 'pending') return { code: says.sent,
    values: { receipt: receipt.id, state: receipt.status === 'sent' ? 'sent' : 'queued, not delivered yet' } }
  if (receipt.why === 'gone') return { code: says.gone, values: { reason: 'the conversation can never receive it' } }
  return { code: says.failed, values: { reason: receipt.why } }
}

/**
 * Whether `value` is a key of the table above, which every flavour is: `flavourOf` reads a flavour back from a Decision's audit,
 * where it is one only if it names an entry, and a member added here is accepted there without a list to keep in step.
 */
export const isAnswerFlavour = (value: unknown): value is AnswerFlavour =>
  typeof value === 'string' && Object.hasOwn(SAYS, value)
