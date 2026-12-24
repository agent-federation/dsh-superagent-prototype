/**
 * U16-C C-2 acceptance CLI.
 *
 * Runs one row (AC-45/AC-46/AC-47/AC-48/AC-49/AC-50/AC-51/AC-52) against the real implementation and prints
 * one JSON object to stdout. It does not decide PASS/FAIL by itself: the runner
 * (scripts/acceptance/run-c2.mjs) evaluates the manifest predicates over the printed JSON.
 *
 * Rows that need a real rootless container and a built U15 image report
 * `{"outcome":"prerequisite-missing","missing":"..."}` when those are absent; the runner records
 * them as BLOCKED, never PASS.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statfsSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { WorkerSandboxes } from '../../src/app/worker-sandbox.ts'
import type { Machine } from '../../src/deployment.ts'
import { BrokerLayout, type AssignmentLayout } from '../../src/sandbox/layout.ts'
import { isDigestPinnedImage } from './image-pin.ts'
import { SandboxBroker, verifyPeerIdentity, type AssignmentServices } from '../../src/sandbox/broker.ts'
import { BrokerAudit, OperationRecords, sweepOperations, type OperationRecordsHooks } from '../../src/sandbox/records.ts'
import { SandboxCapacity, ResourceBudgetError, decideAdmission } from '../../src/sandbox/capacity.ts'
import { SandboxConfigSchema, resolveSandboxConfig } from '../../src/sandbox/config.ts'
import { SandboxGit, directoryBytes, fetchRefsOf, pushRefsOf, type GitGate, type SandboxGitContext, type SandboxGitGrant } from '../../src/sandbox/git.ts'
import { ScopeRunner, spawnGateChild, buildScopeCommand, parseFileSizeLimits, verifyScopeLimits, DEFAULT_SCOPE_LIMITS,
  confirmScopeTerminated, readProcessState, type GateSpawner, type ScopeLimits, type TerminationVerdict } from '../../src/sandbox/gate.ts'
import { brokerRequest } from '../../src/sandbox/client.ts'
import { PROTOCOL_VERSION, requestNonce, type BrokerRequestHeader, type BrokerResponse } from '../../src/sandbox/protocol.ts'
import { GrantAuthorityStore, GrantReplayCache, grantRecordFor } from '../../src/sandbox/grant.ts'

const MiB = 1024 * 1024
const GiB = 1024 * MiB
/** AC-46 fixture: a thin bundle close to the 64 MiB `MAX_BUNDLE_BYTES` limit. */
const AC46_FIXTURE_FILES = 5
const AC46_FIXTURE_FILE_BYTES = 12 * MiB
const AC46_SAMPLING_INTERVAL_MS = 10
const GIT = '/usr/bin/git'
const CONTAINER_ID = 'a'.repeat(64)
const uid = typeof process.getuid === 'function' ? process.getuid() : 0
const binDir = process.env.DSH_ACCEPTANCE_BIN_DIR ?? ''
const gatePath = join(binDir, 'dsh-git-gate')
const helperPath = join(binDir, 'dsh-peer-helper')

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** Awaits `promise` with a timer that is cleared on settlement (no dangling timers). */
async function waitWithTimeout(promise: Promise<unknown>, ms: number, message: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) })])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const prerequisiteMissing = (missing: string): Record<string, unknown> => ({ outcome: 'prerequisite-missing', missing })

/** Returns the missing host prerequisite for the systemd-gated rows, if any. */
function systemdPrerequisites(): string | undefined {
  if (!existsSync(gatePath)) return `git gate binary missing: ${gatePath}`
  if (!existsSync(helperPath)) return `peer helper binary missing: ${helperPath}`
  if (!existsSync('/usr/bin/systemd-run')) return 'systemd-run not found at /usr/bin/systemd-run'
  if (!existsSync('/usr/bin/systemctl')) return 'systemctl not found at /usr/bin/systemctl'
  if (!existsSync(`/run/user/${uid}/bus`)) return `systemd user bus not found at /run/user/${uid}/bus`
  return undefined
}

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env, GIT_AUTHOR_NAME: 'Worker', GIT_AUTHOR_EMAIL: 'worker@example.com',
  GIT_COMMITTER_NAME: 'Worker', GIT_COMMITTER_EMAIL: 'worker@example.com',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
}
const git = (cwd: string, args: string[]): string =>
  execFileSync(GIT, args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()

interface Fixture { remote: string; work: string; seed: string; base: string; head: string }

/** Creates a bare remote with `main`, a work clone on `agent/fix-it`, and one commit with new files. */
function createFixture(directory: string, options: { files?: number; fileBytes?: number; random?: boolean } = {}): Fixture {
  mkdirSync(directory, { recursive: true })
  const remote = join(directory, 'remote.git')
  mkdirSync(remote)
  git(remote, ['init', '-q', '--bare', '-b', 'main'])
  const seed = join(directory, 'seed')
  mkdirSync(seed)
  git(seed, ['init', '-q', '-b', 'main'])
  writeFileSync(join(seed, 'README.md'), 'seed\n')
  git(seed, ['add', '.'])
  git(seed, ['commit', '-qm', 'initial'])
  const base = git(seed, ['rev-parse', 'HEAD'])
  git(seed, ['remote', 'add', 'origin', remote])
  git(seed, ['push', '-q', 'origin', 'main'])
  const work = join(directory, 'work')
  git(directory, ['clone', '-q', remote, work])
  git(work, ['checkout', '-qb', 'agent/fix-it'])
  const count = options.files ?? 5
  for (let index = 0; index < count; index++) {
    writeFileSync(join(work, `file-${index}.txt`), options.random
      ? randomBytes(options.fileBytes ?? 16 * 1024)
      : Buffer.from(`content ${index}\n`))
  }
  git(work, ['add', '.'])
  git(work, ['commit', '-qm', 'fix'])
  const head = git(work, ['rev-parse', 'HEAD'])
  return { remote, work, seed, base, head }
}

function thinBundle(fixture: Fixture, file: string): string {
  git(fixture.work, ['bundle', 'create', file, 'refs/heads/agent/fix-it', `^${fixture.base}`])
  return file
}

function fullBundle(fixture: Fixture, file: string): string {
  git(fixture.work, ['bundle', 'create', file, 'refs/heads/agent/fix-it'])
  return file
}

function remoteBranchOid(remote: string, ref = 'refs/heads/agent/fix-it'): string | undefined {
  try {
    return git(remote, ['rev-parse', '--verify', '--quiet', ref])
  } catch {
    return undefined
  }
}

/** Lists all regular files under `directory` as paths relative to it. */
function listFiles(directory: string, prefix = ''): string[] {
  if (!existsSync(directory)) return []
  const result: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const full = join(directory, entry.name)
    if (entry.isDirectory()) result.push(...listFiles(full, relative))
    else if (entry.isFile()) result.push(relative)
  }
  return result
}

function tempDirEntries(root: string): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(root, entry.name))
}

const fakeStat = (pid: number): string => {
  const fields = Array.from({ length: 50 }, () => '0')
  fields[0] = 'S'
  fields[19] = '12345'
  return `${pid} (node) ${fields.join(' ')}`
}

const readFakeProc = (path: string): string => {
  if (path === `/proc/${process.pid}/stat`) return fakeStat(process.pid)
  if (path === `/proc/${process.pid}/cgroup`) return `0::/user.slice/user-${uid}.slice/user@${uid}.service/user.slice/docker-${CONTAINER_ID}.scope\n`
  const error = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException
  error.code = 'ENOENT'
  throw error
}

/** The Ticket a broker harness acts for: one live Ticket whose first Assignment is the one it binds. */
const acceptanceTicket = (ticketId: string) => ({
  id: ticketId, title: 'acceptance', decisionId: 'd', channels: [], inputs: [], undelivered: [], createdAt: 'x', updatedAt: 'x',
  origin: { triggerId: 'tr', triggerIds: ['tr'] },
  mandate: { strength: 'explicit', policyVersion: 'v1', basis: {}, actor: { source: 'github', id: 'x' }, scope: '' },
  assignments: [{ id: 'placeheld', state: 'running' as const, createdAt: 'x' }],
})

type RequestInput =
  | { op: 'git.fetch'; refs?: string[] }
  | { op: 'git.push'; refspecs: { src: string; dst: string }[]; lease?: { ref: string; expected: string }; bundleBytes: number }
  | { op: 'gh'; argv: string[]; stdinBytes?: number }
  | { op: 'lark'; argv: string[]; stdinBytes?: number }

interface ScopeSpawn {
  /** Actual argv passed to systemd-run (after any injected mutation). */
  argv: string[]
  env: Record<string, string>
  processXdgRuntimeDir: string | null
  processDbusSessionBusAddress: string | null
}

interface VerifiedScope {
  unit: string
  leaderPid: number
  leaderStarttime: string
  cgroupPath: string
  fileSizeSoft: number | null
  fileSizeHard: number | null
  refusal: string | null
}

interface HarnessOptions {
  root: string
  brokerFs?: string
  remoteUrl: string
  assignmentId?: string
  ticketId?: string
  headBranch?: string
  capacity?: SandboxCapacity
  records?: OperationRecords
  audit?: BrokerAudit
  spawnLog?: string[][]
  /** Receives every systemd-run invocation with its env and the broker process env at spawn time. */
  spawnCapture?: ScopeSpawn[]
  /** Receives the gate-stage scope identity, /proc/<gate>/limits read and independent limit check. */
  verifiedScopes?: VerifiedScope[]
  /** Mutates the systemd-run argv before it is spawned (simulates a misbehaving systemd-run). */
  transformSpawnArgv?: (argv: string[]) => string[]
  /** Replaces the default spawner for a gateway/scope test seam. */
  spawn?: GateSpawner
  /** Replaces the whole ScopeRunner for a test seam. */
  scopeRunner?: ScopeRunner
  systemdRunPath?: string
  runtimeDirectory?: string
  busAddress?: string
  gateLimits?: ScopeLimits
  terminationVerdict?: TerminationVerdict | (() => TerminationVerdict)
  terminationDelayMs?: number
  maxObjects?: number
  maxPackObjects?: number
  recordsHooks?: OperationRecordsHooks
  onStage?: SandboxGitContext['onStage']
  onGit?: SandboxGitContext['onGit']
  hostHome?: string
}

interface Harness {
  root: string
  brokerFs: string
  assignmentId: string
  ticketId: string
  layout: AssignmentLayout
  records: OperationRecords
  audit: BrokerAudit
  capacity: SandboxCapacity
  gate: GitGate
  git: SandboxGit
  broker: SandboxBroker
  capability: string
  socketPath: string
  request(input: RequestInput, payload?: Uint8Array): Promise<BrokerResponse>
  auditRows(): Record<string, unknown>[]
  close(): Promise<void>
}

/** Starts a real broker + helper and a SandboxGit for one synthetic Assignment. */
async function createHarness(options: HarnessOptions): Promise<Harness> {
  const assignmentId = options.assignmentId ?? 'assignment-1'
  const ticketId = options.ticketId ?? 'ticket-1'
  const brokerFs = options.brokerFs ?? join(options.root, 'broker-fs')
  mkdirSync(options.root, { recursive: true, mode: 0o700 })
  mkdirSync(brokerFs, { recursive: true, mode: 0o700 })
  const layout = new BrokerLayout(brokerFs, join(options.root, 'run')).forAssignment(assignmentId)
  const records = options.records ?? new OperationRecords(join(brokerFs, 'operations'), options.recordsHooks)
  const audit = options.audit ?? new BrokerAudit(join(brokerFs, 'operations'))
  const capacity = options.capacity ?? new SandboxCapacity({
    memTotal: () => 8 * GiB, memAvailable: () => 6 * GiB, freeBytes: () => 10 * GiB, mirrorFuture: () => 0,
  })
  const instanceId = `acceptance-${randomBytes(6).toString('hex')}`
  const spawnLog = options.spawnLog
  const realGate = options.scopeRunner ?? new ScopeRunner({
    systemdRunPath: options.systemdRunPath ?? '/usr/bin/systemd-run', systemctlPath: '/usr/bin/systemctl', gatePath,
    controlDirectory: mkdtempSync(join(options.root, 'gate-')),
    runtimeDirectory: options.runtimeDirectory ?? `/run/user/${uid}`,
    ...options.busAddress !== undefined ? { busAddress: options.busAddress } : {},
    ...options.gateLimits ? { limits: options.gateLimits } : {},
    spawn: (argv, spawnOptions) => {
      spawnLog?.push(argv)
      const target = options.transformSpawnArgv ? options.transformSpawnArgv(argv) : argv
      options.spawnCapture?.push({
        argv: [...target], env: { ...spawnOptions.env },
        processXdgRuntimeDir: process.env.XDG_RUNTIME_DIR ?? null,
        processDbusSessionBusAddress: process.env.DBUS_SESSION_BUS_ADDRESS ?? null,
      })
      return (options.spawn ?? spawnGateChild)(target, spawnOptions)
    },
  })
  const observedGate: GitGate = options.verifiedScopes
    ? {
      runGit: input => realGate.runGit({
        ...input,
        onVerified: async info => {
          let fileSize: { soft: number; hard: number } | undefined
          try { fileSize = parseFileSizeLimits(readFileSync(`/proc/${info.leaderPid}/limits`, 'utf8')) } catch { /* unreadable */ }
          let refusal: string | null = null
          try {
            refusal = verifyScopeLimits({
              readFile: path => readFileSync(path, 'utf8'), cgroupPath: info.cgroupPath, unit: info.unit,
              leaderPid: info.leaderPid, ...options.gateLimits ? { limits: options.gateLimits } : {},
            }) ?? null
          } catch (error) { refusal = String(error) }
          options.verifiedScopes!.push({
            ...info, fileSizeSoft: fileSize?.soft ?? null, fileSizeHard: fileSize?.hard ?? null, refusal,
          })
          return input.onVerified?.(info)
        },
      }),
      killScope: unit => realGate.killScope(unit),
      confirmTermination: result => realGate.confirmTermination(result),
    }
    : realGate
  const terminationVerdict = options.terminationVerdict
  const gate: GitGate = terminationVerdict
    ? {
      runGit: input => observedGate.runGit(input),
      killScope: unit => observedGate.killScope(unit),
      confirmTermination: async () => typeof terminationVerdict === 'function' ? terminationVerdict() : terminationVerdict,
    }
    : observedGate
  const grant: SandboxGitGrant = {
    ticketId, generation: 1, repository: 'owner/name', baseBranch: 'main',
    headBranch: options.headBranch ?? 'agent/fix-it',
  }
  const gitPipeline = new SandboxGit({
    layout, brokerFs, grant, gitPath: GIT, gate, capacity, records, instanceId,
    brokerPid: process.pid, brokerStarttime: '12345', githubCli: '/bin/true', remoteUrl: options.remoteUrl,
    host: { hostHome: options.hostHome ?? homedir() },
    ...options.terminationDelayMs !== undefined ? { terminationDelayMs: options.terminationDelayMs } : {},
    ...options.maxObjects !== undefined ? { maxObjects: options.maxObjects } : {},
    ...options.maxPackObjects !== undefined ? { maxPackObjects: options.maxPackObjects } : {},
    ...options.onStage ? { onStage: options.onStage } : {},
    ...options.onGit ? { onGit: options.onGit } : {},
    report: (message: string) => console.error(`[c2] ${message}`),
  })
  const services: AssignmentServices = {
    assignmentId, ticketId, generation: 1, ticketGeneration: 1, containerId: CONTAINER_ID, expectedHostUid: uid,
    accountId: 'agent',
    git: gitPipeline,
    runGh: async (_argv, stdin) => ({ code: 0, stdout: `gh-ok${stdin ? `:${stdin}` : ''}`, stderr: '' }),
    runLark: async () => ({ code: 0, stdout: 'lark-ok', stderr: '' }),
  }
  // K-11.1: every request names the caller principal, the Ticket/Assignment generations, the grant and a
  // fresh nonce, and the broker checks them at the point of use against this host grant authority.
  const grants = new GrantAuthorityStore({ tickets: { get: (id: string) => (id === ticketId
    ? { ...acceptanceTicket(ticketId), assignments: [{ id: assignmentId, state: 'running' as const, createdAt: 'x' }] }
    : undefined) as never } })
  const brokerGrant = grants.issue(grantRecordFor({
    ticketId, ticketGeneration: 1, assignmentId, assignmentGeneration: 1,
    repository: 'owner/name', fetchRefs: fetchRefsOf(gitPipeline.gitGrant()), pushRefs: pushRefsOf(gitPipeline.gitGrant()),
    ghRefHeads: pushRefsOf(gitPipeline.gitGrant()), principal: { kind: 'worker', instanceId, accountId: 'agent' }, ttlSeconds: 3600,
  }, Date.now(), { instanceId }))
  const broker = new SandboxBroker({
    layout, instanceId, secret: randomBytes(32), helperPath,
    host: {
      assignment: id => id === assignmentId ? services : undefined,
      audit,
      grants,
      replay: new GrantReplayCache(),
      report: (message: string) => console.error(`[c2] ${message}`),
      readFile: readFakeProc,
    },
  })
  await broker.start()
  const capability = broker.issueCapability({ ticketId, assignmentId, generation: 1, containerId: CONTAINER_ID,
    grant: { grantId: brokerGrant.grantId, grantGeneration: brokerGrant.grantGeneration } })
  const envelope = () => ({ v: PROTOCOL_VERSION, capability,
    peer: { kind: 'worker', instanceId, accountId: 'agent' },
    ticket: { ticketId, ticketGeneration: 1 }, assignment: { assignmentId, assignmentGeneration: 1 },
    grant: { grantId: brokerGrant.grantId, grantGeneration: brokerGrant.grantGeneration, role: 'worker-tool' },
    nonce: requestNonce() })
  const request = (input: RequestInput, payload?: Uint8Array): Promise<BrokerResponse> => {
    // The declared scope is what the payload touches, exactly as the container CLI derives it.
    const scope = input.op === 'git.fetch' ? { refs: input.refs ?? fetchRefsOf(gitPipeline.gitGrant()) }
      : input.op === 'git.push' ? { refs: input.refspecs.map(refspec => refspec.dst) }
      : input.op === 'lark' ? { destination: input.argv[0] } : {}
    return brokerRequest({ socketPath: layout.socketPath, timeoutMs: 180_000 },
      { ...envelope(), ...input, scope } as unknown as BrokerRequestHeader, payload)
  }
  const auditRows = (): Record<string, unknown>[] => {
    const path = join(brokerFs, 'operations', 'audit.jsonl')
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
  }
  return {
    root: options.root, brokerFs, assignmentId, ticketId, layout, records, audit, capacity, gate,
    git: gitPipeline, broker, capability, socketPath: layout.socketPath, request, auditRows,
    close: async () => { await broker.stop() },
  }
}

