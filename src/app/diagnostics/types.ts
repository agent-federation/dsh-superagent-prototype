/**
 * Closed vocabulary, result contract and fixed budgets for S1 read-only maintenance diagnostics.
 * Everything here is code-owned: query IDs, finding codes, truncation reasons, scopes and limits are not configurable by a caller.
 */

export const DIAGNOSTICS_SCHEMA_VERSION = 1
export const DIAGNOSTICS_QUERY_IDS = ['ticket_invariants', 'assignment_state', 'capability_denials', 'regrets', 'operational_queue'] as const
export type DiagnosticsQueryId = typeof DIAGNOSTICS_QUERY_IDS[number]

export const DIAGNOSTICS_EXECUTION_MODES = ['instrumented-binding', 'subprocess-os-limits'] as const
export type DiagnosticsExecutionMode = typeof DIAGNOSTICS_EXECUTION_MODES[number]

export const DIAGNOSTICS_TRUNCATION_CODES = [
  'result_limit', 'scan_row_cap', 'wall_time_budget', 'vm_op_cap', 'cpu_time_budget', 'os_resource_limit',
  'read_byte_cap', 'response_byte_cap', 'source_unavailable',
] as const
export type DiagnosticsTruncation = typeof DIAGNOSTICS_TRUNCATION_CODES[number]

export const DIAGNOSTICS_IDENTIFIER_POLICY = 'operator-private-allowlist'
export const DIAGNOSTICS_QUERY_PATH = '/orchestrator/api/diagnostics'
export const DIAGNOSTICS_READ_SCOPE = 'diagnostics:read'

/** Fixed per-query code budgets from the normative S1 specification. */
export interface DiagnosticsBudget {
  readonly maxScanRows: number
  readonly wallTimeBudgetMs: number
  readonly readBudgetBytes: number
}
export const DIAGNOSTICS_BUDGETS: Readonly<Record<DiagnosticsQueryId, DiagnosticsBudget>> = Object.freeze({
  ticket_invariants: Object.freeze({ maxScanRows: 5_000, wallTimeBudgetMs: 500, readBudgetBytes: 8 * 1024 * 1024 }),
  assignment_state: Object.freeze({ maxScanRows: 5_000, wallTimeBudgetMs: 500, readBudgetBytes: 8 * 1024 * 1024 }),
  capability_denials: Object.freeze({ maxScanRows: 2_000, wallTimeBudgetMs: 300, readBudgetBytes: 4 * 1024 * 1024 }),
  regrets: Object.freeze({ maxScanRows: 5_000, wallTimeBudgetMs: 500, readBudgetBytes: 8 * 1024 * 1024 }),
  operational_queue: Object.freeze({ maxScanRows: 5_000, wallTimeBudgetMs: 300, readBudgetBytes: 4 * 1024 * 1024 }),
})

export const DIAGNOSTICS_VM_OP_BUDGET = 1_000_000
export const DIAGNOSTICS_VM_PROGRESS_INTERVAL = 1_000
export const DIAGNOSTICS_CPU_TIME_LIMIT_SECONDS = 1
export const DIAGNOSTICS_CGROUP_MEMORY_MAX_BYTES = 268_435_456
export const DIAGNOSTICS_CGROUP_PIDS_MAX = 1
export const DIAGNOSTICS_FINDING_DEFAULT_LIMIT = 20
export const DIAGNOSTICS_FINDING_MAX_LIMIT = 50
export const DIAGNOSTICS_RESPONSE_MAX_BYTES = 256 * 1024
export const DIAGNOSTICS_CAPABILITY_MIN_COUNT_DEFAULT = 3
export const DIAGNOSTICS_CAPABILITY_MIN_COUNT_MAX = 10_000
export const DIAGNOSTICS_OPERATIONAL_DEFAULT_SINCE_MS = 24 * 60 * 60 * 1_000
export const DIAGNOSTICS_OPERATIONAL_MAX_SINCE_MS = 7 * 24 * 60 * 60 * 1_000
export const DIAGNOSTICS_EFFECT_FAILING_ATTEMPTS = 3
export const DIAGNOSTICS_MAX_CONCURRENT_REQUESTS = 1

