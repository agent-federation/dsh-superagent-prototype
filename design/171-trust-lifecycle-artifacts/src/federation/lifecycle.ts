/**
 * The 018 trust-lifecycle design model: the executable reading of `docs/018-federation-trust-lifecycle.md` (design-review revision, #171).
 *
 * It is deliberately small and pure: no I/O, no clock, no CLI and no wiring into the plugin or `cordis.patch.yml`. It decides announcements
 * against an accepted pin, reviews trust proposals against that pin, and applies an accepted proposal to a new pin version.
 * `tests/federation-lifecycle.spec.ts` drives it with the digest-committed fixtures in `tests/fixtures/federation-lifecycle/`, so every
 * scenario of the record is a test rather than prose.
 *
 * The #162 contract is imported, never re-implemented: `announcementContentDigest`, `parseAnnouncement` and `verifyAnnouncementSignature` are the
 * unmodified #162 functions, which is what keeps `contentDigest` byte-compatible (design review P0-1).
 */
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto'
import { SEPARATOR, canonicalBytes } from '../packs/jcs.ts'
import {
  SIGNATURE_FIELD, announcementContentDigest, parseAnnouncement,
} from './announcement.ts'
import { duplicateMembers, firstValueEnd } from './dupjson.ts'

/** The epoch-binding domain tag; separate from the announcement content domain so `contentDigest` never changes. */
export const ANNOUNCEMENT_EPOCH_DOMAIN = 'dsh-federation-announcement-epoch:v1'
/** Test constants from the record; a deployment configures them, they are not protocol values. */
export const ANNOUNCEMENT_LIFETIME_MS = 24 * 60 * 60 * 1000
export const ANNOUNCEMENT_LAGGING_MS = 4 * 60 * 60 * 1000
export const ISSUED_SKEW_MS = 5 * 60 * 1000
export const ANCHOR_LAGGING_MS = 15 * 60 * 1000
export const TRANSITION_GRACE_MS = 6 * 60 * 60 * 1000
/**
 * The hard bound on accepted-key overlap (018 section 8.1): a successor may be accepted before it starts (make-before-break), but the two
 * keys may not stay usable together longer than this. It is deliberately independent of `rotationGrace`: the transition window bounds one
 * proposal, this bounds the overlap of validity itself, so an unaccepted revocation cannot extend it.
 */
export const OVERLAP_MAX_MS = 72 * 60 * 60 * 1000
/** `seenStatements` keeps the latest replay evidence only. */
export const SEEN_STATEMENTS_MAX = 32

/** Stable refusal vocabulary of the lifecycle model; it extends #162's `AnnouncementFailure` for proposals, pins and state. */
export type LifecycleFailure =
  | 'invalid_schema' | 'duplicate_member' | 'untrusted_instance' | 'untrusted_key' | 'revoked_key' | 'expired_key'
  | 'invalid_signature' | 'issued_in_future' | 'invalid_timestamp' | 'too_long' | 'expired' | 'outside_scope'
  | 'epoch_rolled_back' | 'epoch_conflict' | 'transition_missing' | 'transition_unknown' | 'transition_mismatch'
  | 'rotation_pending' | 'anchor_lapsed' | 'conflict' | 'rollback'
  | 'not_current_key' | 'key_set_conflict' | 'revocation_conflict' | 'transition_accepted' | 'already_accepted' | 'stale_proposal'
  | 'pin_stale' | 'pin_rollback' | 'pin_invalid' | 'pin_duplicate' | 'pin_history_unavailable' | 'overlap_unbounded' | 'overlap_expired' | 'state_missing' | 'state_unreadable' | 'transition_order'

const iso = (millis: number): string => new Date(millis).toISOString()
const sha256 = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes).digest('hex')
const jcsDigest = (value: unknown): string => sha256(canonicalBytes(value))
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

// -------------------------------------------------------------------------------------------------------------------------------
// Generic structural readers: objects are strict per schema, and unknown members are refused like zod's `.strict()`.
// -------------------------------------------------------------------------------------------------------------------------------

type Reader<T> = (value: unknown, path: string) => T
const fail = (path: string, message: string): never => { throw new Error(`${path || 'document'}: ${message}`) }

function object<T>(value: unknown, path: string, fields: Record<string, Reader<unknown>>): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail(path, 'expected an object')
  const record = value as Record<string, unknown>
  for (const name of Object.keys(record)) if (!(name in fields)) fail(path, `unknown member ${name}`)
  for (const name of Object.keys(fields)) if (!(name in record) && !(fields[name] as { optional?: boolean })?.optional) fail(path, `missing member ${name}`)
  return record
}
/** Adds the members a reader computes instead of reading (such as `{ version, digest }`), refusing one the document also carries. */
const withComputed = (record: Record<string, unknown>, path: string, computed: Record<string, unknown>): Record<string, unknown> => {
  for (const name of Object.keys(computed)) if (name in record) fail(path, `unknown member ${name}`)
  return { ...record, ...computed }
}
const field = <T>(record: Record<string, unknown>, path: string, name: string, read: Reader<T>): T =>
  read(record[name], path ? `${path}.${name}` : name)
const text = (value: unknown, path: string): string => typeof value === 'string' && value.length > 0 ? value : fail(path, 'expected a non-empty string')
const timestamp = (value: unknown, path: string): string => {
  const value2 = text(value, path)
  if (!TIMESTAMP.test(value2) || !Number.isFinite(Date.parse(value2))) fail(path, 'expected an ISO-8601 UTC timestamp')
  return value2
}
const digest = (value: unknown, path: string): string => /^[0-9a-f]{64}$/.test(text(value, path)) ? value as string : fail(path, 'expected a hex digest')
const integer = (minimum: number) => (value: unknown, path: string): number =>
  Number.isInteger(value) && (value as number) >= minimum ? value as number : fail(path, `expected an integer >= ${minimum}`)
const listOf = <T>(read: Reader<T>) => (value: unknown, path: string): T[] =>
  Array.isArray(value) ? value.map((item, index) => read(item, `${path}[${index}]`)) : fail(path, 'expected an array')
const nullable = <T>(read: Reader<T>) => (value: unknown, path: string): T | null => value === null ? null : read(value, path)
const optional = <T>(read: Reader<T>) => { const wrapped = (value: unknown, path: string) => read(value, path); return Object.assign(wrapped, { optional: true }) }
const oneOf = <T extends string>(...values: T[]) => (value: unknown, path: string): T =>
  values.includes(value as T) ? value as T : fail(path, `expected one of ${values.join(', ')}`)
const literal = <T extends string | number>(value: T) => (actual: unknown, path: string): T =>
  actual === value ? value : fail(path, `expected ${JSON.stringify(value)}`)

// -------------------------------------------------------------------------------------------------------------------------------
// Pins
// -------------------------------------------------------------------------------------------------------------------------------

