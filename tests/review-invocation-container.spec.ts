/**
 * The container-profile slice of #254 (`docs/design/reviewer-runtime-container.md`, phase 1): the runner image's
 * engine profile, a `git bundle` as the repository input, the refusal artifact and the receipt beside it on the CLI catch
 * path (#283), and the provider value seam.
 *
 * The engine is a fake executable behind the real PR-Agent adapter, as in `review-invocation-cli.spec.ts`; the bundle
 * and clone are real repositories in the test's own temporary directory, and no provider key exists.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { canonicalJson } from '../src/packs/jcs.ts'
import { mapPrAgentOutput } from '../src/review/engines/pr-agent.ts'
import { createDelegationKeys, signDelegation, type ReviewDelegationPayload } from '../src/review/delegation.ts'
import { strictDiffPaths } from '../src/review/diff.ts'
import { runReviewInvocation } from '../src/review/runner.ts'
import { CONTAINER_ENGINE_COMMAND, CONTAINER_ENGINE_VERSION, resolveContainerProfile } from '../src/review/engines/container-profile.ts'
import { artifactDigest, type ReviewArtifact } from '../src/review/invocation.ts'
import { bundlesV3, privilegedCli } from './fixtures/container-identity.ts'
import { gitEnv } from './fixtures/git.ts'

const FILE = 'src/math.ts'
const RAW = JSON.stringify({ review: { key_issues_to_review: [{ relevant_file: FILE, issue_header: 'Wrong operator',
  issue_content: 'The function divides', start_line: 1, end_line: 1, existing_code: 'a / b', improved_code: 'a + b', confidence: 8 }],
  security_concerns: 'No', risk_level: 'medium', relevant_tests: 'No' }, usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  coverage: { total_chunks: 1, failed_chunks: 0, files_not_reviewed: [], files_partially_reviewed: [] } })
const SECRET = 'sk-dummy-container-profile-key-0001'
const GIT_IDENTITY = ['-c', 'user.email=t@example.com', '-c', 'user.name=T']
let dir: string
beforeEach(() => { dir = mkdtempSync(join(process.cwd(), '.review-container-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** Two commits touching FILE, the base and the head the envelope pins, and a real `git bundle` of both. */
function repository(name: string, bundleOptions: { extra?: string[]; commitRange?: boolean } = {}) {
  const repo = join(dir, name)
  mkdirSync(join(repo, 'src'), { recursive: true })
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { env: gitEnv() }).toString().trim()
  execFileSync('git', ['init', '-q', repo], { env: gitEnv() })
  git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git')
  writeFileSync(join(repo, FILE), 'export const add = (a, b) => a + b\n')
  git('add', '-A'); git(...GIT_IDENTITY, 'commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  if (bundleOptions.extra) {
    writeFileSync(join(repo, 'notes.txt'), 'between\n')
    git('add', '-A'); git(...GIT_IDENTITY, 'commit', '-qm', 'between')
  }
  writeFileSync(join(repo, FILE), 'export const add = (a, b) => a / b\n')
  git('add', '-A'); git(...GIT_IDENTITY, 'commit', '-qm', 'head')
  const head = git('rev-parse', 'HEAD')
  const bundle = join(dir, `${name}.bundle`)
  git('bundle', 'create', bundle, ...(bundleOptions.commitRange ? [`${base}..${head}`] : ['HEAD']), ...bundleOptions.extra ?? [])
  return { repo, base, head, bundle, git }
}

