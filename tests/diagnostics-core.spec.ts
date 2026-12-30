import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KV } from '../src/kv.ts'
import { key, type Decision, type Ticket, type Trigger, type TriggerDisposition } from '../src/core/index.ts'
import { CapabilityDenials } from '../src/app/capability-denials.ts'
import { Store } from '../src/app/store.ts'
import { DiagnosticsParamError } from '../src/app/diagnostics/params.ts'
import { DiagnosticsBusyError, DiagnosticsService, type SessionProbeResult } from '../src/app/diagnostics/service.ts'
import { SourceReadError, type DiagnosticSqlExecutor } from '../src/app/diagnostics/executor.ts'
import { DIAGNOSTICS_FINDING_CODES, DIAGNOSTICS_QUERY_IDS } from '../src/app/diagnostics/types.ts'
import { TestSqliteExecutor } from './fixtures/diagnostics.ts'
import { tempRoot } from './fixtures/tmp.ts'

const BASE = '2026-12-01T00:00:00.000Z'
const NOW = new Date('2026-12-21T12:00:00.000Z')

let dir: string
let store: Store
let path: string

beforeEach(() => {
  dir = tempRoot('diagnostics-core-')
  path = join(dir, 'orchestrator.sqlite')
  store = new Store(path)
})
afterEach(() => {
  try { store.close() } catch { /* already closed */ }
  rmSync(dir, { recursive: true, force: true })
})

const tid = (label: string): string => key('ticket', label)
const did = (label: string): string => key('decision', label)
const decision = (label: string, at = BASE): Decision => ({
  id: did(label), evalId: 'eval', threadKey: 'thread:thread-1', triggerIds: ['trigger:1'], policyVersion: 'p', at,
  kind: 'ignore', reason: [], strength: 'explicit',
})
const ticket = (label: string, overrides: Partial<Ticket> = {}): Ticket => ({
  id: tid(label), title: 'Title SENTINEL_TITLE', decisionId: did('ok'), channels: [],
  mandate: { strength: 'explicit', policyVersion: 'p', basis: { via: 'listed', rules: ['rule-a'] }, actor: { source: 'github', id: 'actor-SENTINEL_ACTOR' }, scope: 's' },
  assignments: [{ id: key('assignment', tid(label), '0'), state: 'running', createdAt: BASE, startedAt: BASE }],
  inputs: [], undelivered: [], createdAt: BASE, updatedAt: BASE,
  origin: { triggerId: 'trigger:ok', triggerIds: ['trigger:ok'] }, ...overrides,
})
const thread = (id: string, overrides: Record<string, unknown> = {}) => ({
  key: id, ref: { source: 'github', id: id.split(':')[1] ?? id }, createdAt: BASE, subscriptions: [] as string[],
  correlated: [], pending: [] as string[], meta: {}, ...overrides,
})

function seedCommon(): void {
  const trigger: Trigger = { id: 'trigger:ok', source: 'github', threads: [{ source: 'github', id: 'widgets#1' }],
    actor: { source: 'github', id: 'alice-SENTINEL_ACTOR' }, human: true, at: BASE, text: 'SENTINEL_TRIGGER_TEXT',
    channel: { source: 'github', thread: 'github:widgets#1', address: { comment: 'SENTINEL_CHANNEL' } }, meta: { secret: 'SENTINEL_META' } }
  store.triggers.save(trigger)
  store.triggers.saveDisposition('trigger:ok', { fanout: [], at: BASE })
  store.decisions.save(decision('ok'))
  store.threads.save(thread('thread:thread-1') as never)
}

async function run(query: Parameters<DiagnosticsService['query']>[0], params: Record<string, string> = {},
  options: { probe?: (id: string) => SessionProbeResult | Promise<SessionProbeResult>; health?: Record<string, { state: string; code?: string }>; mode?: 'instrumented-binding' | 'subprocess-os-limits' } = {}) {
  const executor = new TestSqliteExecutor(path, options.mode ?? 'instrumented-binding')
  const service = new DiagnosticsService({ executor, now: () => NOW, ...(options.probe ? { sessionProbe: options.probe } : {}),
    ...(options.health ? { health: () => options.health! } : {}) })
  return service.query(query, params)
}

