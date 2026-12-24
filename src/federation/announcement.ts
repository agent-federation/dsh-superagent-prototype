/**
 * The signed discovery announcement a federation participant publishes (#162, A/B PoC).
 *
 * An announcement is a small self-assertion: a stable instance id, a content generation, short freshness metadata, a declared
 * repository scope, a service declaration and an Ed25519 signature. It is not an attestation: a valid signature proves who
 * signed the bytes, never that the participant can access the declared repository.
 *
 * Canonicalization is RFC 8785 JCS. Two separate byte strings matter:
 *
 * - the **signature input** is the canonical announcement without its `signature` field, including `issuedAt` and `expiresAt`;
 * - the **content digest** is domain-separated SHA-256 over the canonical announcement without `signature`, `issuedAt` and
 *   `expiresAt`. Heartbeat republication changes freshness, not the content digest.
 *
 * Both are exported so tests and a second verifier can compare exact bytes; the `A` verifier never signs.
 */
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto'
import { z } from 'zod'
import { SEPARATOR, canonicalBytes } from '../packs/jcs.ts'

/** The only announcement schema this verifier understands. */
export const ANNOUNCEMENT_SCHEMA_VERSION = 1 as const
/** The domain tag of the content digest; it is never part of the signed bytes. */
export const ANNOUNCEMENT_CONTENT_DOMAIN = 'dsh-federation-announcement:v1'
/** The field carrying the Ed25519 signature; it is outside both byte constructions. */
export const SIGNATURE_FIELD = 'signature' as const
/** The domain tag of a rotation binding: the replaced content digested with the epoch a transition introduces (#171 section 9). */
export const ANNOUNCEMENT_EPOCH_DOMAIN = 'dsh-federation-announcement-epoch:v1'
/** The domain tag of the receipt's observed-bytes digest; it includes the received representation, signature and all. */
export const ANNOUNCEMENT_OBSERVED_DOMAIN = 'dsh-federation-announcement-observed:v1'

export const RepositorySchema = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Use owner/name')
  .refine(value => !value.split('/').some(part => part === '.' || part === '..'), 'Use a real owner/name')
const Timestamp = z.string().refine(value => {
  const millis = Date.parse(value)
  return Number.isFinite(millis) && new Date(millis).toISOString() === value
}, 'Use an ISO-8601 UTC timestamp with millisecond precision')

/** The repositories one participant declares it serves. */
export const AnnouncementScopeSchema = z.object({
  mode: z.literal('repository'),
  repositories: z.object({
    include: z.array(RepositorySchema).min(1),
    exclude: z.array(RepositorySchema),
  }).strict(),
}).strict()

/** The participant's service declaration; it is descriptive and grants nothing. */
export const AnnouncementServiceSchema = z.object({
  kind: z.string().min(1).max(80),
  version: z.string().min(1).max(80),
}).strict()

/** One signed announcement. Every field is strict; a future schema version is rejected rather than partially read. */
export const AnnouncementSchema = z.object({
  schemaVersion: z.literal(ANNOUNCEMENT_SCHEMA_VERSION),
  instanceId: z.string().min(1).max(120),
  issuedAt: Timestamp,
  expiresAt: Timestamp,
  generation: z.number().int().nonnegative(),
  keyId: z.string().min(1).max(120),
  scope: AnnouncementScopeSchema,
  service: AnnouncementServiceSchema,
  signature: z.string().min(1),
}).strict()

/** A validated announcement. */
export type Announcement = z.infer<typeof AnnouncementSchema>

/** The announcement without its signature: the bytes the participant signs. */
export function signedBody(announcement: Announcement): Record<string, unknown> {
  const { [SIGNATURE_FIELD]: _signature, ...body } = announcement
  return body
}

/** The canonical bytes covered by the signature: full body including freshness, without `signature`. */
export const signatureBytes = (announcement: Announcement): Buffer => canonicalBytes(signedBody(announcement))

/** The digest of the exact received announcement representation, including its signature; A-side evidence only. */
export function observedAnnouncementDigest(raw: string | Uint8Array): string {
  const bytes = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw)
  return createHash('sha256').update(ANNOUNCEMENT_OBSERVED_DOMAIN, 'utf8').update(SEPARATOR).update(bytes).digest('hex')
}

/** The announcement's semantic content: no signature and no freshness metadata. */
export function contentBody(announcement: Announcement): Record<string, unknown> {
  const { [SIGNATURE_FIELD]: _signature, issuedAt: _issuedAt, expiresAt: _expiresAt, ...content } = announcement
  return content
}

