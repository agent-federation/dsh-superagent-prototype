/**
 * What an operator mutation changed, for its attributable audit record (K-4): the concrete object a route acted on and the
 * digests of that object's state before and after, so a record says which ticket was stopped and what its stage became, not
 * only which route was called (`docs/010-management-api.md`).
 *
 * The host takes a snapshot of the route's target before dispatch and one after it, and each digest is a SHA-256 of a JSON
 * projection of that snapshot. Projections leave out timestamps that a pass may tick and counts that say nothing about the
 * change, so a mutation that changes no state keeps its digest. A route with no state to digest is listed in `NOT_DIGESTED`
 * with the sentence the contract states for it, so no mutation silently omits its digests; a test holds that list to the
 * route table.
 */
import { createHash } from 'node:crypto'
import type { Store } from './store.ts'

/** The target a mutation names: the concrete object, by the kind of thing it is and its id. */
export interface MutationTarget { readonly kind: string; readonly id: string }
/** The target and the digests of its state before and after a mutation; each digest is a hex SHA-256 or a stated marker. */
export interface Attribution extends MutationTarget { readonly previousDigest: string; readonly newDigest: string }
/** What a mutation's snapshots are read from: the store it writes and the few derived values its routes report. */
export interface AttributionHost {
  readonly store: Pick<Store, 'settings' | 'tickets' | 'triggers' | 'decisions' | 'threads'>
  /** The settings view, read for the block a settings save names. */
  settings(): unknown
  /** The current prompt version's revision. */
  promptRevision(): number
  /** The setup problem a check reports, or `undefined` when setup is complete. */
  setupProblem(): unknown
}
/** One route's projection: what the route is about and the state a mutation of it can change. */
export interface Snapshot { readonly target: MutationTarget; readonly state: unknown }
/** The value a digest takes where a route has no state to digest, instead of an omitted digest. */
export const NOT_APPLICABLE = 'not-applicable'
/** The `previousDigest` of an object that did not exist before the mutation, such as a credential being issued. */
export const ABSENT = 'absent'
/** The `newDigest` of a credential that was revoked: no later request can observe it, so `revoked` is its state. */
export const REVOKED = 'revoked'

/** The SHA-256 of a value's canonical JSON, with an absent value digested as `null`. */
export function stateDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? null) ?? 'null').digest('hex')
}

/** Every route `mutationSnapshot` projects; a route table check holds this list to the operator-only routes. */
export const ATTRIBUTED: readonly string[] = [
  'POST sources/:id/labels', 'POST threads/:key/unsubscribe', 'POST triggers/:id/requeue', 'POST decisions/:id/dismiss',
  'POST tickets/:id/retry', 'POST tickets/:id/continue', 'POST tickets/:id/stop', 'POST executor/pause', 'PUT settings/:block',
  'POST policy-sync/:id',
  'POST setup/check', 'PUT prompts', 'POST operator/credentials', 'POST operator/credentials/:id/rotate',
  'POST operator/credentials/:id/revoke',
]

/** The routes whose mutation changes no digestable state, each with why: `NOT_APPLICABLE` stands in for their digests. */
export const NOT_DIGESTED: Readonly<Record<string, string>> = {
  'POST sources/:id/labels': 'Member labels come from the remote Source and are not stored by the instance',
  'POST triggers/:id/requeue': 'Requeueing records the request for the next pass, which rewrites the Trigger\'s disposition',
  'POST setup/check': 'The check reports whether setup is complete; it persists nothing itself',
}

/**
 * Project one management mutation: the concrete target its path names and the state a change to it would alter, read from
 * the store before dispatch and again after it. Types the compiler cannot check (a Ticket, a Decision) are projected field by
 * field, so a projection never depends on a timestamp only a pass advances.
 */