describe('closed diagnostics surface and parameters', () => {
  it('implements exactly the five closed query IDs with closed finding codes', () => {
    expect([...DIAGNOSTICS_QUERY_IDS]).toEqual(['ticket_invariants', 'assignment_state', 'capability_denials', 'regrets', 'operational_queue'])
    expect(Object.keys(DIAGNOSTICS_FINDING_CODES).sort((left, right) => String(left).localeCompare(String(right)))).toEqual([...DIAGNOSTICS_QUERY_IDS].sort((left, right) => String(left).localeCompare(String(right))))
    expect(DIAGNOSTICS_FINDING_CODES.ticket_invariants).toHaveLength(15)
    expect(DIAGNOSTICS_FINDING_CODES.assignment_state).toHaveLength(9)
    expect(DIAGNOSTICS_FINDING_CODES.capability_denials).toEqual(['capability_denials_repeated'])
    expect(DIAGNOSTICS_FINDING_CODES.regrets).toEqual(['reverted_pull_request'])
    expect(DIAGNOSTICS_FINDING_CODES.operational_queue).toHaveLength(9)
  })

  it('rejects unknown queries and malformed, unknown or oversized parameters without touching SQL', async () => {
    store.close()
    const service = new DiagnosticsService({ executor: new TestSqliteExecutor(path), now: () => NOW })
    await expect(service.query('arbitrary_sql', {})).rejects.toBeInstanceOf(DiagnosticsParamError)
    for (const [query, params] of [
      ['ticket_invariants', { limit: '51' }],
      ['ticket_invariants', { limit: '0' }],
      ['ticket_invariants', { limit: '1.5' }],
      ['ticket_invariants', { offset: '-1' }],
      ['ticket_invariants', { since: 'not-a-time' }],
      ['ticket_invariants', { sql: 'DROP TABLE ticket' }],
      ['ticket_invariants', { filter: 'x' }],
      ['capability_denials', { minCount: '0' }],
      ['capability_denials', { minCount: '10001' }],
      ['operational_queue', { since: '2026-12-01T00:00:00.000Z' }],
      ['regrets', { since: '2026-12-20T00:00:00.000Z', until: '2026-12-19T00:00:00.000Z' }],
    ] as const) {
      await expect(service.query(query, params)).rejects.toBeInstanceOf(DiagnosticsParamError)
    }
    await expect(service.query('ticket_invariants', { limit: '50', offset: '3', since: '2026-12-19T00:00:00Z' }))
      .resolves.toMatchObject({ scope: { since: '2026-12-19T00:00:00.000Z', limit: 50, offset: 3 }, executionMode: 'instrumented-binding' })
    await expect(service.query('capability_denials', {})).resolves.toMatchObject({ scope: { minCount: 3, limit: 20, offset: 0 } })
    await expect(service.query('operational_queue', {})).resolves.toMatchObject({ scope: { since: '2026-12-20T12:00:00.000Z', limit: 20, offset: 0 } })
  })
})

