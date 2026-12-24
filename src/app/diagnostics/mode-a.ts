/**
 * Mode A (`instrumented-binding`) diagnostics SQLite executor.
 *
 * Every request runs on a dedicated host-owned Node worker thread (never the
 * parent event loop). The worker loads the host-built N-API addon, opens the
 * orchestrator database read-only with `PRAGMA query_only = ON` and one read
 * transaction, then executes only the fixed SQL steps handed to it. The addon
 * progress handler counts executed SQLite VM instructions every 1,000 opcodes
 * and interrupts the current statement when the shared VM-opcode or
 * monotonic wall-clock budget is reached. The parent separately enforces a
 * wall-clock fallback deadline and terminates the worker if it does not return
 * in time; if worker termination cannot be verified, Mode A is unavailable.
 *
 * `SQLITE_LIMIT_VDBE_OP` / `database.limits.vdbeOp` is never used or claimed:
 * it bounds compiled VDBE program size, not executed instructions.
 */
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import {
  executionTruncations, ModeUnavailableError, SourceReadError,
  type DiagnosticSqlExecutor, type ExecutedStep, type ExecutionLimits, type ExecutionResult, type ExecutionUsage,
  type PlannedSqlStep, type SqlValue,
} from './executor.ts'
import { sqlStep } from './sql-catalog.ts'
import { DIAGNOSTICS_VM_OP_BUDGET } from './types.ts'

export interface ModeAOptions {
  addonPath: string
  addonDigest: string
  dbPath: string
  terminationGraceMs?: number
}

/** Grace period added to the wall-clock budget before the parent terminates the worker. */
const DEFAULT_TERMINATION_GRACE_MS = 150
/** Upper bound for verifying that a terminated worker actually exited. */
const TERMINATION_VERIFY_MS = 2_000
/** Small shared VM-opcode budget used by verify()'s expensive probe. */
const VERIFY_VM_OP_BUDGET = 50_000
/** Wall-clock budget for each verify() probe connection. */
const VERIFY_PROBE_WALL_MS = 2_000
/** Outer deadline for the whole verify() worker. */
const VERIFY_WORKER_TIMEOUT_MS = 10_000

/**
 * Inline worker script. It is plain CommonJS JavaScript evaluated with
 * `new Worker(script, { eval: true, workerData })` so the bundled library needs
 * no separate worker entry file.
 */
