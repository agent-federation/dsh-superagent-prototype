/**
 * The workflow action-pin guard of issue #199, on both halves and without a network. The guard failed first in production:
 * `release.yml` was merged with a `docker/login-action` SHA that names no commit, and the release run died during job setup
 * (#192/#193). These tests read workflows and pin files as text and hand the policy fixture facts, so they prove the
 * refusals themselves; the resolver's own readers are probed with a fake `git`/`gh` on `PATH`.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  FULL_SHA, STRICT_POLICY, checkPin, describe as describePin, parsePolicy, scanWorkflow,
  type ActionFacts, type ActionUse, type PinPolicy,
} from '../src/ci/action-pins.ts'
import { main as verifyMain, workflowFiles } from '../scripts/verify-action-pins.ts'
import { FOREIGN_SHA, INVALID_WORKFLOW, POLICIES, SHORT_SHA_WORKFLOW, UNRESOLVABLE_WORKFLOW, VALID_WORKFLOW } from './fixtures/action-pins/workflows.ts'
import { tempRoot } from './fixtures/tmp.ts'

const CHECKOUT = '3d3c42e5aac5ba805825da76410c181273ba90b1'

/** A tag in the fake repositories: the commit a lightweight tag names, or an annotated tag's own object and its commit. */
type FakeTag = string | { tag: string; commit: string }

/**
 * Point the resolver at one `gh`, so `PATH` — and a Worker that wraps `gh` — cannot answer in its place. The resolver reads
 * the variable once per call, and the fixture tools are plain JavaScript with a header comment, so the running Node runs them.
 */
const useTool = (path: string): void => { process.env.DSH_ACTION_PINS_GH = `${process.execPath} ${path}` }
const SETUP_NODE = '8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce'
const ACTION_SETUP = '9bbca1e9dc2902adb87e8780fe5c98796985a62d'

/** Every release the valid fixture records, each on the commit the workflow pins. */
const RECORDED_TAGS: Record<string, Record<string, FakeTag>> = {
  'actions/checkout': { 'v7.0.1': CHECKOUT },
  'actions/setup-node': { 'v7.2.0': SETUP_NODE },
  'pnpm/action-setup': { 'v6.1.1': ACTION_SETUP },
}

/** The policy the valid fixture is checked against: three actions, each recorded at the release it pins. */
function validPolicy(): PinPolicy {
  const parsed = parsePolicy(JSON.stringify(POLICIES.valid))
  if ('error' in parsed) throw new Error(parsed.error)
  return parsed.policy
}

/** Facts where every pin resolves, still carries the tag its policy records, and the workflow's last run was green. */
type Mutable<T> = { -readonly [K in keyof T]-?: T[K] extends ReadonlyMap<string, infer V> | undefined ? Map<string, V> : NonNullable<T[K]> }
function healthyFacts(workflows: readonly string[] = ['.github/workflows/fixture.yml']): Mutable<ActionFacts> {
  const tags = (sha: string, tag: string) => ({ exists: true, unknown: false, tags: [tag] })
  return {
    commits: new Map([
      [`actions/checkout@${CHECKOUT}`, { exists: true, unknown: false }],
      [`actions/setup-node@${SETUP_NODE}`, { exists: true, unknown: false }],
      [`pnpm/action-setup@${ACTION_SETUP}`, { exists: true, unknown: false }],
    ]),
    tags: new Map([
      [`actions/checkout@${CHECKOUT}`, tags(CHECKOUT, 'v7.0.1')],
      [`actions/setup-node@${SETUP_NODE}`, tags(SETUP_NODE, 'v7.2.0')],
      [`pnpm/action-setup@${ACTION_SETUP}`, tags(ACTION_SETUP, 'v6.1.1')],
    ]),
    retired: new Map(),
    runs: new Map(workflows.map(workflow => [workflow, { conclusion: 'success' as const, headSha: null }])),
  }
}

const refusalsOf = (text: string, facts: ActionFacts, policy = validPolicy(), workflow = '.github/workflows/fixture.yml') =>
  scanWorkflow(workflow, text).flatMap(use => checkPin(use, policy, facts))

