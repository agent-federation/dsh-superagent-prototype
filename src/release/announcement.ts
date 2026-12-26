/**
 * The runtime-evolution announcement of design record 024 (issue #269, design in #263/#268): its strict schema, its canonical
 * bytes, its domain-separated `announcement_id`, and the closed refusal codes that say why a document is not an announcement.
 *
 * An announcement is a signed statement by a publisher that a runtime release exists, what it changes and what it requires. It
 * grants no authority and causes no adoption: the receiver's local policy, a manifest admission and a host update remain separate,
 * human-authorized steps. It reuses the release manifest instead of restating artifact facts, so `requires` is a convenience
 * projection of the manifest and `image_digest` is the manifest's own bare `image.digest`.
 *
 * Two byte strings matter, as in `src/federation/announcement.ts`:
 *
 * - the **id input** is RFC 8785 canonical JSON of the document with `announcement_id` and `signature` omitted;
 * - the **signed input** is RFC 8785 canonical JSON of the document with `announcement_id` present and only `signature` omitted.
 *
 * The id is `sha256:` over the schema text as domain tag, one NUL byte and the id input, so it is signed without being
 * self-referential: a forwarder cannot change it without breaking the signature, and a receiver recomputes it before it verifies
 * anything. Every object is strict, so an unknown member anywhere fails closed. Text is parsed duplicate-aware, so no member is
 * last-wins between the bytes a signature covered and the value a reader acts on.
 *
 * This module performs no I/O: it fetches no release asset, verifies no Sigstore evidence, writes no receipt or record, reads no
 * clock and rolls nothing back. `issued_at` and `expires_at` are compared against one observed instant the caller supplies, because
 * whether an announcement is from the future or expired is a property of the receiver's clock, not of the document.
 *
 * The entry points are `sealAnnouncement` (the publisher's step: validate and add the id) and `readAnnouncementText` (the receiver's
 * step: schema, signer, bundle, id and observed instants, in the order the design verifies them).
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { canonicalBytes } from '../packs/jcs.ts'
import { StrictJsonError, assertNoDuplicateMembers } from '../fer-poc/strict-json.ts'
import { isRange, parseSemVer } from './manifest.ts'

/** The only announcement schema this slice understands; a newer one is refused rather than partially read. */
export const ANNOUNCEMENT_SCHEMA = 'agent-federation/runtime-announcement/v1' as const
/** The design record this document shape implements. */
export const ANNOUNCEMENT_DESIGN_RECORD = '024' as const
/** The release asset the published announcement is written to, next to the manifest assets. */
export const ANNOUNCEMENT_ASSET = 'dsh-runtime-announcement.json' as const
/** The release asset an announcement's signature bundle travels as. */
export const ANNOUNCEMENT_BUNDLE_ASSET = 'dsh-runtime-announcement.sigstore.json' as const
/** The release asset a revocation's detached signature bundle travels as, beside the announcement's. */
export const REVOCATION_BUNDLE_ASSET = 'dsh-runtime-revocation.sigstore.json' as const
/** The OIDC issuer a GitHub Actions keyless signature carries. */
export const ANNOUNCEMENT_GITHUB_ISSUER = 'https://token.actions.githubusercontent.com' as const
/** The only two signature anchors this version supports. */
export const SIGNER_KINDS = ['release-workflow', 'participant-key'] as const
/** The algorithm each anchor may carry: keyless for a release workflow, Ed25519 for a participant key. */
export const SIGNER_ALGORITHM = { 'release-workflow': 'sigstore-keyless', 'participant-key': 'ed25519' } as const
/** The longest compatibility range this slice reads; a longer text is not a range. */
export const MAX_RANGE_LENGTH = 120

// --- Refusals ----------------------------------------------------------------------------------------------------------------

/**
 * The closed refusal vocabulary of the announcement schema slice: one stable code per reason a document is not an announcement. A
 * receiver records the code; the message is for a person and may name a member, a digest or a version that failed.
 */
export type AnnouncementRefusalCode =
  | 'invalid_json'
  | 'invalid_document'
  | 'unsupported_schema'
  | 'unknown_member'
  | 'duplicate_member'
  | 'announcement_id_mismatch'
  | 'signer_algorithm_mismatch'
  | 'signature_key_mismatch'
  | 'workflow_identity_mismatch'
  | 'digest_framing'
  | 'manifest_digest_unframed'
  | 'image_reference_mismatch'
  | 'require_dsh_incomplete'
  | 'require_node_incomplete'
  | 'signature_asset_missing'
  | 'evidence_asset_missing'
  | 'timestamp_order'
  | 'timestamp_future'
  | 'timestamp_expired'

