/**
 * Revocation, equivocation and conflict records for runtime announcements (design record 024 §5.3-5.5, issue #272): the negative
 * state machine around the #271 verifier.
 *
 * Three statements are kept apart here, because the design keeps them apart:
 *
 * - a **revocation** is its own signed document, `agent-federation/runtime-announcement-revocation/v1`, naming the announcement it
 *   withdraws — publisher, component, `announcement_id`, `manifest_digest` and `image_digest` — and a typed reason. It is read through
 *   the #269/#271 signer anchors exactly as an announcement is, so a revocation is evidence only when this receiver's pinned anchor
 *   signed it. Absence from a list, an expiry and a failed fetch are never revocations (§2, §4, §5.4);
 * - an **equivocation** is two signed announcements of one `(publisher, component, version, sequence_scope, release_sequence)` that
 *   disagree in `announcement_id`, `manifest_digest` or `image_digest`. Both sides, when each was first and last seen, every signed
 *   source it arrived from and the refusal reason are recorded, and neither side is adopted until a person resolves it (§5.4). The
 *   newest timestamp never wins: a later read of either side is refused for the same record;
 * - a **conflict** is any other observation a receiver refuses on and keeps: a lower sequence in another scope (§5.3), a sequence below
 *   the adopted floor, an expired announcement kept as context, or a revocation whose target this receiver cannot find.
 *
 * A revocation invalidates a verified announcement. For a release the operator already adopted it raises a **local alert** naming the
 * adopted release and the operator action it needs; it never removes a receipt, a record or a store file, never uninstalls anything,
 * never upgrades anything and never edits a pin (§5.4, and the issue's own rule). The host updater stays a separate, human-authorized
 * step. Nothing here resolves a conflict: only a person does.
 *
 * This module reads no clock and makes no request. The caller discovers a revocation — from the revoked publisher's release asset, from
 * the revoked release's own assets (the copy a compromised publisher's index cannot silently switch), from an existing federation
 * surface, or from a file an operator supplies (§5.4: "not only from the publisher's possibly-compromised origin") — and passes the bytes
 * and its own tools' observations in. Every write goes through the store the #271 receipt keeps, under its own two directories.
 */
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { canonicalBytes } from '../packs/jcs.ts'
import { StrictJsonError, assertNoDuplicateMembers } from '../fer-poc/strict-json.ts'
import { isAccepted, type Pin } from '../federation/trust.ts'
import { ANNOUNCEMENT_DESIGN_RECORD, REVOCATION_BUNDLE_ASSET, type RuntimeAnnouncement } from './announcement.ts'
import { ed25519Holds } from './announcement-policy.ts'
import { ReceiptStoreError, documentText, readAdoptedRecord, readStore, RECEIPT_DIRECTORY, RECORD_DIRECTORY, type AnnouncementReceipt, type ReceiptStore, type VerifiedAnnouncementDocument } from './announcement-receipt.ts'
import type { AdoptedReleaseRecord } from './announcement-policy.ts'

// --- Constants -----------------------------------------------------------------------------------------------------------------

/** The only revocation schema this module understands; a newer one is refused rather than partially read. */
export const REVOCATION_SCHEMA = 'agent-federation/runtime-announcement-revocation/v1' as const
/** The design record a revocation implements. */
export const REVOCATION_DESIGN_RECORD = ANNOUNCEMENT_DESIGN_RECORD
/** The release asset a publisher publishes its revocation as, beside its release manifest and announcement. */
export const REVOCATION_ASSET = 'dsh-runtime-revocation.json' as const
/** The release asset a revocation's detached signature bundle travels as. */
export const REVOCATION_SIGNATURE_ASSET = REVOCATION_BUNDLE_ASSET
/** The stored revocation record's schema: what this receiver read, where from, and what it did not do. */
export const REVOCATION_RECORD_SCHEMA = 'agent-federation/runtime-announcement-revocation-record/v1' as const
/** The stored conflict record's schema: an equivocation, another refusal, or a revocation alert. */
export const CONFLICT_SCHEMA = 'agent-federation/runtime-announcement-conflict/v1' as const
/** The fixed directory of the stored revocations inside a store root, beside the #271 receipts and records. */
export const REVOCATION_DIRECTORY = 'revocations' as const
/** The fixed directory of the stored conflict records inside a store root. */
export const CONFLICT_DIRECTORY = 'conflicts' as const
/** How many refusals one record lists, so a record stays bounded. */
export const MAX_RECORDED_REFUSALS = 64

/**
 * The limitation every stored revocation and conflict states, verbatim. A revocation is exactly as tamper-evident as the store that
 * keeps it and no more: a same-UID writer can replace it, and it is not remote attestation (§5.6, §7).
 */
export const STATE_STORE_LIMITATION =
  'This record is tamper-evident only relative to this receiver\'s local trust anchor. A same-UID process that can write the store can replace it; it is not remote attestation and proves neither the publisher\'s current state nor an adoption.'

// --- Vocabulary --------------------------------------------------------------------------------------------------------------

/**
 * The closed refusal vocabulary of this slice: one stable code per reason a revocation, a conflict or an earlier withdrawal stops an
 * announcement here. `announcement_invalid` carries the #269 schema's own code in its detail, and `revocation_invalid` the revocation
 * reader's.
 */
const STATE_REFUSAL_CODES = [
  'announcement_invalid',
  'revocation_invalid',
  'revocation_unpinned',
  'revocation_signature_invalid',
  'revocation_revoked',
  'revocation_unmatched',
  'revocation_replay',
  'sequence_scope_conflict',
  'sequence_lower',
  'adopted_floor_lower',
  'announcement_expired',
] as const

/** The refusal vocabulary as a value, for a reader that refuses a code this slice does not produce. */
export const stateRefusalCodes: readonly StateRefusalCode[] = STATE_REFUSAL_CODES
export type StateRefusalCode = typeof STATE_REFUSAL_CODES[number]

/**
 * The closed conflict vocabulary: the kind of observation a record keeps. `equivocation` is the pair of §5.4; the rest are the
 * observations §5.3-§5.4 require to be recorded rather than silently resolved.
 */
const CONFLICT_CODES = [
  'equivocation',
  'sequence_lower',
  'adopted_floor_lower',
  'expired',
  'revocation_unmatched',
  'revocation_alert',
] as const

/** The conflict vocabulary as a value. */
export const conflictCodes: readonly ConflictCode[] = CONFLICT_CODES
export type ConflictCode = typeof CONFLICT_CODES[number]

/** One refusal: `code` is closed and stable, `detail` names the member, digest or version that failed. */
export interface StateRefusal { code: StateRefusalCode, detail: string }

/** A refusal to read a revocation document: a closed code, the member it is about and a sentence for a person. */
export class RevocationError extends Error {
  readonly code: StateRefusalCode
  readonly field: string
  constructor(code: StateRefusalCode, message: string, field = '<root>') {
    super(message)
    this.name = 'RevocationError'
    this.code = code
    this.field = field
  }
}

// --- The revocation document -------------------------------------------------------------------------------------------------

