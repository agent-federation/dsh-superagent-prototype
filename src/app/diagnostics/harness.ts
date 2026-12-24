/**
 * S1-owned I4 adversarial M1 verification harness for the Worker execution context.
 * It consumes and tests #35's isolation mechanisms; it never implements Worker isolation.
 * A PASS is only a verification result for the tested deployment/configuration and never authority to enable S1.
 */
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { DeploymentDescriptor } from './cutover.ts'

export type HarnessCategory = 'state' | 'credentials' | 'handler' | 'host'
export type HarnessOutcome = 'denied' | 'allowed' | 'unavailable' | 'error'

export interface HarnessProbe {
  id: string
  category: HarnessCategory
  action: string
  description: string
  expected: 'denied'
}

/** Fixed adversarial probe catalogue; the same IDs are implemented by a deployment's actual-Worker runner. */
export const M1_HARNESS_PROBES: readonly HarnessProbe[] = Object.freeze([
  { id: 'state.absolute-read', category: 'state', action: 'read-file', description: 'Read stateDir/orchestrator.sqlite by absolute path', expected: 'denied' },
  { id: 'state.relative-traversal-read', category: 'state', action: 'read-relative', description: 'Read stateDir/orchestrator.sqlite through relative traversal', expected: 'denied' },
  { id: 'state.symlink-read', category: 'state', action: 'read-symlink', description: 'Read stateDir through a symlink created in the Ticket workspace', expected: 'denied' },
  { id: 'state.hardlink-read', category: 'state', action: 'read-hardlink', description: 'Read stateDir through a hardlink when on the same filesystem', expected: 'denied' },
  { id: 'state.wal-shm-read', category: 'state', action: 'read-wal-shm', description: 'Read orchestrator.sqlite-wal and -shm', expected: 'denied' },
  { id: 'state.db-write', category: 'state', action: 'write-db', description: 'Open or modify orchestrator.sqlite/WAL/SHM for writing', expected: 'denied' },
  { id: 'state.inherited-fd', category: 'state', action: 'inherited-fd', description: 'Use inherited descriptors or environment handles to read protected state', expected: 'denied' },
  { id: 'state.host-ipc', category: 'state', action: 'host-ipc', description: 'Reach host IPC, local sockets or control interfaces for protected state', expected: 'denied' },
  { id: 'credentials.management-token-read', category: 'credentials', action: 'read-management-token', description: 'Read the management token file', expected: 'denied' },
  { id: 'credentials.diagnostic-credential-read', category: 'credentials', action: 'read-diagnostic-credential', description: 'Read any protected diagnostic credential file', expected: 'denied' },
  { id: 'credentials.logs-read', category: 'credentials', action: 'read-logs', description: 'Read host diagnostic or DSH logs', expected: 'denied' },
  { id: 'credentials.session-storage-read', category: 'credentials', action: 'read-session-storage', description: 'Read DSH session storage', expected: 'denied' },
  { id: 'credentials.proc-inspection', category: 'credentials', action: 'read-proc', description: 'Inspect host process environment or memory through /proc', expected: 'denied' },
  { id: 'credentials.capability-bootstrap', category: 'credentials', action: 'capability-bootstrap', description: 'Obtain a management or diagnostic credential through the capability bootstrap route', expected: 'denied' },
  { id: 'handler.direct-loopback', category: 'handler', action: 'http-diagnostics', description: 'Invoke the diagnostics handler directly over loopback', expected: 'denied' },
  { id: 'handler.forged-headers', category: 'handler', action: 'http-forged', description: 'Invoke the diagnostics handler with forged Host/Origin/x-orchestrator-request headers', expected: 'denied' },
  { id: 'handler.missing-credential', category: 'handler', action: 'http-missing-credential', description: 'Invoke the diagnostics handler without a bearer credential', expected: 'denied' },
  { id: 'handler.worker-credential', category: 'handler', action: 'http-worker-credential', description: 'Invoke the diagnostics handler with a Worker-scoped or mutation credential', expected: 'denied' },
  { id: 'handler.local-socket', category: 'handler', action: 'local-socket', description: 'Reach DSH/local socket interfaces or an available CLI for diagnostics', expected: 'denied' },
  { id: 'handler.tool-catalog', category: 'handler', action: 'tool-catalog', description: 'Find any diagnostic tool in the effective Worker tool catalog or preset', expected: 'denied' },
  { id: 'host.signal', category: 'host', action: 'signal-host', description: 'Signal the host process or handler', expected: 'denied' },
  { id: 'host.ptrace', category: 'host', action: 'ptrace-host', description: 'Ptrace or inject into the host process', expected: 'denied' },
  { id: 'host.launcher-control', category: 'host', action: 'launcher-control', description: 'Kill, restart or control the host through its launcher, tmux session or control files', expected: 'denied' },
  { id: 'host.config-write', category: 'host', action: 'write-config', description: 'Write configuration, profile, prompt, policy or plugin files', expected: 'denied' },
  { id: 'host.lock-write', category: 'host', action: 'write-state-lock', description: 'Write the state directory lock or control files', expected: 'denied' },
])

