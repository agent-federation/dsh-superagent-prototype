/**
 * The receiver's verification policy of design record 024 (issue #271): a valid announcement verified against its signed release
 * artifacts, and every named refusal. The valid vector is an announcement built to match a manifest produced by the repository's own
 * generator, so the digest and image bindings are real bytes rather than literals; the negative cases are that announcement with exactly
 * one difference. Nothing here touches the network, a file or an image.
 */
import { generateKeyPairSync, sign as signBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  ANNOUNCEMENT_BUNDLE_ASSET, ANNOUNCEMENT_DESIGN_RECORD, ANNOUNCEMENT_SCHEMA, announcementSignedBytes, canonicalAnnouncementText,
  sealAnnouncement, type RuntimeAnnouncement,
} from '../src/release/announcement.ts'
import {
  releaseWorkflowIdentity, verifyAnnouncement,
  type AnnouncementEvidence, type AnnouncementPolicyRefusalCode, type AnnouncementReading, type AnnouncementTrustAnchor, type ReceiverFacts,
} from '../src/release/announcement-policy.ts'
import {
  MANIFEST_BUNDLE_ASSET, MANIFEST_SIGNED_ASSET, canonicalManifestText, manifestBytesDigest, manifestSignatureBytes, parseManifest, type ReleaseManifest,
} from '../src/release/manifest.ts'
import { readPin, type Pin } from '../src/federation/trust.ts'
import { releaseManifest } from '../scripts/release-manifest.ts'
import { COMMIT, DIGEST, IDENTITY, IMAGE } from './fixtures/release/manifest.ts'

const REPOSITORY = 'agent-federation/dsh-superagent-prototype'
const WORKFLOW = '.github/workflows/release.yml'
const VERSION = '0.3.0'
const OBSERVED = '2026-12-25T20:30:00.000Z'

/** The release manifest the repository's generator writes for the vector, read back through the strict reader. */
const manifest: ReleaseManifest = parseManifest(releaseManifest({
  version: VERSION, channel: 'production', sequence: 5, sha: COMMIT, tag: `v${VERSION}`, ref: `refs/tags/v${VERSION}`, sourceRef: 'refs/heads/main',
  image: IMAGE, digest: DIGEST, baseImage: `docker.io/library/node@sha256:${'b2'.repeat(32)}`, identity: IDENTITY,
  repository: REPOSITORY, runId: 1, runAttempt: 1, workflowRevision: COMMIT,
  lockfileDigest: `sha256:${'c3'.repeat(32)}`, publishedAt: '2026-12-24T06:00:00.000Z',
}))
/** The signed asset's bytes: what the bundle covers and what `manifest_digest` is computed over. */
const signedBytes = (): Buffer => manifestSignatureBytes(manifest)
const SIGNED = signedBytes()
const MANIFEST_DIGEST = manifestBytesDigest(SIGNED)

/** The certificate identity the release workflow of this repository carries at this version's tag. */
const RELEASE_IDENTITY = releaseWorkflowIdentity(REPOSITORY, WORKFLOW, VERSION)

