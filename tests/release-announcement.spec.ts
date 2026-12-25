/**
 * The runtime announcement of design record 024 (issue #269): the strict schema, the canonical bytes, the domain-separated id and the
 * negative vectors. Every value is built in memory and every instant is a literal, because the module reads no clock and the test must
 * not read one either; nothing here touches the network, an image or a file.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { canonicalBytes, canonicalJson } from '../src/packs/jcs.ts'
import {
  ANNOUNCEMENT_BUNDLE_ASSET, ANNOUNCEMENT_DESIGN_RECORD, ANNOUNCEMENT_SCHEMA, AnnouncementError, announcementId, announcementIdBytes,
  announcementSignedBytes, assertAnnouncementId, canonicalAnnouncementText, checkAnnouncementInstants, parseAnnouncement,
  parseAnnouncementText, readAnnouncementText, sealAnnouncement, type AnnouncementBody, type AnnouncementRefusalCode, type RuntimeAnnouncement,
} from '../src/release/announcement.ts'

const WORKFLOW = 'https://github.com/agent-federation/dsh-superagent-prototype/.github/workflows/release.yml@refs/tags/v0.0.6'
const REPOSITORY = 'agent-federation/dsh-superagent-prototype'
const COMMIT = 'bae17ec148302a3865f51508926e0961d14e995f'
const MANIFEST_DIGEST = `sha256:${'a1'.repeat(32)}`
const IMAGE_DIGEST = `sha256:${'80af0f0711c02917d98997b31bcf74d4c2bcba6c0c3d17bcc9e21b1867b484e2'}`
const ROLLBACK_DIGEST = `sha256:${'b7'.repeat(32)}`
const OBSERVED = { observed_at: '2026-12-25T20:30:00.000Z' }

/** The valid vector of the design: a v0.0.6-style announcement, without its id. */
function announcementBody(): AnnouncementBody {
  return {
    schema: ANNOUNCEMENT_SCHEMA,
    design_record: ANNOUNCEMENT_DESIGN_RECORD,
    publisher: {
      participant_id: 'participant:agent-federation/superagent-c3',
      runtime_instance_id: 'runtime:c3:agent-life:superagent-c3-dev:2026-12-25',
      identity_version_id: null,
    },
    signer: { kind: 'release-workflow', identity: WORKFLOW, issuer: 'https://token.actions.githubusercontent.com', key_id: null },
    release: {
      component: 'dsh-superagent-worker',
      image_repository: 'ghcr.io/agent-federation/dsh-superagent-worker',
      version: '0.0.6',
      source_repository: REPOSITORY,
      source_commit: COMMIT,
      manifest_digest: MANIFEST_DIGEST,
      image_digest: IMAGE_DIGEST,
      release_sequence: 6,
      sequence_scope: 'repository-release-history',
    },
    requires: { dsh: '>=0.3.0-rc.4 <0.4.0', node: '>=26.15.1 <27.0.0', broker_protocol: '2', platform: ['linux/amd64'] },
    protocol_declarations: { uia: null, pap: 'pap/0.2', fer: 'fer.mvp/0' },
    changes: {
      summary: 'Signed review-engine image; admission/digest plumbing; review runtime slices.',
      highlights: ['review-engine image is built, signed and pinned by digest', 'review invocation container profile and bundle plumbing'],
      change_classes: ['runtime', 'security', 'review', 'docs'],
    },
    migration: {
      required: true,
      state_schema: 'unchanged',
      operator_actions: ['update the Worker image digest in cordis.patch.yml', 'restart the instance during a no-ticket window'],
      configuration_changes: [],
    },
    rollback: {
      candidate_version: '0.0.5',
      candidate_image_digest: ROLLBACK_DIGEST,
      candidate_sequence: 5,
      notes: 'The receiver must confirm this digest against its own adopted history.',
    },
    issued_at: '2026-12-25T20:00:00.000Z',
    expires_at: '2027-01-25T00:00:00.000Z',
    evidence: {
      manifest_asset: 'dsh-runtime-release.json',
      manifest_signed_asset: 'dsh-runtime-release.signed.json',
      manifest_bundle_asset: 'dsh-runtime-release.sigstore.json',
      announcement_bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET,
      release_assets_base: `https://github.com/${REPOSITORY}/releases/download/v0.0.6/`,
    },
    signature: { algorithm: 'sigstore-keyless', bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET },
  }
}

