/**
 * The document half of the federation trust lifecycle v1 (#171 decision; implementation slices #179 and #180).
 *
 * Three strict documents live here, and reading them never changes trust:
 *
 * - `federation-pin` — the operator-owned, versioned, digested trust artifact. It is the only authority: the key set, the append-only revocations,
 *   the scope and the digest chain back to the bootstrap pin. It carries no signature of its own: `assertedBy` is the publisher and `acceptedBy`
 *   the operator, and a pin that mixed them would claim an authority the artifact does not carry.
 * - `trust-update` — a publisher's signed proposal of a complete key set and appended revocations. It never changes trust by itself.
 * - `trust-transition` — a publisher's signed proposal that the current key starts replacing another key; the promoted successor signs the revision
 *   that closes the window.
 *
 * `verifyProposal` reviews such proposals against an accepted pin and returns one receipt per proposal plus the effect an acceptance would have; it
 * mutates neither the pin nor the documents. `acceptPin` (#180) is the only function here that turns a reviewed proposal into a new pin version: it
 * builds the successor pin and its state, and returns it without touching any file — persisting it, the rebootstrap witness and the CLI belong to
 * the caller and to #181. Nothing here is wired into the plugin.
 *
 * The #162 construction is imported, never re-implemented: `parseAnnouncement` and `verifyAnnouncementSignature` keep the announcement schema, the
 * signed bytes and `contentDigest` byte-identical (018 section 9, design review P0-1). `trust-update` and `trust-transition` are sibling documents
 * over the same RFC 8785/Ed25519 rules, and a #162 verifier that sees one rejects it fail-closed.
 *
 * Conventions this module follows and states rather than hides:
 *
 * - raw text is read through [`duplicateMembers`](./dupjson.ts) first, so a repeated member name is refused before `JSON.parse` keeps one of the
 *   values; only then does Zod enforce the strict schema;
 * - every timestamp is an ISO-8601 UTC instant with millisecond precision, and an instant is compared as milliseconds since the epoch;
 * - a public key is an Ed25519 key as PEM or as 32 raw bytes in unpadded base64url; unusable key material is a refusal, never a throw;
 * - a refusal is a stable code from `TrustFailure` plus one sentence of `detail`; nothing here throws for a bad document.
 */
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto'
import { z } from 'zod'
import { canonicalBytes, canonicalJson } from '../packs/jcs.ts'
import { announcementEpochKey } from './announcement.ts'
import { duplicateMembers } from './dupjson.ts'
import type { FederationInstanceState } from './state.ts'

/** The schema version of the `federation-pin` document this module reads. */
export const PIN_SCHEMA_VERSION = 1 as const
/** The schema version of the `trust-transition` document this module reads. */
export const TRANSITION_SCHEMA_VERSION = 1 as const
/** Tolerated clock skew for a signed `issuedAt` or `publishedAt`. */
export const ISSUED_SKEW_MS = 5 * 60 * 1000
/** The hard bound on the overlap of two accepted keys (018 section 8.1), independent of the transition window. */
export const OVERLAP_MAX_MS = 72 * 60 * 60 * 1000

/**
 * The refusal vocabulary of this slice: #162's announcement codes plus the pin, proposal and attribution codes of 018. It is its own evidence; a
 * refusal is never only a thrown message.
 */
export type TrustFailure =
  // document reading
  | 'invalid_schema' | 'duplicate_member'
  // attribution: who may assert, which key may act
  | 'untrusted_instance' | 'untrusted_key' | 'revoked_key' | 'expired_key' | 'issued_in_future'
  // the pin as an artifact
  | 'pin_invalid' | 'pin_stale' | 'pin_history_unavailable' | 'pin_rollback' | 'pin_duplicate'
  // proposals
  | 'key_set_conflict' | 'revocation_conflict' | 'overlap_unbounded' | 'transition_order' | 'transition_mismatch'
  | 'transition_accepted' | 'not_current_key' | 'not_epoch_owner' | 'state_missing' | 'already_accepted' | 'stale_proposal'
  // acceptance: the reviewed proposal against the accepted pin and its state
  | 'pin_changed' | 'nothing_to_accept' | 'state_unreadable'
  // the rebootstrap witness (018 section 12.3)
  | 'witness_mismatch' | 'witness_duplicate' | 'witness_expired' | 'witness_in_future' | 'witness_invalid' | 'witness_revoked'
  | 'rebootstrap_refused'

/** A refusal: a stable code and one sentence naming what was refused. */
export interface TrustRefusal {
  readonly ok: false
  readonly failure: TrustFailure
  readonly detail: string
}

/** The result of a successful read. */
export type TrustRead<T> = ({ ok: true } & T) | TrustRefusal

const ok = <T extends object>(value: T): { ok: true } & T => ({ ok: true, ...value })
const refuse = (failure: TrustFailure, detail: string): TrustRefusal => ({ ok: false, failure, detail })

// -------------------------------------------------------------------------------------------------------------------------------
// Structural readers shared by every document below.
// -------------------------------------------------------------------------------------------------------------------------------

/** An ISO-8601 UTC instant with millisecond precision, the only timestamp form trust documents accept. */
const Timestamp = z.string().refine(value => {
  const millis = Date.parse(value)
  return Number.isFinite(millis) && new Date(millis).toISOString() === value
}, 'Use an ISO-8601 UTC timestamp with millisecond precision')

const Digest = z.string().regex(/^[0-9a-f]{64}$/, 'Use a lowercase hex SHA-256 digest')
const Identifier = z.string().refine(value => value.trim().length > 0 && value.length <= 120, 'Use 1 to 120 characters')
const Repository = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Use owner/name')

/** A declared scope: at least one included repository, and an optional exclusion list of the same shape as #162's. */
export const PinScopeSchema = z.object({
  include: z.array(Repository).min(1),
  exclude: z.array(Repository),
}).strict()
export type PinScope = z.infer<typeof PinScopeSchema>

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/** A usable Ed25519 key, or `undefined` when the value is neither PEM nor exactly 32 unpadded base64url bytes. */
function ed25519Key(value: string): ReturnType<typeof createPublicKey> | undefined {
  try {
    if (value.includes('-----BEGIN PUBLIC KEY-----')) {
      const key = createPublicKey(value)
      return key.asymmetricKeyType === 'ed25519' ? key : undefined
    }
    const raw = Buffer.from(value, 'base64url')
    if (raw.length !== 32 || raw.toString('base64url') !== value) return undefined
    return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
  } catch { return undefined }
}

/**
 * The identity of a public key: its 32 raw Ed25519 bytes in base64url, whatever encoding the document used. PEM and raw base64url for the same
 * key answer the same string, so two entries that name one key under two spellings are one key, not two.
 */
function keyMaterial(value: string): string | undefined {
  const key = ed25519Key(value)
  if (key === undefined) return undefined
  return key.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url')
}

/** A public key in canonical form — its 32 raw bytes in base64url — or `undefined` when unusable. */
export function canonicalPublicKey(value: string): string | undefined {
  return keyMaterial(value)
}

const PublicKey = z.string().refine(value => canonicalPublicKey(value) !== undefined,
  'Use an Ed25519 public key: PEM, or 32 raw bytes in base64url')

/** The first Zod issues, as one sentence with their paths. */
const describeIssues = (error: z.ZodError): string => error.issues.slice(0, 3)
  .map(issue => `${issue.path.join('.') || 'document'}: ${issue.message}`).join('; ')

/**
 * Reads one raw document: duplicate members on decoded names first, then exactly one JSON value, then the strict schema. The schema runs only after
 * both structural gates pass, so no reader ever sees a value `JSON.parse` produced from a document that repeated a member name and a trailing
 * second document is a syntax refusal rather than a silent prefix read.
 */
function readDocument<T>(raw: string, schema: z.ZodType<T>): TrustRead<{ document: T }> {
  let duplicates
  try { duplicates = duplicateMembers(raw) } catch (error) { return refuse('invalid_schema', `unreadable document: ${(error as Error).message}`) }
  if (duplicates.length > 0) return refuse('duplicate_member', `repeated member ${duplicates[0]!.member} at ${duplicates[0]!.path}`)
  let value: unknown
  try { value = JSON.parse(raw) } catch (error) { return refuse('invalid_schema', `unreadable document: ${(error as Error).message}`) }
  const parsed = schema.safeParse(value)
  return parsed.success ? ok({ document: parsed.data }) : refuse('invalid_schema', describeIssues(parsed.error))
}