const BareSha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'Use the bare digest sha256:<64 lowercase hex>')
const Instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const Timestamp = z.string().regex(Instant, 'Use an ISO-8601 UTC timestamp with millisecond precision')
const ParticipantId = z.string().regex(/^participant:[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/, 'Use participant:<owner>/<name>')
const Component = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'Use a lowercase component id')
const KeyId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/, 'Use the pinned trust key id')
const AssetName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/, 'Use a GitHub Release asset name')
const WorkflowIdentity = z.string().max(400).regex(
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml@refs\/tags\/[0-9A-Za-z._/-]+$/,
  'Use https://github.com/owner/repo/.github/workflows/file.yml@refs/tags/...',
)
const RegistryPath = z.string().regex(/^ghcr\.io\/[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/, 'Use a lowercase ghcr.io repository path')

/**
 * The reason a person reads: one typed class a machine can act on, and one bounded sentence beside it. The class is not a verdict — a
 * revocation says what a publisher withdrew and why, never what a receiver must do about it.
 */
export const RevocationReasonSchema = z.object({
  reason_class: z.enum(['compromised-key', 'withdrawn-release', 'incorrect-announcement', 'superseded', 'other']),
  reason: z.string().min(1).max(2000),
}).strict()
export type RevocationReason = z.infer<typeof RevocationReasonSchema>

/**
 * The signer union, identical to an announcement's: a keyless release workflow identity at exactly its release tag, or a participant
 * key of the existing trust surface. A revocation has no release version of its own, so the tag is carried by the anchored identity and
 * checked against the version of the announcement the target names when that is known.
 */
export const RevocationSignerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('release-workflow'), identity: WorkflowIdentity, issuer: z.literal('https://token.actions.githubusercontent.com'), key_id: z.null() }).strict(),
  z.object({ kind: z.literal('participant-key'), identity: ParticipantId, issuer: z.null(), key_id: KeyId }).strict(),
])

/** What the revocation withdraws: one announcement of one release, by every digest a receiver recorded for it. */
export const RevocationTargetSchema = z.object({
  participant_id: ParticipantId,
  component: Component,
  announcement_id: BareSha256,
  manifest_digest: BareSha256,
  image_repository: RegistryPath,
  image_digest: BareSha256,
}).strict()
export type RevocationTarget = z.infer<typeof RevocationTargetSchema>

/** The revocation's signature declaration: the algorithm, the detached bundle it travels as, and a participant key's id. */
export const RevocationSignatureSchema = z.object({
  algorithm: z.enum(['sigstore-keyless', 'ed25519']),
  bundle_asset: AssetName,
  key_id: KeyId.optional(),
}).strict()

/**
 * One signed revocation. Every object is strict and `revocation_id` is required, so a document without it is refused rather than
 * completed here, exactly as an announcement without its id is.
 */
export const RevocationSchema = z.object({
  schema: z.literal(REVOCATION_SCHEMA),
  design_record: z.literal(REVOCATION_DESIGN_RECORD),
  revocation_id: BareSha256,
  signer: RevocationSignerSchema,
  target: RevocationTargetSchema,
  reason: RevocationReasonSchema,
  issued_at: Timestamp,
  signature: RevocationSignatureSchema,
}).strict()
export type RuntimeRevocation = z.infer<typeof RevocationSchema>
/** A revocation without its id and its signature: the body its id covers. */
export type RevocationBody = Omit<RuntimeRevocation, 'revocation_id' | 'signature'>

/**
 * The canonical bytes a revocation's id covers: every member but `revocation_id` and `signature`, read from a document that may carry
 * either. The round trip only makes the value plain data, as `bodyOf` does for an announcement.
 */
export function revocationIdBytes(revocation: RevocationBody | RuntimeRevocation): Buffer {
  const { revocation_id: _id, signature: _signature, ...body } = JSON.parse(JSON.stringify(revocation)) as Record<string, unknown>
  return canonicalBytes(body)
}

/** The canonical bytes a revocation's signature covers: `revocation_id` present, only `signature` omitted, as an announcement's. */
export function revocationSignedBytes(revocation: RuntimeRevocation): Buffer {
  const { signature: _signature, ...body } = revocation
  return canonicalBytes(body as unknown as Record<string, unknown>)
}

/** The domain-separated id of a revocation body: the schema text, one NUL byte and the canonical body, read as `sha256:`. */
export function revocationId(body: RevocationBody): string {
  const digest = createHash('sha256').update(REVOCATION_SCHEMA, 'utf8').update(Buffer.from([0x00])).update(revocationIdBytes(body)).digest('hex')
  return `sha256:${digest}`
}

/** The canonical published text of a revocation: RFC 8785 order, two-space indentation, one final newline. */
export const canonicalRevocationText = (revocation: RuntimeRevocation): string => `${JSON.stringify(JSON.parse(canonicalBytes(revocation).toString('utf8')), null, 2)}\n`

/** The exact bytes a signature covers, as text, for a signer that wants them. */
export const revocationSignedText = (revocation: RuntimeRevocation): string => canonicalBytes(revocationSignedBytes(revocation) as unknown as Record<string, unknown>).toString('utf8')

/** The first schema issue, as `member: message`. */
function firstIssue(issues: readonly z.ZodIssue[]): string {
  const issue = issues[0]
  const path = issue?.path.map(part => typeof part === 'number' ? `[${String(part)}]` : String(part)).join('.') || '<root>'
  return `${path}: ${issue?.message ?? 'invalid'}`
}

/**
 * Validates one revocation structurally, then judges the binding between its signer and its signature declaration, as
 * `parseAnnouncement` does for an announcement. Whether this receiver pins the signer is a separate question, answered by the reading.
 */
export function parseRevocation(document: unknown): RuntimeRevocation {
  const result = RevocationSchema.safeParse(document)
  if (!result.success) {
    const foreign = result.error.issues.find(issue => issue.code === 'unrecognized_keys')
    if (foreign !== undefined) {
      const keys = (foreign as z.ZodIssue & { keys?: string[] }).keys ?? []
      throw new RevocationError('revocation_invalid', `unknown member ${keys.map(key => JSON.stringify(key)).join(', ')}`, foreign.path.join('.') || '<root>')
    }
    throw new RevocationError('revocation_invalid', firstIssue(result.error.issues))
  }
  const revocation = result.data
  const algorithm = revocation.signer.kind === 'release-workflow' ? 'sigstore-keyless' : 'ed25519'
  if (revocation.signature.algorithm !== algorithm) {
    throw new RevocationError('revocation_invalid', `signature.algorithm ${JSON.stringify(revocation.signature.algorithm)} is not ${JSON.stringify(algorithm)} for a ${revocation.signer.kind} signer`, 'signature.algorithm')
  }
  if (revocation.signer.kind === 'release-workflow' && revocation.signature.key_id !== undefined) {
    throw new RevocationError('revocation_invalid', 'signature.key_id is not a release-workflow signer\'s to name', 'signature.key_id')
  }
  if (revocation.signer.kind === 'participant-key' && revocation.signature.key_id !== revocation.signer.key_id) {
    throw new RevocationError('revocation_invalid', `signature.key_id ${JSON.stringify(revocation.signature.key_id)} is not the signer's ${JSON.stringify(revocation.signer.key_id)}`, 'signature.key_id')
  }
  if (revocation.signature.bundle_asset === REVOCATION_ASSET) {
    throw new RevocationError('revocation_invalid', 'signature.bundle_asset: the signed document is not its own detached bundle', 'signature.bundle_asset')
  }
  return revocation
}

/**
 * Reads one revocation text: duplicate members first, then the schema, then the id recomputed from its own body, exactly as
 * `readAnnouncementText` reads an announcement. A revocation has no expiry, but a future `issued_at` is refused against the observed
 * instant, so a document dated after the read is not evidence yet.
 */
export function readRevocationText(text: string, observation: { observed_at: string }): RuntimeRevocation {
  let value: unknown
  try { assertNoDuplicateMembers(text) } catch (error) {
    if (error instanceof StrictJsonError) throw new RevocationError('revocation_invalid', error.message)
    try { JSON.parse(text) } catch { throw new RevocationError('revocation_invalid', `not JSON: ${(error as Error).message}`) }
    throw error
  }
  try { value = JSON.parse(text) } catch { throw new RevocationError('revocation_invalid', 'not JSON') }
  const revocation = parseRevocation(value)
  const expected = revocationId(revocation)
  if (revocation.revocation_id !== expected) {
    throw new RevocationError('revocation_invalid', `revocation_id ${JSON.stringify(revocation.revocation_id)} does not cover the canonical body; the document's id is ${JSON.stringify(expected)}`, 'revocation_id')
  }
  const observed = Date.parse(observation.observed_at)
  if (!Number.isFinite(observed) || new Date(observed).toISOString() !== observation.observed_at) {
    throw new RevocationError('revocation_invalid', `observation.observed_at ${JSON.stringify(observation.observed_at)} is not an ISO-8601 UTC instant`, 'observed_at')
  }
  if (Date.parse(revocation.issued_at) > observed) {
    throw new RevocationError('revocation_invalid', `issued_at ${revocation.issued_at} is later than the observed ${observation.observed_at}`, 'issued_at')
  }
  return revocation
}

