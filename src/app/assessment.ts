/** Proactive candidate assessment for the main Session: relays candidate cards, serves bounded context reads, and records outcomes. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { answerReceipt, answerTo, isAnswerFlavour, reasonText, threadKey, UserError, type Answer, type AnswerFlavour, type AnswerReceipt, type AnswerRecord,
  type Assessor, type AssessmentOutcome, type Candidate, type Decision, type EngineForMainSession, type Outcome, replyId, type Thread,
  type Trigger } from '../core/index.ts'
import { AdmissionDirectionSchema, RuleAssessmentSchema, allowedSender, assessmentOutcome, directionAllowed,
  settingsPolicy as policyOf, type Settings } from '../policy.ts'
import { checkedImText } from '../infra/text.ts'
import type { Commands } from '../infra/commands.ts'
import type { Health } from '../sources/host.ts'
import type { Deployment } from '../deployment.ts'
import { admissionContext } from '../sources/admission-context.ts'
import { readRepositoryPath } from '../sources/github-read.ts'
import type { TriggerContext } from '../sources/kind.ts'
import { answerText, answerThread, answerWindow, asksStatus, fallbackText, languageOf, statusCard, statusCommand, UNKNOWN_VERB,
  type AnswerLanguage, type AnswerSource } from './answer.ts'
import { GROUP_REFUSAL, UNAVAILABLE, carryOut, chatCommand, operateOutcome, unknownCommand, type ChatCommand,
  type ChatCommandHost } from './commands-chat.ts'
import { resolveTicket, statusRef, ticketAnswer } from './ticket-status.ts'
import { relatedTickets } from './cards.ts'
import { textPage } from './context.ts'
import { AcknowledgementSchema } from './tools/tool.ts'
import type { Effects } from './effects.ts'
import type { Store } from './store.ts'

/** Schema for a short lowercase kebab-case English ticket worktree name (1–4 words, at most 32 characters). */
export const WorktreeNameSchema = z.string().max(32).regex(/^[a-z]+(?:-[a-z0-9]+){0,3}$/, 'Use 1–4 short English words in lowercase kebab-case, at most 32 characters').describe('Meaningful short English ticket name, e.g. fix-plan-color. Translate Chinese titles into English; no Chinese, pinyin or generic ticket names. 1–4 lowercase words in kebab-case, at most 32 characters.')
/** Schema for the main Session's proactive candidate assessment decision (`orchestrator_eval_decide`). */
export const AssessmentSchema = z.object({
  decision: z.enum(['accept', 'ignore', 'unavailable']),
  rule_assessments: z.array(RuleAssessmentSchema)
    .refine(assessments => new Set(assessments.map(assessment => assessment.rule_id)).size === assessments.length,
      'Duplicate rule assessment IDs').describe('One per enabled rule.'),
  direction: AdmissionDirectionSchema.describe('Required for every decision.'),
  title: z.string().min(1).max(160),
  worktree_name: WorktreeNameSchema.optional(),
  scope: z.string().max(1500),
  intent_evidence: z.string().trim().min(1).max(700).nullish().describe('For acceptance: the quotes that establish the three facts.'),
  acknowledgement: AcknowledgementSchema.nullish().describe('For acceptance: one sentence in the source language, posted as a reply to the trigger; omit only when a matched rule asks for silence.'),
  reason: z.string().min(1).max(500),
}).strict().refine(value => value.decision !== 'accept' || !directionAllowed(value.direction) || !value.rule_assessments.some(rule => rule.matched)
  || !!value.worktree_name, { message: 'Accepted work requires a short English worktree_name', path: ['worktree_name'] })

/** Character limits in the initial thread window: for the trigger itself, its two nearest neighbours, other window messages, and stub previews. */
const TRIGGER_CHARS = 4000, NEAR_CHARS = 1200, WINDOW_CHARS = 400, STUB_CHARS = 50
const FINISHED = 'This assessment has finished: it was decided, timed out or restarted'
const EXPLICIT = 'This is an explicit request, which is routed instead of assessed: use orchestrator_route with its trigger_id and kind accept, attach, stop or ignore'
type AssessmentContext = Awaited<ReturnType<typeof admissionContext>>
type ReadCache = {
  snapshots: Map<string, string>; images: Map<string, { id: string; text: string }>; messages: Map<string, string>; cursors: Set<string>
}
/** Per-evaluation state kept while an Eval runs: served reads cache, loaded thread context (or error), and any in-flight initial load. */
interface EvalReads { cache: ReadCache; context?: AssessmentContext; error?: string; loading?: Promise<void> }
/** Message returned when assessing a Trigger whose Source provides no thread context. */
const NO_CONTEXT = 'This Source gives no Thread context; assess the Trigger\'s own text and the batch.'
/** Host dependencies used by `MasterAssessor`. */
export interface AssessorHost {
  /** Active evaluations in `Engine` that the assessor reads and decides. */
  readonly engine: Pick<EngineForMainSession, 'candidate' | 'candidateDelivered' | 'decide' | 'answer' | 'settleAnswer' | 'operate' | 'replyStatus' | 'replyDropped'>
  readonly commands: Commands
  readonly deployment: Deployment
  /** Durable effect queue through which candidate assessments are delivered. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  settings(): Settings
  /** Whether processing is paused, which holds candidate deliveries. */
  paused(): boolean
  /** What the Store holds of `trigger`'s Thread, or `undefined` before the Trigger reaches one: the card path reads it too. */
  thread(trigger: Trigger): Thread | undefined
  /** Thread context reader for `trigger`'s Source, or `undefined` when the Source has none. */
  threadContext(trigger: Trigger): TriggerContext | undefined
  /**
   * Hands a candidate card to the main Session under `requestId`, once per request id and resolving after the Session receives
   * it; `delivered` runs once the Session accepted the message, before it can be claimed into a turn.
   */
  deliver(requestId: string, text: string, delivered?: (messageId: string) => void): Promise<void>
  candidateCard(candidate: Candidate): Promise<Record<string, unknown>>
  /** Records that `triggerId` arrived at the main Session as `delivery`, in the delivered-request ledger. */
  delivered(triggerId: string, delivery: { messageId: string; evalId: string; at: string }): void
  /** The Outbox receipts a status answer's delivery settles under, the Decisions it reads its window from, and the one that answered a receipt. */
  readonly store: Pick<Store, 'receipts' | 'decisions'> & { decisions: Pick<Store['decisions'], 'byThread' | 'answerTrigger'> }
  /** Whether the runtime is stopping, which ends a wait for a receipt without settling it. */
  stopping(): boolean
  /** What a status answer reads: the open Tickets, the Settings, the health entries and the clock. */
  status(): AnswerSource
  /** The Decisions of a Thread, oldest first, as `answerOf` and the answering window read them. */
  decisions(thread: string): Pick<Decision, 'kind' | 'at' | 'audit'>[]
  /** Waits `ms` of real time, which a test replaces. */
  sleep(ms: number): Promise<void>
  /** Starts waiting for `receipt` to settle, and records what it settled as on the Decision that answered it. */
  settle(receipt: string): void
  /**
   * What the chat commands (`#350`) read and do: the runtime's state, the operator credentials in process and the operator's
   * own pause, stop and retry, which are the ones the management routes call, and the health entries a reply reads.
   */
  readonly chat: ChatCommandHost
  /** The health entries, read for the failure a reply's last error names. */
  health(): Readonly<Record<string, Health>>
  /** Whether `trigger`'s Source listens to the scope its message came from, which decides where a group's command is refused. */
  scope(trigger: Trigger): boolean
  /**
   * Asks for a pass: one carries out the next command a chat holds when a pass carried out only some of them, and one sends a
   * reply already queued (a `settle` that waits for its receipt asks for one each round).
   */
  requestPass(): void
}

