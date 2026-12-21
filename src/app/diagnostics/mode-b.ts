/**
 * Mode B ("subprocess-os-limits") diagnostics SQL executor.
 *
 * Each request runs the fixed host-owned helper executable
 * (scripts/diagnostics/helper.c) as a short-lived, single-threaded child in its
 * own process group. The parent creates a transient cgroup v2 directory under
 * the delegated `cgroupRoot`, sets `memory.max`, `pids.max` and RLIMIT_CPU,
 * starts the helper gated on stdin, verifies membership and limits, and only
 * then releases it. The helper builds the OS sandbox (user, mount and network
 * namespaces, read-only tmpfs root with only orchestrator.sqlite(-wal/-shm)
 * bind-mounted read-only, dropped capabilities, no-new-privs, empty
 * environment) and reads one fixed read-only WAL snapshot using SQL text
 * compiled in from src/app/diagnostics/sql-catalog.ts. No caller SQL ever
 * reaches the helper.
 *
 * Resource bounds are kept separate and never conflated:
 *  - wall clock: parent monotonic deadline per request (`wall_time_budget`);
 *  - CPU time: RLIMIT_CPU 1s plus cgroup `cpu.stat` (`cpu_time_budget`);
 *  - memory: cgroup `memory.max` 256 MiB plus `memory.events` (`os_resource_limit`);
 *  - tasks: cgroup `pids.max` 1 plus `pids.events` (`os_resource_limit`);
 *  - rows/bytes: the shared RowBudget (`scan_row_cap` / `read_byte_cap`).
 * Mode B never claims a VM-opcode cap and never emits vmOp* usage fields.
 * There is no retry or fallback: any verification, isolation or cleanup
 * failure fails closed with ModeUnavailableError.
 */
import { execFile, spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, rmdirSync,
  statSync, statfsSync, writeFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { Readable } from 'node:stream'
import { RowBudget } from './budget.ts'
import { ModeUnavailableError, SourceReadError, executionTruncations } from './executor.ts'
import type {
  DiagnosticSqlExecutor, ExecutedStep, ExecutionLimits, ExecutionResult, ExecutionUsage,
  PlannedSqlStep, SqlValue,
} from './executor.ts'
import { SQL_STEPS } from './sql-catalog.ts'
import type { SqlStepDefinition } from './sql-catalog.ts'
import { DIAGNOSTICS_CGROUP_MEMORY_MAX_BYTES, DIAGNOSTICS_CGROUP_PIDS_MAX } from './types.ts'

/** Shape of the fixed helper child facts handed to the test-only onReady hook. */
export interface ModeBReadyInfo {
  readonly pid: number
  readonly cgroupPath: string
}

/** Test-only observation of the helper's fixed `ATTEST key=value` facts. */
export type ModeBAttestationHook = (facts: Readonly<Record<string, string>>, raw: string) => void

export interface ModeBOptions {
  /** Absolute path to the fixed host-owned helper executable built by scripts/diagnostics/build-helper.sh. */
  helperPath: string
  /** Expected SHA-256 hex digest of the helper executable. */
  helperDigest: string
  /** Absolute path of the host orchestrator.sqlite; the helper reads it with its `-wal` and `-shm`. */
  dbPath: string
  /** Writable delegated cgroup v2 subtree from which a transient per-request cgroup is created. */
  cgroupRoot: string
  /**
   * @internal Test-only hook, called once the gated helper is in its cgroup
   * with its limits verified and just before START is sent. Production callers
   * must not set it.
   */
  onSpawn?: (info: ModeBReadyInfo) => void
  /**
   * @internal Test-only hook, called after the helper reported READY (its read
   * snapshot is established) and before the first step is sent. Production
   * callers must not set it.
   */
  onReady?: (info: ModeBReadyInfo) => void | Promise<void>
  /**
   * @internal Test-only hook, called with the parsed facts of a successful
   * helper attestation run. Production callers must not set it.
   */
  onAttestation?: ModeBAttestationHook
  /**
   * @internal Test-only hook, called with the outer supervisor's fixed
   * seccomp probe facts after bootstrap. Production callers must not set it.
   */
  onSupervisor?: (facts: Readonly<Record<string, string>>, raw: string) => void
}

const CGROUP2_SUPER_MAGIC = 0x63677270
const CGROUP_CONTROLLERS = ['cpu', 'memory', 'pids'] as const
const CGROUP_NAME_PREFIX = 'dsh-diag-'
const PRLIMIT_PATHS = ['/usr/bin/prlimit', '/bin/prlimit'] as const
const CPU_TIME_LIMIT_SECONDS: 1 = 1
/*
 * RLIMIT_CPU is one CPU-second with equal soft/hard limits. With equal limits
 * the kernel can deliver SIGKILL for the hard limit before SIGXCPU is acted
 * on, and cgroup cpu.stat can read a few tens of ms low at that instant, so
 * ~900ms of accounted CPU is the evidence threshold (the hard limit itself is
 * still exactly 1 second, never above).
 */
const CPU_LIMIT_EVIDENCE_MS = 900
const HELPER_CLOSE_TIMEOUT_MS = 2_000
const ATTEST_TIMEOUT_MS = 5_000
const VERIFY_PROBE_WALL_TIME_MS = 3_000
const CGROUP_REMOVE_ATTEMPTS = 40
const CGROUP_REMOVE_DELAY_MS = 20
const VERIFY_PROBE_READ_BYTES = 64 * 1024
const HELPER_BOOTSTRAP_TIMEOUT_MS = 2_000
const MAX_MODE_B_LINE_BYTES = 2 * 8 * 1024 * 1024 + 4096
const MAX_MODE_B_QUEUED_LINES = 2
const ATTESTATION_MAX_LINE_BYTES = 64 * 1024
const ATTESTATION_MAX_QUEUED_LINES = 8
const MAX_HELPER_ROW_LIMIT = 1_000_000_000
const EXPECTED_ATTESTATION_MOUNTS = 'root=tmpfs:ro;db=ro;wal=ro;shm=ro;other=0'
const ACCEPTED_CONNECT_FAILURES = new Set(['ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EACCES', 'EPERM'])

function unavailable(message: string): ModeUnavailableError {
  return new ModeUnavailableError(message)
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null | undefined)?.code
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const EXIT_SIGNAL_NAMES: Record<number, NodeJS.Signals> = {
  6: 'SIGABRT', 9: 'SIGKILL', 11: 'SIGSEGV', 15: 'SIGTERM', 24: 'SIGXCPU',
}

function effectiveExitSignal(exit: HelperExit | null): NodeJS.Signals | null {
  if (!exit) return null
  if (exit.signal !== null) return exit.signal
  if (exit.code !== null && exit.code > 128 && exit.code <= 192) {
    const number = exit.code - 128
    return EXIT_SIGNAL_NAMES[number] ?? (`SIG${number}` as NodeJS.Signals)
  }
  return null
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  return new Promise<T | null>(resolve => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(null)
    }, timeoutMs)
    promise.then(
      value => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(null)
      },
    )
  })
}

