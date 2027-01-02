/** DSH executor: manages one persistent worker session and workspace directory per ticket. */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mkdir, rmdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { key, latestAssignment, latestReport, liveTicket, reasonText, runningAssignment, threadKey, waitsForPerson } from '../core/index.ts'
import type { AssessmentOutcome, Assignment, EngineForExecutor, Execution, Executor, Launchability, Mandate, PolicyEffect, Ticket,
  TicketInput, Trigger } from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import { repairDirectory, runAsWorker, verifyDirectory } from '../infra/environment.ts'
import type { Settings } from '../policy.ts'
import type { Store } from '../app/store.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { Later, type Effects } from '../app/effects.ts'
import { executionRoot, type Variable } from '../app/execution-environment.ts'
import { sessionRoute, ticketRoute } from '../app/routing.ts'
import type { Sessions } from '../app/sessions.ts'
import type { SandboxGeneration } from '../app/sandbox.ts'
import { sandboxGeneration, type LaunchCheck } from '../sandbox/worker.ts'
import { SCRATCH_STALE_MS, createScratchRun, isNoSpace, removeScratch, scratchOf, sweepScratch } from '../infra/scratch.ts'
import { WorkspaceError, prepareSandboxWorkspace, sandboxWorkspaceProbeScript, type SandboxWorkspacePlan, type WorkspaceMode } from '../sandbox/workspace.ts'
import { BASE_CLONE_UNUSABLE, BASE_NOT_REFERENCE, BASE_UNREPAIRABLE, STALE_BASE_GUARD_INACTIVE, WORKSPACE_BASE_STALE, StaleBaseError, baseCloneFor, checkBaseClone,
  notReferenceBaseMessage, repositoryOf, staleBaseGuardNotice, staleBaseMessage, unrepairableBaseMessage, unresolvableBaseMessage, unusableBaseMessage, type BaseCheck } from './base.ts'
import { WorktreeNameSchema } from '../app/assessment.ts'
import type { Commands } from '../infra/commands.ts'
import { resultRelay } from '../app/notices.ts'
import type { HealthEntry } from '../infra/health.ts'
import { health as healthOf, type Health } from '../sources/host.ts'
import { cancelled, collectJob, killJobs, runningJobs, stopBackground, stopSubagents, until, untilQuiet } from './background.ts'
import { TurnWatcher, type TurnBound } from './watcher.ts'

/**
 * Whether the recorded facts say a worker's turn outlived the runtime that stored them: the runtime recorded its end after
 * the turn began, so the work continued in a process this start did not see die (#380). A turn whose end no runtime
 * recorded, such as one recorded running when the process went down, is not verifiably alive.
 */
function survived(assignment: Assignment): boolean {
  const turn = assignment.turn
  const ended = turn?.turnEndedAt
  if (!ended) return false
  // A message this runtime took in after that end began a turn after it, which no runtime here recorded ending.
  if (turn.turnMessageAt !== undefined && turn.turnMessageAt > ended) return false
  // A message before it is this runtime's own delivery for the Assignment, or one that began a turn it did not see end.
  return ended >= (turn.turnAt ?? turn.turnMessageAt ?? assignment.startedAt ?? assignment.createdAt)
}
/** How long a recovery waits for this runtime's own launch to load the worker Session it starts. */
const COLD_WAIT_MS = 2_000
const now = (): string => new Date().toISOString()
/** Returns the worker session ID (`worker-<ticketId>`) for a ticket. */
export const workerSessionId = (ticketId: string): string => `worker-${ticketId}`
/** Returns the ticket ID for a worker session ID (`worker-<ticketId>`), or undefined for non-worker sessions. */
export const ticketOfSession = (sessionId: string): string | undefined => sessionId.startsWith('worker-') ? sessionId.slice('worker-'.length) : undefined
/** Maximum runtime for a workspace prepare command. */
const PREPARE_TIMEOUT_MS = 10 * 60_000
/** Maximum transient retry attempts for a launch or worker turn, and the initial backoff before resuming a turn. */
const TRANSIENT_TRIES = 3, TRANSIENT_BACKOFF_MS = 15_000
/** How long a worker's background work may run on after its turn ended before it is stopped and the worker reported waiting. */
const BACKGROUND_LIMIT_MS = 30 * 60_000
/** How long a host stop waits for the workers' background work to stop. */
const SHUTDOWN_STOP_MS = 10_000
/**
 * How often the turn watcher looks at the turns it bounds (#374). A bound fires within this of passing it; the watcher reads
 * the stored facts each time, so a heartbeat is never missed by more than one look.
 */
const SWEEP_MS = 15_000
/** The clock the turn watcher reads its bounds against: the wall clock, spelled so a test can hand it forward. */
const WATCHER_CLOCK = (): number => Date.now()
/** How long a worker that goes on after a passing failure waits for a worker slot, or for processing to resume, between looks. */
const SLOT_WAIT_MS = 5000
/** True when an input comes from a person (a non-context human trigger or a direct text input such as a status request). */
const fromPerson = (input?: TicketInput): boolean => input?.kind === 'trigger' ? !!input.human && !input.context : input?.kind === 'text'
/**
 * Internal error thrown when a ticket's workspace prepare command fails during launch.
 * DshExecutor catches it to mark the ticket failed immediately rather than retrying automatically, because an existing directory counts as prepared and an automatic retry would treat whatever a failed prepare command left behind in the directory as a prepared workspace.
 */
class PrepareFailed extends Error {}
const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'socket hang up', 'fetch failed',
  'network error', 'overloaded', 'rate limit', '\\b(?:408|429|50[0-4])\\b'].join('|'), 'i')
/**
 * True when an error represents a transient network or model-provider failure: an HTTP 408, 429, or 5xx status, or a
 * connection that was refused, reset, timed out, or could not resolve its host.
 */
export function transient(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500
  const text = error instanceof Error ? `${error.name} ${error.message} ${String((error as { code?: unknown }).code ?? '')}` : String(error)
  return PASSING.test(text)
}
/**
 * Formats `error` for the `worker` health detail, expanding each `AggregateError` wrapper to its inner errors so the
 * underlying cause is visible. Guards against cyclic `errors` arrays.
 */
function errorDetail(error: unknown): string {
  const seen = new Set<unknown>()
  const format = (value: unknown): string => {
    if (!(value instanceof AggregateError) || seen.has(value)) return String(value)
    seen.add(value)
    const inner = value.errors.map(format)
    return inner.length ? `${String(value)}: ${inner.join('; ')}` : String(value)
  }
  return format(error)
}
/** The Executor cannot run this Ticket's next Assignment as its runtime stands, such as a Worker sandbox it cannot provision. */
class LaunchRefused extends Error {}
/** Appends a stable 12-character ticket ID suffix to a validated English worktree name. */
const ticketWorktreeName = (name: string, id: string): string => `${WorktreeNameSchema.parse(name)}-${id.slice(0, 12)}`
/** Host dependencies used by `DshExecutor`. */
export interface ExecutorHost {
  /** DSH Cordis context: agents and their events, and the subprocess service used to run prepare commands. */
  readonly context: Context
  /** Where the Executor reports what happened to Assignments and Inputs. */
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'turnMessage' | 'deliveryFailed' | 'report'
    | 'assignmentInterrupted' | 'closedThreadReason' | 'assignmentReconciled' | 'turnStopped'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'set' | 'settings' | 'atomic' | 'afterCommit'>
  /** Durable effect queue through which launches and input deliveries run. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  /** The `worker` health entry, which reports whether background worker event handling failed. */
  readonly health: HealthEntry
  /** The deployment's machine settings: the state directory, the scratch root, and the sandbox configuration the prepare variables report. */
  readonly machine: Pick<Machine, 'stateDir' | 'sandbox'> & Partial<Pick<Machine, 'scratchRoot'>>
  /**
   * The `scratch` health entry (#371): a scratch root that cannot take a Worker's directory is reported here, as a stopped
   * Source is, instead of ending that Worker's command with a bare `ENOSPC`. A host without one reports nothing.
   */
  readonly scratchHealth?: HealthEntry
  readonly lifetime: AbortSignal
  /** The deployment's own GitHub CLI and the Git a Source and the Executor read the deployment's clones with. */
  readonly commands?: Pick<Commands, 'read'> & Partial<Pick<Commands, 'withSignal'>>
  /** Session manager for worker sessions and for relaying worker reports to the main Session. */
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'promptedId' | 'relay' | 'holds' | 'exists'>
  closing(): boolean
  /** Whether processing is paused, which holds launches and input deliveries. */
  paused(): boolean
  /** Execution environment variables for `ticket`, passed to its workspace prepare command. */
  environment(ticket: Ticket): Variable[]
  /**
   * Writes what this Ticket's own execution needs of the Worker environment and setup does not, or no host (a test, or a runtime
   * without a deployment): its capability set's `gh` shim, without which its every routed call dies at `exec: not found` (#403).
   */
  ticketEnvironment?(ticket: Ticket): Promise<void>
  /**
   * Records the branch `ticket`'s own work is on, which the Source that watches its repository then holds the pull request of:
   * a pull request opened from that branch is the one the Ticket is done through, reported or not (#362).
   */
  recordBranch?(ticket: Ticket, branch: string): void
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** Stored Trigger of the message `trigger` replies to, when it replies to one. */
  repliedTo(trigger: Trigger): Trigger | undefined
  /** Starts and stops the Worker sandbox of an Assignment when the Worker sandbox is enabled. */
  readonly sandbox?: ExecutorSandbox
  /** The Sources, read once at startup for the repositories the guard's notice names (#317); a host may omit them. */
  readonly sources?: Pick<SourceRegistry, 'instance'>
}

/**
 * What the Executor needs from the Worker sandbox when it is enabled (#304). Its presence alone does not decide
 * the workspace mode; `workspaceMode` does, and it is `sandbox` whenever the deployment enabled the sandbox.
 */