/**
 * Completes a revocation with its own `revocation_id`: the publisher's step before signing. Any id already present is replaced, as
 * `sealAnnouncement` replaces one, so a caller cannot keep a stale or foreign id in the document it signs.
 */
export function sealRevocation(value: unknown): RuntimeRevocation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new RevocationError('revocation_invalid', 'the document is not a JSON object')
  // The id covers the document without `revocation_id` and `signature`, so the id is replaced and the document is computed from its own
  // members only: a document sealed before it names its signature and one sealed after it both carry the same id.
  const { revocation_id: _previous, ...body } = JSON.parse(JSON.stringify(value)) as Record<string, unknown>
  return parseRevocation({ ...body, revocation_id: revocationId(body as RevocationBody) })
}

// --- Sources ------------------------------------------------------------------------------------------------------------------

/**
 * Where a revocation arrived from. The design requires that a receiver not depend on the revoked publisher's origin alone (§5.4), so
 * a caller reads the same signed document from any of these and the source is recorded with it as evidence. The source decides
 * nothing by itself: the pinned signature is what makes a revocation evidence, so a copy from any origin is admitted exactly as one
 * from the publisher's own release is, and a copy from several origins is kept with all of them.
 */
export const REVOCATION_SOURCE_KINDS = ['release', 'revoked-release', 'federation', 'mirror', 'operator'] as const
export type RevocationSourceKind = typeof REVOCATION_SOURCE_KINDS[number]

/**
 * One origin a revocation was read from. A source outside the revoked publisher's origin is the one the design asks for; none of them
 * is trusted for its contents, only for having delivered bytes that the pinned anchor signed.
 */
export interface RevocationSource {
  kind: RevocationSourceKind
  /** Where the bytes came from: a release assets URL, a participant id, or the path or URL an operator names. */
  origin: string
}

/** What a caller observed about one revocation, with the same care it observed an announcement's (#271). */
export interface RevocationEvidence {
  /** Whether the detached bundle verified over {@link revocationSignedBytes}. */
  bundle_verified: boolean
  /** The bundle's asset name, so a document naming another bundle is not silently accepted. */
  bundle_asset: string
  /** The detached Ed25519 signature, base64url, for a participant-key signer. */
  participant_signature?: string
  /** The revoked release's image signature result, when the caller also checked it: the withdrawal and the image it names share one signer. */
  image_signature?: { verified: boolean, identity: string, issuer: string | null }
  tools: string[]
}

// --- Records ------------------------------------------------------------------------------------------------------------------

const Sha256 = BareSha256
const SignerRecordSchema = z.object({
  kind: z.enum(['release-workflow', 'participant-key']),
  identity: z.string().min(1).max(400),
  issuer: z.string().max(400).nullable(),
  key_id: z.string().min(1).max(120).nullable(),
}).strict()
const SourceRecordSchema = z.object({
  kind: z.enum(REVOCATION_SOURCE_KINDS),
  origin: z.string().min(1).max(400),
}).strict()
const SeenSchema = z.object({
  first_seen_at: Timestamp,
  last_seen_at: Timestamp,
  tools: z.array(z.string().min(1).max(200)).max(16),
}).strict()

/** One announcement as this receiver read it: the operands of every equivocation and floor comparison. */
export const AnnouncementSideSchema = z.object({
  announcement_id: Sha256,
  publisher: z.string().min(1).max(200),
  component: z.string().min(1).max(64),
  version: z.string().min(1).max(80),
  sequence_scope: z.string().min(1).max(64),
  release_sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  manifest_digest: Sha256,
  image_digest: Sha256,
  image_repository: z.string().min(1).max(300),
  signer: SignerRecordSchema,
  sources: z.array(SourceRecordSchema).min(1).max(8),
  first_seen_at: Timestamp,
  last_seen_at: Timestamp,
}).strict()
export type AnnouncementSide = z.infer<typeof AnnouncementSideSchema>

/** The announcement a revocation matched, when this receiver had read it. */
export const RevocationMatchSchema = z.object({
  announcement_id: Sha256,
  version: z.string().min(1).max(80),
  component: z.string().min(1).max(64),
  /** `verified` or `context`: how the retained record of this announcement was kept; a refused receipt names no release, so it never matches. */
  outcome: z.enum(['verified', 'context']),
  /** The receipt of that announcement in this store, when one exists, so a reader can pair them. */
  receipt: z.string().min(1).max(400).nullable(),
}).strict()
export type RevocationMatch = z.infer<typeof RevocationMatchSchema>

/** The local alert a revoked adopted release raises: what it is about, and the action only a person may take. */
export const RevocationAlertSchema = z.object({
  kind: z.literal('revoked-adopted-release'),
  adopted: z.object({ version: z.string().min(1).max(80), image_repository: z.string().min(1).max(300), image_digest: Sha256 }).strict(),
  raised_at: Timestamp,
  /** The only thing this receiver does: tell a person. Nothing is uninstalled, replaced or pinned here. */
  action: z.literal('operator'),
  effects: z.object({ uninstalled: z.literal(false), upgraded: z.literal(false), edited_pin: z.literal(false), changed_runtime: z.literal(false) }).strict(),
}).strict()
export type RevocationAlert = z.infer<typeof RevocationAlertSchema>

/** The revocation as this receiver keeps it: the signed facts, every origin and when each was seen, the match, and the alert. */
export const RevocationRecordSchema = z.object({
  schema: z.literal(REVOCATION_RECORD_SCHEMA),
  revocation_id: Sha256,
  signer: SignerRecordSchema,
  target: RevocationTargetSchema,
  reason: RevocationReasonSchema,
  issued_at: Timestamp,
  sources: z.array(z.object({ kind: z.enum(REVOCATION_SOURCE_KINDS), origin: z.string().min(1).max(400) }).merge(SeenSchema)).min(1).max(8),
  /** The first and last read of any source: the revocation's lifetime here, not a claim about the publisher's. */
  first_seen_at: Timestamp,
  last_seen_at: Timestamp,
  match: RevocationMatchSchema.nullable(),
  alert: RevocationAlertSchema.nullable(),
  limitation: z.literal(STATE_STORE_LIMITATION),
}).strict()
export type RevocationRecord = z.infer<typeof RevocationRecordSchema>

/**
 * One conflict record. `sides` holds the announcements it is about — both sides of an equivocation — and `prior` the earlier
 * observation a lower-sequence refusal was compared with, so a record always names what a refusal rests on.
 */
export const ConflictRecordSchema = z.object({
  schema: z.literal(CONFLICT_SCHEMA),
  conflict_id: Sha256,
  code: z.enum(CONFLICT_CODES),
  refusal: z.enum(STATE_REFUSAL_CODES),
  detail: z.string().min(1).max(2000),
  sides: z.array(AnnouncementSideSchema).min(1).max(4),
  prior: AnnouncementSideSchema.nullable(),
  /** The revocation a `revocation_unmatched` or `revocation_alert` record is about, when it is about one. */
  revocation_id: Sha256.nullable(),
  first_seen_at: Timestamp,
  last_seen_at: Timestamp,
  /** A conflict refuses adoption until a person resolves it; nothing in this module resolves one. */
  adoption: z.literal('refused'),
  limitation: z.literal(STATE_STORE_LIMITATION),
}).strict()
export type ConflictRecord = z.infer<typeof ConflictRecordSchema>

