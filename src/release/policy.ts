/**
 * The local admission policy of Issue #152 Slice 1 (issue #166): what a member's pinned trust anchor admits, and why it
 * refuses everything else before an image is pulled.
 *
 * The input is one parsed manifest and the evidence the verifier already fetched and checked (`RemoteEvidence`): the bytes
 * that were signed, the certificate a Sigstore bundle carries, and the digests read from the image attestation and the SBOM.
 * This module decides; it fetches nothing, runs no process and writes no state. `scripts/verify-release.ts` builds the
 * evidence, and only a manifest it admits reaches a member's update path.
 *
 * The refusals are closed codes. Every one is fail-closed: an unreadable or missing value refuses the manifest rather than
 * skipping the check, because a skipped check is an admitted release.
 */
import { MANIFEST_SIGNED_ASSET, parseSemVer, satisfies, compareProtocol, isPrerelease, type ReleaseManifest } from './manifest.ts'

/** The expected signer identity: one workflow file at one ref, whose issuer is GitHub Actions. */
export interface ExpectedIdentity {
  /** The exact certificate SAN, or null while the release identity gate is open (nothing is admitted then). */
  identity: string | null
  issuer: string
  /** The only workflow file that may sign: `org/repo/.github/workflows/release.yml`. */
  workflowPath: string
  /** The repository the release must come from, `owner/name`. */
  repository: string
  /**
   * The exact SAN a release version's certificate must carry, as the trust anchor pinned it. A pin names one version; a release
   * of another version is not the release that pin admits, whatever identity signed it.
   */
  pinned: { version: string, identity: string } | null
}

/** The member's compatibility facts: the runtime it is on and the one tag form it accepts. */
export interface MemberFacts {
  platform: string
  node_version: string
  dsh_version: string
  broker_protocol: string
  /** The highest release sequence this member accepted before, from its operator record; null on a fresh member. */
  last_release_sequence: number | null
  /** An operator's explicit rollback: the digest to return to. It may only name a digest accepted before. */
  rollback: { digest: string, release_sequence: number, release_version: string } | null
}

/** What the verifier observed about the signed manifest and its evidence. Digests are `sha256:<hex>` texts. */
export interface RemoteEvidence {
  /** The bytes the Sigstore bundle's signature covered; they must be exactly `manifestSignatureBytes(manifest)`. */
  signed_bytes: string
  /** Whether the caller compared `signed_bytes` with the bytes it derived from the parsed manifest. */
  signed_bytes_checked: boolean
  /** The signed asset the member holds, by name and content; the bundle must cover exactly these bytes. */
  signed_asset: { name: string, base64: string }
  signature: { verified: boolean, identity: string, issuer: string, bundle_present: boolean }
  image_signature: { verified: boolean, identity: string, issuer: string }
  attestation: { subject_digest: string, predicate_type: string, workflow_ref: string, source_commit: string }
  sbom: { subject_digest: string, format: string }
}

/** One refusal. `code` is closed; `detail` names the field, digest or version that failed. */
export interface Refusal { code: RefusalCode, detail: string }

/** The closed refusal vocabulary of Slice 1. */
export type RefusalCode =
  | 'identity_unpinned'
  | 'identity_mismatch_pin'
  | 'identity_refused'
  | 'identity_mismatch'
  | 'issuer_mismatch'
  | 'workflow_mismatch'
  | 'ref_mismatch'
  | 'repository_mismatch'
  | 'signature_invalid'
  | 'signature_mismatch'
  | 'evidence_missing'
  | 'bundle_missing'
  | 'image_signature_invalid'
  | 'attestation_mismatch'
  | 'attestation_workflow_mismatch'
  | 'attestation_source_mismatch'
  | 'sbom_mismatch'
  | 'digest_mismatch'
  | 'label_mismatch'
  | 'prerelease_refused'
  | 'platform_incompatible'
  | 'node_incompatible'
  | 'dsh_incompatible'
  | 'broker_incompatible'
  | 'sequence_duplicate'
  | 'sequence_lower'
  | 'rollback_target_mismatch'

/** The outcome: one admitted manifest, or the complete list of refusals in the order the checks ran. */
export type Admission =
  | { admitted: true, release_version: string, release_sequence: number, digest: string }
  | { admitted: false, refusals: Refusal[] }

/** The certificate SAN of the tag that would publish `version` from `workflowPath`. */
export const tagIdentity = (repository: string, workflowPath: string, version: string): string =>
  `https://github.com/${repository}/${workflowPath}@refs/tags/v${version}`

/**
 * Whether `identity` is exactly the release identity of `version`: the workflow file, the tag ref and nothing else. A regexp
 * match would admit a neighbouring workflow name or a ref suffix, so the comparison is exact.
 */
export const identityMatches = (identity: string, repository: string, workflowPath: string, version: string): boolean =>
  identity === tagIdentity(repository, workflowPath, version)

