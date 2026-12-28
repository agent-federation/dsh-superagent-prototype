/**
 * U16-C Worker sandbox runtime.
 *
 * Owns the host-side broker, per-Assignment rootless containers and the mapping
 * used by the container shell executor. Disabled unless `sandbox.enabled` is set in
 * the plugin configuration; while disabled every Worker stays on the previous host
 * shell path and the `workerSandbox` service reports `local`.
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Ticket } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { Variable } from './execution-environment.ts'
import type { Store } from './store.ts'
import { SandboxLedger, sandboxId, type SandboxGeneration } from './sandbox.ts'
import { DockerSandbox, NodeRunner, within, type SandboxRunner, type SandboxSpec } from './sandbox-docker.ts'
import { containerExecArgv, shellQuote } from '../sandbox/worker-shell.ts'
import { verifySandboxWorkspace, type SandboxWorkspacePlan, type WorkspaceMode } from '../sandbox/workspace.ts'
import { CAPABILITY_PATH, BrokerLayout, MIRROR_DESTINATION, MIRROR_NAME, safeSegment, type AssignmentLayout } from '../sandbox/layout.ts'
import { DEFAULT_CAPABILITY_TTL_SECONDS, PEER_DIAGNOSTIC_VARIABLE, SandboxBroker, type AssignmentServices } from '../sandbox/broker.ts'
import { SandboxCapacity, CAPACITY } from '../sandbox/capacity.ts'
import { BrokerAudit, OperationRecords, sweepOperations } from '../sandbox/records.ts'
import { readProcessState, ScopeRunner, systemdUserScopeAvailable, type TerminationVerdict } from '../sandbox/gate.ts'
import { SandboxGit, directoryBytes, fetchRefsOf, pushRefsOf, type SandboxGitGrant } from '../sandbox/git.ts'
import { SandboxClis } from '../sandbox/commands.ts'
import { allowlistedWorkerEnvironment, sandboxGeneration, type LaunchCheck, type ShellTarget, type WorkerSandboxShellHost } from '../sandbox/worker.ts'
import { randomToken, readCapability } from '../sandbox/protocol.ts'
import { GrantAuthorityStore, GrantReplayCache, grantRecordFor, type AssignmentGrantPolicy, type GrantRecord } from '../sandbox/grant.ts'
import { ABSENT, DispatchAuthority, WatermarkFileProbe, type FreshnessProbe } from '../sandbox/dispatch.ts'
import type { SandboxConfig } from '../sandbox/config.ts'
import { deploymentHostCredentials, type HostCredentials } from '../sandbox/environment.ts'
import { resolveReviewThread, type ReviewThreadRequest } from '../sandbox/review-threads.ts'

/** Longest a workspace preparation command, or one workspace check inside a container, may run. */
const WORKSPACE_COMMAND_TIMEOUT_MS = 10 * 60_000

/** Operations the Executor needs from the Worker sandbox runtime. */
export interface WorkerSandboxOperations {
  ensure(generation: SandboxGeneration): Promise<void>
  stop(generation: SandboxGeneration, reason: string): Promise<void>
}

/**
 * The live broker connection of one Ticket's running Assignment, for a host-side caller that must act exactly as the
 * Worker's own CLI would (#153): the socket the container's `gh` reaches and the credential text `gh` reads. Absent
 * when the Ticket has no running sandbox, which is the case on every deployment that does not enable one.
 */
export interface WorkerBrokerConnection {
  assignmentId: string
  socketPath: string
  capabilityPath: string
}

export interface WorkerSandboxesOptions {
  machine: Machine
  store: Store
  /** The Ticket-scoped execution environment variables. */
  environment(ticket: Ticket): Variable[]
  /** Resolved deployment (valid only after setup). */
  deployment(): Deployment
  hostHome?: string
  runner?: SandboxRunner
  instanceId?: string
  report?: (message: string) => void
  /** Test hook: replaces the BROKER_FS mount verification. */
  verifyBrokerFs?: (config: SandboxConfig) => void
  /** Test hook: replaces the systemd user-bus availability probe. */
  systemdAvailable?: () => boolean
  /** Test hook: replaces DockerSandbox construction. */
  createSandbox?: (options: ConstructorParameters<typeof DockerSandbox>[0]) => Pick<DockerSandbox, 'start' | 'stop'>
  /** Test hook: the credential text the container's CLI reads, which the host's broker connection reuses. */
  capabilityPath?: string
  /** Test hook: the freshness source the dispatch authority reads under the revocation barrier. */
  freshness?: FreshnessProbe
  /** Test hook: the key that signs the watermark; the credential account owns it in production (D9). */
  watermarkKey?: Buffer
  now?: () => number
}

interface ActiveAssignment {
  generation: SandboxGeneration
  /** The credential text the container's CLI reads, re-issued for a host-side caller (#153). */
  credential(): string
  layout: AssignmentLayout
  broker: SandboxBroker
  docker: Pick<DockerSandbox, 'start' | 'stop'>
  containerId: string
  directory: string
  ticketId: string
  environment: Record<string, string>
  services?: AssignmentServices
}

/**
 * The key that signs the freshness watermark. It is provisioned once under the state directory (0600) and
 * reused by every later start: a fresh key would make the published watermark unverifiable, and with it
 * every credential-bearing operation, for as long as the stale file exists.
 */
const provisionWatermarkKey = (path: string): Buffer => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    const key = readFileSync(path)
    if (key.length === 32) return key
  } catch { /* absent: provisioned below */ }
  const key = randomBytes(32)
  writeFileSync(path, key, { mode: 0o600 })
  return key
}

/** The deployment repository a Ticket's broker services are pinned to (grant policy input). */
const deploymentRepositoryOf = (options: WorkerSandboxesOptions, ticket: Ticket): string =>
  allowlistedWorkerEnvironment(options.environment(ticket)).DSH_SUPERAGENT_GITHUB_REPOSITORY || options.deployment().repository

/**
 * The account the Assignment acts for: the principal component of its caller identity and its grant. The
 * grant and the derived caller principal must name the same account, or every request from the container
 * is a principal mismatch, so both read it here and nowhere else.
 */
