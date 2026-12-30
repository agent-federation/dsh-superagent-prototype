/**
 * The PR-Agent wiring of #198: the deployment's `prAgent` block composes the engine behind the existing review path, the
 * child environment is built from the explicit allowlist alone, reviews store the PR-Agent identity and read back on their
 * own engine line, and every adapter refusal stays closed. A fake executable stands in for PR-Agent's process and a
 * scripted GitHub layer stands in for the reads, so no test needs a provider, a key or the network.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config, machineOf, prAgentSetting, reviewCheckoutOf, type Machine } from '../src/deployment.ts'
import { PR_AGENT_ENGINE_VERSION } from '../src/review/engines/pr-agent.ts'
import { prAgentChildEnvironment, prAgentEngine, prAgentEnvNameAllowed, readProviderEnvFile, type PrAgentSetting } from '../src/review/engines/configure.ts'
import { checkPrAgentVersion, parsePrAgentVersion } from '../src/review/engines/version.ts'
import { parseGuardianResult, reviewEngineFingerprint } from '../src/review/contracts.ts'
import { reviewJobOf } from '../src/review/service.ts'
import { KV } from '../src/kv.ts'
import { Commands } from '../src/infra/commands.ts'
import { gitEnv } from './fixtures/git.ts'
import { startRuntime } from './fixtures/host.ts'
import { tempRoot } from './fixtures/tmp.ts'

const FILE = 'src/app/x.ts'
const REPOSITORY = 'acme/widgets'
/** The Git and credential variables a child must never receive, whatever the deployment's own environment holds. */
const GIT_SECRETS = ['GITHUB_TOKEN', 'GH_TOKEN', 'GH_CONFIG_DIR', 'GIT_ASKPASS', 'GIT_CONFIG_GLOBAL', 'SSH_AUTH_SOCK', 'DEPLOYMENT_SERVICE_SECRET'] as const
let dir: string
beforeEach(() => { dir = tempRoot('pr-agent-wiring-') })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** One valid PR-Agent v0.51.0 document, as the adapter's own tests build it. */
const document = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  review: {
    key_issues_to_review: [{ relevant_file: FILE, issue_header: 'Possible Bug', issue_content: 'x is off by one for an empty list',
      start_line: 1, end_line: 1, existing_code: 'export const x = 2', improved_code: 'export const x = 3', confidence: 8 }],
    security_concerns: 'No', risk_level: 'medium', relevant_tests: 'No',
  },
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  coverage: { total_chunks: 1, failed_chunks: 0, files_not_reviewed: [], files_partially_reviewed: [] },
  ...overrides,
})

/** One fake PR-Agent run: what argv, cwd and environment a real child would have received, and what it did. */
interface Invocation { argv: string[]; cwd: string; env: NodeJS.ProcessEnv; files: Record<string, string> }

/**
 * A fake PR-Agent executable: it records the environment it was started with to `PR_AGENT_TEST_RECORD`, writes the JSON a
 * real run writes to `--json-output`, and exits with `code` (or answers `--version` when asked). The recording path is
 * passed by the deployment itself through a file the provider file names, never through an inherited variable.
 */
function fakePrAgent(script: { document?: unknown; raw?: string; code?: number; version?: string; write?: string } = {}): string {
  const file = join(dir, 'pr-agent')
  const body = [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "' + (script.version ?? `pr-agent, version ${PR_AGENT_ENGINE_VERSION}`) + '"; exit 0; fi',
    'for arg in "$@"; do',
    '  if [ "$prev" = "--json-output" ]; then out="$arg"; fi; if [ "$prev" = "--diff-file" ]; then diff="$arg"; fi',
    '  prev="$arg"',
    'done',
    '[ -n "$FAKE_RECORD" ] && { echo "ARGV $*" > "$FAKE_RECORD"; env | sort >> "$FAKE_RECORD";',
    '  for f in $(find . -type f | sort); do echo "FILE $f $(cksum < "$f" | cut -d" " -f1)" >> "$FAKE_RECORD"; done; }',
    ...(script.write ? [`printf '%s' ${JSON.stringify(script.write)} > "$out"`] : []),
    ...(script.raw !== undefined ? [`cat > "$out" <<'JSON'\n${script.raw}\nJSON`] : []),
    ...(script.document !== undefined ? [`cat > "$out" <<'JSON'\n${JSON.stringify(script.document)}\nJSON`] : []),
    ...(script.raw === undefined && script.document === undefined && !script.write ? ['rm -f "$out"'] : []),
    `exit ${script.code ?? 0}`,
    '',
  ].join('\n')
  writeFileSync(file, body)
  execFileSync('chmod', ['0755', file])
  return file
}

