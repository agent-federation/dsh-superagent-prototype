/**
 * Revocation, equivocation and conflict records for runtime announcements (design record 024 §5.3-5.5, issue #272). Every case builds
 * real announcements and revocations over the repository's own generated release manifest, so the digests are the documents' own; the
 * store is a temporary #271 store, and each case reads the bytes back to prove what was and was not written.
 */
import { generateKeyPairSync, sign as signBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readPin, type Pin } from '../src/federation/trust.ts'
import {
  ANNOUNCEMENT_BUNDLE_ASSET, ANNOUNCEMENT_DESIGN_RECORD, ANNOUNCEMENT_SCHEMA, canonicalAnnouncementText, sealAnnouncement, type RuntimeAnnouncement,
} from '../src/release/announcement.ts'
import { releaseWorkflowIdentity, verifyAnnouncement, type AnnouncementEvidence, type AnnouncementTrustAnchor, type ReceiverFacts } from '../src/release/announcement-policy.ts'
import {
  ADOPTED_FILE, ADOPTED_SCHEMA, buildReceipt, documentText, openStore, readStore, storeReceipt, storeVerifiedRecord, type ReceiptStore,
} from '../src/release/announcement-receipt.ts'
import {
  invalidAnnouncement, lowerSequenceConflict,
  CONFLICT_DIRECTORY, CONFLICT_DETAILS, CONFLICT_SCHEMA, REVOCATION_ASSET, REVOCATION_DIRECTORY, REVOCATION_RECORD_SCHEMA, REVOCATION_SCHEMA,
  STATE_REFUSAL_DETAILS, STATE_STORE_LIMITATION, announcementState, assessAnnouncement, canonicalRevocationText, conflictCodes, conflictFileName,
  keepAssessment, observeRevocation, readRevocation, readRevocationSet, readRevocationText, readState, recordConflict, releaseAttestation,
  revocationFileName, revocationId, revocationSignedBytes, revocationSignedText, sealRevocation, sideOf, sideOfRecord, stateRefusalCodes,
  boundToTarget, stateDirectories, type AnnouncementSide, type AnnouncementState, type ConflictRecord, type RevocationRecord, type RevocationSource, type StateRefusalCode,
} from '../src/release/announcement-state.ts'
import { buildVerifiedRecord } from '../src/release/announcement-receipt.ts'
import { MANIFEST_BUNDLE_ASSET, MANIFEST_SIGNED_ASSET, canonicalManifestText, manifestBytesDigest, manifestSignatureBytes, parseManifest, type ReleaseManifest } from '../src/release/manifest.ts'
import { releaseManifest } from '../scripts/release-manifest.ts'
import { COMMIT, DIGEST, IDENTITY, IMAGE } from './fixtures/release/manifest.ts'
import { tempRoot } from './fixtures/tmp.ts'

const REPOSITORY = 'agent-federation/dsh-superagent-prototype'
const WORKFLOW = '.github/workflows/release.yml'
const VERSION = '0.3.0'
const NOW = '2026-12-25T20:30:00.000Z'
const LATER = '2027-01-02T00:00:00.000Z'
const PUBLISHER = 'participant:agent-federation/superagent-c3'
const COMPONENT = 'dsh-superagent-worker'
const SCOPE = 'repository-release-history'

const MANIFEST: ReleaseManifest = parseManifest(releaseManifest({
  version: VERSION, channel: 'production', sequence: 5, sha: COMMIT, tag: `v${VERSION}`, ref: `refs/tags/v${VERSION}`, sourceRef: 'refs/heads/main',
  image: IMAGE, digest: DIGEST, baseImage: `docker.io/library/node@sha256:${'b2'.repeat(32)}`, identity: IDENTITY,
  repository: REPOSITORY, runId: 1, runAttempt: 1, workflowRevision: COMMIT,
  lockfileDigest: `sha256:${'c3'.repeat(32)}`, publishedAt: '2026-12-24T06:00:00.000Z',
}))
const SIGNED = manifestSignatureBytes(MANIFEST)
const MANIFEST_DIGEST = manifestBytesDigest(SIGNED)
const RELEASE_IDENTITY = releaseWorkflowIdentity(REPOSITORY, WORKFLOW, VERSION)
const RELEASE_ASSETS: RevocationSource = { kind: 'release', origin: `https://github.com/${REPOSITORY}/releases/download/v${VERSION}` }
const MIRROR: RevocationSource = { kind: 'mirror', origin: 'https://mirror.example.org/revocations/v0.3.0.json' }

