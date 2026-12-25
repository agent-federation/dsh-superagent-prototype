/**
 * The receiver's verification policy for a runtime-evolution announcement (design record 024, issue #271, third slice after #269's
 * schema): which signed facts a receiver agrees with, and the closed refusal codes that say why an announcement is not a candidate
 * for adoption here.
 *
 * The inputs are already-read documents and the receiver's own facts, never a fetch: the caller finds the announcement (§4
 * discovery), reads the release assets and runs its own Sigstore tools, then records what it observed as `AnnouncementEvidence`.
 * Nothing here contacts Rekor, Fulcio or a registry, and nothing here writes a record or changes a runtime: the outcome is a decision
 * and the facts behind it, and the receipt store (`announcement-receipt.ts`) is what keeps them.
 *
 * The checks run in the order §5.5 of the design states, and each one answers with a named code:
 *
 * 1. the signer anchor (§5.5.2): the release certificate of exactly this repository, workflow file and tag for a release-workflow
 *    signer; the participant key an operator pins, usable at the observed instant and signing the announcement's own id bytes, for a
 *    participant-key signer;
 * 2. the release assets (§5.5.3-4): the signed manifest's bytes are the announcement's `manifest_digest`, the image reference is
 *    exactly `image_repository@image_digest`, and the announcement's `requires` and `source_commit` are projections of that manifest;
 * 3. compatibility (§3.2, §5.5.4): the **manifest's own** `dsh`, `node`, `broker_protocol` and `platform` against the receiver, so the
 *    announcement can make the check convenient but never relax it;
 * 4. sequence and scope (§5.3), replay and equivocation (§5.2, §5.4) against the retained verified record and the adopted-release
 *    record the caller passes in.
 *
 * Two facts the design keeps apart are reported and never merged: an expiry is context (§5.2) and an announcement whose
 * `expires_at` has passed is refused as an adoption ground with `announcement_expired`, not as a forgery, while a lower sequence in
 * another scope is a recorded conflict (§5.3) and not a malicious claim. The structural refusals are `AnnouncementError` codes from
 * `announcement.ts`; they are caught and renamed here so a receiver records one closed vocabulary.
 */
import { createHash, createPublicKey, verify as verifySignatureOf } from 'node:crypto'
import { isAccepted, type Pin } from '../federation/trust.ts'
import { AnnouncementError, announcementSignedBytes, readAnnouncementText, type RuntimeAnnouncement } from './announcement.ts'
import { compareProtocol, ManifestError, manifestBytesDigest, manifestSignatureBytes, parseManifestText, satisfies, type ReleaseManifest } from './manifest.ts'

// --- Inputs -------------------------------------------------------------------------------------------------------------------

/** The bytes and the Sigstore evidence a receiver observed for one announcement, as its own tools answered. */
export interface AnnouncementEvidence {
  /** The evidence file's schema, as written; the policy reads it but decides nothing by it. */
  schema?: 'dsh-runtime-announcement-evidence/v1'
  /** The release manifest asset `dsh-runtime-release.json`, exactly as published: the readable document, checked against the signed bytes. */
  manifest: { asset: string, text: string }
  /** The signed asset `dsh-runtime-release.signed.json`: what the manifest's Sigstore bundle covers. */
  signed_manifest: { asset: string, base64: string }
  /** The bundle asset the member verified, its name, and whether the bundle verified over the signed manifest's bytes. */
  manifest_bundle: { asset: string, verified: boolean }
  /** The image signature of `image_repository@image_digest`, as a release-workflow signer needs it: whether it verified, and for which identity. */
  image_signature?: { verified: boolean, identity: string, issuer: string | null }
  /** The detached Ed25519 signature over the announcement's signed bytes, base64url, for a participant-key signer. */
  participant_signature?: string
  /** The name the caller observed the announcement's own bundle under, and whether it verified over the announcement's signed bytes. */
  announcement_bundle: { asset: string, verified: boolean }
  /** The tools that verified the bundles, recorded with the receipt so a later failure is visible rather than silent (§5.6). */
  tools: string[]
}

