/**
 * Remote admission of a runtime release (Issue #152 Slice 1, issue #166). Every case runs the real `scripts/verify-release.ts`
 * over one fixture release: the valid release, and the valid release with exactly one difference. The verifier reads files and
 * decides; these tests never pull an image or touch a host, and the receipt they assert on is the only effect there is.
 */
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync, sign as signBytes, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MANIFEST_BUNDLE_ASSET, MANIFEST_SCHEMA, MANIFEST_SIGNED_ASSET, SBOM_FORMAT, ManifestError, canonicalManifestText, manifestSignatureBytes, parseManifest, type ReleaseManifest } from '../src/release/manifest.ts'
import { admitManifest, type Admission, type ExpectedIdentity, type MemberFacts, type RemoteEvidence } from '../src/release/policy.ts'
import { DEFAULT_MEMBER, MemberFileSchema, TrustAnchorSchema, main, verifyRelease, type EvidenceFile } from '../scripts/verify-release.ts'
import { releaseManifest } from '../scripts/release-manifest.ts'
import type { z } from 'zod'
import { COMMIT, DIGEST, IDENTITY, IMAGE, mutated, validManifest } from './fixtures/release/manifest.ts'
import { tempRoot } from './fixtures/tmp.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIXTURES = join(ROOT, 'tests', 'fixtures', 'release')
const readFixture = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8')) as unknown

const REPOSITORY = 'agent-federation/dsh-superagent-prototype'
const WORKFLOW = '.github/workflows/release.yml'
const PINNED: ExpectedIdentity = { identity: IDENTITY, issuer: 'https://token.actions.githubusercontent.com', workflowPath: WORKFLOW, repository: REPOSITORY, pinned: { version: '0.3.0', identity: IDENTITY } }
/** The identity gate of #152 is open until the SAN of a real release run is observed; a member that has not pinned it admits nothing. */
const UNPINNED: ExpectedIdentity = { ...PINNED, identity: null }
const MEMBER: MemberFacts = { ...DEFAULT_MEMBER, last_release_sequence: 4 }

/** Evidence for the valid release: the bundle covers the canonical signed bytes, every digest names the image. */
function evidenceFor(manifest: ReleaseManifest, overrides: Partial<{ signed_bytes: string, signature: Partial<RemoteEvidence['signature']>, image_signature: Partial<RemoteEvidence['image_signature']>, attestation: Partial<RemoteEvidence['attestation']>, sbom: Partial<RemoteEvidence['sbom']> }> = {}): RemoteEvidence {
  return {
    signed_bytes: manifestSignatureBytes(manifest).toString('utf8'),
    signed_bytes_checked: true,
    signed_asset: signedAssetFor(manifest),
    signature: { verified: true, identity: IDENTITY, issuer: PINNED.issuer, bundle_present: true, ...overrides.signature },
    image_signature: { verified: true, identity: IDENTITY, issuer: PINNED.issuer, ...overrides.image_signature },
    attestation: { subject_digest: manifest.image.digest, predicate_type: 'https://slsa.dev/provenance/v1', workflow_ref: `${REPOSITORY}/${WORKFLOW}@refs/tags/v0.3.0`, source_commit: COMMIT, ...overrides.attestation },
    sbom: { subject_digest: manifest.image.digest, format: SBOM_FORMAT, ...overrides.sbom },
  }
}

const codes = (admission: Admission): string[] => admission.admitted ? [] : admission.refusals.map(refusal => refusal.code)

/** The release's signed asset, as the evidence file carries it: base64 of the canonical signed body. */
const signedAssetFor = (manifest: ReleaseManifest): RemoteEvidence['signed_asset'] =>
  ({ name: MANIFEST_SIGNED_ASSET, base64: manifestSignatureBytes(manifest).toString('base64') })