/** The recording of one fake run, as the child saw its environment and the files of its workspace. */
function recording(): { argv: string; env: Record<string, string>; files: string[] } {
  const path = join(dir, 'record')
  const text = readFileSync(path, 'utf8')
  const env: Record<string, string> = {}
  const files: string[] = []
  let argv = ''
  for (const line of text.split('\n')) {
    if (line.startsWith('ARGV ')) { argv = line.slice(5); continue }
    if (line.startsWith('FILE ')) { files.push(line.slice(5)); continue }
    const at = line.indexOf('=')
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1)
  }
  return { argv, env, files }
}

/** A complete PR-Agent setting, with the allowlist and files one test needs. */
const setting = (overrides: Partial<PrAgentSetting> = {}): PrAgentSetting => ({
  command: join(dir, 'pr-agent'), commandArgs: [], model: 'gpt-4.1', engineVersion: PR_AGENT_ENGINE_VERSION, timeoutMs: 600_000,
  tempRoot: '', envNames: [], env: {}, providerEnvFiles: [], ...overrides,
})

/** An environment file holding the provider values and, deliberately, a Git token the allowlist does not name. */
function providerFile(values: Record<string, string> = {}): string {
  const path = join(dir, 'provider.env')
  writeFileSync(path, ['# operator-owned provider configuration', `OPENAI__KEY=sk-test-not-a-real-key`, `OPENAI__API_BASE=http://127.0.0.1:9/v1`,
    `CONFIG__MODEL=gpt-4.1`, `GH_TOKEN=ghp_should_never_reach_the_child`, `GITHUB_TOKEN=ghs_should_never_reach_the_child`,
    ...Object.entries(values).map(([name, value]) => `${name}=${value}`), ''].join('\n'))
  return path
}