const principalAccountOf = (environment: Record<string, string>, deployment: Deployment): string =>
  environment.DSH_SUPERAGENT_GITHUB_ACCOUNT || deployment.github.login

/**
 * The broker's review-thread operation (#153) for one Assignment: the deployment's own host `gh` on the grant's
 * repository and the Ticket's own branch. Absent when the Ticket has no execution branch, in which case every
 * `review.thread` request is refused rather than run without the head it must be bound to.
 */
const reviewThreadTargetOf = (clis: SandboxClis, ticket: Ticket, branchPrefix: string): Pick<AssignmentServices, 'resolveReviewThread'> => {
  const name = ticket.execution?.name
  const target = name ? clis.reviewThreadTarget(`${branchPrefix}${name}`) : undefined
  return target ? { resolveReviewThread: (request: ReviewThreadRequest) => resolveReviewThread(target, request) } : {}
}

/**
 * The binding line delivered with the capability (\n-separated second line of the credential file):
 * the non-secret claim the container's CLI sends with every request.
 */
const bindingLine = (grant: GrantRecord, environment: Record<string, string>): string => JSON.stringify({
  v: 1,
  instanceId: grant.instanceId,
  ticketId: grant.ticketId, ticketGeneration: grant.ticketGeneration,
  assignmentId: grant.assignmentId, assignmentGeneration: grant.assignmentGeneration,
  accountId: grant.principal.accountId,
  grantId: grant.grantId, grantGeneration: grant.grantGeneration,
  fetchRefs: grant.scopes.fetchRefs,
  ghRefHeads: grant.scopes.ghRefHeads,
  destinations: grant.scopes.connectorDestinations,
  repository: grant.scopes.repository,
  environmentRepository: environment.DSH_SUPERAGENT_GITHUB_REPOSITORY ?? null,
})

const ticketIdOfSession = (sessionId: string): string | undefined =>
  sessionId.startsWith('worker-') ? sessionId.slice('worker-'.length) : undefined

/** The `workerSandbox` Cordis service, also the shell executor's target resolver. */
export class WorkerSandboxes extends Service implements WorkerSandboxOperations, WorkerSandboxShellHost {
  private readonly layout: BrokerLayout
  private readonly ledger: SandboxLedger
  private readonly runner: SandboxRunner
  private readonly instanceId: string
  private readonly records: OperationRecords
  private readonly audit: BrokerAudit
  /** The host grant authority (K-11.1) the broker consults at the point of use. */
  private readonly grants: GrantAuthorityStore
  /** The host-owned replay cache of request nonces, shared by every Assignment broker. */
  private readonly replay = new GrantReplayCache()
  /** The signed monotonic freshness watermark of ADR §6.2.2 (D9), owned by the credential account. */
  private readonly watermark: WatermarkFileProbe
  /** The dispatch authority (K-11.4): mints, linearizes and settles single-use dispatch tickets. */
  private readonly dispatch: DispatchAuthority
  private readonly capacity: SandboxCapacity
  private readonly defaultReport: (message: string) => void
  private readonly active = new Map<string, ActiveAssignment>()
  /** The grant issued for each Assignment while it is live, so its preparation and its container share one. */
  private readonly liveGrants = new Map<string, string>()
  private readonly byTicket = new Map<string, string>()
  private gate: ScopeRunner | undefined
  private brokerStarttime = '0'
  private started = false
  /** Startup findings that must be reported once the logger is wired: construction has no logger yet. */
  private readonly startupWarnings: string[] = []

  constructor(ctx: Context, private readonly options: WorkerSandboxesOptions) {
    super(ctx, 'workerSandbox')
    this.layout = new BrokerLayout(options.machine.sandbox.brokerFs || '/nonexistent', options.machine.sandbox.socketRoot || undefined)
    this.ledger = new SandboxLedger(options.store)
    this.runner = options.runner ?? new NodeRunner()
    this.instanceId = options.instanceId ?? randomToken(16)
    this.records = new OperationRecords(this.layout.operations)
    this.defaultReport = options.report ?? ((message: string) => {
      try { this.ctx.logger.warn('dsh-superagent sandbox: %s', message) } catch { /* logger unavailable in tests */ }
    })
    this.audit = new BrokerAudit(this.layout.operations, error => this.report(`audit write failed: ${String(error)}`))
    this.grants = new GrantAuthorityStore(options.store)
    this.watermark = new WatermarkFileProbe(join(options.machine.stateDir, 'credentials', 'freshness-watermark.json'),
      options.watermarkKey ?? provisionWatermarkKey(join(options.machine.stateDir, 'credentials', 'freshness-watermark.key')))
    // A restart keeps the watermark file but loses the in-memory floors: the grant authority's
    // authorization revision and epoch, and the dispatch authority's accepted revision. Adopt the
    // persisted values in both before the first decision, else the first publish after a restart is
    // refused ("a watermark revision must move forward"), the tuple stays zero and every dispatch fails
    // as `ticket_malformed`; a regressed epoch would also stop fencing pre-restart tickets (#300). An
    // absent file is a first start and stays at 0; a damaged one is reported and leaves the floors at 0,
    // so the freshness probe refuses it as `authorization_stale` instead of a fresh watermark being
    // written over the damage.
    // No sandbox, no worker plane: a disabled instance neither reads the credential directory nor seeds
    // floors it can never use.
    const persisted = this.enabled ? this.watermark.read() : undefined
    if (persisted?.ok) this.grants.adoptRevision(persisted.revision, persisted.revocationEpoch)
    // Deferred: the constructor runs before the logger exists, so reporting here would be swallowed.
    else if (persisted !== undefined && persisted.message !== ABSENT)
      this.startupWarnings.push(`freshness watermark is unreadable at startup: ${persisted.message}`)
    // The dispatch authority reads the authorization revision from the grant authority and the watermark
    // under the same barrier every revocation passes, so a revocation and a start are serialized.
    this.dispatch = new DispatchAuthority({
      current: () => this.grants.authorization(),
      freshness: options.freshness ?? this.watermark,
      record: entry => { void this.audit.append({
        at: new Date(this.options.now?.() ?? Date.now()).toISOString(), op: 'dispatch', result: entry.event === 'refused' ? 'deny' : 'allow',
        detail: entry.event,
        dispatchTicketId: entry.ticket.ticketId, operationDigest: entry.ticket.operationDigest,
        grantId: entry.ticket.grantId, grantGeneration: entry.ticket.grantGeneration,
        authorizationRevision: entry.ticket.revision,
        ...entry.ticket.linearizedAt !== undefined ? { linearizedAt: new Date(entry.ticket.linearizedAt).toISOString() } : {},
        ...entry.ticket.fencedBy !== undefined ? { fencedBy: entry.ticket.fencedBy } : {},
        ...entry.code !== undefined ? { code: entry.code } : {},
      }) },
      ...options.now ? { now: options.now } : {},
    })
    if (persisted?.ok) this.dispatch.adoptAcceptedRevision(persisted.revision)
    this.grants.dispatch = this.dispatch
    this.capacity = new SandboxCapacity(SandboxCapacity.hostProbes(this.layout.brokerFs, () => this.mirrorFuture()))
  }