function hostUid(): number {
  const uid = process.getuid?.()
  if (uid === undefined) throw unavailable('host user id is unavailable')
  return uid
}

function hostGid(): number {
  const gid = process.getgid?.()
  if (gid === undefined) throw unavailable('host group id is unavailable')
  return gid
}

function hostEuid(): number {
  const euid = process.geteuid?.()
  if (euid === undefined) throw unavailable('host effective user id is unavailable')
  return euid
}

/* ------------------------------------------------------------------ */
/* Fixed prerequisites                                                */
/* ------------------------------------------------------------------ */

function verifyHelperFile(helperPath: string, helperDigest: string): void {
  if (!isAbsolute(helperPath) || /[\0\r\n]/.test(helperPath)) throw unavailable('helper path is invalid')
  if (!/^[0-9a-fA-F]{64}$/.test(helperDigest)) throw unavailable('helper digest is invalid')
  let stat
  try {
    stat = lstatSync(helperPath)
  } catch {
    throw unavailable('helper executable is missing')
  }
  if (!stat.isFile()) throw unavailable('helper is not a regular file')
  const owner = stat.uid
  if (owner !== hostEuid() && owner !== 0) throw unavailable('helper is not owned by the host owner')
  if ((stat.mode & 0o022) !== 0) throw unavailable('helper is writable by group or others')
  if ((stat.mode & 0o6000) !== 0) throw unavailable('helper has set-user-id or set-group-id bits')
  if ((stat.mode & 0o111) === 0) throw unavailable('helper is not executable')
  let bytes: Buffer
  try {
    bytes = readFileSync(helperPath)
  } catch {
    throw unavailable('helper cannot be read')
  }
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== helperDigest.toLowerCase()) throw unavailable('helper digest does not match')
}

function precheckDatabase(dbPath: string): void {
  if (!isAbsolute(dbPath) || dbPath.length > 3000 || /[\0\r\n]/.test(dbPath)) throw unavailable('database path is invalid')
  for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    let stat
    try {
      stat = statSync(path)
    } catch {
      throw unavailable('database, WAL and shared-memory files must all exist')
    }
    if (!stat.isFile()) throw unavailable('database, WAL and shared-memory files must all be regular files')
    let fd: number
    try {
      fd = openSync(path, 'r')
    } catch {
      throw unavailable('database, WAL and shared-memory files must all be readable')
    }
    closeSync(fd)
  }
}

function ensureCgroupRoot(cgroupRoot: string): void {
  if (!isAbsolute(cgroupRoot) || /[\0\r\n]/.test(cgroupRoot)) throw unavailable('cgroup root is invalid')
  let stat
  try {
    stat = statSync(cgroupRoot)
  } catch {
    throw unavailable('cgroup root is unavailable')
  }
  if (!stat.isDirectory()) throw unavailable('cgroup root is not a directory')
  let fsType: number
  try {
    fsType = statfsSync(cgroupRoot).type
  } catch {
    throw unavailable('cgroup root cannot be inspected')
  }
  if (fsType !== CGROUP2_SUPER_MAGIC) throw unavailable('cgroup root is not a cgroup v2 filesystem')
  let controllers: string[]
  try {
    controllers = readFileSync(join(cgroupRoot, 'cgroup.controllers'), 'utf8').trim().split(/\s+/).filter(Boolean)
  } catch {
    throw unavailable('cgroup controllers are unreadable')
  }
  for (const need of CGROUP_CONTROLLERS) {
    if (!controllers.includes(need)) throw unavailable(`cgroup controller ${need} is not delegated`)
  }
  const readSubtree = (): string[] => {
    try {
      return readFileSync(join(cgroupRoot, 'cgroup.subtree_control'), 'utf8').trim().split(/\s+/).filter(Boolean)
    } catch {
      throw unavailable('cgroup subtree control is unreadable')
    }
  }
  // The kernel reports enabled controllers without the leading '+' (`cpu memory pids`).
  const enabled = (tokens: readonly string[], need: string): boolean => tokens.some(token => token === need || token === `+${need}`)
  let subtree = readSubtree()
  const missing = CGROUP_CONTROLLERS.filter(need => !enabled(subtree, need))
  if (missing.length > 0) {
    try {
      writeFileSync(join(cgroupRoot, 'cgroup.subtree_control'), `${missing.map(need => `+${need}`).join(' ')}\n`)
    } catch {
      throw unavailable('cgroup controllers cannot be enabled for this cgroup root')
    }
    subtree = readSubtree()
  }
  for (const need of CGROUP_CONTROLLERS) {
    if (!enabled(subtree, need)) throw unavailable(`cgroup controller ${need} is not enabled for children`)
  }
}

/* ------------------------------------------------------------------ */
/* Helper process session                                             */
/* ------------------------------------------------------------------ */

interface HelperExit {
  code: number | null
  signal: NodeJS.Signals | null
}

interface LineSource {
  next(): Promise<string | null>
  dispose(): void
  overflowed(): boolean
}

interface LineBounds {
  maxLineBytes: number
  maxQueuedLines: number
}