// --- File names and the store directories ----------------------------------------------------------------------------------

/** The directories this slice adds to a store root. */
export const stateDirectories = (): readonly string[] => [REVOCATION_DIRECTORY, CONFLICT_DIRECTORY]

/** The file name of one revocation: its id without the algorithm, one file per revocation, as a record's. */
export const revocationFileName = (id: string): string => `${id.replace(/^sha256:/, '')}.json`
/** The file name of one conflict. */
export const conflictFileName = (id: string): string => `${id.replace(/^sha256:/, '')}.json`

/**
 * The domain-separated id of a conflict: the code, the refusal, the announcement the refusal is about and an extra discriminator, hashed
 * with the same domain separation the announcement and revocation ids use. Each conflict therefore has exactly one record, and a later
 * sighting extends it rather than creating a second.
 */
function conflictId(code: ConflictCode, refusal: StateRefusalCode, announcementId: string, extra: string): string {
  const digest = createHash('sha256').update('agent-federation/runtime-announcement-conflict/v1', 'utf8').update(Buffer.from([0x00]))
    .update(JSON.stringify({ code, refusal, announcement_id: announcementId, extra }), 'utf8').digest('hex')
  return `sha256:${digest}`
}

/** A store file name that cannot leave the store, as the receipt store checks one. */
function statePath(root: string, directory: string, file: string): string {
  if (!/^[0-9a-zA-Z][0-9a-zA-Z._-]*\.json$/.test(file)) throw new ReceiptStoreError(`refusing the file name ${JSON.stringify(file)}: a store holds plain .json names only`)
  return join(root, directory, file)
}

/**
 * One file of the store, read whole through its schema. It answers null only when the file is absent, which is the one case a reader
 * may treat as "this receiver never wrote it"; any other state refuses, so a store reads as ambiguous rather than as empty.
 */
function readStateFile<T>(path: string, schema: z.ZodType<T>, what: string): T | null {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch (error) {
    if ((error instanceof Error && 'code' in error ? (error as { code: unknown }).code : undefined) === 'ENOENT') return null
    throw new ReceiptStoreError(`${what}: unreadable`)
  }
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new ReceiptStoreError(`${what}: not JSON`) }
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new ReceiptStoreError(`${what}: ${firstIssue(parsed.error.issues)}`)
  return parsed.data
}

/**
 * Every document of one store directory, through its schema, plus each file that is not the document it should be. A file that does not
 * read is reported rather than skipped: a store that fails closed reads as ambiguous, never as one without a revocation or a conflict.
 */
function readStateDirectory<T>(directory: string, schema: z.ZodType<{ schema: string }> & { _output: T }, invalid: { file: string, reason: string }[]): T[] {
  const documents: T[] = []
  for (const file of listJson(directory)) {
    try {
      const document = readStateFile<unknown>(join(directory, file), schema as unknown as z.ZodType<unknown>, file)
      if (document !== null) documents.push(document as T)
    } catch (error) { if (!(error instanceof ReceiptStoreError)) throw error; invalid.push({ file: `${basename(directory)}/${file}`, reason: error.message }) }
  }
  return documents
}

/** The `.json` names of one directory, sorted; a missing directory reads as empty. */
function listJson(directory: string): string[] {
  try { return readdirSync(directory).filter(name => name.endsWith('.json') && !name.endsWith('.tmp')).sort() }
  catch (error) { if ((error instanceof Error && 'code' in error ? (error as { code: unknown }).code : undefined) === 'ENOENT') return []; throw error }
}

/**
 * Writes one document once, with the store's own rule (#271): the file is created under a temporary name and linked into place, so an
 * existing document is refused rather than replaced (a link answers `EEXIST` instead of overwriting), a reader never sees a half-written
 * file, and a failed write leaves the store as it was. It answers whether this call created the file.
 */
function writeStateOnce(path: string, text: string): boolean {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx' })
  try {
    linkSync(temporary, path)
    return true
  } catch (error) {
    if ((error instanceof Error && 'code' in error ? (error as { code: unknown }).code : undefined) !== 'EEXIST') throw error
    return false
  } finally {
    try { unlinkSync(temporary) } catch { /* the link is what counts; a temporary left behind is not a document */ }
  }
}

/** Everything a store keeps of this slice, each file through its schema; a file that is not the document is listed, never skipped. */
export interface StateContents {
  revocations: RevocationRecord[]
  conflicts: ConflictRecord[]
  invalid: { file: string, reason: string }[]
}

/** Reads the stored revocations and conflicts of a store. */
export function readState(store: ReceiptStore): StateContents {
  const invalid: { file: string, reason: string }[] = []
  // Both directories exist once a store is read: a reader never guesses whether an absent one means "nothing kept" or "not opened yet".
  for (const directory of stateDirectories()) mkdirSync(join(store.root, directory), { recursive: true })
  const revocations = readStateDirectory<RevocationRecord>(join(store.root, REVOCATION_DIRECTORY), RevocationRecordSchema, invalid)
  const conflicts = readStateDirectory<ConflictRecord>(join(store.root, CONFLICT_DIRECTORY), ConflictRecordSchema, invalid)
  return { revocations, conflicts, invalid }
}

/** What the store already knows: the #271 contents, this slice's revocation and conflict records, and the adopted release. */
export interface AnnouncementState {
  store: ReceiptStore
  contents: { records: VerifiedAnnouncementDocument[], receipts: AnnouncementReceipt[] }
  revocations: RevocationRecord[]
  conflicts: ConflictRecord[]
  /** The adopted-release record: read here, never written. */
  adopted: AdoptedReleaseRecord | null
}

/**
 * Builds the state of one store. An unreadable file of either kind makes the store ambiguous and refuses the run: a store that fails
 * closed reads as ambiguous, never as one without a revocation.
 */
export function announcementState(store: ReceiptStore): AnnouncementState {
  const contents = readStore(store)
  const state = readState(store)
  const invalid = [...contents.invalid, ...state.invalid]
  if (invalid.length > 0) throw new ReceiptStoreError(`the announcement store is ambiguous: ${invalid.map(entry => `${entry.file}: ${entry.reason}`).join('; ')}`)
  return { store, contents, revocations: state.revocations, conflicts: state.conflicts, adopted: readAdoptedRecord(store) }
}

// --- Reading a revocation as this receiver ----------------------------------------------------------------------------------------

/** The receiver's anchors: the #271 anchor, as a revocation reader needs it. */
export interface RevocationAnchor {
  /** The repository and workflow a release-workflow revocation must be signed by; null admits none. */
  release_workflow: { repository: string, workflow: string } | null
  /** The pinned participant keys, by participant id, as the trust surface reads them. */
  participant_pins: Record<string, Pin>
}

/** The outcome of reading one revocation: the document and where it came from, or every reason it is not evidence. */
export type RevocationReading =
  | { accepted: true, revocation: RuntimeRevocation, source: RevocationSource, tools: string[] }
  | { accepted: false, revocation: RuntimeRevocation | null, refusals: StateRefusal[] }

/**
 * Whether a revocation's signer is at the tag of the release it withdraws: a release-workflow revocation is signed by the workflow file of
 * the pinned repository at exactly `refs/tags/v<version>`, as an announcement of that release is, so the two bindings agree. A reading
 * that knows its target applies this one check to the document it already accepted; nothing is parsed or signature-checked twice.
 */
export function boundToTarget(revocation: RuntimeRevocation, anchor: RevocationAnchor, targetVersion: string): StateRefusal | null {
  if (revocation.signer.kind !== 'release-workflow' || anchor.release_workflow === null) return null
  const { repository } = anchor.release_workflow
  if (workflowAtTag(revocation.signer.identity, repository, targetVersion)) return null
  return { code: 'revocation_unpinned', detail: `signer.identity ${JSON.stringify(revocation.signer.identity)} is not a workflow of ${repository} at refs/tags/v${targetVersion}` }
}