describe('the PR-Agent child environment', () => {
  it('starts empty and holds only allowlisted names, never the deployment process environment', () => {
    for (const name of GIT_SECRETS) vi.stubEnv(name, 'must-not-reach-the-child')
    try {
      const file = providerFile({ FAKE_RECORD: join(dir, 'record') })
      const built = prAgentChildEnvironment({ envNames: ['OPENAI__KEY', 'OPENAI__API_BASE', 'CONFIG__MODEL', 'FAKE_RECORD'], env: {}, providerEnvFiles: [file] })
      expect(built.error).toBeUndefined()
      expect(Object.keys(built.env).sort()).toEqual(['CONFIG__MODEL', 'FAKE_RECORD', 'OPENAI__API_BASE', 'OPENAI__KEY'])
      for (const name of GIT_SECRETS) expect(built.env, name).not.toHaveProperty(name)
      // A file that holds a Git token hands over only what the allowlist names.
      expect(JSON.stringify(built.env)).not.toContain('should_never_reach_the_child')
      expect(built.env.OPENAI__KEY).toBe('sk-test-not-a-real-key')
    } finally { vi.unstubAllEnvs() }
  })

  it('refuses an allowlist that could hand the child a credential or a shell-variable name', () => {
    for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'GIT_ASKPASS', 'GIT_CONFIG_GLOBAL', 'SSH_AUTH_SOCK', 'OPENAI__KEY_FILE_SECRET',
      'SOME_SECRET', 'MY_PASSWORD', 'PATH', 'CONFIG__CUSTOM_MODEL_MAX_TOKENS_X', 'CUSTOM_MODEL_MAX_TOKENS', 'CONFIG__CUSTOM_MODEL_MAX_TOKENS_'])
      expect(prAgentEnvNameAllowed(name), name).toBe(false)
    for (const name of ['OPENAI__KEY', 'OPENAI__API_BASE', 'CONFIG__MODEL', 'CONFIG__CUSTOM_MODEL_MAX_TOKENS', 'DEEPSEEK_API_KEY', 'TOGETHER_API_KEY']) expect(prAgentEnvNameAllowed(name), name).toBe(true)
    const refused = prAgentChildEnvironment({ envNames: ['OPENAI__KEY', 'GH_TOKEN'], env: { OPENAI__KEY: 'k' }, providerEnvFiles: [] })
    expect(refused.env).toEqual({})
    expect(refused.error).toMatch(/GH_TOKEN/)
  })

  it('reports an allowlisted name with no value, a missing file and an oversized file instead of passing them through', () => {
    expect(prAgentChildEnvironment({ envNames: ['OPENAI__KEY'], env: {}, providerEnvFiles: [] }).error).toMatch(/no value/)
    expect(prAgentChildEnvironment({ envNames: ['OPENAI__KEY'], env: {}, providerEnvFiles: [join(dir, 'absent.env')] }).error).toMatch(/could not be read/)
    const huge = join(dir, 'huge.env'); writeFileSync(huge, `OPENAI__KEY=${'x'.repeat(70 * 1024)}\n`)
    expect(prAgentChildEnvironment({ envNames: ['OPENAI__KEY'], env: {}, providerEnvFiles: [huge] }).error).toMatch(/larger than/)
    // An explicit value wins over a file's, and an unquoted or quoted value reads the same.
    const file = providerFile({ OPENAI__KEY: 'from-file' })
    const built = prAgentChildEnvironment({ envNames: ['OPENAI__KEY'], env: { OPENAI__KEY: 'from-config' }, providerEnvFiles: [file] })
    expect(built.env.OPENAI__KEY).toBe('from-config')
    expect(readProviderEnvFile(file, ['OPENAI__KEY']).values.OPENAI__KEY).toBe('from-file')
  })

  it('reads the optional block, and an absent block leaves the deployment unchanged', () => {
    const absent = machineOf(Config({ stateDir: join(dir, 'state') }))
    expect(absent.prAgent).toEqual({ command: '', commandArgs: [], model: '', engineVersion: '', timeoutMs: 600_000, tempRoot: '', envNames: [], env: {}, providerEnvFiles: [] })
    const present = machineOf(Config({ stateDir: join(dir, 'state'), prAgent: { command: '/opt/pr-agent/bin/pr-agent', commandArgs: ['-m'],
      model: 'gpt-4.1', engineVersion: '0.51.0', timeoutMs: 120_000, envNames: ['OPENAI__KEY'], env: { OPENAI__API_BASE: 'http://127.0.0.1:9/v1' },
      providerEnvFiles: ['/home/me/.config/dsh/pr-agent.env'] } }))
    expect(present.prAgent).toMatchObject({ command: '/opt/pr-agent/bin/pr-agent', commandArgs: ['-m'], model: 'gpt-4.1', engineVersion: '0.51.0',
      timeoutMs: 120_000, envNames: ['OPENAI__KEY'] })
    // A block that names no command is present but leaves reviews on Guardian.
    const empty = machineOf(Config({ stateDir: join(dir, 'state'), prAgent: {} }))
    expect(empty.prAgent.command).toBe('')
    expect(() => prAgentSetting({ ...absent.prAgent, envNames: ['GH_TOKEN'] } as never)).toThrow(/may not name GH_TOKEN/)
    expect(() => Config({ stateDir: join(dir, 'state'), prAgent: { tempRoot: 'relative' } })).toThrow()
  })
})