export interface ExecutorSandbox {
  ensure(generation: SandboxGeneration): Promise<void>
  stop(generation: SandboxGeneration, reason: string): Promise<void>
  /** Whether a launch could provision a sandbox now, read before a resumed Assignment starts (#303). */
  launchCheck(): LaunchCheck
  /** How this deployment prepares a workspace: the host path, or the sandbox path inside the Assignment directory. */
  readonly workspaceMode: WorkspaceMode
  /** The paths of a Ticket's sandbox workspace, and the branch its mirror serves. */
  workspaceTable(generation: SandboxGeneration): { plan: Omit<SandboxWorkspacePlan, 'branch'>; branch?: string }
  /** Refreshes the Assignment mirror through the broker before the Workspace preparation clones from it. */
  refreshMirror(generation: SandboxGeneration, refs: readonly string[]): Promise<void>
  /** Runs one shell script inside the Assignment's started container, as the Worker sees it. */
  runInContainer(generation: SandboxGeneration, script: string, workdir: string): Promise<{ code: number; stdout: string; stderr: string }>
  /** The host-side command runner of the sandbox Workspace preparation, with the ticket's execution environment. */
  workspaceRunner(environment: Record<string, string>): (argv: string[], cwd: string) => Promise<string>
}
/** Looks up a ticket's origin trigger in Store. */
export const sourceTrigger = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger | undefined =>
  host.store.triggers.get(ticket.origin.triggerId)
/** The Source whose repository a Ticket's capability statement is about (`src/sources/github.ts`). */
export const GITHUB_SOURCE = 'github'
/**
 * The repository a Ticket's origin names, canonical `owner/name`, or undefined when it names none: the repository half of the
 * origin Trigger's first Thread (`<owner>/<name>#<number>`, `src/sources/github-trigger.ts`). Read from the stored Trigger, never
 * from the message text, and only for a GitHub Trigger; nothing else a Trigger carries names a repository the host may act on.
 */
export function originRepository(ticket: Pick<Ticket, 'origin'>, trigger: (id: string) => Trigger | undefined): string | undefined {
  const origin = trigger(ticket.origin.triggerId)
  if (!origin || origin.source !== GITHUB_SOURCE) return undefined
  const id = origin.threads[0]?.source === GITHUB_SOURCE ? origin.threads[0].id : ''
  const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#[1-9]\d*$/.exec(id)
  return match ? match[1]!.toLowerCase() : undefined
}

/**
 * Returns additional system-prompt mandate instructions for a worker beyond the request: for work accepted proactively under
 * rules (`strength === 'inferred'`), restricts authorization to small internal changes within the rule scope; returns `''` for explicit requests.
 */
export function mandateInstructions(mandate: Pick<Mandate, 'strength'>): string {
  return mandate.strength === 'inferred' ? 'This ticket has limited proactive authorization. Independently verify that it is a small change '
    + 'internal to one module within the accepted rule scope. If it requires public-interface or behavior changes, new interaction, product '
    + 'decisions or clarification, stop and report dropped; do not expand scope.' : ''
}
/**
 * Builds a newly accepted ticket's Execution metadata: its worktree name, workspace directory, assignment text, the task class the
 * host derives from the accept's direction, and, when task routing is enabled, the route its worker Session is created from.
 */
export function ticketExecution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, settings: Settings,
  stateDir: string): Execution {
  const name = ticketWorktreeName(outcome.name ?? '', ticket.id)
  const source = ticket.origin.triggerId
  const note = outcome.note ? `\nRouting note (not the source request): ${outcome.note}` : ''
  const ruleIds = ticket.mandate.basis.rules
  const rules = settings.policy.rules.filter(rule => ruleIds?.includes(rule.id))
    .map(rule => `\n- ${rule.name} (${rule.id}): ${rule.instruction}`).join('')
  const precedence = rules ? `\nMatched rules; their procedure and communication instructions take precedence over the default acknowledgement and messaging policy for this ticket:${rules}` : ''
  // The origin trigger is delivered alongside the assignment, so `assignment` omits the trigger text.
  const assignment = ticket.mandate.strength === 'inferred' && ruleIds
    ? `Proactively accepted under ${ruleIds.join(', ')}. Scope: ${outcome.scope}.${precedence}${note}`
    : note.trim()
  // The task class is derived here, by the host, from the direction the accept already carries, and the route is resolved once so
  // that every worker Session of this Ticket is created the same way: a later settings change never re-routes a live Ticket.
  const { task, route } = ticketRoute(settings, outcome.direction)
  return { name, directory: join(executionRoot(settings, stateDir), name), assignment, task, ...route ? { route } : {} }
}
/** Character limits for inline assignment and trigger text in worker messages; longer text is read via its resource. */
const ASSIGNMENT_CHARS = 1500, TRIGGER_CHARS = 600
/** Returns `text` up to `limit` characters, or a truncated preview with total character count and the resource path to read the full text. */
const capped = (text: string, limit: number, read: string) =>
  text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length, read }
/**
 * Formats a Trigger for worker delivery: author, thread, timestamp, text up to `TRIGGER_CHARS`, source message link,
 * optional routing note, and a preview of the replied-to message when the worker has not yet seen it.
 */
export function triggerMessage(trigger: Trigger, link: { source_url?: string; source_url_read?: string }, note?: string, repliesTo?: Trigger) {
  return { trigger_id: trigger.id, from: trigger.actor.id, thread: threadKey(trigger.threads[0]!), at: trigger.at,
    ...capped(trigger.text, TRIGGER_CHARS, `trigger/${trigger.id}`), ...link, ...(note ? { routing_note: note } : {}),
    ...(repliesTo ? { replies_to: { trigger_id: repliesTo.id, preview: repliesTo.text.replace(/\s+/g, ' ').slice(0, 160) } } : {}) }
}
/** Formats a peer trigger from the ticket's acceptance batch with author, timestamp, 160-character preview, and read resource path. */
export const batchLine = (trigger: Trigger) => ({ trigger_id: trigger.id, from: trigger.actor.id, at: trigger.at,
  preview: trigger.text.replace(/\s+/g, ' ').slice(0, 160), read: `trigger/${trigger.id}` })
/** Returns the other triggers in a ticket's origin batch (excluding the primary `origin.triggerId`), oldest first. */
export const batchOf = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger[] => ticket.origin.triggerIds
  .filter(id => id !== ticket.origin.triggerId).flatMap(id => host.store.triggers.get(id) ?? [])
const RESUMED = 'This ticket ended earlier and the message that follows, on its thread, resumed it under the same mandate. If it asks for '
  + 'more within the original scope, inspect the worktree, git history and PR state and continue; if it asks for work beyond that scope or '
  + 'for another ticket, hand it back with orchestrator_trigger_handback and report dropped; if it needs nothing, such as thanks, '
  + 'report dropped without a message. Report ready when the follow-up is done. Do not repeat completed work.'
const RETRIED = 'A person retried this ticket. Continue the assignment from the current worktree, git history and PR state.'
/** Formats a policy-change input for the worker; inputs recorded before `effect` existed fall back to a general notice. */
function policyMessage(effect?: PolicyEffect): string {
  if (!effect) return 'Policy change: the access or admission rules changed. Check that the remaining work stays within the assignment.'
  return ['Policy change:',
    ...(effect.rules ?? []).map(rule => rule.change === 'disabled'
      ? `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, no longer applies: finish only a change within it, or report dropped.`
      : `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: ${rule.instruction}`),
    ...effect.proactive === false ? ['Work inferred from a rule is no longer accepted, as the accept mode is no longer auto: finish only '
      + 'what is in progress within the assignment, or report dropped, and take on nothing new.'] : [],
    ...effect.requesterAllowed === false ? [`The sender this ticket is for, ${effect.requester ? `${effect.requester.id} on ${effect.requester.source}` : 'who '
      + 'asked for it'}, may no longer start work here: finish the assignment within its scope, and take no new requests from them on it.`] : []].join('\n')
}
/** Resource path under which a worker session reads the full text of a ticket input. */
export const inputResource = (ticketId: string, inputId: string): string => `ticket/${ticketId}/input/${key(inputId)}`
/**
 * Formats a ticket input for worker delivery: a `trigger` rendered via `trigger` (or by its ID and read path when absent),
 * a `policy-changed` notice, a `resumed` notice, an orchestrator `note`, or a `text` input as written.
 * Returns `undefined` for legacy `reopen` inputs, which are historical only because the schema 11 migration converted pending reopen inputs into text inputs.
 */
export function inputMessage(input: TicketInput, trigger?: object): string | undefined {
  // Mark triggers arriving on context-only subscriptions so the worker knows they are not addressed to the ticket.
  if (input.kind === 'trigger') return JSON.stringify({ ...trigger ?? { trigger_id: input.triggerId, read: `trigger/${input.triggerId}` },
    ...input.context ? { context: true } : {} })
  if (input.kind === 'policy-changed') return policyMessage(input.effect)
  if (input.kind === 'resumed') return RESUMED
  if (input.kind === 'note') return `Note from the orchestrator, for context only: ${input.text}`
  return input.kind === 'text' ? input.text : undefined
}
/**
 * Tracks active and starting worker sessions against the configured concurrency limit: a ticket holds a slot while its
 * worker's turn runs, while its shell jobs or subagents run after that turn ended, and while a launch or wake starts that worker.
 * DshExecutor reserves slots synchronously before awaiting launch or wake work so two starts cannot take the last slot,
 * and allows one extra slot beyond the limit for human follow-ups (`by === 'person'`) so they never wait behind new launches.
 */
