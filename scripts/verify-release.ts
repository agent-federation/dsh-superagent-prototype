#!/usr/bin/env node
/**
 * Read-only remote admission verifier for a runtime release (Issue #152 Slice 1, issue #166).
 *
 *   node scripts/verify-release.ts --manifest <dsh-runtime-release.json> --evidence <evidence.json> \
 *     --identity <trust.json> [--member <member.json>] [--json]
 *
 * The operator fetches the release assets out of band, verifies the Sigstore bundle with `cosign verify-blob` (the evidence
 * file records that result) and runs this verifier. It reads files, decides, prints one receipt and never pulls an image,
 * starts a container, writes state, restarts a runtime or touches `cordis.patch.yml`: the receipt is a decision a host updater
 * (Slice 2) may act on, not an update. Exit status: 0 admitted, 1 refused, 2 bad invocation or unreadable input.
 *
 * Three files:
 *
 * - `--manifest` is the release asset `dsh-runtime-release.json`, as published, byte for byte: the readable document.
 * - `--evidence` carries the release's `dsh-runtime-release.signed.json` asset, base64, and the verifier requires it to be the
 *   exact canonical bytes it derives from the parsed manifest. That asset is what the bundle covers; the readable document is not
 *   signed, and a member never has to compare pretty-printed text with canonical bytes by hand.
 *   It also records what the member observed on its own host: the certificate identity and issuer of the manifest bundle and of
 *   the image signature, the signature and image reference those checks were run against, and the digest, predicate and workflow
 *   read from the image attestation and the SBOM. The member records what `cosign verify-blob` over the signed asset and
 *   `cosign verify` answered; this verifier never speaks to Rekor, Fulcio or a registry.
 * - `--identity` is the pinned trust anchor: publisher, repository, workflow file, the exact certificate SAN (null while the
 *   identity gate is open, which admits nothing) and the OIDC issuer.
 *
 * `--member` is the member's own facts: platform, Node, DSH, broker protocol, the highest release sequence it accepted and,
 * only by explicit operator input, a rollback target. Without it the member is assumed to be the v1 default runtime with no
 * accepted release and no rollback; the receipt names that assumption.
 */
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import {
  GITHUB_OIDC_ISSUER, MANIFEST_ASSET, MANIFEST_BUNDLE_ASSET, MANIFEST_SCHEMA, PLATFORM, ManifestError,
  manifestBytesDigest, manifestSignatureBytes, parseManifestText, parseSemVer, type ReleaseManifest,
} from '../src/release/manifest.ts'
import { admitManifest, type Admission, type ExpectedIdentity, type MemberFacts, type RemoteEvidence } from '../src/release/policy.ts'

const USAGE = 'usage: verify-release.ts --manifest <dsh-runtime-release.json> --evidence <evidence.json> --identity <trust.json> [--member <member.json>] [--json]'

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'Use sha256:<64 lowercase hex>')
const Identity = z.string().min(1).max(400)

/** The pinned trust anchor. `identity` is null while the release certificate identity has not been observed. */
export const TrustAnchorSchema = z.object({
  schema: z.literal('dsh-runtime-release-trust/v1'),
  publisher: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  workflow: z.literal('.github/workflows/release.yml'),
  /** The exact certificate SAN of one release version, or null while the identity gate is open (nothing is admitted). */
  identity: Identity.nullable(),
  /** The release version that SAN belongs to: the pin names one release, not "any release this workflow signs". */
  pinned_version: z.string().max(80).refine(value => parseSemVer(value) !== null, 'Use the strict SemVer version the identity was observed for').nullable(),
  issuer: z.literal(GITHUB_OIDC_ISSUER),
}).strict().refine(anchor => (anchor.identity === null) === (anchor.pinned_version === null), 'identity and pinned_version are pinned together or not at all')

/** What the member observed with its own tools; the verifier trusts the file, not the manifest, for every field here. */
export const EvidenceFileSchema = z.object({
  schema: z.literal('dsh-runtime-release-evidence/v1'),
  manifest: z.object({
    bundle_asset: z.string(),
    /** The signed asset as published, base64: the release's `dsh-runtime-release.signed.json`, the file the bundle covers. */
    signed_asset: z.object({ name: z.string(), base64: z.string().max(2_000_000) }).strict(),
    signature: z.object({ verified: z.boolean(), identity: Identity, issuer: Identity }).strict(),
  }).strict(),
  image: z.object({
    reference: z.string(),
    signature: z.object({ verified: z.boolean(), identity: Identity, issuer: Identity }).strict(),
    attestation: z.object({ subject_digest: Sha256, predicate_type: z.string(), workflow_ref: z.string(), source_commit: z.string() }).strict(),
    sbom: z.object({ subject_digest: Sha256, format: z.string() }).strict(),
  }).strict(),
}).strict()
export type EvidenceFile = z.infer<typeof EvidenceFileSchema>

