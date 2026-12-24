import { createHash } from 'node:crypto'
import { canonicalBytes } from '../packs/jcs.ts'
import { pinDigest, readPin, type Pin } from './lifecycle.ts'

/**
 * A witness rebootstrap artifact (018 section 12.3): two keys of the pin being replaced sign `{kind, pin, pinDigest, witnessedAt}`.
 * `witnessedAt` is only a claim by the signer — nothing in a signature proves when it was created — so verification never treats it as a
 * clock. It bounds the claim, and the authority of the replacement rests on the key, pin and revocation conditions checked at verification.
 */
export interface WitnessArtifact {
  readonly kind: 'federation-pin-witness'
  readonly pin: Record<string, unknown>
  readonly pinDigest: string
  readonly witnesses: { keyId: string; witnessedAt: string; signature: string }[]
}

/** The domain tag of a witness signature; separate from every document domain. */
export const WITNESS_DOMAIN = 'dsh-federation-pin-witness:v1'
/** How old a claimed instant may be and how far into the future it may point. Bounds the claim, never proves it. */
export const WITNESS_MAX_AGE_MS = 24 * 60 * 60 * 1000
export const WITNESS_FUTURE_MS = 5 * 60 * 1000

/** The bytes one witness signs: the replacement pin in full, its digest and the claimed instant. */
export function witnessBytes(artifact: WitnessArtifact, keyId: string): Uint8Array {
  const witness = artifact.witnesses.find(entry => entry.keyId === keyId)!
  const body = { kind: artifact.kind, pin: artifact.pin, pinDigest: artifact.pinDigest, witnessedAt: witness.witnessedAt }
  return Buffer.concat([Buffer.from(WITNESS_DOMAIN, 'utf8'), Buffer.from([0]), Buffer.from(canonicalBytes(body))])
}

/** SHA-256(JCS(artifact)): the bound the acceptance records for later readers. */
export function witnessDigest(artifact: WitnessArtifact): string {
  return createHash('sha256').update(canonicalBytes(artifact as never)).digest('hex')
}

export type WitnessFailure =
  | 'witness_mismatch'
  | 'witness_invalid'
  | 'witness_duplicate'
  | 'witness_revoked'
  | 'witness_expired'
  | 'rebootstrap_refused'

/**
 * Checks a replacement pin against the pin being replaced (018 section 12.3). Order: the chain, the digest of the replacement, the claimed
 * instants, the signatures with keys that are accepted **now**, then distinctness and the replacement's own revocations.
 * `PIN_KEYS` supplies the public keys; `verify` is the Ed25519 verifier, injected so this module stays pure.
 */
export function verifyWitness(
  accepted: Pin,
  artifact: WitnessArtifact,
  now: number,
  publicKeys: Map<string, string>,
  verify: (bytes: Uint8Array, publicKey: string, signature: string) => boolean,
): { ok: true } | { ok: false; failure: WitnessFailure; detail: string } {
  const parsed = readPin(artifact.pin)
  if (!parsed.ok) return { ok: false, failure: 'rebootstrap_refused', detail: `the replacement pin is not valid: ${parsed.detail}` }
  const replacement = parsed.pin
  if (replacement.previous === null || replacement.previous.version !== accepted.version || replacement.previous.digest !== pinDigest(accepted))
    return { ok: false, failure: 'witness_mismatch', detail: 'the replacement does not name the pin it replaces' }
  if (replacement.version !== accepted.version + 1) return { ok: false, failure: 'witness_mismatch', detail: 'the replacement must be the next version' }
  if (artifact.pinDigest !== pinDigest(replacement)) return { ok: false, failure: 'witness_mismatch', detail: 'pinDigest does not cover the delivered pin' }
  if (artifact.witnesses.length !== 2) return { ok: false, failure: 'witness_duplicate', detail: 'exactly two witnesses are required' }
  if (artifact.witnesses[0]!.keyId === artifact.witnesses[1]!.keyId) return { ok: false, failure: 'witness_duplicate', detail: 'one key cannot witness twice' }
  for (const witness of artifact.witnesses) {
    const instant = Date.parse(witness.witnessedAt)
    if (!Number.isFinite(instant)) return { ok: false, failure: 'witness_invalid', detail: `${witness.keyId} has no usable instant` }
    if (instant > now + WITNESS_FUTURE_MS) return { ok: false, failure: 'witness_expired', detail: `${witness.keyId} claims an instant in the future` }
    if (now - instant > WITNESS_MAX_AGE_MS) return { ok: false, failure: 'witness_expired', detail: `${witness.keyId} claims an instant older than 24 h` }
    const record = accepted.keys.find(key => key.keyId === witness.keyId)
    if (!record || Date.parse(record.from) > now || (record.until !== null && Date.parse(record.until) <= now)
      || accepted.revoked.some(entry => entry.keyId === witness.keyId && Date.parse(entry.effectiveAt) <= now))
      return { ok: false, failure: 'witness_invalid', detail: `${witness.keyId} is not an accepted key of the pin being replaced at verification time` }
    const publicKey = publicKeys.get(witness.keyId)
    if (!publicKey || !verify(witnessBytes(artifact, witness.keyId), publicKey, witness.signature))
      return { ok: false, failure: 'witness_invalid', detail: `${witness.keyId} does not verify` }
    // a revocation the replacement carries only ends the key once its `effectiveAt` has passed
    if (replacement.revoked.some(entry => entry.keyId === witness.keyId && Date.parse(entry.effectiveAt) <= now))
      return { ok: false, failure: 'witness_revoked', detail: `${witness.keyId} is revoked by the replacement` }
  }
  return { ok: true }
}