/** The body with one member changed, through a JSON round trip so the mutation cannot share a nested object with the vector. */
function body(change: (value: Record<string, any>) => void = () => {}): Record<string, any> {
  const value = JSON.parse(JSON.stringify(announcementBody())) as Record<string, any>
  change(value)
  return value
}

/** The valid vector, sealed with its own id: the document a publisher signs. */
const valid = (): RuntimeAnnouncement => sealAnnouncement(announcementBody())

/** The refusal of one document, or a failure naming the document the test meant to refuse. */
function refusal(document: unknown): AnnouncementError {
  try {
    if (typeof document === 'string') parseAnnouncementText(document)
    else parseAnnouncement(document)
  } catch (error) {
    if (error instanceof AnnouncementError) return error
    throw error
  }
  throw new Error('the document was accepted')
}

/** The refusal code of one document. */
const code = (document: unknown): AnnouncementRefusalCode => refusal(document).code

/** The placeholder id a variant carries: the schema is judged before any id, so the refusal is the variant's own. */
const PLACEHOLDER_ID = `sha256:${'ff'.repeat(32)}`

/**
 * A variant of the valid vector with the placeholder id. A change that names the id itself keeps its own, so a check of the id's
 * framing is not replaced by the placeholder.
 */
const variant = (change: (value: Record<string, any>) => void): Record<string, any> => {
  const value = body(change)
  return 'announcement_id' in value ? value : { ...value, announcement_id: PLACEHOLDER_ID }
}

/** The published text of one sealed document. */
const text = (document: RuntimeAnnouncement = valid()): string => canonicalAnnouncementText(document)

describe('announcement schema and round trip', () => {
  it('round-trips a valid v0.0.6-style announcement through its canonical text', () => {
    const sealed = valid()
    const { announcement: read, expired } = readAnnouncementText(text(sealed), OBSERVED)
    expect(expired).toBe(false)
    expect(read).toEqual(sealed)
    expect(Object.keys(read).sort()).toEqual([
      'announcement_id', 'changes', 'design_record', 'evidence', 'expires_at', 'issued_at', 'migration', 'protocol_declarations',
      'publisher', 'release', 'requires', 'rollback', 'schema', 'signature', 'signer',
    ])
    expect(read.release.image_digest).toBe(IMAGE_DIGEST)
    expect(read.requires.dsh).toBe('>=0.3.0-rc.4 <0.4.0')
    expect(read.requires.node).toBe('>=26.15.1 <27.0.0')
  })
  it('keeps the design members a receiver reads: bare image digest, repository, sequence scope and full ranges', () => {
    const read = parseAnnouncement(valid())
    expect(read.release.image_repository).toBe('ghcr.io/agent-federation/dsh-superagent-worker')
    expect(read.release.manifest_digest).toBe(MANIFEST_DIGEST)
    expect(read.release.release_sequence).toBe(6)
    expect(read.release.sequence_scope).toBe('repository-release-history')
    expect(read.signature.algorithm).toBe('sigstore-keyless')
    expect(read.signature.key_id).toBeUndefined()
  })
  it('accepts a participant-key signer with its own key id instead of a release workflow', () => {
    const sealed = sealAnnouncement(body(value => {
      value.signer = { kind: 'participant-key', identity: 'participant:agent-federation/example', issuer: null, key_id: 'example-2026-12' }
      value.signature = { algorithm: 'ed25519', bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET, key_id: 'example-2026-12' }
    }))
    expect(parseAnnouncement(sealed).signature.algorithm).toBe('ed25519')
    expect(readAnnouncementText(text(sealed), OBSERVED).announcement.signer.kind).toBe('participant-key')
  })
  it('writes canonical text: sorted members, two-space indentation and a final newline', () => {
    const published = text()
    expect(published.endsWith('}\n')).toBe(true)
    expect(published).toBe(`${JSON.stringify(JSON.parse(canonicalJson(JSON.parse(published))), null, 2)}\n`)
    expect(published.indexOf('"announcement_id"')).toBeLessThan(published.indexOf('"signature"'))
  })
  it('refuses a document without an id rather than completing it, and seals it only on request', () => {
    const bodyValue = announcementBody()
    expect(code(bodyValue)).toBe('invalid_document')
    expect(parseAnnouncement(sealAnnouncement(bodyValue)).announcement_id).toBe(announcementId(bodyValue))
  })
  it('replaces a stale id when a document is sealed again', () => {
    const stale = { ...announcementBody(), announcement_id: `sha256:${'ff'.repeat(32)}` }
    const sealed = sealAnnouncement(stale)
    expect(sealed.announcement_id).toBe(announcementId(announcementBody()))
    expect(sealed.announcement_id).not.toBe(`sha256:${'ff'.repeat(32)}`)
  })
})

