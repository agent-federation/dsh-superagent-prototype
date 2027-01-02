/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import { credentialRef, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type { ModelController } from '@deepseek-ai/dsh-api-settings-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { Accepted, Engine, key, reasonText, threadKey, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { WEBHOOK_HEALTH } from '../sources/github-webhook.ts'
import { githubKind } from '../sources/github.ts'
import { webhookSaveRule } from '../sources/github-webhook-ingress.ts'
import { Commands } from '../infra/commands.ts'
import { managedSecret, reviewCheckoutOf, type Deployment, type Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import { carriedRepositories } from '../core/model.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { acceptedLanguage, acceptedText, chatThread, sendAnswer, windowed } from './answer.ts'
import { CHAT_SCOPES, OperatorPath, type Operator } from './operator-path.ts'
import { adoptBootstrap, OperatorCredential, OPERATOR_CREDENTIAL_CHECK_MS } from './operator-credential.ts'
import { ConsumptionLedger } from './consumption.ts'
import { RequestLedger } from './requests.ts'
import { KV } from '../kv.ts'
import { SCHEMA_VERSION, Store } from './store.ts'
import { runtimeVersions, type RuntimeVersions } from '../preflight.ts'
import { evalHealth, evalsHealth, modeState, type ModeState } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import { settingsView } from './views/settings.ts'
import { disabledDiagnosticsBinding } from './diagnostics/handler.ts'
import { ManagementPrincipals, ManagementToken, type ManagementScope } from './token.ts'
import { ManagementAudit, OperatorLifecycle } from './audit.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { scratchOf } from '../infra/scratch.ts'
import { writeEnvironmentFor } from '../infra/environment.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type KindDeclaration, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { sessionBindingsHost, type SessionBindingsHost } from './session-bindings.ts'
import { canonicalRoot, createSessionBindingsWriter, defaultConfigRoot, describeSettings, loadSessionBindings, type LoadedConfig } from '../session-bindings/index.ts'
import { WorkerSandboxes } from './worker-sandbox.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import { processInstanceId } from './views/capacity.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { ReviewService, type ReviewEngineConfig, type ReviewModelAnswer } from '../review/service.ts'
import type { ReviewJob, ReviewResult } from '../review/contracts.ts'
import type { ReviewOutcome } from '../review/evidence.ts'
import { pruneReviewWorktrees } from '../review/head.ts'
import type { ReviewKeyFamily } from '../review/records.ts'
import type { CheckoutSource } from '../review/head.ts'
import { pullsOf } from '../sources/github-pull.ts'
import { unconfiguredReviewEngine, type ReviewEngine, type ReviewHost } from './review-engine.ts'
import { prAgentEngine, reviewProviderResolution, type ReviewProviderResolution } from '../review/engines/configure.ts'
import { resolveReviewModel, reviewCredentials, REVIEW_EFFORT_ENV, REVIEW_MODEL_ENV, REVIEW_PROVIDER_ENV, type ReviewModelSetting } from '../review/model.ts'
import { checkPrAgentVersion } from '../review/engines/version.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { ConfigurationGuard } from './mutation-guard.ts'
// The launcher's environment snapshot, whose context slot this file reads for the review credential (#299).
import type {} from '@deepseek-ai/dsh-launch-environment'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store!: Store
  readonly setup!: Setup
  readonly prompts!: Prompts
  readonly effects!: Effects
  readonly sources!: SourceRegistry
  readonly commands!: Commands
  readonly sessions!: Sessions
  readonly settings!: Settings
  readonly sandboxes!: WorkerSandboxes
  readonly executor!: DshExecutor
  readonly assessor!: MasterAssessor
  readonly outbox!: Outbox
  readonly engine!: Engine
  readonly passes!: Passes
  ready!: Promise<void>
  /** Per-instance bearer secret for the management API, created atomically at plugin init and read per request. */
  readonly managementToken: ManagementToken
  /** Operator credentials this instance holds; in memory only, so nothing next to the service token is written. */
  readonly principals: ManagementPrincipals
  /** The attributable audit of management actions: in memory, mirrored as JSON Lines in the state directory. */
  readonly audit: ManagementAudit
  /** Issue, rotate and revoke operator credentials at run time, each recorded in `audit`. */
  readonly lifecycle: OperatorLifecycle
  /** Running DSH, prototype commit, database schema and Node versions shown read-only on Deployment. */
  readonly versions!: RuntimeVersions
  /**
   * The host-side review path: an independent review of a pull request, requested here rather than by the author's
   * Worker. It runs once a review engine and a repository checkout are configured; Guardian is the default, and the
   * optional PR-Agent engine of #198 is composed from the deployment's `prAgent` block (docs/016-reviewer-workflow.md).
   */
  readonly reviews!: ReviewService
  /** The review engine. */
  reviewEngine: ReviewEngine = unconfiguredReviewEngine
  /**
   * The operator path a chat command takes to a management route's effect (`#350`): the deployment's operator credential,
   * presented to the routes' own services. Created once the store is open, so a command acts as the operator the deployment
   * provisioned and not as somebody else.
   */
  readonly operatorPath!: OperatorPath
  /**
   * The operator credential's state and expiry, reported in `health`, and the bounded re-adoption of the deployment's bootstrap
   * credential once it has expired (#387): an instance that runs longer than the credential's one-hour lifetime can be
   * administered again without a restart.
   */
  readonly operatorCredential!: OperatorCredential
  /**
   * The engine configuration to use instead of the composed default, which a test sets to drive the review path. Unset, a
   * deployment with `prAgent.command` reviews with PR-Agent and one without it reviews with Guardian.
   */
  reviewEngineConfig: ReviewEngineConfig | undefined
  /** Why the configured PR-Agent engine cannot run, when its block is invalid; null when it is usable or not configured. */
  prAgentProblem: string | null = null
  /** The credential digest the startup log already reported, so a re-resolution on every pass logs once. */
  private reportedCredentials: string | undefined
  /** The DSH default model selection, the last one a pass or the startup could read. */
  private defaultSelection: { provider: string; model: string; reasoningEffort?: string } | undefined
  /** A repository checkout to use instead of the one the Execution settings name. */
  reviewCheckout: CheckoutSource | undefined
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  /**
   * The operator credential's health, in the shape `scratch` uses, written when the start finishes serving and by every check
   * after it: an instance whose admin door has closed reads `error` with the moment it expired, in the overview and `/status`.
   */
  private readonly operatorHealth = this.board.claim('operator', { state: 'starting', detail: 'Waiting for the deployment check' })
  /**
   * The accept mode's health, in the shape `scratch` uses (#398): an instance in `observe` creates no Ticket from an inferred
   * candidate, and said `ready` about everything while it did, so the mode reads as `paused` and names itself — and the schema
   * default nobody saved is said to be exactly that. Written when the start finishes serving and by every pass and save after
   * it, so a save reaches the panel without a restart.
   */
  private readonly evalHealth = this.board.claim('eval', { state: 'starting', detail: 'Waiting for the deployment check' })
  /** The bounded re-adoption of an expired bootstrap credential; cleared when the runtime stops with the rest of its loop. */
  private operatorTimer?: ReturnType<typeof setInterval>
  readonly masterId!: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  /** The state directory lock itself, released synchronously where a failed construction cannot await its release. */
  private releaseStateLock?: () => void
  /**
   * Why this runtime holds no state directory, when the lock refused it: the start reports it from `ready`. A constructor
   * may not throw this (a held lock is a start that mounts nothing, not a failed construction, and a throw here would reach
   * no caller's start guard — #332), and nothing after the lock may run without it (#340's review).
   */
  private startFailure: { error: unknown } | undefined
  private closingFlag = false
  private stopping?: Promise<void>
  /** Listeners waiting for a webhook wake, and listeners waiting for a settings save that may move the ingress. */
  private readonly wakeListeners = new Set<() => void>()
  private readonly webhookSettingsListeners = new Set<() => void>()
  private readonly sourceDeps!: SourceContextDeps
  private readonly toolHost!: MainToolsHost & ExecutorToolsHost
  /**
   * The guard every configuration save passes: this instance's main Session, a current explicit request, its one claim and the
   * approval of the exact change. This slice composes no approval port, so every tool-origin save is refused (design §13).
   */
  private readonly configurationGuard!: ConfigurationGuard
  /** Which Triggers reached the main Session as requests, by the card that delivered them (design §5). */
  private readonly requests!: RequestLedger
  /** The durable claim each Trigger's one configuration change made, pending until its outcome (design §5). */
  private readonly consumption!: ConsumptionLedger
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    this.managementToken = new ManagementToken(machine.stateDir)
    this.principals = new ManagementPrincipals()
    // The audit names credentials by digest, so a record identifies a credential without containing it.
    this.audit = new ManagementAudit(machine.stateDir, id => this.principals.digestOf(id))
    this.lifecycle = new OperatorLifecycle(this.principals, this.audit, this.principals.digests)
    // The deployment-provisioned bootstrap credential is adopted before any route mounts, so a fresh instance has one
    // operator that can issue its own short-lived credentials; without the setting no operator exists and the lifecycle is
    // closed. The secret never leaves the process: the record names the operator and its scopes, never the credential.
    if (machine.bootstrap.credential !== '') {
      const { operator, scopes, credential } = machine.bootstrap
      // The record names the credential by its digest like every other lifecycle record, so an adoption is distinguishable
      // from an applied record that names nothing; the secret itself never enters the trail. A re-adoption after an expiry
      // writes the same record through the same function (#387).
      adoptBootstrap({ principals: this.principals, audit: this.audit }, operator, scopes as ManagementScope[], credential)
    }
    // That credential is adopted with the default one-hour lifetime and nothing said when it ran out (#387): this reports its
    // state and expiry in `health`, and adopts the deployment's file again once it has expired, reading the setting each time so
    // a rewritten file is what the next attempt reads.
    this.operatorCredential = new OperatorCredential({ operator: () => machine.bootstrap.operator,
      scopes: () => machine.bootstrap.scopes as ManagementScope[], file: () => machine.bootstrap.credentialFile,
      read: managedSecret }, { principals: this.principals, audit: this.audit })
    // Before the database is opened, so two starts together cannot both migrate or write it: the mutual exclusion is this
    // lock's whole purpose. A refused lock is recorded rather than thrown, because the start reports it (#332), and nothing
    // after the lock runs without it — not even opening the store, which would migrate a database this start may not own.
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    try {
      const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
      this.releaseStateLock = release
      this.releaseLock = async () => { release() }
    } catch (error) {
      // The rest of this construction needs the store the lock guards and is left out; `ready` reports the refusal, and a
      // start refused this way is never served, so the fields it would have set are never read.
      this.refuseDueTo(error)
      return
    }
    let opened: Store | undefined
    try {
      // Create or validate the capability token before any management route is mounted; bad token state fails startup.
      this.managementToken.initialize()
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      this.versions = runtimeVersions(ctx, store.get(KV.store.schema) ?? SCHEMA_VERSION)
      const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart,
        // The Worker shims are written for the open Tickets' capability sets; a Ticket without a statement contributes none and keeps
        // the deployment's authority (`docs/design/per-ticket-capabilities.md` §3.1).
        capabilitySets: () => store.tickets.open().flatMap(ticket => { const set = carriedRepositories(ticket); return set === undefined ? [] : [set] }) })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime, undefined,
        ref => resolveCredentialRef(ctx, credentialRef(ref)))
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link,
        // The core, reached through a `get` because the Engine is built after the resources that record a Worker's own facts.
        core: { get engine() { return runtime.engine } }, requestPass: () => { this.passes.request() } }
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, changes) => { this.engine.policyChanged(from, to, changes) }
      // The settings service is built before the Sessions, and reaches them through late lookups: a save made while startup is
      // still running records and returns before any notice exists to deliver.
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime,
        sessions: { notify: (...notice) => this.sessions.notify(...notice), delivery: name => this.sessions.delivery(name) },
        sourceHost: this, setup, requestPass: () => { this.passes.request() }, audit: this.audit,
        // The GitHub Source's `webhooks` block follows the ingress's rotation rule while its plugin is loaded, and a save
        // of any block is a moment the plugin may need to re-read it.
        webhookSaveRule: (current, value, topLevel) => {
          const rule = webhookSaveRule(store)
          return rule ? rule(current as never, value, Date.now(), topLevel) : value
        },
        saved: () => {
          for (const listener of this.webhookSettingsListeners) listener()
          // The accept mode is written by every pass, but a save must reach the panel before the next one starts (#398).
          try { this.checkEvalMode() } catch { /* the next pass reports it */ }
        } })

      this.sandboxes = new WorkerSandboxes(ctx, { machine, store, environment: ticket => this.ticketEnvironment(ticket),
        deployment: () => setup.deployment })
      // The guard reads the delivery and consumption ledgers it shares with the main Session's turns and with every save.
      this.requests = new RequestLedger(store)
      this.consumption = new ConsumptionLedger({ store })
      // The configuration guard is built before the main Session exists, and reads that Session's id when a tool call runs. It
      // composes no approval port: this slice leaves every tool-origin save fail-closed until a human answerer exists.
      this.configurationGuard = new ConfigurationGuard({ store, get masterId() { return runtime.masterId }, audit: this.audit,
        requests: { deliveredMessage: triggerId => this.requests.messageOf(triggerId),
          openTurnInput: () => this.sessions.openTurnInput(masterId) },
        consumption: this.consumption, current: () => store.settings() })
      // The host-owned session-bindings writer (design §1.3 option A): constructed here from the deployment's block, observed
      // from the Sessions `agent/created` listener, and off unless configured. A malformed block is reported once at boot and
      // leaves the writer unstarted, rather than starting it half-marked (§1.4).
      const bindings = this.sessionBindings(ctx)
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime, closing: () => this.closing(), environment, writeBindings: bindings,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent) })
      // The composed engine: PR-Agent when the deployment names an executable for it, Guardian otherwise. Its identity is
      // the review job's engine, so a stored review is keyed on the engine and version that produced it.
      // A review's disposable copy lands under the deployment's scratch root (#371) unless its block names one.
      const prAgent = prAgentEngine(machine.prAgent, { tempRoot: scratchOf(machine.scratchRoot ?? '', machine.stateDir).runs })
      this.reviewEngine = prAgent.engine
      // An invalid PR-Agent block leaves its engine refusing every request with the reason; it is recorded here so startup
      // can report it once. It never stops the deployment, which keeps running with Guardian otherwise.
      this.prAgentProblem = prAgent.problem ?? null
      // The reviewed head is read from the clone the Execution settings name, at the head the request captured. The service
      // asks for a checkout of that head, so the source follows the pull request and never pins the commit the deployment
      // started at; a deployment that injects a checkout source keeps it.
      const reviewHost: ReviewHost = {
        engine: () => this.reviewEngineConfig ?? (machine.prAgent.command.trim() ? prAgent.identity : undefined),
        model: () => this.reviewModelOf(),
        credentials: finderModel => {
          const credential = reviewCredentials(finderModel)
          return 'reason' in credential ? { error: credential.message } : { names: credential.names }
        },
        checkout: headSha => this.reviewCheckout ?? reviewCheckoutOf(store.settings().executor.directory, headSha ?? '', machine.review.checkout),
        checkoutRoot: () => join(machine.stateDir, 'review-worktrees'),
        // The service hands the engine the job and the reviewed head; the seam runs it under the runtime's lifetime.
        run: (job, head) => this.runReview(job, head),
      }
      this.reviews = new ReviewService({ store, records: KV.review.record as unknown as ReviewKeyFamily,
        ledgers: KV.review.heads as unknown as (repository: string, prNumber: number) => never, commands: () => this.commands,
        agentLogin: () => setup.deployment.github.login, ...reviewHost })
      this.toolHost = { context: ctx, get engine() { return runtime.engine }, store, prompts, sessions, settings: this.settings,
        get assessor() { return runtime.assessor }, resources,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        guard: this.configurationGuard,
        reviews: this.reviews, pullAuthors: { get: prNumber => pullAuthorTicket(store, prNumber) },
        repository: () => setup.configured() ? setup.deployment.repository : undefined,
        requestPass: () => { this.passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine, sources,
        // A scratch root that cannot take a Worker's files (#371) is reported like a stopped Source, so a Worker never dies of
        // `ENOSPC` with nothing saying why; `/status` lists the failing parts and the overview names this one.
        scratchHealth: this.board.claim('scratch', { state: 'starting', detail: 'Waiting for the deployment check' }),
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link, commands,
        // A Ticket created after setup wrote the Worker environment has a statement and no set shim until the next restart, and
        // its routed `gh` then dies at `exec: not found`; the set is written as the statement is installed (#403).
        ticketEnvironment: ticket => setup.configured()
          ? writeEnvironmentFor(setup.deployment, carriedRepositories(ticket) ?? []) : Promise.resolve(),
        // The branch a Ticket's work is on, recorded as its Worker starts, so the pull request opened from it is the one its
        // merge ends the Ticket through (#362).
        recordBranch: (ticket, branch) => { runtime.engine.branch(ticket.id, branch) },
        sandbox: this.sandboxes, repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(),
        thread: trigger => store.threads.get(threadKey(trigger.threads[0]!)), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text, delivered) => sessions.prompt(masterId, id, text, 'steer', undefined, delivered),
        delivered: (triggerId, delivery) => this.requests.record(triggerId, delivery), candidateCard: candidate => candidateCard(links, candidate),
        // A chat status question is answered from this runtime's own state, read as it stands when the answer is composed.
        status: () => ({ open: () => store.tickets.open(), settings: () => store.settings(), health: () => this.board.all,
          now: () => new Date().toISOString() }),
        health: () => this.board.all,
        scope: trigger => sources.scope({ source: trigger.source, meta: trigger.meta }).listened,
        requestPass: () => { this.passes.request() },
        // A chat command (`#350`) acts as the deployment's operator, through the services the management routes call, and reads
        // the Tickets it names from this runtime's own store.
        chat: { state: () => ({ paused: store.settings().paused, tickets: store.tickets.list() }),
          principals: this.principals,
          // The verbs are the deployment operator's alone: one whose credential is missing, expired or short of a scope leaves
          // them unavailable, rather than acting as somebody else.
          operator: () => this.operatorPath.who(),
          pause: paused => this.operatorPause(paused),
          stop: ticketId => this.operatorPath.stop(ticketId),
          continue: ticketId => this.operatorPath.continue(ticketId),
          retry: ticketId => this.operatorPath.retry(ticketId),
          now: () => new Date().toISOString() },
        decisions: thread => store.decisions.byThread(thread),
        store: { receipts: store.receipts, decisions: store.decisions },
        stopping: () => !!this.stopping,
        sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
        settle: receipt => this.assessor.settle(receipt) })
      // Delivery waits on the runtime's pause, never on a command's: `/pause` must still reach the chat that sent it.
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => !this.setup.configured() })
      const { assessor, executor } = this
      this.operatorPath = new OperatorPath(() => this.bootstrapOperator(), {
        attribution: { store, settings: () => this.settings.view(), promptRevision: () => prompts.current().revision,
          setupProblem: () => this.setup?.problem ?? null },
        audit: this.audit, settings: this.settings,
        get engine() { return runtime.engine } })
      const policy = () => settingsPolicy(store.settings(), sources)
      // A chat's own message that starts a Ticket is acknowledged by the runtime at that moment, in the accept's transaction,
      // before any worker runs (`#365`): the line is `acceptedText`, in the language the message was written in. It is sent as
      // soon as that accept is committed, so the chat reads it in the same pass the Ticket starts.
      const accepted = new Accepted({ repo: store, scope: sources, policy, assessor, executor, outbox },
        (text, ticket, title) => ({ text: acceptedText(text, ticket, title),
          report: { ticketId: ticket, title, language: acceptedLanguage(text), workStarted: true }, language: acceptedLanguage(text) }))
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor, continueBound: store.settings().executor.continueBound,
        accepted: { part: accepted, chats: { windowed, chatThread: trigger => chatThread(trigger).ref },
          started: answer => {
            const line = store.decisions.get(answer.decisionId)
            if (line) sendAnswer({ outbox, triggers: store.triggers }, line, answer.receipt)
            void outbox.sent()
            assessor.settle(answer.receipt)
          } },
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome),
        // The branch a Ticket's work is on is recorded as its Worker starts: a pull request opened from it is the one the Ticket
        // is done through, so the Source polls that branch for it and its merge ends the Ticket (#362).
        recordBranch: (ticket, branch) => { engine.branch(ticket.id, branch) },
        emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => {
        // The default model is read with the catalog once per pass, so a default changed on the Deployment page reaches the
        // next review without a restart, and the per-request resolution below stays synchronous.
        void this.refreshModelDefault().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not read the default model: %s', String(error)) })
        engine.evaluateDue()
        evals.set(evalsHealth(store))
        this.checkEvalMode()
      }
      // A pass counts as running until what it started to do is done, so an accept inside `commandDue`'s async work still
      // leaves its line to the pass's own send rather than sending it twice.
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue,
        commandDue: () => engine.commandDue() }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get executor() { const { baseClone, baseCloneTemplate, baseCloneRoots } = store.settings().executor
          return { baseClone, baseCloneTemplate, baseCloneRoots } },
        ringWake: () => { for (const listener of runtime.wakeListeners) listener() },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and the state lock so an in-process restart can take both again. The lock is released through
      // its own synchronous release: a construction failure is thrown, and a failed start must not leave the directory
      // locked behind it.
      try { opened?.close() } catch { /* the initialization failure below is the one to report */ }
      this.releaseStateLock?.()
      throw error
    }
  }
  /** What `/api/state` reports about the mode without anyone opening Settings (#398): the mode, its block revision, and whether it holds the instance back. */
  get mode(): ModeState { return modeState(this.store.settings(), this.store.blockRevision('eval')) }
  /**
   * Record why this start cannot mount, for `ready` to report. The refusal stays out of the constructor body so that the
   * fields a refused start leaves unset — the store and everything built on it — stay definite on the served path. Apart
   * from `ready`, which rejects, and `stop()`, which releases nothing, a refused runtime must not be used.
   */
  private refuseDueTo(error: unknown): void { this.startFailure = { error }; this.ready = this.initialize() }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  /**
   * The context for one Source kind, and the host's `SourceHost` implementation: it declares the health entries the kind's
   * registration claimed, whatever form the kind declares them in, so a report reaches an entry that exists. A kind no
   * registration holds gets `github`'s entries, the scope the management tools read the Source through.
   */
  context(kind: KindDeclaration): SourceContext {
    const registered = this.sources.kind(kind.kind)
    return sourceContextOf(this.sourceDeps, { kind: kind.kind, health: registered ? this.sources.entryNames(registered) : ['github'] })
  }
  onWake(listener: () => void): () => void { this.wakeListeners.add(listener); return () => { this.wakeListeners.delete(listener) } }
  onWebhookSettings(listener: () => void): () => void { this.webhookSettingsListeners.add(listener); return () => { this.webhookSettingsListeners.delete(listener) } }
  // The Webhook health entry belongs to the GitHub Source's kind, so this context reports it while the ingress plugin is
  // loaded; without that row the Source itself reports the entry as absent (#333).
  webhookContext(): SourceContext {
    return sourceContextOf(this.sourceDeps, { kind: 'github', health: [WEBHOOK_HEALTH] })
  }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository || undefined, organization: resolved.organization,
      ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /**
   * Runs one review job, with the provider credential of the model it carries resolved from the DSH credential store (#299).
   *
   * A job whose engine records no model runs the engine exactly as composed, which is the behaviour of a deployment that
   * configures no review model. A job that records one is run by an engine composed for it: the adapter's child receives
   * the resolved key and base URL in its allowlist instead of a second copy of the key in a file, and the run's receipt
   * compares those values against the artifact as it does every other supplied secret.
   */
  private async runReview(job: ReviewJob, head: { root: string; paths: string[] }): Promise<ReviewOutcome<ReviewResult>> {
    // Only a review the deployment configured receives a provider credential. A deployment that configures no review model
    // runs the engine it always composed, with whatever the engine resolves for itself: nothing about that run changes (#299).
    const reviewModel = this.reviewModelOf()
    if (this.reviewEngineConfig !== undefined || reviewModel === undefined) return this.reviewEngine.run(job, head)
    if ('error' in reviewModel) return { ok: false, refusal: { reason: 'review_model_invalid', message: reviewModel.error } }
    const finderModel = job.engine.finderModel ?? reviewModel.finderModel
    const resolved = await this.reviewProviderOf(finderModel)
    // The request already refused a provider with no credential; this is the same check for a job that reached here another
    // way, and it stays a closed refusal rather than an engine run with no key.
    if ('problem' in resolved) return { ok: false, refusal: { reason: 'review_provider_unkeyed', message: resolved.problem } }
    if (!this.machine.prAgent.command.trim()) return this.reviewEngine.run(job, head)
    // The composed engine is the deployment's own PR-Agent block; only the model and the credential come from the review
    // setting. The adapter is built from that same block, so nothing else about the run changes.
    const composed = prAgentEngine(this.machine.prAgent, { reviewModel: { finderModel: resolved.finderModel, ...resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort } }, reviewCredentials: resolved.env,
      tempRoot: scratchOf(this.machine.scratchRoot ?? '', this.machine.stateDir).runs })
    if (composed.problem) return { ok: false, refusal: { reason: 'evidence_unavailable', message: composed.problem } }
    return composed.engine.run(job, head)
  }
  /**
   * The review model one request resolves to, or undefined when no request should resolve one.
   *
   * A model configured where reviews are configured is resolved: the `review` block of the deployment file, `REVIEW_MODEL`
   * or `REVIEW_PROVIDER` in the launch environment, or an engine configuration a host supplied. A deployment whose PR-Agent
   * block names its own `model` already chose the model for its reviews, and the session default is never borrowed for a
   * deployment that configured no review model at all: either way no request invents a model, which is the behaviour of a
   * deployment that configures nothing (#299).
   */
  private reviewModelOf(): ReviewModelAnswer | { error: string } | undefined {
    const model: ReviewModelSetting = this.machine.review.model
    // `review.model.provider` qualifies a model: it names none, so it alone never makes a review model configured.
    const configured = model.model.trim() !== ''
    // A review runs on a configured review model or exactly as it did before `review.model` existed. An engine a host injected
    // already names its model, and a block that configured nothing keeps the engine it always composed: neither invents a
    // model here.
    if (this.reviewEngineConfig !== undefined || !configured) return undefined
    // A deployment that names a model runs on it; one that names nothing falls through to REVIEW_MODEL, then the session
    // default, the model the deployment's own sessions run on.
    const envName = (name: string): string | undefined => this.ctx.launchEnvironment?.get(name)?.value || process.env[name] || undefined
    const resolved = resolveReviewModel({ setting: { model }, env: { model: envName(REVIEW_MODEL_ENV), provider: envName(REVIEW_PROVIDER_ENV),
      reasoningEffort: envName(REVIEW_EFFORT_ENV) }, ...this.sessionDefaultModel() })
    // Nothing was configured anywhere, not even a session default: the engine keeps its own identity.
    if (!resolved.ok && resolved.unconfigured) return undefined
    if (!resolved.ok) return { error: resolved.error }
    const { finderModel, reasoningEffort, source } = resolved.resolved
    return { finderModel, ...reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort as ReviewModelAnswer['reasoningEffort'] }, source }
  }
  /**
   * The session default route: the exact model DSH uses for an unconfigured Session, as the Deployment page shows it. It is
   * the value {@link refreshModelDefault} last read, so a request never waits for the model catalog.
   */
  private sessionDefaultModel(): { sessionDefault?: { provider: string; model: string; reasoningEffort?: string } } {
    const selected = this.modelDefault()
    return selected?.provider && selected.model ? { sessionDefault: { provider: selected.provider, model: selected.model,
      ...selected.reasoningEffort === undefined ? {} : { reasoningEffort: selected.reasoningEffort } } } : {}
  }
  /** The DSH default model selection as last read, refreshed with the model catalog once per pass and at startup. */
  private modelDefault(): { provider: string; model: string; reasoningEffort?: string } | undefined { return this.defaultSelection }
  /**
   * Reads the DSH default model selection from the model catalog, which is the only place DSH publishes it. A failure leaves
   * the previous value in place: an unreadable catalog must not silently change which model reviews run on.
   */
  private async refreshModelDefault(): Promise<void> {
    const catalog = await this.ctx.modelController.catalog()
    const { provider, model, reasoningEffort } = catalog.default
    if (provider && model) this.defaultSelection = { provider, model, ...reasoningEffort === undefined ? {} : { reasoningEffort } }
  }
  /**
   * The provider a configured review model resolves to, with its credential read from the DSH credential store.
   *
   * Every call reads the store again, and nothing about the outcome is remembered: a key added to the store after a review
   * was refused is used by the next review, and a key rotated in it replaces the old value at once, with no restart and no
   * stale value held in memory. A review is not a hot path, so one read per review costs nothing worth caching.
   */
  private reviewProviderOf(finderModel: string): Promise<ReviewProviderResolution | { problem: string }> {
    return reviewProviderResolution({ finderModel }, name => this.reviewCredential(name))
      .then(result => result.ok ? result.resolution : { problem: result.problem.message })
  }
  /**
   * One review credential, its value only ever held in memory.
   *
   * It is resolved through the DSH credential store first — the store the host itself authenticates its own model calls
   * with — and then through the launch-time environment snapshot, which is where the review image and the smoke scripts
   * already name their key (`OPENAI__KEY`). The snapshot is what a value this deployment was launched with reads as; the live
   * `process.env` is not consulted, because setup applies and restores worker variables there and a review must not depend
   * on that bookkeeping. An empty value is no value, whichever side it came from.
   */
  private async reviewCredential(name: string): Promise<string | undefined> {
    const stored = await resolveCredentialRef(this.ctx, credentialRef(name)).catch(() => undefined)
    if (stored !== undefined && stored !== '') return stored
    const ambient = this.ctx.launchEnvironment?.get(name)?.value ?? ''
    return ambient === '' ? undefined : ambient
  }
  /**
   * The host-owned session-bindings writer (design §1.3 option A, §1.4): validated once here from the deployment's
   * `sessionBindings` block, against the host config root. A malformed block, a path outside the root or an expired
   * override is reported once at boot and leaves the writer unstarted — it never starts half-marked and never fails the
   * deployment, because a host without a writer behaves exactly as it did before (#285: `UNKNOWN_ROLE` stays the fallback).
   */
  private sessionBindings(ctx: Context): SessionBindingsHost | undefined {
    // The root is resolved once: a symlinked `$DSH_HOME` or `$HOME` must open for the file walk, which refuses links below it.
    const configRoot = canonicalRoot(defaultConfigRoot())
    let config: LoadedConfig
    try { config = loadSessionBindings(this.machine.sessionBindings, { configRoot, now: Date.now() }) } catch (error) {
      ctx.logger.warn('dsh-superagent leaves the session-bindings writer unstarted: %s', error instanceof Error ? error.message : String(error))
      return undefined
    }
    const boot = describeSettings(config)
    if (!config.enabled) { ctx.logger.debug('%s', boot); return undefined }
    ctx.logger.info('%s', boot)
    // A configured override that is past its date is not applied; the mark keeps working, and the operator is told once.
    if (config.override && Date.now() >= config.override.expiresAt)
      ctx.logger.warn('dsh-superagent session bindings: the exact override for %s expired at %s and is not applied; the orchestrator mark still applies', config.override.sessionId, new Date(config.override.expiresAt).toISOString())
    return sessionBindingsHost(createSessionBindingsWriter({ config, configRoot, uid: typeof process.getuid === 'function' ? process.getuid() : -1,
      now: () => Date.now() }), ctx.logger)
  }

  /**
   * Reports the PR-Agent expectation once at startup: an invalid block, a command that cannot run, or a release other than
   * the configured one is logged so the operator sees it before the first review; a usable engine logs its version.
   */
  private reportPrAgent(): void {
    const setting = this.machine.prAgent
    if (this.prAgentProblem) { this.ctx.logger.warn('dsh-superagent leaves PR-Agent reviews refusing: %s', this.prAgentProblem); return }
    // A configured review model is reported once too, so a deployment pointed at a model or provider it does not hold says
    // so at startup rather than on the first review. It never stops the deployment: the review refuses, nothing else does.
    const model = this.reviewModelOf()
    if (model === undefined) { /* no review model configured: the engine's own identity, as before #299 */ }
    else if ('error' in model) this.ctx.logger.warn('dsh-superagent leaves reviews refusing: %s', model.error)
    else void this.reviewProviderOf(model.finderModel).then(result => {
      const line = 'problem' in result ? `dsh-superagent leaves reviews refusing: ${result.problem}`
        : `dsh-superagent reviews run on ${result.finderModel}${result.reasoningEffort === undefined ? '' : ` at effort ${result.reasoningEffort}`}, credential set ${result.digest}`
      if (this.reportedCredentials === line) return
      this.reportedCredentials = line
      if ('problem' in result) this.ctx.logger.warn('%s', line); else this.ctx.logger.info('%s', line)
    })
    if (!setting.command.trim()) return
    const session = this.stopped.signal
    void checkPrAgentVersion(this.ctx.subprocess, setting.command, setting.commandArgs, setting.engineVersion,
      { cwd: this.machine.stateDir, signal: session })
      .then(result => result.ok ? this.ctx.logger.info('%s', result.detail) : this.ctx.logger.warn('%s', result.detail))
      .catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not check the PR-Agent version: %s', String(error)) })
  }
  /** Drops what an interrupted run left under the review worktree root; a review never outlives the process that ran it. */
  private async pruneReviews(): Promise<void> {
    await pruneReviewWorktrees(join(this.machine.stateDir, 'review-worktrees'), this.reviewCheckout?.path)
      .catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not prune review worktrees: %s', String(error)) })
  }
  /**
   * The operator a chat command acts as (`#350`): the deployment-provisioned bootstrap credential, so long as it is active and
   * holds the scopes a command needs. A deployment with no bootstrap credential, or one whose credential expired, rotated or
   * was revoked, has no operator for the verbs, and they say so rather than acting as somebody else.
   */
  private bootstrapOperator(): Operator | undefined {
    const active = this.principals.list().find(entry => entry.state === 'active' && entry.credentialId.startsWith('bootstrap-')
      && CHAT_SCOPES.every(scope => entry.scopes.includes(scope)))
    return active && { operatorId: active.operatorId, credentialId: active.credentialId, scopes: active.scopes }
  }
  /** Pause or resume the runtime for a chat command, through the operator path, as `POST executor/pause` does. */
  private async operatorPause(paused: boolean): Promise<void> { await this.operatorPath.pause(paused) }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // The state directory is locked by the constructor, before the database; a lock another process holds is reported here,
    // so it reaches `ready` like any other start failure and the plugin ends the process (#332). Nothing was mounted, so
    // there is nothing to release again.
    if (this.startFailure) throw this.startFailure.error
    const releaseLock = this.releaseLock
    if (!releaseLock) throw new Error('the state directory lock was never taken')
    try {
      await this.mount()
    } catch (error) {
      // Release the state lock if mounting fails so an in-process restart can reacquire it; `stop()` releases what did mount.
      await releaseLock().catch((failed: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
        String(failed)) })
      throw error
    }
  }
  /** Mount what this start serves: the management routes, then setup and the loops that follow it. */
  private async mount(): Promise<void> {
    // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
    this.disposers.push(registerHttp(this.ctx, this.httpHost()))
    // The PR-Agent expectation is reported whether or not setup resolves, because it is a property of this deployment's
    // file, not of the repository access that setup checks. The default model a review falls back to is read first.
    await this.refreshModelDefault().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not read the default model: %s', String(error)) })
    this.reportPrAgent()
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    // Reconciles containers and broker operations from a previous run before any Worker starts.
    await this.sandboxes.start()
    // Disposable files a run ended by a crash left behind are removed now, once they are older than the bound, so a run still
    // in flight is never collected (#371). A sweep that cannot read the root reports nothing: the next run reports it.
    this.executor.sweepScratchAtStartup()
    await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    await this.executor.resume()
    // A review never outlives the process that ran it: drop worktrees an interrupted run left behind.
    await this.pruneReviews()
    if (this.closing()) return
    this.passes.start()
    this.effects.start()
    // The operator credential is reported from the first moment the instance is served, and looked at again once a minute: a
    // credential that ran out is adopted again from the deployment's file, so a long-running instance stays administrable.
    this.checkOperatorCredential()
    this.operatorTimer = setInterval(() => { this.checkOperatorCredential() }, OPERATOR_CREDENTIAL_CHECK_MS)
    this.operatorTimer.unref?.()
    this.checkEvalMode()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  /**
   * Report the accept mode in the `eval` health entry, and read the mode the Policy gates with from the same saved settings:
   * the entry and the gate cannot disagree about it. Called when the start finishes serving, by every pass and after every
   * settings save (`Settings` calls it), so a save reaches the panel without a restart.
   */
  checkEvalMode(): Health {
    const { store } = this
    const saved = store.settings(), revision = store.blockRevision('eval')
    const reported = evalHealth(saved, revision)
    this.evalHealth.set(reported)
    return reported
  }
  /**
   * One bounded look at the operator credential: adopt the deployment's bootstrap credential again if the held one has
   * expired — never while it is valid — and report whatever state that leaves, so a refused file is the entry's reason.
   */
  checkOperatorCredential(): Health {
    if (!this.closing()) this.operatorCredential.renew()
    const reported = this.operatorCredential.health()
    this.operatorHealth.set(reported)
    return reported
  }
  /** The setup facts the settings view and the sources view report, read when a route or an audit projection needs them. */
  private setupState() {
    const { setup } = this
    return { deployment: setup.configured() ? setup.deployment : undefined, problem: setup.problem, feishuProblem: setup.feishuProblem }
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks,
      managementToken: this.managementToken, principals: this.principals, lifecycle: this.lifecycle, audit: this.audit,
      // A mutation's audit record digests its concrete target, projected from this store before and after the route.
      attribution: { store, settings: () => settingsView({ store, sources, health, setup: runtime.setupState(),
        stateDir: machine.stateDir, panelUrl: '' }), promptRevision: () => prompts.current().revision, setupProblem: () => setup.problem },
      versions: this.versions, diagnostics: disabledDiagnosticsBinding(),
      // The per-instance capacity route reports who this runtime is, the port it answers on and its own health, each read
      // per request; an instance whose deployment names no id reports `null` rather than a name invented from its state path.
      capacity: { port: this.ctx.webServer.port ?? 0, id: processInstanceId(), runtime: this.runtimeHealth },
        get deployment() { return setup.deployment },
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
        // Exposed so `/api/state` reads the mode this runtime already knows; without it `runtime.mode` was always undefined and
        // the route recomputed `modeState` on every request, which is what the review caught (#398).
        get mode() { return runtime.mode },
        configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: (): ReturnType<ModelController['catalog']> => this.ctx.modelController.catalog() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; this.stopped.abort()
    clearInterval(this.operatorTimer)
    // A start the state lock refused built nothing past the lock: there is no loop, session, database or route to stop, and
    // calling into the fields it left unset would fail with the wrong reason. The lock it never took is released by nothing.
    if (this.startFailure) return
    const passes = this.passes.stop()
    try {
      this.assessor.stop()
      const ids = [this.masterId, ...this.store.tickets.list().map(ticket => workerSessionId(ticket.id))]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      await this.sandboxes.stopAll().catch(() => undefined)
      this.principals.dispose()
      this.audit.dispose()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}

/**
 * The Ticket whose Worker wrote the agent pull request numbered `prNumber`, read from the open Tickets' followed pull
 * requests. It answers the self-review refusal, so it fails closed: no binding means no author is known, and a review
 * then still refuses any requester of that ticket by its own Ticket id.
 */
function pullAuthorTicket(store: Pick<Store, 'tickets'>, prNumber: number): string | undefined {
  const owners = store.tickets.open().filter(ticket => pullsOf(ticket, true).some(ref => ref.number === prNumber))
  return owners.length === 1 ? owners[0]!.id : undefined
}
