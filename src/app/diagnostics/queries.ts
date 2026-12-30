/**
 * Fixed SQL planning and finding projections for the five closed S1 diagnostics queries.
 * Findings contain only allowlisted fields built here; free text, titles, summaries, transcripts, paths,
 * errors, prompts, channel addresses and source-native identifiers never enter the result.
 */
import { DIAGNOSTICS_EFFECT_FAILING_ATTEMPTS, DIAGNOSTICS_HEALTH_CODES,
  type AssignmentStateCode, type BaselineMembership, type CapabilityDenialsSummary, type DiagnosticEvidenceRef,
  type DiagnosticFinding, type DiagnosticsFindingCode, type DiagnosticHypothesis, type DiagnosticSourceStatus,
  type DiagnosticsQueryId, type HistoricalIntegrity, type RegretRuleSummary, type TicketInvariantCode,
} from './types.ts'
import type { ExecutedStep, PlannedSqlStep, SqlValue } from './executor.ts'
import { SourceReadError } from './executor.ts'
import type { ParsedDiagnosticsParams } from './params.ts'
import { allowlistedToolName, decisionRef, EVIDENCE_SOURCES, opaqueId, REGRET_REDACTED_FIELDS, safeInternalId, ticketRef } from './privacy.ts'
import { QUERY_STEPS, sqlStep } from './sql-catalog.ts'

type Rec = Record<string, unknown>

const isRec = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value)
const asArray = (value: unknown): unknown[] => Array.isArray(value) ? value : []
const asString = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined
const asNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value)
  return undefined
}
const asBoolean = (value: unknown): boolean | undefined => {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (value === '1' || value === 'true') return true
  if (value === '0' || value === 'false') return false
  return undefined
}

function parseJsonRecord(value: unknown, source: string): Rec {
  if (typeof value !== 'string') throw new SourceReadError(`${source} record is not text`)
  let parsed: unknown
  try { parsed = JSON.parse(value) } catch { throw new SourceReadError(`${source} record is not valid JSON`) }
  if (!isRec(parsed)) throw new SourceReadError(`${source} record is not an object`)
  return parsed
}