function createLineSource(stream: Readable, bounds: LineBounds): LineSource {
  let pending: Buffer[] = []
  let pendingBytes = 0
  const queued: string[] = []
  let backlog: Buffer | null = null
  let streamEnded = false
  let ended = false
  let overflow = false
  let paused = false
  const waiters: Array<(line: string | null) => void> = []

  const settle = (): void => {
    while (waiters.length > 0 && (queued.length > 0 || ended)) {
      const waiter = waiters.shift()
      if (!waiter) break
      const line = queued.shift()
      pumpAfterDequeue()
      waiter(line === undefined ? null : line)
      if (queued.length === 0 && ended) continue
    }
  }
  const failOverflow = (): void => {
    if (overflow) return
    overflow = true
    ended = true
    pending = []
    pendingBytes = 0
    queued.length = 0
    backlog = null
    stream.pause()
    settle()
  }
  const enqueueLine = (line: string): void => {
    /* Callers guarantee queued.length < maxQueuedLines before adding a line. */
    queued.push(line)
    if (queued.length >= bounds.maxQueuedLines) {
      paused = true
      stream.pause()
    }
  }
  const processData = (data: Buffer): void => {
    let offset = 0
    while (offset < data.length) {
      if (ended || overflow) return
      if (queued.length >= bounds.maxQueuedLines) {
        /* Retain only the remainder of this already-delivered chunk, paused. */
        const remainder = data.subarray(offset)
        backlog = backlog ? Buffer.concat([backlog, remainder]) : remainder
        if (backlog.length > MAX_MODE_B_LINE_BYTES) { failOverflow(); return }
        if (!paused) {
          paused = true
          stream.pause()
        }
        return
      }
      const newline = data.indexOf(0x0a, offset)
      const end = newline < 0 ? data.length : newline
      const segmentLength = end - offset
      if (pendingBytes + segmentLength > bounds.maxLineBytes) {
        failOverflow()
        return
      }
      if (segmentLength > 0) {
        pending.push(data.subarray(offset, end))
        pendingBytes += segmentLength
      }
      if (newline < 0) return
      const lineBuffer = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes)
      pending = []
      pendingBytes = 0
      enqueueLine(lineBuffer.toString('utf8'))
      offset = newline + 1
    }
  }
  const flushPendingLine = (): void => {
    if (pendingBytes <= 0) return
    if (queued.length >= bounds.maxQueuedLines) return
    const lineBuffer = pending.length === 1 ? pending[0]! : Buffer.concat(pending, pendingBytes)
    pending = []
    pendingBytes = 0
    enqueueLine(lineBuffer.toString('utf8'))
  }
  const finishIfEnded = (): void => {
    if (!streamEnded || backlog !== null || ended || overflow) return
    if (pendingBytes > 0) {
      if (queued.length >= bounds.maxQueuedLines) return
      flushPendingLine()
    }
    ended = true
  }
  const pumpAfterDequeue = (): void => {
    if (backlog !== null && queued.length < bounds.maxQueuedLines && !ended && !overflow) {
      const data = backlog
      backlog = null
      processData(data)
    }
    finishIfEnded()
    if (!ended && !overflow && backlog === null && queued.length < bounds.maxQueuedLines && paused) {
      paused = false
      stream.resume()
    }
  }
  const onData = (chunk: string | Buffer): void => {
    if (ended || overflow) return
    const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (backlog !== null) {
      if (backlog.length + data.length > MAX_MODE_B_LINE_BYTES) { failOverflow(); return }
      backlog = Buffer.concat([backlog, data])
      return
    }
    processData(data)
    settle()
  }
  const onEnd = (): void => {
    if (overflow) return
    streamEnded = true
    finishIfEnded()
    settle()
  }
  const onClose = (): void => {
    streamEnded = true
    finishIfEnded()
    settle()
  }
  const onError = (): void => {
    streamEnded = true
    finishIfEnded()
    settle()
  }

  stream.on('data', onData)
  stream.on('end', onEnd)
  stream.on('close', onClose)
  stream.on('error', onError)
  return {
    next(): Promise<string | null> {
      if (queued.length > 0) {
        const line = queued.shift() ?? null
        pumpAfterDequeue()
        return Promise.resolve(line)
      }
      if (ended) return Promise.resolve(null)
      return new Promise<string | null>(resolve => {
        waiters.push(resolve)
        pumpAfterDequeue()
        settle()
      })
    },
    dispose(): void {
      ended = true
      stream.pause()
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('close', onClose)
      stream.off('error', onError)
      settle()
    },
    overflowed(): boolean { return overflow },
  }
}

interface HelperSession {
  readonly child: ChildProcessWithoutNullStreams
  readonly pid: number
  readonly supervisorPid: number
  readonly cgroupPath: string
  readonly lines: LineSource
  send(line: string): boolean
  release(): boolean
  closeStdin(): void
  destroyStdio(): void
  isClosed(): boolean
  exitInfo(): HelperExit | null
  spawnError(): Error | null
  waitClosed(timeoutMs: number): Promise<boolean>
}

function killSession(session: HelperSession): void {
  /* Kill the constrained PID-namespace helper; the outer supervisor reaps it and exits. */
  try {
    process.kill(session.pid, 'SIGKILL')
  } catch {
    /* already gone */
  }
}

function killSupervisor(session: HelperSession): void {
  try {
    process.kill(-session.supervisorPid, 'SIGKILL')
  } catch {
    /* process group already gone */
  }
  try {
    session.child.kill('SIGKILL')
  } catch {
    /* already gone */
  }
}

function resolvePrlimit(): string | undefined {
  for (const candidate of PRLIMIT_PATHS) {
    try {
      const stat = statSync(candidate)
      if (stat.isFile() && (stat.mode & 0o111) !== 0) return candidate
    } catch { /* try next candidate */ }
  }
  return undefined
}

function applyCpuLimit(pid: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const prlimit = resolvePrlimit()
    if (!prlimit) { reject(unavailable('util-linux prlimit is unavailable')); return }
    execFile(prlimit, ['--pid', String(pid), '--cpu=1:1'], { env: {}, timeout: 3_000 }, error => {
      if (error) reject(unavailable('helper CPU time limit could not be applied'))
      else resolve()
    })
  })
}

function verifyProcCpuLimit(pid: number): void {
  let limits: string
  try {
    limits = readFileSync(`/proc/${pid}/limits`, 'utf8')
  } catch {
    throw unavailable('helper process limits are unreadable')
  }
  const line = limits.split('\n').find(entry => entry.trimStart().startsWith('Max cpu time'))
  if (!line) throw unavailable('helper CPU time limit could not be verified')
  const fields = line.trim().split(/\s+/)
  if (fields.length < 6 || fields[3] !== '1' || fields[4] !== '1' || fields[5] !== 'seconds') {
    throw unavailable('helper CPU time limit could not be verified')
  }
}

function parseForbiddenFacts(raw: string, label: string): Record<string, string> {
  const facts: Record<string, string> = {}
  if (!raw) throw unavailable(`Mode B helper ${label} restriction facts are missing`)
  for (const entry of raw.split(',')) {
    const separator = entry.indexOf('=')
    if (separator <= 0 || separator === entry.length - 1) throw unavailable(`Mode B helper ${label} restriction facts are malformed`)
    const name = entry.slice(0, separator)
    const value = entry.slice(separator + 1)
    if (!/^[a-z0-9_]+$/.test(name) || value !== 'EPERM') throw unavailable(`Mode B helper ${label} restriction ${name} was not enforced`)
    facts[name] = value
  }
  return facts
}

function requireForbidden(facts: Readonly<Record<string, string>>, names: readonly string[], label: string): void {
  for (const name of names) {
    if (facts[name] !== 'EPERM') throw unavailable(`Mode B helper ${label} restriction ${name} was not enforced`)
  }
}

function protocolLineLimit(readBudgetBytes: number): number {
  const limit = 2 * Math.max(0, readBudgetBytes) + 4096
  return Math.min(limit, MAX_MODE_B_LINE_BYTES)
}

function namespaceId(pid: number | 'self', kind: 'pid' | 'ipc' | 'mnt' | 'net' | 'user'): string {
  const path = pid === 'self' ? `/proc/self/ns/${kind}` : `/proc/${pid}/ns/${kind}`
  try {
    return readlinkSync(path)
  } catch {
    throw unavailable(`helper ${kind} namespace could not be verified`)
  }
}

function verifyChildNamespaces(childPid: number): void {
  for (const kind of ['pid', 'ipc', 'mnt', 'net', 'user'] as const) {
    const host = namespaceId('self', kind)
    const child = namespaceId(childPid, kind)
    if (!child.startsWith(`${kind}:[`) || child === host) {
      throw unavailable(`Mode B helper did not enter a new ${kind} namespace`)
    }
  }
}

