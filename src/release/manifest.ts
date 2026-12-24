/**
 * The runtime release manifest of Issue #152 Slice 1 (issue #166): its strict schema, parser and SemVer policy, and nothing
 * that executes a release.
 *
 * A manifest is a small self-assertion about one published runtime image: which version and release sequence it is, which
 * source commit and approved workflow run built it, which image digest it names, which platform, Node, DSH and broker
 * protocol it needs, and where its security evidence (Sigstore bundle, image signature, attestation, SBOM) lives. It is a
 * signed GitHub Release asset. A valid signature proves who signed these bytes, never that the image is safe or that the
 * commit was reviewed.
 *
 * The bytes a signer signs are RFC 8785 canonical JSON of the manifest without `publisher.identity`: the identity is the
 * verifier's pinned expectation and policy, not a claim the signed bytes may set for themselves. Every object is strict, so
 * an unknown member anywhere fails closed: a security-relevant field a reader ignores is a field an attacker may set.
 *
 * This module never pulls an image, writes a file, reads the environment or rolls a release back.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { canonicalBytes, canonicalJson } from '../packs/jcs.ts'
import { StrictJsonError, assertNoDuplicateMembers } from '../fer-poc/strict-json.ts'

/** The only manifest schema this slice understands; a newer one is refused rather than partially read. */
export const MANIFEST_SCHEMA = 'dsh-runtime-release/v1' as const
/** The one component this slice publishes: the Worker toolchain image (U15). */
export const MANIFEST_COMPONENT = 'dsh-superagent-worker' as const
/** The only runtime kind this slice understands. */
export const RUNTIME_KIND = 'worker' as const
/** The one platform this slice publishes (issue #152, accepted v1 default). */
export const PLATFORM = 'linux/amd64' as const
/** The OIDC issuer a GitHub Actions keyless signature carries. */
export const GITHUB_OIDC_ISSUER = 'https://token.actions.githubusercontent.com' as const
/** The release asset names of the manifest and its Sigstore bundle. */
export const MANIFEST_ASSET = 'dsh-runtime-release.json' as const
export const MANIFEST_BUNDLE_ASSET = 'dsh-runtime-release.sigstore.json' as const
/** The domain tag of the manifest's evidence digest; it is never part of the signed bytes. */
export const MANIFEST_DIGEST_DOMAIN = 'dsh-runtime-release-manifest:v1' as const
/** The exact file the manifest's Sigstore bundle covers: the canonical signed body, not the published document. */
export const MANIFEST_SIGNED_ASSET = 'dsh-runtime-release.signed.json' as const
/** The published evidence assets: the DSSE attestation envelopes returned by verify-attestation. */
export const PROVENANCE_ASSET = 'provenance.attestation.json' as const
export const SBOM_ASSET = 'sbom.attestation.json' as const
/** The SBOM an attestation carries: a DSSE envelope whose in-toto statement holds an SPDX predicate. */
export const SBOM_FORMAT = 'dsse-in-toto' as const

/** A refusal to read a manifest. The code is closed; the message names the offending path where there is one. */
export class ManifestError extends Error {
  readonly code: 'invalid_manifest' | 'unsupported_schema'
  constructor(code: ManifestError['code'], message: string) {
    super(message)
    this.name = 'ManifestError'
    this.code = code
  }
}

// --- SemVer ------------------------------------------------------------------------------------------------------------------

/**
 * The strict SemVer 2.0.0 grammar (semver.org §9) without build metadata: a release version is what a tag, an image label and
 * a compatibility field carry, and build metadata would give one precedence value two texts.
 */
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/
const STABLE_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
/**
 * One comparator of a range: `*`, an operator and a version (`>=0.3.0-rc.4`, `<0.4.0`), a `^`/`~` range, or a bare one- or
 * two-component version that names a major or minor line (`26`, `26.15`). A caret or tilde needs a full version; a lone `^`
 * or `~` is not a range.
 */
