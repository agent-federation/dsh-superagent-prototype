/**
 * The runtime release manifest of Issue #152 Slice 1 (issue #166): the strict schema, the SemVer and range policy, the signed
 * bytes and the duplicate-member refusal. Values are built in memory; nothing here reads the network or an image.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { lockfileDigest, main as generatorMain, releaseManifest, workspacePath } from '../scripts/release-manifest.ts'
import {
  MANIFEST_ASSET, MANIFEST_BUNDLE_ASSET, MANIFEST_SCHEMA, ManifestError, canonicalManifestText, compareSemVer,
  isPrerelease, manifestDigest, manifestSignatureBytes, parseManifest, parseManifestText, parseSemVer, satisfies, signedManifestBody,
} from '../src/release/manifest.ts'
import { COMMIT, DIGEST, IDENTITY, IMAGE, mutated, validManifest } from './fixtures/release/manifest.ts'

const refusal = (value: unknown): ManifestError => {
  try { parseManifest(value) } catch (error) { if (error instanceof ManifestError) return error; throw error }
  throw new Error('the manifest was accepted')
}


describe('manifest schema', () => {
  it('accepts the valid fixture and keeps every required field', () => {
    const manifest = parseManifest(validManifest())
    expect(Object.keys(manifest).sort()).toEqual([
      'artifacts', 'broker_protocol', 'build', 'component', 'dsh', 'image', 'manifest_version', 'node', 'platform', 'published_at',
      'publisher', 'release_sequence', 'release_version', 'runtime_kind', 'source',
    ])
    expect(manifest.image.digest).toBe(DIGEST)
  })
  it('refuses an unknown security-relevant member at any depth', () => {
    expect(refusal(mutated(value => { value.image = { ...value.image, cosign_offline: true } })).code).toBe('invalid_manifest')
    expect(refusal(mutated(value => { value.artifacts.sbom = { ...value.artifacts.sbom, sha1: 'x' } })).code).toBe('invalid_manifest')
    expect(refusal(mutated(value => { value.extra = 1 })).code).toBe('invalid_manifest')
  })
  it('refuses an unsupported or missing schema version with its own code', () => {
    expect(refusal(mutated(value => { value.manifest_version = 'dsh-runtime-release/v2' })).code).toBe('unsupported_schema')
    expect(refusal(mutated(value => { value.manifest_version = 'dsh-runtime-release/v0' })).code).toBe('unsupported_schema')
    expect(refusal(mutated(value => { delete value.manifest_version })).code).toBe('invalid_manifest')
  })
  it('refuses a missing required field', () => {
    for (const field of ['release_version', 'release_sequence', 'platform', 'node', 'dsh', 'broker_protocol', 'runtime_kind', 'source', 'build', 'image', 'artifacts', 'publisher'] as const) {
      expect(refusal(mutated(value => { delete value[field] })).code, field).toBe('invalid_manifest')
    }
    for (const member of ['manifest_bundle', 'image_signature', 'attestation', 'sbom'] as const) {
      expect(refusal(mutated(value => { delete value.artifacts[member] })), member).toBeInstanceOf(ManifestError)
    }
  })
  it('refuses an image reference that names another digest than image.digest', () => {
    const other = `sha256:${'d4'.repeat(32)}`
    expect(refusal(mutated(value => { value.image = { ...value.image, reference: `ghcr.io/agent-federation/dsh-superagent-worker@${other}` } })).code).toBe('invalid_manifest')
  })
  it('refuses an image reference without a digest, a tag-only reference and a foreign registry', () => {
    expect(refusal(mutated(value => { value.image = { ...value.image, reference: 'ghcr.io/agent-federation/dsh-superagent-worker:v0.3.0' } })).code).toBe('invalid_manifest')
    expect(refusal(mutated(value => { value.image = { ...value.image, reference: `docker.io/agent-federation/dsh-superagent-worker@${DIGEST}` } })).code).toBe('invalid_manifest')
    expect(refusal(mutated(value => { value.image = { ...value.image, reference: IMAGE.toUpperCase() } })).code).toBe('invalid_manifest')
  })
  it('refuses an unpinned base image and a tag-only build reference', () => {
    expect(refusal(mutated(value => { value.build = { ...value.build, base_image: 'node:26.15.1' } })).code).toBe('invalid_manifest')
  })
  it('refuses a non-UTC, non-ISO timestamp', () => {
    expect(refusal(mutated(value => { value.published_at = '2026-12-24 06:00:00' })).code).toBe('invalid_manifest')
    expect(refusal(mutated(value => { value.published_at = '2026-12-24T06:00:00+01:00' })).code).toBe('invalid_manifest')
  })
  it('refuses a duplicate member name in the document text', () => {
    const text = JSON.stringify(validManifest()).replace('"release_sequence":5', '"release_sequence":5,"release_sequence":6')
    expect(() => parseManifestText(text)).toThrow(/duplicate member "release_sequence"/)
  })
})

describe('manifest SemVer policy', () => {
  it('parses strict versions and refuses build metadata, leading zeros and partial versions', () => {
    expect(parseSemVer('0.3.0-rc.4')).toEqual({ major: 0, minor: 3, patch: 0, prerelease: ['rc', '4'] })
    for (const bad of ['0.3', 'v0.3.0', '0.3.0+build.1', '01.3.0', '0.3.0-01', '']) expect(parseSemVer(bad), bad).toBeNull()
  })
  it('orders releases by SemVer precedence', () => {
    const order = ['0.2.9', '0.3.0-alpha', '0.3.0-alpha.1', '0.3.0-alpha.beta', '0.3.0-beta', '0.3.0-beta.2', '0.3.0-beta.11', '0.3.0-rc.1', '0.3.0', '0.3.1']
    for (let index = 1; index < order.length; index += 1) {
      expect(compareSemVer(parseSemVer(order[index - 1]!)!, parseSemVer(order[index]!)!), `${order[index - 1]} < ${order[index]}`).toBe(-1)
    }
    expect(isPrerelease('0.3.0-rc.4')).toBe(true)
    expect(isPrerelease('0.3.0')).toBe(false)
  })
  it('applies ranges with prerelease precedence', () => {
    expect(satisfies('0.3.0-rc.4', '>=0.3.0-rc.4 <0.4.0')).toBe(true)
    expect(satisfies('0.3.0', '>=0.3.0-rc.4 <0.4.0')).toBe(true)
    expect(satisfies('0.3.0-rc.3', '>=0.3.0-rc.4 <0.4.0')).toBe(false)
    expect(satisfies('0.4.0', '>=0.3.0-rc.4 <0.4.0')).toBe(false)
    expect(satisfies('26.15.1', '>=26.15.1 <27.0.0')).toBe(true)
    expect(satisfies('24.22.3', '>=26.15.1 <27.0.0')).toBe(false)
    expect(satisfies('26.15.1', '*')).toBe(true)
    expect(satisfies('0.4.0-rc.1', '<0.4.0-rc.1')).toBe(false)
    expect(satisfies('0.4.0', '<0.4.0-rc.1')).toBe(false)
    expect(satisfies('0.3.0', 'not a range')).toBe(false)
    expect(satisfies('nonsense', '*')).toBe(false)
  })
})

describe('manifest signed bytes', () => {
  it('signs canonical bytes without the publisher identity', () => {
    const manifest = parseManifest(validManifest())
    const identity = 'https://github.com/agent-federation/dsh-superagent-prototype/.github/workflows/release.yml@refs/tags/v0.3.0'
    const declared = parseManifest({ ...signedManifestBody(manifest), publisher: { ...manifest.publisher, identity } })
    expect(manifestSignatureBytes(declared)).toEqual(manifestSignatureBytes(manifest))
    // The signed body carries the publisher id and issuer, never the certificate identity.
    expect(JSON.parse(String(manifestSignatureBytes(manifest))).publisher.identity).toBeUndefined()
    expect(manifestDigest(declared)).toBe(manifestDigest(manifest))
  })
  it('changes the signed bytes when a security-relevant member changes', () => {
    const manifest = parseManifest(validManifest())
    const tampered = parseManifest(mutated(value => { value.image.digest = `sha256:${'e5'.repeat(32)}`; value.image.reference = `ghcr.io/agent-federation/dsh-superagent-worker@sha256:${'e5'.repeat(32)}` }))
    expect(manifestDigest(tampered) === manifestDigest(manifest)).toBe(false)
  })
  it('writes a canonical asset text that parses back to the same manifest and digest', () => {
    const manifest = parseManifest(validManifest())
    const text = canonicalManifestText(manifest)
    expect(text.endsWith('\n')).toBe(true)
    expect(manifestDigest(parseManifestText(text))).toBe(manifestDigest(manifest))
    expect(MANIFEST_ASSET).toBe('dsh-runtime-release.json')
  })
describe('release-manifest.ts, the asset writer', () => {
  const commit = COMMIT
  const digest = `sha256:${'a1'.repeat(32)}`
  const args = (extra: string[]): string[] => [
    '--version', '0.3.0', '--channel', 'fixture', '--sequence', '5', '--sha', commit, '--tag', '0.3.0',
    '--ref', 'refs/tags/v0.3.0', '--image', `ghcr.io/agent-federation/dsh-superagent-worker@${digest}`, '--digest', digest,
    '--base-image', `docker.io/library/node@sha256:${'b2'.repeat(32)}`, '--identity', IDENTITY,
    '--repository', 'agent-federation/dsh-superagent-prototype', '--run-id', '1', '--run-attempt', '1',
    '--workflow-revision', commit, '--published-at', '2026-12-24T06:00:00.000Z', ...extra,
  ]
  it('writes a manifest the verifier reads, from the facts a run observed', () => {
    const facts = { version: '0.3.0', channel: 'fixture' as const, sequence: 5, sha: commit, tag: '0.3.0', ref: 'refs/tags/v0.3.0',
      image: `ghcr.io/agent-federation/dsh-superagent-worker@${digest}`, digest, baseImage: `docker.io/library/node@sha256:${'b2'.repeat(32)}`,
      identity: IDENTITY, repository: 'agent-federation/dsh-superagent-prototype', runId: 1, runAttempt: 1, workflowRevision: commit,
      lockfileDigest: `sha256:${'c3'.repeat(32)}`, publishedAt: '2026-12-24T06:00:00.000Z' }
    const manifest = releaseManifest(facts)
    expect(manifest.image.digest).toBe(digest)
    expect(manifest.source.workflow.ref).toBe('refs/tags/v0.3.0')
    expect(manifest.publisher.identity).toBeNull()
    expect(manifest.image.tags.includes('latest')).toBe(false)
    expect(manifestDigest(parseManifestText(canonicalManifestText(manifest)))).toBe(manifestDigest(manifest))
  })
  it('refuses a CLI path that is absolute or leaves the workspace, and accepts a relative one', () => {
    expect(() => workspacePath('/etc/passwd')).toThrow(/relative workspace path/)
    expect(() => workspacePath('../../etc/passwd')).toThrow(/leaves the workspace/)
    expect(workspacePath('pnpm-lock.yaml')).toBe(join(process.cwd(), 'pnpm-lock.yaml'))
    expect(lockfileDigest('pnpm-lock.yaml')).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
  it('takes a production manifest only under its own release tag, and a rehearsal one under any tag ref it recorded', () => {
    // The tag rule belongs to the channel: a production release is published only under its own vX.Y.Z tag.
    expect(generatorMain(args(['--channel', 'production', '--ref', 'refs/tags/v0.3.1', '--out', '-']))).toBe(1)
    expect(generatorMain(args(['--channel', 'production', '--ref', 'refs/tags/v0.3.0', '--out', '-']))).toBe(0)
    // A fixture or rehearsal records the ref its run used; the signature, not the text, decides what it may claim.
    expect(generatorMain(args(['--ref', 'refs/tags/v0.3.1', '--out', '-']))).toBe(0)
    expect(generatorMain(args(['--channel', 'rehearsal', '--ref', 'refs/tags/rehearsal-v0.3.0', '--out', '-']))).toBe(0)
  })
  it('writes the asset to a workspace path and refuses to write outside it', () => {
    const directory = mkdtempSync(join(tmpdir(), 'release-manifest-'))
    const cwd = process.cwd()
    try {
      process.chdir(directory)
      expect(generatorMain(args(['--lockfile', '../outside.yaml', '--out', '-']))).toBe(1)
      expect(generatorMain(args(['--out', '/tmp/absolute.json']))).toBe(1)
    } finally { process.chdir(cwd); rmSync(directory, { recursive: true, force: true }) }
  })
})
})
