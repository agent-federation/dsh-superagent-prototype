/**
 * The Sandcovery CI review workflow (#258, .github/workflows/review-smoke.yml) and its generated input contract.
 *
 * The workflow is a CI job, not a unit test: nothing here runs a container, verifies a real signature or calls a model. What
 * is tested is the file and the code the file runs, without a network: the triggers and the internal-only condition, the
 * read-only permissions, the twenty-minute bound, the two lanes, the digest-only path from the allowlist to `docker run`,
 * the key's single route into the container, the artifact upload and the cleanup, and — end to end on a fixture — the input
 * helper (`scripts/review/prepare-ci-input.mjs`), which the workflow and `scripts/review/ci-smoke.sh` both prepare input
 * with, and the refusal of the digest allowlist that runs before anything is pulled.
 */
import { readFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterAll, describe, expect, it } from 'vitest'
import { parseWorkflowYaml, WorkflowYamlError, type YamlValue } from '../src/ci/workflow-yaml.ts'
import { REVIEWER_IMAGE_REPOSITORY } from '../src/ci/reviewer-image.ts'
import { main as verifyMain } from '../scripts/review/verify-image.ts'

const WORKFLOW = '.github/workflows/review-smoke.yml'
const text = readFileSync(WORKFLOW, 'utf8')
const document = parseWorkflowYaml(text) as Record<string, unknown>

const jobs = document.jobs as Record<string, Job>
const REVIEW = jobs.review!
const CHECK = jobs.check!

interface Step { name?: string; id?: string; uses?: string; if?: string; run?: string; env?: Record<string, YamlValue>; with?: Record<string, YamlValue> }
interface Job { if?: string; 'runs-on'?: unknown; 'timeout-minutes'?: unknown; 'environment'?: unknown; permissions?: Record<string, YamlValue>; env?: Record<string, YamlValue>; steps: Step[] }

/** The steps whose shell script contains `needle`, so a test names the step rather than a line. */
const stepsRunning = (job: Job, needle: string): Step[] => job.steps.filter(step => (step.run ?? '').includes(needle))
const scriptOf = (job: Job): string => job.steps.map(step => step.run ?? '').join('\n')
/** The workflow without its comments: a comment that names a secret or a tag is prose, not a use. */
const code = text.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n')

/** A private scratch directory under the checkout's `.tmp-exec`, which is executable where it matters (see .gitignore). */
const scratch: string[] = []
function scratchDirectory(prefix: string): string {
  const root = join(import.meta.dirname, '..', '.tmp-exec')
  mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(join(root, `${prefix}-`))
  scratch.push(directory)
  return directory
}
afterAll(() => { while (scratch.length > 0) rmSync(scratch.pop()!, { recursive: true, force: true }) })

describe('the workflow file is well formed', () => {
  it('reads as a document with the two lanes, a pull_request trigger and a dispatch that never runs the keyed lane', () => {
    expect(document.name).toBe('Review smoke')
    expect(Object.keys(jobs).sort()).toEqual(['check', 'review'])
    expect(document.on).toEqual({ pull_request: null, workflow_dispatch: null })
    // No pull_request_target: a fork's code never runs beside a secret.
    expect(code).not.toMatch(/pull_request_target/)
    // The dispatch event cannot satisfy either lane's internal condition, so it can only start a run that refuses.
    for (const job of Object.values(jobs)) expect(job.if).toContain("github.event_name == 'pull_request'")
  })

  it('default-deny permissions, and both lanes read-only with packages: read', () => {
    expect(document.permissions).toEqual({})
    for (const job of Object.values(jobs)) expect(job.permissions).toEqual({ contents: 'read', packages: 'read' })
    // No write permission of any kind anywhere: no comment, approval, merge or push path exists to use.
    expect(code).not.toMatch(/(contents|packages|issues|pull-requests|actions|deployments|id-token|security-events):\s*write|write-all/)
  })

  it('runs on the Sandcovery runner and is bounded to twenty minutes', () => {
    for (const job of Object.values(jobs)) {
      expect(job['runs-on']).toBe('${{ env.RUNS_ON }}')
      expect(job['timeout-minutes']).toBe(20)
    }
    expect((document.env as Record<string, unknown>).RUNS_ON).toBe('sandcovery/4x16:cheapest')
  })

  it('declares the review-poc environment on the keyed lane only', () => {
    expect(REVIEW.environment).toBe('review-poc')
    expect(CHECK.environment).toBeUndefined()
  })

  it('is a closed validator first: it lints, refuses references, and prepares the input contract', () => {
    expect(CHECK.steps.some(step => (step.run ?? '').startsWith('scripts/review/ci-smoke.sh dry-run --work "$RUNNER_TEMP/'))).toBe(true)
    expect(CHECK.steps.some(step => (step.run ?? '').includes('verify-image.ts --offline'))).toBe(true)
    // The repository has no linter: the validator's "lint" is the typecheck, `bash -n` and reading every workflow as a
    // document.
    const lint = CHECK.steps.find(step => (step.name ?? '').startsWith('Lint'))
    expect(lint?.run).toContain('tsc --noEmit')
    expect(lint?.run).toContain('bash -n')
    expect(lint?.run).toContain('parseWorkflowYaml')
    // The validator lane never reads a secret and never starts a container.
    expect(JSON.stringify(CHECK)).not.toMatch(/secrets\./)
    expect(scriptOf(CHECK)).not.toMatch(/docker run/)
  })
})

