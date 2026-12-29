/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session-persistence'
import { realpathSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import type { RoleModel } from '../policy.ts'
import { MAX_SUBAGENT_DEPTH, REVIEWER_TOOLS, WORKER_FILE_TOOLS, capabilityDenial, capabilityRoots, reviewerCapabilityDenial } from './capabilities.ts'
import { CapabilityDenials } from './capability-denials.ts'
import { mandateInstructions, ticketOfSession } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import { TurnProjection } from './turn-input.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'
import type { SessionBindingsHost } from './session-bindings.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys' | 'atomic'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
  /**
   * The host-owned session-bindings writer (design §1.3 option A), when the deployment configured one. It is observed from
   * the existing `agent/created` listener, so the event has one subscriber and its order and on/off switch stay in one place.
   */
  readonly writeBindings?: SessionBindingsHost
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding { disposers: (() => void)[]; scope?: Context; skills?: { revision: number; dispose: () => void }; subagent?: true }

/** The header fields the lineage proof reads; a persisted snapshot may lack some of them. */
interface LineageHeader {
  cwd?: string
  parentSession?: SessionId
  origin?: 'subagent' | 'side' | 'rewind'
  isSeeded?: boolean
  delegationDepth?: number
  agentPreset?: string
}
/** What a subagent's parent chain proves. */
type Lineage = { kind: 'worker'; ticketId: string; depth: number } | { kind: 'independent' }
  | { kind: 'unresolved'; reason: string } | { kind: 'depth-exceeded' }
/** How far the lineage walk goes before it fails closed. */
const MAX_LINEAGE_DEPTH = 64



/** The agent presets Executor Sessions, the main Session and reviewer Sessions are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router', REVIEWER_PRESET = 'dsh-superagent-reviewer'
/**
 * The permission preset the main Session runs under: the `danger-full-access` sandbox it always had, with the `ask` approval
 * policy, so an approval can reach a person (design §3). `ensure` selects it through DSH's `permissionPresets` table, so a profile
 * that composes the bundle must define the name; a profile without it keeps the Session's own permission, which is where this
 * deployment's tool-origin saves fail closed anyway.
 */
export const ROUTER_PERMISSION_PRESET = 'dsh-superagent-main'
/** The approval policies a main Session may hold: `ask` lets it ask a person; `never` is a person's lockdown, kept as it is. */
type ApprovalPolicy = 'ask' | 'never'
/** What this module reads of DSH's permission presets: the effective preset, the preset's knobs and the knob it may change. */
interface PermissionPresets {
  current(session: Agent['session']): string
  resolve(name: string): { sandbox: string; approval: ApprovalPolicy }
  set(session: Agent['session'], name: string): void
}
/** The `approval/policy` event of a Session log: the last one is the effective policy. */
const APPROVAL_POLICY = 'approval/policy'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list and
 * subagents. It gets no other tool the profile has, whenever it was registered: none that asks or shows a person something,
 * changes the profile, schedules work or starts goals outside the worker slots, the pause and a person's hold, starts or
 * messages other Sessions, or edits documents.
 */
const WORK_TOOLS = ['bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
/** What the main Session may inherit from its preset: only the runtime skill loader. Its orchestrator_* tools are own registrations and stay visible. */
const MAIN_ALLOW = ['skill']
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
/**
 * The main Session's guard: it refuses a bash command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 5 seconds.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > 30_000) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms > 5_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  private readonly retryHealth = new RetryHealth()
  /** The messages each Session's open turn took, which a configuration save must cite its request from (design §5). */
  private readonly turns = new TurnProjection()
  private readonly denials: CapabilityDenials
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.agentDelivery = new AgentDelivery(host.context)
    this.denials = new CapabilityDenials(host.store)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.turns.forget(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      // The open turn is observed for every Session, whether or not it is bound: the main Session's first turn may start before
      // its decoration finished, and a save may run in it.
      if (agent && !binding?.subagent) this.turns.observe(agent.id, event)
      if (!agent || !binding || binding.subagent) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => {
      // The writer runs first and never throws: a Session is decorated whether or not its binding was written or refused.
      try { this.host.writeBindings?.observe(agent) } catch (error) { this.ctx.logger.warn('dsh-superagent session bindings failed: %s', String(error)) }
      await this.decorate(agent)
      return undefined
    })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    ctx.inject(['agentPresets'], child => {
      child.on('agent-preset/selected', (sessionId, preset) => {
        const ticketId = ticketOfSession(sessionId), agent = ctx.agents.get(sessionId as SessionId)
        const ours = sessionId === this.host.masterId ? ROUTER_PRESET : ticketId && this.host.store.tickets.get(ticketId) ? WORKER_PRESET : undefined
        if (!ours || preset === ours || !agent) return
        const presets = child.get('agentPresets') as { select(agent: Agent, preset: string): Promise<string> }
        presets.select(agent, ours).catch(() => {})
      })
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /**
   * Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools, sets
   * `danger-full-access` permissions, and renames it to `title`. `model` seeds a new worker Session with its Ticket's route; without
   * one it takes `executor.model`. A Session that already exists keeps the model it was created with.
   */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker', model?: RoleModel | null): Promise<Agent> {
    const ctx = this.ctx
    let created = false
    let result = await ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await ctx.workspaceRegistry.create(cwd)
      // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
      await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
        agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
      created = true
      result = await ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    const settings = this.host.store.settings()
    // A worker Session is created from its Ticket's stored route; the role model stays the default for a Ticket accepted with routing off.
    await initializeRoleModel(ctx, result.agent, role === 'orchestrator' ? settings.eval.model : model ?? settings.executor.model)
    // Set the permission baseline before decoration: decoration reasserts the main Session's policy and must see the
    // baseline (a fresh Session's initial `never`) rather than racing this block into a second preset selection.
    if (role === 'worker' || created) ctx.permissionPresets.set(result.agent.session, 'danger-full-access')
    if (role !== 'worker') {
      // A newly created main Session starts from the baseline sandbox it always had; the preset below then raises only the
      // approval policy to `ask` when the profile provides it. On reload, a policy a person set explicitly — in particular
      // `never`, the lockdown — is never overwritten.
      this.permissionPreset(result.agent, created)
    }
    await this.decorate(result.agent)
    await ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /**
   * Positive existence probe of Session `sessionId`: loaded as an Agent, stored in DSH's session persistence, or resolvable.
   * Only a definite not-found returns `not-found`; persistence or resolution failures return `unknown` (never a false not-found).
   */
  async probe(sessionId: string): Promise<'present' | 'not-found' | 'unknown'> {
    if (this.ctx.agents.get(sessionId as SessionId)) return 'present'
    const persistence = this.ctx.get('sessionPersistence') as { stat?: (id: SessionId) => Promise<unknown> } | undefined
    if (typeof persistence?.stat === 'function') {
      try { return await persistence.stat(sessionId as SessionId) !== undefined ? 'present' : 'not-found' } catch { return 'unknown' }
    }
    try {
      const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
      if (!('error' in result)) return 'present'
      return result.error.code === 'session/not-found' ? 'not-found' : 'unknown'
    } catch { return 'unknown' }
  }
  /**
   * Bring the main Session's approval policy to where the `ask` preset leaves it, without touching a policy a person set and
   * without changing the sandbox: with no policy on record the preset is selected, a `never` policy is kept, and a `ask` policy
   * is already what the preset names. Reasserted at creation and on every reload, so a restart cannot silently widen a lockdown.
   */
  private permissionPreset(agent: Agent, fresh = false): void {
    const session = agent.session
    // An explicit `never` is the person's lockdown and is never touched on reload; a fresh Session's `never` comes from DSH's
    // initial default pin, not from a person, so the main preset may raise that one to `ask`.
    const policies = session.snapshotEvents().flatMap(event => {
      if (typeof event !== 'object' || event === null) return []
      const record = event as { type?: unknown; data?: unknown }
      if (record.type !== APPROVAL_POLICY || typeof record.data !== 'object' || record.data === null) return []
      const policy = (record.data as { policy?: unknown }).policy
      return policy === 'ask' || policy === 'never' ? [{ policy }] : []
    })
    if (!fresh && policies.at(-1)?.policy === 'never') return
    try {
      const presets = this.ctx.get('permissionPresets') as PermissionPresets | undefined
      if (!presets) return
      const main = presets.resolve(ROUTER_PERMISSION_PRESET)
      // A fresh creation always adopts the main preset after the baseline. On reload, selecting a preset changes every knob
      // it names, so only a Session whose knobs match the preset but for its approval policy is selected; any other sandbox
      // stays exactly as it is.
      if (fresh) { presets.set(session, ROUTER_PERMISSION_PRESET); return }
      const current = presets.resolve(presets.current(session))
      if (current.sandbox !== main.sandbox || current.approval === main.approval) return
      presets.set(session, ROUTER_PERMISSION_PRESET)
    } catch (error) { this.ctx.logger.warn('dsh-superagent could not set the main Session\'s approval policy: %s', String(error)) }
  }
  /**
   * Whether Session `sessionId` still exists: loaded as an Agent, stored in DSH's session persistence, or resolvable.
   * A persistence or resolution failure counts as existing so startup reconciliation does not end live work on an unknown.
   */
  async exists(sessionId: string): Promise<boolean> {
    return await this.probe(sessionId) !== 'not-found'
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: (id: string) => void): Promise<void> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    // A message handed to a running Session joins its open turn; one handed to a Session at rest opens the turn that will take
    // it, which DSH starts as the delivery lands. Its id is the one the delivery froze the message with, which the callback holds.
    const running = result.agent.status === 'running'
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, id => {
      const sent = this.turns.sent(sessionId, id, running)
      if (!running) sent.opening()
      accepted?.(id)
    })
  }
  /** The ids of the messages Session `sessionId`'s open turn took, which a save's cited request must be among. */
  openTurnInput(sessionId: string): ReadonlySet<string> { return this.turns.open(sessionId) }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent): Promise<void> {
    // Every reload of the main Session reasserts its approval policy, before the first binding makes it a no-op.
    if (agent.id === this.host.masterId) this.permissionPreset(agent)
    if (this.bindings.has(agent)) return
    const host = this.host
    const master = agent.id === host.masterId
    const ticket = master ? undefined : this.ticketOf(agent)
    if (!master && !ticket) {
      if (this.presetOf(agent) === REVIEWER_PRESET) { this.reviewerOnly(agent); return }
      await this.limitSubagent(agent); return
    }
    const binding: SessionBinding = { disposers: [] }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    this.turns.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
      const version = this.promptFor(agent, context.signal !== undefined)
      const current = ticket && host.store.tickets.get(ticket.id)
      const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
      return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
    }, ...(master ? { complete: true } : {}) }))
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    for (const tool of host.tools(agent, ticket)) register(tool.name, tool.description, tool.schema, tool.execute)
    if (master) {
      binding.disposers.push(agent.ctx.tools.restrict({ allow: MAIN_ALLOW }),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent))))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /** The preset DSH selected for `agent`, or its creation header when the registry has no projection. */
  private presetOf(agent: Agent): string | undefined {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) as string | undefined
    } catch { return agent.session.header.agentPreset }
  }
  /**
   * A manually selected reviewer Session: keep its read/search surface and install
   * the host guard that refuses writes and every non-review tool. It has no Ticket
   * workspace, so its root is the Session cwd; no dsh-superagent prompt is injected.
   */
  private reviewerOnly(agent: Agent): void {
    const cwd = agent.session.header.cwd
    const root = (() => { try { return cwd ? realpathSync.native(cwd) : undefined } catch { return undefined } })()
    const binding: SessionBinding = { disposers: [
      agent.ctx.tools.restrict({ allow: REVIEWER_TOOLS as string[] }),
      agent.ctx.tools.guard(execution => execution
        ? (root === undefined
            ? 'Capability denied: the reviewer workspace is not available'
            : reviewerCapabilityDenial(execution.name, execution.arguments, root)?.message)
        : undefined),
    ] }
    this.bindings.set(agent, binding)
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string, depth = 0): (() => void)[] {
    const store = this.host.store
    const parent = scopeParentOf(agent)
    const allow = WORK_TOOLS.filter(name => agent.ctx.tools.get(name, parent))
    // The Ticket directory and the deployment roots do not change for a live Ticket: resolve
    // them once instead of doing synchronous filesystem work on every tool call.
    let roots: ReturnType<typeof capabilityRoots>
    let rootsResolved = false
    const guard = (execution?: { name: string; arguments: unknown }) => {
      const current = store.tickets.get(ticketId)
      if (!current || !liveTicket(current)) return 'Ticket ended; new work needs a new authorized ticket'
      if (!execution) return undefined
      if (!rootsResolved) { roots = capabilityRoots(current); rootsResolved = roots !== undefined }
      // A local registration is not masked by restrict(): this refusal is the last line for the
      // six file tools, so a shadow registration cannot hand them back.
      if ((WORKER_FILE_TOOLS as readonly string[]).includes(execution.name)) {
        const message = `Capability denied: ${execution.name} is not available to this Worker`
        try { this.denials.record(ticketId, execution.name, 'toolDenied') }
        catch (error) { this.ctx.logger.warn('dsh-superagent could not record a capability denial: %s', String(error)) }
        return message
      }
      const denial = capabilityDenial(execution.name, execution.arguments, { ticketId, depth, roots })
      if (!denial) return undefined
      // Observation only: a failed counter write never changes the guard's refusal.
      try { this.denials.record(ticketId, execution.name, denial.reason) }
      catch (error) { this.ctx.logger.warn('dsh-superagent could not record a capability denial: %s', String(error)) }
      return denial.message
    }
    return [agent.ctx.tools.restrict({ allow }), agent.ctx.tools.guard(guard)]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private async limitSubagent(agent: Agent): Promise<void> {
    const lineage = await this.lineage(agent)
    if (lineage.kind === 'independent') return
    if (lineage.kind === 'worker') {
      this.bindings.set(agent, { disposers: this.workOnly(agent, lineage.ticketId, lineage.depth), subagent: true })
      return
    }
    // Unresolved or depth-exceeded never leaves the Agent unrestricted. A Ticket workspace in
    // cwd is only a locator that keeps the tools usable under a capped guard; nothing there
    // proves independence.
    const ticketId = this.ticketAt(agent.session.header.cwd)
    if (ticketId !== undefined && this.host.store.tickets.get(ticketId)) {
      this.bindings.set(agent, { disposers: this.workOnly(agent, ticketId, MAX_SUBAGENT_DEPTH), subagent: true })
      return
    }
    this.bindings.set(agent, { disposers: [
      agent.ctx.tools.restrict({ allow: [] }),
      agent.ctx.tools.guard(() => `Capability denied: this subagent's Worker lineage could not be proven (${lineage.kind})`)],
    subagent: true })
  }
  /**
   * What a subagent's parent chain proves: a Worker Ticket with the hop count, a positively
   * proven independent root, an unresolved chain, or an exceeded walk bound.
   */
  private async lineage(agent: Agent): Promise<Lineage> {
    if (agent.id === this.host.masterId) return { kind: 'independent' }
    let parent = agent.session.header.parentSession
    if (parent === undefined) return this.rootOutcome(agent.session.header, agent.id)
    let depth = 1
    let last: LineageHeader | undefined
    let lastId: SessionId | undefined
    // Signals observed anywhere in the chain, not only at its end.
    let appSignal = false
    let seeded = false
    while (parent !== undefined) {
      // The main Session is a trusted root, but it does not erase signals gathered on the way
      // to it: a Worker/router preset or fork prefix below it still fails closed.
      if (parent === this.host.masterId) return appSignal || seeded
        ? { kind: 'unresolved', reason: 'the chain is tied to dsh-superagent before the main Session' }
        : { kind: 'independent' }
      const ticketId = ticketOfSession(parent)
      if (ticketId !== undefined) return { kind: 'worker', ticketId, depth }
      if (depth >= MAX_LINEAGE_DEPTH) return { kind: 'depth-exceeded' }
      const loaded = this.ctx.agents.get(parent)
      if (loaded) {
        const header = loaded.session.header
        appSignal ||= header.agentPreset === WORKER_PRESET || header.agentPreset === ROUTER_PRESET
        seeded ||= header.isSeeded === true
        last = header; lastId = parent; parent = header.parentSession; depth++
        continue
      }
      const persistence = this.ctx.get('sessionPersistence') as
        { stat?: (id: SessionId) => Promise<{ header?: LineageHeader } | undefined> } | undefined
      if (typeof persistence?.stat !== 'function') return { kind: 'unresolved', reason: 'no persistence' }
      let snapshot: { header?: LineageHeader } | undefined
      try { snapshot = await persistence.stat(parent) } catch { return { kind: 'unresolved', reason: 'persistence error' } }
      if (!snapshot?.header) return { kind: 'unresolved', reason: 'no header' }
      const header = snapshot.header
      appSignal ||= header.agentPreset === WORKER_PRESET || header.agentPreset === ROUTER_PRESET
      seeded ||= header.isSeeded === true
      last = header; lastId = parent
      // A present parentSession is followed whatever the origin says: historical ordinary
      // forks may retain it without one.
      parent = header.parentSession
      depth++
    }
    // The loop always assigns `last`: it starts with a defined parent and assigns before advancing.
    return this.rootOutcome(last!, lastId!, appSignal, seeded)
  }
  /**
   * Whether the end of a fully followed chain is a positively proven ordinary root.
   * A missing preset is not independence when the chain carried a dsh-superagent preset,
   * a fork prefix, a Worker-shaped id or a cwd inside a Ticket.
   */
  private rootOutcome(header: LineageHeader, id: SessionId, appSignal = false, seeded = false): Lineage {
    if (appSignal || seeded) return { kind: 'unresolved', reason: 'the chain is tied to dsh-superagent' }
    if (id === this.host.masterId) return { kind: 'independent' }
    if (header.origin !== undefined) return { kind: 'unresolved', reason: `origin ${header.origin} without a parent` }
    if (header.isSeeded !== false) return { kind: 'unresolved', reason: 'fork-inherited prefix or unknown header' }
    if ((header.delegationDepth ?? 0) !== 0) return { kind: 'unresolved', reason: 'delegation depth' }
    if (header.agentPreset === WORKER_PRESET || header.agentPreset === ROUTER_PRESET)
      return { kind: 'unresolved', reason: 'dsh-superagent preset' }
    if (ticketOfSession(id) !== undefined || this.ticketAt(header.cwd) !== undefined)
      return { kind: 'unresolved', reason: 'a Worker-shaped id or cwd' }
    return { kind: 'independent' }
  }

  /** The open Ticket whose workspace contains `cwd`, when one does. */
  private ticketAt(cwd: string | undefined): string | undefined {
    if (!cwd) return undefined
    const target = resolve(cwd)
    return this.host.store.tickets.list().find(ticket => {
      const directory = ticket.execution?.directory
      if (!directory) return false
      const root = resolve(directory)
      return target === root || target.startsWith(`${root}${sep}`)
    })?.id
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
