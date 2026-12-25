/**
 * Builds one PAP v0.1 package from one decision window (`#216`): the adapter between this host's local records and the format
 * the pinned `pap` verifier reads (`docs/020`).
 *
 * The evidence travels in the classes the RFC defines, not in invented ones: the export lines are the package's **input** (an
 * LF-normalized JSON Lines snapshot), the host's own canonical **artifact** is the packed evidence a reader refers to, the
 * Policy and runtime/release identity are the package's **build** and **extension** claims, and the checkpoint is an embedded
 * **source** document. The package asks for `digest-integrity` only: `source-quote` and `relation-consistency` would need claim
 * files this host has nothing honest to put in, and a check asked for without its claim is `NOT_EVALUATED`, never a pass.
 *
 * Every file is written in canonical form, so the same window and the same producer facts produce the same bytes and the same
 * `packageIdentity`; `createdAt` is the one value a caller chooses, and it is inside the identity by design (RFC 5.3).
 */
import { createHash } from 'node:crypto'
import { canonicalJson, digest, frameRecord, isPapDigest, normalizeInput, DOMAINS, MANIFEST_MEDIA_TYPE, MANIFEST_FILE, PAP_VERSION } from './format.ts'
import { EXTENSION_NAME, EXTENSION_VERSION, PROFILE_ID, PROFILE_VERSION, PRODUCER_NAME, PRODUCER_VERSION,
  type BuiltPackage, type PackageFile, type PackageInput } from './types.ts'

/** The artifact id of the packed evidence; it is stable, and the path is its file name (RFC 4.4.2). */
export const EVIDENCE_ARTIFACT_ID = 'artifact:decision-window' as const
/** The artifact's file name under `artifacts/`: ASCII, and its extension is the media type's. */
export const EVIDENCE_ARTIFACT_PATH = 'artifacts/decision-window.evidence.json' as const
/** The input id of the exported decision records, and their path (RFC 4.5.1). */
export const DECISIONS_INPUT_ID = 'input:decision-window' as const
export const DECISIONS_INPUT_PATH = 'inputs/decision-window.jsonl' as const
/** The source id of the embedded audit checkpoint (RFC 4.5.2). */
export const CHECKPOINT_SOURCE_ID = 'SRC-management-audit-checkpoint' as const
export const CHECKPOINT_SOURCE_PATH = 'sources/management-audit-checkpoint.jsonl' as const

/** A refusal raised while packing; the caller turns it into a `Refusal` with this code. */
export class PackRefusal extends Error {
  readonly code: 'window_empty' | 'window_malformed' | 'window_policy_mixed' | 'window_not_ordered' | 'window_digest_mismatch'
    | 'package_id_invalid' | 'packaged_at_invalid' | 'policy_digest_missing' | 'checkpoint_missing' | 'release_identity_missing'
    | 'release_identity_malformed'
  constructor(code: PackRefusal['code'], message: string) {
    super(message)
    this.name = 'PackRefusal'
    this.code = code
  }
}

const PACKAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/

/**
 * The host's digest of a decision window: `H("io.dsh-superagent.decision-window:v1", JCS({since, until, records}))`. The records
 * enter as their exact source lines, so a changed, dropped, added or reordered line changes the digest.
 */
export function decisionWindowDigest(window: { since?: string; until?: string; records: readonly string[] }): string {
  return `sha256:${createHash('sha256').update('io.dsh-superagent.decision-window:v1', 'utf8').update(Buffer.from([0x00]))
    .update(canonicalJson({ since: window.since ?? null, until: window.until ?? null, records: [...window.records] }), 'utf8').digest('hex')}`
}


/**
 * The packed evidence artifact: one canonical JSON document holding the window, the Policy claim, the checkpoint and the
 * producer identity. It is what a reader opens; the export lines stay beside it as the input they came from.
 */
export function evidenceDocument(input: PackageInput): Record<string, unknown> {
  return {
    kind: 'dsh-superagent.decision-window',
    version: 1,
    producer: { name: PRODUCER_NAME, version: PRODUCER_VERSION },
    package: { id: input.packageId, createdAt: input.createdAt },
    decisionWindow: {
      digest: input.windowDigest,
      since: input.window.since ?? null,
      until: input.window.until ?? null,
      records: input.window.records.length,
    },
    policy: input.policy,
    auditCheckpoint: {
      digest: digest(DOMAINS.claims, input.checkpoint.raw),
      revision: input.checkpoint.revision ?? null,
      seq: input.checkpoint.seq ?? null,
      headHash: input.checkpoint.headHash ?? null,
      at: input.checkpoint.at ?? null,
    },
    runtime: input.identity.runtime,
    release: input.identity.release ?? null,
  }
}

/**
 * Packs one window into a PAP v0.1 package. Everything this function refuses, it refuses with a code: a window with no record,
 * a record that is not JSON Lines of the export's contract, records that mix Policy versions or fall out of order, a window
 * digest that does not match what the caller read, a missing Policy digest, checkpoint or release identity.
 */