/** Minimal deployment/store fakes for a real `WorkerSandboxes` startup sweep (no Ticket is exposed). */
function createWorkerSandboxes(options: {
  root: string; brokerFs: string; socketRoot: string; instanceId: string
  dockerBinary?: string; report?: (message: string) => void
}): WorkerSandboxes {
  const stateDirectory = join(options.root, 'state')
  mkdirSync(stateDirectory, { recursive: true, mode: 0o700 })
  const dockerBinary = options.dockerBinary ?? join(options.root, 'docker')
  const config = resolveSandboxConfig(SandboxConfigSchema.parse({
    enabled: true, brokerFs: options.brokerFs, socketRoot: options.socketRoot,
    image: `worker@sha256:${'a'.repeat(64)}`,
    bootstrapPath: join(options.root, 'bootstrap'), bootstrapDigest: 'b'.repeat(64),
    helperPath: join(options.root, 'helper'), gatePath: join(options.root, 'gate'),
    gitPath: join(options.root, 'git'), dockerBinary,
  }), stateDirectory)
  for (const path of [config.bootstrapPath, config.helperPath, config.gatePath, config.gitPath, config.dockerBinary]) writeFileSync(path, 'x')
  const machine = {
    stateDir: stateDirectory, sandbox: config,
    promptMaxChars: { get: () => 100000 }, admissionContextMaxPages: { get: () => 10 }, admissionContextTimeoutMs: { get: () => 15000 },
  } as unknown as Machine
  const store = { get: () => undefined, set: () => undefined, delete: () => undefined, keys: () => [], atomic: <T,>(operation: () => T): T => operation() }
  return new WorkerSandboxes(new Context(), {
    machine, store: store as never, environment: () => [], deployment: () => ({} as never),
    verifyBrokerFs: () => undefined, systemdAvailable: () => true, instanceId: options.instanceId,
    report: options.report ?? (() => undefined),
  })
}

// ---------------------------------------------------------------------------
// AC-43 - capacity and overcommit fail closed before any host Git spawn
// ---------------------------------------------------------------------------