/** The sentence both lanes' refusal steps run, exactly as the workflow writes it. */
const HEAD_REPOSITORY_CHECK = '[ "$HEAD_REPOSITORY" = "$REPOSITORY" ]'

describe('an internal pull request only', () => {
  it('refuses a fork-derived ref in the job condition and again in each lane\'s first step', () => {
    for (const [name, job] of Object.entries(jobs)) {
      expect(job.if, name).toContain('github.event.pull_request.head.repo.full_name == github.repository')
      // The refusal is a step of the lane itself, and it comes before the checkout that brings the code in. The validator
      // lane installs its toolchain first (it needs pnpm and Node to lint and build); the keyed lane's refusal is first.
      // The keyed lane refuses before anything else; the validator lane installs its toolchain first and refuses next, which
      // is still before the code it reads.
      const refusal = job.steps.findIndex(step => (step.run ?? '').includes(HEAD_REPOSITORY_CHECK))
      expect(refusal).toBeGreaterThanOrEqual(0)
      expect(refusal).toBeLessThanOrEqual(3)
    }
    // The keyed lane checks the key's presence as a boolean, never its value.
    expect(REVIEW.steps[0]!.env!.HAS_KEY).toBe("${{ secrets.OPENAI__KEY != '' }}")
  })

  it('binds both lanes to one pull request — the pull request that delivers this file — not to the issue', () => {
    // The issue this work answers is not a pull request: the one-shot target is the pull request that carries the file.
    expect((document.env as Record<string, unknown>).REVIEW_PULL_REQUEST).toBe('284')
    expect((document.env as Record<string, unknown>).ISSUE_NUMBER).toBe('258')
    for (const job of Object.values(jobs)) expect(job.if).toContain('github.event.pull_request.number == fromJSON(env.REVIEW_PULL_REQUEST)')
    for (const job of Object.values(jobs)) expect(job.if).not.toContain('fromJSON(env.ISSUE_NUMBER)')
  })
})