const sha256 = (value: unknown): string => createHash('sha256').update(canonicalBytes(value)).digest('hex')
const earliest = (instants: readonly string[]): number =>
  instants.reduce((lowest, instant) => Math.min(lowest, Date.parse(instant)), Number.POSITIVE_INFINITY)

// -------------------------------------------------------------------------------------------------------------------------------
// The accepted pin.
// -------------------------------------------------------------------------------------------------------------------------------

/** One accepted key: when it may sign (`from`), when it stops (`until` or an effective revocation), and when the operator accepted it. */
export const PinKeySchema = z.object({
  keyId: Identifier,
  publicKey: PublicKey,
  from: Timestamp,
  until: Timestamp.nullable(),
  acceptedAt: Timestamp,
}).strict()
export type PinKey = z.infer<typeof PinKeySchema>

/** One accepted revocation. `effectiveAt` ends the key's ability to sign new content; it never rewrites what was already accepted. */
export const RevocationSchema = z.object({
  keyId: Identifier,
  effectiveAt: Timestamp,
  reason: z.enum(['rotation', 'retired', 'other']),
  supersededBy: Identifier.optional(),
}).strict()
export type Revocation = z.infer<typeof RevocationSchema>

/** One retained ancestor of the accepted pin: its version, its digest and the digest of its own predecessor. */
export const PinHistoryEntrySchema = z.object({
  version: z.number().int().min(1),
  digest: Digest,
  updatedAt: Timestamp,
  previousDigest: Digest.nullable(),
}).strict()
export type PinHistoryEntry = z.infer<typeof PinHistoryEntrySchema>

/** One accepted proposal the pin records as its source. */
export const PinSourceSchema = z.object({
  trustUpdate: Digest,
  transition: Digest.optional(),
}).strict()
export type PinSource = z.infer<typeof PinSourceSchema>

/** The complete, strict `federation-pin` document. Unknown members are refused: a pin is read whole or not at all. */
export const PinSchema = z.object({
  schemaVersion: z.literal(PIN_SCHEMA_VERSION),
  kind: z.literal('federation-pin'),
  instanceId: Identifier,
  scope: PinScopeSchema,
  version: z.number().int().min(1),
  updatedAt: Timestamp,
  keys: z.array(PinKeySchema).min(1),
  revoked: z.array(RevocationSchema),
  previous: z.object({ version: z.number().int().min(1), digest: Digest }).strict().nullable(),
  source: PinSourceSchema.nullable(),
  history: z.array(PinHistoryEntrySchema),
}).strict()
export type Pin = z.infer<typeof PinSchema>

/** How a pin is checked when it is read; both bounds name an artifact the caller already holds. */
export interface ReadPinOptions {
  /** The accepted pin whose successor `value` claims to be; omitted when a pin is read for the first time. */
  readonly previous?: Pin
  /** The highest pin version the state store has seen; a pin below it is a rewound artifact (`pin_rollback`). */
  readonly lastAcceptedVersion?: number
}

/** `SHA-256(JCS(pin))` over the whole pin, including `version`, `updatedAt` and `source`. */
export const pinDigest = (pin: Pin): string => sha256(pin)

/** `true` when an effective revocation covers `keyId` at `now`; revocations are append-only and read-time effective. */
export const isRevoked = (pin: Pin, keyId: string, instant: number): boolean =>
  pin.revoked.some(entry => entry.keyId === keyId && Date.parse(entry.effectiveAt) <= instant)

/** `true` from a key's `from` instant, inclusive. */
const started = (key: PinKey, instant: number): boolean => Date.parse(key.from) <= instant
/** `true` from a key's `until` instant, inclusive: the boundary instant belongs to the end of validity. */
const ended = (key: PinKey, instant: number): boolean => key.until !== null && instant >= Date.parse(key.until)
/** The key is accepted at `now`: started, not ended and not effectively revoked (018 section 12.3's witness condition, and 5.1's `accepted`). */
export const isAccepted = (pin: Pin, key: PinKey, instant: number): boolean =>
  started(key, instant) && !ended(key, instant) && !isRevoked(pin, key.keyId, instant)

/** The key may sign at `now`: accepted at `now` and within its own validity, which `isAccepted` already states. */
export const isUsable = isAccepted

/** The keys usable at `instant`, in accepted order. */
export const usableKeys = (pin: Pin, instant: number): PinKey[] => pin.keys.filter(key => isAccepted(pin, key, instant))

/**
 * The current key of the pin: the usable key with the latest boundary start (the later `keyId` breaking an exact tie). The pin refuses two keys
 * starting at one instant, so the answer is unique, and it is computed without relying on the order of the `keys` array. Being current is
 * necessary but not sufficient to sign new content; which key holds revision authority is decided per epoch by the verification slice.
 */
export function currentKey(pin: Pin, instant: number): string | undefined {
  let current: PinKey | undefined
  for (const key of usableKeys(pin, instant)) {
    if (current === undefined) { current = key; continue }
    const start = Date.parse(key.from) - Date.parse(current.from)
    if (start > 0 || (start === 0 && key.keyId > current.keyId)) current = key
  }
  return current?.keyId
}

/** The instant a key stops being usable: its `until`, its earliest effective revocation, or never. */
const validityEnd = (pin: Pin, key: PinKey): number => Math.min(
  key.until === null ? Number.POSITIVE_INFINITY : Date.parse(key.until),
  earliest(pin.revoked.filter(entry => entry.keyId === key.keyId).map(entry => entry.effectiveAt)),
)

/** One pair of accepted keys whose validity overlaps, as `overlaps` reports it. */
export interface KeyOverlap {
  readonly keyIds: [string, string]
  /** The first instant both keys are usable. */
  readonly from: number
  /** The first instant the overlap ends. */
  readonly until: number
}

/**
 * Every pair of accepted keys whose validity overlaps, and every pair whose overlap is beyond `OVERLAP_MAX_MS` (018 sections 8.1 and 11).
 *
 * A pair is `expired` when its overlap would run longer than the bound or has no end at all, or when it has already lasted longer than the bound at
 * `now` without ending; the later key of such a pair is its successor, which may not publish until the predecessor is retired. A bounded overlap
 * that stays inside the bound while it runs is `open`: that is the make-before-break handover, not an error.
 */
export function overlaps(pin: Pin, instant: number): { open: KeyOverlap[]; expired: [predecessor: string, successor: string][] } {
  const open: KeyOverlap[] = []
  const expired: [string, string][] = []
  for (const [index, left] of pin.keys.entries()) {
    for (const right of pin.keys.slice(index + 1)) {
      const start = Math.max(Date.parse(left.from), Date.parse(right.from))
      const end = Math.min(validityEnd(pin, left), validityEnd(pin, right))
      if (end <= start) continue
      const successor = Date.parse(left.from) >= Date.parse(right.from) ? left.keyId : right.keyId
      const predecessor = successor === left.keyId ? right.keyId : left.keyId
      const unbounded = !Number.isFinite(end)
      if (unbounded || end - start > OVERLAP_MAX_MS || (instant - start > OVERLAP_MAX_MS && instant < end)) expired.push([predecessor, successor])
      else if (instant < end) open.push({ keyIds: [left.keyId, right.keyId], from: start, until: end })
    }
  }
  return { open, expired }
}

/**
 * Validates the retained digest chain of a pin (018 section 12.2). It proves digest-chain consistency, not historical contents: a digest cannot be
 * recomputed from a digest, so an ancestor's key set is the claim of the pin that names it (open question OS-7). A missing, short, out-of-order or
 * rewound chain fails closed as `pin_history_unavailable` and is never repaired from `previous` alone.
 */