/** Schema for bounded context or repository read requests during an active evaluation (`orchestrator_eval_read`). */
export const EvalReadSchema = z.object({
  trigger_id: z.string().min(1).describe('Original candidate ID returned by orchestrator_eval; every reference is scoped to this trigger.'),
  resource: z.enum(['message', 'root', 'parent', 'thread', 'file', 'directory', 'image']),
  path: z.string().optional().describe('Repository-relative path, only for file/directory.'),
  message_id: z.string().optional().describe('Only for message: omit for the trigger, or the id of a window message or stub.'),
  cursor: z.string().optional().describe('Only for thread: omit on the first page, then the next_cursor of the window or the cursor of next_read. Never a thread or message ID.'),
  image_id: z.string().optional().describe('Only for image: an image id the window or a read lists.'),
  offset: z.number().int().min(0).default(0).describe('Text pagination: copy next_offset; keep the other arguments unchanged. Images use 0.'),
}).strict().superRefine((read, ctx) => {
  if ((read.resource === 'file' || read.resource === 'directory') !== (read.path !== undefined)) ctx.addIssue({ code: 'custom', message: 'path is required only for file/directory. To read the source/root/parent, use resource=message/root/parent without a path.' })
  if (read.message_id !== undefined && read.resource !== 'message') ctx.addIssue({ code: 'custom', message: 'message_id is only for message; use returned image_id for images.' })
  if (read.cursor !== undefined && read.resource !== 'thread') ctx.addIssue({ code: 'custom', message: 'cursor is only for thread. First page: {resource:"thread"}.' })
  if ((read.resource === 'image') !== (read.image_id !== undefined)) ctx.addIssue({ code: 'custom', message: 'Images require image_id from a returned read reference. Read the thread or root first to discover their images.' })
})
/** Validated arguments for `MasterAssessor.read`. */
export type EvalRead = z.infer<typeof EvalReadSchema>

/** How often, and how many times, an answer waits for its receipt to settle before recording it as still queued. */
const SETTLE_INTERVAL_MS = 100, SETTLE_ROUNDS = 50
/**
 * What answering a Trigger is: `status`, the runtime's card for a status question or a bare `/status`; `ticket`, one named
 * Ticket's standing (`#359`); or none, for a message another path answers.
 */
type Kind = 'status' | 'ticket'
/** Whether `kind` is one `answered()` composes itself, before any assessment or fallback line could answer the message. */
const composed = (kind: Kind | undefined): kind is Kind => kind !== undefined
/** The kind `trigger` is answered as, under the Policy's own admissions, or undefined when it is no question answered here. */
function answering(trigger: Trigger, host: AssessorHost): Kind | undefined {
  // `/status` is this runtime's own question, never another verb's command: `/stop all` is a command, `/status` is not.
  if (!trigger.human || (chatCommand(trigger.text) && !statusCommand(trigger.text))) return undefined
  const policy = policyOf(host.settings(), { scope: () => ({ listened: true, observed: false }) })
  const asked = statusRef(trigger.text)
  // `#359`: `/status <ref>`, or the one issue-style reference a direct message names, is a question about that Ticket.
  if ((asked.ref || asked.unknown) && policy.answersTicket(trigger)) return 'ticket'
  // A bare `/status` is the card, as it was before `#354` made an unknown command a verbs line.
  if (asksStatus(trigger.text) && policy.answersStatus(trigger)) return 'status'
  return undefined
}
/** The Trigger of a candidate that asks the runtime for its status: see `composeAnswer`. */
function statusQuestion(host: AssessorHost, candidate: Candidate): Trigger | undefined {
  return candidate.triggers.find(trigger => answering(trigger, host) === 'status')
}
/**
 * Whether the Trigger's Thread is its whole chat, which an answer is recorded on: a Telegram direct message's Thread ends with
 * that message, so the next question opens another; a Source whose Thread holds its messages, such as GitHub's, is not.
 */
const windowed = (trigger: Trigger): boolean => trigger.source === 'telegram'
/**
 * The chat an answer is recorded on and counted per, when its Source keeps one Thread per chat: a Telegram Thread names its
 * chat as `<chatId>:<topic or root message>`, and the chat is where the answering window of each flavour is measured.
 */
const chatThread = (trigger: Trigger): Thread => {
  const ref = trigger.threads[0]!
  const id = windowed(trigger) ? ref.id.split(':')[0]! : ref.id
  return { key: threadKey({ source: ref.source, id }), ref: { source: ref.source, id }, createdAt: trigger.at, subscriptions: [], correlated: [],
    pending: [], meta: {} }
}
/** The flavour of the answer a Decision recorded, for the answering window: a record `#354` wrote keeps a bare `answerCode`. */
const answerFlavour = (decision: { audit?: Record<string, unknown> }): AnswerFlavour | undefined => {
  const flavour = (decision.audit?.answer as { flavour?: unknown } | undefined)?.flavour
  return isAnswerFlavour(flavour) ? flavour : undefined
}
/** Where the delivery of the answer a Decision recorded stands, as the Decision kept it. */
const answerStatus = (decision: { audit?: Record<string, unknown> }): string | undefined =>
  (decision.audit?.answer as { receipt?: { status?: string } } | undefined)?.receipt?.status