/**
 * One verified announcement the receiver retains (§5.1): enough to detect replay and equivocation without the document itself. A
 * record proves what this receiver verified once; it does not prove the publisher is currently online.
 */
export interface VerifiedAnnouncementRecord {
  announcement_id: string
  publisher: string
  component: string
  version: string
  manifest_digest: string
  image_digest: string
  release_sequence: number
  sequence_scope: string
  /** `verified` or `context`: an expired record is retained and named, never adopted. */
  outcome: 'verified' | 'context'
  verified_at: string
}

/** The receiver's adopted-release record (§5.1, §5.3): what the operator actually runs, never written by this slice or by the CLI. */
export interface AdoptedReleaseRecord {
  component: string
  version: string
  image_repository: string
  image_digest: string
  release_sequence: number
  sequence_scope: string
}

/** The receiver's own facts: the runtime it runs and the records it already keeps. */
export interface ReceiverFacts {
  /** The instant this receiver observed; the clock the caller supplies, never a clock read here. */
  observed_at: string
  platform: string
  node_version: string
  dsh_version: string
  broker_protocol: string
  /** The verified announcement records this receiver retains, for one publisher and component or for all of them. */
  verified_records: VerifiedAnnouncementRecord[]
  /** The adopted-release record of this receiver, or null on a receiver that runs no release yet. */
  adopted: AdoptedReleaseRecord | null
}

/** The trust anchors a receiver accepts: the release anchor and, per participant, the pinned keys. */
export interface AnnouncementTrustAnchor {
  /** The repository whose release workflow may announce; null while the release identity is not pinned, which admits nothing. */
  release_workflow: { repository: string, workflow: string } | null
  /**
   * The pinned participant keys, by participant id: the `federation-pin` document of the instance whose keys pin these publishers,
   * read through `readPin` exactly as the trust surface reads it. A participant absent here has no anchor and is refused.
   */
  participant_pins: Record<string, Pin>
}

// --- Refusals and outcome -----------------------------------------------------------------------------------------------------

/**
 * The closed refusal vocabulary of this slice, as a value: one stable code per reason an announcement is not a verified adoption
 * candidate. `announcement_invalid` carries an `AnnouncementError` code in its detail, so a schema refusal stays distinguishable.
 */
const POLICY_REFUSAL_CODES = [
  'announcement_invalid',
  'signer_unpinned',
  'signer_mismatch',
  'issuer_mismatch',
  'signature_invalid',
  'bundle_missing',
  'bundle_unverified',
  'manifest_asset_mismatch',
  'manifest_invalid',
  'manifest_digest_mismatch',
  'image_repository_mismatch',
  'image_digest_mismatch',
  'image_signature_invalid',
  'projection_mismatch',
  'source_commit_mismatch',
  'require_unknown_capability',
  'dsh_incompatible',
  'node_incompatible',
  'broker_incompatible',
  'platform_incompatible',
  'announcement_expired',
  'sequence_duplicate',
  'sequence_lower',
  'sequence_scope_conflict',
  'adopted_floor_lower',
] as const

/**
 * The closed refusal vocabulary of this slice: one stable code per reason an announcement is not a verified adoption candidate.
 * `announcement_invalid` carries an `AnnouncementError` code in its detail, so a schema refusal stays distinguishable.
 */
export type AnnouncementPolicyRefusalCode = typeof POLICY_REFUSAL_CODES[number]

/** The vocabulary as a value, for a reader that refuses a receipt naming a code this slice no longer produces. */
export const policyRefusalCodes: readonly AnnouncementPolicyRefusalCode[] = POLICY_REFUSAL_CODES

/** One refusal: `code` is closed and stable, `detail` names the member, digest or version that failed. */
export interface AnnouncementPolicyRefusal { code: AnnouncementPolicyRefusalCode, detail: string }

