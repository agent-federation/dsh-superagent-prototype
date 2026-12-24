/**
 * The rebootstrap witness artifact (018 section 12.3; #180).
 *
 * A witness rebootstrap replaces the root of trust, and a single operator acceptance may not do that once the chain starts. The replacement arrives
 * as one artifact carrying the complete replacement pin, its digest and two signatures, so two keys of the accepted pin state that they witnessed
 * exactly this replacement:
 *
 * ```text
 * federation-pin-witness = {
 *   "kind": "federation-pin-witness",
 *   "pin": <the complete replacement pin, JCS>,
 *   "pinDigest": SHA-256(JCS(pin)),
 *   "witnesses": [ { "keyId", "witnessedAt", "signature" }, { "keyId", "witnessedAt", "signature" } ]
 * }
 * ```
 *
 * Each witness signs `"dsh-federation-pin-witness:v1" ‖ 0x00 ‖ JCS({ kind, pin, pinDigest, witnessedAt })`, which covers the whole replacement —
 * its `version`, its `previous`, its key set, its revocations and its retained history — so a witness can be attached to neither another pin, nor
 * another version, nor another predecessor. What a signature proves is that the witness *said* it signed at `witnessedAt`; it proves nothing about
 * when the signature was made (OS-10), so the window below is a policy of the verifier that is stated as one.
 *
 * The verification order is fixed and every step is a gate, reading nothing from a value an earlier gate has not accepted (018 section 12.3):
 *
 * 1. duplicate-aware parse of the delivered artifact, the strict witness schema, then the replacement pin through the same reader every pin goes
 *    through — duplicate members, then schema, then the chain. A malformed or repeated member is refused before any field is read;
 * 2. the parsed replacement's `previous` names the accepted pin and its version is exactly `accepted.version + 1` (`witness_mismatch`);
 * 3. `pinDigest` is `SHA-256(JCS(pin))` of the replacement as delivered (`witness_mismatch`);
 * 4. exactly two witnesses with distinct `keyId`s (`witness_duplicate`);
 * 5. every `witnessedAt` is inside the configured window (`witness_expired` / `witness_in_future`) — a policy gate, not a forgery verdict;
 * 6. every witness key is accepted in the pin being replaced at `now` and its signature verifies over the domain-tagged bytes (`witness_invalid`);
 * 7. no witness key is revoked by the replacement while that revocation is effective (`witness_revoked`);
 * 8. the replacement binds to the accepted pin and reads back through `readPin`, which is the chain check and not a substitute for 1–7
 *    (`pin_stale`, `pin_history_unavailable`, `pin_invalid`, `pin_rollback`).
 *
 * Refusal is fail-closed: a caller keeps the accepted pin it had, and a verified witness is still not an acceptance. The artifact stays beside the
 * replacement for the operator to review, and the replacement pin's `source` is the ordinary trust-update source: the pin schema of this slice carries
 * no witness member, so recording one would mean changing a pin a verifier already reads.
 */
import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto'
import { z } from 'zod'
import { SEPARATOR, canonicalBytes } from '../packs/jcs.ts'
import { duplicateMembers } from './dupjson.ts'
import { isAccepted, isRevoked, pinDigest, readPin, type Pin, type TrustFailure } from './trust.ts'

/** The domain tag the witnesses sign; the separator and the payload follow it. */
export const WITNESS_DOMAIN = 'dsh-federation-pin-witness:v1'
/** The default local policy bound on how old a witness statement may be (018 section 12.3, step 5). */
export const WITNESS_MAX_AGE_MS = 24 * 60 * 60 * 1000
/** The default tolerated skew for a statement dated slightly ahead of the verifier. */
export const WITNESS_MAX_FUTURE_MS = 5 * 60 * 1000
/** The exact number of witnesses v1 accepts (OS-9 keeps a quorum threshold out of it). */
export const WITNESS_COUNT = 2

const Digest = z.string().regex(/^[0-9a-f]{64}$/, 'Use a lowercase hex SHA-256 digest')
const Instant = z.string().refine(value => {
  const millis = Date.parse(value)
  return Number.isFinite(millis) && new Date(millis).toISOString() === value
}, 'Use an ISO-8601 UTC timestamp with millisecond precision')
const Identifier = z.string().refine(value => value.trim().length > 0 && value.length <= 120, 'Use 1 to 120 characters')

/** One witness statement: who witnessed, when it says it did, and the signature over the tagged bytes. */
export const WitnessStatementSchema = z.object({
  keyId: Identifier,
  witnessedAt: Instant,
  signature: z.string().min(1),
}).strict()
export type WitnessStatement = z.infer<typeof WitnessStatementSchema>

/** The strict witness artifact. The replacement pin is kept as delivered, because its exact bytes are what the witnesses signed. */
export const WitnessArtifactSchema = z.object({
  kind: z.literal('federation-pin-witness'),
  pin: z.record(z.string(), z.unknown()),
  pinDigest: Digest,
  witnesses: z.array(WitnessStatementSchema),
}).strict()
export type WitnessArtifact = z.infer<typeof WitnessArtifactSchema>