/** One accepted key of the pin. */
export interface PinKeyRecord {
  readonly keyId: string
  readonly publicKey: string
  readonly from: string
  readonly until: string | null
  readonly acceptedAt: string
}
/** One accepted, append-only revocation of the pin. */
export interface PinRevocation {
  readonly keyId: string
  readonly effectiveAt: string
  readonly reason: 'rotation' | 'retired' | 'other'
  readonly supersededBy?: string
}
/** One accepted trust document: versioned, digested, chained to its predecessor; it carries no signature of its own. */
export interface Pin {
  readonly schemaVersion: 1
  readonly kind: 'federation-pin'
  readonly instanceId: string
  readonly scope: { readonly include: string[]; readonly exclude: string[] }
  readonly version: number
  readonly updatedAt: string
  readonly keys: PinKeyRecord[]
  readonly revoked: PinRevocation[]
  readonly previous: { version: number; digest: string } | null
  readonly source: { trustUpdate: string; transition?: string } | null
  /** The chain back to the bootstrap pin, retained so `previous` is evidence and not a claim (018 section 12); a pin that lost it is `pin_history_unavailable`. */
  readonly history: PinHistoryEntry[]
}

/** One ancestor of the accepted pin: its version, digest and the predecessor it replaced. */
export interface PinHistoryEntry {
  readonly version: number
  readonly digest: string
  readonly updatedAt: string
  readonly previousDigest: string | null
}

const pinKey: Reader<PinKeyRecord> = (value, path) => {
  const record = object(value, path, { keyId: text, publicKey: text, from: timestamp, until: nullable(timestamp), acceptedAt: timestamp })
  return { keyId: field(record, path, 'keyId', text), publicKey: field(record, path, 'publicKey', text), from: field(record, path, 'from', timestamp),
    until: field(record, path, 'until', nullable(timestamp)), acceptedAt: field(record, path, 'acceptedAt', timestamp) }
}
const pinRevocation: Reader<PinRevocation> = (value, path) => {
  const record = object(value, path, { keyId: text, effectiveAt: timestamp, reason: oneOf('rotation', 'retired', 'other'),
    supersededBy: optional((v, p) => v === undefined ? undefined : text(v, p)) })
  return { keyId: field(record, path, 'keyId', text), effectiveAt: field(record, path, 'effectiveAt', timestamp),
    reason: field(record, path, 'reason', oneOf('rotation', 'retired', 'other')),
    ...(record.supersededBy === undefined ? {} : { supersededBy: field(record, path, 'supersededBy', text) }) }
}
const pinReader: Reader<Pin> = (value, path) => {
  const record = object(value, path, {
    schemaVersion: literal(1), kind: literal('federation-pin'), instanceId: text,
    scope: (v, p) => { const s = object(v, p, { include: listOf(text), exclude: listOf(text) })
      if ((s.include as string[]).length === 0) fail(p, 'include must not be empty')
      return { include: s.include as string[], exclude: s.exclude as string[] } },
    version: integer(1), updatedAt: timestamp, keys: listOf(pinKey), revoked: listOf(pinRevocation),
    previous: nullable((v, p) => {
      const inner = object(v, p, { version: integer(1), digest })
      return withComputed(inner, p, { version: field(inner, p, 'version', integer(1)), digest: field(inner, p, 'digest', digest) })
    }),
    history: listOf((v, p) => { const inner = object(v, p, { version: integer(1), digest, updatedAt: timestamp, previousDigest: nullable(digest) })
      return withComputed(inner, p, { version: field(inner, p, 'version', integer(1)), digest: field(inner, p, 'digest', digest),
        updatedAt: field(inner, p, 'updatedAt', timestamp), previousDigest: field(inner, p, 'previousDigest', nullable(digest)) }) }),
    source: nullable((v, p) => {
      const inner = object(v, p, { trustUpdate: digest, transition: optional((w, q) => w === undefined ? undefined : digest(w, q)) })
      return withComputed(inner, p, { trustUpdate: field(inner, p, 'trustUpdate', digest),
        ...(inner.transition === undefined ? {} : { transition: field(inner, p, 'transition', digest) }) })
    }),
  })
  return record as unknown as Pin
}

/** `SHA-256(JCS(pin document))` over the whole pin, including `version`, `updatedAt` and `source`. */
export const pinDigest = (pin: Pin): string => jcsDigest(pin)

/** Reads a pin from raw text: duplicate members first, then the strict schema, then the chain shape. */
export function readPin(value: string | unknown, previous?: Pin): { ok: true; pin: Pin } | { ok: false; failure: LifecycleFailure; detail: string } {
  let document: unknown = value
  if (typeof value === 'string') {
    try {
      const duplicates = duplicateMembers(value)
      if (duplicates.length > 0) return { ok: false, failure: 'duplicate_member', detail: `duplicated member ${duplicates[0]!.member}` }
      // a file may hold several values; a document is its first one
      document = JSON.parse(value.slice(0, firstValueEnd(value)))
    } catch (error) { return { ok: false, failure: 'pin_invalid', detail: `unreadable pin: ${(error as Error).message}` } }
  }
  let pin: Pin
  try { pin = pinReader(document, '$') } catch (error) { return { ok: false, failure: 'pin_invalid', detail: (error as Error).message } }
  if (pin.version === 1 && pin.previous !== null) return { ok: false, failure: 'pin_invalid', detail: 'a bootstrap pin has previous: null' }
  if (pin.version > 1 && (pin.previous === null || pin.previous.version !== pin.version - 1))
    return { ok: false, failure: 'pin_invalid', detail: 'previous.version must be version - 1' }
  // the retained history must be the evidence of the chain: every entry names its own predecessor, the last one is `previous`, and the versions run contiguously to the bootstrap pin
  if (pin.history.length !== pin.version - 1) return { ok: false, failure: 'pin_history_unavailable', detail: `history holds ${pin.history.length} of ${pin.version - 1} ancestors` }
  for (const [index, entry] of pin.history.entries()) {
    if (entry.version !== index + 1) return { ok: false, failure: 'pin_history_unavailable', detail: `history entry ${index + 1} is version ${entry.version}` }
    if (entry.previousDigest !== (index === 0 ? null : pin.history[index - 1]!.digest)) return { ok: false, failure: 'pin_history_unavailable', detail: `history entry ${entry.version} does not follow its predecessor` }
    if (entry.updatedAt > pin.updatedAt) return { ok: false, failure: 'pin_history_unavailable', detail: 'an ancestor is newer than the pin' }
  }
  const lastEntry = pin.history.at(-1)
  if (pin.version === 1 ? lastEntry !== undefined : lastEntry === undefined || lastEntry.version !== pin.version - 1 || lastEntry.digest !== pin.previous!.digest)
    return { ok: false, failure: 'pin_history_unavailable', detail: 'history does not end at previous.digest' }
  if (previous) {
    if (pin.version !== previous.version + 1) return { ok: false, failure: 'pin_stale', detail: `expected version ${previous.version + 1}` }
    if (pin.previous!.digest !== pinDigest(previous)) return { ok: false, failure: 'pin_stale', detail: 'previous.digest does not match the accepted pin' }
  }
  return { ok: true, pin }
}

