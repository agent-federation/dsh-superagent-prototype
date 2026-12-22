/**
 * U16-C C-2 acceptance CLI.
 *
 * Runs one row (AC-46/AC-48/AC-49/AC-50/AC-51/AC-52) against the real implementation and prints
 * one JSON object to stdout. It does not decide PASS/FAIL by itself: the runner
 * (scripts/acceptance/run-c2.mjs) evaluates the manifest predicates over the printed JSON.
 *
 * Rows that need a real rootless container and a built U15 image report
 * `{"outcome":"prerequisite-missing","missing":"..."}` when those are absent; the runner records
 * them as BLOCKED, never PASS.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statfsSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { WorkerSandboxes } from '../../src/app/worker-sandbox.ts'
import type { Machine } from '../../src/deployment.ts'
import { BrokerLayout, type AssignmentLayout } from '../../src/sandbox/layout.ts'
import { isDigestPinnedImage } from './image-pin.ts'
import { SandboxBroker, type AssignmentServices } from '../../src/sandbox/broker.ts'
import { BrokerAudit, OperationRecords, sweepOperations, type OperationRecordsHooks } from '../../src/sandbox/records.ts'
import { SandboxCapacity, ResourceBudgetError, decideAdmission } from '../../src/sandbox/capacity.ts'
import { SandboxConfigSchema, resolveSandboxConfig } from '../../src/sandbox/config.ts'
import { SandboxGit, directoryBytes, type GitGate, type SandboxGitContext, type SandboxGitGrant } from '../../src/sandbox/git.ts'
import { ScopeRunner, spawnGateChild, DEFAULT_SCOPE_LIMITS, readProcessState, type ScopeLimits, type TerminationVerdict } from '../../src/sandbox/gate.ts'
import { brokerRequest } from '../../src/sandbox/client.ts'
import type { BrokerRequestHeader, BrokerResponse } from '../../src/sandbox/protocol.ts'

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
    return git(remote, ['rev-parse', '--verify', ref])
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

type RequestInput =
  | { op: 'git.fetch'; refs?: string[] }
  | { op: 'git.push'; refspecs: { src: string; dst: string }[]; lease?: { ref: string; expected: string }; bundleBytes: number }
  | { op: 'gh'; argv: string[]; stdinBytes?: number }
  | { op: 'lark'; argv: string[]; stdinBytes?: number }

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
  const realGate = new ScopeRunner({
    systemdRunPath: '/usr/bin/systemd-run', systemctlPath: '/usr/bin/systemctl', gatePath,
    controlDirectory: mkdtempSync(join(options.root, 'gate-')),
    runtimeDirectory: `/run/user/${uid}`,
    ...options.gateLimits ? { limits: options.gateLimits } : {},
    spawn: (argv, spawnOptions) => {
      spawnLog?.push(argv)
      return spawnGateChild(argv, spawnOptions)
    },
  })
  const terminationVerdict = options.terminationVerdict
  const gate: GitGate = terminationVerdict
    ? {
      runGit: input => realGate.runGit(input),
      killScope: unit => realGate.killScope(unit),
      confirmTermination: async () => typeof terminationVerdict === 'function' ? terminationVerdict() : terminationVerdict,
    }
    : realGate
  const grant: SandboxGitGrant = {
    ticketId, generation: 1, repository: 'owner/name', baseBranch: 'main',
    headBranch: options.headBranch ?? 'agent/fix-it',
  }
  const gitPipeline = new SandboxGit({
    layout, brokerFs, grant, gitPath: GIT, gate, capacity, records, instanceId,
    brokerPid: process.pid, brokerStarttime: '12345', githubCli: '/bin/true', remoteUrl: options.remoteUrl,
    ...options.terminationDelayMs !== undefined ? { terminationDelayMs: options.terminationDelayMs } : {},
    ...options.maxObjects !== undefined ? { maxObjects: options.maxObjects } : {},
    ...options.maxPackObjects !== undefined ? { maxPackObjects: options.maxPackObjects } : {},
    ...options.onStage ? { onStage: options.onStage } : {},
    ...options.onGit ? { onGit: options.onGit } : {},
    report: (message: string) => console.error(`[c2] ${message}`),
  })
  const services: AssignmentServices = {
    assignmentId, ticketId, generation: 1, containerId: CONTAINER_ID, expectedHostUid: uid,
    git: gitPipeline,
    runGh: async (_argv, stdin) => ({ code: 0, stdout: `gh-ok${stdin ? `:${stdin}` : ''}`, stderr: '' }),
    runLark: async () => ({ code: 0, stdout: 'lark-ok', stderr: '' }),
  }
  const broker = new SandboxBroker({
    layout, instanceId, secret: randomBytes(32), helperPath,
    host: {
      assignment: id => id === assignmentId ? services : undefined,
      audit,
      report: (message: string) => console.error(`[c2] ${message}`),
      readFile: readFakeProc,
    },
  })
  await broker.start()
  const capability = broker.issueCapability({ ticketId, assignmentId, generation: 1, containerId: CONTAINER_ID })
  const request = (input: RequestInput, payload?: Uint8Array): Promise<BrokerResponse> =>
    brokerRequest({ socketPath: layout.socketPath, timeoutMs: 180_000 },
      { v: 1, capability, ...input } as BrokerRequestHeader, payload)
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
// Entry point
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const row = process.argv[2] ?? ''
  let observed: Record<string, unknown>
  try {
    switch (row) {
      case 'AC-43': observed = await ac43(); break
      case 'AC-46': observed = await ac46(); break
      case 'AC-48': observed = await ac48(); break
      case 'AC-49': observed = await ac49(); break
      case 'AC-50': observed = await ac50(); break
      case 'AC-51': observed = await ac51(); break
      case 'AC-52': observed = await ac52(); break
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
