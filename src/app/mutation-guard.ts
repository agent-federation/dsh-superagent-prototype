/**
 * Host-enforced guard for every configuration and policy mutation path (K-5, `docs/015-configuration-mutation-guard.md`).
 *
 * The enumeration lives in code, not in prose: `MUTATION_INVENTORY` names every path that can change what the instance is
 * configured to do — settings blocks, prompts, connector configuration, the runtime pause, policy synchronization, the
 * executor's runtime controls, setup and operator credentials — with the authority it requires. The management routes take
 * their mutation authority from this inventory (`WRITE` in `http.ts`), and the main Session's `orchestrator_*` saves pass
 * `ConfigurationGuard` before they run, so a path cannot be added without an authority decision and an attribution entry;
 * `tests/configuration-guard.spec.ts` holds the inventory, the route table, the tools and the `ATTRIBUTED` list to each other.
 *
 * What the guard establishes is code-level. A management call needs an operator principal holding the path's scope; a tool
 * call needs this instance's main Session and an explicit request from a person on the configured list, cited by Trigger. It
 * does not separate the operator from the instance's Unix account: that is K-1/K-2, and nothing here is an OS boundary.
 */
import { createHash } from 'node:crypto'

import { threadKey, type Trigger } from '../core/index.ts'
import type { Settings } from '../policy.ts'
import type { ManagementScope } from './token.ts'
import type { AuditActor } from './audit.ts'
import { changeDigest, type AdmittedChange, type ChangeDescriptor } from './change.ts'
import type { ClaimResult, ConsumptionLedger } from './consumption.ts'
import type { RequestStandingHost } from './requests.ts'

/** What kind of configuration a path changes; a record names it beside the concrete target. */
export type MutationResource = 'settings' | 'prompts' | 'connector' | 'runtime' | 'policy' | 'setup' | 'credentials'

/** One configured mutation path: one management route, or one main-Session tool that saves. */
export interface MutationPath {
  /** The management route key (`METHOD path`, as `managementRouteKeys()` prints it) or the tool name. */
  readonly path: string
  readonly resource: MutationResource
  /** Every scope a management route requires; absent for a tool, which no route admits. */
  readonly scopes?: readonly ManagementScope[]
  /** The settings block the path saves; `*` for the tool that saves whichever block its call names. */
  readonly block?: string
  /** What a refusal and the documentation call this path. */
  readonly label: string
  /** What the path changes, in a few words: the record and the documentation say it for every path. */
  readonly why: string
}
/** The settings blocks whose change is capability-expanding or security-weakening: Policy, the accept mode and Source config. */
export const REVIEW_BLOCKS: readonly string[] = ['policy', 'eval', 'source']
/** `SettingsOrigin` prefix an approved save records its reason under; the panel, the tools and the sync write their own names. */
export const APPROVAL_PREFIX = 'approval:'
/** Longest approval reason a save keeps, in characters. */
export const APPROVAL_LIMIT = 500
/**
 * The settings blocks the main Session's save tool may name, by the value of the tool's `block` argument. `pause` is the
 * runtime pause, which the tool saves as its own block; a Source's block is `source`, saved as `source.<id>` the way the
 * panel saves it. A name outside this table is refused rather than passed on.
 */
export const TOOL_BLOCKS = { policy: 'policy', eval: 'eval', executor: 'executor', pause: 'pause', source: 'source' } as const
/** Whether `block` is one of the tool's own block names; a name an object's prototype has, such as `constructor`, names none. */
const isToolBlock = (block: string): block is ToolBlock => Object.hasOwn(TOOL_BLOCKS, block)
export type ToolBlock = keyof typeof TOOL_BLOCKS

/**
 * Every configured mutation path the instance has. A settings save is one path and a prompts save is another, though each
 * is reachable by a panel route and by a tool: both reach the same state under one origin, one attribution and one rule.
 * A route listed here is exactly an operator-only management route, and a tool listed here is exactly a configuration
 * save the main Session may attempt.
 */
