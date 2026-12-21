import { describe, expect, it } from 'vitest'
import { KV } from '../src/kv.ts'
import { SandboxLedger, SandboxStateError, current, reconcilePlan, sandboxId, sandboxName, type SandboxGeneration }
  from '../src/app/sandbox.ts'

/** The KV surface the ledger uses, in memory. */
class MemoryKV {
  readonly map = new Map<string, unknown>()
  get<V>(name: string): V | undefined { return this.map.get(name) as V | undefined }
  set<V>(name: string, value: V): void { this.map.set(name, value) }
  delete(name: string): void { this.map.delete(name) }
  keys(family: string | { prefix: string }): string[] {
    const prefix = typeof family === 'string' ? family : family.prefix
    return [...this.map.keys()].filter(name => name.startsWith(prefix))
  }
  atomic<T>(operation: () => T): T { return operation() }
}

const generation = (generation = 1): SandboxGeneration => ({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation })

describe('sandbox lifecycle records', () => {
  it('derives a stable id and name, and starts at intent', () => {
    const store = new MemoryKV()
    const ledger = new SandboxLedger(store as never, () => '2026-12-21T00:00:00.000Z')
    const record = ledger.begin(generation(), 'spec-digest', 'nonce', sandboxName(sandboxId(generation())), '/tmp/dsh-release-test')
    expect(record).toMatchObject({ id: sandboxId(generation()), state: 'intent', generation: generation() })
    expect(ledger.of(generation())).toEqual(record)
    expect(ledger.list()).toHaveLength(1)
    expect(store.map.has(KV.sandbox.record(record.id))).toBe(true)
  })

  it('refuses a second begin for a live record', () => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    ledger.begin(generation(), 'spec', 'nonce', 'name', '/tmp/dsh-release-test')
    expect(() => ledger.begin(generation(), 'spec', 'nonce', 'name', '/tmp/dsh-release-test')).toThrow(SandboxStateError)
  })

  it('advances only along legal transitions', () => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const record = ledger.begin(generation(), 'spec', 'nonce', 'name', '/tmp/dsh-release-test')
    expect(() => ledger.advance(record.id, 'released')).toThrow(SandboxStateError)
    ledger.advance(record.id, 'created', { containerId: 'abc' })
    ledger.advance(record.id, 'attested', { attestationDigest: 'digest' })
    ledger.advance(record.id, 'released')
    expect(ledger.get(record.id)).toMatchObject({ state: 'released', containerId: 'abc', attestationDigest: 'digest' })
    expect(() => ledger.advance(record.id, 'attested')).toThrow(SandboxStateError)
  })

  it('drops only a removed record', () => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const record = ledger.begin(generation(), 'spec', 'nonce', 'name', '/tmp/dsh-release-test')
    expect(() => ledger.drop(record.id)).toThrow(SandboxStateError)
    ledger.discard(record.id)
    expect(ledger.get(record.id)).toBeUndefined()
    const created = ledger.begin(generation(), 'spec', 'nonce', 'name', '/tmp/dsh-release-test')
    ledger.advance(created.id, 'created')
    expect(() => ledger.discard(created.id)).toThrow(SandboxStateError)
    expect(() => ledger.drop(created.id)).toThrow(SandboxStateError)
    ledger.advance(created.id, 'stopping')
    ledger.advance(created.id, 'removed')
    ledger.drop(created.id)
    expect(ledger.get(created.id)).toBeUndefined()
  })

  it('serializes concurrent transitions with a revision check', () => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const first = ledger.begin(generation(), 'spec', 'nonce', 'name', '/tmp/dsh-release-test')
    expect(() => ledger.begin(generation(), 'spec', 'other', 'name', '/tmp/dsh-release-test')).toThrow(SandboxStateError)
    expect(ledger.list()).toHaveLength(1)
    const created = ledger.advance(first.id, 'created', {}, { revision: first.revision })
    expect(() => ledger.advance(first.id, 'attested', {}, { revision: first.revision })).toThrow(/changed/)
    expect(ledger.advance(first.id, 'attested', {}, { revision: created.revision }).revision).toBe(created.revision + 1)
  })

  it('patches without a transition and refuses a failed fence', () => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const record = ledger.begin(generation(), 'spec', 'nonce', 'name', '/tmp/dsh-release-test')
    const patched = ledger.patch(record.id, { detail: 'note' })
    expect(patched).toMatchObject({ state: 'intent', detail: 'note', revision: record.revision + 1 })
    expect(() => ledger.patch(record.id, { detail: 'again' }, { fence: () => false })).toThrow(/no longer current/)
  })

  it('fences by generation', () => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const record = ledger.begin(generation(2), 'spec', 'nonce', 'name', '/tmp/dsh-release-test')
    expect(current(record, () => 2)).toBe(true)
    expect(current(record, () => 3)).toBe(false)
    expect(current(record, () => undefined)).toBe(false)
  })
})

describe('sandbox reconciliation', () => {
  const record = (state: Parameters<SandboxLedger['advance']>[1]) => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const started = ledger.begin(generation(), 'spec', 'nonce', 'name', '/tmp/dsh-release-test')
    const path: Record<string, string[]> = {
      intent: [],
      created: ['created'],
      attested: ['created', 'attested'],
      released: ['created', 'attested', 'released'],
      stopping: ['created', 'stopping'],
      removed: ['created', 'stopping', 'removed'],
      failed: ['created', 'failed'],
      quarantined: ['created', 'quarantined'],
    }
    for (const step of path[state] ?? []) ledger.advance(started.id, step as never)
    return ledger.get(started.id)!
  }
  const currentGeneration = () => 1

  it('drops an intent whose container never existed', () => {
    expect(reconcilePlan(record('intent'), { kind: 'absent' }, currentGeneration)).toBe('drop-record')
  })

  it('removes a matching container after a restart, current or not', () => {
    expect(reconcilePlan(record('released'), { kind: 'matching' }, currentGeneration)).toBe('remove')
    expect(reconcilePlan(record('created'), { kind: 'matching' }, () => 2)).toBe('remove')
  })

  it('retires an absent container of a stale generation', () => {
    expect(reconcilePlan(record('created'), { kind: 'absent' }, () => 2)).toBe('drop-record')
    expect(reconcilePlan(record('created'), { kind: 'absent' }, currentGeneration)).toBe('remove')
  })

  it('quarantines ambiguity and never deletes it', () => {
    expect(reconcilePlan(record('created'), { kind: 'ambiguous', detail: 'labels differ' }, currentGeneration)).toBe('quarantine')
    // Quarantine is re-planned on every pass so a crash between recording and pausing is repaired.
    expect(reconcilePlan(record('quarantined'), { kind: 'matching' }, currentGeneration)).toBe('quarantine')
    expect(reconcilePlan(record('quarantined'), { kind: 'absent' }, currentGeneration)).toBe('quarantine')
  })

  it('drops a removed record', () => {
    expect(reconcilePlan(record('removed'), { kind: 'absent' }, currentGeneration)).toBe('drop-record')
  })
})
