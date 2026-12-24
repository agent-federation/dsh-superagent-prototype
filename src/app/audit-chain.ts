/**
 * The tamper-evident half of the management audit trail (C-3d.1, decision D3 in #121): a SHA-256 hash chain over the records
 * `ManagementAudit` appends, operator-signed checkpoints that name a point of it, and an offline verifier that recomputes both
 * without contacting the instance (`scripts/audit-verify.ts`).
 *
 * **What it proves.** The chain makes the trail self-consistent: a record names the digest of the record before it, so a
 * record that was changed, dropped, duplicated or moved breaks every digest after it. The chain alone does not prove a trail
 * is the one the instance wrote — the same process can recompute it — so the operator signs **checkpoints** out of band with an
 * Ed25519 key the service never holds. Together they detect modification, truncation and reordering **after the last signed
 * checkpoint**; a trail outside a checkpoint is covered only when an operator signs it, and nothing survives a compromise of the
 * operator's signing key. There is no external transparency log and no trusted timestamp.
 *
 * **Genesis and the legacy trail.** A trail that begins with chained records starts at {@link GENESIS_HASH}. Records written
 * before this slice carry no `hash`, and they are never passed off as chained: with {@link AUDIT_CHAIN_START_FILE} present the
 * unchained records before it are a *legacy prefix*, reported as such and never accepted by a checkpoint; without it they are
 * reported as an *unchained trail* and every chained record after them fails, because nothing anchors which record came first.
 */