async function ac43(): Promise<Record<string, unknown>> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac43-'))
  const requiredDisk = 384 * MiB + 256 * MiB + 64 * MiB
  const base = { memTotal: 8 * GiB, memAvailable: 6 * GiB, freeBytes: 10 * GiB, mirrorFuture: 0 }
  try {
    const lowMemory = decideAdmission({ ...base, activeOperations: 0, activeMemoryBytes: 0, activeDiskBytes: 0, memAvailable: 0 })
    const lowDisk = decideAdmission({ ...base, activeOperations: 0, activeMemoryBytes: 0, activeDiskBytes: 0, freeBytes: 0 })
    const equality = decideAdmission({ ...base, activeOperations: 0, activeMemoryBytes: 0, activeDiskBytes: 0, freeBytes: requiredDisk })
    const oneBlockBelow = decideAdmission({ ...base, activeOperations: 0, activeMemoryBytes: 0, activeDiskBytes: 0, freeBytes: requiredDisk + 4096 })

    const capacity = new SandboxCapacity({
      memTotal: () => 8 * GiB, memAvailable: () => 6 * GiB, freeBytes: () => requiredDisk + 4096, mirrorFuture: () => 0,
    })
    let fillAdmitted = true
    try { capacity.reserveOperation('op-1') } catch { fillAdmitted = false }
    let fillRefusedNext = false
    let refusalCode: string | null = null
    try {
      capacity.reserveOperation('op-2')
    } catch (error) {
      fillRefusedNext = error instanceof ResourceBudgetError
      refusalCode = error instanceof ResourceBudgetError ? error.code : null
    }
    capacity.releaseOperation('op-1')

    // Exercise the real broker path: the refusal must happen before a Git child or temp repo exists.
    const fixture = createFixture(join(root, 'fixture'), { files: 1 })
    const spawnLog: string[][] = []
    const harness = await createHarness({
      root: join(root, 'harness'),
      remoteUrl: fixture.remote,
      capacity: new SandboxCapacity({
        memTotal: () => 8 * GiB, memAvailable: () => 0, freeBytes: () => 10 * GiB, mirrorFuture: () => 0,
      }),
      spawnLog,
    })
    let brokerCode: string | null = null
    let zeroGitSpawns = false
    let noTempRepo = false
    try {
      const response = await harness.request({ op: 'git.fetch' })
      brokerCode = response.error?.code ?? null
      zeroGitSpawns = spawnLog.length === 0
      const tmpRoot = join(harness.brokerFs, 'assignment-1', 'work', 'tmp')
      noTempRepo = !existsSync(tmpRoot) || tempDirEntries(tmpRoot).length === 0
    } finally {
      await harness.close()
    }

    const records = new OperationRecords(join(root, 'operations'))
    let recordWritableAfterRefusal = false
    try {
      records.create({
        version: 1, opId: 'op-x', kind: 'git.push', assignmentId: 'assignment-1', ticketId: 'ticket-1',
        generation: 1, instanceId: 'acceptance', brokerPid: process.pid, brokerStarttime: '12345',
        state: 'running', createdAt: 'x', updatedAt: 'x',
      })
      recordWritableAfterRefusal = existsSync(join(root, 'operations', 'op-x.json'))
      records.remove('op-x')
    } catch {
      recordWritableAfterRefusal = false
    }

    return {
      outcome: 'ok',
      lowMemoryRefused: !lowMemory.admitted && lowMemory.reason.includes('memory not available'),
      lowDiskRefused: !lowDisk.admitted && lowDisk.reason.includes('disk not available'),
      equalityRefused: equality.admitted === false,
      oneBlockBelowAdmitted: oneBlockBelow.admitted === true,
      fillAdmitted,
      fillRefusedNext,
      refusalCode,
      brokerCode,
      zeroGitSpawns,
      noTempRepo,
      recordWritableAfterRefusal,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// AC-53 - fail-closed termination: SIGTERM, kill failure, partial stdout, reservation
// ---------------------------------------------------------------------------

function fileReader(files: Record<string, string>): (path: string) => string {
  return path => {
    if (Object.hasOwn(files, path)) return files[path]!
    const error = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException
    error.code = 'ENOENT'
    throw error
  }
}

function cgroupReader(dirs: Record<string, string[]>, unreadable: string[] = [], notDirectory: string[] = []) {
  return {
    readdir: (path: string): string[] => {
      if (unreadable.includes(path)) {
        const error = new Error(`EACCES: ${path}`) as NodeJS.ErrnoException
        error.code = 'EACCES'
        throw error
      }
      if (!Object.hasOwn(dirs, path)) {
        const error = new Error(`${notDirectory.includes(path) ? 'ENOTDIR' : 'ENOENT'}: ${path}`) as NodeJS.ErrnoException
        error.code = notDirectory.includes(path) ? 'ENOTDIR' : 'ENOENT'
        throw error
      }
      return dirs[path]!
    },
  }
}

function limitsLine(soft: number, hard: number): string {
  return `Max file size             ${soft}             ${hard}             bytes\n`
}

function statLine(pid: number, state: string, starttime: string): string {
  const fields = Array.from({ length: 50 }, () => '0')
  fields[0] = state
  fields[19] = starttime
  return `${pid} (worker) ${fields.join(' ')}\n`
}

async function ac53(): Promise<Record<string, unknown>> {
  const missing = systemdPrerequisites()
  if (missing) return prerequisiteMissing(missing)
  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac53-'))
  let childPid: number | undefined
  try {
    // A real process that ignores SIGTERM: the leader is still running, so the verdict must refuse.
    const child = spawn('/bin/sh', ['-c', 'trap "" TERM; sleep 30'], { stdio: 'ignore', detached: true })
    childPid = child.pid
    if (childPid === undefined) throw new Error('failed to start the SIGTERM-ignoring process')
    await sleep(150)
    const live = readProcessState(childPid, path => readFileSync(path, 'utf8'))
    if (live === 'gone' || live === 'unreadable') throw new Error(`cannot read the test process: ${live}`)
    const absent = cgroupReader({})
    const inactive = async () => ({ code: 0, stdout: 'LoadState=loaded\nActiveState=inactive\n', stderr: '' })
    const startedAt = Date.now()
    process.kill(childPid, 'SIGTERM')
    await sleep(250)
    let stillRunning = true
    try { process.kill(childPid, 0) } catch { stillRunning = false }
    const runningVerdict = await confirmScopeTerminated({
      unit: 'dsh-git-ac53-1-op.scope', leaderPid: childPid, leaderStarttime: live.starttime,
      cgroupPath: '/user.slice/user-1003.slice/user@1003.service/dsh-git-ac53-1-op.scope',
      readFile: path => readFileSync(path, 'utf8'), readdir: absent.readdir, systemctl: inactive,
    })
    const sigtermRefused = runningVerdict.state === 'running' && stillRunning
    const boundedMs = Date.now() - startedAt
    process.kill(childPid, 'SIGKILL')
    await sleep(250)
    const afterKill = await confirmScopeTerminated({
      unit: 'dsh-git-ac53-1-op.scope', leaderPid: childPid, leaderStarttime: live.starttime,
      cgroupPath: '/user.slice/user-1003.slice/user@1003.service/dsh-git-ac53-1-op.scope',
      readFile: path => readFileSync(path, 'utf8'), readdir: absent.readdir, systemctl: inactive,
    })
    // A failed kill / unreadable unit is ambiguous, not success; the reservation stays charged.
    const failedKillVerdict = await confirmScopeTerminated({
      unit: 'dsh-git-ac53-2-op.scope', leaderPid: 999_999, leaderStarttime: '1',
      cgroupPath: '/user.slice/user-1003.slice/user@1003.service/dsh-git-ac53-2-op.scope',
      readFile: fileReader({ '/proc/999999/stat': statLine(999_999, 'Z', '1') }), readdir: absent.readdir,
      systemctl: async () => ({ code: 1, stdout: '', stderr: 'bus failed' }),
    })
    const failedKillNotSuccess = failedKillVerdict.state === 'ambiguous'

    // Production reservation path: a running termination verdict keeps the disk reservation;
    // a confirmed verdict releases it after cleanup.
    const fixture = createFixture(join(root, 'fixture'), { files: 1 })
    const heldHarness = await createHarness({
      root: join(root, 'held'), remoteUrl: fixture.remote,
      terminationVerdict: { state: 'running', detail: 'acceptance scope still holds the leader' },
      terminationDelayMs: 1,
    })
    let heldCode: string | null = null
    let productionReservationHeld = false
    try {
      const held = await heldHarness.request({ op: 'git.fetch' })
      heldCode = held.error?.code ?? null
      productionReservationHeld = heldCode === 'scope_not_terminated' && heldHarness.capacity.activeOperations === 1
    } finally {
      await heldHarness.close()
    }
    const releasedHarness = await createHarness({
      root: join(root, 'released'), remoteUrl: fixture.remote,
      terminationVerdict: { state: 'terminated' }, terminationDelayMs: 1,
    })
    let productionReleasedAfterTermination = false
    try {
      const released = await releasedHarness.request({ op: 'git.fetch' })
      productionReleasedAfterTermination = released.ok && releasedHarness.capacity.activeOperations === 0
    } finally {
      await releasedHarness.close()
    }

    // A streamed partial result is not a success: the scope aborts and flags stdoutAborted.
    const unit = 'dsh-git-ac53-3-op.scope'
    const cgroupPath = `/user.slice/user-1003.slice/user@1003.service/${unit}`
    const controlDirectory = mkdtempSync(join(root, 'control-'))
    const files = {
      [`/sys/fs/cgroup${cgroupPath}/memory.max`]: '1073741824\n',
      [`/sys/fs/cgroup${cgroupPath}/memory.swap.max`]: '0\n',
      [`/sys/fs/cgroup${cgroupPath}/cpu.max`]: '200000 100000\n',
      [`/sys/fs/cgroup${cgroupPath}/pids.max`]: '64\n',
      '/proc/4242/limits': limitsLine(268435456, 268435456),
      '/proc/4242/stat': statLine(4242, 'S', '777'),
    }
    const spawner: GateSpawner = (argv) => {
      const controlSocket = argv[argv.indexOf('--') + 2]!
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        setTimeout(() => {
          const socket = net.connect(controlSocket, () => {
            socket.write(`READY 4242 ${cgroupPath}\n`)
            socket.on('data', data => {
              if (!data.toString().includes('UNLOCK')) return
              stdout.write('PARTIAL\n')
              stdout.end()
              stderr.end()
              resolve({ code: 0, signal: null })
            })
            socket.on('close', () => resolve({ code: 1, signal: null }))
          })
          socket.on('error', () => { /* the fake gate reports the failure through close/exit */ })
        }, 10)
      })
      return { stdout, stderr, done, terminate: () => { stdout.end(); stderr.end() } }
    }
    const runner = new ScopeRunner({
      systemdRunPath: '/usr/bin/systemd-run', systemctlPath: '/usr/bin/systemctl', gatePath: '/bin/true',
      controlDirectory, runtimeDirectory: `/run/user/${uid}`, spawn: spawner,
      readFile: fileReader(files), runCommand: async argv => argv.includes('RuntimeMaxUSec')
        ? ({ code: 0, stdout: 'RuntimeMaxUSec=120000000\n', stderr: '' })
        : ({ code: 0, stdout: '', stderr: '' }),
    })
    const partialResult = await runner.runGit({
      unit, gitPath: '/bin/sh', gitArgs: ['-c', 'echo PARTIAL'], env: {}, cwd: root,
      onStdout: () => false,
    })
    const partialStdoutAborted = partialResult.stdoutAborted
    const partialStdoutCode = partialResult.code

    return {
      outcome: 'ok',
      sigtermRefused,
      stillRunningAfterSigterm: stillRunning,
      boundedMs,
      terminatedWithinBound: boundedMs < 5_000,
      failedKillNotSuccess,
      heldCode,
      productionReservationHeld,
      productionReleasedAfterTermination,
      partialStdoutAborted,
      partialStdoutCode,
      partialStdoutNotSuccess: partialStdoutAborted && partialStdoutCode === 0,
    }
  } finally {
    if (childPid !== undefined) { try { process.kill(-childPid, 'SIGKILL') } catch { /* gone */ } }
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// AC-54 - vanished/unreadable cgroup matrix, normal cleanup and startup sweep
// ---------------------------------------------------------------------------

async function ac54(): Promise<Record<string, unknown>> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac54-'))
  const brokerFs = join(root, 'broker-fs')
  mkdirSync(brokerFs, { recursive: true, mode: 0o700 })
  const unit = 'dsh-git-ac54-1-op.scope'
  const cgroupPath = `/user.slice/user-1003.slice/user@1003.service/${unit}`
  const cgroupRoot = '/sys/fs/cgroup'
  const baseFiles: Record<string, string> = {
    [`${cgroupRoot}${cgroupPath}/memory.max`]: '1073741824\n',
    [`${cgroupRoot}${cgroupPath}/memory.swap.max`]: '0\n',
    [`${cgroupRoot}${cgroupPath}/cpu.max`]: '200000 100000\n',
    [`${cgroupRoot}${cgroupPath}/pids.max`]: '64\n',
    '/proc/4242/limits': limitsLine(268435456, 268435456),
  }
  const inactive = async () => ({ code: 0, stdout: 'LoadState=loaded\nActiveState=inactive\n', stderr: '' })
  const active = async () => ({ code: 0, stdout: 'LoadState=loaded\nActiveState=active\n', stderr: '' })
  const goneProcess = fileReader({ ...baseFiles })
  const verdict = (opts: {
    files?: Record<string, string>
    dirs?: Record<string, string[]>
    unreadable?: string[]
    notDirectory?: string[]
    systemctl?: () => Promise<{ code: number; stdout: string; stderr: string }>
    leaderPid?: number
  } = {}) => confirmScopeTerminated({
    unit, leaderPid: opts.leaderPid ?? 4242, leaderStarttime: '777', cgroupPath,
    readFile: fileReader({ ...baseFiles, ...opts.files }),
    readdir: cgroupReader(opts.dirs ?? {}, opts.unreadable, opts.notDirectory).readdir,
    systemctl: opts.systemctl ?? inactive,
  })

  try {
    const clean = await verdict()
    const activeUnit = await verdict({ systemctl: active })
    const unreadable = await verdict({ unreadable: [`${cgroupRoot}${cgroupPath}`] })
    const nonEmpty = await verdict({
      dirs: { [`${cgroupRoot}${cgroupPath}`]: ['cgroup.procs', 'cgroup.threads'] },
      files: { [`${cgroupRoot}${cgroupPath}/cgroup.procs`]: '4242\n' },
    })
    const enotdir = await verdict({ notDirectory: [`${cgroupRoot}${cgroupPath}`] })
    const descendant = await verdict({
      dirs: {
        [`${cgroupRoot}${cgroupPath}`]: ['cgroup.procs', 'cgroup.threads', 'child.scope'],
        [`${cgroupRoot}${cgroupPath}/child.scope`]: ['cgroup.procs', 'cgroup.threads'],
      },
      files: {
        [`${cgroupRoot}${cgroupPath}/cgroup.procs`]: '',
        [`${cgroupRoot}${cgroupPath}/cgroup.threads`]: '',
        [`${cgroupRoot}${cgroupPath}/child.scope/cgroup.procs`]: '4242\n',
        [`${cgroupRoot}${cgroupPath}/child.scope/cgroup.threads`]: '',
      },
    })

    const records = new OperationRecords(join(brokerFs, 'operations'))
    const tempRoot = join(brokerFs, 'assignment-1', 'work', 'tmp')
    mkdirSync(tempRoot, { recursive: true, mode: 0o700 })
    const createRecord = (opId: string) => {
      const tempDirectory = join(tempRoot, opId)
      mkdirSync(tempDirectory, { recursive: true, mode: 0o700 })
      writeFileSync(join(tempDirectory, 'data.txt'), 'kept-data')
      records.create({
        version: 1, opId, kind: 'git.fetch', assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1,
        instanceId: 'old-broker', brokerPid: 999_999, brokerStarttime: '1', state: 'running',
        unit, gatePid: 4242, gateStarttime: '777', cgroupPath, tempDirectory, createdAt: 'x', updatedAt: 'x',
      })
      return tempDirectory
    }
    const cleanTemp = createRecord('op-clean')
    const deadBroker = fileReader({ '/proc/999999/stat': statLine(999_999, 'Z', '1') })
    const sweep = (termination: TerminationVerdict) => sweepOperations({
      records, brokerFs, quarantineRoot: join(brokerFs, 'quarantine'), instanceId: 'new-broker',
      brokerPid: process.pid, brokerStarttime: '999', readFile: deadBroker,
      confirmTermination: async () => termination, killUnit: async () => undefined, report: () => undefined,
    })
    const cleaned = await sweep({ state: 'terminated' })
    const keptTemp = createRecord('op-kept')
    const kept = await sweep({ state: 'running', detail: 'scope still holds the leader' })
    const cleanRemoved = cleaned.removed.includes('op-clean') && !existsSync(cleanTemp)
    const keptQuarantined = kept.kept.includes('op-kept') && existsSync(keptTemp)
      && records.get('op-kept')?.state === 'quarantined'
    return {
      outcome: 'ok',
      vanishedClean: clean.state === 'terminated',
      vanishedActiveUnit: activeUnit.state === 'running',
      unreadableExisting: unreadable.state === 'ambiguous',
      nonEmptyDescendant: nonEmpty.state === 'running',
      enotdirTreatedAbsent: enotdir.state === 'terminated',
      descendantNonEmpty: descendant.state === 'running',
      normalCleanupRemoved: cleanRemoved,
      normalCleanupQuarantined: keptQuarantined,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// AC-44 - real U15 container: broker/mirror mounts, capability, read-only /run
// ---------------------------------------------------------------------------

async function ac44(): Promise<Record<string, unknown>> {
  const image = process.env.DSH_C2_U15_IMAGE ?? ''
  if (image === '') return prerequisiteMissing('DSH_C2_U15_IMAGE set to the digest-pinned U15 image')
  if (!isDigestPinnedImage(image)) return { outcome: 'error', error: `DSH_C2_U15_IMAGE is not digest-pinned: ${image}` }
  const dockerHost = process.env.DSH_C2_DOCKER_HOST ?? process.env.DOCKER_HOST ?? `unix:///run/user/${uid}/docker.sock`
  const dockerBinary = process.env.DSH_C2_DOCKER_BINARY ?? '/usr/bin/docker'
  const docker = (args: string[], input?: string) =>
    spawnSync(dockerBinary, ['--host', dockerHost, ...args], { encoding: 'utf8', timeout: 120_000, ...(input === undefined ? {} : { input }) })
  if (docker(['version', '--format', '{{.Server.Version}}']).status !== 0)
    return prerequisiteMissing(`rootless Docker reachable at ${dockerHost}`)
  const resolved = docker(['image', 'inspect', image, '--format', '{{.Id}}'])
  if (resolved.status !== 0 || resolved.stdout.trim() === '')
    return { outcome: 'error', error: `Cannot resolve the pinned U15 image ${image}: ${resolved.stderr.trim()}` }

  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac44-'))
  const socketDirectory = join(root, 'socket')
  const gitDirectory = join(root, 'git')
  const mirror = join(gitDirectory, 'origin.git')
  mkdirSync(socketDirectory, { recursive: true, mode: 0o700 })
  mkdirSync(mirror, { recursive: true, mode: 0o700 })
  writeFileSync(join(socketDirectory, 'broker.sock'), '', { mode: 0o600 })
  writeFileSync(join(mirror, 'HEAD'), 'ref: refs/heads/main\n', { mode: 0o600 })
  const token = randomBytes(32).toString('hex')
  const name = `dsh-c2-ac44-${process.pid}-${randomBytes(4).toString('hex')}`
  let containerId: string | undefined
  try {
    const run = docker(['run', '--detach', '--name', name, '--network', 'none', '--user', '0:0',
      '--read-only', '--tmpfs', '/tmp',
      '--mount', `type=bind,source=${socketDirectory},target=/run/dsh-broker,readonly`,
      '--mount', `type=bind,source=${gitDirectory},target=/run/dsh-git,readonly`,
      '--entrypoint', '/bin/sh', image, '-c', 'sleep 300'])
    if (run.status !== 0) {
      return { outcome: 'error', error: `docker run failed: ${run.stderr.trim()}` }
    }
    containerId = run.stdout.trim()
    if (containerId === '') return { outcome: 'error', error: 'docker run returned no container id' }
    const write = docker(['exec', '-i', containerId, '/usr/local/bin/dsh-write-capability'], token)
    const secondWrite = docker(['exec', '-i', containerId, '/usr/local/bin/dsh-write-capability'], token)
    const inspect = docker(['inspect', containerId])
    if (inspect.status !== 0) {
      return { outcome: 'error', error: `docker inspect failed: ${inspect.stderr.trim()}` }
    }
    type Inspected = { Config?: { Env?: string[]; Cmd?: string[] }; Mounts?: { Type?: string; Destination?: string; RW?: boolean }[] }
    let inspected: Inspected = {}
    try {
      const parsed = JSON.parse(inspect.stdout) as Inspected | Inspected[]
      inspected = Array.isArray(parsed) ? (parsed[0] ?? {}) : parsed
    } catch { /* reported below */ }
    const bindMounts = (inspected.Mounts ?? []).filter(mount => mount.Type === 'bind')
    const logs = docker(['logs', containerId])
    const probe = docker(['exec', containerId, 'sh', '-lc',
      'echo BROKER=$(ls -A /run/dsh-broker); echo MIRROR=$(ls -A /run/dsh-git); ' +
      'echo CAP=$(stat -c "%u:%a" /tmp/dsh-capability 2>/dev/null); ' +
      'touch /run/c2-probe 2>/dev/null && echo RUN-WRITABLE || echo RUN-DENIED; ' +
      'touch /run/dsh-broker/c2-probe 2>/dev/null && echo BROKER-WRITABLE || echo BROKER-DENIED; ' +
      'test ! -e /run/dsh-broker/work && test ! -e /run/dsh-broker/operations && test ! -e /run/dsh-broker/quarantine && echo WORK-INVISIBLE || echo WORK-VISIBLE'])
    if (probe.status !== 0) {
      return { outcome: 'error', error: `container probe failed: ${probe.stderr.trim()}` }
    }
    const missingCapability = docker(['exec', '-e', 'DSH_BROKER_CAPABILITY=/nonexistent', containerId, 'gh', '--version'])
    const lines = probe.stdout.split('\n')
    const lineValue = (prefix: string): string | undefined => lines.find(line => line.startsWith(prefix))?.slice(prefix.length)
    const inspectText = `${inspect.stdout}\n${inspect.stderr}\n${logs.stdout}\n${logs.stderr}\n${probe.stdout}\n${probe.stderr}`
    const bindTargets = bindMounts.map(mount => mount.Destination).sort((left, right) => String(left).localeCompare(String(right))).join(',')
    return {
      outcome: 'ok',
      imageDigestPinned: true,
      imageId: resolved.stdout.trim(),
      brokerListing: lineValue('BROKER=') ?? null,
      mirrorListing: lineValue('MIRROR=') ?? null,
      capabilityOwnership: lineValue('CAP=') ?? null,
      runWritable: lines.includes('RUN-WRITABLE'),
      runWriteDenied: lines.includes('RUN-DENIED'),
      brokerWritable: lines.includes('BROKER-WRITABLE'),
      brokerWriteDenied: lines.includes('BROKER-DENIED'),
      workInvisible: lines.includes('WORK-INVISIBLE'),
      bindTargets,
      bindMountsReadOnly: bindMounts.length === 2 && bindMounts.every(mount => mount.RW === false),
      capabilityWriteSucceeded: write.status === 0,
      secondCapabilityWriteRefused: secondWrite.status !== 0,
      missingCapabilityFailsClosed: missingCapability.status !== 0,
      capabilityAbsentFromInspectAndLogs: !inspectText.includes(token),
      capabilityAbsentFromEnv: !(inspected.Config?.Env ?? []).some(value => value.includes(token)),
      capabilityAbsentFromArgv: !(inspected.Config?.Cmd ?? []).some(value => value.includes(token)),
    }
  } finally {
    try {
      if (containerId !== undefined && containerId !== '') docker(['rm', '-f', containerId])
      else docker(['rm', '-f', name])
    } catch { /* cleanup must not mask the row result */ }
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// AC-36 - real container identity: SO_PEERCRED, cgroup, host/second-container refusal
// ---------------------------------------------------------------------------

async function ac36(): Promise<Record<string, unknown>> {
  const image = process.env.DSH_C2_U15_IMAGE ?? ''
  if (image === '') return prerequisiteMissing('DSH_C2_U15_IMAGE set to the digest-pinned U15 image')
  if (!isDigestPinnedImage(image)) return { outcome: 'error', error: `DSH_C2_U15_IMAGE is not digest-pinned: ${image}` }
  if (!existsSync(helperPath)) return prerequisiteMissing(`peer helper binary missing: ${helperPath}`)
  const dockerHost = process.env.DSH_C2_DOCKER_HOST ?? process.env.DOCKER_HOST ?? `unix:///run/user/${uid}/docker.sock`
  const dockerBinary = process.env.DSH_C2_DOCKER_BINARY ?? '/usr/bin/docker'
  // The broker runs in this process, so every Docker command whose in-container command talks to the
  // broker must be asynchronous: a spawnSync here would block the broker's event loop and deadlock
  // the container request until the exec is killed.
  const docker = (args: string[], input?: string): Promise<{ status: number | null; stdout: string; stderr: string }> =>
    new Promise(resolve => {
      const child = spawn(dockerBinary, ['--host', dockerHost, ...args], { stdio: ['pipe', 'pipe', 'pipe'] })
      child.stdin.on('error', () => { /* the command may exit before reading its input */ })
      let stdout = '', stderr = ''
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => { stdout += chunk })
      child.stderr.on('data', (chunk: string) => { stderr += chunk })
      const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, 120_000)
      child.on('error', error => { clearTimeout(timer); resolve({ status: null, stdout, stderr: stderr || String(error) }) })
      child.on('close', code => { clearTimeout(timer); resolve({ status: code, stdout, stderr }) })
      if (input !== undefined) child.stdin.end(input)
      else child.stdin.end()
    })
  if ((await docker(['version'])).status !== 0) return prerequisiteMissing(`rootless Docker reachable at ${dockerHost}`)

  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac36-'))
  const brokerFs = join(root, 'broker-fs')
  mkdirSync(brokerFs, { recursive: true, mode: 0o700 })
  const socketRoot = join(root, 'run')
  mkdirSync(socketRoot, { recursive: true, mode: 0o700 })
  const layout = new BrokerLayout(brokerFs, socketRoot).forAssignment('ac36')
  mkdirSync(layout.socketDirectory, { recursive: true, mode: 0o700 })
  mkdirSync(layout.gitDirectory, { recursive: true, mode: 0o700 })
  mkdirSync(layout.mirror, { recursive: true, mode: 0o700 })
  const secret = randomBytes(32)
  const audit = new BrokerAudit(join(brokerFs, 'operations'))
  const services = {
    assignmentId: layout.assignmentId, ticketId: 'ticket-ac36', generation: 1, ticketGeneration: 1,
    containerId: 'a'.repeat(64), accountId: 'agent', expectedHostUid: uid,
    git: {} as never,
    runGh: async () => ({ code: 0, stdout: 'AC36-OK', stderr: '' }),
    runLark: async () => ({ code: 0, stdout: 'AC36-LARK', stderr: '' }),
  }
  // K-11.1: the capability names a grant the host authority holds for this Assignment generation.
  const ac36Grants = new GrantAuthorityStore({ tickets: { get: (id: string) => (id === 'ticket-ac36'
    ? { ...acceptanceTicket('ticket-ac36'), assignments: [{ id: layout.assignmentId, state: 'running' as const, createdAt: 'x' }] }
    : undefined) as never } })
  const ac36Grant = ac36Grants.issue(grantRecordFor({
    ticketId: 'ticket-ac36', ticketGeneration: 1, assignmentId: layout.assignmentId, assignmentGeneration: 1,
    repository: 'owner/name', fetchRefs: ['refs/heads/main'], pushRefs: ['refs/heads/agent/ac36'], ghRefHeads: ['refs/heads/agent/ac36'],
    principal: { kind: 'worker', instanceId: `ac36-${process.pid}`, accountId: 'agent' }, ttlSeconds: 3600,
  }, Date.now(), { instanceId: `ac36-${process.pid}` }))
  const broker = new SandboxBroker({
    layout, instanceId: `ac36-${process.pid}`, secret, helperPath,
    host: { assignment: id => id === layout.assignmentId ? services : undefined, audit, grants: ac36Grants, replay: new GrantReplayCache() },
  })
  const names: string[] = []
  let firstId: string | undefined
  let secondId: string | undefined
  try {
    await broker.start()
    const runContainer = async (name: string): Promise<{ id: string; error?: string }> => {
      names.push(name)
      const result = await docker(['run', '--detach', '--name', name, '--network', 'none', '--user', '0:0',
        '--read-only', '--tmpfs', '/tmp',
        '--mount', `type=bind,source=${layout.socketDirectory},target=/run/dsh-broker,readonly`,
        '--entrypoint', '/bin/sh', image, '-c', 'sleep 300'])
      const id = result.stdout.trim()
      return result.status === 0 && id !== '' ? { id } : { id: '', error: result.stderr.trim() || 'docker run failed' }
    }
    const first = await runContainer(`dsh-c2-ac36-a-${process.pid}-${randomBytes(3).toString('hex')}`)
    if (first.error) return { outcome: 'error', error: first.error }
    firstId = first.id
    services.containerId = firstId
    const capability = broker.issueCapability({ ticketId: 'ticket-ac36', assignmentId: layout.assignmentId, generation: 1, containerId: firstId,
      grant: { grantId: ac36Grant.grantId, grantGeneration: ac36Grant.grantGeneration } })
    // The credential file carries the capability line and, after it, the non-secret binding the container CLI
    // reads (Ticket/Assignment generations, grant identity, scope); the image's writer stores both verbatim.
    const binding = JSON.stringify({ v: 1, instanceId: `ac36-${process.pid}`, ticketId: 'ticket-ac36', ticketGeneration: 1,
      assignmentId: layout.assignmentId, assignmentGeneration: 1, accountId: 'agent',
      grantId: ac36Grant.grantId, grantGeneration: ac36Grant.grantGeneration,
      fetchRefs: ac36Grant.scopes.fetchRefs, ghRefHeads: ac36Grant.scopes.ghRefHeads, destinations: [] })
    const delivered = await docker(['exec', '-i', firstId, '/usr/local/bin/dsh-write-capability'], `${capability}\n${binding}\n`)
    if (delivered.status !== 0) return { outcome: 'error', error: `capability delivery failed: ${delivered.stderr.trim()}` }
    const inside = await docker(['exec', firstId, 'gh', '--version'])
    const insideWhich = await docker(['exec', firstId, 'sh', '-lc', 'command -v gh; head -2 /usr/local/bin/gh'])
    const hostPidText = (await docker(['inspect', firstId, '--format', '{{.State.Pid}}'])).stdout.trim()
    const hostPid = /^\d+$/.test(hostPidText) ? Number(hostPidText) : process.pid
    const host = await brokerRequest({ socketPath: layout.socketPath, timeoutMs: 10_000 },
      { v: PROTOCOL_VERSION, capability, peer: { kind: 'worker', instanceId: `ac36-${process.pid}`, accountId: 'agent' },
        ticket: { ticketId: 'ticket-ac36', ticketGeneration: 1 }, assignment: { assignmentId: layout.assignmentId, assignmentGeneration: 1 },
        grant: { grantId: ac36Grant.grantId, grantGeneration: ac36Grant.grantGeneration, role: 'worker-tool' },
        nonce: requestNonce(), scope: {}, op: 'gh', argv: ['--version'] } as BrokerRequestHeader)
    const second = await runContainer(`dsh-c2-ac36-b-${process.pid}-${randomBytes(3).toString('hex')}`)
    let secondRefused = false
    let secondDeliveryStatus: number | null = null
    let secondInsideStatus: number | null = null
    let secondInsideStderr = ''
    if (!second.error) {
      secondId = second.id
      const secondDelivered = await docker(['exec', '-i', secondId, '/usr/local/bin/dsh-write-capability'], `${capability}\n${binding}\n`)
      secondDeliveryStatus = secondDelivered.status
      if (secondDelivered.status === 0) {
        const secondInside = await docker(['exec', secondId, 'gh', '--version'])
        secondInsideStatus = secondInside.status
        secondInsideStderr = secondInside.stderr.trim().slice(0, 300)
        secondRefused = secondInside.status !== 0
      }
    }
    const forged = verifyPeerIdentity({
      pid: hostPid, uid: uid + 1, gid: uid, expectedHostUid: uid, containerId: firstId,
    })
    const forgedPid = verifyPeerIdentity({
      pid: process.pid, uid, gid: uid, expectedHostUid: uid, containerId: firstId,
    })
    return {
      outcome: 'ok',
      imageDigestPinned: true,
      insideAccepted: inside.status === 0 && inside.stdout.includes('AC36-OK'),
      insideStatus: inside.status,
      insideWhich: insideWhich.stdout.trim().slice(0, 300),
      auditRows: existsSync(join(brokerFs, 'operations', 'audit.jsonl')) ? readFileSync(join(brokerFs, 'operations', 'audit.jsonl'), 'utf8').trim().split('\n').slice(-3).join('|').slice(0, 500) : null,
      insideStdout: inside.stdout.trim().slice(0, 300),
      insideStderr: inside.stderr.trim().slice(0, 300),
      hostPid,
      hostRefused: !host.ok && (host.error?.code === 'peer_not_in_container' || host.error?.code === 'peer_uid_mismatch'),
      hostCode: host.ok ? null : host.error?.code ?? null,
      secondContainerRefused: secondRefused,
      secondDeliveryStatus,
      secondInsideStatus,
      secondInsideStderr,
      forgedUidRejected: !forged.ok && forged.code === 'peer_uid_mismatch',
      forgedPidRejected: !forgedPid.ok && forgedPid.code === 'peer_not_in_container',
    }
  } finally {
    await broker.stop().catch(() => undefined)
    for (const id of [firstId, secondId]) if (id) {
      try { await docker(['rm', '-f', id]) } catch { /* cleanup */ }
    }
    for (const name of names) {
      try { await docker(['rm', '-f', name]) } catch { /* cleanup */ }
    }
    rmSync(socketRoot, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// AC-46 - peak temp-dir bytes, full thin-bundle pipeline, over-limit pack, leader/child scope
// ---------------------------------------------------------------------------

async function ac46(): Promise<Record<string, unknown>> {
  const missing = systemdPrerequisites()
  if (missing) return prerequisiteMissing(missing)
  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac46-'))
  const liveScopes: string[] = []
  try {
    // 1. Full thin-bundle pipeline: thin bundle whose prerequisite is only in the mirror; sample the
    // aggregate temp-dir size continuously from stream start through cleanup.
    const fixture = createFixture(join(root, 'fixture'), { files: AC46_FIXTURE_FILES, fileBytes: AC46_FIXTURE_FILE_BYTES, random: true })
    const tmpRoot = join(root, 'harness', 'broker-fs', 'assignment-1', 'work', 'tmp')
    let pushState: { bundleAbsent: boolean; objectFiles: string[] } | undefined
    let peakBytes = 0
    let peakAtGitBoundaryBytes = 0
    let samples = 0
    // Every host Git invocation is in-process, so sampling right after it completes (plus a 10 ms
    // timer and the stage boundaries) catches the peak at the end of bundle import, when the
    // incoming bundle, the imported pack and its index all exist at once.
    const sample = (): number => {
      let bytes = 0
      try { bytes = directoryBytes(tmpRoot) } catch { /* absent */ }
      samples++
      if (bytes > peakBytes) peakBytes = bytes
      return bytes
    }
    const harness = await createHarness({
      root: join(root, 'harness'), remoteUrl: fixture.remote,
      onGit: ({ argv }) => {
        const bytes = sample()
        if (bytes > peakAtGitBoundaryBytes) peakAtGitBoundaryBytes = bytes
        if (!argv.includes('push')) return
        const directories = tempDirEntries(tmpRoot)
        const repo = directories.map(directory => join(directory, 'repo.git')).find(candidate => existsSync(candidate))
        pushState = {
          bundleAbsent: directories.every(directory => !existsSync(join(directory, 'incoming.bundle'))),
          objectFiles: repo ? listFiles(join(repo, 'objects')) : [],
        }
      },
      onStage: () => { sample() },
    })
    let pipeline: Record<string, unknown>
    try {
      const fetch = await harness.request({ op: 'git.fetch' })
      if (!fetch.ok) throw new Error(`git.fetch failed: ${JSON.stringify(fetch)}`)
      const bundlePath = thinBundle(fixture, join(root, 'push.bundle'))
      const bundleBytes = readFileSync(bundlePath)
      const timer = setInterval(sample, AC46_SAMPLING_INTERVAL_MS)
      sample()
      let push: BrokerResponse
      try {
        push = await harness.request({ op: 'git.push', refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }], bundleBytes: bundleBytes.length }, bundleBytes)
      } finally {
        clearInterval(timer)
      }
      sample()
      const objectFiles = pushState?.objectFiles ?? []
      pipeline = {
        fetchOk: fetch.ok,
        pushOk: push.ok,
        pushExitCode: push.exitCode ?? null,
        remoteBranchCreated: remoteBranchOid(fixture.remote) === fixture.head,
        fixtureFiles: AC46_FIXTURE_FILES,
        fixtureFileMiB: AC46_FIXTURE_FILE_BYTES / MiB,
        bundleBytes: bundleBytes.length,
        bundleMiB: bundleBytes.length / MiB,
        samples,
        samplingIntervalMs: AC46_SAMPLING_INTERVAL_MS,
        peakBytes,
        peakMiB: peakBytes / MiB,
        peakAtGitBoundaryBytes,
        peakAtGitBoundaryMiB: peakAtGitBoundaryBytes / MiB,
        peakMeasurement: 'sampled: 10 ms timer + after every host Git invocation + stage boundaries',
        onlyPackAndIdx: objectFiles.length > 0 && objectFiles.every(file => file === 'info/alternates' || /^pack\/[^/]+\.(pack|idx)$/.test(file)),
        noLooseOrRev: !objectFiles.some(file => file.endsWith('.rev') || /^[0-9a-f]{2}\//.test(file)),
        bundleAbsentBeforePush: pushState?.bundleAbsent === true,
        tempEntriesAfter: tempDirEntries(tmpRoot).length,
      }
    } finally {
      await harness.close().catch(() => undefined)
    }

    // 2. Over-limit pack: lower the gate's RLIMIT_FSIZE to 64 KiB and push a 256 KiB random file.
    // The kernel stops the pack write (EFBIG), Git reports "File too large", the broker refuses and
    // leaves no temp data, no pack and no remote branch.
    const overFixture = createFixture(join(root, 'over-fixture'), { files: 1, fileBytes: 256 * 1024, random: true })
    const overHarness = await createHarness({
      root: join(root, 'over-harness'), remoteUrl: overFixture.remote,
      gateLimits: { ...DEFAULT_SCOPE_LIMITS, fileSizeBytes: 64 * 1024 },
    })
    let overLimit: Record<string, unknown>
    try {
      const overFetch = await overHarness.request({ op: 'git.fetch' })
      if (!overFetch.ok) throw new Error(`over git.fetch failed: ${JSON.stringify(overFetch)}`)
      const overBundle = thinBundle(overFixture, join(root, 'over.bundle'))
      const overBytes = readFileSync(overBundle)
      const overResponse = await overHarness.request({ op: 'git.push', refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }], bundleBytes: overBytes.length }, overBytes)
      const overTmpRoot = join(root, 'over-harness', 'broker-fs', 'assignment-1', 'work', 'tmp')
      const overMessage = overResponse.error?.message ?? ''
      overLimit = {
        refused: overResponse.ok === false,
        errorCode: overResponse.error?.code ?? null,
        efbig: overResponse.error?.code === 'bundle_too_large' || /File too large|EFBIG|SIGXFSZ|signal 25/i.test(overMessage),
        message: overMessage,
        tempEntries: tempDirEntries(overTmpRoot).length,
        packFiles: listFiles(overTmpRoot).filter(file => file.endsWith('.pack')).length,
        remoteBranchAbsent: remoteBranchOid(overFixture.remote) === undefined,
      }
    } finally {
      await overHarness.close()
    }

    // 3. Leader-exits-child-alive and restart while the child is alive.
    // 3a. A Git operation whose scope cannot be confirmed empty keeps reserve, temp data, record and
    // blocks admission.
    const keepFixture = createFixture(join(root, 'keep-fixture'), { files: 3 })
    let verdict: TerminationVerdict = { state: 'running', detail: 'descendant still running' }
    const keepHarness = await createHarness({
      root: join(root, 'keep-harness'), remoteUrl: keepFixture.remote,
      terminationVerdict: () => verdict, terminationDelayMs: 1,
    })
    let reservationKept: Record<string, unknown>
    try {
      // A full bundle needs no mirror, so the failure comes from the unconfirmed scope itself.
      const keepBundle = fullBundle(keepFixture, join(root, 'keep.bundle'))
      const keepBytes = readFileSync(keepBundle)
      const keepResponse = await keepHarness.request({ op: 'git.push', refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }], bundleBytes: keepBytes.length }, keepBytes)
      const keepRecords = keepHarness.records.scan().records.filter(record => record.kind === 'git.push')
      const keepTmpRoot = join(root, 'keep-harness', 'broker-fs', 'assignment-1', 'work', 'tmp')
      const keepOp = keepRecords[0]
      const sweepWhileAlive = await sweepOperations({
        records: keepHarness.records, brokerFs: keepHarness.brokerFs, quarantineRoot: join(keepHarness.brokerFs, 'quarantine'),
        instanceId: 'restarted-instance', brokerPid: process.pid, brokerStarttime: 'live',
        confirmTermination: async () => verdict, killUnit: async () => undefined, report: () => undefined,
      })
      reservationKept = {
        code: keepResponse.error?.code ?? null,
        recordState: keepOp?.state ?? null,
        tempEntries: tempDirEntries(keepTmpRoot).length,
        activeOperations: keepHarness.capacity.activeOperations,
        activeDiskMiB: keepHarness.capacity.activeDiskBytes / MiB,
        degraded: keepHarness.capacity.blockedReason !== undefined,
        remoteBranchAbsent: remoteBranchOid(keepFixture.remote) === undefined,
        sweepWhileAliveKept: keepOp !== undefined && sweepWhileAlive.kept.includes(keepOp.opId),
        tempRetainedAfterSweep: tempDirEntries(keepTmpRoot).length >= 1,
      }
    } finally {
      verdict = { state: 'terminated' }
      await keepHarness.close().catch(() => undefined)
    }

    // 3b. Restart while a real descendant is alive: a new WorkerSandboxes runs the startup sweep,
    // must keep the data (degraded), and must not unblock new sandboxes. After the child ends, the
    // next startup sweep removes the data and unblocks.
    const childUnit = `dsh-git-c2-child-${process.pid}-${Date.now()}.scope`
    liveScopes.push(childUnit)
    const childPidFile = join(root, 'child.pid')
    const realGate = new ScopeRunner({
      systemdRunPath: '/usr/bin/systemd-run', systemctlPath: '/usr/bin/systemctl', gatePath,
      controlDirectory: mkdtempSync(join(root, 'gate-')), runtimeDirectory: `/run/user/${uid}`,
    })
    const childResult = await realGate.runGit({
      unit: childUnit, gitPath: '/bin/sh',
      gitArgs: ['-c', `sleep 60 & echo $! > ${JSON.stringify(childPidFile)}; echo LEADER-DONE`],
      env: { HOME: root, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C' }, cwd: root,
    })
    const restartBrokerFs = join(root, 'restart-harness', 'broker-fs')
    const restartSocketRoot = join(root, 'restart-harness', 'run')
    const restartTemp = join(restartBrokerFs, 'assignment-1', 'work', 'tmp', 'ac46-live-child')
    mkdirSync(restartTemp, { recursive: true, mode: 0o700 })
    writeFileSync(join(restartTemp, 'data'), 'must-survive')
    const restartRecords = new OperationRecords(join(restartBrokerFs, 'operations'))
    const processState = readProcessState(process.pid, path => readFileSync(path, 'utf8'))
    const started = processState !== 'gone' && processState !== 'unreadable' ? processState.starttime : '0'
    const now = new Date().toISOString()
    restartRecords.create({
      version: 1, opId: 'ac46-live-child', kind: 'git.push', assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1,
      // Same process but a different instanceId: simulates a service restart.
      instanceId: 'previous-instance', brokerPid: process.pid, brokerStarttime: started,
      // The unit in the record is not the live scope; killScope must not kill our live child, while
      // confirmTermination still sees the live cgroup through the recorded path.
      unit: `dsh-git-ac46-record-only-${process.pid}.scope`,
      gatePid: childResult.leaderPid, gateStarttime: childResult.leaderStarttime, cgroupPath: childResult.cgroupPath,
      tempDirectory: restartTemp, state: 'running', createdAt: now, updatedAt: now,
    })
    const createService = (instanceId: string) => createWorkerSandboxes({
      root: join(root, 'restart-harness'), brokerFs: restartBrokerFs, socketRoot: restartSocketRoot, instanceId,
    })
    const restarted = createService('restarted-while-alive')
    let restartWhileAlive: Record<string, unknown>
    let afterChildEnds: Record<string, unknown>
    try {
      await restarted.start()
      let ensureRefused: string | null = null
      try { await restarted.ensure({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 }) } catch (error) { ensureRefused = error instanceof Error ? error.message : String(error) }
      restartWhileAlive = {
        degraded: restarted.degradedReason !== undefined,
        degradedReason: restarted.degradedReason ?? null,
        tempExists: existsSync(join(restartTemp, 'data')),
        recordState: restartRecords.get('ac46-live-child')?.state ?? null,
        ensureRefused: ensureRefused !== null && /degraded/i.test(ensureRefused),
      }
      // End the child: kill the live scope and wait until it is confirmed terminated.
      await realGate.killScope(childUnit)
      for (let attempt = 0; attempt < 100; attempt++) {
        const state = await realGate.confirmTermination(childResult)
        if (state.state === 'terminated') break
        await sleep(100)
      }
      const restartedAfter = createService('restarted-after-child')
      await restartedAfter.start()
      afterChildEnds = {
        degraded: restartedAfter.degradedReason !== undefined,
        tempExists: existsSync(join(restartTemp, 'data')),
        recordsLeft: restartRecords.scan().records.length,
      }
    } finally {
      try {
        const pid = Number(readFileSync(childPidFile, 'utf8').trim())
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL')
      } catch { /* already gone */ }
      await realGate.killScope(childUnit).catch(() => undefined)
    }

    return {
      outcome: 'ok',
      pipeline,
      overLimit,
      reservationKept,
      restartWhileAlive,
      afterChildEnds,
    }
  } finally {
    for (const unit of liveScopes) {
      try { execFileSync('/usr/bin/systemctl', ['--user', 'kill', '--kill-whom=all', unit], { stdio: 'ignore' }) } catch { /* gone */ }
      try { execFileSync('/usr/bin/systemctl', ['--user', 'stop', unit], { stdio: 'ignore' }) } catch { /* gone */ }
    }
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// AC-48 - object caps: pre-import header, spoofed pack header, post-import count
// ---------------------------------------------------------------------------

async function ac48(): Promise<Record<string, unknown>> {
  const missing = systemdPrerequisites()
  if (missing) return prerequisiteMissing(missing)
  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac48-'))
  try {
    // 1. Six-object bundle (commit + tree + 4 blobs) under a pre-import cap of five.
    const f1 = createFixture(join(root, 'f1'), { files: 4 })
    const spawn1: string[][] = []
    const h1 = await createHarness({ root: join(root, 'h1'), remoteUrl: f1.remote, maxPackObjects: 5, spawnLog: spawn1 })
    let preImport: Record<string, unknown>
    try {
      const fetch = await h1.request({ op: 'git.fetch' })
      if (!fetch.ok) throw new Error(`git.fetch failed: ${JSON.stringify(fetch)}`)
      const bundle = thinBundle(f1, join(root, 'b1.bundle'))
      const bytes = readFileSync(bundle)
      const before = spawn1.length
      const response = await h1.request({ op: 'git.push', refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }], bundleBytes: bytes.length }, bytes)
      const tmpRoot = join(h1.brokerFs, 'assignment-1', 'work', 'tmp')
      preImport = {
        ok: response.ok,
        code: response.error?.code ?? null,
        gitSpawns: spawn1.length - before,
        tempEntries: tempDirEntries(tmpRoot).length,
        packFiles: listFiles(tmpRoot).filter(file => file.endsWith('.pack')).length,
        remoteBranchExists: remoteBranchOid(f1.remote) !== undefined,
        auditDenied: h1.auditRows().some(row => row.assignmentId === 'assignment-1' && row.op === 'git.push' && row.result === 'deny' && row.code === 'bundle_too_many_objects'),
      }
    } finally {
      await h1.close()
    }

    // 2. Spoofed pack header (object count lowered to 1): Git must refuse it.
    const f2 = createFixture(join(root, 'f2'), { files: 4 })
    const h2 = await createHarness({ root: join(root, 'h2'), remoteUrl: f2.remote })
    let spoof: Record<string, unknown>
    try {
      const fetch = await h2.request({ op: 'git.fetch' })
      if (!fetch.ok) throw new Error(`git.fetch failed: ${JSON.stringify(fetch)}`)
      const bundle = thinBundle(f2, join(root, 'b2.bundle'))
      const bytes = readFileSync(bundle)
      const pack = bytes.indexOf(Buffer.from('PACK', 'latin1'))
      if (pack === -1) throw new Error('the bundle has no PACK header')
      bytes.writeUInt32BE(1, pack + 8)
      writeFileSync(bundle, bytes)
      const response = await h2.request({ op: 'git.push', refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }], bundleBytes: bytes.length }, bytes)
      spoof = {
        ok: response.ok,
        code: response.error?.code ?? null,
        remoteBranchExists: remoteBranchOid(f2.remote) !== undefined,
        auditDenied: h2.auditRows().some(row => row.assignmentId === 'assignment-1' && row.op === 'git.push' && row.result === 'deny' && row.code === 'bundle_invalid'),
      }
    } finally {
      await h2.close()
    }

    // 3. Low post-import cap with more trees/blobs than the cap (pack header under its own cap).
    const f3 = createFixture(join(root, 'f3'), { files: 7 })
    const spawn3: string[][] = []
    const h3 = await createHarness({ root: join(root, 'h3'), remoteUrl: f3.remote, maxObjects: 5, maxPackObjects: 1000, spawnLog: spawn3 })
    let postImport: Record<string, unknown>
    try {
      const fetch = await h3.request({ op: 'git.fetch' })
      if (!fetch.ok) throw new Error(`git.fetch failed: ${JSON.stringify(fetch)}`)
      const bundle = thinBundle(f3, join(root, 'b3.bundle'))
      const bytes = readFileSync(bundle)
      const before = spawn3.length
      const response = await h3.request({ op: 'git.push', refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }], bundleBytes: bytes.length }, bytes)
      postImport = {
        ok: response.ok,
        code: response.error?.code ?? null,
        gitSpawned: spawn3.length - before > 0,
        remoteBranchExists: remoteBranchOid(f3.remote) !== undefined,
        auditDenied: h3.auditRows().some(row => row.assignmentId === 'assignment-1' && row.op === 'git.push' && row.result === 'deny' && row.code === 'bundle_too_many_objects'),
      }
    } finally {
      await h3.close()
    }

    return { outcome: 'ok', preImport, spoof, postImport }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// AC-49 - concurrent Assignments: retained reservation, then failed cleanup
// ---------------------------------------------------------------------------

async function ac49(): Promise<Record<string, unknown>> {
  const missing = systemdPrerequisites()
  if (missing) return prerequisiteMissing(missing)
  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac49-'))
  try {
    const brokerFs = join(root, 'broker-fs')
    mkdirSync(brokerFs, { recursive: true, mode: 0o700 })
    const capacity = new SandboxCapacity({
      memTotal: () => 16 * GiB, memAvailable: () => 12 * GiB, freeBytes: () => 1000 * MiB, mirrorFuture: () => 0,
    })
    const records = new OperationRecords(join(brokerFs, 'operations'))
    const audit = new BrokerAudit(join(brokerFs, 'operations'))
    const fixture = createFixture(join(root, 'fixture'), { files: 4 })
    let signalImported!: () => void
    const imported = new Promise<void>(resolveSignal => { signalImported = resolveSignal })
    let releaseFirst!: () => void
    const gateFirst = new Promise<void>(resolveGate => { releaseFirst = resolveGate })
    const first = await createHarness({
      root: join(root, 'first'), brokerFs, capacity, records, audit, remoteUrl: fixture.remote,
      assignmentId: 'assignment-a', ticketId: 'ticket-a',
      onStage: async (stage) => {
        if (stage !== 'imported') return
        signalImported()
        await gateFirst
      },
    })
    const spawnSecond: string[][] = []
    const second = await createHarness({
      root: join(root, 'second'), brokerFs, capacity, records, audit, remoteUrl: fixture.remote,
      assignmentId: 'assignment-b', ticketId: 'ticket-b', spawnLog: spawnSecond,
    })
    let failedCleanup: Record<string, unknown>
    try {
      const fetch = await first.request({ op: 'git.fetch' })
      if (!fetch.ok) throw new Error(`git.fetch failed: ${JSON.stringify(fetch)}`)
      const bundle = thinBundle(fixture, join(root, 'push.bundle'))
      const bytes = readFileSync(bundle)
      const firstPush = first.request({ op: 'git.push', refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }], bundleBytes: bytes.length }, bytes)
      await waitWithTimeout(imported, 60_000, 'the first push never reached the imported stage')
      const pausedState = {
        activeOps: capacity.activeOperations,
        diskReservedMiB: capacity.activeDiskBytes / MiB,
        tempBytesPositive: tempDirEntries(join(brokerFs, 'assignment-a', 'work', 'tmp')).some(directory => directoryBytes(directory) > 0),
      }
      const spawnsBeforeSecond = spawnSecond.length
      const secondResponse = await second.request({ op: 'git.push', refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }], bundleBytes: bytes.length }, bytes)
      const secondRefused = {
        ok: secondResponse.ok,
        code: secondResponse.error?.code ?? null,
        gitSpawns: spawnSecond.length - spawnsBeforeSecond,
        tempEntries: tempDirEntries(join(brokerFs, 'assignment-b', 'work', 'tmp')).length,
      }
      releaseFirst()
      const firstResponse = await firstPush
      const firstCompleted = {
        ok: firstResponse.ok,
        exitCode: firstResponse.exitCode ?? null,
        tempEntries: tempDirEntries(join(brokerFs, 'assignment-a', 'work', 'tmp')).length,
        activeOps: capacity.activeOperations,
        remoteBranchExists: remoteBranchOid(fixture.remote) === fixture.head,
      }
      // Failed cleanup: an operation whose scope cannot be confirmed terminated must keep its
      // data and reservation, stay quarantined and put the broker into degraded mode.
      const third = await createHarness({
        root: join(root, 'third'), brokerFs, capacity, records, audit, remoteUrl: fixture.remote,
        assignmentId: 'assignment-c', ticketId: 'ticket-c',
        terminationVerdict: { state: 'running', detail: 'descendant still running' }, terminationDelayMs: 1,
      })
      try {
        const thirdResponse = await third.request({ op: 'git.push', refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }], bundleBytes: bytes.length }, bytes)
        const thirdRecords = records.scan().records.filter(record => record.assignmentId === 'assignment-c')
        failedCleanup = {
          code: thirdResponse.error?.code ?? null,
          recordState: thirdRecords[0]?.state ?? null,
          tempEntries: tempDirEntries(join(brokerFs, 'assignment-c', 'work', 'tmp')).length,
          reservationHeld: capacity.activeOperations >= 1,
          degraded: capacity.blockedReason !== undefined,
        }
      } finally {
        await third.close()
      }
      return { outcome: 'ok', pausedState, secondRefused, firstCompleted, failedCleanup }
    } finally {
      releaseFirst()
      await first.close().catch(() => undefined)
      await second.close().catch(() => undefined)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// AC-50 - ENOSPC on record create/update and on quarantine; recordless leftovers
// ---------------------------------------------------------------------------

const enospc = (): Error => {
  const error = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException
  error.code = 'ENOSPC'
  return error
}

async function ac50(): Promise<Record<string, unknown>> {
  const missing = systemdPrerequisites()
  if (missing) return prerequisiteMissing(missing)
  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac50-'))
  try {
    // 1. ENOSPC on record create: refused, no temp data, no reservation, broker keeps serving.
    const f1 = createFixture(join(root, 'f1'), { files: 3 })
    const brokerFs1 = join(root, 'broker-fs-1')
    mkdirSync(brokerFs1, { recursive: true, mode: 0o700 })
    let failCreate = true
    const records1 = new OperationRecords(join(brokerFs1, 'operations'), {
      beforeWrite: (action) => { if (action === 'create' && failCreate) throw enospc() },
    })
    const capacity1 = new SandboxCapacity({ memTotal: () => 8 * GiB, memAvailable: () => 6 * GiB, freeBytes: () => 10 * GiB, mirrorFuture: () => 0 })
    const h1 = await createHarness({ root: join(root, 'h1'), brokerFs: brokerFs1, records: records1, audit: new BrokerAudit(join(brokerFs1, 'operations')), capacity: capacity1, remoteUrl: f1.remote })
    let createFailure: Record<string, unknown>
    try {
      const bundle = fullBundle(f1, join(root, 'f1.bundle'))
      const bytes = readFileSync(bundle)
      const refused = await h1.request({ op: 'git.push', refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }], bundleBytes: bytes.length }, bytes)
      createFailure = {
        ok: refused.ok,
        code: refused.error?.code ?? null,
        tempEntries: tempDirEntries(join(brokerFs1, 'assignment-1', 'work', 'tmp')).length,
        activeOps: capacity1.activeOperations,
      }
      failCreate = false
      const next = await h1.request({ op: 'git.push', refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }], bundleBytes: bytes.length }, bytes)
      createFailure.brokerStillServes = next.ok
    } finally {
      await h1.close()
    }

    // 2. ENOSPC on record update: refused before any Git child, no temp data, no reservation.
    const f2 = createFixture(join(root, 'f2'), { files: 3 })
    const brokerFs2 = join(root, 'broker-fs-2')
    mkdirSync(brokerFs2, { recursive: true, mode: 0o700 })
    const spawn2: string[][] = []
    const records2 = new OperationRecords(join(brokerFs2, 'operations'), {
      beforeWrite: (action) => { if (action === 'update') throw enospc() },
    })
    const capacity2 = new SandboxCapacity({ memTotal: () => 8 * GiB, memAvailable: () => 6 * GiB, freeBytes: () => 10 * GiB, mirrorFuture: () => 0 })
    const h2 = await createHarness({ root: join(root, 'h2'), brokerFs: brokerFs2, records: records2, audit: new BrokerAudit(join(brokerFs2, 'operations')), capacity: capacity2, remoteUrl: f2.remote, spawnLog: spawn2 })
    let updateFailure: Record<string, unknown>
    try {
      const bundle = fullBundle(f2, join(root, 'f2.bundle'))
      const bytes = readFileSync(bundle)
      const refused = await h2.request({ op: 'git.push', refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }], bundleBytes: bytes.length }, bytes)
      updateFailure = {
        ok: refused.ok,
        code: refused.error?.code ?? null,
        gitSpawns: spawn2.length,
        tempEntries: tempDirEntries(join(brokerFs2, 'assignment-1', 'work', 'tmp')).length,
        activeOps: capacity2.activeOperations,
        records: records2.scan().records.length,
      }
    } finally {
      await h2.close()
    }

    // 3. Quarantine failure: the leftover is retained, the real WorkerSandboxes startup sweep blocks
    // admission (degraded) and refuses a new sandbox/Git start without calling Docker or starting a
    // broker. Removing the obstacle lets the next startup sweep quarantine the leftover with its
    // content preserved; a further restart after operator review unblocks.
    const brokerFs3 = join(root, 'broker-fs-3')
    mkdirSync(brokerFs3, { recursive: true, mode: 0o700 })
    const orphan = join(brokerFs3, 'assignment-1', 'work', 'tmp', 'leftover')
    mkdirSync(orphan, { recursive: true, mode: 0o700 })
    writeFileSync(join(orphan, 'data.txt'), 'kept-data')
    const quarantineRoot = join(brokerFs3, 'quarantine')
    // A regular file where the quarantine directory must be makes the quarantine rename fail.
    writeFileSync(quarantineRoot, 'blocks quarantine creation')
    const serviceRoot = join(root, 'sandbox-service')
    const socketRoot = join(serviceRoot, 'run')
    const dockerMarker = join(serviceRoot, 'docker-called')
    const dockerScript = join(serviceRoot, 'docker-fake')
    mkdirSync(serviceRoot, { recursive: true, mode: 0o700 })
    writeFileSync(dockerScript, `#!/bin/sh\ntouch ${JSON.stringify(dockerMarker)}\nexit 1\n`, { mode: 0o755 })
    const reports: string[] = []
    const degradedService = createWorkerSandboxes({ root: serviceRoot, brokerFs: brokerFs3, socketRoot,
      instanceId: 'ac50-degraded', dockerBinary: dockerScript, report: message => { reports.push(message) } })
    await degradedService.start()
    let ensureError: string | undefined
    try {
      await degradedService.ensure({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 })
    } catch (error) { ensureError = error instanceof Error ? error.message : String(error) }
    const quarantineFailure = {
      degraded: degradedService.degradedReason !== undefined,
      degradedReason: degradedService.degradedReason ?? null,
      ensureRefused: ensureError !== undefined && /degraded/i.test(ensureError),
      leftoverRetained: existsSync(join(orphan, 'data.txt')),
      brokerSocketAbsent: !existsSync(join(socketRoot, 'assignment-1', 'socket', 'broker.sock')),
      dockerNotCalled: !existsSync(dockerMarker),
      reportsQuarantineFailure: reports.some(message => /could not be quarantined/i.test(message)),
    }
    // The operator removes the obstacle; the next startup sweep quarantines the leftover.
    rmSync(quarantineRoot, { force: true })
    const quarantiningService = createWorkerSandboxes({ root: serviceRoot, brokerFs: brokerFs3, socketRoot,
      instanceId: 'ac50-quarantined', dockerBinary: dockerScript })
    await quarantiningService.start()
    const quarantinedDirectories = existsSync(quarantineRoot) ? readdirSync(quarantineRoot) : []
    const preserved = quarantinedDirectories.some(name => existsSync(join(quarantineRoot, name, 'data.txt'))
      && readFileSync(join(quarantineRoot, name, 'data.txt'), 'utf8') === 'kept-data')
    const afterQuarantineSweep = {
      // Anything quarantined at startup keeps admission blocked until a later clean start.
      degraded: quarantiningService.degradedReason !== undefined,
      tempRemoved: !existsSync(orphan),
      quarantinedEntries: quarantinedDirectories.length,
      quarantinedContentPreserved: preserved,
    }
    // A further restart after the operator has seen the quarantined data has a clean sweep.
    const cleanService = createWorkerSandboxes({ root: serviceRoot, brokerFs: brokerFs3, socketRoot,
      instanceId: 'ac50-clean', dockerBinary: dockerScript })
    await cleanService.start()
    let cleanEnsureError: string | undefined
    try {
      await cleanService.ensure({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 })
    } catch (error) { cleanEnsureError = error instanceof Error ? error.message : String(error) }
    const afterOperatorReview = {
      degraded: cleanService.degradedReason !== undefined,
      // Without a Ticket in the fake store, ensure reaches the Ticket check (not the degraded refusal).
      ensureNotDegraded: cleanEnsureError !== undefined && !/degraded/i.test(cleanEnsureError),
      quarantineStillPreserved: existsSync(quarantineRoot) && readdirSync(quarantineRoot).length >= 1,
    }

    return { outcome: 'ok', createFailure, updateFailure, quarantineFailure, afterQuarantineSweep, afterOperatorReview }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// AC-51 - admission arithmetic, equality, bavail, record after refusal