export const TICKET_INVARIANT_CODES = [
  'open_without_assignment', 'multiple_active_assignments', 'active_assignment_not_latest', 'ended_with_active_assignment',
  'ended_residual_state', 'undelivered_missing_input', 'duplicate_input_id', 'ready_open_without_follows', 'dropped_report_open',
  'dangling_origin_trigger', 'dangling_decision', 'dangling_followed_thread', 'thread_subscription_missing_ticket',
  'disposition_missing_ticket', 'disposition_missing_decision',
] as const
export type TicketInvariantCode = typeof TICKET_INVARIANT_CODES[number]

export const ASSIGNMENT_STATE_CODES = [
  'blocked_report_awaiting_person', 'failed_report_awaiting_person', 'input_delivery_failed', 'report_superseded_by_delivery',
  'worker_session_not_found', 'interrupted_by_restart', 'interrupted_no_worker', 'reconciled_closed_thread', 'reconciled_session_missing',
] as const
export type AssignmentStateCode = typeof ASSIGNMENT_STATE_CODES[number]

export const CAPABILITY_DENIAL_CODES = ['capability_denials_repeated'] as const
export type CapabilityDenialCode = typeof CAPABILITY_DENIAL_CODES[number]

export const REGRET_CODES = ['reverted_pull_request'] as const
export type RegretCode = typeof REGRET_CODES[number]

export const OPERATIONAL_QUEUE_CODES = [
  'health_error', 'health_paused', 'eval_overdue', 'eval_unavailable_unjudged', 'effect_failing', 'effect_backlog',
  'outbox_failing', 'outbox_pending', 'outbox_dropped',
] as const
export type OperationalQueueCode = typeof OPERATIONAL_QUEUE_CODES[number]

export const DIAGNOSTICS_FINDING_CODES: Readonly<Record<DiagnosticsQueryId, readonly string[]>> = Object.freeze({
  ticket_invariants: TICKET_INVARIANT_CODES,
  assignment_state: ASSIGNMENT_STATE_CODES,
  capability_denials: CAPABILITY_DENIAL_CODES,
  regrets: REGRET_CODES,
  operational_queue: OPERATIONAL_QUEUE_CODES,
})
export type DiagnosticsFindingCode = TicketInvariantCode | AssignmentStateCode | CapabilityDenialCode | RegretCode | OperationalQueueCode

/** Fixed parameters each query accepts; any other parameter name is rejected. */
export const DIAGNOSTICS_QUERY_PARAMS: Readonly<Record<DiagnosticsQueryId, readonly string[]>> = Object.freeze({
  ticket_invariants: ['since', 'until', 'limit', 'offset'],
  assignment_state: ['since', 'until', 'limit', 'offset'],
  capability_denials: ['minCount', 'limit', 'offset'],
  regrets: ['since', 'until', 'limit', 'offset'],
  operational_queue: ['since', 'limit', 'offset'],
})

export type EvidenceClass = 'stored-record' | 'live-memory' | 'host-probe'
export type FindingCertainty = 'observed-in-record' | 'uncertain'
export type HistoricalIntegrity = 'pre-cutover' | 'unknown'
export type WorkerModifiableRisk = 'possible'
export type BaselineMembership = 'present-at-baseline' | 'not-present-at-baseline' | 'unknown'

/** A JSON scalar or nested object/array of allowed observed facts. */
export type DiagnosticValue = string | number | boolean | null | readonly DiagnosticValue[] | { readonly [key: string]: DiagnosticValue }

export interface DiagnosticEvidenceRef {
  source: string
  ref: string
  fields: string[]
}

export interface DiagnosticHypothesis {
  code: string
  basis: 'deterministic-rule'
  confirmed: false
  text: string
}

export interface DiagnosticFollowUp {
  action: 'inspect' | 'review' | 'none'
  ref?: string
}