// -------------------------------------------------------------------------------------------------------------------------------
// Proposals
// -------------------------------------------------------------------------------------------------------------------------------

/** A publisher's signed key-set proposal; it never changes trust by itself. */
export interface TrustUpdate {
  readonly kind: 'trust-update'
  readonly instanceId: string
  readonly publishedAt: string
  readonly keys: { keyId: string; publicKey: string; from: string; until: string | null }[]
  readonly revoked: PinRevocation[]
  readonly signature: string
}
/** A publisher's signed rotation proposal; only the current accepted key may sign it. */
export interface TrustTransition {
  readonly schemaVersion: 1
  readonly kind: 'trust-transition'
  readonly instanceId: string
  readonly issuedAt: string
  readonly expiresAt: string
  readonly transition: {
    readonly from: { keyId: string; generation: number; contentDigest: string }
    readonly next: { keyId: string; generation: number; contentDigest: string | null }
    readonly epochKey: string
  }
  readonly signature: string
}

const proposedKey: Reader<TrustUpdate['keys'][number]> = (value, path) => {
  const record = object(value, path, { keyId: text, publicKey: text, from: timestamp, until: nullable(timestamp) })
  return { keyId: field(record, path, 'keyId', text), publicKey: field(record, path, 'publicKey', text), from: field(record, path, 'from', timestamp),
    until: field(record, path, 'until', nullable(timestamp)) }
}
const trustUpdateReader: Reader<TrustUpdate> = (value, path) => {
  const record = object(value, path, { kind: literal('trust-update'), instanceId: text, publishedAt: timestamp, keys: listOf(proposedKey),
    revoked: listOf(pinRevocation), signature: text })
  return record as unknown as TrustUpdate
}
const transitionReader: Reader<TrustTransition> = (value, path) => {
  const record = object(value, path, {
    schemaVersion: literal(1), kind: literal('trust-transition'), instanceId: text, issuedAt: timestamp, expiresAt: timestamp,
    transition: (v, p) => {
      const inner = object(v, p, {
        from: (w, q) => object(w, q, { keyId: text, generation: integer(0), contentDigest: digest }),
        next: (w, q) => object(w, q, { keyId: text, generation: integer(0), contentDigest: nullable(digest) }),
        epochKey: digest,
      })
      return { from: inner.from, next: inner.next, epochKey: inner.epochKey } as TrustTransition['transition']
    },
    signature: text,
  })
  return record as unknown as TrustTransition
}

/** Splits a raw document: duplicate members are refused before reading, then the strict reader for its `kind`. */
function readDocument<T>(raw: string, read: Reader<T>): { ok: true; document: T; raw: Record<string, unknown> }
  | { ok: false; failure: LifecycleFailure; detail: string } {
  let value: unknown
  try {
    const duplicates = duplicateMembers(raw)
    if (duplicates.length > 0) return { ok: false, failure: 'duplicate_member', detail: `duplicated member ${duplicates[0]!.member} at ${duplicates[0]!.path}` }
    value = JSON.parse(raw.slice(0, firstValueEnd(raw)))
  } catch (error) { return { ok: false, failure: 'invalid_schema', detail: `unreadable document: ${(error as Error).message}` } }
  try { return { ok: true, document: read(value, '$'), raw: value as Record<string, unknown> } }
  catch (error) { return { ok: false, failure: 'invalid_schema', detail: (error as Error).message } }
}

/** `SHA-256(JCS(trust-update without signature))`: the pin's `source.trustUpdate`. */
export const trustUpdateDigest = (update: TrustUpdate): string =>
  jcsDigest({ kind: update.kind, instanceId: update.instanceId, publishedAt: update.publishedAt, keys: update.keys, revoked: update.revoked })
/** `SHA-256(JCS(trust-transition without signature))`: the pin's `source.transition`. */
export const transitionDigest = (transition: TrustTransition): string =>
  jcsDigest((({ signature: _signature, ...body }) => body)(transition))
/** `SHA-256(JCS(announcement without signature))`: replay evidence, not a decision input. */
export const statementDigestOf = (announcement: Record<string, unknown>): string =>
  jcsDigest((({ signature: _signature, ...body }) => body)(announcement))

// -------------------------------------------------------------------------------------------------------------------------------
// State
// -------------------------------------------------------------------------------------------------------------------------------

/** The verifier's per-instance record of what it accepted. */
export interface LifecycleState {
  readonly pinVersion: number
  readonly lastAccepted: {
    readonly generation: number; readonly contentDigest: string; readonly keyId: string; readonly epoch: number
    readonly epochKey: string; readonly transition: string | null; readonly acceptedAt: string; readonly rebootstrap?: boolean
    /** The successor this epoch promoted in its open transition window (018 section 8.3); `null` once the window closed. */
    readonly nextKeyId: string | null
    /** The verifier's local time at the first successful validation of the open transition (018 section 8.1). */
    readonly transitionObservedAt: string | null
    /** The digest of the observed transition, so a re-delivery of the same document is recognised and never restarts the clock. */
    readonly transitionDigest: string | null
  } | null
  readonly seenStatements: { statementDigest: string; firstObservedAt: string }[]
  /** The accepted announcement content, kept so a later transition can bind what A actually holds; absent in a rebootstrap store. */
  readonly content?: Record<string, unknown>
}
const stateReader: Reader<LifecycleState> = (value, path) => {
  const record = object(value, path, {
    pinVersion: integer(1),
    lastAccepted: nullable((v, p) => object(v, p, {
      generation: integer(0), contentDigest: digest, keyId: text, epoch: integer(1), epochKey: digest,
      transition: nullable(digest), acceptedAt: timestamp, rebootstrap: optional((w, q) => w === undefined ? undefined : w === true || fail(q, 'expected true')),
      nextKeyId: nullable(text), transitionObservedAt: optional(timestamp), transitionDigest: optional(nullable(digest)),
    })),
    seenStatements: listOf((v, p) => object(v, p, { statementDigest: digest, firstObservedAt: timestamp })),
    content: optional((v, p) => v === undefined ? undefined : v as Record<string, unknown>),
  })
  return record as unknown as LifecycleState
}
/** A fresh state store for a pin version. */
export const emptyState = (pinVersion: number): LifecycleState => ({ pinVersion, lastAccepted: null, seenStatements: [] })
/** Reads a state store; an absent one is `state_missing`, a malformed one `state_unreadable` (018 section 12). */
export function readState(raw: string | undefined): { ok: true; state: LifecycleState } | { ok: false; failure: LifecycleFailure; detail: string } {
  if (raw === undefined) return { ok: false, failure: 'state_missing', detail: 'no state store; an explicit rebootstrap is required' }
  const read = readDocument(raw, stateReader)
  return read.ok ? { ok: true, state: read.document } : { ok: false, failure: 'state_unreadable', detail: read.detail }
}

