/**
 * The receiver's announcement receipt and its two local records (design record 024 §5.1 and §5.6, issue #271): what this receiver
 * verified, what it only read as a claim, and — by explicit limitation — what a local file can never prove.
 *
 * A receipt separates the two halves the design keeps apart:
 *
 * - `verified` is what this receiver checked: the signer anchor, the release manifest digest, the image reference, the
 *   compatibility the manifest declares, the sequence and its scope, the tools and the instant. A host updater may consume it;
 * - `claims` is the signed prose a person reads: the changelog, the migration advice, the rollback candidate, the protocol
 *   declarations. It is signed and it is not independently verified, and nothing in this module turns it into an instruction.
 *
 * A receipt is written once and de-duplicated by `(announcement_id, publisher, signer, key_id)` (§5.6): a second verification of the
 * same document answers the receipt that already exists rather than a second file, and two different documents for one key never
 * share a receipt file name. The file name is that tuple hashed by SHA-256, so a name is stable across runs and cannot be steered by a
 * document's own text.
 *
 * The store states its limitation in code and in every receipt: the receipt is tamper-evident only relative to this receiver's
 * anchor, a same-UID process that can write the store can replace a receipt, and the store is not remote attestation (§5.6, §7). The
 * write is a create-only `wx` open under a temporary name followed by a link into place, which refuses an existing receipt instead of
 * overwriting it, and the file is read back through the strict schema before it is reported written.
 *
 * Two records are read and only one is written: the verified-announcement record (§5.1, retained after expiry and after the
 * announcement drops out of a discovery list, the operand of the replay and conflict checks) and the adopted-release record, which
 * this slice never writes: adoption is an operator decision followed by a host update (§2). Revocation and equivocation storage are
 * #272; a receipt may record a conflict refusal, but nothing here decides a revocation.
 *
 * This module writes files and nothing else: it starts no container, contacts no registry, reads no clock and changes no runtime pin.
 */
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { canonicalJson } from '../packs/jcs.ts'
import { ANNOUNCEMENT_DESIGN_RECORD } from './announcement.ts'
import { policyRefusalCodes, sha256Of, type AdoptedReleaseRecord, type AnnouncementPolicyRefusal, type VerifiedAnnouncementFacts, type VerifiedAnnouncementRecord } from './announcement-policy.ts'

/** The receipt schema this slice writes; a newer one is refused rather than partially read. */
export const RECEIPT_SCHEMA = 'agent-federation/runtime-announcement-receipt/v1' as const
/** The verified-record schema, one retained announcement per file. */
export const RECORD_SCHEMA = 'agent-federation/runtime-announcement-record/v1' as const
/** The adopted-release record schema; this slice reads it and never writes it. */
export const ADOPTED_SCHEMA = 'agent-federation/runtime-adopted-release/v1' as const
/** The fixed directory of the receipts inside the store root. */
export const RECEIPT_DIRECTORY = 'receipts' as const
/** The fixed directory of the retained verified-announcement records. */
export const RECORD_DIRECTORY = 'records' as const
/** The file name of the adopted-release record, which is read and never written here. */
export const ADOPTED_FILE = 'adopted-release.json' as const

/**
 * The limitation every receipt states, verbatim: a same-UID writer can replace a receipt and its anchors, and no receipt is remote
 * attestation. It is a constant so a test can assert that every written receipt carries the sentence.
 */
export const LOCAL_STORE_LIMITATION =
  'This receipt is tamper-evident only relative to this receiver\'s local trust anchor. A same-UID process that can write the receipt store can replace this receipt and its anchors; the store is not remote attestation and proves neither the publisher\'s current state nor an adoption.' as const

// --- The receipt document -----------------------------------------------------------------------------------------------------

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'Use the bare digest sha256:<64 lowercase hex>')
const Timestamp = z.string().refine(value => {
  const millis = Date.parse(value)
  return Number.isFinite(millis) && new Date(millis).toISOString() === value
}, 'Use an ISO-8601 UTC timestamp with millisecond precision')

/** The signer a receipt names, as verification read it; `key_id` is null for a keyless release workflow. */
export const ReceiptSignerSchema = z.object({
  kind: z.enum(['release-workflow', 'participant-key']),
  identity: z.string().min(1).max(400),
  issuer: z.string().max(400).nullable(),
  key_id: z.string().min(1).max(120).nullable(),
}).strict()