/** The facts a verified outcome reports, and the operand of a receipt's `verified` block. */
export interface VerifiedAnnouncementFacts {
  verification: 'announcement-signature+release-manifest'
  signer: { kind: RuntimeAnnouncement['signer']['kind'], identity: string, issuer: string | null, key_id: string | null }
  verified_at: string
  tools: string[]
  manifest_digest: string
  image_repository: string
  image_digest: string
  /** The manifest's own ranges and platform, which are what the receiver checked (§3.2). */
  compatibility: { dsh: string, node: string, broker_protocol: string, platform: string }
  release_sequence: number
  sequence_scope: string
  /** The floor this announcement was checked against, per scope, so a later reader can recompute the decision. */
  floor: { scope: string, sequence: number, source: 'verified-record' | 'adopted-release' }[]
}

/** The outcome: the verified facts and the document, or the complete list of refusals in the order the checks ran. */
/**
 * The outcome. A verified reading may still name reasons it is not adopted a second time: a stored receipt answers a replay, and the
 * reason it was not written again stays visible.
 */
export type AnnouncementReading =
  | { verified: true, announcement: RuntimeAnnouncement, facts: VerifiedAnnouncementFacts, expired: boolean, refusals?: AnnouncementPolicyRefusal[] }
  | { verified: false, announcement: RuntimeAnnouncement | null, expired: boolean, refusals: AnnouncementPolicyRefusal[] }

/**
 * The recipient's floor for one scope: the greater of the highest verified announcement floor and the adopted-release sequence in
 * the same scope (§5.3). A scope this receiver has no record in has no floor.
 */
function floorsOf(facts: ReceiverFacts, component: string): VerifiedAnnouncementFacts['floor'] {
  const byScope = new Map<string, { sequence: number, source: 'verified-record' | 'adopted-release' }>()
  for (const record of facts.verified_records) {
    if (record.component !== component || record.outcome !== 'verified') continue
    const known = byScope.get(record.sequence_scope)
    if (known === undefined || record.release_sequence > known.sequence) byScope.set(record.sequence_scope, { sequence: record.release_sequence, source: 'verified-record' })
  }
  const adopted = facts.adopted
  if (adopted !== null && adopted.component === component) {
    const known = byScope.get(adopted.sequence_scope)
    // Two sources agree on one floor: the higher wins and its source is named, so the receipt says which record set the bar.
    if (known === undefined) byScope.set(adopted.sequence_scope, { sequence: adopted.release_sequence, source: 'adopted-release' })
    else if (adopted.release_sequence > known.sequence) byScope.set(adopted.sequence_scope, { sequence: adopted.release_sequence, source: 'adopted-release' })
  }
  return [...byScope.entries()].map(([scope, floor]) => ({ scope, ...floor }))
}

/** The certificate identity a release workflow at one repository, one workflow file and one version must carry exactly. */
export const releaseWorkflowIdentity = (repository: string, workflow: string, version: string): string =>
  `https://github.com/${repository}/${workflow}@refs/tags/v${version}`

/** Whether a pinned participant key may sign: accepted at the observed instant, and its key id is the one the announcement names. */
function participantKey(pin: Pin, keyId: string, observed: number): { ok: true, publicKey: string } | { ok: false, detail: string } {
  const key = pin.keys.find(candidate => candidate.keyId === keyId)
  if (key === undefined) return { ok: false, detail: `the pin of ${pin.instanceId} names no key ${JSON.stringify(keyId)}` }
  if (!isAccepted(pin, key, observed)) return { ok: false, detail: `pinned key ${JSON.stringify(keyId)} is not usable at the observed instant` }
  return { ok: true, publicKey: key.publicKey }
}

// --- The verification --------------------------------------------------------------------------------------------------------

/** Accumulates refusals in the order the checks run, so a report lists every reason a document is refused, not only the first. */
class Refusals {
  readonly list: AnnouncementPolicyRefusal[] = []
  add(code: AnnouncementPolicyRefusalCode, detail: string): void { this.list.push({ code, detail }) }
}

/**
 * Verifies one announcement against the release artifacts a receiver observed and the receiver's own facts. It reads no clock, no
 * file and no network; a verified outcome carries the facts that may be recorded, and a refusal carries every reason found.
 *
 * The text is read through `readAnnouncementText`, the #269 reader: the strict schema, the signer bindings of the document, its id
 * recomputed from its own canonical body, and its instants against `receiver.observed_at`. A document that reader refuses is one
 * `announcement_invalid` whose detail keeps the reader's own closed code, so nothing is ever decided on an unread document.
 */