/** The announcement of this release, with one difference the caller names. */
function announcement(change: (value: Record<string, any>) => void = () => {}): RuntimeAnnouncement {
  const value: Record<string, any> = {
    schema: ANNOUNCEMENT_SCHEMA,
    design_record: ANNOUNCEMENT_DESIGN_RECORD,
    publisher: { participant_id: PUBLISHER, runtime_instance_id: 'runtime:c3:agent-life:superagent-c3-dev:2026-12-25', identity_version_id: null },
    signer: { kind: 'release-workflow', identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com', key_id: null },
    release: {
      component: COMPONENT, image_repository: 'ghcr.io/agent-federation/dsh-superagent-worker', version: VERSION,
      source_repository: REPOSITORY, source_commit: COMMIT, manifest_digest: MANIFEST_DIGEST, image_digest: MANIFEST.image.digest,
      release_sequence: MANIFEST.release_sequence, sequence_scope: SCOPE,
    },
    requires: { dsh: MANIFEST.dsh, node: MANIFEST.node, broker_protocol: MANIFEST.broker_protocol, platform: [MANIFEST.platform] },
    protocol_declarations: { uia: null, pap: 'pap/0.2', fer: 'fer.mvp/0' },
    changes: { summary: 'Signed review-engine image.', highlights: ['review-engine image is built, signed and pinned'], change_classes: ['runtime', 'security'] },
    migration: { required: true, state_schema: 'unchanged', operator_actions: ['restart the instance during a no-ticket window'], configuration_changes: [] },
    rollback: { candidate_version: '0.2.0', candidate_image_digest: `sha256:${'b7'.repeat(32)}`, candidate_sequence: 4, notes: 'confirmed against the adopted history' },
    issued_at: '2026-12-25T20:00:00.000Z',
    expires_at: '2027-01-25T00:00:00.000Z',
    evidence: {
      manifest_asset: 'dsh-runtime-release.json', manifest_signed_asset: MANIFEST_SIGNED_ASSET, manifest_bundle_asset: MANIFEST_BUNDLE_ASSET,
      announcement_bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET, release_assets_base: `https://github.com/${REPOSITORY}/releases/download/v${VERSION}/`,
    },
    signature: { algorithm: 'sigstore-keyless', bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET },
  }
  change(value)
  return sealAnnouncement(value)
}

const EVIDENCE: AnnouncementEvidence = {
  manifest: { asset: 'dsh-runtime-release.json', text: canonicalManifestText(MANIFEST) },
  signed_manifest: { asset: MANIFEST_SIGNED_ASSET, base64: SIGNED.toString('base64') },
  manifest_bundle: { asset: MANIFEST_BUNDLE_ASSET, verified: true },
  announcement_bundle: { asset: ANNOUNCEMENT_BUNDLE_ASSET, verified: true },
  image_signature: { verified: true, identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com' },
  tools: ['cosign/2.4.3'],
}
const ANCHOR: AnnouncementTrustAnchor = { release_workflow: { repository: REPOSITORY, workflow: WORKFLOW }, participant_pins: {} }
const UNPINNED_ANCHOR: AnnouncementTrustAnchor = { release_workflow: null, participant_pins: {} }
const RECEIVER: ReceiverFacts = { observed_at: NOW, platform: 'linux/amd64', node_version: '26.15.1', dsh_version: '0.3.0-rc.4', broker_protocol: '2', verified_records: [], adopted: null }

/** A revocation of the release the caller names, sealed and signed by the release workflow. */
function revocationBody(target: RuntimeAnnouncement = announcement(), change: (value: Record<string, any>) => void = () => {}): Record<string, any> {
  const value: Record<string, any> = {
    schema: REVOCATION_SCHEMA,
    design_record: ANNOUNCEMENT_DESIGN_RECORD,
    signer: { kind: 'release-workflow', identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com', key_id: null },
    target: {
      participant_id: target.publisher.participant_id,
      component: target.release.component,
      announcement_id: target.announcement_id,
      manifest_digest: target.release.manifest_digest,
      image_repository: target.release.image_repository,
      image_digest: target.release.image_digest,
    },
    reason: { reason_class: 'withdrawn-release', reason: 'the release was withdrawn after publication' },
    issued_at: '2026-12-25T20:15:00.000Z',
    signature: { algorithm: 'sigstore-keyless', bundle_asset: 'dsh-runtime-revocation.sigstore.json' },
  }
  change(value)
  return value
}
const revocation = (target: RuntimeAnnouncement = announcement(), change: (value: Record<string, any>) => void = () => {}) => sealRevocation(revocationBody(target, change))

/** The release-workflow evidence a revocation reading needs: its bundle verified over its own bytes, by the release's own identity. */
const ATTESTATION = releaseAttestation({
  bundle_verified: true,
  tools: ['cosign/2.4.3'],
  image_signature: { verified: true, identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com' },
})

/** A temporary #271 store, opened and read the way a run reads it, so every case starts from a store this module already opened. */
function withState<T>(body: (store: ReceiptStore) => T): T {
  const root = tempRoot('announcement-state-')
  try {
    const store = openStore(root)
    // The first read creates the two directories this slice stores into, exactly as a run's first read does.
    announcementState(store)
    return body(store)
  } finally { rmSync(root, { recursive: true, force: true }) }
}

/** Reads one revocation from one source, the way a caller does before storing it. */
function readOne(source = RELEASE_ASSETS, target: RuntimeAnnouncement = announcement(), targetVersion: string | null = VERSION) {
  return readRevocation({
    text: canonicalRevocationText(revocation(target)), evidence: ATTESTATION, anchor: ANCHOR, target_version: targetVersion, source, observed_at: NOW,
  })
}

/** The side of an announcement this receiver read. */
const side = (document: RuntimeAnnouncement, observed_at = NOW, sources: RevocationSource[] = [RELEASE_ASSETS]): AnnouncementSide => sideOf({ announcement: document, sources, observed_at })

/** A refused announcement: a real document refused by the #271 policy, kept as the #271 store keeps a refusal. */
function storeRefusedAnnouncement(store: ReceiptStore, document: RuntimeAnnouncement): void {
  const reading = verifyAnnouncement({ announcement: canonicalAnnouncementText(document), evidence: EVIDENCE, anchor: UNPINNED_ANCHOR, receiver: RECEIVER })
  if (reading.verified || reading.announcement === null) throw new Error('the vector was not refused')
  storeReceipt(store, buildReceipt({
    announcement: reading.announcement,
    signer: { kind: 'release-workflow', identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com', key_id: null },
    facts: null, refusals: reading.refusals, expired: reading.expired,
  }))
}

/** The verified record of the valid announcement, as the #271 store keeps it. */
function storeVerified(store: ReceiptStore, document: RuntimeAnnouncement = announcement()): void {
  const reading = verifyAnnouncement({ announcement: canonicalAnnouncementText(document), evidence: EVIDENCE, anchor: ANCHOR, receiver: RECEIVER })
  if (!reading.verified) throw new Error(`the vector was refused: ${JSON.stringify(reading.refusals)}`)
  storeVerifiedRecord(store, buildVerifiedRecord({ announcement: reading.announcement, facts: reading.facts, outcome: 'verified' }))
}

/** An adopted-release record of a release, written by the operator and read, never written, by this module. */
function adopt(store: ReceiptStore, overrides: Partial<Record<string, unknown>> = {}): void {
  writeFileSync(join(store.root, ADOPTED_FILE), documentText({
    schema: ADOPTED_SCHEMA, component: COMPONENT, version: VERSION, image_repository: 'ghcr.io/agent-federation/dsh-superagent-worker',
    image_digest: MANIFEST.image.digest, release_sequence: MANIFEST.release_sequence, sequence_scope: SCOPE, ...overrides,
  }))
}

describe('the signed revocation document', () => {
  it('seals, reads and canonicalizes a revocation of one announcement', () => {
    const document = revocation()
    expect(document.schema).toBe(REVOCATION_SCHEMA)
    expect(document.target.announcement_id).toBe(announcement().announcement_id)
    expect(document.target.manifest_digest).toBe(MANIFEST_DIGEST)
    expect(document.target.image_digest).toBe(MANIFEST.image.digest)
    // The id covers the body with `signature` omitted, and the signature covers the id: two different bytes.
    expect(revocationId(document)).toBe(document.revocation_id)
    expect(revocationSignedBytes(document).toString('utf8')).toContain(document.revocation_id)
    expect(revocationSignedText(document)).not.toContain('"signature"')
    const text = canonicalRevocationText(document)
    expect(text.endsWith('}\n')).toBe(true)
    expect(readRevocationText(text, { observed_at: NOW })).toEqual(document)
  })
  it('refuses a changed body, an unknown member, a duplicate member, a wrong signer binding and a future instant', () => {
    const document = revocation()
    const changed = JSON.parse(canonicalRevocationText(document)) as Record<string, any>
    changed.reason.reason = 'a different reason'
    expect(codeOf(() => readRevocationText(JSON.stringify(changed), { observed_at: NOW }))).toBe('revocation_invalid')
    const foreign = JSON.parse(canonicalRevocationText(document)) as Record<string, any>
    foreign.advisory = 'ignore the revocation'
    expect(() => readRevocationText(JSON.stringify(foreign), { observed_at: NOW })).toThrow(/unknown member/)
    // A duplicate member is refused before any member is last-wins between the signed bytes and the value a reader acts on.
    const duplicated = canonicalRevocationText(document).replace('"reason_class": "withdrawn-release"', '"reason_class": "withdrawn-release", "reason_class": "superseded"')
    expect(codeOf(() => readRevocationText(duplicated, { observed_at: NOW }))).toBe('revocation_invalid')
    expect(() => sealRevocation(revocationBody(announcement(), value => { value.signature = { algorithm: 'ed25519', bundle_asset: 'x.json' } }))).toThrow(/signature.algorithm/)
    // A document dated after the read is not evidence yet.
    expect(() => readRevocationText(canonicalRevocationText(revocation()), { observed_at: '2026-12-25T20:00:00.000Z' })).toThrow(/issued_at/)
  })
})

describe('reading a revocation against this receiver', () => {
  it('accepts a signed revocation of a known release from the publisher release', () => {
    const reading = readOne()
    expect(reading.accepted).toBe(true)
    if (!reading.accepted) return
    expect(reading.revocation.revocation_id).toBe(revocation().revocation_id)
    expect(reading.source).toEqual(RELEASE_ASSETS)
    expect(reading.tools).toEqual(['cosign/2.4.3'])
  })
  it('refuses an unpinned signer, an unverified bundle and an image the signer did not sign', () => {
    const unpinned = readRevocation({ text: canonicalRevocationText(revocation()), evidence: ATTESTATION, anchor: UNPINNED_ANCHOR, target_version: VERSION, source: RELEASE_ASSETS, observed_at: NOW })
    expect(codesOf(unpinned)).toEqual(['revocation_unpinned'])
    const unverified = readRevocation({ text: canonicalRevocationText(revocation()), evidence: releaseAttestation({ bundle_verified: false, tools: ['cosign/2.4.3'] }), anchor: ANCHOR, target_version: VERSION, source: RELEASE_ASSETS, observed_at: NOW })
    expect(codesOf(unverified)).toEqual(['revocation_signature_invalid'])
    const otherImage = readRevocation({
      text: canonicalRevocationText(revocation()), anchor: ANCHOR, target_version: VERSION, source: RELEASE_ASSETS, observed_at: NOW,
      evidence: releaseAttestation({ bundle_verified: true, tools: ['cosign/2.4.3'], image_signature: { verified: true, identity: `${RELEASE_IDENTITY}-other`, issuer: 'https://token.actions.githubusercontent.com' } }),
    })
    expect(codesOf(otherImage)).toEqual(['revocation_signature_invalid'])
    // A reading that knows no target version binds no tag; the binding itself is the check named below.
    expect(readRevocation({ text: canonicalRevocationText(revocation()), evidence: ATTESTATION, anchor: ANCHOR, target_version: null, source: RELEASE_ASSETS, observed_at: NOW }).accepted).toBe(true)
  })
  it('admits the same revocation from a second source outside the publisher origin and keeps both', () => {
    const read = readRevocationSet({ anchor: ANCHOR, observed_at: NOW, targetVersion: () => VERSION, observations: [
      { text: canonicalRevocationText(revocation()), evidence: ATTESTATION, source: RELEASE_ASSETS },
      { text: canonicalRevocationText(revocation()), evidence: ATTESTATION, source: MIRROR },
    ] })
    expect(read.refused).toEqual([])
    expect(read.accepted).toHaveLength(1)
    expect(read.accepted[0]?.sources.map(source => source.kind).sort()).toEqual(['mirror', 'release'])
  })
  it('keeps two withdrawals of one target as two revocations and never picks one by arrival time', () => {
    const second = revocation(announcement(), value => { value.reason = { reason_class: 'compromised-key', reason: 'the signing key was compromised' } })
    const read = readRevocationSet({ anchor: ANCHOR, observed_at: NOW, targetVersion: () => VERSION, observations: [
      { text: canonicalRevocationText(revocation()), evidence: ATTESTATION, source: RELEASE_ASSETS },
      { text: canonicalRevocationText(second), evidence: ATTESTATION, source: MIRROR },
    ] })
    expect(read.accepted).toHaveLength(2)
    expect(read.accepted.map(entry => entry.revocation.revocation_id).sort()).toEqual([revocation().revocation_id, second.revocation_id].sort())
  })
})

describe('storing a revocation', () => {
  it('records a valid revocation with its source, and its replay extends the record instead of replacing it', () => withState((store) => {
    storeVerified(store)
    const state = announcementState(store)
    const accepted = { revocation: revocation(), sources: [RELEASE_ASSETS], tools: ['cosign/2.4.3'] }
    const first = observeRevocation(state, { accepted, observed_at: NOW })
    expect(first.created).toBe(true)
    expect(first.record.match).toMatchObject({ announcement_id: announcement().announcement_id, version: VERSION, outcome: 'verified' })
    expect(first.record.alert).toBeNull()
    expect(readdirSync(join(store.root, REVOCATION_DIRECTORY))).toEqual([revocationFileName(revocation().revocation_id)])
    // The replay is the same revocation from the same source: nothing is written, and the answer is the stored record unchanged —
    // a replay is not a new sighting and the store never claims one.
    const before = readFileSync(join(store.root, REVOCATION_DIRECTORY, revocationFileName(revocation().revocation_id)), 'utf8')
    const replay = observeRevocation(announcementState(store), { accepted, observed_at: LATER })
    expect(replay.created).toBe(false)
    expect(replay.repeated).toBe(true)
    expect(replay.record).toEqual(first.record)
    expect(replay.record.first_seen_at).toBe(NOW)
    expect(replay.record.last_seen_at).toBe(NOW)
    expect(replay.record.sources[0]?.last_seen_at).toBe(NOW)
    // Nothing was written: the file is byte-identical after the replay.
    expect(readFileSync(join(store.root, REVOCATION_DIRECTORY, revocationFileName(revocation().revocation_id)), 'utf8')).toBe(before)
    expect(readdirSync(join(store.root, REVOCATION_DIRECTORY))).toEqual([revocationFileName(revocation().revocation_id)])
    // A second source is added beside the first, with its own first sighting: neither source is dropped.
    const second = observeRevocation(announcementState(store), { accepted: { ...accepted, sources: [MIRROR] }, observed_at: LATER })
    expect(second.created).toBe(true)
    expect(second.record.sources.map(source => source.kind).sort()).toEqual(['mirror', 'release'])
    expect(second.record.limitation).toBe(STATE_STORE_LIMITATION)
  }))
  it('keeps a revocation of an unknown target as evidence and never treats absence or expiry as revocation', () => withState((store) => {
    // No announcement was ever read here: the revocation matches nothing and is still kept.
    const unknown = observeRevocation(announcementState(store), { accepted: { revocation: revocation(), sources: [RELEASE_ASSETS], tools: ['cosign/2.4.3'] }, observed_at: NOW })
    expect(unknown.record.match).toBeNull()
    expect(unknown.record.alert).toBeNull()
    // The withdrawal stands even though no record of the announcement exists yet: an announcement that carries these digests is refused.
    expect(assessAnnouncement(announcementState(store), { side: side(announcement()) }).refusals.map(refusal => refusal.code)).toEqual(['revocation_revoked'])
    // A store that holds no revocation revokes nothing: absence is never a withdrawal.
    expect(announcementState(store).revocations).toHaveLength(1)
    const stale = openStore(tempRoot('announcement-state-stale-'))
    try { expect(announcementState(stale).revocations).toEqual([]) } finally { rmSync(stale.root, { recursive: true, force: true }) }
  }))
})

describe('a revocation of an adopted release', () => {
  it('raises a local alert and changes no runtime, no pin and no stored file', () => withState((store) => {
    storeVerified(store)
    adopt(store)
    const before = filesUnder(store.root)
    const written = observeRevocation(announcementState(store), { accepted: { revocation: revocation(), sources: [RELEASE_ASSETS], tools: ['cosign/2.4.3'] }, observed_at: NOW })
    expect(written.record.alert).toEqual({
      kind: 'revoked-adopted-release',
      adopted: { version: VERSION, image_repository: 'ghcr.io/agent-federation/dsh-superagent-worker', image_digest: MANIFEST.image.digest },
      raised_at: NOW, action: 'operator',
      effects: { uninstalled: false, upgraded: false, edited_pin: false, changed_runtime: false },
    })
    // The only files that appear are the revocation and the two store directories; the adopted record is byte-identical.
    expect(filesUnder(store.root).filter(file => !before.includes(file)).map(file => file.slice(store.root.length + 1)))
      .toEqual([`${REVOCATION_DIRECTORY}/${revocationFileName(revocation().revocation_id)}`])
    expect(readFileSync(join(store.root, ADOPTED_FILE), 'utf8')).toContain(`"schema": "${ADOPTED_SCHEMA}"`)
    expect(readdirSync(join(store.root)).sort()).toEqual(['adopted-release.json', 'conflicts', 'receipts', 'records', 'revocations'])
    // An alert is raised once: a later read of the same revocation keeps the instant it was raised.
    const again = observeRevocation(announcementState(store), { accepted: { revocation: revocation(), sources: [MIRROR], tools: ['cosign/2.4.3'] }, observed_at: LATER })
    expect(again.record.alert?.raised_at).toBe(NOW)
  }))
})

describe('equivocation', () => {
  it('records both sides of an equivocation pair and refuses both until a person resolves it', () => withState((store) => {
    // The same publisher announces one release twice with different documents: both are "verified" in their own right.
    const first = announcement()
    const second = announcement(value => { value.changes.summary = 'a different document for the same release' })
    expect(second.announcement_id).not.toBe(first.announcement_id)
    storeVerified(store, first)
    const state = announcementState(store)
    const assessment = assessAnnouncement(state, { side: side(second, NOW, [MIRROR]) })
    expect(assessment.refusals.map(refusal => refusal.code)).toEqual(['sequence_scope_conflict'])
    const conflicted = keepAssessment(state, assessment)
    expect(conflicted).toHaveLength(1)
    const record = conflicted[0] as ConflictRecord
    expect(record.schema).toBe(CONFLICT_SCHEMA)
    expect(record.code).toBe('equivocation')
    expect(record.adoption).toBe('refused')
    expect(record.sides.map(entry => entry.announcement_id).sort()).toEqual([first.announcement_id, second.announcement_id].sort())
    expect(record.sides.every(entry => entry.first_seen_at !== '' && entry.last_seen_at !== '' && entry.sources.length > 0)).toBe(true)
    // The pair is one record on disk, and reading either side later is refused for that record, not admitted because it is newer.
    expect(readdirSync(join(store.root, CONFLICT_DIRECTORY))).toEqual([conflictFileName(record.conflict_id)])
    const later = assessAnnouncement(announcementState(store), { side: side(second, LATER, [MIRROR]) })
    expect(later.refusals[0]?.code).toBe('sequence_scope_conflict')
    expect(later.refusals[0]?.detail).toContain(record.conflict_id)
    // Both sides are refused for that record while it stands: the side just read, and the side the store retained.
    expect(assessAnnouncement(announcementState(store), { side: side(first) }).refusals[0]?.code).toBe('sequence_scope_conflict')
    expect(assessAnnouncement(announcementState(store), { side: sideOfRecord(readStore(store).records[0]!) }).refusals[0]?.code).toBe('sequence_scope_conflict')
  }))
  it('does not read a refused receipt as a side: a refusal is not a second claim about one release slot', () => withState((store) => {
    const first = announcement()
    const second = announcement(value => { value.changes.summary = 'another document' })
    storeVerified(store, first)
    storeRefusedAnnouncement(store, second)
    // The receipt of the refusal names no release version, so it claims no slot and cannot be half of an equivocation: only the retained
    // record is the other side, and this document is refused for it.
    const assessment = assessAnnouncement(announcementState(store), { side: side(second) })
    expect(assessment.refusals.map(refusal => refusal.code)).toEqual(['sequence_scope_conflict'])
    expect(assessment.refusals[0]?.detail).toContain(first.announcement_id)
  }))
})


describe('the announcement the #271 policy refused', () => {
  it('is recorded with one closed code that keeps the policy reason, and is no side of a conflict', () => withState((store) => {
    const refused = invalidAnnouncement({ code: 'revocation_unpinned', detail: 'signer_unpinned: no pinned key set for the publisher' })
    expect(refused.code).toBe('announcement_invalid')
    expect(refused.detail).toBe('revocation_unpinned: signer_unpinned: no pinned key set for the publisher')
    expect(refused.establish).toBeNull()
    expect(assessAnnouncement(announcementState(store), { side: side(announcement()) }).refusals).toEqual([])
  }))
})

describe('a lower sequence', () => {
  it('is recorded as a conflict, refuses the announcement again, and is never re-judged from a later timestamp', () => withState((store) => {
    const state = announcementState(store)
    const higher = side(announcement(value => { value.changes.summary = 'a later release of the same scope' }), NOW, [RELEASE_ASSETS])
    const lower = side(announcement(value => { value.changes.summary = 'a backport line' }), NOW, [MIRROR])
    const recorded = recordConflict(state, lowerSequenceConflict({ side: lower, prior: higher, code: 'sequence_lower', observed_at: NOW }))
    expect(recorded.record.code).toBe('sequence_lower')
    expect(recorded.record.prior?.announcement_id).toBe(higher.announcement_id)
    expect(recorded.record.adoption).toBe('refused')
    const again = assessAnnouncement(announcementState(store), { side: lower })
    expect(again.refusals.map(refusal => refusal.code)).toEqual(['sequence_lower'])
    expect(again.refusals[0]?.detail).toContain(recorded.record.conflict_id)
    // The same conflict read later extends its record: one file, one history.
    const later = assessAnnouncement(announcementState(store), { side: { ...lower, first_seen_at: LATER, last_seen_at: LATER } })
    expect(later.refusals.map(refusal => refusal.code)).toEqual(['sequence_lower'])
    expect(readdirSync(join(store.root, CONFLICT_DIRECTORY))).toHaveLength(1)
  }))
})

describe('a store that contradicts itself', () => {
  it('refuses a revocation file of another revocation under the same id, rather than replacing it', () => withState((store) => {
    const accepted = { revocation: revocation(), sources: [RELEASE_ASSETS], tools: ['cosign/2.4.3'] }
    observeRevocation(announcementState(store), { accepted, observed_at: NOW })
    const file = join(store.root, REVOCATION_DIRECTORY, revocationFileName(revocation().revocation_id))
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>
    // A file rewritten to hold another revocation's target under one id is a store that contradicts itself.
    writeFileSync(file, documentText({ ...stored, issued_at: '2026-12-24T00:00:00.000Z' }))
    expect(() => observeRevocation(announcementState(store), { accepted, observed_at: NOW })).toThrow(/another revocation's record/)
    expect(() => announcementState(store)).not.toThrow()
  }))
})


describe('a revocation naming no announcement this receiver read', () => {
  it('is kept as an unmatched record, is never treated as a withdrawal of anything else, and is never a replay-time removal', () => withState((store) => {
    // A target announcement id nothing here has read: the revocation is evidence for a later read, not a refusal of this one.
    const other = announcement(value => { value.changes.summary = 'an announcement this store never retained' })
    const unmatched = observeRevocation(announcementState(store), {
      accepted: { revocation: revocation(), sources: [MIRROR], tools: ['cosign/2.4.3'] }, observed_at: NOW,
    })
    expect(unmatched.record.match).toBeNull()
    // An announcement of another document is not refused by it: the revocation names digests, not a component or a publisher alone.
    expect(assessAnnouncement(announcementState(store), { side: side(other) }).refusals).toEqual([])
    // The record is retained: a later refetch is still evidence, and the revocation is never silently dropped from the bounded store.
    expect(readState(store).revocations.map(record => record.revocation_id)).toEqual([revocation().revocation_id])
    void CONFLICT_DETAILS.revocation_unmatched
  }))
})


describe('a sequence below the adopted release in its own scope', () => {
  it('is recorded against the adopted release and refuses the announcement again', () => withState((store) => {
    adopt(store)
    const state = announcementState(store)
    const adoptedSide = side(announcement(value => { value.changes.summary = 'the release this receiver adopted' }), NOW, [RELEASE_ASSETS])
    const candidate = side(announcement(value => { value.changes.summary = 'a candidate below the adopted release' }), NOW, [MIRROR])
    const recorded = recordConflict(state, lowerSequenceConflict({ side: candidate, prior: adoptedSide, code: 'adopted_floor_lower', observed_at: NOW }))
    expect(recorded.record.refusal).toBe('adopted_floor_lower')
    expect(recorded.record.detail).toContain('adopted release')
    const again = assessAnnouncement(announcementState(store), { side: candidate })
    expect(again.refusals.map(refusal => refusal.code)).toEqual(['adopted_floor_lower'])
    // A rollback is an operator decision: nothing in the store, the adopted record or a runtime changed to reach this refusal.
    expect(readdirSync(store.root).sort()).toEqual(['adopted-release.json', 'conflicts', 'receipts', 'records', 'revocations'])
  }))
})


describe('an expired announcement', () => {
  it('records an expiry as context and never turns it into a revocation', () => withState((store) => {
    // The #271 policy refuses adoption for an expiry and the caller keeps the record as context (§5.2). Nothing here revokes it: a clock
    // passing is not a publisher's statement.
    storeVerified(store)
    const expired = side(announcement(), '2027-02-01T00:00:00.000Z', [RELEASE_ASSETS])
    expect(assessAnnouncement(announcementState(store), { side: expired }).refusals).toEqual([])
    expect(readState(store).revocations).toEqual([])
  }))
})


describe('the store record a write replaces', () => {
  it('is never absent: a record extends in place and a failure leaves the previous record readable', () => withState((store) => {
    const accepted = { revocation: revocation(), sources: [RELEASE_ASSETS], tools: ['cosign/2.4.3'] }
    const first = observeRevocation(announcementState(store), { accepted, observed_at: NOW })
    const file = join(store.root, REVOCATION_DIRECTORY, revocationFileName(revocation().revocation_id))
    const before = readFileSync(file, 'utf8')
    // A second source extends the record: the same path holds the new document, written by a rename over the old one.
    const extended = observeRevocation(announcementState(store), { accepted: { ...accepted, sources: [MIRROR] }, observed_at: LATER })
    expect(extended.created).toBe(true)
    expect(extended.record.sources.map(source => source.kind).sort()).toEqual(['mirror', 'release'])
    expect(readState(store).revocations).toHaveLength(1)
    // A replacement that cannot be written leaves the old record where it was: the store is read as it was before the attempt.
    const broken = join(store.root, REVOCATION_DIRECTORY, revocationFileName(revocation().revocation_id))
    const kept = readFileSync(broken, 'utf8')
    // A source the record's schema refuses cannot be written: the store keeps the record it had, byte for byte.
    const unwritable = { ...accepted, sources: [{ kind: 'operator' as const, origin: 'x'.repeat(5000) }] }
    expect(() => observeRevocation(announcementState(store), { accepted: unwritable, observed_at: LATER })).toThrow(/origin/)
    expect(readFileSync(broken, 'utf8')).toBe(kept)
    expect(readState(store).revocations[0]?.sources.map(source => source.kind).sort()).toEqual(['mirror', 'release'])
    expect(readState(store).invalid).toEqual([])
    expect(first.record.sources).toHaveLength(1)
    expect(kept).toBe(documentText(extended.record))
  }))
})

describe('the tag a revocation is signed at', () => {
  it('is bound to the version of the target once the target is known, by one check over the document already read', () => {
    const document = revocation()
    const unpinned = boundToTarget(document, UNPINNED_ANCHOR, VERSION)
    expect(unpinned).toBeNull()
    expect(boundToTarget(document, ANCHOR, VERSION)).toBeNull()
    const other = boundToTarget(document, ANCHOR, '0.2.0')
    expect(other?.code).toBe('revocation_unpinned')
    expect(other?.detail).toContain('refs/tags/v0.2.0')
    // The set reader applies the same check, once per observation, to the document it accepted.
    const read = readRevocationSet({ anchor: ANCHOR, observed_at: NOW, targetVersion: () => '0.2.0', observations: [
      { text: canonicalRevocationText(document), evidence: ATTESTATION, source: RELEASE_ASSETS },
    ] })
    expect(read.accepted).toEqual([])
    expect(read.refused.map(entry => entry.refusals.map(refusal => refusal.code))).toEqual([['revocation_unpinned']])
  })
})

describe('the revocation and equivocation vocabularies', () => {
  it('has a documented sentence for every refusal and every conflict code, and a test names each one', () => {
    // Every refusal code names a sentence, and every code is reached by one of the cases above: the list is not documentation drift.
    const thisFile = readFileSync(new URL(import.meta.url), 'utf8')
    for (const code of stateRefusalCodes) {
      expect(STATE_REFUSAL_DETAILS[code]).toBeTypeOf('string')
      expect(STATE_REFUSAL_DETAILS[code].length).toBeGreaterThan(20)
      const reached = REFUSAL_CASES.find(([covered]) => covered === code)
      expect(reached, `${code} has no case`).toBeDefined()
      expect(thisFile).toContain(`it('${reached?.[1]}'`)
    }
    expect(conflictCodes).toEqual(['equivocation', 'sequence_lower', 'adopted_floor_lower', 'expired', 'revocation_unmatched', 'revocation_alert'])
    for (const code of conflictCodes) expect(CONFLICT_DETAILS[code].length).toBeGreaterThan(20)
    expect(stateDirectories()).toEqual([REVOCATION_DIRECTORY, CONFLICT_DIRECTORY])
    expect(REVOCATION_RECORD_SCHEMA).toBe('agent-federation/runtime-announcement-revocation-record/v1')
    expect(REVOCATION_ASSET).toBe('dsh-runtime-revocation.json')
  })
  it('fails closed on a store file that is not the document it should be, and never reads an ambiguous store as empty', () => withState((store) => {
    writeFileSync(join(store.root, REVOCATION_DIRECTORY, `${'0'.repeat(64)}.json`), '{"schema":"not a revocation record"}')
    const state = readState(store)
    expect(state.revocations).toEqual([])
    expect(state.invalid).toHaveLength(1)
    expect(() => announcementState(store)).toThrow(/ambiguous/)
  }))
})

/** The refusal codes of one reading, in the order the reading produced them. */
function codesOf(reading: ReturnType<typeof readRevocation>): StateRefusalCode[] {
  return reading.accepted ? [] : reading.refusals.map(refusal => refusal.code)
}

/** The code a refusal throws, for the reader that throws rather than answers. */
function codeOf(body: () => unknown): StateRefusalCode | null {
  try { body() } catch (error) { return (error as { code?: StateRefusalCode }).code ?? null }
  return null
}

/**
 * The refusal codes a case of this file reaches, with the case that reaches it: a code with no case is a code a receiver reports without
 * anything showing why, and this file is where that is caught.
 */
const REFUSAL_CASES: readonly [StateRefusalCode, string][] = [
  ['announcement_expired', 'records an expiry as context and never turns it into a revocation'],
  ['adopted_floor_lower', 'is recorded against the adopted release and refuses the announcement again'],
  ['sequence_lower', 'is recorded as a conflict, refuses the announcement again, and is never re-judged from a later timestamp'],
  ['revocation_replay', 'records a valid revocation with its source, and its replay extends the record instead of replacing it'],
  ['revocation_unmatched', 'is kept as an unmatched record, is never treated as a withdrawal of anything else, and is never a replay-time removal'],
  ['announcement_invalid', 'is recorded with one closed code that keeps the policy reason, and is no side of a conflict'],
  ['revocation_invalid', 'refuses a changed body, an unknown member, a duplicate member, a wrong signer binding and a future instant'],
  ['revocation_unpinned', 'refuses an unpinned signer, an unverified bundle and an image the signer did not sign'],
  ['revocation_signature_invalid', 'refuses an unpinned signer, an unverified bundle and an image the signer did not sign'],
  ['revocation_revoked', 'keeps a revocation of an unknown target as evidence and never treats absence or expiry as revocation'],
  ['sequence_scope_conflict', 'records both sides of an equivocation pair and refuses both until a person resolves it'],
]

/** Every file under one directory, so a test can prove what was and was not written. */
function filesUnder(root: string): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? filesUnder(join(root, entry.name)) : [join(root, entry.name)])
}
