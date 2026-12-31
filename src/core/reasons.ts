/**
 * Structured reason codes and templates for decisions, filtered triggers, and ended assignments.
 * Policy gates and source scopes may also emit their own literal reason codes.
 */
export const REASONS = {
  said: '{text}',
  timeout: 'Assessment timed out',
  policyChanged: 'Policy changed during assessment',
  noAdmissible: 'No admissible trigger',
  startedTicket: 'Already started ticket {ticket}',
  acceptedBefore: 'Trigger {trigger} was accepted before',
  routed: 'Routed to ticket {ticket}',
  explicitRouted: 'Explicit request from an allowed sender routed by the orchestrator',
  humanStop: 'Human asked to stop',
  legacyImport: 'Imported from the pre-domain-model task record',
  forwarded: 'Forwarded to the worker of the Ticket already on this Thread',
  senderNotMember: 'The sender is not on the Source\'s list',
  retried: 'Retried by a person',
  hostRestarted: 'dsh-superagent restarted',
  interrupted: 'dsh-superagent restarted and no worker process was verifiably alive',
  /** The runtime ended a turn that showed nothing for the silence bound, with no shell job or subagent holding it (#374). */
  stalled: 'The runtime ended the turn as stalled',
  /** The runtime ended a turn that ran for its whole budget (#374). */
  timed_out: 'The runtime ended the turn as timed out',
  threadMerged: 'The followed Thread merged',
  threadClosed: 'The followed Thread closed',
  sessionMissing: 'The worker Session no longer exists',
  stopUnknown: 'Stop target is unknown or already ended',
  stopNotExplicit: 'A stop needs an explicit request from a sender on the list',
  directionUnsettled: 'Implementation intent or target direction is not established, or a product/design decision is still required',
  noRuleMatched: 'No enabled admission rule matched',
  ignoredFromCard: 'Ignored from its card, without a rule assessment',
  observed: 'Observe mode: would accept ({text})',
  /** The runtime answered a direct status question: `receipt` names the delivery, and `state` says how it went. */
  answeredStatus: 'Answered the status question from the runtime\'s own state: receipt {receipt} is {state}',
  /** The answer's chat can never receive it, so the chat got the undelivered line instead. */
  answerGone: 'The conversation can never receive the answer ({reason}); the chat got the undelivered line',
  /** The composed answer could not be sent for another reason. */
  answerFailed: 'The answer could not be sent: {reason}',
  /** Another answer went to the same Thread within the answering window. */
  answerThrottled: 'Not answered: the same Thread got an answer {seconds}s after one at {at}, inside the {window}s window, so the question is recorded as throttled',
  /** The question was answered, but the Trigger left the Eval before its answer was composed: a work request became a Ticket. */
  answerWithdrawn: 'Not answered: the question left the Eval before its answer was composed',
  /**
   * The runtime answered a direct message from an admitted sender, which asked for neither a command, the status nor work it
   * took, with the fixed fallback line (`#354`): `receipt` names the delivery, `state` says how it went, and no work was started;
   * inside the chat's window, `state` says only the throttle is recorded.
   */
  answeredFallback: 'Answered with the fallback line, which says what this runtime does and how to make it act; no work was started (receipt {receipt} is {state})',
  /** The fallback line's chat can never receive it, so the chat got the undelivered line instead. */
  fallbackGone: 'The conversation can never receive the fallback line ({reason}); the chat got the undelivered line',
  /** The fallback line could not be sent for another reason. */
  fallbackFailed: 'The fallback line could not be sent: {reason}',
  /** The runtime answered a reference to one Ticket with its standing (`#359`): `receipt` names the delivery, `state` says how it went. */
  answeredTicket: 'Answered the status of the named Ticket from the Store: receipt {receipt} is {state}',
  /** The standing line's chat can never receive it, so the chat got the undelivered line instead. */
  ticketGone: 'The conversation can never receive the standing line ({reason}); the chat got the undelivered line',
  /** The standing line could not be sent for another reason. */
  ticketFailed: 'The standing line could not be sent: {reason}',
  /**
   * The runtime acknowledged a message that started a Ticket, at the moment it started (`#365`): `ticket` and `title` name it,
   * `language` the language the line was written in, `receipt` names the delivery and `state` says how it went.
   */
  answeredAccepted: 'Acknowledged the Ticket {ticket} the message started ({title}), in {language}: receipt {receipt} is {state}',
  /** The acknowledgement's chat can never receive it, so the chat got the undelivered line instead. */
  acknowledgedGone: 'The conversation can never receive the acknowledgement of {ticket} ({reason}); the chat got the undelivered line',
  /** The acknowledgement could not be sent for another reason. */
  acknowledgedFailed: 'The acknowledgement of {ticket} could not be sent: {reason}',
  /** A message that joined a Ticket already acknowledged adds no second line: `ticket` is that Ticket, `ack` the acknowledgement. */
  acknowledgedBefore: 'Not acknowledged again: the message joined {ticket}, already acknowledged by {ack}',
  /** A chat carried out an operator command on the runtime: `who` sent it, `what` it commands and `did` what it did. */
  operatedChat: 'Operator command {what} from {who} in a chat: {did}',
  /** A command changed nothing: the runtime or the Ticket already stood where the command would put it. */
  operatedAlready: 'Command {what} from {who} changed nothing: {did}',
  /** A command was refused in its chat, so nothing changed: `why` says why. */
  operatedRefused: 'Command {what} from {who} refused: {why}',
} as const
export type ReasonCode = keyof typeof REASONS
/** Reason code and template values; `triggerId` identifies the trigger in a batch that the reason applies to. */
export interface Reason { code: ReasonCode | (string & {}); values?: Record<string, string>; triggerId?: string }
export const said = (text: string): Reason => ({ code: 'said', values: { text } })
/** Formats reasons in English (prefixed by `triggerId` when present) for agent consumption. */
export function reasonText(reasons: readonly Reason[] | Reason | undefined): string {
  return [reasons ?? []].flat().map(reason => {
    const template: string = REASONS[reason.code as ReasonCode] ?? reason.code
    const text = template.replace(/\{(\w+)\}/g, (match, name: string) => reason.values?.[name] ?? match)
    return reason.triggerId ? `${reason.triggerId}: ${text}` : text
  }).join('; ')
}