const WORKER_SCRIPT = `
'use strict'
const { parentPort, workerData } = require('node:worker_threads')
const crypto = require('node:crypto')
const fs = require('node:fs')

function unavailableError(message) {
  const error = new Error(message)
  error.unavailable = true
  return error
}

function assertAddonFile() {
  let stats
  try {
    stats = fs.lstatSync(workerData.addonPath)
  } catch (error) {
    throw unavailableError('addon is missing: ' + (error && error.message ? error.message : String(error)))
  }
  if (!stats.isFile()) throw unavailableError('addon is not a regular file')
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) throw unavailableError('addon is not owned by the current user')
  if ((stats.mode & 0o022) !== 0) throw unavailableError('addon is group/world writable')
  let digest
  try {
    digest = crypto.createHash('sha256').update(fs.readFileSync(workerData.addonPath)).digest('hex')
  } catch (error) {
    throw unavailableError('addon could not be read: ' + (error && error.message ? error.message : String(error)))
  }
  if (digest !== workerData.addonDigest) throw unavailableError('addon digest does not match the expected digest')
}

function valueByteLength(value) {
  if (value === null || value === undefined) return 0
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8')
  if (typeof value === 'number' || typeof value === 'boolean') return Buffer.byteLength(String(value), 'utf8')
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8') } catch { return 0 }
}

function rowByteLength(row) {
  let total = 0
  for (let index = 0; index < row.length; index += 1) total += valueByteLength(row[index])
  return total
}

function executeSteps(addon, data) {
  const limits = data.limits
  const maxRows = limits.maxScanRows
  const maxBytes = limits.readBudgetBytes
  let rowsUsed = 0
  let bytesUsed = 0
  let rowCapHit = false
  let readCapHit = false
  const outSteps = []
  const db = addon.open(data.dbPath, limits.vmOpBudget, limits.wallTimeBudgetMs)
  try {
    let stopped = false
    for (let stepIndex = 0; stepIndex < data.steps.length; stepIndex += 1) {
      if (stopped) break
      const step = data.steps[stepIndex]
      const remainingRows = Math.max(0, maxRows - rowsUsed)
      let stmt = null
      try {
        stmt = addon.prepare(db, step.sql)
        addon.bind(stmt, step.params.concat([remainingRows + 1]))
        const columns = addon.columns(stmt)
        const rows = []
        let complete = false
        for (;;) {
          if (readCapHit) {
            complete = false
            break
          }
          const remainingBytes = Math.max(0, maxBytes - bytesUsed)
          const result = addon.step(stmt, remainingBytes)
          if (result && result.error) {
            const usage = addon.usage(db)
            if (result.error.interrupt && (usage.vmOpCapHit || usage.wallTimeCapHit)) {
              complete = false
              break
            }
            throw new Error('SQLite step failed (code ' + result.error.code + '): ' + result.error.message)
          }
          if (result && result.rowTooLarge) {
            readCapHit = true
            complete = false
            break
          }
          if (result && result.done) {
            complete = true
            break
          }
          if (rowCapHit || readCapHit) {
            complete = false
            break
          }
          if (rowsUsed >= maxRows) {
            rowCapHit = true
            complete = false
            break
          }
          const bytes = rowByteLength(result.row)
          if (bytesUsed + bytes > maxBytes) {
            readCapHit = true
            complete = false
            break
          }
          rowsUsed += 1
          bytesUsed += bytes
          rows.push(result.row)
        }
        outSteps.push({ id: step.id, columns: columns, rows: rows, complete: complete })
        if (!complete) stopped = true
      } finally {
        if (stmt) addon.finalize(stmt)
      }
    }
    const usage = addon.usage(db)
    return {
      steps: outSteps,
      usage: {
        scannedRows: rowsUsed,
        readBytes: bytesUsed,
        rowCapHit: rowCapHit,
        readCapHit: readCapHit,
        wallTimeUsedMs: usage.wallTimeUsedMs,
        wallTimeCapHit: !!usage.wallTimeCapHit,
        vmOpsUsed: usage.vmOpsUsed,
        vmOpCapHit: !!usage.vmOpCapHit,
      },
    }
  } finally {
    addon.close(db)
  }
}

function verifyAddon(addon, data) {
  const PROBE_VM_BUDGET = data.probeVmOpBudget
  const PROBE_WALL_MS = data.probeWallTimeBudgetMs

  // 1. A normal fixed probe on a read-only connection returns its fixed row.
  let db = addon.open(data.dbPath, 100000, PROBE_WALL_MS)
  let stmt = null
  try {
    stmt = addon.prepare(db, data.oneSql)
    addon.bind(stmt, [2])
    const columns = addon.columns(stmt)
    if (!Array.isArray(columns) || columns.length !== 1 || columns[0] !== 'one') throw new Error('normal probe returned unexpected columns')
    const first = addon.step(stmt, 65536)
    if (!first || first.error || first.done || !Array.isArray(first.row) || first.row.length !== 1 || first.row[0] !== 1) {
      throw new Error('normal probe did not return the fixed row')
    }
    const second = addon.step(stmt, 65536)
    if (!second || second.done !== true) throw new Error('normal probe did not finish')
    const normalUsage = addon.usage(db)
    if (normalUsage.vmOpCapHit || normalUsage.wallTimeCapHit) throw new Error('normal probe hit an execution cap')
    if (normalUsage.progressInterval !== 1000) throw new Error('progress callback interval is not 1,000 VM opcodes')
  } finally {
    if (stmt) addon.finalize(stmt)
    addon.close(db)
  }

  // 2. A write probe is rejected by the read-only connection.
  db = addon.open(data.dbPath, 100000, PROBE_WALL_MS)
  stmt = null
  let writeFailure = null
  let writeSucceeded = false
  try {
    try {
      stmt = addon.prepare(db, data.writeSql)
    } catch (error) {
      writeFailure = error
    }
    if (stmt) {
      const result = addon.step(stmt, 65536)
      if (result && result.error) writeFailure = result.error
      else writeSucceeded = true
    }
  } finally {
    if (stmt) { try { addon.finalize(stmt) } catch (error) { /* close() below finalizes it */ } }
    addon.close(db)
  }
  if (writeSucceeded) throw new Error('write probe unexpectedly executed on a read-only connection')
  if (!writeFailure) throw new Error('write probe produced no result')
  if (writeFailure.interrupt) throw new Error('write probe was interrupted instead of rejected as read-only')
  const writeCode = writeFailure.sqliteCode !== undefined ? writeFailure.sqliteCode : writeFailure.code
  const writeMessage = String(writeFailure.message || '')
  if (writeCode !== 8 && !/readonly|read-only/i.test(writeMessage)) {
    throw new Error('write probe was not rejected as read-only: ' + writeMessage)
  }

  // 3. The expensive probe is interrupted by the shared VM-opcode budget,
  //    proving that the instrumentation counts real executed VM instructions.
  db = addon.open(data.dbPath, PROBE_VM_BUDGET, PROBE_WALL_MS)
  stmt = null
  try {
    stmt = addon.prepare(db, data.expensiveSql)
    addon.bind(stmt, [2])
    let interrupted = false
    let stepFailure = null
    for (;;) {
      const result = addon.step(stmt, 65536)
      if (result && result.done) break
      if (result && result.error) {
        stepFailure = result.error
        if (result.error.interrupt) interrupted = true
        break
      }
      throw new Error('expensive probe returned a row before the VM-opcode cap')
    }
    const usage = addon.usage(db)
    if (!interrupted) throw new Error('expensive probe was not interrupted' + (stepFailure ? ': ' + stepFailure.message : ''))
    if (usage.wallTimeCapHit) throw new Error('wall-clock cap was hit before the VM-opcode cap')
    if (!usage.vmOpCapHit) throw new Error('VM-opcode cap was not recorded')
    if (usage.vmOpsUsed !== PROBE_VM_BUDGET) throw new Error('VM-opcode count did not reach the probe budget')
    if (usage.progressInterval !== 1000) throw new Error('progress callback interval is not 1,000 VM opcodes')
  } finally {
    if (stmt) addon.finalize(stmt)
    addon.close(db)
  }
}

;(function main() {
  let phase = 'load'
  try {
    assertAddonFile()
    const addon = require(workerData.addonPath)
    if (!addon || typeof addon.open !== 'function' || typeof addon.prepare !== 'function' ||
        typeof addon.bind !== 'function' || typeof addon.step !== 'function' ||
        typeof addon.columns !== 'function' || typeof addon.usage !== 'function' || typeof addon.close !== 'function') {
      throw unavailableError('addon does not expose the Mode A API')
    }
    phase = 'source'
    if (workerData.mode === 'verify') {
      verifyAddon(addon, workerData)
      parentPort.postMessage({ ok: true, verified: true })
      return
    }
    if (workerData.mode === 'run') {
      parentPort.postMessage({ ok: true, result: executeSteps(addon, workerData) })
      return
    }
    throw unavailableError('unknown worker job mode')
  } catch (error) {
    parentPort.postMessage({
      ok: false,
      unavailable: phase === 'load' || !!(error && error.unavailable),
      message: error && error.message ? String(error.message) : String(error),
    })
  }
})()
`