/**
 * What this receiver verified. Every member is a fact of a check that ran, and the compatibility ranges are the manifest's own, not
 * the announcement's projection of them.
 */
export const ReceiptVerifiedSchema = z.object({
  verification: z.literal('announcement-signature+release-manifest'),
  signer: ReceiptSignerSchema,
  verified_at: Timestamp,
  tools: z.array(z.string().min(1).max(200)).max(16),
  manifest_digest: Sha256,
  image_repository: z.string().min(1).max(300),
  image_digest: Sha256,
  compatibility: z.object({ dsh: z.string().min(1).max(120), node: z.string().min(1).max(120), broker_protocol: z.string().min(1).max(20), platform: z.string().min(1).max(40) }).strict(),
  release_sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  sequence_scope: z.string().min(1).max(64),
  floor: z.array(z.object({ scope: z.string().min(1).max(64), sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), source: z.enum(['verified-record', 'adopted-release']) }).strict()).max(16),
}).strict()

/**
 * What the announcement claims and the receiver records without verifying: prose a person reads. `declared_requires` is the
 * announcement's projection, kept beside the manifest's own ranges so the two are comparable, and never replacing them.
 */
export const ReceiptClaimsSchema = z.object({
  changes: z.object({ summary: z.string().min(1).max(2000), highlights: z.array(z.string().min(1).max(500)).max(50), change_classes: z.array(z.string().min(1).max(40)).max(8) }).strict(),
  migration: z.object({ required: z.boolean(), state_schema: z.string().min(1).max(40), operator_actions: z.array(z.string().min(1).max(500)).max(50), configuration_changes: z.array(z.string().min(1).max(500)).max(50) }).strict(),
  rollback_candidate: z.object({ version: z.string().min(1).max(80), image_digest: Sha256, release_sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict(),
  protocol_declarations: z.object({ uia: z.string().max(80).nullable(), pap: z.string().max(80).nullable(), fer: z.string().max(80).nullable() }).strict(),
  declared_requires: z.object({ dsh: z.string().min(1).max(120), node: z.string().min(1).max(120), broker_protocol: z.string().min(1).max(20), platform: z.array(z.string().min(1).max(40)).max(8) }).strict(),
}).strict()

/** One refusal as the receipt records it: the closed code and the sentence naming what failed. */
export const ReceiptRefusalSchema = z.object({
  // The code is the policy's closed vocabulary: a receipt naming a code this slice does not produce is not one this receiver wrote.
  code: z.enum(policyRefusalCodes as [AnnouncementPolicyRefusal['code'], ...AnnouncementPolicyRefusal['code'][]]),
  detail: z.string().min(1).max(2000),
}).strict()

/** One receipt. `verified` is absent only when the decision is a refusal whose document could not be read far enough to report facts. */
export const ReceiptSchema = z.object({
  schema: z.literal(RECEIPT_SCHEMA),
  design_record: z.literal(ANNOUNCEMENT_DESIGN_RECORD),
  announcement_id: Sha256,
  publisher: z.string().min(1).max(200),
  component: z.string().min(1).max(64),
  decision: z.enum(['verified', 'refused']),
  /** The signer the document declares, so a refused receipt is de-duplicated by the same tuple a verified one is. */
  signer: ReceiptSignerSchema,
  verified: ReceiptVerifiedSchema.nullable(),
  claims: ReceiptClaimsSchema.nullable(),
  refusals: z.array(ReceiptRefusalSchema).max(64),
  /** Whether the receipt records an announcement whose expiry had passed: retained and displayed as context, never as adoption grounds. */
  expired: z.boolean(),
  limitation: z.literal(LOCAL_STORE_LIMITATION),
}).strict()
export type AnnouncementReceipt = z.infer<typeof ReceiptSchema>

/** The retained verified-announcement record, one per announcement, with the receipt's limitation. */
export const VerifiedRecordSchema = z.object({
  schema: z.literal(RECORD_SCHEMA),
  announcement_id: Sha256,
  publisher: z.string().min(1).max(200),
  component: z.string().min(1).max(64),
  version: z.string().min(1).max(80),
  manifest_digest: Sha256,
  image_repository: z.string().min(1).max(300),
  image_digest: Sha256,
  release_sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  sequence_scope: z.string().min(1).max(64),
  signer: ReceiptSignerSchema,
  outcome: z.enum(['verified', 'context']),
  issued_at: Timestamp,
  expires_at: Timestamp,
  verified_at: Timestamp,
  tools: z.array(z.string().min(1).max(200)).max(16),
  limitation: z.literal(LOCAL_STORE_LIMITATION),
}).strict()
export type VerifiedAnnouncementDocument = z.infer<typeof VerifiedRecordSchema>

/** The adopted-release record a receiver's operator keeps; read here, never written by this slice. */
export const AdoptedRecordSchema = z.object({
  schema: z.literal(ADOPTED_SCHEMA),
  component: z.string().min(1).max(64),
  version: z.string().min(1).max(80),
  image_repository: z.string().min(1).max(300),
  image_digest: Sha256,
  release_sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  sequence_scope: z.string().min(1).max(64),
}).strict()

// --- Keys and names -----------------------------------------------------------------------------------------------------------

/** The de-duplication tuple of §5.6: one receipt per announcement, publisher, signer and key. */
export interface ReceiptKey {
  announcement_id: string
  publisher: string
  signer: string
  key_id: string | null
}

/** The de-duplication tuple of a verified outcome, read from the document and the verified facts. */
export function receiptKeyOf(input: { announcement_id: string, publisher: string, signer: { identity: string, key_id: string | null } }): ReceiptKey {
  return { announcement_id: input.announcement_id, publisher: input.publisher, signer: input.signer.identity, key_id: input.signer.key_id }
}

/**
 * The stable file name of one receipt: `sha256` over the four tuple members in fixed order, written as hex. Fixed order and a
 * separator that no member may contain keep two tuples from colliding by concatenation; the members themselves are length-prefixed.
 */
export function receiptFileName(key: ReceiptKey): string {
  const members = [key.announcement_id, key.publisher, key.signer, key.key_id ?? '']
  const framed = members.map(member => `${member.length}:${member}`).join('|')
  return `${createHash('sha256').update(framed, 'utf8').digest('hex')}.json`
}

/** The stable file name of one retained record: the announcement id without its algorithm, so one announcement has one file. */
export const recordFileName = (announcementId: string): string => `${announcementId.replace(/^sha256:/, '')}.json`

// --- Building ----------------------------------------------------------------------------------------------------------------

/** The announcement as a receipt reads it: the verified facts and the claims, both read from one document. */
export interface ReceiptInput {
  announcement: {
    announcement_id: string
    publisher: { participant_id: string }
    release: { component: string, version: string }
    issued_at: string
    expires_at: string
    changes: { summary: string, highlights: string[], change_classes: string[] }
    migration: { required: boolean, state_schema: string, operator_actions: string[], configuration_changes: string[] }
    rollback: { candidate_version: string, candidate_image_digest: string, candidate_sequence: number }
    protocol_declarations: { uia: string | null, pap: string | null, fer: string | null }
    requires: { dsh: string, node: string, broker_protocol: string, platform: string[] }
  }
  /** The signer the document declares, as read: the receipt's de-duplication names it whether or not verification passed. */
  signer: { kind: 'release-workflow' | 'participant-key', identity: string, issuer: string | null, key_id: string | null }
  /** The facts a verified outcome recorded, or null for a refusal that never reached them. */
  facts: VerifiedAnnouncementFacts | null
  refusals: AnnouncementPolicyRefusal[]
  expired: boolean
}

/**
 * The receipt of one verification: `verified` from the facts and `claims` from the document. The claims block is built from the same
 * document the signature covers, and nothing in it is checked against the release: that is what the split says.
 */
export function buildReceipt(input: ReceiptInput): AnnouncementReceipt {
  const { announcement } = input
  return {
    schema: RECEIPT_SCHEMA,
    design_record: ANNOUNCEMENT_DESIGN_RECORD,
    announcement_id: announcement.announcement_id,
    publisher: announcement.publisher.participant_id,
    component: announcement.release.component,
    decision: input.facts === null ? 'refused' : 'verified',
    signer: input.facts === null ? { ...input.signer } : { ...input.facts.signer },
    verified: input.facts === null ? null : {
      verification: input.facts.verification,
      signer: { ...input.facts.signer },
      verified_at: input.facts.verified_at,
      tools: [...input.facts.tools],
      manifest_digest: input.facts.manifest_digest,
      image_repository: input.facts.image_repository,
      image_digest: input.facts.image_digest,
      compatibility: { ...input.facts.compatibility },
      release_sequence: input.facts.release_sequence,
      sequence_scope: input.facts.sequence_scope,
      floor: input.facts.floor.map(floor => ({ ...floor })),
    },
    claims: {
      changes: { summary: announcement.changes.summary, highlights: [...announcement.changes.highlights], change_classes: [...announcement.changes.change_classes] },
      migration: {
        required: announcement.migration.required,
        state_schema: announcement.migration.state_schema,
        operator_actions: [...announcement.migration.operator_actions],
        configuration_changes: [...announcement.migration.configuration_changes],
      },
      rollback_candidate: { version: announcement.rollback.candidate_version, image_digest: announcement.rollback.candidate_image_digest, release_sequence: announcement.rollback.candidate_sequence },
      protocol_declarations: { ...announcement.protocol_declarations },
      declared_requires: { dsh: announcement.requires.dsh, node: announcement.requires.node, broker_protocol: announcement.requires.broker_protocol, platform: [...announcement.requires.platform] },
    },
    refusals: input.refusals.map(refusal => ({ code: refusal.code, detail: refusal.detail })),
    expired: input.expired,
    limitation: LOCAL_STORE_LIMITATION,
  }
}

/** The retained record a verified (or context) outcome is kept as: the operand of the replay and conflict checks. */
export function buildVerifiedRecord(input: { announcement: ReceiptInput['announcement'], facts: VerifiedAnnouncementFacts, outcome: 'verified' | 'context' }): VerifiedAnnouncementDocument {
  const { announcement, facts } = input
  return {
    schema: RECORD_SCHEMA,
    announcement_id: announcement.announcement_id,
    publisher: announcement.publisher.participant_id,
    component: announcement.release.component,
    version: announcement.release.version,
    manifest_digest: facts.manifest_digest,
    image_repository: facts.image_repository,
    image_digest: facts.image_digest,
    release_sequence: facts.release_sequence,
    sequence_scope: facts.sequence_scope,
    signer: { ...facts.signer },
    outcome: input.outcome,
    issued_at: announcement.issued_at,
    expires_at: announcement.expires_at,
    verified_at: facts.verified_at,
    tools: [...facts.tools],
    limitation: LOCAL_STORE_LIMITATION,
  }
}

/** The canonical text of a receipt or record: RFC 8785 member order with two-space indentation and one final newline. */
export const documentText = (document: unknown): string => `${JSON.stringify(JSON.parse(canonicalJson(document)), null, 2)}\n`

// --- The store ---------------------------------------------------------------------------------------------------------------

/** One directory a receiver keeps its announcement state in. It is written through the receipt store and read back by the CLI. */
export interface ReceiptStore {
  /** The store root as the caller gave it; every file name a caller reports is relative to it. */
  root: string
}

/** One written file: where it is and whether this call created it or found it already there. */
export interface StoredFile { path: string, created: boolean }

/** The outcome of storing a receipt: the receipt that exists for its tuple, and whether this call wrote it. */
export interface ReceiptWrite { receipt: AnnouncementReceipt, file: string, created: boolean }

/** The receipts and records a store holds, read back through their strict schemas. */
export interface StoreContents { receipts: AnnouncementReceipt[], records: VerifiedAnnouncementDocument[], invalid: { file: string, reason: string }[] }

const parseOrThrow = <T>(schema: z.ZodType<T>, value: unknown, what: string): T => {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new ReceiptStoreError(`${what}: ${issue?.path.join('.') ?? 'document'}: ${issue?.message ?? 'invalid'}`)
  }
  return parsed.data
}

/** A store whose file names are single, printable names: a name with a path separator would write outside the store. */
function storePath(root: string, directory: string, file: string): string {
  if (!/^[0-9a-zA-Z][0-9a-zA-Z._-]*\.json$/.test(file)) throw new ReceiptStoreError(`refusing the file name ${JSON.stringify(file)}: a store holds plain .json names only`)
  return join(root, directory, file)
}

/** A refusal of the store itself: a file that is not the document it should be, or a name that would leave the store. */
export class ReceiptStoreError extends Error {
  constructor(message: string) { super(message); this.name = 'ReceiptStoreError' }
}

/** Opens (creating when needed) the receipts and records directories of a store root. */
export function openStore(root: string): ReceiptStore {
  // NOSONAR(S8707): the store root is the operator's own directory and the child is a fixed store name.
  mkdirSync(join(root, RECEIPT_DIRECTORY), { recursive: true }) // NOSONAR(S8707)
  mkdirSync(join(root, RECORD_DIRECTORY), { recursive: true }) // NOSONAR(S8707)
  return { root }
}

/** Reads one JSON file of the store, duplicate members refused first like every other untrusted document here. */
function readDocumentFile<T>(path: string, schema: z.ZodType<T>, what: string): T {
  let text: string
  // NOSONAR(S8707): a store file, its name derived from a digest of the tuple or the announcement id and checked by `storePath`.
  try { text = readFileSync(path, 'utf8') } // NOSONAR(S8707)
  catch (error) { throw new ReceiptStoreError(`${what}: unreadable (${(error instanceof Error && 'code' in error ? (error as { code: unknown }).code : undefined) ?? 'error'})`) }
  let value: unknown
  try { value = JSON.parse(text) }
  catch { throw new ReceiptStoreError(`${what}: not JSON`) }
  return parseOrThrow(schema, value, what)
}

/**
 * Writes one document once: the file is created under a temporary name and linked into place, so an existing file is never replaced
 * (a link answers `EEXIST` rather than overwriting), a reader never sees a half-written document, and a failed write leaves the store
 * as it was. It answers whether this call created the file; when it did not, the file already there is the one that counts and the
 * caller compares.
 */
function writeOnce(path: string, text: string): StoredFile {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`
  // NOSONAR(S8707): the target a store derived and validated; the temporary name adds only this process's id and the clock.
  writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx' }) // NOSONAR(S8707)
  try {
    linkSync(temporary, path) // NOSONAR(S8707): the validated target; the write-once link is what refuses an existing receipt.
    return { path, created: true }
  } catch (error) {
    if ((error instanceof Error && 'code' in error ? (error as { code: unknown }).code : undefined) !== 'EEXIST') throw error
    return { path, created: false }
  } finally {
    try { unlinkSync(temporary) } catch { /* the link is what counts; a temporary left behind is not a receipt */ } // NOSONAR(S8707): the temporary this call created.
  }
}

/**
 * Stores one receipt under its de-duplication tuple, once. A second call for the same tuple answers the receipt already stored after
 * reading it back through the strict schema, and never rewrites it: a receipt records what one verification saw, and a replacement
 * would silently change that history.
 */
export function storeReceipt(store: ReceiptStore, receipt: AnnouncementReceipt): ReceiptWrite {
  const validated = parseOrThrow(ReceiptSchema, receipt, 'receipt')
  const key = receiptKeyOf({ announcement_id: validated.announcement_id, publisher: validated.publisher, signer: { identity: validated.signer.identity, key_id: validated.signer.key_id } })
  const path = storePath(store.root, RECEIPT_DIRECTORY, receiptFileName(key))
  const written = writeOnce(path, documentText(validated))
  if (!written.created) {
    const existing = readDocumentFile(path, ReceiptSchema, `receipt ${receiptFileName(key)}`)
    if (existing.announcement_id !== validated.announcement_id) throw new ReceiptStoreError(`receipt ${receiptFileName(key)} already holds another announcement's receipt`)
    return { receipt: existing, file: receiptFileName(key), created: false }
  }
  return { receipt: validated, file: receiptFileName(key), created: true }
}