/** Whether a release-workflow identity is a workflow file of a repository at exactly the tag of a version. */
const workflowAtTag = (identity: string, repository: string, version: string): boolean =>
  identity.startsWith(`https://github.com/${repository}/.github/workflows/`) && identity.endsWith(`@refs/tags/v${version}`)

/**
 * Reads one revocation as this receiver may use it: the schema, its id, the pinned signer and the detached signature. Nothing here
 * decides whether the target is known, and nothing here weighs where the bytes came from: an unknown target is still a revocation a
 * receiver keeps, so a later announcement for it is refused (§5.4), and a copy from outside the publisher's origin is admitted on its
 * signature alone — that is what the design asks a receiver to be able to read (§5.4).
 */
export function readRevocation(input: {
  text: string
  evidence: RevocationEvidence
  anchor: RevocationAnchor
  /** The version the target announcement is known to have here, for the workflow tag binding; null when it was never read here. */
  target_version: string | null
  source: RevocationSource
  observed_at: string
}): RevocationReading {
  const refusals: StateRefusal[] = []
  let revocation: RuntimeRevocation
  try { revocation = readRevocationText(input.text, { observed_at: input.observed_at }) } catch (error) {
    if (!(error instanceof RevocationError)) throw error
    return { accepted: false, revocation: null, refusals: [{ code: 'revocation_invalid', detail: `${error.code}: ${error.message} (${error.field})` }] }
  }
  const { signer, signature } = revocation
  if (input.evidence.bundle_asset !== signature.bundle_asset) {
    refusals.push({ code: 'revocation_signature_invalid', detail: `the bundle ${JSON.stringify(input.evidence.bundle_asset)} is not the one the revocation names, ${JSON.stringify(signature.bundle_asset)}` })
  }
  if (!input.evidence.bundle_verified) {
    refusals.push({ code: 'revocation_signature_invalid', detail: `the revocation bundle ${JSON.stringify(input.evidence.bundle_asset)} did not verify over the document's signed bytes` })
  }
  if (signer.kind === 'release-workflow') {
    if (input.anchor.release_workflow === null) {
      refusals.push({ code: 'revocation_unpinned', detail: 'no release workflow identity is pinned, so a release-workflow revocation is admitted nowhere' })
    } else {
      const { repository, workflow } = input.anchor.release_workflow
      const expected = `https://github.com/${repository}/${workflow}@refs/tags/`
      if (!signer.identity.startsWith(expected)) {
        refusals.push({ code: 'revocation_unpinned', detail: `signer.identity ${JSON.stringify(signer.identity)} is not ${JSON.stringify(expected)}<tag>` })
      }
      // The tag the signer is anchored at is bound to the target's version by `boundToTarget` once the target is known.
      const image = input.evidence.image_signature
      if (image !== undefined && (!image.verified || image.identity !== signer.identity || image.issuer !== signer.issuer)) {
        refusals.push({ code: 'revocation_signature_invalid', detail: `the revoked release's image signature did not verify under ${JSON.stringify(signer.identity)}` })
      }
    }
  } else {
    const pin = input.anchor.participant_pins[signer.identity]
    const key = pin?.keys.find(candidate => candidate.keyId === signer.key_id)
    if (pin === undefined) refusals.push({ code: 'revocation_unpinned', detail: `no pinned key set for ${JSON.stringify(signer.identity)}` })
    else if (key === undefined) refusals.push({ code: 'revocation_unpinned', detail: `the pin of ${pin.instanceId} names no key ${JSON.stringify(signer.key_id)}` })
    else if (!isAccepted(pin, key, Date.parse(input.observed_at))) refusals.push({ code: 'revocation_unpinned', detail: `pinned key ${JSON.stringify(signer.key_id)} is not usable at the observed instant` })
    else if (input.evidence.participant_signature === undefined) refusals.push({ code: 'revocation_signature_invalid', detail: `no detached Ed25519 signature is recorded for ${JSON.stringify(signer.identity)}` })
    else if (!ed25519Holds(key.publicKey, revocationSignedBytes(revocation), input.evidence.participant_signature)) refusals.push({ code: 'revocation_signature_invalid', detail: `the detached Ed25519 signature does not hold under the pinned key ${JSON.stringify(signer.key_id)}` })
  }
  if (refusals.length > 0) return { accepted: false, revocation, refusals }
  return { accepted: true, revocation, source: { kind: input.source.kind, origin: input.source.origin }, tools: [...input.evidence.tools] }
}

// --- The read of one revocation set --------------------------------------------------------------------------------------------

/**
 * One observation the caller made: the bytes of one revocation document, from one source, with its detached signature as the caller's
 * own tools saw it. Nothing about a source is trusted for its contents — the source is evidence of delivery, not of truth — and nothing
 * about a document is trusted before its id is recomputed.
 */
export interface RevocationObservation {
  text: string
  evidence: RevocationEvidence
  source: RevocationSource
}

/** One revocation accepted from one or more sources. */
export interface AcceptedRevocation { revocation: RuntimeRevocation, sources: RevocationSource[], tools: string[] }

/** The whole read: every revocation accepted, and every observation refused with its reasons. */
export interface RevocationSetReading {
  accepted: AcceptedRevocation[]
  refused: { source: RevocationSource, refusals: StateRefusal[] }[]
}

/**
 * Reads every observation of one revocation set. Documents are grouped by their own recomputed `revocation_id`, so two sources carrying
 * one revocation are one revocation with two sources and two different withdrawals of one target remain two — neither is chosen by
 * arrival time, and a copy from outside the publisher's origin is kept beside the publisher's own (§5.4).
 */
export function readRevocationSet(input: {
  observations: readonly RevocationObservation[]
  anchor: RevocationAnchor
  observed_at: string
  /** The version this receiver knows a target announcement to have, by its id; a target never read here answers null. */
  targetVersion: (announcementId: string) => string | null
}): RevocationSetReading {
  const byId = new Map<string, AcceptedRevocation>()
  const accepted: AcceptedRevocation[] = []
  const refused: RevocationSetReading['refused'] = []
  for (const observation of input.observations) {
    // One read per observation: the schema, the id and the signature are checked once, and the tag binding is asked of the document that
    // read accepted. A set reader cannot let the two answers drift apart, because there is only one answer to drift from.
    const reading = readRevocation({
      text: observation.text, evidence: observation.evidence, anchor: input.anchor, observed_at: input.observed_at, target_version: null, source: observation.source,
    })
    if (!reading.accepted) { refused.push({ source: observation.source, refusals: reading.refusals }); continue }
    // The version is read from a document whose id has been recomputed, so a workflow tag is only bound to a document this reader accepted.
    const version = input.targetVersion(reading.revocation.target.announcement_id)
    const unbound = version === null ? null : boundToTarget(reading.revocation, input.anchor, version)
    if (unbound !== null) { refused.push({ source: observation.source, refusals: [unbound] }); continue }
    const known = byId.get(reading.revocation.revocation_id)
    if (known === undefined) {
      const entry: AcceptedRevocation = { revocation: reading.revocation, sources: [reading.source], tools: [...reading.tools] }
      byId.set(reading.revocation.revocation_id, entry)
      accepted.push(entry)
      continue
    }
    if (!known.sources.some(source => source.kind === reading.source.kind && source.origin === reading.source.origin)) known.sources.push(reading.source)
    for (const tool of reading.tools) if (!known.tools.includes(tool)) known.tools.push(tool)
  }
  return { accepted, refused }
}

/**
 * The evidence a release-workflow signer's revocation carries: whether the detached bundle verified, the tools that said so, and — when
 * the caller also holds the revoked release's image signature — whether that image was signed by the same identity. The identity is bound
 * to a workflow file at a release tag by the revocation's own schema, and to the target's version by the reading.
 */
