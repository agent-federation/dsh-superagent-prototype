/**
 * Which messages a Session's open turn took as input (`docs/design/agent-config-mutation-approval.md` §5). A delivery lands in
 * a Session's inbox before any turn claims it, so its id is known when it is sent; a turn claims the messages waiting for it and
 * the next queued one, and ends when the model answers. A configuration save cites a request that must be part of the open turn,
 * which this projection answers from the Session's own events and from what the host itself handed over, replayed on load after
 * a restart.
 */
export interface TurnInput {
  /** The ids of the messages the open turn took, and of those handed over while it is open. */
  readonly taken: Set<string>
}

/** What handing a message to a Session at rest opens: the turn that will take it. */
export interface Sent { /** Note that the delivery opens a turn, which takes the message even before its own claim event. */ opening(): void }
/**
 * Project one Session's open turn from its events. A turn opens at its `turn/start`, or at the first message it takes when the
 * host says nothing of the start, and closes at `turn/end`; after that, messages taken belonged to a turn that is over.
 */
export class TurnProjection {
  private readonly turns = new Map<string, TurnInput>()
  /** The messages the host handed each running Session, which that Session's open turn takes even before its claim event. */
  private readonly handed = new Map<string, Set<string>>()
  /** Fold one Session event, live or replayed from a snapshot, into `sessionId`'s open turn. */
  observe(sessionId: string, event: { readonly type: string }): void {
    switch (event.type) {
      case 'turn/start':
        this.turns.set(sessionId, { taken: new Set() })
        return
      case 'turn/end':
        this.turns.delete(sessionId)
        this.handed.delete(sessionId)
        return
      case 'user/message':
      case 'agent/inbox/claimed': {
        const id = messageIdOf(event)
        if (id === undefined) return
        let open = this.turns.get(sessionId)
        if (!open) { open = { taken: new Set() }; this.turns.set(sessionId, open) }
        open.taken.add(id)
        return
      }
      default: return
    }
  }
  /**
   * Note a message the host handed to `sessionId` while it was running, which its open turn takes: DSH steers such a message
   * into the running turn, and the claim that proves it arrives only at the model's next step. A Session at rest opens no turn.
   */
  sent(sessionId: string, messageId: string, running: boolean): Sent {
    // Kept until the turn ends, so a message handed over before its turn event arrives is taken by the turn that opens next.
    const handed = this.handed.get(sessionId) ?? new Set<string>()
    this.handed.set(sessionId, handed)
    if (running) handed.add(messageId)
    else handed.delete(messageId)
    return { opening: () => { handed.add(messageId) } }
  }
  /** Rebuild `sessionId`'s projection from a persisted event snapshot, which a loaded Session hands over once. */
  restore(sessionId: string, events: readonly { readonly type: string }[]): void {
    this.turns.delete(sessionId)
    for (const event of events) this.observe(sessionId, event)
  }
  /** Drop a disposed Session's projection. */
  forget(sessionId: string): void { this.turns.delete(sessionId); this.handed.delete(sessionId) }
  /** The ids of the messages the open turn took, or none when no turn is open. */
  open(sessionId: string): ReadonlySet<string> {
    const open = this.turns.get(sessionId)
    return open === undefined ? new Set<string>() : new Set([...open.taken, ...this.handed.get(sessionId) ?? []])
  }
}
/**
 * The id of the message a Session event names: a message event carries the frozen message itself, and an inbox claim carries it
 * under \`message\`.
 */
function messageIdOf(event: { readonly type: string }): string | undefined {
  const data = (event as { readonly data?: unknown }).data
  if (data === null || typeof data !== 'object') return undefined
  const holder = 'message' in data ? (data as { message?: unknown }).message : data
  const id = holder !== null && typeof holder === 'object' ? (holder as { id?: unknown }).id : undefined
  return typeof id === 'string' ? id : undefined
}