export const MUTATION_INVENTORY: readonly MutationPath[] = [
  { path: 'POST sources/:id/labels', resource: 'connector', scopes: ['sources:write'], label: 'Refresh a Source\'s member labels',
    why: 'The labels come from the Source and are stored as the panel shows them' },
  { path: 'POST threads/:key/unsubscribe', resource: 'runtime', scopes: ['threads:write'], label: 'Drop a thread\'s subscriptions', why: 'Which tickets follow a thread decides what they receive as context' },
  { path: 'POST triggers/:id/requeue', resource: 'runtime', scopes: ['triggers:write'], label: 'Queue a trigger for a fresh assessment', why: 'A requeued trigger is assessed again, as its Source now reads it' },
  { path: 'POST decisions/:id/dismiss', resource: 'runtime', scopes: ['decisions:write'], label: 'Dismiss a problem', why: 'A dismissed problem leaves the panel; the decision itself stays' },
  { path: 'POST tickets/:id/retry', resource: 'runtime', scopes: ['tickets:write'], label: 'Retry a ticket', why: 'A retry starts a new assignment and spends the deployment\'s authority on it' },
  { path: 'POST tickets/:id/continue', resource: 'runtime', scopes: ['tickets:write'], label: 'Continue a paused ticket',
    why: 'A continue resumes a paused worker in its worktree, which spends more of the deployment\'s authority on the work' },
  { path: 'POST tickets/:id/stop', resource: 'runtime', scopes: ['tickets:write'], label: 'Stop a ticket', why: 'A stop ends a running assignment and the work it was doing' },
  { path: 'POST executor/pause', resource: 'runtime', scopes: ['executor:write'], label: 'Pause or resume processing',
    why: 'Pausing holds dispatch and replies; resuming lets both run' },
  { path: 'PUT settings/:block', resource: 'settings', scopes: ['settings:write', 'sources:write'], block: 'policy', label: 'Save a settings block',
    why: 'A block holds the Policy, the evaluation mode, the executor and every Source\'s enabled state and connector config' },
  { path: 'POST policy-sync/:id', resource: 'policy', scopes: ['policy:write'], label: 'Synchronize a Source\'s policy',
    why: 'A synchronized list replaces the senders the Policy admits' },
  { path: 'POST setup/check', resource: 'setup', scopes: ['setup:write'], label: 'Check setup', why: 'The check rereads the deployment\'s accounts and restarts the instance when setup changed' },
  { path: 'PUT prompts', resource: 'prompts', scopes: ['prompts:write'], label: 'Save a prompt configuration',
    why: 'Prompts tell the models what to do; they are not authority, so they need the scope and not the approval reason' },
  { path: 'POST operator/credentials', resource: 'credentials', scopes: ['credentials:write'], label: 'Issue an operator credential', why: 'An issued credential carries scopes the issuer holds, and is a principal like any other' },
  { path: 'POST operator/credentials/:id/rotate', resource: 'credentials', scopes: ['credentials:write'], label: 'Rotate an operator credential', why: 'A rotation replaces a live credential\'s secret under a new id' },
  { path: 'POST operator/credentials/:id/revoke', resource: 'credentials', scopes: ['credentials:write'], label: 'Revoke an operator credential', why: 'A revocation ends a credential on its next request' },
  { path: 'orchestrator_settings_save', resource: 'settings', block: '*', label: 'Save a settings block',
    why: 'The same block the panel saves, on an explicit human configuration request' },
  { path: 'orchestrator_sync', resource: 'policy', label: 'Synchronize a Source\'s policy', why: 'A synchronized list replaces the senders the Policy admits' },
  { path: 'orchestrator_prompts_save', resource: 'prompts', label: 'Save a prompt configuration', why: 'Prompts tell the models what to do, which is why they need the prompts scope and an explicit request' },
]
const BY_PATH = new Map(MUTATION_INVENTORY.map(entry => [entry.path, entry]))
/** The inventory entry for a route key or tool name, or `undefined` when the path is not one the inventory names. */
export const mutationPath = (path: string): MutationPath | undefined => BY_PATH.get(path)
/** The tool names the main Session may attempt: the configuration saves of the inventory. */
export const GUARDED_TOOLS: readonly string[] = MUTATION_INVENTORY.filter(entry => entry.scopes === undefined).map(entry => entry.path)
/** The routes the inventory declares operator-only, which the management access table must match exactly. */
export const INVENTORY_ROUTES: readonly string[] = MUTATION_INVENTORY.filter(entry => entry.scopes !== undefined).map(entry => entry.path)

/** The extra scope a Source's block requires beside `settings:write`, because it is connector configuration. */
export const SOURCE_SCOPE: ManagementScope = 'sources:write'
/** The scopes saving `block` requires: `settings:write` always, `sources:write` for a Source's block. */
export function settingsScopes(block: string): readonly ManagementScope[] {
  return block.startsWith('source:') ? ['settings:write', SOURCE_SCOPE] : ['settings:write']
}
/** The blocks a `PUT settings/:block` request may name: the three instance blocks and a Source's. */
const SETTINGS_BLOCK = /^(policy|eval|executor|source:[a-z][a-z0-9-]*)$/
/**
 * The scopes a `PUT settings/:block` request needs for the block its path names: the scopes that block requires, and for a
 * path segment that is no block at all the route's full declared set, so an unparsable request is refused for authority
 * before it is refused for its shape. A repository name or an unrelated scope never satisfies a Source's block by accident.
 */