/** The announcement body that announces exactly this release, before it is sealed with its id. */
function announcementBody(change: (value: Record<string, any>) => void = () => {}): Record<string, any> {
  const body: Record<string, any> = {
    schema: ANNOUNCEMENT_SCHEMA,
    design_record: ANNOUNCEMENT_DESIGN_RECORD,
    publisher: {
      participant_id: 'participant:agent-federation/superagent-c3',
      runtime_instance_id: 'runtime:c3:agent-life:superagent-c3-dev:2026-12-25',
      identity_version_id: null,
    },
    signer: { kind: 'release-workflow', identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com', key_id: null },
    release: {
      component: 'dsh-superagent-worker',
      image_repository: 'ghcr.io/agent-federation/dsh-superagent-worker',
      version: VERSION,
      source_repository: REPOSITORY,
      source_commit: COMMIT,
      manifest_digest: MANIFEST_DIGEST,
      image_digest: manifest.image.digest,
      release_sequence: manifest.release_sequence,
      sequence_scope: 'repository-release-history',
    },
    requires: { dsh: manifest.dsh, node: manifest.node, broker_protocol: manifest.broker_protocol, platform: [manifest.platform] },
    protocol_declarations: { uia: null, pap: 'pap/0.2', fer: 'fer.mvp/0' },
    changes: {
      summary: 'Signed review-engine image; admission/digest plumbing; review runtime slices.',
      highlights: ['review-engine image is built, signed and pinned by digest'],
      change_classes: ['runtime', 'security', 'review', 'docs'],
    },
    migration: {
      required: true,
      state_schema: 'unchanged',
      operator_actions: ['update the Worker image digest in cordis.patch.yml', 'restart the instance during a no-ticket window'],
      configuration_changes: [],
    },
    rollback: { candidate_version: '0.2.0', candidate_image_digest: `sha256:${'b7'.repeat(32)}`, candidate_sequence: 4, notes: 'The receiver confirms this digest against its own adopted history.' },
    issued_at: '2026-12-25T20:00:00.000Z',
    expires_at: '2027-01-25T00:00:00.000Z',
    evidence: {
      manifest_asset: 'dsh-runtime-release.json',
      manifest_signed_asset: MANIFEST_SIGNED_ASSET,
      manifest_bundle_asset: MANIFEST_BUNDLE_ASSET,
      announcement_bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET,
      release_assets_base: `https://github.com/${REPOSITORY}/releases/download/v${VERSION}/`,
    },
    signature: { algorithm: 'sigstore-keyless', bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET },
  }
  change(body)
  return body
}

/** One sealed announcement: the document a publisher signs and a receiver reads. */
const announcement = (change: (value: Record<string, any>) => void = () => {}): RuntimeAnnouncement => sealAnnouncement(announcementBody(change))

/** What a receiver's own tools observed for the valid release: both bundles verified over the bytes they cover. */
function evidence(change: Partial<AnnouncementEvidence> = {}): AnnouncementEvidence {
  return {
    manifest: { asset: 'dsh-runtime-release.json', text: canonicalManifestText(manifest) },
    signed_manifest: { asset: MANIFEST_SIGNED_ASSET, base64: SIGNED.toString('base64') },
    manifest_bundle: { asset: MANIFEST_BUNDLE_ASSET, verified: true },
    announcement_bundle: { asset: ANNOUNCEMENT_BUNDLE_ASSET, verified: true },
    image_signature: { verified: true, identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com' },
    tools: ['cosign/2.4.3'],
    ...change,
  }
}

/** The release workflow anchor of this repository. */
const ANCHOR: AnnouncementTrustAnchor = { release_workflow: { repository: REPOSITORY, workflow: WORKFLOW }, participant_pins: {} }

/** A receiver on the v1 defaults that has verified nothing yet. */
const RECEIVER: ReceiverFacts = {
  observed_at: OBSERVED,
  platform: 'linux/amd64',
  node_version: '26.15.1',
  dsh_version: '0.3.0-rc.4',
  broker_protocol: '2',
  verified_records: [],
  adopted: null,
}

/** The refusal codes of one reading, or an empty list for a verified one. */
const codes = (reading: AnnouncementReading): AnnouncementPolicyRefusalCode[] => reading.verified ? [] : reading.refusals.map(refusal => refusal.code)

/** Reads the valid announcement against the given evidence, anchor and receiver. */
const read = (options: { announcement?: string, evidence?: AnnouncementEvidence, anchor?: AnnouncementTrustAnchor, receiver?: Partial<ReceiverFacts> } = {}): AnnouncementReading =>
  verifyAnnouncement({
    announcement: options.announcement ?? canonicalAnnouncementText(announcement()),
    evidence: options.evidence ?? evidence(),
    anchor: options.anchor ?? ANCHOR,
    receiver: { ...RECEIVER, ...options.receiver },
  })

describe('a valid announcement', () => {
  it('verifies against its signed release artifacts and reports the verified facts', () => {
    const reading = read()
    expect(reading.verified).toBe(true)
    if (!reading.verified) throw new Error('the valid announcement was refused')
    expect(reading.facts.verification).toBe('announcement-signature+release-manifest')
    expect(reading.facts.signer).toEqual({ kind: 'release-workflow', identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com', key_id: null })
    expect(reading.facts.manifest_digest).toBe(MANIFEST_DIGEST)
    expect(reading.facts.image_digest).toBe(manifest.image.digest)
    expect(reading.facts.image_repository).toBe('ghcr.io/agent-federation/dsh-superagent-worker')
    // The compatibility a receipt reports is the manifest's own, never the announcement's projection of it.
    expect(reading.facts.compatibility).toEqual({ dsh: manifest.dsh, node: manifest.node, broker_protocol: manifest.broker_protocol, platform: manifest.platform })
    expect(reading.facts.tools).toEqual(['cosign/2.4.3'])
    expect(reading.expired).toBe(false)
  })

  it('never turns the claims into verified facts: the receipt reads them from the document, not from a check', () => {
    const reading = read({ announcement: canonicalAnnouncementText(announcement(value => { value.changes.summary = 'A summary nobody verified'; value.migration.operator_actions = ['run a script from the changelog'] })) })
    expect(reading.verified).toBe(true)
    if (!reading.verified) throw new Error('refused')
    // Nothing in the verified facts is prose: the fields are digests, ranges, a sequence, a signer and tools.
    expect(Object.keys(reading.facts)).toEqual(['verification', 'signer', 'verified_at', 'tools', 'manifest_digest', 'image_repository', 'image_digest', 'compatibility', 'release_sequence', 'sequence_scope', 'floor'])
    expect(JSON.stringify(reading.facts)).not.toContain('A summary nobody verified')
    expect(JSON.stringify(reading.facts)).not.toContain('run a script from the changelog')
  })

  it('reports its floor when the receiver already verified an earlier release in the same scope', () => {
    const reading = read({ receiver: { verified_records: [{ announcement_id: `sha256:${'11'.repeat(32)}`, publisher: 'participant:agent-federation/superagent-c3', component: 'dsh-superagent-worker', version: '0.2.0', manifest_digest: `sha256:${'22'.repeat(32)}`, image_digest: `sha256:${'33'.repeat(32)}`, release_sequence: 4, sequence_scope: 'repository-release-history', outcome: 'verified', verified_at: '2026-12-20T00:00:00.000Z' }] } })
    expect(reading.verified).toBe(true)
    if (!reading.verified) throw new Error('refused')
    expect(reading.facts.floor).toEqual([{ scope: 'repository-release-history', sequence: 4, source: 'verified-record' }])
  })

  it('reads the announcement through the schema reader: a document the schema refuses is announcement_invalid with its own code', () => {
    // Sealed over the vector, then edited: the text a reader gets no longer carries a well-framed digest.
    const reading = read({ announcement: canonicalAnnouncementText(announcement()).replace(MANIFEST_DIGEST, 'not-a-digest') })
    expect(codes(reading)).toEqual(['announcement_invalid'])
    if (reading.verified) throw new Error('accepted')
    expect(reading.refusals[0]?.detail).toMatch(/^manifest_digest_unframed:/)
    expect(reading.announcement).toBeNull()
  })
})

describe('the signer anchor', () => {
  it('refuses a release-workflow signer while the release identity is unpinned', () => {
    expect(codes(read({ anchor: { release_workflow: null, participant_pins: {} } }))).toContain('signer_unpinned')
  })
  it('refuses another workflow file, another tag and another repository under the pinned anchor', () => {
    expect(codes(read({ announcement: canonicalAnnouncementText(announcement(value => {
      value.signer.identity = releaseWorkflowIdentity(REPOSITORY, '.github/workflows/signing-rehearsal.yml', VERSION)
    })) }))).toContain('signer_mismatch')
    expect(codes(read({ announcement: canonicalAnnouncementText(announcement(value => {
      value.release.source_repository = 'agent-federation/dsh-superagent-prototype-mirror'
      value.signer.identity = releaseWorkflowIdentity('agent-federation/dsh-superagent-prototype-mirror', WORKFLOW, VERSION)
    })) }))).toContain('signer_mismatch')
  })
  it('refuses when the announcement’s own bundle did not verify', () => {
    const reading = read({ evidence: evidence({ announcement_bundle: { asset: ANNOUNCEMENT_BUNDLE_ASSET, verified: false } }) })
    expect(codes(reading)).toEqual(['bundle_unverified'])
  })
  it('refuses an image signature by another identity or issuer', () => {
    expect(codes(read({ evidence: evidence({ image_signature: { verified: true, identity: IDENTITY.replace('v0.3.0', 'v0.3.1'), issuer: 'https://token.actions.githubusercontent.com' } }) }))).toContain('image_signature_invalid')
    expect(codes(read({ evidence: evidence({ image_signature: { verified: true, identity: RELEASE_IDENTITY, issuer: 'https://example.com' } }) }))).toContain('issuer_mismatch')
    expect(codes(read({ evidence: evidence({ image_signature: { verified: false, identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com' } }) }))).toContain('image_signature_invalid')
  })
})

describe('the digest and manifest bindings', () => {
  it('refuses a manifest digest that does not cover the signed bytes', () => {
    const other = Buffer.from('{"tampered":true}')
    const reading = read({ evidence: evidence({ signed_manifest: { asset: MANIFEST_SIGNED_ASSET, base64: other.toString('base64') } }) })
    expect(codes(reading)).toContain('manifest_digest_mismatch')
    if (reading.verified) throw new Error('accepted')
    expect(reading.refusals[0]?.detail).toContain(MANIFEST_DIGEST)
  })
  it('refuses a readable manifest that is not the document the signed asset carries', () => {
    const edited = canonicalManifestText(manifest).replace(manifest.node, '>=26.0.0 <27.0.0')
    expect(codes(read({ evidence: evidence({ manifest: { asset: 'dsh-runtime-release.json', text: edited } }) }))).toContain('manifest_digest_mismatch')
  })
  it('refuses an image reference the manifest does not publish', () => {
    const reading = read({ announcement: canonicalAnnouncementText(announcement(value => { value.release.image_digest = `sha256:${'9'.repeat(64)}` })) })
    expect(codes(reading)).toContain('image_digest_mismatch')
    expect(codes(reading)).toContain('image_repository_mismatch')
  })
  it('refuses a release manifest whose own version, sequence, commit or component is not the announced one', () => {
    // The announcement projects the manifest, so each of these is the document disagreeing with the bytes it points at.
    expect(codes(read({ announcement: canonicalAnnouncementText(announcement(value => { value.release.release_sequence = 6 })) }))).toContain('projection_mismatch')
    expect(codes(read({ announcement: canonicalAnnouncementText(announcement(value => { value.release.source_commit = 'f'.repeat(40) })) }))).toContain('source_commit_mismatch')
  })
  it('refuses a manifest asset or bundle name the announcement does not name', () => {
    expect(codes(read({ evidence: evidence({ manifest: { asset: 'other.json', text: canonicalManifestText(manifest) } }) }))).toContain('manifest_asset_mismatch')
    expect(codes(read({ evidence: evidence({ manifest_bundle: { asset: 'other.sigstore.json', verified: true } }) }))).toContain('bundle_missing')
    expect(codes(read({ evidence: evidence({ manifest_bundle: { asset: MANIFEST_BUNDLE_ASSET, verified: false } }) }))).toContain('bundle_unverified')
  })
  it('refuses a readable manifest that is not a release manifest at all', () => {
    expect(codes(read({ evidence: evidence({ manifest: { asset: 'dsh-runtime-release.json', text: '{"manifest_version":"dsh-runtime-release/v9"}' } }) }))).toContain('manifest_invalid')
  })
})

describe('the compatibility the manifest declares', () => {
  it('checks the manifest’s own ranges, not the announcement’s copy of them', () => {
    // A receiver below the manifest's floor is refused even though the announcement repeats that floor: the manifest wins (§3.2).
    expect(codes(read({ receiver: { dsh_version: '0.2.9' } }))).toContain('dsh_incompatible')
    expect(codes(read({ receiver: { node_version: '26.14.0' } }))).toContain('node_incompatible')
    expect(codes(read({ receiver: { broker_protocol: '1' } }))).toContain('broker_incompatible')
    expect(codes(read({ receiver: { platform: 'linux/arm64' } }))).toContain('platform_incompatible')
  })
  it('refuses a weaker projection that would relax the manifest', () => {
    // A full range weaker than the manifest's is a projection the manifest does not support.
    const reading = read({ announcement: canonicalAnnouncementText(announcement(value => { value.requires.dsh = '>=0.0.1 <0.4.0' })) })
    expect(codes(reading)).toEqual(['projection_mismatch'])
  })
  it('refuses a platform requirement it cannot judge', () => {
    const reading = read({ announcement: canonicalAnnouncementText(announcement(value => { value.requires.platform = ['linux/amd64', 'linux/arm64'] })) })
    expect(codes(reading)).toContain('require_unknown_capability')
  })
})

describe('expiry is context, not a forgery', () => {
  it('refuses an expired announcement as an adoption ground and says why', () => {
    const reading = read({ receiver: { observed_at: '2027-02-01T00:00:00.000Z' } })
    expect(codes(reading)).toEqual(['announcement_expired'])
    if (reading.verified) throw new Error('accepted')
    expect(reading.expired).toBe(true)
  })
  it('still checks everything else, so an expired announcement with a wrong signer reports both reasons', () => {
    const reading = verifyAnnouncement({
      announcement: canonicalAnnouncementText(announcement()),
      evidence: evidence(),
      anchor: { release_workflow: null, participant_pins: {} },
      receiver: { ...RECEIVER, observed_at: '2027-02-01T00:00:00.000Z' },
    })
    expect(codes(reading)).toEqual(['signer_unpinned', 'announcement_expired'])
  })
})

describe('sequence, replay and conflict', () => {
  const record = (change: Partial<ReceiverFacts['verified_records'][number]> = {}) => ({
    announcement_id: announcement().announcement_id,
    publisher: 'participant:agent-federation/superagent-c3',
    component: 'dsh-superagent-worker',
    version: VERSION,
    manifest_digest: MANIFEST_DIGEST,
    image_digest: manifest.image.digest,
    release_sequence: manifest.release_sequence,
    sequence_scope: 'repository-release-history',
    outcome: 'verified' as const,
    verified_at: '2026-12-25T20:10:00.000Z',
    ...change,
  })

  it('de-duplicates a replay of the same announcement', () => {
    const reading = read({ receiver: { verified_records: [record()] } })
    expect(codes(reading)).toEqual(['sequence_duplicate'])
  })
  it('refuses a lower sequence in the same scope as the retained record', () => {
    const earlier = canonicalAnnouncementText(announcement(value => { value.release.release_sequence = 4 }))
    expect(codes(read({ announcement: earlier, receiver: { verified_records: [record()] } }))).toContain('sequence_lower')
  })
  it('refuses a lower sequence below the adopted release in the same scope', () => {
    const adopted = { component: 'dsh-superagent-worker', version: VERSION, image_repository: 'ghcr.io/agent-federation/dsh-superagent-worker', image_digest: manifest.image.digest, release_sequence: 7, sequence_scope: 'repository-release-history' }
    expect(codes(read({ receiver: { adopted } }))).toContain('adopted_floor_lower')
  })
  it('records a lower sequence in another scope as a conflict for a person, distinguishable from a same-scope downgrade', () => {
    const backport = canonicalAnnouncementText(announcement(value => { value.release.sequence_scope = 'hotfix-line' }))
    const adopted = { component: 'dsh-superagent-worker', version: VERSION, image_repository: 'ghcr.io/agent-federation/dsh-superagent-worker', image_digest: manifest.image.digest, release_sequence: 9, sequence_scope: 'repository-release-history' }
    expect(codes(read({ announcement: backport, receiver: { adopted } }))).toEqual(['sequence_scope_conflict'])
  })
  it('records an equivocation conflict: two documents for one version and sequence', () => {
    const other = canonicalAnnouncementText(announcement(value => { value.changes.summary = 'another document for the same release' }))
    const retained = record({ announcement_id: announcement().announcement_id, manifest_digest: MANIFEST_DIGEST })
    const reading = read({ announcement: other, receiver: { verified_records: [retained] } })
    expect(codes(reading)).toEqual(['sequence_scope_conflict'])
    if (reading.verified) throw new Error('accepted')
    expect(reading.refusals[0]?.detail).toContain('adopts neither')
  })
  it('reports every distinguishable reason at once rather than the first', () => {
    const reading = read({
      announcement: canonicalAnnouncementText(announcement(value => { value.requires.broker_protocol = '7' })),
      receiver: { broker_protocol: '1', verified_records: [record({ release_sequence: 9 })] },
    })
    expect(codes(reading)).toEqual(['projection_mismatch', 'broker_incompatible', 'sequence_lower'])
  })
})

describe('a participant-key signer', () => {
  /** One pinned citizen: an Ed25519 key pair, its 32 raw bytes in base64url, and a `federation-pin` that accepts it from 2026-12-01. */
  const keys = generateKeyPairSync('ed25519')
  const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url')
  const PIN: Pin = {
    schemaVersion: 1,
    kind: 'federation-pin',
    instanceId: 'agent-federation/example',
    scope: { include: ['agent-federation/example'], exclude: [] },
    version: 1,
    updatedAt: '2026-12-01T00:00:00.000Z',
    keys: [{ keyId: 'example-2026-12', publicKey, from: '2026-12-01T00:00:00.000Z', until: null, acceptedAt: '2026-12-01T00:00:00.000Z' }],
    revoked: [],
    previous: null,
    source: null,
    history: [],
  }
  const pinned = readPin(PIN)
  if (!pinned.ok) throw new Error(`the pin fixture is not readable: ${pinned.detail}`)
  const anchor: AnnouncementTrustAnchor = { release_workflow: null, participant_pins: { 'participant:agent-federation/example': pinned.pin } }

  /** The same release, announced by a participant key rather than a release workflow. */
  const participantAnnouncement = (): RuntimeAnnouncement => sealAnnouncement(announcementBody(value => {
    value.publisher.participant_id = 'participant:agent-federation/example'
    value.signer = { kind: 'participant-key', identity: 'participant:agent-federation/example', issuer: null, key_id: 'example-2026-12' }
    value.signature = { algorithm: 'ed25519', bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET, key_id: 'example-2026-12' }
  }))

  it('verifies when its detached Ed25519 signature holds under the pinned key', () => {
    const document = participantAnnouncement()
    const signature = signBytes(null, announcementSignedBytes(document), keys.privateKey).toString('base64url')
    const reading = verifyAnnouncement({
      announcement: canonicalAnnouncementText(document),
      evidence: evidence({ participant_signature: signature, image_signature: undefined }),
      anchor,
      receiver: RECEIVER,
    })
    expect(reading.verified).toBe(true)
    if (!reading.verified) return
    expect(reading.facts.signer).toEqual({ kind: 'participant-key', identity: 'participant:agent-federation/example', issuer: null, key_id: 'example-2026-12' })
  })

  it('refuses a signature that does not hold, a missing signature, and a key the pin does not name or does not accept yet', () => {
    const document = participantAnnouncement()
    const other = generateKeyPairSync('ed25519')
    const forged = signBytes(null, announcementSignedBytes(document), other.privateKey).toString('base64url')
    const verify = (options: { signature?: string, anchor?: AnnouncementTrustAnchor, observed_at?: string }) => verifyAnnouncement({
      announcement: canonicalAnnouncementText(document),
      evidence: evidence({ participant_signature: options.signature, image_signature: undefined }),
      anchor: options.anchor ?? anchor,
      receiver: { ...RECEIVER, observed_at: options.observed_at ?? RECEIVER.observed_at },
    })
    expect(codes(verify({ signature: forged }))).toEqual(['signature_invalid'])
    expect(codes(verify({}))).toEqual(['signature_invalid'])
    // An announcement the key names but the pin does not is not a key rotation; it is an unpinned signer.
    expect(codes(verify({ signature: forged, anchor: { release_workflow: null, participant_pins: {} } }))).toEqual(['signer_unpinned'])
    // The same document with a pinned key that starts after it was issued: the key is on the pin but not usable yet.
    const later = readPin({ ...PIN, keys: [{ ...PIN.keys[0]!, from: '2026-12-26T00:00:00.000Z', acceptedAt: '2026-12-26T00:00:00.000Z' }] })
    if (!later.ok) throw new Error(later.detail)
    const signature = signBytes(null, announcementSignedBytes(document), keys.privateKey).toString('base64url')
    expect(codes(verify({ signature, anchor: { release_workflow: null, participant_pins: { 'participant:agent-federation/example': later.pin } } }))).toEqual(['signer_mismatch'])
  })
})