export function mutationSnapshot(host: AttributionHost, route: string, params: Record<string, string>): Snapshot {
  switch (route) {
    case 'POST sources/:id/labels':
      return { target: { kind: 'source', id: params.id! }, state: null }
    case 'POST threads/:key/unsubscribe': {
      const thread = host.store.threads.get(params.key!)
      return { target: { kind: 'thread', id: params.key! }, state: thread === undefined ? null : threadState(thread) }
    }
    case 'POST triggers/:id/requeue':
      return { target: { kind: 'trigger', id: params.id! }, state: null }
    case 'POST decisions/:id/dismiss':
      return { target: { kind: 'decision', id: params.id! }, state: decisionState(host.store.decisions.get(params.id!)) }
    case 'POST tickets/:id/retry':
    case 'POST tickets/:id/continue':
    case 'POST tickets/:id/stop':
      return { target: { kind: 'ticket', id: params.id! }, state: ticketState(host.store.tickets.get(params.id!)) }
    case 'POST executor/pause':
      return { target: { kind: 'executor', id: 'pause' }, state: { paused: host.store.settings().paused } }
    case 'PUT settings/:block': {
      const block = params.block!
      return { target: { kind: 'settings', id: block }, state: { block, value: blockValue(host, block) } }
    }
    case 'POST policy-sync/:id':
      return { target: { kind: 'source', id: params.id! }, state: host.store.settings().policy.sources[params.id!] ?? null }
    case 'POST setup/check':
      return { target: { kind: 'setup', id: 'check' }, state: null }
    case 'PUT prompts':
      return { target: { kind: 'prompts', id: 'current' }, state: { revision: host.promptRevision() } }
    // Credentials are digested by the lifecycle itself, whose records carry the exact credential digests.
    case 'POST operator/credentials':
    case 'POST operator/credentials/:id/rotate':
    case 'POST operator/credentials/:id/revoke':
      return { target: { kind: 'credential', id: params.id ?? '' }, state: null }
    default:
      throw new Error(`Management route ${route} declares a mutation but no attribution`)
  }
}

/**
 * The digests of a mutation from its snapshots: a route with no digestable state records \`NOT_APPLICABLE\` for both, and
 * every other route records the digest before dispatch and the digest after it. An object that did not exist records
 * \`ABSENT\` before the mutation that created it.
 */
export function attributed(before: Snapshot, after: Snapshot): Attribution {
  if (before.state === null && after.state === null) {
    return { ...after.target, previousDigest: NOT_APPLICABLE, newDigest: NOT_APPLICABLE }
  }
  return { ...after.target, previousDigest: before.state === null ? ABSENT : stateDigest(before.state), newDigest: stateDigest(after.state) }
}

/**
 * The state a Ticket change can alter: which stage it is in — the stage's name and the facts it carries, without the clock a
 * pass may tick — and whether it ended. That is what stopping or retrying moves.
 */
function ticketState(ticket: ReturnType<AttributionHost['store']['tickets']['get']>): unknown {
  if (ticket === undefined) return null
  const { id, kind, title, ended, stage } = ticket as { id?: string; kind?: string; title?: string; ended?: unknown
    stage?: { stage?: unknown; since?: unknown } | null }
  return { id: id ?? null, kind: kind ?? null, title: title ?? null, ended: ended ?? null,
    stage: stage?.stage ?? stage ?? null }
}
/** The state a Decision change can alter: whether it is still the one an operator's problem shows. */
function decisionState(decision: ReturnType<AttributionHost['store']['decisions']['get']>): unknown {
  if (decision === undefined) return null
  const { id, kind, outcome, dismissed } = decision as { id?: string; kind?: string; outcome?: unknown; dismissed?: unknown }
  return { id: id ?? null, kind: kind ?? null, outcome: outcome ?? null, dismissed: dismissed ?? null }
}
/** The state a Subscription change can alter: how many Tickets subscribe to the Thread and how many Inputs wait. */
function threadState(thread: ReturnType<AttributionHost['store']['threads']['get']>): unknown {
  if (thread === undefined) return null
  const { key, subscriptions, pending } = thread as { key?: string; subscriptions?: unknown[]; pending?: unknown[] }
  return { key: key ?? null, subscriptions: subscriptions?.length ?? 0, pending: pending?.length ?? 0 }
}
/** The settings block a save names, read from the settings view so the projection is the state the panel shows. */
function blockValue(host: AttributionHost, block: string): unknown {
  const view = host.settings() as { blocks?: Record<string, unknown>; sources?: Record<string, unknown> } | undefined
  return view?.blocks?.[block] ?? view?.sources?.[block] ?? null
}