export function buildPackage(input: PackageInput): BuiltPackage {
  if (!PACKAGE_ID.test(input.packageId)) throw new PackRefusal('package_id_invalid', `package id ${JSON.stringify(input.packageId)} is not a stable label`)
  if (!INSTANT.test(input.createdAt) || !Number.isFinite(Date.parse(input.createdAt))) throw new PackRefusal('packaged_at_invalid', 'package.createdAt is not an ISO-8601 UTC instant')
  if (!isPapDigest(input.windowDigest)) throw new PackRefusal('window_digest_mismatch', 'the window digest is not a PAP digest')
  const computed = decisionWindowDigest(input.window)
  if (computed !== input.windowDigest) throw new PackRefusal('window_digest_mismatch', 'the window digest does not match the records the package would hold')
  if (input.window.records.length === 0) throw new PackRefusal('window_empty', 'a window with no decision record has no evidence to pack')
  if (!isPapDigest(input.policy.digest)) throw new PackRefusal('policy_digest_missing', 'the policy digest is missing or not a PAP digest')
  if (input.policy.version.trim() === '') throw new PackRefusal('policy_digest_missing', 'the policy version is empty')
  if (input.checkpoint.raw.trim() === '') throw new PackRefusal('checkpoint_missing', 'the management-audit checkpoint is missing')
  if (input.identity.release === undefined) throw new PackRefusal('release_identity_missing', 'the runtime release identity is missing')
  if (!isPapDigest(input.identity.release.manifestDigest)) throw new PackRefusal('release_identity_malformed', 'the release manifest digest is not a PAP digest')
  checkWindowBounds(input.window)
  const versions = new Set(input.window.records.map(policyVersionOf))
  if (versions.size > 1) throw new PackRefusal('window_policy_mixed', `the window mixes policies ${[...versions].sort((a, b) => a.localeCompare(b)).join(', ')}`)
  const order = recordOrder(input.window.records)
  if (order !== undefined) throw new PackRefusal('window_not_ordered', order)

  const records = [...input.window.records]
  const recordBytes = Buffer.from(`${records.join('\n')}\n`, 'utf8')
  const inputBytes = normalizeInput(recordBytes)
  const evidenceBytes = Buffer.from(canonicalJson(evidenceDocument(input)), 'utf8')
  const checkpointBytes = Buffer.from(canonicalJson(checkpointDocument(input)), 'utf8')
  const inputs = [{ id: DECISIONS_INPUT_ID, path: DECISIONS_INPUT_PATH, mediaType: 'application/x-ndjson', bytes: inputBytes }]
  const manifest: Record<string, unknown> = {
    papVersion: PAP_VERSION,
    package: {
      id: input.packageId,
      ...(input.title === undefined ? {} : { title: input.title }),
      createdAt: input.createdAt,
      producer: { name: PRODUCER_NAME, version: PRODUCER_VERSION },
    },
    artifacts: [{
      id: EVIDENCE_ARTIFACT_ID,
      path: EVIDENCE_ARTIFACT_PATH,
      mediaType: 'application/json',
      bytes: evidenceBytes.length,
      digest: digest(DOMAINS.artifact, evidenceBytes),
    }],
    inputs: inputs.map(file => ({
      id: file.id,
      path: file.path,
      mediaType: file.mediaType,
      digest: digest(DOMAINS.inputFile, frameRecord('input', [file.path, file.bytes.toString('utf8')])),
      normalization: 'lf',
    })),
    sources: [{
      id: CHECKPOINT_SOURCE_ID,
      path: CHECKPOINT_SOURCE_PATH,
      mediaType: 'application/json',
      digest: digest(DOMAINS.source, checkpointBytes),
      ...(input.checkpoint.at === undefined ? {} : { acquiredAt: input.checkpoint.at }),
      acquisition: { method: 'management-audit-checkpoint', ...(input.checkpoint.revision === undefined ? {} : { revision: String(input.checkpoint.revision) }) },
    }],
    build: {
      engineVersion: PRODUCER_VERSION,
      manifestVersion: String(PAP_VERSION),
      normalizedInputDigest: digest(DOMAINS.inputSet, frameRecord('input', [DECISIONS_INPUT_PATH, inputBytes.toString('utf8')])),
    },
    profile: { id: PROFILE_ID, version: PROFILE_VERSION },
    checkSpecs: [{ id: 'pap.check.digest-integrity/1', version: '1', required: true }],
    extensions: {
      [EXTENSION_NAME]: {
        version: EXTENSION_VERSION,
        critical: false,
        data: {
          policy: { version: input.policy.version, digest: input.policy.digest, basis: input.policy.basis },
          decisionWindow: { digest: input.windowDigest, records: input.window.records.length },
          release: input.identity.release,
          runtime: input.identity.runtime,
        },
      },
    },
  }
  const manifestBytes = Buffer.from(canonicalJson(manifest), 'utf8')
  const files: PackageFile[] = [
    { path: EVIDENCE_ARTIFACT_PATH, mediaType: 'application/json', bytes: evidenceBytes, digest: digest(DOMAINS.artifact, evidenceBytes) },
    { path: DECISIONS_INPUT_PATH, mediaType: 'application/x-ndjson', bytes: inputBytes, digest: digest(DOMAINS.inputFile, frameRecord('input', [DECISIONS_INPUT_PATH, inputBytes.toString('utf8')])) },
    { path: CHECKPOINT_SOURCE_PATH, mediaType: 'application/json', bytes: checkpointBytes, digest: digest(DOMAINS.source, checkpointBytes) },
  ]
  for (const file of files) {
    const declared = file.path.startsWith('artifacts/')
      ? (manifest.artifacts as { digest: string; bytes: number }[])[0]!
      : file.path.startsWith('inputs/') ? (manifest.inputs as { digest: string }[])[0]! : (manifest.sources as { digest: string }[])[0]!
    if (declared.digest !== file.digest) throw new Error(`internal: ${file.path} digest disagrees with its declaration`)
    if ('bytes' in declared && declared.bytes !== file.bytes.length) throw new Error(`internal: ${file.path} byte count disagrees with its declaration`)
  }
  return { packageIdentity: digest(DOMAINS.package, manifestBytes), manifest, manifestBytes, files, windowDigest: input.windowDigest }
}