const COMPARATOR = /^(?:(>=|<=|>|<|=)?(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)?|(\^|~)(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?)$/

/** One parsed SemVer version; `prerelease` is empty for a stable version. */
export interface SemVer { major: number, minor: number, patch: number, prerelease: string[] }

/** Parses a strict SemVer version, or answers `null`. */
export function parseSemVer(value: string): SemVer | null {
  const match = SEMVER.exec(value)
  if (!match) return null
  const [, major, minor, patch, prerelease] = match
  return { major: Number(major), minor: Number(minor), patch: Number(patch), prerelease: prerelease === undefined ? [] : prerelease.split('.') }
}

/** The SemVer precedence order (spec §11.4): a stable version ranks after every prerelease of the same version. */
export function compareSemVer(left: SemVer, right: SemVer): number {
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return left.prerelease.length === right.prerelease.length ? 0 : left.prerelease.length === 0 ? 1 : -1
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const a = left.prerelease[index]
    const b = right.prerelease[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) return Number(a) < Number(b) ? -1 : 1
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
    return a < b ? -1 : 1
  }
  return 0
}

/** Whether a version carries SemVer prerelease precedence (`0.4.0-rc.1`). */
export function isPrerelease(version: string): boolean {
  const parsed = parseSemVer(version)
  return parsed !== null && parsed.prerelease.length > 0
}

/** Whether a text is a stable SemVer version: no prerelease part, no build metadata. */
export const isStableVersion = (value: string): boolean => STABLE_SEMVER.test(value)

/**
 * One comparator, as the bounds a version must meet: an inclusive or exclusive lower bound and upper bound, either of which may be
 * absent. `<=v` admits only up to v itself, so its upper bound is inclusive; `<v` excludes it.
 */
function comparatorBounds(comparator: string): { low: SemVer | null, lowInclusive: boolean, high: SemVer | null, highInclusive: boolean } | null {
  const match = COMPARATOR.exec(comparator)
  if (!match) return null
  const zero = (): SemVer => ({ major: 0, minor: 0, patch: 0, prerelease: [] })
  const [full] = match
  const digits = full.search(/\d/)
  const prefix = full.slice(0, digits)
  const text = full.slice(digits)
  // A one- or two-component comparator names a whole line: `<27` is below the next major, `>=26` at or above it, and `26` is the
  // major line itself. Its own component count is what says so; the version it stands for is the version with zeros filled in.
  const line = text.split('.').length < 3
  const operand: SemVer = parseSemVer(text) ?? { major: Number(text.split('.')[0]), minor: Number(text.split('.')[1] ?? 0), patch: 0, prerelease: [] }
  // The version line a comparator names: the first version after `value` when it is a whole version, or its next major when it is a
  // line such as `26`. A prerelease's line ends where its release begins, so `<0.3.0-rc.4` ends at `0.3.0-rc.4` itself.
  const lineEnd = (value: SemVer): SemVer => line
    ? { ...zero(), major: value.major + 1 }
    : { ...zero(), major: value.major, minor: value.minor, patch: value.patch + (value.prerelease.length > 0 ? 0 : 1) }
  // A caret or tilde range, with the SemVer rules: `^1.2.3` is `>=1.2.3 <2.0.0`, `^0.3.0` is `>=0.3.0 <0.4.0`,
  // `^0.0.3` is `>=0.0.3 <0.0.4`, and `~1.2.3` is `>=1.2.3 <1.3.0`.
  if (prefix === '^' || prefix === '~') {
    const high: SemVer = prefix === '^'
      ? operand.major > 0 ? { ...zero(), major: operand.major + 1 }
        : operand.minor > 0 ? { ...zero(), major: 0, minor: operand.minor + 1 }
          : { ...zero(), major: 0, minor: 0, patch: operand.patch + 1 }
      : { ...zero(), major: operand.major, minor: operand.minor + 1 }
    return { low: operand, lowInclusive: true, high, highInclusive: false }
  }
  const operator = prefix === '' ? '=' : prefix
  switch (operator) {
    case '=': return { low: operand, lowInclusive: true, high: lineEnd(operand), highInclusive: false }
    case '>=': return { low: operand, lowInclusive: true, high: null, highInclusive: false }
    // `>v` is `>=v` without v itself: for a prerelease that is the same release line, so the release is its own exclusive bound.
    case '>': return operand.prerelease.length > 0
      ? { low: operand, lowInclusive: false, high: null, highInclusive: false }
      : { low: lineEnd(operand), lowInclusive: true, high: null, highInclusive: false }
    case '<': return { low: null, lowInclusive: true, high: operand, highInclusive: false }
    default: return { low: null, lowInclusive: true, high: operand, highInclusive: true }
  }
}