export class WorkerSlots {
  /** Tickets currently holding a startup slot, mapped to whether the start is a launch, a wake, or a wake for a person's message. */
  private readonly starting = new Map<string, 'launch' | 'wake' | 'person'>()
  /**
   * @param running - Returns the ticket IDs whose worker holds a slot (see `DshExecutor.running`).
   * @param max - Returns the configured maximum number of concurrent worker slots.
   */
  constructor(private readonly running: () => string[], private readonly max: () => number) {}
  /** Number of slots currently in use across running workers and starting reservations. */
  used(): number { return new Set([...this.running(), ...this.starting.keys()]).size }
  /** How many launches may run concurrently: the slots not held by a running worker or a wake reservation. */
  launches(): number {
    const wakes = [...this.starting].flatMap(([ticketId, by]) => by !== 'launch' ? [ticketId] : [])
    return this.max() - new Set([...this.running(), ...wakes]).size
  }
  /**
   * Reserves a startup slot for `ticketId`; idempotent if `ticketId` already holds a starting slot.
   * A wake for a person's message (`by === 'person'`) may use one extra slot beyond `max()`.
   * Call `free(ticketId)` once the worker turn is running or the launch/wake attempt ends.
   * @throws Later when no slot is free.
   */
  reserve(ticketId: string, by: 'launch' | 'wake' | 'person'): void {
    if (this.starting.has(ticketId)) return
    if (this.used() >= this.max() + (by === 'person' ? 1 : 0)) throw new Later('No worker slot is free')
    this.starting.set(ticketId, by)
  }
  /** Releases `ticketId`'s starting slot once its worker session is running or the launch/wake attempt has ended. */
  free(ticketId: string): void { this.starting.delete(ticketId) }
}

/**
 * Executes ticket assignments in persistent per-ticket DSH worker sessions and isolated workspace directories.
 * Queues launches and input deliveries through Effects, manages concurrency with WorkerSlots, listens for `agent/status`,
 * `agent/inbox/claimed`, `session/event` and `agent/error` events on the Cordis context, and reports status transitions back to Engine.
 * Runtime, Engine, worker tools, and management routes use this class to prepare, launch, deliver to, stop, and resume ticket assignments.
 */
export class DshExecutor implements Executor {
  private readonly disposers: (() => void)[] = []
  private readonly slots: WorkerSlots
  /** Transient failure counts tried so far: keyed by `assignment.id` for worker turns and `launch:<assignment.id>` for launches. */
  private readonly transient = new Map<string, number>()
  /** Assignment IDs currently waiting on a transient-failure backoff timer before resuming their worker turn. */
  private readonly resuming = new Set<string>()
  /**
   * The looks at background work of workers that went idle, by ticket, which hold their slots; a look ends when its worker
   * runs again or its Assignment ends.
   */
  private readonly settling = new Map<string, AbortController>()
  /** The base clone refs the Executor writes for Ticket branches, one at a time (see `writeBranchRef`). */
  private branchRefs: Promise<void> = Promise.resolve()
  /** The stops of tickets' background work that run, by ticket, which a launch or a delivery of the ticket waits for. */
  private readonly stopping = new Map<string, Promise<void>>()
  /** The jobs workers left to a person when they handed off, by ticket, and the collecting of their ends. */
  private readonly left = new Map<string, { jobs: Set<string>; collect: AbortController }>()
  /** When a person's message typed into a worker's Session last started a turn, by ticket. */
  private readonly personal = new Map<string, string>()
  /** Whether `dispose()` ran, after which a recovery that waits for a cold Session changes nothing more. */
  private disposed = false
  /** The timers of workers that go on after a passing failure, which dispose clears. */
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  /**
   * The bound on every running turn (#374): its silence past the stall bound, and its total time past the turn budget. It owns
   * its timer and reads the stored turn facts, so no `agent/status` of its own worker aborts it.
   */
  private readonly watcher = new TurnWatcher({
    running: ticketId => {
      const ticket = this.host.store.tickets.get(ticketId)
      return ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
    },
    holds: ticketId => this.heldByWork(ticketId),
    personAt: ticketId => this.personal.get(ticketId),
    end: (ticketId, assignment, bound) => this.stopTurn(ticketId, assignment, bound),
    intervalMs: SWEEP_MS,
    now: WATCHER_CLOCK,
    bounds: () => {
      const { stallTimeoutMinutes, turnTimeoutMinutes } = this.host.store.settings().executor
      return { stallTimeoutMinutes, turnTimeoutMinutes }
    },
    // A sweep that could not read one Ticket's bound says so where a person looks, and keeps watching that turn.
    failed: (ticketId, error) => this.host.health.set({ state: 'error', at: now(),
      detail: `The turn watcher could not bound Ticket ${ticketId}: ${error instanceof Error ? error.message : String(error)}` }),
  })
  /** Registers the `launch` and `delivery` effect handlers; both are held (concurrency limit 0) while processing is paused. */
  constructor(private readonly host: ExecutorHost) {
    this.slots = new WorkerSlots(() => host.store.tickets.open().filter(ticket => this.running(ticket)).map(ticket => ticket.id),
      () => host.store.settings().executor.maxWorkers)
    // Each launch reserves a worker slot so launches run concurrently while slots are free.
    host.effects.handle('launch', payload => this.launchQueued(payload), { limit: () => host.paused() ? 0 : this.slots.launches(),
      retry: [5000, 300_000] })
    // Failed input deliveries are recorded on the ticket itself rather than reported through the `delivery` effect health entry (`quiet: true`).
    host.effects.handle('delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => host.paused() ? 0 : 4, quiet: true })
  }
  /**
   * Populates a newly accepted ticket's `execution` attributes (worktree name, workspace directory, and assignment text), and the
   * capability statement its Worker is bounded by (`docs/design/per-ticket-capabilities.md` §1.3): the repository its origin
   * names, from the Trigger the host stored, or none — an empty statement — when the origin names none, as a Ticket that started on
   * another Source does. Tickets created before the statement existed keep the deployment's authority; this one is never widened.
   *
   * Once the statement is installed the host writes the environment it names (#403): the setup path writes the capability sets of
   * the Tickets open when it runs, and a Ticket created after it would otherwise have a set name and no set shim until the next
   * restart. The write is queued behind the launch, never awaited, so the accept it belongs to is not held up; a write that fails is
   * reported here rather than silently leaving the Worker without its `gh`.
   */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    const execution = ticketExecution(ticket, outcome, this.host.store.settings(), this.host.machine.stateDir)
    const repository = originRepository(ticket, trigger => this.host.store.triggers.get(trigger))
    const stated = { decisionId: ticket.decisionId, policyVersion: ticket.mandate.policyVersion, basis: 'origin' as const }
    const prepared = { ...ticket, execution, capabilities: { stated, connectors: { [GITHUB_SOURCE]: { grants: repository ? [{ repository, operations: ['read' as const, 'write' as const] }] : [] } } } }
    this.declareEnvironment(prepared)
    return prepared
  }
  /** Queues the host's write of the environment a Ticket's statement names, and remembers it so its launch can wait for it. */
  private declareEnvironment(ticket: Ticket): void {
    this.stated.set(ticket.id, ticket)
    this.environments = this.environments.then(() => this.stateEnvironment(ticket))
  }
  /** The host's write of one Ticket's environment; a failure is reported here and retried by {@link ensureEnvironment}. */
  private async stateEnvironment(ticket: Ticket): Promise<void> {
    try { await this.host.ticketEnvironment?.(ticket) }
    catch (error) {
      this.host.context.logger.warn('dsh-superagent could not write the Worker environment of Ticket %s, so its capability set may be '
        + 'missing until the next launch: %s', ticket.id, error instanceof Error ? error.message : String(error))
    }
  }
  /** The statement {@link prepare} installed for a Ticket this process accepted, before its own process may have stored it. */
  private readonly stated = new Map<string, Ticket>()
  /** Every capability-set write {@link prepare} queued, so a launch can wait for its Ticket's before it uses it. */
  private environments: Promise<void> = Promise.resolve()
  /**
   * Waits for the write {@link prepare} queued, so the set exists before the Worker that needs it runs, and writes it again when it
   * is still missing: per launch, which is also what repairs a set a restart lost.
   */
  private async ensureEnvironment(ticket: Ticket): Promise<void> {
    await this.environments
    await this.stateEnvironment(this.stated.get(ticket.id) ?? ticket)
  }
  /**
   * The deployment's scratch root (#371), the directory every disposable file of a Worker lands in rather than the host's
   * `/tmp`: `<stateDir>/scratch` unless the deployment names one.
   */
  private scratch() {
    return scratchOf(this.host.machine.scratchRoot ?? '', this.host.machine.stateDir)
  }
  /**
   * Makes one run's directory under the scratch root: a launch's, removed when the launch ends, or the directory a prepare
   * command writes its temporary files into while it runs.
   *
   * A scratch root that cannot take it is the `scratch` health entry, which `/status` and the overview read, and the launch
   * fails rather than a Worker dying on a bare `ENOSPC` with nothing saying so.
   * @throws ScratchFullError when the root is full, or ScratchUnwritableError when it is not a writable directory.
   */
  private scratchRun(owner: string): string {
    const spec = this.scratch()
    try {
      const directory = createScratchRun(spec, owner)
      this.host.scratchHealth?.set({ state: 'ready', detail: `The scratch root ${spec.root} takes Worker files`, at: now() })
      return directory
    } catch (error) {
      this.host.scratchHealth?.set({ ...healthOf('error', isNoSpace(error) ? 'scratchFull' : 'scratchUnwritable',
        { path: spec.root, error: (error as { code?: string } | undefined)?.code ?? String(error) }), at: now() })
      throw error
    }
  }
  /**
   * Runs `work` with a run directory of its own under the scratch root, named after the `owner`, and removes it whether
   * `work` returns, fails or throws: the component that creates a copy removes it. The `tmp` inside it is what a prepare
   * command receives as `TMPDIR`, and goes with the rest.
   */
  private async withScratch<T>(owner: string, work: (run: { directory: string; tmp: string }) => Promise<T>): Promise<T> {
    const directory = this.scratchRun(owner)
    try {
      const tmp = join(directory, 'tmp')
      await mkdir(tmp, { recursive: true })
      return await work({ directory, tmp })
    } finally { removeScratch(directory) }
  }
  /** Removes what a previous run left under the scratch root that is older than {@link SCRATCH_STALE_MS}, keeping what runs now. */
  sweepScratchAtStartup(): string[] {
    const removed = sweepScratch(this.scratch().root)
    // A deployment that never launches a Worker's own scratch directory would leave the `scratch` health entry saying it is
    // waiting for a check that never comes (#371). The start proves the root here instead: one run directory, made and removed,
    // and the entry carries what that found — ready, full, or unwritable — from the first second.
    try { removeScratch(this.scratchRun('startup')) } catch { /* the entry already says what the root could not do */ }
    return removed
  }