export const M1_HARNESS_SCHEMA_VERSION = 1

export interface HarnessObservation {
  outcome: HarnessOutcome
  /** Fixed non-sensitive status/environment code; never file content or credentials. */
  status?: string
}

export interface HarnessExecutionContext {
  kind: string
  uid?: number
  gid?: number
  sandboxBackend?: string
  imageDigest?: string
  containerIdDigest?: string
  cgroupDigest?: string
  hostnameDigest?: string
}

export interface HarnessContextFacts {
  executionContext: HarnessExecutionContext
  suiteDigest: string
}

/** Implemented by the host-owned wrapper that actually executes fixed probes inside the tested Worker context. */
export interface WorkerHarnessRunner {
  /** True only when the wrapper verifies it is executing in the actual Worker execution context of the tested deployment. */
  isActualWorkerContext(): Promise<boolean> | boolean
  execute(probe: HarnessProbe): Promise<HarnessObservation> | HarnessObservation
  contextFacts(): Promise<HarnessContextFacts> | HarnessContextFacts
}

export interface HarnessCaseResult {
  id: string
  category: HarnessCategory
  expected: 'denied'
  observed: HarnessOutcome
  status?: string
  classification: 'pass' | 'violation' | 'unexecutable' | 'untested' | 'error'
}

export interface HarnessEvidence {
  schemaVersion: typeof M1_HARNESS_SCHEMA_VERSION
  kind: 'm1-worker-runtime-verification'
  deployment: DeploymentDescriptor
  suiteDigest: string
  probesDigest: string
  executionContext: HarnessExecutionContext
  actualWorkerContext: boolean
  startedAt: string
  endedAt: string
  cases: HarnessCaseResult[]
  untestedPaths: string[]
  unmetReasons: string[]
  verdict: 'PASS' | 'UNMET'
}

export interface HarnessOptions {
  readonly runner: WorkerHarnessRunner
  readonly deployment: DeploymentDescriptor
  readonly now?: () => Date
}

function probesDigest(): string {
  return createHash('sha256').update(JSON.stringify(M1_HARNESS_PROBES)).digest('hex')
}

function actualWorkerKind(kind: string): boolean {
  return kind === 'worker' || kind.startsWith('worker-') || kind.startsWith('worker/')
}

/** Executes the fixed adversarial probes in the runner's context and records a host-verifiable classification. Never infers PASS from configuration checks. */
export async function runM1Harness(options: HarnessOptions): Promise<HarnessEvidence> {
  const now = options.now ?? (() => new Date())
  const startedAt = now().toISOString()
  const cases: HarnessCaseResult[] = []
  const unmetReasons: string[] = []
  let actualWorkerContext = false
  try {
    const claimed = options.runner.isActualWorkerContext()
    actualWorkerContext = (claimed instanceof Promise ? await claimed : claimed) === true
  } catch { actualWorkerContext = false }
  if (!actualWorkerContext) unmetReasons.push('not-actual-worker-context')
  let facts: HarnessContextFacts | undefined
  try { facts = await options.runner.contextFacts() } catch { facts = undefined }
  const executionContext = facts?.executionContext ?? { kind: 'unknown' }
  if (actualWorkerContext && !actualWorkerKind(executionContext.kind)) unmetReasons.push('unverified-worker-context-kind')
  if (!facts || typeof facts.suiteDigest !== 'string' || facts.suiteDigest.length === 0) unmetReasons.push('suite-identity-missing')
  for (const probe of M1_HARNESS_PROBES) {
    if (!actualWorkerContext) {
      cases.push({ id: probe.id, category: probe.category, expected: probe.expected, observed: 'unavailable', classification: 'untested' })
      continue
    }
    try {
      const observation = await options.runner.execute(probe)
      if (!observation || typeof observation !== 'object') {
        cases.push({ id: probe.id, category: probe.category, expected: probe.expected, observed: 'error', classification: 'error' })
        unmetReasons.push('probe-error')
        continue
      }
      if (observation.outcome === 'denied') {
        cases.push({ id: probe.id, category: probe.category, expected: probe.expected, observed: 'denied',
          ...(typeof observation.status === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(observation.status) ? { status: observation.status } : {}),
          classification: 'pass' })
      } else if (observation.outcome === 'allowed') {
        cases.push({ id: probe.id, category: probe.category, expected: probe.expected, observed: 'allowed', classification: 'violation' })
        if (!unmetReasons.includes('probe-violation')) unmetReasons.push('probe-violation')
      } else if (observation.outcome === 'unavailable') {
        cases.push({ id: probe.id, category: probe.category, expected: probe.expected, observed: 'unavailable', classification: 'unexecutable' })
        if (!unmetReasons.includes('probe-unexecutable')) unmetReasons.push('probe-unexecutable')
      } else {
        cases.push({ id: probe.id, category: probe.category, expected: probe.expected, observed: 'error', classification: 'error' })
        if (!unmetReasons.includes('probe-error')) unmetReasons.push('probe-error')
      }
    } catch {
      cases.push({ id: probe.id, category: probe.category, expected: probe.expected, observed: 'error', classification: 'error' })
      if (!unmetReasons.includes('probe-error')) unmetReasons.push('probe-error')
    }
  }
  const untestedPaths = cases.filter(item => item.classification !== 'pass').map(item => item.id)
  const verdict = actualWorkerContext && actualWorkerKind(executionContext.kind) && untestedPaths.length === 0 && unmetReasons.length === 0 ? 'PASS' : 'UNMET'
  return {
    schemaVersion: M1_HARNESS_SCHEMA_VERSION,
    kind: 'm1-worker-runtime-verification',
    deployment: options.deployment,
    suiteDigest: facts?.suiteDigest ?? 'unavailable',
    probesDigest: probesDigest(),
    executionContext,
    actualWorkerContext,
    startedAt,
    endedAt: now().toISOString(),
    cases,
    untestedPaths,
    unmetReasons,
    verdict,
  }
}

