/**
 * Mode A (`instrumented-binding`) diagnostics executor tests.
 *
 * The addon is compiled once from scripts/diagnostics/build-mode-a.sh; the
 * whole suite is skipped when no compiler, Node headers or working build is
 * available on the host.
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { rowByteLength } from '../src/app/diagnostics/budget.ts'
import { ModeUnavailableError, SourceReadError, type ExecutionLimits, type PlannedSqlStep } from '../src/app/diagnostics/executor.ts'
import { createModeAExecutor, type ModeAOptions } from '../src/app/diagnostics/mode-a.ts'
import { sqlStep } from '../src/app/diagnostics/sql-catalog.ts'
import { DiagnosticsService } from '../src/app/diagnostics/service.ts'
import { Store } from '../src/app/store.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))

/** Builds the addon before the suite is declared so a missing toolchain skips instead of failing. */
const artifact = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'diagnostics-mode-a-addon-'))
  try {
    const path = join(dir, 'mode-a.node')
    const digest = execFileSync(join(ROOT, 'scripts', 'diagnostics', 'build-mode-a.sh'), [path], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error('build script did not print a sha256 digest')
    return { dir, path, digest }
  } catch {
    rmSync(dir, { recursive: true, force: true })
    return null
  }
})()

const PROBE_ONE = sqlStep('diagnostic_probe.one')
const PROBE_EXPENSIVE = sqlStep('diagnostic_probe.expensive')
const PROBE_WRITE = sqlStep('diagnostic_probe.write')
const COUNTERS = sqlStep('capability_denials.counters')
const AGGREGATE = sqlStep('capability_denials.aggregate')

const BYTE_VALUE = (letter: string): string => letter.repeat(40)
const KV_ROWS: readonly (readonly [string, string])[] = [
  ['capability-denied:a', BYTE_VALUE('a')],
  ['capability-denied:b', BYTE_VALUE('b')],
  ['capability-denied:c', BYTE_VALUE('c')],
  ['capability-denied:d', BYTE_VALUE('d')],
  ['capability-denied-aggregate', 'aggregate'.repeat(5)],
]

function stepOf(definition: { id: string; sql: string }): PlannedSqlStep {
  return { id: definition.id, sql: definition.sql, params: [] }
}

const NORMAL_LIMITS: ExecutionLimits = {
  maxScanRows: 1000,
  readBudgetBytes: 8 * 1024 * 1024,
  wallTimeBudgetMs: 5_000,
  vmOpBudget: 1_000_000,
}