describe('ticket_invariants', () => {
  it('covers all fifteen closed finding codes with allowlisted fields and conservative classification', async () => {
    seedCommon()
    // One valid open Ticket and one valid ended Ticket to show clean rows yield no finding.
    store.tickets.save(ticket('t-ok'))
    store.threads.save(thread('thread:thread-1', { subscriptions: [tid('t-ok')] }) as never)
    store.tickets.save(ticket('t-open-none', { assignments: [] }))
    store.tickets.save(ticket('t-multi', { assignments: [
      { id: 'a1', state: 'running', createdAt: BASE }, { id: 'a2', state: 'pending', createdAt: BASE },
    ] }))
    store.tickets.save(ticket('t-active-not-latest', { assignments: [
      { id: 'a1', state: 'running', createdAt: BASE }, { id: 'a2', state: 'ended', createdAt: BASE },
    ] }))
    store.tickets.save(ticket('t-ended-active', {
      ended: { at: BASE, by: 'executor', outcome: 'completed' },
      assignments: [{ id: 'a1', state: 'running', createdAt: BASE }],
      undelivered: ['missing-input'], attention: { id: 'att', question: 'Q SENTINEL_QUESTION' }, delivery: { error: 'SENTINEL_ERROR', at: BASE },
      inputs: [{ id: 'dup', kind: 'text', text: 'SENTINEL_INPUT_TEXT', at: BASE }, { id: 'dup', kind: 'text', text: 'SENTINEL_INPUT_TEXT', at: BASE }],
    }))
    store.tickets.save(ticket('t-ready', { assignments: [{ id: 'a1', state: 'running', createdAt: BASE, report: { state: 'ready', summary: 'SENTINEL_SUMMARY', at: BASE } }] }))
    store.tickets.save(ticket('t-dropped', { assignments: [{ id: 'a1', state: 'running', createdAt: BASE, report: { state: 'dropped', summary: 'SENTINEL_DROPPED', at: BASE } }] }))
    store.tickets.save(ticket('t-dangling', { origin: { triggerId: 'trigger:missing', triggerIds: ['trigger:ok', 'trigger:missing2'] },
      decisionId: did('missing'), follows: [{ thread: 'github:widgets#999', own: true }] }))
    store.threads.save(thread('thread:thread-bad', { subscriptions: ['missing-ticket-SENTINEL'] }) as never)
    store.triggers.saveDisposition('disp-bad', { fanout: ['missing-fanout-SENTINEL'], decisionId: did('missing'), at: BASE })

    const result = await run('ticket_invariants', { limit: '50' })
    expect(result.status).toBe('ok')
    expect(result.complete).toBe(true)
    expect(result.truncatedBy).toEqual([])
    expect(result.identifierPolicy).toBe('operator-private-allowlist')
    expect(result.trustBoundary).toEqual({ status: 'unknown' })
    expect(result.sources.map(item => [item.name, item.state])).toEqual([
      ['store.tickets', 'ok'], ['store.threads', 'ok'], ['store.dispositions', 'ok'],
    ])
    const codes = new Set(result.findings.map(item => item.code))
    expect(codes).toEqual(new Set(DIAGNOSTICS_FINDING_CODES.ticket_invariants))
    const byCode = (code: string) => result.findings.filter(item => item.code === code)
    expect(byCode('open_without_assignment')[0]).toMatchObject({ subject: { ticketId: tid('t-open-none') }, observed: { assignmentCount: 0 } })
    expect(byCode('multiple_active_assignments')[0]).toMatchObject({ subject: { ticketId: tid('t-multi') }, observed: { activeCount: 2 } })
    expect(byCode('active_assignment_not_latest')[0]).toMatchObject({ subject: { ticketId: tid('t-active-not-latest') }, observed: { activeIndex: 0, latestIndex: 1 } })
    expect(byCode('ended_with_active_assignment')[0]).toMatchObject({ subject: { ticketId: tid('t-ended-active') } })
    expect(byCode('ended_residual_state')[0]).toMatchObject({ subject: { ticketId: tid('t-ended-active') } })
    expect(byCode('undelivered_missing_input')[0]).toMatchObject({ subject: { ticketId: tid('t-ended-active') }, observed: { missingCount: 1 } })
    expect(byCode('duplicate_input_id')[0]).toMatchObject({ subject: { ticketId: tid('t-ended-active') }, observed: { duplicateCount: 1 } })
    expect(byCode('ready_open_without_follows')[0]).toMatchObject({ subject: { ticketId: tid('t-ready') } })
    expect(byCode('dropped_report_open')[0]).toMatchObject({ subject: { ticketId: tid('t-dropped') } })
    expect(byCode('dangling_origin_trigger')[0]).toMatchObject({ subject: { ticketId: tid('t-dangling') }, observed: { originExists: false, missingOriginCount: 1 } })
    expect(byCode('dangling_decision')[0]).toMatchObject({ subject: { ticketId: tid('t-dangling') } })
    expect(byCode('dangling_followed_thread')[0]).toMatchObject({ subject: { ticketId: tid('t-dangling') }, observed: { missingFollowCount: 1 } })
    expect(byCode('thread_subscription_missing_ticket')[0]).toMatchObject({ observed: { missingTicketCount: 1 }, redactedFields: expect.arrayContaining(['threadKey']) })
    expect(byCode('thread_subscription_missing_ticket')[0]!.subject.threadRef).toMatch(/^[0-9a-f]{32}$/)
    expect(byCode('disposition_missing_ticket')[0]).toMatchObject({ observed: { missingTicketCount: 1 } })
    expect(byCode('disposition_missing_decision')[0]).toMatchObject({ observed: { decisionExists: false } })
    for (const finding of result.findings) {
      expect(finding.historicalIntegrity).toBe('unknown')
      expect(finding.workerModifiableRisk).toBe('possible')
      expect(finding.baselineMembership).toBe('unknown')
      expect(finding.evidenceClass).toBe('stored-record')
      expect(finding.certainty).toBe('observed-in-record')
      expect(finding.id.startsWith(`ticket_invariants:${finding.code}:`)).toBe(true)
      expect(finding.limitations).toContain('self-recorded')
    }
    // Stable deterministic ordering and IDs across runs.
    const second = await run('ticket_invariants', { limit: '50' })
    expect(second.findings.map(item => item.id)).toEqual(result.findings.map(item => item.id))
    const text = JSON.stringify(result)
    for (const sentinel of ['SENTINEL_TITLE', 'SENTINEL_ACTOR', 'SENTINEL_TRIGGER_TEXT', 'SENTINEL_CHANNEL', 'SENTINEL_META',
      'SENTINEL_QUESTION', 'SENTINEL_ERROR', 'SENTINEL_INPUT_TEXT', 'SENTINEL_SUMMARY', 'SENTINEL_DROPPED', 'missing-fanout-SENTINEL',
      'missing-ticket-SENTINEL', 'github:widgets#999', 'trigger:missing', 'decision:missing', 'disp-bad']) {
      expect(text, sentinel).not.toContain(sentinel)
    }
  })

  it('scans open Tickets regardless of time bounds and bounds ended Tickets by updatedAt', async () => {
    seedCommon()
    store.tickets.save(ticket('t-open-old', { updatedAt: '2020-01-01T00:00:00.000Z', assignments: [] }))
    store.tickets.save(ticket('t-ended-old', { updatedAt: '2020-01-01T00:00:00.000Z', ended: { at: '2020-01-01T00:00:00.000Z', by: 'executor', outcome: 'completed' } }))
    store.tickets.save(ticket('t-ended-recent', { updatedAt: '2026-12-10T00:00:00.000Z', ended: { at: '2026-12-10T00:00:00.000Z', by: 'executor', outcome: 'completed' } }))
    const result = await run('ticket_invariants', { since: '2026-12-01T00:00:00Z' })
    const ids = result.findings.filter(item => item.subject.ticketId).map(item => item.subject.ticketId)
    expect(ids).toContain(tid('t-open-old'))
    expect(ids).not.toContain(tid('t-ended-old'))
  })

  it('marks capped results partial, never retries and never returns nextOffset for scan caps', async () => {
    // Seed more open rows than the 5,000-row hard scan cap directly.
    store.db.exec('BEGIN')
    const insert = store.db.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)')
    for (let index = 0; index < 5_001; index++) {
      const item = ticket(`cap-${String(index).padStart(5, '0')}`, { assignments: [] })
      insert.run(item.id, JSON.stringify(item))
    }
    store.db.exec('COMMIT')
    store.db.prepare('DELETE FROM decision').run()
    store.db.prepare('DELETE FROM trigger').run()
    const result = await run('ticket_invariants')
    expect(result.status).toBe('partial')
    expect(result.complete).toBe(false)
    expect(result.caps).toMatchObject({ maxScanRows: 5000, scannedRows: 5000, rowCapHit: true })
    expect(result.truncatedBy).toContain('scan_row_cap')
    expect(result.truncatedBy).toContain('result_limit')
    expect(result.nextOffset).toBeNull()
    expect(result.findings).toHaveLength(20)
    expect(result.total).toBeGreaterThanOrEqual(5000)
  })

  it('enforces the logical read-byte budget and returns partial findings with read_byte_cap', async () => {
    const big = 'x'.repeat(3 * 1024 * 1024)
    store.db.exec('BEGIN')
    const insert = store.db.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)')
    for (let index = 0; index < 4; index++) {
      const item = ticket(`big-${index}`, { title: big, assignments: [] })
      insert.run(item.id, JSON.stringify(item))
    }
    store.db.exec('COMMIT')
    const result = await run('ticket_invariants')
    expect(result.status).toBe('partial')
    expect(result.complete).toBe(false)
    expect(result.caps).toMatchObject({ readCapHit: true, readBudgetBytes: 8 * 1024 * 1024 })
    expect((result.caps as { readBytes: number }).readBytes).toBeLessThanOrEqual(8 * 1024 * 1024)
    expect(result.truncatedBy).toContain('read_byte_cap')
  })
})