interface WorkerUsage {
  scannedRows: number
  readBytes: number
  rowCapHit: boolean
  readCapHit: boolean
  wallTimeUsedMs: number
  wallTimeCapHit: boolean
  vmOpsUsed: number
  vmOpCapHit: boolean
}

interface RunWorkerJob {
  mode: 'run'
  addonPath: string
  addonDigest: string
  dbPath: string
  steps: { id: string; sql: string; params: SqlValue[] }[]
  limits: { maxScanRows: number; readBudgetBytes: number; wallTimeBudgetMs: number; vmOpBudget: number }
}

interface VerifyWorkerJob {
  mode: 'verify'
  addonPath: string
  addonDigest: string
  dbPath: string
  oneSql: string
  expensiveSql: string
  writeSql: string
  probeVmOpBudget: number
  probeWallTimeBudgetMs: number
}

type WorkerMessage =
  | { ok: true; verified?: true; result?: { steps: ExecutedStep[]; usage: WorkerUsage } }
  | { ok: false; unavailable: boolean; message: string }

type SpawnOutcome = { kind: 'message'; message: unknown } | { kind: 'timeout' }

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Verifies the addon file itself: regular, owned, not group/world writable, matching digest. */
async function assertAddonFile(addonPath: string, addonDigest: string): Promise<void> {
  let stats: Awaited<ReturnType<typeof lstat>>
  try {
    stats = await lstat(addonPath)
  } catch (error) {
    throw new ModeUnavailableError(`Mode A addon is unavailable: ${errorMessage(error)}`)
  }
  if (!stats.isFile()) throw new ModeUnavailableError('Mode A addon is not a regular file')
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
    throw new ModeUnavailableError('Mode A addon is not owned by the current user')
  }
  if ((stats.mode & 0o022) !== 0) throw new ModeUnavailableError('Mode A addon is group/world writable')
  let digest: string
  try {
    digest = createHash('sha256').update(await readFile(addonPath)).digest('hex')
  } catch (error) {
    throw new ModeUnavailableError(`Mode A addon could not be read: ${errorMessage(error)}`)
  }
  if (digest !== addonDigest) throw new ModeUnavailableError('Mode A addon digest does not match the configured digest')
}