/**
 * Whether the chat already got an answer of `flavour` inside that flavour's window, and what it got there (`#364`): the last
 * answer of the same flavour a chat actually received is the one the window counts from, so a question re-asked just after a
 * discarded restart is still throttled by the answer a person has. An answer of another flavour is not that window — a
 * fallback line spends nothing of the card's, and the card spends nothing of the line's — and neither is an answer that was
 * itself throttled: it sent nothing, so it stands where the answer it counted stood, and a second message inside that answer's
 * window is throttled by it, naming it rather than the throttled one.
 */
function withinWindow(flavour: AnswerFlavour, trigger: Trigger, host: AssessorHost, now: number): { last: number } | undefined {
  if (!windowed(trigger)) return undefined
  // Only committed Decisions count: this runs inside the transaction that started the Eval, which holds none yet.
  const all = host.store.decisions.byThread(answerThread(chatThread(trigger)))
  const received = [...all].reverse().find(decision => decision.kind === 'answer' && answerFlavour(decision) === flavour
    && answerStatus(decision) !== 'throttled')
  const at = received ? Date.parse(received.at) : Number.NaN
  return Number.isFinite(at) && now - at < answerWindow(host.settings().limits?.answerWindowSeconds) ? { last: at } : undefined
}
/**
 * Compose and send the answer to `candidate`'s status question, or record why there is none: the card is read from the Store,
 * the Source's Channel sends it, and the Decision keeps the receipt its delivery settled with (see `sendAnswer`).
 * @returns whether the Eval ended with an answer, so its card never reaches the main Session.
 */
function composeAnswer(candidate: Candidate, host: AssessorHost): boolean {
  const trigger = statusQuestion(host, candidate)
  // Anything else in the batch that is not such a question may be a work request, which the Ticket path decides — or a message
  // the fallback line answers, which a card would answer by silence.
  if (!trigger || candidate.triggers.some(item => item.id !== trigger.id
    && (!composed(answering(item, host)) || chatCommand(item.text)))) return false
  // The card, read from the Store as the answer is composed, in the question's own language.
  const card = statusCard(host.status())
  return sendAnswer('status', trigger, { text: answerText(card, languageOf(trigger.text)), report: card.report }, host)
}
/** Where an answer is recorded: the Trigger it replies to, and the chat, where the Trigger's own Thread is not it. */
const placeOf = (trigger: Trigger) => ({ trigger_id: trigger.id, ...windowed(trigger) ? { thread: chatThread(trigger).ref } : {} })
/** What an answer says: the line the chat gets and the report the Decision keeps beside it. */
interface Said { text: string; report: Record<string, unknown> }
/**
 * Record and send the answer of `flavour` to `trigger`, read from the Store as it is composed: under the receipt of this
 * message's answer, which settles once the Source has answered, or inside the answering window — recorded as throttled, so a
 * loop cannot stream messages into the chat — with nothing sent.
 * @returns false when the Engine refused the answer, which is then the assessment's to record.
 */
function sendAnswer(flavour: AnswerFlavour, trigger: Trigger, said: Said, host: AssessorHost): boolean {
  const window = withinWindow(flavour, trigger, host, Date.parse(host.status().now()))
  const receipt = answerReceipt(trigger)
  try {
    host.engine.answer(answerTo(flavour, placeOf(trigger), said.text, said.report,
      window ? { status: 'throttled', last: window.last } : { id: receipt, status: 'pending' }))
  } catch (error) {
    if (error instanceof UserError) return false
    throw error
  }
  if (!window) host.settle(receipt)
  return true
}
/**
 * The record a Decision keeps of the answer that answered its message: `audit.answer`, as the Engine built it — the text, the
 * report, the receipt as it stood, and the flavour the answer took.
 */
const answerAudit = (decision: Decision): AnswerRecord | undefined =>
  (decision.audit as { answer?: AnswerRecord } | undefined)?.answer

/** The language a fallback line is written in, for the Decision's report: one, English, for the verbs; the message's for the rest. */
const fallbackLanguage = (text: string): AnswerLanguage => unknownCommand(text) ? 'en' : languageOf(text)
/** What a fallback answer reports: which line answered the message, in what language, and that no work was started. */
const fallbackReport = (text: string) => ({ fallback: unknownCommand(text) ? 'unknownCommand' : 'message', language: fallbackLanguage(text),
  workStarted: false })
/**
 * Whether `trigger` is a direct message from an admitted sender that `#354`'s fallback answers: one whose assessment would end as
 * an `ignore`, the silence the issue ends. A command the runtime knows is `#350`'s and acts, a status question is `#346`'s card,
 * and a sender outside the Policy still gets silence (`#350`'s rule). An unknown slash command is the fallback's wherever it is
 * found; any other message only when the whole assessment is that one message, since a batch may still become work.
 */
/**
 * Whether `trigger`'s Thread is one a Ticket's worker already decides, as the store holds it when the message arrives: such a
 * message is that worker's, and the runtime answers it no more than it answers work it handed over.
 */
function onTicketThread(trigger: Trigger, host: AssessorHost): boolean {
  const thread = host.thread(trigger)
  return !!thread && thread.subscriptions.length > 0
}
/** Whether `trigger` is answered with `#354`'s fallback line, `alone` being whether it is the whole of its assessment. */
function fallbackMessage(trigger: Trigger, alone: boolean, host: AssessorHost): boolean {
  if (trigger.addressed !== 'direct' || !trigger.human || !trigger.channel) return false
  if (!allowedSender(host.settings(), trigger.actor)) return false
  if (chatCommand(trigger.text) && !statusCommand(trigger.text)) return false
  if (onTicketThread(trigger, host)) return false
  // A question this runtime answers itself — the card, or a Ticket's standing — is no message for the fallback line.
  if (composed(answering(trigger, host))) return false
  return unknownCommand(trigger.text) || alone
}
/**
 * Answer `trigger` with the fixed fallback line (`#354`), unless the chat already has this line inside its own answering window
 * (`#364`: the sentence and the verbs are two flavours, neither spending the other's window): then nothing is sent, and the
 * Decision says the message was throttled, so a loop cannot stream messages into a chat and the line is no way around the
 * window. It creates no Ticket, starts no work and claims none.
 */