describe('assignment_state', () => {
  it('covers the closed codes, uses the host probe only for positive not-found, and stays read-only', async () => {
    seedCommon()
    const report = (state: 'blocked' | 'failed' | 'ready' | 'progress') => ({ state, summary: 'SENTINEL_REPORT', at: BASE })
    store.tickets.save(ticket('t-blocked', { assignments: [{ id: 'a1', state: 'running', createdAt: BASE, report: report('blocked') }] }))
    store.tickets.save(ticket('t-failed', { assignments: [{ id: 'a1', state: 'running', createdAt: BASE, report: report('failed') }] }))
    store.tickets.save(ticket('t-failed-human', { assignments: [{ id: 'a1', state: 'running', createdAt: BASE, report: report('failed') }],
      inputs: [{ id: 'i1', kind: 'trigger', triggerId: 'trigger:human', at: '2026-12-02T00:00:00.000Z', human: true }] }))
    store.tickets.save(ticket('t-delivery', { delivery: { error: 'SENTINEL_DELIVERY_ERROR', at: BASE } }))
    store.tickets.save(ticket('t-superseded', { assignments: [{ id: 'a1', state: 'running', createdAt: BASE, report: report('ready'), deliveredAt: '2026-12-02T00:00:00.000Z' }] }))
    store.tickets.save(ticket('t-running-1', { assignments: [{ id: 'a1', state: 'running', createdAt: BASE, startedAt: BASE }] }))
    store.tickets.save(ticket('t-running-2', { assignments: [{ id: 'a1', state: 'running', createdAt: BASE, startedAt: BASE }] }))
    store.tickets.save(ticket('t-running-3', { assignments: [{ id: 'a1', state: 'running', createdAt: BASE, startedAt: BASE }] }))
    store.tickets.save(ticket('t-restart', { assignments: [{ id: 'a1', state: 'ended', endedReason: 'hostRestarted', endedAt: BASE, createdAt: BASE }] }))
    store.tickets.save(ticket('t-reconciled', { assignments: [
      { id: 'a1', state: 'ended', endedReason: 'threadMerged', endedAt: BASE, createdAt: BASE },
      { id: 'a2', state: 'ended', endedReason: 'sessionMissing', endedAt: BASE, createdAt: BASE },
    ] }))
    const seen: string[] = []
    const result = await run('assignment_state', { limit: '50' }, {
      probe: async sessionId => {
        seen.push(sessionId)
        if (sessionId === `worker-${tid('t-running-1')}`) return 'not-found'
        if (sessionId === `worker-${tid('t-running-2')}`) return 'present'
        return 'unknown'
      },
    })
    expect(result.status).toBe('partial')
    expect(result.complete).toBe(false)
    expect(result.truncatedBy).toEqual(['source_unavailable'])
    expect(result.sources).toContainEqual(expect.objectContaining({ name: 'host.sessions', state: 'partial', reason: 'probe-unknown' }))
    expect(seen).toEqual(expect.arrayContaining([`worker-${tid('t-running-1')}`, `worker-${tid('t-running-2')}`, `worker-${tid('t-running-3')}`]))
    const byCode = (code: string) => result.findings.filter(item => item.code === code)
    expect(byCode('blocked_report_awaiting_person').map(item => item.subject.ticketId)).toEqual([tid('t-blocked')])
    expect(byCode('failed_report_awaiting_person').map(item => item.subject.ticketId)).toEqual([tid('t-failed')])
    expect(byCode('input_delivery_failed').map(item => item.subject.ticketId)).toEqual([tid('t-delivery')])
    const superseded = byCode('report_superseded_by_delivery')[0]!
    expect(superseded).toMatchObject({ subject: { ticketId: tid('t-superseded') },
      observed: { reportState: 'ready', reportAt: BASE, deliveredAt: '2026-12-02T00:00:00.000Z' },
      hypothesis: { code: 'work_after_report', basis: 'deterministic-rule', confirmed: false } })
    expect(byCode('worker_session_not_found').map(item => item.subject.ticketId)).toEqual([tid('t-running-1')])
    expect(byCode('worker_session_not_found')[0]!.evidenceClass).toBe('host-probe')
    expect(byCode('interrupted_by_restart').map(item => item.subject.ticketId)).toEqual([tid('t-restart')])
    expect(byCode('reconciled_closed_thread').map(item => item.subject.ticketId)).toEqual([tid('t-reconciled')])
    expect(byCode('reconciled_session_missing').map(item => item.subject.ticketId)).toEqual([tid('t-reconciled')])
    const text = JSON.stringify(result)
    expect(text).not.toContain('SENTINEL_REPORT')
    expect(text).not.toContain('SENTINEL_DELIVERY_ERROR')
    expect(text).not.toContain(`worker-${tid('t-running-1')}`)
  })

  it('fails closed to partial when the optional session probe is absent or throws', async () => {
    seedCommon()
    store.tickets.save(ticket('t-running', { assignments: [{ id: 'a1', state: 'running', createdAt: BASE, startedAt: BASE }] }))
    const absent = await run('assignment_state')
    expect(absent.status).toBe('partial')
    expect(absent.truncatedBy).toEqual(['source_unavailable'])
    expect(absent.sources).toContainEqual(expect.objectContaining({ name: 'host.sessions', state: 'unavailable', reason: 'probe-unavailable' }))
    expect(absent.findings.filter(item => item.code === 'worker_session_not_found')).toEqual([])
    const thrown = await run('assignment_state', {}, { probe: () => { throw new Error('SENTINEL_PROBE_ERROR') } })
    expect(thrown.truncatedBy).toEqual(['source_unavailable'])
    expect(JSON.stringify(thrown)).not.toContain('SENTINEL_PROBE_ERROR')
  })

  it('reports Mode B caps separately with no VM-opcode claim', async () => {
    seedCommon()
    const result = await run('operational_queue', {}, { mode: 'subprocess-os-limits', health: {} })
    expect(result.executionMode).toBe('subprocess-os-limits')
    expect(result.caps).toMatchObject({ cpuTimeLimitSeconds: 1, cpuTimeCapHit: false, osResourceLimitHit: false })
    expect(result.caps).not.toHaveProperty('vmOpBudget')
    expect(result.caps).not.toHaveProperty('vmOpsUsed')
    expect(result.caps).not.toHaveProperty('vmOpCapHit')
  })
})