/** The envelope, a signed delegation and the key files a `chain` run needs. */
function envelopeOf(target: { base: string; head: string; repo: string }) {
  const keys = createDelegationKeys()
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const engine = { name: 'pr-agent' as const, version: CONTAINER_ENGINE_VERSION, finderModel: 'gpt-4.1' }
  const graph = { mode: 'build' as const, sourceRoot: 'src' }
  const paths = strictDiffPaths(execFileSync('git', ['-C', target.repo, 'diff', target.base, target.head], { env: gitEnv() }).toString())
  const now = Date.now()
  const payload: ReviewDelegationPayload = {
    schemaVersion: 1, kind: 'review.delegation/0', prototype: { name: 'review-micro-agent-g-spike', contract: 'review.delegation/0',
      status: 'draft', note: 'draft around the review contract; not a federation authority' },
    delegationId: 'delegation-container', nonce: 'nonce-container', issuedAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(), issuer: { id: 'issuer:test', kind: 'person' },
    subject: { id: 'reviewer:test', engine: { name: 'pr-agent', version: CONTAINER_ENGINE_VERSION, model: 'gpt-4.1' } },
    spawn: { kind: 'review.spawn/0', parent: 'issuer:test', child: 'reviewer:test', createdAt: new Date(now - 60_000).toISOString() },
    scope: { repository: 'acme/widgets', prNumber: 42, baseSha: target.base, headSha: target.head, paths },
    budget: { timeoutMs: 600_000, maxTokens: 200_000 }, authority: { mode: 'advisory', mayPost: false, mayMerge: false, mayApprove: false },
    evidence: { required: [] },
  }
  const signed = signDelegation(payload, keys.privateKey, keys.publicKey)
  const invocation = { schemaVersion: 1, kind: 'review.invocation/0', invocationId: 'invocation-container', attempt: 1,
    source: { adapter: 'container' }, target: { repository: 'acme/widgets', prNumber: 42, baseRef: target.base, baseSha: target.base,
      headSha: target.head, mergeCommitSha: null, event: 'opened' },
    review: { engine, graph, configDigest: `sha256:${createHash('sha256').update(canonicalJson({ engine, graph })).digest('hex')}` },
    budget: { timeoutMs: 600_000, maxTokens: 200_000, toolCalls: 0, onExceed: 'refuse' },
    delegation: { ref: signed.digest, authority: signed.payload.authority }, verification: { mode: 'chain', trustAnchor: 'test' },
    publication: { mode: 'artifact', authority: 'test' } }
  writeFileSync(join(dir, 'invocation.json'), JSON.stringify(invocation))
  writeFileSync(join(dir, 'delegation.json'), JSON.stringify(signed))
  writeFileSync(join(dir, 'issuer.pem'), publicKey)
  return { invocation, signed, publicKey }
}