export function blockScopes(declared: readonly ManagementScope[], segment: string): readonly ManagementScope[] {
  return SETTINGS_BLOCK.test(segment) ? settingsScopes(segment) : declared
}
/**
 * Whether saving `block` is capability-expanding or security-weakening: Policy, the accept mode and an enabled Source's
 * configuration always are; a Source's block that disables it narrows the instance, so it is a widening decision only when
 * the Source stays enabled. Every other block is a parameter change inside authority the Policy already granted.
 */
export function needsApproval(block: string, value: unknown): boolean {
  const kind = block.startsWith('source:') ? 'source' : block
  if (!REVIEW_BLOCKS.includes(kind)) return false
  if (kind !== 'source') return true
  return (value as { enabled?: unknown } | null)?.enabled !== false
}
/** The executor fields that decide where a Worker runs and what it may run: the directory root, the prepare command and the blocked list. */
const EXECUTOR_LIMITS = ['directory', 'prepare', 'blockedCommands'] as const
/** A limit's value as a save and the settings it edits carry it: an absent field means the empty list or command. */
const normalized = (field: (typeof EXECUTOR_LIMITS)[number], value: unknown): unknown => {
  if (field === 'blockedCommands') return Array.isArray(value) ? value : []
  return typeof value === 'string' ? value : ''
}
/**
 * Whether a save of the executor block changes what a Worker may run or where it runs, compared with the settings it edits:
 * a directory root, a prepare command or a blocked-command list that differs from the current one is a control change, not a
 * parameter such as the model or the concurrency. A save whose current value cannot be read is treated as a change.
 */
export function executorLimitsChanged(value: unknown, current: unknown): boolean {
  const saved = (value ?? {}) as Record<string, unknown>, before = (current ?? {}) as Record<string, unknown>
  return EXECUTOR_LIMITS.some(field => JSON.stringify(normalized(field, saved[field])) !== JSON.stringify(normalized(field, before[field])))
}
/**
 * Whether saving `block` with the tool is capability-expanding or security-weakening, decided by the block's values: the
 * Policy, the accept mode and an enabled Source always are, a Source the save disables is a narrowing change, and the runtime
 * pause is whichever of the two the values make it. The executor block is never one: the panel route is the only path that can
 * change paths and commands, and the rest it changes stays within the authority the Policy already granted.
 */
export function toolNeedsApproval(block: string, value: unknown, current?: unknown): boolean {
  // Pausing narrows what the instance does; resuming widens it again, so only resuming needs the reason.
  if (block === 'pause') return (value as { paused?: unknown } | null)?.paused === false
  // The executor block is within authority unless it moves where a Worker runs or what it may run.
  if (block === 'executor') return current !== undefined && executorLimitsChanged(value, current)
  return needsApproval(block, value)
}
/** The reason a stored settings origin recorded, or `undefined` when the origin records none. */
export function recordedApproval(origin: unknown): string | undefined {
  if (typeof origin !== 'string' || !origin.startsWith(APPROVAL_PREFIX)) return undefined
  const text = origin.slice(APPROVAL_PREFIX.length).trim()
  return text === '' ? undefined : text.slice(0, APPROVAL_LIMIT)
}
/** The origin an approved save is stored under: the reason behind its prefix, never a panel, tool or sync origin name. */
export const approvalOrigin = (reason: string): string => `${APPROVAL_PREFIX}${reason.trim().slice(0, APPROVAL_LIMIT)}`

/**
 * One changed field of a settings block: its dotted path, the values around it, and how the change bears on authority.
 * `widened` adds what the instance may do or whom it listens to, `weakened` removes or loosens a control, and `changed` is
 * a change within authority either way. The classification is coarse on purpose: it describes a change for the approval a
 * Reviewer reads, and it never decides whether one is needed.
 */