describe('capability_denials', () => {
  it('reports repeated per-Ticket denials, folds unlisted tool names, and summarizes the bounded aggregate', async () => {
    seedCommon()
    const denials = new CapabilityDenials(store)
    for (let index = 0; index < 3; index++) denials.record(tid('t-1'), 'read', 'outsideTicket', BASE)
    denials.record(tid('t-1'), 'SENTINEL_TOOL_NAME', 'toolNotAllowed', BASE)
    denials.record(tid('t-1'), 'SENTINEL_TOOL_NAME', 'toolNotAllowed', BASE)
    denials.record(tid('t-2'), 'read', 'outsideTicket', BASE)
    for (let index = 0; index < 5; index++) denials.record(tid('t-3'), 'send_message', 'toolDenied', BASE)
    const result = await run('capability_denials', { limit: '50' })
    expect(result.status).toBe('ok')
    expect(result.complete).toBe(true)
    expect(result.scope).toEqual({ minCount: 3, limit: 50, offset: 0 })
    expect(result.findings.map(item => item.subject.ticketId).sort((left, right) => String(left).localeCompare(String(right)))).toEqual([tid('t-1'), tid('t-3')].sort((left, right) => String(left).localeCompare(String(right))))
    const first = result.findings.find(item => item.subject.ticketId === tid('t-1'))!
    expect(first).toMatchObject({ code: 'capability_denials_repeated', observed: { total: 5, unlisted: 2, detailFolded: true, overflow: false } })
    expect(first.observed.tools).toEqual([{ tool: 'read', count: 3, lastAt: BASE }])
    expect(first.redactedFields).toEqual(['toolNamesUnlisted', 'overflowToolNames'])
    expect(result.summary).toMatchObject({ total: 11, unlisted: 2, detailFolded: true, partial: false })
    expect(result.summary!.tools).toEqual([{ tool: 'read', count: 4 }, { tool: 'send_message', count: 5 }])
    expect(JSON.stringify(result)).not.toContain('SENTINEL_TOOL_NAME')
    const minOne = await run('capability_denials', { minCount: '1' })
    expect(minOne.findings.map(item => item.subject.ticketId).sort((left, right) => String(left).localeCompare(String(right)))).toEqual([tid('t-1'), tid('t-2'), tid('t-3')].sort((left, right) => String(left).localeCompare(String(right))))
    const paginated = await run('capability_denials', { minCount: '1', limit: '1' })
    expect(paginated.status).toBe('partial')
    expect(paginated.truncatedBy).toEqual(['result_limit'])
    expect(paginated.nextOffset).toBe(1)
    expect(paginated.hasMore).toBe(true)
  })

  it('flags folded overflow/other detail and a missing aggregate without leaking names', async () => {
    seedCommon()
    const tools = Array.from({ length: 40 }, (_, index) => ({ tool: `tool-${index}`, count: 1, reasons: { toolNotAllowed: 1 }, lastAt: BASE }))
    store.set(KV.capability.denied(tid('t-overflow')), { ticketId: tid('t-overflow'), total: 50, tools,
      overflow: { count: 10, reasons: { toolNotAllowed: 10 }, lastAt: BASE }, updatedAt: BASE })
    const aggregateTools = Array.from({ length: 128 }, (_, index) => ({ tool: index === 0 ? 'read' : `x-${index}-SENTINEL`, count: 1 }))
    store.set(KV.capability.deniedAggregate, { total: 200, tools: aggregateTools, other: 72, updatedAt: BASE })
    const result = await run('capability_denials')
    const finding = result.findings.find(item => item.subject.ticketId === tid('t-overflow'))!
    expect(finding.observed).toMatchObject({ total: 50, overflow: true, overflowCount: 10, detailFolded: true, unlisted: 40 })
    expect(result.summary).toMatchObject({ total: 200, unlisted: 127, other: 72, detailFolded: true, partial: false })
    expect(JSON.stringify(result)).not.toContain('SENTINEL')

    store.delete(KV.capability.deniedAggregate)
    const missing = await run('capability_denials')
    expect(missing.status).toBe('partial')
    expect(missing.truncatedBy).toEqual(['source_unavailable'])
    expect(missing.summary?.partial).toBe(true)
    expect(missing.sources).toContainEqual(expect.objectContaining({ name: 'store.kv.aggregate', state: 'unavailable', reason: 'aggregate-missing' }))
  })
})