  /** Whether the Worker sandbox is enabled by configuration. */
  get enabled(): boolean { return this.options.machine.sandbox.enabled }

  /**
   * How the Executor prepares each workspace: the sandbox path whenever the sandbox is enabled, so the two
   * never disagree about who owns the checkout (#304).
   */
  get workspaceMode(): WorkspaceMode { return this.enabled ? 'sandbox' : 'host' }
  /** Why the sandbox is in degraded mode (no new Git operations or sandboxes), if it is. */
  get degradedReason(): string | undefined { return this.capacity.blockedReason }
  /** The configured plugin configuration (for diagnostics and tests). */
  get sandboxConfig(): SandboxConfig { return this.options.machine.sandbox }

  /**
   * Whether a launch can provision a sandbox for a Ticket's next Assignment (#303). A resume reuses the Ticket's Session, so the
   * Assignment's commands run in a fresh container or not at all: the sandbox must be enabled, started and not degraded, else the
   * launch would fail and leave the Worker a Session whose first command fails as unavailable.
   */
  launchCheck(): LaunchCheck {
    if (!this.enabled) return { ok: true, reason: 'The Worker sandbox is disabled: Workers run on the host' }
    if (this.capacity.blockedReason) return { ok: false, reason: `The Worker sandbox is degraded: ${this.capacity.blockedReason}` }
    if (!this.started || !this.gate) return { ok: false, reason: 'The Worker sandbox has not started, so it cannot provision a sandbox for this Assignment' }
    return { ok: true, reason: 'The Worker sandbox can provision a sandbox for this Assignment' }
  }

  private report(message: string): void {
    try { this.options.report ? this.options.report(message) : this.defaultReport(message) } catch { /* never mask */ }
  }

  private mirrorFuture(): number {
    let total = 0
    for (const active of this.active.values()) {
      const bytes = existsSync(active.layout.mirror) ? directoryBytes(active.layout.mirror) : 0
      total += Math.max(0, CAPACITY.mirrorCapBytes - bytes)
    }
    return total
  }