describe('the composed engine', () => {
  it('runs the allowlisted child on the reviewed head and never writes the reviewed head', async () => {
    const command = fakePrAgent({ document: document() })
    const head = join(dir, 'head')
    rmSync(head, { recursive: true, force: true })
    mkdirSync(join(head, 'src/app'), { recursive: true })
    writeFileSync(join(head, FILE), 'export const x = 2\n')
    const before = readFileSync(join(head, FILE), 'utf8')
    const composed = prAgentEngine(setting({ command, model: 'gpt-4.1', envNames: ['OPENAI__KEY', 'OPENAI__API_BASE', 'CONFIG__MODEL', 'FAKE_RECORD'],
      providerEnvFiles: [providerFile({ FAKE_RECORD: join(dir, 'record') })] }))
    expect(composed.problem).toBeUndefined()
    expect(composed.identity).toEqual({ name: 'pr-agent', version: PR_AGENT_ENGINE_VERSION, finderModel: 'gpt-4.1' })
    const job = reviewJobOf({ repository: REPOSITORY, prNumber: 42, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), baseSequence: 1,
      diff: `diff --git a/${FILE} b/${FILE}\n--- a/${FILE}\n+++ b/${FILE}\n@@ -1 +1 @@\n-export const x = 1\n+export const x = 2\n`,
      engine: composed.identity })
    const outcome = await composed.engine.run(job, { root: head, paths: [FILE] })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.review.engine).toBe(`pr-agent@${PR_AGENT_ENGINE_VERSION}`)
    expect(outcome.review.findings[0]).toMatchObject({ file: FILE, line: 1, severity: 'major' })
    // The child saw the reviewed file in its own workspace, with an empty environment plus the allowlist.
    const seen = recording()
    expect(seen.argv).toContain('--diff-file')
    expect(seen.files.join(' ')).toContain('src/app/x.ts')
    // `HOME`, the XDG directories and `PATH` are what the adapter sets itself; nothing else is in the child but the allowlist.
    expect(seen.env.HOME).toContain('dsh-pr-agent-')
    expect(seen.env.HOME).not.toBe(process.env.HOME)
    for (const name of Object.keys(seen.env))
      expect(['HOME', 'PATH', 'PWD', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'CONFIG__MODEL', 'CONFIG__PUBLISH_OUTPUT',
        'CONFIG__VERBOSITY_LEVEL', 'FAKE_RECORD', 'OPENAI__API_BASE', 'OPENAI__KEY'], name).toContain(name)
    for (const name of GIT_SECRETS) expect(seen.env, name).not.toHaveProperty(name)
    // The reviewed head is unchanged: the adapter copied it into a disposable workspace.
    expect(readFileSync(join(head, FILE), 'utf8')).toBe(before)
  })

  it('refuses an invalid block without ever starting a process', async () => {
    const file = providerFile()
    const noCommand = prAgentEngine(setting({ command: '  ' }))
    expect(noCommand.problem).toMatch(/command is required/)
    expect(await noCommand.engine.run({} as never, { root: dir, paths: [] })).toMatchObject({ ok: false, refusal: { reason: 'evidence_unavailable' } })
    const override = prAgentEngine(setting({ commandArgs: ['--json-output', '/tmp/x.json'] }))
    expect(override.problem).toMatch(/must not set --diff-file or --json-output/)
    const missing = prAgentEngine(setting({ envNames: ['OPENAI__KEY'], env: {}, providerEnvFiles: [file], command: join(dir, 'absent') }))
    expect(missing.problem).toBeUndefined()
    // A configured command that is not executable is the adapter's closed refusal, not a thrown error.
    const started = await missing.engine.run(reviewJobOf({ repository: REPOSITORY, prNumber: 1, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
      baseSequence: 1, diff: `+++ b/${FILE}\n`, engine: { name: 'pr-agent', version: PR_AGENT_ENGINE_VERSION } }), { root: dir, paths: [] })
    expect(started).toMatchObject({ ok: false, refusal: { reason: 'evidence_unavailable' } })
    if (!started.ok) expect(started.refusal.message).toMatch(/PR-Agent review refused/)
  })

  it('keeps every adapter refusal closed through the composition', async () => {
    const head = join(dir, 'head-refusals')
    rmSync(head, { recursive: true, force: true })
    mkdirSync(join(head, 'src/app'), { recursive: true })
    writeFileSync(join(head, FILE), 'export const x = 2\n')
    const engine = (script: Parameters<typeof fakePrAgent>[0]) => prAgentEngine(setting({ command: fakePrAgent(script),
      envNames: ['OPENAI__KEY', 'OPENAI__API_BASE', 'CONFIG__MODEL'], providerEnvFiles: [providerFile()] })).engine
    const job = (diff = `diff --git a/${FILE} b/${FILE}\n--- a/${FILE}\n+++ b/${FILE}\n@@ -1 +1 @@\n-export const x = 1\n+export const x = 2\n`) =>
      reviewJobOf({ repository: REPOSITORY, prNumber: 42, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), baseSequence: 1, diff,
        engine: { name: 'pr-agent', version: PR_AGENT_ENGINE_VERSION } })
    const refused = [
      await engine({ code: 2 }).run(job(), { root: head, paths: [FILE] }),
      await engine({ raw: 'not json' }).run(job(), { root: head, paths: [FILE] }),
      await engine({ raw: JSON.stringify({ review: { key_issues_to_review: [] } }) }).run(job(), { root: head, paths: [FILE] }),
      await engine({ document: document({ coverage: { total_chunks: 2, failed_chunks: 1, files_not_reviewed: [], files_partially_reviewed: [] } }) })
        .run(job(), { root: head, paths: [FILE] }),
      await engine({ document: document({ review: { ...(document().review as Record<string, unknown>),
        key_issues_to_review: [{ relevant_file: 'src/other.ts', issue_header: 'h', issue_content: 'c', start_line: 1, end_line: 1 }] } }) })
        .run(job(), { root: head, paths: [FILE] }),
      // No diff: the adapter never invents a file review from an empty change.
      await engine({ document: document() }).run(job(''), { root: head, paths: [FILE] }),
    ]
    for (const outcome of refused) {
      expect(outcome.ok).toBe(false)
      if (!outcome.ok) expect(outcome.refusal).toMatchObject({ reason: 'evidence_unavailable' })
    }
  })
})

