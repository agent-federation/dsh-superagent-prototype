/** Ports the core depends on. Sources, policies, assessors, executors, and channels are project-specific. */
import type { Assignment, ChannelRef, Decision, DecisionKind, Mandate, MandateBasis, Strength, Thread, ThreadRef, Ticket, TicketEndBy,
  TicketOutcome, Trigger } from './model.ts'
import { WINDOW_MS, type Answer, type AnswerWindow } from './answers.ts'
import type { Reason } from './reasons.ts'

/** Gate admission result: either inadmissible with a reason code, or admissible with strength and MandateBasis. */
export type GateResult = { admissible: false; reason: string } | { admissible: true; strength: Strength; basis: MandateBasis }

/** Whether a Source receives a Trigger; `observed` when it also receives messages not addressed to the agent, and `row` the receiving scope the Policy's admission table names, such as a chat. */
export type ScopeResult = { listened: true; observed: boolean; row?: string } | { listened: false; reason: string }
/** Source configuration as the domain sees it: listening scope per trigger or per recorded Mandate basis. */
export interface SourceScope {
  scope(input: { source: string; meta: Record<string, unknown> }): ScopeResult
}

/** Versioned rules; `gate` decides who may originate work. Source scope is not part of Policy. */
export interface Policy {
  version: string
  paused: boolean
  gate(trigger: Trigger, thread: Thread, tickets: Ticket[]): GateResult
  /** Re-check a mandate's gate-layer basis under this policy, such as before an ended ticket resumes. */
  revalidate(mandate: Mandate): boolean
  /**
   * Whether this message may be answered in its chat from the runtime's own state without an assessment: only a direct request
   * from a listed sender who addresses the instance, in a chat no Ticket is talking in (one whose messages a Ticket decides
   * are its follow-ups, as they always were).
   */
  answersStatus(trigger: Trigger): boolean
  /**
   * Whether this message may be answered with one named Ticket's standing (`#359`) without an assessment: the status
   * question's own admission — a direct request from a listed sender who addresses the instance.
   */
  answersTicket(trigger: Trigger): boolean
  /** Whether an inferred candidate may be accepted on the rules its assessment matched: assessments accept, and each rule is enabled. */
  admitsInferred(rules: readonly string[]): boolean
  /** How long an assessor may take before an eval is recorded as unavailable. */
  evalTimeoutMs: number
  /**
   * The answering window of a chat, which its answers read when they say why one was throttled: the Policy states its length,
   * so no answer carries it. One a deployment does not state is the runtime's own default (`WINDOW_MS`).
   */
  answerWindow?: AnswerWindow
}

/** What the assessor receives: bounded facts, never authority. */
export interface Candidate {
  evalId: string
  thread: Thread
  triggers: Trigger[]
  strength: Strength
  policyVersion: string
  /** Every ticket on the thread, including ended ones, for duplicate judgement. */
  tickets: Ticket[]
}

export type AssessmentOutcome =
  | { kind: 'ignore'; reason: string | Reason; audit?: Record<string, unknown> }
  | { kind: 'unavailable'; reason: string | Reason; audit?: Record<string, unknown> }
  /**
   * An accept: `rules` the assessment matched, `name` the ticket's requested short name, `note` a routing note for its worker, and
   * `direction`, the settled direction the accept was validated against, from which the host derives the ticket's task class.
   */
  | { kind: 'accept'; title: string; scope: string; reason: string | Reason; acknowledgement?: string; rules?: string[]; audit?: Record<string, unknown>;
    name?: string; note?: string; direction: { implementation_requested: boolean } }
  | { kind: 'stop'; ticketId: string; reason: string | Reason; audit?: Record<string, unknown> }
  /**
   * A composed answer to a person's message, `text` delivered to the Channel the message came from under `receipt.id`; the
   * audit keeps the receipt and `report` the one line it says about the runtime's state, so the Decision names what went out
   * instead of claiming an answer. It starts no Ticket.
   */
  | { kind: 'answer'; text: string; receipt: AnswerReceipt; report: Record<string, unknown>; reason: string | Reason; audit?: Record<string, unknown> }
  /**
   * An operator command a chat carried out on the runtime (`#350`): `who` and `what` name the sender and the command, `did`
   * says what was done and to what, `outcome` how it ended, and `text` the line the chat gets back. The host composes and
   * applies it, through the same checks the corresponding management route makes, before asking for this.
   */
  | { kind: 'operate'; who: string; what: string; did: string; outcome: 'applied' | 'already' | 'refused'; text: string
    receipt: AnswerReceipt; audit?: Record<string, unknown>; reason: string | Reason }