export function releaseAttestation(input: {
  bundle_verified: boolean
  tools: readonly string[]
  image_signature?: { verified: boolean, identity: string, issuer: string | null }
}): RevocationEvidence {
  return {
    bundle_verified: input.bundle_verified,
    bundle_asset: REVOCATION_BUNDLE_ASSET,
    ...(input.image_signature === undefined ? {} : { image_signature: { ...input.image_signature } }),
    tools: [...input.tools],
  }
}

/** The evidence a participant-key signer's revocation carries: the bundle result and the detached Ed25519 signature. */
export function participantAttestation(input: { bundle_verified: boolean, participant_signature: string, tools: readonly string[] }): RevocationEvidence {
  return { bundle_verified: input.bundle_verified, bundle_asset: REVOCATION_BUNDLE_ASSET, participant_signature: input.participant_signature, tools: [...input.tools] }
}

// --- Keeping what a read established -------------------------------------------------------------------------------------------

/** The signer a record names: as read, with a release-workflow key id absent. */
const signerRecordOf = (signer: RuntimeRevocation['signer'] | RuntimeAnnouncement['signer']): { kind: 'release-workflow' | 'participant-key', identity: string, issuer: string | null, key_id: string | null } =>
  ({ kind: signer.kind, identity: signer.identity, issuer: signer.issuer, key_id: signer.kind === 'participant-key' ? signer.key_id : null })

/** Two instants compared as instants rather than as text, for the later of two sightings. */
const later = (left: string, right: string): string => Date.parse(left) >= Date.parse(right) ? left : right

/** The announcement a revocation matched here, or null when this receiver never read it. */
export function matchRevocation(state: AnnouncementState, target: RevocationTarget): RevocationMatch | null {
  const record = state.contents.records.find(candidate => candidate.announcement_id === target.announcement_id && candidate.publisher === target.participant_id
    && candidate.component === target.component && candidate.manifest_digest === target.manifest_digest && candidate.image_digest === target.image_digest)
  const receipt = state.contents.receipts.find(candidate => candidate.announcement_id === target.announcement_id && candidate.publisher === target.participant_id
    && candidate.component === target.component && candidate.decision === 'verified')
  if (record !== undefined) {
    return { announcement_id: record.announcement_id, version: record.version, component: record.component, outcome: record.outcome, receipt: receipt === undefined ? null : `${RECEIPT_DIRECTORY}/${receiptFileOf(receipt)}` }
  }
  return null
}

/** The file name of a stored receipt, computed exactly as the #271 store computes it. */
function receiptFileOf(receipt: AnnouncementReceipt): string {
  const framed = [receipt.announcement_id, receipt.publisher, receipt.signer.identity, receipt.signer.key_id ?? ''].map(member => `${member.length}:${member}`).join('|')
  return `${createHash('sha256').update(framed, 'utf8').digest('hex')}.json`
}

/**
 * Stores one accepted revocation: the document, every source it was read from, the announcement it matched here and the alert it raised.
 * A second call for the same revocation from a new source extends its source list with that source's own sighting; it never introduces a
 * second file and never drops a source. A replay from a source the record already holds writes nothing and answers the stored record
 * unchanged, since it says nothing the record does not already say. That is what makes a revocation fetched through a second source
 * visible as evidence rather than silently absorbed, and what makes a replay of it harmless without losing the history.
 *
 * When the revoked release is the one this receiver adopted, the record carries a local alert naming the adopted release and the
 * operator action; nothing else about the runtime changes. No receipt, record, adopted-release file or pin is touched.
 */
export function observeRevocation(state: AnnouncementState, input: {
  accepted: AcceptedRevocation
  observed_at: string
}): { record: RevocationRecord, created: boolean, repeated: boolean } {
  const { revocation } = input.accepted
  const directory = join(state.store.root, REVOCATION_DIRECTORY)
  mkdirSync(directory, { recursive: true })
  const file = revocationFileName(revocation.revocation_id)
  const path = statePath(state.store.root, REVOCATION_DIRECTORY, file)
  const existing = readStateFile(path, RevocationRecordSchema, `revocation ${file}`)
  // One id names one document: a stored file of another body is a store that contradicts itself, refused rather than replaced.
  if (existing !== null && (existing.target.announcement_id !== revocation.target.announcement_id || existing.issued_at !== revocation.issued_at)) {
    throw new ReceiptStoreError(`revocation ${file} holds another revocation's record`)
  }
  const sources: RevocationRecord['sources'] = (existing?.sources ?? []).map(source => ({ ...source, tools: [...source.tools] }))
  for (const source of input.accepted.sources) {
    const seen = sources.find(candidate => candidate.kind === source.kind && candidate.origin === source.origin)
    if (seen === undefined) {
      if (sources.length >= 8) throw new ReceiptStoreError(`revocation ${file} was read from more than 8 sources; a record keeps at most 8`)
      sources.push({ kind: source.kind, origin: source.origin, first_seen_at: input.observed_at, last_seen_at: input.observed_at, tools: [...input.accepted.tools] })
      continue
    }
    seen.last_seen_at = later(seen.last_seen_at, input.observed_at)
    for (const tool of input.accepted.tools) if (!seen.tools.includes(tool)) seen.tools.push(tool)
  }
  const match = matchRevocation(state, revocation.target) ?? existing?.match ?? null
  const alert = existing?.alert ?? alertOf(revocation, state.adopted, input.observed_at)
  const record: RevocationRecord = {
    schema: REVOCATION_RECORD_SCHEMA,
    revocation_id: revocation.revocation_id,
    signer: signerRecordOf(revocation.signer),
    target: { ...revocation.target },
    reason: { ...revocation.reason },
    issued_at: revocation.issued_at,
    sources,
    first_seen_at: existing?.first_seen_at ?? input.observed_at,
    last_seen_at: later(existing?.last_seen_at ?? input.observed_at, input.observed_at),
    match,
    alert,
    limitation: STATE_STORE_LIMITATION,
  }
  // A revocation this store already holds, from every source this read names, is a replay: it carries nothing the record does not already
  // say, so the stored record is the answer unchanged and nothing is written. A replay is not a new sighting — the record never claims
  // the store was read again — and a read that names a source the record does not hold yet extends it, which is how a second source
  // becomes evidence.
  const known = existing !== null && input.accepted.sources.every(source => existing.sources.some(held => held.kind === source.kind && held.origin === source.origin))
  if (known) return { record: existing, created: false, repeated: true }
  // The document is read back through its own schema before anything touches the disk: a record the schema refuses must never become the
  // file the next read answers, so a failed store is a failed write and the previous record stays exactly where it was.
  const published = RevocationRecordSchema.parse(record)
  const created = writeState(path, documentText(published))
  const stored = readStateFile(path, RevocationRecordSchema, `revocation ${file}`)
  if (stored === null) throw new ReceiptStoreError(`revocation ${file} was written but cannot be read back`)
  return { record: stored, created, repeated: false }
}

/** The alert a revocation raises: only for the release this receiver adopted. It names the release and the operator action, and no more. */
function alertOf(revocation: RuntimeRevocation, adopted: AdoptedReleaseRecord | null, raisedAt: string): RevocationAlert | null {
  if (adopted === null) return null
  if (adopted.component !== revocation.target.component || adopted.image_digest !== revocation.target.image_digest) return null
  return {
    kind: 'revoked-adopted-release',
    adopted: { version: adopted.version, image_repository: adopted.image_repository, image_digest: adopted.image_digest },
    raised_at: raisedAt,
    action: 'operator',
    // The effects this module has on a revoked adopted release: none of them. A person decides what the host runs next.
    effects: { uninstalled: false, upgraded: false, edited_pin: false, changed_runtime: false },
  }
}

/**
 * Writes `text` to `path` atomically: the document goes to a temporary file in the same directory and is renamed over the target, and
 * `rename` replaces an existing directory entry in one step. The path therefore always names one complete document — the old one or the
 * new one — and never an absent file, not even between two system calls: a process that stops mid-write leaves the old document. Unlike a
 * link that has to wait for an unlink, this is the one replacement a store of records may use.
 */