  /** Verifies that BROKER_FS is a separate, owned, correctly sized, writable filesystem. */
  verifyBrokerFs(config: SandboxConfig): void {
    if (this.options.verifyBrokerFs) { this.options.verifyBrokerFs(config); return }
    const stats = lstatSync(config.brokerFs)
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error(`BROKER_FS ${config.brokerFs} is not a plain directory`)
    if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) throw new Error(`BROKER_FS ${config.brokerFs} is not owned by the service user`)
    if ((stats.mode & 0o777) !== 0o700) throw new Error(`BROKER_FS ${config.brokerFs} has mode ${(stats.mode & 0o777).toString(8)}, expected 700`)
    const parent = dirname(config.brokerFs)
    if (existsSync(parent) && statSync(parent).dev === stats.dev) throw new Error(`BROKER_FS ${config.brokerFs} is not a separate filesystem mount`)
    const fs = statfsSync(config.brokerFs)
    const total = fs.blocks * fs.bsize
    if (Math.abs(total - config.brokerFsBytes) > 4096)
      throw new Error(`BROKER_FS at ${config.brokerFs} has ${total} bytes, expected ${config.brokerFsBytes} (+/- one block)`)
    const probe = join(config.brokerFs, `.probe-${process.pid}-${randomToken(4)}`)
    writeFileSync(probe, 'ok', { mode: 0o600 })
    try {
      if (readFileSync(probe, 'utf8') !== 'ok') throw new Error(`BROKER_FS ${config.brokerFs} failed its write/read probe`)
    } finally {
      unlinkSync(probe)
    }
  }

  private reconcilerSpec(): SandboxSpec {
    const config = this.options.machine.sandbox
    return {
      image: config.image, assignmentDirectory: this.options.machine.stateDir, bootstrapPath: config.bootstrapPath,
      bootstrapDigest: config.bootstrapDigest, releaseDirectory: config.releaseDirectory, releaseTimeoutSeconds: config.releaseTimeoutSeconds,
    }
  }

  /** Latest Assignment ordinal of a Ticket, used by the sandbox generation fence. */
  currentGeneration(ticketId: string): number | undefined {
    const ticket = this.options.store.tickets.get(ticketId)
    const latest = ticket?.assignments.at(-1)
    return ticket && latest ? sandboxGeneration(ticket, latest.id).generation : undefined
  }

  /** Starts reconciliation and the host broker prerequisites when the sandbox is enabled. */
  async start(): Promise<void> {
    for (const warning of this.startupWarnings.splice(0)) this.report(warning)
    if (!this.enabled || this.started) return
    const config = this.options.machine.sandbox
    this.verifyBrokerFs(config)
    provisionWatermarkKey(join(this.options.machine.stateDir, 'credentials', 'freshness-watermark.key'))
    for (const [what, path] of [['helper', config.helperPath], ['gate', config.gatePath], ['git', config.gitPath],
      ['docker', config.dockerBinary], ['bootstrap', config.bootstrapPath]] as const) {
      if (!existsSync(path)) throw new Error(`U16-C sandbox is enabled but the ${what} path does not exist: ${path}`)
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    const runtimeDirectory = `/run/user/${uid}`
    const systemdAvailable = this.options.systemdAvailable ?? (() => systemdUserScopeAvailable(runtimeDirectory))
    if (!systemdAvailable())
      throw new Error(`U16-C sandbox is enabled but the systemd user bus is not available at ${runtimeDirectory}/bus`)
    // Short runtime socket root: the AF_UNIX path limit (108 bytes) is smaller than the BROKER_FS path plus an
    // Assignment id, so socket files live under /run/user/<uid>/dsh-broker/<assignmentId>/... by default.
    if (existsSync(this.layout.socketRoot)) {
      const rootStats = lstatSync(this.layout.socketRoot)
      if (!rootStats.isDirectory() || rootStats.isSymbolicLink() || rootStats.uid !== uid)
        throw new Error(`The broker socket root ${this.layout.socketRoot} is not a directory owned by the service user`)
      if ((rootStats.mode & 0o777) !== 0o700)
        throw new Error(`The broker socket root ${this.layout.socketRoot} has mode ${(rootStats.mode & 0o777).toString(8)}, expected 700`)
    } else {
      mkdirSync(this.layout.socketRoot, { recursive: true, mode: 0o700 })
    }
    // Stale gate control sockets from a previous run are removed before new scopes start.
    try { rmSync(join(this.layout.socketRoot, 'gate'), { recursive: true, force: true }) } catch { /* best effort */ }
    this.gate = new ScopeRunner({
      systemdRunPath: '/usr/bin/systemd-run', systemctlPath: '/usr/bin/systemctl', gatePath: config.gatePath,
      controlDirectory: join(this.layout.socketRoot, 'gate'), runtimeDirectory,
    })
    const state = readProcessState(process.pid, path => readFileSync(path, 'utf8'))
    this.brokerStarttime = state !== 'gone' && state !== 'unreadable' ? state.starttime : '0'
    // 1. Recover broker operations left by a previous broker process.
    const sweep = await sweepOperations({
      records: this.records, brokerFs: this.layout.brokerFs, quarantineRoot: this.layout.quarantine,
      instanceId: this.instanceId, brokerPid: process.pid, brokerStarttime: this.brokerStarttime,
      confirmTermination: record => this.confirmRecordTermination(record),
      killUnit: unit => this.gate!.killScope(unit),
      report: message => this.report(message),
    })
    // 2. Reconcile sandbox containers and remove broker data of retired sandboxes.
    const before = this.ledger.list()
    const reconciler = new DockerSandbox({
      ledger: this.ledger, runner: this.runner, dockerBinary: config.dockerBinary, dockerHost: config.dockerHost,
      spec: this.reconcilerSpec(), generationOf: ticketId => this.currentGeneration(ticketId),
    })
    await reconciler.reconcile()
    const remaining = new Set(this.ledger.list().map(record => record.id))
    for (const record of before) {
      if (!remaining.has(record.id)) this.removeBrokerRoot(record.generation.assignmentId)
    }
    // Remove runtime socket directories of Assignments that no longer exist (the data root was removed above).
    // Assignments that still have an operation record (for example a quarantined operation) keep their runtime dir.
    const liveAssignments = new Set([
      ...this.ledger.list().map(record => record.generation.assignmentId),
      ...this.records.scan().records.map(record => record.assignmentId),
    ])
    try {
      for (const entry of readdirSync(this.layout.socketRoot)) {
        if (entry === 'gate' || liveAssignments.has(entry)) continue
        rmSync(join(this.layout.socketRoot, entry), { recursive: true, force: true })
      }
    } catch (error) { this.report(`could not clean stale broker socket directories: ${String(error)}`) }
    // Anything left ambiguous or quarantined blocks new Git operations and sandbox starts (degraded mode).
    const leftoverRecords = this.ledger.list()
    if (sweep.kept.length + sweep.quarantined.length > 0 || leftoverRecords.some(record => record.state === 'quarantined'))
      this.capacity.block('previous broker operation or sandbox state requires operator resolution')
    this.started = true
  }

  private async confirmRecordTermination(record: { unit?: string; gatePid?: number; gateStarttime?: string; cgroupPath?: string }): Promise<TerminationVerdict> {
    // No unit was ever started: no Git child could have run for this operation.
    if (!record.unit) return { state: 'terminated' }
    // Unit state alone never proves that a scope is empty. Without the leader identity and cgroup path
    // persisted at gate-ready time (a crash in that window), fail closed: quarantine, keep data and
    // reservations blocked.
    if (record.gatePid === undefined || record.gateStarttime === undefined || record.cgroupPath === undefined)
      return { state: 'ambiguous', detail: `operation record for unit ${record.unit} has no gate pid, starttime or cgroup path; quarantine` }
    if (!this.gate) return { state: 'ambiguous', detail: 'the gate runner is not initialized' }
    return this.gate.confirmTermination({ unit: record.unit, leaderPid: record.gatePid, leaderStarttime: record.gateStarttime, cgroupPath: record.cgroupPath })
  }

  private removeBrokerRoot(assignmentId: string): void {
    // Never delete broker data that a live or quarantined operation record still refers to.
    const pending = this.records.scan().records.filter(record => record.assignmentId === assignmentId)
    if (pending.length > 0) {
      this.report(`keeping broker data of ${assignmentId}: ${pending.length} operation record(s) still need it`)
      return
    }
    const id = safeSegment(assignmentId)
    for (const root of [this.layout.brokerFs, this.layout.socketRoot]) {
      try {
        rmSync(join(root, id), { recursive: true, force: true })
      } catch (error) { this.report(`could not remove the broker directory of ${assignmentId} under ${root}: ${String(error)}`) }
    }
  }

  /** Starts (or reuses) the sandbox of an Assignment. */
  async ensure(generation: SandboxGeneration): Promise<void> {
    if (!this.enabled) return
    if (!this.started || !this.gate) throw new Error('The Worker sandbox is not initialized')
    if (this.capacity.blockedReason) throw new Error(`The Worker sandbox is degraded: ${this.capacity.blockedReason}`)
    if (this.active.has(generation.assignmentId)) return
    const previous = this.byTicket.get(generation.ticketId)
    if (previous !== undefined && previous !== generation.assignmentId) {
      await this.stopForAssignment(previous, 'a newer Assignment replaced this one')
    }
    const ticket = this.options.store.tickets.get(generation.ticketId)
    const assignment = ticket?.assignments.find(item => item.id === generation.assignmentId)
    if (!ticket || !assignment || !ticket.execution) throw new Error(`No Ticket Assignment to sandbox: ${generation.ticketId}`)
    const directory = ticket.execution.directory
    if (!directory || !existsSync(directory)) throw new Error(`The Ticket directory does not exist: ${directory}`)
    // Fail closed at provisioning (#304): a workspace whose .git resolves outside the Assignment directory the
    // container mounts can never run Git inside it, so it is refused here rather than at the Worker's first command.
    verifySandboxWorkspace(directory)
    const config = this.options.machine.sandbox
    const layout = this.layout.forAssignment(generation.assignmentId)
    for (const path of [layout.root, layout.gitDirectory, layout.work, layout.control, layout.tmp, layout.mirror, join(layout.control, 'cli-cwd')]) {
      if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 })
    }
    const secret = randomBytes(32)
    const environment = allowlistedWorkerEnvironment(this.options.environment(ticket))
    // The Ticket/Assignment grant of this container (K-11.1): derived from the same facts that bound the
    // Assignment's Git pipeline, its gh repository pin and its lark connector. The sandbox workspace preparation
    // already issued it to refresh the Assignment mirror before this container existed; issuing it once keeps
    // that fetch and every later request under the grant the capability names.
    // Issued here when the preparation already issued it, and `grantRecord` advances the authorization revision and
    // publishes the watermark before the container's first request can be decided (ADR §6.2.2).
    const grant = this.grantRecord(generation, environment)
    const broker = new SandboxBroker({
      layout, instanceId: this.instanceId, secret, helperPath: config.helperPath,
      host: {
        assignment: id => this.servicesFor(id),
        audit: this.audit,
        grants: this.grants,
        replay: this.replay,
        dispatch: () => this.dispatch,
        report: message => this.report(message),
        // Read once, so the broker and the helper it starts agree on whether a refused peer is explained.
        peerDiagnostic: process.env[PEER_DIAGNOSTIC_VARIABLE] === '1',
      },
    })
    try {
      await broker.start()
    } catch (error) {
      await broker.stop().catch(() => undefined)
      this.removeBrokerRoot(generation.assignmentId)
      throw error
    }
    const sandboxOptions = {
      ledger: this.ledger, runner: this.runner, dockerBinary: config.dockerBinary, dockerHost: config.dockerHost,
      spec: {
        image: config.image, assignmentDirectory: directory, bootstrapPath: config.bootstrapPath, bootstrapDigest: config.bootstrapDigest,
        releaseDirectory: config.releaseDirectory, releaseTimeoutSeconds: config.releaseTimeoutSeconds,
        // Explicit container-root: under rootless Docker this is root only inside the user namespace
        // and maps to the host service user that owns the Assignment directory (verified by attestation).
        containerUser: '0:0',
        broker: { socketDirectory: layout.socketDirectory, gitDirectory: layout.gitDirectory },
      },
      generationOf: (ticketId: string) => this.currentGeneration(ticketId),
      capability: {
        token: (containerId: string) => {
          // Both files are written into the container's tmpfs; the capability names its grant and the
          // binding names the same one, so the broker can compare them with its own record.
          const capability = broker.issueCapability({ ticketId: generation.ticketId, assignmentId: generation.assignmentId,
            generation: generation.generation, containerId, grant: { grantId: grant.grantId, grantGeneration: grant.grantGeneration },
            expiresAt: grant.expiresAt })
          // The host records which grant this one capability was issued for; it is the only grant the
          // container's long-lived credential may act under, and the binding is forgotten with the Assignment.
          const claims = readCapability(capability, secret, Date.now())
          this.grants.bindCapability(claims.nonce, grant)
          return `${capability}\n${bindingLine(grant, environment)}`
        },
        path: CAPABILITY_PATH,
      },
    }
    const sandbox = this.options.createSandbox
      ? this.options.createSandbox(sandboxOptions)
      : new DockerSandbox(sandboxOptions)
    try {
      const record = await sandbox.start(generation)
      if (!record.containerId) throw new Error('The sandbox record has no container id')
      this.active.set(generation.assignmentId, {
        generation, layout, broker, docker: sandbox, containerId: record.containerId,
        credential: () => sandboxOptions.capability.token(record.containerId!),
        directory, ticketId: generation.ticketId, environment,
      })
      this.byTicket.set(generation.ticketId, generation.assignmentId)
    } catch (error) {
      await broker.stop().catch(() => undefined)
      this.removeBrokerRoot(generation.assignmentId)
      throw error
    }
  }

  /**
   * The broker connection of one Ticket's running Assignment (#153), or `undefined` when it has none. The caller acts
   * through the Assignment's own socket with the credential its container holds, so the request is decided, bound and
   * audited by the broker exactly as the Worker's own would be.
   */
  brokerConnection(ticketId: string): WorkerBrokerConnection | undefined {
    const assignmentId = this.byTicket.get(ticketId)
    const active = assignmentId ? this.active.get(assignmentId) : undefined
    return active ? { assignmentId: active.generation.assignmentId, socketPath: active.layout.socketPath,
      capabilityPath: this.options.capabilityPath ?? CAPABILITY_PATH } : undefined
  }

  /** Stops the sandbox of one Assignment and removes its broker data when no operation record still needs it. */
  async stop(generation: SandboxGeneration, reason: string): Promise<void> {
    await this.stopForAssignment(generation.assignmentId, reason)
  }

  /** Stops every running sandbox (host shutdown). */
  async stopAll(): Promise<void> {
    for (const assignmentId of [...this.active.keys()]) await this.stopForAssignment(assignmentId, 'dsh-superagent stopped')
  }

  /**
   * Revokes a grant through the revocation barrier (ADR §6.2.2, K-11.4): under the same barrier every
   * start passes, the grant record is revoked, every outstanding dispatch ticket of it is revoked (or
   * fenced, when it already started), and the new revision is published. An operation whose start got
   * through first is observed as started; every later start is refused.
   */
  revoke(grantId: string, reason: string): { revision: number; revoked: string[]; fenced: string[] } | undefined {
    const grant = this.grants.grant(grantId)
    if (!grant) return undefined
    const at = Date.now()
    const revision = this.grants.authorization().revision + 1
    const tuple = this.tupleOf(grant, this.grants.authorization().s.revocationEpoch + 1)
    // Publishing the new watermark is part of the revocation's transaction inside the barrier: if it fails,
    // the revocation is refused rather than applied under a revision the dispatch authority cannot verify.
    return this.dispatch.revoke({ grantId, reason, next: { revision, s: tuple },
      publish: () => {
        this.watermark.publish({ revision, revocationEpoch: tuple.revocationEpoch }, at)
        this.grants.advance(tuple)
        this.grants.revoke(grantId, at, reason)
      } })
  }

  /** The authorization state of a grant after an event that matters (ADR §6.2.2). */
  private tupleOf(grant: GrantRecord, revocationEpoch: number) {
    return {
      ticketId: grant.ticketId, ticketGeneration: grant.ticketGeneration, assignmentGeneration: grant.assignmentGeneration,
      grantId: grant.grantId, grantGeneration: grant.grantGeneration,
      mandateGeneration: 0, policyVersion: grant.basis?.policyVersion ?? '', revocationEpoch,
    }
  }

  /**
   * Advances the authorization revision for an event that matters and publishes the watermark for it. The
   * watermark is written first: if that fails the revision never moves and nothing pretends otherwise, so
   * every later decision refuses with `authorization_stale` until the file is written again.
   */
  private advanceAuthorization(grant: GrantRecord): void {
    const revision = this.grants.authorization().revision + 1
    const previous = this.grants.authorization().s
    // A newer Assignment of the same Ticket supersedes the previous grant. Advance the shared revocation epoch so
    // an in-flight ticket of the replaced generation can never start under the new tuple; a different Ticket does not.
    const supersedes = previous.ticketId !== undefined && previous.ticketId !== '' && previous.ticketId === grant.ticketId
      && previous.grantId !== grant.grantId
    const tuple = this.tupleOf(grant, previous.revocationEpoch + (supersedes ? 1 : 0))
    try {
      this.watermark.publish({ revision, revocationEpoch: tuple.revocationEpoch }, Date.now())
      this.grants.advance(tuple)
    } catch (error) {
      // The revision stays where it was, so nothing pretends the assignment advanced: every later decision
      // refuses with authorization_stale until the watermark can be written again.
      this.report(`could not publish the authorization watermark at ${revision}: ${String(error)}`)
    }
  }

  private async stopForAssignment(assignmentId: string, reason: string): Promise<void> {
    const active = this.active.get(assignmentId)
    if (!active) return
    this.active.delete(assignmentId)
    if (this.byTicket.get(active.ticketId) === assignmentId) this.byTicket.delete(active.ticketId)
    const record = this.ledger.get(sandboxId(active.generation))
    try {
      if (record) await active.docker.stop(record, reason)
    } catch (error) { this.report(`sandbox ${assignmentId} stop failed: ${String(error)}`) }
    try {
      await active.broker.stop()
    } catch (error) { this.report(`broker ${assignmentId} stop failed: ${String(error)}`) }
    const pending = this.records.scan().records.filter(item => item.assignmentId === assignmentId)
    if (pending.length > 0) {
      this.report(`keeping broker data of ${assignmentId}: ${pending.length} operation record(s) still need it`)
      return
    }
    // The Assignment is retired with its container: its grant and the capability issued for it cannot be
    // used again, so the nonces recorded for its generations and the capability binding are dropped too.
    this.replay.forgetAssignment(assignmentId)
    this.grants.forgetAssignmentCapabilities(assignmentId)
    this.liveGrants.delete(assignmentId)
    this.removeBrokerRoot(assignmentId)
  }

  /** Builds the broker-side services (Git pipeline and CLI mediators) of one active Assignment. */
  private servicesFor(assignmentId: string): AssignmentServices | undefined {
    const active = this.active.get(assignmentId)
    if (!active || !this.gate) return undefined
    if (active.services) return active.services
    const ticket = this.options.store.tickets.get(active.ticketId)
    if (!ticket?.execution) return undefined
    let deployment: Deployment
    try { deployment = this.options.deployment() } catch { return undefined }
    const config = this.options.machine.sandbox
    const repository = active.environment.DSH_SUPERAGENT_GITHUB_REPOSITORY || deployment.repository
    if (!repository) return undefined
    // The container acts under the grant the preparation issued and its capability names.
    const grant = this.grantRecord(active.generation, active.environment)
    const git = this.gitPipeline(active.layout, ticket, active.generation, active.environment)!
    const hostCredentials: HostCredentials = this.hostCredentials()
    const cwd = join(active.layout.control, 'cli-cwd')
    if (!existsSync(cwd)) mkdirSync(cwd, { recursive: true, mode: 0o700 })
    const clis = new SandboxClis({
      repository, ghCli: deployment.github.cli, ...deployment.feishu ? { larkCli: deployment.feishu.cli } : {},
      hostHome: hostCredentials.hostHome, ...hostCredentials.ghConfigDir ? { ghConfigDir: hostCredentials.ghConfigDir } : {}, cwd,
    })
    const services: AssignmentServices = {
      assignmentId, ticketId: ticket.id, generation: active.generation.generation,
      ticketGeneration: active.generation.generation, containerId: active.containerId,
      accountId: principalAccountOf(active.environment, deployment),
      git,
      runGh: (argv, stdin, scope) => clis.runGh(argv, stdin, scope),
      runLark: (argv, stdin) => clis.runLark(argv, stdin),
      // #153: the review-thread resolve reads and mutates through the deployment's own host CLI under the broker's
      // sanitized environment, on the grant's repository and the Ticket's head, and never through the Worker's argv.
      ...reviewThreadTargetOf(clis, ticket, config.branchPrefix),
    }
    active.services = services
    return services
  }

  /**
   * The Ticket/Assignment grant of one generation (K-11.1), derived from the same facts that bound the
   * Assignment's Git pipeline, its gh repository pin and its lark connector, and issued before anything that
   * needs it. A generation is issued once: the preparation's mirror refresh and the container's capability must
   * act under the very same grant, and a second record would give the capability a grant id no store entry
   * matches. A retired grant is issued afresh when the Assignment runs again.
   */
  private grantRecord(generation: SandboxGeneration, environment: Record<string, string>): GrantRecord {
    const ticket = this.options.store.tickets.get(generation.ticketId)
    if (!ticket?.execution) throw new Error(`No Ticket Assignment to issue a grant for: ${generation.ticketId}`)
    const existing = this.liveGrants.get(generation.assignmentId)
    const held = existing && this.grants.grant(existing)
    if (held && held.grantGeneration === generation.generation && held.expiresAt > Date.now()) return held
    const config = this.options.machine.sandbox
    const grant = grantRecordFor(this.grantPolicyOf(ticket, generation, environment, config.branchPrefix, deploymentRepositoryOf(this.options, ticket)),
      Date.now(), { instanceId: this.instanceId, capabilityExpiresAt: Date.now() + (config.capabilityTtlSeconds ?? DEFAULT_CAPABILITY_TTL_SECONDS) * 1000 })
    this.grants.issue(grant)
    this.liveGrants.set(generation.assignmentId, grant.grantId)
    // A new Assignment generation is an event that matters (ADR §6.2.2): advance the authorization
    // revision and publish the watermark before the container's first request can be decided.
    this.advanceAuthorization(grant)
    return grant
  }

  /** Where the deployment's host CLI credentials live, for host Git and `gh` children. */
  private hostCredentials(): HostCredentials {
    return deploymentHostCredentials({ ...this.options.hostHome ? { hostHome: this.options.hostHome } : {} })
  }

  /**
   * The host-side Git pipeline of one Assignment, which both the container's broker requests and the workspace
   * preparation's mirror refresh use. `undefined` when the Ticket has no repository to mirror.
   */
  private gitPipeline(layout: AssignmentLayout, ticket: Ticket, generation: SandboxGeneration,
    environment: Record<string, string>): SandboxGit | undefined {
    if (!this.gate) return undefined
    let deployment: Deployment
    try { deployment = this.options.deployment() } catch { return undefined }
    const config = this.options.machine.sandbox
    const repository = environment.DSH_SUPERAGENT_GITHUB_REPOSITORY || deployment.repository
    if (!repository) return undefined
    const headBranch = ticket.execution?.name ? `${config.branchPrefix}${ticket.execution.name}` : undefined
    const gitGrant: SandboxGitGrant = {
      ticketId: ticket.id, generation: generation.generation, repository, baseBranch: config.baseBranch,
      ...headBranch ? { headBranch } : {},
      ...environment.DSH_SUPERAGENT_GITHUB_PR_HEAD ? { pullRef: environment.DSH_SUPERAGENT_GITHUB_PR_HEAD } : {},
    }
    return new SandboxGit({
      layout, brokerFs: this.layout.brokerFs, grant: gitGrant, gitPath: config.gitPath, gate: this.gate,
      capacity: this.capacity, records: this.records, instanceId: this.instanceId, brokerPid: process.pid,
      brokerStarttime: this.brokerStarttime, githubCli: deployment.github.cli,
      // The host Git child's HOME is a temp dir: the credential helper must be told where the CLI's config lives.
      host: this.hostCredentials(),
      // With systemd user scopes configured, the credential probe runs in a scope of its own so the OS reaps it.
      ...this.gate ? { scopeRoot: config.socketRoot } : {},
      report: message => this.report(message),
    })
  }

  /** The Ticket/Assignment grant policy of a container, derived from the same facts its broker services use. */
  private grantPolicyOf(ticket: Ticket, generation: SandboxGeneration, environment: Record<string, string>,
    branchPrefix: string, repository: string): AssignmentGrantPolicy {
    const headBranch = ticket.execution?.name ? `${branchPrefix}${ticket.execution.name}` : undefined
    const grant: SandboxGitGrant = { ticketId: ticket.id, generation: generation.generation, repository, baseBranch: this.options.machine.sandbox.baseBranch,
      ...headBranch ? { headBranch } : {} }
    return {
      ticketId: ticket.id, ticketGeneration: generation.generation,
      assignmentId: generation.assignmentId, assignmentGeneration: generation.generation,
      repository,
      fetchRefs: fetchRefsOf(grant),
      pushRefs: pushRefsOf(grant),
      // gh may address the deployment repository and write only the head its own Git grant pushes.
      ghRefHeads: pushRefsOf(grant),
      connectorDestinations: this.options.deployment().feishu ? ['im', 'api'] : [],
      principal: { kind: 'worker', instanceId: this.instanceId, accountId: principalAccountOf(environment, this.options.deployment()) },
      ttlSeconds: (this.options.machine.sandbox.capabilityTtlSeconds ?? DEFAULT_CAPABILITY_TTL_SECONDS),
      // The Policy generation the grant derives from, so an audit row can reconstruct why it existed.
      basis: { policyVersion: ticket.mandate.policyVersion },
    }
  }

  /**
   * The host-side command runner for the sandbox workspace preparation (#304). It is not the Worker's `prepare`
   * command: it builds the self-contained checkout the container uses, from the Assignment mirror
   * (`refreshMirror`), so a sandbox-enabled deployment prepares a workspace this way and never falls back to the
   * host-mode worktree.
   */
  workspaceRunner(environment: Record<string, string>): (argv: string[], cwd: string) => Promise<string> {
    return async (argv, cwd) => {
      // The variables are the ticket's declared execution environment, not this process's: the parent environment is
      // never inherited, so an operator's GIT_* overrides cannot reach the preparation's Git.
      // The runner spawns from its own working directory, so the preparation's directory is entered by the shell command.
      const result = await this.runner.run(['/bin/sh', '-c', `cd ${shellQuote(cwd)} || exit 1\nexec "$@"`, 'sh', ...argv],
        { timeoutMs: WORKSPACE_COMMAND_TIMEOUT_MS, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: homedir(), ...environment } })
      if (result.code === 0) return result.stdout
      const detail = result.stderr.trim().split('\n').map(line => line.trim()).find(line => line.length > 0)
      throw new Error(detail || `${argv.join(' ')} exited with ${result.code}`)
    }
  }

  /**
   * Refreshes the Assignment's broker-managed mirror through the Git pipeline the container's `git fetch` uses,
   * before the container exists. The mirror directory the container mounts is created with it, because only a
   * fetch creates it and the mount must exist when the container starts.
   */
  async refreshMirror(generation: SandboxGeneration, refs: readonly string[]): Promise<void> {
    if (!this.enabled) throw new Error('The Worker sandbox is disabled, so the Assignment mirror cannot be refreshed')
    if (!this.started || !this.gate) throw new Error('The Worker sandbox is not initialized')
    if (this.capacity.blockedReason) throw new Error(`The Worker sandbox is degraded: ${this.capacity.blockedReason}`)
    const ticket = this.options.store.tickets.get(generation.ticketId)
    const assignment = ticket?.assignments.find(item => item.id === generation.assignmentId)
    if (!ticket || !assignment || !ticket.execution) throw new Error(`No Ticket Assignment to prepare a mirror for: ${generation.ticketId}`)
    const layout = this.layout.forAssignment(generation.assignmentId)
    if (!existsSync(layout.root)) mkdirSync(layout.root, { recursive: true, mode: 0o700 })
    // The grant is issued here (not only by `ensure`) because the fetch below is decided against it; `ensure`
    // adopts this record instead of issuing a second one for the same generation.
    const environment = allowlistedWorkerEnvironment(this.options.environment(ticket))
    const grant = this.grantRecord(generation, environment)
    const git = this.gitPipeline(layout, ticket, generation, environment)
    if (!git) throw new Error(`No deployment repository to refresh the Assignment mirror of ${generation.assignmentId} from`)
    // `mount` creates the directory the container mounts at /run/dsh-git, which only a fetch creates.
    await git.fetch([...refs], { mount: true })
  }

  /**
   * Runs one shell script inside the Assignment's started container, in `workdir`, with the Worker's allowlisted
   * environment (`containerExecArgv`), and returns its result uninterpreted.
   */
  async runInContainer(generation: SandboxGeneration, script: string, workdir: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const active = this.active.get(generation.assignmentId)
    if (!active) throw new Error(`The sandbox of ${generation.ticketId} is not running`)
    const config = this.options.machine.sandbox
    const target: Extract<ShellTarget, { mode: 'container' }> = { mode: 'container', containerId: active.containerId,
      assignmentId: generation.assignmentId, ticketId: generation.ticketId, generation: generation.generation,
      environment: active.environment, docker: { binary: config.dockerBinary, host: config.dockerHost }, hostCwd: active.layout.control }
    return this.runner.run(containerExecArgv(target, workdir, script, false), { timeoutMs: WORKSPACE_COMMAND_TIMEOUT_MS })
  }

  /** The mirror and directory paths a Ticket's sandbox workspace is prepared from. */
  workspaceTable(generation: SandboxGeneration): {
    plan: Omit<SandboxWorkspacePlan, 'branch'>
    /** The Ticket branch the checkout is created on, when the Ticket has one. */
    branch?: string
  } {
    const ticket = this.options.store.tickets.get(generation.ticketId)
    if (!ticket?.execution) throw new Error(`No Ticket Execution to prepare a workspace for: ${generation.ticketId}`)
    const config = this.options.machine.sandbox
    const layout = this.layout.forAssignment(generation.assignmentId)
    return {
      plan: { directory: ticket.execution.directory, base: { branch: config.baseBranch },
        mirror: { host: layout.mirror, container: `${MIRROR_DESTINATION}/${MIRROR_NAME}` } },
      ...ticket.execution.name ? { branch: `${config.branchPrefix}${ticket.execution.name}` } : {},
    }
  }

  /** Resolves the execution target of a shell call from the Session id or the working directory. */
  targetFor(input: { workdir: string; sessionId?: string }): ShellTarget {
    if (!this.enabled) return { mode: 'local' }
    let active: ActiveAssignment | undefined
    if (input.sessionId) {
      const ticketId = ticketIdOfSession(input.sessionId)
      const assignmentId = ticketId ? this.byTicket.get(ticketId) : undefined
      active = assignmentId ? this.active.get(assignmentId) : undefined
    }
    if (!active) active = [...this.active.values()].find(item => within(item.directory, input.workdir))
    if (!active) return { mode: 'unavailable', reason: 'No active Worker sandbox for this Session' }
    if (!within(active.directory, input.workdir)) return { mode: 'unavailable', reason: `The working directory ${input.workdir} is outside the Assignment directory` }
    const record = this.ledger.get(sandboxId(active.generation))
    if (!record || record.state !== 'released' || !record.containerId || record.containerId !== active.containerId)
      return { mode: 'unavailable', reason: 'The Assignment sandbox is not released to this container' }
    const config = this.options.machine.sandbox
    return {
      mode: 'container', containerId: active.containerId, assignmentId: active.generation.assignmentId,
      ticketId: active.generation.ticketId, generation: active.generation.generation, environment: active.environment,
      docker: { binary: config.dockerBinary, host: config.dockerHost },
      hostCwd: join(active.layout.control, 'cli-cwd'),
    }
  }
}
