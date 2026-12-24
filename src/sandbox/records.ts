/**
 * Host-only operation records, audit log, quarantine and crash recovery for U16-C.
 *
 * Operation records live under `<BROKER_FS>/operations/` (0700, JSON files 0600,
 * never mounted into a Worker container). A record is written before any gated Git
 * child starts and is removed only after the scope, temp repository and incoming
 * bundle are confirmed gone. Age never deletes anything: recovery removes only
 * data whose scope is confirmed terminated; ambiguous leftovers are quarantined.
 */
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { readProcessState, type TerminationVerdict } from './gate.ts'
import { safeSegment } from './layout.ts'

export const OPERATIONS_MODE = 0o700
export const RECORD_MODE = 0o600

export type OperationKind = 'git.fetch' | 'git.push' | 'gh' | 'lark'

/** One host-side broker operation, persisted as JSON under `<BROKER_FS>/operations/`. */
export interface OperationRecord {
  version: 1
  opId: string
  kind: OperationKind
  assignmentId: string
  ticketId?: string
  generation?: number
  instanceId: string
  brokerPid: number
  brokerStarttime: string
  unit?: string
  gatePid?: number
  gateStarttime?: string
  cgroupPath?: string
  tempDirectory?: string
  state: 'running' | 'quarantined'
  detail?: string
  createdAt: string
  updatedAt: string
}

/** Writes `content` atomically: temp file in the same directory, fsync, rename. */
export function atomicWriteFile(path: string, content: string, mode = RECORD_MODE): void {
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`Refusing to write through a symlink: ${path}`)
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  const fd = openSync(temporary, 'wx', mode)
  try {
    writeSync(fd, content)
    fsyncSync(fd)
  } catch (error) {
    closeSync(fd)
    try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
    throw error
  }
  closeSync(fd)
  try {
    chmodSync(temporary, mode)
    renameSync(temporary, path)
  } catch (error) {
    try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
    throw error
  }
}

/** Ensures a directory exists with the required mode and ownership, refusing anything else. */
export function ensurePrivateDirectory(path: string, mode: number): void {
  if (existsSync(path)) {
    const stats = lstatSync(path)
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error(`${path} is not a plain directory`)
    if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) throw new Error(`${path} is not owned by the service user`)
    if ((stats.mode & 0o777) !== mode) throw new Error(`${path} has mode ${(stats.mode & 0o777).toString(8)}, expected ${mode.toString(8)}`)
    return
  }
  mkdirSync(path, { recursive: true, mode })
  chmodSync(path, mode)
}

/** Test hooks for operation record durability; production uses the defaults. */
export interface OperationRecordsHooks {
  /** Called before each durable record write; throwing simulates ENOSPC/EIO for acceptance tests. */
  beforeWrite?: (action: 'create' | 'update', opId: string) => void
}

/** The durable operation records under `<BROKER_FS>/operations/`. */
export class OperationRecords {
  constructor(readonly directory: string, private readonly hooks: OperationRecordsHooks = {}) {}

  private pathOf(opId: string): string {
    if (!/^[A-Za-z0-9_-]{1,96}$/.test(opId)) throw new Error(`Invalid operation id: ${opId}`)
    return join(this.directory, `${opId}.json`)
  }

  create(record: OperationRecord): void {
    ensurePrivateDirectory(this.directory, OPERATIONS_MODE)
    this.hooks.beforeWrite?.('create', record.opId)
    atomicWriteFile(this.pathOf(record.opId), `${JSON.stringify(record, null, 2)}\n`, RECORD_MODE)
  }

  update(opId: string, patch: Partial<OperationRecord>): OperationRecord {
    const current = this.get(opId)
    if (!current) throw new Error(`Operation record ${opId} does not exist`)
    const next: OperationRecord = { ...current, ...patch, opId: current.opId, version: 1, updatedAt: new Date().toISOString() }
    this.hooks.beforeWrite?.('update', current.opId)
    atomicWriteFile(this.pathOf(opId), `${JSON.stringify(next, null, 2)}\n`, RECORD_MODE)
    return next
  }

  get(opId: string): OperationRecord | undefined {
    const path = this.pathOf(opId)
    try {
      const stats = lstatSync(path)
      if (!stats.isFile() || stats.isSymbolicLink()) return undefined
      return JSON.parse(readFileSync(path, 'utf8')) as OperationRecord
    } catch {
      return undefined
    }
  }

