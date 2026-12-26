/**
 * Draft `review.delegation/0` envelope for the G-spike (#221).
 *
 * The envelope is the positive half of bounded authority: it says who delegated the review, which reviewer and engine
 * may run, what may be read, how much may be spent, when the delegation expires, and that the result is advisory only.
 * It is not a UIA grant and it does not authorize a GitHub write; CORE-003 remains unimplemented.
 */
import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import { isRepositoryPath } from './contracts.ts'

/** The reviewed change one delegation covers. `paths` comes from the host's diff, never from the caller. */
export interface DelegationScope {
  repository: string
  prNumber: number
  baseSha: string
  headSha: string
  paths: string[]
}

/** The reviewer and the engine that may execute this delegation. */
export interface DelegationSubject {
  id: string
  engine: { name: 'guardian' | 'pr-agent'; version: string; model: string }
}

/** The draft-envelope label: this is not a federation authority format and not UIA-CORE-003. */
export interface DelegationPrototype {
  name: 'review-micro-agent-g-spike'
  contract: 'review.delegation/0'
  status: 'draft'
  note: string
}

/** The smallest spawn step: the seed declares the child reviewer identity this delegation is for. */
export interface DelegationSpawn {
  kind: 'review.spawn/0'
  parent: string
  child: string
  createdAt: string
}

/** The signed payload: everything except the signature and the public key. */
export interface ReviewDelegationPayload {
  schemaVersion: 1
  kind: 'review.delegation/0'
  prototype: DelegationPrototype
  delegationId: string
  /** One-use value for this delegation; a new delegation for the same head has a different nonce. */
  nonce: string
  issuedAt: string
  expiresAt: string
  issuer: { id: string; kind: 'session' | 'person' }
  subject: DelegationSubject
  spawn: DelegationSpawn
  scope: DelegationScope
  budget: { timeoutMs: number; maxTokens: number }
  authority: { mode: 'advisory'; mayPost: false; mayMerge: false; mayApprove: false }
  evidence: { required: readonly string[] }
}

/** A payload with its detached Ed25519 signature and the public key a verifier needs. */
export interface SignedDelegation {
  payload: ReviewDelegationPayload
  /** SHA-256 of the canonical payload, a cheap comparison value before the signature is checked. */
  digest: string
  signature: string
  publicKey: string
}

/** A verification check with a stable id, so a report can say which rule failed. */
export interface VerificationCheck { id: string; ok: boolean; detail: string }

/** The result of verifying one signed delegation. */
export interface DelegationVerification { ok: boolean; checks: VerificationCheck[] }

/**
 * Canonical JSON for signing: object keys sorted, undefined properties omitted, arrays in order. This is deliberately
 * small and local; a production envelope would name a canonicalization standard.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`
}

/** The digest a reader can compare without verifying the signature; the signature is what binds it to the issuer. */
export function delegationDigest(payload: ReviewDelegationPayload): string {
  return `sha256:${createHash('sha256').update(canonicalJson(payload)).digest('hex')}`
}

/** A fresh ephemeral signing key for the spike. A deployment would pin the issuer's public key instead. */
export function createDelegationKeys(): { privateKey: KeyObject; publicKey: KeyObject } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return { privateKey, publicKey }
}

/** Sign the payload's canonical form; the signature and the public key travel beside it. */
export function signDelegation(payload: ReviewDelegationPayload,
  privateKey: KeyObject, publicKey: KeyObject = createPublicKey(privateKey)): SignedDelegation {
  const signature = sign(null, Buffer.from(canonicalJson(payload)), privateKey).toString('base64')
  return { payload, digest: delegationDigest(payload), signature, publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString() }
}

/**
 * Verify the envelope offline: its shape, its signature over the canonical payload, its expiry, and that it cannot
 * authorize a write. It says nothing about the review result; the bundle verifier checks that separately.
 */