/**
 * Spawns the inline worker and waits for its result. On the fallback deadline
 * the worker is terminated and the returned promise only settles after worker
 * termination is verified (or fails with ModeUnavailableError when it cannot
 * be verified).
 */
function spawnWorker(job: RunWorkerJob | VerifyWorkerJob, timeoutMs: number): Promise<SpawnOutcome> {
  return new Promise((resolvePromise, rejectPromise) => {
    let worker: Worker
    try {
      worker = new Worker(WORKER_SCRIPT, { eval: true, workerData: job })
    } catch (error) {
      rejectPromise(new ModeUnavailableError(`Mode A worker could not start: ${errorMessage(error)}`))
      return
    }
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const clearTimer = (): void => {
      if (timer !== undefined) { clearTimeout(timer); timer = undefined }
    }
    const rejectOnce = (error: Error): void => {
      if (settled) return
      settled = true
      clearTimer()
      rejectPromise(error)
    }
    worker.once('error', (error) => {
      rejectOnce(new ModeUnavailableError(`Mode A worker failed: ${errorMessage(error)}`))
    })
    worker.once('exit', (code) => {
      rejectOnce(new ModeUnavailableError(`Mode A worker exited before returning a result (code ${String(code)})`))
    })
    worker.once('message', (message: unknown) => {
      if (settled) return
      settled = true
      clearTimer()
      // `unref()` only removes the thread from the event loop's reference count;
      // it does not stop a native addon from keeping the forks child alive. The
      // result is already delivered, so terminate deterministically and only
      // settle after the thread has stopped. `terminate()` rejects when the
      // worker already exited after posting; that is not a failure.
      worker.terminate().then(
        () => resolvePromise({ kind: 'message', message }),
        () => resolvePromise({ kind: 'message', message }),
      )
    })
    timer = setTimeout(() => {
      if (settled) return
      settled = true
      timer = undefined
      let termination: Promise<number>
      try {
        termination = worker.terminate()
      } catch (error) {
        rejectPromise(new ModeUnavailableError(`Mode A worker could not be terminated: ${errorMessage(error)}`))
        return
      }
      let verificationTimer: ReturnType<typeof setTimeout> | undefined
      const verification = new Promise<never>((_resolve, reject) => {
        verificationTimer = setTimeout(() => {
          reject(new ModeUnavailableError('Mode A worker termination could not be verified in time'))
        }, TERMINATION_VERIFY_MS)
      })
      Promise.race([termination, verification]).then(() => {
        if (verificationTimer !== undefined) clearTimeout(verificationTimer)
        resolvePromise({ kind: 'timeout' })
      }, (error: unknown) => {
        if (verificationTimer !== undefined) clearTimeout(verificationTimer)
        rejectPromise(new ModeUnavailableError(`Mode A worker could not be terminated: ${errorMessage(error)}`))
      })
    }, timeoutMs)
  })
}

function validUsage(usage: WorkerUsage | undefined): usage is WorkerUsage {
  if (!usage || typeof usage !== 'object') return false
  return typeof usage.scannedRows === 'number' && Number.isFinite(usage.scannedRows) &&
    typeof usage.readBytes === 'number' && Number.isFinite(usage.readBytes) &&
    typeof usage.rowCapHit === 'boolean' && typeof usage.readCapHit === 'boolean' &&
    typeof usage.wallTimeUsedMs === 'number' && Number.isFinite(usage.wallTimeUsedMs) &&
    typeof usage.wallTimeCapHit === 'boolean' &&
    typeof usage.vmOpsUsed === 'number' && Number.isFinite(usage.vmOpsUsed) &&
    typeof usage.vmOpCapHit === 'boolean'
}

function timeoutResult(wallTimeBudgetMs: number, elapsedMs: number): ExecutionResult {
  const usage: ExecutionUsage = {
    scannedRows: 0,
    readBytes: 0,
    rowCapHit: false,
    readCapHit: false,
    wallTimeUsedMs: Math.max(wallTimeBudgetMs, elapsedMs),
    wallTimeCapHit: true,
    vmOpsUsed: 0,
    vmOpCapHit: false,
  }
  return { steps: [], usage, truncatedBy: executionTruncations(usage) }
}

