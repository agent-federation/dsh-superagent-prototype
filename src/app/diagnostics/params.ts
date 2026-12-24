/** Strict parameter schemas for the five closed diagnostics queries; unknown, oversized or malformed parameters are rejected. */
import {
  DIAGNOSTICS_CAPABILITY_MIN_COUNT_DEFAULT, DIAGNOSTICS_CAPABILITY_MIN_COUNT_MAX, DIAGNOSTICS_FINDING_DEFAULT_LIMIT,
  DIAGNOSTICS_FINDING_MAX_LIMIT, DIAGNOSTICS_OPERATIONAL_DEFAULT_SINCE_MS, DIAGNOSTICS_OPERATIONAL_MAX_SINCE_MS,
  DIAGNOSTICS_QUERY_IDS, DIAGNOSTICS_QUERY_PARAMS,
  type DiagnosticsQueryId, type DiagnosticsScope,
} from './types.ts'

/** A malformed, unknown, oversized or out-of-range diagnostics parameter; the handler maps it to a generic 400. */
export class DiagnosticsParamError extends Error {}

export type DiagnosticsRawParams = Readonly<Record<string, string | number | undefined>>

export type ParsedDiagnosticsParams =
  | { query: 'ticket_invariants' | 'assignment_state' | 'regrets'; since?: string; until?: string; limit: number; offset: number }
  | { query: 'capability_denials'; minCount: number; limit: number; offset: number }
  | { query: 'operational_queue'; since: string; limit: number; offset: number }

/** Whether a value is one of the five closed query IDs. */
export function isDiagnosticsQueryId(value: string): value is DiagnosticsQueryId {
  return (DIAGNOSTICS_QUERY_IDS as readonly string[]).includes(value)
}

function textValue(raw: DiagnosticsRawParams, name: string): string | undefined {
  const value = raw[name]
  if (value === undefined) return undefined
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new DiagnosticsParamError(`Invalid ${name}`)
    return String(value)
  }
  if (typeof value !== 'string') throw new DiagnosticsParamError(`Invalid ${name}`)
  if (value.trim() === '' || value.length > 256) throw new DiagnosticsParamError(`Invalid ${name}`)
  return value
}

function integerValue(raw: DiagnosticsRawParams, name: string, fallback: number, min: number, max: number): number {
  const value = raw[name]
  if (value === undefined) return fallback
  const text = typeof value === 'number' ? (Number.isSafeInteger(value) ? String(value) : '') : value
  if (!/^\d{1,16}$/.test(text)) throw new DiagnosticsParamError(`Invalid ${name}`)
  const parsed = Number(text)
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new DiagnosticsParamError(`Invalid ${name}`)
  return parsed
}

function timeValue(raw: DiagnosticsRawParams, name: string): string | undefined {
  const value = textValue(raw, name)
  if (value === undefined) return undefined
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) throw new DiagnosticsParamError(`Invalid ${name}`)
  return new Date(parsed).toISOString()
}

function rejectUnknown(query: DiagnosticsQueryId, raw: DiagnosticsRawParams): void {
  const allowed = new Set(DIAGNOSTICS_QUERY_PARAMS[query])
  for (const name of Object.keys(raw)) {
    if (!allowed.has(name)) throw new DiagnosticsParamError(`Unknown parameter ${name}`)
  }
}

function timeRange(raw: DiagnosticsRawParams): { since?: string; until?: string } {
  const since = timeValue(raw, 'since')
  const until = timeValue(raw, 'until')
  if (since !== undefined && until !== undefined && since > until) throw new DiagnosticsParamError('since must not follow until')
  return { ...(since !== undefined ? { since } : {}), ...(until !== undefined ? { until } : {}) }
}

/** Parses and validates raw query parameters for `query` at `now`; never raises budgets above their fixed maxima. */
export function parseDiagnosticsParams(query: DiagnosticsQueryId, raw: DiagnosticsRawParams, now: Date): ParsedDiagnosticsParams {
  rejectUnknown(query, raw)
  const limit = integerValue(raw, 'limit', DIAGNOSTICS_FINDING_DEFAULT_LIMIT, 1, DIAGNOSTICS_FINDING_MAX_LIMIT)
  const offset = integerValue(raw, 'offset', 0, 0, Number.MAX_SAFE_INTEGER)
  if (query === 'capability_denials') {
    const minCount = integerValue(raw, 'minCount', DIAGNOSTICS_CAPABILITY_MIN_COUNT_DEFAULT, 1, DIAGNOSTICS_CAPABILITY_MIN_COUNT_MAX)
    return { query, minCount, limit, offset }
  }
  if (query === 'operational_queue') {
    const provided = timeValue(raw, 'since')
    const sinceMs = provided === undefined ? now.getTime() - DIAGNOSTICS_OPERATIONAL_DEFAULT_SINCE_MS : Date.parse(provided)
    if (now.getTime() - sinceMs > DIAGNOSTICS_OPERATIONAL_MAX_SINCE_MS) throw new DiagnosticsParamError('since is older than the 7 day maximum')
    return { query, since: new Date(sinceMs).toISOString(), limit, offset }
  }
  return { query, ...timeRange(raw), limit, offset }
}

/** The canonical `scope` object of a diagnostics response. */
export function scopeOf(params: ParsedDiagnosticsParams): DiagnosticsScope {
  if (params.query === 'capability_denials') return { minCount: params.minCount, limit: params.limit, offset: params.offset }
  if (params.query === 'operational_queue') return { since: params.since, limit: params.limit, offset: params.offset }
  return {
    ...(params.since !== undefined ? { since: params.since } : {}),
    ...(params.until !== undefined ? { until: params.until } : {}),
    limit: params.limit, offset: params.offset,
  }
}