describe('the image is verified by digest and the verified digest is what runs', () => {
  const verify = REVIEW.steps.find(step => step.id === 'image')!
  const run = stepsRunning(REVIEW, 'docker run')[0]!

  it('reads the reference from the checked-in allowlist through verify-image.ts, and requires a verified signature and both attestations', () => {
    expect(verify).toBeDefined()
    expect(verify.run).toContain('scripts/review/verify-image.ts --image "$IMAGE_REFERENCE" --json')
    expect(verify.run).toContain('decision.signature !== "verified"')
    expect(verify.run).toContain('decision.attestations.length !== 2')
    expect(verify.run).toContain('process.env.GITHUB_OUTPUT')
  })

  it('passes only the verified reference to docker run, and needs the step\'s output for it', () => {
    expect(run.env).toMatchObject({ IMAGE: '${{ steps.image.outputs.reference }}' })
    // The launcher never builds, tags or names an image by anything but the verified digest.
    const dockerLines = code.split('\n').filter(line => /docker (run|pull)/.test(line))
    expect(dockerLines.length).toBeGreaterThan(0)
    for (const line of dockerLines) expect(line, line).not.toMatch(/:latest|:v?[0-9]/)
    expect(code).not.toMatch(/docker build/)
  })

  it('pulls the image without leaving a registry credential for the container to read', () => {
    const pull = REVIEW.steps.find(step => (step.run ?? '').includes('docker pull'))!
    expect(pull.run).toContain('docker_config="$RUNNER_TEMP/review-poc/docker"')
    expect(pull.run).toContain('export DOCKER_CONFIG="$docker_config"')
    expect(pull.run).toContain('rm -rf "$docker_config"')
    expect(pull.env).toMatchObject({ GHCR_TOKEN: '${{ secrets.GITHUB_TOKEN }}' })
    // The token reaches docker login on stdin, never on a command line.
    expect(pull.run).toContain('--password-stdin')
    expect(pull.run).not.toMatch(/docker login[^\n]*--password[\s=]/)
  })

  it('fetches the release checksum over HTTPS at TLS 1.2, so a redirect cannot downgrade it', () => {
    const checksum = REVIEW.steps.find(step => (step.run ?? '').includes('checksums.json'))!
    expect(checksum.run).toContain("--proto '=https' --tlsv1.2")
    expect(checksum.run).toContain('https://github.com/sigstore/cosign/releases/download/')
  })

  it('runs cosign from the pinned release, checked against that release\'s own checksum', () => {
    const install = REVIEW.steps.find(step => (step.uses ?? '').startsWith('sigstore/cosign-installer@'))!
    expect(install.uses).toMatch(/@[0-9a-f]{40}$/)
    expect(install.with).toMatchObject({ 'cosign-release': 'v2.4.3' })
    const checksum = REVIEW.steps.find(step => (step.run ?? '').includes('checksums.json'))!
    expect(checksum.run).toContain('_linux_amd64')
    expect(checksum.run).toContain('checksums[file].sha256 !== process.argv[2]')
    expect(checksum.env!.COSIGN_DIGEST_PIN).toBe('${{ env.COSIGN_DIGEST }}')
  })

  it('is explicitly not runnable until the owner admits a digest, and refuses the empty state at its guard', () => {
    expect((document.env as Record<string, unknown>).REVIEW_IMAGE_REFERENCE).toBe('')
    expect(verify.run).toContain('[ -n "$IMAGE_REFERENCE" ]')
    // The first step names the missing piece, so a run of an unset lane says why rather than failing at the pull.
    const guard = REVIEW.steps[0]!
    expect(guard.env!.IMAGE_REFERENCE_SET).toBe("${{ env.REVIEW_IMAGE_REFERENCE != '' }}")
    expect(guard.run).toContain('[ -n "$IMAGE_REFERENCE_SET" ]')
    expect(guard.run).toContain('not runnable')
  })
})