  remove(opId: string): void {
    rmSync(this.pathOf(opId), { force: true })
  }

  /** Reads every record and reports malformed files instead of silently dropping them. */
  scan(): { records: OperationRecord[]; malformed: string[] } {
    if (!existsSync(this.directory)) return { records: [], malformed: [] }
    const records: OperationRecord[] = []
    const malformed: string[] = []
    for (const name of readdirSync(this.directory)) {
      if (!name.endsWith('.json')) continue
      const path = join(this.directory, name)
      try {
        const stats = lstatSync(path)
        if (!stats.isFile() || stats.isSymbolicLink()) { malformed.push(path); continue }
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<OperationRecord>
        if (parsed?.version !== 1 || typeof parsed.opId !== 'string' || typeof parsed.instanceId !== 'string'
          || typeof parsed.brokerPid !== 'number' || typeof parsed.brokerStarttime !== 'string'
          || typeof parsed.assignmentId !== 'string' || typeof parsed.state !== 'string') {
          malformed.push(path)
          continue
        }
        records.push(parsed as OperationRecord)
      } catch {
        malformed.push(path)
      }
    }
    return { records, malformed }
  }
}

/** The authenticated caller principal, as the audit row records it (never a claimed value). */
export interface AuditPrincipal { kind: string; accountId: string }

/**
 * One audit row. It never contains secret contents: the capability, the request nonce, the dispatch
 * ticket nonce and every payload are absent, and an operation payload appears only as its digest.
 */
export interface AuditEntry {
  at: string
  op: string
  assignmentId?: string
  ticketId?: string
  generation?: number
  result: 'allow' | 'deny'
  code?: string
  exitCode?: number | null
  bytes?: number
  detail?: string
  /** The derived principal the request was accepted for (§6.2.1 step 2). */
  principal?: AuditPrincipal
  ticketGeneration?: number
  assignmentGeneration?: number
  grantId?: string
  grantGeneration?: number
  role?: string
  /** The grant record's revision the decision was made against. */
  grantRevision?: number
  /** The coordinator's authorization revision the decision was made against (§6.2.2 rule 8). */
  authorizationRevision?: number
  /** The single-use dispatch ticket and the operation it covers (§6.2.2). */
  dispatchTicketId?: string
  operationDigest?: string
  /** When the started commit happened: the linearization point. */
  linearizedAt?: string
  /** When an already-started operation reported its outcome; absent while it is unresolved. */
  settledAt?: string
  /** The event that fenced an in-flight call. */
  fencedBy?: string
}

/** Append-only JSON-lines audit under `<BROKER_FS>/operations/audit.jsonl` (0600). */
export class BrokerAudit {
  readonly path: string
  constructor(directory: string, onError?: (error: unknown) => void) {
    this.directory = directory
    this.path = join(directory, 'audit.jsonl')
    this.onError = onError ?? (() => undefined)
  }
  private readonly directory: string
  private readonly onError: (error: unknown) => void

  /** Appends one audit row without blocking the event loop. */
  async append(entry: AuditEntry): Promise<void> {
    try {
      ensurePrivateDirectory(this.directory, OPERATIONS_MODE)
      await appendFile(this.path, `${JSON.stringify(entry)}\n`, { mode: RECORD_MODE })
    } catch (error) {
      this.onError(error)
    }
  }
}

/** Moves a path into the quarantine directory; never deletes. Returns the new path or an error string. */
export function quarantinePath(source: string, quarantineRoot: string, name: string): { ok: true; path: string } | { ok: false; error: string } {
  try {
    ensurePrivateDirectory(quarantineRoot, OPERATIONS_MODE)
    const base = name.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120) || 'item'
    for (let attempt = 0; attempt < 100; attempt++) {
      const target = join(quarantineRoot, attempt === 0 ? base : `${base}.${attempt}`)
      if (existsSync(target)) continue
      renameSync(source, target)
      return { ok: true, path: target }
    }
    return { ok: false, error: `no free quarantine name for ${name}` }
  } catch (error) {
    return { ok: false, error: String(error) }
  }
}

/** Moves a path into quarantine; tests may inject a failure. */
export type QuarantineFunction = (source: string, quarantineRoot: string, name: string) =>
  { ok: true; path: string } | { ok: false; error: string }