export function verifyAnnouncement(input: {
  announcement: string
  evidence: AnnouncementEvidence
  anchor: AnnouncementTrustAnchor
  receiver: ReceiverFacts
  /**
   * Whether a document this receiver already verified is a replay. The CLI reads an expired document twice — once at the observed instant
   * and once with its expiry set aside — and the second read answers the facts of the first, so it is not a replay of it.
   */
  replay?: boolean
}): AnnouncementReading {
  const refusals = new Refusals()
  const { evidence, anchor, receiver } = input
  const observed = Date.parse(receiver.observed_at)

  let announcement: RuntimeAnnouncement
  let expired = false
  try {
    const reading = readAnnouncementText(input.announcement, { observed_at: receiver.observed_at })
    announcement = reading.announcement
    expired = reading.expired
  } catch (error) {
    if (!(error instanceof AnnouncementError)) throw error
    return { verified: false, announcement: null, expired: false, refusals: [{ code: 'announcement_invalid', detail: `${error.code}: ${error.message}` }] }
  }

  checkSigner(announcement, evidence, anchor, observed, refusals)
  const manifest = checkReleaseAssets(announcement, evidence, refusals)
  if (manifest !== null) checkCompatibility(manifest, announcement, receiver, refusals)
  // Expiry is a refusal to adopt, not a refusal of the document (§5.2): the caller keeps an expired announcement as context.
  if (expired) refusals.add('announcement_expired', `expires_at ${announcement.expires_at} is earlier than the observed ${receiver.observed_at}; an expired announcement is context, never adoption grounds`)
  // A document this receiver already verified is a replay rather than a step below its own floor: the duplicate is the reason it is not
  // adopted twice, and the floor check below is for documents this receiver has not seen.
  const replay = input.replay === false ? false : isReplay(announcement, receiver)
  if (replay) refusals.add('sequence_duplicate', `release_sequence ${announcement.release.release_sequence} in scope ${JSON.stringify(announcement.release.sequence_scope)} was already verified as ${announcement.announcement_id}`)
  const floors = checkSequence(announcement, receiver, refusals, replay)

  if (refusals.list.length > 0) return { verified: false, announcement, expired, refusals: refusals.list }
  // Every check above passed, so a manifest was read: a document without one is refused as manifest_invalid before this point.
  if (manifest === null) throw new AnnouncementError('invalid_document', 'the release manifest was not read, so nothing is verified')
  const own = floors.find(floor => floor.scope === announcement.release.sequence_scope)
  const facts: VerifiedAnnouncementFacts = {
    verification: 'announcement-signature+release-manifest',
    signer: {
      kind: announcement.signer.kind,
      identity: announcement.signer.identity,
      issuer: announcement.signer.issuer,
      key_id: announcement.signer.kind === 'participant-key' ? announcement.signer.key_id : null,
    },
    verified_at: receiver.observed_at,
    tools: [...evidence.tools],
    manifest_digest: announcement.release.manifest_digest,
    image_repository: announcement.release.image_repository,
    image_digest: announcement.release.image_digest,
    compatibility: { dsh: manifest.dsh, node: manifest.node, broker_protocol: manifest.broker_protocol, platform: manifest.platform },
    release_sequence: announcement.release.release_sequence,
    sequence_scope: announcement.release.sequence_scope,
    floor: own === undefined ? [] : [{ ...own }],
  }
  return { verified: true, announcement, facts, expired: false }
}

/**
 * §5.5.2, the signer anchor: the release certificate of exactly this repository, workflow file and tag, or the participant key an
 * operator pinned, usable at the observed instant. The announcement's own bundle must be the one the document names and must verify
 * over its signed bytes.
 */
