/**
 * Host-side orchestration of one read-only S1 diagnostics request: strict parameters, one shared budget,
 * one verified execution mode, optional health snapshot and host Session probe, privacy-safe projections,
 * deterministic ordering, bounded pagination and the response byte cap. Never retries or falls back.
 */
import { performance } from 'node:perf_hooks'
import { RowBudget } from './budget.ts'
import { executionTruncations, ModeUnavailableError, type DiagnosticSqlExecutor, type ExecutedStep, type ExecutionResult } from './executor.ts'
import { DiagnosticsParamError, isDiagnosticsQueryId, parseDiagnosticsParams, scopeOf, type DiagnosticsRawParams, type ParsedDiagnosticsParams } from './params.ts'
import { assignmentProbeCandidates, planDiagnosticsSteps, projectDiagnostics, sortFindings } from './queries.ts'
import {
  DIAGNOSTICS_BUDGETS, DIAGNOSTICS_FINDING_MAX_LIMIT, DIAGNOSTICS_IDENTIFIER_POLICY, DIAGNOSTICS_RESPONSE_MAX_BYTES,
  DIAGNOSTICS_MAX_CONCURRENT_REQUESTS, DIAGNOSTICS_SCHEMA_VERSION, DIAGNOSTICS_TOP_LEVEL_LIMITATIONS, DIAGNOSTICS_TRUNCATION_CODES, DIAGNOSTICS_VM_OP_BUDGET,
  type DiagnosticsCaps, type DiagnosticsResponse, type DiagnosticsTruncation,
} from './types.ts'

/** One health entry from the bounded in-memory HealthBoard snapshot; detail is never read into the response. */
export interface DiagnosticsHealthEntry {
  state: string
  code?: string
}

/** Result of the optional host Session-existence probe: only a positive `not-found` becomes a finding. */
export type SessionProbeResult = 'present' | 'not-found' | 'unknown'
export type SessionExistenceProbe = (sessionId: string) => Promise<SessionProbeResult> | SessionProbeResult

export interface DiagnosticsServiceOptions {
  readonly executor: DiagnosticSqlExecutor
  readonly sessionProbe?: SessionExistenceProbe
  readonly health?: () => Readonly<Record<string, DiagnosticsHealthEntry>> | Readonly<Record<string, DiagnosticsHealthEntry>>
  readonly now?: () => Date
}

function emptyExecution(): ExecutionResult {
  return {
    steps: [],
    usage: { scannedRows: 0, readBytes: 0, rowCapHit: false, readCapHit: false, wallTimeUsedMs: 0, wallTimeCapHit: false },
    truncatedBy: [],
  }
}

function orderedTruncations(set: ReadonlySet<DiagnosticsTruncation>): DiagnosticsTruncation[] {
  return DIAGNOSTICS_TRUNCATION_CODES.filter(code => set.has(code))
}

/** Thrown when another diagnostics request is already executing; no second request is admitted. */
export class DiagnosticsBusyError extends Error {}

/** Runs the five closed diagnostics queries against one verified execution backend. */
export class DiagnosticsService {
  readonly mode: string
  private active = 0

  constructor(private readonly options: DiagnosticsServiceOptions) {
    this.mode = options.executor.mode
  }

  /** Executes one raw query ID with strict parameter validation; invalid input raises DiagnosticsParamError. */
  async query(queryId: string, rawParams: DiagnosticsRawParams = {}): Promise<DiagnosticsResponse> {
    if (!isDiagnosticsQueryId(queryId)) throw new DiagnosticsParamError('Unknown query')
    const now = (this.options.now ?? (() => new Date()))()
    const params = parseDiagnosticsParams(queryId, rawParams, now)
    return this.execute(params, now)
  }

  /** Executes already parsed parameters within the fixed budgets for that query; only one request may run at a time. */
  async execute(params: ParsedDiagnosticsParams, now = (this.options.now ?? (() => new Date()))()): Promise<DiagnosticsResponse> {
    if (this.active >= DIAGNOSTICS_MAX_CONCURRENT_REQUESTS) throw new DiagnosticsBusyError('diagnostics request already in progress')
    this.active += 1
    try {
      return await this.executeInner(params, now)
    } finally {
      this.active -= 1
    }
  }