// -------------------------------------------------------------------------------------------------------------------------------
// Announcements
// -------------------------------------------------------------------------------------------------------------------------------

/**
 * The #162 content digest over exactly the members #162 knows: an object rebuilt from the `AnnouncementSchema` keys only, so a v1 member
 * (`epoch`) that the schema carries never reaches `announcementContentDigest` and the bytes are #162's.
 */
export function contentDigestOf(announcement: Record<string, unknown>): string {
  return announcementContentDigest(announcement as never)
}
/** `verifyAnnouncementSignature` sees the #162 bytes; v1 members the schema carries but the signed bytes never contain are stripped first. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/** Parses a PEM Ed25519 public key, or the 32 raw bytes encoded as base64url (the #162 trust-key forms). */
function publicKeyOf(value: string) { return Buffer.from(value, 'base64url').length === 32 ? createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(value, 'base64url')]), format: 'der', type: 'spki' }) : createPublicKey(value) }

/** `true` when `publicKey` verifies `signature` over `bytes`; malformed input is `false`, never a throw. */
function verifyBytes(bytes: Buffer, publicKey: string, signature: string): boolean {
  try {
    const raw = Buffer.from(signature, 'base64url')
    if (raw.length !== 64 || raw.toString('base64url') !== signature) return false
    return verifySignature(null, bytes, publicKeyOf(publicKey), raw)
  } catch { return false }
}


/** #162 verifies `JCS(body without signature)`; a v1 `epoch` is outside those bytes, so it is dropped first. */

const verifiesAsSigned = (announcement: Record<string, unknown>, publicKey: string): boolean => {
  const { [SIGNATURE_FIELD]: signature, ...body } = announcement
  return verifyBytes(canonicalBytes({ ...body }), publicKey, String(signature))
}

/** The `epochKey` of one content revision: `SHA-256(domain ‖ 0x00 ‖ JCS(content with epoch))`. */
export function epochKeyOf(announcement: Record<string, unknown>, epoch: number): string {
  const { signature: _signature, issuedAt: _issuedAt, expiresAt: _expiresAt, ...content } = announcement
  return createHash('sha256').update(ANNOUNCEMENT_EPOCH_DOMAIN, 'utf8').update(SEPARATOR)
    .update(canonicalBytes({ ...content, epoch })).digest('hex')
}

/** An effective revocation covers `keyId` at `now`; revocations are append-only and read-time effective. */
const isRevoked = (pin: Pin, keyId: string, now: number): boolean =>
  pin.revoked.some(entry => entry.keyId === keyId && Date.parse(entry.effectiveAt) <= now)

const started = (key: PinKeyRecord, now: number): boolean => Date.parse(key.from) <= now
const ended = (key: PinKeyRecord, now: number): boolean => key.until !== null && now >= Date.parse(key.until)
const usable = (pin: Pin, key: PinKeyRecord, now: number): boolean => started(key, now) && !ended(key, now) && !isRevoked(pin, key.keyId, now)

/** Keys usable at `now`, latest `from` first. */
const usableKeys = (pin: Pin, now: number): PinKeyRecord[] => [...pin.keys]
  .filter(key => usable(pin, key, now))
  .sort((left, right) => Date.parse(left.from) - Date.parse(right.from) || (left.keyId < right.keyId ? -1 : 1))

/** The accepted key that currently signs new content: the latest `from` that is usable at `now`. */
export function currentKey(pin: Pin, now: number): string | undefined {
  return usableKeys(pin, now).at(-1)?.keyId
}

/** One overlapping pair of accepted keys, as 'overlaps' reports it. */
export interface KeyOverlap {
  /** The two accepted keys whose validity overlaps. */
  readonly keyIds: [string, string]
  readonly from: number
  readonly until: number | null
}

/**
 * Every pair of accepted keys whose validity overlaps (018 section 8.1). A pair whose overlap exceeds `OVERLAP_MAX_MS` is `expired`: the
 * successor of the pair (the key that started later) may not publish until the operator accepts the retirement of the other one.
 */
export function overlaps(pin: Pin, now: number): { open: KeyOverlap[]; expired: [string, string][] } {
  const ends = (key: PinKeyRecord): number => Math.min(
    key.until === null ? Number.POSITIVE_INFINITY : Date.parse(key.until),
    pin.revoked.find(entry => entry.keyId === key.keyId) === undefined
      ? Number.POSITIVE_INFINITY
      : Date.parse(pin.revoked.find(entry => entry.keyId === key.keyId)!.effectiveAt),
  )
  const open: KeyOverlap[] = []
  const expired: [string, string][] = []
  for (const [index, left] of pin.keys.entries()) {
    for (const right of pin.keys.slice(index + 1)) {
      const start = Math.max(Date.parse(left.from), Date.parse(right.from))
      const end = Math.min(ends(left), ends(right))
      if (end <= start) continue
      // a missing end is an unbounded overlap: it is expired at any instant after the bound, and never reported as merely open
      const unbounded = !Number.isFinite(end)
      if (!unbounded && end <= now && now - start <= OVERLAP_MAX_MS) continue
      const successor = Date.parse(left.from) >= Date.parse(right.from) ? left.keyId : right.keyId
      const predecessor = successor === left.keyId ? right.keyId : left.keyId
      if (unbounded || end - start > OVERLAP_MAX_MS || now - start > OVERLAP_MAX_MS) { expired.push([predecessor, successor]); continue }
      open.push({ keyIds: [left.keyId, right.keyId], from: start, until: end })
    }
  }
  return { open, expired }
}


/** One announcement decision. `suggested` is inherited from #162: evidence for a human, never authority. */
export interface LifecycleReceipt {
  readonly suggested: boolean
  readonly authorized: false
  readonly decision: 'suggested' | 'idempotent' | 'refused' | 'rollback' | 'conflict' | 'expired' | 'invalid'
  readonly instanceId: string
  readonly keyId?: string
  readonly generation?: number
  readonly contentDigest?: string
  readonly epoch?: number
  readonly freshness: 'current' | 'lagging' | 'stale' | 'unknown'
  readonly trustStatus?: 'active' | 'rotation_pending' | 'rotation_review' | 'lapsed' | 'revoked' | 'expired'
    | 'revocation_pending'
  readonly failure?: LifecycleFailure
  readonly detail?: string
}

/** Inputs of one observation: the accepted pin, the state, and the candidate transition a window may still be waiting for. */
export interface ObservationInput {
  readonly announcement: unknown
  readonly pin: Pin
  readonly state: LifecycleState
  readonly now: number
  readonly transition?: TrustTransition
}