export interface SweepContext {
  records: OperationRecords
  brokerFs: string
  quarantineRoot: string
  instanceId: string
  brokerPid: number
  brokerStarttime: string
  /** Quarantine implementation; defaults to {@link quarantinePath}. */
  quarantine?: QuarantineFunction
  /** Reads /proc (injectable for tests). */
  readFile?: (path: string) => string
  /** Confirms that a recorded scope ended; defaults to `terminated` when no unit was started. */
  confirmTermination: (record: OperationRecord) => Promise<TerminationVerdict>
  killUnit: (unit: string) => Promise<void>
  report: (message: string) => void
}

export interface SweepResult { kept: string[]; removed: string[]; quarantined: string[] }

/** True when `path` is inside one of this broker's never-mounted `work/tmp` directories. */
export function isBrokerTempPath(path: string, brokerFs: string): boolean {
  return path.startsWith(`${brokerFs}/`) && /\/work\/tmp\/[^/]+$/.test(path) && !path.includes('/../')
}

/**
 * Recovers operation state at broker startup:
 * - active operations of this instance and live broker instances are kept;
 * - records of dead brokers are recovered only after their scope is confirmed terminated,
 *   then their temp directory and record are removed;
 * - anything ambiguous is quarantined, never deleted;
 * - leftover temp directories without a record are quarantined, never deleted.
 */
export async function sweepOperations(context: SweepContext): Promise<SweepResult> {
  const result: SweepResult = { kept: [], removed: [], quarantined: [] }
  const readFile = context.readFile ?? (path => readFileSync(path, 'utf8'))
  const quarantine: QuarantineFunction = context.quarantine ?? quarantinePath
  const { records, malformed } = context.records.scan()
  for (const path of malformed) {
    const moved = quarantine(path, context.quarantineRoot, `malformed-record-${path.split('/').pop()}`)
    if (moved.ok) { result.quarantined.push(path); context.report(`malformed operation record moved to ${moved.path}`) }
    else { result.kept.push(path); context.report(`malformed operation record ${path} could not be quarantined: ${moved.error}`) }
  }
  const referenced = new Set<string>()
  for (const record of records) {
    if (record.tempDirectory) referenced.add(record.tempDirectory)
    if (record.instanceId === context.instanceId) { result.kept.push(record.opId); continue }
    const broker = readProcessState(record.brokerPid, readFile)
    // A record of an earlier service instance in THIS process has the same live pid/starttime but a
    // different instanceId; it is not a live broker. Only another live process counts as live.
    const sameProcess = record.brokerPid === context.brokerPid && record.brokerStarttime === context.brokerStarttime
    if (!sameProcess && broker !== 'gone' && broker !== 'unreadable' && broker.state !== 'Z' && broker.state !== 'X'
      && broker.starttime === record.brokerStarttime) {
      result.kept.push(record.opId)
      continue
    }
    if (!sameProcess && broker === 'unreadable') {
      result.kept.push(record.opId)
      context.report(`operation ${record.opId}: the recorded broker process is unreadable; kept for an operator`)
      continue
    }
    let verdict: TerminationVerdict
    if (record.unit === undefined) {
      verdict = { state: 'terminated' }
    } else {
      await context.killUnit(record.unit).catch(() => undefined)
      verdict = await context.confirmTermination(record)
    }
    if (verdict.state !== 'terminated') {
      result.kept.push(record.opId)
      context.report(`operation ${record.opId}: scope not confirmed terminated (${verdict.state}: ${verdict.detail}); quarantined`)
      try {
        context.records.update(record.opId, { state: 'quarantined', detail: `${verdict.state}: ${verdict.detail}` })
      } catch (error) {
        context.report(`operation ${record.opId}: could not update the record: ${String(error)}`)
      }
      continue
    }
    if (record.tempDirectory) {
      if (!isBrokerTempPath(record.tempDirectory, context.brokerFs)) {
        result.kept.push(record.opId)
        context.report(`operation ${record.opId}: temp directory ${record.tempDirectory} is outside the broker temp root; not touching it`)
        continue
      }
      // A fetch that crashed between moving the old mirror aside and moving the refreshed mirror in
      // leaves the Assignment mirror absent; restore it from the swap directory before sweeping.
      try {
        restoreFetchMirror(record, context.brokerFs, context.report)
      } catch (error) {
        result.kept.push(record.opId)
        context.report(`operation ${record.opId}: could not restore the Assignment mirror: ${String(error)}`)
        continue
      }
      try {
        rmSync(record.tempDirectory, { recursive: true, force: true })
      } catch (error) {
        result.kept.push(record.opId)
        context.report(`operation ${record.opId}: could not remove ${record.tempDirectory}: ${String(error)}`)
        continue
      }
    }
    try {
      context.records.remove(record.opId)
      result.removed.push(record.opId)
    } catch (error) {
      result.kept.push(record.opId)
      context.report(`operation ${record.opId}: could not remove the record: ${String(error)}`)
    }
  }
  // Leftover temp directories without any record: quarantine, never delete.
  const brokerFs = context.brokerFs
  if (existsSync(brokerFs)) {
    for (const assignment of readdirSync(brokerFs)) {
      const tmpRoot = join(brokerFs, assignment, 'work', 'tmp')
      if (!existsSync(tmpRoot)) continue
      for (const entry of readdirSync(tmpRoot)) {
        const path = join(tmpRoot, entry)
        if (referenced.has(path)) continue
        let isDirectory = false
        try { isDirectory = statSync(path).isDirectory() } catch { continue }
        if (!isDirectory) continue
        const moved = quarantine(path, context.quarantineRoot, `${assignment}-${entry}`)
        if (moved.ok) { result.quarantined.push(path); context.report(`unrecorded temp directory quarantined at ${moved.path}`) }
        else { result.kept.push(path); context.report(`unrecorded temp directory ${path} could not be quarantined: ${moved.error}`) }
      }
    }
  }
  return result
}