  private async executeInner(params: ParsedDiagnosticsParams, now: Date): Promise<DiagnosticsResponse> {
    const query = params.query
    const budget = DIAGNOSTICS_BUDGETS[query]
    const accounting = new RowBudget(budget.maxScanRows, budget.readBudgetBytes)
    const startedAt = performance.now()

    // The health snapshot is an optional source for operational_queue and shares the request budget.
    let healthEntries: { name: string; state: string; code?: string }[] | undefined
    let healthSource: { state: 'ok' | 'partial' | 'unavailable'; reason?: string } | undefined
    if (query === 'operational_queue') {
      const snapshotSource = this.options.health
      try {
        const snapshot = typeof snapshotSource === 'function' ? snapshotSource() : snapshotSource
        if (!snapshot) {
          healthSource = { state: 'unavailable', reason: 'snapshot-unavailable' }
        } else {
          const admitted: { name: string; state: string; code?: string }[] = []
          let complete = true
          for (const name of Object.keys(snapshot).sort((left, right) => left.localeCompare(right))) {
            const entry = snapshot[name]
            const state = typeof entry?.state === 'string' ? entry.state : 'unknown'
            const code = typeof entry?.code === 'string' ? entry.code : undefined
            const value = { name, state, ...(code ? { code } : {}) }
            if (!accounting.admitValue(value)) { complete = false; break }
            admitted.push(value)
          }
          healthEntries = admitted
          healthSource = complete ? { state: 'ok' } : { state: 'partial', reason: 'budget-exhausted' }
        }
      } catch {
        healthEntries = []
        healthSource = { state: 'unavailable', reason: 'snapshot-unavailable' }
      }
    }

    const planned = planDiagnosticsSteps(params)
    let execution = emptyExecution()
    const elapsedBeforeSql = performance.now() - startedAt
    if (!accounting.exhausted) {
      const remainingWall = Math.max(0, budget.wallTimeBudgetMs - elapsedBeforeSql)
      execution = await this.options.executor.run(planned, {
        maxScanRows: Math.max(0, budget.maxScanRows - accounting.rows),
        readBudgetBytes: Math.max(0, budget.readBudgetBytes - accounting.bytes),
        wallTimeBudgetMs: remainingWall,
        ...(this.options.executor.mode === 'instrumented-binding' ? { vmOpBudget: DIAGNOSTICS_VM_OP_BUDGET } : {}),
      })
      accounting.rows += execution.usage.scannedRows
      accounting.bytes += execution.usage.readBytes
      accounting.rowCapHit = accounting.rowCapHit || execution.usage.rowCapHit
      accounting.readCapHit = accounting.readCapHit || execution.usage.readCapHit
    }

    let probes: Map<string, SessionProbeResult> | undefined
    let probeSource: { state: 'ok' | 'partial' | 'unavailable'; reason?: string } | undefined
    let probeWallExceeded = false
    if (query === 'assignment_state') {
      const probe = this.options.sessionProbe
      probes = new Map()
      if (!probe) {
        probeSource = { state: 'unavailable', reason: 'probe-unavailable' }
      } else {
        const steps = new Map(execution.steps.map(step => [step.id, step]))
        const candidates = assignmentProbeCandidates(steps)
        let partialReason: string | undefined
        for (const candidate of candidates) {
          if (accounting.exhausted) { partialReason = 'budget-exhausted'; break }
          if (performance.now() - startedAt > budget.wallTimeBudgetMs) { probeWallExceeded = true; partialReason = 'budget-exhausted'; break }
          let result: SessionProbeResult = 'unknown'
          try {
            const value = await probe(candidate.sessionId)
            result = value === 'present' || value === 'not-found' ? value : 'unknown'
          } catch { result = 'unknown' }
          if (!accounting.admitValue({ probe: result })) { partialReason = 'budget-exhausted'; break }
          probes.set(candidate.ticketId, result)
          if (result === 'unknown' && !partialReason) partialReason = 'probe-unknown'
        }
        if (partialReason === 'probe-unknown') probeSource = { state: 'partial', reason: 'probe-unknown' }
        else if (partialReason) probeSource = { state: 'partial', reason: partialReason }
        else probeSource = { state: 'ok' }
      }
    }

    const generatedAt = (this.options.now ?? (() => new Date()))().toISOString()
    const wallUsedMs = Math.max(Math.round(performance.now() - startedAt), Math.round(execution.usage.wallTimeUsedMs))
    const wallCapHit = execution.usage.wallTimeCapHit || probeWallExceeded || wallUsedMs > budget.wallTimeBudgetMs
    const scanIncomplete = accounting.rowCapHit || accounting.readCapHit || wallCapHit
      || execution.steps.length !== planned.length || execution.steps.some(step => !step.complete)
      || (execution.steps.length === 0 && planned.length > 0)
    const projection = projectDiagnostics(params, execution.steps, {
      generatedAt, now,
      ...(probes ? { probes } : {}),
      ...(probeSource ? { probeSource } : {}),
      ...(healthEntries ? { healthEntries } : {}),
      ...(healthSource ? { healthSource } : {}),
      scanIncomplete,
    })

    const caps = this.capsFor({ budget, accounting, execution, wallUsedMs, wallCapHit })
    const truncationSet = new Set<DiagnosticsTruncation>(executionTruncations({
      rowCapHit: accounting.rowCapHit,
      readCapHit: accounting.readCapHit,
      wallTimeCapHit: wallCapHit,
      ...(this.options.executor.mode === 'instrumented-binding' ? { vmOpCapHit: execution.usage.vmOpCapHit } : {
        cpuTimeCapHit: execution.usage.cpuTimeCapHit, osResourceLimitHit: execution.usage.osResourceLimitHit,
      }),
    }))
    if (projection.optionalSourceUnavailable) truncationSet.add('source_unavailable')

    const allFindings = sortFindings(projection.findings)
    const total = allFindings.length
    let slice = allFindings.slice(params.offset, params.offset + params.limit)
    const pageLimited = params.offset + slice.length < total
    if (pageLimited) truncationSet.add('result_limit')

    const assemble = (): DiagnosticsResponse => {
      const truncatedBy = orderedTruncations(truncationSet)
      const hasMore = params.offset + slice.length < total
      const complete = truncatedBy.length === 0
      const onlyResultLimit = truncatedBy.length === 1 && truncatedBy[0] === 'result_limit'
      return {
        schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
        query,
        status: complete ? 'ok' : 'partial',
        complete,
        generatedAt,
        scope: scopeOf(params),
        executionMode: this.options.executor.mode,
        caps,
        truncatedBy,
        sources: projection.sources,
        trustBoundary: { status: 'unknown' },
        identifierPolicy: DIAGNOSTICS_IDENTIFIER_POLICY,
        findings: slice,
        total,
        hasMore,
        nextOffset: hasMore && onlyResultLimit ? params.offset + params.limit : null,
        limitations: [...DIAGNOSTICS_TOP_LEVEL_LIMITATIONS],
        ...(projection.summary ? { summary: projection.summary } : {}),
        ...(projection.rules ? { rules: projection.rules } : {}),
      }
    }
    let response = assemble()
    while (Buffer.byteLength(JSON.stringify(response), 'utf8') > DIAGNOSTICS_RESPONSE_MAX_BYTES && slice.length > 0) {
      if (!truncationSet.has('response_byte_cap')) truncationSet.add('response_byte_cap')
      slice = slice.slice(0, -1)
      response = assemble()
    }
    return response
  }

