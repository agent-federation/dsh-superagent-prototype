/** Reliable outbound message delivery backed by persistent receipts and retried reply effects. */
import type { DropReason, OutboundMessage, Outbox as OutboxPort, ReplyStatus } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { checkedImText } from '../infra/text.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { FAILURES_BEFORE_ERROR, Later, type Effects } from './effects.ts'
import type { Store } from './store.ts'
import { undeliveredMessage } from './answer.ts'

export interface OutboxHost {
  readonly store: Pick<Store, 'atomic' | 'receipts'>
  readonly effects: Pick<Effects, 'enqueue' | 'cancel' | 'handle' | 'idle'>
  readonly sources: Pick<SourceRegistry, 'instance' | 'channelAllowed' | 'send'>
  readonly commands: Commands
  /**
   * Whether delivery queues now: the runtime pausing stops new work, never the replies a chat waits for — a status answer sent
   * just before a pause, or the reply to `/pause` itself, which would otherwise never arrive (`#350`) — so the source layer gates
   * a reply only on what leaves it no conversation to send to.
   */
  paused(): boolean
}

/**
 * Persists outbound channel messages as receipts and delivers them sequentially through `Effects` and `SourceRegistry`.
 * Implements the core `Outbox` port for `Engine` and source contexts, ensuring per-conversation ordering for each ticket until an earlier message fails repeatedly.
 * Messages wait while processing is paused or their source is unavailable, and settle as dropped when the target conversation is ignored or gone.
 * An answer that the conversation can never receive is written again once as its short undelivered line, under the same
 * delivery slot and with a decision id naming the Decision that recorded its first text, so a person learns from the chat that
 * the runtime could not answer.
 */
export class Outbox implements OutboxPort {
  constructor(private readonly host: OutboxHost) {
    host.effects.handle('reply', (_payload, id) => this.deliver(id), { limit: () => host.paused() ? 0 : 1, retry: [5000, 300_000] })
  }
  /** Record a message receipt and enqueue its delivery effect atomically; duplicate message IDs are ignored. */
  send(message: OutboundMessage): void {
    // Validate IM reply length here; acknowledgements are already validated when decided.
    if (message.kind === 'reply' && message.channel.source === 'feishu') checkedImText(message.text)
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.add(message)) effects.enqueue('reply', message.id, {}) })
  }
  status(id: string): ReplyStatus | undefined { return this.host.store.receipts.get(id)?.status }
  dropped(id: string): DropReason | undefined { return this.host.store.receipts.get(id)?.dropped?.reason }
  withdraw(id: string): void {
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.withdraw(id)) effects.cancel('reply', id) })
  }
  sent(): Promise<void> { return this.host.effects.idle('reply') }
  private async deliver(id: string): Promise<void> {
    const { store, sources, commands } = this.host
    const receipt = store.receipts.get(id)
    if (receipt?.status !== 'pending') return
    if (!sources.instance(receipt.channel.source)?.enabled) throw new Later('The Source is off or not installed')
    // Hold later messages for the same ticket and conversation behind an earlier pending message until it exceeds the failure threshold.
    if (store.receipts.behind(id, FAILURES_BEFORE_ERROR)) throw new Later('An earlier message of this ticket to this conversation waits')
    if (!sources.channelAllowed(receipt.channel)) { store.receipts.settle(receipt, 'channelIgnored'); return }
    // A permanently unreachable target (such as a recalled message or deleted Issue) settles as `channelGone` so its receipt prevents retries.
    // The answer's receipt settles before the chat is told why nothing more will come: whoever waits for the receipt to leave
    // `pending` (the composed answer, which records it on its Decision) must not wait for the line that replaces it.
    const result = await sources.send(receipt, commands)
    if (result === 'waiting') throw new Later('The Source is not installed')
    if (result === 'gone') {
      store.receipts.settle(receipt, 'channelGone')
      if (receipt.kind === 'answer' && !receipt.undelivered) {
        // The chat says once, in the answer's own slot, why nothing more will come from this conversation.
        const line = undeliveredMessage(receipt, receipt.decisionId ?? id)
        if (store.receipts.add(line)) this.host.effects.enqueue('reply', line.id, {})
      }
      return
    }
    store.receipts.settle(receipt, 'sent')
  }
}