async function startSession(options: ModeBOptions, mode: 'attest' | 'serve', bounds: LineBounds): Promise<HelperSession> {
  const cgroupName = `${CGROUP_NAME_PREFIX}${process.pid}-${randomBytes(8).toString('hex')}`
  const cgroupPath = join(options.cgroupRoot, cgroupName)
  let dirCreated = false
  let childPid: number | null = null
  let closedPromise: Promise<void> | null = null
  let disposeLines: (() => void) | null = null
  let destroyStdio: (() => void) | null = null
  let supervisorPid: number | null = null

  try {
    mkdirSync(cgroupPath, { mode: 0o700 })
    dirCreated = true
    writeFileSync(join(cgroupPath, 'memory.max'), `${DIAGNOSTICS_CGROUP_MEMORY_MAX_BYTES}\n`)
    /* A memory cap must not be escaped through swap: a 300 MB probe that
     * exceeds memory.max has to be OOM-killed, not swapped out and completed. */
    if (existsSync(join(cgroupPath, 'memory.swap.max'))) writeFileSync(join(cgroupPath, 'memory.swap.max'), '0\n')
    writeFileSync(join(cgroupPath, 'pids.max'), `${DIAGNOSTICS_CGROUP_PIDS_MAX}\n`)

    /* The helper is spawned outside the per-request cgroup: its bootstrap
     * creates user/mount/network/IPC/PID namespaces and forks PID 1, and the
     * parent then places only that final constrained helper in the cgroup. */
    const spawned = spawn(options.helperPath, [options.dbPath, mode], {
      cwd: '/',
      env: {},
      detached: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    }) as unknown as ChildProcessWithoutNullStreams

    let closedFlag = false
    let exit: HelperExit | null = null
    let spawnErr: Error | null = null
    let resolveClosed: () => void = () => {}
    const closed = new Promise<void>(resolve => { resolveClosed = resolve })
    closedPromise = closed
    const markClosed = (): void => {
      if (closedFlag) return
      closedFlag = true
      resolveClosed()
    }
    spawned.on('error', (err: Error) => {
      spawnErr = err
      if (spawned.pid === undefined) markClosed()
    })
    spawned.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      exit = { code, signal }
      markClosed()
    })
    spawned.stdin.on('error', () => { /* EPIPE after the helper exits is handled by the exit status */ })
    const lineSource = createLineSource(spawned.stdout, bounds)
    disposeLines = () => lineSource.dispose()
    destroyStdio = () => {
      try { spawned.stdin.destroy() } catch { /* already closed */ }
      try { spawned.stdout.destroy() } catch { /* already closed */ }
    }
    const waitClosed = async (timeoutMs: number): Promise<boolean> => {
      const result = await raceWithTimeout(closed.then(() => true), timeoutMs)
      return result === true
    }
    const send = (line: string): boolean => {
      if (closedFlag) return false
      try {
        return spawned.stdin.write(line)
      } catch {
        return false
      }
    }

    if (spawned.pid === undefined || spawned.pid <= 0) {
      await waitClosed(1_000)
      throw unavailable('Mode B helper could not be spawned')
    }
    supervisorPid = spawned.pid

    /* Wait for the host-PID-namespace bootstrap supervisor to report the
     * PID-namespace child that will be placed in the per-request cgroup. */
    const boot = await raceWithTimeout(lineSource.next().then(line => ({ line })), HELPER_BOOTSTRAP_TIMEOUT_MS)
    if (boot === null) throw unavailable('Mode B helper bootstrap timed out')
    if (boot.line === null) {
      if (lineSource.overflowed()) throw unavailable('Mode B helper bootstrap output exceeded its bound')
      if (spawnErr) throw unavailable('Mode B helper could not be spawned')
      throw unavailable('Mode B helper exited during namespace bootstrap')
    }
    if (boot.line === 'ERR setup') throw unavailable('Mode B helper namespace bootstrap failed')
    const match = /^CHILD ([1-9][0-9]*)$/.exec(boot.line)
    if (!match) throw unavailable('Mode B helper bootstrap protocol failed')
    const constrainedPid = Number(match[1])
    if (!Number.isSafeInteger(constrainedPid) || constrainedPid <= 0) throw unavailable('Mode B helper bootstrap PID is invalid')
    childPid = constrainedPid

    const supervisorReport = await raceWithTimeout(lineSource.next().then(line => ({ line })), HELPER_BOOTSTRAP_TIMEOUT_MS)
    if (supervisorReport === null) throw unavailable('Mode B supervisor restriction check timed out')
    if (supervisorReport.line === null) {
      if (lineSource.overflowed()) throw unavailable('Mode B supervisor output exceeded its bound')
      throw unavailable('Mode B supervisor exited before reporting restrictions')
    }
    const supervisorMatch = /^SUPERVISOR forbidden=(.+)$/.exec(supervisorReport.line)
    if (!supervisorMatch) throw unavailable('Mode B supervisor restriction protocol failed')
    const supervisorFacts = parseForbiddenFacts(supervisorMatch[1]!, 'supervisor')
    requireForbidden(supervisorFacts, ['io_uring_setup', 'io_uring_enter', 'io_uring_register', 'openat', 'socket', 'connect'], 'supervisor')
    if (options.onSupervisor) options.onSupervisor(supervisorFacts, supervisorReport.line)

    verifyChildNamespaces(constrainedPid)

    /* Place only the constrained PID-namespace helper in its cgroup and verify
     * membership, pids.current=1 (pids.max=1), resource limits and RLIMIT_CPU
     * before releasing it with START. */
    try {
      writeFileSync(join(cgroupPath, 'cgroup.procs'), `${constrainedPid}\n`)
    } catch {
      throw unavailable('Mode B helper could not be placed in its per-request cgroup')
    }
    let memberPids: string[]
    try {
      memberPids = readFileSync(join(cgroupPath, 'cgroup.procs'), 'utf8').trim().split(/\s+/).filter(Boolean)
    } catch {
      throw unavailable('Mode B helper cgroup membership could not be verified')
    }
    if (memberPids.length !== 1 || memberPids[0] !== String(constrainedPid)) {
      throw unavailable('Mode B helper cgroup membership could not be verified')
    }
    let pidsCurrent: string
    try {
      pidsCurrent = readFileSync(join(cgroupPath, 'pids.current'), 'utf8').trim()
    } catch {
      throw unavailable('Mode B helper task count could not be verified')
    }
    if (pidsCurrent !== '1') throw unavailable('Mode B helper must be the only task in its cgroup')
    let procCgroup: string
    try {
      procCgroup = readFileSync(`/proc/${constrainedPid}/cgroup`, 'utf8')
    } catch {
      throw unavailable('Mode B helper cgroup membership could not be verified')
    }
    const located = procCgroup.split('\n').some(line => {
      const separator = line.indexOf('::')
      if (separator < 0) return false
      const path = line.slice(separator + 2)
      return path === `/${cgroupName}` || path.endsWith(`/${cgroupName}`)
    })
    if (!located) throw unavailable('Mode B helper cgroup membership could not be verified')
    let memoryMax: string
    let pidsMax: string
    try {
      memoryMax = readFileSync(join(cgroupPath, 'memory.max'), 'utf8').trim()
      pidsMax = readFileSync(join(cgroupPath, 'pids.max'), 'utf8').trim()
    } catch {
      throw unavailable('Mode B cgroup limits could not be verified')
    }
    if (memoryMax !== String(DIAGNOSTICS_CGROUP_MEMORY_MAX_BYTES)) throw unavailable('Mode B memory limit could not be verified')
    if (pidsMax !== String(DIAGNOSTICS_CGROUP_PIDS_MAX)) throw unavailable('Mode B task limit could not be verified')

    await applyCpuLimit(constrainedPid)
    verifyProcCpuLimit(constrainedPid)
    if (closedFlag || spawnErr) throw unavailable('Mode B helper exited before release')
    if (options.onSpawn) options.onSpawn({ pid: constrainedPid, cgroupPath })

    return {
      child: spawned,
      pid: constrainedPid,
      supervisorPid,
      cgroupPath,
      lines: lineSource,
      send,
      release: () => send('START\n'),
      closeStdin: () => { try { spawned.stdin.end() } catch { /* already closed */ } },
      destroyStdio: () => { destroyStdio?.() },
      isClosed: () => closedFlag,
      exitInfo: () => exit,
      spawnError: () => spawnErr,
      waitClosed,
    }
  } catch (err) {
    if (childPid !== null) {
      try { process.kill(childPid, 'SIGKILL') } catch { /* already gone */ }
    }
    if (supervisorPid !== null) {
      try { process.kill(-supervisorPid, 'SIGKILL') } catch { /* already gone */ }
    }
    if (disposeLines) disposeLines()
    if (destroyStdio) destroyStdio()
    if (closedPromise) await raceWithTimeout(closedPromise, HELPER_CLOSE_TIMEOUT_MS)
    if (dirCreated) await removeCgroupDirectory(cgroupPath)
    if (err instanceof ModeUnavailableError) throw err
    throw unavailable('Mode B helper could not be started')
  }
}