describe('the provider key has one route: the step environment and the container environment', () => {
  it("the keyed lane reads the secret in exactly one place: the container step's environment", () => {
    // A job-level key would be exported to the checkout, the toolchain actions and the uploader; it must not be.
    expect(REVIEW.env).toBeUndefined()
    const withKey = REVIEW.steps.filter(step => JSON.stringify(step.env ?? {}).includes('secrets.OPENAI__KEY'))
    // The container run is the only action-bearing step with the key; the document check has it so that it can refuse to
    // publish it; and no other step has it at all.
    expect(withKey.map(step => step.name)).toEqual(['Refuse anything that is not this internal pull request',
      'Run one review in the verified container',
      "Check both documents, the safe-to-upload mark and the receipt's verdict"])
    expect(withKey[2]!.uses).toBeUndefined()
    // The first step names the key only in its presence check, which is a boolean expression.
    expect(withKey[0]!.env!.HAS_KEY).toBe("${{ secrets.OPENAI__KEY != '' }}")
    expect(withKey[1]!.env).toMatchObject({ OPENAI__KEY: '${{ secrets.OPENAI__KEY }}' })
    // The early check reads only a boolean; the document check reads the value so that it can refuse to publish it.
    const expressions = [...code.matchAll(/secrets\.OPENAI__KEY\s*(!=[^}]*)?/g)].map(match => (match[1] === undefined ? 'value' : 'boolean'))
    expect(expressions).toEqual(['boolean', 'value', 'value'])
  })

  it('no action step receives the key', () => {
    for (const step of REVIEW.steps.filter(entry => entry.uses !== undefined)) expect(JSON.stringify(step), step.uses).not.toContain('OPENAI__KEY')
  })

  it('docker run passes it as -e OPENAI__KEY with no value, so it never appears on a command line', () => {
    const run = stepsRunning(REVIEW, 'docker run')[0]!
    const lines = run.run!.split('\n').filter(line => line.trim().startsWith('-e OPENAI__KEY') || line.includes('-e OPENAI__KEY'))
    expect(lines).toHaveLength(1)
    expect(lines[0]!.trim()).toBe('-e OPENAI__KEY \\')
    // No environment file, no mount of a key, and no echo of the value.
    expect(run.run).not.toMatch(/--env-file|OPENAI__KEY=/)
    // A sentence may name the variable; no step may print its value, so no echo or printf uses the expansion.
    expect(scriptOf(REVIEW)).not.toMatch(/(echo|printf)[^\n]*\$\{?OPENAI__KEY\}?/)
  })

  it('the container runs with the isolation the issue names', () => {
    const run = stepsRunning(REVIEW, 'docker run')[0]!.run!
    for (const flag of ['--read-only', '--tmpfs /tmp:rw,exec,mode=1777', '--cap-drop=ALL', '--security-opt no-new-privileges', '--rm', 'timeout --signal=TERM 900'])
      expect(run, flag).toContain(flag)
    expect(run).toContain('--mount "type=bind,source=$input,destination=/work,readonly"')
    expect(run).toContain('--mount "type=bind,source=$out,destination=/out"')
    // The input is the prepared contract under the runner's temp directory, not the checkout the runner itself uses.
    expect(run).toContain('input="$RUNNER_TEMP/review-poc/input"')
    expect(run).not.toContain('$GITHUB_WORKSPACE')
  })

  it('checks the key is absent from both documents and every output file, without passing it to a child process', () => {
    const check = stepsRunning(REVIEW, 'review.receipt.json').find(step => step.run!.includes('documents.some'))!
    expect(check.if).toBe('always()')
    // The step holds the value so that it can look for it, and it looks for the real value, not for a variable name.
    expect(check.env!.OPENAI__KEY).toBe("${{ secrets.OPENAI__KEY }}")
    expect(check.run).toContain('documents.some(text => text.includes(key))')
    expect(check.run).toContain('no artifact is uploaded')
    // The whole output directory is scanned too, in this process: the key is not a child process's argument, and a scan
    // that cannot complete is a refusal, not a pass.
    expect(check.run).toContain('filesHolding(out, key)')
    expect(check.run).toContain('readdirSync(directory, { withFileTypes: true })')
    expect(check.run).not.toMatch(/spawn|exec|child_process|grep/)
    expect(check.run).toContain('could not be scanned for the key')
  })
})