// ---------------------------------------------------------------------------

async function ac51(): Promise<Record<string, unknown>> {
  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac51-'))
  try {
    const requiredDisk = 384 * MiB + 256 * MiB + 64 * MiB
    const base = { memTotal: 8 * GiB, memAvailable: 6 * GiB }
    const twoMirrorsNoActive = decideAdmission({ ...base, activeOperations: 0, activeMemoryBytes: 0, activeDiskBytes: 0,
      mirrorFuture: 2 * 256 * MiB, freeBytes: 1536 * MiB }).admitted
    const twoMirrorsOneActive = decideAdmission({ ...base, activeOperations: 1, activeMemoryBytes: 1 * GiB,
      activeDiskBytes: 384 * MiB, mirrorFuture: 2 * 256 * MiB, freeBytes: 1536 * MiB }).admitted
    const equalityRefused = decideAdmission({ ...base, activeOperations: 0, activeMemoryBytes: 0, activeDiskBytes: 0,
      mirrorFuture: 0, freeBytes: requiredDisk }).admitted === false
    const oneBlockMoreAdmitted = decideAdmission({ ...base, activeOperations: 0, activeMemoryBytes: 0, activeDiskBytes: 0,
      mirrorFuture: 0, freeBytes: requiredDisk + 4096 }).admitted === true
    const directStatfs = statfsSync(root)
    const probes = SandboxCapacity.hostProbes(root, () => 0)
    const freeBytesEqualsBavailTimesBsize = probes.freeBytes() === directStatfs.bavail * directStatfs.bsize

    const capacity = new SandboxCapacity({
      memTotal: () => 8 * GiB, memAvailable: () => 6 * GiB, freeBytes: () => 1536 * MiB, mirrorFuture: () => 512 * MiB,
    })
    let firstOpAdmitted = true
    try { capacity.reserveOperation('op-1') } catch { firstOpAdmitted = false }
    let secondOpRefused = false
    try { capacity.reserveOperation('op-2') } catch (error) { secondOpRefused = error instanceof ResourceBudgetError && /disk not available/.test(error.message) }
    capacity.releaseOperation('op-1')

    // A record can still be written after an exact-full refusal (bookkeeping reserve).
    const records = new OperationRecords(join(root, 'operations'))
    const tight = new SandboxCapacity({ memTotal: () => 8 * GiB, memAvailable: () => 6 * GiB, freeBytes: () => requiredDisk, mirrorFuture: () => 0 })
    let refused = false
    try { tight.reserveOperation('op-x') } catch { refused = true }
    let recordWritableAfterRefusal = false
    try {
      records.create({ version: 1, opId: 'op-x', kind: 'git.push', assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1,
        instanceId: 'acceptance', brokerPid: process.pid, brokerStarttime: '12345', state: 'running', createdAt: 'x', updatedAt: 'x' })
      recordWritableAfterRefusal = existsSync(join(root, 'operations', 'op-x.json'))
      records.remove('op-x')
    } catch { recordWritableAfterRefusal = false }

    return {
      outcome: 'ok', refused, firstOpAdmitted, secondOpRefused, twoMirrorsNoActive, twoMirrorsOneActive,
      equalityRefused, oneBlockMoreAdmitted, freeBytesEqualsBavailTimesBsize, recordWritableAfterRefusal,
      bavailBytes: directStatfs.bavail * directStatfs.bsize, bfreeBytes: directStatfs.bfree * directStatfs.bsize,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// AC-52 - real container with the real U15 image (prerequisites required)
// ---------------------------------------------------------------------------

async function ac52(): Promise<Record<string, unknown>> {
  // Host-side BROKER_FS controls always run; the container checks need rootless Docker, a
  // provisioned BROKER_FS mount and the digest-pinned U15 image.
  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac52-'))
  try {
    const marker = join(root, 'docker-called')
    const dockerScript = join(root, 'docker-fake')
    writeFileSync(dockerScript, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 })
    const probeService = (brokerFs: string, brokerFsBytes?: number) => {
      const stateDirectory = join(root, 'state')
      mkdirSync(stateDirectory, { recursive: true })
      const config = resolveSandboxConfig(SandboxConfigSchema.parse({
        enabled: true, brokerFs, socketRoot: join(root, 'run'),
        image: `worker@sha256:${'a'.repeat(64)}`,
        bootstrapPath: join(root, 'bootstrap'), bootstrapDigest: 'b'.repeat(64),
        helperPath: join(root, 'helper'), gatePath: join(root, 'gate'),
        gitPath: join(root, 'git'), dockerBinary: dockerScript,
        ...brokerFsBytes !== undefined ? { brokerFsBytes } : {},
      }), stateDirectory)
      for (const path of [config.bootstrapPath, config.helperPath, config.gatePath, config.gitPath, config.dockerBinary]) writeFileSync(path, 'x')
      const machine = {
        stateDir: stateDirectory, sandbox: config,
        promptMaxChars: { get: () => 100000 }, admissionContextMaxPages: { get: () => 10 }, admissionContextTimeoutMs: { get: () => 15000 },
      } as unknown as Machine
      const store = { get: () => undefined, set: () => undefined, delete: () => undefined, keys: () => [], atomic: <T,>(operation: () => T): T => operation() }
      return new WorkerSandboxes(new Context(), {
        machine, store: store as never, environment: () => [], deployment: () => ({} as never),
        systemdAvailable: () => true, instanceId: 'ac52-probe', report: () => undefined,
      })
    }
    const startError = async (brokerFs: string, brokerFsBytes?: number): Promise<string | undefined> => {
      try {
        await probeService(brokerFs, brokerFsBytes).start()
        return undefined
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    }
    const missingError = await startError(join(root, 'does-not-exist'))
    const missingMountRefused = missingError !== undefined && /ENOENT|does-not-exist/.test(missingError) && !existsSync(marker)
    const plainDirectory = join(root, 'plain-directory')
    mkdirSync(plainDirectory, { mode: 0o700 })
    const sameDeviceError = await startError(plainDirectory)
    const sameDeviceRefused = sameDeviceError !== undefined && /not a separate filesystem mount/.test(sameDeviceError) && !existsSync(marker)
    const insecureDirectory = join(root, 'insecure-directory')
    mkdirSync(insecureDirectory, { mode: 0o700 })
    chmodSync(insecureDirectory, 0o755)
    const wrongModeError = await startError(insecureDirectory)
    const wrongModeRefused = wrongModeError !== undefined && /expected 700/.test(wrongModeError) && !existsSync(marker)
    const hostChecks = { missingMountRefused, sameDeviceRefused, wrongModeRefused, missingError, sameDeviceError, wrongModeError }

    const brokerFs = process.env.DSH_C2_BROKER_FS ?? ''
    const image = process.env.DSH_C2_U15_IMAGE ?? ''
    const imageDigestPinned = image !== '' && isDigestPinnedImage(image)
    if (image !== '' && !imageDigestPinned) {
      return {
        outcome: 'error', error: `DSH_C2_U15_IMAGE must be pinned by an immutable digest (<image>@sha256:<64 hex>), got ${JSON.stringify(image)}`,
        imageDigestPinned: false, imageId: null, repoDigests: [], hostChecks,
      }
    }
    const dockerHost = process.env.DSH_C2_DOCKER_HOST ?? process.env.DOCKER_HOST ?? `unix:///run/user/${uid}/docker.sock`
    const dockerBinary = process.env.DSH_C2_DOCKER_BINARY ?? '/usr/bin/docker'
    const docker = (args: string[]) => spawnSync(dockerBinary, ['--host', dockerHost, ...args], { encoding: 'utf8', timeout: 120_000 })
    const dockerVersion = docker(['version', '--format', '{{.Server.Version}}'])
    const rootlessDockerAvailable = dockerVersion.status === 0 && dockerVersion.stdout.trim() !== ''
    const missing: string[] = []
    if (brokerFs === '' || !existsSync(brokerFs)) missing.push('DSH_C2_BROKER_FS set to a provisioned BROKER_FS mount')
    if (image === '') missing.push('DSH_C2_U15_IMAGE set to the digest-pinned U15 image')
    if (!rootlessDockerAvailable) missing.push(`rootless Docker reachable at ${dockerHost}`)
    if (missing.length > 0) return { outcome: 'prerequisite-missing', missing: missing.join('; '), hostChecks, imageDigestPinned }

    // The pinned reference must resolve to a local image before anything runs; record its image
    // id and repository digests as part of the evidence.
    const imageInspect = docker(['image', 'inspect', image, '--format', '{{.Id}}'])
    const imageId = imageInspect.status === 0 ? imageInspect.stdout.trim() : ''
    if (imageId === '') {
      return {
        outcome: 'error', error: `Cannot resolve the pinned U15 image ${image}: ${imageInspect.stderr.trim() || 'docker image inspect failed'}`,
        imageDigestPinned, imageId: null, repoDigests: [], hostChecks,
      }
    }
    const repoDigestsInspect = docker(['image', 'inspect', image, '--format', '{{json .RepoDigests}}'])
    let repoDigests: string[] = []
    try {
      const parsed = JSON.parse(repoDigestsInspect.stdout)
      if (Array.isArray(parsed)) repoDigests = parsed.filter((item): item is string => typeof item === 'string')
    } catch { /* reported as empty */ }

    // Real BROKER_FS: separate mount, uid/mode/statfs, and a sentinel visible in a container with
    // a read-only bind while absent from the underlying parent filesystem.
    const stats = statSync(brokerFs)
    const filesystem = statfsSync(brokerFs)
    const totalBytes = filesystem.blocks * filesystem.bsize
    const availableBytes = filesystem.bavail * filesystem.bsize
    const parentDevice = statSync(dirname(brokerFs)).dev
    const separateMount = stats.dev !== parentDevice
    const ownedByServiceUser = typeof process.getuid === 'function' ? stats.uid === process.getuid() : true
    const privateMode = (stats.mode & 0o777) === 0o700
    const sentinelName = `.c2-acceptance-sentinel-${randomBytes(8).toString('hex')}`
    const sentinelValue = randomBytes(16).toString('hex')
    const sentinelPath = join(brokerFs, sentinelName)
    // The "underlying path" is what would sit at brokerFs on the parent filesystem if the mount
    // were absent: a same-named plain directory on the parent device. A sentinel there must never
    // be the one the container sees.
    const underlyingSentinelPath = join(dirname(brokerFs), sentinelName)
    let containerChecks: Record<string, unknown>
    writeFileSync(sentinelPath, sentinelValue, { mode: 0o600 })
    try {
      const hostSentinelReadable = readFileSync(sentinelPath, 'utf8') === sentinelValue
      const container = docker(['run', '--rm', '--network', 'none', '--user', '0:0', '--entrypoint', '/bin/sh',
        '--mount', `type=bind,source=${brokerFs},target=/run/dsh-broker,readonly`,
        image, '-c', `cat /run/dsh-broker/${sentinelName}; echo; (echo probe > /run/dsh-broker/.c2-write-probe 2>/dev/null && echo WRITE-OK) || echo WRITE-DENIED`])
      const lines = container.stdout.trim().split('\n')
      const containerSawSentinel = lines[0] === sentinelValue
      const containerWriteDenied = lines.includes('WRITE-DENIED') && !lines.includes('WRITE-OK')
      const underlyingSentinelAbsent = !existsSync(underlyingSentinelPath)
      let statfsMismatchRefused = false
      if (separateMount) {
        const mismatchError = await startError(brokerFs, totalBytes + 1024 * 1024)
        statfsMismatchRefused = mismatchError !== undefined && /has \d+ bytes, expected/.test(mismatchError)
      }
      containerChecks = {
        separateMount, ownedByServiceUser, privateMode, hostSentinelReadable, containerSawSentinel, containerWriteDenied,
        underlyingSentinelAbsent, statfsMismatchRefused, totalBytes, availableBytes,
        dockerRunExitCode: container.status, dockerRunStderr: container.stderr.trim(),
      }
    } finally {
      try { unlinkSync(sentinelPath) } catch { /* already removed */ }
    }
    const containerOk = Object.values(containerChecks).every(value => typeof value !== 'boolean' || value === true)
    const hostOk = hostChecks.missingMountRefused && hostChecks.sameDeviceRefused && hostChecks.wrongModeRefused
    return {
      outcome: hostOk && containerOk ? 'ok' : 'error',
      imageDigestPinned, imageId, repoDigests,
      hostChecks,
      containerChecks,
      // Wrong-owner and mount-not-visible-to-dockerd cases need a root-owned mount and rootlesskit
      // propagation; they are checked by the operator per docs/runbooks/c2-disposable-contour.md.
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// Shared scope helpers for AC-45 and AC-47
// ---------------------------------------------------------------------------

const EXPECTED_MEMORY_MAX = 1024 * 1024 * 1024
const EXPECTED_RUNTIME_MAX_SEC = 120
const EXPECTED_FILE_SIZE = 256 * 1024 * 1024
const EXPECTED_MEMORY_SWAP_MAX = 0
const EXPECTED_CPU_QUOTA_PERCENT = 200
const EXPECTED_TASKS_MAX = 64
const USER_BUS_RUNTIME_DIR = `/run/user/${uid}`
const USER_BUS_ADDRESS = `unix:path=${USER_BUS_RUNTIME_DIR}/bus`

/** Returns the value of a `-p <name>=<value>` property in a systemd-run argv. */
function scopeProperty(argv: string[], name: string): string | undefined {
  for (let index = 0; index < argv.length - 1; index++) {
    if (argv[index] === '-p' && argv[index + 1]?.startsWith(`${name}=`)) return argv[index + 1]!.slice(name.length + 1)
  }
  return undefined
}

/** Returns every `-p <name>=<value>` property in a systemd-run argv, in order. */
function scopeProperties(argv: string[]): string[] {
  const result: string[] = []
  for (let index = 0; index < argv.length - 1; index++) {
    if (argv[index] === '-p' && argv[index + 1]) result.push(argv[index + 1]!)
  }
  return result
}

function scopeUnitOf(argv: string[]): string | undefined {
  const entry = argv.find(item => item.startsWith('--unit='))
  return entry?.slice('--unit='.length)
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

function gateSleepScript(pidFile: string): string {
  return `sleep 60 & echo $! > ${JSON.stringify(pidFile)}; echo LEADER-DONE`
}

/** Adds a pre-receive hook to the fixture remote that writes `marker` if a push ever executes. */
function installPushMarker(fixture: Fixture, marker: string): void {
  writeFileSync(join(fixture.remote, 'hooks', 'pre-receive'), `#!/bin/sh\necho pushed > ${JSON.stringify(marker)}\n`, { mode: 0o755 })
}

/** Expected `-p` property list, built from the production command builder. */
function expectedScopeProperties(): string[] {
  return scopeProperties(buildScopeCommand({
    systemdRunPath: '/usr/bin/systemd-run', gatePath, unit: 'dsh-git-c2-expected-1-1.scope',
    controlSocket: join(tmpdir(), 'dsh-c2-expected.sock'), gitPath: GIT, gitArgs: [], childEnv: {},
  }).argv)
}

const pushRefspec = [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }]

/**
 * Real startup sweep: one recorded scope of a dead broker instance and one unrelated live scope.
 * `WorkerSandboxes.start()` must kill only the recorded scope, keep the unrelated unit and its
 * process untouched, remove the record and temp directory, and leave the sandbox undegraded.
 */
async function runOrphanScopeSweep(root: string): Promise<Record<string, unknown>> {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const realGate = new ScopeRunner({
    systemdRunPath: '/usr/bin/systemd-run', systemctlPath: '/usr/bin/systemctl', gatePath,
    controlDirectory: mkdtempSync(join(root, 'gate-')), runtimeDirectory: USER_BUS_RUNTIME_DIR,
  })
  const brokerFs = join(root, 'broker-fs')
  const socketRoot = join(root, 'run')
  mkdirSync(brokerFs, { recursive: true, mode: 0o700 })
  const stamp = `${process.pid}-${Date.now()}`
  const orphanUnit = `dsh-git-c2-orphan-${stamp}.scope`
  const unrelatedUnit = `dsh-git-c2-unrelated-${stamp}.scope`
  const orphanPidFile = join(root, 'orphan-child.pid')
  const unrelatedPidFile = join(root, 'unrelated-child.pid')
  const sentinel = join(root, 'unrelated-sentinel')
  writeFileSync(sentinel, 'untouched')
  try {
    const orphan = await realGate.runGit({ unit: orphanUnit, gitPath: '/bin/sh', gitArgs: ['-c', gateSleepScript(orphanPidFile)],
      env: { HOME: root, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C' }, cwd: root })
    const unrelated = await realGate.runGit({ unit: unrelatedUnit, gitPath: '/bin/sh', gitArgs: ['-c', gateSleepScript(unrelatedPidFile)],
      env: { HOME: root, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C' }, cwd: root })
    const unrelatedPid = Number(readFileSync(unrelatedPidFile, 'utf8').trim())
    const orphanTemp = join(brokerFs, 'assignment-1', 'work', 'tmp', 'ac45-orphan')
    mkdirSync(orphanTemp, { recursive: true, mode: 0o700 })
    writeFileSync(join(orphanTemp, 'data'), 'orphan-data')
    const records = new OperationRecords(join(brokerFs, 'operations'))
    const processState = readProcessState(process.pid, path => readFileSync(path, 'utf8'))
    const started = processState !== 'gone' && processState !== 'unreadable' ? processState.starttime : '0'
    const now = new Date().toISOString()
    records.create({
      version: 1, opId: 'ac45-orphan', kind: 'git.fetch', assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1,
      instanceId: 'previous-instance', brokerPid: process.pid, brokerStarttime: started,
      unit: orphan.unit, gatePid: orphan.leaderPid, gateStarttime: orphan.leaderStarttime, cgroupPath: orphan.cgroupPath,
      tempDirectory: orphanTemp, state: 'running', createdAt: now, updatedAt: now,
    })
    const orphanActiveBefore = (await realGate.systemctl(['is-active', orphanUnit])).stdout.trim() === 'active'
    const unrelatedActiveBefore = (await realGate.systemctl(['is-active', unrelatedUnit])).stdout.trim() === 'active'
    const service = createWorkerSandboxes({ root: join(root, 'service'), brokerFs, socketRoot, instanceId: 'ac45-sweep' })
    await service.start()
    const unrelatedActiveAfter = (await realGate.systemctl(['is-active', unrelatedUnit])).stdout.trim()
    return {
      orphanActiveBefore,
      unrelatedActiveBefore,
      orphanRecordRemoved: records.get('ac45-orphan') === undefined,
      orphanTempRemoved: !existsSync(orphanTemp),
      degraded: service.degradedReason !== undefined,
      unrelatedActiveAfter,
      unrelatedAlive: processAlive(unrelatedPid),
      unrelatedSentinelIntact: existsSync(sentinel) && readFileSync(sentinel, 'utf8') === 'untouched',
    }
  } finally {
    await realGate.killScope(orphanUnit).catch(() => undefined)
    await realGate.killScope(unrelatedUnit).catch(() => undefined)
    for (const file of [orphanPidFile, unrelatedPidFile]) {
      try {
        const pid = Number(readFileSync(file, 'utf8').trim())
        if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGKILL')
      } catch { /* already gone */ }
    }
  }
}

/** Runs a real push against a broker whose user bus is missing or unusable; no Git may run. */
async function runUnavailableBusCase(root: string, label: string, runtimeDirectory: string, busAddress: string): Promise<Record<string, unknown>> {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const fixture = createFixture(join(root, `${label}-fixture`), { files: 3 })
  const marker = join(root, `${label}-marker`)
  installPushMarker(fixture, marker)
  const spawns: ScopeSpawn[] = []
  const gitInvocations: string[][] = []
  const harness = await createHarness({
    root: join(root, `${label}-harness`), remoteUrl: fixture.remote,
    runtimeDirectory, busAddress, spawnCapture: spawns, onGit: ({ argv }) => { gitInvocations.push(argv) },
  })
  try {
    const bundle = fullBundle(fixture, join(root, `${label}.bundle`))
    const bytes = readFileSync(bundle)
    const response = await harness.request({ op: 'git.push', refspecs: pushRefspec, bundleBytes: bytes.length }, bytes)
    return {
      responseOk: response.ok,
      errorCode: response.error?.code ?? null,
      errorIsScopeCode: typeof response.error?.code === 'string' && response.error.code.startsWith('scope_'),
      message: response.error?.message ?? '',
      gitInvocations: gitInvocations.length,
      spawns: spawns.length,
      sideEffectAbsent: !existsSync(marker) && remoteBranchOid(fixture.remote) === undefined,
      tempEntries: tempDirEntries(join(harness.brokerFs, 'assignment-1', 'work', 'tmp')).length,
    }
  } finally {
    await harness.close().catch(() => undefined)
  }
}

// ---------------------------------------------------------------------------
// AC-45 - gated host Git: named scopes, verified limits, corrupted properties
// ---------------------------------------------------------------------------

async function ac45(): Promise<Record<string, unknown>> {
  const missing = systemdPrerequisites()
  if (missing) return prerequisiteMissing(missing)
  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac45-'))
  try {
    const expected = { memoryMax: EXPECTED_MEMORY_MAX, runtimeMaxSec: EXPECTED_RUNTIME_MAX_SEC,
      rlimitFsize: EXPECTED_FILE_SIZE, properties: expectedScopeProperties() }

    // 1. Positive path: real gate + real systemd-run for a fetch and a thin-bundle push.
    const positiveFixture = createFixture(join(root, 'positive-fixture'), { files: 3 })
    const positiveSpawns: ScopeSpawn[] = []
    const positiveVerified: VerifiedScope[] = []
    const positiveGit: string[][] = []
    const positiveHarness = await createHarness({
      root: join(root, 'positive-harness'), remoteUrl: positiveFixture.remote,
      spawnCapture: positiveSpawns, verifiedScopes: positiveVerified,
      onGit: ({ argv }) => { positiveGit.push(argv) },
    })
    let positive: Record<string, unknown>
    try {
      const fetch = await positiveHarness.request({ op: 'git.fetch' })
      if (!fetch.ok) throw new Error(`positive git.fetch failed: ${JSON.stringify(fetch)}`)
      const bundle = thinBundle(positiveFixture, join(root, 'positive.bundle'))
      const bytes = readFileSync(bundle)
      const push = await positiveHarness.request({ op: 'git.push', refspecs: pushRefspec, bundleBytes: bytes.length }, bytes)
      positive = {
        fetchOk: fetch.ok,
        pushOk: push.ok,
        remoteBranchCreated: remoteBranchOid(positiveFixture.remote) === positiveFixture.head,
        scopeSpawns: positiveSpawns.length,
        gitInvocations: positiveGit.length,
        everySpawnHasNamedScope: positiveSpawns.length > 0 && positiveSpawns.every(spawn => {
          const unit = scopeUnitOf(spawn.argv)
          return unit !== undefined && /^dsh-git-[A-Za-z0-9_-]+-\d+-[A-Za-z0-9_-]+\.scope$/.test(unit)
        }),
        everySpawnHasExpectedProperties: positiveSpawns.length > 0
          && positiveSpawns.every(spawn => JSON.stringify(scopeProperties(spawn.argv)) === JSON.stringify(expected.properties)),
        everySpawnHasMemoryMax: positiveSpawns.length > 0
          && positiveSpawns.every(spawn => scopeProperty(spawn.argv, 'MemoryMax') === String(EXPECTED_MEMORY_MAX)),
        everySpawnHasRuntimeMax: positiveSpawns.length > 0
          && positiveSpawns.every(spawn => scopeProperty(spawn.argv, 'RuntimeMaxSec') === String(EXPECTED_RUNTIME_MAX_SEC)),
        everySpawnHasFsizeEnv: positiveSpawns.length > 0
          && positiveSpawns.every(spawn => spawn.env.DSH_GIT_GATE_FSIZE === String(EXPECTED_FILE_SIZE)),
        everyGateLimitVerified: positiveVerified.length === positiveSpawns.length
          && positiveVerified.every(item => item.refusal === null),
        everyGateFileSizeMatches: positiveVerified.length > 0
          && positiveVerified.every(item => item.fileSizeSoft === EXPECTED_FILE_SIZE && item.fileSizeHard === EXPECTED_FILE_SIZE),
        verifiedScopes: positiveVerified.length,
        fileSizeAtGate: positiveVerified[0]?.fileSizeSoft ?? null,
      }
    } finally {
      await positiveHarness.close().catch(() => undefined)
    }

    // 2. Mocked systemd-run applies a different MemoryMax: no Git may run, no push side effect.
    const memoryFixture = createFixture(join(root, 'memory-fixture'), { files: 3 })
    const memoryMarker = join(root, 'memory-marker')
    installPushMarker(memoryFixture, memoryMarker)
    const memorySpawns: ScopeSpawn[] = []
    const memoryGit: string[][] = []
    const memoryHarness = await createHarness({
      root: join(root, 'memory-harness'), remoteUrl: memoryFixture.remote, spawnCapture: memorySpawns,
      transformSpawnArgv: argv => argv.map(arg => arg === `MemoryMax=${EXPECTED_MEMORY_MAX}` ? `MemoryMax=${EXPECTED_MEMORY_MAX / 2}` : arg),
      onGit: ({ argv }) => { memoryGit.push(argv) },
    })
    let memoryMismatch: Record<string, unknown>
    try {
      const bundle = fullBundle(memoryFixture, join(root, 'memory.bundle'))
      const bytes = readFileSync(bundle)
      const response = await memoryHarness.request({ op: 'git.push', refspecs: pushRefspec, bundleBytes: bytes.length }, bytes)
      const message = response.error?.message ?? ''
      memoryMismatch = {
        responseOk: response.ok,
        errorCode: response.error?.code ?? null,
        message,
        messageNamesMemoryMax: /memory\.max/.test(message),
        gitInvocations: memoryGit.length,
        spawns: memorySpawns.length,
        injectedMemoryMax: memorySpawns[0] ? scopeProperty(memorySpawns[0].argv, 'MemoryMax') ?? null : null,
        requestedMemoryMaxStillPresent: memorySpawns.some(spawn => scopeProperty(spawn.argv, 'MemoryMax') === String(EXPECTED_MEMORY_MAX)),
        sideEffectAbsent: !existsSync(memoryMarker) && remoteBranchOid(memoryFixture.remote) === undefined,
        tempEntries: tempDirEntries(join(memoryHarness.brokerFs, 'assignment-1', 'work', 'tmp')).length,
      }
    } finally {
      await memoryHarness.close().catch(() => undefined)
    }

    // 3. Mocked systemd-run drops RuntimeMaxSec: no Git may run, no push side effect.
    const runtimeFixture = createFixture(join(root, 'runtime-fixture'), { files: 3 })
    const runtimeMarker = join(root, 'runtime-marker')
    installPushMarker(runtimeFixture, runtimeMarker)
    const runtimeSpawns: ScopeSpawn[] = []
    const runtimeGit: string[][] = []
    const runtimeHarness = await createHarness({
      root: join(root, 'runtime-harness'), remoteUrl: runtimeFixture.remote, spawnCapture: runtimeSpawns,
      transformSpawnArgv: argv => {
        const result: string[] = []
        for (let index = 0; index < argv.length; index++) {
          if (argv[index] === '-p' && argv[index + 1] === `RuntimeMaxSec=${EXPECTED_RUNTIME_MAX_SEC}`) { index++; continue }
          result.push(argv[index]!)
        }
        return result
      },
      onGit: ({ argv }) => { runtimeGit.push(argv) },
    })
    let runtimeMismatch: Record<string, unknown>
    try {
      const bundle = fullBundle(runtimeFixture, join(root, 'runtime.bundle'))
      const bytes = readFileSync(bundle)
      const response = await runtimeHarness.request({ op: 'git.push', refspecs: pushRefspec, bundleBytes: bytes.length }, bytes)
      const message = response.error?.message ?? ''
      runtimeMismatch = {
        responseOk: response.ok,
        errorCode: response.error?.code ?? null,
        message,
        messageNamesRuntimeMax: /RuntimeMaxSec/.test(message),
        gitInvocations: runtimeGit.length,
        spawns: runtimeSpawns.length,
        runtimeMaxDropped: runtimeSpawns.length > 0 && runtimeSpawns.every(spawn => scopeProperty(spawn.argv, 'RuntimeMaxSec') === undefined),
        sideEffectAbsent: !existsSync(runtimeMarker) && remoteBranchOid(runtimeFixture.remote) === undefined,
        tempEntries: tempDirEntries(join(runtimeHarness.brokerFs, 'assignment-1', 'work', 'tmp')).length,
      }
    } finally {
      await runtimeHarness.close().catch(() => undefined)
    }

    // 4. Real startup sweep: the recorded scope of a dead broker is killed; an unrelated unit survives.
    const orphanSweep = await runOrphanScopeSweep(join(root, 'orphan'))
    return { outcome: 'ok', expected, positive, memoryMismatch, runtimeMismatch, orphanSweep }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// AC-47 - explicit user bus, limits, one operation per Assignment, orphan sweep
// ---------------------------------------------------------------------------

async function ac47(): Promise<Record<string, unknown>> {
  const missing = systemdPrerequisites()
  if (missing) return prerequisiteMissing(missing)
  const root = mkdtempSync(join(tmpdir(), 'dsh-c2-ac47-'))
  const savedXdg = process.env.XDG_RUNTIME_DIR
  const savedDbus = process.env.DBUS_SESSION_BUS_ADDRESS
  delete process.env.XDG_RUNTIME_DIR
  delete process.env.DBUS_SESSION_BUS_ADDRESS
  try {
    // 1. Broker process has neither XDG_RUNTIME_DIR nor DBUS_SESSION_BUS_ADDRESS; ScopeRunner must
    // construct them explicitly and every scope must carry the fixed limits.
    const fixture = createFixture(join(root, 'fixture'), { files: 3 })
    const busSpawns: ScopeSpawn[] = []
    const busVerified: VerifiedScope[] = []
    const busGit: string[][] = []
    const busHarness = await createHarness({
      root: join(root, 'bus-harness'), remoteUrl: fixture.remote, spawnCapture: busSpawns, verifiedScopes: busVerified,
      onGit: ({ argv }) => { busGit.push(argv) },
    })
    let busAndLimits: Record<string, unknown>
    try {
      const fetch = await busHarness.request({ op: 'git.fetch' })
      if (!fetch.ok) throw new Error(`AC-47 git.fetch failed: ${JSON.stringify(fetch)}`)
      const bundle = thinBundle(fixture, join(root, 'bus.bundle'))
      const bytes = readFileSync(bundle)
      const push = await busHarness.request({ op: 'git.push', refspecs: pushRefspec, bundleBytes: bytes.length }, bytes)
      busAndLimits = {
        fetchOk: fetch.ok,
        pushOk: push.ok,
        scopeSpawns: busSpawns.length,
        gitInvocations: busGit.length,
        everySpawnSawBrokerEnvUnset: busSpawns.length > 0
          && busSpawns.every(spawn => spawn.processXdgRuntimeDir === null && spawn.processDbusSessionBusAddress === null),
        everySpawnHasExplicitXdgRuntimeDir: busSpawns.length > 0
          && busSpawns.every(spawn => spawn.env.XDG_RUNTIME_DIR === USER_BUS_RUNTIME_DIR),
        everySpawnHasExplicitDbusAddress: busSpawns.length > 0
          && busSpawns.every(spawn => spawn.env.DBUS_SESSION_BUS_ADDRESS === USER_BUS_ADDRESS),
        xdgRuntimeDir: USER_BUS_RUNTIME_DIR,
        dbusSessionBusAddress: USER_BUS_ADDRESS,
        everySpawnHasMemoryMax1GiB: busSpawns.length > 0
          && busSpawns.every(spawn => scopeProperty(spawn.argv, 'MemoryMax') === String(EXPECTED_MEMORY_MAX)),
        everySpawnHasRuntimeMax120: busSpawns.length > 0
          && busSpawns.every(spawn => scopeProperty(spawn.argv, 'RuntimeMaxSec') === String(EXPECTED_RUNTIME_MAX_SEC)),
        everySpawnHasExpectedProperties: busSpawns.length > 0 && busSpawns.every(spawn => {
          const properties = scopeProperties(spawn.argv)
          return properties.includes(`MemoryMax=${EXPECTED_MEMORY_MAX}`)
            && properties.includes(`RuntimeMaxSec=${EXPECTED_RUNTIME_MAX_SEC}`)
            && properties.includes(`MemorySwapMax=${EXPECTED_MEMORY_SWAP_MAX}`)
            && properties.includes(`CPUQuota=${EXPECTED_CPU_QUOTA_PERCENT}%`)
            && properties.includes(`TasksMax=${EXPECTED_TASKS_MAX}`)
        }),
        everyGateLimitVerified: busVerified.length === busSpawns.length && busVerified.every(item => item.refusal === null),
        fileSizeAtGate: busVerified[0]?.fileSizeSoft ?? null,
      }
    } finally {
      await busHarness.close().catch(() => undefined)
    }

    // 2. Missing and unreadable user bus: systemd-run cannot create the scope; no Git may run.
    const missingRuntime = join(root, 'missing-runtime')
    const missingBus = await runUnavailableBusCase(join(root, 'missing-bus'), 'missing-bus',
      missingRuntime, `unix:path=${missingRuntime}/bus`)
    const unreadableRuntime = join(root, 'unreadable-runtime')
    mkdirSync(unreadableRuntime, { recursive: true, mode: 0o700 })
    writeFileSync(join(unreadableRuntime, 'bus'), 'not a socket')
    const unreadableBus = await runUnavailableBusCase(join(root, 'unreadable-bus'), 'unreadable-bus',
      unreadableRuntime, `unix:path=${unreadableRuntime}/bus`)

    // 3. One operation per Assignment: pause a real push after bundle import; a second operation
    // on the same Assignment is refused before any Git spawn; after release the lock is free again.
    const oneFixture = createFixture(join(root, 'one-fixture'), { files: 4 })
    let signalImported!: () => void
    const imported = new Promise<void>(resolveSignal => { signalImported = resolveSignal })
    let releaseFirst!: () => void
    const gateFirst = new Promise<void>(resolveGate => { releaseFirst = resolveGate })
    const oneSpawns: string[][] = []
    const oneHarness = await createHarness({
      root: join(root, 'one-harness'), remoteUrl: oneFixture.remote, spawnLog: oneSpawns,
      onStage: async stage => {
        if (stage !== 'imported') return
        signalImported()
        await gateFirst
      },
    })
    let oneOperation: Record<string, unknown>
    try {
      const fetch = await oneHarness.request({ op: 'git.fetch' })
      if (!fetch.ok) throw new Error(`AC-47 one-operation fetch failed: ${JSON.stringify(fetch)}`)
      const bundle = thinBundle(oneFixture, join(root, 'one.bundle'))
      const bytes = readFileSync(bundle)
      const firstPush = oneHarness.request({ op: 'git.push', refspecs: pushRefspec, bundleBytes: bytes.length }, bytes)
      await waitWithTimeout(imported, 60_000, 'the first push never reached the imported stage')
      const tmpRoot = join(oneHarness.brokerFs, 'assignment-1', 'work', 'tmp')
      const spawnsBeforeSecond = oneSpawns.length
      const tempBeforeSecond = tempDirEntries(tmpRoot).length
      // The peer helper relays one connection per Assignment at a time, so a second broker socket
      // would only queue behind the paused first request. Call the same SandboxGit method the
      // broker dispatches to; it must be refused by the per-Assignment reservation before any spawn.
      let secondCode: string | null = null
      let secondMessage = ''
      let secondRefused = false
      try {
        await oneHarness.git.fetch()
      } catch (error) {
        secondRefused = true
        secondCode = (error as { code?: string }).code ?? null
        secondMessage = error instanceof Error ? error.message : String(error)
      }
      const spawnsAfterSecond = oneSpawns.length
      const tempAfterSecond = tempDirEntries(tmpRoot).length
      releaseFirst()
      const firstResponse = await firstPush
      const third = await oneHarness.request({ op: 'git.fetch' })
      oneOperation = {
        secondRefused,
        secondErrorCode: secondCode,
        secondMessageNamesAssignment: /Assignment/.test(secondMessage),
        secondGitSpawns: spawnsAfterSecond - spawnsBeforeSecond,
        secondCreatedNoTemp: tempAfterSecond === tempBeforeSecond,
        firstPushCompleted: true,
        firstPushOk: firstResponse.ok,
        remoteBranchCreated: remoteBranchOid(oneFixture.remote) === oneFixture.head,
        thirdFetchOk: third.ok,
        activeOperationsAfter: oneHarness.capacity.activeOperations,
      }
    } finally {
      releaseFirst()
      await oneHarness.close().catch(() => undefined)
    }

    // 4. Real startup sweep of a dead broker's recorded scope; an unrelated unit must survive.
    const orphanSweep = await runOrphanScopeSweep(join(root, 'orphan'))
    return {
      outcome: 'ok',
      environment: {
        runtimeDirUnsetInBroker: busSpawns.length > 0 && busSpawns.every(spawn => spawn.processXdgRuntimeDir === null),
        dbusUnsetInBroker: busSpawns.length > 0 && busSpawns.every(spawn => spawn.processDbusSessionBusAddress === null),
      },
      busAndLimits,
      missingBus,
      unreadableBus,
      oneOperation,
      orphanSweep,
    }
  } finally {
    if (savedXdg !== undefined) process.env.XDG_RUNTIME_DIR = savedXdg
    else delete process.env.XDG_RUNTIME_DIR
    if (savedDbus !== undefined) process.env.DBUS_SESSION_BUS_ADDRESS = savedDbus
    else delete process.env.DBUS_SESSION_BUS_ADDRESS
    rmSync(root, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const row = process.argv[2] ?? ''
  let observed: Record<string, unknown>
  try {
    switch (row) {
      case 'AC-36': observed = await ac36(); break
      case 'AC-43': observed = await ac43(); break
      case 'AC-44': observed = await ac44(); break
      case 'AC-45': observed = await ac45(); break
      case 'AC-46': observed = await ac46(); break
      case 'AC-47': observed = await ac47(); break
      case 'AC-48': observed = await ac48(); break
      case 'AC-49': observed = await ac49(); break
      case 'AC-50': observed = await ac50(); break
      case 'AC-51': observed = await ac51(); break
      case 'AC-52': observed = await ac52(); break
      case 'AC-53': observed = await ac53(); break
      case 'AC-54': observed = await ac54(); break
      default:
        console.error(`Unknown acceptance row: ${row}`)
        return 2
    }
  } catch (error) {
    observed = { outcome: 'error', error: error instanceof Error ? error.message : String(error) }
    console.log(JSON.stringify(observed))
    return 1
  }
  console.log(JSON.stringify(observed))
  return observed.outcome === 'ok' || observed.outcome === 'prerequisite-missing' ? 0 : 1
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code }, error => {
    console.log(JSON.stringify({ outcome: 'error', error: error instanceof Error ? error.message : String(error) }))
    process.exitCode = 1
  })
}
