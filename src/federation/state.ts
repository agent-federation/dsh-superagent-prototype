/**
 * The local trust store of one federation instance (#180, slice 2 of the #171 decision).
 *
 * A `federation-pin` has no signature of its own (018 section 4), so what A remembers lives beside it:
 *
 * - the pin, read by [`readPin`](./trust.ts); this module never edits it;
 * - `trust.state.json` — the verifier's memory: the pin version it was written against, the last accepted content (`lastAccepted`), the retained
 *   `content`, the bounded `seenStatements`, and the operator decisions A recorded (`rebootstrap`, `bindings`, `revisions`), in the strict schema of
 *   section 16 of the decision;
 * - `trust.pin.digest` and `trust.state.digest` — the sidecars a pin carries beside it, so a torn or edited state file is detected before it decides
 *   anything. Co-location is not tamper evidence (018 section 12.1, OS-3), and nothing here claims more: the sidecar detects an accident, not an
 *   attacker holding the operator's account.
 *
 * A state file that is missing, truncated or unreadable never re-admits content: the reader answers `state_missing` or `state_unreadable` and the
 * verifier runs read-only until an operator rebootstraps or restores a backup (018 section 12). Writing is the caller's, under its lock: this module
 * reads, validates and serializes, and never writes a file itself.
 *
 * The exact bytes are canonical JSON (`kind` first), so `stateText` is what is written and what the digest covers.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { canonicalJson } from '../packs/jcs.ts'
import { duplicateMembers } from './dupjson.ts'
import type { Pin } from './trust.ts'

/** The schema version of `trust.state.json`. */
export const STATE_SCHEMA_VERSION = 1 as const
/** The most statements the store retains as evidence (018 section 9). */
export const SEEN_STATEMENTS_MAX = 32 as const
/** The suffix a state file has beside its pin: `<pin>.state.json`. */
export const STATE_FILE_SUFFIX = '.state.json' as const

const Digest = z.string().regex(/^[0-9a-f]{64}$/, 'Use a lowercase hex SHA-256 digest')
const Instant = z.string().refine(value => {
  const millis = Date.parse(value)
  return Number.isFinite(millis) && new Date(millis).toISOString() === value
}, 'Use an ISO-8601 UTC timestamp with millisecond precision')
const Identifier = z.string().refine(value => value.trim().length > 0 && value.length <= 120, 'Use 1 to 120 characters')

/**
 * The accepted content every later revision is read against. `keyId` is the key that published it, `epoch` the epoch that holds revision authority,
 * and the transition fields describe the window an accepted `trust-transition` opened: `epochKey` is the binding the closing revision must name,
 * `nextKeyId` the successor that closes it, `transition` the transition digest, and `windowOpenedAt` the instant the window started — set once, never
 * moved (018 section 8.1, cases `Win1`–`Win3`).
 */
export const AcceptedContentRecordSchema = z.object({
  generation: z.number().int().nonnegative(),
  contentDigest: Digest,
  keyId: Identifier,
  epoch: z.number().int().min(1),
  epochKey: Digest.optional(),
  nextKeyId: Identifier.nullable().optional(),
  transition: Digest.nullable().optional(),
  acceptedAt: Instant,
  windowOpenedAt: Instant.optional(),
  /** The instant an open window closed, when the successor's revision was accepted. */
  closedAt: Instant.optional(),
}).strict()
export type AcceptedContentRecord = z.infer<typeof AcceptedContentRecordSchema>

/** One statement the store saw: the evidence of a receipt, bounded and identified by its digest. */
export const SeenStatementSchema = z.object({
  statementDigest: Digest,
  generation: z.number().int().nonnegative(),
  contentDigest: Digest,
  keyId: Identifier,
  decision: z.enum(['suggested', 'idempotent']),
  observedAt: Instant,
}).strict()
export type SeenStatement = z.infer<typeof SeenStatementSchema>

/** One retained accepted revision, newest first; bounded like the statements. */
export const RetainedRevisionSchema = z.object({
  generation: z.number().int().nonnegative(),
  contentDigest: Digest,
  keyId: Identifier,
  epoch: z.number().int().min(1),
  issuedAt: Instant,
  expiresAt: Instant,
  acceptedAt: Instant,
  statementDigest: Digest,
}).strict()
export type RetainedRevision = z.infer<typeof RetainedRevisionSchema>