function checkSigner(announcement: RuntimeAnnouncement, evidence: AnnouncementEvidence, anchor: AnnouncementTrustAnchor, observed: number, refusals: Refusals): void {
  if (announcement.evidence.announcement_bundle_asset !== evidence.announcement_bundle.asset) {
    refusals.add('bundle_missing', `the announcement bundle ${JSON.stringify(evidence.announcement_bundle.asset)} is not the one the document names, ${JSON.stringify(announcement.evidence.announcement_bundle_asset)}`)
  }
  if (!evidence.announcement_bundle.verified) refusals.add('bundle_unverified', `the announcement bundle ${JSON.stringify(evidence.announcement_bundle.asset)} did not verify over the announcement's signed bytes`)
  // An announcement is signed by exactly one anchor, so a signature of the other kind is not a second opinion: it does not verify
  // as part of the admitted signature.
  if (announcement.signer.kind === 'release-workflow') {
    if (anchor.release_workflow === null) {
      refusals.add('signer_unpinned', 'no release workflow identity is pinned, so a release-workflow signer is admitted nowhere')
      return
    }
    const expected = releaseWorkflowIdentity(anchor.release_workflow.repository, anchor.release_workflow.workflow, announcement.release.version)
    if (announcement.release.source_repository !== anchor.release_workflow.repository) refusals.add('signer_mismatch', `release.source_repository ${JSON.stringify(announcement.release.source_repository)} is not the pinned ${JSON.stringify(anchor.release_workflow.repository)}`)
    if (announcement.signer.identity !== expected) refusals.add('signer_mismatch', `signer.identity ${JSON.stringify(announcement.signer.identity)} is not ${JSON.stringify(expected)}`)
    // The image the announcement names must be the image the same workflow signed: an attestation by another identity proves nothing
    // about this release, and a release-workflow signer's evidence without one says nothing about the image at all.
    const image = evidence.image_signature
    if (image === undefined) refusals.add('image_signature_invalid', 'a release-workflow signer records no image signature result')
    else if (!image.verified) refusals.add('image_signature_invalid', `the image signature did not verify (${JSON.stringify(image.identity)})`)
    else if (image.identity !== announcement.signer.identity) refusals.add('image_signature_invalid', `the image was signed by ${JSON.stringify(image.identity)}, not ${JSON.stringify(announcement.signer.identity)}`)
    else if (image.issuer !== announcement.signer.issuer) refusals.add('issuer_mismatch', `the image signature issuer ${JSON.stringify(image.issuer)} is not ${JSON.stringify(announcement.signer.issuer)}`)
    return
  }
  const pin = anchor.participant_pins[announcement.signer.identity]
  if (pin === undefined) {
    refusals.add('signer_unpinned', `no pinned key set for ${JSON.stringify(announcement.signer.identity)}`)
    return
  }
  const resolved = participantKey(pin, announcement.signer.key_id, observed)
  if (!resolved.ok) {
    refusals.add('signer_mismatch', resolved.detail)
    return
  }
  if (evidence.participant_signature === undefined) {
    refusals.add('signature_invalid', `no detached Ed25519 signature is recorded for ${JSON.stringify(announcement.signer.identity)}`)
    return
  }
  if (!ed25519Holds(resolved.publicKey, announcementSignedBytes(announcement), evidence.participant_signature)) {
    refusals.add('signature_invalid', `the detached Ed25519 signature does not hold under the pinned key ${JSON.stringify(announcement.signer.key_id)}`)
  }
}

/**
 * §5.5.3-4, the release assets: the signed manifest is the bytes the announcement's `manifest_digest` covers, the readable manifest is
 * that document, and the image the announcement names is the image the manifest publishes. It answers the parsed manifest, or null
 * when it cannot be read, after recording every mismatch it found.
 */
