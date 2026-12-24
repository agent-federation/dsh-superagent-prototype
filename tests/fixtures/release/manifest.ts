/**
 * The valid release used by the release fixtures of Issue #152 Slice 1 (issue #166). Every negative fixture is this release
 * with exactly one difference, produced by `mutated`, so a test names the single member it changes.
 */
import {
  GITHUB_OIDC_ISSUER, MANIFEST_BUNDLE_ASSET, MANIFEST_SCHEMA, PROVENANCE_ASSET, SBOM_ASSET, SBOM_FORMAT, type ReleaseManifest,
} from '../../../src/release/manifest.ts'

/** The media type of both attestation assets. */
const IN_TOTO = 'application/vnd.in-toto+json' as const

export const COMMIT = 'd0b1ea43b98dd0e7ae3eae7a10ba1421f840fdc4'
export const DIGEST = `sha256:${'a1'.repeat(32)}`
export const IMAGE = `ghcr.io/agent-federation/dsh-superagent-worker@${DIGEST}`
export const IDENTITY = 'https://github.com/agent-federation/dsh-superagent-prototype/.github/workflows/release.yml@refs/tags/v0.3.0'

/** A valid manifest of one release, without any tampering. */
export function validManifest(): ReleaseManifest {
  return {
    manifest_version: MANIFEST_SCHEMA,
    component: 'dsh-superagent-worker',
    release_version: '0.3.0',
    release_sequence: 5,
    runtime_kind: 'worker',
    platform: 'linux/amd64',
    node: '>=26.15.1 <27.0.0',
    dsh: '>=0.3.0-rc.4 <0.4.0',
    broker_protocol: '2',
    published_at: '2026-12-24T06:00:00.000Z',
    source: {
      repository: 'agent-federation/dsh-superagent-prototype',
      commit: COMMIT,
      ref: 'refs/heads/main',
      workflow: { name: 'Release', ref: 'refs/tags/v0.3.0', path: '.github/workflows/release.yml' },
      run: { id: 51528207659, attempt: 1 },
    },
    build: {
      workflow_revision: COMMIT,
      base_image: `node@sha256:${'b2'.repeat(32)}`,
      lockfile_digest: `sha256:${'c3'.repeat(32)}`,
      builder: 'docker/build-push-action',
    },
    image: {
      reference: IMAGE,
      digest: DIGEST,
      tags: ['v0.3.0', 'v0.3'],
      labels: {
        'org.opencontainers.image.source': 'https://github.com/agent-federation/dsh-superagent-prototype',
        'org.opencontainers.image.revision': COMMIT,
        'org.opencontainers.image.version': '0.3.0',
        'io.agent-federation.broker-protocol': '2',
        'io.agent-federation.dsh-min': '0.3.0-rc.4',
        'io.agent-federation.runtime-kind': 'worker',
      },
    },
    artifacts: {
      manifest_bundle: MANIFEST_BUNDLE_ASSET,
      image_signature: { reference: IMAGE, identity: IDENTITY },
      attestation: { predicate_type: 'https://slsa.dev/provenance/v1', subject_digest: DIGEST, asset: PROVENANCE_ASSET, media_type: IN_TOTO },
      sbom: { format: SBOM_FORMAT, subject_digest: DIGEST, asset: SBOM_ASSET, media_type: IN_TOTO },
    },
    // The trust anchor is pinned to the release certificate identity this fixture is signed by; the fixture's own publisher identity
    // stays null because the signed bytes never carry it.
    publisher: { id: 'agent-federation', identity: null, issuer: GITHUB_OIDC_ISSUER },
  }
}

/** The valid manifest with one member changed, through a JSON round trip so the nested objects are plain data. */
export function mutated(change: (manifest: Record<string, any>) => void): Record<string, unknown> {
  const value = JSON.parse(JSON.stringify(validManifest())) as Record<string, any>
  change(value)
  return value
}