/** A fake PR-Agent: a shell script that writes the captured shape, or echoes a provider value it was handed. */
function engineScript(name: string, body = 'cat > "$out" <<\'JSON\'\n' + RAW + '\nJSON\n'): string {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\nout=""; prev=""\nfor arg in "$@"; do\n  if [ "$prev" = "--json-output" ]; then out="$arg"; fi\n  prev="$arg"\ndone\n${body}`)
  execFileSync('chmod', ['0755', path])
  return path
}

/** This process's environment without the provider names: a child spawned with an `undefined` value would still see the name. */
const withoutProvider = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([name]) => name !== 'OPENAI__KEY' && name !== 'CONFIG__MODEL'))

/** One unrelated commit in `repo`, so two fixtures of the same shape never share a head. */
function elseWhereCommit(repo: string): void {
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { env: gitEnv() }).toString().trim()
  git('add', '-A')
  git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'unrelated')
}

/** The private clone directory a bundle run makes: the test's parent directory must hold none after the run. */
const leftovers = (): string[] => readdirSync(dir).filter(name => name.startsWith('dsh-review-'))

describe('a repository bundle as the runner input', () => {
  it('resolves the same artifact and a passing chain receipt as the equivalent checkout', async () => {
    const target = repository('repo')
    const { invocation, signed, publicKey } = envelopeOf(target)
    const cliOut = join(dir, 'checkout-out')
    execFileSync('node', ['scripts/review/run.ts', '--invocation', join(dir, 'invocation.json'), '--checkout', target.repo, '--out', cliOut,
      '--delegation', join(dir, 'delegation.json'), '--issuer-key', join(dir, 'issuer.pem'), '--engine-command', engineScript('pr-agent'),
      '--engine-model', 'gpt-4.1'], { cwd: process.cwd(), encoding: 'utf8' })
    const fromCheckout = JSON.parse(readFileSync(join(cliOut, 'review.run.json'), 'utf8')) as ReviewArtifact

    // A bundle carries commits, not a remote configuration, so the launcher's `--remote` is this run's repository
    // assertion: it is recorded as an override and checked against the delegated repository like any other override.
    const fromBundle = await runReviewInvocation({ invocation, repoBundle: target.bundle, delegation: signed, trustedIssuerKey: publicKey,
      remote: 'acme/widgets', engine: { run: async () => ({ ok: true, raw: fromCheckout.producer.raw!, review: fromCheckout.result! }) } })
    expect(fromBundle.receipt.verdict).toBe('pass')
    const sameCheckout = { ...fromBundle.artifact, checkout: fromCheckout.checkout }
    expect(sameCheckout).toEqual(fromCheckout)
    expect(fromBundle.artifact.checkout).toEqual({ remote: 'acme/widgets', remoteSource: 'override', baseAncestor: true })
    expect(leftovers()).toEqual([])
  })

  it('clones into a private directory owned by the run and removes it after a dry run', () => {
    const target = repository('dry')
    const { invocation } = envelopeOf(target)
    writeFileSync(join(dir, 'dry-invocation.json'), JSON.stringify(invocation))
    const output = execFileSync('node', ['scripts/review/run.ts', '--dry-run', '--invocation', join(dir, 'dry-invocation.json'),
      '--repo-bundle', target.bundle, '--delegation', join(dir, 'delegation.json'), '--issuer-key', join(dir, 'issuer.pem')],
    { cwd: process.cwd(), encoding: 'utf8' })
    const parsed = JSON.parse(output) as { dryRun: boolean; paths: string[]; remote: string | null; bundle: string }
    // A bundle carries commits, not a repository's remote configuration, so the remote is the launcher's assertion
    // (`--remote`) or nothing; the envelope's repository is bound by the delegation, not by a bundle's origin URL.
    expect(parsed).toMatchObject({ dryRun: true, paths: [FILE], remote: null })
    expect(parsed.bundle).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(parsed.bundle).toBe(`sha256:${createHash('sha256').update(readFileSync(target.bundle)).digest('hex')}`)
    expect(leftovers()).toEqual([])
  })

  it('refuses a shallow bundle before the engine runs', () => {
    const target = repository('shallow')
    // git 2.39's `bundle create` has no depth option, so depth is made by bundling from a `--depth=1` clone, which is
    // shallow; its bundle is what a caller who bundled a shallow clone would hand the runner.
    const oneDeep = join(dir, 'shallow.repo')
    execFileSync('git', ['clone', '--quiet', '--no-checkout', '--depth=1', `file://${target.repo}`, oneDeep], { env: gitEnv(), stdio: 'ignore' })
    const shallow = join(dir, 'shallow.bundle')
    execFileSync('git', ['-C', oneDeep, 'bundle', 'create', shallow, 'HEAD'], { env: gitEnv() })
    const { invocation } = envelopeOf(target)
    writeFileSync(join(dir, 'shallow-invocation.json'), JSON.stringify(invocation))
    // A sentinel path stands in for the engine: the refusal must happen before anything would be started there.
    const never = join(dir, 'shallow-engine')
    const run = spawnSync('node', ['scripts/review/run.ts', '--invocation', join(dir, 'shallow-invocation.json'), '--repo-bundle', shallow,
      '--out', join(dir, 'shallow-out'), '--delegation', join(dir, 'delegation.json'), '--issuer-key', join(dir, 'issuer.pem'),
      '--engine-command', never], { cwd: process.cwd(), encoding: 'utf8' })
    expect(run.status).toBe(2)
    expect(run.stderr).toContain('is shallow')
    expect(run.stdout).not.toContain('verdict')
    expect(existsSync(never)).toBe(false)
    // The envelope was accepted, so the catch path still leaves a refusal artifact and a receipt, never an empty directory;
    // the sentence names the input rule rather than Git's transport error.
    const artifact = JSON.parse(readFileSync(join(dir, 'shallow-out', 'review.run.json'), 'utf8')) as ReviewArtifact
    expect(artifact.refusal?.message).toContain('is shallow')
    expect(JSON.parse(readFileSync(join(dir, 'shallow-out', 'review.receipt.json'), 'utf8')).verdict).toBe('unverified')
    expect(leftovers()).toEqual([])
  })

  it.skipIf(!bundlesV3())('refuses a partial (blobless) bundle before the engine runs', () => {
    const target = repository('partial')
    const partial = join(dir, 'partial.bundle')
    execFileSync('git', ['-C', target.repo, 'bundle', 'create', partial, '--filter=blob:none', 'HEAD'], { env: gitEnv() })
    const { invocation } = envelopeOf(target)
    writeFileSync(join(dir, 'partial-invocation.json'), JSON.stringify(invocation))
    const run = spawnSync('node', ['scripts/review/run.ts', '--invocation', join(dir, 'partial-invocation.json'), '--repo-bundle', partial,
      '--out', join(dir, 'partial-out'), '--delegation', join(dir, 'delegation.json'), '--issuer-key', join(dir, 'issuer.pem'),
      '--engine-command', engineScript('partial-engine')], { cwd: process.cwd(), encoding: 'utf8' })
    expect(run.status).toBe(2)
    expect(run.stderr).toContain('is partial')
    expect(run.stderr).not.toContain('is shallow')
    expect(leftovers()).toEqual([])
  })

  it('refuses a bundle that does not hold both pinned commits', () => {
    const target = repository('range')
    // The pinned pair is a base and its own head, so every range of it is empty and Git refuses to write one. A history
    // of the same shape with different content gives a different pair: bundling its head names a commit that is neither
    // pinned commit, which is the bundle an operator cuts from the wrong clone.
    const elsewhere = repository('elsewhere')
    writeFileSync(join(elsewhere.repo, 'other.txt'), 'not the reviewed change\n')
    elseWhereCommit(elsewhere.repo)
    const cut = join(dir, 'unrelated.bundle')
    execFileSync('git', ['-C', elsewhere.repo, 'bundle', 'create', cut, 'HEAD'], { env: gitEnv() })
    const bundledHead = execFileSync('git', ['bundle', 'list-heads', cut], { env: gitEnv() }).toString().trim().split(/\s+/)[0]!
    expect(bundledHead).not.toBe(target.head)
    const { invocation, signed, publicKey } = envelopeOf(target)
    return expect(runReviewInvocation({ invocation, repoBundle: cut, delegation: signed, trustedIssuerKey: publicKey, remote: 'acme/widgets',
      engine: { run: async () => { throw new Error('the engine must not run') } } }))
      .rejects.toThrow(new RegExp(`names ${bundledHead} as its head, not the pinned head ${target.head}|does not contain the pinned commit ${target.base}`))
      .finally(() => { expect(leftovers()).toEqual([]) })
  })

  it('refuses a file that is not a bundle, a missing path and both inputs at once', async () => {
    const target = repository('plain')
    const plain = join(dir, 'not-a-bundle.txt')
    writeFileSync(plain, 'not a bundle\n')
    const { invocation, signed, publicKey } = envelopeOf(target)
    const chain = { invocation, delegation: signed, trustedIssuerKey: publicKey, engine: { run: async () => { throw new Error('the engine must not run') } } }
    await expect(runReviewInvocation({ ...chain, repoBundle: plain })).rejects.toThrow(/is not a git bundle/)
    await expect(runReviewInvocation({ ...chain, repoBundle: join(dir, 'absent.bundle') })).rejects.toThrow(/does not exist/)
    await expect(runReviewInvocation({ ...chain, checkout: target.repo, repoBundle: target.bundle })).rejects.toThrow(/pass one, not both/)
    await expect(runReviewInvocation(chain)).rejects.toThrow(/a checkout or a repository bundle is required/)
  })
})