/**
 * The bytes one witness signs: the domain tag, one `0x00`, then `{ kind, pin, pinDigest, witnessedAt }` as canonical JSON. The signature list is
 * never part of them, so a verifier computes the same bytes for an artifact it has read as the signer did for the one it wrote.
 */
export function witnessSignatureBytes(artifact: Pick<WitnessArtifact, 'pin' | 'pinDigest'>, witnessedAt: string): Buffer {
  return Buffer.concat([
    Buffer.from(WITNESS_DOMAIN, 'utf8'),
    SEPARATOR,
    canonicalBytes({ kind: 'federation-pin-witness', pin: JSON.parse(JSON.stringify(artifact.pin)) as Record<string, unknown>,
      pinDigest: artifact.pinDigest, witnessedAt }),
  ])
}

/** The bytes a witness signs over: `SHA-256(witnessSignatureBytes)`, exposed so a signer and a test can compare exact bytes without a key. */
export const witnessPayloadDigest = (artifact: Pick<WitnessArtifact, 'pin' | 'pinDigest'>, witnessedAt: string): string =>
  createHash('sha256').update(witnessSignatureBytes(artifact, witnessedAt)).digest('hex')

/** The base refusal of the witness gate: 018 section 12.3's codes, with `rebootstrap_refused` as the operator-facing outcome. */
export interface WitnessRefusal {
  readonly ok: false
  readonly failure: TrustFailure
  readonly detail: string
}

/** What a verified witness establishes: the replacement it carries and the keys that witnessed it. */
export interface WitnessVerification {
  readonly ok: true
  readonly pin: Pin
  readonly pinDigest: string
  readonly witnesses: readonly string[]
  /** `SHA-256` of the artifact's exact canonical form: the digest a watch log records and a sidecar holds. */
  readonly artifactDigest: string
}

const refuse = (failure: TrustFailure, detail: string): WitnessRefusal => ({ ok: false, failure, detail })

/** The raw SPKI prefix of an Ed25519 public key, so the same bytes `trust.ts` accepts are accepted here. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/** The Ed25519 key a pin record holds: PEM, or 32 raw bytes in base64url, exactly as `trust.ts` reads it. */
function ed25519Key(publicKey: string): ReturnType<typeof createPublicKey> | undefined {
  try {
    if (publicKey.includes('-----BEGIN PUBLIC KEY-----')) {
      const key = createPublicKey(publicKey)
      return key.asymmetricKeyType === 'ed25519' ? key : undefined
    }
    const raw = Buffer.from(publicKey, 'base64url')
    if (raw.length !== 32 || raw.toString('base64url') !== publicKey) return undefined
    return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
  } catch { return undefined }
}

/** `true` when `publicKey` verifies `signature` over the witness bytes; unusable material is `false`, never a throw. */
function verifies(publicKey: string, signature: string, bytes: Buffer): boolean {
  const key = ed25519Key(publicKey)
  if (key === undefined) return false
  try {
    const raw = Buffer.from(signature, 'base64url')
    if (raw.length !== 64 || raw.toString('base64url') !== signature) return false
    return verifySignature(null, bytes, key, raw)
  } catch { return false }
}

/** The local policy bounds a witness statement is judged against; both are verifier configuration, never signed fields (018 section 12.3). */
export interface WitnessPolicy {
  readonly maxAgeMs: number
  readonly maxFutureMs: number
}

/** The default policy: statements no older than 24 h, and no more than 5 min ahead of the verifier. */
export const defaultWitnessPolicy: WitnessPolicy = { maxAgeMs: WITNESS_MAX_AGE_MS, maxFutureMs: WITNESS_MAX_FUTURE_MS }

/** The input of one witness rebootstrap: the accepted pin, the artifact's raw text, the instant and the local policy. */
export interface VerifyWitnessInput {
  readonly accepted: Pin
  readonly raw: string
  readonly now: number
  readonly policy?: WitnessPolicy
}

/**
 * Checks one `federation-pin-witness` artifact against the accepted pin, in the fixed order of 018 section 12.3. Never throws for a bad artifact and
 * never mutates its inputs; a refusal leaves the accepted pin in place.
 */