function composeFallback(trigger: Trigger, host: AssessorHost): void {
  // An unknown slash command gets the verbs, every other message the generic sentence: two flavours of one line, and the
  // report names which line the chat got, in which language, and that no work was started.
  // `/status` is the card's question, not an unknown command: `answered()` gives it the card before this line is reached.
  const verb = unknownCommand(trigger.text)
  const window = withinWindow(verb ? 'verb' : 'fallback', trigger, host, Date.parse(host.status().now()))
  const receipt = answerReceipt(trigger)
  // The fallback keeps the receipt every answer takes, so its delivery settles on the same Decision a card's does.
  host.engine.answer(answerTo(verb ? 'verb' : 'fallback', placeOf(trigger), verb ? UNKNOWN_VERB : fallbackText(trigger.text),
    fallbackReport(trigger.text), window ? { status: 'throttled', last: window.last } : { id: receipt, status: 'pending' }))
  if (!window) host.settle(receipt)
}
/**
 * Answer `trigger` with the standing of the one Ticket it names (`#359`), read from the Store as the answer is composed: an id
 * or a prefix of one, `<repo>#<number>`, a bare `#<number>` only when exactly one Ticket has it, or a word of a title only when
 * exactly one live Ticket matches. A reference naming several resolves to none and the chat gets the candidates; an unknown
 * repository short name is refused with the names that exist. Nothing in it changes a Ticket, carries out a command or consults
 * a model, and the answer is recorded and delivered exactly as a card is, under the receipt of this message's answer.
 * @returns whether the Eval ended with an answer, so its card never reaches the main Session.
 */
function composeTicket(trigger: Trigger, host: AssessorHost): boolean {
  const asked = statusRef(trigger.text), ref = asked.ref ?? asked.unknown!
  // The Tickets a reference names are read from the Store as the answer is composed, and nothing else in it is looked up.
  return sendAnswer('ticket', trigger, ticketAnswer(resolveTicket(host.chat.state().tickets, ref), ref), host)
}
/** The Trigger of a candidate that names one Ticket, when that message is the whole of its assessment. */
function oneTicket(candidate: Pick<Candidate, 'triggers'>, host: AssessorHost): Trigger | undefined {
  const only = candidate.triggers.length === 1 ? candidate.triggers[0] : undefined
  return only && answering(only, host) === 'ticket' ? only : undefined
}
/**
 * The refusal a command gets for reasons that need no carrying out — no operator credential, a group, a sender the Policy
 * does not admit — or undefined when the command may be carried out.
 */
function fixedRefusal(trigger: Trigger, host: AssessorHost): { did: string; text: string; outcome: 'refused'; audit: Record<string, unknown> } | undefined {
  const refusal = host.chat.operator() === undefined ? { did: 'this deployment holds no operator credential', text: UNAVAILABLE }
    : trigger.addressed !== 'direct' ? { did: 'a command in a group is not the operator\'s alone', text: GROUP_REFUSAL }
      : undefined
  return refusal && { ...refusal, outcome: 'refused', audit: { effect: 'none' } }
}
/**
 * The refusal a command from a sender the Policy does not admit gets: recorded in the trail, and **not** in the chat. An answer
 * to an unauthorised chat would confirm the bot's capabilities to anyone who writes to it, and give every stranger a way to
 * make the instance send messages, so such a sender gets silence.
 */
const REFUSED_SENDER = { did: 'the sender is not on the Policy\'s list', text: '',
  audit: { effect: 'none', reply: 'none: a sender the Policy does not admit gets no answer' } }
/**
 * The Policy's own admission verdict for a command: a direct message from a listed sender who addresses the instance, or a
 * mention the gate admits from a listed sender. A sender the Policy does not list is never admitted, whatever a cell of its
 * admission table would say about an unlisted sender, because a command has no other authority than the list gives a person.
 */
function admittedBy(host: AssessorHost, trigger: Trigger): boolean {
  if (!allowedSender(host.settings(), trigger.actor)) return false
  const policy = policyOf(host.settings(), { scope: () => ({ listened: true, observed: false }) })
  return policy.answersStatus(trigger) || gateOf(host, trigger).admissible
}
/** The gate's verdict for `trigger`, on its own Thread, with the settings the host holds now. */
function gateOf(host: AssessorHost, trigger: Trigger): { admissible: boolean } {
  const policy = policyOf(host.settings(), { scope: () => ({ listened: true, observed: false }) })
  const thread = { key: threadKey(trigger.threads[0]!), ref: trigger.threads[0]!, createdAt: trigger.at, subscriptions: [], correlated: [],
    pending: [], meta: {} }
  return policy.gate(trigger, thread, [])
}
/**
 * The sender a command's reply and Decision name: the name the Policy's list gives the sender, so the reply names a person
 * rather than the Source's own id, and the id alone when the list holds none.
 */
function whoOf(host: AssessorHost, trigger: Trigger): string {
  const entry = allowedSender(host.settings(), trigger.actor)
  return entry?.name || entry?.id || trigger.actor.id
}
/** Whether a sent line is the reply a command's earlier `operate` Decision already recorded, which a restart replays as `answer`. */
const isReply = (decisions: readonly Pick<Decision, 'kind' | 'audit'>[], receipt: string): boolean => decisions.some(decision => decision.kind === 'operate'
  && (decision.audit as { operate?: { receipt?: { id?: string } } } | undefined)?.operate?.receipt?.id === receipt)
/**
 * The reply a command's chat gets, and the Decision that records it, composed once the command has been carried out.
 * @throws UserError when the Trigger has no Channel to answer in, or its reply is not the one its receipt names.
 */
function recordCommand(finished: { trigger: Trigger; command: ChatCommand }, carried: Awaited<ReturnType<typeof carryOut>>, host: AssessorHost): void {
  // A command is recorded once: the first outcome for its reply is the one the chat gets, and a later record of the same reply
  // (a pass repeating a refusal, an Eval still holding the Trigger) records nothing over it.
  if (host.store.receipts.get(replyId({ ...finished.trigger, meta: { ...finished.trigger.meta, command: true } }))) return
  const { command } = finished
  // A reply with no text is a silence: a sender the Policy does not admit gets nothing in its chat, and its Decision keeps the
  // text it did not send (`''`). Only a refusal may be silent; a carried-out command always has text of its own.
  const silent = carried.outcome === 'refused' && !carried.text && finished.trigger.addressed === 'direct'
  // The Trigger says it is a command before its reply is recorded, so the reply takes the receipt a command's reply takes.
  const trigger = { ...finished.trigger, meta: { ...finished.trigger.meta, command: true } }
  // The reply is queued under a receipt of its own: the one a status answer uses is an internal key, which this id is not.
  const receipt = { id: replyId(trigger), status: 'pending' as const }
  host.engine.operate(operateOutcome(placeOf(trigger), whoOf(host, trigger), command, carried, receipt))
  if (!silent) host.settle(receipt.id)
}
/** The refusal a command's chat gets when carrying it out failed: the route's own reason, in the chat, with nothing changed. */
function refused(finished: { trigger: Trigger; command: ChatCommand }, error: unknown, host: AssessorHost): void {
  const { trigger, command } = finished
  // A command the operator's own route would refuse (a Ticket that ended meanwhile) answers with that reason, in its chat.
  const why = error instanceof UserError ? reasonText({ code: error.code, values: error.values })
    : error instanceof Error ? error.message : String(error)
  const carried = { text: `That command was not carried out: ${`${why.charAt(0).toLowerCase()}${why.slice(1)}`.replace(/\.$/, '')}.`,
    outcome: 'refused' as const, did: why, audit: { effect: 'none' } }
  try { recordCommand(finished, carried, host) } catch (failed) { host.stopping() || console.warn('dsh-superagent could not record a refused command: %s', String(failed)) }
}
/**
 * Whether `trigger` is a command an Eval the gate admits holds: the Eval's card never reaches the main Session for it, and the
 * runtime's next pass carries it out instead, so no command is carried out inside the transaction that started its Eval.
 */