export function verifyDelegation(signed: SignedDelegation, now: Date = new Date()): DelegationVerification {
  const checks: VerificationCheck[] = []
  const check = (id: string, ok: boolean, detail: string): void => { checks.push({ id, ok, detail }) }
  // `signed` is the caller's JSON: every field below is read defensively, because a delegation that is JSON but not
  // this shape is a failed check the receipt records, never an exception that costs the run its receipt (#283).
  const payload = (typeof signed?.payload === 'object' && signed.payload !== null ? signed.payload : {}) as ReviewDelegationPayload
  const record = (signed ?? {}) as Partial<SignedDelegation>
  check('delegation/schema', payload.schemaVersion === 1 && payload.kind === 'review.delegation/0', 'schemaVersion 1 and kind review.delegation/0')
  const prototype = payload.prototype as Partial<ReviewDelegationPayload['prototype']> | undefined
  check('delegation/prototype', prototype?.name === 'review-micro-agent-g-spike'
    && prototype.contract === 'review.delegation/0' && prototype.status === 'draft'
    && prototype.note?.includes('not a federation authority') === true,
  'the envelope labels itself a draft around the review contract, not a federation authority format')
  const spawn = payload.spawn as Partial<ReviewDelegationPayload['spawn']> | undefined
  check('delegation/spawn', spawn?.kind === 'review.spawn/0' && spawn.parent === (payload.issuer as Partial<ReviewDelegationPayload['issuer']>)?.id
    && spawn.child === (payload.subject as Partial<ReviewDelegationPayload['subject']>)?.id
    && Number.isFinite(Date.parse(spawn.createdAt ?? '')),
  'the seed names the child reviewer identity it spawns for this delegation')
  check('delegation/nonce', typeof payload.nonce === 'string' && payload.nonce.trim().length > 0, 'the delegation carries a nonce')
  let recomputed: string | undefined
  try { recomputed = delegationDigest(payload) } catch { /* a payload with no canonical form has no digest to compare */ }
  check('delegation/digest', recomputed !== undefined && record.digest === recomputed, 'the digest recomputes from the canonical payload')
  let signatureOk = false
  let signatureDetail = 'the signature could not be checked'
  try {
    signatureOk = verify(null, Buffer.from(canonicalJson(payload)),
      createPublicKey(record.publicKey ?? ''), Buffer.from(record.signature ?? '', 'base64'))
    signatureDetail = signatureOk ? 'the payload is signed by the key in the envelope' : 'the signature does not match the payload'
  } catch (error) {
    signatureDetail = `the public key or signature is unreadable: ${String(error)}`
  }
  check('delegation/signature', signatureOk, signatureDetail)
  const issued = Date.parse(payload.issuedAt ?? '')
  const expires = Date.parse(payload.expiresAt ?? '')
  check('delegation/time', Number.isFinite(issued) && Number.isFinite(expires) && issued <= now.getTime() && expires > now.getTime(),
    Number.isFinite(expires) ? `issued ${payload.issuedAt}; expires ${payload.expiresAt}; now ${now.toISOString()}` : 'issuedAt or expiresAt is not a parseable timestamp')
  const authority = payload.authority as Partial<ReviewDelegationPayload['authority']> | undefined
  check('delegation/authority', authority?.mode === 'advisory' && authority.mayPost === false
    && authority.mayMerge === false && authority.mayApprove === false,
  'authority is advisory and forbids post, merge and approve')
  // A payload without a scope is a failed check, not an exception: the receipt beside the artifact is the attribution.
  const scope = payload.scope as Partial<DelegationScope> | null | undefined
  const paths = Array.isArray(scope?.paths) ? scope.paths : []
  const scopeOk = scope !== undefined && scope !== null && scope.repository !== '' && (scope.prNumber ?? 0) > 0
    && /^[0-9a-f]{40}$/.test(scope.baseSha ?? '') && /^[0-9a-f]{40}$/.test(scope.headSha ?? '')
    && paths.length > 0 && new Set(paths).size === paths.length && paths.every(path => isRepositoryPath(path))
  check('delegation/scope', scopeOk, scopeOk
    ? 'scope names one repository, pull request, commit pair and repository-relative paths'
    : 'the delegation carries no usable scope: one repository, pull request, commit pair and repository-relative paths are required')
  return { ok: checks.every(item => item.ok), checks }
}
