/**
 * Fail-closed S1 diagnostics gate: disabled by default; enablement is a host/deployment property verified at startup
 * and rechecked on every request. S1 owns the M3/G7 handler/registry/reader/mode checks and consumes #35 M1/M2
 * verification evidence; it never implements isolation or credential mechanisms.
 */
import { DIAGNOSTICS_FINDING_CODES, DIAGNOSTICS_QUERY_IDS, DIAGNOSTICS_QUERY_PARAMS, DIAGNOSTICS_QUERY_PATH,
  DIAGNOSTICS_READ_SCOPE, type DiagnosticsExecutionMode, type DiagnosticsQueryId } from './types.ts'
import { ModeUnavailableError, type DiagnosticSqlExecutor } from './executor.ts'
import type { DiagnosticsCredentialVerifier } from './verifier.ts'

/** Runtime modules the closed handler path may depend on; nothing else is allowed. */
export const DIAGNOSTICS_HANDLER_DEPENDENCY_ALLOWLIST: ReadonlySet<string> = new Set([
  'types.ts', 'params.ts', 'budget.ts', 'privacy.ts', 'sql-catalog.ts', 'executor.ts', 'queries.ts', 'service.ts',
  'gate.ts', 'handler.ts', 'verifier.ts',
])

export const DIAGNOSTICS_EXPECTED_ROUTES: readonly string[] = [
  `GET ${DIAGNOSTICS_QUERY_PATH} ${DIAGNOSTICS_READ_SCOPE}`,
  `GET ${DIAGNOSTICS_QUERY_PATH}/<query> ${DIAGNOSTICS_READ_SCOPE}`,
]

export interface DiagnosticsQueryRegistryFact {
  queryIds: readonly string[]
  findingCodes: Readonly<Record<string, readonly string[]>>
  params: Readonly<Record<string, readonly string[]>>
}

export interface DiagnosticsProfileFact {
  name: string
  dshVersion: string
  prototypeCommit: string
  databaseSchemaVersion: number
  artifactDigest: string
}

export interface DiagnosticsIsolationFact {
  m1: 'verified' | 'unmet' | 'unknown'
  m2: 'verified' | 'unmet' | 'unknown'
  verifiedAt?: string
  evidenceRef?: string
}

export interface DiagnosticsCutoverFact {
  verified: boolean
  evidenceRef?: string
}

/** Host-supplied, inspectable facts the gate verifies; any mismatch, unknown or exception disables access. */
export interface DiagnosticsGateFacts {
  queryRegistry(): DiagnosticsQueryRegistryFact
  handlerDependencies(): readonly string[]
  effectiveRoutes(): readonly string[]
  workerToolNames(): readonly string[]
  mainToolNames(): readonly string[]
  profile(): DiagnosticsProfileFact
  readOnlyReaderVerified(): boolean
  isolationEvidence(): DiagnosticsIsolationFact
  cutoverEvidence(): DiagnosticsCutoverFact
}

export type DiagnosticsGateReason =
  | 'disabled' | 'gate-error' | 'verifier-unavailable' | 'mode-unavailable' | 'registry-invalid' | 'dependency-mismatch'
  | 'route-mismatch' | 'diagnostic-tool-present' | 'profile-mismatch' | 'readonly-reader-unverified'
  | 'isolation-unverified' | 'cutover-unverified' | 'instance-missing'

export interface DiagnosticsGateStatus {
  enabled: boolean
  reason?: DiagnosticsGateReason
}

export interface DiagnosticsGateOptions {
  /** Explicit host/deployment enablement; false or absent leaves diagnostics disabled. */
  readonly enabled?: boolean
  readonly instanceId?: string
  readonly executionMode: DiagnosticsExecutionMode
  readonly executor?: DiagnosticSqlExecutor
  readonly verifier?: DiagnosticsCredentialVerifier
  readonly facts?: DiagnosticsGateFacts
  readonly expectedProfile?: DiagnosticsProfileFact
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function sameRouteTable(routes: readonly string[]): boolean {
  if (routes.length !== DIAGNOSTICS_EXPECTED_ROUTES.length) return false
  return DIAGNOSTICS_EXPECTED_ROUTES.every(route => routes.includes(route))
}

function registryValid(registry: DiagnosticsQueryRegistryFact): boolean {
  if (!sameStrings([...registry.queryIds], [...DIAGNOSTICS_QUERY_IDS])) return false
  for (const query of DIAGNOSTICS_QUERY_IDS) {
    const codes = registry.findingCodes[query]
    if (!codes || !sameStrings([...codes], [...DIAGNOSTICS_FINDING_CODES[query]!])) return false
    const params = registry.params[query]
    if (!params || !sameStrings([...params], [...DIAGNOSTICS_QUERY_PARAMS[query]!])) return false
  }
  return Object.keys(registry.findingCodes).length === DIAGNOSTICS_QUERY_IDS.length
    && Object.keys(registry.params).length === DIAGNOSTICS_QUERY_IDS.length
}

const ok: DiagnosticsGateStatus = { enabled: true }
const fail = (reason: DiagnosticsGateReason): DiagnosticsGateStatus => ({ enabled: false, reason })

/** The closed diagnostics gate. `disabled()` is the default and mounts no endpoint, credential or tool. */
export class DiagnosticsGate {
  readonly executionMode: DiagnosticsExecutionMode
  readonly instanceId: string
  private readonly options: DiagnosticsGateOptions
  private verifiedStartup = false
  private startup: DiagnosticsGateStatus = { enabled: false, reason: 'disabled' }