export interface SettingChange {
  readonly path: string
  readonly kind: 'widened' | 'weakened' | 'changed'
  readonly previous: unknown
  readonly next: unknown
}
/** The changed fields of `block` between two values, by dotted path, as an approval describes what it approves. */
export function settingsChanges(block: string, before: unknown, after: unknown): SettingChange[] {
  const changes: SettingChange[] = []
  // A record's keys descend into fields; an array is one field, so a changed member is one entry naming the list, which is what
  // an approval describes ("the allowed senders", "the rules"). A list is compared whole, not by its index.
  const walk = (path: string, left: unknown, right: unknown): void => {
    if (JSON.stringify(left ?? null) === JSON.stringify(right ?? null)) return
    const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
    if (record(left) && record(right)) {
      for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) walk(path === '' ? key : `${path}.${key}`, left[key], right[key])
      return
    }
    changes.push({ path: path === '' ? block : path, kind: changeKind(path, left, right), previous: left ?? null, next: right ?? null })
  }
  walk('', before, after)
  return changes
}
/** How one changed field bears on authority, by its name; a field the classification does not know is `changed`. */
function changeKind(path: string, before: unknown, after: unknown): SettingChange['kind'] {
  const leaf = path.split('.').at(-1) ?? path
  const bigger = typeof before === 'number' && typeof after === 'number' && after > before
  if (leaf === 'allowed' || leaf === 'bots') return Array.isArray(before) && Array.isArray(after) && after.length > before.length ? 'widened' : 'weakened'
  if (leaf === 'enabled') return after === true ? 'widened' : 'weakened'
  if (leaf === 'mode') return MODES[String(after)]! > MODES[String(before)]! ? 'widened' : 'weakened'
  if (leaf === 'maxWorkers') return bigger ? 'widened' : 'weakened'
  // A longer bound on a turn lets more of the runtime's own authority run unattended; a shorter one takes less.
  if (leaf === 'stallTimeoutMinutes' || leaf === 'turnTimeoutMinutes') return bigger ? 'widened' : 'weakened'
  if (leaf === 'timeoutSeconds' || leaf === 'paused') return bigger ? 'weakened' : 'changed'
  return 'changed'
}
/** How much each accept mode does on its own, so a change from one to another is classified rather than merely noted. */
const MODES: Readonly<Record<string, number>> = { off: 0, observe: 1, auto: 2 }

/** One guarded tool call: the Session it runs in, by id, and the tool it names. */
export interface ToolCall { readonly agent: { readonly id: string }; readonly tool: string }
/**
 * Why a guarded call was refused, as the message and the record name it:
 * - `unknown-path`: the tool is not a configured mutation, or its call names a block it does not save;
 * - `main-session-only`: the call runs outside the main Session;
 * - `explicit-request`: the cited Trigger is not a person's explicit request;
 * - `stale-request`: the cited Trigger was not delivered to this Session, or not in its open turn;
 * - `request-consumed`: the Trigger already spent its one configuration change;
 * - `approval-in-flight`: another change is still being approved under the same Trigger;
 * - `approval-unavailable`: no approval port is composed on the host, so no change can be approved;
 * - `approval-denied`: the port answered with a refusal or a cancellation;
 * - `approval-stale`: the block revision or the change digest moved after the approval was asked for;
 * - `invalid-change`: the value is not one the save would accept, so it is no change to approve or claim.
 */
export type ConfigurationRefusalKind = 'unknown-path' | 'main-session-only' | 'explicit-request' | 'stale-request' | 'request-consumed'
  | 'approval-in-flight' | 'approval-unavailable' | 'approval-denied' | 'approval-stale' | 'invalid-change'
/** The refusal codes that name an approval, which the record keeps as its `approvalOutcome`. */
export const APPROVAL_REFUSALS: readonly ConfigurationRefusalKind[] = ['approval-unavailable', 'approval-denied']
/** A guarded call the host refused before its path ran, carrying the check that refused it. */
export class ConfigurationRefusal extends Error {
  constructor(readonly code: ConfigurationRefusalKind, readonly tool: string, message: string,
    readonly approvalOutcome?: ApprovalOutcome) { super(message) }
}
/**
 * One approval decision as the guard keeps it: the outcome the port gave, or its absence. `absent` says no port is composed on
 * this host — the shipped state of this slice — and `refused` records the approval that answered instead of allowing.
 */
export type ApprovalOutcome = 'allowed' | 'refused' | 'absent' | 'unavailable'
/** What a port says about the change: `allowed` alone lets a save run; every other answer refuses it. */
export type ApprovalAnswer = 'allowed' | 'refused' | 'absent'
/** What the guard asks a port: the exact change, and the request and tool it was described for. */
export interface ApprovalRequest {
  readonly trigger: Trigger
  readonly tool: string
  readonly change: AdmittedChange
}
/**
 * The host-side approval port: what would ask a human to approve one exact change. It is **absent by default** and the guard
 * fails closed without one, so a tool-origin save cannot approve itself; the composition that asks a human, answers for it and
 * never for the model, is the next slice's (design §3, §13).
 */