describe('the provider value seam', () => {
  it('reads only allowlisted names from the environment and refuses a missing value or a forbidden name', () => {
    const profile = resolveContainerProfile({ model: 'gpt-4.1', timeoutMs: 600_000, env: { OPENAI__KEY: SECRET, CONFIG__MODEL: 'gpt-4.1', GITHUB_TOKEN: 'ghs-x' } })
    expect(profile.setting).toMatchObject({ command: CONTAINER_ENGINE_COMMAND, engineVersion: CONTAINER_ENGINE_VERSION, model: 'gpt-4.1',
      env: { OPENAI__KEY: SECRET, CONFIG__MODEL: 'gpt-4.1' }, providerEnvFiles: [] })
    // The engine reads both; only the key is a secret the receipt scan compares against the artifact.
    expect(profile.secretNames).toEqual(['OPENAI__KEY'])
    expect(profile.suppliedSecrets).toEqual([SECRET])
    expect(() => resolveContainerProfile({ timeoutMs: 600_000, env: { CONFIG__MODEL: 'gpt-4.1' } })).toThrow(/OPENAI__KEY.*passed no value/)
    expect(() => resolveContainerProfile({ timeoutMs: 600_000, envNames: ['GITHUB_TOKEN'], env: { GITHUB_TOKEN: 'x' } })).toThrow(/GITHUB_TOKEN/)
    // A secret name the environment allowlist does not carry is not evidence of anything the run received.
    expect(resolveContainerProfile({ timeoutMs: 600_000, envNames: ['CONFIG__MODEL'], env: { CONFIG__MODEL: 'gpt-4.1' } }).suppliedSecrets)
      .toEqual([])
  })

  it('passes a clean container-profile review with CONFIG__MODEL set, and fails only the key leak at bundle/no-secrets', async () => {
    const target = repository('clean')
    const { invocation, signed, publicKey } = envelopeOf(target)
    // CONFIG__MODEL is the same value the artifact records as the engine's finder model, and that is not a leak.
    const profile = resolveContainerProfile({ model: 'gpt-4.1', timeoutMs: 600_000, env: { OPENAI__KEY: SECRET, CONFIG__MODEL: 'gpt-4.1' } })
    const diff = execFileSync('git', ['-C', target.repo, 'diff', target.base, target.head], { env: gitEnv() }).toString()
    const mapped = mapPrAgentOutput(RAW, { changed: new Set(strictDiffPaths(diff)), model: 'gpt-4.1', engineVersion: CONTAINER_ENGINE_VERSION })
    if (!mapped.ok) throw new Error(mapped.refusal.message)
    const clean = await runReviewInvocation({ invocation, repoBundle: target.bundle, delegation: signed, trustedIssuerKey: publicKey,
      remote: 'acme/widgets', suppliedSecrets: profile.suppliedSecrets, engine: { run: async () => ({ ok: true, raw: RAW, review: mapped.review }) } })
    expect(JSON.stringify(clean.artifact.job)).toContain('gpt-4.1')
    expect(clean.receipt.checks.find(check => check.id === 'bundle/no-secrets')).toMatchObject({ ok: true })
    expect(clean.receipt.verdict).toBe('pass')
    // The same run whose raw claim carries the key instead still fails the scan.
    const leaking = RAW.replace('The function divides', `The function divides (key ${SECRET})`)
    const leaked = mapPrAgentOutput(leaking, { changed: new Set(strictDiffPaths(diff)), model: 'gpt-4.1', engineVersion: CONTAINER_ENGINE_VERSION })
    if (!leaked.ok) throw new Error(leaked.refusal.message)
    const leaky = await runReviewInvocation({ invocation, repoBundle: target.bundle, delegation: signed, trustedIssuerKey: publicKey,
      remote: 'acme/widgets', suppliedSecrets: profile.suppliedSecrets, engine: { run: async () => ({ ok: true, raw: leaking, review: leaked.review }) } })
    expect(leaky.receipt.verdict).toBe('fail')
    expect(leaky.receipt.checks.find(check => check.id === 'bundle/no-secrets')).toMatchObject({ ok: false })
  })

  it('passes the provided value into the child environment, hands it to the receipt, and fails bundle/no-secrets when it leaks', async () => {
    const target = repository('secret')
    const { invocation, signed, publicKey } = envelopeOf(target)
    const profile = resolveContainerProfile({ model: 'gpt-4.1', timeoutMs: 600_000, env: { OPENAI__KEY: SECRET, CONFIG__MODEL: 'gpt-4.1' } })
    // A raw claim echoing the provider value is exactly what bundle/no-secrets has to catch.
    const leaking = RAW.replace('The function divides', `The function divides (key ${SECRET})`)
    const diff = execFileSync('git', ['-C', target.repo, 'diff', target.base, target.head], { env: gitEnv() }).toString()
    const mapped = mapPrAgentOutput(leaking, { changed: new Set(strictDiffPaths(diff)), model: 'gpt-4.1', engineVersion: CONTAINER_ENGINE_VERSION })
    if (!mapped.ok) throw new Error(mapped.refusal.message)
    const run = await runReviewInvocation({ invocation, repoBundle: target.bundle, delegation: signed, trustedIssuerKey: publicKey,
      suppliedSecrets: profile.suppliedSecrets, engine: { run: async () => ({ ok: true, raw: leaking, review: mapped.review }) } })
    expect(run.receipt.verdict).toBe('fail')
    const noSecrets = run.receipt.checks.find(check => check.id === 'bundle/no-secrets')
    expect(noSecrets).toMatchObject({ ok: false })
    expect(noSecrets?.detail).not.toContain(SECRET)
  })

  it('runs --profile container with a fake engine and no provider key, and rejects the launcher-owned engine flags', () => {
    const target = repository('container')
    const { invocation } = envelopeOf(target)
    writeFileSync(join(dir, 'container-invocation.json'), JSON.stringify(invocation))
    const common = ['--profile', 'container', '--invocation', join(dir, 'container-invocation.json'), '--repo-bundle', target.bundle,
      '--out', join(dir, 'container-out'), '--delegation', join(dir, 'delegation.json'), '--issuer-key', join(dir, 'issuer.pem')]
    for (const flag of [['--engine-command', engineScript('refused-engine')], ['--engine-version', '0.51.0'], ['--engine-env-file', join(dir, 'provider.env')]]) {
      const run = spawnSync('node', ['scripts/review/run.ts', ...common, ...flag], { cwd: process.cwd(), encoding: 'utf8' })
      expect(run.status, flag[0]).toBe(2)
      expect(`${run.stderr}${run.stdout}`).toContain(`${flag[0]}`)
      expect(`${run.stderr}${run.stdout}`).toMatch(/does not take/)
    }
    expect(existsSync(join(dir, 'container-out'))).toBe(false)
  })

  it.skipIf(!privilegedCli())('reports the provider allowlist the image engine is missing when the launcher supplies no key', () => {
    const target = repository('container-run')
    const { invocation } = envelopeOf(target)
    writeFileSync(join(dir, 'container-run-invocation.json'), JSON.stringify(invocation))
    // No `--engine-env-names` and no key in this process: the image's default allowlist has nothing to give PR-Agent, and
    // that is refused before any directory is made. The image's engine path does not exist on this host either, so a run
    // that got past the allowlist would fail later; the assertion is that it never gets that far.
    const run = spawnSync('node', ['scripts/review/run.ts', '--profile', 'container', '--invocation', join(dir, 'container-run-invocation.json'),
      '--repo-bundle', target.bundle, '--remote', 'acme/widgets', '--out', join(dir, 'container-run-out'), '--delegation', join(dir, 'delegation.json'),
      '--issuer-key', join(dir, 'issuer.pem')], { cwd: process.cwd(), encoding: 'utf8', env: { ...withoutProvider(process.env), ...process.env.DSH_FORCE_PRIVILEGED === '1' ? { DSH_FORCE_PRIVILEGED: '1' } : {} } })
    expect(run.status).toBe(2)
    expect(`${run.stderr}${run.stdout}`).toMatch(/OPENAI__KEY|allowlists/)
    expect(existsSync(join(dir, 'container-run-out'))).toBe(false)
    expect(leftovers()).toEqual([])
  })
})