/** The member each code names when the check itself names none. */
const FIELD: Record<AnnouncementRefusalCode, string> = {
  invalid_json: '<root>',
  invalid_document: '<root>',
  unsupported_schema: 'schema',
  unknown_member: '<root>',
  duplicate_member: '<root>',
  announcement_id_mismatch: 'announcement_id',
  signer_algorithm_mismatch: 'signature.algorithm',
  signature_key_mismatch: 'signature.key_id',
  workflow_identity_mismatch: 'signer.identity',
  digest_framing: '<root>',
  manifest_digest_unframed: 'release.manifest_digest',
  image_reference_mismatch: 'release.image_digest',
  require_dsh_incomplete: 'requires.dsh',
  require_node_incomplete: 'requires.node',
  signature_asset_missing: 'signature.bundle_asset',
  evidence_asset_missing: 'evidence',
  timestamp_order: 'expires_at',
  timestamp_future: 'issued_at',
  timestamp_expired: 'expires_at',
}

/**
 * A refusal to read an announcement. `code` is closed and stable, `field` names the offending member where one is known, and the
 * message is for a person.
 */
export class AnnouncementError extends Error {
  readonly code: AnnouncementRefusalCode
  readonly field: string
  constructor(code: AnnouncementRefusalCode, message: string, field = FIELD[code]) {
    super(message)
    this.name = 'AnnouncementError'
    this.code = code
    this.field = field
  }
}

/** A refusal with at most three member details, so a malformed document produces a bounded message. */
function invalid(message: string, details: string[]): AnnouncementError {
  return new AnnouncementError('invalid_document', `${message}: ${details.slice(0, 3).join('; ')}`)
}

/**
 * A short, stable path to an issue's member, for a refusal a person can act on.
 */
function pathOf(issue: { path: PropertyKey[] }): string {
  return issue.path.map(part => typeof part === 'number' ? `[${String(part)}]` : `.${String(part)}`).join('').replace(/^\./, '') || '<root>'
}

/** The first three details of a refusal: enough for a person, a bounded message for a log. */
function detailsOf(issues: Array<{ path: PropertyKey[], message: string }>): string[] {
  return issues.slice(0, 3).map(issue => `${pathOf(issue)}: ${issue.message}`)
}

/**
 * Whether any issue names the member at `path`, which is the dotted path as a reader writes it. A nested member's issue carries one
 * segment per depth, so the check is a prefix check rather than a comparison of the first segment with the whole path.
 */
function namesMember(issues: Array<{ path: PropertyKey[] }>, path: string): boolean {
  const segments = path.split('.')
  return issues.some(issue => segments.every((segment, index) => issue.path[index] === segment))
}

/** The member at a dotted path, if any; a document is untrusted, so every step may be absent. */
function memberAt(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((current, part) => (typeof current === 'object' && current !== null) ? (current as Record<string, unknown>)[part] : undefined, value)
}

/** A strict SemVer 2.0.0 version: a release version is what a tag, an image label and a compatibility field carry. */
function isVersion(value: string): boolean { return value.length <= 80 && parseSemVer(value) !== null }

/** An existence instant: ISO-8601 UTC with millisecond precision, the form `Date.prototype.toISOString` writes. */
function isInstant(value: string): boolean {
  const millis = Date.parse(value)
  return Number.isFinite(millis) && new Date(millis).toISOString() === value
}

/** The bare body digest a signature covers: 64 lowercase hex digits behind the algorithm, never a name or a prefix. */
function isDigest(value: string): boolean { return /^sha256:[0-9a-f]{64}$/.test(value) }

/** The algorithm and body of a digest-shaped text, for the refusals that say how it is framed wrong. */
function framedAlgorithm(value: string): { algorithm: string, body: string } {
  const index = value.indexOf(':')
  return index < 0 ? { algorithm: value, body: '' } : { algorithm: value.slice(0, index), body: value.slice(index + 1) }
}

/**
 * Why a text is framed as something other than one bare body digest, or `null` when it is one. The subject of a signature is the 64
 * hex digits alone, so a digest spelled as a URL, with its algorithm twice, with a name in front, in uppercase or with a registry
 * reference around it names different bytes; a refusal that only says "invalid" would not let a reader tell which. A second caller
 * is not needed: every digest member is framed the same way.
 */