describe('canonical bytes and the domain-separated id', () => {
  it('is the domain-tagged digest of the canonical body, computed as the design states', () => {
    const bodyValue = announcementBody()
    const { signature: _signature, ...body } = bodyValue
    const expected = `sha256:${createHash('sha256').update(ANNOUNCEMENT_SCHEMA, 'utf8').update(Buffer.from([0x00])).update(canonicalBytes(body)).digest('hex')}`
    expect(announcementId(bodyValue)).toBe(expected)
    expect(announcementIdBytes(bodyValue)).toEqual(canonicalBytes(body))
    expect(valid().announcement_id).toBe(expected)
  })
  it('is deterministic and independent of member order', () => {
    const first = valid()
    const reordered = Object.fromEntries(Object.entries(announcementBody()).reverse()) as unknown as AnnouncementBody
    expect(announcementId(reordered)).toBe(first.announcement_id)
    expect(canonicalAnnouncementText(sealAnnouncement(reordered))).toBe(canonicalAnnouncementText(first))
  })
  it('is domain-separated: the same body under another schema tag has another id', () => {
    const bodyValue = announcementBody()
    const other = `sha256:${createHash('sha256').update('agent-federation/runtime-announcement/v2', 'utf8').update(Buffer.from([0x00])).update(canonicalBytes(bodyValue)).digest('hex')}`
    expect(other).not.toBe(announcementId(bodyValue))
  })
  it('changes when any covered field changes', () => {
    const base = announcementId(announcementBody())
    const changes: Array<(value: Record<string, any>) => void> = [
      value => { value.release.image_digest = `sha256:${'c1'.repeat(32)}` },
      value => { value.release.manifest_digest = `sha256:${'c2'.repeat(32)}` },
      value => { value.release.release_sequence = 7 },
      value => { value.release.sequence_scope = 'hotfix-line' },
      value => { value.requires.node = '>=26.15.1 <28.0.0' },
      value => { value.requires.dsh = '>=0.3.0-rc.4 <0.5.0' },
      value => { value.publisher.runtime_instance_id = 'runtime:c3:other' },
      value => { value.changes.summary = 'another summary' },
      value => { value.migration.operator_actions = ['restart'] },
      value => { value.rollback.candidate_sequence = 4 },
      value => { value.issued_at = '2026-12-25T20:00:01.000Z' },
      value => { value.expires_at = '2027-02-01T00:00:00.000Z' },
      value => { value.evidence.release_assets_base = 'https://github.com/other/repo/releases/download/v0.0.6/' },
    ]
    const ids = changes.map(change => announcementId(body(change) as unknown as AnnouncementBody))
    expect(new Set([base, ...ids]).size).toBe(changes.length + 1)
    expect(ids).not.toContain(base)
  })
  it('is signed but not self-referential: the signed bytes carry the id and leave out the whole signature member', () => {
    const sealed = valid()
    const input = JSON.parse(announcementSignedBytes(sealed).toString('utf8')) as Record<string, unknown>
    expect(input.announcement_id).toBe(sealed.announcement_id)
    // The bytes boundary of design §3.1: the signature block says where the detached signature and bundle live, and covering it
    // would let a forwarder re-point either without breaking the signature over the release facts.
    expect(input).not.toHaveProperty('signature')
    const { signature: _signature, ...signedBody } = announcementBody()
    expect(input).toEqual({ ...signedBody, announcement_id: sealed.announcement_id })
    expect(announcementIdBytes(sealed)).toEqual(canonicalBytes(signedBody))
  })
  it('does not cover the signature block: a document that moved only where its signature lives keeps its id', () => {
    // Both members are outside the id, so an id cannot be repointed with them; a reader still refuses the moved signature itself.
    const sealed = valid()
    const moved = { ...sealed, signature: { algorithm: 'sigstore-keyless' as const, bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET } }
    expect(announcementId(moved)).toBe(sealed.announcement_id)
  })
  it('refuses a document whose id does not cover its body, and a changed covered field is a changed id', () => {
    const sealed = valid()
    const tampered = { ...sealed, release: { ...sealed.release, release_sequence: 7 } }
    expect(() => readAnnouncementText(text().replace('"release_sequence": 6', '"release_sequence": 7'), OBSERVED)).toThrow(/does not cover the canonical body/)
    expect(() => assertAnnouncementId(parseAnnouncement(sealed))).not.toThrow()
    expect(() => assertAnnouncementId(parseAnnouncement(tampered))).toThrow(/does not cover the canonical body/)
  })
  it('does not cover its own id: the published document and the vector it seals carry one id', () => {
    const sealed = valid()
    const { announcement_id: id, ...body } = sealed
    expect(announcementId(sealed)).toBe(id)
    expect(announcementId(announcementBody())).toBe(id)
    expect(announcementId(body as unknown as AnnouncementBody)).toBe(id)
  })
})