export interface ApprovalPort {
  /** Ask a human to approve `change` for `trigger`, and answer `allowed` only for that exact change. */
  request(request: ApprovalRequest): Promise<ApprovalAnswer>
}
/** What authorizes a guarded call, as its record keeps it: the Session, the Trigger it cites and the approval it recorded. */
export interface GuardAuthorization {
  /** `main-session` for a guarded tool call, `operator` for a management route, `deployment` for a provisioning step. */
  readonly principal: 'main-session' | 'operator' | 'deployment'
  /** The authority the call was admitted on: the cited Trigger and its sender, the operator's scopes, or the deployment. */
  readonly scope: string
  readonly trigger?: string
  readonly thread?: string
  /** The person's identity as its Source recorded it, `source:id`. */
  readonly sender?: string
  /** The digest of the approval reason an approved change recorded, never the reason itself. */
  readonly approval?: string
  /**
   * How the change was approved: `allowed` for a change a human approved, `absent` for one no approval port could ask
   * about, `refused` for one an approval answered instead. A management route records none: it is the operator's own call.
   */
  readonly approvalOutcome?: ApprovalOutcome
  /** The digest of the canonical change the call claimed: the exact change an approval covers and a request spends. */
  readonly changeDigest?: string
}
/** Who a guarded tool call acted for: the main Session, on the explicit request it cites. */
export interface GuardActor { readonly operatorId: string; readonly credentialId: string; readonly scopes: readonly ManagementScope[] }
/** The fields a configuration mutation adds to an audit record beside the ones `attribution.ts` projects. */
export interface GuardEntry {
  readonly action: 'mutation'
  readonly actor: string
  readonly resource: MutationResource
  readonly path: string
  readonly credential: string
  readonly scope: ManagementScope
  readonly authorization: GuardAuthorization
  readonly target: { readonly kind: string; readonly id: string }
  readonly previousDigest?: string
  readonly newDigest?: string
  readonly result: 'applied' | 'refused'
  readonly error?: string
}
/** What the guard reads: this instance's identity, store, ledger, approval port and trail. */
export interface GuardHost {
  /** The Trigger of a call and the Decision a person's explicit request reached it by. */
  readonly store: {
    triggers: { get(id: string): Trigger | undefined; disposition(id: string): { decisionId?: string } | undefined }
    decisions: { get(id: string): { kind: string; strength?: string; triggerIds?: readonly string[] } | undefined }
  }
  /** The main Session this instance runs; a guarded tool call in any other Session is refused. */
  readonly masterId: string
  /** The attributable audit; absent, the guard refuses exactly as it would and records nothing. */
  readonly audit?: Pick<AuditSink, 'record' | 'durable'>
  /** Which Triggers were delivered to this Session and which the open turn took; a save cites one of them (design §5). */
  readonly requests: Pick<RequestStandingHost, 'deliveredMessage' | 'openTurnInput'>
  /** The durable consumption ledger: one claim per Trigger, and its pending or confirmed outcome (design §5). */
  readonly consumption: Pick<ConsumptionLedger, 'claim' | 'confirm' | 'clear' | 'entry'>
  /**
   * The approval port, read per call. Absent when no port is composed, which is this slice's shipped state: the guard then
   * refuses every tool-origin save with `approval-unavailable` before anything is written.
   */
  approval?(): ApprovalPort | undefined
  /** The settings as they stand, read before a call so its record digests what the change started from. */
  current(): Settings
}
/** The two ways the trail takes a record: best effort for a refusal, durable for an applied change. */
interface AuditSink { record(actor: AuditActor, entry: GuardEntry): unknown; durable(actor: AuditActor, entry: GuardEntry): unknown }

/** The plain SHA-256 of a configuration's canonical JSON, so a record's digest is recomputable from the same state. */
export function configurationDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null) ?? 'null').digest('hex')
}
/** The digest of an approval reason: the trail keeps the digest and never the reason's text. */
export const approvalDigest = (reason: string): string => createHash('sha256').update(reason.trim(), 'utf8').digest('hex')
/** The target a configuration record names: the kind of configuration, the block and the path that changed it. */
export function guardTargetOf(path: MutationPath, block: string): { kind: string; id: string } {
  return { kind: path.resource, id: block === '' ? path.path : `${block} via ${path.path}` }
}
/** The actor a guarded tool call records: the main Session, acting for the person whose explicit request it cites. */
export const sessionActor = (trigger: Trigger): GuardActor => ({ operatorId: `main-session:${trigger.id}`, credentialId: 'main-session', scopes: [] })