describe('a pin is a commit of the repository it names', () => {
  it('verifies one valid workflow and refuses one invalid one, naming workflow, job, step and ref', () => {
    // The fixture pair: the same pins, one of them written `@main`.
    const valid = refusalsOf(VALID_WORKFLOW, healthyFacts())
    const invalid = refusalsOf(INVALID_WORKFLOW, healthyFacts())
    expect(valid).toEqual([])
    expect(invalid).toHaveLength(1)
    const [refusal] = invalid
    expect(refusal).toBeDefined()
    expect(refusal!.workflow).toBe('.github/workflows/fixture.yml')
    expect(refusal!.job).toBe('build')
    expect(refusal!.step).toBe('Run the build')
    expect(refusal!.ref).toBe('main')
    expect(describePin(refusal!)).toContain('.github/workflows/fixture.yml')
    expect(describePin(refusal!)).toContain('job "build"')
    expect(describePin(refusal!)).toContain('step "Run the build"')
    expect(describePin(refusal!)).toContain('main')
    expect(describePin(refusal!)).toMatch(/tag or a branch/)
  })

  it('refuses the release-pin defect of #192/#193: a 40-character SHA belonging to another repository', () => {
    const facts = healthyFacts()
    facts.commits.set(`docker/login-action@${FOREIGN_SHA}`, { exists: false, unknown: false })
    const refusals = refusalsOf(UNRESOLVABLE_WORKFLOW, facts, validPolicy())
    expect(refusals).toHaveLength(1)
    expect(refusals[0]).toMatchObject({ workflow: '.github/workflows/fixture.yml', job: 'release', step: 'Log in to GHCR', ref: FOREIGN_SHA })
    expect(refusals[0]!.reason).toMatch(/no commit .* exists in docker\/login-action/)
  })

  it('refuses a typo, a short SHA, an expression, a missing ref and a non-action, each on its own', () => {
    for (const [text, reason] of [
      ['- uses: actions/checkout@3d3c42e\n', /short SHA is not a pin/],
      ['- uses: actions/checkout@3D3C42E5AAC5BA805825DA76410C181273BA90B1\n', /lowercase hexadecimal/],
      ['- uses: actions/checkout@${{ matrix.sha }}\n', /never a pin/],
      ['- uses: actions/checkout\n', /names no ref at all/],
      ['uses: ./local-action\n', /not a remote action/],
      ['uses: docker://alpine:3.20\n', /not a remote action/],
    ] as const) {
      const uses = scanWorkflow('fixture.yml', `jobs:\n  build:\n    steps:\n      - name: Step\n        ${text.trim()}\n`)
      // A `- uses: ./local-action` item is a step header, so its own pin is the first entry of the scan.
      expect(use_refusal(uses[0] as ActionUse, reason), text).toBe(true)
    }
  })

  it('refuses a commit the repository does not have, a retracted version, and a tag that moved away', () => {
    const gone = healthyFacts()
    gone.commits.set(`actions/checkout@${CHECKOUT}`, { exists: false, unknown: false })
    expect(refusalsOf(VALID_WORKFLOW, gone)[0]?.reason).toMatch(/no commit/)

    const retired = healthyFacts()
    retired.retired = new Map([['actions/checkout', [CHECKOUT]]])
    expect(refusalsOf(VALID_WORKFLOW, retired)[0]?.reason).toMatch(/retracted/)

    const moved = healthyFacts()
    moved.tags.set(`actions/checkout@${CHECKOUT}`, { exists: true, unknown: false, tags: ['v6.9.9'] })
    expect(refusalsOf(VALID_WORKFLOW, moved, validPolicy())[0]?.reason).toMatch(/no longer v7\.0\.1 of actions\/checkout/)
  })

  it('refuses an unrecorded pin only through its SHA, and never trusts a repository it could not read', () => {
    const facts = healthyFacts()
    // The policy records three actions; `docker/login-action` is not one of them, so the pin file says nothing about it.
    facts.commits.set(`docker/login-action@${FOREIGN_SHA}`, { exists: true, unknown: false })
    expect(refusalsOf(UNRESOLVABLE_WORKFLOW, facts, validPolicy())).toEqual([])
    facts.commits.set(`docker/login-action@${FOREIGN_SHA}`, { exists: false, unknown: true, detail: 'the GitHub API answered 403' })
    const unknown = refusalsOf(UNRESOLVABLE_WORKFLOW, facts, validPolicy())
    expect(unknown[0]?.reason).toMatch(/fails closed/)
    expect(unknown[0]?.reason).toContain('403')
    // A pin the resolver read nothing about is refused too: silence is not a verification.
    const silent = healthyFacts()
    silent.commits.delete(`actions/checkout@${CHECKOUT}`)
    expect(refusalsOf(VALID_WORKFLOW, silent)[0]?.reason).toMatch(/cannot be verified/)
  })

  it('pairs the run policy with unresolved pins only, never with an unpinned workflow', () => {
    const failed = healthyFacts()
    failed.runs = new Map([['.github/workflows/fixture.yml', { conclusion: 'failure', headSha: null }]])
    // A failed run accepts a pin that resolves.
    expect(refusalsOf(VALID_WORKFLOW, failed)).toEqual([])
    failed.commits.set(`actions/checkout@${CHECKOUT}`, { exists: false, unknown: false })
    expect(refusalsOf(VALID_WORKFLOW, failed).some(refusal => /repair the pin/.test(refusal.reason))).toBe(true)
    // `unresolvable` never excuses `@main`, whatever the run said: the fixture's own two pins are still verified after the
    // failed run, and the third, `@main`, is the one refused.
    const invalidRefs = refusalsOf(INVALID_WORKFLOW, healthyFacts()).map(refusal => refusal.ref)
    expect(invalidRefs).toEqual(['main'])
    expect(refusalsOf(INVALID_WORKFLOW, failed).map(refusal => refusal.ref)).toContain('main')
    // Without the policy's run reading, the same unresolved pin is refused for being unresolved, alone.
    const strictRuns = { ...validPolicy(), runs: false as const }
    const unresolved = healthyFacts()
    unresolved.commits.set(`actions/checkout@${CHECKOUT}`, { exists: false, unknown: false })
    expect(refusalsOf(VALID_WORKFLOW, unresolved, strictRuns).some(refusal => /repair the pin/.test(refusal.reason))).toBe(false)
  })

  it('records nothing and reads strictly without a pin file, so a workflow cannot ship an unverified pin', () => {
    expect(STRICT_POLICY).toEqual({ verify: ['commits'], pins: {}, runs: false })
    const facts = healthyFacts()
    facts.commits.set(`docker/login-action@${FOREIGN_SHA}`, { exists: false, unknown: false })
    expect(refusalsOf(UNRESOLVABLE_WORKFLOW, facts, STRICT_POLICY)[0]?.reason).toMatch(/no commit/)
  })
})