/**
 * Stores one retained verified-announcement record, once: the same write-once rule as a receipt, since a record is the operand of
 * replay and sequence checks and replacing it would rewrite the history those checks read. The file is read back through the record
 * schema, exactly as a receipt is, so a store never reports a record it cannot read.
 */
export function storeVerifiedRecord(store: ReceiptStore, record: VerifiedAnnouncementDocument): StoredFile {
  const validated = parseOrThrow(VerifiedRecordSchema, record, 'record')
  const file = recordFileName(validated.announcement_id)
  const written = writeOnce(storePath(store.root, RECORD_DIRECTORY, file), documentText(validated))
  const stored = readDocumentFile(written.path, VerifiedRecordSchema, `record ${file}`)
  if (stored.announcement_id !== validated.announcement_id) throw new ReceiptStoreError(`record ${file} holds another announcement's record`)
  return { path: `${RECORD_DIRECTORY}/${file}`, created: written.created }
}

/**
 * Reads everything a store holds: every receipt and every retained record, each through its own schema, and each file that does not
 * parse reported rather than skipped. An unreadable file is listed and not used: a store that fails closed reads as ambiguous, never
 * as empty.
 */
export function readStore(store: ReceiptStore): StoreContents {
  const receipts: AnnouncementReceipt[] = []
  const records: VerifiedAnnouncementDocument[] = []
  const invalid: { file: string, reason: string }[] = []
  for (const file of listJson(join(store.root, RECEIPT_DIRECTORY))) {
    try { receipts.push(readDocumentFile(join(store.root, RECEIPT_DIRECTORY, file), ReceiptSchema, `receipt ${file}`)) }
    catch (error) { if (!(error instanceof ReceiptStoreError)) throw error; invalid.push({ file, reason: error.message }) }
  }
  for (const file of listJson(join(store.root, RECORD_DIRECTORY))) {
    try { records.push(readDocumentFile(join(store.root, RECORD_DIRECTORY, file), VerifiedRecordSchema, `record ${file}`)) }
    catch (error) { if (!(error instanceof ReceiptStoreError)) throw error; invalid.push({ file, reason: error.message }) }
  }
  return { receipts, records, invalid }
}