function commandHeld(trigger: Trigger, host: AssessorHost): boolean {
  const command = trigger.human ? chatCommand(trigger.text) : undefined
  if (!command) return false
  // A command in a group of a Source listening to that group is answered with its refusal there: in a group anyone could type
  // it, and saying why is better than silence (one whose Source does not listen keeps the filtered path it had). A direct
  // message's command waits for the pass that answers it — carrying it out, refusing it for the deployment, or recording a
  // stranger's silence in the trail alone — whenever the deployment holds an operator a chat command acts as.
  if (trigger.addressed === 'mention') return !!trigger.channel && host.scope(trigger)
  return commandRefusal(trigger, host) === undefined
}
/**
 * Why a command `trigger` may not be carried out, or undefined when it may: no operator credential in the deployment, a group
 * (which any of its members could type), or a sender the Policy does not admit. Every reason is answered in the trail; only the
 * first two are answered in a chat.
 */
function commandRefusal(trigger: Trigger, host: AssessorHost): { did: string; text: string; outcome: 'refused'; audit: Record<string, unknown> } | undefined {
  const fixed = fixedRefusal(trigger, host)
  if (fixed) return fixed
  return trigger.addressed === 'direct' && admittedBy(host, trigger) ? undefined : { ...REFUSED_SENDER, outcome: 'refused' }
}
/**
 * Refuse, in its chat, the command a Trigger carries that the runtime will not carry out: a group's command (where its Source
 * listens to the group), or a direct message's from a sender the Policy does not admit. The refusal is the line the chat
 * reads, in place of silence; nothing is carried out.
 * @returns whether the Trigger carries such a command, so the gate's ignore is not recorded over it.
 */
function answerCommands(trigger: Trigger, host: AssessorHost): boolean {
  const command = trigger.human ? chatCommand(trigger.text) : undefined
  if (!command) return false
  // A sender the Policy does not admit gets no reply: its refusal is recorded in the trail, and nothing is sent to its chat.
  const carried = commandRefusal(trigger, host) ?? { ...REFUSED_SENDER, outcome: 'refused' as const }
  try { recordCommand({ trigger, command }, carried, host) } catch (failed) {
    host.stopping() || console.warn('dsh-superagent could not record a refused command: %s', String(failed))
  }
  return true
}
/**
 * The commands a chat sends wait for each other: one command's effect is read by the next, so two `/pause`s are one action
 * and one "already paused", and the replies follow in the order the commands were sent. Each chat's queue is its own.
 */
const queues = new WeakMap<object, Map<string, Promise<unknown>>>()
/** How many command Triggers are remembered as taken: a chat types far fewer than that in any window a pass could repeat. */
const CARRIED_LIMIT = 4096
/** The last `limit` keys set, oldest first: remembering that a key was set without remembering every one. */
class Bounded<V> {
  private readonly entries = new Map<string, V>()
  constructor(private readonly limit: number) {}
  get size(): number { return this.entries.size }
  has(key: string): boolean { return this.entries.has(key) }
  add(key: string, value: V): void {
    this.entries.delete(key)
    this.entries.set(key, value)
    // A Map keeps insertion order, so its first key is the oldest: the one forgotten first.
    const oldest = this.entries.keys().next().value
    if (this.entries.size > this.limit && oldest !== undefined) this.entries.delete(oldest)
  }
}
/**
 * The command Triggers taken by a pass, so a command is carried out once: the pass that took a Trigger out of the Engine's list
 * still has it in hand while it carries it out, and a Trigger loaded afresh by a later pass is not the object it took. The fact
 * kept is the id alone, never a message's text.
 *
 * An entry has to outlive the pass that wrote it by one step — the same Trigger can be offered again while its command still
 * runs, and a reply asked for after the entry is gone would be recorded twice — so it is kept in a map bounded by
 * `CARRIED_LIMIT`, forgetting the oldest ids first. A forgotten id cannot come back: no Source resends a message it delivered.
 */
const known = new Bounded<true>(CARRIED_LIMIT)
/** Whether the command `trigger` carries was taken by a pass, or is being carried out by one now. */
const recorded = (trigger: Trigger): boolean => known.has(trigger.id)
/** How many command Triggers the runtime remembers as answered, never more than `CARRIED_LIMIT`: the bound a long life needs. */
export const commandsRemembered = (): number => known.size
async function commanded(command: { trigger: Trigger; command: ChatCommand }, host: AssessorHost,
  carry: () => Promise<Awaited<ReturnType<typeof carryOut>>> = () => carryOut(command.command, command.trigger,
    whoOf(host, command.trigger), host.chat)): Promise<Awaited<ReturnType<typeof carryOut>>> {
  const chat = command.trigger.threads[0]!.id.split(':')[0]!
  const perChat = queues.get(host) ?? new Map<string, Promise<unknown>>()
  queues.set(host, perChat)
  const next: Promise<Awaited<ReturnType<typeof carryOut>>> = (perChat.get(chat) ?? Promise.resolve()).catch(() => undefined).then(carry)
  perChat.set(chat, next)
  return next
}

/**
 * Implements the `Engine` `Assessor` port for proactive candidate evaluation in the main Session.
 * Relays each evaluation's candidate card to the main Session through the durable `assessment` effect, serves bounded `TriggerContext` and repository reads while the evaluation runs, and converts the main Session's assessment into an `AssessmentOutcome` for `Engine.decide`.
 * Depends on `SourceRegistry` (via `AssessorHost`) for source-specific thread context and on `Sessions` for deduplicated candidate delivery; the main Session's `orchestrator_eval*` tools call `context`, `read`, and `decide`.
 */