function restore(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

function use_refusal(use: ActionUse, reason: RegExp): boolean {
  const problems = checkPin(use, validPolicy(), healthyFacts())
  return problems.length === 1 && reason.test(problems[0]?.reason ?? '')
}

describe('the pin policy file', () => {
  it('refuses a policy that would switch commit verification off', () => {
    expect(parsePolicy(JSON.stringify({ verify: [], pins: {} }))).toHaveProperty('error')
    expect(parsePolicy(JSON.stringify({ verify: ['refs'], pins: {} }))).toHaveProperty('error')
    expect(parsePolicy('not json')).toHaveProperty('error')
  })

  it('refuses a pin whose key and SHA disagree, or whose tag is not a stable release', () => {
    const key = `actions/checkout@${CHECKOUT}`
    expect(parsePolicy(JSON.stringify({ verify: ['commits'], pins: { [key]: { tag: 'v7.0.1', sha: SETUP_NODE } } }))).toHaveProperty('error')
    expect(parsePolicy(JSON.stringify({ verify: ['commits'], pins: { [key]: { tag: 'main', sha: CHECKOUT } } }))).toHaveProperty('error')
    expect(parsePolicy(JSON.stringify({ verify: ['commits'], pins: { [key]: { tag: 'v7.0.1-rc.1', sha: CHECKOUT } } }))).toHaveProperty('error')
    expect(parsePolicy(JSON.stringify({ verify: ['commits'], pins: { [key]: { tag: 'v7.0.1', sha: CHECKOUT } } }))).toHaveProperty('policy')
  })

  it('accepts the fixture policy and names the pins it records', () => {
    const policy = validPolicy()
    expect(Object.keys(policy.pins)).toHaveLength(3)
    expect(policy.runs).toBe('unresolvable')
    for (const sha of Object.keys(policy.pins)) expect(FULL_SHA.test(sha.split('@')[1] ?? '')).toBe(true)
  })
})

describe('the repository workflows', () => {
  /** Pins read from `.github/workflows` itself, and a policy that records every action the workflows use. */
  const files = ['check.yml', 'docker-smoke.yml', 'release.yml', 'visual.yml']
  const uses = files.flatMap(file => scanWorkflow(`.github/workflows/${file}`, readFileSync(join(process.cwd(), '.github', 'workflows', file), 'utf8')))

  it('reads every step of every workflow, with its job and a name', () => {
    // check.yml: three (checkout, pnpm, setup-node) plus actions/cache; docker-smoke.yml: the same three; release.yml and visual.yml: the rest.
    expect(uses).toHaveLength(20)
    for (const use of uses) {
      expect(use.action, use.workflow).toMatch(/^[\w.-]+\/[\w.-]+$/)
      expect(use.job, `${use.workflow}:${use.line}`).not.toBe('unknown job')
      expect(use.step).not.toBe('')
    }
    // The release workflow names the steps the guard refused after #192/#193.
    expect(uses.filter(use => use.step === 'Log in to GHCR')).toHaveLength(1)
  })

  it('pins every action to a full lowercase commit SHA', () => {
    for (const use of uses) expect(use.ref, `${use.workflow}:${use.line}`).toMatch(FULL_SHA)
    expect(uses.filter(use => use.ref !== use.ref.toLowerCase())).toEqual([])
  })

  it('states the release each pin claims in its own comment, so the pin file can be checked against it', () => {
    const workflow = (file: string) => readFileSync(join(process.cwd(), '.github', 'workflows', file), 'utf8')
    for (const use of uses) {
      const line = workflow(use.workflow.split('/').pop() ?? '').split('\n')[use.line - 1] ?? ''
      expect(line, `${use.workflow}:${use.line}`).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/)
    }
  })
})