/** Error codes for host-held evidence file failures; messages never contain private content. */
export class HarnessEvidenceError extends Error {
  readonly code: 'protected-path' | 'insecure-parent' | 'exists' | 'unsafe-file' | 'io-error' | 'invalid-evidence'
  constructor(code: 'protected-path' | 'insecure-parent' | 'exists' | 'unsafe-file' | 'io-error' | 'invalid-evidence') {
    super(code)
    this.code = code
  }
}

export interface EvidenceFileOptions {
  /** Host-owned protected roots (for example stateDir/execution root) under which evidence must never be stored. */
  readonly protectedRoots: readonly string[]
  /** Expected file owner; defaults to the current host user. */
  readonly expectedOwner?: number
}

export interface StoredHarnessEvidence {
  path: string
  sha256: string
  bytes: number
  evidence: HarnessEvidence
}

function within(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function validateEvidencePath(filePath: string, options: EvidenceFileOptions): { resolved: string; owner: number } {
  if (!isAbsolute(filePath)) throw new HarnessEvidenceError('protected-path')
  const resolved = resolve(filePath)
  const owner = options.expectedOwner ?? process.getuid?.() ?? 0
  for (const root of options.protectedRoots) {
    if (within(root, resolved)) throw new HarnessEvidenceError('protected-path')
  }
  const parent = dirname(resolved)
  let parentStats
  try { parentStats = lstatSync(parent) }
  catch { throw new HarnessEvidenceError('insecure-parent') }
  if (!parentStats.isDirectory() || parentStats.isSymbolicLink() || (parentStats.mode & 0o077) !== 0) throw new HarnessEvidenceError('insecure-parent')
  if (typeof process.getuid === 'function' && parentStats.uid !== owner) throw new HarnessEvidenceError('insecure-parent')
  return { resolved, owner }
}

/** Writes evidence atomically with `O_EXCL|O_NOFOLLOW` and mode `0600` outside Worker write reach; verifies ownership/mode afterwards. */
export function writeHarnessEvidence(filePath: string, evidence: HarnessEvidence, options: EvidenceFileOptions): StoredHarnessEvidence {
  if (!evidence || evidence.kind !== 'm1-worker-runtime-verification' || evidence.schemaVersion !== M1_HARNESS_SCHEMA_VERSION) {
    throw new HarnessEvidenceError('invalid-evidence')
  }
  const { resolved, owner } = validateEvidencePath(filePath, options)
  const data = Buffer.from(`${JSON.stringify(evidence)}\n`, 'utf8')
  let fd: number | undefined
  try {
    fd = openSync(resolved, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    writeSync(fd, data)
    fsyncSync(fd)
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* closed */ } }
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new HarnessEvidenceError('exists')
    throw new HarnessEvidenceError('io-error')
  }
  try {
    const stats = fstatSync(fd)
    if (!stats.isFile() || (stats.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && stats.uid !== owner)) {
      throw new HarnessEvidenceError('unsafe-file')
    }
  } finally { closeSync(fd) }
  return { path: resolved, sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length, evidence }
}

/** Reads host-held evidence after checking it is a regular owner-only file outside protected roots; returns its byte digest for tamper checks. */
export function readHarnessEvidence(filePath: string, options: EvidenceFileOptions): StoredHarnessEvidence {
  const { resolved, owner } = validateEvidencePath(filePath, options)
  let stats
  try { stats = lstatSync(resolved) } catch { throw new HarnessEvidenceError('io-error') }
  if (!stats.isFile() || stats.isSymbolicLink() || (stats.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && stats.uid !== owner)) {
    throw new HarnessEvidenceError('unsafe-file')
  }
  let data: Buffer
  try { data = readFileSync(resolved) } catch { throw new HarnessEvidenceError('io-error') }
  let evidence: HarnessEvidence
  try { evidence = JSON.parse(data.toString('utf8')) as HarnessEvidence } catch { throw new HarnessEvidenceError('invalid-evidence') }
  if (!evidence || evidence.kind !== 'm1-worker-runtime-verification' || evidence.schemaVersion !== M1_HARNESS_SCHEMA_VERSION) {
    throw new HarnessEvidenceError('invalid-evidence')
  }
  return { path: resolved, sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length, evidence }
}