function digestFraming(value: string): string | null {
  const quoted = JSON.stringify(value)
  if (isDigest(value)) return null
  const { algorithm, body } = framedAlgorithm(value)
  if (algorithm === 'sha256' && isDigest(body)) return `digest ${quoted} carries its algorithm twice`
  if (algorithm === 'sha256' && body.startsWith('//')) return `digest ${quoted} is a URL, not a bare digest`
  if (algorithm === 'sha256') {
    if (/^[0-9a-f]{64}$/.test(body)) return null
    if (/^[0-9A-F]{64}$/.test(body)) return `digest ${quoted} is uppercase, not lowercase hex`
    if (/^[0-9a-f]{1,63}$/.test(body)) return `digest ${quoted} carries ${body.length} hex digits, not 64`
    if (body.length > 0 && /^[A-Za-z0-9._/@+-]+$/.test(body)) return `digest ${quoted} carries a name after the algorithm, not a bare body digest`
    return `digest ${quoted} is not one bare body digest`
  }
  // `<repository>@sha256:<64 hex>` is an image reference: the digest is one, but the text a signature covers is not the bare body.
  const at = value.lastIndexOf('@')
  if (at > 0 && isDigest(value.slice(at + 1))) return `digest ${quoted} is an image reference, not a bare digest`
  if (/^(sha512|sha384|sha1|md5)$/.test(algorithm)) return `digest ${quoted} uses ${algorithm}, not sha256`
  return `digest ${quoted} is not the bare digest sha256:<64 lowercase hex>`
}

/**
 * Whether a compatibility text is a full two-sided range: a floor and a ceiling, as the manifest's own range has. `*` names no bound,
 * an exact version names no upper line, and a floor alone leaves the upper bound to whoever reads it, which is exactly the weaker
 * projection the design refuses.
 */
function incompleteRange(value: string): boolean {
  const comparators = value.trim().split(/\s+/)
  if (value.trim() === '*' || comparators.length === 0) return true
  let floor = false
  let ceiling = false
  for (const comparator of comparators) {
    if (comparator.startsWith('>=') || comparator.startsWith('>') || comparator.startsWith('^') || comparator.startsWith('~')) floor = true
    else if (comparator.startsWith('<=') || comparator.startsWith('<')) ceiling = true
    else floor = true
  }
  return !floor || !ceiling
}

// --- Values ------------------------------------------------------------------------------------------------------------------

const SemVerText = z.string().refine(isVersion, 'Use a strict SemVer 2.0.0 version without build metadata')
/** A range the manifest declares: the grammar of `src/release/manifest.ts`, and a full range as `requires` must carry. */
const RangeText = z.string().max(MAX_RANGE_LENGTH).refine(value => isRange(value) && !incompleteRange(value), 'Use a full version range such as ">=0.3.0-rc.4 <0.4.0"')
const Timestamp = z.string().refine(isInstant, 'Use an ISO-8601 UTC timestamp with millisecond precision')
const BareSha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'Use the bare digest sha256:<64 lowercase hex>')
const Commit = z.string().regex(/^[0-9a-f]{40}$/, 'Use a full 40-character lowercase Git commit id')
const OwnerName = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Use owner/name')
const RegistryPath = z.string().regex(/^ghcr\.io\/[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/, 'Use a lowercase ghcr.io repository path')
const ProtocolVersion = z.string().regex(/^(0|[1-9]\d*)(?:\.(0|[1-9]\d*)){0,2}$/, 'Use a dot-separated numeric protocol version')
const AssetName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/, 'Use a GitHub Release asset name')
const KeyId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/, 'Use the pinned trust key id')
const ParticipantId = z.string().regex(/^participant:[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/, 'Use participant:<owner>/<name>')
const RuntimeInstanceId = z.string().regex(/^runtime:[a-z0-9._:-]{1,200}$/, 'Use a runtime:<...> instance id')
const Sequence = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)

/** The signer union: a keyless release workflow identity, or a participant key of the existing trust surface. */
export const SignerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('release-workflow'),
    // The exact certificate SAN: one workflow file of the release's repository at its tag ref.
    identity: z.string().max(400).regex(/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml@refs\/tags\/[0-9A-Za-z._/-]+$/, 'Use https://github.com/owner/repo/.github/workflows/file.yml@refs/tags/...'),
    issuer: z.literal(ANNOUNCEMENT_GITHUB_ISSUER),
    key_id: z.null(),
  }).strict(),
  z.object({
    kind: z.literal('participant-key'),
    identity: ParticipantId,
    issuer: z.null(),
    key_id: KeyId,
  }).strict(),
])

