/**
 * The runtime release manifest of Issue #152 Slice 1 (issue #166): the strict schema, the SemVer and range policy, the signed
 * bytes and the duplicate-member refusal. Values are built in memory; nothing here reads the network or an image.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { lockfileDigest, main as generatorMain, workspacePath } from '../scripts/release-manifest.ts'
import {
  MANIFEST_ASSET, MANIFEST_BUNDLE_ASSET, MANIFEST_SCHEMA, MANIFEST_SIGNED_ASSET, ManifestError, canonicalManifestText, compareSemVer,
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
    // A caret or tilde range follows the SemVer rules, including the 0.x major that a naive "same major" would get wrong.
    expect(satisfies('1.5.0', '^1.2.3')).toBe(true)
    expect(satisfies('1.0.0', '^1.2.3')).toBe(false)
    expect(satisfies('0.3.5', '^0.3.0')).toBe(true)
    expect(satisfies('0.4.0', '^0.3.0')).toBe(false)
    expect(satisfies('0.0.4', '^0.0.3')).toBe(false)
    expect(satisfies('1.2.9', '~1.2.3')).toBe(true)
    expect(satisfies('1.3.0', '~1.2.3')).toBe(false)
    // A one- or two-component comparator names a whole line.
    expect(satisfies('26.15.1', '26')).toBe(true)
    expect(satisfies('27.0.0', '26')).toBe(false)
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
})

describe('release-manifest.ts, the asset writer', () => {
  const commit = COMMIT
  const digest = `sha256:${'a1'.repeat(32)}`
  const args = (extra: string[]): string[] => [
    '--version', '0.3.0', '--channel', 'fixture', '--sequence', '5', '--sha', commit, '--tag', '0.3.0',
    '--ref', 'refs/heads/main', '--source-ref', 'refs/heads/main',
    '--image', `ghcr.io/agent-federation/dsh-superagent-worker@${digest}`, '--digest', digest,
    '--base-image', `docker.io/library/node@sha256:${'b2'.repeat(32)}`,
    '--repository', 'agent-federation/dsh-superagent-prototype', '--run-id', '1', '--run-attempt', '1',
    '--workflow-revision', commit, '--published-at', '2026-12-24T06:00:00.000Z', ...extra,
  ]
  /** Runs the CLI in a scratch workspace, as the workflow runs it, and answers the paths it wrote. */
  const writer = (extra: string[], body: (directory: string) => void): void => {
    const directory = mkdtempSync(join(tmpdir(), 'release-manifest-'))
    const cwd = process.cwd()
    try {
      process.chdir(directory)
      writeFileSync('pnpm-lock.yaml', 'lockfileVersion: 9\n')
      body(directory)
    } finally { process.chdir(cwd); rmSync(directory, { recursive: true, force: true }) }
  }
  it('writes the fixture manifest the dispatch environment produces, and the exact bytes its bundle covers', () => {
    writer([], directory => {
      expect(generatorMain(args(['--out', 'dsh-runtime-release.json', '--signed', MANIFEST_SIGNED_ASSET]))).toBe(0)
      const document = readFileSync(join(directory, 'dsh-runtime-release.json'), 'utf8')
      const signed = readFileSync(join(directory, MANIFEST_SIGNED_ASSET))
      const manifest = parseManifestText(document)
      // The document is the readable form; the signed asset is the canonical body the verifier recomputes, and the two differ on
      // purpose: only the signed asset is covered by the bundle.
      expect(document.endsWith('\n')).toBe(true)
      expect(manifest.source.workflow.ref).toBe('refs/heads/main')
      expect(manifest.source.ref).toBe('refs/heads/main')
      expect(manifest.publisher.identity).toBeNull()
      expect(signed.equals(manifestSignatureBytes(manifest))).toBe(true)
      expect(signed.toString('utf8') === document).toBe(false)
      // The evidence assets are the ones the release publishes, by name and type.
      // A fixture signs only the manifest: it names no image evidence, and states that explicitly.
      expect(manifest.artifacts.image_signature).toBeNull()
      expect(manifest.artifacts.attestation).toBeNull()
      expect(manifest.artifacts.sbom).toBeNull()
    })
  })
  it('refuses a CLI path that is absolute or leaves the workspace, and accepts a relative one', () => {
    expect(() => workspacePath('/etc/passwd')).toThrow(/relative workspace path/)
    expect(() => workspacePath('../../etc/passwd')).toThrow(/leaves the workspace/)
    expect(workspacePath('pnpm-lock.yaml')).toBe(join(process.cwd(), 'pnpm-lock.yaml'))
    expect(lockfileDigest('pnpm-lock.yaml')).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
  it('takes a production manifest only under its own release tag, and a fixture only at the branch it runs on', () => {
    writer([], () => {
      expect(generatorMain(args(['--channel', 'production', '--ref', 'refs/tags/v0.3.1', '--identity', IDENTITY, '--out', '-']))).toBe(1)
      expect(generatorMain(args(['--channel', 'production', '--ref', 'refs/tags/v0.3.0', '--out', '-']))).toBe(1)
      expect(generatorMain(args(['--channel', 'production', '--ref', 'refs/tags/v0.3.0', '--identity', IDENTITY, '--out', '-']))).toBe(0)
      // A fixture names no image identity, so it refuses the one a release would carry.
      expect(generatorMain(args(['--identity', IDENTITY, '--out', '-']))).toBe(1)
      // The fixture's certificate names the branch, never a tag.
      expect(generatorMain(args(['--ref', 'refs/tags/v0.3.0', '--out', '-']))).toBe(1)
      expect(generatorMain(args(['--out', '-']))).toBe(0)
    })
  })
  it('writes the asset to a workspace path and refuses to write outside it', () => {
    writer([], directory => {
      expect(generatorMain(args(['--lockfile', '../outside.yaml', '--out', '-']))).toBe(1)
      expect(generatorMain(args(['--out', '/tmp/absolute.json']))).toBe(1)
      expect(generatorMain(args(['--out', 'ok.json']))).toBe(0)
      expect(readFileSync(join(directory, 'ok.json'), 'utf8').length > 0).toBe(true)
    })
  })
})
describe('release.yml, the release workflow', () => {
  const workflow = readFileSync(join(process.cwd(), '.github', 'workflows', 'release.yml'), 'utf8')
  // The plan job ends where the release job's comment begins; the release job is everything after it.
  const plan = workflow.slice(workflow.indexOf('Resolve the release facts', workflow.indexOf('jobs:')) - 6, workflow.indexOf('  # Everything that needs a signature'))
  const release = workflow.slice(workflow.indexOf('  # Everything that needs a signature'))
  // The steps are indented YAML blocks; the leading indentation is stripped so the patterns below read as the workflow reads.
  const flatten = (text: string): string => text.split('\n').map(line => line.trim()).join('\n')
  it('starts on a v* tag push and on an operator fixture dispatch, and on nothing else', () => {
    const triggers = workflow.slice(workflow.indexOf('\non:'), workflow.indexOf('# Default deny:'))
    expect(triggers.includes('  push:\n')).toBe(true)
    expect(triggers.includes("      - 'v*'\n")).toBe(true)
    expect(triggers.includes('  workflow_dispatch:\n')).toBe(true)
    expect(triggers.includes('pull_request')).toBe(false)
    expect(triggers.includes('schedule')).toBe(false)
  })
  it('validates the release sequence only where a dispatch supplies one, and derives a tag push sequence from its tags', () => {
    const body = flatten(plan)
    const dispatch = body.slice(body.indexOf('else'))
    expect(body.slice(0, body.indexOf('else')).includes('INPUT_SEQUENCE')).toBe(false)
    expect(dispatch.includes('INPUT_SEQUENCE')).toBe(true)
    expect(body.includes('git tag --list')).toBe(true)
  })
  it('names every signing identity from the event ref, never from the version a manifest claims', () => {
    const jobs = flatten(release)
    expect(jobs.includes('${{ needs.plan.outputs.identity }}')).toBe(true)
    expect(jobs.includes('needs.plan.outputs.ref')).toBe(false)
    expect(jobs.includes('rehearsal')).toBe(false)
    expect(flatten(plan).includes('oidc_ref="$EVENT_REF"')).toBe(true)
  })
  it('gives a fixture no registry step and no image evidence, and a release all of them', () => {
    const jobs = flatten(release)
    // The image signature, the attestations and their download exist only for a release; a fixture signs only the manifest blob.
    const steps = release.split('      - name: ')
    for (const name of ['Log in to GHCR', 'Sign the image digest keylessly', 'Attest the image and its SBOM', 'Download the attested evidence']) {
      const step = steps.find(candidate => candidate.startsWith(name))
      expect(step, name).toBeDefined()
      expect(step!.split('\n').slice(0, 6).join('\n').includes("if: needs.plan.outputs.channel == 'production'"), name).toBe(true)
    }
    expect(jobs.includes('cosign verify --local-image')).toBe(false)
    expect(jobs.includes('--no-upload')).toBe(false)
  })
  it('keeps the release behind the release environment and gives the release job one approval per signature', () => {
    expect(release.includes('      name: release\n')).toBe(true)
    expect(release.includes('id-token: write')).toBe(true)
    expect(workflow.includes('pull_request_target')).toBe(false)
  })
  it('selects the attestation assets from the downloaded DSSE set', () => {
    const step = release.split('      - name: ').find(candidate => candidate.startsWith('Download the attested evidence'))
    expect(step).toBeDefined()
    const body = flatten(step!)
    // download the set once, then select by the decoded payload predicateType; the predicate-type download filter
    // returned no attestations on the registry/image combination used by the tag run.
    expect(body.includes('cosign download attestation --platform=linux/amd64 "$source"')).toBe(true)
    expect(body.includes(':v${VERSION}')).toBe(true)
    expect(body.includes('cosign download attestation --platform=linux/amd64 --predicate-type')).toBe(false)
    expect(body.includes('https://slsa.dev/provenance/v1')).toBe(true)
    expect(body.includes('https://spdx.dev/Document')).toBe(true)
    expect(body.includes('predicateType')).toBe(true)
    for (const asset of ['provenance.attestation.json', 'sbom.attestation.json']) expect(body.includes(asset), asset).toBe(true)
  })
  it('declares every variable a step reads, so no step fails under set -u', () => {
    // A step only sees the env its own block declares plus the runner's variables; a name it reads and does not declare is a
    // production failure the first time the step runs.
    const runner = new Set(['GITHUB_REPOSITORY', 'GITHUB_SHA', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'GITHUB_REF', 'GITHUB_REF_NAME', 'GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY', 'GITHUB_WORKSPACE', 'HOME'])
    const steps = release.split('      - name: ').slice(1)
    const undeclared: string[] = []
    for (const step of steps) {
      const name = step.slice(0, step.indexOf('\n'))
      const body = flatten(step)
      const declared = new Set([...body.matchAll(/^([A-Z_][A-Z0-9_]*): /gm)].map(match => match[1]!))
      const assigned = new Set([...step.matchAll(/^\s*([A-Z_][A-Z0-9_]*)=/gm)].map(match => match[1]!))
      for (const match of step.matchAll(/\$\{([A-Z_][A-Z0-9_]*)\}|\$([A-Z_][A-Z0-9_]*)\b/g)) {
        const variable = match[1] ?? match[2]!
        if (!declared.has(variable) && !assigned.has(variable) && !runner.has(variable)) undeclared.push(`${name}: ${variable}`)
      }
    }
    expect(undeclared).toEqual([])
  })
  it('touches no host: no profile, patch, pull or restart in any step', () => {
    // The header and the summary say what the workflow does not do; no step may do any of it.
    // Every line a step executes, ignoring the summary text that states the same negative.
    const commands = workflow.slice(workflow.indexOf('jobs:')).split('\n')
      .filter(line => /^\s+run: \|/.test(line) || /^\s{10,}/.test(line) && !line.includes('echo "'))
      .join('\n')
    expect(/cordis\.patch\.yml|docker pull|systemctl|dsh-superagent restart/.test(commands)).toBe(false)
  })
})