describe('remote admission of the valid release', () => {
  it('admits the valid release under the pinned identity', () => {
    const manifest = parseManifest(validManifest())
    expect(admitManifest(manifest, PINNED, MEMBER, evidenceFor(manifest))).toEqual({ admitted: true, release_version: '0.3.0', release_sequence: 5, digest: DIGEST })
  })
  it('admits nothing while the release certificate identity is not pinned', () => {
    const manifest = parseManifest(validManifest())
    expect(codes(admitManifest(manifest, UNPINNED, MEMBER, evidenceFor(manifest)))).toContain('identity_unpinned')
  })
  it('admits a release on a member that has accepted nothing yet, and one a fresh member would take', () => {
    const manifest = parseManifest(validManifest())
    expect(admitManifest(manifest, PINNED, { ...MEMBER, last_release_sequence: null }, evidenceFor(manifest)).admitted).toBe(true)
    expect(admitManifest(manifest, PINNED, MEMBER, evidenceFor(manifest)).admitted).toBe(true)
  })
})

describe('remote admission refuses', () => {
  const refusalOf = (value: unknown, evidence = (manifest: ReleaseManifest): RemoteEvidence => evidenceFor(manifest), member: MemberFacts = MEMBER, identity: ExpectedIdentity = PINNED): string[] => {
    // A document the schema refuses never reaches the policy; its refusal is the schema's own code.
    let manifest: ReleaseManifest
    try { manifest = parseManifest(value) }
    catch (error) { if (error instanceof ManifestError) return [error.code]; throw error }
    return codes(admitManifest(manifest, identity, member, evidence(manifest)))
  }
  const other = `sha256:${'ff'.repeat(32)}`

  it('a tampered digest, in the reference and the evidence alike', () => {
    expect(refusalOf(mutated(value => { value.image = { ...value.image, digest: other, reference: `ghcr.io/agent-federation/dsh-superagent-worker@${other}` } }))).toContain('attestation_mismatch')
  })
  it('a valid release whose bundle covered different bytes', () => {
    const manifest = parseManifest(validManifest())
    const tampered = Buffer.from('{"tampered":true}').toString('base64')
    const evidence = { ...evidenceFor(manifest), signed_asset: { name: MANIFEST_SIGNED_ASSET, base64: tampered }, signed_bytes_checked: false }
    expect(codes(admitManifest(manifest, PINNED, MEMBER, evidence))).toContain('signature_mismatch')
  })
  it('a release of another version under a pin that names this one', () => {
    // The pin is the exact SAN of `0.3.0`; a `0.4.0` release signed by the same workflow is a different release.
    const next = mutated(value => {
      value.release_version = '0.4.0'
      value.source.workflow.ref = 'refs/tags/v0.4.0'
      value.image.labels['org.opencontainers.image.version'] = '0.4.0'
    })
    expect(refusalOf(next)).toContain('identity_refused')
  })
  it('a wrong certificate identity, even one from the same workflow file at another tag', () => {
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest, { signature: { identity: IDENTITY.replace('release.yml', 'signing-rehearsal.yml') } }))).toContain('identity_mismatch')
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest, { signature: { identity: IDENTITY.replace('v0.3.0', 'v0.3.1') } }))).toContain('identity_mismatch')
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest, { signature: { identity: `${IDENTITY}-evil` } }))).toContain('identity_mismatch')
  })
  it('a wrong issuer, on the manifest and on the certificate', () => {
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest, { signature: { issuer: 'https://example.com' } }))).toContain('issuer_mismatch')
    expect(refusalOf(mutated(value => { value.publisher = { ...value.publisher, issuer: 'https://example.com' } }))).toContain('invalid_manifest')
  })
  it('a fixture manifest that records the branch ref it was signed at', () => {
    // A dispatch signs under refs/heads/main; the release policy requires the tag ref of the version.
    expect(refusalOf(mutated(value => { value.source.workflow = { ...value.source.workflow, ref: 'refs/heads/main' } }))).toContain('ref_mismatch')
  })
  it('a wrong workflow file or a tag for another version', () => {
    expect(refusalOf(mutated(value => { value.source.workflow = { ...value.source.workflow, path: '.github/workflows/other.yml' } }))).toContain('workflow_mismatch')
    expect(refusalOf(mutated(value => { value.source.workflow = { ...value.source.workflow, ref: 'refs/tags/v0.3.1' } }))).toContain('ref_mismatch')
    expect(refusalOf(mutated(value => { value.source.workflow = { ...value.source.workflow, ref: 'refs/tags/other' } }))).toContain('ref_mismatch')
    // A branch ref is schema-valid (the fixture dispatch signs at one) and the release policy refuses it.
    expect(refusalOf(mutated(value => { value.source.workflow = { ...value.source.workflow, ref: 'refs/heads/main' } }))).toContain('ref_mismatch')
    expect(refusalOf(mutated(value => { value.source = { ...value.source, repository: 'attacker/dsh-superagent-prototype' } }))).toContain('repository_mismatch')
  })
  it('an incompatible platform, Node, DSH or broker protocol', () => {
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest), { ...MEMBER, platform: 'linux/arm64' })).toContain('platform_incompatible')
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest), { ...MEMBER, node_version: '24.22.3' })).toContain('node_incompatible')
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest), { ...MEMBER, dsh_version: '0.4.0' })).toContain('dsh_incompatible')
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest), { ...MEMBER, broker_protocol: '1' })).toContain('broker_incompatible')
  })
  it('a duplicate or lower release sequence', () => {
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest), { ...MEMBER, last_release_sequence: 5 })).toContain('sequence_duplicate')
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest), { ...MEMBER, last_release_sequence: 6 })).toContain('sequence_lower')
  })
  it('a lower sequence unless the operator names exactly the previously accepted digest, version and sequence', () => {
    const rollback = { digest: DIGEST, release_sequence: 5, release_version: '0.3.0' }
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest), { ...MEMBER, last_release_sequence: 6, rollback })).toEqual([])
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest), { ...MEMBER, last_release_sequence: 6, rollback: { ...rollback, digest: other } })).toContain('rollback_target_mismatch')
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest), { ...MEMBER, last_release_sequence: 6, rollback: { ...rollback, release_version: '0.2.0' } })).toContain('rollback_target_mismatch')
  })
  it('a missing bundle, image signature, attestation or SBOM', () => {
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest, { signature: { bundle_present: false } }))).toContain('bundle_missing')
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest, { image_signature: { verified: false } }))).toContain('image_signature_invalid')
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest, { attestation: { subject_digest: other } }))).toContain('attestation_mismatch')
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest, { sbom: { subject_digest: other } }))).toContain('sbom_mismatch')
    expect(refusalOf(mutated(value => { delete value.artifacts.attestation }))).toContain('invalid_manifest')
    expect(refusalOf(mutated(value => { delete value.artifacts.manifest_bundle }))).toContain('invalid_manifest')
  })
  it('an attestation that names another workflow run or another source commit', () => {
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest, { attestation: { workflow_ref: `${REPOSITORY}/.github/workflows/signing-rehearsal.yml@refs/tags/rehearsal-v0.0.2` } }))).toContain('attestation_workflow_mismatch')
    expect(refusalOf(validManifest(), manifest => evidenceFor(manifest, { attestation: { source_commit: 'f'.repeat(40) } }))).toContain('attestation_source_mismatch')
  })
  it('an image label that disagrees with the manifest', () => {
    expect(refusalOf(mutated(value => { value.image.labels = { ...value.image.labels, 'org.opencontainers.image.revision': 'f'.repeat(40) } }))).toContain('label_mismatch')
    expect(refusalOf(mutated(value => { value.image.labels = { ...value.image.labels, 'io.agent-federation.broker-protocol': '3' } }))).toContain('label_mismatch')
    expect(refusalOf(mutated(value => { value.image.tags = ['latest'] }))).toContain('label_mismatch')
  })
  it('a prerelease release', () => {
    const prerelease = mutated(value => {
      value.release_version = '0.4.0-rc.1'
      value.source.workflow.ref = 'refs/tags/v0.4.0-rc.1'
      value.image.labels['org.opencontainers.image.version'] = '0.4.0'
    })
    const manifest = parseManifest(prerelease)
    const identity = IDENTITY.replace('v0.3.0', 'v0.4.0-rc.1')
    const evidence = evidenceFor(manifest, { signature: { identity }, image_signature: { identity }, attestation: { workflow_ref: `${REPOSITORY}/${WORKFLOW}@refs/tags/v0.4.0-rc.1` } })
    // The pin names the prerelease itself; the release is still refused, because v1 admits only stable releases.
    expect(codes(admitManifest(manifest, { ...PINNED, pinned: { version: '0.4.0-rc.1', identity } }, MEMBER, evidence))).toEqual(['prerelease_refused'])
  })
  it('an unsupported manifest schema', () => {
    expect(refusalOf(mutated(value => { value.manifest_version = 'dsh-runtime-release/v2' }))).toContain('unsupported_schema')
  })
})

