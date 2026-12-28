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
import { CAPABILITY_PATH, BrokerLayout, safeSegment, type AssignmentLayout } from '../sandbox/layout.ts'
import { DEFAULT_CAPABILITY_TTL_SECONDS, SandboxBroker, type AssignmentServices } from '../sandbox/broker.ts'
import { SandboxCapacity, CAPACITY } from '../sandbox/capacity.ts'
import { BrokerAudit, OperationRecords, sweepOperations } from '../sandbox/records.ts'
import { readProcessState, ScopeRunner, systemdUserScopeAvailable, type TerminationVerdict } from '../sandbox/gate.ts'
import { SandboxGit, directoryBytes, fetchRefsOf, pushRefsOf, type SandboxGitGrant } from '../sandbox/git.ts'
import { SandboxClis } from '../sandbox/commands.ts'
import { allowlistedWorkerEnvironment, sandboxGeneration, type ShellTarget, type WorkerSandboxShellHost } from '../sandbox/worker.ts'
import { randomToken, readCapability } from '../sandbox/protocol.ts'
import { GrantAuthorityStore, GrantReplayCache, grantRecordFor, type AssignmentGrantPolicy, type GrantRecord } from '../sandbox/grant.ts'
import { ABSENT, DispatchAuthority, WatermarkFileProbe, type FreshnessProbe } from '../sandbox/dispatch.ts'
import type { SandboxConfig } from '../sandbox/config.ts'
import type { HostCredentials } from '../sandbox/environment.ts'

/** Operations the Executor needs from the Worker sandbox runtime. */
export interface WorkerSandboxOperations {
  ensure(generation: SandboxGeneration): Promise<void>
  stop(generation: SandboxGeneration, reason: string): Promise<void>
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
  /** Test hook: the freshness source the dispatch authority reads under the revocation barrier. */
  freshness?: FreshnessProbe
  /** Test hook: the key that signs the watermark; the credential account owns it in production (D9). */
  watermarkKey?: Buffer
  now?: () => number
}

interface ActiveAssignment {
  generation: SandboxGeneration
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
  /** Why the sandbox is in degraded mode (no new Git operations or sandboxes), if it is. */
  get degradedReason(): string | undefined { return this.capacity.blockedReason }
  /** The configured plugin configuration (for diagnostics and tests). */
  get sandboxConfig(): SandboxConfig { return this.options.machine.sandbox }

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
    const config = this.options.machine.sandbox
    const layout = this.layout.forAssignment(generation.assignmentId)
    for (const path of [layout.root, layout.gitDirectory, layout.work, layout.control, layout.tmp, layout.mirror, join(layout.control, 'cli-cwd')]) {
      if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 })
    }
    const secret = randomBytes(32)
    const environment = allowlistedWorkerEnvironment(this.options.environment(ticket))
    // The Ticket/Assignment grant of this container (K-11.1): derived from the same facts that bound the
    // Assignment's Git pipeline, its gh repository pin and its lark connector. It is issued before the
    // capability that names it and stored by the host grant authority, never in the container.
    const grant = grantRecordFor(this.grantPolicyOf(ticket, generation, environment, config.branchPrefix, deploymentRepositoryOf(this.options, ticket)),
      Date.now(), { instanceId: this.instanceId, capabilityExpiresAt: Date.now() + (config.capabilityTtlSeconds ?? DEFAULT_CAPABILITY_TTL_SECONDS) * 1000 })
    this.grants.issue(grant)
    // A new Assignment generation is an event that matters (ADR §6.2.2): advance the authorization
    // revision and publish the watermark before the container's first request can be decided.
    this.advanceAuthorization(grant)
    const broker = new SandboxBroker({
      layout, instanceId: this.instanceId, secret, helperPath: config.helperPath,
      host: {
        assignment: id => this.servicesFor(id),
        audit: this.audit,
        grants: this.grants,
        replay: this.replay,
        dispatch: () => this.dispatch,
        report: message => this.report(message),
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
        directory, ticketId: generation.ticketId, environment,
      })
      this.byTicket.set(generation.ticketId, generation.assignmentId)
    } catch (error) {
      await broker.stop().catch(() => undefined)
      this.removeBrokerRoot(generation.assignmentId)
      throw error
    }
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
    const headBranch = ticket.execution.name ? `${config.branchPrefix}${ticket.execution.name}` : undefined
    const grant: SandboxGitGrant = {
      ticketId: ticket.id, generation: active.generation.generation, repository, baseBranch: config.baseBranch,
      ...headBranch ? { headBranch } : {},
      ...active.environment.DSH_SUPERAGENT_GITHUB_PR_HEAD ? { pullRef: active.environment.DSH_SUPERAGENT_GITHUB_PR_HEAD } : {},
    }
    const hostCredentials: HostCredentials = { hostHome: this.options.hostHome ?? homedir(),
      ...process.env.GH_CONFIG_DIR ? { ghConfigDir: process.env.GH_CONFIG_DIR } : {} }
    const git = new SandboxGit({
      layout: active.layout, brokerFs: this.layout.brokerFs, grant, gitPath: config.gitPath, gate: this.gate,
      capacity: this.capacity, records: this.records, instanceId: this.instanceId, brokerPid: process.pid,
      brokerStarttime: this.brokerStarttime, githubCli: deployment.github.cli,
      // The host Git child's HOME is a temp dir: the credential helper must be told where the CLI's config lives.
      host: hostCredentials,
      // With systemd user scopes configured, the credential probe runs in a scope of its own so the OS reaps it.
      ...this.gate ? { scopeRoot: config.socketRoot } : {},
      report: message => this.report(message),
    })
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
    }
    active.services = services
    return services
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