/**
 * An operator command the host carried out and asks the Engine to record and reply to: the reply `answer` it gets, `who` and
 * `what` the sender and the command, `did` what was done and to what, `outcome` how it ended, and `audit` the facts the
 * Decision keeps beside the command.
 */
export interface OperateOutcome {
  answer: Answer
  who: string
  what: string
  did: string
  outcome: 'applied' | 'already' | 'refused'
  audit?: Record<string, unknown>
}
/**
 * Where an answer's delivery stands: queued in the Outbox under `id`, `sent`, or failed. `why` names why the runtime could not
 * answer, and only an answer with no `why` may record itself as sent.
 */
export type AnswerReceipt =
  | { id: string; status: 'pending' }
  | { id: string; status: 'sent' }
  | { id: string; status: 'failed'; why: string }
  /** Another answer went to the same Thread within the answering window. */
  | { status: 'throttled'; last: number }

/** Semantic judgement. `request` queues the assessment, idempotently per `evalId`; the outcome returns through `Engine.decide`. */
export interface Assessor {
  /**
   * Answers the candidate's status question in the chat itself, where the host composes such an answer, so that the Eval ends
   * with the answer and its card never reaches the main Session. It runs inside `Evals.start`, so it records the answer and
   * queues its delivery without reading what the transaction has not committed; a host without composed answers leaves it out.
   */
  answered?(candidate: Candidate): void
  /**
   * Whether `trigger` carries a command a chat may type (`#350`): the host asks before it records a batch's ignore, and refuses
   * the command in its own chat there, so a command is never left unanswered nor turned into an ignore nobody can act on. Only
   * the Triggers that are no command get the ignore. A host that composes no commands leaves it out.
   */
  commands?(trigger: Trigger): boolean
  /**
   * Whether `trigger`, a command an Eval the gate admits holds, is left to the runtime's next pass, which carries it out
   * (`commandsDue`) instead of the Eval's card reaching the main Session: nothing is carried out inside the transaction that
   * started the Eval, and no command ever becomes an assessment's work.
   */
  holds?(trigger: Trigger): boolean
  /**
   * Carries out the operator commands a runtime received, `triggers` in the order they came, since a pause stops new work but
   * never the operator's own action on the runtime (`#350`): a `/resume` in a chat reaches it while nothing else does. It
   * resolves once their outcomes are recorded, so the next pass sees their effects; a command whose record fails is reported,
   * never thrown, so one chat's refusal does not stop another's.
   */
  commandsDue?(triggers: Trigger[]): Promise<void>
  /**
   * Whether the host answers `triggerId` itself with `#354`'s fixed fallback line where the assessment would end the message as
   * an `ignore`: a direct message from an admitted sender that asks for no work. The Engine asks before it records that ignore,
   * and the answer the host records is the message's Decision; a host without a fallback leaves it out, and one that cannot
   * answer answers false and the assessment's ignore stands.
   */
  answers?(triggerId: string): boolean
  request(candidate: Candidate): void
  /** Called whenever an eval ends, decided or not, so the assessor drops what it kept for it. */
  release?(evalId: string): void
}

/**
 * Executes assignments; concurrency and workspace management are its own concern. The Engine calls it inside its
 * commands, so each method only queues work, which reports back through the Engine's callbacks.
 */
export interface Executor {
  /** Queue a pending assignment for launch; reports back through `Engine.assignmentStarted` or a `failed` report. */
  start(ticket: Ticket, assignment: Assignment): void
  /**
   * Queue delivery of the ticket's waiting Inputs to its running assignment; reports back through `Engine.inputsDelivered`
   * or `Engine.deliveryFailed`, and through `Engine.inputsRead` once its worker's Session takes them into a step.
   */
  deliver(ticket: Ticket, assignment: Assignment): void
  /** End an assignment's work, such as cancelling its Session's turn; called after the ticket or assignment has already ended in the domain. */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void
  /**
   * Whether a launch of `ticket`'s latest Assignment would start the Worker runtime that Assignment needs, to be checked
   * before an ended Ticket resumes on a new one: a launch the Executor would fail before its worker's first command is not a
   * resume. Undefined when the Executor knows of none, such as a host that runs every Worker directly.
   */
  launchable?(ticket: Ticket): Launchability | undefined
}

/**
 * What an Executor knows before a launch starts: whether it can provision what the Assignment's Worker runs in. It is
 * runtime state, read when a Ticket resumes, never a judgement of the work.
 */
export type Launchability =
  | { ok: true }
  /** The launch cannot start: `code` names the missing runtime state, which a person must fix, and `reason` says it. */
  | { ok: false; code: 'sandbox_not_provisioned'; reason: string }