import { createHash, createPrivateKey, createPublicKey, sign as signBytes, verify as verifySignature, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { SEPARATOR, canonicalBytes } from '../packs/jcs.ts'

/** The domain tags of the two digests: they separate this construction from every other use of the same bytes. */
export const AUDIT_CHAIN_DOMAIN = 'dsh-management-audit-chain:v1'
/** The domain tag of a checkpoint's signature input; it is never part of the checkpoint's own `signature`. */
export const AUDIT_CHECKPOINT_DOMAIN = 'dsh-management-audit-checkpoint:v1'
/** The digest a record's `prevHash` names when no record precedes it: the chain's genesis. */
export const GENESIS_HASH = '0'.repeat(64)
/**
 * The state-file name, relative to the state directory, that marks a chain started in a state directory whose trail already
 * held records: `{ "firstSeq": <seq>, "prevHash": "..." }`. Its presence turns the unchained records before the chain into a
 * reported legacy prefix instead of an unexplained gap.
 */
export const AUDIT_CHAIN_START_FILE = 'management-audit.chain-start.json'
/** The only checkpoint schema this verifier understands. */
export const CHECKPOINT_SCHEMA_VERSION = 1 as const
const LOWER_HEX_64 = /^[0-9a-f]{64}$/
/** The one form a checkpoint instant takes: an ISO-8601 UTC timestamp with millisecond precision. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

/** The two fields a chained record adds to the record `ManagementAudit` already writes. */
export interface AuditChainLink {
  /** The `hash` of the record before this one, or {@link GENESIS_HASH} for the first. */
  readonly prevHash: string
  /** SHA-256 over this record's canonical bytes without `hash`, domain-separated. */
  readonly hash: string
}

/** The chain fields a record carries, when it carries them. */
export type MaybeChained = { readonly prevHash?: unknown; readonly hash?: unknown }

/**
 * The chain digest of one record: SHA-256 over the domain tag, a NUL separator and the RFC 8785 canonical bytes of the record
 * without `hash`. The record itself is never re-encoded: the digest is taken over its canonical form, so a reader that parsed
 * the same JSON recomputes the same digest, while the file keeps the line the writer appended.
 */
export function recordHash(record: Record<string, unknown>): string {
  const { hash: _hash, ...chained } = record
  return createHash('sha256').update(AUDIT_CHAIN_DOMAIN, 'utf8').update(SEPARATOR).update(canonicalBytes(chained)).digest('hex')
}

/** The link a record appended after `previous` takes: it names `previous`'s hash, and hashes itself. */
export function chainLink(record: Record<string, unknown>, previousHash: string): AuditChainLink {
  return { prevHash: previousHash, hash: recordHash({ ...record, prevHash: previousHash }) }
}

/** Whether a parsed trail line names a chained record: both fields present, each lowercase hex of 64 characters. */
export function isChained(record: MaybeChained): record is AuditChainLink {
  return typeof record.prevHash === 'string' && typeof record.hash === 'string'
    && LOWER_HEX_64.test(record.prevHash) && LOWER_HEX_64.test(record.hash)
}

/** The marker a state directory records when a chain started above a trail that already held records. */
export interface ChainStart { readonly firstSeq: number; readonly prevHash: string }

/**
 * The marker at `stateDir`'s {@link AUDIT_CHAIN_START_FILE}, or `undefined` when the chain begins the trail. The caller names
 * the state directory — the instance its own, the verifier a copy the operator holds — and its chain-start declaration is read
 * from exactly there.
 */
export function readChainStart(directory: string): ChainStart | undefined {
  let parsed: unknown
  // NOSONAR: the caller supplies the directory — the state directory the instance owns, or the operator's copy for a verifier.
  try { parsed = JSON.parse(readFileSync(join(directory, AUDIT_CHAIN_START_FILE), 'utf8')) } catch { return undefined } // NOSONAR
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const { firstSeq, prevHash } = parsed as Record<string, unknown>
  if (typeof firstSeq !== 'number' || !Number.isInteger(firstSeq) || firstSeq < 1) return undefined
  if (typeof prevHash !== 'string' || !LOWER_HEX_64.test(prevHash)) return undefined
  return { firstSeq, prevHash }
}

/** One record as the verifier reads it: its line number, parsed JSON, and the chain fields it does or does not carry. */
export interface TrailLine { readonly line: number; readonly record: Record<string, unknown> | undefined }

/** How one line of a trail relates to the chain, as {@link verifyChain} decided it. */
export type LineState = 'chained' | 'unchained' | 'legacy' | 'broken' | 'unparsable'

/** Why a chained record failed: a digest that does not match, or one that does not follow its predecessor. */
export interface ChainBreak {
  readonly line: number
  readonly reason: 'hash_mismatch' | 'link_mismatch' | 'unnamed_genesis' | 'unexpected_chain_start' | 'unparsable'
    | 'sequence_order' | 'sequence_missing'
  readonly seq?: number
  readonly expected?: string
  readonly found?: string
}

/** The chain as one trail's lines resolve: the head a checkpoint would name, and where the first break is. */
export interface ChainResult {
  /** Every line's state, in file order, so a report can point at the first break. */
  readonly states: readonly LineState[]
  /** How many records are chained and verified. */
  readonly chained: number
  /** How many records carried no chain fields at all. */
  readonly unchained: number
  /** How many of those are the declared legacy prefix. */
  readonly legacy: number
  /** The `seq` and `hash` of the last record the chain holds, or `undefined` when no record does. */
  readonly head: { readonly seq: number; readonly hash: string } | undefined
  /** Where the chain first fails, or `undefined` when it does not. */
  readonly firstBreak: ChainBreak | undefined
}

/**
 * Recompute the chain over a trail's parsed lines.
 *
 * A state directory that declares a chain start accepts exactly the prefix of records whose `seq` is below `firstSeq` as
 * unchained **legacy** records; the first chained record must be the one at `firstSeq` and name the declared `prevHash`. Without
 * the declaration the chain must begin at the first record with {@link GENESIS_HASH}; an unchained record anywhere else is a
 * break, never a record that simply joins the chain.
 */
export function verifyChain(lines: readonly TrailLine[], start: ChainStart | undefined): ChainResult {
  const states: LineState[] = []
  let previous: string | undefined
  let head: ChainResult['head']
  let breakage: ChainBreak | undefined
  let chained = 0
  let unchained = 0
  let legacy = 0
  /** The `seq` of the last chained record: the chain holds each number once, in increasing order. */
  let lastSeq: number | undefined
  const breakAt = (entry: ChainBreak): void => { breakage ??= entry }
  for (const { line, record } of lines) {
    if (record === undefined) {
      // A line that is not JSON names nothing: it is reported, and it ends the chain like any other break.
      states.push('unparsable')
      breakAt({ line, reason: 'unparsable' })
      continue
    }
    if (!isChained(record)) {
      states.push('unchained')
      unchained += 1
      const seq = typeof record.seq === 'number' ? record.seq : undefined
      if (start !== undefined && head === undefined && seq !== undefined && seq < start.firstSeq) {
        states[states.length - 1] = 'legacy'
        legacy += 1
        continue
      }
      breakAt({ line, reason: 'unexpected_chain_start', ...seq === undefined ? {} : { seq } })
      continue
    }
    if (previous === undefined) {
      // The first chained record names the genesis its declaration states, or the chain's own first record names nothing. A
      // declaration at a later sequence is the unchained legacy prefix below the chain, never a start of its own.
      const expected = start !== undefined && start.firstSeq === record.seq ? start.prevHash : GENESIS_HASH
      if (record.prevHash !== expected) {
        states.push('broken')
        breakAt({ line, reason: record.prevHash === GENESIS_HASH ? 'unnamed_genesis' : 'link_mismatch',
          ...seqOf(record), expected: String(expected), found: record.prevHash })
        continue
      }
    } else if (record.prevHash !== previous) {
      states.push('broken')
      breakAt({ line, reason: 'link_mismatch', ...seqOf(record), expected: previous, found: record.prevHash })
      continue
    }
    // The digest is over RFC 8785 canonical bytes, and a value RFC 8785 cannot encode — a lone surrogate in a string, say — is a
    // record the chain cannot hold: it breaks the chain rather than throwing past the verifier.
    let recomputed: string
    try { recomputed = recordHash(record) }
    catch {
      states.push('broken')
      breakAt({ line, reason: 'unparsable', ...seqOf(record), found: record.hash })
      continue
    }
    if (recomputed !== record.hash) {
      states.push('broken')
      // A record whose link holds but whose digest does not was changed after it was written; a record whose link does not
      // hold may have been changed too, so both report the digest they found against the one its bytes produce.
      breakAt({ line, reason: 'hash_mismatch', ...seqOf(record), expected: recomputed, found: record.hash })
      continue
    }
    // A chain holds each number once, in order: a record that repeats a number — or carries none — is a second record where the
    // trail holds one, and one that skips a number is a record removed from the middle with the gap closed over. A checkpoint
    // names its head by `seq`, so either would let a later record pass for the one the operator attested.
    const seq = typeof record.seq === 'number' ? record.seq : undefined
    if (seq === undefined || !Number.isInteger(seq) || (lastSeq !== undefined && seq !== lastSeq + 1)) {
      states.push('broken')
      breakAt({ line, reason: seq === undefined ? 'sequence_missing' : 'sequence_order', ...seqOf(record),
        ...lastSeq === undefined ? {} : { expected: String(lastSeq + 1) } })
      continue
    }
    states.push('chained')
    chained += 1
    previous = record.hash
    lastSeq = seq
    head = { seq, hash: record.hash }
  }
  return { states, chained, unchained, legacy, head, firstBreak: breakage }
}

const seqOf = (record: Record<string, unknown>): { seq?: number } => typeof record.seq === 'number' ? { seq: record.seq } : {}

/** One operator-signed checkpoint: the point of the chain it attests, and the signature over it. */
export interface CheckpointBody {
  readonly schemaVersion: typeof CHECKPOINT_SCHEMA_VERSION
  /** Strictly increasing across a trail: a checkpoint that does not follow the previous one is refused, never merged. */
  readonly revision: number
  /** The `seq` of the last record the chain holds under this checkpoint. */
  readonly seq: number
  /** That record's `hash`, so changing, dropping or moving the covered records breaks the checkpoint. */
  readonly headHash: string
  /** When the operator signed it, ISO-8601 UTC. */
  readonly at: string
  /** The digest of the previous checkpoint body, or {@link GENESIS_HASH} for the first, so a rollback is visible. */
  readonly previousCheckpoint: string
  /** A stable name for the operator's key; it is what the verifier looks up, and it is not a secret. */
  readonly keyId: string
}

/** A checkpoint as it is stored: its body and the Ed25519 signature over the body's canonical bytes. */
export interface Checkpoint extends CheckpointBody { readonly signature: string }

/** SHA-256 over the checkpoint domain tag, a NUL and the checkpoint body's canonical bytes. */
export function checkpointDigest(body: Record<string, unknown>): string {
  return createHash('sha256').update(AUDIT_CHECKPOINT_DOMAIN, 'utf8').update(SEPARATOR).update(canonicalBytes(body)).digest('hex')
}

/** The bytes an operator signs: the checkpoint body without its signature, canonically encoded. */
export const checkpointSignatureBytes = (checkpoint: Omit<Checkpoint, 'signature'>): Buffer => canonicalBytes(checkpoint)

/** The digest of one checkpoint, which the next checkpoint's `previousCheckpoint` names. */
export function checkpointBodyDigest(checkpoint: Checkpoint): string {
  const { signature: _signature, ...body } = checkpoint
  return checkpointDigest(body)
}

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/** Parses a PEM Ed25519 public key, or the 32 raw bytes encoded as base64url. */
export function operatorPublicKey(value: string): KeyObject {
  if (value.includes('-----BEGIN PUBLIC KEY-----')) return createPublicKey(value)
  const raw = Buffer.from(value, 'base64url')
  if (raw.length !== 32 || raw.toString('base64url') !== value) throw new Error('The Ed25519 public key is neither PEM nor 32 base64url bytes')
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
}

/** Verifies one checkpoint's Ed25519 signature over its body; every malformed value is a `false`, never a throw. */
export function verifyCheckpointSignature(checkpoint: Checkpoint, publicKey: string): boolean {
  try {
    const signature = Buffer.from(checkpoint.signature, 'base64url')
    if (signature.length !== 64 || signature.toString('base64url') !== checkpoint.signature) return false
    const { signature: _signature, ...body } = checkpoint
    return verifySignature(null, canonicalBytes(body), operatorPublicKey(publicKey), signature)
  } catch { return false }
}

/** A malformed checkpoint is refused by name, so the report says which field is wrong rather than that something is. */
export type CheckpointProblem =
  | 'malformed'
  | 'unsupported_schema'
  | 'non_positive_revision'
  | 'invalid_head_hash'
  | 'invalid_previous_digest'
  | 'invalid_instant'
  | 'missing_key_id'

/** Parses and checks the shape of one stored checkpoint line: `undefined` when the JSON is not a checkpoint at all. */
export function parseCheckpoint(value: unknown): Checkpoint | CheckpointProblem {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'malformed'
  const record = value as Record<string, unknown>
  const fields = ['schemaVersion', 'revision', 'seq', 'headHash', 'at', 'previousCheckpoint', 'keyId', 'signature'] as const
  if (fields.some(field => !(field in record))) return 'malformed'
  if (record.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) return 'unsupported_schema'
  if (typeof record.revision !== 'number' || !Number.isInteger(record.revision) || record.revision < 1) return 'non_positive_revision'
  if (typeof record.seq !== 'number' || !Number.isInteger(record.seq) || record.seq < 1) return 'malformed'
  if (typeof record.headHash !== 'string' || !LOWER_HEX_64.test(record.headHash)) return 'invalid_head_hash'
  if (typeof record.previousCheckpoint !== 'string' || !LOWER_HEX_64.test(record.previousCheckpoint)) return 'invalid_previous_digest'
  if (typeof record.at !== 'string' || !ISO_INSTANT.test(record.at) || !Number.isFinite(Date.parse(record.at))) return 'invalid_instant'
  if (typeof record.keyId !== 'string' || record.keyId.trim() === '') return 'missing_key_id'
  if (typeof record.signature !== 'string' || record.signature === '') return 'malformed'
  return record as unknown as Checkpoint
}

/** One line of the checkpoint file as the verifier reads it. */
export interface CheckpointLine { readonly line: number; readonly value: unknown }

/** Why a checkpoint set failed: the first checkpoint that is unusable, and what is wrong with it. */
export interface CheckpointBreak {
  readonly line?: number
  readonly revision?: number
  readonly reason: CheckpointProblem | 'revision_order' | 'continuity' | 'bad_signature' | 'unknown_key' | 'missing'
  /** What the verifier expected, when the break is a mismatch. */
  readonly expected?: string
  /** What it found instead. */
  readonly found?: string
}

/** The state of the checkpoint set once every line is checked. */
export interface CheckpointResult {
  /** Every checkpoint that verified, in the order the file lists them. */
  readonly verified: readonly Checkpoint[]
  /** The highest verified revision: the point of the trail the operator has attested. */
  readonly latest: Checkpoint | undefined
  readonly firstBreak: CheckpointBreak | undefined
}

/**
 * Why a trail does not match a checkpoint that attests a point of it: the record at the checkpoint's `seq` is missing, or it is
 * there under a different digest. `undefined` when the trail still holds exactly what the checkpoint named.
 */
export function checkpointMismatch(trail: readonly TrailLine[], checkpoint: Checkpoint): 'missing' | 'changed' | undefined {
  const at = trail.find(entry => entry.record !== undefined && isChained(entry.record) && entry.record.seq === checkpoint.seq)
  if (at === undefined || at.record === undefined) return 'missing'
  return at.record.hash === checkpoint.headHash ? undefined : 'changed'
}

/** The first checkpoint of an operator's set that the trail no longer matches, with what is wrong with it. */
export function supersededCheckpoint(trail: readonly TrailLine[], checkpoints: readonly Checkpoint[]):
  { readonly checkpoint: Checkpoint; readonly problem: 'missing' | 'changed' } | undefined {
  // Every attestation stands on its own: a later checkpoint does not replace the earlier records the operator already signed.
  for (const checkpoint of checkpoints) {
    const problem = checkpointMismatch(trail, checkpoint)
    if (problem !== undefined) return { checkpoint, problem }
  }
  return undefined
}

/** The operator keys the verifier trusts: `keyId` to a PEM or base64url Ed25519 public key, as the operator delivered them. */
export type TrustedKeys = ReadonlyMap<string, string> | Readonly<Record<string, string>>

const keyOf = (keys: TrustedKeys, keyId: string): string | undefined => keys instanceof Map ? keys.get(keyId) : (keys as Record<string, string>)[keyId]

/**
 * Verify a chain of checkpoints: each one's signature against the operator's key, its `previousCheckpoint` against the digest of
 * the checkpoint before it, and its `revision` strictly above that one. An empty checkpoint file is a break too — the trail
 * then has nothing that attests it — so the result fails closed rather than reporting a pristine chain.
 */
export function verifyCheckpoints(lines: readonly CheckpointLine[], keys: TrustedKeys): CheckpointResult {
  const verified: Checkpoint[] = []
  let breakage: CheckpointBreak | undefined
  let previous: Checkpoint | undefined
  if (lines.length === 0) return { verified, latest: undefined, firstBreak: { reason: 'missing' } }
  for (const { line, value } of lines) {
    const parsed = parseCheckpoint(value)
    if (typeof parsed === 'string') { breakage ??= { line, reason: parsed }; break }
    if (previous !== undefined) {
      if (parsed.revision <= previous.revision) { breakage ??= { line, revision: parsed.revision, reason: 'revision_order', expected: String(previous.revision + 1) }; break }
      const expected = checkpointBodyDigest(previous)
      if (parsed.previousCheckpoint !== expected) { breakage ??= { line, revision: parsed.revision, reason: 'continuity', expected, found: parsed.previousCheckpoint }; break }
    } else if (parsed.previousCheckpoint !== GENESIS_HASH) {
      breakage ??= { line, revision: parsed.revision, reason: 'continuity', expected: GENESIS_HASH, found: parsed.previousCheckpoint }
      break
    }
    const key = keyOf(keys, parsed.keyId)
    if (key === undefined) { breakage ??= { line, revision: parsed.revision, reason: 'unknown_key', found: parsed.keyId }; break }
    if (!verifyCheckpointSignature(parsed, key)) { breakage ??= { line, revision: parsed.revision, reason: 'bad_signature', found: parsed.keyId }; break }
    verified.push(parsed)
    previous = parsed
  }
  return { verified, latest: verified[verified.length - 1], firstBreak: breakage }
}

/** Why a checkpoint cannot be signed: no key given, a key that is not an Ed25519 private key, a trail with nothing chained to
 * name, or a chain or checkpoint set that does not verify — signing on top of either would only add to something broken. */
export type SignRefusal = 'missing_key' | 'unusable_key' | 'empty_chain' | 'broken_chain' | 'broken_checkpoints'
  | 'not_advanced' | 'invalid_instant'

/** What the signer is given, and what it decides: the trail, the checkpoints so far, the key and the instant to name. */
export interface SignRequest {
  /** The operators' public keys, by `keyId`, exactly as the verifier will be given them. */
  readonly keys: TrustedKeys
  /** The signing operator's key id; the checkpoint names it and the trust file must hold it too. */
  readonly keyId: string
  /** A PKCS#8 PEM (or DER) Ed25519 private key. It is used once, here, and never stored, logged or returned. */
  readonly privateKey: string | Buffer
  /** The trail as the operator reads it; its chain is verified before anything is signed. */
  readonly trail: readonly TrailLine[]
  /** The chain start the trail's state directory declares, when it declares one. */
  readonly chainStart?: ChainStart | undefined
  /** Every checkpoint the operator has already signed, oldest first. */
  readonly checkpoints: readonly Checkpoint[]
  /** The instant the checkpoint names, as the operator's clock reads it. */
  readonly at: string
}

/** A signed checkpoint, or the reason one could not be signed and what the operator should look at. */
export type SignResult =
  | { readonly checkpoint: Checkpoint; readonly refusal?: undefined; readonly detail?: undefined }
  | { readonly checkpoint?: undefined; readonly refusal: SignRefusal; readonly detail: string }

/**
 * Build and sign the next checkpoint of a trail. The operator never assembles the body: the head, the sequence, the revision
 * above the last checkpoint, the digest of that checkpoint and the instant all come from the inputs, so the fixed recipe that
 * makes checkpoints chain cannot be got wrong by hand. Everything that can be checked is checked before the key is used — the
 * trail's chain verifies and has a head, the checkpoint set so far verifies, the key loads — and a refusal names what was wrong
 * instead of returning a checkpoint that would not verify.
 */
export function signNextCheckpoint(request: SignRequest): SignResult {
  if (request.privateKey === undefined || request.privateKey.length === 0) return { refusal: 'missing_key', detail: 'no signing key was given' }
  // The instant is what the checkpoint says it was signed at, in the one form the verifier accepts.
  if (!ISO_INSTANT.test(request.at) || !Number.isFinite(Date.parse(request.at))) {
    return { refusal: 'invalid_instant', detail: 'the instant must be an ISO-8601 UTC timestamp' }
  }
  let key: KeyObject
  try { key = createPrivateKey(request.privateKey) }
  catch { return { refusal: 'unusable_key', detail: 'the key is not a private key this process can load' } }
  if (key.asymmetricKeyType !== 'ed25519') return { refusal: 'unusable_key', detail: `the key is ${key.asymmetricKeyType ?? 'unknown'}, not Ed25519` }
  // The key must be the one the trust file holds under this id, or the checkpoint it signs would fail the verifier's lookup.
  if (!keyMatches(request.keys, request.keyId, key)) return { refusal: 'broken_checkpoints', detail: `the key does not match the trusted key ${request.keyId}` }
  const chain = verifyChain(request.trail, request.chainStart)
  if (chain.firstBreak !== undefined) return { refusal: 'broken_chain', detail: `the trail's chain breaks at line ${chain.firstBreak.line}: ${chain.firstBreak.reason}` }
  if (chain.head === undefined) return { refusal: 'empty_chain', detail: 'the trail holds no chained record to name' }
  // The checkpoints so far are what this one continues; with none yet, the verifier's "missing" verdict is the expected empty set.
  const previous = request.checkpoints[request.checkpoints.length - 1]
  if (request.checkpoints.length > 0) {
    const prior = verifyCheckpoints(request.checkpoints.map((checkpoint, index) => ({ line: index + 1, value: checkpoint })), request.keys)
    if (prior.firstBreak !== undefined) return { refusal: 'broken_checkpoints', detail: `the checkpoints so far do not verify: ${prior.firstBreak.reason}` }
  }
  // A checkpoint attests a point of the chain, and the operator's set has to move forward: signing a head at or below the last
  // checkpoint would either re-attest records already covered or — after a truncated copy of the trail — bless a shorter trail
  // as though it were the one the previous checkpoint named.
  if (previous !== undefined && chain.head.seq <= previous.seq) {
    return { refusal: 'not_advanced', detail: `the trail's head is at seq ${chain.head.seq}, not past checkpoint revision ${previous.revision} at seq ${previous.seq}` }
  }
  // Every earlier checkpoint still has to name what this copy of the trail holds: an attestation is not superseded by a newer one,
  // so a trail whose earlier records were changed and re-sealed cannot be signed into agreement with itself.
  const superseded = supersededCheckpoint(request.trail, request.checkpoints)
  if (superseded !== undefined) {
    return { refusal: 'broken_checkpoints',
      detail: `the trail no longer holds what checkpoint revision ${superseded.checkpoint.revision} named: its record at seq ${superseded.checkpoint.seq} is ${superseded.problem}` }
  }
  const body: Omit<Checkpoint, 'signature'> = { schemaVersion: CHECKPOINT_SCHEMA_VERSION, revision: (previous?.revision ?? 0) + 1,
    seq: chain.head.seq, headHash: chain.head.hash, at: request.at,
    previousCheckpoint: previous === undefined ? GENESIS_HASH : checkpointBodyDigest(previous), keyId: request.keyId }
  let signature: string
  try { signature = signBytes(null, checkpointSignatureBytes(body), key).toString('base64url') }
  catch { return { refusal: 'unusable_key', detail: 'the key cannot sign' } }
  return { checkpoint: { ...body, signature } }
}

/** Whether `key` is the public half of the trusted key `keyId` names: the trust file is what the verifier will use. */
function keyMatches(keys: TrustedKeys, keyId: string, key: KeyObject): boolean {
  const trusted = keyOf(keys, keyId)
  if (trusted === undefined) return false
  try {
    const theirs = operatorPublicKey(trusted).export({ type: 'spki', format: 'der' })
    return theirs.equals(createPublicKey(key).export({ type: 'spki', format: 'der' }))
  } catch { return false }
}