/**
 * Restores an Assignment mirror lost by a crash between the fetch swap's two renames.
 * When the `swap` marker exists and `<brokerFs>/<assignmentId>/git/origin.git` is absent,
 * the refreshed `staging.git` (else the previous `old.git`) is moved back into place.
 * A temp directory without the swap marker (a fetch that failed or crashed before the swap)
 * is never promoted into the mirror.
 */
export function restoreFetchMirror(record: Pick<OperationRecord, 'kind' | 'assignmentId' | 'tempDirectory'>, brokerFs: string,
  report: (message: string) => void): void {
  if (record.kind !== 'git.fetch' || !record.tempDirectory) return
  const hasMarker = existsSync(join(record.tempDirectory, 'swap'))
  const hasOld = existsSync(join(record.tempDirectory, 'old.git'))
  // The marker proves a swap started in this implementation; an old.git without a marker also proves
  // the first rename happened, so the previous mirror can be restored safely.
  if (!hasMarker && !hasOld) return
  let mirror: string
  try {
    mirror = join(brokerFs, safeSegment(record.assignmentId), 'git', 'origin.git')
  } catch (error) {
    throw new Error(`invalid Assignment id in the fetch record: ${String(error)}`)
  }
  if (existsSync(mirror)) return
  const gitParent = join(brokerFs, safeSegment(record.assignmentId), 'git')
  if (existsSync(gitParent)) {
    const stats = lstatSync(gitParent)
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error(`${gitParent} is not a plain directory`)
    if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) throw new Error(`${gitParent} is not owned by the service user`)
    if ((stats.mode & 0o777) !== 0o700) throw new Error(`${gitParent} has mode ${(stats.mode & 0o777).toString(8)}, expected 700`)
  } else {
    mkdirSync(gitParent, { recursive: true, mode: 0o700 })
  }
  const candidates: readonly (readonly [string, string])[] = hasMarker
    ? [['staging.git', 'refreshed'], ['old.git', 'previous']]
    : [['old.git', 'previous']]
  for (const [name, label] of candidates) {
    const candidate = join(record.tempDirectory, name)
    if (!existsSync(candidate)) continue
    renameSync(candidate, mirror)
    report(`restored the ${label} mirror of ${record.assignmentId} from ${candidate}`)
    return
  }
}

/** Removes a directory tree and reports whether it is gone. Never throws. */
export function removeVerified(path: string): boolean {
  try {
    rmSync(path, { recursive: true, force: true })
    return !existsSync(path)
  } catch {
    return false
  }
}

/** True when `path` exists and is a plain file. */
export function plainFileExists(path: string): boolean {
  try {
    const stats = lstatSync(path)
    return stats.isFile() && !stats.isSymbolicLink()
  } catch {
    return false
  }
}