function checkChain(pin: Pin): TrustRefusal | undefined {
  if (pin.version === 1) {
    if (pin.history.length > 0) return refuse('pin_history_unavailable', 'a bootstrap pin has an empty history')
    if (pin.previous !== null) return refuse('pin_invalid', 'a bootstrap pin has no previous pin')
    if (pin.source !== null) return refuse('pin_invalid', 'a bootstrap pin has no source')
    return undefined
  }
  if (pin.previous === null || pin.previous.version !== pin.version - 1)
    return refuse('pin_invalid', 'previous.version must be version - 1')
  if (pin.history.length !== pin.version - 1)
    return refuse('pin_history_unavailable', `history holds ${pin.history.length} of ${pin.version - 1} ancestors`)
  for (const [index, entry] of pin.history.entries()) {
    if (entry.version !== index + 1) return refuse('pin_history_unavailable', `history entry ${index + 1} is version ${entry.version}`)
    const expected = index === 0 ? null : pin.history[index - 1]!.digest
    if (entry.previousDigest !== expected) return refuse('pin_history_unavailable', `history entry ${entry.version} does not follow its predecessor`)
    if (Date.parse(entry.updatedAt) > Date.parse(pin.updatedAt)) return refuse('pin_history_unavailable', `history entry ${entry.version} is newer than the pin`)
  }
  const last = pin.history.at(-1)!
  if (last.digest !== pin.previous.digest || last.version !== pin.previous.version)
    return refuse('pin_history_unavailable', 'history does not end at previous.digest')
  return undefined
}

/**
 * The semantic checks a strict schema cannot express: unique `keyId`, `publicKey` and `from`; a `from` consistent with `acceptedAt`; a revocation
 * that only covers accepted keys, at or after their `from` and `acceptedAt`, at most once per key and sorted by `(keyId, effectiveAt)`.
 */
function checkSemantics(pin: Pin): TrustRefusal | undefined {
  const keyIds = new Set<string>()
  const publicKeys = new Set<string>()
  const starts = new Set<string>()
  for (const key of pin.keys) {
    if (keyIds.has(key.keyId)) return refuse('pin_invalid', `${key.keyId} appears twice`)
    keyIds.add(key.keyId)
    const material = keyMaterial(key.publicKey)!
    if (publicKeys.has(material)) return refuse('pin_invalid', 'one public key is registered under two keyIds')
    publicKeys.add(material)
    if (starts.has(key.from)) return refuse('pin_invalid', `two keys start at ${key.from}, so no key is uniquely current`)
    starts.add(key.from)
    if (Date.parse(key.from) > Date.parse(key.acceptedAt)) return refuse('pin_invalid', `${key.keyId} starts at ${key.from}, after it was accepted at ${key.acceptedAt}`)
    if (key.until !== null && Date.parse(key.until) <= Date.parse(key.from)) return refuse('pin_invalid', `${key.keyId} ends before it starts`)
    for (const entry of pin.revoked.filter(candidate => candidate.keyId === key.keyId)) {
      if (Date.parse(entry.effectiveAt) < Date.parse(key.from)) return refuse('pin_invalid', `${key.keyId} is revoked before it starts`)
      // a revocation effective before the operator accepted the key would rewrite what was already accepted (018 section 10)
      if (Date.parse(entry.effectiveAt) < Date.parse(key.acceptedAt)) return refuse('pin_invalid', `${key.keyId} is revoked before it was accepted`)
      if (entry.supersededBy === key.keyId) return refuse('pin_invalid', `${key.keyId} cannot supersede itself`)
    }
  }
  for (const entry of pin.revoked) if (!keyIds.has(entry.keyId)) return refuse('pin_invalid', `the revocations name ${entry.keyId}, which is not an accepted key`)
  for (const [index, entry] of pin.revoked.entries()) {
    const earlier = pin.revoked.slice(0, index)
    if (earlier.some(candidate => candidate.keyId === entry.keyId)) return refuse('pin_invalid', `${entry.keyId} is revoked twice`)
    const previous = earlier.at(-1)
    if (previous && (previous.keyId > entry.keyId
      || (previous.keyId === entry.keyId && previous.effectiveAt > entry.effectiveAt)))
      return refuse('pin_invalid', 'revocations are not sorted by (keyId, effectiveAt)')
  }
  return undefined
}

/**
 * Reads an accepted pin (018 sections 4, 12.1 and 12.2): duplicate members, strict schema, chain shape, then semantics. `options.previous` binds the
 * pin to the accepted pin it claims to replace (`pin_stale`) and refuses one that goes backwards in time; `options.lastAcceptedVersion` refuses a pin
 * behind what the state store saw (`pin_rollback`). A pin that fails is refused, never repaired.
 */
export function readPin(value: string | unknown, options: ReadPinOptions = {}): TrustRead<{ pin: Pin }> {
  let pin: Pin
  if (typeof value === 'string') {
    const read = readDocument(value, PinSchema)
    if (!read.ok) return read.failure === 'invalid_schema' || read.failure === 'duplicate_member' ? refuse('pin_invalid', read.detail) : read
    pin = read.document
  } else {
    const parsed = PinSchema.safeParse(value)
    if (!parsed.success) return refuse('pin_invalid', describeIssues(parsed.error))
    pin = parsed.data
  }
  const chain = checkChain(pin)
  if (chain) return chain
  const semantic = checkSemantics(pin)
  if (semantic) return semantic
  // the accepted keys of one pin may share at most OVERLAP_MAX_MS: a longer overlap is a pin no publisher could have produced acceptably, and it
  // holds for a bootstrap pin too, which has no acceptance to check it
  if (overlaps(pin, Date.parse(pin.updatedAt)).expired.length > 0)
    return refuse('pin_invalid', `two accepted keys overlap beyond the ${OVERLAP_MAX_MS / 3_600_000} h bound`)
  const previous = options.previous
  if (previous) {
    if (pin.version !== previous.version + 1) return refuse('pin_stale', `pin version ${pin.version} does not replace version ${previous.version}`)
    if (pin.previous!.digest !== pinDigest(previous)) return refuse('pin_stale', 'previous.digest does not match the accepted pin')
    if (Date.parse(pin.updatedAt) < Date.parse(previous.updatedAt)) return refuse('pin_stale', 'the pin is older than the one it replaces')
  }
  if (options.lastAcceptedVersion !== undefined && pin.version < options.lastAcceptedVersion)
    return refuse('pin_rollback', `pin version ${pin.version} is behind the accepted version ${options.lastAcceptedVersion}`)
  return ok({ pin })
}

/** The instance a readable pin names, whether or not the rest of it is valid; `undefined` when even that cannot be read. */
const instanceOf = (text: string): string | undefined => {
  try { const value = JSON.parse(text) as { instanceId?: unknown }; return typeof value.instanceId === 'string' ? value.instanceId : undefined }
  catch { return undefined }
}

/**
 * Reads the pin directory of one instance (018 section 11): each file is read and validated on its own, so a corrupt file is reported for itself;
 * then two different files that pin one instance are `pin_duplicate`. A byte-identical copy collapses into the first file, which is a convenience
 * and not a trust rule. A file whose instance is not `instanceId` is refused, so one directory cannot silently mix instances.
 */
export function readPinDirectory(files: readonly { readonly name: string; readonly text: string }[], instanceId: string,
  options: ReadPinOptions = {}): TrustRead<{ pin: Pin; file: string; duplicates: number }> {
  let found: { pin: Pin; file: string; hash: string } | undefined
  let duplicates = 0
  for (const file of files) {
    const named = instanceOf(file.text)
    if (named !== instanceId) return refuse('pin_invalid', `${file.name} pins ${named ?? 'nothing readable'}, not ${instanceId}`)
    const read = readPin(file.text)
    if (!read.ok) return refuse(read.failure, `${file.name}: ${read.detail}`)
    const hash = sha256(file.text)
    if (found === undefined) { found = { pin: read.pin, file: file.name, hash }; continue }
    if (hash === found.hash) { duplicates += 1; continue }
    return refuse('pin_duplicate', `${file.name} and ${found.file} are two different pins for ${instanceId}; keep one accepted pin per instance`)
  }
  if (!found) return refuse('pin_invalid', `no pin for ${instanceId}`)
  const checked = readPin(found.pin, options)
  return checked.ok ? ok({ pin: checked.pin, file: found.file, duplicates }) : checked
}

// -------------------------------------------------------------------------------------------------------------------------------
// Proposals: `trust-update` and `trust-transition`.
// -------------------------------------------------------------------------------------------------------------------------------

/** A key as a publisher proposes it; the pin stores it with `acceptedAt` added at acceptance. */
export const ProposedKeySchema = z.object({
  keyId: Identifier,
  publicKey: PublicKey,
  from: Timestamp,
  until: Timestamp.nullable(),
}).strict()
export type ProposedKey = z.infer<typeof ProposedKeySchema>