/**
 * The guard a guarded main-Session tool call passes before its path runs. It is host code on the tool's own execution path,
 * so a prompt that tells a model to save a block, or quoted content that asks for one, reaches the save only through these
 * checks and is refused when they fail (`docs/design/agent-config-mutation-approval.md` §5–§7):
 *
 * 1. **The call runs in the main Session.** A Worker Session, a Worker's subagent, a reviewer Session or any other caller is
 *    refused by the Session's identity rather than by a tool list, so no registration mistake hands a Worker a save path.
 * 2. **A save cites an explicit request that is current and unspent.** The call names the Trigger of an explicit request from a
 *    person; the ledger shows that card was delivered to this Session, the open turn took it, and the Trigger holds no
 *    consumption entry. Issue text, thread content, document text and Worker reports are not Triggers.
 * 3. **The change is claimed once.** The Trigger is claimed for the canonical change digest in one atomic compare-and-set, so
 *    of two concurrent attempts — even two different changes under one Trigger — exactly one proceeds.
 * 4. **A human approves that exact change.** The host's approval port is asked for the descriptor's digest; no port composed
 *    refuses the save (`approval-unavailable`), and any answer but `allowed` refuses it. The port never answers for the model.
 * 5. **The change is revalidated at commit.** A block revision or digest that moved after the approval refuses the save
 *    (`approval-stale`), and the claim is released only for a known pre-commit refusal. An ambiguous failure leaves the Trigger
 *    `pending`, and spent.
 *
 * Refusing the save is the whole of a failed admission; the tools record it, so one attempt makes one record with the Trigger,
 * the change digest and the approval outcome, and no reason text.
 */