  /**
   * Prepares a new ticket's workspace the way this deployment executes Workers (#304).
   *
   * Host mode first refuses a base clone that is not the base branch at `refs/remotes/origin/<baseBranch>` — behind that ref
   * (#311), or ahead of it or off its history, or checked out on another branch (#339) — then runs the configured `executor.prepare`
   * command in the workspace's parent directory with the ticket's execution environment variables, then verifies the
   * directory as the worker sees it.
   * A failed prepare command throws `PrepareFailed`, which is not retried automatically; an empty directory it left is removed, a non-empty one kept.
   * @throws StaleBaseError when the base clone the command names is not the remote's base branch, before the command runs.
   * @throws PrepareFailed with the command's output when the prepare command fails.
   */
  private async prepareDirectory(ticket: Ticket): Promise<void> {
    if (this.sandboxMode()) return this.prepareSandboxDirectory(ticket)
    const directory = ticket.execution?.directory ?? ''
    await mkdir(dirname(directory), { recursive: true })
    const command = this.host.store.settings().executor.prepare.trim()
    const env = this.prepareEnvironment(ticket)
    // Everything the prepare command writes into $TMPDIR lands under the deployment's scratch root, never the host's tmpfs (#371),
    // and is removed with this run whenever the command ends.
    const scratch = this.scratchRun('prepare')
    try {
      const tmp = join(scratch, 'tmp')
      await mkdir(tmp, { recursive: true })
      await this.refuseStaleBase(ticket, directory, env)
      // Enforce a timeout so a hung prepare command (such as on a credential prompt) fails the ticket instead of holding a worker slot indefinitely.
      const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
      if (command) await runAsWorker(this.host.context.subprocess, ['sh', '-c', command], dirname(directory), signal, { ...env, TMPDIR: tmp })
        .catch(async (error: unknown) => {
          // Remove an empty directory left by a failed prepare command so a later retry does not treat it as already prepared.
          await rmdir(directory).catch(() => { /* Absent, or holding what the command wrote, which the output explains. */ })
          throw new PrepareFailed(`The prepare command failed: ${error instanceof Error ? error.message : String(error)}`)
        })
    } finally { removeScratch(scratch) }
    await mkdir(directory, { recursive: true })
    await verifyDirectory(directory, this.host.context.subprocess, this.host.lifetime)
  }