function checkReleaseAssets(announcement: RuntimeAnnouncement, evidence: AnnouncementEvidence, refusals: Refusals): ReleaseManifest | null {
  if (evidence.manifest.asset !== announcement.evidence.manifest_asset) refusals.add('manifest_asset_mismatch', `the readable manifest ${JSON.stringify(evidence.manifest.asset)} is not ${JSON.stringify(announcement.evidence.manifest_asset)}`)
  if (evidence.signed_manifest.asset !== announcement.evidence.manifest_signed_asset) refusals.add('manifest_asset_mismatch', `the signed manifest ${JSON.stringify(evidence.signed_manifest.asset)} is not ${JSON.stringify(announcement.evidence.manifest_signed_asset)}`)
  if (evidence.manifest_bundle.asset !== announcement.evidence.manifest_bundle_asset) refusals.add('bundle_missing', `the manifest bundle ${JSON.stringify(evidence.manifest_bundle.asset)} is not ${JSON.stringify(announcement.evidence.manifest_bundle_asset)}`)
  if (!evidence.manifest_bundle.verified) refusals.add('bundle_unverified', `the manifest bundle ${JSON.stringify(evidence.manifest_bundle.asset)} did not verify`)
  const signedBytes = Buffer.from(evidence.signed_manifest.base64, 'base64')
  // An asset that decodes to nothing is not the release's signed body; the digest comparison below would say so too, but the
  // refusal should name the empty asset rather than the digest.
  if (signedBytes.length === 0) refusals.add('manifest_asset_mismatch', 'the signed manifest asset carries no bytes')
  else {
    const signedDigest = manifestBytesDigest(signedBytes)
    if (signedDigest !== announcement.release.manifest_digest) {
      refusals.add('manifest_digest_mismatch', `release.manifest_digest ${announcement.release.manifest_digest} does not cover the signed bytes, whose domain-separated digest is ${signedDigest}`)
    }
  }
  let manifest: ReleaseManifest
  try { manifest = parseManifestText(evidence.manifest.text) }
  catch (error) {
    if (!(error instanceof ManifestError)) throw error
    refusals.add('manifest_invalid', `the readable release manifest is not readable: ${error.code}: ${error.message}`)
    return null
  }
  // The readable document must be the document the bundle covered: a pretty-printed asset beside another signed body would let a
  // reader act on one document while the signature proves a different one.
  if (signedBytes.length > 0 && !manifestSignatureBytes(manifest).equals(signedBytes)) {
    refusals.add('manifest_digest_mismatch', 'the readable release manifest is not the document the signed asset carries')
  }
  const reference = `${announcement.release.image_repository}@${announcement.release.image_digest}`
  if (manifest.image.reference !== reference) refusals.add('image_repository_mismatch', `release names ${JSON.stringify(reference)}; the manifest image is ${JSON.stringify(manifest.image.reference)}`)
  if (manifest.image.digest !== announcement.release.image_digest) refusals.add('image_digest_mismatch', `release.image_digest ${announcement.release.image_digest} is not the manifest image digest ${manifest.image.digest}`)
  if (manifest.release_version !== announcement.release.version) refusals.add('projection_mismatch', `release.version ${announcement.release.version} is not the manifest's ${manifest.release_version}`)
  if (manifest.release_sequence !== announcement.release.release_sequence) refusals.add('projection_mismatch', `release.release_sequence ${announcement.release.release_sequence} is not the manifest's ${manifest.release_sequence}`)
  if (manifest.component !== announcement.release.component) refusals.add('projection_mismatch', `release.component ${JSON.stringify(announcement.release.component)} is not the manifest's ${JSON.stringify(manifest.component)}`)
  if (manifest.source.repository !== announcement.release.source_repository) refusals.add('projection_mismatch', `release.source_repository ${JSON.stringify(announcement.release.source_repository)} is not the manifest's ${JSON.stringify(manifest.source.repository)}`)
  if (manifest.source.commit !== announcement.release.source_commit) refusals.add('source_commit_mismatch', `release.source_commit ${announcement.release.source_commit} is not the manifest's ${manifest.source.commit}`)
  if (manifest.dsh !== announcement.requires.dsh) refusals.add('projection_mismatch', `requires.dsh ${JSON.stringify(announcement.requires.dsh)} is not the manifest's ${JSON.stringify(manifest.dsh)}`)
  if (manifest.node !== announcement.requires.node) refusals.add('projection_mismatch', `requires.node ${JSON.stringify(announcement.requires.node)} is not the manifest's ${JSON.stringify(manifest.node)}`)
  if (compareProtocol(manifest.broker_protocol, announcement.requires.broker_protocol) !== 0) refusals.add('projection_mismatch', `requires.broker_protocol ${JSON.stringify(announcement.requires.broker_protocol)} is not the manifest's ${JSON.stringify(manifest.broker_protocol)}`)
  // The schema publishes one required capability beside the ranges, the platform, and the manifest publishes exactly one. A list that
  // is not exactly that platform names a requirement the receiver cannot judge, and a requirement it cannot judge is refused (§3.2)
  // rather than skipped.
  if (announcement.requires.platform.length !== 1 || announcement.requires.platform[0] !== manifest.platform) {
    refusals.add('require_unknown_capability', `requires.platform ${JSON.stringify(announcement.requires.platform)} is not exactly the manifest's ${JSON.stringify(manifest.platform)}`)
  }
  return manifest
}