/** Who publishes the announcement; the UIA identity version is optional context, never a signing anchor. */
export const AnnouncementPublisherSchema = z.object({
  participant_id: ParticipantId,
  runtime_instance_id: RuntimeInstanceId,
  identity_version_id: z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,199}$/, 'Use a UIA identity version id').nullable(),
}).strict()

/** The release the announcement is about, as a projection of the signed manifest. */
export const AnnouncementReleaseSchema = z.object({
  component: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'Use a lowercase component id'),
  image_repository: RegistryPath,
  version: SemVerText,
  source_repository: OwnerName,
  source_commit: Commit,
  manifest_digest: BareSha256,
  image_digest: BareSha256,
  release_sequence: Sequence,
  sequence_scope: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/, 'Use a lowercase sequence scope such as repository-release-history'),
}).strict()

/** The compatibility projection: full `dsh` and `node` ranges, the broker protocol and the declared platforms. */
export const AnnouncementRequiresSchema = z.object({
  dsh: RangeText,
  node: RangeText,
  broker_protocol: ProtocolVersion,
  platform: z.array(z.string().regex(/^[a-z0-9]+\/[a-z0-9]+$/, 'Use a platform such as linux/amd64')).min(1).max(8),
}).strict()

/** Informational protocol declarations; they are not versions to compare and not adoption gates. */
export const ProtocolDeclarationsSchema = z.object({
  uia: z.string().max(80).nullable(),
  pap: z.string().max(80).nullable(),
  fer: z.string().max(80).nullable(),
}).strict()

/** The claim part: a summary, highlights and the typed change classes it names. */
export const AnnouncementChangesSchema = z.object({
  summary: z.string().min(1).max(2000),
  highlights: z.array(z.string().min(1).max(500)).max(50),
  change_classes: z.array(z.enum(['runtime', 'security', 'review', 'docs', 'protocol', 'configuration', 'other'])).min(1).max(8),
}).strict()

/** What a receiver's operator would do; these are claims for a human, never instructions a host updater consumes. */
export const AnnouncementMigrationSchema = z.object({
  required: z.boolean(),
  state_schema: z.enum(['unchanged', 'migrated', 'reset']),
  operator_actions: z.array(z.string().min(1).max(500)).max(50),
  configuration_changes: z.array(z.string().min(1).max(500)).max(50),
}).strict()

/** A rollback candidate only: the receiver confirms it against its own adopted history. */
export const AnnouncementRollbackSchema = z.object({
  candidate_version: SemVerText,
  candidate_image_digest: BareSha256,
  candidate_sequence: Sequence,
  notes: z.string().max(2000),
}).strict()