/**
 * The content digest used for rollback/conflict evidence: `SHA-256(domain || 0x00 || JCS(content))`.
 * Heartbeat republication changes neither the digest nor the generation.
 */
export function announcementContentDigest(announcement: Announcement): string {
  return createHash('sha256').update(ANNOUNCEMENT_CONTENT_DOMAIN, 'utf8').update(SEPARATOR)
    .update(canonicalBytes(contentBody(announcement))).digest('hex')
}

/**
 * The content a stored record keeps: the announcement without its signature and freshness metadata, exactly what
 * `contentBody` names. A record rebuilt from it is signed again by its publisher, never by the verifier.
 */
export const announcementContent = (announcement: Announcement): Record<string, unknown> => contentBody(announcement)

/**
 * The content a rotation binds: the accepted content without the service declaration it describes. Section 9 of the decision defines
 * `epochKey` over the content minus `service`, so the revision that closes a window may carry the successor's own service version, which is
 * exactly what a rotation usually changes. The #162 `contentDigest` above is untouched and still covers the whole content.
 */
export const boundContent = (content: Record<string, unknown>): Record<string, unknown> => {
  // a copy, as the canonicalizers sort what they are given: a verifier must never reorder a value it was handed
  const { service: _service, ...bound } = JSON.parse(JSON.stringify(content)) as Record<string, unknown>
  return bound
}

/**
 * `SHA-256(epochKey domain || 0x00 || JCS(content with epoch := epoch))` (#171 section 9): what a `trust-transition` names in
 * `epochKey` to bind the content it replaces to the epoch its successor's revision introduces. It is a separate domain, so the
 * #162 `contentDigest` above is unchanged and the announcement schema gains no member.
 */
export function announcementEpochKey(content: Record<string, unknown>, epoch: number): string {
  return createHash('sha256').update(ANNOUNCEMENT_EPOCH_DOMAIN, 'utf8').update(SEPARATOR)
    .update(canonicalBytes({ ...content, epoch })).digest('hex')
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/** Parses a PEM Ed25519 public key, or the 32 raw bytes encoded as base64url. */
function publicKeyOf(value: string): ReturnType<typeof createPublicKey> {
  if (value.includes('-----BEGIN PUBLIC KEY-----')) return createPublicKey(value)
  const raw = Buffer.from(value, 'base64url')
  if (raw.length !== 32 || raw.toString('base64url') !== value) throw new Error('The Ed25519 public key is neither PEM nor 32 base64url bytes')
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
}

/** Verifies the Ed25519 signature over the canonical signed bytes. Malformed keys/signatures return false. */
export function verifyAnnouncementSignature(announcement: Announcement, publicKey: string): boolean {
  try {
    const signature = Buffer.from(announcement.signature, 'base64url')
    if (signature.length !== 64 || signature.toString('base64url') !== announcement.signature) return false
    return verifySignature(null, signatureBytes(announcement), publicKeyOf(publicKey), signature)
  } catch { return false }
}

/** The stable refusal vocabulary the verifier reports; it is its own evidence, never a thrown message. */
export type AnnouncementFailure =
  | 'invalid_schema'
  | 'unsupported_schema'
  | 'wrong_instance'
  | 'wrong_key'
  | 'invalid_signature'
  | 'invalid_timestamp'
  | 'issued_in_future'
  | 'too_long'
  | 'expired'
  | 'outside_scope'
  | 'rollback'
  | 'conflict'

/** Parses an unknown JSON value, separating an unsupported schema version from a malformed one. */
export function parseAnnouncement(value: unknown): { ok: true; announcement: Announcement }
  | { ok: false; failure: AnnouncementFailure; detail: string } {
  if (value && typeof value === 'object' && !Array.isArray(value)
    && 'schemaVersion' in value && (value as { schemaVersion?: unknown }).schemaVersion !== ANNOUNCEMENT_SCHEMA_VERSION) {
    return { ok: false, failure: 'unsupported_schema', detail: `schemaVersion must be ${ANNOUNCEMENT_SCHEMA_VERSION}` }
  }
  const parsed = AnnouncementSchema.safeParse(value)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { ok: false, failure: 'invalid_schema', detail: issue ? `${issue.path.join('.') || 'announcement'}: ${issue.message}` : 'invalid announcement' }
  }
  return { ok: true, announcement: parsed.data }
}