describe('negative vectors: malformed schema', () => {
  it('refuses a foreign member at the root and at any depth', () => {
    expect(sealedVariantRefusal(value => { value.extra = 1 })).toBe('unknown_member')
    expect(sealedVariantRefusal(value => { value.release.image_digest_sha1 = 'x' })).toBe('unknown_member')
    expect(sealedVariantRefusal(value => { value.requires.platform_detail = 'host' })).toBe('unknown_member')
    expect(sealedVariantRefusal(value => { value.evidence.manifest_asset_sha1 = 'x' })).toBe('unknown_member')
    expect(refusal(variant(value => { value.release.image_digest_sha1 = 'x' })).field).toBe('release')
  })
  it('refuses an unsupported or missing schema and design record with their own codes', () => {
    expect(sealedVariantRefusal(value => { value.schema = 'agent-federation/runtime-announcement/v2' })).toBe('unsupported_schema')
    expect(sealedVariantRefusal(value => { delete value.schema })).toBe('unsupported_schema')
    expect(sealedVariantRefusal(value => { value.design_record = '023' })).toBe('invalid_document')
  })
  it('refuses a missing required member', () => {
    // The id is the one member a document may arrive without: a reader refuses that rather than computing it, and `sealAnnouncement`
    // is the only step that adds it.
    expect(code(body())).toBe('invalid_document')
    for (const member of ['publisher', 'signer', 'release', 'requires', 'protocol_declarations', 'changes', 'migration', 'rollback', 'issued_at', 'expires_at']) {
      expect(sealedVariantRefusal(value => { delete value[member] }), member).toBe('invalid_document')
    }
    for (const member of ['component', 'image_repository', 'version', 'source_repository', 'source_commit', 'manifest_digest', 'image_digest', 'release_sequence', 'sequence_scope']) {
      expect(sealedVariantRefusal(value => { delete value.release[member] }), member).toBe('invalid_document')
    }
    // The evidence and signature blocks are required; a document without either is schema-invalid before any bundle is compared.
    for (const member of ['evidence', 'signature'] as const) {
      expect(sealedVariantRefusal(value => { delete value[member] }), member).toBe('invalid_document')
    }
    for (const member of ['dsh', 'node', 'broker_protocol', 'platform']) {
      expect(sealedVariantRefusal(value => { delete value.requires[member] }), member).toBe('invalid_document')
    }
  })
  it('refuses an unknown member of a signer kind: a keyless signer may not name a key', () => {
    expect(sealedVariantRefusal(value => { value.signer.key_id = 'example-2026-12' })).toBe('unknown_member')
    expect(sealedVariantRefusal(value => { value.signer.certificate = 'x' })).toBe('unknown_member')
  })
})

/** The refusal code of a variant that carries the placeholder id. */
const sealedVariantRefusal = (change: (value: Record<string, any>) => void): AnnouncementRefusalCode => code(variant(change))