function writeState(path: string, text: string): boolean {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx' })
  try {
    renameSync(temporary, path)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* the rename is what counts; a temporary left behind is not a record */ }
    throw error
  }
  return true
}

/**
 * Stores one conflict once. A second sighting of the same conflict adds the source it arrived from and moves its `last_seen_at`, which is
 * written atomically; it never writes a second record, so a conflict is one history however often either side is read again.
 */
export function recordConflict(state: AnnouncementState, conflict: ConflictInput): { record: ConflictRecord, created: boolean } {
  const directory = join(state.store.root, CONFLICT_DIRECTORY)
  mkdirSync(directory, { recursive: true })
  const file = conflictFileName(conflict.conflict_id)
  const path = statePath(state.store.root, CONFLICT_DIRECTORY, file)
  const existing = readStateFile(path, ConflictRecordSchema, `conflict ${file}`)
  if (existing === null) {
    const record: ConflictRecord = {
      schema: CONFLICT_SCHEMA,
      conflict_id: conflict.conflict_id,
      code: conflict.code,
      refusal: conflict.refusal,
      detail: conflict.detail,
      sides: conflict.sides.map(side => ({ ...side, sources: side.sources.map(source => ({ ...source })) })),
      prior: conflict.prior === null ? null : { ...conflict.prior, sources: conflict.prior.sources.map(source => ({ ...source })) },
      revocation_id: conflict.revocation_id,
      first_seen_at: conflict.observed_at,
      last_seen_at: conflict.observed_at,
      adoption: 'refused',
      limitation: STATE_STORE_LIMITATION,
    }
    writeStateOnce(path, documentText(record))
    const stored = readStateFile(path, ConflictRecordSchema, `conflict ${file}`)
    return { record: stored ?? record, created: true }
  }
  for (const side of conflict.sides) {
    const seen = existing.sides.find(candidate => candidate.announcement_id === side.announcement_id)
    if (seen === undefined) continue
    seen.last_seen_at = later(seen.last_seen_at, conflict.observed_at)
    for (const source of side.sources) if (!seen.sources.some(candidate => candidate.kind === source.kind && candidate.origin === source.origin)) seen.sources.push({ ...source })
  }
  const updated: ConflictRecord = { ...existing, last_seen_at: later(existing.last_seen_at, conflict.observed_at) }
  if (documentText(existing) === documentText(updated)) return { record: existing, created: false }
  // As with a revocation, a document the schema refuses is never written: the conflict record already there stays as it is.
  writeState(path, documentText(ConflictRecordSchema.parse(updated)))
  // The record the store answers, read back through its schema, so a caller never receives a document the store does not hold.
  return { record: readStateFile(path, ConflictRecordSchema, `conflict ${file}`) ?? updated, created: false }
}

// --- Sides: every announcement this receiver read, as a conflict reads it ------------------------------------------------------

/** One announcement as this receiver read it once, with where from and when. */
export interface SideInput {
  announcement: RuntimeAnnouncement
  sources: readonly RevocationSource[]
  observed_at: string
}

/**
 * The refusal of an announcement the #269 reader or the #271 policy rejected before any state could be judged: the closed code is this
 * module's, and the detail keeps the reader's own code, so a receiver stores one vocabulary. A document this refused is not a side of any
 * conflict and establishes none.
 */
export function invalidAnnouncement(cause: StateRefusal): AssessedRefusal {
  return {
    code: 'announcement_invalid',
    detail: `${cause.code}: ${cause.detail}`,
    revocation: null,
    conflict: null,
    establish: null,
  }
}

/**
 * The conflict a lower sequence is recorded as (§5.3): a candidate for a person, beside the announcement this receiver already reached in
 * that scope or adopted. It is a refusal of adoption, never a verdict that the lower sequence is malicious.
 */
export function lowerSequenceConflict(input: { side: AnnouncementSide, prior: AnnouncementSide, code: 'sequence_lower' | 'adopted_floor_lower', observed_at: string }): ConflictInput & { detail: string } {
  const { side, prior } = input
  const against = input.code === 'adopted_floor_lower'
    ? `is below the adopted release's ${prior.release_sequence} in the same scope ${JSON.stringify(side.sequence_scope)}; a rollback is an operator decision, never an announcement's`
    : `is below the ${prior.release_sequence} this receiver already reached in scope ${JSON.stringify(side.sequence_scope)}`
  return {
    conflict_id: conflictId(input.code, input.code, side.announcement_id, prior.announcement_id),
    code: input.code,
    refusal: input.code,
    detail: `release_sequence ${side.release_sequence} in scope ${JSON.stringify(side.sequence_scope)} ${against}`,
    sides: [side],
    prior,
    revocation_id: null,
    observed_at: input.observed_at,
  }
}

/** The side of one announcement this receiver just read: its signed facts, where from and when, and nothing else. */
export function sideOf(input: SideInput): AnnouncementSide {
  const { announcement } = input
  return {
    announcement_id: announcement.announcement_id,
    publisher: announcement.publisher.participant_id,
    component: announcement.release.component,
    version: announcement.release.version,
    sequence_scope: announcement.release.sequence_scope,
    release_sequence: announcement.release.release_sequence,
    manifest_digest: announcement.release.manifest_digest,
    image_digest: announcement.release.image_digest,
    image_repository: announcement.release.image_repository,
    signer: signerRecordOf(announcement.signer),
    sources: input.sources.map(source => ({ kind: source.kind, origin: source.origin })),
    first_seen_at: input.observed_at,
    last_seen_at: input.observed_at,
  }
}

/**
 * The side a retained verified record is. A record keeps no origin (§5.1), so the store itself is named rather than inventing a release
 * URL a reader could not check.
 */
export function sideOfRecord(record: VerifiedAnnouncementDocument): AnnouncementSide {
  return {
    announcement_id: record.announcement_id,
    publisher: record.publisher,
    component: record.component,
    version: record.version,
    sequence_scope: record.sequence_scope,
    release_sequence: record.release_sequence,
    manifest_digest: record.manifest_digest,
    image_digest: record.image_digest,
    image_repository: record.image_repository,
    signer: { ...record.signer },
    sources: [{ kind: 'operator', origin: `store:${RECORD_DIRECTORY}` }],
    first_seen_at: record.verified_at,
    last_seen_at: record.verified_at,
  }
}

/** Whether two sides are the same announcement: one id covering the same manifest and image digests. */
const sameAnnouncement = (left: AnnouncementSide, right: AnnouncementSide): boolean =>
  left.announcement_id === right.announcement_id && left.manifest_digest === right.manifest_digest && left.image_digest === right.image_digest

/** Whether two sides claim the same slot of one publisher's release history: what makes them an equivocation rather than two releases. */
const sameSlot = (left: AnnouncementSide, right: AnnouncementSide): boolean =>
  left.publisher === right.publisher && left.component === right.component && left.version === right.version
  && left.sequence_scope === right.sequence_scope && left.release_sequence === right.release_sequence

/** Whether a revocation names exactly this side: its publisher, its component and every digest it recorded. */
const revokes = (record: RevocationRecord, side: AnnouncementSide): boolean =>
  record.target.participant_id === side.publisher && record.target.component === side.component
  && record.target.announcement_id === side.announcement_id && record.target.manifest_digest === side.manifest_digest
  && record.target.image_digest === side.image_digest

/** The conflict that records one equivocation between two sides, or null when the pair is the same announcement. */
function equivocationOf(left: AnnouncementSide, right: AnnouncementSide): { conflict_id: string, detail: string } | null {
  if (!sameSlot(left, right) || sameAnnouncement(left, right)) return null
  const first = left.announcement_id < right.announcement_id ? left.announcement_id : right.announcement_id
  const second = first === left.announcement_id ? right.announcement_id : left.announcement_id
  const detail = `${first} and ${second} both claim ${left.version} at release_sequence ${left.release_sequence} in scope ${JSON.stringify(left.sequence_scope)} with different digests; the receiver records both sides, adopts neither and reports the conflict until a person resolves it`
  return { conflict_id: conflictId('equivocation', 'sequence_scope_conflict', first, second), detail }
}

