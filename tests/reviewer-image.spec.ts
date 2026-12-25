/**
 * The review-engine image's digest allowlist and launch policy (#257). The image build and its keyless signature are CI
 * jobs, not unit tests; what is tested here, without a network, is the decision a launcher makes before it runs a container:
 * a tag (and `latest`) is never launchable, an unlisted or retired digest is refused, a checked-in allowlist names only this
 * repository's release workflow at `main`, and the cosign arguments are exactly the identity the allowlist pins. The
 * workflow itself is read as text and as parsed YAML where a shape matters: its triggers, its permissions and the absence of
 * any `latest` tag.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GITHUB_OIDC_ISSUER, REVIEWER_IMAGE_ATTESTATION_TYPES, REVIEWER_IMAGE_REPOSITORY, REVIEWER_IMAGE_WORKFLOW,
  ReviewerImagePolicyError, cosignVerifyArguments, cosignVerifyAttestationArguments, decideReviewerImage,
  parseReviewerImageAllowlist, parseReviewerImageReference, reviewerImageAllowlistEntry, reviewerImageReferenceText,
  reviewerImageRepository, reviewerImageSigningIdentity,
} from '../src/ci/reviewer-image.ts'
import { main as verifyMain } from '../scripts/review/verify-image.ts'

const REPOSITORY = 'agent-federation/dsh-superagent-prototype'
const DIGEST_A = `sha256:${'a'.repeat(64)}`
const DIGEST_B = `sha256:${'b'.repeat(64)}`
const DIGEST_C = `sha256:${'c'.repeat(64)}`
const REVISION = '1'.repeat(40)
const REFERENCE_A = `${REVIEWER_IMAGE_REPOSITORY}@${DIGEST_A}`
const IDENTITY = `https://github.com/${REPOSITORY}/${REVIEWER_IMAGE_WORKFLOW}@refs/heads/main`

/** One valid entry, so a test varies exactly the field it is about. */
function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'review-engine-runner-111111111111',
    status: 'active',
    repository: REVIEWER_IMAGE_REPOSITORY,
    digest: DIGEST_A,
    signingIdentity: IDENTITY,
    oidcIssuer: GITHUB_OIDC_ISSUER,
    sourceRevision: REVISION,
    workflowRun: { runId: '1234', runAttempt: '1' },
    note: 'Built by the fixture.',
    ...overrides,
  }
}

/** One allowlist document, so a test varies exactly the field it is about. */
function allowlist(entries: Record<string, unknown>[] = [entry()], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { kind: 'reviewer-image.digests/1', imageRepository: REVIEWER_IMAGE_REPOSITORY, signingIdentity: IDENTITY,
    oidcIssuer: GITHUB_OIDC_ISSUER, entries, ...overrides }
}

const parse = (document: unknown) => parseReviewerImageAllowlist(document, REPOSITORY)
/** The verifier reads the expected identity from the environment; the tests fix it to this repository. */
const runVerify = (argv: string[]): number => {
  const previous = process.env.GITHUB_REPOSITORY
  process.env.GITHUB_REPOSITORY = REPOSITORY
  try { return verifyMain(argv) } finally {
    if (previous === undefined) delete process.env.GITHUB_REPOSITORY
    else process.env.GITHUB_REPOSITORY = previous
  }
}
const decide = (document: unknown, reference: string) => decideReviewerImage(parse(document), reference)

const scratch: string[] = []
/** A private directory under the checkout's `.tmp-exec`, which is executable where it matters; see `fakeCosign`. */
function scratchDirectory(prefix: string): string {
  const root = join(import.meta.dirname, '..', '.tmp-exec')
  mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(join(root, `${prefix}-`))
  scratch.push(directory)
  return directory
}
function temporaryAllowlist(document: unknown): string {
  const directory = scratchDirectory('reviewer-image')
  const path = join(directory, 'digests.json')
  writeFileSync(path, JSON.stringify(document))
  return path
}
afterEach(() => { while (scratch.length) rmSync(scratch.pop()!, { recursive: true, force: true }) })