/** The member's own facts. A rollback is accepted only as explicit operator input naming a previously accepted release. */
export const MemberFileSchema = z.object({
  schema: z.literal('dsh-runtime-release-member/v1'),
  platform: z.string().min(1),
  node_version: z.string().min(1),
  dsh_version: z.string().min(1),
  broker_protocol: z.string().min(1),
  last_release_sequence: z.number().int().positive().nullable(),
  rollback: z.object({ digest: Sha256, release_sequence: z.number().int().positive(), release_version: z.string() }).strict().nullable(),
}).strict()
export type MemberFile = z.infer<typeof MemberFileSchema>

/** The assumed member when `--member` is absent: the accepted v1 defaults, with nothing accepted yet. */
export const DEFAULT_MEMBER: MemberFacts = {
  platform: PLATFORM,
  node_version: '26.15.1',
  dsh_version: '0.3.0-rc.4',
  broker_protocol: '2',
  last_release_sequence: null,
  rollback: null,
}

/** The receipt the verifier prints: one decision, the facts it read and what it did not do. */
export interface Receipt {
  schema: 'dsh-runtime-release-admission/v1'
  decision: 'admitted' | 'refused'
  manifest: { asset: string, schema: string, release_version: string, release_sequence: number, digest: string | null, bytes_digest: string | null }
  signer: { identity: string | null, expected_identity: string | null, issuer: string | null }
  member: MemberFacts & { assumed: boolean }
  refusals: { code: string, detail: string }[]
  effects: { pulled_image: false, wrote_state: false, mutated_host: false }
}

function readJson(path: string, name: string): unknown {
  // NOSONAR: every path is an operator CLI argument; no Worker or model supplies it.
  try { return JSON.parse(readFileSync(path, 'utf8')) } // NOSONAR
  catch (error) { throw new UsageError(`${name}: unreadable (${error instanceof Error ? error.message : String(error)})`) }
}

/** A bad invocation or unreadable input: exit status 2, never a decision. */
class UsageError extends Error {}

/** Runs the verifier over one release and answers its receipt; it performs no I/O beyond reading the files it is given. */
export function verifyRelease(options: { manifest: string, evidence: EvidenceFile, trust: z.infer<typeof TrustAnchorSchema>, member: MemberFile | null }): Receipt {
  const member: MemberFacts & { assumed: boolean } = options.member === null
    ? { ...DEFAULT_MEMBER, assumed: true }
    : {
        platform: options.member.platform,
        node_version: options.member.node_version,
        dsh_version: options.member.dsh_version,
        broker_protocol: options.member.broker_protocol,
        last_release_sequence: options.member.last_release_sequence,
        rollback: options.member.rollback,
        assumed: false,
      }
  let manifest: ReleaseManifest
  try { manifest = parseManifestText(options.manifest) }
  catch (error) {
    if (!(error instanceof ManifestError)) throw error
    return refused({ asset: MANIFEST_ASSET, schema: MANIFEST_SCHEMA, release_version: '', release_sequence: 0, digest: null, bytes_digest: null },
      { identity: options.evidence.manifest.signature.identity, expected_identity: options.trust.identity, issuer: options.evidence.manifest.signature.issuer },
      member, [{ code: error.code, detail: error.message }])
  }
  const identity: ExpectedIdentity = {
    identity: options.trust.identity,
    issuer: options.trust.issuer,
    workflowPath: options.trust.workflow,
    repository: options.trust.repository,
    pinned: options.trust.identity === null || options.trust.pinned_version === null
      ? null
      : { version: options.trust.pinned_version, identity: options.trust.identity },
  }
  // The signed asset is decoded here, never taken as text: the bytes the bundle covered and the bytes this verifier derives from
  // the parsed manifest must be the same bytes, or the signature proves nothing about the manifest that was admitted.
  const signedAsset = Buffer.from(options.evidence.manifest.signed_asset.base64, 'base64')
  const derived = manifestSignatureBytes(manifest)
  const evidence: RemoteEvidence = {
    signed_bytes: signedAsset.toString('utf8'),
    signed_bytes_checked: signedAsset.equals(derived),
    signed_asset: options.evidence.manifest.signed_asset,
    signature: {
      verified: options.evidence.manifest.signature.verified,
      identity: options.evidence.manifest.signature.identity,
      issuer: options.evidence.manifest.signature.issuer,
      bundle_present: options.evidence.manifest.bundle_asset === MANIFEST_BUNDLE_ASSET,
    },
    image_signature: options.evidence.image.signature,
    attestation: options.evidence.image.attestation,
    sbom: options.evidence.image.sbom,
  }
  // A signature covers bytes, so the bytes must be the ones this verifier derives from the parsed manifest: a bundle over a
  // different document proves nothing about the manifest that was parsed. The member's own image signature must also be the
  // digest signature of this manifest's image, or the image's signature says nothing about the image the manifest names.
  const imageMismatch = options.evidence.image.reference !== manifest.image.reference
  evidence.image_signature = { ...evidence.image_signature, verified: evidence.image_signature.verified && !imageMismatch }
  const admission: Admission = admitManifest(manifest, identity, member, evidence)
  const facts = { asset: MANIFEST_ASSET, schema: manifest.manifest_version, release_version: manifest.release_version, release_sequence: manifest.release_sequence, digest: manifest.image.digest, bytes_digest: manifestBytesDigest(options.manifest) }
  const signer = { identity: evidence.signature.identity, expected_identity: identity.identity, issuer: evidence.signature.issuer }
  const extra = imageMismatch
    ? [{ code: 'image_signature_invalid', detail: `the verified image signature names ${options.evidence.image.reference}, not ${manifest.image.reference}` }]
    : []
  return admission.admitted
    ? { schema: 'dsh-runtime-release-admission/v1', decision: 'admitted', manifest: facts, signer, member, refusals: [], effects: { pulled_image: false, wrote_state: false, mutated_host: false } }
    : refused(facts, signer, member, [...extra, ...admission.refusals])
}

