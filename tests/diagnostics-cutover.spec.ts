import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { SCHEMA_VERSION, Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import type { Ticket } from '../src/core/index.ts'
import {
  CutoverError, buildBaselineInventory, classifyRecord, deploymentDescriptorDigest, establishCutover,
  evaluateCutover, projectTrustBoundary, type CutoverInvalidationEvent, type CutoverRecord, type DeploymentDescriptor,
} from '../src/app/diagnostics/cutover.ts'
import { tempRoot } from './fixtures/tmp.ts'

let dir: string
let dbPath: string
let store: Store

const ticket = (id: string): Ticket => ({
  id, title: 'Title', decisionId: '', channels: [],
  mandate: { strength: 'explicit', policyVersion: 'p', basis: { via: 'listed' }, actor: { source: 'x', id: 'a' }, scope: 's' },
  assignments: [], inputs: [], undelivered: [], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  origin: { triggerId: 't', triggerIds: [] },
})

beforeEach(() => {
  dir = tempRoot('diagnostics-cutover-')
  dbPath = join(dir, 'orchestrator.sqlite')
  store = new Store(dbPath)
  store.tickets.save(ticket('t-1'))
  store.tickets.save(ticket('t-2'))
  store.set('capability-denied:t-1' as never, { ticketId: 't-1' } as never)
  store.set('capability-denied:t-2' as never, { ticketId: 't-2' } as never)
  store.set('custom-key' as never, 'value' as never)
})
afterEach(() => {
  try { store.close() } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true })
})

function descriptor(overrides: Partial<DeploymentDescriptor> = {}): DeploymentDescriptor {
  return {
    instanceId: 'instance-1', hostIdentity: 'host-1', stateDir: dir, dshProfile: 'profile', dshVersion: '0.3.0-rc.4',
    prototypeCommit: '1e80ee7', artifactDigest: 'a'.repeat(64), schemaVersion: 13,
    workerSandbox: { backend: 'rootless-docker', imageDigest: 'b'.repeat(64), uid: '1003', mountsDigest: 'm', networkDigest: 'n', capabilityDigest: 'c' },
    toolCatalogDigest: 'tool-digest', authConfigDigest: 'auth-digest', capturedAt: '2026-12-20T00:00:00.000Z', ...overrides,
  }
}

function baselineAt(capturedAt = '2026-12-20T01:00:00.000Z') {
  return buildBaselineInventory(dbPath, { instanceId: 'instance-1', stateDir: dir, capturedAt })
}

function m1Evidence() {
  return {
    verdict: 'PASS' as const, actualWorkerContext: true, evidenceRef: 'evidence/m1-1', evidenceDigest: 'd'.repeat(64),
    suiteDigest: 'suite-1', startedAt: '2026-12-20T02:00:00.000Z', endedAt: '2026-12-20T02:10:00.000Z',
  }
}

function cutoverAt(cutover = '2026-12-20T03:00:00.000Z', desc = descriptor()): CutoverRecord {
  return establishCutover({
    descriptor: desc, baseline: baselineAt(), m1: m1Evidence(), cutoverAt: cutover,
    verifiedInterval: { from: '2026-12-20T02:30:00.000Z', to: '2026-12-20T04:00:00.000Z' },
    evidenceRef: 'evidence/cutover-1', evidenceDigest: 'e'.repeat(64),
  })
}