/** Creates the Mode A executor for one host-configured addon and database path. */
export function createModeAExecutor(options: ModeAOptions): DiagnosticSqlExecutor {
  const addonPath = resolve(options.addonPath)
  const dbPath = resolve(options.dbPath)
  const addonDigest = options.addonDigest.trim().toLowerCase()
  const graceMs = typeof options.terminationGraceMs === 'number' && Number.isFinite(options.terminationGraceMs) && options.terminationGraceMs >= 0
    ? options.terminationGraceMs
    : DEFAULT_TERMINATION_GRACE_MS
  let verified = false

  return {
    mode: 'instrumented-binding',

    async verify(): Promise<void> {
      if (verified) return
      await assertAddonFile(addonPath, addonDigest)
      const one = sqlStep('diagnostic_probe.one')
      const expensive = sqlStep('diagnostic_probe.expensive')
      const write = sqlStep('diagnostic_probe.write')
      const outcome = await spawnWorker({
        mode: 'verify',
        addonPath,
        addonDigest,
        dbPath,
        oneSql: one.sql,
        expensiveSql: expensive.sql,
        writeSql: write.sql,
        probeVmOpBudget: VERIFY_VM_OP_BUDGET,
        probeWallTimeBudgetMs: VERIFY_PROBE_WALL_MS,
      }, VERIFY_WORKER_TIMEOUT_MS + graceMs)
      if (outcome.kind === 'timeout') {
        throw new ModeUnavailableError('Mode A verification worker did not finish before its deadline')
      }
      const message = outcome.message as WorkerMessage | null | undefined
      if (!message || message.ok !== true || message.verified !== true) {
        const detail = message && message.ok === false ? message.message : 'verification worker returned an invalid result'
        throw new ModeUnavailableError(`Mode A verification failed: ${detail}`)
      }
      verified = true
    },

    async run(steps: readonly PlannedSqlStep[], limits: ExecutionLimits): Promise<ExecutionResult> {
      // Fail closed whenever the addon is missing, replaced or made writable.
      await assertAddonFile(addonPath, addonDigest)
      if (!Number.isSafeInteger(limits.maxScanRows) || limits.maxScanRows < 0) {
        throw new RangeError('maxScanRows must be a non-negative integer')
      }
      if (!Number.isSafeInteger(limits.readBudgetBytes) || limits.readBudgetBytes < 0) {
        throw new RangeError('readBudgetBytes must be a non-negative integer')
      }
      if (!Number.isFinite(limits.wallTimeBudgetMs) || limits.wallTimeBudgetMs <= 0) {
        throw new RangeError('wallTimeBudgetMs must be a positive number')
      }
      const vmOpBudget = limits.vmOpBudget ?? DIAGNOSTICS_VM_OP_BUDGET
      if (!Number.isSafeInteger(vmOpBudget) || vmOpBudget <= 0) {
        throw new RangeError('vmOpBudget must be a positive integer')
      }
      const planned = steps.map(step => ({ id: step.id, sql: step.sql, params: [...step.params] as SqlValue[] }))
      const startedAt = performance.now()
      const outcome = await spawnWorker({
        mode: 'run',
        addonPath,
        addonDigest,
        dbPath,
        steps: planned,
        limits: {
          maxScanRows: limits.maxScanRows,
          readBudgetBytes: limits.readBudgetBytes,
          wallTimeBudgetMs: limits.wallTimeBudgetMs,
          vmOpBudget,
        },
      }, limits.wallTimeBudgetMs + graceMs)
      if (outcome.kind === 'timeout') {
        // The parent fallback deadline fired and the worker was terminated (and
        // that termination was verified) before we got here.
        return timeoutResult(limits.wallTimeBudgetMs, performance.now() - startedAt)
      }
      const message = outcome.message as WorkerMessage | null | undefined
      if (!message || typeof message !== 'object' || typeof message.ok !== 'boolean') {
        throw new ModeUnavailableError('Mode A worker returned an invalid response')
      }
      if (message.ok === false) {
        const detail = typeof message.message === 'string' ? message.message : 'worker failed'
        if (message.unavailable) throw new ModeUnavailableError(`Mode A execution is unavailable: ${detail}`)
        throw new SourceReadError(`Diagnostics source could not be read: ${detail}`)
      }
      const result = message.result
      if (!result || !Array.isArray(result.steps) || !validUsage(result.usage)) {
        throw new ModeUnavailableError('Mode A worker returned an invalid result')
      }
      const usage: ExecutionUsage = {
        scannedRows: result.usage.scannedRows,
        readBytes: result.usage.readBytes,
        rowCapHit: result.usage.rowCapHit,
        readCapHit: result.usage.readCapHit,
        wallTimeUsedMs: result.usage.wallTimeUsedMs,
        wallTimeCapHit: result.usage.wallTimeCapHit,
        vmOpsUsed: result.usage.vmOpsUsed,
        vmOpCapHit: result.usage.vmOpCapHit,
      }
      return {
        steps: result.steps,
        usage,
        truncatedBy: executionTruncations(usage),
      }
    },
  }
}