/** One local observation; never a side effect, permission or independent verification. */
export interface DiagnosticFinding {
  id: string
  query: DiagnosticsQueryId
  code: DiagnosticsFindingCode
  subject: Record<string, DiagnosticValue>
  observed: Record<string, DiagnosticValue>
  evidence: DiagnosticEvidenceRef[]
  observedAt: string
  evidenceClass: EvidenceClass
  certainty: FindingCertainty
  historicalIntegrity: HistoricalIntegrity
  workerModifiableRisk: WorkerModifiableRisk
  baselineMembership: BaselineMembership
  limitations: string[]
  hypothesis?: DiagnosticHypothesis
  recommendedHumanFollowUp?: DiagnosticFollowUp
  redactedFields: string[]
}

export interface DiagnosticsCapsBase {
  maxScanRows: number
  scannedRows: number
  rowCapHit: boolean
  wallTimeBudgetMs: number
  wallTimeUsedMs: number
  wallTimeCapHit: boolean
  readBudgetBytes: number
  readBytes: number
  readCapHit: boolean
}

export interface DiagnosticsModeACaps extends DiagnosticsCapsBase {
  vmOpBudget: number
  vmOpsUsed: number
  vmOpCapHit: boolean
}

export interface DiagnosticsModeBCaps extends DiagnosticsCapsBase {
  cpuTimeLimitSeconds: 1
  cpuTimeUsedMs: number | null
  cpuTimeCapHit: boolean
  osResourceLimitHit: boolean
}

export type DiagnosticsCaps = DiagnosticsModeACaps | DiagnosticsModeBCaps

export interface DiagnosticSourceStatus {
  name: string
  state: 'ok' | 'partial' | 'unavailable'
  observedAt: string
  reason?: string
}

export interface DiagnosticsScope {
  since?: string
  until?: string
  minCount?: number
  limit: number
  offset: number
}

export interface DiagnosticsTrustBoundary {
  status: 'unknown' | 'verified-boundary'
  cutoverAt?: string
  baselineRef?: string
  evidenceRef?: string
}

export interface CapabilityDenialToolSummary {
  tool: string
  count: number
}

export interface CapabilityDenialsSummary {
  total: number
  tools: CapabilityDenialToolSummary[]
  unlisted?: number
  other?: number
  detailFolded: boolean
  updatedAt?: string
  partial: boolean
}

export interface RegretRuleSummary {
  ruleId: string
  accepted: number
  regrets: number
  partial: boolean
}

export interface DiagnosticsResponse {
  schemaVersion: typeof DIAGNOSTICS_SCHEMA_VERSION
  query: DiagnosticsQueryId
  status: 'ok' | 'partial'
  complete: boolean
  generatedAt: string
  scope: DiagnosticsScope
  executionMode: DiagnosticsExecutionMode
  caps: DiagnosticsCaps
  truncatedBy: DiagnosticsTruncation[]
  sources: DiagnosticSourceStatus[]
  trustBoundary: DiagnosticsTrustBoundary
  identifierPolicy: typeof DIAGNOSTICS_IDENTIFIER_POLICY
  findings: DiagnosticFinding[]
  total: number
  hasMore: boolean
  nextOffset: number | null
  limitations: string[]
  summary?: CapabilityDenialsSummary
  rules?: RegretRuleSummary[]
}

export interface DiagnosticsCatalogResponse {
  schemaVersion: typeof DIAGNOSTICS_SCHEMA_VERSION
  executionMode: DiagnosticsExecutionMode
  identifierPolicy: typeof DIAGNOSTICS_IDENTIFIER_POLICY
  queries: readonly DiagnosticsQueryId[]
}

export const DIAGNOSTICS_TOP_LEVEL_LIMITATIONS = ['stored-records-are-not-independent-verification'] as const

/** Fixed health codes safe to project without health detail text. */
export const DIAGNOSTICS_HEALTH_CODES = [
  'setupPending', 'sourceOff', 'feishuCliUnset', 'feishuBotMissing', 'telegramCredentialUnset', 'pollFailures',
  'rateLimit', 'budgetGuard',
] as const