/** The checkpoint as the embedded source holds it: the host's own line, carried verbatim inside a canonical envelope. */
function checkpointDocument(input: PackageInput): Record<string, unknown> {
  let checkpoint: unknown = null
  try { checkpoint = JSON.parse(input.checkpoint.raw) } catch { checkpoint = null }
  return { kind: 'management-audit-checkpoint', checkpoint, line: input.checkpoint.raw }
}

/** The Policy version a record carries, or `''` for a record that carries none (a disposition without a linked Decision). */
function policyVersionOf(line: string): string {
  let record: unknown
  try { record = JSON.parse(line) } catch { throw new PackRefusal('window_malformed', 'a window record is not JSON') }
  if (typeof record !== 'object' || record === null || Array.isArray(record)) throw new PackRefusal('window_malformed', 'a window record is not a JSON object')
  const { type, at, policyVersion } = record as Record<string, unknown>
  if (type !== 'decision' && type !== 'disposition') throw new PackRefusal('window_malformed', 'a window record names no export record type')
  if (typeof at !== 'string' || !INSTANT.test(at)) throw new PackRefusal('window_malformed', 'a window record carries no canonical timestamp')
  return typeof policyVersion === 'string' ? policyVersion : ''
}

/**
 * A window's since/until must be canonical instants and every record it carries must fall inside them. A record read outside
 * the requested window would let the package's own digest and the verifier's view describe a different evidence set.
 */
function checkWindowBounds(window: PackageInput['window']): void {
  const bound = (value: string | undefined, name: string): number | undefined => {
    if (value === undefined) return undefined
    if (!INSTANT.test(value) || !Number.isFinite(Date.parse(value))) throw new PackRefusal('window_malformed', `the window ${name} is not a canonical ISO-8601 instant`)
    return Date.parse(value)
  }
  const since = bound(window.since, 'since')
  const until = bound(window.until, 'until')
  if (since !== undefined && until !== undefined && since > until) throw new PackRefusal('window_malformed', 'the window since bound is after its until bound')
  for (const line of window.records) {
    let record: unknown
    try { record = JSON.parse(line) } catch { throw new PackRefusal('window_malformed', 'a window record is not JSON') }
    const at = typeof record === 'object' && record !== null && !Array.isArray(record) ? (record as Record<string, unknown>).at : undefined
    if (typeof at !== 'string' || !INSTANT.test(at) || !Number.isFinite(Date.parse(at))) throw new PackRefusal('window_malformed', 'a window record carries no canonical timestamp')
    const instant = Date.parse(at)
    if (since !== undefined && instant < since) throw new PackRefusal('window_malformed', `a window record at ${at} is before the requested since bound`)
    if (until !== undefined && instant > until) throw new PackRefusal('window_malformed', `a window record at ${at} is after the requested until bound`)
  }
}

/** Where the window leaves the export's order, or `undefined` when it keeps it (RFC 013 transport and ordering). */
function recordOrder(lines: readonly string[]): string | undefined {
  let previousAt = ''
  let previousType = ''
  let previousId = ''
  for (const line of lines) {
    const record = JSON.parse(line) as Record<string, unknown>
    const at = record.at as string
    const type = record.type as string
    const id = String(type === 'decision' ? record.id : record.triggerId)
    if (at < previousAt || (at === previousAt && rank(type) < rank(previousType))
      || (at === previousAt && type === previousType && id <= previousId))
      return 'the window records are not in the export\'s order'
    previousAt = at
    previousType = type
    previousId = id
  }
  return undefined
}
const rank = (type: string): number => (type === 'decision' ? 0 : 1)

/** The file name a package's manifest holds; it is the only fixed name of a v0.1 package (RFC 4.2). */
export const MANIFEST_PATH = MANIFEST_FILE
export { MANIFEST_MEDIA_TYPE }