describe('negative vectors: duplicate keys and text', () => {
  it('refuses duplicate member names before parsing, at any depth', () => {
    const published = text()
    const rootDuplicate = published.replace('  "design_record": "024",\n', '  "design_record": "024",\n  "design_record": "024",\n')
    expect(code(rootDuplicate)).toBe('duplicate_member')
    const nestedDuplicate = published.replace('    "release_sequence": 6,\n', '    "release_sequence": 6,\n    "release_sequence": 6,\n')
    expect(code(nestedDuplicate)).toBe('duplicate_member')
    expect(refusal(nestedDuplicate).message).toContain('duplicate member "release_sequence"')
  })
  it('refuses text that is not JSON and a document that is not an object', () => {
    expect(code('')).toBe('invalid_json')
    expect(code('{"schema": ')).toBe('invalid_json')
    expect(code('{"schema": "agent-federation/runtime-announcement/v1",}')).toBe('invalid_json')
    expect(code('[1, 2]')).toBe('invalid_document')
    expect(code('[]')).toBe('invalid_document')
    expect(code('null')).toBe('invalid_document')
    expect(code(42)).toBe('invalid_document')
  })
})

describe('negative vectors: digest framing', () => {
  it('refuses an image digest framed as a registry reference', () => {
    expect(sealedVariantRefusal(value => { value.release.image_digest = `ghcr.io/agent-federation/dsh-superagent-worker@${IMAGE_DIGEST}` }))
      .toBe('image_reference_mismatch')
    expect(sealedVariantRefusal(value => { value.release.image_digest = IMAGE_DIGEST.slice('sha256:'.length) })).toBe('image_reference_mismatch')
    expect(sealedVariantRefusal(value => { value.release.image_digest = `sha512:${'a1'.repeat(64)}` })).toBe('image_reference_mismatch')
  })
  it('refuses a manifest digest that carries its algorithm twice or as a URL', () => {
    expect(sealedVariantRefusal(value => { value.release.manifest_digest = `sha256:${MANIFEST_DIGEST}` })).toBe('manifest_digest_unframed')
    expect(sealedVariantRefusal(value => { value.release.manifest_digest = `sha256://${'a1'.repeat(32)}` })).toBe('manifest_digest_unframed')
    expect(sealedVariantRefusal(value => { value.release.manifest_digest = MANIFEST_DIGEST.toUpperCase().replace('SHA256', 'sha256') })).toBe('manifest_digest_unframed')
    expect(sealedVariantRefusal(value => { value.release.manifest_digest = `sha256:${'a1'.repeat(31)}` })).toBe('manifest_digest_unframed')
  })
  it('refuses a rollback digest and an id that are not bare digests', () => {
    expect(sealedVariantRefusal(value => { value.rollback.candidate_image_digest = '0.0.5' })).toBe('digest_framing')
    expect(sealedVariantRefusal(value => { value.announcement_id = 'sha256://abc' })).toBe('digest_framing')
  })
  it('names why a digest is framed wrongly, so a reader can act on the refusal', () => {
    const error = refusal({ ...body(value => { value.release.manifest_digest = `sha256:${MANIFEST_DIGEST}` }), announcement_id: `sha256:${'ff'.repeat(32)}` })
    expect(error.field).toBe('release.manifest_digest')
    expect(error.message).toContain('carries its algorithm twice')
  })
})

describe('negative vectors: compatibility ranges', () => {
  it('refuses a missing full node range', () => {
    expect(sealedVariantRefusal(value => { value.requires.node = '>=26.15.1' })).toBe('require_node_incomplete')
    expect(sealedVariantRefusal(value => { value.requires.node = '26.15.1' })).toBe('require_node_incomplete')
    expect(sealedVariantRefusal(value => { value.requires.node = '*' })).toBe('require_node_incomplete')
  })
  it('refuses a missing full dsh range', () => {
    expect(sealedVariantRefusal(value => { value.requires.dsh = '0.3.0-rc.4' })).toBe('require_dsh_incomplete')
    expect(sealedVariantRefusal(value => { value.requires.dsh = '<0.4.0' })).toBe('require_dsh_incomplete')
    expect(sealedVariantRefusal(value => { value.requires.dsh = '^0.3.0-rc.4' })).toBe('require_dsh_incomplete')
    expect(sealedVariantRefusal(value => { value.requires.dsh = 'latest' })).toBe('invalid_document')
  })
})