describe('the resolver reads its facts without a network', () => {
  let root = ''
  let bin = ''
  const originalPath = process.env.PATH
  const originalCwd = process.cwd()
  const originalGh = process.env.DSH_ACTION_PINS_GH
  const originalRepair = process.env.DSH_ACTION_PINS_REPAIR
  const originalGit = process.env.DSH_ACTION_PINS_GIT

  beforeEach(() => {
    root = tempRoot('action-pins-')
    bin = join(root, 'bin')
    mkdirSync(join(root, '.github', 'workflows'), { recursive: true })
    mkdirSync(bin, { recursive: true })
  })
  afterEach(() => {
    process.chdir(originalCwd)
    process.env.PATH = originalPath
    restore('DSH_ACTION_PINS_GH', originalGh)
    restore('DSH_ACTION_PINS_GIT', originalGit)
    restore('DSH_ACTION_PINS_REPAIR', originalRepair)
    rmSync(root, { recursive: true, force: true })
  })

  /**
   * A fake `git` and `gh`: `fetch` records what answered, and the pins verify from the canned tags. It writes its calls to a
   * log so a test can prove what the resolver asked and what it did not.
   */
  /**
   * A fake `git` and `gh`. Each repository's tags are either a commit (a lightweight tag) or `{ tag, commit }` for an
   * annotated one, and `ls-remote` prints both the object and its `^{}` peeled line, as git does. `gh api` answers for the
   * commits, the tag objects, the retracted versions and the workflow's last run. Its calls go to a log.
   */
  function fakeTools(options: { tags?: Record<string, Record<string, FakeTag>>; commitMissing?: string[]; tagMissing?: string[] }): void {
    rmSync(join(root, 'calls.log'), { force: true })
    rmSync(join(root, 'cache'), { recursive: true, force: true })
    // A caller names the tags it moves; every tag the fixture policy records stays on its pinned commit unless the caller
    // moves it, so a test changes exactly the one fact it is about.
    const recorded: Record<string, Record<string, FakeTag>> = { ...RECORDED_TAGS }
    const tags = options.tags === undefined ? recorded : options.tags
    const script = `#!/usr/bin/env node\nconst { appendFileSync } = require('node:fs')
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(join(root, 'calls.log'))}, args.join(' ') + '\\n')
const tags = ${JSON.stringify(tags)}
const objectOf = (tag) => typeof tag === 'string' ? { object: tag, commit: null } : { object: tag.tag, commit: tag.commit }
if (args[0] === 'ls-remote') {
  const repo = (args[args.length - 1] ?? '').replace(/^https:\\/\\/github\\.com\\//, '').replace(/\\.git$/, '')
  for (const [name, tag] of Object.entries(tags[repo] ?? {})) {
    const object = objectOf(tag)
    process.stdout.write(object.object + '\\trefs/tags/' + name + '\\n')
    if (object.commit !== null) process.stdout.write(object.commit + '\\trefs/tags/' + name + '^{}\\n')
  }
  process.exit(0)
}
if (args[0] === 'api') {
  const path = args[args.length - 1] ?? ''
  const missing = ${JSON.stringify(options.commitMissing ?? [])}
  const tagMissing = ${JSON.stringify(options.tagMissing ?? [])}
  if (path.includes('/git/commits/')) {
    const sha = path.split('/git/commits/')[1] ?? ''
    if (missing.includes(sha)) { process.stderr.write('gh: Not Found (HTTP 422)\\n'); process.exit(1) }
    process.stdout.write(JSON.stringify({ sha }) + '\\n')
    process.exit(0)
  }
  if (path.includes('/git/tags/')) {
    const sha = path.split('/git/tags/')[1] ?? ''
    if (tagMissing.includes(sha)) { process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1) }
    const annotated = Object.values(tags).flatMap(repo => Object.values(repo)).map(objectOf).find(tag => tag.object === sha && tag.commit !== null)
    if (annotated === undefined) { process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1) }
    process.stdout.write(JSON.stringify({ object: { type: 'commit', sha: annotated.commit } }) + '\\n')
    process.exit(0)
  }
  if (path.includes('/contents/action.yml')) { process.stdout.write('name: action\\nretired:\\n  - v0.0.1\\n'); process.exit(0) }
  if (path.includes('/runs')) { process.stdout.write(JSON.stringify({ workflow_runs: [{ conclusion: 'success', head_sha: '${CHECKOUT}' }] }) + '\\n'); process.exit(0) }
}
process.stderr.write('unexpected ' + args.join(' ') + '\\n')
process.exit(1)
`
    // `.cjs`, because the fixture lives in the suite's root inside this checkout, whose package is an ES module package: the
    // script is written as a program Node runs on its own, and names its dependencies with `require`.
    writeFileSync(join(bin, 'git.cjs'), script)
    writeFileSync(join(bin, 'gh.cjs'), script)
    chmodSync(join(bin, 'git.cjs'), 0o755)
    chmodSync(join(bin, 'gh.cjs'), 0o755)
    process.env.PATH = `${bin}${delimiter}${originalPath ?? ''}`
    // The two fakes are named directly: a Worker on this fleet wraps `gh` behind a grant broker, and the resolver must run
    // the `gh` the environment names rather than whichever one `PATH` finds.
    useTool(join(bin, 'gh.cjs'))
    process.env.DSH_ACTION_PINS_GIT = `${process.execPath} ${join(bin, 'git.cjs')}`
    process.env.GITHUB_REPOSITORY = 'agent-federation/dsh-superagent-prototype'
  }

  const calls = () => (existsSync(join(root, 'calls.log')) ? readFileSync(join(root, 'calls.log'), 'utf8').trim().split('\n') : [])

  it('verifies a fixture workflow, refuses an invalid one, and answers the second run from the cache', () => {
    fakeTools({})
    writeFileSync(join(root, '.github', 'workflows', 'fixture.yml'), VALID_WORKFLOW)
    writeFileSync(join(root, '.github', 'workflows', 'action-pins.json'), JSON.stringify(POLICIES.valid))
    process.chdir(root)
    const args = ['--workflows', '.github/workflows', '--policy', '.github/workflows/action-pins.json', '--cache', 'cache']
    expect(verifyMain(args)).toBe(0)
    // The repository's own tags answered for the commits, so no API call was needed for them; the API was asked only for the
    // retracted versions and the workflow's last run.
    expect(calls().some(call => call.startsWith('ls-remote --tags https://github.com/actions/checkout.git'))).toBe(true)
    expect(calls().some(call => call.includes('repos/actions/checkout/git/commits/'))).toBe(false)
    expect(calls().some(call => call.includes('/contents/action.yml'))).toBe(true)
    writeFileSync(join(root, '.github', 'workflows', 'fixture.yml'), INVALID_WORKFLOW)
    expect(verifyMain(args)).toBe(1)
    // The cache holds every answer now: a repeated run re-reads the workflows and asks the network nothing more.
    const asked = calls().length
    expect(asked).toBeGreaterThan(0)
    expect(verifyMain(args)).toBe(1)
    process.env.DEBUG_TAGS = '1'
    expect(verifyMain(args)).toBe(1)
    process.env.DEBUG_TAGS = ''
    expect(calls().slice(asked)).toEqual([])
  })

  it('fails closed when the commit does not resolve, and offline when the cache is cold', () => {
    // A tag names no commit here, and the API says the commit does not exist either: the pin is refused, not guessed at.
    fakeTools({ commitMissing: [ACTION_SETUP], tags: { 'actions/checkout': { 'v7.0.1': CHECKOUT }, 'actions/setup-node': { 'v7.2.0': SETUP_NODE } } })
    writeFileSync(join(root, '.github', 'workflows', 'fixture.yml'), VALID_WORKFLOW)
    writeFileSync(join(root, '.github', 'workflows', 'action-pins.json'), JSON.stringify(POLICIES.valid))
    process.chdir(root)
    const args = ['--json', '--workflows', '.github/workflows', '--policy', '.github/workflows/action-pins.json', '--cache', 'cache']
    expect(verifyMain(args)).toBe(1)
    // No network and no cache: the guard refuses what it cannot verify, rather than passing it.
    rmSync(join(root, 'cache'), { recursive: true, force: true })
    expect(verifyMain(['--offline', ...args])).toBe(1)
  })

  it('does not invoke the built-in readers when --offline has no named override', () => {
    // A normal CI invocation has neither DSH_ACTION_PINS_GIT nor DSH_ACTION_PINS_GH set; --offline must still stop the
    // built-in git/gh, not only a named fake. The tools are on PATH and would log any call.
    fakeTools({})
    delete process.env.DSH_ACTION_PINS_GIT
    delete process.env.DSH_ACTION_PINS_GH
    rmSync(join(root, 'cache'), { recursive: true, force: true })
    writeFileSync(join(root, '.github', 'workflows', 'fixture.yml'), VALID_WORKFLOW)
    writeFileSync(join(root, '.github', 'workflows', 'action-pins.json'), JSON.stringify(POLICIES.valid))
    process.chdir(root)
    expect(verifyMain(['--offline', '--workflows', '.github/workflows', '--policy', '.github/workflows/action-pins.json', '--cache', 'cache'])).toBe(1)
    expect(calls()).toEqual([])
  })

  it('checks the pin file alone with --repair, without verifying anything', () => {
    // The workflow's diagnostic step: with the repository's recorded answers, a file that pins a full SHA passes and an
    // unpinned ref is still refused. It separates a bad pin from a reader that failed; it never makes a real run pass.
    // The fake reader refuses one commit so the real run's refusal is environment-independent; --repair ignores the facts.
    fakeTools({ tags: { 'actions/checkout': { 'v7.0.1': 'f'.repeat(40) }, 'actions/setup-node': { 'v7.2.0': SETUP_NODE },
      'pnpm/action-setup': { 'v6.1.1': ACTION_SETUP } } })
    writeFileSync(join(root, '.github', 'workflows', 'fixture.yml'), VALID_WORKFLOW)
    writeFileSync(join(root, '.github', 'workflows', 'action-pins.json'), JSON.stringify(POLICIES.valid))
    process.chdir(root)
    const args = ['--workflows', '.github/workflows', '--policy', '.github/workflows/action-pins.json', '--cache', 'cache']
    expect(verifyMain(['--repair', ...args])).toBe(0)
    writeFileSync(join(root, '.github', 'workflows', 'fixture.yml'), INVALID_WORKFLOW)
    expect(verifyMain(['--repair', ...args])).toBe(1)
    // A repair run answers from the pin file alone: a cache an earlier run filled cannot make an unpinned step pass, and the
    // repair run writes nothing into the cache a real run would then read.
    writeFileSync(join(root, '.github', 'workflows', 'fixture.yml'), VALID_WORKFLOW)
    expect(verifyMain(args)).toBe(1)
    expect(verifyMain(['--repair', ...args])).toBe(0)
  })

  it('refuses the failed release pin of #192/#193: a SHA no commit of that repository has', () => {
    fakeTools({ commitMissing: [FOREIGN_SHA], tags: {} })
    writeFileSync(join(root, '.github', 'workflows', 'fixture.yml'), UNRESOLVABLE_WORKFLOW)
    writeFileSync(join(root, '.github', 'workflows', 'action-pins.json'), JSON.stringify(POLICIES.valid))
    process.chdir(root)
    expect(verifyMain(['--workflows', '.github/workflows', '--policy', '.github/workflows/action-pins.json', '--cache', 'cache'])).toBe(1)
    // No tag names the SHA, so the commit endpoint is the one that had to answer.
    expect(calls().some(call => call.includes('docker/login-action'))).toBe(true)
  })

  it('accepts a pin on an annotated tag object whose peeled target is a commit of that repository', () => {
    // `pnpm/action-setup@9bbca1e9…` is the annotated tag object for v6.1.1, not a commit (issue #199): the repository holds
    // it, its peeled commit is a commit there, and the guard must not call it a missing commit.
    const ANNOTATED = '9bbca1e9dc2902adb87e8780fe5c98796985a62d'
    const PEELED = '73e46992e05b19abd31f2f3c20e0e7370d762115'
    fakeTools({ tags: {
      'actions/checkout': { 'v7.0.1': CHECKOUT },
      'actions/setup-node': { 'v7.2.0': SETUP_NODE },
      'pnpm/action-setup': { 'v6.1.1': { tag: ANNOTATED, commit: PEELED } },
    } })
    writeFileSync(join(root, '.github', 'workflows', 'fixture.yml'), VALID_WORKFLOW)
    writeFileSync(join(root, '.github', 'workflows', 'action-pins.json'), JSON.stringify(POLICIES.valid))
    process.chdir(root)
    const args = ['--workflows', '.github/workflows', '--policy', '.github/workflows/action-pins.json', '--cache', 'cache']
    // The tag object is a real object of the repository: the pin is verified, and the tag it carries is still the recorded one.
    expect(verifyMain(args)).toBe(0)
    // A reader that answers every repository the same way is not evidence: naming every tag the same object is that, and the
    // guard then decides from the commit endpoint, which has no such object.
    fakeTools({ tags: {
      'actions/checkout': { 'v7.0.1': CHECKOUT, 'v7.0.0': CHECKOUT },
      'actions/setup-node': { 'v7.2.0': SETUP_NODE },
      'pnpm/action-setup': { 'v6.1.1': { tag: ANNOTATED, commit: PEELED }, 'v6.1.0': ANNOTATED },
    }, commitMissing: [ANNOTATED] })
    expect(verifyMain(args)).toBe(1)
  })

  it('accepts a pin on the commit an annotated tag peels to', () => {
    // The workflow may pin either the tag object or its peeled commit; `cosign-installer@d7d6bc77…` is the peeled commit
    // of v3.8.1, and the tag list still names v3.8.1 for it. The guard must not call the moved tag a missing commit.
    const ANNOTATED = ACTION_SETUP
    const PEELED = '73e46992e05b19abd31f2f3c20e0e7370d762115'
    fakeTools({ tags: {
      'actions/checkout': { 'v7.0.1': CHECKOUT },
      'actions/setup-node': { 'v7.2.0': SETUP_NODE },
      'pnpm/action-setup': { 'v6.1.1': { tag: ANNOTATED, commit: PEELED } },
    } })
    writeFileSync(join(root, '.github', 'workflows', 'fixture.yml'), VALID_WORKFLOW.replaceAll(ANNOTATED, PEELED))
    writeFileSync(join(root, '.github', 'workflows', 'action-pins.json'), JSON.stringify(POLICIES.valid))
    process.chdir(root)
    expect(verifyMain(['--workflows', '.github/workflows', '--policy', '.github/workflows/action-pins.json', '--cache', 'cache'])).toBe(0)
  })

  it('refuses a recorded release whose tag moved to another commit', () => {
    // Every pin still has its recorded tag except `v6.1.1`, which now points elsewhere: only that release is refused.
    fakeTools({ tags: { 'actions/checkout': { 'v7.0.1': CHECKOUT }, 'actions/setup-node': { 'v7.2.0': SETUP_NODE }, 'pnpm/action-setup': { 'v6.1.1': CHECKOUT } } })
    writeFileSync(join(root, '.github', 'workflows', 'fixture.yml'), VALID_WORKFLOW)
    writeFileSync(join(root, '.github', 'workflows', 'action-pins.json'), JSON.stringify(POLICIES.valid))
    process.chdir(root)
    expect(verifyMain(['--workflows', '.github/workflows', '--policy', '.github/workflows/action-pins.json', '--cache', 'cache'])).toBe(1)
  })

})

