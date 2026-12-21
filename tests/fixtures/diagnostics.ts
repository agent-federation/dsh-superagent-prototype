/** Test-only read-only SQLite executor implementing the diagnostics executor contract with node:sqlite. */
import { DatabaseSync } from 'node:sqlite'
import { RowBudget } from '../../src/app/diagnostics/budget.ts'
import { executionTruncations, SourceReadError, type DiagnosticSqlExecutor, type ExecutionLimits,
  type ExecutionResult, type ExecutedStep, type ModeUnavailableError, type PlannedSqlStep } from '../../src/app/diagnostics/executor.ts'
import type { DiagnosticsExecutionMode } from '../../src/app/diagnostics/types.ts'

/** A test-only executor; a production deployment never selects it. */
export class TestSqliteExecutor implements DiagnosticSqlExecutor {
  readonly mode: DiagnosticsExecutionMode

  constructor(readonly dbPath: string, mode: DiagnosticsExecutionMode = 'instrumented-binding') {
    this.mode = mode
  }

  async verify(): Promise<void> { /* test double: the DB is opened per run */ }

  async run(steps: readonly PlannedSqlStep[], limits: ExecutionLimits): Promise<ExecutionResult> {
    let db: DatabaseSync
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true })
      db.exec('PRAGMA query_only = ON; BEGIN;')
    } catch (error) {
      throw new SourceReadError(error instanceof Error ? error.message : String(error))
    }
    const budget = new RowBudget(limits.maxScanRows, limits.readBudgetBytes)
    const executed: ExecutedStep[] = []
    let vmOpsUsed = 0
    try {
      for (const step of steps) {
        if (budget.exhausted) break
        const limit = budget.remainingRows + 1
        let statement: ReturnType<DatabaseSync['prepare']>
        try {
          statement = db.prepare(step.sql)
          statement.setReturnArrays(true)
        } catch (error) {
          throw new SourceReadError(error instanceof Error ? error.message : String(error))
        }
        const columns = statement.columns().map(column => column.name)
        const rows: unknown[][] = []
        let complete = false
        try {
          const iterator = statement.iterate(...step.params, limit) as Iterator<unknown[]>
          for (;;) {
            const next = iterator.next()
            if (next.done) { complete = true; break }
            const row = Array.from(next.value as unknown[])
            vmOpsUsed += 100
            if (!budget.admit(row)) { complete = false; break }
            rows.push(row)
          }
        } catch (error) {
          throw new SourceReadError(error instanceof Error ? error.message : String(error))
        } finally { /* statements are finalized by node:sqlite */ }
        executed.push({ id: step.id, columns, rows, complete })
        if (!complete) break
      }
      db.exec('ROLLBACK')
    } finally {
      db.close()
    }
    const usage = {
      scannedRows: budget.rows,
      readBytes: budget.bytes,
      rowCapHit: budget.rowCapHit,
      readCapHit: budget.readCapHit,
      wallTimeUsedMs: 0,
      wallTimeCapHit: false,
      ...(this.mode === 'instrumented-binding' ? { vmOpsUsed, vmOpCapHit: false } : {
        cpuTimeLimitSeconds: 1 as const, cpuTimeUsedMs: 0, cpuTimeCapHit: false, osResourceLimitHit: false,
      }),
    }
    return { steps: executed, usage, truncatedBy: executionTruncations(usage) }
  }
}

export type { ModeUnavailableError }