/**
 * Decides one announcement in the fixed order of 018 section 5.3: schema, instance, accepted key, signature, time, publisher binding, scope,
 * then the #162 generation ladder. Refused and idempotent observations never change state.
 */
export function observe(input: ObservationInput): { receipt: LifecycleReceipt; state: LifecycleState } {
  // the document and the state as the caller supplied them; the parser only validates, it never replaces the received members
  return observeValue(input, JSON.parse(JSON.stringify(input.announcement)) as Record<string, unknown>)
}

/** The observation over the received document `value`; it is only read, never rebuilt from a parse result. */
function observeValue(input: ObservationInput, value: Record<string, unknown>): { receipt: LifecycleReceipt; state: LifecycleState } {
  const { pin, now } = input
  // the state is read through its schema, so an unrestored store is never consulted for a decision
  const state: LifecycleState = input.state === undefined ? input.state : (JSON.parse(JSON.stringify(input.state)) as LifecycleState)
    const instanceId = pin.instanceId
  const refuse = (decision: LifecycleReceipt['decision'], failure: LifecycleFailure, detail: string, extra: Partial<LifecycleReceipt> = {}) => ({
    receipt: { suggested: false, authorized: false as const, instanceId, freshness: 'unknown' as const, decision, failure, detail, ...extra }, state })
  // 1. schema: the #162 strict schema (with the optional v1 `epoch`)
  const parsed = parseAnnouncement(value)
  if (!parsed.ok) return refuse('invalid', 'invalid_schema', parsed.detail)
  if (value.epoch !== undefined && !(Number.isInteger(value.epoch) && (value.epoch as number) >= 2))
    return refuse('invalid', 'invalid_schema', 'epoch must be an integer >= 2 when present')
  const keyId = value.keyId as string
  const generation = value.generation as number
  const issuedAt = Date.parse(value.issuedAt as string)
  const expiresAt = Date.parse(value.expiresAt as string)
  const contentDigest = contentDigestOf(value)
  const evidence = { keyId, generation, contentDigest }
  // 2. instance
  if (value.instanceId !== instanceId) return refuse('refused', 'untrusted_instance', `the pin is for ${instanceId}`, evidence)
  // 3. accepted key
  const key = pin.keys.find(record => record.keyId === keyId)
  if (!key) return refuse('refused', 'untrusted_key', `${keyId} is not in the accepted pin`, evidence)
  if (isRevoked(pin, keyId, now)) return refuse('refused', 'revoked_key', `${keyId} is revoked`, evidence)
  if (!started(key, now)) return refuse('refused', 'untrusted_key', `${keyId} starts at ${key.from}`, evidence)
  if (ended(key, now)) return refuse('refused', 'expired_key', `${keyId} ended at ${key.until}`, evidence)
  // 4. signature with the accepted key only
  if (!verifiesAsSigned(parsed.announcement, key.publicKey))
    return refuse('invalid', 'invalid_signature', 'the signature is not valid for the accepted key', evidence)
  // 5. time
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= issuedAt)
    return refuse('invalid', 'invalid_timestamp', 'issuedAt/expiresAt are not a valid interval', evidence)
  if (issuedAt > now + ISSUED_SKEW_MS) return refuse('invalid', 'issued_in_future', 'issuedAt is in the future', evidence)
  if (expiresAt - issuedAt > ANNOUNCEMENT_LIFETIME_MS) return refuse('invalid', 'too_long', 'the lifetime exceeds 24 h', evidence)
  const freshness = expiresAt <= now ? 'stale' : expiresAt - now <= ANNOUNCEMENT_LAGGING_MS ? 'lagging' : 'current'
  if (expiresAt <= now) return refuse('expired', 'expired', 'the announcement has expired', { ...evidence, freshness: 'stale' })
  // the accepted content as A stores it: content members only, signature last, so a transition can bind the same bytes
  const storedContent = (state.content ?? value) as Record<string, unknown>
  const signedRecord = (() => { const { signature: sig, ...members } = storedContent; return { ...members, signature: sig } })()
  // 5b. the overlap bound: once a successor has been accepted while its predecessor stays usable for longer than OVERLAP_MAX_MS, the
  // successor may not publish until the operator retires the predecessor (018 section 8.1)
  if (overlaps(pin, now).expired.some(([, successor]) => successor === keyId))
    return refuse('refused', 'overlap_expired', `${keyId} overlaps an accepted key beyond the 72 h bound`,
      { ...evidence, freshness, trustStatus: 'revocation_pending' })
  // 6. role and rotation window
  // Three operations with distinct authorization (018 section 5.4): a heartbeat of the accepted content (its own key signs it), an ordinary
  // content update (the key of the accepted epoch signs a higher generation, no transition), and a rotation (only the key of the accepted epoch
  // signs the transition, and only its promoted successor signs the revision that closes the window).
  const last = state.lastAccepted
  const transition = input.transition
  const transitionMatchesLast = transition !== undefined && last !== null && keyId === transition.transition.next.keyId
    && transition.transition.from.keyId === last.keyId && transition.transition.from.generation === last.generation
    && transition.transition.from.contentDigest === last.contentDigest
  // The window clock is A's own observation, never the issuer's `issuedAt` (018 section 8.1): the first successful validation records
  // `transitionObservedAt`, and a re-delivery of the same transition finds it already recorded, so grace can be neither reset nor extended.
  const observedAt = transitionMatchesLast ? Date.parse(last!.transitionObservedAt ?? iso(now)) : Number.NaN
  const windowOpen = transitionMatchesLast && now - observedAt <= TRANSITION_GRACE_MS
  const windowStatus: LifecycleReceipt['trustStatus'] = transitionMatchesLast
    ? (now - observedAt <= TRANSITION_GRACE_MS ? 'rotation_pending' : 'lapsed') : 'active'
  // the installed successor of the accepted epoch: once its revision is accepted, only it may sign content until it is itself rotated
  const successor = last?.nextKeyId ?? undefined
  // a heartbeat is exactly the accepted content, signed by the key that published it
  if (last !== null && generation === last.generation && contentDigest === last.contentDigest && keyId === last.keyId)
    return { receipt: { suggested: false, authorized: false, instanceId, decision: 'idempotent', ...evidence, epoch: last.epoch, freshness,
      trustStatus: windowStatus, detail: 'heartbeat of the accepted content' }, state }
  // the successor's revision closes the window; anything else is signed by the installed key, and a window observation with any other
  // signer says nothing about the revision and does not influence its decision
  if (last !== null && !transitionMatchesLast && keyId !== (successor ?? last.keyId))
    return refuse('refused', windowStatus === 'lapsed' ? 'anchor_lapsed' : 'rotation_pending',
      `${keyId} holds no revision authority over the accepted epoch`, { ...evidence, freshness, trustStatus: windowStatus })
  // a late first delivery has already used up its grace: the window never reopens for a transition observed after the fact
  if (transitionMatchesLast && !windowOpen)
    return refuse('refused', 'anchor_lapsed', `the transition was first observed at ${iso(observedAt)} and its grace has elapsed`,
      { ...evidence, freshness, trustStatus: 'lapsed' })
  const rotation = transitionMatchesLast
  const epoch = last === null ? 1 : last.epoch + (rotation ? 1 : 0)
  if (rotation) {
    const transitionDocument = transition!
    const { signature: _signature, issuedAt: _issuedAt, expiresAt: _expiresAt, epoch: _epoch, ...content } = signedRecord
    const accepted = { ...content, signature: signedRecord.signature }
    if (transitionDocument.transition.epochKey !== epochKeyOf(accepted, epoch))
      return refuse('conflict', 'transition_mismatch', 'transition.epochKey does not bind the replaced content', { ...evidence, freshness })
    if (transitionDocument.transition.next.generation !== generation)
      return refuse('conflict', 'transition_mismatch', 'the transition names another generation', { ...evidence, freshness })
  }
  if (last !== null && generation < last.generation)
    return refuse('rollback', 'rollback', `generation ${generation} is older than the accepted ${last.generation}`, { ...evidence, freshness })
  if (last === null && (transition !== undefined || now < Date.parse((pin.keys.find(key => key.keyId === keyId) as PinKeyRecord).from)))
    return refuse('refused', 'rotation_pending', 'there is no accepted content to rotate', { ...evidence, freshness, trustStatus: 'rotation_pending' })
  const nextState: LifecycleState = {
    ...state,
    lastAccepted: { generation, contentDigest, keyId, epoch, epochKey: epochKeyOf(value, epoch),
      transition: rotation ? transitionDigest(transition!) : last?.transition ?? null, acceptedAt: iso(now),
      nextKeyId: rotation ? transition!.transition.next.keyId : last?.nextKeyId ?? null,
      transitionObservedAt: rotation ? iso(observedAt) : last?.transitionObservedAt ?? null,
      transitionDigest: rotation ? transitionDigest(transition!) : last?.transitionDigest ?? null },
    content: { ...value },
  }
  return { receipt: { suggested: true, authorized: false, instanceId, decision: 'suggested', ...evidence, epoch, freshness,
    trustStatus: rotation ? 'rotation_review' : 'active', ...(rotation ? { detail: `rotation accepted, transition first observed at ${iso(observedAt)}` } : {}) }, state: nextState }
}