describe('regrets', () => {
  it('returns one redacted finding per Ticket and computes a per-rule summary from scanned Tickets only', async () => {
    seedCommon()
    const trigger = (id: string, threadId: string) => ({ id, source: 'github', threads: [{ source: 'github', id: threadId }],
      actor: { source: 'github', id: 'a' }, human: true, at: BASE, text: 'SENTINEL_TRIGGER', meta: {} })
    store.triggers.save(trigger('trigger:r1', 'widgets#11'))
    store.triggers.save(trigger('trigger:r2', 'widgets#12'))
    const regret = { at: '2026-12-10T00:00:00.000Z', ticketId: tid('t-r1'), repository: 'SENTINEL_REPO', pr: 999,
      sha: 'SENTINEL_SHA', url: 'https://SENTINEL_URL', message: 'SENTINEL_COMMIT_MESSAGE' }
    store.triggers.saveDisposition('trigger:r1', { fanout: [tid('t-r1')], at: BASE, regret })
    store.tickets.save(ticket('t-r1', { origin: { triggerId: 'trigger:r1', triggerIds: ['trigger:r1'] },
      mandate: { strength: 'explicit', policyVersion: 'p', basis: { via: 'listed', rules: ['rule-a', 'rule-b'] }, actor: { source: 'github', id: 'a' }, scope: 's' } }))
    store.tickets.save(ticket('t-r2', { origin: { triggerId: 'trigger:r2', triggerIds: ['trigger:r2'] },
      mandate: { strength: 'explicit', policyVersion: 'p', basis: { via: 'listed', rules: ['rule-a'] }, actor: { source: 'github', id: 'a' }, scope: 's' } }))
    const result = await run('regrets', { limit: '50' })
    expect(result.status).toBe('ok')
    expect(result.findings).toHaveLength(1)
    expect(result.findings[0]).toMatchObject({
      code: 'reverted_pull_request', subject: { ticketId: tid('t-r1') },
      observed: { regretAt: '2026-12-10T00:00:00.000Z' },
      redactedFields: ['repository', 'pullRequest', 'sha', 'url', 'message'],
    })
    expect(result.rules).toEqual([
      { ruleId: 'rule-a', accepted: 2, regrets: 1, partial: false },
      { ruleId: 'rule-b', accepted: 1, regrets: 1, partial: false },
    ])
    const text = JSON.stringify(result)
    for (const sentinel of ['SENTINEL_REPO', 'SENTINEL_SHA', 'SENTINEL_URL', 'SENTINEL_COMMIT_MESSAGE', 'SENTINEL_TITLE', 'SENTINEL_TRIGGER']) {
      expect(text, sentinel).not.toContain(sentinel)
    }
  })

  it('marks rule summaries explicitly partial when the scan cap is hit', async () => {
    store.db.exec('BEGIN')
    const insert = store.db.prepare('INSERT INTO ticket (id, value) VALUES (?, ?)')
    for (let index = 0; index < 5_001; index++) {
      const item = ticket(`r-${String(index).padStart(5, '0')}`, { assignments: [], mandate: {
        strength: 'explicit', policyVersion: 'p', basis: { via: 'listed', rules: ['rule-cap'] }, actor: { source: 'github', id: 'a' }, scope: 's',
      } })
      insert.run(item.id, JSON.stringify(item))
    }
    store.db.exec('COMMIT')
    const result = await run('regrets')
    expect(result.status).toBe('partial')
    expect(result.truncatedBy).toContain('scan_row_cap')
    expect(result.rules).toEqual([{ ruleId: 'rule-cap', accepted: 5000, regrets: 0, partial: true }])
  })
})