async function removeCgroupDirectory(cgroupPath: string): Promise<boolean> {
  for (let attempt = 0; attempt < CGROUP_REMOVE_ATTEMPTS; attempt++) {
    try {
      rmdirSync(cgroupPath)
      break
    } catch (err) {
      if (errorCode(err) === 'ENOENT') break
    }
    await sleep(CGROUP_REMOVE_DELAY_MS)
  }
  try {
    return !existsSync(cgroupPath)
  } catch {
    return false
  }
}

interface CgroupStats {
  cpuUsageUsec: number | null
  memoryOomKill: number | null
  memoryMax: number | null
  pidsMax: number | null
}

function readKeyedNumbers(path: string): Map<string, number> | null {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  const map = new Map<string, number>()
  for (const line of text.split('\n')) {
    const match = /^([A-Za-z0-9_]+)\s+(\d+)\s*$/.exec(line.trim())
    if (match && match[1] !== undefined && match[2] !== undefined) map.set(match[1], Number(match[2]))
  }
  return map
}

function readCgroupStats(cgroupPath: string): CgroupStats {
  const cpu = readKeyedNumbers(join(cgroupPath, 'cpu.stat'))
  const memory = readKeyedNumbers(join(cgroupPath, 'memory.events'))
  const pids = readKeyedNumbers(join(cgroupPath, 'pids.events'))
  return {
    cpuUsageUsec: cpu?.get('usage_usec') ?? null,
    memoryOomKill: memory?.get('oom_kill') ?? null,
    memoryMax: memory?.get('max') ?? null,
    pidsMax: pids?.get('max') ?? null,
  }
}

interface FinishInfo {
  stats: CgroupStats
  exit: HelperExit | null
  cleanupError: ModeUnavailableError | null
}

/**
 * Kills the helper process group if needed, waits for the child 'close' event
 * (Node has reaped it), reads cgroup accounting and then removes the cgroup.
 * Always safe to call once per session.
 */
async function finishSession(session: HelperSession): Promise<FinishInfo> {
  let cleanupError: ModeUnavailableError | null = null
  session.lines.dispose()
  let closed = session.isClosed()
  if (!closed) {
    killSession(session)
    closed = await session.waitClosed(HELPER_CLOSE_TIMEOUT_MS)
    if (!closed) {
      killSupervisor(session)
      session.destroyStdio()
      closed = await session.waitClosed(HELPER_CLOSE_TIMEOUT_MS)
    }
  }
  if (!closed) cleanupError = unavailable('Mode B helper did not terminate and be reaped')
  const stats = readCgroupStats(session.cgroupPath)
  const removed = await removeCgroupDirectory(session.cgroupPath)
  if (!removed) cleanupError = cleanupError ?? unavailable('Mode B per-request cgroup could not be removed')
  return { stats, exit: session.exitInfo(), cleanupError }
}

/* ------------------------------------------------------------------ */
/* Attestation                                                         */
/* ------------------------------------------------------------------ */

function expectFact(facts: Readonly<Record<string, string>>, key: string, expected: string): void {
  if (facts[key] !== expected) throw unavailable(`Mode B helper attestation failed (${key})`)
}

function validateAttestation(facts: Readonly<Record<string, string>>): void {
  expectFact(facts, 'uid', '0')
  expectFact(facts, 'gid', '0')
  expectFact(facts, 'uid_map', `0 ${hostUid()} 1`)
  expectFact(facts, 'gid_map', `0 ${hostGid()} 1`)
  expectFact(facts, 'caps_eff', '0000000000000000')
  expectFact(facts, 'caps_prm', '0000000000000000')
  expectFact(facts, 'caps_inh', '0000000000000000')
  expectFact(facts, 'caps_bnd', '0000000000000000')
  expectFact(facts, 'nonewprivs', '1')
  expectFact(facts, 'env_count', '0')
  expectFact(facts, 'fds', '0,1')
  const ifaces = facts['net_ifaces']
  if (ifaces === undefined) throw unavailable('Mode B helper attestation failed (net_ifaces)')
  if (ifaces !== 'none') {
    const names = ifaces.split(',')
    if (names.some(name => name !== 'lo')) throw unavailable('Mode B helper attestation failed (net_ifaces)')
  }
  const connect = facts['connect']
  if (connect === undefined || !ACCEPTED_CONNECT_FAILURES.has(connect)) {
    throw unavailable('Mode B helper attestation failed (connect)')
  }
  expectFact(facts, 'db_readable', '1')
  expectFact(facts, 'wal_readable', '1')
  expectFact(facts, 'shm_readable', '1')
  expectFact(facts, 'db_write_open_denied', '1')
  expectFact(facts, 'etc_passwd', 'absent')
  expectFact(facts, 'root_entries', 'db')
  expectFact(facts, 'mounts', EXPECTED_ATTESTATION_MOUNTS)
  expectFact(facts, 'journal_mode', 'wal')
  expectFact(facts, 'query_only', '1')
  expectFact(facts, 'temp_store', '2')
  expectFact(facts, 'snapshot', '1')
  expectFact(facts, 'pid', '1')
  expectFact(facts, 'seccomp', '2')
  let hostPidNs: string
  let hostIpcNs: string
  try {
    hostPidNs = readlinkSync('/proc/self/ns/pid')
    hostIpcNs = readlinkSync('/proc/self/ns/ipc')
  } catch {
    throw unavailable('host PID/IPC namespaces could not be read for attestation')
  }
  const pidNs = facts['pid_ns']
  const ipcNs = facts['ipc_ns']
  if (!pidNs || !/^pid:\[\d+\]$/.test(pidNs) || pidNs === hostPidNs) {
    throw unavailable('Mode B helper attestation failed (pid_ns)')
  }
  if (!ipcNs || !/^ipc:\[\d+\]$/.test(ipcNs) || ipcNs === hostIpcNs) {
    throw unavailable('Mode B helper attestation failed (ipc_ns)')
  }
  const forbiddenMap = parseForbiddenFacts(facts['forbidden'] ?? '', 'attestation')
  requireForbidden(forbiddenMap, [
    'kill', 'ptrace', 'process_vm_readv', 'setns', 'unshare', 'mount',
    'io_uring_setup', 'io_uring_enter', 'io_uring_register',
    ...(process.arch === 'x64' ? ['x32'] : []),
  ], 'attestation')
  expectFact(facts, 'ok', '1')
}