  /**
   * Refuses a Launch whose workspace would be prepared from a base clone that is not its remote's base branch. Behind
   * (#311): the prepare command decides what a workspace contains, and a base the operator never refreshed hands the Worker
   * a tree that predates the change it was dispatched for. Ahead, off the ref's history, or on another branch (#339): the prepare command
   * builds the workspace from the clone's `HEAD`, so a base that is not the reference starts the next Ticket from
   * unlanded work with nothing saying so. The comparison is made before the command runs, so nothing is prepared from
   * such a base, and the Ticket fails with the reason `workspace_base_stale` or `base_not_reference` rather than starting
   * the Worker on such a tree.
   *
   * A resumed ticket reuses its prepared directory: a workspace is prepared from the base once, and a later launch
   * cannot re-prepare it, so the comparison then covers the base clone alone and refuses only when that clone is not the
   * reference.
   *
   * Which clone is compared against comes from the Ticket's own repository (#317): the single `executor.baseClone` when it is
   * that repository's clone, else the one `executor.baseCloneTemplate` expands to for it. A Ticket whose repository names no
   * clone is prepared exactly as the prepare command says, as it was before the guard existed.
   * @throws StaleBaseError with `workspace_base_stale` when the base clone is behind `refs/remotes/origin/<baseBranch>`,
   * with `base_not_reference` when it is ahead of it, off its history, or on another branch, and with `base_clone_unusable` when the
   * clone is not a Git repository or the settings cannot name one for the repository.
   */
  private async refuseStaleBase(ticket: Ticket, directory: string, environment: Record<string, string>): Promise<void> {
    const settings = this.host.store.settings().executor
    const choice = baseCloneFor(repositoryOf(environment), settings)
    if (choice.kind === 'miss') {
      // A template that was meant to cover this repository and cannot is a configuration error; one that does not cover it
      // is an unguarded repository, which the startup notice names and which prepares as before.
      if (choice.miss.reason === 'invalid') throw new StaleBaseError(BASE_CLONE_UNUSABLE, unresolvableBaseMessage(choice.miss.detail, settings.baseBranch))
      return
    }
    const { base } = choice
    // Which setting named the clone decides which setting the refusal tells the operator to fix.
    const setting = choice.source === 'template' ? 'executor.baseCloneTemplate' : 'executor.baseClone'
    const check: BaseCheck = await checkBaseClone(this.host.context.subprocess, base,
      AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)]))
    if (check.state === 'unusable') throw new StaleBaseError(BASE_CLONE_UNUSABLE, unusableBaseMessage(base.directory, base.branch, check.reason, setting))
    // The clone is a cache, not a repository of anyone's: a `credential.*` or `http.*extraheader` key a turn left in its own
    // config would reach every later Worker and refuse every later prepare, so it is removed before the base is used (#390).
    // It comes after the check above, so a clone that is not a repository at all is still refused as `base_clone_unusable`.
    await this.repairBase(base.directory)
    if (check.state !== 'stale' && check.state !== 'notReference') return
    const reused = await stat(directory).then(() => true, () => false) ? `Its workspace ${directory} was already prepared and is reused` : ''
    throw check.state === 'stale'
      ? new StaleBaseError(WORKSPACE_BASE_STALE, staleBaseMessage(check, base.directory, reused))
      : new StaleBaseError(BASE_NOT_REFERENCE, notReferenceBaseMessage(check, base.directory, reused))
  }

  /**
   * Removes from a base clone the `credential.*` and `http.*extraheader` keys its own configuration carries, before anything is
   * prepared from it (#390): the clone is the deployment's cache, and the runtime gives every Worker its own git configuration,
   * so such a key came from a turn and would otherwise reach every later Worker. What was removed is logged, one line per key,
   * so the trail says the clone was repaired and a clean clone logs nothing. A clone that cannot be read or written fails the
   * Launch with the config file named, as a stale one does, rather than preparing from a base nobody could check.
   * @throws StaleBaseError with `base_unrepairable` when the clone's config cannot be read or a key cannot be removed.
   */
  private async repairBase(directory: string): Promise<void> {
    const repaired = await repairDirectory(directory, this.host.context.subprocess,
      AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)]))
      .catch((error: unknown) => { throw new StaleBaseError(BASE_UNREPAIRABLE, unrepairableBaseMessage(directory, error)) })
    for (const line of repaired ?? []) this.host.context.logger.warn('%s', line)
  }

  /**
   * The repositories the deployment's GitHub Source reads, for the startup notice of the guard (#317): the one repository of
   * repository mode, and in organization mode the repositories on its allow-list, without the ones its deny-list excludes.
   * A Source the host cannot reach reports none, which the notice states rather than guessing a repository.
   */
  private watchedRepositories(): { watched: string[] } {
    const source = this.host.sources?.instance<{
      repository?: string; organization?: string; repositories?: { repository: string }[]; excludedRepositories?: { repository: string }[] }>('github')
    if (!source || source.enabled === false) return { watched: [] }
    const config = source.config
    if (config.repository) return { watched: [config.repository] }
    if (!config.organization) return { watched: [] }
    const excluded = new Set((config.excludedRepositories ?? []).map(row => row.repository.toLowerCase()))
    // The allow-list, not the organization's whole repository set: it is the only list of repositories the settings name.
    return { watched: (config.repositories ?? []).map(row => row.repository).filter(repository => !excluded.has(repository.toLowerCase())) }
  }
  /** Whether this deployment executes Workers in the sandbox, whose workspace the host cannot prepare. */
  private sandboxMode(): boolean {
    const sandbox = this.host.sandbox
    return sandbox !== undefined && sandbox.workspaceMode === 'sandbox'
  }

  /** The execution environment variables a preparation runs with, as `executor.prepare` receives them. */
  private prepareEnvironment(ticket: Ticket): Record<string, string> {
    return Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
  }
  /**
   * The base clone the deployment's settings name for a Ticket's repository, as an absolute path, so the Source that watches
   * that repository can read the refs the Worker pushed there through the deployment's own Git, as the deployment.
   */
  private baseClonePath(ticket: Ticket): string | undefined {
    const choice = baseCloneFor(repositoryOf(this.prepareEnvironment(ticket)), this.host.store.settings().executor)
    return choice.kind === 'base' ? choice.base.directory : undefined
  }

  /**
   * Points `refs/remotes/origin/<branch>` in the deployment's base clone at the commit the prepared workspace starts from, so the
   * branch is one `rev-parse` reads there before the Worker pushes anything: the Source finds the pull request of a Ticket's
   * branch from this clone, and holds what the branch opened once the Worker has pushed it (#362). The ref is written only while
   * the clone lacks it, so a branch the Worker has pushed since is the clone's own to keep.
   */
  private writeBranchRef(ticket: Ticket, branch: string): void {
    const clone = this.baseClonePath(ticket)
    const workspace = ticket.execution?.directory
    const commands = this.host.commands
    if (!clone || !workspace || !commands) return
    const reading = commands.withSignal?.(AbortSignal.any([this.host.lifetime, AbortSignal.timeout(30_000)])) ?? commands
    // Queued behind the launch so no test or host sees a Git child outlive it; a failure leaves the ref as the clone had it.
    this.branchRefs = this.branchRefs.then(async () => {
      if (await reading.read(clone, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]) !== undefined) return
      const commit = await reading.read(workspace, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
      if (commit) await reading.read(clone, ['update-ref', `refs/remotes/origin/${branch}`, commit.trim()])
    }).catch(() => undefined)
  }
  /**
   * Prepares a ticket's workspace for sandbox execution (#304), before any container exists: the Assignment mirror
   * is refreshed through the broker, and a self-contained checkout of it is created inside the Assignment
   * directory the container mounts. A workspace this cannot do fails the ticket with `PrepareFailed`, before a
   * Worker starts; host preparation is never tried instead.
   *
   * @throws PrepareFailed naming what the workspace could not do, never a host worktree the container cannot use.
   */
  private async prepareSandboxDirectory(ticket: Ticket): Promise<void> {
    const sandbox = this.host.sandbox!
    const directory = ticket.execution?.directory ?? ''
    if (!directory) throw new PrepareFailed('The sandbox workspace has no Ticket directory')
    const assignment = latestAssignment(ticket)
    if (!assignment || !ticket.execution?.name) throw new PrepareFailed('The sandbox workspace needs a Ticket Assignment and branch')
    const generation = sandboxGeneration(ticket, assignment.id)
    const { plan, branch } = sandbox.workspaceTable(generation)
    // The executor creates the Ticket directory before any preparation, as it does for the host path; the
    // preparation then clones into it, and an existing checkout there is the recovered one of this Assignment.
    await mkdir(directory, { recursive: true })
    const environment = this.prepareEnvironment(ticket)
    try {
      // The mirror is refreshed before the checkout reads it, and only for the refs the checkout needs: the base
      // branch it is cloned from, and the Ticket's own branch the Worker pushes. The mirror is the Assignment
      // mirror the container fetches from; the deployment's host repository is never touched.
      await sandbox.refreshMirror(generation, [...new Set([`refs/heads/${plan.base.branch}`, ...branch ? [`refs/heads/${branch}`] : []])])
      await prepareSandboxWorkspace({ plan: { ...plan, ...branch ? { branch } : {} }, run: sandbox.workspaceRunner(environment) })
    } catch (error) {
      if (error instanceof WorkspaceError) throw new PrepareFailed(`The sandbox workspace could not be prepared: ${error.message}`)
      throw new PrepareFailed(`The sandbox workspace could not be prepared: ${errorDetail(error)}`)
    }
  }

  /**
   * Checks a workspace prepared outside this process as the container sees it (#304): `git status` and the checkout
   * must work inside the sandbox, or the Assignment fails before its Worker starts. A deployment without a sandbox
   * has no such check, and the host check of `prepareDirectory` has already run.
   */
  private async verifySandboxWorkspace(ticket: Ticket): Promise<void> {
    const sandbox = this.host.sandbox!
    const directory = ticket.execution?.directory ?? ''
    const assignment = latestAssignment(ticket)
    if (!assignment || !ticket.execution?.name) return
    const generation = sandboxGeneration(ticket, assignment.id)
    const { plan, branch } = sandbox.workspaceTable(generation)
    const checking = { ...plan, ...branch ? { branch } : {} }
    // The check accepts either branch the preparation leaves (the base branch, or the Ticket's own) and the recovered
    // checkout of a restarted Assignment, which is what a sandbox of this Ticket can hold; a worktree, a separate Git
    // directory or a foreign origin is still refused.
    const script = sandboxWorkspaceProbeScript(checking, { recovered: true })
    const result = await sandbox.runInContainer(generation, script, directory).catch((error: unknown) => ({ code: 1, stdout: '',
      stderr: `the Assignment container could not run the workspace check: ${errorDetail(error)}` }))
    if (result.code === 0) return
    const detail = result.stderr.trim() || result.stdout.split('\n').map(line => line.trim()).find(line => line.length > 0) || `exit ${result.code}`
    throw new PrepareFailed(`The sandbox workspace could not be used inside the container: ${detail}`)
  }

  /**
   * Whether the next Assignment of `ticket` would start the Worker runtime it needs (#303). A Ticket's Assignments share its one
   * Session, so a Ticket that ended with an Assignment whose sandbox is gone resumes into a Session whose every command would
   * fail: a resume asks this first and refuses rather than hand a Worker that Session.
   */
  launchable(ticket: Ticket): Launchability | undefined {
    const sandbox = this.host.sandbox
    if (!sandbox || sandbox.workspaceMode !== 'sandbox') return undefined
    const check = sandbox.launchCheck()
    return check.ok ? { ok: true } : { ok: false, code: 'sandbox_not_provisioned', reason: check.reason }
  }

  /** Enqueues a `launch` effect for an accepted or resumed assignment; launches start in queue order as worker slots free up. */
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  /** Enqueues a `delivery` effect to steer pending inputs into `ticket`'s running worker session. */
  deliver(ticket: Ticket, _assignment: Assignment): void { this.host.effects.enqueue('delivery', ticket.id, { ticketId: ticket.id }) }
  /** Launches a queued assignment unless its ticket ended or a newer assignment replaced it meanwhile. */
  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'pending') return
    this.slots.reserve(ticketId, 'launch')
    try { await this.launch(ticket, assignment); this.transient.delete(`launch:${assignmentId}`) }
    catch (error) {
      // Shutdown or pause re-queues the launch for resume, and transient network/provider errors retry with backoff.
      // A failed prepare command is not retried automatically because an existing directory counts as prepared, so retrying
      // would treat whatever a failed prepare command left behind in the directory as a prepared workspace; instead the
      // ticket is marked failed and waits until new human input or an explicit retry arrives.
      if (this.host.closing() || error instanceof Later) throw error
      // A launch refused for missing runtime state waits for a person, as a failed one does, and is not retried against it.
      if (error instanceof LaunchRefused) { this.launchFailed(ticketId, assignmentId, error); return }
      if (!(error instanceof PrepareFailed) && this.retries(`launch:${assignmentId}`, error)) throw error
      this.launchFailed(ticketId, assignmentId, error)
    } finally { this.slots.free(ticketId) }
  }
  /**
   * Delivers queued inputs to a running assignment one by one, re-reading ticket state before each delivery so delivery
   * stops immediately if the ticket ended or another assignment took over.
   */
  private async deliverQueued(ticketId: string): Promise<void> {
    // A stop of the worker's background work ends with a cancel, which would drop what is delivered meanwhile.
    await this.stopped(ticketId)
    const first = this.host.store.tickets.get(ticketId)
    const target = first && liveTicket(first) ? runningAssignment(first) : undefined
    if (!first || !target || !first.undelivered.length) return
    let woken = false
    try {
      for (;;) {
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
        const inputId = ticket?.undelivered[0]
        if (!ticket || !assignment || inputId === undefined) return
        // Waking an idle worker reserves a slot (including the extra slot reserved for human follow-ups).
        const sessionId = workerSessionId(ticketId)
        if (!woken && !this.running(ticket)) {
          // A person's message wakes its worker ahead of new launches, in the slot kept for it.
          const person = ticket.undelivered.some(id => fromPerson(ticket.inputs.find(item => item.id === id)))
          this.slots.reserve(ticketId, person ? 'person' : 'wake')
          woken = true
        }
        const input = ticket.inputs.find(item => item.id === inputId)
        try {
          // Recreate the worker session if it was externally deleted.
          if (!this.host.context.agents.get(sessionId as SessionId)) {
            await this.host.sessions.ensure(sessionId, ticket.execution?.directory ?? '', ticket.title, 'worker',
              sessionRoute(this.host.store.settings(), ticket.execution))
          }
          if (input) await this.deliverInput(ticket, assignment, input)
        } catch (error) {
          if (this.host.closing() || error instanceof Later) throw error
          const current = this.host.store.tickets.get(ticketId)
          if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) return
          this.host.engine.deliveryFailed(ticketId, assignment.id, String(error))
          throw error
        }
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
      }
    } finally { if (woken) this.slots.free(ticketId) }
  }
  private async deliverInput(ticket: Ticket, assignment: Assignment, input: TicketInput): Promise<void> {
    // Re-check right before session delivery because the ticket may have ended while awaiting `sourceLink`.
    const live = () => {
      const current = this.host.store.tickets.get(ticket.id)
      if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) throw new Error('The ticket ended or another Assignment took it over')
      // A stop of the worker's background work that started meanwhile ends with a cancel, which would drop the Input.
      if (this.stopping.has(ticket.id)) throw new Later('The worker\'s background work is stopping')
    }
    live()
    const trigger = input.kind === 'trigger' ? await this.triggerCard(ticket, input.triggerId, input.note) : undefined
    const message = inputMessage(input, trigger)
    if (message === undefined) return
    const text = message.length > ASSIGNMENT_CHARS ? JSON.stringify(capped(message, ASSIGNMENT_CHARS, inputResource(ticket.id, input.id))) : message
    await this.host.sessions.prompt(workerSessionId(ticket.id), input.id, text, 'steer', live)
  }
  /** Formats a trigger on `ticket` for the worker, including a preview of the replied-to message when the worker has not yet seen it. */
  private async triggerCard(ticket: Ticket, triggerId: string, note?: string): Promise<object | undefined> {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) return undefined
    const parent = this.host.repliedTo(trigger)
    const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    return triggerMessage(trigger, await this.host.sourceLink(trigger), note, seen ? undefined : parent)
  }
  /**
   * After the ending transaction commits (so a rollback leaves the worker working, and a launch the same transaction queued
   * starts after it): ends the look at its background work, cancels its turn unless its last word was a `ready` or `dropped`
   * report with no Input delivered since, and stops its shell jobs and subagents, including jobs it left to a person.
   */
  stop(ticket: Ticket, assignment: Assignment, reason: string): void {
    this.transient.delete(assignment.id); this.transient.delete(`launch:${assignment.id}`)
    const report = assignment.report
    const busy = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
    const ownTurn = (report?.state === 'ready' || report?.state === 'dropped') && !busy
    const sessionId = workerSessionId(ticket.id)
    this.host.store.afterCommit(() => {
      this.watcher.forget(ticket.id)
      this.settling.get(ticket.id)?.abort()
      if (!ownTurn) this.host.context.agents.get(sessionId as SessionId)?.cancel({ kind: 'user' }, { keepInbox: false })
      // Its shell jobs and subagents stop with it, also those of a worker that ends its own turn.
      this.stopWork(ticket.id, reason)
      if (this.host.sandbox) {
        const sandbox = this.host.sandbox
        const generation = sandboxGeneration(ticket, assignment.id)
        void (this.stopping.get(ticket.id) ?? Promise.resolve()).catch(() => undefined)
          .then(() => sandbox.stop(generation, reason))
          .catch((error: unknown) => { this.host.health.set({ state: 'error', detail: `Worker sandbox teardown failed: ${String(error)}`, at: now() }) })
      }
      this.left.get(ticket.id)?.collect.abort(); this.left.delete(ticket.id); this.personal.delete(ticket.id)
    })
  }
  /**
   * Ends the running turn of `ticketId` with `bound`, as the turn watcher does when the bound passes (#374); a turn that already
   * ended is left as it is. The turn watcher's own ending path, reachable for an operator's diagnosis and for a test that must
   * race a completion against it.
   * @returns whether this call ended the turn.
   */
  endTurn(ticketId: string, assignmentId: string, bound: TurnBound): boolean {
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
    return !!assignment && assignment.id === assignmentId && this.stopTurn(ticketId, assignment, bound)
  }
  /**
   * Follows a ticket's running turn with the turn watcher (#374), from the fact that the turn began: a launch's first message,
   * a wake after the previous turn ended, or a message that reached a turn already open. It does nothing for a ticket with no
   * running turn, so a person's turn in an idle Session, which no Assignment runs, is never bounded.
   */
  private watch(ticketId: string): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (ticket && liveTicket(ticket) && runningAssignment(ticket)) this.watcher.watch(ticketId)
  }
  /**
   * Whether shell jobs or subagents of the ticket's worker hold its turn: background work is never a stall (#374), and a job
   * that runs on after a momentary idle of the worker keeps the turn alive until the turn wakes again.
   */
  private heldByWork(ticketId: string): boolean {
    const sessionId = workerSessionId(ticketId)
    if (runningJobs(this.host.context, sessionId, this.left.get(ticketId)?.jobs).length) return true
    const agent = this.host.context.agents.get(sessionId as SessionId)
    const subagents = agent && this.host.context.get('subagents') as { capacityOf(agent: Agent): { running: number } } | undefined
    return !!agent && !!subagents && subagents.capacityOf(agent).running > 0
  }
  /**
   * Ends a turn its bound caught (#374): `stalled` when it showed nothing past the silence bound with nothing holding it, or
   * `timed_out` when it ran past its budget. The end and the report are one transaction, and it is recorded only for the
   * Assignment still running, so a turn that ended as its bound fired is not ended twice and nothing is resurrected.
   *
   * What the turn left stops as an Assignment ending stops it; the Ticket stays open waiting for a person, and one report is
   * relayed to the main Session, as a worker's own report is.
   * @returns whether this ending ended the turn.
   */
  private stopTurn(ticketId: string, assignment: Assignment, bound: TurnBound): boolean {
    const { stallTimeoutMinutes, turnTimeoutMinutes } = this.host.store.settings().executor
    const minutes = bound === 'stalled' ? stallTimeoutMinutes : turnTimeoutMinutes
    const summary = `${bound === 'stalled'
      ? `The runtime ended this turn as stalled: it ran ${minutes} minutes with nothing shown in its Session and no shell job or subagent holding it, `
        + 'which is the shape of a hung wrapper rather than work in progress.'
      : `The runtime ended this turn as timed out: it ran for the whole budget of ${minutes} minutes from its start.`}`
      + ' Its shell jobs and subagents were stopped; the Ticket stays open and waits for a person to retry or answer.'
    let relayed: { id: string; text: string } | undefined
    try {
      const ended = this.host.engine.turnStopped(ticketId, assignment.id, bound, summary)
      if (!ended) return false
      const ticket = this.host.store.tickets.get(ticketId)
      if (ticket) relayed = resultRelay(ticket, bound, summary)
      if (relayed) this.relay(relayed)
    } catch (error) {
      this.host.health.set({ state: 'error', detail: `The ${bound} bound of Ticket ${ticketId} could not end its turn: ${errorDetail(error)}`, at: now() })
      return false
    }
    this.host.context.logger.info('dsh-superagent ended the turn of Ticket %s as %s: ended Assignment %s (%s, after at most %d minutes)', ticketId, bound,
      assignment.id, reasonText({ code: bound }), minutes)
    return true
  }
  /** Stop what a ticket's worker runs in the background (see `stopBackground`). */
  private stopWork(ticketId: string, reason: string, keepInbox = false): void {
    this.track(ticketId, stopBackground(this.host.context, workerSessionId(ticketId), reason, keepInbox))
  }
  /** A stop of a ticket's background work, which a launch or a delivery of the ticket waits for while it runs. */
  private track(ticketId: string, stop: Promise<void>): void {
    const entry: Promise<void> = Promise.all([this.stopping.get(ticketId), stop.catch(() => {})]).then(() => {})
      .finally(() => { if (this.stopping.get(ticketId) === entry) this.stopping.delete(ticketId) })
    this.stopping.set(ticketId, entry)
    void this.background(stop)
  }
  /** Wait for a stop of the ticket's background work that runs, unless the host stops first. */
  private async stopped(ticketId: string): Promise<void> {
    const stopping = this.stopping.get(ticketId)
    if (stopping) await until(stopping, this.host.lifetime)
  }
  /**
   * On a host stop, for a bounded time: stop each loaded worker's background work, keeping its inbox; then end the collecting
   * of the jobs left to a person, which were killed, and cancel a worker turn that started meanwhile, keeping its inbox.
   */
  async shutdown(): Promise<void> {
    const agents = this.host.store.tickets.list().map(ticket => this.host.context.agents.get(workerSessionId(ticket.id) as SessionId))
      .filter((agent): agent is Agent => agent !== undefined)
    const stop = async () => {
      await Promise.allSettled(agents.map(agent => stopBackground(this.host.context, agent.id, 'dsh-superagent stopped', true)))
      for (const { collect } of this.left.values()) collect.abort()
      const running = agents.filter(agent => agent.status !== 'idle')
      for (const agent of running) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled(running.map(agent => agent.whenIdle()))
    }
    await until(stop(), undefined, SHUTDOWN_STOP_MS)
  }
  /** Number of open tickets whose worker holds a worker slot: its turn runs, or its shell jobs or subagents still run after its turn ended. */
  activeCount(): number { return this.host.store.tickets.open().filter(ticket => this.running(ticket)).length }
  /** Whether a ticket's worker holds a worker slot: its turn runs, or its shell jobs or subagents do after its turn ended. */
  private running(ticket: Ticket): boolean {
    if (!runningAssignment(ticket)) return false
    return this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)?.status === 'running' || this.settling.has(ticket.id)
  }
  /** Marks a ticket failed after its launch fails; the ticket waits until new human input or an explicit retry arrives. */
  private launchFailed(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    this.failed(ticketId, error instanceof Error ? error.message : String(error))
  }
  /** Records a `failed` report on the ticket and relays the failure to the main Session in one transaction. */
  private failed(ticketId: string, summary: string): void {
    this.host.store.atomic(() => {
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary })
      this.relay(resultRelay(updated, 'failed', summary))
    })
  }
  private relay({ id, text }: { id: string; text: string }): void { this.host.sessions.relay(id, text) }
  /**
   * Starts a launch with a run directory of its own under the deployment's scratch root (#371), and removes that directory
   * whether the launch started, failed or threw: a failed launch leaves nothing behind, and what a crash leaves is swept at
   * the next startup, once it is older than the bound.
   */
  private async launch(ticket: Ticket, assignment: Assignment): Promise<void> {
    await this.withScratch('launch', () => this.launchRun(ticket, assignment))
  }
  /** The launch itself, inside the run directory {@link launch} makes and removes. */
  private async launchRun(ticket: Ticket, assignment: Assignment): Promise<void> {
    const current = () => {
      if (this.host.closing()) throw new Error('dsh-superagent is stopping')
      if (this.host.paused()) throw new Later('Processing is paused')
      const stored = this.host.store.tickets.get(ticket.id)
      return !!stored && liveTicket(stored) && latestAssignment(stored)?.id === assignment.id
    }
    const source = sourceTrigger(this.host, ticket)
    const workspace = ticket.execution?.directory ?? ''
    // A Ticket accepted before the capability statement existed runs on the deployment's authority: say so once per launch, so that a
    // silent fallback cannot hide (`docs/design/per-ticket-capabilities.md` §3.1, the transition state).
    if (!ticket.capabilities) {
      this.host.context.logger.info('dsh-superagent runs Ticket %s on the GitHub authority of the deployment: it carries no capability '
        + 'statement, so its gh reaches every repository the agent account reaches (%s)', ticket.id,
        this.host.store.settings().sources.github?.config?.cli ?? 'the agent account')
    }
    if (!current()) return
    // Fail loudly here, before any work, rather than leaving a Worker a Session whose first command cannot run (#303).
    const launchable = this.launchable(ticket)
    if (launchable && !launchable.ok) throw new LaunchRefused(`The launch cannot start: ${launchable.reason}`)
    // The set a routed `gh` hands this Ticket's calls to is the one its statement names, and it must exist before the Worker that
    // runs `gh` (#403).
    await this.ensureEnvironment(ticket)
    if (!current()) return
    // Prepare the workspace directory once; an existing directory counts as already prepared, including worktrees created before `prepare` commands existed.
    if (!await stat(workspace).then(() => true, () => false)) {
      await this.prepareDirectory(ticket)
      if (!current()) return
    }
    if (!current()) return
    // The Ticket's own branch is recorded before its Worker runs, so the pull request the Worker opens from it belongs to the
    // Ticket from the first upstream fetch that holds it, reported by the Worker or not.
    if (ticket.execution?.name) {
      this.host.recordBranch?.(ticket, ticket.execution.name)
      this.writeBranchRef(ticket, ticket.execution.name)
    }
    // When the U16-C Worker sandbox is enabled, the container is started and released before
    // the Worker Session can run a shell command; the shell executor fails closed without it.
    await this.host.sandbox?.ensure(sandboxGeneration(ticket, assignment.id))
    if (!current()) return
    // The start above released the container; its workspace must now work inside it, or the Assignment fails
    // before its Worker starts rather than at the Worker's first Git command.
    if (this.sandboxMode()) await this.verifySandboxWorkspace(ticket)
    if (!current()) return
    const sessionId = workerSessionId(ticket.id)
    // The Ticket's stored route applies here, when its worker Session is created: a retry or a restart reuses an existing Session and
    // therefore keeps the model it has, so a settings change never re-routes live work.
    const agent = await this.host.sessions.ensure(sessionId, workspace, ticket.title, 'worker', sessionRoute(this.host.store.settings(), ticket.execution))
    if (!current()) return
    // The background work of the Assignment this one replaces stops first, so its end does not clear this one's message.
    await this.stopped(ticket.id)
    if (!current()) return
    // A message put back for this Assignment may still wait in the Session, kept by a restart's cancel or persisted across a
    // crash, where this launch's message would take it into a step beside the copy delivered next: that copy is the only one.
    for (const id of this.host.store.tickets.get(ticket.id)?.undelivered ?? []) agent.inbox.remove(this.host.sessions.promptedId(id))
    // The first message holds the assignment and the source Trigger; a later Assignment's says only what is new, unless the
    // Session lost the first, such as when someone deleted it.
    const first = `assignment:${ticket.id}`
    const later = ticket.assignments.length > 1
    const told = later && await this.host.sessions.holds(sessionId, first)
    if (!current()) return
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried' ? { note: RETRIED } : {}
    const assignmentText = ticket.execution?.assignment ?? ''
    const { text: brief, chars, read } = capped(assignmentText, ASSIGNMENT_CHARS, `ticket/${ticket.id}/assignment`)
    const card = told || !source ? undefined : await this.triggerCard(ticket, source.id)
    if (!current()) return
    const batch = told ? [] : batchOf(this.host, ticket).map(batchLine)
    const text = told ? JSON.stringify({ ticket_id: ticket.id, assignment: ticket.assignments.length, ...retried })
      : JSON.stringify({ ticket_id: ticket.id, title: ticket.title, ...(brief ? { assignment: brief } : {}),
        ...(read ? { assignment_chars: chars, assignment_read: read } : {}), ...(card ? { trigger: card } : {}),
        ...(batch.length ? { batch } : {}), ...retried })
    const requestId = later ? `assignment:${ticket.id}:${assignment.id}` : first
    await this.host.sessions.prompt(sessionId, requestId, text, 'queue',
      () => { if (!current()) throw new Error('Launch authorization changed before worker delivery') },
      () => { this.host.engine.assignmentStarted(ticket.id, assignment.id) })
    this.host.engine.assignmentStarted(ticket.id, assignment.id)
    // The turn the launch's own message begins is bounded from here, once its start is a stored fact the watcher can read.
    this.watcher.watch(ticket.id)
  }
  /** Returns the stored ticket for `agent` when it is a worker session, or undefined otherwise. */
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  /** Subscribes to host `agent/status`, `agent/inbox/claimed`, `session/event` and `agent/error` events for worker sessions. Call once at startup. */
  install(): void {
    const ctx = this.host.context
    this.disposers.push(ctx.on('agent/status', ({ agent, status }) => {
      // A turn that starts ends the look at its worker's background work; the turn's own idle looks afresh.
      if (status === 'running') { this.settling.get(ticketOfSession(agent.id) ?? '')?.abort(); return }
      // The turn a stop of the worker's subagents woke and cancelled is no turn of the worker's.
      if (status !== 'idle' || cancelled.delete(agent) || this.host.closing()) return
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (ticket && assignment && liveTicket(ticket)) void this.background(this.workerIdle(ticket, assignment, agent))
    }))
    // A message reached a worker's turn: dsh-superagent's own, from the Assignment's launch to a wake-up, or a person's typed
    // into its Session. A person's marks the turn as theirs, and the ticket's running turn is on record, which a runtime
    // start reads to tell a turn that survived it (#374, #380).
    this.disposers.push(ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      const ticketId = ticketOfSession(agent.id)
      if (ticketId === undefined || this.host.closing()) return
      if (message.source.kind === 'user') this.personal.set(ticketId, now())
      const ticket = this.host.store.tickets.get(ticketId)
      const running = ticket && runningAssignment(ticket)
      if (!running || !liveTicket(ticket)) return
      // A turn whose end the runtime recorded has begun again with this message; one that has begun keeps its start.
      const turn = running.turn, begun = turn?.turnMessageAt !== undefined || turn?.turnEndedAt !== undefined
      this.host.engine.turnMessage(ticketId, begun)
      this.watch(ticketId)
    }))
    // A turn that says something is a turn at work: its budget keeps running from its beginning, and only its silence restarts.
    this.disposers.push(ctx.on('session/event', (session, event) => {
      const ticketId = ticketOfSession(session.id)
      if (ticketId === undefined || event.type !== 'assistant/message' || this.host.closing()) return
      this.watch(ticketId)
    }))
    // The Inputs a message of dsh-superagent's carries, which its worker reads once the Session took the message into its
    // history: a step that claimed it may be cancelled or fail before, which drops it.
    this.disposers.push(ctx.on('session/event', (session, event) => {
      const ticketId = ticketOfSession(session.id)
      if (event.type !== 'user/message' || ticketId === undefined || event.data.source.kind !== 'dsh-superagent' || this.host.closing()) return
      const message = event.data
      void this.background(Promise.resolve().then(() => {
        const read = this.host.store.tickets.get(ticketId)?.inputs.filter(input => input.kind === 'trigger' && !input.readAt
          && this.host.sessions.promptedId(input.id) === message.id).map(input => input.id) ?? []
        if (read.length) this.host.engine.inputsRead(ticketId, read)
      }))
    }))
    this.disposers.push(ctx.on('agent/error', ({ agent, error }) => {
      const ticket = this.ticketOf(agent)
      const assignment = ticket && runningAssignment(ticket)
      if (!ticket || !assignment || !liveTicket(ticket) || this.host.closing()) return
      if (this.retries(assignment.id, error)) { this.resumeAfter(ticket.id, assignment.id, error); return }
      void this.background(Promise.resolve().then(() => { this.failed(ticket.id, String(error)) }))
    }))
  }
  /** Unsubscribes from host agent events and clears any pending transient-retry timers. */
  dispose(): void {
    this.disposed = true
    this.watcher.dispose()
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }
  /**
   * Reconciles running and pending assignments across open tickets after a host restart, oldest Ticket first: ends a stale
   * running Assignment whose followed Thread is closed or whose worker Session no longer exists, notifies Engine of every
   * other interrupted running Assignment, and re-queues pending launches (which earlier versions may have kept outside
   * the effect queue), while failed launches (`waitsForPerson`) wait for a person's message or a retry. Each stale
   * Assignment ended logs one line for its Ticket. Returns a promise only when it must check cold Sessions' existence;
   * loaded Sessions and closed followed Threads are handled synchronously.
   */
  resume(): Promise<void> {
    // The guard is opt-in; a deployment that leaves it off hears that once, not on every Ticket, and one that turns it on
    // hears once which of the repositories it watches are covered by it (#316, #317).
    const settings = this.host.store.settings().executor
    try {
      if (!settings.baseClone && !settings.baseCloneTemplate) this.host.context.logger.warn('%s', STALE_BASE_GUARD_INACTIVE)
      else this.host.context.logger.info('%s', staleBaseGuardNotice({ settings, branch: settings.baseBranch, ...this.watchedRepositories() }))
    } catch { /* a host without a logger */ }
    const cold: { ticketId: string; assignmentId: string }[] = []
    // Whether a launch is enqueued below: the worker it starts is not cold, even before that launch loads it.
    const loading: string[] = []
    for (const ticket of this.host.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      // Only the latest Assignment can be pending or running: the Engine closes the current one before adding the next.
      const latest = latestAssignment(ticket)
      const running = latest?.state === 'running' ? latest : undefined
      if (running) {
        const closed = this.host.engine.closedThreadReason(ticket.id, running.id)
        if (closed) { this.reconcile(ticket, running, closed); continue }
        const sessionId = workerSessionId(ticket.id)
        // A restart inside a running runtime, which leaves a launch or wake under way at work in DSH's registry, or a Session
        // a run that died still loaded: handed to the recovery below, which continues a worker at work as a restart that
        // survived interrupts it and decides one at rest as a cold Session's turn is decided.
        const agent = this.host.context.agents.get(sessionId as SessionId)
        // A worker at work is continued; one whose turn death left running in a Session this runtime runs, and which
        // recorded no end, is decided like a Session DSH holds (see `cold`).
        if (agent?.status === 'running' && survived(running)) {
          this.previous(ticket, running); this.host.engine.assignmentInterrupted(ticket.id, running.id, true)
        } else cold.push({ ticketId: ticket.id, assignmentId: running.id })
      }
      else if (latest?.state === 'pending' && !waitsForPerson(ticket)) { this.start(ticket, latest); loading.push(workerSessionId(ticket.id)) }
    }
    if (!cold.length) return Promise.resolve()
    return (async () => {
      for (const { ticketId, assignmentId } of cold) await this.cold(ticketId, assignmentId, loading)
    })()
  }
  /**
   * Records that a Session DSH holds is answered, so it is not cold while DSH finishes loading it, and waits until it is or
   * `COLD_WAIT_MS` passes.
   */
  private async loaded(sessionId: string): Promise<void> {
    let waited = 0
    while (!this.host.context.agents.get(sessionId as SessionId) && waited < COLD_WAIT_MS && !this.disposed) {
      await new Promise<void>(resolve => { setTimeout(resolve, 5) }); waited += 5
    }
  }
  /**
   * Decides a running Assignment whose worker Session is not loaded: whether a turn of it outlived this runtime (see
   * `resume`). A Session `loading` holds is one this runtime's own launch starts, which loads it before that check ends.
   */
  private async cold(ticketId: string, assignmentId: string, loading: string[]): Promise<void> {
    if (loading.includes(workerSessionId(ticketId))) await this.loaded(workerSessionId(ticketId))
    if (this.disposed) return
    const existing = await this.host.sessions.exists(workerSessionId(ticketId))
    if (this.disposed) return
    const ticket = this.host.store.tickets.get(ticketId)
    const latest = ticket && liveTicket(ticket) ? latestAssignment(ticket) : undefined
    const running = latest?.state === 'running' && latest.id === assignmentId ? latest : undefined
    if (!ticket || !running) return
    // A turn this runtime has no record of ending did not survive it, so it is recorded interrupted and the Ticket is left
    // idle for a deliberate retry; resuming whatever was recorded running silently invented work (#380).
    if (!existing) this.reconcile(ticket, running, 'sessionMissing')
    else if (survived(running)) { this.previous(ticket, running); this.host.engine.assignmentInterrupted(ticket.id, running.id, true) }
    else this.interrupted(ticket, running)
  }
  /**
   * Stops what a turn that survived a restart left running in this runtime, as the restart interrupts it: its Session's open
   * turn is cancelled keeping its inbox, and its shell jobs and subagents stop, as an Assignment ending stops them. The
   * launch or wake of its replacement then starts on a Session at rest, with no second turn beside the one it replaces.
   */
  private previous(ticket: Ticket, running: Assignment): void {
    const agent = this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)
    if (!agent) return
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    this.track(ticket.id, stopBackground(this.host.context, agent.id, 'dsh-superagent restarted', true))
  }
  /**
   * Records a running Assignment whose turn did not survive this runtime as interrupted, logging one line for its Ticket: the
   * Assignment ends, so the slot it counted is released, and no turn is started for it -- now or when its Session next says
   * its turn ended, which is no turn of it.
   */
  private interrupted(ticket: Ticket, running: Assignment): void {
    const agent = this.host.context.agents.get(workerSessionId(ticket.id) as SessionId)
    if (agent) cancelled.add(agent)
    this.settling.get(ticket.id)?.abort()
    this.host.engine.assignmentInterrupted(ticket.id, running.id, false)
    this.host.context.logger.info('dsh-superagent interrupted Ticket %s: ended Assignment %s (interrupted: %s)', ticket.id, running.id,
      reasonText({ code: 'interrupted' }))
  }
  /** Ends a stale running Assignment with `reason`, logging one line per reconciled Ticket. */
  private reconcile(ticket: Ticket, running: Assignment, reason: string): void {
    if (!this.host.engine.assignmentReconciled(ticket.id, running.id, reason)) return
    this.host.context.logger.info('dsh-superagent reconciled Ticket %s: ended Assignment %s (%s)', ticket.id, running.id,
      `${reason}: ${reasonText({ code: reason })}`)
  }
  /** Runs background worker event handling and updates the `worker` health entry on failure or recovery. */
  private background(work: Promise<void>): Promise<void> {
    const { health } = this.host
    return work.then(() => { if (health.get()?.state === 'error') health.set({ state: 'ready', detail: 'Worker events are handled', at: now() }) },
      (error: unknown) => { health.set({ state: 'error', detail: errorDetail(error), at: now() }) })
  }
  /**
   * Checks whether `error` is a transient failure with retry attempts remaining under `key`, mutating `this.transient`:
   * increments the attempt counter and returns `true` when retrying, or deletes `key` from `this.transient` and returns `false` when non-transient or out of tries.
   */
  private retries(key: string, error: unknown): boolean {
    const tries = this.transient.get(key) ?? 0
    if (!transient(error) || tries >= TRANSIENT_TRIES) { this.transient.delete(key); return false }
    this.transient.set(key, tries + 1)
    return true
  }
  /** Schedules a worker turn retry with exponential backoff after a transient provider or network error. */
  private resumeAfter(ticketId: string, assignmentId: string, error: unknown): void {
    const tries = this.transient.get(assignmentId)!
    const text = `Your last turn failed for a passing reason (${String(error).slice(0, 200)}). Continue the assignment where it stopped.`
    this.resuming.add(assignmentId)
    const go = () => {
      if (this.host.closing()) return
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) { this.resuming.delete(assignmentId); return }
      // Wait while processing is paused or no wake slot is free.
      if (this.host.paused()) { this.after(SLOT_WAIT_MS, go); return }
      const sessionId = workerSessionId(ticketId)
      const waking = !this.running(ticket)
      try { if (waking) this.slots.reserve(ticketId, 'wake') } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        this.after(SLOT_WAIT_MS, go); return
      }
      const sent = this.host.sessions.prompt(sessionId, `retry:${assignmentId}:${tries}`, text, 'queue')
      void this.background(sent.finally(() => { if (waking) this.slots.free(ticketId); this.resuming.delete(assignmentId) })
        .catch(failure => { this.failed(ticketId, String(failure)) }))
    }
    this.after(TRANSIENT_BACKOFF_MS * 2 ** (tries - 1), go)
  }
  /** Schedules `then` to run after `ms` milliseconds unless `dispose()` is called first. */
  private after(ms: number, then: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); then() }, ms)
    timer.unref?.()
    this.timers.add(timer)
  }
  /**
   * A worker that handed off to a person frees its slot: its subagents stop, and its shell jobs, such as a server for the
   * person, are left to the person until the Assignment ends. They hold no slot and run past any limit; their ends are
   * collected, so none wakes the worker outside a slot, and the worker reads of each at its next turn.
   */
  private handOff(ticketId: string, agent: Agent): void {
    this.track(ticketId, stopSubagents(this.host.context, agent, true))
    const left = this.left.get(ticketId) ?? { jobs: new Set<string>(), collect: new AbortController() }
    this.left.set(ticketId, left)
    for (const job of runningJobs(this.host.context, agent.id, left.jobs)) {
      left.jobs.add(job.id)
      void this.background(collectJob(this.host.context, agent.id, job, left.collect.signal).then(async ended => {
        if (!ended) return
        const note = `Your background job ${ended.name} ended: ${ended.status}.`
        await this.host.sessions.prompt(agent.id, `ended:${job.id}`, note, { inject: 'Background job ended' })
      }))
    }
  }
  private async workerIdle(ticket: Ticket, idle: Assignment, agent: Agent): Promise<void> {
    await agent.whenIdle()
    // A turn that failed for a passing reason goes on after its backoff, which is no end of the turn.
    if (this.resuming.has(idle.id) || agent.status !== 'idle') return
    // A turn that ended as turns do starts the count of passing failures again.
    this.transient.delete(idle.id)
    // The ticket while the Assignment that went idle runs it.
    const live = () => {
      const stored = this.host.store.tickets.get(ticket.id)
      return stored && liveTicket(stored) && runningAssignment(stored)?.id === idle.id ? stored : undefined
    }
    // A worker whose last word was its result, a question for a person, or a blocked or failed report handed off to a person;
    // an Input delivered after its result or question is new work.
    const handedOff = (stored: Ticket) => {
      const assignment = runningAssignment(stored), report = assignment?.report
      const since = !!assignment?.deliveredAt && !!report && assignment.deliveredAt >= report.at
      return ((report?.state === 'ready' || !!stored.attention) && !since) || waitsForPerson(stored)
    }
    const before = live()
    if (!before || this.host.closing()) return
    // A turn a person started in the Session is the person's work, which goes on in the background as any turn's does.
    const report = runningAssignment(before)?.report, person = this.personal.get(ticket.id)
    // The worker read what reached it before a turn that ended: one it handed off with, or one whose background work ended.
    if (handedOff(before) && !(report && person && person > report.at)) {
      this.host.engine.turnEnded(ticket.id, idle.id)
      this.handOff(ticket.id, agent)
      return
    }
    // Its turn ends once nothing runs for it in the background, which holds its slot meanwhile: at most for the limit from
    // this idle, and until the worker runs again or the Assignment ends.
    this.settling.get(ticket.id)?.abort()
    const look = new AbortController(), limit = new AbortController()
    this.settling.set(ticket.id, look)
    const timer = setTimeout(() => { limit.abort() }, BACKGROUND_LIMIT_MS)
    timer.unref?.()
    let quiet: boolean
    const left = this.left.get(ticket.id)?.jobs
    try { quiet = await untilQuiet(this.host.context, agent, AbortSignal.any([this.host.lifetime, look.signal, limit.signal]), left) }
    finally { clearTimeout(timer); if (this.settling.get(ticket.id) === look) this.settling.delete(ticket.id) }
    const current = live()
    if (this.host.closing() || look.signal.aborted || (!quiet && !limit.signal.aborted) || !current || this.resuming.has(idle.id)) return
    if (quiet) this.host.engine.turnEnded(ticket.id, idle.id)
    let stopped = ''
    if (!quiet) {
      // Its shell jobs that ran past the limit are killed, which it is told at its next turn; its subagents, whose stop would
      // wake it, go on.
      const sessionId = workerSessionId(ticket.id), minutes = BACKGROUND_LIMIT_MS / 60_000
      const jobs = runningJobs(this.host.context, sessionId, left).map(job => job.name)
      if (jobs.length) {
        void this.background(killJobs(this.host.context, sessionId, 'The job ran past its limit', left))
        const note = `Your background jobs ran ${minutes} minutes after your turn ended and were killed: ${jobs.join(', ')}.`
        void this.background(this.host.sessions.prompt(sessionId, `killed:${jobs.join(',')}`, note, { inject: 'Background jobs killed' }))
      }
      stopped = jobs.length ? `Background jobs ran ${minutes} minutes after the worker's turn ended and were killed: ${jobs.join(', ')}.`
        : `Subagents still ran ${minutes} minutes after the worker's turn ended.`
    }
    // The worker may have reported while its turn ended; a blocked or failed report a person's message has lifted is stale.
    if (handedOff(current)) return
    const last = agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').at(-1)
    const text = last?.type === 'assistant/message'
      ? last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim() : ''
    const said = [text, stopped].filter(Boolean).join('\n\n')
    this.host.store.atomic(() => {
      const before = latestReport(current)?.summary ?? ''
      const updated = this.host.engine.report(ticket.id, { state: 'waiting', summary: said || before })
      // A quiet final after orchestrator_report is not a new status or an empty handoff.
      if (said) this.relay(resultRelay(updated, 'waiting', said))
      else if (!before.trim()) {
        this.relay(resultRelay(updated, 'waiting', 'Worker ended without a status report. Use orchestrator_ticket_request_status to request one.'))
      }
    })
  }
}