describe('the CLI catch path and its refusal artifact', () => {
  it('writes a refusal-shaped review.run/1 and a receipt and exits non-zero when the engine refuses after the envelope', () => {
    const target = repository('refusal')
    const { invocation } = envelopeOf(target)
    writeFileSync(join(dir, 'refusal-invocation.json'), JSON.stringify(invocation))
    const out = join(dir, 'refusal-out')
    // An engine that exits non-zero after the envelope was accepted: the adapter's refusal reaches the CLI's catch path.
    const run = spawnSync('node', ['scripts/review/run.ts', '--invocation', join(dir, 'refusal-invocation.json'), '--repo-bundle', target.bundle,
      '--out', out, '--delegation', join(dir, 'delegation.json'), '--issuer-key', join(dir, 'issuer.pem'),
      '--engine-command', engineScript('refusing-engine', 'exit 7\n')], { cwd: process.cwd(), encoding: 'utf8' })
    expect(run.status, `${run.stderr}`).toBe(2)
    const artifact = JSON.parse(readFileSync(join(out, 'review.run.json'), 'utf8')) as ReviewArtifact
    expect(artifact).toMatchObject({ kind: 'review.run/1', schemaVersion: 1 })
    expect(artifact.refusal).toBeDefined()
    expect(artifact.result).toBeUndefined()
    expect(artifact.job).toMatchObject({ repository: 'acme/widgets', prNumber: 42 })
    expect(artifact.delegation?.digest).toBeDefined()
    const receipt = JSON.parse(readFileSync(join(out, 'review.receipt.json'), 'utf8')) as { verdict: string; checks: { id: string; ok: boolean }[] }
    expect(receipt.verdict).toBe('unverified')
    expect(receipt.checks.find(check => check.id === 'bundle/no-secrets')?.ok).toBe(true)
    // The engine's own refusal is a refusal artifact with exit 0 in the L1 contract; this is the runtime one: exit 2.
    expect(leftovers()).toEqual([])
  })

  it('leaves the receipt beside the artifact when a run fails after the envelope (#283)', () => {
    const target = repository('receipt-on-refusal')
    const { invocation } = envelopeOf(target)
    writeFileSync(join(dir, 'receipt-invocation.json'), JSON.stringify(invocation))
    const out = join(dir, 'receipt-out')
    // The run supplies a provider value as a secret and the engine's refusal quotes it, as a real engine's message may.
    const secret = 'sk-receipt-on-refusal-0001'
    // The engine's executable does not exist, so the run throws after the envelope was accepted and the catch path writes
    // the refusal artifact with no receipt text: that write is the one #283 left without a receipt.
    const run = spawnSync('node', ['scripts/review/run.ts', '--invocation', join(dir, 'receipt-invocation.json'),
      '--repo-bundle', target.bundle, '--out', out, '--delegation', join(dir, 'delegation.json'), '--issuer-key', join(dir, 'issuer.pem'),
      '--engine-command', join(dir, 'missing pr-agent')], { cwd: process.cwd(), encoding: 'utf8',
      env: { ...withoutProvider(process.env), OPENAI__KEY: secret } })
    expect(run.signal).toBeNull()
    expect(run.status).toBe(2)
    // Both documents are written: the refusal artifact, and a receipt beside it that verifies into `unverified`.
    const artifact = JSON.parse(readFileSync(join(out, 'review.run.json'), 'utf8')) as ReviewArtifact
    expect(artifact).toMatchObject({ kind: 'review.run/1', schemaVersion: 1, refusal: { reason: 'evidence_unavailable' } })
    expect(artifact.result).toBeUndefined()
    const receipt = JSON.parse(readFileSync(join(out, 'review.receipt.json'), 'utf8')) as
      { kind: string; verdict: string; artifactDigest: string; checks: { id: string; ok: boolean }[] }
    expect(receipt).toMatchObject({ kind: 'review.receipt/1', verdict: 'unverified', artifactDigest: artifactDigest(artifact) })
    expect(receipt.checks.find(check => check.id === 'bundle/no-secrets')).toMatchObject({ ok: true })
    // The provider value never travels: not in either document, not on the console.
    expect(`${JSON.stringify(artifact)}${JSON.stringify(receipt)}${run.stdout}${run.stderr}`).not.toContain(secret)
    expect(leftovers()).toEqual([])
  })

  it('reports an unwritable output directory instead of leaving it empty', () => {
    const target = repository('unwritable')
    const { invocation } = envelopeOf(target)
    writeFileSync(join(dir, 'unwritable-invocation.json'), JSON.stringify(invocation))
    // A regular file where the directory should be: mkdir fails, so the refusal cannot be written either.
    const blocked = join(dir, 'out-is-a-file')
    writeFileSync(blocked, '')
    const run = spawnSync('node', ['scripts/review/run.ts', '--invocation', join(dir, 'unwritable-invocation.json'), '--repo-bundle', target.bundle,
      '--out', blocked, '--delegation', join(dir, 'delegation.json'), '--issuer-key', join(dir, 'issuer.pem'),
      '--engine-command', '/opt/does-not-exist/pr-agent'], { cwd: process.cwd(), encoding: 'utf8' })
    expect(run.status).toBe(2)
    expect(run.stderr).toContain(`the output directory ${blocked} is not writable by this runner`)
    expect(existsSync(blocked)).toBe(true)
  })
})
