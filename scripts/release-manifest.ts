#!/usr/bin/env node
/**
 * Writes the `dsh-runtime-release.json` manifest of one runtime release (Issue #152 Slice 1, issue #166).
 *
 *   node scripts/release-manifest.ts --version 0.3.0 --channel fixture|rehearsal|production \
 *     --sequence 5 --sha <commit> --tag <tag> --ref refs/tags/<tag> --image <image@digest> --digest <sha256:...> \
 *     --base-image <base@digest> --identity <certificate SAN> --repository owner/name --run-id <id> --run-attempt <n> \
 *     --workflow-revision <commit> [--lockfile pnpm-lock.yaml] [--published-at <ISO timestamp>] --out dsh-runtime-release.json
 *
 * The release workflow runs this after it has built, signed and attested the image, so every field is a fact the run observed
 * rather than an input a caller may invent: the digest comes from the pushed (or loaded) image, the identity from the
 * certificate cosign verified, the base image from the registry lookup. The manifest is validated by `parseManifest` before it
 * is written, so the workflow cannot publish a document the verifier would refuse to read. Writes exactly one file (or stdout
 * with `--out -`) and nothing else: it signs nothing, publishes nothing and touches no host.
 *
 * Exit status: 0 the manifest was written, 1 the facts do not form a valid manifest, 2 bad invocation.
 */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  GITHUB_OIDC_ISSUER, MANIFEST_BUNDLE_ASSET, MANIFEST_COMPONENT, MANIFEST_SCHEMA, PLATFORM, RUNTIME_KIND,
  ManifestError, canonicalManifestText, parseManifest, type ReleaseManifest,
} from '../src/release/manifest.ts'

const USAGE = 'usage: release-manifest.ts --version <X.Y.Z> --channel fixture|rehearsal|production --sequence <n> --sha <commit> --tag <tag> --ref <ref> --image <name@sha256:...> --digest <sha256:...> --base-image <name@sha256:...> --identity <SAN> --repository owner/name --run-id <id> --run-attempt <n> --workflow-revision <commit> [--lockfile <path>] [--published-at <ISO>] --out <path|->'

/** The channels a manifest may be written for. A fixture is evidence only; only production is a consumable release. */
export const CHANNELS = ['fixture', 'rehearsal', 'production'] as const
export type Channel = typeof CHANNELS[number]

/** The facts one run observed, named as the CLI receives them. */
export interface ManifestFacts {
  version: string
  channel: Channel
  sequence: number
  sha: string
  tag: string
  ref: string
  image: string
  digest: string
  baseImage: string
  identity: string
  repository: string
  runId: number
  runAttempt: number
  workflowRevision: string
  lockfileDigest: string
  publishedAt: string
}

/** The manifest one release publishes; `channel` is a fact of the run, not a manifest field, so the asset is the same shape. */
export function releaseManifest(facts: ManifestFacts): ReleaseManifest {
  const at = facts.image.lastIndexOf('@')
  const repository = at < 0 ? facts.image : facts.image.slice(0, at)
  return parseManifest({
    manifest_version: MANIFEST_SCHEMA,
    component: MANIFEST_COMPONENT,
    release_version: facts.version,
    release_sequence: facts.sequence,
    runtime_kind: RUNTIME_KIND,
    platform: PLATFORM,
    node: '>=26.15.1 <27.0.0',
    dsh: '>=0.3.0-rc.4 <0.4.0',
    broker_protocol: '2',
    published_at: facts.publishedAt,
    source: {
      repository: facts.repository,
      commit: facts.sha,
      ref: 'refs/heads/main',
      workflow: { name: 'Release', ref: facts.ref, path: '.github/workflows/release.yml' },
      run: { id: facts.runId, attempt: facts.runAttempt },
    },
    build: { workflow_revision: facts.workflowRevision, base_image: facts.baseImage, lockfile_digest: facts.lockfileDigest, builder: 'docker/build-push-action' },
    image: {
      reference: facts.image,
      digest: facts.digest,
      // A discovery tag for a stable version; a production release tags the image with v<version> as well and both point at the
      // same digest, which is why a tag is never the source of truth.
      tags: [`v${facts.version}`, `v${facts.version.split('.').slice(0, 2).join('.')}`],
      labels: {
        'org.opencontainers.image.source': `https://github.com/${facts.repository}`,
        'org.opencontainers.image.revision': facts.sha,
        'org.opencontainers.image.version': facts.version,
        'io.agent-federation.broker-protocol': '2',
        'io.agent-federation.dsh-min': '0.3.0-rc.4',
        'io.agent-federation.runtime-kind': RUNTIME_KIND,
      },
    },
    artifacts: {
      manifest_bundle: MANIFEST_BUNDLE_ASSET,
      image_signature: { reference: facts.image, identity: facts.identity },
      attestation: { predicate_type: 'https://slsa.dev/provenance/v1', subject_digest: facts.digest, asset: `${repository.slice(repository.lastIndexOf('/') + 1)}.intoto.jsonl` },
      sbom: { format: 'spdx-json', subject_digest: facts.digest, asset: `${repository.slice(repository.lastIndexOf('/') + 1)}.spdx.json` },
    },
    publisher: { id: facts.repository.split('/')[0]!.toLowerCase(), identity: null, issuer: GITHUB_OIDC_ISSUER },
  })
}