export class MasterAssessor implements Assessor {
  /** Per-evaluation read caches and thread contexts, keyed by `evalId`. */
  private readonly evals = new Map<string, EvalReads>()
  private readonly controller = new AbortController()
  /** Registers the handler that relays each Eval's candidate card, which a link lookup may delay for seconds. */
  constructor(private readonly host: AssessorHost) {
    // Start the evaluation deadline only after the main Session receives the candidate card, so a busy Session does not consume evaluation time.
    host.effects.handle('assessment', async ({ triggerId }, evalId) => {
      const candidate = this.host.engine.candidate(triggerId)
      if (candidate?.evalId !== evalId) return
      await this.host.deliver(`candidate:${evalId}`, JSON.stringify({ kind: 'candidate', ...await this.host.candidateCard(candidate) }),
        // The delivered-request ledger records every Trigger the card carries as it is handed over, so a save can show that the
        // request it cites reached the main Session. It is written before the message can be claimed into a turn.
        id => { for (const trigger of candidate.triggers) this.host.delivered(trigger.id, { messageId: id, evalId, at: new Date().toISOString() }) })
      this.host.engine.candidateDelivered(evalId)
    }, { limit: () => host.paused() ? 0 : 4 })
  }
  /**
   * Answer the candidate's status question itself, from the Store, and deliver it through the Source's Channel: see
   * `answerOf`. The card never reaches the main Session, so nothing turns the question into a Ticket.
   */
  answered(candidate: Candidate): void {
    // An unknown slash command gets `#354`'s fallback line before a card is composed: `#350` has no verb for it, its word is no
    // status question either, and left to the assessment it would only ever be ignored. Every other message is answered as it
    // always was: a status question by its card, and the rest by the assessment's `answers`.
    const only = candidate.triggers.length === 1 ? candidate.triggers[0] : undefined
    if (only && unknownCommand(only.text) && !statusCommand(only.text) && fallbackMessage(only, true, this.host)) {
      try { composeFallback(only, this.host) } catch (error) {
        if (error instanceof UserError) return
        throw error
      }
      return
    }
    if (composeAnswer(candidate, this.host)) return
    // A message that only asks about one named Ticket is answered from the Store, before an assessment could make it work.
    const ticket = oneTicket(candidate, this.host)
    if (ticket) {
      try { composeTicket(ticket, this.host) } catch (error) {
        if (error instanceof UserError) return
        throw error
      }
    }
  }
  /** Whether the Trigger carries a command the runtime refuses: it is answered in its chat, not ignored in silence. */
  commands(trigger: Trigger): boolean { return answerCommands(trigger, this.host) }
  /** Whether the Trigger carries a command that waits for the pass answering it rather than for an assessment. */
  holds(trigger: Trigger): boolean { return commandHeld(trigger, this.host) }
  /**
   * Answer the commands a chat sent and no pass has answered: carry each out through the operator's own services, or refuse it
   * for a reason that needs no carrying out, and record and send its reply. A command is an operator's own action on the
   * runtime, so a pause holds it nowhere, and one command per pass per chat keeps two in the order they were sent.
   */
  async commandsDue(triggers: Trigger[]): Promise<void> {
    // One pass carries out one command per chat, so two commands a person sent in a row are carried out in that order, each
    // seeing the effect of the one before; the runtime asks again for the rest on its next pass.
    const seen = new Set<string>()
    const one = triggers.filter(trigger => { const chat = trigger.threads[0]?.id.split(':')[0] ?? trigger.id
      if (recorded(trigger) || seen.has(chat)) return false; seen.add(chat); return true })
    await Promise.all(one.map(async trigger => {
      const command = trigger.human ? chatCommand(trigger.text) : undefined
      if (!command) return
      // A command refused for a reason that needs no carrying out is answered here, before anything is carried out: no operator
      // credential, or a group, whose refusal its Eval already recorded. A sender the Policy does not admit is refused too, but
      // silently, in the trail alone. A refusal here is fixed, so nothing is carried out (`??` never waits on `commanded`).
      const fixed = trigger.addressed === 'mention' ? undefined : commandRefusal(trigger, this.host)
      // The command is marked as this pass's, so no other pass offers it while it runs.
      known.add(trigger.id, true)
      const carried = fixed ?? await commanded({ trigger, command }, this.host)
      try { recordCommand({ trigger, command }, carried, this.host) }
      catch (error) { refused({ trigger, command }, error, this.host) }
      // A command answered under a paused runtime resumes nothing and queues no effect of its own: this pass asks for the next.
      this.host.requestPass()
    }))
  }
  /**
   * Wait for an answer's receipt to leave `pending` and record what it settled as on the same Decision, so the trail names the
   * delivery rather than the intent: `sent`, or `failed` with the reason the chat could never receive it.
   */
  settle(receipt: string): void {
    void this.settled(receipt).then(delivered => {
      if (delivered.status === 'pending') return
      const trigger = this.host.store.decisions.answerTrigger(receipt)
      // A replayed receipt another Decision already answered with `answer` (a command's reply a restart settled as one) stays as
      // that Decision recorded it; an `operate` Decision keeps what its command did, whatever its reply's delivery settled as.
      if (trigger && isReply(this.host.store.decisions.byThread(threadKey(trigger.threads[0]!)), receipt)) return
      // The Decision that answered the message keeps what it sent, and settles only the receipt: no answer is composed here, so
      // a card cannot be written over `#354`'s fallback line, nor the line over a card the question got.
      // Settled in place on that Decision, so the chat keeps one answer and its window counts that one answer rather than a new
      // one per settlement.
      const answered = this.host.store.decisions.answerDecisionOf(receipt)
      // The reason follows the delivery, and it is read from the flavour the answer already recorded, so a fallback line settles
      // as a fallback in every state: sent, failed, or a chat that can never receive it.
      if (answered && answerAudit(answered)) this.host.engine.settleAnswer(answered, delivered)
    }, error => { this.host.stopping() || console.warn('dsh-superagent could not record an answer\'s delivery: %s', String(error)) })
  }
  /** Wait for `receipt` to leave `pending`, and say what it settled as; one still queued when the runtime stops is recorded as such. */
  private async settled(receipt: string): Promise<AnswerReceipt> {
    const { store, stopping } = this.host
    for (let round = 0; round < SETTLE_ROUNDS; round++) {
      if (stopping()) return { id: receipt, status: 'pending' }
      const queued = store.receipts.get(receipt)
      if (queued?.status === 'sent') return { id: receipt, status: 'sent' }
      if (queued?.status === 'dropped') return { id: receipt, status: 'failed',
        why: queued.dropped?.reason === 'channelGone' ? 'gone' : 'the Source stopped listening to its conversation' }
      // The delivery is asked for here as well, so a reply already queued goes out even when no pass is about to run.
      this.host.requestPass()
      await this.host.sleep(SETTLE_INTERVAL_MS)
    }
    return { id: receipt, status: 'pending' }
  }
  /** Enqueues an `assessment` effect to deliver `candidate`'s card to the main Session. */
  request(candidate: Candidate): void {
    this.host.effects.enqueue('assessment', candidate.evalId, { triggerId: candidate.triggers[0]!.id })
  }
  /** Whether `evalId` is still the active evaluation for `trigger`. */
  private live(evalId: string, trigger: Trigger): boolean { return this.host.engine.candidate(trigger.id)?.evalId === evalId }
  /** Drop an Eval's context and reads once it finishes; any running load for it discards its result. */
  release(evalId: string): void { this.evals.delete(evalId) }
  /** Resolve the active evaluation for a trigger; historical triggers have none, and explicit requests are routed instead. */
  private evalFor(triggerId: string): { candidate: Candidate; trigger: Trigger } {
    const candidate = this.host.engine.candidate(triggerId)
    if (!candidate) throw new Error('No assessment is in progress for this trigger; it was already decided, timed out, or never reached assessment')
    if (candidate.strength === 'explicit') throw new Error(EXPLICIT)
    const trigger = candidate.triggers.find(item => item.id === triggerId)!
    return { candidate, trigger }
  }
  /** Returns or initializes the read cache for `evalId`, seeded with the trigger's own message and image references; throws if `evalId` has finished. */
  private reads(evalId: string, trigger: Trigger): EvalReads {
    let reads = this.evals.get(evalId)
    if (!reads) {
      // Reject reads after the evaluation ends so completed evaluations do not retain cached state.
      if (!this.live(evalId, trigger)) throw new Error(FINISHED)
      const context = this.host.threadContext(trigger)
      const messages = new Map([[context?.messageId ?? '', trigger.text]])
      reads = { cache: { snapshots: new Map(), images: new Map(), messages, cursors: new Set() } }
      this.evals.set(evalId, reads)
      this.imageReferences(context, trigger, trigger.text, context?.messageId ?? '', reads.cache)
    }
    return reads
  }
  private imageReferences(context: TriggerContext | undefined, trigger: Trigger, text: string, messageId: string, cache: ReadCache) {
    return (context?.images(text) ?? []).map(imageKey => {
      const imageId = `${messageId}/${imageKey}`
      cache.images.set(imageId, { id: messageId, text })
      return { message_id: messageId, image_key: imageKey, read: { trigger_id: trigger.id, resource: 'image', image_id: imageId } }
    })
  }
  /** Loads and caches the initial bounded thread window once per evaluation (including after a host restart). */
  private async seed(evalId: string, trigger: Trigger, caller?: AbortSignal): Promise<void> {
    caller?.throwIfAborted()
    const reads = this.reads(evalId, trigger)
    if (reads.context || reads.error !== undefined) return
    const thread = this.host.threadContext(trigger)
    if (!thread) { reads.error = NO_CONTEXT; return }
    let loading = reads.loading
    if (!loading) {
      // Guard against concurrent completion or replacement while async context loading is running.
      const current = () => this.evals.get(evalId)?.loading === loading
      // Defer start until `reads.loading` is assigned below so `current()` holds from the first step.
      loading = Promise.resolve().then(async () => {
        try {
          const timeout = AbortSignal.timeout(this.host.deployment.admissionContextTimeoutMs.get())
          const signal = AbortSignal.any([this.controller.signal, ...(caller ? [caller] : []), timeout])
          const commands = this.host.commands.withSignal(signal)
          const context = await admissionContext(thread, commands, this.host.deployment.admissionContextMaxPages.get())
          if (!current()) return
          reads.context = context
          // Allow pagination to continue from the end of the initial window.
          if (context.next) reads.cache.cursors.add(context.next)
          for (const message of context.messages) if (!message.deleted) {
            reads.cache.messages.set(message.id, message.text)
            this.imageReferences(thread, trigger, message.text, message.id, reads.cache)
          }
        } catch (error) {
          caller?.throwIfAborted()
          if (current()) reads.error = `Thread context unavailable: ${String(error).slice(0, 300)}. Use orchestrator_eval_read before deciding based on missing context.`
        }
      }).finally(() => { if (current()) delete reads.loading })
      reads.loading = loading
    }
    await loading
    caller?.throwIfAborted()
    if (!this.live(evalId, trigger)) throw new Error(FINISHED)
  }
  /**
   * Returns the `orchestrator_eval` payload: the trigger's text once (up to `TRIGGER_CHARS`), batch peers, related tickets
   * on the thread, the Policy version its Eval was built from, and the initial thread window (first five messages and five
   * on either side of the trigger, truncated to `WINDOW_CHARS` or `NEAR_CHARS` for its two nearest neighbours with total
   * length and image IDs, plus other loaded messages as `STUB_CHARS` previews; `orchestrator_eval_read` reads any message
   * in full by ID).
   * Assessment instructions live in the main Session's prompt (`prompts/admission.md`), not in this payload.
   */
  async context(triggerId: string, signal?: AbortSignal) {
    const { candidate, trigger } = this.evalFor(triggerId)
    await this.seed(candidate.evalId, trigger, signal)
    const { context, error } = this.evals.get(candidate.evalId) ?? {}
    const source = this.host.threadContext(trigger)
    const images = (text: string) => source?.images(text) ?? []
    const imageIds = (id: string, text: string) => { const keys = images(text); return keys.length
      ? { images: keys.map(key => `${id}/${key}`) } : {} }
    const cut = (text: string, limit: number) => text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length }
    const thread = context ? (() => {
      const shown = new Map(context.window.entries.map(entry => [entry.message.id, entry]))
      const at = context.messages.findIndex(message => message.id === source?.messageId)
      const messages = context.messages.map((message, index) => {
        const author = { id: message.id, from: message.from, ...message.bot ? { bot: true } : {} }
        if (message.deleted) return { ...author, deleted: true }
        if (!shown.has(message.id)) return { ...author, preview: message.text.replace(/\s+/g, ' ').slice(0, STUB_CHARS) }
        // The trigger's own text is already included once at the top level.
        if (index === at) return { ...author, at: message.at, trigger: true }
        const near = at >= 0 && Math.abs(index - at) <= 2
        return { ...author, at: message.at, ...cut(message.text, near ? NEAR_CHARS : WINDOW_CHARS), ...imageIds(message.id, message.text) }
      })
      return { complete: context.complete, loaded_messages: context.messages.length, source_found: context.window.source_found,
        ...context.next ? { next_cursor: context.next } : {}, messages }
    })() : { error: error ?? 'Call orchestrator_eval to load initial context', complete: false }
    const settings = this.host.settings()
    const others = candidate.triggers.filter(item => item.id !== trigger.id)
    return { trigger_id: trigger.id, strength: candidate.strength, mode: settings.eval.mode,
      source: { kind: trigger.source, actor: trigger.actor.id, thread: threadKey(trigger.threads[0]!), ...(trigger.url
        ? { url: trigger.url } : {}) },
      ...cut(trigger.text, TRIGGER_CHARS), ...imageIds(source?.messageId ?? '', trigger.text),
      ...others.length ? { batch: others.map(item => {
        const text = cut(item.text, WINDOW_CHARS)
        return { trigger_id: item.id, actor: item.actor.id, at: item.at, ...text, ...'chars' in text ? { read: `trigger/${item.id}` } : {} }
      }) } : {},
      // The rules are in the main Session's Policy section, which names the version the candidate's Eval was built from.
      ...relatedTickets(candidate.tickets), policy_version: candidate.policyVersion,
      thread }
  }
  /**
   * Serves bounded paginated text or image attachments from the evaluation's thread context or repository for
   * `orchestrator_eval_read`; `agent` is the main Session, which receives images as attachments.
   */
  async read(agent: Agent, read: EvalRead, signal: AbortSignal) {
      const { candidate, trigger } = this.evalFor(read.trigger_id)
      await this.seed(candidate.evalId, trigger, signal)
      const { cache } = this.reads(candidate.evalId, trigger)
      const { snapshots, images, messages, cursors } = cache
      const commands = this.host.commands.withSignal(AbortSignal.any([this.controller.signal, signal]))
      if (read.resource === 'image') {
        if (read.offset !== 0) throw new Error('Images are not paginated; use offset 0')
        const image = images.get(read.image_id!)
        if (!image) throw new Error('Unknown image reference. Read the source/root/thread for this trigger first and copy its image read arguments.')
        const source = this.host.threadContext(trigger)
        if (!source) throw new Error(NO_CONTEXT)
        const key = read.image_id!.slice(read.image_id!.indexOf('/') + 1)
        return source.image(agent, commands, image, key, this.host.deployment.stateDir, signal)
      }
      const cacheKey = JSON.stringify([read.resource, read.path, read.cursor, read.message_id])
      if (read.offset > 0) {
        const cached = snapshots.get(cacheKey)
        if (cached === undefined) throw new Error('Read this resource at offset 0 first')
        return textPage(read.resource, cached, read.offset, 4000)
      }
      let body: string
      const source = this.host.threadContext(trigger)
      if (read.resource === 'message') {
        const message = messages.get(read.message_id ?? source?.messageId ?? '')
        if (message === undefined) throw new Error('Unknown message reference. Use resource=root/parent or read the thread first; copy a returned message read call.')
        body = message
      }
      else if (read.resource === 'thread' || read.resource === 'root' || read.resource === 'parent') {
        if (!source) throw new Error(NO_CONTEXT)
        if (read.cursor !== undefined && !cursors.has(read.cursor)) throw new Error('Unknown thread cursor. First call {resource:"thread"}; then copy the returned next_read exactly.')
        const result = await source.read(commands, read.resource, read.cursor)
        const references = result.messages.filter(message => !message.deleted).flatMap(message => {
          messages.set(message.id, message.text)
          return this.imageReferences(source, trigger, message.text, message.id, cache)
        })
        if (result.next) cursors.add(result.next)
        const next = result.next ? { trigger_id: trigger.id, resource: 'thread', cursor: result.next } : null
        body = JSON.stringify({ images: references, next_read: next, ...result.body })
      }
      else {
        body = await readRepositoryPath(commands, read.path!, read.resource === 'directory' ? 'directory' : 'file')
      }
      snapshots.set(cacheKey, body)
      return textPage(read.resource, body, read.offset, 4000)
  }
  /**
   * Whether the host answers the Trigger's message itself with `#354`'s fallback line, where the assessment would end it as an
   * `ignore`: a direct message from an admitted sender that is no command, no status question and no request the Ticket path
   * takes over. The Engine asks just before it records such an ignore, which is the silence the issue ends, and the answer the
   * host records becomes the message's reply too; a Trigger no Eval holds any more answers no.
   */
  answers(triggerId: string): boolean {
    const candidate = this.host.engine.candidate(triggerId)
    const trigger = candidate?.triggers.find(item => item.id === triggerId)
    if (!trigger || (unknownCommand(trigger.text) && !statusCommand(trigger.text))
      || !fallbackMessage(trigger, candidate!.triggers.length === 1, this.host)) return false
    // A message that names one Ticket is `#359`'s question, answered from the Store rather than with the fallback line.
    if (answering(trigger, this.host) === 'ticket') {
      const ticket = oneTicket(candidate!, this.host)
      if (ticket) {
        try { composeTicket(ticket, this.host) } catch (error) {
          if (error instanceof UserError) return false
          throw error
        }
        return true
      }
    }
    try { composeFallback(trigger, this.host) } catch (error) {
      // A message the Engine refuses is the assessment's, which records why it decided nothing.
      if (error instanceof UserError) return false
      throw error
    }
    return true
  }
  /** Converts the assessment into an outcome under current settings and passes it to `Engine.decide` for policy verification. */
  async decide(triggerId: string, result: z.infer<typeof AssessmentSchema>, signal?: AbortSignal): Promise<{ state: string; ticket_id?: string; reason: string }> {
    const { candidate } = this.evalFor(triggerId)
    signal?.throwIfAborted()
    // A composed answer goes through Engine.answer, which keeps its receipt; an assessment never records one itself.
    let outcome: Outcome = assessmentOutcome(result, this.host.settings(), candidate.strength)
    if (outcome.kind === 'accept' && outcome.acknowledgement) outcome = { ...outcome, acknowledgement: checkedImText(outcome.acknowledgement) }
    const decision = this.host.engine.decide(triggerId, { ...outcome, evalId: candidate.evalId })
    return { state: decision.kind, ...(decision.ticketId ? { ticket_id: decision.ticketId } : {}), reason: reasonText(decision.reason) }
  }
  /** Aborts any in-flight thread context or repository read commands when the runtime stops. */
  stop(): void { this.controller.abort() }
}