// --- Deciding one announcement against what the store keeps --------------------------------------------------------------------

/** What one call to {@link recordConflict} carries: the record's own fields and the instant it was observed. */
export type ConflictInput = Omit<ConflictRecord, 'schema' | 'first_seen_at' | 'last_seen_at' | 'adoption' | 'limitation'> & { observed_at: string }

/** One refusal an assessment found, and what it is about. */
export interface AssessedRefusal extends StateRefusal {
  /** The revocation whose withdrawal produced it, when that is the reason. */
  revocation: RevocationRecord | null
  /** The conflict the refusal rests on or establishes, when there is one. */
  conflict: ConflictRecord | null
  /** The conflict record a caller writes for this refusal: absent when the state already holds it. */
  establish: ConflictInput | null
}

/** The outcome of one assessment. `revoked_by` names every revocation that matched, so a person sees all of them. */
export interface AnnouncementAssessment {
  refusals: AssessedRefusal[]
  revoked_by: RevocationRecord[]
}

/**
 * §5.3-5.5 over one announcement this receiver just read (§5.5 steps 5-6). The #271 policy has already judged the document — its schema,
 * its signer, its artifacts and its compatibility — so a refusal here is about the state this receiver keeps:
 *
 * 1. **revocation** (§5.4): a stored revocation naming this announcement — publisher, component, id, manifest digest, image digest — refuses
 *    it. A withdrawal is reported first and is not softened by any other check;
 * 2. **equivocation** (§5.4): another announcement of the same `(publisher, component, version, scope, sequence)` with another id, manifest
 *    digest or image digest makes this side half of a conflict. Both sides are recorded with their own sightings and sources, neither is
 *    adopted, and nothing here compares their `verified_at`: the earlier sighting does not win, and a side read second is refused for the
 *    record the first one established;
 * 3. **floors** (§5.3): a `sequence_lower` or `adopted_floor_lower` conflict already recorded for this announcement refuses it again, so a
 *    refusal is never re-judged from a later timestamp.
 *
 * Expiry is the caller's: §5.2 keeps an expired announcement as context, and nothing here turns expiry into a revocation.
 */
export function assessAnnouncement(state: AnnouncementState, input: { side: AnnouncementSide }): AnnouncementAssessment {
  return stateRefusals(state, input.side)
}

/** The body of {@link assessAnnouncement}, for the helpers beside it that answer one part of the same question. */
function stateRefusals(state: AnnouncementState, side: AnnouncementSide): AnnouncementAssessment {
  const refusals: AssessedRefusal[] = []
  const revokedBy = state.revocations.filter(record => revokes(record, side))
  const first = revokedBy[0]
  if (first !== undefined) {
    refusals.push({
      code: 'revocation_revoked',
      detail: `the publisher withdrew ${side.announcement_id} by revocation ${first.revocation_id} (${first.reason.reason_class}): ${first.reason.reason}`,
      revocation: first,
      conflict: null,
      establish: null,
    })
  }
  // The retained verified records are the sides (§5.1): a receipt carries no release version, so it names no slot and is not half of an
  // equivocation. A failed verification is already a refusal; it is not a second claim about one release.
  const others = state.contents.records.filter(record => record.publisher === side.publisher && record.component === side.component).map(sideOfRecord)
  for (const other of others) {
    const equivocation = equivocationOf(side, other)
    if (equivocation === null) continue
    const recorded = state.conflicts.find(candidate => candidate.code === 'equivocation' && candidate.conflict_id === equivocation.conflict_id)
    const establish = {
      conflict_id: equivocation.conflict_id,
      code: 'equivocation' as const,
      refusal: 'sequence_scope_conflict' as const,
      detail: equivocation.detail,
      sides: [side, other],
      prior: null,
      revocation_id: null,
      observed_at: side.last_seen_at,
    }
    refusals.push({
      code: 'sequence_scope_conflict',
      detail: recorded === undefined ? equivocation.detail : `${recorded.detail} (recorded as conflict ${recorded.conflict_id})`,
      revocation: null,
      conflict: recorded ?? null,
      establish: recorded === undefined ? establish : null,
    })
  }
  // A conflict this receiver already recorded for this announcement refuses it again: an equivocation never clears because one side
  // was read later, and a floor is never re-judged from the newest timestamp.
  for (const record of state.conflicts) {
    if (record.code !== 'equivocation' && record.code !== 'sequence_lower' && record.code !== 'adopted_floor_lower') continue
    if (!record.sides.some(recorded => recorded.announcement_id === side.announcement_id)) continue
    if (refusals.some(refusal => refusal.code === record.refusal)) continue
    refusals.push({ code: record.refusal, detail: `${record.detail} (recorded as conflict ${record.conflict_id})`, revocation: null, conflict: record, establish: null })
  }
  return { refusals, revoked_by: revokedBy }
}

/**
 * Stores what one assessment established: the conflict an equivocation is. Nothing else needs writing — the refused side keeps its own
 * #271 receipt — and a conflict already stored is not written again.
 */
export function keepAssessment(state: AnnouncementState, assessment: AnnouncementAssessment): ConflictRecord[] {
  const written: ConflictRecord[] = []
  for (const refusal of assessment.refusals) {
    if (refusal.establish === null) continue
    if (written.some(record => record.conflict_id === refusal.establish?.conflict_id)) continue
    written.push(recordConflict(state, refusal.establish).record)
  }
  return written
}

// --- The typed refusal and conflict vocabulary, as tests read them ------------------------------------------------------------

/** One refusal code with the sentence a report gives for it: the documentation of the closed vocabulary, kept beside it. */
export const STATE_REFUSAL_DETAILS: Readonly<Record<StateRefusalCode, string>> = {
  announcement_invalid: 'the announcement document itself was refused (the #269 schema code is in the detail), so no state was judged',
  revocation_invalid: 'a revocation document was refused structurally: its schema, an unknown member, its signer binding, or an id that does not cover its body',
  revocation_unpinned: 'the revocation\'s signer is not the pinned anchor of this receiver, or not at the tag of the release it withdraws',
  revocation_signature_invalid: 'the revocation\'s detached signature or bundle did not verify over exactly the bytes it names',
  revocation_revoked: 'a stored revocation of this receiver names this announcement: the publisher withdrew it',
  revocation_unmatched: 'a revocation names an announcement this receiver never read; it is kept as evidence for a later announcement, not adopted',
  revocation_replay: 'this receiver already holds this revocation from the same source; the stored record answers, nothing is written again',
  sequence_scope_conflict: 'this announcement and a retained one claim the same release slot with different digests: an equivocation, or a lower sequence in another scope',
  sequence_lower: 'a floor this receiver already recorded refuses this announcement again',
  adopted_floor_lower: 'this announcement is below the adopted release in its own scope; a rollback is an operator decision, never an announcement\'s',
  announcement_expired: 'the announcement expired: it is context, never adoption grounds',
}

/** One conflict code with the sentence a record gives for it. */
export const CONFLICT_DETAILS: Readonly<Record<ConflictCode, string>> = {
  equivocation: 'two signed announcements of one (publisher, component, version, scope, sequence) disagree; both are recorded and neither is adopted until a person resolves it',
  sequence_lower: 'the announcement is below a floor this receiver already recorded',
  adopted_floor_lower: 'the announcement is below the adopted release in the same scope',
  expired: 'the announcement expired and is kept as context',
  revocation_unmatched: 'a revocation matched no announcement this receiver read; it is kept until one arrives',
  revocation_alert: 'a revocation matched the release this receiver adopted; a local alert names it and nothing on the runtime changes',
}