function refused(manifest: Receipt['manifest'], signer: Receipt['signer'], member: MemberFacts & { assumed: boolean }, refusals: Receipt['refusals']): Receipt {
  return { schema: 'dsh-runtime-release-admission/v1', decision: 'refused', manifest, signer, member, refusals, effects: { pulled_image: false, wrote_state: false, mutated_host: false } }
}

/** The receipt as text: one JSON document, or a short human summary. */
export function formatReceipt(receipt: Receipt, json: boolean): string {
  if (json) return `${JSON.stringify(receipt, null, 2)}\n`
  const lines = [`${receipt.decision === 'admitted' ? 'ADMITTED' : 'REFUSED'} ${receipt.manifest.release_version || '(unreadable manifest)'} (release_sequence ${String(receipt.manifest.release_sequence)}, ${receipt.manifest.digest ?? 'no digest'})`]
  lines.push(`signer ${receipt.signer.identity ?? '(none)'} expected ${receipt.signer.expected_identity ?? '(identity not pinned)'}`)
  lines.push(`member ${receipt.member.assumed ? 'assumed v1 defaults' : 'from --member'}: ${receipt.member.platform}, Node ${receipt.member.node_version}, DSH ${receipt.member.dsh_version}, broker ${receipt.member.broker_protocol}`)
  for (const refusal of receipt.refusals) lines.push(`  refused ${refusal.code}: ${refusal.detail}`)
  lines.push('no image pulled, no state written, no host mutation')
  return `${lines.join('\n')}\n`
}

/** Runs the CLI and returns its exit status. */
export function main(argv: readonly string[]): number {
  let values: { manifest?: string, evidence?: string, identity?: string, member?: string, json?: boolean }
  try {
    ({ values } = parseArgs({ args: [...argv], allowPositionals: false, options: {
      manifest: { type: 'string' }, evidence: { type: 'string' }, identity: { type: 'string' }, member: { type: 'string' }, json: { type: 'boolean' },
    } }))
  } catch { process.stderr.write(`${USAGE}\n`); return 2 }
  if (!values.manifest || !values.evidence || !values.identity) { process.stderr.write(`${USAGE}\n`); return 2 }
  try {
    const manifest = readText(values.manifest, 'manifest')
    const evidence = EvidenceFileSchema.parse(readJson(values.evidence, 'evidence'))
    const trust = TrustAnchorSchema.parse(readJson(values.identity, 'identity'))
    const member = values.member === undefined ? null : MemberFileSchema.parse(readJson(values.member, 'member'))
    const receipt = verifyRelease({ manifest, evidence, trust, member })
    process.stdout.write(formatReceipt(receipt, values.json === true))
    return receipt.decision === 'admitted' ? 0 : 1
  } catch (error) {
    if (error instanceof UsageError || error instanceof z.ZodError) {
      process.stderr.write(`verify-release: ${error instanceof z.ZodError ? error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ') : error.message}\n`)
      return 2
    }
    throw error
  }
}

function readText(path: string, name: string): string {
  // NOSONAR: an operator CLI argument.
  try { return readFileSync(path, 'utf8') } // NOSONAR
  catch (error) { throw new UsageError(`${name}: unreadable (${error instanceof Error ? error.message : String(error)})`) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