describe('baseline capture and cutover establishment', () => {
  it('captures per-table and per-KV-prefix inventories with digests, read-only', () => {
    const inventory = baselineAt()
    expect(inventory).toMatchObject({ instanceId: 'instance-1', stateDir: dir, schemaVersion: 13, capturedAt: '2026-12-20T01:00:00.000Z' })
    expect(inventory.tables.find(table => table.name === 'ticket')).toMatchObject({ rows: 2 })
    expect(inventory.tables.find(table => table.name === 'ticket')!.digest).toMatch(/^[0-9a-f]{64}$/)
    expect(inventory.kvPrefixes.find(prefix => prefix.prefix === 'capability-denied:')).toMatchObject({ keys: 2 })
    expect(inventory.kvPrefixes.find(prefix => prefix.prefix === 'custom-key')).toMatchObject({ keys: 1 })
    expect(inventory.digest).toMatch(/^[0-9a-f]{64}$/)
    // A second capture of the same unchanged database is deterministic.
    expect(baselineAt().digest).toBe(inventory.digest)
    expect(deploymentDescriptorDigest(descriptor())).toBe(deploymentDescriptorDigest({ ...descriptor(), capturedAt: '2027-01-01T00:00:00.000Z' }))
    expect(() => buildBaselineInventory(dbPath, { instanceId: 'instance-1', stateDir: dir, expectedSchemaVersion: 12 })).toThrow(CutoverError)
    expect(() => buildBaselineInventory(join(dir, 'missing.sqlite'), { instanceId: 'i', stateDir: dir })).toThrow(CutoverError)
  })

  it('bounds baseline capture by global bytes, single value size and time', () => {
    const limitCode = (run: () => unknown): string | undefined => {
      try { run(); return undefined } catch (error) { expect(error).toBeInstanceOf(CutoverError); return (error as CutoverError).code }
    }
    expect(limitCode(() => buildBaselineInventory(dbPath, { instanceId: 'instance-1', stateDir: dir, maxBytes: 4 }))).toBe('baseline-limit')
    expect(limitCode(() => buildBaselineInventory(dbPath, { instanceId: 'instance-1', stateDir: dir, maxValueBytes: 8 }))).toBe('baseline-limit')
    const now = vi.spyOn(Date, 'now')
    try {
      now.mockReturnValueOnce(0).mockReturnValue(100_000)
      expect(limitCode(() => buildBaselineInventory(dbPath, { instanceId: 'instance-1', stateDir: dir, betweenRowTimeoutMs: 1 }))).toBe('baseline-limit')
    } finally { now.mockRestore() }
    expect(limitCode(() => buildBaselineInventory(dbPath, { instanceId: 'instance-1', stateDir: dir, maxBytes: 0 }))).toBe('invalid-input')
  })

  it('counts UTF-8 bytes rather than code points for value, global and composite-row limits', () => {
    const limitCode = (run: () => unknown): string | undefined => {
      try { run(); return undefined } catch (error) { expect(error).toBeInstanceOf(CutoverError); return (error as CutoverError).code }
    }
    const scratch = join(dir, 'multibyte')
    mkdirSync(scratch)
    const dbFile = join(scratch, 'orchestrator.sqlite')
    const writer = new DatabaseSync(dbFile)
    try {
      writer.exec(`
        CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE trigger (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE disposition (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE thread (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE decision (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE outbox (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE effect (kind TEXT, key TEXT, value TEXT);
        CREATE TABLE trigger_thread (thread TEXT, id TEXT, at TEXT, human INTEGER);
      `)
      writer.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('schema', String(SCHEMA_VERSION))
      writer.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('custom-multibyte', JSON.stringify('é'.repeat(10)))
      writer.prepare('INSERT INTO trigger_thread (thread, id, at, human) VALUES (?, ?, ?, ?)')
        .run('th:é', 'id:é', '2026', 1)
    } finally { writer.close() }
    try {
      const reader = new DatabaseSync(dbFile, { readOnly: true })
      try {
        const probe = reader.prepare("SELECT length(value) AS chars, octet_length(value) AS bytes FROM kv WHERE key = 'custom-multibyte'").get() as { chars: number; bytes: number }
        expect(probe.chars).toBe(12)
        expect(probe.bytes).toBe(22)
        const totals = reader.prepare('SELECT SUM(length(key) + length(value) + 2) AS chars, SUM(octet_length(key) + octet_length(value) + 2) AS bytes FROM kv').get() as { chars: number; bytes: number }
        expect(totals.bytes).toBeGreaterThan(totals.chars + 1)
        expect(limitCode(() => buildBaselineInventory(dbFile, {
          instanceId: 'instance-1', stateDir: scratch, maxValueBytes: 13, betweenRowTimeoutMs: 5_000,
        }))).toBe('baseline-limit')
        expect(limitCode(() => buildBaselineInventory(dbFile, {
          instanceId: 'instance-1', stateDir: scratch, maxBytes: totals.chars + 1, betweenRowTimeoutMs: 5_000,
        }))).toBe('baseline-limit')
      } finally { reader.close() }
      // Composite trigger_thread length is measured from component bytes + 3 separators:
      // 5+5+4+1+3 = 18 bytes, while code-point counting would report 16.
      const cleanup = new DatabaseSync(dbFile)
      try { cleanup.prepare("DELETE FROM kv WHERE key = 'custom-multibyte'").run() } finally { cleanup.close() }
      expect(limitCode(() => buildBaselineInventory(dbFile, {
        instanceId: 'instance-1', stateDir: scratch, maxValueBytes: 17, betweenRowTimeoutMs: 5_000,
      }))).toBe('baseline-limit')
    } finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('bounds an oversized single cell before materializing it into JS', () => {
    const scratch = join(dir, 'oversized-value')
    const dbFile = join(scratch, 'orchestrator.sqlite')
    const store = new Store(dbFile)
    try {
      store.set('custom-oversized' as never, 'x'.repeat(16 * 1024 * 1024) as never)
    } finally { store.close() }
    try {
      try {
        buildBaselineInventory(dbFile, { instanceId: 'instance-1', stateDir: scratch, maxValueBytes: 1024 })
        throw new Error('expected oversized baseline value to fail closed')
      } catch (error) {
        expect(error).toBeInstanceOf(CutoverError)
        expect((error as CutoverError).code).toBe('baseline-limit')
      }
    } finally { rmSync(scratch, { recursive: true, force: true }) }
  })

  it('documents cooperative between-row timeout with a long single statement', () => {
    const scratch = join(dir, 'cooperative-timeout')
    mkdirSync(scratch)
    const dbFile = join(scratch, 'orchestrator.sqlite')
    const db = new DatabaseSync(dbFile)
    try {
      db.exec(`
        CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO kv VALUES ('schema', '${SCHEMA_VERSION}');
        CREATE TABLE trigger (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE disposition (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE thread (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE decision (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE outbox (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE effect (kind TEXT, key TEXT, value TEXT);
        CREATE TABLE trigger_thread (thread TEXT, id TEXT, at TEXT, human INTEGER);
        CREATE VIEW ticket AS
          SELECT 'slow-ticket' AS id,
                 CAST((WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000)
                       SELECT count(*) FROM c) AS TEXT) AS value;
      `)
    } finally { db.close() }
    try {
      const started = Date.now()
      let failure: unknown
      try {
        buildBaselineInventory(dbFile, { instanceId: 'instance-1', stateDir: scratch, betweenRowTimeoutMs: 1 })
      } catch (error) { failure = error }
      const elapsed = Date.now() - started
      expect(failure).toBeInstanceOf(CutoverError)
      expect((failure as CutoverError).code).toBe('baseline-limit')
      // A hard 1 ms statement timeout would abort the recursive CTE almost immediately;
      // the cooperative check runs only after sqlite3_step returns the slow row.
      expect(elapsed).toBeGreaterThanOrEqual(50)
    } finally { rmSync(scratch, { recursive: true, force: true }) }
  })

  it('bounds oversized trigger_thread.thread and trigger_thread.id without constructing the composite identifier', () => {
    const scratch = join(dir, 'trigger-thread-oversized')
    mkdirSync(scratch)
    const dbFile = join(scratch, 'orchestrator.sqlite')
    const db = new DatabaseSync(dbFile)
    try {
      db.exec(`
        CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO kv VALUES ('schema', '${SCHEMA_VERSION}');
        CREATE TABLE trigger (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE disposition (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE thread (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE ticket (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE decision (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE outbox (id TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE effect (kind TEXT, key TEXT, value TEXT);
        CREATE TABLE trigger_thread (thread TEXT, id TEXT, at TEXT, human INTEGER);
      `)
      const insert = db.prepare('INSERT INTO trigger_thread (thread, id, at, human) VALUES (?, ?, ?, ?)')
      const oversized = 'x'.repeat(2 * 1024 * 1024)
      const expectLimit = (): void => {
        try {
          buildBaselineInventory(dbFile, { instanceId: 'instance-1', stateDir: scratch, maxValueBytes: 1024 })
          throw new Error('expected oversized trigger_thread component to fail closed')
        } catch (error) {
          expect(error).toBeInstanceOf(CutoverError)
          expect((error as CutoverError).code).toBe('baseline-limit')
        }
      }
      insert.run(oversized, 'row-id', '2026', 1)
      expectLimit()
      db.prepare('DELETE FROM trigger_thread').run()
      insert.run('thread-key', oversized, '2026', 1)
      expectLimit()
      db.prepare('DELETE FROM trigger_thread').run()
      insert.run('thread-key', 'row-id', '2026', 1)
      const inventory = buildBaselineInventory(dbFile, { instanceId: 'instance-1', stateDir: scratch, maxValueBytes: 1024 })
      expect(inventory.tables.find(table => table.name === 'trigger_thread')?.rows).toBe(1)
    } finally {
      db.close()
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('establishes C only after passing M1 evidence in the actual Worker context over a matching pre-C baseline and interval', () => {
    const record = cutoverAt()
    expect(record).toMatchObject({ instanceId: 'instance-1', cutoverAt: '2026-12-20T03:00:00.000Z',
      m1EvidenceRef: 'evidence/m1-1', evidenceRef: 'evidence/cutover-1' })
    expect(record.descriptorDigest).toBe(deploymentDescriptorDigest(descriptor()))
    expect(evaluateCutover(record, descriptor())).toEqual({ valid: true, reasons: [] })
    const bad: [string, Parameters<typeof establishCutover>[0], string][] = [
      ['m1 unmet', { descriptor: descriptor(), baseline: baselineAt(), m1: { ...m1Evidence(), verdict: 'UNMET' },
        cutoverAt: '2026-12-20T03:00:00.000Z', verifiedInterval: { from: '2026-12-20T02:30:00.000Z', to: '2026-12-20T04:00:00.000Z' },
        evidenceRef: 'evidence/cutover-1', evidenceDigest: 'e'.repeat(64) }, 'm1-unverified'],
      ['host context', { descriptor: descriptor(), baseline: baselineAt(), m1: { ...m1Evidence(), actualWorkerContext: false },
        cutoverAt: '2026-12-20T03:00:00.000Z', verifiedInterval: { from: '2026-12-20T02:30:00.000Z', to: '2026-12-20T04:00:00.000Z' },
        evidenceRef: 'evidence/cutover-1', evidenceDigest: 'e'.repeat(64) }, 'm1-unverified'],
      ['baseline after C', { descriptor: descriptor(), baseline: baselineAt('2026-12-20T03:30:00.000Z'), m1: m1Evidence(),
        cutoverAt: '2026-12-20T03:00:00.000Z', verifiedInterval: { from: '2026-12-20T02:30:00.000Z', to: '2026-12-20T04:00:00.000Z' },
        evidenceRef: 'evidence/cutover-1', evidenceDigest: 'e'.repeat(64) }, 'baseline-not-before-cutover'],
      ['instance mismatch', { descriptor: descriptor({ instanceId: 'instance-2' }), baseline: baselineAt(), m1: m1Evidence(),
        cutoverAt: '2026-12-20T03:00:00.000Z', verifiedInterval: { from: '2026-12-20T02:30:00.000Z', to: '2026-12-20T04:00:00.000Z' },
        evidenceRef: 'evidence/cutover-1', evidenceDigest: 'e'.repeat(64) }, 'baseline-mismatch'],
      ['tampered baseline digest', { descriptor: descriptor(), baseline: { ...baselineAt(), digest: 'f'.repeat(64) }, m1: m1Evidence(),
        cutoverAt: '2026-12-20T03:00:00.000Z', verifiedInterval: { from: '2026-12-20T02:30:00.000Z', to: '2026-12-20T04:00:00.000Z' },
        evidenceRef: 'evidence/cutover-1', evidenceDigest: 'e'.repeat(64) }, 'baseline-mismatch'],
      ['bad evidence digest', { descriptor: descriptor(), baseline: baselineAt(), m1: m1Evidence(),
        cutoverAt: '2026-12-20T03:00:00.000Z', verifiedInterval: { from: '2026-12-20T02:30:00.000Z', to: '2026-12-20T04:00:00.000Z' },
        evidenceRef: 'evidence/cutover-1', evidenceDigest: 'not-a-digest' }, 'evidence-invalid'],
      ['interval does not cover C', { descriptor: descriptor(), baseline: baselineAt(), m1: m1Evidence(),
        cutoverAt: '2026-12-20T05:00:00.000Z', verifiedInterval: { from: '2026-12-20T02:30:00.000Z', to: '2026-12-20T04:00:00.000Z' },
        evidenceRef: 'evidence/cutover-1', evidenceDigest: 'e'.repeat(64) }, 'interval-invalid'],
    ]
    for (const [name, input, code] of bad) {
      try { establishCutover(input); throw new Error(`expected ${name} to fail`) }
      catch (error) { expect(error, name).toBeInstanceOf(CutoverError); expect((error as CutoverError).code, name).toBe(code) }
    }
  })
})

describe('conservative classification and invalidation', () => {
  it('keeps ordinary records unknown/possible by default and never emits post-cutover or mitigated-by-m1', () => {
    const current = descriptor()
    expect(classifyRecord({ currentDescriptor: current })).toEqual({
      baselineMembership: 'unknown', historicalIntegrity: 'unknown', workerModifiableRisk: 'possible', cutoverValid: false,
    })
    expect(projectTrustBoundary(undefined, current)).toEqual({ status: 'unknown' })
    const record = cutoverAt('2026-12-20T03:30:00.000Z')
    expect(projectTrustBoundary(record, current)).toEqual({
      status: 'verified-boundary', cutoverAt: '2026-12-20T03:30:00.000Z', baselineRef: record.baselineDigest, evidenceRef: 'evidence/cutover-1',
    })
    // A later ordinary record is never promoted by baseline non-membership or M1 passing.
    const later: ReturnType<typeof classifyRecord> = classifyRecord({
      currentDescriptor: current, cutover: record, baselineMembership: 'not-present-at-baseline',
      recordCreatedAt: '2026-12-22T00:00:00.000Z', recordUpdatedAt: '2026-12-22T00:00:00.000Z',
    })
    expect(later).toEqual({ baselineMembership: 'not-present-at-baseline', historicalIntegrity: 'unknown',
      workerModifiableRisk: 'possible', cutoverValid: true })
    expect(JSON.stringify(later)).not.toMatch(/post-cutover|mitigated-by-m1/)
    // A record present at baseline or known to exist before C may be labelled pre-cutover, still possible risk.
    const pre = classifyRecord({ currentDescriptor: current, cutover: record, baselineMembership: 'present-at-baseline',
      recordCreatedAt: '2026-12-20T00:00:00.000Z', recordUpdatedAt: '2026-12-23T00:00:00.000Z' })
    expect(pre).toEqual({ baselineMembership: 'present-at-baseline', historicalIntegrity: 'pre-cutover',
      workerModifiableRisk: 'possible', cutoverValid: true })
    const createdBefore = classifyRecord({ currentDescriptor: current, cutover: record, recordCreatedAt: '2026-12-19T00:00:00.000Z' })
    expect(createdBefore.historicalIntegrity).toBe('pre-cutover')
    expect(createdBefore.workerModifiableRisk).toBe('possible')
    expect(JSON.stringify(createdBefore)).not.toMatch(/post-cutover|mitigated-by-m1/)
  })

  it('invalidates cutover on any descriptor change, M1 failure, restart gap, restore/migration or reconfiguration without carryover', () => {
    const record = cutoverAt()
    const descriptorCases: [string, Partial<DeploymentDescriptor>][] = [
      ['instance', { instanceId: 'instance-2' }],
      ['stateDir', { stateDir: '/other/state' }],
      ['profile', { dshProfile: 'other' }],
      ['dshVersion', { dshVersion: '0.3.1' }],
      ['artifact', { artifactDigest: 'f'.repeat(64) }],
      ['schema', { schemaVersion: 14 }],
      ['sandbox image', { workerSandbox: { ...descriptor().workerSandbox, imageDigest: 'f'.repeat(64) } }],
      ['sandbox uid', { workerSandbox: { ...descriptor().workerSandbox, uid: '1004' } }],
      ['sandbox network', { workerSandbox: { ...descriptor().workerSandbox, networkDigest: 'other' } }],
      ['sandbox capabilities', { workerSandbox: { ...descriptor().workerSandbox, capabilityDigest: 'other' } }],
      ['tool catalog', { toolCatalogDigest: 'other' }],
      ['auth configuration', { authConfigDigest: 'other' }],
    ]
    for (const [name, change] of descriptorCases) {
      const evaluation = evaluateCutover(record, descriptor(change))
      expect(evaluation.valid, name).toBe(false)
      expect(evaluation.reasons.length, name).toBeGreaterThan(0)
      expect(classifyRecord({ currentDescriptor: descriptor(change), cutover: record, baselineMembership: 'present-at-baseline' }).historicalIntegrity, name).toBe('unknown')
      expect(projectTrustBoundary(record, descriptor(change))).toEqual({ status: 'unknown' })
    }
    const events: CutoverInvalidationEvent[] = [
      { kind: 'm1-test-failure', at: '2026-12-20T05:00:00.000Z' }, { kind: 'restart-gap' }, { kind: 'db-restore' },
      { kind: 'db-migration' }, { kind: 'reconfiguration' }, { kind: 'evidence-invalidated' },
    ]
    for (const event of events) {
      const evaluation = evaluateCutover(record, descriptor(), event)
      expect(evaluation.valid, event.kind).toBe(false)
      expect(evaluation.reasons, event.kind).toContain(event.kind)
      if (event.at) expect(evaluation.invalidatedAt).toBe('2026-12-20T05:00:00.000Z')
      expect(projectTrustBoundary(record, descriptor(), event)).toEqual({ status: 'unknown' })
      expect(classifyRecord({ currentDescriptor: descriptor(), cutover: record, baselineMembership: 'present-at-baseline', event }).historicalIntegrity,
        event.kind).toBe('unknown')
    }
  })
})