/**
 * A cosign stand-in that records its arguments and answers with one status. It is written into the checkout's
 * `.tmp-exec` because a sandbox may mount /tmp noexec (see .gitignore), and a script there could not be started at all.
 */
function fakeCosign(status: number): { path: string; calls: () => string[][] } {
  const directory = scratchDirectory('reviewer-image-cosign')
  const log = join(directory, 'calls')
  const path = join(directory, 'cosign')
  const record = join(directory, 'record.mjs')
  // A Node script, not a shell one: Node's own path resolves the `#!`, so no /bin/sh is involved.
  writeFileSync(record, `import { appendFileSync } from 'node:fs'\nappendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n')\nprocess.exit(${status})\n`)
  writeFileSync(path, `#!${process.execPath}\n` + readFileSync(record, 'utf8'), { mode: 0o755 })
  return { path, calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => line.split(' ')) }
}

describe('the checked-in digest allowlist', () => {
  const document = JSON.parse(readFileSync('ops/reviewer-image.digests.json', 'utf8'))

  it('is a valid allowlist that names this repository\'s release workflow at main and the review-engine image', () => {
    const parsed = parse(document)
    expect(parsed.imageRepository).toBe(REVIEWER_IMAGE_REPOSITORY)
    expect(parsed.signingIdentity).toBe(IDENTITY)
    expect(parsed.oidcIssuer).toBe(GITHUB_OIDC_ISSUER)
    for (const item of parsed.entries) {
      expect(item.repository).toBe(REVIEWER_IMAGE_REPOSITORY)
      expect(item.signingIdentity).toBe(IDENTITY)
      expect(item.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(item.sourceRevision).toMatch(/^[0-9a-f]{40}$/)
    }
  })

  it('admits nothing until a reviewed pull request adds a digest, and does not invent one', () => {
    // The file ships with no entry: a digest is published by a real workflow run and added here by a person. A test that
    // expected one would be asking for a made-up signature.
    expect(parse(document).entries).toEqual([])
  })

  it('refuses `latest`, every tag and every unlisted digest against the checked-in file', () => {
    const parsed = parse(document)
    for (const reference of [`${REVIEWER_IMAGE_REPOSITORY}:latest`, `${REVIEWER_IMAGE_REPOSITORY}:main`,
      `${REVIEWER_IMAGE_REPOSITORY}@${DIGEST_A}`, `${REVIEWER_IMAGE_REPOSITORY}@${DIGEST_B}`])
      expect(decideReviewerImage(parsed, reference).allowed, reference).toBe(false)
  })
})

describe('a launchable reference is a digest and never a tag', () => {
  it('reads repository and digest from the one accepted form', () => {
    expect(parseReviewerImageReference(`${REVIEWER_IMAGE_REPOSITORY}@${DIGEST_A}`))
      .toEqual({ repository: REVIEWER_IMAGE_REPOSITORY, digest: DIGEST_A })
    expect(reviewerImageReferenceText({ repository: REVIEWER_IMAGE_REPOSITORY, digest: DIGEST_A })).toBe(REFERENCE_A)
  })

  it('refuses `latest`, on its own and in the reported variants', () => {
    for (const reference of [`${REVIEWER_IMAGE_REPOSITORY}:latest`, 'review-engine-runner:latest', 'ghcr.io/agent-federation/review-engine-runner:latest'])
      expect(() => parseReviewerImageReference(reference)).toThrow(/latest/)
  })

  it('refuses a tag, a digest with a tag beside it, and a bare digest', () => {
    for (const reference of [`${REVIEWER_IMAGE_REPOSITORY}:v1.0.0`, `${REVIEWER_IMAGE_REPOSITORY}:main`,
      `${REVIEWER_IMAGE_REPOSITORY}:v1.0.0@${DIGEST_A}`, DIGEST_A, '', `docker://${REFERENCE_A}`])
      expect(() => parseReviewerImageReference(reference), reference).toThrow(ReviewerImagePolicyError)
  })

  it('refuses a digest that is not sha256 with 64 lowercase hex characters', () => {
    for (const digest of [`sha256:${'A'.repeat(64)}`, `sha256:${'a'.repeat(63)}`, `sha256:${'a'.repeat(65)}`, `sha512:${'a'.repeat(64)}`, 'latest', ` ${DIGEST_A}`])
      expect(() => parseReviewerImageReference(`${REVIEWER_IMAGE_REPOSITORY}@${digest}`), digest).toThrow(ReviewerImagePolicyError)
  })
})

describe('the allowlist decision', () => {
  it('allows the digest of an active entry and names it', () => {
    const decision = decide(allowlist(), REFERENCE_A)
    expect(decision.allowed).toBe(true)
    if (!decision.allowed) throw new Error('unreachable')
    expect(decision.entry.id).toBe('review-engine-runner-111111111111')
    expect(decision.reference).toBe(REFERENCE_A)
  })

  it('refuses an unlisted digest, and says it is not in the allowlist', () => {
    const decision = decide(allowlist(), `${REVIEWER_IMAGE_REPOSITORY}@${DIGEST_B}`)
    expect(decision.allowed).toBe(false)
    if (decision.allowed) throw new Error('unreachable')
    expect(decision.reason).toMatch(/not in the digest allowlist/)
  })

  it('refuses a digest only a retired entry names, so a rollback does not re-enable a withdrawn image', () => {
    const decision = decide(allowlist([entry(), entry({ id: 'old', status: 'retired', digest: DIGEST_B }), entry({ id: 'new', digest: DIGEST_C })]),
      `${REVIEWER_IMAGE_REPOSITORY}@${DIGEST_B}`)
    expect(decision.allowed).toBe(false)
    if (decision.allowed) throw new Error('unreachable')
    expect(decision.reason).toMatch(/old.*retired/)
    // The retired entry does not shadow the active one beside it.
    expect(decide(allowlist([entry({ id: 'old', status: 'retired', digest: DIGEST_B }), entry({ id: 'new', digest: DIGEST_C })]),
      `${REVIEWER_IMAGE_REPOSITORY}@${DIGEST_C}`).allowed).toBe(true)
  })

  it('refuses another repository even when the digest matches an entry', () => {
    const decision = decide(allowlist(), `ghcr.io/someone-else/review-engine-runner@${DIGEST_A}`)
    expect(decision.allowed).toBe(false)
    if (decision.allowed) throw new Error('unreachable')
    expect(decision.reason).toMatch(/not the review-engine image repository/)
  })

  it('refuses `latest` and a tag before reading any entry', () => {
    for (const reference of [`${REVIEWER_IMAGE_REPOSITORY}:latest`, `${REVIEWER_IMAGE_REPOSITORY}:v1`]) {
      const decision = decide(allowlist(), reference)
      expect(decision.allowed).toBe(false)
    }
  })

  it('allows a digest after a tag is removed from the reference: the tag form is what is refused', () => {
    expect(decide(allowlist(), `${REVIEWER_IMAGE_REPOSITORY}:v1@${DIGEST_A}`).allowed).toBe(false)
    expect(decide(allowlist(), REFERENCE_A).allowed).toBe(true)
  })
})

describe('the allowlist file is read fail-closed', () => {
  it('refuses another kind, repository or issuer', () => {
    expect(() => parse(allowlist([], { kind: 'reviewer-image.digests/2' }))).toThrow(/kind/)
    expect(() => parse(allowlist([], { imageRepository: 'ghcr.io/someone/review-engine-runner' }))).toThrow(/review-engine image/)
    expect(() => parse(allowlist([], { oidcIssuer: 'https://accounts.google.com' }))).toThrow(/oidcIssuer/)
    expect(() => parse(allowlist([], { signingIdentity: `https://github.com/someone/else/${REVIEWER_IMAGE_WORKFLOW}@refs/heads/main` }))).toThrow(/signingIdentity/)
  })

  it('refuses an identity that is another workflow, another ref, or this workflow on a pull-request ref', () => {
    for (const signingIdentity of [
      `https://github.com/${REPOSITORY}/.github/workflows/release.yml@refs/heads/main`,
      `https://github.com/${REPOSITORY}/${REVIEWER_IMAGE_WORKFLOW}@refs/tags/v1.0.0`,
      `https://github.com/${REPOSITORY}/${REVIEWER_IMAGE_WORKFLOW}@refs/pull/1/merge`,
      `https://github.com/${REPOSITORY}/${REVIEWER_IMAGE_WORKFLOW}@refs/heads/release`,
      `https://github.com/${REPOSITORY}/${REVIEWER_IMAGE_WORKFLOW}`,
    ]) expect(() => parse(allowlist([entry({ signingIdentity })])), signingIdentity).toThrow(/signing identity/)
  })

  it('refuses an entry with a tag, a short or uppercase digest, or another repository', () => {
    for (const digest of ['latest', 'sha256:abc', DIGEST_A.toUpperCase(), `${DIGEST_A}:v1`])
      expect(() => parse(allowlist([entry({ digest })])), digest).toThrow(/digest/)
    expect(() => parse(allowlist([entry({ repository: 'ghcr.io/someone/review-engine-runner' })]))).toThrow(/review-engine image/)
  })

  it('refuses a missing or malformed field instead of a default', () => {
    for (const overrides of [{ id: '' }, { status: 'draft' }, { sourceRevision: REVISION.slice(0, 12) },
      { sourceRevision: 'z'.repeat(40) }, { workflowRun: undefined }, { workflowRun: { runId: '0', runAttempt: '1' } },
      { workflowRun: { runId: '1', runAttempt: 'x' } }, { oidcIssuer: '' }])
      expect(() => parse(allowlist([entry(overrides)])), JSON.stringify(overrides)).toThrow(ReviewerImagePolicyError)
    expect(() => parse(allowlist([entry({ repository: undefined })]))).toThrow(/repository/)
  })

  it('refuses duplicate ids and duplicate digests', () => {
    expect(() => parse(allowlist([entry(), entry({ digest: DIGEST_B })]))).toThrow(/two allowlist entries have the id/)
    expect(() => parse(allowlist([entry(), entry({ id: 'other' })]))).toThrow(/two allowlist entries name the digest/)
  })

  it('accepts a file with no entries, which admits nothing', () => {
    expect(parse(allowlist([])).entries).toEqual([])
  })

  it('refuses a file that is not an object with an entries array', () => {
    for (const document of [null, [], 'x', {}, 0, allowlist([], { entries: undefined }), allowlist([], { entries: {} })])
      expect(() => parse(document), String(JSON.stringify(document)?.slice(0, 40))).toThrow(ReviewerImagePolicyError)
  })

  it('derives the expected identity from the repository in the environment, never from the file', () => {
    // reviewerImageRepository() prefers GITHUB_REPOSITORY, which a test host sets only under GitHub Actions.
    const fork = (name: string) => ({ ...process.env, GITHUB_REPOSITORY: undefined, DSH_REVIEWER_IMAGE_REPOSITORY: name })
    expect(reviewerImageRepository(fork('acme/fork'))).toBe('acme/fork')
    expect(reviewerImageRepository({ GITHUB_REPOSITORY: 'acme/fork', DSH_REVIEWER_IMAGE_REPOSITORY: 'other/repo' })).toBe('acme/fork')
    expect(reviewerImageSigningIdentity('acme/fork')).toBe('https://github.com/acme/fork/.github/workflows/review-image.yml@refs/heads/main')
    // The checked-in file names this repository's workflow, so a fork that did not rewrite it is refused.
    expect(() => parseReviewerImageAllowlist(allowlist(), 'acme/fork')).toThrow(/acme\/fork/)
    const forked = reviewerImageSigningIdentity('acme/fork')
    expect(() => parseReviewerImageAllowlist(allowlist([entry({ signingIdentity: forked })], { signingIdentity: forked }), 'acme/fork')).not.toThrow()
    expect(() => reviewerImageRepository(fork('../etc'))).toThrow(/owner\/name/)
  })
})

describe('the cosign arguments', () => {
  it('pins the identity and the issuer the allowlist names, and the reference', () => {
    const parsed = parse(allowlist())
    const verified = cosignVerifyArguments(parsed.entries[0]!, REFERENCE_A)
    expect(verified.args).toEqual(['verify', '--certificate-identity', IDENTITY,
      '--certificate-oidc-issuer', GITHUB_OIDC_ISSUER, REFERENCE_A])
  })

  it('asks for the provenance and the SBOM at the same identity', () => {
    const parsed = parse(allowlist())
    for (const type of REVIEWER_IMAGE_ATTESTATION_TYPES) {
      const verified = cosignVerifyAttestationArguments(parsed.entries[0]!, type, REFERENCE_A)
      expect(verified.args).toEqual(['verify-attestation', '--type', type, '--certificate-identity', IDENTITY,
        '--certificate-oidc-issuer', GITHUB_OIDC_ISSUER, REFERENCE_A])
    }
    expect(() => cosignVerifyAttestationArguments(parsed.entries[0]!, 'custom', REFERENCE_A)).toThrow(/attestation types/)
  })

  it('never passes an identity-free verify: an `--certificate-identity-regexp` or a missing identity is not what it builds', () => {
    const parsed = parse(allowlist())
    const args = cosignVerifyArguments(parsed.entries[0]!, REFERENCE_A).args
    expect(args).toContain('--certificate-identity')
    expect(args).not.toContain('--certificate-identity-regexp')
    expect(args[args.indexOf('--certificate-identity') + 1]).toBe(IDENTITY)
  })
})

describe('the entry a release run offers for review', () => {
  it('builds an entry from the digest, the source commit and the run', () => {
    const offered = reviewerImageAllowlistEntry({ digest: DIGEST_A, sourceRevision: REVISION, workflowRunId: '1234', workflowRunAttempt: '1', repository: REPOSITORY })
    expect(offered).toMatchObject({ status: 'active', repository: REVIEWER_IMAGE_REPOSITORY, digest: DIGEST_A,
      signingIdentity: IDENTITY, oidcIssuer: GITHUB_OIDC_ISSUER, sourceRevision: REVISION, workflowRun: { runId: '1234', runAttempt: '1' } })
    // The entry it offers is one the policy accepts.
    expect(decide(allowlist([offered as unknown as Record<string, unknown>]), REFERENCE_A).allowed).toBe(true)
  })

  it('refuses to offer an entry from a tag, a short digest or a short revision', () => {
    for (const options of [{ digest: 'latest', sourceRevision: REVISION, workflowRunId: '1', workflowRunAttempt: '1' },
      { digest: DIGEST_A, sourceRevision: REVISION.slice(0, 40 - 1), workflowRunId: '1', workflowRunAttempt: '1' },
      { digest: DIGEST_A, sourceRevision: REVISION, workflowRunId: '0', workflowRunAttempt: '1' }])
      expect(() => reviewerImageAllowlistEntry(options)).toThrow(ReviewerImagePolicyError)
  })
})

describe('scripts/review/verify-image.ts', () => {
  it('refuses `latest` with exit 1 and runs no cosign', () => {
    const cosign = fakeCosign(0)
    const status = runVerify(['--image', `${REVIEWER_IMAGE_REPOSITORY}:latest`, '--allowlist', temporaryAllowlist(allowlist()), '--cosign', cosign.path])
    expect(status).toBe(1)
    expect(() => cosign.calls()).toThrow()
  })

  it('refuses an unlisted digest with exit 1', () => {
    expect(runVerify(['--image', `${REVIEWER_IMAGE_REPOSITORY}@${DIGEST_B}`, '--allowlist', temporaryAllowlist(allowlist()), '--cosign', fakeCosign(0).path, '--json'])).toBe(1)
  })

  it('verifies an allowlisted digest with cosign in offline mode and does not contact a registry', () => {
    const cosign = fakeCosign(0)
    expect(runVerify(['--image', REFERENCE_A, '--allowlist', temporaryAllowlist(allowlist()), '--cosign', cosign.path, '--offline'])).toBe(0)
    expect(() => cosign.calls()).toThrow()
  })

  it('runs cosign verify and both attestation checks with the allowlisted identity, and passes when they do', () => {
    const cosign = fakeCosign(0)
    expect(runVerify(['--image', REFERENCE_A, '--allowlist', temporaryAllowlist(allowlist()), '--cosign', cosign.path])).toBe(0)
    const calls = cosign.calls()
    expect(calls).toEqual([
      ['verify', '--certificate-identity', IDENTITY, '--certificate-oidc-issuer', GITHUB_OIDC_ISSUER, REFERENCE_A],
      ['verify-attestation', '--type', REVIEWER_IMAGE_ATTESTATION_TYPES[0], '--certificate-identity', IDENTITY, '--certificate-oidc-issuer', GITHUB_OIDC_ISSUER, REFERENCE_A],
      ['verify-attestation', '--type', REVIEWER_IMAGE_ATTESTATION_TYPES[1], '--certificate-identity', IDENTITY, '--certificate-oidc-issuer', GITHUB_OIDC_ISSUER, REFERENCE_A],
    ])
  })

  it('fails with exit 3 when cosign refuses the signature, before asking for an attestation', () => {
    const cosign = fakeCosign(1)
    expect(runVerify(['--image', REFERENCE_A, '--allowlist', temporaryAllowlist(allowlist()), '--cosign', cosign.path])).toBe(3)
    expect(cosign.calls()).toHaveLength(1)
  })

  it('fails with exit 3 when cosign is not installed', () => {
    expect(runVerify(['--image', REFERENCE_A, '--allowlist', temporaryAllowlist(allowlist()), '--cosign', '/nonexistent/cosign'])).toBe(3)
  })

  it('refuses an unreadable or invalid allowlist with exit 2', () => {
    expect(runVerify(['--image', REFERENCE_A, '--allowlist', '/nonexistent/digests.json'])).toBe(2)
    expect(runVerify(['--image', REFERENCE_A, '--allowlist', temporaryAllowlist(allowlist([], { oidcIssuer: 'x' }))])).toBe(2)
  })

  it('refuses a missing --image with exit 2', () => {
    expect(runVerify([])).toBe(2)
  })
})

describe('the release workflow', () => {
  const text = readFileSync('.github/workflows/review-image.yml', 'utf8')
  /** A line with its trailing comment removed, so a comment that names `latest` does not count as a push. */
  const code = text.split('\n').map(line => line.replace(/\s+#.*$/, ''))
  const between = (from: string, to: string): string => {
    const joined = code.join('\n')
    return joined.slice(joined.indexOf(from), joined.indexOf(to))
  }

  it('runs on a push to main and on an operator dispatch, and on nothing else', () => {
    // The triggers end at the top-level `permissions:` line, past the comments that explain them.
    const triggers = between('\non:', '\npermissions:')
    expect(triggers).toMatch(/push:\s*\n\s*branches:\s*\[main\]/)
    expect(triggers).toMatch(/workflow_dispatch:/)
    expect(triggers).not.toMatch(/pull_request/)
    expect(triggers).not.toMatch(/tags:/)
  })

  it('asks for exactly the permissions the push and the signing need', () => {
    const job = between('\n  publish:', '\n    steps:')
    expect(job).toMatch(/contents: read/)
    expect(job).toMatch(/packages: write/)
    expect(job).toMatch(/id-token: write/)
    expect(job).not.toMatch(/contents: write|write-all/)
    // The only token is the job's own: the one `secrets.` expression is the packages login, and there is no other.
    expect(text.match(/secrets\.[A-Za-z_]+/g)).toEqual(['secrets.GITHUB_TOKEN'])
  })

  it('pushes by digest and never a `latest` tag or a moving tag', () => {
    const pushes = code.filter(line => /--push\b|push=true/.test(line))
    expect(pushes.length).toBeGreaterThan(0)
    for (const line of code) expect(line, line).not.toMatch(/:latest\b/)
    // The only tag a push names is the source commit, so nothing can later resolve it to another image.
    for (const line of code.filter(line => /--tag\b/.test(line))) expect(line, line).toMatch(/\$\{SHA\}/)
    expect(text).toMatch(/imagetools inspect/)
  })

  it('signs keyless and verifies with the identity the allowlist names', () => {
    expect(text).toMatch(/cosign sign --yes/)
    expect(text).toMatch(/cosign verify "\$IMAGE"/)
    expect(text).toMatch(/--certificate-oidc-issuer https:\/\/token\.actions\.githubusercontent\.com/)
    expect(text).toMatch(/refs\/heads\/main/)
    // The identity is the one the policy module builds, so the workflow and the allowlist cannot drift apart by typo.
    expect(text).toContain(reviewerImageSigningIdentity('${GITHUB_REPOSITORY}'))
  })

  it('attests provenance and an SBOM and reads both back', () => {
    expect(text).toMatch(/--type slsaprovenance1/)
    expect(text).toMatch(/--type spdxjson/)
    expect(text).toMatch(/cosign verify-attestation/)
    for (const type of REVIEWER_IMAGE_ATTESTATION_TYPES) expect(text).toContain(type)
  })

  it('passes the values its steps read through step env, so the shell sees them as its own', () => {
    // A `${{ }}` expression is read by the runner before the shell starts, so a value a step reads with `$NAME` has to be
    // that step's env; a job-level value is not in the shell's environment, and the build would quietly use an empty one.
    const steps = text.split(/\n {6}- (?:name|uses): /).slice(1)
    const read = /(?:^|[^A-Za-z0-9_])\$\{?(NODE_IMAGE|PYTHON_IMAGE|NODE_DIGEST|PYTHON_DIGEST|PR_AGENT_VERSION|ZOD_VERSION|SHA|IMAGE|DIGEST|IDENTITY)(?![A-Za-z0-9_])/g
    let checked = 0
    for (const step of steps) {
      const stepEnv = step.slice(step.indexOf('\n        env:'), step.indexOf('\n        run:'))
      for (const match of step.matchAll(read)) {
        const name = match[1]!
        expect(stepEnv, `the step that reads ${name} passes it through env`).toContain(`\n          ${name}:`)
        checked += 1
      }
    }
    expect(checked).toBeGreaterThan(0)
  })

  it('pins every action by a full commit SHA and records it in the pin file CI checks', () => {
    const uses = code.filter(line => /^\s*(-\s*)?uses:/.test(line))
    expect(uses.length).toBeGreaterThan(0)
    for (const line of uses) expect(line, line).toMatch(/uses:\s+[\w.-]+\/[\w.-]+@[0-9a-f]{40}\s*$/)
    const pins = JSON.parse(readFileSync('.github/workflows/action-pins.json', 'utf8')) as { pins: Record<string, unknown> }
    for (const line of uses) {
      const [action, ref] = line.trim().replace(/^-\s*/, '').replace(/^uses:\s+/, '').split('@')
      expect(pins.pins[`${action}@${ref}`], line).toBeDefined()
    }
  })

  it('never writes the allowlist: a release run offers the entry and a reviewed pull request adds it', () => {
    expect(text).not.toMatch(/reviewer-image\.digests\.json[^\n]*>>/)
    expect(text).not.toMatch(/gh pr create|git commit|git push origin main/)
    expect(text).toMatch(/reviewerImageAllowlistEntry/)
  })

  it('builds the image from the pushed commit with the pinned runtime inputs, resolved to digests', () => {
    expect(text).toMatch(/docker\/review-runner\/Dockerfile/)
    expect(text).toMatch(/pnpm install --frozen-lockfile/)
    expect(text).toMatch(/SHA: \$\{\{ github\.sha \}\}/)
    expect(text).toMatch(/node:26\.15\.1-bookworm-slim/)
    expect(text).toMatch(/python:3\.12-slim-bookworm/)
    expect(text).toMatch(/PR_AGENT_VERSION: 0\.51\.0/)
    // The release pins each base by the digest its tag resolves to, and passes that digest as a build argument.
    expect(text).toMatch(/--build-arg "NODE_IMAGE=\$\{NODE_IMAGE\}@\$\{NODE_DIGEST\}"/)
    expect(text).toMatch(/--build-arg "PYTHON_IMAGE=\$\{PYTHON_IMAGE\}@\$\{PYTHON_DIGEST\}"/)
  })
})