/** The strict `trust-update`: the complete proposed key set and the appended revocations, signed by an accepted key. */
export const TrustUpdateSchema = z.object({
  kind: z.literal('trust-update'),
  instanceId: Identifier,
  publishedAt: Timestamp,
  keys: z.array(ProposedKeySchema).min(1),
  revoked: z.array(RevocationSchema),
  signature: z.string().min(1),
}).strict()
export type TrustUpdate = z.infer<typeof TrustUpdateSchema>

/** A transition's binding: the replaced content and the successor at the epoch the revision will carry. */
export const TransitionBindingSchema = z.object({
  from: z.object({ keyId: Identifier, generation: z.number().int().nonnegative(), contentDigest: Digest }).strict(),
  next: z.object({ keyId: Identifier, generation: z.number().int().nonnegative(), contentDigest: Digest.nullable() }).strict(),
  epochKey: Digest,
}).strict()
export type TransitionBinding = z.infer<typeof TransitionBindingSchema>

/** The strict `trust-transition`: only the accepted epoch's key may sign it, and it may only promote another key. */
export const TrustTransitionSchema = z.object({
  schemaVersion: z.literal(TRANSITION_SCHEMA_VERSION),
  kind: z.literal('trust-transition'),
  instanceId: Identifier,
  issuedAt: Timestamp,
  expiresAt: Timestamp,
  transition: TransitionBindingSchema,
  signature: z.string().min(1),
}).strict()
export type TrustTransition = z.infer<typeof TrustTransitionSchema>

/** A reviewed proposal: either sibling document. */
export type TrustDocument = TrustUpdate | TrustTransition

/** The signing bytes of a proposal: `JCS(document without signature)`, the same construction #162 signs an announcement with. */
export function documentSignatureBytes(document: TrustDocument): Buffer {
  const { signature: _signature, ...body } = document
  return canonicalBytes(body)
}

/** `SHA-256(JCS(trust-update without signature))`, what a pin records in `source.trustUpdate`. No domain prefix, so an earlier digest stays comparable. */
export const trustUpdateDigest = (update: TrustUpdate): string => sha256((({ signature: _signature, ...body }) => body)(update))
/** `SHA-256(JCS(trust-transition without signature))`, what a pin records in `source.transition`. */
export const transitionDigest = (transition: TrustTransition): string => sha256((({ signature: _signature, ...body }) => body)(transition))

/** `true` when `publicKey` verifies the document's signature over [`documentSignatureBytes`]. Unusable input is `false`, never a throw. */
export function verifyDocumentSignature(document: TrustDocument, publicKey: string): boolean {
  const key = ed25519Key(publicKey)
  if (key === undefined) return false
  try {
    const raw = Buffer.from(document.signature, 'base64url')
    if (raw.length !== 64 || raw.toString('base64url') !== document.signature) return false
    return verifySignature(null, documentSignatureBytes(document), key, raw)
  } catch { return false }
}

/** The kind a raw proposal declares, or `undefined` when the text holds no object with a known `kind`. */
export function documentKind(raw: string): 'trust-update' | 'trust-transition' | undefined {
  try {
    const value = JSON.parse(raw) as { kind?: unknown } | null
    return value?.kind === 'trust-update' || value?.kind === 'trust-transition' ? value.kind : undefined
  } catch { return undefined }
}

/** What the verifier last accepted for the instance; the only content a transition's `from` may name. */
export interface AcceptedContent {
  readonly keyId: string
  readonly generation: number
  readonly contentDigest: string
  readonly epoch: number
  /** The `epochKey` the accepted epoch is bound to; a transition that introduces the next epoch must name it. */
  readonly epochKey?: string
  /** The successor an accepted transition promoted, when one did. */
  readonly nextKeyId?: string | null
  /** The digest of the transition that promoted it, once its revision closed the window. */
  readonly transition?: string | null
}

/** Review inputs: the accepted pin, the proposals in delivery order, the instant of the review, and the accept record when a state store exists. */
export interface ProposalReviewInput {
  readonly pin: Pin
  readonly documents: readonly string[]
  readonly now: number
  /**
   * The state store's accept record — its `lastAccepted` key is the epoch owner, the only key that may propose a transition (#186 option B). It
   * is read-only. Without it `trust-update` proposals are still reviewable, but a `trust-transition` is refused `state_missing`: a pin-only
   * verifier must not decide, or infer, who owns the epoch (that bind is checked when the revision is verified too).
   */
  readonly accepted?: AcceptedContent
}

/** The effect acceptance would have on the pin. */
export type ProposalEffect = 'add_keys' | 'revoke_key' | 'accept_transition' | 'none'

/** One proposal receipt: what was reviewed, against which pin, what acceptance would change, and why a proposal was refused. */
export interface ProposalReceipt {
  readonly kind: 'trust-update' | 'trust-transition'
  readonly acceptable: boolean
  readonly effect: ProposalEffect
  /** The pin the review was produced against; accepting the receipt against any other version is `pin_changed`. */
  readonly checkedAgainst: { readonly version: number; readonly digest: string }
  /** The accepted key whose signature verifies the document; empty when no accepted key does. */
  readonly signer: string
  /** `SHA-256(JCS(document without signature))`, or the digest of the raw text when it could not be read as one. */
  readonly digest: string
  readonly failure?: TrustFailure
  readonly detail?: string
}

/** The stable, JSON-serializable review of a proposal batch. Nothing in it aliases the caller's objects. */
export interface ProposalReview {
  readonly receipts: readonly ProposalReceipt[]
  /** The version and digest of the pin the review was produced against, unchanged. */
  readonly pinVersion: number
  readonly pinDigest: string
  /** The version an acceptance would produce. */
  readonly nextVersion: number
  readonly newKeys: readonly string[]
  readonly newRevocations: readonly string[]
  /** The key records acceptance would add, exactly as the pin stores them without `acceptedAt`. */
  readonly acceptedKeys: Readonly<Record<string, ProposedKey>>
  /** The revocation entries acceptance would append. */
  readonly acceptedRevocations: Readonly<Record<string, Revocation>>
  /** The transition acceptance would record in `source.transition`. */
  readonly acceptedTransition?: TrustTransition
  /**
   * The documents whose effect stands, in delivery order, each with its receipt and the instant it is bound by (`publishedAt` of a
   * `trust-update`, `issuedAt` of a `trust-transition`). This is what `acceptPin` reads back, so it receives the review itself rather than a
   * caller's reconstruction of it.
   */
  readonly documents: readonly ReviewedDocument[]
}

/** One reviewed document whose effect stands, as `acceptPin` reads it back. */
export interface ReviewedDocument {
  readonly receipt: ProposalReceipt
  readonly document: TrustDocument
  readonly instant: number
}

/** The accepted key whose public key verifies the document, if any. */
const signingKey = (pin: Pin, document: TrustDocument): PinKey | undefined =>
  pin.keys.find(key => verifyDocumentSignature(document, key.publicKey))

const sameRevocation = (left: Revocation, right: Revocation): boolean =>
  left.keyId === right.keyId && left.effectiveAt === right.effectiveAt && left.reason === right.reason && left.supersededBy === right.supersededBy

/**
 * Reviews `trust-update` and `trust-transition` proposals against one accepted pin (018 sections 7.2, 8 and 11) and returns one receipt per
 * proposal plus the effect an acceptance would have. Pure: the pin, the documents and the accept record are read, never written, and the review is
 * a fresh object.
 *
 * Per proposal, a failing step ends that proposal's receipt:
 *
 * 1. duplicate members, then the strict schema; a proposal's `issuedAt`/`publishedAt` may not be in the future;
 * 2. attribution: an accepted key verifies the signature, and its own state at `now` is checked (started, not ended, not revoked);
 * 3. a transition (the epoch-owner rule of #186 option B): transition authority belongs to the key that owns the accepted epoch,
 *    `accepted.keyId`, and to no other; without the accept record a pin-only review refuses the transition as `state_missing` instead of
 *    inferring an owner. The signer is the epoch owner and `transition.from.keyId`, never `transition.next.keyId`, the promoted generation is
 *    higher, `from` names the accepted content, and the successor is already an accepted key of the pin (`transition_order`: one review never
 *    accepts a key and its transition in one step);
 * 4. a `trust-update`: unique `keyId`/`publicKey`, no change to an accepted key's `publicKey` or `from`, no removal of an accepted key, revocations
 *    appended only and never moved, one revocation per key, no validity trim without an effective revocation, and no new key whose overlap with a
 *    still-accepted key exceeds `OVERLAP_MAX_MS` (`overlap_unbounded`);
 * 5. the effect: `add_keys`, `revoke_key`, `accept_transition`, or `none` with `already_accepted` when the pin holds the same key set and
 *    revocations; a proposal that only repeats what the pin already records is `stale_proposal` and has no effect.
 */