/** Whether a text is `*`, one exact version, or space-separated comparators. */
export function isRange(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === '*') return true
  if (trimmed === '') return false
  return trimmed.split(/\s+/).every(token => COMPARATOR.test(token))
}

/**
 * Whether `version` satisfies `range`. The grammar is the small one this slice needs, and it is exact rather than
 * `node-semver`'s: `*`, one version, space-separated comparators (`>=0.3.0-rc.4 <0.4.0`) that are ANDed, a `^` or `~` range
 * with the SemVer caret and tilde rules, and the `26` / `26.15` line shorthands. Precedence is SemVer's, so a bound may be a
 * prerelease and `0.4.0` does not satisfy `<0.4.0-rc.1`. An unparsable version or range satisfies nothing.
 */
export function satisfies(version: string, range: string): boolean {
  const parsed = parseSemVer(version)
  const trimmed = range.trim()
  if (!parsed || !isRange(trimmed)) return false
  if (trimmed === '*') return true
  return trimmed.split(/\s+/).every(comparator => {
    const exact = parseSemVer(comparator.replace(/^=/, ''))
    // An exact version, with or without a prerelease, compares by precedence: `0.3.0` does not satisfy `=0.3.0-rc.4`.
    if (exact && !/^[<>^~]/.test(comparator)) return compareSemVer(parsed, exact) === 0
    const bounds = comparatorBounds(comparator)
    if (!bounds) return false
    if (bounds.low !== null) {
      const order = compareSemVer(parsed, bounds.low)
      if (bounds.lowInclusive ? order < 0 : order <= 0) return false
    }
    if (bounds.high !== null) {
      const order = compareSemVer(parsed, bounds.high)
      if (bounds.highInclusive ? order > 0 : order >= 0) return false
    }
    return true
  })
}

/** Compares two dot-separated numeric protocol versions component by component; `2` and `2.0` differ in text only. */
export function compareProtocol(left: string, right: string): number {
  const parts = (value: string): number[] => value.split('.').map(part => Number(part))
  const a = parts(left)
  const b = parts(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const one = a[index] ?? 0
    const other = b[index] ?? 0
    if (one !== other) return one < other ? -1 : 1
  }
  return 0
}

// --- Schema ------------------------------------------------------------------------------------------------------------------

const SemVerText = z.string().max(80).refine(value => parseSemVer(value) !== null, 'Use a strict SemVer 2.0.0 version without build metadata')
const StableSemVerText = z.string().max(80).refine(isStableVersion, 'Use a stable major.minor.patch version')
const RangeText = z.string().max(120).refine(isRange, 'Use a version range such as ">=0.3.0-rc.4 <0.4.0"')
const Timestamp = z.string().refine(value => {
  const millis = Date.parse(value)
  return Number.isFinite(millis) && new Date(millis).toISOString() === value
}, 'Use an ISO-8601 UTC timestamp with millisecond precision')
const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'Use sha256:<64 lowercase hex>')
const Commit = z.string().regex(/^[0-9a-f]{40}$/, 'Use a full 40-character lowercase Git commit id')
const OwnerName = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Use owner/name')
const RegistryPath = z.string().regex(/^ghcr\.io\/[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$/, 'Use a lowercase ghcr.io repository path')
const ProtocolVersion = z.string().regex(/^(0|[1-9]\d*)(?:\.(0|[1-9]\d*)){0,2}$/, 'Use a dot-separated numeric protocol version')
const AssetName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/, 'Use a GitHub Release asset name')

/** `ghcr.io/owner/name@sha256:<digest>`, the only image reference a manifest may name. */
const ImageReference = z.string().max(400).refine(value => {
  const at = value.lastIndexOf('@')
  return at > 0 && RegistryPath.safeParse(value.slice(0, at)).success && /^sha256:[0-9a-f]{64}$/.test(value.slice(at + 1))
}, 'Use ghcr.io/owner/name@sha256:<64 lowercase hex>')

