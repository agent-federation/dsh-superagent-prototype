/**
 * Durable sandbox lifecycle records and the fail-closed reconciliation rules for Worker
 * execution containers.
 *
 * A record is written before a container exists and advances only through the transitions
 * below. Every operation is fenced by the Assignment generation, so an old Worker's start,
 * attestation, release or teardown can never complete after a new generation exists.
 */
import { key } from '../core/index.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'

/** The Ticket, Assignment and generation a sandbox belongs to. */
export interface SandboxGeneration {
  ticketId: string
  assignmentId: string
  generation: number
}

/**
 * Lifecycle of one sandbox record:
 * `intent` (record written, no container yet), `created` (container id recorded),
 * `attested` (host-side facts verified), `released` (bootstrap released),
 * `stopping` (teardown requested), `removed` (container gone), `quarantined` (identity
 * ambiguous: paused, reported, never deleted) and `failed` (an error was recorded and
 * teardown is still required).
 */
export type SandboxState = 'intent' | 'created' | 'attested' | 'released' | 'stopping' | 'removed' | 'quarantined' | 'failed'

/** Every legal transition; anything else is a bug and throws. */
const TRANSITIONS: Readonly<Record<SandboxState, readonly SandboxState[]>> = {
  intent: ['created', 'failed', 'quarantined'],
  created: ['attested', 'stopping', 'failed', 'quarantined'],
  attested: ['released', 'stopping', 'failed', 'quarantined'],
  released: ['stopping', 'failed', 'quarantined'],
  stopping: ['removed', 'failed', 'quarantined'],
  failed: ['stopping', 'quarantined'],
  quarantined: ['stopping'],
  removed: [],
}

/** One durable sandbox record. `name` is deterministic so an intent can find a container whose id was never recorded. */
export interface SandboxRecord {
  id: string
  generation: SandboxGeneration
  state: SandboxState
  /** Host-random value the release line must echo, and the container's attested arguments carry. */
  nonce: string
  /** Deterministic container name derived from the id. */
  name: string
  /** This record's own release FIFO directory, so concurrent sandboxes never share one. */
  releaseDirectory: string
  /** Digest of the spec the container was created from. */
  specDigest: string
  containerId?: string
  configDigest?: string
  attestationDigest?: string
  /** Further mounts the container was created with, so attestation expects exactly them (test fixtures only). */
  extraMounts?: { source: string; target: string; rw: boolean }[]
  /** Why a record is quarantined or failed, for the operator. */
  detail?: string
  /** What the last quarantine pass could do, kept so a repeated pass repeats it. */
  quarantine?: { action: 'paused' | 'unresolved' | 'none'; detail: string; at: string }
  /** Increments on every stored change; a compare-and-transition names the revision it expects. */
  revision: number
  at: string
}

/** What the host observes about a record's container before deciding what to do. */
export type SandboxObservation =
  | { kind: 'absent' }
  | { kind: 'matching' }
  | { kind: 'ambiguous'; detail: string }

/** What the reconciler does with one record. */
export type SandboxPlan = 'drop-record' | 'remove' | 'quarantine' | 'keep'

/** Thrown for an illegal lifecycle transition or a record that is not the current generation. */
export class SandboxStateError extends Error {}

/** Durable storage of sandbox records, one KV record each, listed by family prefix. */
export class SandboxLedger {
  constructor(private readonly store: Pick<Store, 'get' | 'set' | 'delete' | 'keys' | 'atomic'>,
    private readonly now: () => string = () => new Date().toISOString()) {}