export function verifyProposal(input: ProposalReviewInput): ProposalReview {
  type Refuse = (kind: ProposalReceipt['kind'], digest: string, signer: string, failure: TrustFailure, detail: string) => void
  type Accept = (kind: ProposalReceipt['kind'], digest: string, signer: string, effect: ProposalEffect, detail?: string, failure?: TrustFailure) => void
  const pin = input.pin
  // the review instant; every predicate below takes it explicitly
  const instant: number = input.now
  const accepted: AcceptedContent | undefined = input.accepted
  const checkedAgainst = { version: pin.version, digest: pinDigest(pin) }
  const receipts: ProposalReceipt[] = []
  const acceptedKeys: Record<string, ProposedKey> = {}
  const acceptedRevocations: Record<string, Revocation> = {}
  let acceptedTransition: TrustTransition | undefined
  /** The receipts that carried an effect and the documents behind them, so the final pass can review and rebuild them. */
  const carried: { index: number; signer: string; document: TrustDocument; instant: number }[] = []

  const refuse: Refuse = (kind, digest, signer, failure, detail) => {
    receipts.push({ kind, acceptable: false, effect: 'none', checkedAgainst, signer, digest, failure, detail })
  }
  const accept: Accept = (kind, digest, signer, effect, detail, failure) => {
    receipts.push({ kind, acceptable: true, effect, checkedAgainst, signer, digest, ...(detail === undefined ? {} : { detail }), ...(failure === undefined ? {} : { failure }) })
  }

  for (const raw of input.documents) {
    const kind = documentKind(raw)
    if (kind === undefined) { refuse('trust-update', sha256(raw), '', 'invalid_schema', 'the document is neither a trust-update nor a trust-transition'); continue }
    const read = kind === 'trust-update'
      ? readDocument<TrustDocument>(raw, TrustUpdateSchema as z.ZodType<TrustDocument>)
      : readDocument<TrustDocument>(raw, TrustTransitionSchema as z.ZodType<TrustDocument>)
    if (!read.ok) { refuse(kind, sha256(raw), '', read.failure, read.detail); continue }
    const document = read.document as TrustDocument
    const digest = kind === 'trust-update' ? trustUpdateDigest(document as TrustUpdate) : transitionDigest(document as TrustTransition)

    // 2. attribution: only an accepted key, and only while that key may act
    if (document.instanceId !== pin.instanceId) { refuse(kind, digest, '', 'untrusted_instance', `the pin is for ${pin.instanceId}`); continue }
    const signer = signingKey(pin, document)
    if (signer === undefined) { refuse(kind, digest, '', 'untrusted_key', 'no accepted key verifies the signature'); continue }
    const signerId = signer.keyId
    // a revocation an earlier receipt of this review already appended ends the signer for the rest of the review
    const batchRevocation = acceptedRevocations[signerId] ?? pin.revoked.find(entry => entry.keyId === signerId)
    if (batchRevocation !== undefined && Date.parse(batchRevocation.effectiveAt) <= instant) { refuse(kind, digest, signerId, 'revoked_key', `${signerId} is revoked`); continue }
    if (ended(signer, instant)) { refuse(kind, digest, signerId, 'expired_key', `${signerId} ended at ${String(signer.until)}`); continue }
    if (!started(signer, instant)) { refuse(kind, digest, signerId, 'untrusted_key', `${signerId} starts at ${signer.from}`); continue }

    if (kind === 'trust-transition') {
      const transition = document as TrustTransition
      const binding = transition.transition
      if (Date.parse(transition.issuedAt) > instant + ISSUED_SKEW_MS) { refuse(kind, digest, signerId, 'issued_in_future', 'issuedAt is in the future'); continue }
      if (Date.parse(transition.expiresAt) <= Date.parse(transition.issuedAt)) { refuse(kind, digest, signerId, 'invalid_schema', 'expiresAt is not after issuedAt'); continue }
      if (Date.parse(transition.expiresAt) <= instant) { refuse(kind, digest, signerId, 'expired_key', 'the transition expired before it was reviewed'); continue }
      if (binding.from.keyId !== signerId) { refuse(kind, digest, signerId, 'transition_mismatch', 'from.keyId must be the signing key'); continue }
      if (binding.next.keyId === signerId) { refuse(kind, digest, signerId, 'transition_mismatch', 'a transition must promote a different key'); continue }
      if (binding.next.generation <= binding.from.generation) { refuse(kind, digest, signerId, 'transition_mismatch', 'the promoted generation must be higher than the replaced one'); continue }
      // transition authority is epoch ownership, not being the latest key: a predecessor whose successor has started keeps it until the
      // transition is accepted, and a pin-only review has no epoch to attribute, so it refuses instead of guessing
      if (accepted === undefined) { refuse(kind, digest, signerId, 'state_missing', 'a transition is reviewed against the accepted epoch, and no state was supplied'); continue }
      if (accepted.keyId !== signerId) { refuse(kind, digest, signerId, 'not_epoch_owner', `${signerId} does not own the accepted epoch (${accepted.keyId})`); continue }
      if (binding.from.generation !== accepted.generation || binding.from.contentDigest !== accepted.contentDigest)
        { refuse(kind, digest, signerId, 'transition_mismatch', 'from does not name the last accepted content'); continue }
      // when the accept record carries the epoch binding, the transition must introduce it: an epochKey for another epoch is a different rotation
      if (accepted.epochKey !== undefined && binding.epochKey !== accepted.epochKey)
        { refuse(kind, digest, signerId, 'transition_mismatch', 'epochKey does not name the accepted epoch binding'); continue }
      // the transition that closes an epoch introduces the next one, never a skipped or repeated count
      if (!Number.isInteger(accepted.epoch) || accepted.epoch < 1)
        { refuse(kind, digest, signerId, 'invalid_schema', 'the accepted record carries no usable epoch'); continue }
      if (accepted.nextKeyId === binding.next.keyId && accepted.transition === digest)
        { refuse(kind, digest, signerId, 'already_accepted', 'this transition already closed the accepted epoch'); continue }
      if (acceptedTransition !== undefined) { refuse(kind, digest, signerId, 'transition_accepted', 'one accepted transition per review'); continue }
      // the successor must already be an accepted key of the pin: a key proposed earlier in this same batch does not count, so a review
      // never accepts a key and its transition together however the documents are ordered
      if (!pin.keys.some(key => key.keyId === binding.next.keyId))
        { refuse(kind, digest, signerId, 'transition_order', `${binding.next.keyId} is not in the accepted pin yet`); continue }
      acceptedTransition = transition
      // the receipt states the epoch the acceptance would install, so a later acceptance can record it without re-deriving it
      accept(kind, digest, signerId, 'accept_transition', `epoch ${accepted.epoch} closes and ${accepted.epoch + 1} is installed by ${binding.next.keyId}`)
      carried.push({ index: receipts.length - 1, signer: signerId, document: transition, instant: Date.parse(transition.issuedAt) })
      continue
    }

    const update = document as TrustUpdate
    if (Date.parse(update.publishedAt) > instant + ISSUED_SKEW_MS) { refuse(kind, digest, signerId, 'issued_in_future', 'publishedAt is in the future'); continue }
    const problems = reviewUpdate(pin, update, instant, acceptedKeys, acceptedRevocations)
    if (problems.length > 0) { refuse(kind, digest, signerId, problems[0]!.failure, problems[0]!.detail); continue }

    const added = update.keys.filter(key => !pin.keys.some(known => known.keyId === key.keyId))
    // A revocation is a new effect only when neither the accepted pin nor an earlier receipt of this review already records it. Every acceptable
    // update restates the pin's revocations verbatim, so restatements are not effects.
    const appended = update.revoked.filter(entry => !pin.revoked.some(known => known.keyId === entry.keyId && sameRevocation(known, entry))
      && acceptedRevocations[entry.keyId] === undefined)
    if (added.length === 0 && appended.length === 0) {
      accept(kind, digest, signerId, 'none', 'the pin already contains this key set and these revocations', 'already_accepted')
      continue
    }
    if (pin.source?.trustUpdate === digest) {
      accept(kind, digest, signerId, 'none', 'the pin already accepted this trust update', 'stale_proposal')
      continue
    }
    // A later receipt that repeats an effect an earlier one made is the same acceptance restated, not a second change: the review models one
    // pin, so the accumulated effects are what the earlier receipts already produced.
    for (const key of added) acceptedKeys[key.keyId] = { keyId: key.keyId, publicKey: key.publicKey, from: key.from, until: key.until }
    for (const entry of appended) acceptedRevocations[entry.keyId] = { ...entry }
    accept(kind, digest, signerId, added.length > 0 ? 'add_keys' : 'revoke_key')
    carried.push({ index: receipts.length - 1, signer: signerId, document, instant: Date.parse(update.publishedAt) })
  }

  // Final consistency pass. Delivery order is the publisher's choice, so no batch rule may depend on it: once the whole review is read, a
  // receipt whose signer this review retires, or a transition whose successor it retires, is refused and its effect withdrawn. A retirement is
  // what the review appends to the pin, or what any receipt of the review proposes for an instant at or before the review — including a proposal
  // that was itself refused, since otherwise delivering an attack first would blind the review to the revocation that answers it. A key that is
  // only retired later is simply being retired, the ordinary ending every rotation writes: a receipt signed before that instant stands.
  //
  // The window is stated rather than implied, because it is a contract with #180: a retirement whose `effectiveAt` is at or before the review
  // instant means the key was already retired when the review ran, so nothing it signed at that instant can be a fresh proposal; a retirement
  // after the review instant ends the key later, and the receipts it signed before then stand.
  const proposedRetirement = (keyId: string): boolean => input.documents.some(raw => {
    if (documentKind(raw) !== 'trust-update') return false
    const read = readDocument<TrustUpdate>(raw, TrustUpdateSchema)
    return read.ok && read.document.revoked.some(entry => entry.keyId === keyId && Date.parse(entry.effectiveAt) <= instant)
  })
  const retiredByReview = (keyId: string): boolean =>
    (acceptedRevocations[keyId] !== undefined && Date.parse(acceptedRevocations[keyId]!.effectiveAt) <= instant)
    || proposedRetirement(keyId)
  const withdrawn = new Set<number>()
  for (const applied of carried) {
    const receipt = receipts[applied.index]!
    if (!receipt.acceptable) continue
    const promoted = applied.document.kind === 'trust-transition' ? applied.document.transition.next.keyId : undefined
    const promotionRetired = promoted !== undefined && retiredByReview(promoted)
    if (!retiredByReview(applied.signer) && !promotionRetired) continue
    withdrawn.add(applied.index)
    receipts[applied.index] = { ...receipt, acceptable: false, effect: 'none',
      detail: promotionRetired
        ? `${promoted} is promoted by this transition and retired by the same review`
        : `${applied.signer} is retired by the same review` }
  }
  if (withdrawn.size > 0) {
    // rebuild the effects from the receipts that stand, so the review describes one pin again
    for (const key of Object.keys(acceptedKeys)) delete acceptedKeys[key]
    for (const key of Object.keys(acceptedRevocations)) delete acceptedRevocations[key]
    acceptedTransition = undefined
    for (const applied of carried) {
      if (withdrawn.has(applied.index)) continue
      if (applied.document.kind === 'trust-transition') { acceptedTransition = applied.document; continue }
      for (const key of applied.document.keys.filter(key => !pin.keys.some(known => known.keyId === key.keyId)))
        acceptedKeys[key.keyId] = { keyId: key.keyId, publicKey: key.publicKey, from: key.from, until: key.until }
      for (const entry of applied.document.revoked.filter(entry => !pin.revoked.some(known => known.keyId === entry.keyId && sameRevocation(known, entry))))
        acceptedRevocations[entry.keyId] = { ...entry }
    }
  }
  return {
    receipts,
    pinVersion: pin.version,
    pinDigest: checkedAgainst.digest,
    nextVersion: pin.version + 1,
    newKeys: Object.keys(acceptedKeys),
    newRevocations: Object.keys(acceptedRevocations),
    acceptedKeys,
    acceptedRevocations,
    ...(acceptedTransition === undefined ? {} : { acceptedTransition }),
    documents: carried.filter(applied => !withdrawn.has(applied.index))
      .map(applied => ({ receipt: receipts[applied.index]!, document: applied.document, instant: applied.instant })),
  }
}