/** The source facts: one repository, one commit, one branch ref and the workflow run that built it. */
export const SourceSchema = z.object({
  repository: OwnerName,
  commit: Commit,
  ref: z.string().regex(/^refs\/heads\/[A-Za-z0-9._/-]+$/, 'Use a branch ref (refs/heads/...)'),
  workflow: z.object({
    name: z.string().min(1).max(120),
    // Any tag ref form is schema-valid; whether it is this release's tag is the admission policy's decision, so a wrong ref is
    // refused as a ref mismatch rather than as an unreadable document.
    // A release manifest names the tag ref its certificate carries (refs/tags/vX.Y.Z); a fixture dispatch runs and signs at a
    // branch ref, so that ref is schema-valid here and the admission policy is what requires the release tag.
    ref: z.string().regex(/^refs\/(?:tags|heads)\/[0-9A-Za-z._/-]+$/, 'Use a tag or branch ref (refs/tags/... or refs/heads/...)'),
    path: z.string().regex(/^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/, 'Use a workflow file under .github/workflows/'),
  }).strict(),
  run: z.object({ id: z.number().int().positive(), attempt: z.number().int().positive() }).strict(),
}).strict()

/** The build facts: the workflow file's own revision, the base image pinned by digest, and the build input digest. */
export const BuildSchema = z.object({
  workflow_revision: Commit,
  base_image: z.string().max(400).refine(value => {
    const at = value.lastIndexOf('@')
    return at > 0 && /^[a-z0-9._:/-]+$/.test(value.slice(0, at)) && /^sha256:[0-9a-f]{64}$/.test(value.slice(at + 1))
  }, 'Pin the base image by digest: <repository>@sha256:<64 lowercase hex>'),
  lockfile_digest: Sha256,
  builder: z.string().min(1).max(120),
}).strict()

/** The image facts: the digest reference, its discovery tags and the labels that must match the manifest. */
export const ImageSchema = z.object({
  reference: ImageReference,
  digest: Sha256,
  tags: z.array(z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/, 'Use a valid OCI tag')).max(8),
  labels: z.object({
    'org.opencontainers.image.source': z.string().max(300),
    'org.opencontainers.image.revision': Commit,
    'org.opencontainers.image.version': StableSemVerText,
    'io.agent-federation.broker-protocol': ProtocolVersion,
    'io.agent-federation.dsh-min': SemVerText,
    'io.agent-federation.runtime-kind': z.literal(RUNTIME_KIND),
  }).strict(),
}).strict().refine(image => image.reference.endsWith(`@${image.digest}`), 'The image reference must end with @<image.digest>')

/**
 * The evidence a member fetches before admission. Every member is required for a release: a missing bundle is a missing
 * signature. A fixture has no image evidence to name, and states that explicitly with null rather than by omission, so an
 * omitted member can never pass as "not applicable".
 */
export const ArtifactsSchema = z.object({
  manifest_bundle: AssetName,
  image_signature: z.object({ reference: ImageReference, identity: z.string().min(1).max(400) }).strict().nullable(),
  attestation: z.object({
    predicate_type: z.literal('https://slsa.dev/provenance/v1'),
    subject_digest: Sha256,
    // The DSSE envelope the registry serves for the image's provenance, as the release publishes it.
    asset: AssetName,
    // v0.0.4 was published with the in-toto label; keep reading it under the same schema version.
    media_type: z.union([z.literal('application/vnd.dsse.envelope.v1+json'), z.literal('application/vnd.in-toto+json')]),
  }).strict().nullable(),
  sbom: z.object({
    // The SBOM travels as an attestation, not as a bare SPDX document, so a member reads the same envelope the release publishes.
    format: z.union([z.literal(SBOM_FORMAT), z.literal('in-toto-spdx')]),
    subject_digest: Sha256,
    asset: AssetName,
    media_type: z.union([z.literal('application/vnd.dsse.envelope.v1+json'), z.literal('application/vnd.in-toto+json')]),
  }).strict().nullable(),
}).strict()

/** Who published the release. `identity` is the expected certificate SAN, or null while the identity gate is open. */
export const PublisherSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'Use a lowercase publisher id'),
  identity: z.string().max(400).nullable(),
  issuer: z.literal(GITHUB_OIDC_ISSUER),
}).strict()