/** The evidence asset names: the manifest, its signed bytes and bundle, and the announcement bundle. */
export const AnnouncementEvidenceSchema = z.object({
  manifest_asset: AssetName,
  manifest_signed_asset: AssetName,
  manifest_bundle_asset: AssetName,
  announcement_bundle_asset: AssetName,
  release_assets_base: z.string().max(400).regex(/^https:\/\//, 'Use an https:// release assets base'),
}).strict()

/** The detached signature's declaration: the algorithm, the asset its bundle travels as, and a participant key's id. */
export const AnnouncementSignatureSchema = z.object({
  algorithm: z.enum(['sigstore-keyless', 'ed25519']),
  bundle_asset: AssetName,
  // Present exactly for a participant key, whose id it repeats; a release-workflow signature names none.
  key_id: KeyId.optional(),
}).strict()

/**
 * One runtime announcement. Every object is strict and `announcement_id` is required: a document without it is not the document a
 * signature covered, so it is refused rather than completed here.
 */
export const AnnouncementSchema = z.object({
  schema: z.literal(ANNOUNCEMENT_SCHEMA),
  design_record: z.literal(ANNOUNCEMENT_DESIGN_RECORD),
  announcement_id: BareSha256,
  publisher: AnnouncementPublisherSchema,
  signer: SignerSchema,
  release: AnnouncementReleaseSchema,
  requires: AnnouncementRequiresSchema,
  protocol_declarations: ProtocolDeclarationsSchema,
  changes: AnnouncementChangesSchema,
  migration: AnnouncementMigrationSchema,
  rollback: AnnouncementRollbackSchema,
  issued_at: Timestamp,
  expires_at: Timestamp,
  evidence: AnnouncementEvidenceSchema,
  signature: AnnouncementSignatureSchema,
}).strict()

/** A validated announcement document, as published. */
export type RuntimeAnnouncement = z.infer<typeof AnnouncementSchema>
/** A validated announcement without its id: the input its id is computed from. */
export type AnnouncementBody = Omit<RuntimeAnnouncement, 'announcement_id'>
/** The instant an announcement is validated at, as the caller's clock read it; this module reads no clock. */
export interface AnnouncementObservation { observed_at: string }

// --- Canonical bytes and id --------------------------------------------------------------------------------------------------

/**
 * The body of a document: its members other than `announcement_id` and `signature`, read back through a JSON round trip. The round
 * trip only makes the value plain data, because RFC 8785 canonicalizes JSON and a schema's output is not JSON: an optional member that
 * is absent is still named by its type.
 */
function bodyOf(document: unknown): Record<string, unknown> {
  const { announcement_id: _id, signature: _signature, ...body } = JSON.parse(JSON.stringify(document)) as Record<string, unknown>
  return body
}

/**
 * The canonical bytes the id covers: RFC 8785 canonical JSON of the document with `announcement_id` and `signature` omitted. An id
 * covers its own body, not a document that carries the id, which is what makes it non-self-referential.
 */
export const announcementIdBytes = (body: AnnouncementBody): Buffer => canonicalBytes(bodyOf(body))

/**
 * The canonical bytes the signature covers: RFC 8785 canonical JSON of the document with `announcement_id` present and `signature`
 * omitted. The `signature` member only says where the detached signature and its bundle live; covering it would let a forwarder
 * re-point the algorithm or the bundle without breaking the signature over the release facts, so it is metadata beside the signed
 * bytes and the detached signature itself travels in the bundle the evidence names.
 */
export function announcementSignedBytes(announcement: RuntimeAnnouncement): Buffer {
  return canonicalBytes({ ...bodyOf(announcement), announcement_id: announcement.announcement_id })
}

/** The domain-separated id of an announcement body: the schema text, one NUL byte and the canonical body bytes, as `sha256:`. */
export function announcementId(body: AnnouncementBody): string {
  const digest = createHash('sha256').update(ANNOUNCEMENT_SCHEMA, 'utf8').update(Buffer.from([0x00])).update(announcementIdBytes(body)).digest('hex')
  return `sha256:${digest}`
}

/** The canonical published text; a release writes it as `dsh-runtime-announcement.json`. */
export const canonicalAnnouncementText = (announcement: RuntimeAnnouncement): string =>
  `${JSON.stringify(JSON.parse(canonicalBytes(announcement).toString('utf8')), null, 2)}\n`

// --- Parsing -----------------------------------------------------------------------------------------------------------------

/**
 * Refuses a document the schema does not accept, with the first closed code that names what a receiver must report: a foreign
 * member, an unsupported schema, an unsatisfied signer union, a digest that is not one bare body digest, a compatibility range that is
 * not full, a bundle asset the document does not carry, or a timestamp that is absent. Everything else is an `invalid_document` with
 * its first issues, so a malformed document always has a code.
 */
function schemaRefusal(document: unknown, issues: z.ZodIssue[]): AnnouncementError {
  if (typeof document !== 'object' || document === null || Array.isArray(document)) {
    return invalid('the document is not a JSON object', ['<root>: expected an object'])
  }
  const record = document as Record<string, unknown>
  const foreign = issues.find(issue => issue.code === 'unrecognized_keys')
  if (foreign !== undefined) {
    const at = pathOf(foreign)
    const keys = (foreign as z.ZodIssue & { keys?: string[] }).keys ?? []
    return new AnnouncementError('unknown_member', `${at}: unknown member ${keys.map(key => JSON.stringify(key)).join(', ')}`, at)
  }
  const declared = record.schema
  if (declared !== ANNOUNCEMENT_SCHEMA) {
    const named = typeof declared === 'string' ? `unsupported schema ${JSON.stringify(declared)}` : 'no schema member'
    return new AnnouncementError('unsupported_schema', `schema: ${named} is not ${ANNOUNCEMENT_SCHEMA}`)
  }
  // A range that parses yet names one side has its own code: the schema refuses it, and the projection is why.
  for (const member of ['dsh', 'node'] as const) {
    const range = memberAt(record, `requires.${member}`)
    if (typeof range === 'string' && isRange(range) && incompleteRange(range)) {
      return new AnnouncementError(member === 'dsh' ? 'require_dsh_incomplete' : 'require_node_incomplete',
        `requires.${member}: ${JSON.stringify(range)} is not a full range; the manifest's own full range is required`, `requires.${member}`)
    }
  }
  // The signer union is settled before any digest: a document signed by the wrong anchor is refused as that, whatever else it carries.
  const signerIssues = issues.filter(issue => issue.path[0] === 'signer')
  if (signerIssues.length > 0) {
    const kind = memberAt(record, 'signer.kind')
    const memberOfAKind = signerIssues.every(issue => issue.code === 'unrecognized_keys' || /Expected '|Invalid input/.test(issue.message))
    if (memberOfAKind && (kind === 'release-workflow' || kind === 'participant-key')) {
      return new AnnouncementError('unknown_member', `signer: ${detailsOf(signerIssues)[0]}`, 'signer')
    }
    return invalid('the signer union is not satisfied', detailsOf(signerIssues))
  }
  for (const path of ['announcement_id', 'release.manifest_digest', 'release.image_digest', 'rollback.candidate_image_digest']) {
    if (!namesMember(issues, path)) continue
    const digest = memberAt(record, path)
    // A deleted digest is a malformed member, whatever the member is; a digest that is there is judged by how it is framed.
    if (typeof digest !== 'string') return new AnnouncementError('invalid_document', `${path}: a bare sha256:<64 lowercase hex> digest is required`, path)
    const framing = digestFraming(digest)
    if (framing === null) continue
    if (path === 'release.manifest_digest') return new AnnouncementError('manifest_digest_unframed', framing, path)
    return new AnnouncementError(path === 'release.image_digest' ? 'image_reference_mismatch' : 'digest_framing', framing, path)
  }
  for (const path of ['issued_at', 'expires_at'] as const) {
    if (namesMember(issues, path) && typeof memberAt(record, path) !== 'string') {
      return new AnnouncementError('invalid_document', `${path}: an ISO-8601 UTC timestamp with millisecond precision is required`, path)
    }
  }
  return invalid(`the document does not satisfy ${ANNOUNCEMENT_SCHEMA}`, detailsOf(issues))
}

/**
 * Whether the document carries the evidence it names. The contract asset `ANNOUNCEMENT_BUNDLE_ASSET` is the one an announcement's
 * signature travels as, and the evidence names the same asset: discovery reads the well-known name out of a release, so a document
 * that names another bundle is not one a receiver can fetch along with it. A signed manifest that is the announcement bundle is no
 * signed manifest at all.
 */
function checkEvidence(document: unknown): void {
  const { evidence, signature } = document as RuntimeAnnouncement
  if (evidence.manifest_signed_asset === evidence.announcement_bundle_asset) {
    throw new AnnouncementError('evidence_asset_missing', 'evidence.manifest_signed_asset: a signed manifest is not the announcement bundle', 'evidence.manifest_signed_asset')
  }
  if (evidence.announcement_bundle_asset !== ANNOUNCEMENT_BUNDLE_ASSET) {
    throw new AnnouncementError('signature_asset_missing', `evidence.announcement_bundle_asset ${JSON.stringify(evidence.announcement_bundle_asset)} is not the announcement bundle ${ANNOUNCEMENT_BUNDLE_ASSET}`, 'evidence.announcement_bundle_asset')
  }
  if (signature.bundle_asset !== evidence.announcement_bundle_asset) {
    throw new AnnouncementError('signature_asset_missing', `signature.bundle_asset ${JSON.stringify(signature.bundle_asset)} is not evidence.announcement_bundle_asset ${JSON.stringify(evidence.announcement_bundle_asset)}`, 'signature.bundle_asset')
  }
}

/**
 * Whether a release-workflow signer identity is a workflow file of the release's own repository, at exactly the release's tag ref. The
 * comparison is exact on the ref: a tag `v0.0.6-evil` shares a prefix with `v0.0.6` and is not the tag that publishes 0.0.6.
 */
const workflowIdentity = (signer: { identity: string }, release: { source_repository: string, version: string }): boolean =>
  signer.identity.startsWith(`https://github.com/${release.source_repository}/.github/workflows/`)
  && signer.identity.endsWith(`@refs/tags/v${release.version}`)

/** The owner of a registry repository: `ghcr.io/<owner>/<name>` is `<owner>`. */
const imageOwner = (repository: string): string => repository.split('/').at(-2) ?? ''
/** The owner of a source repository: `<owner>/<name>` is `<owner>`. */
const sourceOwner = (repository: string): string => repository.split('/')[0] ?? ''

/** Whether an announcement was signed by the anchor its `signature` block declares, and that anchor names the release it announces. */
function checkSigner(announcement: RuntimeAnnouncement): void {
  const { signer, signature, release } = announcement
  const expected = SIGNER_ALGORITHM[signer.kind]
  if (signature.algorithm !== expected) {
    throw new AnnouncementError('signer_algorithm_mismatch', `signature.algorithm ${JSON.stringify(signature.algorithm)} is not ${JSON.stringify(expected)} for a ${signer.kind} signer`)
  }
  if (signer.kind === 'release-workflow' && signature.key_id !== undefined) {
    throw new AnnouncementError('signature_key_mismatch', `signature.key_id ${JSON.stringify(signature.key_id)} is not a release-workflow signer's to name`)
  }
  if (signer.kind === 'participant-key' && signature.key_id !== signer.key_id) {
    throw new AnnouncementError('signature_key_mismatch', `signature.key_id ${JSON.stringify(signature.key_id)} is not the signer's ${JSON.stringify(signer.key_id)}`)
  }
  if (signer.kind === 'release-workflow' && !workflowIdentity(signer, release)) {
    throw new AnnouncementError('workflow_identity_mismatch', `signer.identity ${JSON.stringify(signer.identity)} is not a workflow file of ${JSON.stringify(release.source_repository)} at refs/tags/v${release.version}`)
  }
}

/**
 * Validates one announcement document. Structural refusals come first, then the signer binding and the image reference against its
 * source repository. Timestamps are parsed but not judged; {@link checkAnnouncementInstants} does that with the caller's observed
 * instant. A document without `announcement_id` is refused, because a document whose id is absent is not the document a signature
 * covered.
 */
export function parseAnnouncement(document: unknown): RuntimeAnnouncement {
  const result = AnnouncementSchema.safeParse(document)
  if (!result.success) throw schemaRefusal(document, result.error.issues)
  const announcement = result.data
  checkSigner(announcement)
  // The evidence shape is judged on the parsed document: the schema accepts any asset name, so only this comparison says the document
  // carries the bundle its signature travels as.
  checkEvidence(announcement)
  if (imageOwner(announcement.release.image_repository) !== sourceOwner(announcement.release.source_repository)) {
    throw new AnnouncementError('image_reference_mismatch', `release.image_repository ${JSON.stringify(announcement.release.image_repository)} is not published from the owner of ${JSON.stringify(announcement.release.source_repository)}`, 'release.image_repository')
  }
  return announcement
}

/**
 * Recomputes the id from the document with `announcement_id` and `signature` omitted and refuses any document whose own id differs: a
 * receiver checks the id before it verifies a signature, so a changed covered field is a changed id.
 */
export function assertAnnouncementId(announcement: RuntimeAnnouncement): void {
  const expected = announcementId(announcement)
  if (announcement.announcement_id !== expected) {
    throw new AnnouncementError('announcement_id_mismatch', `announcement_id ${JSON.stringify(announcement.announcement_id)} does not cover the canonical body; the document's id is ${JSON.stringify(expected)}`)
  }
}

/**
 * Judges one parsed announcement against the caller's observed instant: `expires_at` must follow `issued_at`, `issued_at` must not be
 * later than the observation, and `expires_at` must not be earlier than it. The last is `timestamp_expired`, which
 * {@link readAnnouncementText} reports as context rather than as a refusal.
 */
export function checkAnnouncementInstants(announcement: RuntimeAnnouncement, observation: AnnouncementObservation): void {
  const observed = Date.parse(observation.observed_at)
  if (!Number.isFinite(observed) || new Date(observed).toISOString() !== observation.observed_at) {
    throw new AnnouncementError('invalid_document', `observation.observed_at: ${JSON.stringify(observation.observed_at)} is not an ISO-8601 UTC timestamp with millisecond precision`, 'observation.observed_at')
  }
  const issued = Date.parse(announcement.issued_at)
  const expires = Date.parse(announcement.expires_at)
  if (expires <= issued) {
    throw new AnnouncementError('timestamp_order', `expires_at ${JSON.stringify(announcement.expires_at)} is not after issued_at ${JSON.stringify(announcement.issued_at)}`)
  }
  if (issued > observed) {
    throw new AnnouncementError('timestamp_future', `issued_at ${JSON.stringify(announcement.issued_at)} is later than the observed ${JSON.stringify(observation.observed_at)}`)
  }
  if (expires < observed) {
    throw new AnnouncementError('timestamp_expired', `expires_at ${JSON.stringify(announcement.expires_at)} is earlier than the observed ${JSON.stringify(observation.observed_at)}`)
  }
}

/**
 * Parses one announcement document as text, the form a release asset arrives in. Duplicate member names are refused before parsing,
 * so no member is last-wins between the bytes a signature covered and the value a reader acts on.
 */
export function parseAnnouncementText(text: string): RuntimeAnnouncement {
  try { assertNoDuplicateMembers(text) }
  catch (error) {
    // The duplicate scan walks the structure as it goes, so text it cannot scan is first offered to `JSON.parse`: only text that
    // really is JSON can be a duplicate, and text that neither reader accepts is not JSON at all.
    try { JSON.parse(text) }
    catch { throw new AnnouncementError('invalid_json', `not JSON: ${(error as Error).message}`) }
    if (error instanceof StrictJsonError) throw new AnnouncementError('duplicate_member', error.message)
    throw error
  }
  return parseAnnouncement(JSON.parse(text) as unknown)
}

/** What one read of an announcement established: the document, and whether the observation is past its expiry. */
export interface AnnouncementReading {
  /** The validated document, with its id recomputed from its own body. */
  announcement: RuntimeAnnouncement
  /**
   * Whether `expires_at` is earlier than the observed instant. Expiry is context only (`docs/design/runtime-evolution-announcements.md`
   * §5.2): a receiver records an expired announcement and never treats it as grounds for adoption, so expiry is reported here and is
   * not a refusal.
   */
  expired: boolean
}

/**
 * The full read of one announcement text: the schema and signer bindings, the bundle, the id recomputed as a receiver does, and the
 * observed instants. This is the entry point a receiver uses, and it answers an expired announcement with `expired: true` rather than
 * a refusal, because a receiver must be able to record it as context. `issued_at` in the future and an `expires_at` before
 * `issued_at` are refusals; {@link parseAnnouncement} alone reads a document without judging its id or its instants.
 */
export function readAnnouncementText(text: string, observation: AnnouncementObservation): AnnouncementReading {
  const announcement = parseAnnouncementText(text)
  assertAnnouncementId(announcement)
  const observed = Date.parse(observation.observed_at)
  if (!Number.isFinite(observed) || new Date(observed).toISOString() !== observation.observed_at) {
    throw new AnnouncementError('invalid_document', `observation.observed_at: ${JSON.stringify(observation.observed_at)} is not an ISO-8601 UTC timestamp with millisecond precision`, 'observation.observed_at')
  }
  const issued = Date.parse(announcement.issued_at)
  const expires = Date.parse(announcement.expires_at)
  if (expires <= issued) {
    throw new AnnouncementError('timestamp_order', `expires_at ${JSON.stringify(announcement.expires_at)} is not after issued_at ${JSON.stringify(announcement.issued_at)}`)
  }
  if (issued > observed) {
    throw new AnnouncementError('timestamp_future', `issued_at ${JSON.stringify(announcement.issued_at)} is later than the observed ${JSON.stringify(observation.observed_at)}`)
  }
  return { announcement, expired: expires < observed }
}

// --- Sealing a document ------------------------------------------------------------------------------------------------------

/**
 * Completes a document with its own `announcement_id`: the publisher's step, before the signature. Any `announcement_id` already
 * present is replaced, so a caller cannot keep a stale or foreign id in the document it signs; the sealed document is then the one
 * {@link parseAnnouncement} accepts and the one whose bytes {@link announcementSignedBytes} covers.
 */
export function sealAnnouncement(value: unknown): RuntimeAnnouncement {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid('the document is not a JSON object', ['<root>: expected an object'])
  // The id covers the document without `announcement_id` and `signature`, so the body is read first and the id goes back beside the
  // document's own members: a document sealed before it names its signature and one sealed after it both carry the same id.
  const body = bodyOf(value)
  return parseAnnouncement({ ...(value as Record<string, unknown>), announcement_id: announcementId(body as AnnouncementBody) })
}