describe('negative vectors: signer and algorithm', () => {
  it('refuses a release-workflow signer that declares the participant-key algorithm', () => {
    expect(sealedVariantRefusal(value => { value.signature.algorithm = 'ed25519' })).toBe('signer_algorithm_mismatch')
    expect(sealedVariantRefusal(value => { value.signature.algorithm = 'rsa-pss' })).toBe('invalid_document')
  })
  it('refuses a participant-key signer that declares keyless signing, or another key than its own', () => {
    const participant = (value: Record<string, any>, algorithm: string, keyId: string): void => {
      value.signer = { kind: 'participant-key', identity: 'participant:agent-federation/example', issuer: null, key_id: 'example-2026-12' }
      value.signature = { algorithm, bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET, key_id: keyId }
    }
    expect(sealedVariantRefusal(value => participant(value, 'sigstore-keyless', 'example-2026-12'))).toBe('signer_algorithm_mismatch')
    expect(sealedVariantRefusal(value => participant(value, 'ed25519', 'example-2026-11'))).toBe('signature_key_mismatch')
    expect(sealedVariantRefusal(value => { value.signer = { kind: 'participant-key', identity: 'participant:agent-federation/example', issuer: null, key_id: 'example-2026-12' } })).toBe('signer_algorithm_mismatch')
  })
  it('refuses a workflow identity that is not the announced release', () => {
    expect(sealedVariantRefusal(value => { value.signer.identity = WORKFLOW.replace('v0.0.6', 'v0.0.5') })).toBe('workflow_identity_mismatch')
    // A tag that shares the release's prefix is still another tag: `v0.0.6-evil` does not publish 0.0.6.
    expect(sealedVariantRefusal(value => { value.signer.identity = WORKFLOW.replace('refs/tags/v0.0.6', 'refs/tags/v0.0.6-evil') })).toBe('workflow_identity_mismatch')
    expect(sealedVariantRefusal(value => { value.signer.identity = WORKFLOW.replace(REPOSITORY, 'other/repo') })).toBe('workflow_identity_mismatch')
    expect(sealedVariantRefusal(value => { value.signer.identity = 'https://github.com/agent-federation/dsh-superagent-prototype/.github/workflows/release.yml@refs/heads/main' })).toBe('invalid_document')
  })
  it('refuses a signer union member the schema does not know', () => {
    expect(sealedVariantRefusal(value => { value.signer.kind = 'registry' })).toBe('invalid_document')
    expect(sealedVariantRefusal(value => { value.signer = null })).toBe('invalid_document')
  })
})

describe('negative vectors: evidence assets', () => {
  it('refuses a signature that names another bundle than the evidence', () => {
    // The schema accepts any asset name; only this comparison says the document's bundle is not the one it names.
    const variant = body(value => { value.signature.bundle_asset = 'dsh-runtime-announcement.txt' })
    expect(code({ ...variant, announcement_id: PLACEHOLDER_ID })).toBe('signature_asset_missing')
    expect(refusal({ ...variant, announcement_id: PLACEHOLDER_ID }).message).toContain('is not evidence.announcement_bundle_asset')
  })
  it('refuses a deleted announcement bundle asset', () => {
    // A deleted asset is an absent member, which the schema refuses first; a named bundle that is another asset is the mismatch.
    expect(sealedVariantRefusal(value => { delete value.evidence.announcement_bundle_asset })).toBe('invalid_document')
    expect(sealedVariantRefusal(value => { delete value.signature.bundle_asset })).toBe('invalid_document')
  })
  it('refuses a document that names another bundle than the contract asset', () => {
    // Discovery reads the well-known asset name out of a release, so an announcement that names another bundle is not fetchable with
    // it, even when its signature names the same other asset.
    const other = body(value => {
      value.evidence.announcement_bundle_asset = 'evil.txt'
      value.signature.bundle_asset = 'evil.txt'
    })
    expect(code({ ...other, announcement_id: PLACEHOLDER_ID })).toBe('signature_asset_missing')
    expect(refusal({ ...other, announcement_id: PLACEHOLDER_ID }).field).toBe('evidence.announcement_bundle_asset')
  })
  it('refuses a signed manifest that is the announcement bundle, and a deleted manifest asset', () => {
    expect(sealedVariantRefusal(value => { value.evidence.manifest_signed_asset = ANNOUNCEMENT_BUNDLE_ASSET })).toBe('evidence_asset_missing')
    expect(sealedVariantRefusal(value => { delete value.evidence.manifest_signed_asset })).toBe('invalid_document')
    expect(sealedVariantRefusal(value => { delete value.evidence.manifest_bundle_asset })).toBe('invalid_document')
    expect(sealedVariantRefusal(value => { value.evidence.release_assets_base = `http://github.com/${REPOSITORY}/releases/download/v0.0.6/` })).toBe('invalid_document')
  })
})