/** One runtime release manifest. Every object is strict, so an unknown security-relevant field fails closed. */
export const ManifestSchema = z.object({
  manifest_version: z.literal(MANIFEST_SCHEMA),
  component: z.literal(MANIFEST_COMPONENT),
  release_version: SemVerText,
  release_sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  runtime_kind: z.literal(RUNTIME_KIND),
  platform: z.literal(PLATFORM),
  node: RangeText,
  dsh: RangeText,
  broker_protocol: ProtocolVersion,
  published_at: Timestamp,
  source: SourceSchema,
  build: BuildSchema,
  image: ImageSchema,
  artifacts: ArtifactsSchema,
  publisher: PublisherSchema,
}).strict()

/** A validated manifest. */
export type ReleaseManifest = z.infer<typeof ManifestSchema>

/**
 * The body a signer signs: the manifest with `publisher.identity` removed. The identity is the verifier's pinned expectation,
 * so signing it would let a manifest name the identity it wants to be admitted under.
 */
export function signedManifestBody(manifest: ReleaseManifest): Record<string, unknown> {
  const { publisher, ...rest } = manifest
  return { ...rest, publisher: { id: publisher.id, issuer: publisher.issuer } }
}

/** The exact bytes covered by the manifest's Sigstore signature: RFC 8785 canonical JSON of the signed body. */
export const manifestSignatureBytes = (manifest: ReleaseManifest): Buffer => canonicalBytes(signedManifestBody(manifest))

/** The domain-separated digest of a manifest's signed bytes: evidence a member records, never a substitute for the signature. */
export const manifestDigest = (manifest: ReleaseManifest): string => digestOf(manifestSignatureBytes(manifest))

/** The same digest over the bytes a member received, before or without parsing them. */
export const manifestBytesDigest = (bytes: string | Uint8Array): string => digestOf(typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes))

function digestOf(bytes: Buffer): string {
  return `sha256:${createHash('sha256').update(MANIFEST_DIGEST_DOMAIN, 'utf8').update(Buffer.from([0x00])).update(bytes).digest('hex')}`
}

/** A short, stable path to the first offending member, for a refusal a person can act on. */
function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0]
  if (!issue) return 'invalid'
  const path = issue.path.map(part => typeof part === 'number' ? `[${String(part)}]` : `.${String(part)}`).join('').replace(/^\./, '')
  return `${path === '' ? '<root>' : path}: ${issue.message}`
}

/** The schema version a value declares, if any, so an unsupported schema gets its own closed refusal. */
function declaredSchema(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const declared = (value as Record<string, unknown>).manifest_version
  return typeof declared === 'string' ? declared : null
}

/**
 * Parses and validates one manifest value. It refuses rather than repairs: an unknown member, an unsupported schema version,
 * or any value outside the schema is a `ManifestError`. Parsing is not admission: the caller still applies the policy of
 * `src/release/policy.ts` and the signature checks of `scripts/verify-release.ts`.
 */
export function parseManifest(value: unknown): ReleaseManifest {
  const result = ManifestSchema.safeParse(value)
  if (result.success) return result.data
  const schema = declaredSchema(value)
  if (schema !== null && schema !== MANIFEST_SCHEMA) {
    throw new ManifestError('unsupported_schema', `manifest_version: unsupported schema ${JSON.stringify(schema)}; this verifier reads ${MANIFEST_SCHEMA}`)
  }
  throw new ManifestError('invalid_manifest', firstIssue(result.error))
}

/**
 * Parses a manifest document as text. Duplicate member names are refused before parsing, so no member is last-wins between the
 * bytes a signature covered and the value a reader acted on.
 */
export function parseManifestText(text: string): ReleaseManifest {
  try { assertNoDuplicateMembers(text) }
  catch (error) {
    if (error instanceof StrictJsonError) throw new ManifestError('invalid_manifest', error.message)
    throw error
  }
  let value: unknown
  try { value = JSON.parse(text) }
  catch (error) { throw new ManifestError('invalid_manifest', `not JSON: ${(error as Error).message}`) }
  return parseManifest(value)
}

/** The canonical text of a validated manifest; the release workflow writes it as `dsh-runtime-release.json`. */
export const canonicalManifestText = (manifest: ReleaseManifest): string => `${JSON.stringify(JSON.parse(canonicalJson(manifest)), null, 2)}\n`