  private capsFor(input: {
    budget: typeof DIAGNOSTICS_BUDGETS[ParsedDiagnosticsParams['query']]
    accounting: RowBudget
    execution: ExecutionResult
    wallUsedMs: number
    wallCapHit: boolean
  }): DiagnosticsCaps {
    const { budget, accounting, execution, wallUsedMs, wallCapHit } = input
    const base = {
      maxScanRows: budget.maxScanRows,
      scannedRows: accounting.rows,
      rowCapHit: accounting.rowCapHit,
      wallTimeBudgetMs: budget.wallTimeBudgetMs,
      wallTimeUsedMs: wallUsedMs,
      wallTimeCapHit: wallCapHit,
      readBudgetBytes: budget.readBudgetBytes,
      readBytes: accounting.bytes,
      readCapHit: accounting.readCapHit,
    }
    if (this.options.executor.mode === 'instrumented-binding') {
      return { ...base, vmOpBudget: DIAGNOSTICS_VM_OP_BUDGET, vmOpsUsed: execution.usage.vmOpsUsed ?? 0, vmOpCapHit: execution.usage.vmOpCapHit === true }
    }
    return {
      ...base,
      cpuTimeLimitSeconds: 1,
      cpuTimeUsedMs: execution.steps.length === 0 && execution.usage.scannedRows === 0 ? 0 : (execution.usage.cpuTimeUsedMs ?? null),
      cpuTimeCapHit: execution.usage.cpuTimeCapHit === true,
      osResourceLimitHit: execution.usage.osResourceLimitHit === true,
    }
  }
}

/** Maximum findings per response, exported for the handler's route documentation and tests. */
export const DIAGNOSTICS_MAX_FINDINGS = DIAGNOSTICS_FINDING_MAX_LIMIT

export { ModeUnavailableError }
export type { ExecutedStep }