/**
 * Records the current announcement as the last accepted content after a state loss (018 section 12). Explicit and operator-driven, marked
 * `rebootstrap: true`; it never runs implicitly and grants nothing a fresh observation would not.
 */
export function rebootstrap(pin: Pin, announcement: unknown, now: number): { ok: true; state: LifecycleState } | { ok: false; failure: LifecycleFailure; detail: string } {
  const parsed = parseAnnouncement(announcement)
  if (!parsed.ok) return { ok: false, failure: 'invalid_schema', detail: parsed.detail }
  const value = announcement as Record<string, unknown>
  const key = pin.keys.find(record => record.keyId === value.keyId)
  if (!key || !usable(pin, key, now)) return { ok: false, failure: 'untrusted_key', detail: 'the signer is not an accepted current key' }
  if (!verifiesAsSigned(parsed.announcement, key.publicKey)) return { ok: false, failure: 'invalid_signature', detail: 'the signature is not valid' }
  const epoch = (value.epoch as number | undefined) ?? 1
  return { ok: true, state: { pinVersion: pin.version, lastAccepted: { generation: value.generation as number,
    contentDigest: contentDigestOf(value), keyId: key.keyId, epoch, epochKey: epochKeyOf(value, epoch), transition: null,
    acceptedAt: iso(now), rebootstrap: true }, seenStatements: [] } }
}

// -------------------------------------------------------------------------------------------------------------------------------
// Proposal review and acceptance
// -------------------------------------------------------------------------------------------------------------------------------

/** One proposal receipt: what was checked, against which pin, and what acceptance would change. */
export interface ProposalReceipt {
  readonly kind: 'trust-update' | 'trust-transition'
  readonly acceptable: boolean
  readonly effect: 'add_keys' | 'revoke_key' | 'accept_transition' | 'none'
  readonly checkedAgainst: { readonly version: number; readonly digest: string }
  readonly signer: string
  readonly failure?: LifecycleFailure
  readonly detail?: string
  readonly digest: string
}
/** The review of a proposal batch against one accepted pin. Nothing here mutates the pin. */
export interface ProposalReview {
  readonly receipts: ProposalReceipt[]
  readonly pin: Pin
  readonly nextVersion: number
  readonly newKeys: string[]
  readonly newRevocations: string[]
  /** The accepted key records the proposal would add, exactly as the pin stores them without `acceptedAt`. */
  readonly acceptedKeys: Record<string, Omit<PinKeyRecord, 'acceptedAt'>>
  /** The revocation entries the proposal would append. */
  readonly acceptedRevocations: Record<string, PinRevocation>
  readonly acceptedTransition?: TrustTransition
}

const isTransition = (raw: string): boolean => {
  try { return (JSON.parse(raw.slice(0, firstValueEnd(raw))) as { kind?: unknown }).kind === 'trust-transition' } catch { return false }
}

/** The accepted pin key whose public key verifies the document's signature, if any. */
const signingKey = (pin: Pin, document: TrustTransition | TrustUpdate): string | undefined =>
  pin.keys.find(key => verifiesAsSigned(document as unknown as Record<string, unknown>, key.publicKey))?.keyId
const sameRevocation = (left: PinRevocation, right: PinRevocation): boolean =>
  left.keyId === right.keyId && left.effectiveAt === right.effectiveAt && left.reason === right.reason && left.supersededBy === right.supersededBy

/**
 * Reviews proposals of one instance against the accepted pin (018 section 7.2). Pure: it reads the pin, never writes it, and returns one receipt
 * per proposal plus the effect an acceptance would have. `state` is read-only and may be omitted.
 */