/** Every semantic problem a `trust-update` raises against the accepted pin, in the order 018 section 7.2 states them. */
function reviewUpdate(pin: Pin, update: TrustUpdate, now: number, earlierKeys: Readonly<Record<string, ProposedKey>>,
  earlierRevocations: Readonly<Record<string, Revocation>>): { failure: TrustFailure; detail: string }[] {
  const problems: { failure: TrustFailure; detail: string }[] = []
  const problem = (failure: TrustFailure, detail: string): void => { if (problems.length < 8) problems.push({ failure, detail }) }
  // the effects earlier receipts of this review already accepted: one review describes one acceptance, so they count as the pin's
  // an earlier receipt of this review accepted its key at the review instant, exactly as this update would
  const known = (keyId: string): { keyId: string; publicKey: string; from: string; until: string | null; acceptedAt: string } | undefined =>
    pin.keys.find(key => key.keyId === keyId) ?? (earlierKeys[keyId] === undefined ? undefined : { ...earlierKeys[keyId]!, acceptedAt: new Date(now).toISOString() })
  const registered = (keyId: string): Revocation | undefined =>
    pin.revoked.find(entry => entry.keyId === keyId) ?? earlierRevocations[keyId]
  const keyIds = new Set<string>()
  const publicKeys = new Set<string>()
  const knownMaterials = new Set([...pin.keys.map(key => keyMaterial(key.publicKey)!), ...Object.values(earlierKeys).map(key => keyMaterial(key.publicKey)!)])
  for (const proposed of update.keys) {
    const material = keyMaterial(proposed.publicKey)!
    if (keyIds.has(proposed.keyId) || publicKeys.has(material)) { problem('key_set_conflict', `${proposed.keyId} is registered twice or reuses a public key`); continue }
    keyIds.add(proposed.keyId)
    publicKeys.add(material)
    const existing = known(proposed.keyId)
    if (existing !== undefined) {
      if (existing.publicKey !== proposed.publicKey || existing.from !== proposed.from) problem('key_set_conflict', `${proposed.keyId} changes an accepted key`)
    } else if (knownMaterials.has(material)) {
      problem('key_set_conflict', `${proposed.keyId} reuses an accepted public key`)
    }
    if (proposed.until !== null && Date.parse(proposed.until) <= Date.parse(proposed.from)) problem('key_set_conflict', `${proposed.keyId} ends before it starts`)
    if (existing === undefined && Date.parse(proposed.from) < Date.parse(pin.updatedAt) - ISSUED_SKEW_MS)
      problem('key_set_conflict', `${proposed.keyId} would start before it could be accepted`)
    // the pin records `acceptedAt` at acceptance, so a key that starts after the review could only be accepted a moment before it starts,
    // which `readPin` refuses as a malformed pin
    if (existing === undefined && Date.parse(proposed.from) > now + ISSUED_SKEW_MS)
      problem('key_set_conflict', `${proposed.keyId} starts after the review, so it could not be accepted yet`)
  }
  for (const keyId of [...pin.keys.map(key => key.keyId), ...Object.keys(earlierKeys)])
    if (!keyIds.has(keyId)) problem('key_set_conflict', `${keyId} is removed from the pin`)
  for (const entry of pin.revoked) {
    const proposed = update.revoked.find(candidate => candidate.keyId === entry.keyId)
    if (proposed === undefined) problem('revocation_conflict', `${entry.keyId} would be unrevoked`)
    else if (!sameRevocation(entry, proposed)) problem('revocation_conflict', `${entry.keyId} changes an accepted revocation`)
  }
  const revocationIds = new Set<string>()
  for (const entry of update.revoked) {
    if (revocationIds.has(entry.keyId)) { problem('revocation_conflict', `${entry.keyId} is revoked twice`); continue }
    revocationIds.add(entry.keyId)
    if (!keyIds.has(entry.keyId)) { problem('revocation_conflict', `the revocation names ${entry.keyId}, which the proposal does not carry`); continue }
    // A revocation must leave a pin `readPin` accepts: never effective before the key starts, and never before the acceptance that writes
    // `acceptedAt`. An accepted key's dates are the pin's or an earlier receipt's; a key this update adds is accepted now, so its revocation
    // may take effect at or after the review instant. The same bounds feed the overlap gate, so a backdated revocation cannot buy a longer overlap.
    const existing = known(entry.keyId)
    const from = existing?.from ?? update.keys.find(key => key.keyId === entry.keyId)!.from
    if (Date.parse(entry.effectiveAt) < Date.parse(from))
      problem('revocation_conflict', `${entry.keyId} cannot be revoked before it starts`)
    else if (existing === undefined && Date.parse(entry.effectiveAt) < now)
      problem('revocation_conflict', `${entry.keyId} would be accepted now, so it cannot be revoked in the past`)
    else if (existing !== undefined && Date.parse(entry.effectiveAt) < Date.parse(existing.acceptedAt))
      problem('revocation_conflict', `${entry.keyId} cannot be revoked before it was accepted`)
    else if (registered(entry.keyId) !== undefined && !sameRevocation(registered(entry.keyId)!, entry))
      problem('revocation_conflict', `${entry.keyId} is already revoked by an earlier receipt in this review`)
  }
  // the overlap policy (018 section 11): an accepted key ends by its own revocation or its own `until`, never by a trim made to room a successor
  for (const proposed of update.keys) {
    const existing = known(proposed.keyId)
    if (existing === undefined || existing.until === proposed.until) continue
    const revokedHere = update.revoked.some(entry => entry.keyId === existing.keyId && Date.parse(entry.effectiveAt) <= Date.parse(update.publishedAt))
      || (earlierRevocations[existing.keyId] !== undefined && Date.parse(earlierRevocations[existing.keyId]!.effectiveAt) <= Date.parse(update.publishedAt))
    if (!revokedHere) problem('key_set_conflict', `${proposed.keyId} changes its validity end without an effective revocation`)
  }
  // The review as a whole: the pin the acceptance would produce must be one the verifier reads back. So every pair of keys that would stay
  // accepted — of this update, of an earlier receipt, or of the pin — must share at most OVERLAP_MAX_MS, and no two of them may start at one
  // instant. Checking a proposed key only against the pin would let two receipts of one review add two mutually open-ended keys.
  const ending = (keyId: string, until: string | null): number => Math.min(
    until === null ? Number.POSITIVE_INFINITY : Date.parse(until),
    earliest(pin.revoked.filter(entry => entry.keyId === keyId).map(entry => entry.effectiveAt)),
    earliest(earlierRevocations[keyId] === undefined ? [] : [earlierRevocations[keyId]!.effectiveAt]),
    earliest(update.revoked.filter(entry => entry.keyId === keyId).map(entry => entry.effectiveAt)),
  )
  const resulting: { keyId: string; from: string; until: string | null }[] = [...update.keys]
  for (const keyId of Object.keys(earlierKeys)) {
    const earlier = earlierKeys[keyId]!
    if (update.keys.some(key => key.keyId === keyId)) continue
    resulting.push({ keyId, from: earlier.from, until: earlier.until })
  }
  const presented = new Set(resulting.map(key => key.keyId))
  for (const key of pin.keys) if (!presented.has(key.keyId)) resulting.push({ keyId: key.keyId, from: key.from, until: key.until })
  for (const [index, left] of resulting.entries()) {
    // two accepted keys starting at one instant leave no unique current key, so the pin an acceptance would produce is one readPin refuses
    if (resulting.findIndex(other => other.from === left.from) !== index)
      problem('key_set_conflict', `two keys start at ${left.from}, so no key is uniquely current`)
    for (const right of resulting.slice(index + 1)) {
      const start = Math.max(Date.parse(left.from), Date.parse(right.from))
      const end = Math.min(ending(left.keyId, left.until), ending(right.keyId, right.until))
      if (end <= start) continue
      if (!Number.isFinite(end) || end - start > OVERLAP_MAX_MS)
        problem('overlap_unbounded', `${left.keyId} and ${right.keyId} would overlap beyond the ${OVERLAP_MAX_MS / 3_600_000} h bound`)
    }
  }
  return problems
}