export class ConfigurationGuard {
  /** The Triggers whose approval is being asked for in this process, so two asks on one Trigger cannot run at once. */
  private readonly asking = new Set<string>()
  constructor(private readonly host: GuardHost) {}
  /**
   * Admit a guarded call, or refuse it before its path runs.
   * @param request - the Trigger the call cites and a callback that describes the change, which may throw for a value the save
   * would refuse: such a call is refused before an approval is asked for or a request claimed
   * @returns the explicit Trigger the call cites, the change it claimed, and the actor and authorization its record names
   * @throws ConfigurationRefusal when the path runs outside the main Session, the Trigger is not a current explicit request,
   * cannot be reached because another approval for it is in flight, or no approval allows the exact change
   */
  async admit(call: ToolCall, request: { readonly triggerId?: string | undefined; readonly change: () => ChangeDescriptor })
    : Promise<Admission> {
    const path = mutationPath(call.tool)
    if (!path) throw new ConfigurationRefusal('unknown-path', call.tool, `${call.tool} is not a configured mutation`)
    if (call.agent.id !== this.host.masterId) throw new ConfigurationRefusal('main-session-only', call.tool,
      `${call.tool} saves configuration and runs only in the main Session`)
    let descriptor: ChangeDescriptor
    try { descriptor = request.change() }
    catch (error) {
      throw new ConfigurationRefusal('invalid-change', call.tool,
        `${call.tool} would not save this value: ${error instanceof Error ? error.message : String(error)}`)
    }
    const trigger = this.explicitRequest(call.tool, request.triggerId)
    const change: AdmittedChange = { descriptor, digest: changeDigest(descriptor) }
    this.currentRequest(call.tool, trigger.id)
    const spent = this.host.consumption.entry(trigger.id)
    if (spent) throw new ConfigurationRefusal(spent.state === 'pending' ? 'approval-in-flight' : 'request-consumed', call.tool,
      spent.state === 'confirmed'
        ? `${trigger.id} already spent its configuration change; one request authorizes one change`
        : `${trigger.id} ${spent.changeDigest === change.digest ? 'is already' : 'is also'} claimed for a configuration change; `
          + 'its approval is in flight, or it awaits an operator\'s recovery and must not be retried')
    if (this.asking.has(trigger.id)) throw new ConfigurationRefusal('approval-in-flight', call.tool,
      `${trigger.id} has an approval in flight; ask again after the person answers it`)
    // Claim before asking. The durable pending entry makes the approval wait serialized across processes, not only by this
    // process's in-memory `asking` set; a refusal before the write clears it, and a crash leaves it pending for recovery.
    const claim = this.host.consumption.claim(trigger.id, { changeDigest: change.digest, path: call.tool, target: descriptor.block })
    if (!claim.ok) throw new ConfigurationRefusal(claim.code, call.tool, claim.code === 'approval-in-flight'
      ? `${trigger.id} is being claimed for another configuration change; this one was refused`
      : `${trigger.id} already spent its configuration change`)
    this.asking.add(trigger.id)
    try {
      try { await this.approve(call.tool, trigger, change) }
      catch (error) { this.host.consumption.clear(trigger.id, change.digest); throw error }
      const sender = `${trigger.actor.source}:${trigger.actor.id}`
      return { trigger, change, claim, actor: sessionActor(trigger), authorization: { principal: 'main-session', scope: 'main-session',
        trigger: trigger.id, thread: threadKey(trigger.threads[0]!), sender, approvalOutcome: 'allowed', changeDigest: change.digest } }
    } finally { this.asking.delete(trigger.id) }
  }
  /**
   * Recheck an admitted change immediately before its save runs: the revision it edits and its digest must be the ones the
   * approval covered. A change that moved is refused, and its claim released, because nothing was written and the person may be
   * asked again for the change as the block now stands.
   * @throws ConfigurationRefusal `approval-stale` when the revision or digest moved after the approval
   */
  revalidate(admitted: Admission, tool: string, current: ChangeDescriptor): Admission {
    if (current.baseRevision === admitted.change.descriptor.baseRevision && changeDigest(current) === admitted.change.digest) return admitted
    this.host.consumption.clear(admitted.trigger.id, admitted.change.digest)
    throw new ConfigurationRefusal('approval-stale', tool,
      `the revision or the value of ${admitted.change.descriptor.block} moved after the approval; nothing was saved`)
  }
  /** Mark the change an admitted call wrote confirmed, which leaves the Trigger spent durably. */
  confirm(admitted: Admission): boolean {
    return this.host.consumption.confirm(admitted.trigger.id, admitted.change.digest)
  }
  /**
   * Release an admitted change that a known pre-commit refusal stopped before it wrote anything, so its explicit request may be
   * used again with a fresh approval. An ambiguous failure must not call this: its claim stays `pending`, and spent.
   */
  release(admitted: Admission): boolean {
    return this.host.consumption.clear(admitted.trigger.id, admitted.change.digest)
  }
  /**
   * Record an applied guarded change durably, before the caller learns it applied, and answer whether the trail holds it;
   * `false` says the change stands and its record does not, which the tool's answer states plainly.
   */
  commit(path: MutationPath, tool: string, block: string, before: unknown, after: unknown, actor: GuardActor, authorization: GuardAuthorization): boolean {
    return this.write('durable', { action: 'mutation', actor: actor.operatorId, resource: path.resource, path: tool, credential: actor.credentialId,
      scope: 'settings:write', authorization, target: guardTargetOf(path, block),
      previousDigest: configurationDigest(before), newDigest: configurationDigest(after), result: 'applied' }, actor)
  }
  /**
   * Record a refused call best effort: the refusal stands with or without its record. The record names the Trigger the call cited
   * once it got that far, the change digest once a change was described, and the approval outcome once an approval was asked for,
   * so an attempt that could have changed configuration stays attributable.
   */
  refuse(call: ToolCall, error: unknown, context: RefusalContext = {}): void {
    const path = mutationPath(call.tool)
    const approvalOutcome = context.approvalOutcome
      ?? (error instanceof ConfigurationRefusal
        ? error.approvalOutcome ?? (error.code === 'approval-denied' ? 'refused' : error.code === 'approval-unavailable' ? 'absent' : undefined)
        : undefined)
    const authorization: GuardAuthorization = { principal: 'main-session', scope: 'refused before its path ran',
      ...approvalOutcome === undefined ? {} : { approvalOutcome },
      ...context.change === undefined ? {} : { changeDigest: context.change.digest },
      ...context.trigger === undefined ? {} : { trigger: context.trigger.id,
        thread: context.trigger.threads[0] === undefined ? undefined : threadKey(context.trigger.threads[0]),
        sender: `${context.trigger.actor.source}:${context.trigger.actor.id}` } }
    const target = path === undefined ? { kind: 'settings', id: context.change?.descriptor.block ?? call.tool }
      : guardTargetOf(path, context.change?.descriptor.block ?? '')
    this.write('record', { action: 'mutation', actor: 'main-session', resource: path?.resource ?? 'settings', path: call.tool,
      credential: 'main-session', scope: 'settings:write', authorization, target, result: 'refused', error: errorMessage(error) },
    { operatorId: 'main-session', credentialId: 'main-session', scopes: [] })
  }
  /** Best effort, and never fails the call it describes: a refusal stands whether or not its record could be written. */
  private write(kind: 'record' | 'durable', entry: GuardEntry, actor: GuardActor): boolean {
    if (!this.host.audit) return false
    try { kind === 'durable' ? this.host.audit.durable(actor, entry) : this.host.audit.record(actor, entry); return true }
    catch { return false }
  }
  /**
   * Ask the host's approval port for the exact change, and answer only `allowed`. No port composed, an answer that is not a known
   * outcome, and a port that throws all fail closed; the model has no way to answer for itself.
   */
  private async approve(tool: string, trigger: Trigger, change: AdmittedChange): Promise<void> {
    const port = this.host.approval?.()
    if (!port) throw new ConfigurationRefusal('approval-unavailable', tool,
      `${tool} cannot be approved on this host: it composes no approval port, so nothing was saved`, 'absent')
    let outcome: unknown
    try { outcome = await port.request({ trigger, tool, change }) }
    catch { throw new ConfigurationRefusal('approval-unavailable', tool,
      `${tool} asked for approval and the ask failed; nothing was saved`, 'unavailable') }
    if (outcome === 'allowed') return
    if (outcome === 'refused') throw new ConfigurationRefusal('approval-denied', tool,
      `${tool} was not approved for this exact change; nothing was saved, and a new approval is needed to try again`, 'refused')
    if (outcome === 'absent') throw new ConfigurationRefusal('approval-unavailable', tool,
      `${tool} got no approval answer; nothing was saved`, 'absent')
    throw new ConfigurationRefusal('approval-unavailable', tool,
      `${tool} asked for approval and got no answer it takes; nothing was saved`, 'unavailable')
  }
  /**
   * Whether the cited Trigger is this Session's current request: the delivery ledger shows its card reached this Session, and
   * the open turn took that message. A Trigger from an earlier turn is `stale-request`, as is one this Session never received.
   */
  private currentRequest(tool: string, triggerId: string): void {
    const message = this.host.requests.deliveredMessage(triggerId)
    if (message === undefined) throw new ConfigurationRefusal('stale-request', tool,
      `${triggerId} was not delivered to this Session as a request, so it is not its current request`)
    const open = new Set(this.host.requests.openTurnInput())
    if (!open.has(message)) throw new ConfigurationRefusal('stale-request', tool,
      `${triggerId} is not part of the open turn: only the turn that received a request may spend it`)
  }
  /**
   * The Trigger a save cites: one the gate admitted as an explicit request from a person, reached by a Decision of that
   * strength. A bot's message, an inferred candidate, a re-evaluated or filtered Trigger and an unknown id all fail, each with
   * the same plainly worded refusal.
   */
  private explicitRequest(tool: string, triggerId: string | undefined): Trigger {
    const refuse = (detail: string) => new ConfigurationRefusal('explicit-request', tool,
      `${tool} needs trigger_id naming a person's explicit request; ${detail}`)
    if (triggerId === undefined || triggerId.trim() === '') throw refuse('the call cites none')
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) throw refuse(`${triggerId} is not a Trigger of this instance`)
    if (!trigger.human) throw refuse(`${triggerId} was written by a bot or CI, not a person`)
    const disposition = this.host.store.triggers.disposition(triggerId)
    const decision = disposition?.decisionId ? this.host.store.decisions.get(disposition.decisionId) : undefined
    if (!decision || decision.strength !== 'explicit' || !(decision.triggerIds ?? []).includes(triggerId)) throw refuse(
      `${triggerId} did not reach an explicit request from a listed sender`)
    return trigger
  }
}
/** An admitted call: the request it cites, the change it claimed, and the actor and authorization its record keeps. */
export interface Admission {
  readonly trigger: Trigger
  readonly change: AdmittedChange
  /** The claim the admission made, `pending` until the save's outcome marks it. */
  readonly claim: Extract<ClaimResult, { ok: true }>
  readonly actor: GuardActor
  readonly authorization: GuardAuthorization
}
/** What a refusal record can say about the attempt, when the caller got that far. */
export interface RefusalContext {
  readonly trigger?: Trigger
  readonly change?: AdmittedChange
  readonly approvalOutcome?: ApprovalOutcome
}
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200)