/** §3.2: the manifest's own ranges, protocol and platform against the receiver, because the announcement may make that convenient and never relax it. */
function checkCompatibility(manifest: ReleaseManifest, announcement: RuntimeAnnouncement, receiver: ReceiverFacts, refusals: Refusals): void {
  if (!satisfies(receiver.dsh_version, manifest.dsh)) refusals.add('dsh_incompatible', `DSH ${receiver.dsh_version} is outside the manifest range ${JSON.stringify(manifest.dsh)} that ${announcement.release.version} requires`)
  if (!satisfies(receiver.node_version, manifest.node)) refusals.add('node_incompatible', `Node ${receiver.node_version} is outside the manifest range ${JSON.stringify(manifest.node)} that ${announcement.release.version} requires`)
  if (compareProtocol(receiver.broker_protocol, manifest.broker_protocol) !== 0) refusals.add('broker_incompatible', `broker protocol ${JSON.stringify(manifest.broker_protocol)} is not the receiver's ${JSON.stringify(receiver.broker_protocol)}`)
  if (manifest.platform !== receiver.platform) refusals.add('platform_incompatible', `platform ${JSON.stringify(manifest.platform)} is not the receiver's ${JSON.stringify(receiver.platform)}`)
}

/** Whether this receiver already verified exactly this announcement, digests and all: a replay (§5.2). */
function isReplay(announcement: RuntimeAnnouncement, receiver: ReceiverFacts): boolean {
  const { component, version, release_sequence: sequence, sequence_scope: scope } = announcement.release
  return receiver.verified_records.some(record => record.component === component && record.version === version && record.sequence_scope === scope && record.release_sequence === sequence
    && record.announcement_id === announcement.announcement_id && record.manifest_digest === announcement.release.manifest_digest && record.image_digest === announcement.release.image_digest)
}

/**
 * The record facts of a document this receiver read but did not adopt: an expired announcement whose other checks passed is retained as
 * context (§5.1, §5.2), and the record keeps the same digests and signer a verified one would, the compatibility as the manifest states it
 * and the floor it was checked against, so no updater adopts it and no reader mistakes it for an acceptance.
 */
export function retainedFacts(announcement: RuntimeAnnouncement, manifest: ReleaseManifest, evidence: AnnouncementEvidence, receiver: ReceiverFacts, floor: VerifiedAnnouncementFacts['floor']): VerifiedAnnouncementFacts {
  return {
    verification: 'announcement-signature+release-manifest',
    signer: { kind: announcement.signer.kind, identity: announcement.signer.identity, issuer: announcement.signer.issuer, key_id: announcement.signer.kind === 'participant-key' ? announcement.signer.key_id : null },
    verified_at: receiver.observed_at,
    tools: [...evidence.tools],
    manifest_digest: announcement.release.manifest_digest,
    image_repository: announcement.release.image_repository,
    image_digest: announcement.release.image_digest,
    compatibility: { dsh: manifest.dsh, node: manifest.node, broker_protocol: manifest.broker_protocol, platform: manifest.platform },
    release_sequence: announcement.release.release_sequence,
    sequence_scope: announcement.release.sequence_scope,
    floor: floor.map(entry => ({ ...entry })),
  }
}

