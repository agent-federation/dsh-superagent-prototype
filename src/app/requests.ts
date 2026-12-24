/**
 * The delivered-request ledger: the candidate cards the main Session has received, by the Trigger each delivered
 * (`docs/design/agent-config-mutation-approval.md` §5). A configuration save cites a Trigger that must be a request this
 * Session was actually handed, so the host records every delivery here and the guard reads it rather than trusting the
 * model's account of what it received.
 */
import type { Store } from './store.ts'
import { KV } from '../kv.ts'

/** One delivery of a candidate card to the main Session: the message it arrived as, the evaluation it belonged to and when. */
export interface DeliveredRequest {
  /** The id of the delivered message, `dsh-superagent:candidate:<evalId>`. */
  readonly messageId: string
  readonly evalId: string
  /** The moment the host recorded the delivery. */
  readonly at: string
}

/** The delivery ledger, written where a candidate card is handed to the main Session and read by the guard. */
export class RequestLedger {
  constructor(private readonly store: Pick<Store, 'get' | 'set' | 'atomic'>) {}
  /**
   * Record that `triggerId` was delivered to the main Session as `messageId` by evaluation `evalId`. A Trigger arrives by one
   * card, so a repeated delivery keeps the first record: the ledger says when the request came, not how often it came.
   */
  record(triggerId: string, delivery: DeliveredRequest): void {
    this.store.atomic(() => {
      if (this.store.get(KV.requests.delivered(triggerId)) === undefined) this.store.set(KV.requests.delivered(triggerId), delivery)
    })
  }
  /** What the ledger holds for `triggerId`, or `undefined` when no card delivered it to this Session. */
  delivered(triggerId: string): DeliveredRequest | undefined {
    return this.store.get(KV.requests.delivered(triggerId))
  }
  /** The id of the message `triggerId` arrived as, or `undefined` when it did not arrive. */
  messageOf(triggerId: string): string | undefined {
    return this.delivered(triggerId)?.messageId
  }
}
/**
 * What the guard needs of the delivered requests and of the open turn: the message a Trigger arrived as, and the messages the
 * main Session's open turn took as its input. A turn ends with the model's answer, so a request delivered in an earlier turn
 * is not current in this one.
 */
export interface RequestStandingHost {
  /**
   * The message `triggerId` was delivered to the main Session as, or `undefined` when it was not delivered. A card's delivery
   * is its evaluation's request id (`candidate:<evalId>`), and DSH hands the Session one message for it under whichever of the
   * two names the delivery recorded.
   */
  deliveredMessage(triggerId: string): string | undefined
  /** The ids of the person's and the host's messages the main Session's open turn has taken; empty when no turn is open. */
  openTurnInput(): Iterable<string>
}