/** The `.json` names of one store directory, sorted, so a read is deterministic. A missing directory reads as empty. */
function listJson(directory: string): string[] {
  try { return readdirSync(directory).filter(name => name.endsWith('.json') && !name.endsWith('.tmp')).sort() }
  catch (error) { if ((error instanceof Error && 'code' in error ? (error as { code: unknown }).code : undefined) === 'ENOENT') return []; throw error }
}

/** The retained records as the policy's inputs, so a second verification sees exactly what the first one stored. */
export const policyRecords = (records: readonly VerifiedAnnouncementDocument[]): VerifiedAnnouncementRecord[] => records.map(record => ({
  announcement_id: record.announcement_id,
  publisher: record.publisher,
  component: record.component,
  version: record.version,
  manifest_digest: record.manifest_digest,
  image_digest: record.image_digest,
  release_sequence: record.release_sequence,
  sequence_scope: record.sequence_scope,
  outcome: record.outcome,
  verified_at: record.verified_at,
}))

/**
 * Reads the adopted-release record, which this slice never writes. A missing file is a receiver that adopted nothing; a file that is
 * not the document is refused rather than ignored, because an adopted release is the downgrade floor a sequence check depends on.
 */
export function readAdoptedRecord(store: ReceiptStore): AdoptedReleaseRecord | null {
  const path = join(store.root, ADOPTED_FILE)
  let text: string
  // NOSONAR(S8707): the operator's store root plus the one fixed record name this module names, and the file is only read.
  try { text = readFileSync(path, 'utf8') } // NOSONAR(S8707)
  catch (error) {
    if ((error instanceof Error && 'code' in error ? (error as { code: unknown }).code : undefined) === 'ENOENT') return null
    throw new ReceiptStoreError(`adopted-release.json: unreadable (${(error instanceof Error && 'code' in error ? (error as { code: unknown }).code : undefined) ?? 'error'})`)
  }
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new ReceiptStoreError('adopted-release.json: not JSON') }
  const record = parseOrThrow(AdoptedRecordSchema, value, 'adopted-release.json')
  return {
    component: record.component,
    version: record.version,
    image_repository: record.image_repository,
    image_digest: record.image_digest,
    release_sequence: record.release_sequence,
    sequence_scope: record.sequence_scope,
  }
}

/** The digest a store's receipt is identified by, for a reader comparing two stores: `sha256` over the canonical receipt. */
export const receiptDigest = (receipt: AnnouncementReceipt): string => sha256Of(Buffer.from(canonicalJson(receipt), 'utf8'))