export function verifyProposal(pin: Pin, raws: readonly string[], now: number, state?: LifecycleState): ProposalReview {
  const checkedAgainst = { version: pin.version, digest: pinDigest(pin) }
  const receipts: ProposalReceipt[] = []
  const acceptedKeys: Record<string, Omit<PinKeyRecord, 'acceptedAt'>> = {}
  const acceptedRevocations: Record<string, PinRevocation> = {}
  let acceptedTransition: TrustTransition | undefined
  const current = currentKey(pin, now)
  const receipt = (receipt: Omit<ProposalReceipt, 'checkedAgainst'>) => { receipts.push({ ...receipt, checkedAgainst }); }
  // key-set proposals are reviewed first, so one review may accept a successor and the transition that introduces it
  const ordered = [...raws].sort((left, right) => Number(isTransition(left)) - Number(isTransition(right)))
  for (const raw of ordered) {
    let kind: 'trust-update' | 'trust-transition' = 'trust-update'
    try {
      const peek = JSON.parse(raw.slice(0, firstValueEnd(raw))) as { kind?: unknown }
      if (peek.kind === 'trust-transition') kind = 'trust-transition'
      else if ('transition' in peek) kind = 'trust-transition'
      else if (peek.kind !== undefined && peek.kind !== 'trust-update') {
        receipt({ kind, acceptable: false, effect: 'none', signer: '', digest: sha256(raw), failure: 'invalid_schema', detail: `unknown kind ${String(peek.kind)}` })
        continue
      }
    } catch { /* reported by readDocument */ }
    let parsed = readDocument(raw, kind === 'trust-transition' ? transitionReader : trustUpdateReader)
    // a transition is also recognised by its payload, so a document missing its own kind is still reported as one
    if (!parsed.ok && kind === 'trust-update' && (JSON.parse(raw.slice(0, firstValueEnd(raw))) as { transition?: unknown }).transition !== undefined) {
      kind = 'trust-transition'
      parsed = readDocument(raw, transitionReader)
    }
    if (!parsed.ok) { receipt({ kind, acceptable: false, effect: 'none', signer: '', digest: sha256(raw), failure: parsed.failure, detail: parsed.detail }); continue }
    const document = parsed.document as TrustTransition | TrustUpdate
    const digest = kind === 'trust-transition' ? transitionDigest(document as TrustTransition) : trustUpdateDigest(document as TrustUpdate)
    const base = { kind, digest }
    if (document.instanceId !== pin.instanceId) { receipt({ ...base, acceptable: false, effect: 'none', signer: '', failure: 'untrusted_instance', detail: `the pin is for ${pin.instanceId}` }); continue }
    const signer = signingKey(pin, document)
    if (!signer) { receipt({ ...base, acceptable: false, effect: 'none', signer: '', failure: 'untrusted_key', detail: 'no accepted key verifies the signature' }); continue }
    const signing = pin.keys.find(key => key.keyId === signer)!
    if (!usable(pin, signing, now)) { receipt({ ...base, acceptable: false, effect: 'none', signer, failure: 'expired_key', detail: `${signer} has ended` }); continue }
    if (isRevoked(pin, signer, now)) { receipt({ ...base, acceptable: false, effect: 'none', signer, failure: 'revoked_key', detail: `${signer} is revoked` }); continue }
    if (kind === 'trust-transition') {
      const transition = document as TrustTransition
      if (Date.parse(transition.issuedAt) > now + ISSUED_SKEW_MS) { receipt({ ...base, acceptable: false, effect: 'none', signer, failure: 'issued_in_future' }); continue }
      // one rotation per instance: the promoted key must differ from the signer and from from.keyId
      if (transition.transition.from.keyId !== signer) { receipt({ ...base, acceptable: false, effect: 'none', signer, failure: 'transition_mismatch', detail: 'from.keyId must be the signing key' }); continue }
      if (transition.transition.next.keyId === signer) { receipt({ ...base, acceptable: false, effect: 'none', signer, failure: 'transition_mismatch', detail: 'a transition must promote a different key' }); continue }
      if (signer !== current) { receipt({ ...base, acceptable: false, effect: 'none', signer, failure: 'not_current_key', detail: `${signer} is not the current accepted key (${current ?? 'none'})` }); continue }
      if (acceptedTransition) { receipt({ ...base, acceptable: false, effect: 'none', signer, failure: 'transition_accepted', detail: 'one accepted transition per review' }); continue }
      if (state?.lastAccepted) {
        const from = transition.transition.from
        if (from.keyId !== state.lastAccepted.keyId || from.generation !== state.lastAccepted.generation || from.contentDigest !== state.lastAccepted.contentDigest) {
          receipt({ ...base, acceptable: false, effect: 'none', signer, failure: 'transition_mismatch', detail: 'from does not name the last accepted content' }); continue
        }
      }
      const nextId = transition.transition.next.keyId
      if (!pin.keys.some(key => key.keyId === nextId) && !(nextId in acceptedKeys)) {
        receipt({ ...base, acceptable: false, effect: 'none', signer, failure: 'transition_order', detail: `${nextId} is not in the accepted pin yet` }); continue
      }
      // only the key that owns the accepted epoch may open a window (018 section 8.3)
      if (state?.lastAccepted && signer !== state.lastAccepted.keyId) {
        receipt({ ...base, acceptable: false, effect: 'none', signer, failure: 'not_current_key', detail: `${signer} does not own the accepted epoch` })
        continue
      }
      acceptedTransition = transition
      receipt({ ...base, acceptable: true, effect: 'accept_transition', signer })
      continue
    }
    const update = document as TrustUpdate
    if (Date.parse(update.publishedAt) > now + ISSUED_SKEW_MS) { receipt({ ...base, acceptable: false, effect: 'none', signer, failure: 'issued_in_future' }); continue }
    const problems: { failure: LifecycleFailure; detail: string }[] = []
    const keyIds = new Set<string>()
    const publicKeys = new Set<string>()
    for (const proposed of update.keys) {
      if (keyIds.has(proposed.keyId) || publicKeys.has(proposed.publicKey))
        problems.push({ failure: 'key_set_conflict', detail: `${proposed.keyId} is registered twice or reuses a public key` })
      keyIds.add(proposed.keyId)
      publicKeys.add(proposed.publicKey)
      const accepted = pin.keys.find(key => key.keyId === proposed.keyId)
      if (accepted && (accepted.publicKey !== proposed.publicKey || accepted.from !== proposed.from))
        problems.push({ failure: 'key_set_conflict', detail: `${proposed.keyId} changes an accepted key` })
    }
    for (const key of pin.keys) if (!keyIds.has(key.keyId)) problems.push({ failure: 'key_set_conflict', detail: `${key.keyId} is removed from the pin` })
    for (const entry of pin.revoked) {
      const proposed = update.revoked.find(candidate => candidate.keyId === entry.keyId)
      if (!proposed) problems.push({ failure: 'revocation_conflict', detail: `${entry.keyId} would be unrevoked` })
      else if (!sameRevocation(entry, proposed)) problems.push({ failure: 'revocation_conflict', detail: `${entry.keyId} changes an accepted revocation` })
    }
    if (problems.length > 0) { receipt({ ...base, acceptable: false, effect: 'none', signer, failure: problems[0]!.failure, detail: problems[0]!.detail }); continue }
    // an accepted revocation appears at most once per key in the proposal, and never twice with the same key id
    const revocationIds = new Set<string>()
    for (const entry of update.revoked) {
      if (revocationIds.has(entry.keyId)) { problems.push({ failure: 'revocation_conflict', detail: `${entry.keyId} is revoked twice` }); break }
      revocationIds.add(entry.keyId)
    }
    if (problems.length > 0) { receipt({ ...base, acceptable: false, effect: 'none', signer, failure: problems[0]!.failure, detail: problems[0]!.detail }); continue }
    // the overlap policy (018 section 11): an accepted key stops being accepted only by its own revocation entry, and only once that entry
    // is effective; trimming its validity end to make room for the successor is exactly the "overlap" the policy forbids
    for (const proposed of update.keys) {
      const accepted = pin.keys.find(key => key.keyId === proposed.keyId)
      if (!accepted || accepted.until === proposed.until) continue
      const revokedHere = update.revoked.some(entry => entry.keyId === accepted.keyId)
      if (!revokedHere || Date.parse(proposed.until ?? '') <= Date.parse(update.publishedAt))
        problems.push({ failure: 'key_set_conflict', detail: `${proposed.keyId} changes its validity end without an effective revocation` })
    }
    // an added key may not create an overlap longer than OVERLAP_MAX_MS with any key the pin still accepts (018 section 8.1)
    for (const proposed of update.keys.filter(key => !pin.keys.some(accepted => accepted.keyId === key.keyId))) {
      for (const accepted of pin.keys) {
        if (accepted.until !== null && Date.parse(accepted.until) <= Date.parse(proposed.from)) continue
        const unbounded = accepted.until === null
        if ((unbounded || Date.parse(accepted.until) - Date.parse(proposed.from) > OVERLAP_MAX_MS))
          problems.push({ failure: 'overlap_unbounded', detail: `${proposed.keyId} overlaps ${accepted.keyId} for more than 72 h` })
      }
    }
    const added = update.keys.filter(key => !pin.keys.some(accepted => accepted.keyId === key.keyId))
    const newRevocations = update.revoked.filter(entry => !pin.revoked.some(accepted => accepted.keyId === entry.keyId))
    for (const key of added) acceptedKeys[key.keyId] = { keyId: key.keyId, publicKey: key.publicKey, from: key.from, until: key.until }
    for (const entry of newRevocations) acceptedRevocations[entry.keyId] = entry
    if (added.length === 0 && newRevocations.length === 0) {
      receipt({ ...base, acceptable: true, effect: 'none', signer, failure: 'already_accepted', detail: 'the pin already contains this key set and these revocations' })
      continue
    }
    receipt({ ...base, acceptable: true, effect: added.length > 0 ? 'add_keys' : 'revoke_key', signer })
  }
  return { receipts, pin, nextVersion: pin.version + 1, newKeys: Object.keys(acceptedKeys), newRevocations: Object.keys(acceptedRevocations),
    acceptedKeys, acceptedRevocations, ...(acceptedTransition ? { acceptedTransition } : {}) }
}