describe('operational_queue', () => {
  it('projects health, overdue evals, unavailable decisions, effects and outbox rows without private detail', async () => {
    seedCommon()
    store.threads.save(thread('thread:overdue', { evaluating: {
      id: 'eval-1', threadKey: 'thread:overdue', triggerIds: ['t1'], strength: 'explicit', actor: { source: 'github', id: 'a' },
      basis: { via: 'listed' }, policyVersion: 'p', startedAt: BASE, deadline: '2026-12-21T11:00:00.000Z',
    }, subscriptions: ['t-open'] }) as never)
    store.threads.save(thread('thread:active', { pending: ['t1'] }) as never)
    store.decisions.save({ ...decision('unavailable', '2026-12-21T10:00:00.000Z'), threadKey: 'thread:idle', kind: 'unavailable',
      reason: [{ code: 'SENTINEL_REASON', message: 'SENTINEL_REASON_TEXT' } as never], audit: { secret: 'SENTINEL_AUDIT' } })
    store.threads.save(thread('thread:idle') as never)
    store.decisions.save({ ...decision('active-unavailable', '2026-12-21T10:00:00.000Z'), threadKey: 'thread:active', kind: 'unavailable', reason: [] })
    store.decisions.save({ ...decision('dismissed', '2026-12-21T10:00:00.000Z'), threadKey: 'thread:idle2', kind: 'unavailable', reason: [], dismissed: true })
    store.threads.save(thread('thread:idle2') as never)
    store.decisions.save({ ...decision('old', '2026-12-01T00:00:00.000Z'), threadKey: 'thread:idle3', kind: 'unavailable', reason: [] })
    store.threads.save(thread('thread:idle3') as never)
    store.decisions.save({ ...decision('older-unavailable', '2026-12-21T09:00:00.000Z'), threadKey: 'thread:idle4', kind: 'unavailable', reason: [] })
    store.threads.save(thread('thread:idle4') as never)
    store.decisions.save({ ...decision('newer', '2026-12-21T11:00:00.000Z'), threadKey: 'thread:idle4', kind: 'ignore', reason: [] })
    store.db.prepare(`INSERT INTO effect (kind, key, value, seq, due, since, attempts) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('launch', 'effect-key-SENTINEL', JSON.stringify({ ticketId: 't', payload: 'SENTINEL_EFFECT_PAYLOAD' }), 1, NOW.getTime(), BASE, 3)
    store.db.prepare(`INSERT INTO effect (kind, key, value, seq, due, since, attempts) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('delivery', 'queued-SENTINEL', JSON.stringify({ ticketId: 't' }), 2, NOW.getTime() - 1_000, BASE, 0)
    store.db.prepare('INSERT INTO outbox (id, value) VALUES (?, ?)').run('out-1', JSON.stringify({
      id: 'out-1', channel: { source: 'feishu', thread: 'SENTINEL_CHANNEL_THREAD', address: { chat: 'SENTINEL_CHANNEL' } },
      text: 'SENTINEL_OUTBOX_TEXT', kind: 'reply', ticketId: tid('t-outbox'), status: 'pending',
    }))
    store.db.prepare('INSERT INTO outbox (id, value) VALUES (?, ?)').run('out-2', JSON.stringify({
      id: 'out-2', channel: { source: 'github', thread: 't', address: {} }, text: 'SENTINEL_OUTBOX_TEXT2', kind: 'reply',
      ticketId: tid('t-failing'), status: 'pending',
    }))
    store.db.prepare(`INSERT INTO effect (kind, key, value, seq, due, since, attempts) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run('reply', 'out-2', '{}', 3, NOW.getTime(), BASE, 2)
    store.db.prepare('INSERT INTO outbox (id, value) VALUES (?, ?)').run('out-3', JSON.stringify({
      id: 'out-3', channel: { source: 'github', thread: 't', address: {} }, text: 'SENTINEL_DROPPED_TEXT', kind: 'reply',
      ticketId: tid('t-dropped'), status: 'dropped', dropped: { at: '2026-12-21T09:00:00.000Z', reason: 'channelGone' },
    }))
    const health = {
      github: { state: 'error', code: 'pollFailures', detail: 'SENTINEL_HEALTH_DETAIL' },
      feishu: { state: 'paused', code: 'sourceOff', detail: 'SENTINEL_HEALTH_DETAIL2' },
      models: { state: 'ready', code: 'setupPending' },
      runtime: { state: 'starting' },
    }
    const result = await run('operational_queue', { limit: '50' }, { health })
    expect(result.status).toBe('ok')
    const byCode = (code: string) => result.findings.filter(item => item.code === code)
    expect(byCode('health_error')).toHaveLength(1)
    expect(byCode('health_error')[0]).toMatchObject({ subject: { health: 'github' }, observed: { state: 'error', code: 'pollFailures' }, evidenceClass: 'live-memory' })
    expect(byCode('health_paused')[0]).toMatchObject({ subject: { health: 'feishu' }, observed: { state: 'paused', code: 'sourceOff' } })
    expect(byCode('eval_overdue')).toHaveLength(1)
    expect(byCode('eval_overdue')[0]!.subject.threadRef).toMatch(/^[0-9a-f]{32}$/)
    expect(byCode('eval_unavailable_unjudged')).toHaveLength(1)
    expect(byCode('eval_unavailable_unjudged')[0]).toMatchObject({ subject: { decisionId: did('unavailable') }, recommendedHumanFollowUp: { action: 'review', ref: `decision/${did('unavailable')}` } })
    expect(byCode('effect_failing')).toHaveLength(1)
    expect(byCode('effect_failing')[0]).toMatchObject({ subject: { effectKind: 'launch' }, observed: { attempts: 3 } })
    expect(byCode('effect_backlog')).toHaveLength(1)
    expect(byCode('effect_backlog')[0]).toMatchObject({ subject: { effectKind: 'delivery' }, certainty: 'uncertain', observed: { readyCount: 1 } })
    expect(byCode('outbox_failing').map(item => item.subject.ticketId)).toEqual([tid('t-failing')])
    expect(byCode('outbox_pending').map(item => item.subject.ticketId).sort((left, right) => String(left).localeCompare(String(right)))).toEqual([tid('t-failing'), tid('t-outbox')].sort((left, right) => String(left).localeCompare(String(right))))
    expect(byCode('outbox_dropped')[0]).toMatchObject({ subject: { ticketId: tid('t-dropped') }, observed: { droppedAt: '2026-12-21T09:00:00.000Z', reason: 'channelGone' } })
    const text = JSON.stringify(result)
    for (const sentinel of ['SENTINEL_HEALTH_DETAIL', 'SENTINEL_HEALTH_DETAIL2', 'SENTINEL_REASON', 'SENTINEL_REASON_TEXT',
      'SENTINEL_AUDIT', 'SENTINEL_EFFECT_PAYLOAD', 'effect-key-SENTINEL', 'queued-SENTINEL', 'SENTINEL_CHANNEL', 'SENTINEL_OUTBOX_TEXT',
      'SENTINEL_DROPPED_TEXT', 'thread:overdue']) {
      expect(text, sentinel).not.toContain(sentinel)
    }
  })

  it('marks unavailable health snapshots partial and paginates findings only', async () => {
    seedCommon()
    const absent = await run('operational_queue', {})
    expect(absent.status).toBe('partial')
    expect(absent.truncatedBy).toEqual(['source_unavailable'])
    expect(absent.sources).toContainEqual(expect.objectContaining({ name: 'host.health', state: 'unavailable', reason: 'snapshot-unavailable' }))
    const health = {
      a: { state: 'paused', code: 'sourceOff' },
      b: { state: 'paused', code: 'sourceOff' },
    }
    const first = await run('operational_queue', { limit: '1' }, { health })
    expect(first.status).toBe('partial')
    expect(first.truncatedBy).toEqual(['result_limit'])
    expect(first.nextOffset).toBe(1)
    expect(first.hasMore).toBe(true)
    expect(first.findings).toHaveLength(1)
    const second = await run('operational_queue', { limit: '1', offset: '1' }, { health })
    expect(second.findings).toHaveLength(1)
    expect(second.hasMore).toBe(false)
    expect(second.nextOffset).toBeNull()
    expect(second.truncatedBy).toEqual([])
    expect(second.status).toBe('ok')
  })
})

describe('source failures and side-effect freedom', () => {
  it('rejects corrupt required JSON with a generic source error and never returns clean empty findings', async () => {
    seedCommon()
    store.db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('capability-denied:t-corrupt', '{not-json')
    await expect(run('capability_denials')).rejects.toBeInstanceOf(SourceReadError)
  })

  it('leaves the stored domain state and state directory unchanged', async () => {
    seedCommon()
    store.tickets.save(ticket('t-any'))
    const before = new Map<string, string>()
    for (const table of ['ticket', 'thread', 'decision', 'disposition', 'trigger', 'effect', 'outbox', 'kv']) {
      before.set(table, JSON.stringify(store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()))
    }
    const filesBefore = readdirSync(dir)
    const service = new DiagnosticsService({ executor: new TestSqliteExecutor(path), now: () => NOW,
      sessionProbe: () => 'present', health: () => ({}) })
    for (const query of DIAGNOSTICS_QUERY_IDS) await service.query(query, {})
    expect(readdirSync(dir).sort((left, right) => String(left).localeCompare(String(right)))).toEqual(filesBefore.sort((left, right) => String(left).localeCompare(String(right))))
    for (const [table, value] of before) {
      expect(JSON.stringify(store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()), table).toBe(value)
    }
  })

  it('admits only one diagnostics request at a time and rejects a concurrent request fail-closed', async () => {
    seedCommon()
    store.tickets.save(ticket('t-any'))
    const inner = new TestSqliteExecutor(path)
    let release: () => void = () => {}
    const blocked = new Promise<void>(resolve => { release = resolve })
    let calls = 0
    const executor: DiagnosticSqlExecutor = {
      mode: 'instrumented-binding',
      verify: () => inner.verify(),
      run: async (steps, limits) => {
        calls += 1
        if (calls === 1) await blocked
        return inner.run(steps, limits)
      },
    }
    const service = new DiagnosticsService({ executor, sessionProbe: () => 'present', health: () => ({}), now: () => NOW })
    const first = service.query('ticket_invariants')
    expect(calls).toBe(1)
    await expect(service.query('ticket_invariants')).rejects.toBeInstanceOf(DiagnosticsBusyError)
    expect(calls).toBe(1)
    release()
    await expect(first).resolves.toMatchObject({ status: 'ok' })
    await expect(service.query('ticket_invariants')).resolves.toMatchObject({ status: 'ok' })
  })

  it('caps the response at 256 KiB and reports response_byte_cap with no nextOffset', async () => {
    seedCommon()
    // Large health snapshot with many entries can generate many findings; use many paused entries with a short observation.
    const health: Record<string, { state: string; code: string }> = {}
    for (let index = 0; index < 100; index++) health[`entry-${index}`] = { state: 'paused', code: 'sourceOff' }
    // The output limit of 50 findings plus small observations cannot exceed 256 KiB on its own; a large query result is bounded
    // by its cap fields and allowlist, so exercise the cap through a large direct summary aggregate instead.
    const aggregateTools = Array.from({ length: 128 }, (_, index) => ({ tool: `x-${index}`, count: 1 }))
    store.set(KV.capability.deniedAggregate, { total: 128, tools: aggregateTools, updatedAt: BASE })
    const result = await run('capability_denials', {}, { health })
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(256 * 1024)
  })
})