// -------------------------------------------------------------------------------------------------------------------------------
// Acceptance: a reviewed proposal becomes the next accepted pin (#180).
// -------------------------------------------------------------------------------------------------------------------------------

/** The accept record an acceptance reads, as the state store keeps it (018 section 16, `state.ts`): the pin version it targets and the revoked content. */
export interface AcceptRecordState {
  /** The pin version the state store was written against. */
  readonly pinVersion: number
  /** The only content a transition's `from` may name; `epoch` is the epoch whose key holds revision authority. */
  readonly lastAccepted: Pick<AcceptedContent, 'keyId' | 'generation' | 'contentDigest' | 'epoch'>
    & Partial<Pick<AcceptedContent, 'epochKey' | 'nextKeyId' | 'transition'>>
    & { readonly acceptedAt?: string; readonly windowOpenedAt?: string; readonly closedAt?: string }
}

/** An operator acceptance: the accepted pin and its state, the review produced against them, and the acceptance instant. */
export interface AcceptPinInput {
  readonly pin: Pin
  readonly state: AcceptRecordState
  readonly review: ProposalReview
  readonly now: number
}

/**
 * The state an acceptance leaves: the pin version it produced, and the accept record advanced by an accepted transition — its successor, the
 * transition's digest and the binding the successor's revision must name. The record's generation and `keyId` stay those of the accepted content.
 */
export interface AcceptedPinState {
  readonly pinVersion: number
  readonly lastAccepted: Pick<AcceptedContent, 'keyId' | 'generation' | 'contentDigest' | 'epoch'>
    & Partial<Pick<AcceptedContent, 'epochKey' | 'nextKeyId' | 'transition'>>
    & { readonly acceptedAt: string; readonly windowOpenedAt?: string; readonly closedAt?: string }
}

/** What an acceptance installs: the successor pin and the state that records it. Both are plain values; the caller persists them. */
export interface AcceptedPin {
  readonly pin: Pin
  readonly state: AcceptedPinState
  /** The `trustUpdateDigest` the pin records as `source.trustUpdate`. */
  readonly trustUpdate: string
  /** The `transitionDigest` the pin records as `source.transition`, when a transition was accepted. */
  readonly transition?: string
}

/**
 * The order a pin records in its stored lists: `from` first, then `keyId` for keys; `keyId` first for revocations, the `effectiveAt` breaking a
 * repeated key, as 018 section 10 requires and `readPin` checks. RFC 8785 canonicalizes an array in the order it is given, so an accepted pin is
 * written in exactly the order it is read back in.
 */
const byKey = (left: { from: string; keyId: string }, right: { from: string; keyId: string }): number =>
  Date.parse(left.from) - Date.parse(right.from) || (left.keyId < right.keyId ? -1 : left.keyId > right.keyId ? 1 : 0)
const byRevocation = (left: { keyId: string; effectiveAt: string }, right: { keyId: string; effectiveAt: string }): number =>
  left.keyId < right.keyId ? -1 : left.keyId > right.keyId ? 1 : Date.parse(left.effectiveAt) - Date.parse(right.effectiveAt)

/**
 * The document of a pin as it is written: the whole pin, canonicalized by [`pinText`], with `keys` ordered by `from` and `revoked` by
 * `effectiveAt`. The member order is RFC 8785's, so two writers of the same pin produce the same bytes and the same digest, whichever order a reader
 * accepted it in. `history` is never re-sorted: it is ordered by `version`, and the canonicalizer keeps array order.
 */
export function pinDocument(pin: Pin): { kind: 'federation-pin'; schemaVersion: typeof PIN_SCHEMA_VERSION } & Omit<Pin, 'kind' | 'schemaVersion'> {
  return { ...pin, keys: [...pin.keys].sort(byKey), revoked: [...pin.revoked].sort(byRevocation) }
}

/** The exact text written for a pin: [`pinDocument`] as canonical JSON. */
export const pinText = (pin: Pin): string => canonicalJson(pinDocument(pin))