/** The protocol compatibility rule: the member speaks exactly the release's protocol; a higher or lower one is refused. */
export const protocolCompatible = (member: string, release: string): boolean => compareProtocol(member, release) === 0

/**
 * Admits or refuses one manifest under the member's pinned identity and facts. Checks run in a fixed order and all of them
 * run, so a report lists every reason a release is refused, not only the first. Nothing here writes state: a duplicate or
 * lower `release_sequence`, and a rollback, are decided from what the caller passed, and the caller records what it admits.
 */
export function admitManifest(manifest: ReleaseManifest, identity: ExpectedIdentity, member: MemberFacts, evidence: RemoteEvidence): Admission {
  const refusals: Refusal[] = []
  const refuse = (code: RefusalCode, detail: string): void => { refusals.push({ code, detail }) }

  if (identity.identity === null) refuse('identity_unpinned', 'the release certificate identity is not pinned yet; no release is admitted')
  else if (manifest.release_version !== identity.pinned?.version) refuse('identity_refused', `the pinned identity is the certificate of ${String(identity.pinned?.version)}, not of ${manifest.release_version}`)
  else if (!identityMatches(evidence.signature.identity, identity.repository, identity.workflowPath, manifest.release_version))
    refuse('identity_mismatch', `signed by ${JSON.stringify(evidence.signature.identity)}, expected ${JSON.stringify(tagIdentity(identity.repository, identity.workflowPath, manifest.release_version))}`)
  if (evidence.signature.issuer !== identity.issuer || manifest.publisher.issuer !== identity.issuer) refuse('issuer_mismatch', `issuer ${JSON.stringify(evidence.signature.issuer)} is not ${JSON.stringify(identity.issuer)}`)
  if (manifest.source.workflow.path !== identity.workflowPath) refuse('workflow_mismatch', `workflow ${JSON.stringify(manifest.source.workflow.path)} is not ${JSON.stringify(identity.workflowPath)}`)
  if (manifest.source.workflow.ref !== `refs/tags/v${manifest.release_version}`) refuse('ref_mismatch', `workflow ref ${JSON.stringify(manifest.source.workflow.ref)} is not refs/tags/v${manifest.release_version}`)
  if (manifest.source.repository !== identity.repository) refuse('repository_mismatch', `source repository ${JSON.stringify(manifest.source.repository)} is not ${JSON.stringify(identity.repository)}`)

  if (!evidence.signature.bundle_present) refuse('bundle_missing', 'the Sigstore bundle asset is absent')
  if (!evidence.signed_bytes_checked) refuse('signature_mismatch', 'the bundle covers different bytes than the parsed manifest')
  // A release names its image evidence; a manifest with null evidence (a fixture) is not a release and is refused as such.
  const artifacts = manifest.artifacts
  if (artifacts.image_signature === null || artifacts.attestation === null || artifacts.sbom === null)
    refuse('evidence_missing', 'the manifest names no image signature, attestation or SBOM, so there is nothing to admit')
  // The signed asset is part of the evidence, not an optional extra: a member that does not hold the bytes the bundle covers has
  // nothing whose signature it can check against this manifest.
  if (evidence.signed_asset.name !== MANIFEST_SIGNED_ASSET) refuse('bundle_missing', `the signed asset ${JSON.stringify(evidence.signed_asset.name)} is not ${MANIFEST_SIGNED_ASSET}`)
  if (!evidence.signature.verified) refuse('signature_invalid', 'the manifest signature does not verify')

  if (evidence.image_signature.identity !== evidence.signature.identity) refuse('image_signature_invalid', `the image was signed by ${JSON.stringify(evidence.image_signature.identity)}, not ${JSON.stringify(evidence.signature.identity)}`)
  if (!evidence.image_signature.verified) refuse('image_signature_invalid', 'the image signature does not verify')
  if (evidence.image_signature.issuer !== identity.issuer) refuse('image_signature_invalid', `the image signature issuer ${JSON.stringify(evidence.image_signature.issuer)} is not ${JSON.stringify(identity.issuer)}`)

  // The image evidence is checked only when the manifest names it; a manifest that names none was already refused above.
  if (artifacts.attestation !== null) {
    if (artifacts.attestation.subject_digest !== evidence.attestation.subject_digest || evidence.attestation.subject_digest !== manifest.image.digest)
      refuse('attestation_mismatch', `attestation subject ${evidence.attestation.subject_digest} does not name image ${manifest.image.digest}`)
    if (artifacts.attestation.predicate_type !== evidence.attestation.predicate_type) refuse('attestation_mismatch', `predicate ${JSON.stringify(evidence.attestation.predicate_type)} is not ${JSON.stringify(artifacts.attestation.predicate_type)}`)
    if (evidence.attestation.workflow_ref !== `${identity.repository}/${identity.workflowPath}@${manifest.source.workflow.ref}`)
      refuse('attestation_workflow_mismatch', `attested workflow ${JSON.stringify(evidence.attestation.workflow_ref)} is not ${identity.repository}/${identity.workflowPath}@${manifest.source.workflow.ref}`)
    if (evidence.attestation.source_commit !== manifest.source.commit) refuse('attestation_source_mismatch', `attested commit ${evidence.attestation.source_commit} is not ${manifest.source.commit}`)
  }
  if (artifacts.sbom !== null) {
    if (artifacts.sbom.subject_digest !== evidence.sbom.subject_digest || evidence.sbom.subject_digest !== manifest.image.digest)
      refuse('sbom_mismatch', `SBOM subject ${evidence.sbom.subject_digest} does not name image ${manifest.image.digest}`)
    if (evidence.sbom.format !== artifacts.sbom.format) refuse('sbom_mismatch', `SBOM format ${JSON.stringify(evidence.sbom.format)} is not ${JSON.stringify(artifacts.sbom.format)}`)
  }

  if (!manifest.image.reference.endsWith(`@${manifest.image.digest}`)) refuse('digest_mismatch', `image reference does not end with @${manifest.image.digest}`)
  if (artifacts.image_signature !== null && !artifacts.image_signature.reference.endsWith(`@${manifest.image.digest}`)) refuse('digest_mismatch', 'the signed image reference is another digest')
  const version = manifest.release_version
  const labels = manifest.image.labels
  if (labels['org.opencontainers.image.revision'] !== manifest.source.commit) refuse('label_mismatch', 'the image revision label is another commit')
  // The image label carries the stable part of the release; a prerelease tag keeps the same major.minor.patch.
  if (labels['org.opencontainers.image.version'] !== version.split('-')[0]) refuse('label_mismatch', 'the image version label is another version')
  if (labels['io.agent-federation.broker-protocol'] !== manifest.broker_protocol) refuse('label_mismatch', 'the image broker-protocol label is another protocol')
  if (!satisfies(labels['io.agent-federation.dsh-min'], manifest.dsh)) refuse('label_mismatch', 'the image DSH-minimum label is outside the manifest range')
  // The OCI source label is a URL; the contract is that it names this repository and no other path segment pretends to.
  const sourceLabel = new URL(labels['org.opencontainers.image.source'] ?? 'https://invalid.invalid/')
  if (sourceLabel.host !== 'github.com' || sourceLabel.pathname.replace(/^\//, '').replace(/\.git$/, '') !== manifest.source.repository)
    refuse('label_mismatch', 'the image source label names another repository')
  if (manifest.image.tags.includes('latest')) refuse('label_mismatch', 'a discovery tag may not be "latest"')

  const memberNode = parseSemVer(member.node_version)
  const memberDsh = parseSemVer(member.dsh_version)
  if (!memberNode || !satisfies(member.node_version, manifest.node)) refuse('node_incompatible', `Node ${member.node_version} is outside ${JSON.stringify(manifest.node)}`)
  if (!memberDsh || !satisfies(member.dsh_version, manifest.dsh)) refuse('dsh_incompatible', `DSH ${member.dsh_version} is outside ${JSON.stringify(manifest.dsh)}`)
  if (manifest.platform !== member.platform) refuse('platform_incompatible', `platform ${JSON.stringify(manifest.platform)} is not ${JSON.stringify(member.platform)}`)
  if (!protocolCompatible(member.broker_protocol, manifest.broker_protocol)) refuse('broker_incompatible', `broker protocol ${JSON.stringify(manifest.broker_protocol)} is not ${JSON.stringify(member.broker_protocol)}`)

  if (isPrerelease(version)) refuse('prerelease_refused', `release ${version} is a prerelease`)

  const last = member.last_release_sequence
  if (last !== null && manifest.release_sequence === last) refuse('sequence_duplicate', `release_sequence ${manifest.release_sequence} was already accepted`)
  if (last !== null && manifest.release_sequence < last) {
    const rollback = member.rollback
    if (rollback === null) refuse('sequence_lower', `release_sequence ${manifest.release_sequence} is lower than the accepted ${last}, and no operator rollback was given`)
    else if (rollback.digest !== manifest.image.digest) refuse('rollback_target_mismatch', `operator rollback names ${rollback.digest}, not ${manifest.image.digest}`)
    else if (rollback.release_sequence !== manifest.release_sequence || rollback.release_version !== manifest.release_version)
      refuse('rollback_target_mismatch', `operator rollback names version ${rollback.release_version} sequence ${rollback.release_sequence}, not ${manifest.release_version} sequence ${manifest.release_sequence}`)
  }

  return refusals.length === 0
    ? { admitted: true, release_version: manifest.release_version, release_sequence: manifest.release_sequence, digest: manifest.image.digest }
    : { admitted: false, refusals }
}