describe('negative vectors: timestamps', () => {
  it('refuses a timestamp that is not ISO-8601 UTC with milliseconds', () => {
    for (const value of ['2026-12-25T20:00:00Z', '2026-12-25 20:00:00.000Z', '2026-12-25', 'tomorrow']) {
      expect(sealedVariantRefusal(mutated => { mutated.issued_at = value }), value).toBe('invalid_document')
    }
    expect(sealedVariantRefusal(mutated => { mutated.expires_at = '2027-01-25T00:00:00' })).toBe('invalid_document')
  })
  it('refuses an expiry that does not follow the issue instant', () => {
    expect(() => checkAnnouncementInstants(sealAnnouncement(body(value => { value.expires_at = value.issued_at })), OBSERVED)).toThrow(/not after issued_at/)
    expect(() => checkAnnouncementInstants(sealAnnouncement(body(value => { value.issued_at = value.expires_at })), OBSERVED)).toThrow(AnnouncementError)
  })
  it('refuses an announcement from the future and reports an expired one as context', () => {
    const sealed = valid()
    // A reader records an expired announcement (§5.2), so the read returns it with `expired: true` rather than discarding it.
    const past = sealAnnouncement(body(value => { value.issued_at = '2026-10-01T00:00:00.000Z'; value.expires_at = '2026-11-01T00:00:00.000Z' }))
    const reading = readAnnouncementText(text(past), OBSERVED)
    expect(reading.expired).toBe(true)
    expect(reading.announcement.announcement_id).toBe(past.announcement_id)
    expect(readAnnouncementText(text(), OBSERVED).expired).toBe(false)
    expect(() => readAnnouncementText(text(), { observed_at: '2026-12-25T19:59:59.999Z' })).toThrow(/later than the observed/)
    expect(() => checkAnnouncementInstants(sealed, { observed_at: '2027-01-25T00:00:00.001Z' })).toThrow(/earlier than the observed/)
  })
  it('refuses an observation that is not a timestamp, and reads no clock of its own', () => {
    expect(() => checkAnnouncementInstants(valid(), { observed_at: 'now' })).toThrow(/observation.observed_at/)
    // The module parses instants through `Date.parse`; it must never ask the clock what time it is.
    const now = vi.spyOn(Date, 'now')
    try {
      readAnnouncementText(text(), OBSERVED)
      sealAnnouncement(announcementBody())
      expect(now).not.toHaveBeenCalled()
    } finally {
      now.mockRestore()
    }
  })
})

describe('the module stays a pure schema slice', () => {
  it('exports no reader that performs I/O, network or filesystem access itself', async () => {
    const module = await import('../src/release/announcement.ts')
    const names = Object.keys(module)
    expect(names.filter(name => /^(fetch|write|open|request|http|exec|spawn|readFile|createReadStream)/.test(name))).toEqual([])
    // The module's only import of the filesystem is the hash constructor; it reads no file, network or clock.
    const source = readFileSync('src/release/announcement.ts', 'utf8')
    expect(source).not.toMatch(/from 'node:(fs|path|http|https|net|dns|child_process)'/)
    expect(source).not.toMatch(/\bprocess\./)
  })
  it('refuses a release asset base that is not https', () => {
    for (const base of ['file:///tmp/', 'ftp://example.test/', 'ghcr.io/agent-federation/', `http://github.com/${REPOSITORY}/releases/download/v0.0.6/`]) {
      expect(sealedVariantRefusal(value => { value.evidence.release_assets_base = base }), base).toBe('invalid_document')
    }
  })
})
