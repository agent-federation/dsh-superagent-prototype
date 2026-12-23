/**
 * The consumption ledger: one durable entry per Trigger that spent a configuration-mutation request
 * (`docs/design/agent-config-mutation-approval.md` §5). `pending` is written before the save and holds the Trigger until the
 * save's outcome is known; `confirmed` is the durable record that the request produced its one change.
 *
 * A Trigger is claimed once, by one compare-and-set inside a transaction: of two attempts — even two with different change
 * digests — exactly one finds the entry absent and writes `pending`, and the other is refused. Nothing here is handed to a
 * model, and no entry is deleted except by the clear a known pre-commit failure allows.
 */
import type { Store } from './store.ts'
import { KV } from '../kv.ts'

/** What became of the configuration change a Trigger was claimed for. */
export interface ConsumptionEntry {
  /** `pending` holds the Trigger from the claim to the save's outcome; `confirmed` says the change was written. */
  readonly state: 'pending' | 'confirmed'
  /** The canonical change digest the Trigger was claimed for; the approval this slice binds to it. */
  readonly changeDigest: string
  /** The configuration path the change went through, for the operator who resolves an ambiguous entry. */
  readonly path: string
  /** The artifact the change targeted, such as `policy` or `source:github`. */
  readonly target: string
  /** The moment the entry last changed. */
  readonly at: string
}

/** Why a claim did not proceed: the Trigger already spent, or another change's claim in flight. */
export type ClaimResult =
  | { readonly ok: true; readonly entry: ConsumptionEntry }
  | { readonly ok: false; readonly code: 'request-consumed' | 'approval-in-flight'; readonly entry: ConsumptionEntry }

/** The ledger's host: the store, and the instant each entry records. */
export interface ConsumptionHost {
  readonly store: Pick<Store, 'get' | 'set' | 'delete' | 'atomic'>
  now?(): string
}

/** The consumption ledger over the instance's store. */
export class ConsumptionLedger {
  constructor(private readonly host: ConsumptionHost) {}
  private readonly now = (): string => this.host.now?.() ?? new Date().toISOString()
  /** The entry the Trigger holds, `pending` or `confirmed`, or `undefined` when it holds none. */
  entry(triggerId: string): ConsumptionEntry | undefined {
    return this.host.store.get(KV.consumption.entry(triggerId))
  }
  /**
   * Claim `triggerId` for the change `changeDigest` in one transaction: a Trigger nobody claimed becomes `pending` under this
   * digest, and one that is `pending` or `confirmed` stays exactly as it is and is answered as spent. A `pending` entry for
   * another digest is another change's claim still in flight; `confirmed` for any digest is a request already spent.
   */
  claim(triggerId: string, change: Pick<ConsumptionEntry, 'changeDigest' | 'path' | 'target'>): ClaimResult {
    return this.host.store.atomic(() => {
      const existing = this.host.store.get(KV.consumption.entry(triggerId))
      if (existing) return { ok: false, code: existing.state === 'pending' && existing.changeDigest !== change.changeDigest
        ? 'approval-in-flight' : 'request-consumed', entry: existing } as ClaimResult
      const entry: ConsumptionEntry = { state: 'pending', changeDigest: change.changeDigest, path: change.path, target: change.target,
        at: this.now() }
      this.host.store.set(KV.consumption.entry(triggerId), entry)
      return { ok: true, entry } as ClaimResult
    })
  }
  /**
   * Mark the Trigger's request confirmed, durably, after the change was written. Only this change's own pending entry is
   * confirmed: an entry that moved to another digest is left as it is.
   */
  confirm(triggerId: string, changeDigest: string): boolean {
    return this.host.store.atomic(() => {
      const existing = this.host.store.get(KV.consumption.entry(triggerId))
      if (!existing || existing.changeDigest !== changeDigest) return false
      if (existing.state !== 'confirmed') this.host.store.set(KV.consumption.entry(triggerId), { ...existing, state: 'confirmed', at: this.now() })
      return true
    })
  }
  /**
   * Clear a `pending` entry after a known pre-commit refusal — a conflict, a stale revision, a refused validation or an
   * approval that no longer covers the change — because nothing was written and the request may be made again. A `confirmed`
   * entry is never cleared: the request was spent.
   */
  clear(triggerId: string, changeDigest: string): boolean {
    return this.host.store.atomic(() => {
      const existing = this.host.store.get(KV.consumption.entry(triggerId))
      if (!existing || existing.state !== 'pending' || existing.changeDigest !== changeDigest) return false
      this.host.store.delete(KV.consumption.entry(triggerId))
      return true
    })
  }
  /** Whether the Trigger holds an entry, which is what a later save is refused by. */
  spent(triggerId: string): boolean { return this.entry(triggerId) !== undefined }
}