  constructor(options: DiagnosticsGateOptions) {
    this.options = options
    this.executionMode = options.executionMode
    this.instanceId = options.instanceId ?? ''
  }

  /** A gate that can never enable diagnostics. */
  static disabled(): DiagnosticsGate {
    return new DiagnosticsGate({ enabled: false, executionMode: 'instrumented-binding' })
  }

  /** The #35 M2 verifier, if one was supplied. */
  credentialVerifier(): DiagnosticsCredentialVerifier | undefined { return this.options.verifier }

  /** The verified execution backend, if one was supplied. */
  sqlExecutor(): DiagnosticSqlExecutor | undefined { return this.options.executor }

  /** Result of the last startup verification; false until `verifyStartup` succeeds. */
  startupStatus(): DiagnosticsGateStatus { return this.startup }

  /** Startup verification: every implementation/deployment/enablement fact must hold or diagnostics stay disabled. */
  async verifyStartup(): Promise<DiagnosticsGateStatus> {
    try {
      if (this.options.enabled !== true) {
        this.verifiedStartup = false
        this.startup = fail('disabled')
        return this.startup
      }
      const sync = this.verifySync()
      if (!sync.enabled) {
        this.verifiedStartup = false
        this.startup = sync
        return sync
      }
      const executor = this.options.executor
      if (!executor || executor.mode !== this.options.executionMode) {
        this.verifiedStartup = false
        this.startup = fail('mode-unavailable')
        return this.startup
      }
      try { await executor.verify() } catch (error) {
        if (!(error instanceof ModeUnavailableError)) { /* Any verification failure keeps the mode unavailable. */ }
        this.verifiedStartup = false
        this.startup = fail('mode-unavailable')
        return this.startup
      }
      this.verifiedStartup = true
      this.startup = ok
      return this.startup
    } catch {
      this.verifiedStartup = false
      this.startup = fail('gate-error')
      return this.startup
    }
  }

  /** Per-request fail-closed recheck of the gate and its inspectable facts; does not run expensive startup probes. */
  verifyRequest(): DiagnosticsGateStatus {
    try {
      if (!this.verifiedStartup) return this.startup.enabled ? fail('gate-error') : this.startup
      return this.verifySync()
    } catch {
      return fail('gate-error')
    }
  }

  private verifySync(): DiagnosticsGateStatus {
    if (this.options.enabled !== true) return fail('disabled')
    if (typeof this.instanceId !== 'string' || this.instanceId.length === 0) return fail('instance-missing')
    const verifier = this.options.verifier
    if (!verifier || typeof verifier.available !== 'function' || typeof verifier.verify !== 'function') return fail('verifier-unavailable')
    let available = false
    try { available = verifier.available() === true } catch { available = false }
    if (!available) return fail('verifier-unavailable')
    const executor = this.options.executor
    if (!executor || executor.mode !== this.options.executionMode) return fail('mode-unavailable')
    const facts = this.options.facts
    if (!facts) return fail('gate-error')
    let registry: DiagnosticsQueryRegistryFact
    let dependencies: readonly string[]
    let routes: readonly string[]
    let workerTools: readonly string[]
    let mainTools: readonly string[]
    let profile: DiagnosticsProfileFact
    let readerVerified: boolean
    let isolation: DiagnosticsIsolationFact
    let cutover: DiagnosticsCutoverFact
    try {
      registry = facts.queryRegistry()
      dependencies = facts.handlerDependencies()
      routes = facts.effectiveRoutes()
      workerTools = facts.workerToolNames()
      mainTools = facts.mainToolNames()
      profile = facts.profile()
      readerVerified = facts.readOnlyReaderVerified()
      isolation = facts.isolationEvidence()
      cutover = facts.cutoverEvidence()
    } catch {
      return fail('gate-error')
    }
    if (!registry || typeof registry !== 'object' || !registryValid(registry)) return fail('registry-invalid')
    if (!Array.isArray(dependencies) || dependencies.length === 0
      || dependencies.some(dependency => typeof dependency !== 'string' || !DIAGNOSTICS_HANDLER_DEPENDENCY_ALLOWLIST.has(dependency))) {
      return fail('dependency-mismatch')
    }
    if (!Array.isArray(routes) || !sameRouteTable(routes)) return fail('route-mismatch')
    if (!Array.isArray(workerTools) || !Array.isArray(mainTools)
      || [...workerTools, ...mainTools].some(name => typeof name !== 'string' || /diagnostic/i.test(name))) {
      return fail('diagnostic-tool-present')
    }
    const expected = this.options.expectedProfile
    if (!expected || !profile || profile.name !== expected.name || profile.dshVersion !== expected.dshVersion
      || profile.prototypeCommit !== expected.prototypeCommit || profile.databaseSchemaVersion !== expected.databaseSchemaVersion
      || profile.artifactDigest !== expected.artifactDigest) {
      return fail('profile-mismatch')
    }
    if (readerVerified !== true) return fail('readonly-reader-unverified')
    if (!isolation || isolation.m1 !== 'verified' || isolation.m2 !== 'verified'
      || typeof isolation.evidenceRef !== 'string' || isolation.evidenceRef.length === 0
      || typeof isolation.verifiedAt !== 'string' || !Number.isFinite(Date.parse(isolation.verifiedAt))) {
      return fail('isolation-unverified')
    }
    if (!cutover || cutover.verified !== true || typeof cutover.evidenceRef !== 'string' || cutover.evidenceRef.length === 0) {
      return fail('cutover-unverified')
    }
    return ok
  }
}

/** Compile-time guard that every closed query has a query ID used by the registry. */
export type DiagnosticsRegistryQuery = DiagnosticsQueryId
