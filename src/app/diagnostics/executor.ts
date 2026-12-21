/** Contract between the closed diagnostics query projections and an execution mode's fixed read-only SQLite executor. */
import type { DiagnosticsExecutionMode, DiagnosticsTruncation } from './types.ts'
import { DIAGNOSTICS_TRUNCATION_CODES } from './types.ts'

export type SqlValue = string | number | null

/** One reviewed SQL step with its bound parameters (the executor appends the row `LIMIT ?` parameter). */
export interface PlannedSqlStep {
  id: string
  sql: string
  params: readonly SqlValue[]
}

/** Remaining shared budget handed to one query execution. */
export interface ExecutionLimits {
  maxScanRows: number
  readBudgetBytes: number
  wallTimeBudgetMs: number
  /** Mode A only; Mode B never claims or uses a VM-opcode cap. */
  vmOpBudget?: number
}

export interface ExecutedStep {
  id: string
  columns: string[]
  rows: unknown[][]
  /** False when a cap stopped this step before the statement finished. */
  complete: boolean
}

export interface ExecutionUsage {
  scannedRows: number
  readBytes: number
  rowCapHit: boolean
  readCapHit: boolean
  wallTimeUsedMs: number
  wallTimeCapHit: boolean
  vmOpsUsed?: number
  vmOpCapHit?: boolean
  cpuTimeLimitSeconds?: 1
  cpuTimeUsedMs?: number | null
  cpuTimeCapHit?: boolean
  osResourceLimitHit?: boolean
}

export interface ExecutionResult {
  steps: ExecutedStep[]
  usage: ExecutionUsage
  truncatedBy: DiagnosticsTruncation[]
}

/** Thrown when the selected execution mode or a required isolation/WAL prerequisite cannot be verified; diagnostics stay disabled. */
export class ModeUnavailableError extends Error {}

/** Thrown when a required SQLite source cannot be read; the handler returns a generic 503 with no findings. */
export class SourceReadError extends Error {}

/** A verified read-only SQLite execution backend for one fixed deployment execution mode. */
export interface DiagnosticSqlExecutor {
  readonly mode: DiagnosticsExecutionMode
  /** Verifies the mode's fixed prerequisites/instrumentation; throws ModeUnavailableError when unusable. */
  verify(): Promise<void>
  /** Executes fixed steps once in one read snapshot within the shared limits; never retries or falls back. */
  run(steps: readonly PlannedSqlStep[], limits: ExecutionLimits): Promise<ExecutionResult>
}

/** Maps executed cap flags to the closed truncation codes in their normative order. */
export function executionTruncations(usage: {
  rowCapHit?: boolean; readCapHit?: boolean; wallTimeCapHit?: boolean; vmOpCapHit?: boolean
  cpuTimeCapHit?: boolean; osResourceLimitHit?: boolean
}): DiagnosticsTruncation[] {
  const set = new Set<DiagnosticsTruncation>()
  if (usage.rowCapHit) set.add('scan_row_cap')
  if (usage.wallTimeCapHit) set.add('wall_time_budget')
  if (usage.vmOpCapHit) set.add('vm_op_cap')
  if (usage.cpuTimeCapHit) set.add('cpu_time_budget')
  if (usage.osResourceLimitHit) set.add('os_resource_limit')
  if (usage.readCapHit) set.add('read_byte_cap')
  return DIAGNOSTICS_TRUNCATION_CODES.filter(code => set.has(code))
}