/** The repository root this script reads from and writes into: the directory the workflow runs it in, read per call. */
const workspace = (): string => process.cwd()

/**
 * Resolves one CLI file path inside the workspace and refuses anything else. The workflow passes repository-relative
 * paths (`pnpm-lock.yaml`, `dsh-runtime-release.json`); an absolute path or a `..` segment that resolves outside the workspace
 * is a bad invocation, so a mistyped or hostile argument cannot read or write a file this release does not own.
 */
export function workspacePath(path: string): string {
  if (path === '' || path.startsWith('/') || path.includes('\u0000')) throw new RangeError(`${JSON.stringify(path)} is not a relative workspace path`)
  const root = workspace()
  const resolved = resolve(root, path)
  if (resolved !== root && !resolved.startsWith(`${root}${sep}`)) throw new RangeError(`${JSON.stringify(path)} leaves the workspace`)
  return resolved
}

/** The SHA-256 of a workspace lockfile as a manifest digest. */
export const lockfileDigest = (path: string): string => `sha256:${createHash('sha256').update(readFileSync(workspacePath(path))).digest('hex')}`

/** Runs the CLI and returns its exit status. */
export function main(argv: readonly string[], now = (): string => new Date().toISOString()): number {
  let values: Record<string, string | undefined>
  try {
    ({ values } = parseArgs({ args: [...argv], allowPositionals: false, options: {
      version: { type: 'string' }, channel: { type: 'string' }, sequence: { type: 'string' }, sha: { type: 'string' }, tag: { type: 'string' },
      ref: { type: 'string' }, image: { type: 'string' }, digest: { type: 'string' }, 'base-image': { type: 'string' }, identity: { type: 'string' },
      repository: { type: 'string' }, 'run-id': { type: 'string' }, 'run-attempt': { type: 'string' }, 'workflow-revision': { type: 'string' },
      lockfile: { type: 'string' }, 'published-at': { type: 'string' }, out: { type: 'string' },
    } }))
  } catch { process.stderr.write(`${USAGE}\n`); return 2 }
  const required = ['version', 'channel', 'sequence', 'sha', 'tag', 'ref', 'image', 'digest', 'base-image', 'identity', 'repository', 'run-id', 'run-attempt', 'workflow-revision', 'out']
  const missing = required.filter(name => !values[name])
  if (missing.length > 0) { process.stderr.write(`${USAGE}\nmissing: ${missing.join(', ')}\n`); return 2 }
  const channel = values.channel as Channel
  if (!CHANNELS.includes(channel)) { process.stderr.write(`release-manifest: unknown channel ${String(values.channel)}\n`); return 2 }
  const sequence = Number(values.sequence)
  const runId = Number(values['run-id'])
  const runAttempt = Number(values['run-attempt'])
  if (!Number.isInteger(sequence) || !Number.isInteger(runId) || !Number.isInteger(runAttempt)) {
    process.stderr.write('release-manifest: --sequence, --run-id and --run-attempt must be integers\n'); return 2
  }
  try {
    // A production release tag is v<version>; a rehearsal tag is rehearsal-v<version>; a fixture has no tag of its own.
    if (channel === 'production' && values.ref !== `refs/tags/v${String(values.version)}`) throw new Error(`a production release tag is refs/tags/v${String(values.version)}, not ${String(values.ref)}`)
    // A rehearsal's manifest records the ref the run built; the verifier compares the signed bytes, so the ref a manifest
    // claims only has to be the one that run used.
    const manifest = releaseManifest({
      version: values.version!,
      channel,
      sequence,
      sha: values.sha!,
      tag: values.tag!,
      ref: values.ref!,
      image: values.image!,
      digest: values.digest!,
      baseImage: values['base-image']!,
      identity: values.identity!,
      repository: values.repository!,
      runId,
      runAttempt,
      workflowRevision: values['workflow-revision']!,
      lockfileDigest: lockfileDigest(values.lockfile ?? 'pnpm-lock.yaml'),
      publishedAt: values['published-at'] ?? now(),
    })
    const text = canonicalManifestText(manifest)
    if (values.out === '-') process.stdout.write(text)
    else writeFileSync(workspacePath(values.out ?? ''), text)
    return 0
  } catch (error) {
    process.stderr.write(`release-manifest: ${error instanceof ManifestError || error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