/**
 * §5.2-5.4: replay, the downgrade floor within one scope, and the two conflicts the receiver records rather than resolves. It answers
 * the floors the document was checked against, so the receipt names the bar rather than leaving it implicit.
 */
function checkSequence(announcement: RuntimeAnnouncement, receiver: ReceiverFacts, refusals: Refusals, replay: boolean): VerifiedAnnouncementFacts['floor'] {
  const { component, version, release_sequence: sequence, sequence_scope: scope } = announcement.release
  const floors = floorsOf(receiver, component)
  for (const record of receiver.verified_records) {
    if (record.component !== component || record.sequence_scope !== scope || record.release_sequence !== sequence) continue
    if (record.announcement_id === announcement.announcement_id && record.manifest_digest === announcement.release.manifest_digest && record.image_digest === announcement.release.image_digest) continue
    // §5.4: one (publisher, component, version, scope, sequence) answered by two documents is an equivocation conflict. Both are
    // recorded, neither is adopted, and a person decides; the newest timestamp does not win.
    refusals.add('sequence_scope_conflict', `${announcement.announcement_id} and the retained ${record.announcement_id} both claim ${version} at release_sequence ${sequence} in scope ${JSON.stringify(scope)} with different digests; the receiver reports the conflict and adopts neither until a person resolves it`)
  }
  const own = floors.find(floor => floor.scope === scope)
  if (!replay && own !== undefined && sequence < own.sequence) {
    refusals.add('sequence_lower', `release_sequence ${sequence} in scope ${JSON.stringify(scope)} is lower than the ${own.sequence} this receiver already reached there (${own.source})`)
  }
  const adopted = receiver.adopted
  if (adopted !== null && adopted.component === component) {
    if (adopted.sequence_scope === scope && sequence < adopted.release_sequence) {
      refusals.add('adopted_floor_lower', `release_sequence ${sequence} is lower than the adopted release's ${adopted.release_sequence} in the same scope ${JSON.stringify(scope)}; a rollback is an operator decision, never an announcement's`)
    }
    // §5.3: a lower sequence in another scope is a backport or another release line. It is recorded as a candidate beside the adopted
    // release and is not silently accepted, and it is not refused as malicious either: the conflict is what the receiver records.
    if (adopted.sequence_scope !== scope && sequence < adopted.release_sequence) {
      refusals.add('sequence_scope_conflict', `release_sequence ${sequence} in scope ${JSON.stringify(scope)} is below the adopted ${adopted.release_sequence} in ${JSON.stringify(adopted.sequence_scope)}; a lower sequence in another scope is a candidate conflict for a person, not an accepted downgrade`)
    }
  }
  return floors
}

// --- Ed25519 ------------------------------------------------------------------------------------------------------------------

/** The Ed25519 SubjectPublicKeyInfo prefix a raw 32-byte public key is wrapped in. */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/** The public key of a pinned value: PEM, or the 32 raw bytes in unpadded base64url. */
function publicKeyOf(value: string): ReturnType<typeof createPublicKey> {
  if (value.includes('-----BEGIN PUBLIC KEY-----')) return createPublicKey(value)
  const raw = Buffer.from(value, 'base64url')
  if (raw.length !== 32 || raw.toString('base64url') !== value) throw new Error('the pinned Ed25519 public key is neither PEM nor 32 base64url bytes')
  return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' })
}

/**
 * Whether a detached Ed25519 signature holds over exactly `bytes`. Malformed keys and signatures answer false rather than throwing:
 * a signature that cannot be checked is a signature that does not hold.
 */
export function ed25519Holds(publicKey: string, bytes: Uint8Array, signature: string): boolean {
  try {
    const raw = Buffer.from(signature, 'base64url')
    if (raw.length !== 64 || raw.toString('base64url') !== signature) return false
    return verifySignatureOf(null, Buffer.from(bytes), publicKeyOf(publicKey), raw)
  } catch { return false }
}

/** The bare-body digest of a byte string, spelled as the announcement and manifest digests are. */
export const sha256Of = (bytes: Uint8Array): string => `sha256:${createHash('sha256').update(bytes).digest('hex')}`