async function runAttestation(options: ModeBOptions, onAttestation?: ModeBAttestationHook): Promise<void> {
  const session = await startSession(options, 'attest', {
    maxLineBytes: ATTESTATION_MAX_LINE_BYTES,
    maxQueuedLines: ATTESTATION_MAX_QUEUED_LINES,
  })
  const facts: Record<string, string> = {}
  const rawLines: string[] = []
  let timedOut = false
  let protocolOverflow = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let finish: FinishInfo | null = null
  let hookError: unknown = null
  try {
    timer = setTimeout(() => {
      timedOut = true
      killSession(session)
    }, ATTEST_TIMEOUT_MS)
    if (!session.release()) throw unavailable('Mode B helper stdin is not writable')
    for (;;) {
      const line = await session.lines.next()
      if (line === null) {
        if (session.lines.overflowed()) protocolOverflow = true
        break
      }
      if (rawLines.length >= 128) throw unavailable('Mode B helper attestation emitted too many lines')
      rawLines.push(line)
      if (line.startsWith('ATTEST ')) {
        const rest = line.slice(7)
        const equals = rest.indexOf('=')
        if (equals > 0) facts[rest.slice(0, equals)] = rest.slice(equals + 1)
      }
    }
  } finally {
    if (timer) clearTimeout(timer)
    finish = await finishSession(session)
  }
  const result = finish
  if (!result) throw unavailable('Mode B helper attestation did not complete')
  if (result.cleanupError) throw result.cleanupError
  if (onAttestation) {
    try {
      onAttestation(facts, rawLines.join('\n'))
    } catch (err) {
      hookError = err
    }
  }
  if (hookError !== null) throw hookError
  if (protocolOverflow) throw unavailable('Mode B helper attestation output exceeded its bound')
  if (timedOut) throw unavailable('Mode B helper attestation timed out')
  if (result.exit === null || result.exit.code !== 0 || result.exit.signal !== null) {
    throw unavailable('Mode B helper attestation did not complete')
  }
  validateAttestation(facts)
}

/* ------------------------------------------------------------------ */
/* Step planning and protocol encoding                                */
/* ------------------------------------------------------------------ */

interface PlannedStep {
  def: SqlStepDefinition
  tokens: string[]
}