describe('the repository pins, the pin file and the CI lane', () => {
  const workflow = (file: string): string => readFileSync(join(process.cwd(), '.github', 'workflows', file), 'utf8')
  const workflows = (): string[] => {
    const listed = workflowFiles(join(process.cwd(), '.github', 'workflows'))
    if ('error' in listed) throw new Error(listed.error)
    return listed.files.filter(file => /\.ya?ml$/.test(file))
  }
  const repositoryPins = (): ActionUse[] => workflows().flatMap(file => scanWorkflow(file.slice(process.cwd().length + 1), readFileSync(file, 'utf8')))
  const policyOf = (): PinPolicy => {
    const parsed = parsePolicy(workflow('action-pins.json'))
    if ('error' in parsed) throw new Error(parsed.error)
    return parsed.policy
  }

  it('reads the workflows the guard reads: check, docker-smoke, release, review-image, review-smoke and visual, and nothing else', () => {
    expect(workflows().map(file => file.slice(process.cwd().length + 1)).sort())
      .toEqual(['.github/workflows/check.yml', '.github/workflows/docker-smoke.yml', '.github/workflows/release.yml', '.github/workflows/review-image.yml', '.github/workflows/review-smoke.yml', '.github/workflows/visual.yml'])
  })

  it('records every pin the workflows use, with the release its own comment claims', () => {
    const policy = policyOf()
    expect(policy.verify).toEqual(['commits'])
    for (const use of repositoryPins()) {
      const recorded = policy.pins[`${use.action}@${use.ref}`]
      expect(recorded, `${use.workflow}:${use.line}`).toBeDefined()
      const line = workflow(use.workflow.split('/').pop() ?? '').split('\n')[use.line - 1] ?? ''
      expect(line, `${use.workflow}:${use.line}`).toContain(recorded!.tag)
    }
  })

  it('records no pin the workflows no longer use, so a stale pin cannot outlive its release', () => {
    const used = new Set(repositoryPins().map(use => `${use.action}@${use.ref}`))
    expect(Object.keys(policyOf().pins).filter(key => !used.has(key))).toEqual([])
  })

  it('runs the guard in the CI lane before the install, online and then offline, leaving the lane gate as it was', () => {
    const lane = workflow('check.yml')
    expect(lane).toContain('run: node scripts/verify-action-pins.ts --verbose')
    expect(lane).toContain('run: node scripts/verify-action-pins.ts --offline --verbose')
    expect(lane).toContain('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}')
    expect(lane).toContain('actions/cache@')
    // The lane's own gate is untouched: the same install and the same `pnpm check` on both Node lines.
    expect(lane).toContain('run: pnpm install --frozen-lockfile')
    expect(lane).toContain('run: pnpm check')
    expect(lane).toContain('node-version: [24, 26]')
    // Both runs come before the install, so an unresolvable pin fails the job before anything is built, and a failed run says
    // whether the pin or the reader was at fault.
    expect(lane.indexOf('node scripts/verify-action-pins.ts')).toBeLessThan(lane.indexOf('run: pnpm install'))
    expect(lane).toContain('node scripts/verify-action-pins.ts --repair --offline --verbose')
    expect(lane).toContain('if: failure()')
  })

  // The smoke of issue #200: the image is built before a release, and the image's warm install reads only what the Dockerfile
  // COPYs. Its pins are the lane's own, so a new action there is a new recorded pin like any other.
  it('runs the Worker-image smoke only for changes that can change the image, and never pushes or signs', () => {
    const smoke = workflow('docker-smoke.yml')
    // Path triggers: the package files and lockfile the warm stage installs, its file: tarball, every broker file the image
    // copies, and the workflow itself.
    expect(smoke).toMatch(/^  pull_request:$/m)
    for (const trigger of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.p0-package/**', 'scripts/broker/Dockerfile', 'scripts/broker/**', '.github/workflows/docker-smoke.yml']) {
      expect(smoke.includes(`\n      - ${trigger}\n`), trigger).toBe(true)
    }
    expect(smoke).toMatch(/^  workflow_dispatch:$/m)
    // Same Dockerfile and the same repository-root context as release.yml, after the same install and build.
    expect(smoke).toContain('pnpm install --frozen-lockfile')
    expect(smoke).toContain('pnpm build')
    expect(smoke).toContain('docker build --file scripts/broker/Dockerfile')
    // The static half runs first, so a context regression is named before any layer is built. Both are body lines of their
    // steps, so each is matched with the indentation it has.
    expect(smoke.indexOf('\n          node scripts/verify-docker-context.ts\n')).toBeLessThan(smoke.indexOf('\n          pnpm install'))
    // No registry login, push or sign: release.yml keeps that path, and the smoke only reads the repository.
    expect(smoke).not.toMatch(/^\s+(?:--push\s*$|--push\b|uses: docker\/login-action|uses: sigstore\/cosign-installer|packages: write|id-token: write)/m)
    expect(smoke).toContain("permissions:\n  contents: read")
  })

  it('keeps the resolver cache out of the repository', () => {
    expect(readFileSync(join(process.cwd(), '.gitignore'), 'utf8')).toContain('.cache/')
  })
})