/**
 * Applies an acceptable review to a new pin version: the operator's acceptance (018 section 7). `source.trustUpdate` names the accepted trust
 * update and `source.transition` the accepted transition; both are recorded in the pin so a later reviewer sees what the pin was built from.
 */
export function accept(review: ProposalReview, now: number, source: { trustUpdate?: string; transition?: string } = {}): { ok: true; pin: Pin }
  | { ok: false; failure: LifecycleFailure; detail: string } {
  const { pin } = review
  const rejected = review.receipts.find(entry => !entry.acceptable)
  if (rejected) return { ok: false, failure: rejected.failure!, detail: rejected.detail ?? 'the proposal is not acceptable' }
  const update = review.receipts.find(entry => entry.kind === 'trust-update' && entry.effect !== 'none' && entry.acceptable)
  const transition = review.acceptedTransition ? transitionDigest(review.acceptedTransition) : undefined
  if (source.transition !== undefined && source.transition !== transition)
    return { ok: false, failure: 'transition_order', detail: 'the recorded transition is not the accepted one' }
  if (update && source.trustUpdate !== undefined && source.trustUpdate !== update.digest)
    return { ok: false, failure: 'pin_invalid', detail: 'the recorded trust update is not the accepted one' }
  const keys = [...pin.keys.map(key => ({ ...key }))]
  for (const keyId of review.newKeys) {
    if (keys.some(key => key.keyId === keyId)) return { ok: false, failure: 'key_set_conflict', detail: `${keyId} is already accepted` }
    keys.push({ ...review.acceptedKeys[keyId]!, acceptedAt: iso(now) })
  }
  const revoked = [...pin.revoked]
  for (const keyId of review.newRevocations) {
    const entry = review.acceptedRevocations[keyId]
    if (!entry) return { ok: false, failure: 'revocation_conflict', detail: `${keyId} has no accepted revocation` }
    revoked.push(entry)
  }
  if (keys.length === pin.keys.length && revoked.length === pin.revoked.length && transition === undefined) return { ok: true, pin }
  const trustUpdate = update?.digest ?? pin.source?.trustUpdate
  if (!trustUpdate) return { ok: false, failure: 'pin_invalid', detail: 'an accepted change must name its trust update' }
  // members in the pin's own order, so the accepted document has one canonical shape; the replaced pin becomes the newest ancestor
  const next: Pin = { schemaVersion: 1, kind: 'federation-pin', instanceId: pin.instanceId, scope: pin.scope, version: pin.version + 1,
    updatedAt: iso(now), keys, revoked, previous: { version: pin.version, digest: pinDigest(pin) },
    source: { trustUpdate, ...(transition ? { transition } : {}) },
    history: [...pin.history, { version: pin.version, digest: pinDigest(pin), updatedAt: pin.updatedAt, previousDigest: pin.previous?.digest ?? null }] }
  return { ok: true, pin: next }
}

// -------------------------------------------------------------------------------------------------------------------------------
// Alerts: a projection of freshness and trust status, never a decision input (018 section 6)
// -------------------------------------------------------------------------------------------------------------------------------

/** The alert kinds of 018 section 6. */
export type LifecycleAlert = 'announcement_lagging' | 'announcement_stale' | 'anchor_expiring' | 'transition_proposed'
  | 'transition_effective' | 'anchor_lapsed' | 'anchor_expired' | 'key_revoked'

/**
 * Projects the alerts for one instance evaluation. `emitted` lists the alerts the watch already raised for the current episode, so the caller
 * emits one alert per transition; liveness is never claimed by this projection.
 */
export function alertsFor(freshness: LifecycleReceipt['freshness'], status: NonNullable<LifecycleReceipt['trustStatus']>,
  emitted: ReadonlySet<string> = new Set()): LifecycleAlert[] {
  const alerts: LifecycleAlert[] = []
  const add = (alert: LifecycleAlert) => { if (!emitted.has(alert)) alerts.push(alert) }
  if (freshness === 'lagging') add('announcement_lagging')
  if (freshness === 'stale') add('announcement_stale')
  if (status === 'rotation_pending') add('transition_proposed')
  if (status === 'rotation_review') add('transition_effective')
  if (status === 'revocation_pending') add('overlap_expired')
  if (status === 'lapsed') add('anchor_lapsed')
  if (status === 'expired') add('anchor_expired')
  if (status === 'revoked') add('key_revoked')
  return alerts
}