export function verifyRebootstrapWitness(input: VerifyWitnessInput): WitnessVerification | WitnessRefusal {
  const policy = input.policy ?? defaultWitnessPolicy
  const accepted = input.accepted
  const now = input.now
  // step 1: duplicate members on decoded names, before any parser sees the bytes; then the strict artifact schema; `kind` first, as written
  let duplicates
  try { duplicates = duplicateMembers(input.raw) } catch (error) {
    return refuse('rebootstrap_refused', `unreadable witness artifact: ${(error as Error).message}`)
  }
  if (duplicates.length > 0)
    return refuse('rebootstrap_refused', `repeated member ${duplicates[0]!.member} at ${duplicates[0]!.path} in the witness artifact`)
  if (!/^\{\s*"kind"\s*:/.test(input.raw)) return refuse('rebootstrap_refused', 'the witness artifact does not begin with its "kind" member')
  let value: unknown
  try { value = JSON.parse(input.raw) } catch (error) {
    return refuse('rebootstrap_refused', `unreadable witness artifact: ${(error as Error).message}`)
  }
  const artifact = WitnessArtifactSchema.safeParse(value)
  if (!artifact.success) {
    const issue = artifact.error.issues[0]
    return refuse('rebootstrap_refused', `witness artifact: ${issue ? `${issue.path.join('.') || 'document'}: ${issue.message}` : 'invalid'}`)
  }
  // the replacement pin goes through the same reader as every other pin, before any of its fields is trusted: duplicate members, then schema
  const replacementText = JSON.stringify(artifact.data.pin)
  const parsedPin = readPin(replacementText)
  if (!parsedPin.ok) return refuse('rebootstrap_refused', `the replacement pin is not readable: ${parsedPin.failure}: ${parsedPin.detail}`)
  const replacement = parsedPin.pin

  // step 2: the replacement names the accepted pin and is exactly its successor. The version is read defensively because it is the first
  // field this gate trusts; the chain that follows is checked in step 8.
  if (replacement.previous === null || replacement.previous?.version !== accepted.version)
    return refuse('witness_mismatch', `the replacement does not name accepted pin version ${accepted.version} as previous`)
  if (replacement.version !== accepted.version + 1)
    return refuse('witness_mismatch', `the replacement is version ${replacement.version}; a rebootstrap installs version ${accepted.version + 1}`)

  // step 3: the artifact's digest is the digest of the pin it carries, as delivered
  if (artifact.data.pinDigest !== pinDigest(replacement))
    return refuse('witness_mismatch', 'pinDigest does not name the replacement pin the artifact carries')

  // step 4: exactly two distinct witnesses
  const witnesses = artifact.data.witnesses
  if (witnesses.length !== WITNESS_COUNT || new Set(witnesses.map(witness => witness.keyId)).size !== WITNESS_COUNT)
    return refuse('witness_duplicate', `${witnesses.length} witnesses, ${new Set(witnesses.map(witness => witness.keyId)).size} distinct keys; a rebootstrap needs exactly ${WITNESS_COUNT} of each`)

  // step 5: the local freshness policy — a statement outside the window is a policy rejection, and says so
  for (const witness of witnesses) {
    const at = Date.parse(witness.witnessedAt)
    if (at > now + policy.maxFutureMs)
      return refuse('witness_in_future', `${witness.keyId} claims ${witness.witnessedAt}, after now; a policy rejection`)
    if (at < now - policy.maxAgeMs)
      return refuse('witness_expired', `${witness.keyId} claims ${witness.witnessedAt}, older than the ${policy.maxAgeMs / 3_600_000} h window; a policy rejection`)
  }

  // step 6: each witness key is an accepted key of the pin being replaced at `now`, and its signature verifies over the tagged bytes.
  for (const witness of witnesses) {
    const key = accepted.keys.find(candidate => candidate.keyId === witness.keyId)
    if (key === undefined) return refuse('witness_invalid', `${witness.keyId} is not a key of the accepted pin`)
    if (!isAccepted(accepted, key, now)) return refuse('witness_invalid', `${witness.keyId} is not accepted at now, so it cannot witness`)
    if (!verifies(key.publicKey, witness.signature, witnessSignatureBytes(artifact.data, witness.witnessedAt)))
      return refuse('witness_invalid', `the signature of ${witness.keyId} does not verify over this replacement`)
  }

  // step 7: the replacement may revoke a witness, but only after this verification; an effective revocation ends its statement now
  for (const witness of witnesses)
    if (isRevoked(replacement, witness.keyId, now))
      return refuse('witness_revoked', `the replacement revokes ${witness.keyId} effectively at now`)

  // step 8: the chain checks every pin goes through, bound to the pin being replaced
  const bound = readPin(JSON.parse(replacementText) as unknown, { previous: accepted, lastAcceptedVersion: accepted.version })
  if (!bound.ok) return refuse(bound.failure, bound.detail)

  return {
    ok: true,
    pin: bound.pin,
    pinDigest: artifact.data.pinDigest,
    witnesses: witnesses.map(witness => witness.keyId),
    artifactDigest: createHash('sha256').update(canonicalBytes(artifact.data)).digest('hex'),
  }
}

/** The `source.witness` a witnessed replacement records (018 section 12.3, persistence): what the pin carries so a later reader sees how it was installed. */
export const witnessSource = (verification: WitnessVerification): { readonly pinDigest: string; readonly keyIds: readonly string[] } =>
  ({ pinDigest: verification.pinDigest, keyIds: verification.witnesses })

/** The path a witness artifact has beside its replacement pin: `<pin>.witness.json`. */
export const witnessPathFor = (pinPath: string): string => `${pinPath}.witness.json`