describe('the PR-Agent version expectation', () => {
  it('reads the release a version answer names', () => {
    expect(parsePrAgentVersion('pr-agent, version 0.51.0')).toBe('0.51.0')
    expect(parsePrAgentVersion('PR-Agent 0.52.1\n')).toBe('0.52.1')
    expect(parsePrAgentVersion('0.51.0')).toBe('0.51.0')
    expect(parsePrAgentVersion('unknown')).toBeUndefined()
  })

  it('reports a matching, a different and an unreachable executable once at startup', async () => {
    const subprocess = (answer: (() => string) | Error) => ({ spawn: vi.fn((spec: { argv: readonly string[] }) => {
      const text = answer instanceof Error ? '' : answer()
      return {
        done: Promise.resolve(answer instanceof Error ? { exitCode: 1, signal: null } : { exitCode: 0, signal: null }),
        collected: { stdout: { readFrom: () => ({ text, nextOffset: text.length, lossy: false }) },
          stderr: { readFrom: () => ({ text: answer instanceof Error ? answer.message : '', nextOffset: 0, lossy: false }) } },
      }
    }) })
    const signal = new AbortController().signal
    const matcher = await checkPrAgentVersion(subprocess(() => `pr-agent, version ${PR_AGENT_ENGINE_VERSION}`) as never, '/opt/pr-agent', [], '', { cwd: dir, signal })
    expect(matcher.ok).toBe(true)
    const other = await checkPrAgentVersion(subprocess(() => 'pr-agent, version 0.40.0') as never, '/opt/pr-agent', [], '0.51.0', { cwd: dir, signal })
    expect(other).toMatchObject({ ok: false })
    expect(other.detail).toMatch(/0\.40\.0/)
    const unreachable = await checkPrAgentVersion(subprocess(new Error('ENOENT')) as never, '/opt/pr-agent', [], '', { cwd: dir, signal })
    expect(unreachable).toMatchObject({ ok: false })
  })
})

describe('the reviewed head checkout', () => {
  it('follows the Execution settings directory and the head the request captured', () => {
    expect(reviewCheckoutOf('/srv/widgets', 'a'.repeat(40))).toEqual({ path: '/srv/widgets', headSha: 'a'.repeat(40) })
    expect(reviewCheckoutOf('', 'a'.repeat(40))).toBeUndefined()
    expect(reviewCheckoutOf('relative', 'a'.repeat(40))).toBeUndefined()
    expect(reviewCheckoutOf('/srv/widgets', '')).toBeUndefined()
    expect(reviewCheckoutOf('/srv/widgets', 'not-a-sha')).toBeUndefined()
  })

  it('prefers the explicit review checkout over the Execution settings root', () => {
    expect(reviewCheckoutOf('/srv/work', 'a'.repeat(40), '/srv/widgets')).toEqual({ path: '/srv/widgets', headSha: 'a'.repeat(40) })
    expect(reviewCheckoutOf('/srv/work', 'a'.repeat(40), 'relative')).toBeUndefined()
    expect(reviewCheckoutOf('/srv/work', 'a'.repeat(40), '/srv/widgets')).toEqual({ path: '/srv/widgets', headSha: 'a'.repeat(40) })
  })
})

/** A repository holding one commit that changes `src/app/x.ts`, as the reviewed head. */
function headRepository(): { repo: string; base: string; head: string } {
  const repo = join(dir, 'repo')
  mkdirSync(join(repo, 'src/app'), { recursive: true })
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { env: gitEnv() }).toString().trim()
  execFileSync('git', ['init', '-q', repo], { env: gitEnv() })
  writeFileSync(join(repo, FILE), 'export const x = 1\n')
  git('add', '-A'); git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'base')
  const base = git('rev-parse', 'HEAD')
  writeFileSync(join(repo, FILE), 'export const x = 2\n')
  git('add', '-A'); git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'head')
  return { repo, base, head: git('rev-parse', 'HEAD') }
}