/** The explicit rebootstrap A was started with, so nothing later can pass it off as an ordinary acceptance. */
export const RebootstrapMarkSchema = z.object({
  at: Instant,
  operator: Identifier,
  generation: z.number().int().nonnegative(),
  contentDigest: Digest,
  pinVersion: z.number().int().min(1),
}).strict()
export type RebootstrapMark = z.infer<typeof RebootstrapMarkSchema>

/**
 * The state of one instance (018 section 16). `holdings`, `revisions` and `bindings` are this implementation's records beside the named fields and are
 * documented as such: they keep what the state itself can establish, so a later slice need not trust re-covered history.
 */
export const FederationInstanceStateSchema = z.object({
  /** The pin version the state was written against; the pin's history binds it (018 section 12). */
  pinVersion: z.number().int().min(1),
  /** The content A last accepted. A missing record is the first run: read-only until a rebootstrap. */
  lastAccepted: AcceptedContentRecordSchema.optional(),
  /** The retained content, exactly as it was accepted, so a revision is read against it without the announcement. */
  content: z.record(z.string(), z.unknown()).optional(),
  /** The latest statements A saw, newest first: evidence, bounded, never a decision by itself. */
  seenStatements: z.array(SeenStatementSchema).max(SEEN_STATEMENTS_MAX),
  /** The keys the accepted pin named when this state was written: a key absent here cannot be re-covered by the pin (018 section 12). */
  holdings: z.array(z.object({ keyId: Identifier, acceptedAt: Instant }).strict()).optional(),
  /** The retained accepted revisions, newest first. */
  revisions: z.array(RetainedRevisionSchema).max(SEEN_STATEMENTS_MAX).optional(),
  /** The transition bindings A published or reused; a binding names digests, so it can only be looked up. */
  bindings: z.array(z.object({ epochKey: Digest, contentDigest: Digest, epoch: z.number().int().min(1), keyId: Identifier,
    recordedAt: Instant }).strict()).max(SEEN_STATEMENTS_MAX).optional(),
  /** The explicit rebootstrap: who ran it, when, and over which content and pin. */
  rebootstrap: RebootstrapMarkSchema.optional(),
}).strict()
export type FederationInstanceState = z.infer<typeof FederationInstanceStateSchema>

/** The `trust.state.json` document: one entry per instance. */
export const TrustStateSchema = z.object({
  kind: z.literal('federation-state'),
  schemaVersion: z.literal(STATE_SCHEMA_VERSION),
  instances: z.record(z.string(), FederationInstanceStateSchema),
  updatedAt: Instant,
}).strict()
export type TrustState = z.infer<typeof TrustStateSchema>

/** The canonical, `kind`-first serialization of a state document: the bytes written and the bytes the digest covers. */
export function stateText(state: TrustState): string {
  const { kind, schemaVersion, ...rest } = state
  return canonicalJson({ kind, schemaVersion, ...rest })
}

/** `SHA-256` of the state text: the sidecar `trust.state.digest` holds. */
export const stateDigest = (state: TrustState): string => createHash('sha256').update(stateText(state)).digest('hex')

/** The empty store: no instance admitted, every instance read-only until the operator creates one. */
export const emptyTrustState = (now: number): TrustState => ({ kind: 'federation-state', schemaVersion: STATE_SCHEMA_VERSION, instances: {},
  updatedAt: new Date(now).toISOString() })

/** The path a state file has for a pin path: `<pin>.state.json`. */
export const statePathFor = (pinPath: string): string => `${pinPath}${STATE_FILE_SUFFIX}`

/** The read of a state file: the document, or the refusal 018 section 12 names. */
export type StateRead =
  | { readonly ok: true; readonly state: TrustState }
  | { readonly ok: false; readonly failure: 'state_missing'; readonly detail: string }
  | { readonly ok: false; readonly failure: 'state_unreadable'; readonly detail: string }

/**
 * Reads `trust.state.json`: duplicate member names on decoded names first, then exactly one JSON value, then the strict schema, then the file's own
 * written form. `undefined` stands for a file that does not exist — the first run, or a deleted store — and is `state_missing`, never an empty state:
 * an empty store that "just works" is what would let a lost store quietly re-admit rolled-back content.
 */