/** A message for a Channel; `ticketId` names the Ticket it is for, when there is one. */
export interface OutboundMessage {
  id: string
  channel: ChannelRef
  text: string
  kind: 'acknowledgement' | 'reply' | 'notice' | 'answer'
  ticketId?: string
  /** Every Ticket the message is about when it names more than one, such as a command that stopped several (`#350`). */
  tickets?: string[]
  /** An answer's Decision, which records its receipt. */
  decisionId?: string
  /** Set on an answer's second text, the line that the answer could not be delivered; it is short and never queued twice. */
  undelivered?: true
}
/** A queued message waits (`pending`), went out (`sent`), or was dropped because its conversation can never receive it (`dropped`). */
export type ReplyStatus = 'pending' | 'sent' | 'dropped'
/** Why a queued message dropped: `channelGone` when its conversation can never receive it, else the Source no longer listens to it. */
export type DropReason = 'channelGone' | 'channelIgnored'
/** The messages queued for Channels; the Engine queues them inside its commands, and a sender delivers them later. */
export interface Outbox {
  /** Queue a message idempotently; an id queued before keeps its first message. */
  send(message: OutboundMessage): void
  /** Whether a message was queued, and what became of it. */
  status(id: string): ReplyStatus | undefined
  /** Whether a queued message dropped, and why. */
  dropped(id: string): DropReason | undefined
  /** Withdraw a message that has not gone out. */
  withdraw(id: string): void
}

/**
 * A Decision an answer of a chat's work was recorded on as the Ticket started (`#365`), by the receipt its delivery settles
 * under: read by the host once the whole accept is committed, so a line whose accept was refused is never delivered.
 */
export interface AcceptedAnswer { receipt: string; decisionId: string }

/** What the Engine reports after a change, by event type. */
export interface DomainEvents {
  'trigger.received': { triggerId: string; threads: string[] }
  'eval.started': { evalId: string; threadKey: string; triggerIds: string[]; strength: Strength }
  'decision.recorded': { decisionId: string; kind: DecisionKind; threadKey: string }
  'ticket.created': { ticketId: string; decisionId: string; strength: Strength }
  'ticket.resumed': { ticketId: string; triggerId: string }
  /** A person's message would resume an ended Ticket, but its Executor cannot provision what its next Assignment runs in, so it stays ended and the message goes back to Eval. */
  'ticket.resumeRefused': { ticketId: string; triggerId: string; code: 'sandbox_not_provisioned'; reason: string }
  'ticket.ended': { ticketId: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string }
  /** A person continued a Ticket whose worker paused mid-work: a new Assignment resumes it from its last report. */
  'ticket.continued': { ticketId: string; assignmentId: string; state: string; spent: number; bound: number }
  'assignment.started': { ticketId: string; assignmentId: string }
  'assignment.ended': { ticketId: string; assignmentId: string; reason: string }
  'thread.subscribed': { threadKey: string; ticketId: string }
  /** A person dropped every ticket's Subscription, or a ticket's Executor its own, for `reason`. */
  'thread.unsubscribed': { threadKey: string; ticketId: string; by: 'person' | 'executor'; reason?: string }
  'trigger.requeued': { triggerId: string }
  /** A person's follow-up that reached tickets and that an earlier version also queued for Eval left the queue. */
  'trigger.followup': { triggerId: string }
  'policy.changed': { from: string; to: string }
}
export type DomainEvent = { [K in keyof DomainEvents]: { type: K; at: string; data: DomainEvents[K] } }[keyof DomainEvents]

/** Durable state. Every method is synchronous so `atomic` can wrap a unit of work. */
export interface Repositories {
  atomic<T>(work: () => T): T
  triggers: {
    get(id: string): Trigger | undefined
    save(trigger: Trigger): void
    disposition(id: string): import('./model.ts').TriggerDisposition | undefined
    saveDisposition(id: string, value: import('./model.ts').TriggerDisposition): void
  }
  threads: {
    get(key: string): Thread | undefined
    save(thread: Thread): void
    list(): Thread[]
    /** Threads with Triggers queued for Eval or an Eval in progress. */
    active(): Thread[]
  }
  tickets: {
    get(id: string): Ticket | undefined
    save(ticket: Ticket): void
    list(): Ticket[]
    open(): Ticket[]
    /** Tickets with undelivered Inputs or a pending or running Assignment, which is always the last one. */
    active(): Ticket[]
  }
  decisions: {
    get(id: string): Decision | undefined
    save(decision: Decision): void
    byThread(key: string): Decision[]
  }
}