describe('the deployment path: a review through orchestrator_review with PR-Agent configured', () => {
  let h: Awaited<ReturnType<typeof startRuntime>>
  let repo: string, base: string, head: string
  const prAgentMachine = (checkout = ''): Partial<Machine> => ({
    prAgent: { command: join(dir, 'pr-agent'), commandArgs: [], model: 'gpt-4.1',
      engineVersion: PR_AGENT_ENGINE_VERSION, timeoutMs: 600_000, tempRoot: '', envNames: ['OPENAI__KEY', 'OPENAI__API_BASE', 'CONFIG__MODEL', 'FAKE_RECORD'],
      env: {}, providerEnvFiles: [providerFile({ FAKE_RECORD: join(dir, 'record') })] },
    review: { checkout, model: { model: '', provider: '', reasoningEffort: '' } },
  })
  beforeEach(async () => {
    const made = headRepository()
    repo = made.repo; base = made.base; head = made.head
    h = await startRuntime(store => {
      // The Execution settings name the parent root; review.checkout names the clone inside it.
      store.saveSettings({ ...store.settings(), executor: { ...store.settings().executor, directory: dir } })
    }, undefined, prAgentMachine(repo))
    vi.spyOn(Commands.prototype, 'gh').mockResolvedValue({ default_branch: 'main', permissions: { push: true } })
    vi.spyOn(Commands.prototype, 'at').mockImplementation(function () { return {
      api: async (...args: unknown[]) => typeof args[0] === 'string'
        ? (String(args[0]).endsWith('/check-runs') ? { total_count: 0, check_runs: [] } : String(args[0]).endsWith('/status') ? { state: 'success' } : 'diff')
        : { number: 42, title: 'Change x', body: 'See src/app/x.ts', user: { login: 'agent-bot' }, head: { sha: head }, base: { sha: base }, state: 'open' },
    } } as never)
  })
  afterEach(async () => { vi.restoreAllMocks() })

  it('runs the adapter, stores the engine identity and reads the review back on its own line', async () => {
    const command = fakePrAgent({ document: document() })
    // The fake is installed after the runtime composed its engine, so the composition is given it explicitly, as a deployment
    // file naming that executable would.
    h.runtime.reviewEngine = prAgentEngine({ ...prAgentMachine().prAgent! as PrAgentSetting, command }).engine
    const answered = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    const view = answered.review as unknown as { headSha: string; advisory: boolean; engine: { name: string; version: string } | undefined
      findings: { at: string; severity: string }[] }
    expect(view.headSha).toBe(head)
    expect(view.advisory).toBe(true)
    expect(view.findings[0]).toMatchObject({ at: `${FILE}:1`, severity: 'major' })
    // The stored record names pr-agent, its version and the engine's own attribution.
    const keys = h.runtime.store.keys(KV.review.record)
    expect(keys).toHaveLength(1)
    const record = h.runtime.store.get(keys[0]!) as { engine: string; engineVersion: string; engineName: string; findingsDigest: string }
    expect(record).toMatchObject({ engine: 'pr-agent', engineVersion: PR_AGENT_ENGINE_VERSION, engineName: `pr-agent@${PR_AGENT_ENGINE_VERSION}` })
    // The child environment was the allowlist and nothing else.
    const seen = recording()
    for (const name of GIT_SECRETS) expect(seen.env, name).not.toHaveProperty(name)
    expect(seen.env).toMatchObject({ OPENAI__KEY: 'sk-test-not-a-real-key', CONFIG__MODEL: 'gpt-4.1' })
    // The reviewed checkout is unchanged: the adapter ran on its own copy of the changed file.
    expect(execFileSync('git', ['-C', repo, 'status', '--porcelain'], { env: gitEnv() }).toString()).toBe('')
    // It reads back on the PR-Agent line, and that line is where a fingerprint taken from the job points.
    const read = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: head, engine: 'pr-agent' }) as Record<string, never>
    const [entry] = read.reviews as unknown as { review: { engine: unknown; engineVersion: string }; current: boolean }[]
    expect(entry).toMatchObject({ review: { engine: { name: 'pr-agent', version: PR_AGENT_ENGINE_VERSION } }, current: true })
    expect(keys[0]).toContain(`review-record:${REPOSITORY.toLowerCase()}#42@${base}..${head}:${reviewEngineFingerprint(h.runtime.reviews.configuredEngine()!)}`)
  })

  it('keys a version upgrade as a new line and leaves the previous version\'s review stored', async () => {
    const command = fakePrAgent({ document: document() })
    h.runtime.reviewEngine = prAgentEngine({ ...prAgentMachine().prAgent! as PrAgentSetting, command }).engine
    h.runtime.reviewEngineConfig = { name: 'pr-agent', version: PR_AGENT_ENGINE_VERSION, finderModel: 'gpt-4.1' }
    await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 })
    const before = [...h.runtime.store.keys(KV.review.record)]
    // A deployment that upgrades PR-Agent sets another engineVersion; the same head under it is another identity line.
    h.runtime.reviewEngineConfig = { name: 'pr-agent', version: '0.52.0', finderModel: 'gpt-4.1' }
    h.runtime.reviewEngine = prAgentEngine({ ...prAgentMachine().prAgent! as PrAgentSetting, command, engineVersion: '0.52.0' }).engine
    await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 })
    const after = [...h.runtime.store.keys(KV.review.record)]
    expect(after).toHaveLength(2)
    expect(after).toContain(before[0])
    const old = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: head, engine: 'pr-agent' }) as Record<string, never>
    // A name-only read stays on the configured engine's own line: the upgraded line is the current one.
    const versions = (old.reviews as unknown as { review: { engine: { version: string } }; current: boolean }[]).map(entry => [entry.review.engine.version, entry.current])
    expect(versions).toEqual([['0.52.0', true]])
  })

  it('leaves Guardian records and deltas untouched when PR-Agent reviews the same head', async () => {
    // A Guardian review of the head is already stored, as a deployment that previously ran Guardian would have it.
    h.runtime.reviewEngineConfig = { name: 'guardian', finderModel: 'reviewer-model', skepticModel: 'reviewer-model' }
    h.runtime.reviewEngine = { run: async () => ({ ok: true, review: parseGuardianResult({ findings: [
      { file: FILE, line: 1, severity: 'major', title: 'Guardian finding', evidence: 'e', fix: 'f', confidence: 80 }] }) }) }
    await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 })
    const guardianKeys = [...h.runtime.store.keys(KV.review.record)]
    const guardianStored = guardianKeys.map(key => JSON.stringify(h.runtime.store.get(key)))
    // The deployment then configures PR-Agent: the same head is reviewed on the other line, never over the Guardian one.
    h.runtime.reviewEngineConfig = undefined
    h.runtime.reviewEngine = prAgentEngine({ ...prAgentMachine().prAgent! as PrAgentSetting, command: fakePrAgent({ document: document() }) }).engine
    await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 })
    expect(h.runtime.store.keys(KV.review.record)).toHaveLength(2)
    expect(guardianKeys.map(key => JSON.stringify(h.runtime.store.get(key)))).toEqual(guardianStored)
    const guardian = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: head, engine: 'guardian' }) as Record<string, never>
    const [entry] = guardian.reviews as unknown as { review: { engine: unknown; delta: unknown }; current: boolean }[]
    expect(entry!.review.engine).toEqual({ name: 'guardian', version: null })
    // The PR-Agent record carries no delta from the Guardian line: the lines are independent.
    const prAgent = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42, head_sha: head, engine: 'pr-agent' }) as Record<string, never>
    expect((prAgent.reviews as unknown as { review: { delta: unknown } }[])[0]!.review.delta).toBeUndefined()
  })

  it('names the Execution settings when no checkout is configured, and never starts the engine', async () => {
    h.runtime.store.saveSettings({ ...h.runtime.store.settings(), executor: { ...h.runtime.store.settings().executor, directory: '' } })
    h.runtime.machine.review.checkout = ''
    h.runtime.reviewEngine = prAgentEngine({ ...prAgentMachine().prAgent! as PrAgentSetting, command: fakePrAgent({ document: document() }) }).engine
    await expect(h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }))
      .rejects.toThrow(/no repository checkout is configured/)
    // No review was stored, and the engine never ran: the fake wrote no recording.
    expect(h.runtime.store.keys(KV.review.record)).toHaveLength(0)
    expect(existsSync(join(dir, 'record'))).toBe(false)
  })
})