function encodeParam(kind: 'text' | 'int', value: SqlValue | undefined): string {
  if (value === null) return 'n'
  if (kind === 'text') {
    if (typeof value !== 'string') throw unavailable('diagnostics SQL text parameter mismatch')
    return Buffer.from(value, 'utf8').toString('hex')
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw unavailable('diagnostics SQL integer parameter mismatch')
  return Buffer.from(String(value), 'ascii').toString('hex')
}

function planSteps(steps: readonly PlannedSqlStep[]): PlannedStep[] {
  return steps.map(step => {
    const def = Object.prototype.hasOwnProperty.call(SQL_STEPS, step.id) ? SQL_STEPS[step.id] : undefined
    if (!def) throw unavailable('unknown diagnostics SQL step')
    if (step.sql !== def.sql) throw unavailable('diagnostics SQL step text mismatch')
    if (step.params.length !== def.params.length) throw unavailable('diagnostics SQL step parameter count mismatch')
    const tokens = def.params.map((param, index) => encodeParam(param.kind, step.params[index]))
    return { def, tokens }
  })
}

function makeStepCommand(plan: PlannedStep, rowLimit: number): string {
  const params = plan.tokens.map(token => ` ${token}`).join('')
  return `STEP ${plan.def.id} ${rowLimit} ${plan.tokens.length}${params}\n`
}

function decodeHexUtf8(hex: string): string | null {
  if (hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) return null
  return Buffer.from(hex, 'hex').toString('utf8')
}

function parseRowLine(line: string): unknown[] | null {
  if (line === 'ROW') return []
  if (!line.startsWith('ROW ')) return null
  const tokens = line.slice(4).split(' ')
  const row: unknown[] = []
  for (const token of tokens) {
    if (token.length === 0) return null
    const tag = token[0]
    const payload = token.slice(1)
    if (tag === 'N') {
      if (payload.length !== 0) return null
      row.push(null)
    } else if (tag === 'T') {
      const text = decodeHexUtf8(payload)
      if (text === null) return null
      row.push(text)
    } else if (tag === 'I') {
      if (!/^-?\d+$/.test(payload)) return null
      const value = Number(payload)
      if (!Number.isSafeInteger(value)) return null
      row.push(value)
    } else if (tag === 'D') {
      if (!/^[0-9a-fA-F]{16}$/.test(payload)) return null
      row.push(Buffer.from(payload, 'hex').readDoubleBE(0))
    } else if (tag === 'B') {
      const blob = decodeHexUtf8(payload)
      if (blob === null) return null
      /* Fixed catalog queries never select BLOBs; decode defensively as text. */
      row.push(blob)
    } else {
      return null
    }
  }
  return row
}

/* ------------------------------------------------------------------ */
/* Execution                                                           */
/* ------------------------------------------------------------------ */

interface NormalizedLimits {
  maxScanRows: number
  readBudgetBytes: number
  wallTimeBudgetMs: number
}

function normalizeLimits(limits: ExecutionLimits): NormalizedLimits {
  const { maxScanRows, readBudgetBytes, wallTimeBudgetMs } = limits
  if (!Number.isSafeInteger(maxScanRows) || maxScanRows < 0 || maxScanRows > MAX_HELPER_ROW_LIMIT) {
    throw unavailable('diagnostics row budget is invalid')
  }
  if (!Number.isSafeInteger(readBudgetBytes) || readBudgetBytes < 0) throw unavailable('diagnostics read budget is invalid')
  if (!Number.isSafeInteger(wallTimeBudgetMs) || wallTimeBudgetMs <= 0) throw unavailable('diagnostics wall-time budget is invalid')
  return { maxScanRows, readBudgetBytes, wallTimeBudgetMs }
}

interface ResultFlags {
  wallTimeUsedMs: number
  wallTimeCapHit: boolean
  cpuTimeUsedMs: number | null
  cpuTimeCapHit: boolean
  osResourceLimitHit: boolean
}

function buildResult(steps: ExecutedStep[], budget: RowBudget, flags: ResultFlags): ExecutionResult {
  const usage: ExecutionUsage = {
    scannedRows: budget.rows,
    readBytes: budget.bytes,
    rowCapHit: budget.rowCapHit,
    readCapHit: budget.readCapHit,
    wallTimeUsedMs: flags.wallTimeUsedMs,
    wallTimeCapHit: flags.wallTimeCapHit,
    cpuTimeLimitSeconds: CPU_TIME_LIMIT_SECONDS,
    cpuTimeUsedMs: flags.cpuTimeUsedMs,
    cpuTimeCapHit: flags.cpuTimeCapHit,
    osResourceLimitHit: flags.osResourceLimitHit,
  }
  return { steps, usage, truncatedBy: executionTruncations(usage) }
}

interface RunHooks {
  onReady?: (info: ModeBReadyInfo) => void | Promise<void>
}

async function executeSteps(
  options: ModeBOptions,
  steps: readonly PlannedSqlStep[],
  limits: ExecutionLimits,
  hooks?: RunHooks,
): Promise<ExecutionResult> {
  const normalized = normalizeLimits(limits)
  const planned = planSteps(steps)
  precheckDatabase(options.dbPath)
  const session = await startSession(options, 'serve', {
    maxLineBytes: protocolLineLimit(normalized.readBudgetBytes),
    maxQueuedLines: MAX_MODE_B_QUEUED_LINES,
  })

  const budget = new RowBudget(normalized.maxScanRows, normalized.readBudgetBytes)
  const executed: ExecutedStep[] = []
  const wallStart = performance.now()
  let wallTimeUsedMs = 0
  let wallExpired = false
  let wallTimer: ReturnType<typeof setTimeout> | null = null
  let terminatedByCap = false
  let sqliteErr = false
  let helperOpenErr = false
  let protocolErr: string | null = null
  let ready = false
  let completedAll = false
  let quitClean = false
  let hookError: unknown = null
  let unexpected: unknown = null
  let finish: FinishInfo | null = null

  try {
    wallTimer = setTimeout(() => {
      wallExpired = true
      killSession(session)
    }, normalized.wallTimeBudgetMs)
    if (!session.release()) throw unavailable('Mode B helper stdin is not writable')

    const readyLine = await session.lines.next()
    if (wallExpired) {
      /* The parent deadline expired before (or during) sandbox setup. */
    } else if (readyLine === 'READY') {
      ready = true
    } else if (readyLine === 'ERR open' || readyLine === 'ERR setup') {
      helperOpenErr = true
    } else if (readyLine === 'ERR rejected') {
      protocolErr = 'helper rejected the start gate'
    } else if (readyLine === null) {
      protocolErr = session.lines.overflowed() ? 'helper output exceeded the bounded line limit before READY' : 'helper exited before READY'
    } else {
      protocolErr = 'unexpected helper output before READY'
    }

    if (ready && hooks?.onReady) {
      try {
        await hooks.onReady({ pid: session.pid, cgroupPath: session.cgroupPath })
      } catch (err) {
        hookError = err
      }
    }

    if (ready && hookError === null && !wallExpired) {
      for (const plan of planned) {
        if (wallExpired || terminatedByCap || budget.exhausted) break
        const rowLimit = budget.remainingRows + 1
        const step: ExecutedStep = { id: plan.def.id, columns: [], rows: [], complete: false }
        executed.push(step)
        if (!session.send(makeStepCommand(plan, rowLimit))) {
          protocolErr = 'helper stdin closed before the step was sent'
          break
        }
        let stop = false
        for (;;) {
          const line = await session.lines.next()
          if (line === null) {
            if (session.lines.overflowed()) {
              budget.readCapHit = true
              terminatedByCap = true
              killSession(session)
              stop = true
              break
            }
            protocolErr = 'helper terminated in the middle of a step'
            stop = true
            break
          }
          if (line.startsWith('COL ')) {
            const name = decodeHexUtf8(line.slice(4))
            if (name === null) {
              protocolErr = 'helper returned an invalid column name'
              stop = true
              break
            }
            step.columns.push(name)
            continue
          }
          if (line === 'ROW' || line.startsWith('ROW ')) {
            const row = parseRowLine(line)
            if (row === null || row.length !== step.columns.length) {
              protocolErr = 'helper returned an invalid row encoding'
              stop = true
              break
            }
            if (!budget.admit(row)) {
              terminatedByCap = true
              killSession(session)
              stop = true
              break
            }
            step.rows.push(row)
            continue
          }
          if (line === 'DONE ok') {
            step.complete = true
            break
          }
          if (line === 'ERR sqlite') {
            sqliteErr = true
            stop = true
            break
          }
          if (line === 'ERR rejected') {
            protocolErr = 'helper rejected a step or its parameters'
            stop = true
            break
          }
          if (line === 'ERR open' || line === 'ERR setup') {
            helperOpenErr = true
            stop = true
            break
          }
          protocolErr = 'unexpected helper output during a step'
          stop = true
          break
        }
        if (stop) break
      }
      if (
        !wallExpired && !terminatedByCap && !sqliteErr && !helperOpenErr && protocolErr === null
        && executed.length === planned.length && executed.every(step => step.complete)
      ) {
        completedAll = true
        wallTimeUsedMs = Math.max(0, Math.round(performance.now() - wallStart))
        if (wallTimer) {
          clearTimeout(wallTimer)
          wallTimer = null
        }
        if (session.send('QUIT\n')) {
          session.closeStdin()
          const closed = await session.waitClosed(HELPER_CLOSE_TIMEOUT_MS)
          if (closed) {
            quitClean = true
          } else {
            killSession(session)
            protocolErr = 'helper did not exit after QUIT'
          }
        } else {
          protocolErr = 'helper stdin closed before QUIT'
        }
      }
    }
  } catch (err) {
    unexpected = err
  } finally {
    if (wallTimer) clearTimeout(wallTimer)
    if (wallTimeUsedMs === 0) wallTimeUsedMs = Math.max(0, Math.round(performance.now() - wallStart))
    finish = await finishSession(session)
  }

  const result = finish
  if (!result) throw unavailable('Mode B helper execution did not finish')
  if (unexpected !== null) {
    if (result.cleanupError) throw result.cleanupError
    throw unexpected instanceof Error ? unexpected : unavailable('Mode B helper execution failed')
  }
  if (result.cleanupError) throw result.cleanupError
  if (hookError !== null) throw hookError

  const exit = result.exit
  const cpuTimeUsedMs = result.stats.cpuUsageUsec === null ? null : Math.round(result.stats.cpuUsageUsec / 1000)
  const memoryHit = (result.stats.memoryOomKill ?? 0) > 0 || (result.stats.memoryMax ?? 0) > 0
  const pidsHit = (result.stats.pidsMax ?? 0) > 0

  /* A row/byte cap is the only reason we killed the helper here: report only that cap. */
  if (terminatedByCap) {
    return buildResult(executed, budget, {
      wallTimeUsedMs, wallTimeCapHit: false, cpuTimeUsedMs, cpuTimeCapHit: false, osResourceLimitHit: false,
    })
  }
  /* Wall-clock expiry is a parent deadline; never report it as a CPU or OS-resource hit. */
  if (wallExpired) {
    return buildResult(executed, budget, {
      wallTimeUsedMs, wallTimeCapHit: true, cpuTimeUsedMs, cpuTimeCapHit: false, osResourceLimitHit: false,
    })
  }
  /*
   * Before READY the snapshot is not established: any failure (other than the
   * parent wall deadline above) means the Mode B backend is unavailable, not
   * a truncated result. Resource-limit evidence only explains step execution.
   */
  if (!ready) {
    if (sqliteErr) throw new SourceReadError('diagnostics SQLite read failed in the Mode B helper')
    if (helperOpenErr) throw unavailable('Mode B helper could not open a read-only WAL snapshot')
    if (protocolErr !== null) throw unavailable(`Mode B helper failed before READY: ${protocolErr}`)
    throw unavailable('Mode B helper did not become ready')
  }
  /* Memory OOM / limit events or pids.max events are OS resource-limit hits. */
  if (memoryHit || pidsHit) {
    return buildResult(executed, budget, {
      wallTimeUsedMs, wallTimeCapHit: false, cpuTimeUsedMs, cpuTimeCapHit: false, osResourceLimitHit: true,
    })
  }
  /* A SQLite error reported by the helper is a source read error unless a resource limit explained it. */
  if (sqliteErr) throw new SourceReadError('diagnostics SQLite read failed in the Mode B helper')
  /* Kernel CPU-limit termination: SIGXCPU, or a signal death with ~1 CPU-second consumed before the wall deadline. */
  const exitSignal = effectiveExitSignal(exit)
  if (exit !== null && exitSignal !== null && (exitSignal === 'SIGXCPU' || (cpuTimeUsedMs !== null && cpuTimeUsedMs >= CPU_LIMIT_EVIDENCE_MS))) {
    return buildResult(executed, budget, {
      wallTimeUsedMs, wallTimeCapHit: false, cpuTimeUsedMs, cpuTimeCapHit: true, osResourceLimitHit: false,
    })
  }
  if (helperOpenErr) throw unavailable('Mode B helper could not open a read-only WAL snapshot')
  if (protocolErr !== null) throw unavailable(`Mode B helper protocol failure: ${protocolErr} (signal=${exit?.signal ?? 'none'} code=${exit?.code ?? 'none'} cpuMs=${cpuTimeUsedMs ?? 'null'} wallMs=${wallTimeUsedMs} memMax=${result.stats.memoryMax ?? 'null'} pidsMax=${result.stats.pidsMax ?? 'null'})`)
  if (!completedAll) throw unavailable('Mode B helper terminated unexpectedly')
  if (!quitClean || exit === null || exit.code !== 0 || exit.signal !== null) {
    throw unavailable('Mode B helper did not exit cleanly')
  }
  return buildResult(executed, budget, {
    wallTimeUsedMs, wallTimeCapHit: false, cpuTimeUsedMs, cpuTimeCapHit: false, osResourceLimitHit: false,
  })
}

/* ------------------------------------------------------------------ */
/* Public factory                                                      */
/* ------------------------------------------------------------------ */

/**
 * Creates the Mode B SQL executor for one fixed helper/database/cgroup configuration.
 * `verify()` must succeed before diagnostics are served; `run()` also verifies
 * once (cached per executor) and then executes each request in a fresh cgroup
 * and helper process. No fallback or retry is ever attempted.
 */
export function createModeBExecutor(options: ModeBOptions): DiagnosticSqlExecutor {
  const opts: ModeBOptions = {
    helperPath: options.helperPath,
    helperDigest: options.helperDigest,
    dbPath: options.dbPath,
    cgroupRoot: options.cgroupRoot,
    onSpawn: options.onSpawn,
    onReady: options.onReady,
    onAttestation: options.onAttestation,
    onSupervisor: options.onSupervisor,
  }
  let verified = false
  let verifying: Promise<void> | null = null

  const verify = async (): Promise<void> => {
    if (verified) return
    if (process.platform !== 'linux') throw unavailable('Mode B requires Linux')
    verifyHelperFile(opts.helperPath, opts.helperDigest)
    precheckDatabase(opts.dbPath)
    ensureCgroupRoot(opts.cgroupRoot)
    if (!resolvePrlimit()) throw unavailable('util-linux prlimit is unavailable')

    await runAttestation(opts, opts.onAttestation)

    /* A second fresh serve session proves the read-only WAL snapshot works end to end. */
    const probeDefinition = SQL_STEPS['diagnostic_probe.one']
    if (!probeDefinition) throw unavailable('diagnostics read probe is unavailable')
    let probe: ExecutionResult
    try {
      probe = await executeSteps(opts, [{ id: probeDefinition.id, sql: probeDefinition.sql, params: [] }], {
        maxScanRows: 1,
        readBudgetBytes: VERIFY_PROBE_READ_BYTES,
        wallTimeBudgetMs: VERIFY_PROBE_WALL_TIME_MS,
      })
    } catch (err) {
      if (err instanceof ModeUnavailableError) throw err
      throw unavailable('Mode B read-only WAL probe failed')
    }
    const step = probe.steps[0]
    const firstRow = step?.rows[0]
    if (
      probe.steps.length !== 1 || !step || step.id !== probeDefinition.id || !step.complete
      || step.rows.length !== 1 || !firstRow || firstRow.length !== 1 || firstRow[0] !== 1
      || probe.usage.rowCapHit || probe.usage.readCapHit || probe.usage.wallTimeCapHit
      || probe.usage.cpuTimeCapHit || probe.usage.osResourceLimitHit || probe.truncatedBy.length !== 0
    ) {
      throw unavailable('Mode B read-only WAL probe failed')
    }
    verified = true
  }

  return {
    mode: 'subprocess-os-limits',
    verify(): Promise<void> {
      return verifyOnce()
    },
    async run(steps: readonly PlannedSqlStep[], limits: ExecutionLimits): Promise<ExecutionResult> {
      await verifyOnce()
      return executeSteps(opts, steps, limits, { onReady: opts.onReady })
    },
  }

  /** Caches a successful verification; a failed verification is not cached and never retried implicitly. */
  function verifyOnce(): Promise<void> {
    if (verified) return Promise.resolve()
    if (!verifying) {
      verifying = verify().finally(() => { verifying = null })
    }
    return verifying
  }
}