  /** Every stored record, oldest first by id (which starts with the Ticket id). */
  list(): SandboxRecord[] {
    return this.store.keys(KV.sandbox.record).map(name => this.store.get(name)).filter((record): record is SandboxRecord => record !== undefined)
  }
  get(id: string): SandboxRecord | undefined { return this.store.get(KV.sandbox.record(id)) }
  /** The record of one generation, if it exists. */
  of(generation: SandboxGeneration): SandboxRecord | undefined { return this.get(sandboxId(generation)) }
  /** Writes an `intent` record before any container exists. */
  begin(generation: SandboxGeneration, specDigest: string, nonce: string, name: string, releaseDirectory: string,
    fence?: (generation: SandboxGeneration) => boolean): SandboxRecord {
    return this.store.atomic(() => {
      if (fence && !fence(generation)) throw new SandboxStateError(`Assignment generation ${generation.generation} of ${generation.ticketId} is no longer current`)
      const id = sandboxId(generation)
      const existing = this.get(id)
      if (existing && existing.state !== 'removed') throw new SandboxStateError(`Sandbox ${id} already exists in state ${existing.state}`)
      const record: SandboxRecord = { id, generation, state: 'intent', nonce, name, releaseDirectory, specDigest, revision: 0, at: this.now() }
      this.store.set(KV.sandbox.record(id), record)
      return record
    })
  }
  /** Advances a record along a legal transition, returning the stored value. */
  advance(id: string, state: SandboxState, patch: Partial<Omit<SandboxRecord, 'id' | 'generation' | 'state' | 'revision'>> = {},
    options: { revision?: number; fence?: (record: SandboxRecord) => boolean } = {}): SandboxRecord {
    return this.store.atomic(() => {
      const record = this.get(id)
      if (!record) throw new SandboxStateError(`Sandbox ${id} does not exist`)
      if (options.revision !== undefined && record.revision !== options.revision)
        throw new SandboxStateError(`Sandbox ${id} changed (revision ${record.revision}, expected ${options.revision})`)
      if (options.fence && !options.fence(record)) throw new SandboxStateError(`Sandbox ${id} is no longer current`)
      if (!TRANSITIONS[record.state].includes(state)) throw new SandboxStateError(`Sandbox ${id} cannot go from ${record.state} to ${state}`)
      const next: SandboxRecord = { ...record, ...patch, state, revision: record.revision + 1, at: this.now() }
      this.store.set(KV.sandbox.record(id), next)
      return next
    })
  }
  /** Updates fields without a state transition (such as the repeated quarantine action), under the same CAS rules. */
  patch(id: string, patch: Partial<Omit<SandboxRecord, 'id' | 'generation' | 'state' | 'revision'>>,
    options: { revision?: number; fence?: (record: SandboxRecord) => boolean } = {}): SandboxRecord {
    return this.store.atomic(() => {
      const record = this.get(id)
      if (!record) throw new SandboxStateError(`Sandbox ${id} does not exist`)
      if (options.revision !== undefined && record.revision !== options.revision)
        throw new SandboxStateError(`Sandbox ${id} changed (revision ${record.revision}, expected ${options.revision})`)
      if (options.fence && !options.fence(record)) throw new SandboxStateError(`Sandbox ${id} is no longer current`)
      const next: SandboxRecord = { ...record, ...patch, revision: record.revision + 1, at: this.now() }
      this.store.set(KV.sandbox.record(id), next)
      return next
    })
  }
  /** Deletes a fully removed record. */
  drop(id: string): void {
    this.store.atomic(() => {
      const record = this.get(id)
      if (record && record.state !== 'removed') throw new SandboxStateError(`Sandbox ${id} is ${record.state}, not removed`)
      this.store.delete(KV.sandbox.record(id))
    })
  }
  /**
   * Discards an `intent` that never recorded a container. Call only after reconciliation
   * confirmed, by the deterministic name, that no container exists: the ledger cannot
   * check that proof itself.
   */
  discard(id: string): void {
    this.store.atomic(() => {
      const record = this.get(id)
      if (!record) return
      if (record.state !== 'intent' || record.containerId !== undefined)
        throw new SandboxStateError(`Sandbox ${id} is ${record.state} with ${record.containerId ? 'a container' : 'no container'}, not a discardable intent`)
      this.store.delete(KV.sandbox.record(id))
    })
  }
}

/** The deterministic record id of one Assignment generation. */
export const sandboxId = (generation: SandboxGeneration): string =>
  key('sandbox', generation.ticketId, generation.assignmentId, String(generation.generation))

/** The deterministic container name, a lookup aid only - never proof of ownership. */
export const sandboxName = (id: string): string => `dsh-sandbox-${id.slice(-32)}`

/** Whether a record still belongs to the current generation of its Ticket. */
export function current(record: SandboxRecord, generationOf: (ticketId: string) => number | undefined): boolean {
  return generationOf(record.generation.ticketId) === record.generation.generation
}

/**
 * Decides one record's reconciliation at startup. Nothing is adopted as running: a
 * container that may have run is removed, and an unidentifiable one is quarantined, never
 * deleted. A record whose generation is no longer current is always retired.
 */
export function reconcilePlan(record: SandboxRecord, observation: SandboxObservation, generationOf: (ticketId: string) => number | undefined): SandboxPlan {
  if (record.state === 'removed') return 'drop-record'
  // Quarantine is re-applied on every pass: a crash between recording it and pausing must not
  // leave a running container with no further action.
  if (record.state === 'quarantined') return 'quarantine'
  const isCurrent = current(record, generationOf)
  if (observation.kind === 'ambiguous') return 'quarantine'
  if (observation.kind === 'absent') return record.state === 'intent' ? 'drop-record' : isCurrent ? 'remove' : 'drop-record'
  // A matching container is never trusted after a restart, current or not.
  return 'remove'
}