function parseTime(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

/** Plans the reviewed SQL steps and bound parameters for one parsed query. */
export function planDiagnosticsSteps(params: ParsedDiagnosticsParams): PlannedSqlStep[] {
  const since = params.query === 'capability_denials' || params.query === 'operational_queue' ? null : (params.since ?? null)
  const until = params.query === 'capability_denials' || params.query === 'operational_queue' ? null : (params.until ?? null)
  const paramsFor = (id: string): SqlValue[] => {
    if (id.endsWith('.ended_tickets') || id === 'regrets.tickets') return [since, since, until, until]
    return []
  }
  return QUERY_STEPS[params.query]!.map(id => {
    const definition = sqlStep(id)
    return { id, sql: definition.sql, params: paramsFor(id) }
  })
}

interface StepRowOptions {
  columns: string[]
  rows: unknown[][]
}

function toObjects(step: ExecutedStep | undefined): Rec[] {
  if (!step) return []
  const options = step as StepRowOptions
  return options.rows.map(row => {
    const object: Rec = {}
    options.columns.forEach((column, index) => { object[column] = row[index] })
    return object
  })
}

function baseLimitations(extra: string[] = []): string[] {
  return ['self-recorded', 'worker-writable-same-uid', 'stored-projection-may-lag-live-state', ...extra]
}

interface FindingInput {
  query: DiagnosticsQueryId
  code: DiagnosticsFindingCode
  idParts: readonly string[]
  subject: Record<string, string | number | boolean | null>
  observed: Rec
  evidence: DiagnosticEvidenceRef[]
  observedAt: string
  evidenceClass?: DiagnosticFinding['evidenceClass']
  certainty?: DiagnosticFinding['certainty']
  limitations?: string[]
  hypothesis?: DiagnosticHypothesis
  recommendedHumanFollowUp?: DiagnosticFinding['recommendedHumanFollowUp']
  redactedFields?: string[]
}

function makeFinding(input: FindingInput): DiagnosticFinding {
  return {
    id: `${input.query}:${input.code}:${input.idParts.join(':')}`,
    query: input.query,
    code: input.code,
    subject: input.subject,
    observed: input.observed as DiagnosticFinding['observed'],
    evidence: input.evidence,
    observedAt: input.observedAt,
    evidenceClass: input.evidenceClass ?? 'stored-record',
    certainty: input.certainty ?? 'observed-in-record',
    historicalIntegrity: 'unknown' as HistoricalIntegrity,
    workerModifiableRisk: 'possible',
    baselineMembership: 'unknown' as BaselineMembership,
    limitations: input.limitations ?? baseLimitations(),
    ...input.hypothesis ? { hypothesis: input.hypothesis } : {},
    ...input.recommendedHumanFollowUp ? { recommendedHumanFollowUp: input.recommendedHumanFollowUp } : {},
    redactedFields: input.redactedFields ?? [],
  }
}

const storedEvidence = (source: string, ref: string, fields: string[]): DiagnosticEvidenceRef[] => [{ source, ref, fields }]
const ticketEvidence = (ticketId: string, fields: string[]): DiagnosticEvidenceRef[] => storedEvidence(EVIDENCE_SOURCES.ticket, ticketRef(ticketId), fields)

interface ProjectionOptions {
  generatedAt: string
  now: Date
  /** Probe results keyed by Ticket ID; only assignment_state uses them. */
  probes?: ReadonlyMap<string, 'present' | 'not-found' | 'unknown'>
  probeSource?: { state: 'ok' | 'partial' | 'unavailable'; reason?: string }
  /** Admitted health snapshot entries for operational_queue, with detail already dropped. */
  healthEntries?: readonly { name: string; state: string; code?: string }[]
  healthSource?: { state: 'ok' | 'partial' | 'unavailable'; reason?: string }
  /** True when a budget cap or unavailable optional source makes the scan incomplete. */
  scanIncomplete: boolean
}

interface QueryProjection {
  findings: DiagnosticFinding[]
  sources: DiagnosticSourceStatus[]
  summary?: CapabilityDenialsSummary
  rules?: RegretRuleSummary[]
  optionalSourceUnavailable: boolean
}

function sourceStatus(name: string, state: DiagnosticSourceStatus['state'], observedAt: string, reason?: string): DiagnosticSourceStatus {
  return { name, state, observedAt, ...(reason ? { reason } : {}) }
}

function stepSource(name: string, stepsById: ReadonlyMap<string, ExecutedStep>, stepIds: readonly string[], observedAt: string): DiagnosticSourceStatus {
  const missing = stepIds.some(id => {
    const step = stepsById.get(id)
    return !step || !step.complete
  })
  return sourceStatus(name, missing ? 'partial' : 'ok', observedAt, missing ? 'budget-exhausted' : undefined)
}

function nodeEnded(ticket: Rec): boolean { return isRec(ticket.ended) }
function assignmentsOf(ticket: Rec): Rec[] { return asArray(ticket.assignments).filter(isRec) }
function latestAssignmentOf(ticket: Rec): Rec | undefined { return assignmentsOf(ticket).at(-1) }
function waitsForPersonStored(ticket: Rec): boolean {
  const latest = latestAssignmentOf(ticket)
  const report = latest && isRec(latest.report) ? latest.report : undefined
  if (report?.state !== 'blocked' && report?.state !== 'failed') return false
  const reportAt = asString(report.at)
  if (!reportAt) return false
  return !asArray(ticket.inputs).some(input => {
    if (!isRec(input) || input.kind !== 'trigger' || input.human !== true || input.context === true) return false
    const at = asString(input.at)
    return at !== undefined && at > reportAt
  })
}

function inputIds(ticket: Rec): string[] {
  return asArray(ticket.inputs).flatMap(input => {
    if (!isRec(input)) return []
    const id = asString(input.id)
    return id !== undefined ? [id] : []
  })
}

function projectTicketInvariants(stepsById: ReadonlyMap<string, ExecutedStep>, options: ProjectionOptions): QueryProjection {
  const query: DiagnosticsQueryId = 'ticket_invariants'
  const findings: DiagnosticFinding[] = []
  const now = options.generatedAt
  const ticketSteps = ['ticket_invariants.open_tickets', 'ticket_invariants.ended_tickets'] as const
  for (const stepId of ticketSteps) {
    for (const row of toObjects(stepsById.get(stepId))) {
      const id = asString(row.id)
      if (!id) throw new SourceReadError('ticket row has no id')
      const ticket = parseJsonRecord(row.value, 'ticket')
      const ticketId = safeInternalId(id)
      const assignments = assignmentsOf(ticket)
      const active = assignments.filter(assignment => assignment.state === 'pending' || assignment.state === 'running')
      const latest = assignments.at(-1)
      const ended = nodeEnded(ticket)
      const add = (code: TicketInvariantCode, keySuffix: string, subject: Record<string, string | number | boolean | null>, observed: Rec,
        fields: string[], extra: Partial<FindingInput> = {}) => findings.push(makeFinding({
          query, code, idParts: [ticketId, keySuffix], subject: { ticketId, ...subject }, observed,
          evidence: ticketEvidence(id, fields), observedAt: now, ...extra,
        }))
      if (!ended && assignments.length === 0) add('open_without_assignment', '0', {}, { assignmentCount: 0 }, ['assignments'])
      if (active.length > 1) add('multiple_active_assignments', String(active.length), {}, { activeCount: active.length }, ['assignments[].state'])
      if (active.length === 1 && latest !== active[0]) {
        const activeIndex = assignments.indexOf(active[0]!)
        add('active_assignment_not_latest', `${String(activeIndex)}:${String(assignments.length - 1)}`,
          { assignmentId: safeInternalId(asString(active[0]!.id) ?? '') },
          { activeIndex, latestIndex: assignments.length - 1 }, ['assignments[].state'])
      }
      if (ended && active.length > 0) add('ended_with_active_assignment', String(active.length), {}, { activeCount: active.length }, ['ended', 'assignments[].state'])
      if (ended && (asArray(ticket.undelivered).length > 0 || ticket.attention !== undefined || ticket.delivery !== undefined)) {
        add('ended_residual_state', '1', {}, {
          undeliveredCount: asArray(ticket.undelivered).length,
          hasAttention: ticket.attention !== undefined,
          hasDelivery: ticket.delivery !== undefined,
        }, ['ended', 'undelivered', 'attention', 'delivery'])
      }
      const knownInputs = new Set(inputIds(ticket))
      const missingUndelivered = asArray(ticket.undelivered).filter(value => typeof value === 'string' && !knownInputs.has(value))
      if (missingUndelivered.length > 0) add('undelivered_missing_input', String(missingUndelivered.length), {}, { missingCount: missingUndelivered.length }, ['undelivered', 'inputs[].id'])
      const ids = inputIds(ticket)
      const duplicateIds = ids.filter((value, index) => ids.indexOf(value) !== index)
      if (duplicateIds.length > 0) add('duplicate_input_id', String(new Set(duplicateIds).size), {}, { duplicateCount: new Set(duplicateIds).size }, ['inputs[].id'])
      const report = latest && isRec(latest.report) ? latest.report : undefined
      const reportState = asString(report?.state)
      if (!ended && reportState === 'ready' && asArray(ticket.follows).length === 0) {
        add('ready_open_without_follows', '1', {}, { reportState: 'ready', followsCount: 0 }, ['assignments[].report', 'follows'],
          { hypothesis: { code: 'missed_end', basis: 'deterministic-rule', confirmed: false,
            text: 'A ready report is recorded on an open Ticket without followed Threads; inspect the ending path.' } })
      }
      if (!ended && reportState === 'dropped') {
        add('dropped_report_open', '1', {}, { reportState: 'dropped' }, ['assignments[].report'],
          { hypothesis: { code: 'missed_end', basis: 'deterministic-rule', confirmed: false,
            text: 'A dropped report is recorded on an open Ticket; inspect the ending path.' } })
      }
      const originExists = asBoolean(row.origin_exists) ?? false
      const missingOriginCount = asNumber(row.missing_origin_count) ?? 0
      if (!originExists || missingOriginCount > 0) {
        add('dangling_origin_trigger', `${String(originExists)}:${String(missingOriginCount)}`, {},
          { originExists, missingOriginCount }, ['origin.triggerId', 'origin.triggerIds'])
      }
      if (!(asBoolean(row.decision_exists) ?? false)) {
        add('dangling_decision', '1', {}, { decisionExists: false }, ['decisionId'])
      }
      const missingFollowCount = asNumber(row.missing_follow_count) ?? 0
      if (missingFollowCount > 0) {
        add('dangling_followed_thread', String(missingFollowCount), {}, { missingFollowCount }, ['follows[].thread'])
      }
    }
  }
  for (const row of toObjects(stepsById.get('ticket_invariants.threads'))) {
    const threadKey = asString(row.key)
    if (!threadKey) throw new SourceReadError('thread row has no key')
    parseJsonRecord(row.value, 'thread')
    const missing = asNumber(row.missing_subscription_count) ?? 0
    if (missing > 0) {
      const threadRef = opaqueId('thread', threadKey)
      findings.push(makeFinding({
        query, code: 'thread_subscription_missing_ticket', idParts: [threadRef], subject: { threadRef },
        observed: { missingTicketCount: missing }, evidence: storedEvidence(EVIDENCE_SOURCES.thread, 'redacted', ['subscriptions[]']),
        observedAt: now, limitations: baseLimitations(['source-native-identifiers-redacted']), redactedFields: ['threadKey', 'ticketIds'],
      }))
    }
  }
  for (const row of toObjects(stepsById.get('ticket_invariants.dispositions'))) {
    const id = asString(row.id)
    if (!id) throw new SourceReadError('disposition row has no id')
    const disposition = parseJsonRecord(row.value, 'disposition')
    const ref = opaqueId('disposition', id)
    const missingTickets = asNumber(row.missing_ticket_count) ?? 0
    if (missingTickets > 0) {
      findings.push(makeFinding({
        query, code: 'disposition_missing_ticket', idParts: [ref], subject: { dispositionRef: ref },
        observed: { missingTicketCount: missingTickets }, evidence: storedEvidence(EVIDENCE_SOURCES.disposition, 'redacted', ['fanout[]']),
        observedAt: now, limitations: baseLimitations(['source-native-identifiers-redacted']), redactedFields: ['dispositionId', 'triggerId', 'ticketIds'],
      }))
    }
    if (disposition.decisionId !== undefined && disposition.decisionId !== null && disposition.decisionId !== ''
      && !(asBoolean(row.decision_exists) ?? false)) {
      findings.push(makeFinding({
        query, code: 'disposition_missing_decision', idParts: [ref], subject: { dispositionRef: ref },
        observed: { decisionExists: false }, evidence: storedEvidence(EVIDENCE_SOURCES.disposition, 'redacted', ['decisionId']),
        observedAt: now, limitations: baseLimitations(['source-native-identifiers-redacted']), redactedFields: ['dispositionId', 'triggerId', 'decisionId'],
      }))
    }
  }
  return {
    findings,
    sources: [
      stepSource('store.tickets', stepsById, ticketSteps, now),
      stepSource('store.threads', stepsById, ['ticket_invariants.threads'], now),
      stepSource('store.dispositions', stepsById, ['ticket_invariants.dispositions'], now),
    ],
    optionalSourceUnavailable: false,
  }
}

/** Open running Tickets whose worker Session existence should be probed for assignment_state, within admitted rows. */
export function assignmentProbeCandidates(steps: ReadonlyMap<string, ExecutedStep>): { ticketId: string; assignmentId: string; sessionId: string }[] {
  const candidates: { ticketId: string; assignmentId: string; sessionId: string }[] = []
  for (const row of toObjects(steps.get('assignment_state.open_tickets'))) {
    const id = asString(row.id)
    if (!id) throw new SourceReadError('ticket row has no id')
    const ticket = parseJsonRecord(row.value, 'ticket')
    if (nodeEnded(ticket)) continue
    const latest = latestAssignmentOf(ticket)
    if (!latest || latest.state !== 'running' || !asString(latest.startedAt)) continue
    const assignmentId = asString(latest.id)
    if (!assignmentId) continue
    candidates.push({ ticketId: id, assignmentId, sessionId: `worker-${id}` })
  }
  return candidates
}

function projectAssignmentState(stepsById: ReadonlyMap<string, ExecutedStep>, options: ProjectionOptions): QueryProjection {
  const query: DiagnosticsQueryId = 'assignment_state'
  const findings: DiagnosticFinding[] = []
  const now = options.generatedAt
  const ticketSteps = ['assignment_state.open_tickets', 'assignment_state.ended_tickets'] as const
  for (const stepId of ticketSteps) {
    for (const row of toObjects(stepsById.get(stepId))) {
      const id = asString(row.id)
      if (!id) throw new SourceReadError('ticket row has no id')
      const ticket = parseJsonRecord(row.value, 'ticket')
      const ticketId = safeInternalId(id)
      const ended = nodeEnded(ticket)
      const assignments = assignmentsOf(ticket)
      for (const assignment of assignments) {
        const assignmentIdRaw = asString(assignment.id)
        if (!assignmentIdRaw || assignment.state !== 'ended') continue
        const reason = asString(assignment.endedReason)
        const code: AssignmentStateCode | undefined = reason === 'hostRestarted' ? 'interrupted_by_restart'
          : reason === 'threadMerged' || reason === 'threadClosed' ? 'reconciled_closed_thread'
          : reason === 'sessionMissing' ? 'reconciled_session_missing'
          : reason === 'interrupted' ? 'interrupted_no_worker' : undefined
        if (!code) continue
        const assignmentId = safeInternalId(assignmentIdRaw)
        findings.push(makeFinding({
          query, code, idParts: [ticketId, assignmentId], subject: { ticketId, assignmentId },
          observed: { endedReason: reason!, ...(parseTime(assignment.endedAt) ? { endedAt: parseTime(assignment.endedAt)! } : {}) },
          evidence: ticketEvidence(id, ['assignments[].endedReason', 'assignments[].endedAt']), observedAt: now,
          ...(code === 'interrupted_by_restart' ? { hypothesis: { code: 'host-restart-interrupted-work', basis: 'deterministic-rule', confirmed: false,
            text: 'The host interrupted this Assignment during a restart; the stored state is a local observation.' } } : {}),
        }))
      }
      if (!ended) {
        const latest = latestAssignmentOf(ticket)
        if (isRec(ticket.delivery)) {
          findings.push(makeFinding({
            query, code: 'input_delivery_failed', idParts: [ticketId], subject: { ticketId },
            observed: { hasDeliveryFailure: true }, evidence: ticketEvidence(id, ['delivery']), observedAt: now,
            limitations: baseLimitations(['delivery-error-redacted']), redactedFields: ['delivery.error'],
          }))
        }
        const report = latest && isRec(latest.report) ? latest.report : undefined
        const reportState = asString(report?.state)
        const reportAt = parseTime(report?.at)
        if ((reportState === 'blocked' || reportState === 'failed') && waitsForPersonStored(ticket)) {
          const code: AssignmentStateCode = reportState === 'blocked' ? 'blocked_report_awaiting_person' : 'failed_report_awaiting_person'
          findings.push(makeFinding({
            query, code, idParts: [ticketId, safeInternalId(asString(latest?.id) ?? '')], subject: { ticketId, ...(asString(latest?.id) ? { assignmentId: safeInternalId(asString(latest!.id)!) } : {}) },
            observed: { reportState, ...(reportAt ? { reportAt } : {}), waitsForPerson: true },
            evidence: ticketEvidence(id, ['assignments[].report', 'inputs[]']), observedAt: now,
            limitations: baseLimitations(['report-content-worker-supplied']), redactedFields: ['report.summary', 'attention.question'],
          }))
        }
        const deliveredAt = parseTime(latest?.deliveredAt)
        if ((reportState === 'ready' || reportState === 'blocked' || reportState === 'failed') && reportAt && deliveredAt && deliveredAt >= reportAt) {
          findings.push(makeFinding({
            query, code: 'report_superseded_by_delivery', idParts: [ticketId, safeInternalId(asString(latest?.id) ?? ''), reportAt],
            subject: { ticketId, ...(asString(latest?.id) ? { assignmentId: safeInternalId(asString(latest!.id)!) } : {}) },
            observed: { reportState, reportAt, deliveredAt },
            evidence: ticketEvidence(id, ['assignments[].report', 'assignments[].deliveredAt']), observedAt: now,
            limitations: baseLimitations(['report-content-worker-supplied']),
            hypothesis: { code: 'work_after_report', basis: 'deterministic-rule', confirmed: false,
              text: 'A later delivery is recorded after this report; inspect before treating the report as current.' },
            redactedFields: ['report.summary'],
          }))
        }
        if (latest && latest.state === 'running' && asString(latest.startedAt) && options.probes?.get(id) === 'not-found') {
          const assignmentId = safeInternalId(asString(latest.id) ?? '')
          findings.push(makeFinding({
            query, code: 'worker_session_not_found', idParts: [ticketId, assignmentId], subject: { ticketId, assignmentId },
            observed: { probe: 'not-found', running: true },
            evidence: storedEvidence(EVIDENCE_SOURCES.session, ticketRef(id), ['session-existence']),
            observedAt: now, evidenceClass: 'host-probe',
            limitations: ['probe-may-be-stale', 'host-session-existence-only', 'stored-projection-may-lag-live-state'],
            hypothesis: { code: 'missing-worker-session', basis: 'deterministic-rule', confirmed: false,
              text: 'The host Session probe reports the running Assignment has no worker Session; inspect recovery state.' },
            redactedFields: ['sessionId'],
          }))
        }
      }
    }
  }
  const probeSource = options.probeSource ?? { state: 'unavailable', reason: 'probe-unavailable' }
  const optionalSourceUnavailable = probeSource.state !== 'ok'
  return {
    findings,
    sources: [
      stepSource('store.tickets', stepsById, ticketSteps, now),
      sourceStatus('host.sessions', probeSource.state, now, probeSource.reason),
    ],
    optionalSourceUnavailable,
  }
}

function allowlistedTools(tools: unknown): { tools: { tool: string; count: number; lastAt?: string }[]; unlisted: number } {
  const result = new Map<string, { tool: string; count: number; lastAt?: string }>()
  let unlisted = 0
  for (const item of asArray(tools)) {
    if (!isRec(item)) continue
    const rawName = asString(item.tool)
    const count = asNumber(item.count)
    if (!rawName || count === undefined || count < 0) continue
    const name = allowlistedToolName(rawName)
    if (name === 'unlisted') { unlisted += count; continue }
    const lastAt = parseTime(item.lastAt)
    const existing = result.get(name)
    if (existing) { existing.count += count; if (lastAt && (!existing.lastAt || lastAt > existing.lastAt)) existing.lastAt = lastAt }
    else result.set(name, { tool: name, count, ...(lastAt ? { lastAt } : {}) })
  }
  return { tools: [...result.values()].sort((a, b) => a.tool.localeCompare(b.tool)), unlisted }
}

function projectCapabilityDenials(stepsById: ReadonlyMap<string, ExecutedStep>, options: ProjectionOptions, minCount: number): QueryProjection {
  const query: DiagnosticsQueryId = 'capability_denials'
  const findings: DiagnosticFinding[] = []
  const now = options.generatedAt
  let counterRows = 0
  for (const row of toObjects(stepsById.get('capability_denials.counters'))) {
    counterRows += 1
    const value = parseJsonRecord(row.value, 'capability denial counter')
    const ticketIdRaw = asString(value.ticketId)
    if (!ticketIdRaw) throw new SourceReadError('capability denial counter has no ticket id')
    const total = asNumber(value.total) ?? 0
    if (total < minCount) continue
    const { tools, unlisted } = allowlistedTools(value.tools)
    const overflow = isRec(value.overflow) ? value.overflow : undefined
    const overflowCount = overflow ? (asNumber(overflow.count) ?? 0) : 0
    const detailFolded = overflowCount > 0 || unlisted > 0
    const updatedAt = parseTime(value.updatedAt)
    const ticketId = safeInternalId(ticketIdRaw)
    findings.push(makeFinding({
      query, code: 'capability_denials_repeated', idParts: [ticketId], subject: { ticketId },
      observed: { total, tools, ...(unlisted > 0 ? { unlisted } : {}), overflow: overflowCount > 0, ...(overflowCount > 0 ? { overflowCount } : {}), detailFolded, ...(updatedAt ? { updatedAt } : {}) },
      evidence: storedEvidence(EVIDENCE_SOURCES.kv, ticketRef(ticketIdRaw), ['capability-denied.tools', 'capability-denied.overflow', 'capability-denied.total']),
      observedAt: now, limitations: baseLimitations(['tool-names-allowlisted', ...(detailFolded ? ['folded-tool-detail'] : [])]),
      redactedFields: detailFolded ? ['toolNamesUnlisted', 'overflowToolNames'] : [],
    }))
  }
  const aggregateRows = toObjects(stepsById.get('capability_denials.aggregate'))
  const aggregateRow = aggregateRows[0]
  const aggregateStep = stepsById.get('capability_denials.aggregate')
  let summary: CapabilityDenialsSummary
  let aggregateUnavailable = false
  if (aggregateRow) {
    const aggregate = parseJsonRecord(aggregateRow.value, 'capability denial aggregate')
    const { tools, unlisted } = allowlistedTools(aggregate.tools)
    const other = asNumber(aggregate.other)
    const updatedAt = parseTime(aggregate.updatedAt)
    const total = asNumber(aggregate.total) ?? 0
    summary = {
      total, tools,
      ...(unlisted > 0 ? { unlisted } : {}),
      ...(other !== undefined && other > 0 ? { other } : {}),
      detailFolded: unlisted > 0 || (other !== undefined && other > 0),
      ...(updatedAt ? { updatedAt } : {}),
      partial: false,
    }
  } else {
    const countersExist = counterRows > 0
    aggregateUnavailable = countersExist
    summary = { total: 0, tools: [], detailFolded: false, partial: countersExist }
  }
  const aggregateState: DiagnosticSourceStatus = aggregateUnavailable
    ? sourceStatus('store.kv.aggregate', 'unavailable', now, 'aggregate-missing')
    : aggregateStep && aggregateStep.complete ? sourceStatus('store.kv.aggregate', 'ok', now)
    : sourceStatus('store.kv.aggregate', 'partial', now, 'budget-exhausted')
  return {
    findings,
    summary,
    sources: [
      stepSource('store.kv', stepsById, ['capability_denials.counters'], now),
      aggregateState,
    ],
    optionalSourceUnavailable: aggregateUnavailable,
  }
}

function projectRegrets(stepsById: ReadonlyMap<string, ExecutedStep>, options: ProjectionOptions): QueryProjection {
  const query: DiagnosticsQueryId = 'regrets'
  const findings: DiagnosticFinding[] = []
  const now = options.generatedAt
  const rules = new Map<string, { ruleId: string; accepted: number; regrets: number; partial: boolean }>()
  const ruleEntry = (ruleId: string) => {
    let entry = rules.get(ruleId)
    if (!entry) { entry = { ruleId, accepted: 0, regrets: 0, partial: options.scanIncomplete }; rules.set(ruleId, entry) }
    return entry
  }
  for (const row of toObjects(stepsById.get('regrets.tickets'))) {
    const id = asString(row.id)
    if (!id) throw new SourceReadError('ticket row has no id')
    const ticket = parseJsonRecord(row.value, 'ticket')
    const disposition = row.disposition_value === null || row.disposition_value === undefined ? undefined
      : parseJsonRecord(row.disposition_value, 'disposition')
    const regret = disposition && isRec(disposition.regret) ? disposition.regret : undefined
    const mandate = isRec(ticket.mandate) ? ticket.mandate : undefined
    const basis = mandate && isRec(mandate.basis) ? mandate.basis : undefined
    const matchedRules = [...new Set(asArray(basis?.rules).filter((value): value is string => typeof value === 'string' && value.length > 0))]
    for (const ruleId of matchedRules) {
      const entry = ruleEntry(ruleId)
      entry.accepted += 1
      if (regret) entry.regrets += 1
    }
    if (!regret) continue
    const regretAt = parseTime(regret.at)
    if (!regretAt) continue
    const ticketId = safeInternalId(id)
    findings.push(makeFinding({
      query, code: 'reverted_pull_request', idParts: [ticketId, regretAt], subject: { ticketId },
      observed: { regretAt }, evidence: storedEvidence(EVIDENCE_SOURCES.disposition, ticketRef(id), ['regret.at']),
      observedAt: now, limitations: baseLimitations(['revert-message-heuristic', 'not-a-completeness-claim', 'source-identifiers-redacted']),
      redactedFields: [...REGRET_REDACTED_FIELDS],
    }))
  }
  const ruleList: RegretRuleSummary[] = [...rules.values()].sort((a, b) => a.ruleId.localeCompare(b.ruleId)).slice(0, 128)
  return {
    findings,
    rules: ruleList,
    sources: [stepSource('store.tickets', stepsById, ['regrets.tickets'], now)],
    optionalSourceUnavailable: false,
  }
}

const EFFECT_KINDS: ReadonlySet<string> = new Set(['assessment', 'launch', 'delivery', 'relay', 'notice', 'reply'])
const OUTBOX_STATUSES: ReadonlySet<string> = new Set(['pending', 'sent', 'dropped'])

function safeHealthLabel(name: string): string {
  return /^[A-Za-z0-9_.:-]{1,128}$/.test(name) ? name : opaqueId('health', name)
}

function projectOperationalQueue(stepsById: ReadonlyMap<string, ExecutedStep>, options: ProjectionOptions, params: Extract<ParsedDiagnosticsParams, { query: 'operational_queue' }>): QueryProjection {
  const query: DiagnosticsQueryId = 'operational_queue'
  const findings: DiagnosticFinding[] = []
  const now = options.generatedAt
  const nowMs = options.now.getTime()
  const sinceMs = Date.parse(params.since)
  const healthEntries = options.healthEntries ?? []
  const healthSource = options.healthSource ?? { state: 'unavailable', reason: 'snapshot-unavailable' }
  const optionalSourceUnavailable = healthSource.state !== 'ok'
  for (const entry of healthEntries) {
    const state = entry.state
    if (state !== 'error' && state !== 'paused') continue
    const code = entry.code && (DIAGNOSTICS_HEALTH_CODES as readonly string[]).includes(entry.code) ? entry.code : undefined
    const label = safeHealthLabel(entry.name)
    findings.push(makeFinding({
      query, code: state === 'error' ? 'health_error' : 'health_paused', idParts: [label],
      subject: { health: label }, observed: { state, ...(code ? { code } : {}) },
      evidence: storedEvidence(EVIDENCE_SOURCES.health, 'redacted', ['state', 'code']), observedAt: now,
      evidenceClass: 'live-memory', limitations: ['live-snapshot-may-change', 'health-detail-redacted'],
      redactedFields: ['detail', 'values'], recommendedHumanFollowUp: { action: 'inspect' },
    }))
  }
  for (const row of toObjects(stepsById.get('operational_queue.threads'))) {
    const key = asString(row.key)
    if (!key) throw new SourceReadError('thread row has no key')
    const thread = parseJsonRecord(row.value, 'thread')
    const evaluating = isRec(thread.evaluating) ? thread.evaluating : undefined
    const deadline = parseTime(evaluating?.deadline)
    if (deadline && Date.parse(deadline) < nowMs) {
      const threadRef = opaqueId('thread', key)
      findings.push(makeFinding({
        query, code: 'eval_overdue', idParts: [threadRef, deadline], subject: { threadRef },
        observed: { deadline }, evidence: storedEvidence(EVIDENCE_SOURCES.thread, 'redacted', ['evaluating.deadline']),
        observedAt: now, limitations: baseLimitations(['source-native-identifiers-redacted']), redactedFields: ['threadKey'],
      }))
    }
  }
  const seenDecisionThreads = new Set<string>()
  for (const row of toObjects(stepsById.get('operational_queue.decisions'))) {
    const id = asString(row.id)
    const threadKey = asString(row.thread)
    if (!id || !threadKey) throw new SourceReadError('decision row is incomplete')
    if (seenDecisionThreads.has(threadKey)) continue
    seenDecisionThreads.add(threadKey)
    const decision = parseJsonRecord(row.value, 'decision')
    if (decision.kind !== 'unavailable' || decision.dismissed === true) continue
    const at = parseTime(decision.at)
    if (!at || Date.parse(at) < sinceMs) continue
    const threadActive = asBoolean(row.thread_active) ?? false
    if (row.thread_value === null || row.thread_value === undefined || threadActive) continue
    const decisionId = safeInternalId(id)
    findings.push(makeFinding({
      query, code: 'eval_unavailable_unjudged', idParts: [decisionId], subject: { decisionId },
      observed: { at, reasonCount: asArray(decision.reason).length },
      evidence: storedEvidence(EVIDENCE_SOURCES.decision, decisionRef(decisionId), ['kind', 'at', 'dismissed', 'reason']),
      observedAt: now, limitations: baseLimitations(['reason-detail-redacted', 'thread-identifiers-redacted']),
      redactedFields: ['threadKey', 'reason', 'audit'], recommendedHumanFollowUp: { action: 'review', ref: decisionRef(decisionId) },
    }))
  }
  const backlog = new Map<string, { count: number; oldestSince?: string }>()
  for (const row of toObjects(stepsById.get('operational_queue.effects'))) {
    const kindRaw = asString(row.kind) ?? ''
    if (!EFFECT_KINDS.has(kindRaw)) continue
    const effectKey = asString(row.key) ?? ''
    const attempts = asNumber(row.attempts) ?? 0
    const due = asNumber(row.due)
    const since = parseTime(row.since)
    const ref = opaqueId('effect', kindRaw, effectKey)
    if (attempts >= DIAGNOSTICS_EFFECT_FAILING_ATTEMPTS) {
      findings.push(makeFinding({
        query, code: 'effect_failing', idParts: [kindRaw, ref], subject: { effectKind: kindRaw, effectRef: ref },
        observed: { attempts, ...(due !== undefined ? { dueAt: new Date(due).toISOString() } : {}), ...(since ? { queuedAt: since } : {}) },
        evidence: storedEvidence(EVIDENCE_SOURCES.effect, 'redacted', ['kind', 'attempts', 'due', 'since']),
        observedAt: now, limitations: baseLimitations(['effect-error-and-payload-redacted', 'effect-key-redacted']),
        redactedFields: ['error', 'payload', 'key'], recommendedHumanFollowUp: { action: 'inspect' },
      }))
    }
    if (attempts === 0 && due !== undefined && due <= nowMs) {
      const entry = backlog.get(kindRaw) ?? { count: 0 }
      entry.count += 1
      if (since && (!entry.oldestSince || since < entry.oldestSince)) entry.oldestSince = since
      backlog.set(kindRaw, entry)
    }
  }
  for (const [kind, entry] of backlog) {
    findings.push(makeFinding({
      query, code: 'effect_backlog', idParts: [kind], subject: { effectKind: kind },
      observed: { readyCount: entry.count, ...(entry.oldestSince ? { oldestSince: entry.oldestSince } : {}) },
      evidence: storedEvidence(EVIDENCE_SOURCES.effect, 'redacted', ['kind', 'attempts', 'due', 'since']),
      observedAt: now, certainty: 'uncertain',
      limitations: baseLimitations(['queue-may-be-paused-or-slot-limited', 'effect-payload-redacted']),
      redactedFields: ['payload', 'key'], recommendedHumanFollowUp: { action: 'inspect' },
    }))
  }
  const pendingByTicket = new Map<string, { ticketId: string; count: number }>()
  const pendingUnassigned: string[] = []
  for (const row of toObjects(stepsById.get('operational_queue.outbox'))) {
    const id = asString(row.id)
    if (!id) throw new SourceReadError('outbox row has no id')
    const receipt = parseJsonRecord(row.value, 'outbox receipt')
    const attempts = asNumber(row.attempts) ?? 0
    const status = asString(receipt.status)
    const ticketIdRaw = asString(receipt.ticketId)
    const ticketId = ticketIdRaw ? safeInternalId(ticketIdRaw) : undefined
    const outboxRef = opaqueId('outbox', id)
    if (attempts > 0) {
      findings.push(makeFinding({
        query, code: 'outbox_failing', idParts: [ticketId ?? outboxRef], subject: ticketId ? { ticketId } : { outboxRef },
        observed: { attempts, status: status && OUTBOX_STATUSES.has(status) ? status : 'unknown' },
        evidence: storedEvidence(EVIDENCE_SOURCES.outbox, ticketIdRaw ? ticketRef(ticketIdRaw) : 'redacted', ['status']),
        observedAt: now, limitations: baseLimitations(['error-and-channel-redacted', 'message-text-redacted']),
        redactedFields: ['text', 'channel', 'error'], recommendedHumanFollowUp: { action: 'inspect' },
      }))
    }
    if (status === 'pending') {
      if (ticketIdRaw && ticketId) {
        const entry = pendingByTicket.get(ticketId) ?? { ticketId, count: 0 }
        entry.count += 1
        pendingByTicket.set(ticketId, entry)
      } else pendingUnassigned.push(outboxRef)
    }
    if (status === 'dropped' && isRec(receipt.dropped)) {
      const droppedAt = parseTime(receipt.dropped.at)
      if (droppedAt && Date.parse(droppedAt) >= sinceMs) {
        const reason = receipt.dropped.reason === 'channelGone' || receipt.dropped.reason === 'channelIgnored' ? receipt.dropped.reason : 'unknown'
        findings.push(makeFinding({
          query, code: 'outbox_dropped', idParts: [ticketId ?? outboxRef, droppedAt], subject: ticketId ? { ticketId } : { outboxRef },
          observed: { droppedAt, reason },
          evidence: storedEvidence(EVIDENCE_SOURCES.outbox, ticketIdRaw ? ticketRef(ticketIdRaw) : 'redacted', ['status', 'dropped.at', 'dropped.reason']),
          observedAt: now, limitations: baseLimitations(['channel-and-text-redacted', 'drop-reason-is-fixed-code']),
          redactedFields: ['text', 'channel', 'address'],
        }))
      }
    }
  }
  for (const entry of pendingByTicket.values()) {
    findings.push(makeFinding({
      query, code: 'outbox_pending', idParts: [entry.ticketId], subject: { ticketId: entry.ticketId },
      observed: { pendingCount: entry.count },
      evidence: storedEvidence(EVIDENCE_SOURCES.outbox, ticketRef(entry.ticketId), ['status']),
      observedAt: now, certainty: 'uncertain',
      limitations: baseLimitations(['pending-delivery-may-be-legitimate', 'source-off-or-paused', 'channel-and-text-redacted']),
      redactedFields: ['text', 'channel', 'address'], recommendedHumanFollowUp: { action: 'inspect' },
    }))
  }
  for (const ref of pendingUnassigned) {
    findings.push(makeFinding({
      query, code: 'outbox_pending', idParts: [ref], subject: { outboxRef: ref },
      observed: { pendingCount: 1 },
      evidence: storedEvidence(EVIDENCE_SOURCES.outbox, 'redacted', ['status']),
      observedAt: now, certainty: 'uncertain',
      limitations: baseLimitations(['pending-delivery-may-be-legitimate', 'source-off-or-paused', 'channel-and-text-redacted']),
      redactedFields: ['text', 'channel', 'address', 'messageId'], recommendedHumanFollowUp: { action: 'inspect' },
    }))
  }
  return {
    findings,
    sources: [
      stepSource('store.threads', stepsById, ['operational_queue.threads'], now),
      stepSource('store.decisions', stepsById, ['operational_queue.decisions'], now),
      stepSource('store.effects', stepsById, ['operational_queue.effects'], now),
      stepSource('store.outbox', stepsById, ['operational_queue.outbox'], now),
      sourceStatus('host.health', healthSource.state, now, healthSource.reason),
    ],
    optionalSourceUnavailable,
  }
}

/** Projects admitted rows from one query execution into privacy-safe findings, sources and query extras. */
export function projectDiagnostics(params: ParsedDiagnosticsParams, steps: readonly ExecutedStep[], options: ProjectionOptions): QueryProjection {
  const stepsById = new Map(steps.map(step => [step.id, step]))
  switch (params.query) {
    case 'ticket_invariants': return projectTicketInvariants(stepsById, options)
    case 'assignment_state': return projectAssignmentState(stepsById, options)
    case 'capability_denials': return projectCapabilityDenials(stepsById, options, params.minCount)
    case 'regrets': return projectRegrets(stepsById, options)
    case 'operational_queue': return projectOperationalQueue(stepsById, options, params)
  }
}

/** Deterministic ordering of findings, stable across runs for the same stored state. */
export function sortFindings(findings: readonly DiagnosticFinding[]): DiagnosticFinding[] {
  return [...findings].sort((a, b) => a.id.localeCompare(b.id))
}