export function readState(raw: string | undefined): StateRead {
  if (raw === undefined) return { ok: false, failure: 'state_missing', detail: 'no state file: read-only until a rebootstrap or a restore' }
  let duplicates
  try { duplicates = duplicateMembers(raw) } catch (error) {
    return { ok: false, failure: 'state_unreadable', detail: `unreadable state: ${(error as Error).message}` }
  }
  if (duplicates.length > 0) return { ok: false, failure: 'state_unreadable', detail: `repeated member ${duplicates[0]!.member} at ${duplicates[0]!.path}` }
  let value: unknown
  try { value = JSON.parse(raw) } catch (error) {
    return { ok: false, failure: 'state_unreadable', detail: `unreadable state: ${(error as Error).message}` }
  }
  const parsed = TrustStateSchema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, failure: 'state_unreadable', detail: `state: ${issue ? `${issue.path.join('.') || 'document'}: ${issue.message}` : 'invalid'}` }
  }
  if (raw.trim() !== stateText(parsed.data))
    return { ok: false, failure: 'state_unreadable', detail: 'the state is not in the form it was written in; restore it from backup or rebootstrap' }
  return { ok: true, state: parsed.data }
}

/** The state of one instance, or the refusal that admits nothing for it. */
export type InstanceRead =
  | { readonly ok: true; readonly instance: FederationInstanceState; readonly state: TrustState }
  | { readonly ok: false; readonly failure: 'state_missing' | 'state_unreadable'; readonly detail: string }

/**
 * The state of one instance (018 section 12, cases `E2`/`E4`): `state_missing` when the store holds no record of it, because nothing about it was ever
 * accepted; otherwise its record.
 */
export function readInstanceState(state: TrustState, instanceId: string): InstanceRead {
  const instance = state.instances[instanceId]
  if (instance === undefined) return { ok: false, failure: 'state_missing', detail: `the state holds nothing for ${instanceId}` }
  return { ok: true, instance, state }
}

/** The refusal a state pin version raises against the pin it is read with (018 section 12's two rows). */
export type PinVersionCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly failure: 'state_missing' | 'pin_rollback'; readonly detail: string }

/**
 * A state behind the pin is read-only for that instance until the operator rebootstraps it (`state_missing`); a state ahead of the pin means the
 * accepted pin was restored from an older backup, and the pin must be restored at the newer version (`pin_rollback`).
 */
export function checkPinVersion(instance: FederationInstanceState, pin: Pin): PinVersionCheck {
  if (instance.pinVersion > pin.version)
    return { ok: false, failure: 'pin_rollback',
      detail: `the state was written against pin version ${instance.pinVersion}; the accepted pin is version ${pin.version}, an older restore` }
  if (instance.pinVersion < pin.version)
    return { ok: false, failure: 'state_missing',
      detail: `the state was written against pin version ${instance.pinVersion}; the pin moved to version ${pin.version}, so the instance is read-only until a rebootstrap` }
  return { ok: true }
}

/** The content a rebootstrap admits: the operator's mark, and the content itself as the operator's record of it. */
export interface RebootstrapRecord {
  readonly operator: string
  readonly generation: number
  readonly contentDigest: string
  readonly keyId: string
  readonly epoch: number
  readonly epochKey?: string
  readonly at: number
  readonly pinVersion: number
  readonly content: Record<string, unknown>
}

/**
 * The record a rebootstrap writes for one instance (018 section 12; case `E3`): the content the operator admitted, the pin it was admitted under, and the
 * mark that says it was a rebootstrap and not an acceptance. The content is taken as accepted, so the record has no open window.
 */
export const rebootstrappedState = (record: RebootstrapRecord): FederationInstanceState => ({
  pinVersion: record.pinVersion,
  lastAccepted: {
    generation: record.generation,
    contentDigest: record.contentDigest,
    keyId: record.keyId,
    epoch: record.epoch,
    ...(record.epochKey === undefined ? {} : { epochKey: record.epochKey }),
    acceptedAt: new Date(record.at).toISOString(),
    closedAt: new Date(record.at).toISOString(),
  },
  content: record.content,
  seenStatements: [],
  rebootstrap: { at: new Date(record.at).toISOString(), operator: record.operator, generation: record.generation,
    contentDigest: record.contentDigest, pinVersion: record.pinVersion },
})

/** The state document with one instance replaced and its own `updatedAt` advanced; a new object, never a mutation. */
export function withInstance(state: TrustState, instanceId: string, instance: FederationInstanceState, now: number): TrustState {
  const { updatedAt: _updatedAt, ...rest } = state
  return { ...rest, updatedAt: new Date(now).toISOString(), instances: { ...state.instances, [instanceId]: instance } }
}