/**
 * The state an acceptance writes. A `trust-update` acceptance, or any review without a transition, leaves the accept record exactly as it was: a key
 * set and its revocations are not content, so acceptance never invents, replaces or advances what A last accepted.
 *
 * Accepting a transition opens the window rather than closing it. The record keeps the accepted content, its key and its epoch, because revision
 * authority moves only when the promoted successor signs the revision that closes the window; it adds the transition digest, the successor and its
 * target generation, and `epochKey` — the binding of the accepted content at the next epoch. The record keeps digests, not documents, so the binding
 * is computed over the accept record's own content fields (`instanceId` excepted: it belongs to the pin, which names the instance).
 */
function buildState(state: AcceptRecordState, pin: Pin, now: number, transition: TrustTransition | undefined): AcceptedPinState {
  const previous = state.lastAccepted
  const acceptedAt = previous.acceptedAt ?? new Date(now).toISOString()
  const unchanged: AcceptedPinState['lastAccepted'] = { keyId: previous.keyId, generation: previous.generation, contentDigest: previous.contentDigest,
    epoch: previous.epoch, acceptedAt,
    ...(previous.epochKey === undefined ? {} : { epochKey: previous.epochKey }),
    ...(previous.nextKeyId === undefined ? {} : { nextKeyId: previous.nextKeyId }),
    ...(previous.transition === undefined ? {} : { transition: previous.transition }),
    ...(previous.windowOpenedAt === undefined ? {} : { windowOpenedAt: previous.windowOpenedAt }),
    ...(previous.closedAt === undefined ? {} : { closedAt: previous.closedAt }) }
  if (transition === undefined) return { pinVersion: pin.version, lastAccepted: unchanged }
  const { closedAt: _closedAt, ...open } = unchanged
  return {
    pinVersion: pin.version,
    lastAccepted: {
      ...open,
      nextKeyId: transition.transition.next.keyId,
      transition: transitionDigest(transition),
      epochKey: announcementEpochKey({ instanceId: pin.instanceId, keyId: previous.keyId, generation: previous.generation, schemaVersion: 1,
        scope: { mode: 'repository', repositories: { include: pin.scope.include, exclude: pin.scope.exclude } } }, previous.epoch + 1),
      windowOpenedAt: new Date(now).toISOString(),
    },
  }
}

/** Merges an acceptance's state into the stored instance, preserving the content and evidence the caller holds. */
export function applyAcceptedPinState(instance: FederationInstanceState, accepted: AcceptedPinState): FederationInstanceState {
  return { ...instance, pinVersion: accepted.pinVersion, lastAccepted: accepted.lastAccepted }
}

/**
 * Builds the pin an acceptance installs: version `n + 1`, `previous` naming the accepted pin and its digest, the chain extended by that pin and
 * `source` naming the accepted proposal. A key the acceptance adds is accepted now. A key keeps the instant it was accepted, with one exception: the
 * successor a transition promotes is accepted at the transition's own `issuedAt`, the evidence shown by the review that accepted it. That instant is
 * at or before this acceptance (018 section 5.3 refuses a future one), so the key it promotes is accepted as of the epoch the acceptance records, and
 * the verifier can accept the revision that closes the window from the moment it starts rather than a moment later.
 */
function buildPin(pin: Pin, now: number, review: ProposalReview, transition: TrustTransition | undefined,
  documents: readonly ReviewedDocument[]): Pin {
  const at = new Date(now).toISOString()
  // the instant the review evidenced, which the acceptance records; `at` is only the date this document is written at
  const evidenceAt = transition === undefined ? undefined : new Date(Date.parse(transition.issuedAt)).toISOString()
  const keys = [
    ...pin.keys.map(key => review.acceptedKeys[key.keyId] === undefined ? key
      : { ...key, acceptedAt: transition?.transition.next.keyId === key.keyId ? evidenceAt! : key.acceptedAt }),
    ...Object.values(review.acceptedKeys).map(key => ({ ...key, acceptedAt: pin.keys.find(known => known.keyId === key.keyId)?.acceptedAt ?? at })),
  ]
  const updates = documents.filter(applied => applied.document.kind === 'trust-update')
  return {
    kind: 'federation-pin',
    schemaVersion: PIN_SCHEMA_VERSION,
    instanceId: pin.instanceId,
    scope: pin.scope,
    version: pin.version + 1,
    updatedAt: at,
    keys: keys.sort(byKey),
    revoked: [...pin.revoked, ...Object.values(review.acceptedRevocations)].sort(byRevocation),
    previous: { version: pin.version, digest: pinDigest(pin) },
    // `source.trustUpdate` names the update this acceptance recorded. A transition-only acceptance records none, so the pin keeps the one it
    // already carried: a rotation proposes an epoch, never a key set (018 section 7.1)
    source: {
      // a review may carry several updates; the pin names the last of them, and the review applied all of them in delivery order
      trustUpdate: updates.length === 0 ? pin.source!.trustUpdate : trustUpdateDigest(updates.at(-1)!.document as TrustUpdate),
      ...(transition === undefined ? {} : { transition: transitionDigest(transition) }),
    },
    history: [...pin.history, { version: pin.version, digest: pinDigest(pin), updatedAt: pin.updatedAt, previousDigest: pin.previous?.digest ?? null }],
  }
}

/**
 * Accepts a reviewed proposal into the next pin version (018 sections 7.2 and 8.1; #180). Pure: it returns the successor pin and its state and
 * writes nothing; the accepted pin and state it is given are unchanged, so a refusal leaves the accepted pin exactly as it was.
 *
 * The review is the evidence, and it is read back rather than trusted:
 *
 * - the review was produced against this exact pin version and digest (`pin_changed`), as 018 section 7.2's prior-pin binding requires;
 * - the state store was written against this pin version (`pin_rollback`), and every document still digests to the receipt that reviewed it
 *   (`pin_changed`);
 * - the review carries an effect to record (`nothing_to_accept`); a review of proposals that are already accepted or stale has none;
 * - the acceptance instant is not earlier than a document it accepts (`issued_in_future`);
 * - the pin an acceptance would produce reads back through `readPin` with its chain intact (`pin_invalid`, `pin_history_unavailable`, `pin_stale`), so
 *   the store never receives a pin its own reader refuses.
 */
export function acceptPin(input: AcceptPinInput): TrustRead<{ accepted: AcceptedPin }> {
  const { pin, state, review, now } = input
  if (state.pinVersion !== pin.version)
    return refuse('pin_rollback', `the state store was written against pin version ${state.pinVersion}, the pin is version ${pin.version}`)
  if (review.pinVersion !== pin.version || review.pinDigest !== pinDigest(pin))
    return refuse('pin_changed', `the review was produced against pin version ${review.pinVersion}; the accepted pin is version ${pin.version}`)
  for (const applied of review.documents) {
    const digest = applied.document.kind === 'trust-update' ? trustUpdateDigest(applied.document) : transitionDigest(applied.document)
    if (digest !== applied.receipt.digest) return refuse('pin_changed', `a reviewed ${applied.document.kind} has changed since its receipt`)
    if (!applied.receipt.acceptable || !['add_keys', 'revoke_key', 'accept_transition'].includes(applied.receipt.effect))
      return refuse('nothing_to_accept', `the review carries a ${applied.document.kind} with no effect to accept`)
    // the review's time gates ran at its own instant; an acceptance at an earlier instant would record a document it could not have read
    if (applied.instant > now + ISSUED_SKEW_MS)
      return refuse('issued_in_future', `a reviewed ${applied.document.kind} is dated ${new Date(applied.instant).toISOString()}, after the acceptance`)
  }
  const transition = review.acceptedTransition
  if (review.documents.length === 0 || (transition === undefined && Object.keys(review.acceptedKeys).length === 0
    && Object.keys(review.acceptedRevocations).length === 0))
    return refuse('nothing_to_accept', 'the review carries no effect this acceptance would record')
  // a review is built by reading documents; a receipt stands only with the document it reviewed, and the pin records what was accepted
  const next = buildPin(pin, now, review, transition, review.documents)
  const checked = readPin(pinText(next), { previous: pin })
  if (!checked.ok) return refuse(checked.failure, `the accepted pin would not read back: ${checked.detail}`)
  return ok({
    accepted: {
      pin: checked.pin,
      state: buildState(state, checked.pin, now, transition),
      // the pin's own source is what an acceptance that recorded no update leaves in place
      trustUpdate: checked.pin.source!.trustUpdate,
      ...(transition === undefined ? {} : { transition: transitionDigest(transition) }),
    },
  })
}