describe.skipIf(artifact === null)('Mode A instrumented-binding executor', () => {
  const addon = artifact!
  let dbDir = ''
  let dbPath = ''

  beforeAll(() => {
    dbDir = mkdtempSync(join(tmpdir(), 'diagnostics-mode-a-db-'))
    dbPath = join(dbDir, 'orchestrator.sqlite')
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      const insert = db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)')
      for (const [key, value] of KV_ROWS) insert.run(key, value)
    } finally {
      db.close()
    }
  })

  afterAll(() => {
    rmSync(dbDir, { recursive: true, force: true })
    rmSync(addon.dir, { recursive: true, force: true })
  })

  function options(overrides: Partial<ModeAOptions> = {}): ModeAOptions {
    return { addonPath: addon.path, addonDigest: addon.digest, dbPath, ...overrides }
  }

  it('verifies the addon and rejects a wrong digest, missing addon or writable copy', async () => {
    const executor = createModeAExecutor(options())
    await expect(executor.verify()).resolves.toBeUndefined()
    // A second verify is served from the cached success.
    await expect(executor.verify()).resolves.toBeUndefined()

    const wrongDigest = createModeAExecutor(options({ addonDigest: '0'.repeat(64) }))
    await expect(wrongDigest.verify()).rejects.toBeInstanceOf(ModeUnavailableError)

    const missing = createModeAExecutor(options({ addonPath: join(addon.dir, 'does-not-exist.node') }))
    await expect(missing.verify()).rejects.toBeInstanceOf(ModeUnavailableError)

    const writablePath = join(addon.dir, 'writable.node')
    copyFileSync(addon.path, writablePath)
    chmodSync(writablePath, 0o666)
    const writable = createModeAExecutor(options({ addonPath: writablePath }))
    await expect(writable.verify()).rejects.toBeInstanceOf(ModeUnavailableError)

    const missingDb = createModeAExecutor(options({ dbPath: join(dbDir, 'missing.sqlite') }))
    await expect(missingDb.verify()).rejects.toBeInstanceOf(ModeUnavailableError)
  })

  it('executes fixed probe steps and rejects a write probe without changing the database', async () => {
    const executor = createModeAExecutor(options())
    await executor.verify()

    const result = await executor.run([stepOf(PROBE_ONE)], NORMAL_LIMITS)
    expect(result.steps).toEqual([
      { id: 'diagnostic_probe.one', columns: ['one'], rows: [[1]], complete: true },
    ])
    expect(result.usage).toMatchObject({
      scannedRows: 1,
      rowCapHit: false,
      readCapHit: false,
      wallTimeCapHit: false,
      vmOpCapHit: false,
    })
    expect(result.usage.readBytes).toBeGreaterThan(0)
    expect(result.usage.wallTimeUsedMs).toBeGreaterThanOrEqual(0)
    expect(result.usage.vmOpsUsed).toBeGreaterThanOrEqual(0)
    expect(result.truncatedBy).toEqual([])

    await expect(executor.run([stepOf(PROBE_WRITE)], NORMAL_LIMITS)).rejects.toBeInstanceOf(SourceReadError)

    // The write probe must not have created its table; the connection is read-only.
    const check = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = check.prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE name = ?').get('diagnostics_write_probe')
      expect(Number((row as { n: number }).n)).toBe(0)
    } finally {
      check.close()
    }
  })

  it('terminates the result worker instead of relying on unref alone', async () => {
    const terminate = vi.spyOn(Worker.prototype, 'terminate')
    try {
      const executor = createModeAExecutor(options())
      await executor.verify()
      await executor.run([stepOf(PROBE_ONE)], NORMAL_LIMITS)
      expect(terminate).toHaveBeenCalled()
    } finally {
      terminate.mockRestore()
    }
  })

  it('stops at the shared VM-opcode budget without running later steps', async () => {
    const executor = createModeAExecutor(options())
    await executor.verify()
    const vmOpBudget = 50_000
    const started = performance.now()
    const result = await executor.run(
      [stepOf(PROBE_EXPENSIVE), stepOf(PROBE_ONE)],
      { maxScanRows: 1000, readBudgetBytes: 1024 * 1024, wallTimeBudgetMs: 5_000, vmOpBudget },
    )
    const elapsed = performance.now() - started

    expect(result.usage.vmOpCapHit).toBe(true)
    expect(result.usage.vmOpsUsed).toBe(vmOpBudget)
    expect(result.usage.vmOpsUsed).toBeLessThanOrEqual(vmOpBudget)
    expect(result.usage.wallTimeCapHit).toBe(false)
    expect(result.truncatedBy).toContain('vm_op_cap')
    expect(result.truncatedBy).not.toContain('wall_time_budget')
    expect(result.truncatedBy).not.toContain('scan_row_cap')
    expect(result.truncatedBy).not.toContain('read_byte_cap')
    // The expensive probe was interrupted, so it is incomplete and the later step never ran.
    expect(result.steps).toHaveLength(1)
    expect(result.steps[0]).toMatchObject({ id: 'diagnostic_probe.expensive', complete: false, rows: [] })
    expect(elapsed).toBeLessThan(1_000)
    // `vdbeOp` / SQLITE_LIMIT_VDBE_OP is never used or reported as an execution cap.
    expect(Object.prototype.hasOwnProperty.call(result.usage, 'vdbeOp')).toBe(false)
    expect(JSON.stringify(result.usage)).not.toContain('vdbeOp')
  })

  it('aborts an expensive read on the wall-clock budget while the parent event loop stays responsive', async () => {
    // A large grace makes the fallback later than the addon's own callback abort.
    const executor = createModeAExecutor(options({ terminationGraceMs: 500 }))
    await executor.verify()
    const wallTimeBudgetMs = 30
    let ticks = 0
    const ticker = setInterval(() => { ticks += 1 }, 1)
    const started = performance.now()
    let result
    try {
      result = await executor.run(
        [stepOf(PROBE_EXPENSIVE), stepOf(PROBE_ONE)],
        { maxScanRows: 1000, readBudgetBytes: 1024 * 1024, wallTimeBudgetMs, vmOpBudget: 1_000_000_000 },
      )
    } finally {
      clearInterval(ticker)
    }
    const elapsed = performance.now() - started

    expect(result.usage.wallTimeCapHit).toBe(true)
    expect(result.usage.wallTimeUsedMs).toBeGreaterThanOrEqual(wallTimeBudgetMs)
    expect(result.usage.vmOpCapHit).toBe(false)
    expect(result.truncatedBy).toContain('wall_time_budget')
    expect(result.truncatedBy).not.toContain('vm_op_cap')
    // The worker-side progress callback returned partial data; the parent fallback
    // (wallTimeBudgetMs + 500ms grace) did not fire.
    expect(result.steps).toHaveLength(1)
    expect(result.steps[0]).toMatchObject({ id: 'diagnostic_probe.expensive', complete: false })
    expect(elapsed).toBeLessThan(500)
    // The parent event loop kept ticking while the worker executed SQLite.
    expect(ticks).toBeGreaterThan(0)
  })

  it('shares the row budget across steps and stops later steps after an incomplete one', async () => {
    const executor = createModeAExecutor(options())
    await executor.verify()
    const limits = { maxScanRows: 3, readBudgetBytes: 1024 * 1024, wallTimeBudgetMs: 5_000, vmOpBudget: 1_000_000 }

    const capped = await executor.run([stepOf(COUNTERS), stepOf(AGGREGATE)], limits)
    expect(capped.usage.rowCapHit).toBe(true)
    expect(capped.usage.scannedRows).toBe(3)
    expect(capped.usage.readCapHit).toBe(false)
    expect(capped.truncatedBy).toEqual(['scan_row_cap'])
    // Only the first step ran; its fourth row was not admitted.
    expect(capped.steps).toHaveLength(1)
    expect(capped.steps[0]).toMatchObject({ id: 'capability_denials.counters', complete: false })
    expect(capped.steps[0]!.rows).toEqual(KV_ROWS.slice(0, 3).map(([key, value]) => [key, value]))

    // Exactly four rows: the first step completes, the second step's only row
    // would exceed the remaining shared budget and is rejected.
    const crossStep = await executor.run(
      [stepOf(COUNTERS), stepOf(AGGREGATE)],
      { ...limits, maxScanRows: 4 },
    )
    expect(crossStep.usage.rowCapHit).toBe(true)
    expect(crossStep.usage.readCapHit).toBe(false)
    expect(crossStep.usage.scannedRows).toBe(4)
    expect(crossStep.truncatedBy).toEqual(['scan_row_cap'])
    expect(crossStep.steps).toHaveLength(2)
    expect(crossStep.steps[0]).toMatchObject({ id: 'capability_denials.counters', complete: true })
    expect(crossStep.steps[0]!.rows).toHaveLength(4)
    expect(crossStep.steps[1]).toMatchObject({ id: 'capability_denials.aggregate', complete: false, rows: [] })
  })

  it('shares the logical read-byte budget and does not admit the oversized row', async () => {
    const executor = createModeAExecutor(options())
    await executor.verify()
    const firstRow = [KV_ROWS[0]![0], KV_ROWS[0]![1]]
    const firstRowBytes = rowByteLength(firstRow)
    const limits = {
      maxScanRows: 1000,
      readBudgetBytes: firstRowBytes + 5,
      wallTimeBudgetMs: 5_000,
      vmOpBudget: 1_000_000,
    }

    const result = await executor.run([stepOf(COUNTERS), stepOf(AGGREGATE)], limits)
    expect(result.usage.readCapHit).toBe(true)
    expect(result.usage.rowCapHit).toBe(false)
    expect(result.usage.scannedRows).toBe(1)
    expect(result.usage.readBytes).toBe(firstRowBytes)
    expect(result.truncatedBy).toEqual(['read_byte_cap'])
    expect(result.steps).toHaveLength(1)
    expect(result.steps[0]).toMatchObject({ id: 'capability_denials.counters', complete: false })
    expect(result.steps[0]!.rows).toEqual([firstRow])
  })

  it('fails closed when the addon changes or disappears after verification', async () => {
    const tamperedPath = join(addon.dir, 'tampered.node')
    copyFileSync(addon.path, tamperedPath)
    const tamperedDigest = execFileSync(process.execPath, ['-e', `
      const crypto = require('node:crypto')
      const fs = require('node:fs')
      process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))
    `, tamperedPath], { encoding: 'utf8' })
    expect(tamperedDigest).toBe(addon.digest)

    const executor = createModeAExecutor(options({ addonPath: tamperedPath, addonDigest: tamperedDigest }))
    await executor.verify()
    await expect(executor.run([stepOf(PROBE_ONE)], NORMAL_LIMITS)).resolves.toBeTruthy()

    writeFileSync(tamperedPath, Buffer.concat([readFileSync(tamperedPath), Buffer.from([0])]))
    await expect(executor.run([stepOf(PROBE_ONE)], NORMAL_LIMITS)).rejects.toBeInstanceOf(ModeUnavailableError)

    rmSync(tamperedPath)
    await expect(executor.run([stepOf(PROBE_ONE)], NORMAL_LIMITS)).rejects.toBeInstanceOf(ModeUnavailableError)
  })

  it('maps a missing database to SourceReadError for run and ModeUnavailableError for verify', async () => {
    const missingDb = join(dbDir, 'missing-for-run.sqlite')
    const executor = createModeAExecutor(options({ dbPath: missingDb }))
    await expect(executor.run([stepOf(PROBE_ONE)], NORMAL_LIMITS)).rejects.toBeInstanceOf(SourceReadError)
    await expect(executor.verify()).rejects.toBeInstanceOf(ModeUnavailableError)
  })

  it('runs a real closed diagnostics query through Mode A against a live Store database', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'diagnostics-mode-a-store-'))
    const db = join(dir, 'orchestrator.sqlite')
    const store = new Store(db)
    try {
      const id = 'a'.repeat(32)
      store.tickets.save({
        id, title: 'SENTINEL_TITLE', decisionId: 'b'.repeat(32), channels: [],
        mandate: { strength: 'explicit', policyVersion: 'p', basis: { via: 'listed' }, actor: { source: 'github', id: 'a' }, scope: 's' },
        assignments: [], inputs: [], undelivered: [], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
        origin: { triggerId: 'missing-trigger', triggerIds: [] },
      })
      const executor = createModeAExecutor(options({ dbPath: db }))
      await executor.verify()
      const service = new DiagnosticsService({ executor, now: () => new Date('2026-12-21T12:00:00.000Z') })
      const result = await service.query('ticket_invariants', { limit: '10' })
      expect(result.executionMode).toBe('instrumented-binding')
      expect(result.status).toBe('ok')
      expect(result.findings.some(item => item.code === 'open_without_assignment')).toBe(true)
      expect(result.caps).toMatchObject({ vmOpBudget: 1_000_000, vmOpCapHit: false })
      expect(JSON.stringify(result)).not.toContain('SENTINEL_TITLE')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })


  it('enforces the cell/row byte cap in the native addon before creating JS values', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'diagnostics-mode-a-oversized-'))
    const db = join(dir, 'oversized.sqlite')
    const raw = new DatabaseSync(db)
    try {
      raw.exec("PRAGMA journal_mode=DELETE; CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);")
      raw.prepare('INSERT INTO kv VALUES (?, ?)').run('capability-denied-aggregate', 'x'.repeat(16 * 1024))
    } finally {
      raw.close()
    }
    try {
      const requireAddon = createRequire(import.meta.url)
      const native = requireAddon(addon.path) as {
        open(path: string, vmBudget: number, wallMs: number): unknown
        prepare(db: unknown, sql: string): unknown
        bind(stmt: unknown, params: unknown[]): void
        step(stmt: unknown, maxRowBytes: number): Record<string, unknown>
        finalize(stmt: unknown): void
        close(db: unknown): void
      }
      const handle = native.open(db, 1_000_000, 5_000)
      const stmt = native.prepare(handle, AGGREGATE.sql)
      native.bind(stmt, [2])
      const oversized = native.step(stmt, 16)
      expect(oversized).toMatchObject({ done: false, rowTooLarge: true })
      expect(oversized).not.toHaveProperty('row')
      native.finalize(stmt)
      native.close(handle)

      const executor = createModeAExecutor(options({ dbPath: db }))
      const result = await executor.run([stepOf(AGGREGATE)], {
        maxScanRows: 10, readBudgetBytes: 1024, wallTimeBudgetMs: 3_000, vmOpBudget: 1_000_000,
      })
      expect(result.usage.readCapHit).toBe(true)
      expect(result.usage.readBytes).toBe(0)
      expect(result.truncatedBy).toEqual(['read_byte_cap'])
      expect(result.steps).toHaveLength(1)
      expect(result.steps[0]?.complete).toBe(false)
      expect(result.steps[0]?.rows).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

})