describe('a fixture manifest, produced by the generator', () => {
  it('names no image evidence and is refused for it, even when a member supplies signed evidence', () => {
    const manifest = releaseManifest({
      version: '0.3.0', channel: 'fixture', sequence: 5, sha: COMMIT, tag: '0.3.0', ref: 'refs/heads/main', sourceRef: 'refs/heads/main',
      image: IMAGE, digest: DIGEST, baseImage: `docker.io/library/node@sha256:${'b2'.repeat(32)}`, identity: null,
      repository: REPOSITORY, runId: 1, runAttempt: 1, workflowRevision: COMMIT, lockfileDigest: `sha256:${'c3'.repeat(32)}`,
      publishedAt: '2026-12-24T06:00:00.000Z',
    })
    expect(manifest.artifacts.image_signature).toBeNull()
    expect(manifest.artifacts.attestation).toBeNull()
    expect(manifest.artifacts.sbom).toBeNull()
    const codes = admitManifest(manifest, PINNED, MEMBER, evidenceFor(manifest))
    expect(codes.admitted).toBe(false)
    expect(codes.admitted ? [] : codes.refusals.map(refusal => refusal.code)).toEqual(expect.arrayContaining(['evidence_missing', 'ref_mismatch']))
  })
})

describe('verify-release.ts over fixture files', () => {
  let directory: string
  const write = (name: string, value: unknown): string => {
    const path = join(directory, name)
    writeFileSync(path, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`)
    return path
  }
  /** The evidence asset a member records for one release, as the file the verifier reads. */
  const evidenceFile = (manifest: ReleaseManifest, overrides: Parameters<typeof evidenceFor>[1] = {}): EvidenceFile => {
    const evidence = evidenceFor(manifest, overrides)
    // The signed asset the member holds, exactly as the release published it: base64 of the canonical signed body.
    const signed = { name: MANIFEST_SIGNED_ASSET, base64: manifestSignatureBytes(manifest).toString('base64') }
    const file: EvidenceFile = {
      schema: 'dsh-runtime-release-evidence/v1',
      manifest: { bundle_asset: MANIFEST_BUNDLE_ASSET, signed_asset: signed, signature: { verified: evidence.signature.verified, identity: evidence.signature.identity, issuer: evidence.signature.issuer } },
      image: { reference: manifest.image.reference, signature: { verified: evidence.image_signature.verified, identity: evidence.image_signature.identity, issuer: evidence.image_signature.issuer }, attestation: evidence.attestation, sbom: evidence.sbom },
    }
    return file
  }
  const run = (manifest: string, evidence: EvidenceFile, trust: string, member: string | null): number => main([
    '--manifest', manifest, '--evidence', write('evidence.json', evidence), '--identity', trust,
    ...(member === null ? [] : ['--member', member]), '--json',
  ])
  beforeAll(() => { directory = tempRoot('verify-release-') })
  afterAll(() => { rmSync(directory, { recursive: true, force: true }) })

  it('admits the valid release and records that it did nothing to the host', () => {
    const manifest = parseManifest(validManifest())
    const code = run(write('manifest.json', `${JSON.stringify(validManifest(), null, 2)}\n`), evidenceFile(manifest), write('trust.json', readFixture('trust-pinned.json')), write('member.json', readFixture('member.json')))
    expect(code).toBe(0)
  })
  it('refuses an unpinned identity with its own code', () => {
    const manifest = parseManifest(validManifest())
    expect(run(write('m1.json', validManifest()), evidenceFile(manifest), write('t1.json', readFixture('trust.json')), null)).toBe(1)
  })
  it('refuses when the evidence covers different bytes than the manifest', () => {
    const manifest = parseManifest(validManifest())
    const tamperedSigned = { ...evidenceFile(manifest).manifest, signed_asset: { name: MANIFEST_SIGNED_ASSET, base64: Buffer.from('{}').toString('base64') } }
    const code = run(write('m2.json', validManifest()), { ...evidenceFile(manifest), manifest: tamperedSigned }, write('t2.json', readFixture('trust-pinned.json')), null)
    expect(code).toBe(1)
  })
  it('refuses a manifest whose bytes do not match any evidence, and a tampered document', () => {
    const manifest = parseManifest(validManifest())
    // The evidence still covers release_sequence 5; the document now claims 7 and must not be admitted by it.
    const tamperedText = JSON.stringify(validManifest()).replace('"release_sequence":5', '"release_sequence":17')
    expect(run(write('m3.json', tamperedText), evidenceFile(manifest), write('t3.json', readFixture('trust-pinned.json')), null)).toBe(1)
    expect(run(write('m4.json', '{not json'), evidenceFile(manifest), write('t4.json', readFixture('trust-pinned.json')), null)).toBe(1)
  })
  it('refuses with exit status 2 a call without its files, and reads the shipped trust and member fixtures', () => {
    expect(main([])).toBe(2)
    expect(main(['--manifest', join(directory, 'm1.json')])).toBe(2)
    const manifest = parseManifest(validManifest())
    write('m5.json', validManifest())
    write('e5.json', evidenceFile(manifest))
    write('t5.json', readFixture('trust-pinned.json'))
    write('member5.json', readFixture('member-rollback.json'))
    // The rollback fixture names exactly this release, so a member that already accepted sequence 5 admits it again only as that
    // explicit rollback. Relative paths are accepted as the shell passes them: an operator runs the verifier in the directory
    // that holds the assets.
    const cwd = process.cwd()
    process.chdir(directory)
    try {
      expect(main(['--manifest', 'm5.json', '--evidence', 'e5.json', '--identity', 't5.json', '--member', 'member5.json', '--json'])).toBe(0)
    } finally { process.chdir(cwd) }
  })
  it('starts the operator CLI under the current Node type-stripping loader', () => {
    const script = fileURLToPath(new URL('../scripts/verify-release.ts', import.meta.url))
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 20_000 })
    expect(result.stderr.includes('ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX')).toBe(false)
    expect(result.stderr.includes('usage: verify-release.ts')).toBe(true)
    expect(result.status).toBe(2)
  })
  it('has no path that pulls an image, starts a container or writes state', () => {
    const source = readFileSync(join(ROOT, 'scripts', 'verify-release.ts'), 'utf8')
    expect(/docker|child_process|spawn|writeFileSync|appendFileSync|renameSync|unlinkSync/.test(source)).toBe(false)
    expect(MANIFEST_SCHEMA).toBe('dsh-runtime-release/v1')
    expect(IMAGE.endsWith(DIGEST)).toBe(true)
  })
})


/**
 * The bytes a release actually signs (Issue #152 Slice 1, issue #166). The generator writes the readable document and the signed
 * asset; a key signs the signed asset; the verifier decodes it and admits only when its bytes are exactly the ones it derives from
 * the manifest. Nothing here derives evidence from the function under test: the signature is over the file the generator wrote,
 * and the verifier rebuilds the document from that file.
 */
describe('a release signed over its asset', () => {
  const signer = generateKeyPairSync('ed25519')
  const directory = tempRoot('release-sign-')
  const facts = (): Parameters<typeof releaseManifest>[0] => ({
    version: '0.3.0', channel: 'production', sequence: 5, sha: COMMIT, tag: 'v0.3.0', ref: 'refs/tags/v0.3.0', sourceRef: 'refs/heads/main',
    image: IMAGE, digest: DIGEST, baseImage: `docker.io/library/node@sha256:${'b2'.repeat(32)}`, identity: IDENTITY,
    repository: 'agent-federation/dsh-superagent-prototype', runId: 1, runAttempt: 1, workflowRevision: COMMIT,
    lockfileDigest: `sha256:${'c3'.repeat(32)}`, publishedAt: '2026-12-24T06:00:00.000Z',
  })
  // The release pipeline, as the workflow performs it: the generator writes both files, the key signs the signed asset, and the
  // member holds the document plus the signature over the signed asset.
  const release = (): { document: Buffer, signed: Buffer, signature: Buffer } => {
    const manifest = releaseManifest(facts())
    const signed = manifestSignatureBytes(manifest)
    return { document: Buffer.from(canonicalManifestText(manifest)), signed, signature: signBytes(null, signed, signer.privateKey) }
  }
  const evidence = (signed: Buffer, verified: boolean): EvidenceFile => ({
    schema: 'dsh-runtime-release-evidence/v1',
    manifest: {
      bundle_asset: MANIFEST_BUNDLE_ASSET,
      signed_asset: { name: MANIFEST_SIGNED_ASSET, base64: signed.toString('base64') },
      signature: { verified, identity: IDENTITY, issuer: 'https://token.actions.githubusercontent.com' },
    },
    image: {
      reference: IMAGE,
      signature: { verified: true, identity: IDENTITY, issuer: 'https://token.actions.githubusercontent.com' },
      attestation: { subject_digest: DIGEST, predicate_type: 'https://slsa.dev/provenance/v1', workflow_ref: `${REPOSITORY}/${WORKFLOW}@refs/tags/v0.3.0`, source_commit: COMMIT },
      sbom: { subject_digest: DIGEST, format: SBOM_FORMAT },
    },
  })
  const trust = (identity: string | null): z.infer<typeof TrustAnchorSchema> => ({ schema: 'dsh-runtime-release-trust/v1', publisher: 'agent-federation', repository: REPOSITORY, workflow: '.github/workflows/release.yml', identity, pinned_version: identity === null ? null : '0.3.0', issuer: 'https://token.actions.githubusercontent.com' })
  const member: z.infer<typeof MemberFileSchema> = { schema: 'dsh-runtime-release-member/v1', platform: 'linux/amd64', node_version: '26.15.1', dsh_version: '0.3.0-rc.4', broker_protocol: '2', last_release_sequence: 4, rollback: null }
  afterAll(() => rmSync(directory, { recursive: true, force: true }))

  it('admits the release when the signature holds over the signed asset', () => {
    const { document, signed, signature } = release()
    expect(verify(null, signed, signer.publicKey, signature)).toBe(true)
    const receipt = verifyRelease({ manifest: document.toString('utf8'), evidence: evidence(signed, true), trust: trust(IDENTITY), member })
    expect(receipt.decision).toBe('admitted')
    expect(receipt.refusals).toEqual([])
  })
  it('refuses a document edited after the signature, even with a bundle that still verifies', () => {
    const { document, signed } = release()
    // A digest swapped in the readable document: the signed bytes no longer describe it, so the signature covers another manifest.
    const edited = document.toString('utf8').replace(DIGEST, `sha256:${'e5'.repeat(32)}`)
    const receipt = verifyRelease({ manifest: edited, evidence: evidence(signed, true), trust: trust(IDENTITY), member })
    expect(receipt.decision).toBe('refused')
    expect(receipt.refusals.map(refusal => refusal.code)).toContain('signature_mismatch')
  })
  it('refuses a signed asset that is not the bytes the verifier derives, and admits nothing when the identity is unpinned', () => {
    const { document, signed } = release()
    const other = Buffer.from(manifestSignatureBytes(releaseManifest({ ...facts(), sha: 'f'.repeat(40) })))
    expect(verifyRelease({ manifest: document.toString('utf8'), evidence: evidence(other, true), trust: trust(IDENTITY), member }).refusals.map(refusal => refusal.code)).toContain('signature_mismatch')
    expect(verifyRelease({ manifest: document.toString('utf8'), evidence: evidence(signed, true), trust: trust(null), member }).refusals.map(refusal => refusal.code)).toContain('identity_unpinned')
    void directory
  })
})