describe('artifacts, the receipt verdict and the cleanup', () => {
  it('uploads review.run.json and review.receipt.json only from a run that passed every check', () => {
    const upload = REVIEW.steps.find(step => (step.uses ?? '').startsWith('actions/upload-artifact@'))!
    expect(upload.uses).toMatch(/@[0-9a-f]{40}$/)
    // Not `always()`: a run whose document check failed — a missing document, or the key in one — must not publish them.
    expect(upload.if).toBe('${{ success() }}')
    expect(String(upload.with!.path)).toContain('review.run.json')
    expect(String(upload.with!.path)).toContain('review.receipt.json')
    expect(String(upload.with!.path)).toContain('.upload-safe')
    expect(upload.with!['if-no-files-found']).toBe('error')
    // The mark the uploader requires is written only after every refusal in the document check.
    const check = REVIEW.steps.find(step => (step.run ?? '').includes('upload-safe'))!
    expect(check.run!.indexOf('writeFileSync(markFile')).toBeGreaterThan(check.run!.lastIndexOf('no artifact is uploaded'))
  })

  it('fails on a missing document or a refused receipt', () => {
    const check = REVIEW.steps.find(step => (step.run ?? '').includes('receipt.verdict'))!
    expect(check.run).toContain('const missing =')
    expect(check.run).toContain("receipt.verdict !== 'pass' && receipt.verdict !== 'unverified'")
  })

  it('cleans the temporary inputs and the checkout whatever happened', () => {
    const cleanup = REVIEW.steps[REVIEW.steps.length - 1]!
    expect(cleanup.if).toBe('always()')
    expect(cleanup.run).toContain('rm -rf "$RUNNER_TEMP/review-poc"')
    expect(cleanup.run).toContain('find "$GITHUB_WORKSPACE" -mindepth 1 -maxdepth 1 -exec rm -rf {} +')
  })

  it('takes no GitHub write path: no comment, approval, merge or push', () => {
    expect(code).not.toMatch(/gh (pr|issue) (comment|approve|merge|review|create|edit)|gh api[^\n]*--method (POST|PUT|PATCH|DELETE)/)
    expect(code).not.toMatch(/git push|git commit|--auto|auto-merge/)
    expect(code).not.toMatch(/(GITHUB_TOKEN|GH_TOKEN)[^\n]*:(?!.*secrets\.GITHUB_TOKEN)/)
  })

  it('checks out the full history once, and never persists the checkout credential', () => {
    for (const job of Object.values(jobs)) {
      const checkout = job.steps.find(step => (step.uses ?? '').startsWith('actions/checkout@'))!
      expect(checkout.with).toMatchObject({ 'fetch-depth': 0, 'persist-credentials': false })
    }
  })
})

describe('scripts/review/prepare-ci-input.mjs and the launcher', () => {
  /** Runs the helper and returns its exit status, its stdout and its stderr. */
  const helper = (argv: string[]): { status: number | null; stdout: string; stderr: string } => {
    const result = spawnSync(process.execPath, ['scripts/review/prepare-ci-input.mjs', ...argv], { encoding: 'utf8' })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr }
  }

  it('makes the workflow\'s input contract for a fixture pull request, and refuses the arguments a reviewer could not trust', () => {
    const work = scratchDirectory('review-ci-input')
    const fixture = JSON.parse(helper(['fixture', '--dir', join(work, 'checkout')]).stdout) as { base: string; head: string; repository: string; prNumber: number }
    const common = ['--checkout', join(work, 'checkout'), '--repository', 'sandcovery/review-fixture', '--pr', '1', '--base', fixture.base, '--head', fixture.head]
    const prepared = helper([...common, '--out', join(work, 'contract')])
    expect(prepared.status).toBe(0)
    const facts = JSON.parse(prepared.stdout) as { dir: string; paths: string[]; bundleDigest: string; base: string; head: string }
    expect(facts.paths).toEqual(['docs/README.md', 'src/legacy-v2.ts', 'src/legacy.ts', 'src/math.ts'])
    expect(facts.bundleDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
    const invocation = JSON.parse(readFileSync(join(facts.dir, 'invocation.json'), 'utf8')) as Record<string, unknown>
    expect(invocation).toMatchObject({ kind: 'review.invocation/0', target: { repository: 'sandcovery/review-fixture', prNumber: 1, baseSha: fixture.base, headSha: fixture.head, event: 'synchronize' },
      verification: { mode: 'chain' }, publication: { mode: 'artifact' }, delegation: { authority: { mayPost: false, mayMerge: false, mayApprove: false } } })
    for (const file of ['repo.bundle', 'delegation.json', 'issuer.pem']) expect(readFileSync(join(facts.dir, file)).length, file).toBeGreaterThan(0)

    // The refusals, each with unique inputs: an output inside the checkout, a head the checkout is not at, a tag-shaped
    // pull request number, a short base SHA and a model that is not the contract's identifier all stop before anything is
    // written.
    expect(helper(['--checkout', join(work, 'checkout'), '--repository', 'sandcovery/review-fixture', '--pr', '1',
      '--base', fixture.base, '--head', fixture.head, '--out', join(work, 'checkout', 'out')]).stderr).toMatch(/--out must not be inside --checkout/)
    expect(helper(['--checkout', join(work, 'checkout'), '--repository', 'sandcovery/review-fixture', '--pr', '1',
      '--base', fixture.base, '--head', 'f'.repeat(40), '--out', join(work, 'b')]).stderr).toMatch(/not the pull request's head/)
    expect(helper(['--checkout', join(work, 'checkout'), '--repository', 'sandcovery/review-fixture', '--pr', 'latest',
      '--base', fixture.base, '--head', fixture.head, '--out', join(work, 'c')]).stderr).toMatch(/--pr must be a positive integer/)
    expect(helper(['--checkout', join(work, 'checkout'), '--repository', 'sandcovery/review-fixture', '--pr', '1',
      '--base', fixture.base.slice(0, 12), '--head', fixture.head, '--out', join(work, 'd')]).stderr).toMatch(/40-character commit ids/)
    expect(helper(['--checkout', join(work, 'checkout'), '--repository', 'sandcovery/review-fixture', '--pr', '1',
      '--base', fixture.base, '--head', fixture.head, '--model', 'not a model', '--out', join(work, 'e')]).stderr)
      .toMatch(/the model is not the contract's model identifier/)
  }, 60_000)

  it('takes no executable input: the helper runs the absolute Git and never one its arguments name', () => {
    const helperText = readFileSync('scripts/review/prepare-ci-input.mjs', 'utf8')
    expect(helperText).toContain("const GIT = '/usr/bin/git'")
    expect(helperText).not.toMatch(/--git|values\.git|accessSync/)
  })

  it('prepares nothing without a signing key, and the documents the local real-key smoke also builds', () => {
    const helperText = readFileSync('scripts/review/prepare-ci-input.mjs', 'utf8')
    // A provider key has no business near an input helper.
    expect(helperText).not.toMatch(/OPENAI__KEY|sk-/)
    for (const field of ['review.invocation/0', 'review.delegation/0', 'signDelegation', 'CONTAINER_ENGINE_VERSION', 'canonicalJson', 'strictDiffPaths'])
      expect(helperText, field).toContain(field)
  })
})

describe('the references a launcher may not use are refused before any registry request', () => {
  const runVerify = (argv: string[]): number => {
    const previous = process.env.GITHUB_REPOSITORY
    process.env.GITHUB_REPOSITORY = 'agent-federation/dsh-superagent-prototype'
    try { return verifyMain(argv) } finally {
      if (previous === undefined) delete process.env.GITHUB_REPOSITORY
      else process.env.GITHUB_REPOSITORY = previous
    }
  }

  it('refuses latest, a branch tag and a bare digest offline, which is what the validator lane asserts', () => {
    for (const reference of [`${REVIEWER_IMAGE_REPOSITORY}:latest`, `${REVIEWER_IMAGE_REPOSITORY}:main`, `sha256:${'a'.repeat(64)}`])
      expect(runVerify(['--offline', '--image', reference]), reference).not.toBe(0)
  })
})

describe('the workflow YAML reader', () => {
  it('refuses what it cannot read faithfully rather than guessing', () => {
    expect(() => parseWorkflowYaml('a: &anchor\n  b: 1\n')).toThrow(WorkflowYamlError)
    expect(() => parseWorkflowYaml('jobs:\n  \tstep: 1\n')).toThrow(/tab/)
    expect(() => parseWorkflowYaml('a: [1, 2\n')).toThrow(/close/)
    expect(() => parseWorkflowYaml('a: 1\n  b: 2\n')).toThrow(/indentation/)
  })

  it('reads the shapes the workflows use: nested blocks, column-0 sequences, block scalars and flow forms', () => {
    expect(parseWorkflowYaml('on:\n  push:\n    branches: [main]\n  pull_request:\n')).toEqual({ on: { push: { branches: ['main'] }, pull_request: null } })
    expect(parseWorkflowYaml('steps:\n  - name: one\n    run: |\n      set -e\n      echo hi\n  - uses: a/b@c\n')).toEqual({ steps: [{ name: 'one', run: 'set -e\necho hi\n' }, { uses: 'a/b@c' }] })
    expect(parseWorkflowYaml('permissions: {}\nid: 2\nyes: true\nquoted: "a: b"\n')).toEqual({ permissions: {}, id: 2, yes: true, quoted: 'a: b' })
    // An escaped quote inside a double-quoted scalar neither ends it nor starts a comment.
    expect(parseWorkflowYaml('a: "x \\"# y" # tail\nb: ["p \\"q", 2]\n'))
      .toEqual({ a: 'x "# y', b: ['p "q', 2] })
  })
})
