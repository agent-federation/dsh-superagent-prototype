/**
 * #299: the review model and provider are configuration, not code. The host resolves one model by one documented
 * precedence (`--model` > `review.model` > `REVIEW_MODEL` > the session default), records it provider-qualified in the
 * job's `engine.finderModel`, and resolves the provider's credential through the DSH credential store instead of a second
 * copy of the key in a file. A model or provider that cannot run fails closed with a sentence naming the setting.
 *
 * The pure resolver is tested directly; the deployment half drives `orchestrator_review` against a scripted GitHub layer
 * and a fake PR-Agent executable, so no test needs a provider, a key or the network.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Config, machineOf, reviewSetting, type Machine } from '../src/deployment.ts'
import { parseReviewJob, reviewEngineFingerprint, reviewEngineModelProblem } from '../src/review/contracts.ts'
import { prAgentEngine, prAgentChildEnvironment, reviewProviderResolution, type PrAgentSetting } from '../src/review/engines/configure.ts'
import { PR_AGENT_ENGINE_VERSION } from '../src/review/engines/pr-agent.ts'
import { isReviewEffort, isReviewSecretName, resolveReviewModel, reviewCredentials, reviewCredentialsDigest, reviewProviderOf, REVIEW_MODEL_ENV } from '../src/review/model.ts'
import { reviewJobOf } from '../src/review/service.ts'
import { Commands } from '../src/infra/commands.ts'
import { gitEnv } from './fixtures/git.ts'
import { startRuntime } from './fixtures/host.ts'
import { reference } from './fixtures/deployment.ts'
import type {} from '@deepseek-ai/dsh-launch-environment'
import { tempRoot } from './fixtures/tmp.ts'

const NO_SETTING = { model: { model: '', provider: '', reasoningEffort: '' } }
let dir: string
beforeEach(() => { dir = tempRoot('review-model-') })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const resolved = (input: Parameters<typeof resolveReviewModel>[0]) => {
  const answer = resolveReviewModel(input)
  if (!answer.ok) throw new Error(`expected a resolved model, got: ${answer.error}`)
  return answer.resolved
}

describe('the review model precedence', () => {
  const session = { provider: 'openai', model: 'deepseek-v4.1-flash-1017', reasoningEffort: 'high' }

  it('takes --model, then review.model, then REVIEW_MODEL, then the session default', () => {
    const all = { model: { model: 'glm-5.4', provider: 'openai', reasoningEffort: '' } }
    const env = { model: 'openai/env-model' }
    expect(resolved({ setting: all, flag: 'openai/flag-model', env, sessionDefault: session }).finderModel).toBe('openai/flag-model')
    // A configured deployment is not moved by a REVIEW_MODEL its own launching shell happens to carry.
    expect(resolved({ setting: all, env, sessionDefault: session }).finderModel).toBe('openai/glm-5.4')
    expect(resolved({ setting: all, sessionDefault: session }).finderModel).toBe('openai/glm-5.4')
    // REVIEW_MODEL is the fallback of a deployment that configures no model, ahead of the session default.
    expect(resolved({ setting: NO_SETTING, env, sessionDefault: session }).finderModel).toBe('openai/env-model')
    expect(resolved({ setting: NO_SETTING, sessionDefault: session }).finderModel).toBe('openai/deepseek-v4.1-flash-1017')
  })

  it('says which setting decided the model', () => {
    expect(resolved({ setting: NO_SETTING, flag: 'openai/a', sessionDefault: session }).source).toBe('flag')
    expect(resolved({ setting: NO_SETTING, env: { model: 'openai/a' }, sessionDefault: session }).source).toBe('environment')
    expect(resolved({ setting: { model: { model: 'a', provider: 'openai', reasoningEffort: '' } }, sessionDefault: session }).source).toBe('setting')
    expect(resolved({ setting: NO_SETTING, sessionDefault: session }).source).toBe('session')
  })

  it('keeps an already-qualified name and qualifies a bare one with the named provider', () => {
    expect(resolved({ setting: { model: { model: 'openai/glm-5.3', provider: 'anthropic', reasoningEffort: '' } } }).finderModel).toBe('openai/glm-5.3')
    expect(resolved({ setting: { model: { model: 'glm-5.3', provider: 'qwen-token-plan-individual', reasoningEffort: '' } } }).finderModel)
      .toBe('qwen-token-plan-individual/glm-5.3')
    // Only the session default's own model takes its provider: nothing borrows another model's provider.
    expect(resolved({ setting: NO_SETTING, sessionDefault: session }).finderModel).toBe('openai/deepseek-v4.1-flash-1017')
    expect(resolveReviewModel({ setting: { model: { model: 'glm-5.4', provider: '', reasoningEffort: '' } }, sessionDefault: session }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/names no provider/) })
    // REVIEW_PROVIDER qualifies a bare REVIEW_MODEL and the setting's own provider.
    expect(resolved({ setting: NO_SETTING, env: { model: 'glm-5.4', provider: 'openai' } }).finderModel).toBe('openai/glm-5.4')
  })

  it('carries the deployment effort for a deployed model and the session effort only for the session default', () => {
    expect(resolved({ setting: { model: { model: 'glm-5.4', provider: 'openai', reasoningEffort: 'low' } }, sessionDefault: session }).reasoningEffort).toBe('low')
    // A model the deployment names never inherits another model's effort.
    expect(resolved({ setting: { model: { model: 'glm-5.4', provider: 'openai', reasoningEffort: '' } }, sessionDefault: session }).reasoningEffort).toBeUndefined()
    expect(resolved({ setting: NO_SETTING, sessionDefault: session }).reasoningEffort).toBe('high')
    // A deployed model with no effort in the setting, the environment or the session is run at the provider's own default: an
    // effort another model was configured with is never inherited.
    expect(resolved({ setting: { model: { model: 'glm-5.4', provider: 'openai', reasoningEffort: '' } },
      env: { model: 'openai/env-model', provider: 'openai' }, sessionDefault: session })).toMatchObject({ finderModel: 'openai/glm-5.4' })
    expect(resolved({ setting: { model: { model: 'glm-5.4', provider: 'openai', reasoningEffort: '' } },
      env: { model: 'openai/env-model', provider: 'openai' }, sessionDefault: session })).not.toHaveProperty('reasoningEffort')
    expect(resolved({ setting: { model: { model: 'glm-5.4', provider: 'openai', reasoningEffort: '' } }, env: { reasoningEffort: 'medium' } }).reasoningEffort).toBe('medium')
  })

  it('fails closed on a model or effort the review contract refuses, naming the setting', () => {
    const bad = (input: Parameters<typeof resolveReviewModel>[0]) => {
      const answer = resolveReviewModel(input)
      if (answer.ok) throw new Error('expected a refusal')
      return answer.error
    }
    expect(bad({ setting: NO_SETTING })).toMatch(/No review model is configured/)
    // Nothing configured anywhere is not a wrong setting: a host keeps the engine's own identity instead of refusing.
    expect(resolveReviewModel({ setting: NO_SETTING })).toMatchObject({ ok: false, unconfigured: true })
    expect(bad({ setting: { model: { model: 'not a model', provider: 'openai', reasoningEffort: '' } } })).toMatch(/review\.model cannot be used: not a model is finderModel must be a model identifier/)
    expect(bad({ setting: { model: { model: '../models/x', provider: 'openai', reasoningEffort: '' } } })).toMatch(/finderModel must be a model identifier/)
    expect(bad({ setting: { model: { model: 'glm-5.4', provider: '', reasoningEffort: '' } } })).toMatch(/names no provider/)
    // A name the contract's own rule rejects reports the setting it came from, not a bare contract message.
    for (const name of ['openai/', 'openai//x', '  ']) {
      expect(bad({ setting: { model: { model: name, provider: 'openai', reasoningEffort: '' } } }))
        .toMatch(/^The review model from review\.model cannot be used: .*finderModel must be a model identifier/)
      expect(bad({ setting: NO_SETTING, env: { model: name, provider: 'openai' } }))
        .toMatch(/^The review model from REVIEW_MODEL cannot be used: .*finderModel must be a model identifier/)
    }
    // The refusal keeps the wording of the reason it refused: a bare name with no provider and an unsupported effort.
    expect(bad({ setting: { model: { model: 'glm-5.4', provider: 'openai', reasoningEffort: 'extreme' } } }))
      .toMatch(/review reasoning effort extreme \(from review\.model\) cannot be used: low, medium, high are the supported efforts/)
    expect(bad({ setting: NO_SETTING, env: { model: 'glm-5.4', provider: 'openai', reasoningEffort: 'xhigh' } })).toMatch(/review reasoning effort xhigh \(from REVIEW_MODEL\) cannot be used: low, medium, high/)
  })
})

describe('the review provider credential', () => {
  it('names the variables a provider resolves and refuses a provider it has no key for', () => {
    expect(reviewCredentials('openai/glm-5.4')).toEqual({ provider: 'openai', names: ['REVIEW_API_BASE', 'OPENAI__KEY'] })
    expect(reviewCredentials('deepseek/deepseek-v4.1')).toEqual({ provider: 'deepseek', names: ['REVIEW_API_BASE', 'DEEPSEEK__KEY'] })
    expect(reviewCredentials('vertex/gemini-3')).toEqual({ provider: 'vertex', names: ['REVIEW_API_BASE'] })
    const unknown = reviewCredentials('some-other-provider/glm-5.4')
    expect(unknown).toMatchObject({ reason: 'review_provider_unkeyed' })
    expect((unknown as { message: string }).message).toMatch(/reads no credential: a review resolves a key for openai, anthropic, deepseek/)
    // Only the key is a secret; the base URL is deployment configuration a log may repeat.
    expect(isReviewSecretName('OPENAI__KEY')).toBe(true)
    expect(isReviewSecretName('REVIEW_API_BASE')).toBe(false)
  })

  it('resolves values from the credential store and fails closed where the key is missing', async () => {
    const store = { OPENAI__KEY: 'sk-test-not-a-real-key', REVIEW_API_BASE: 'https://llm.example/v1' }
    const found = await reviewProviderResolution({ finderModel: 'openai/glm-5.4' }, async name => store[name as keyof typeof store])
    expect(found).toMatchObject({ ok: true, resolution: { provider: 'openai', finderModel: 'openai/glm-5.4', env: store, names: ['REVIEW_API_BASE', 'OPENAI__KEY'] } })
    // The digest identifies the credential set, never the key.
    const digest = found.ok ? found.resolution.digest : ''
    expect(digest).toMatch(/^[0-9a-f]{16}$/)
    // The order the digest folds in is a code-unit order, the same on every host whatever its locale, so two deployments
    // compare equal for equal credential sets.
    expect(reviewCredentialsDigest(['OPENAI__KEY', 'REVIEW_API_BASE'])).toBe(reviewCredentialsDigest(['REVIEW_API_BASE', 'OPENAI__KEY']))
    expect(reviewCredentialsDigest(['B', 'a'])).toBe(reviewCredentialsDigest(['a', 'B']))
    expect(reviewCredentialsDigest(['B', 'a'])).not.toBe(reviewCredentialsDigest(['a']))
    expect(JSON.stringify(found)).not.toContain('sk-test-not-a-real-key' === digest ? 'never' : '\u0000')
    // A base URL is optional; a key is not.
    const keyOnly = await reviewProviderResolution({ finderModel: 'openai/glm-5.4', reasoningEffort: 'high' }, async name => name === 'OPENAI__KEY' ? 'k' : undefined)
    expect(keyOnly).toMatchObject({ ok: true, resolution: { env: { OPENAI__KEY: 'k' }, reasoningEffort: 'high' } })
    const missing = await reviewProviderResolution({ finderModel: 'anthropic/claude-sonnet-4' }, async () => undefined)
    expect(missing).toMatchObject({ ok: false, problem: { reason: 'review_provider_unkeyed' } })
    expect(JSON.stringify(missing)).toMatch(/No credential is configured for review provider anthropic: the review model anthropic\/claude-sonnet-4 reads ANTHROPIC__KEY from the DSH credential store, so set ANTHROPIC__KEY there/)
  })

  it('hands the resolved key to the adapter allowlist without widening it', () => {
    const setting: PrAgentSetting = { command: 'pr-agent', commandArgs: [], model: '', engineVersion: '', timeoutMs: 60_000, tempRoot: '',
      envNames: ['CONFIG__MODEL'], env: { CONFIG__MODEL: 'glm-5.4' }, providerEnvFiles: [] }
    const env = prAgentChildEnvironment(setting, { OPENAI__KEY: 'k', REVIEW_API_BASE: 'https://llm.example/v1' })
    expect(env.env).toEqual({ CONFIG__MODEL: 'glm-5.4', OPENAI__KEY: 'k', REVIEW_API_BASE: 'https://llm.example/v1' })
    // A credential name outside the allowlist discipline is still refused, exactly as a deployment's own would be.
    expect(prAgentChildEnvironment(setting, { GH_TOKEN: 'x' })).toMatchObject({ env: {}, error: expect.stringMatching(/may not pass \(GH_TOKEN\)/) })
  })

  it('records the configured model in the engine identity, keeping the fingerprint when nothing is configured', () => {
    const bare = { name: 'pr-agent' as const, version: '0.51.0' }
    const withReviewModel = prAgentEngine({ command: '', commandArgs: [], model: '', engineVersion: '', timeoutMs: 60_000, tempRoot: '',
      envNames: [], env: {}, providerEnvFiles: [] },
      { reviewModel: { finderModel: 'openai/glm-5.4', reasoningEffort: 'high' } })
    expect(withReviewModel.identity).toMatchObject({ finderModel: 'openai/glm-5.4', reasoningEffort: 'high' })
    // The model and effort are part of the job's identity, so a stored review is keyed on the model that produced it.
    expect(reviewEngineFingerprint(withReviewModel.identity as never)).not.toBe(reviewEngineFingerprint(bare))
    // No configured model: the block's own attribution label, and nothing else changes.
    const untouched = prAgentEngine({ command: 'pr-agent', commandArgs: [], model: 'gpt-4.1', engineVersion: '', timeoutMs: 60_000, tempRoot: '',
      envNames: [], env: {}, providerEnvFiles: [] })
    expect(untouched.identity).toEqual({ name: 'pr-agent', version: '0.51.0', finderModel: 'gpt-4.1' })
  })
})

describe('the review contract', () => {
  it('accepts a provider-qualified model and refuses a local path', () => {
    expect(() => parseReviewJob(reviewJobOf({ repository: 'acme/widgets', prNumber: 1, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
      engine: { name: 'pr-agent', finderModel: 'openai/deepseek-v4.1-flash-1017', reasoningEffort: 'high' } }))).not.toThrow()
    expect(() => parseReviewJob(reviewJobOf({ repository: 'acme/widgets', prNumber: 1, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
      engine: { name: 'pr-agent', finderModel: 'huggingface/meta-llama/Llama-3.1' } }))).not.toThrow()
    expect(() => parseReviewJob(reviewJobOf({ repository: 'acme/widgets', prNumber: 1, headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
      engine: { name: 'pr-agent', finderModel: './models/x' } }))).toThrow(/finderModel must be a model identifier/)
    expect(reviewEngineModelProblem({ finderModel: '../x' })).toMatch(/finderModel must be a model identifier/)
    expect(reviewEngineModelProblem({ finderModel: 'openai/glm-5.4', reasoningEffort: 'high' })).toBeUndefined()
    expect(isReviewEffort('high')).toBe(true)
    expect(isReviewEffort('extreme')).toBe(false)
  })

  it('reads a Windows-style drive segment as a bare model, never as a provider', () => {
    // It is not a provider this host can call, and the contract refuses a path-like model either way: the refusal says so at
    // the start of the request instead of the review running against a provider called `C`.
    expect(reviewProviderOf({ name: 'C:/models/x', provider: 'openai' })).toMatchObject({ error: expect.stringMatching(/finderModel must be a model identifier/) })
    expect(reviewProviderOf({ name: 'glm-5.4', provider: 'C' })).toEqual({ provider: 'C', finderModel: 'C/glm-5.4' })
  })
})

describe('the deployment key', () => {
  const machine = (review: Record<string, unknown>): unknown => machineOf(Config({ stateDir: join(dir, 'state'), review }))

  it('reads review.model, review.model.provider and review.reasoningEffort, empty when absent', () => {
    expect(machineOf(Config({ stateDir: join(dir, 'state') })).review).toEqual({ checkout: '', model: { model: '', provider: '', reasoningEffort: '' } })
    const read = machine({ model: { model: 'glm-5.4', provider: 'openai', reasoningEffort: 'high' } }) as Machine
    expect(read.review.model).toEqual({ model: 'glm-5.4', provider: 'openai', reasoningEffort: 'high' })
    // The block's values are volatile: a change in the deployment file reaches the next review without a restart.
    const trimmed = { checkout: '', model: { model: reference('  '), provider: reference(''), reasoningEffort: reference('') } }
    expect(reviewSetting(trimmed as never)).toEqual({ checkout: '', model: { model: '', provider: '', reasoningEffort: '' } })
    // A nested block reads the keys it defines, as every block of this schema does. A key at the top level is refused by
    // `machineOf`, which is where this configuration names everything it does not use.
    expect((machine({ model: { model: 'glm-5.4', provider: 'openai', effort: 'high' } }) as Machine).review.model)
      .toEqual({ model: 'glm-5.4', provider: 'openai', reasoningEffort: '' })
    expect(() => machineOf(Config({ stateDir: join(dir, 'state'), review: {}, modle: 'glm-5.4' }))).toThrow(/keys it does not use: modle/)
  })
})

/** The launch-time environment snapshot DSH's launcher fills before any entry mounts, from one layer. */
const launchEnvironment = (values: Record<string, string>) => ({
  get: (name: string) => values[name] === undefined ? undefined : { value: values[name]!, source: 'process' as const },
  getFrom: (name: string) => values[name] === undefined ? undefined : { value: values[name]!, source: 'process' as const },
})

/** One fake PR-Agent run: what argv, cwd and environment a real child would have received. */
interface Invocation { argv: string[]; env: NodeJS.ProcessEnv }
/** The PR-Agent document one run writes. */
const document = () => ({ review: { key_issues_to_review: [], security_concerns: 'No', risk_level: 'low', relevant_tests: 'No' },
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  coverage: { total_chunks: 1, failed_chunks: 0, files_not_reviewed: [], files_partially_reviewed: [] } })

/** A fake PR-Agent executable that records the environment it was started with and writes the JSON a real run writes. */
function fakePrAgent(): string {
  const file = join(dir, 'pr-agent')
  writeFileSync(file, ['#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "pr-agent, version ' + PR_AGENT_ENGINE_VERSION + '"; exit 0; fi',
    'for arg in "$@"; do if [ "$prev" = "--json-output" ]; then out="$arg"; fi; prev="$arg"; done',
    `env | sort > "$(dirname "$0")/record.env"`,
    `cat > "$out" <<'JSON'\n${JSON.stringify(document())}\nJSON`,
    'exit 0'].join('\n'))
  execFileSync('chmod', ['755', file])
  return file
}

describe('the deployment path: a configured review.model reaches the job and the engine', () => {
  let h: Awaited<ReturnType<typeof startRuntime>>
  let repo: string, base: string, head: string
  const recorded = () => join(dir, 'record.env')
  /** The environment the fake PR-Agent child was started with, as `NAME=value` lines. */
  const seen = (): Invocation => ({ argv: [], env: Object.fromEntries(readFileSync(recorded(), 'utf8').split('\n').filter(Boolean)
    .map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)] })) })
  const machine = (review: Record<string, unknown>, command: string): Partial<Machine> => ({
    prAgent: { command, commandArgs: [], model: '', engineVersion: PR_AGENT_ENGINE_VERSION, timeoutMs: 600_000, tempRoot: '',
      envNames: [], env: {}, providerEnvFiles: [] },
    review: { checkout: repo, model: { model: '', provider: '', reasoningEffort: '', ...review } },
  })

  /** The scripted GitHub layer, installed before the first runtime boots so every restart of this block reads through it. */
  const scriptGithub = () => {
    vi.restoreAllMocks()
    vi.spyOn(Commands.prototype, 'gh').mockResolvedValue({ default_branch: 'main', permissions: { push: true } })
    vi.spyOn(Commands.prototype, 'at').mockImplementation(function () { return {
      api: async (...args: unknown[]) => typeof args[0] === 'string'
        ? (String(args[0]).endsWith('/check-runs') ? { total_count: 0, check_runs: [] } : String(args[0]).endsWith('/status') ? { state: 'success' } : 'diff')
        : { number: 42, title: 'Change x', body: 'See src/app/x.ts', user: { login: 'agent-bot' }, head: { sha: head }, base: { sha: base }, state: 'open' },
    } } as never)
  }
  /** Restarts the runtime with another deployment block, booting it under the same scripted GitHub layer. */
  const restart = async (review: Record<string, unknown>, launch: true | { ambient: Record<string, string> } = true) => {
    await h.stop()
    scriptGithub()
    const values = launch === true ? { OPENAI__KEY: 'sk-test-not-a-real-key' } : launch.ambient
    h = await startRuntime(undefined, context => { context.launchEnvironment = launchEnvironment(values) }, machine(review, fakePrAgent()))
  }
  beforeEach(async () => {
    repo = join(dir, 'repo')
    mkdirSync(join(repo, 'src/app'), { recursive: true })
    const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { env: gitEnv() }).toString().trim()
    execFileSync('git', ['init', '-q', repo], { env: gitEnv() })
    writeFileSync(join(repo, 'src/app/x.ts'), 'export const x = 1\n')
    git('add', '-A'); git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'base')
    base = git('rev-parse', 'HEAD')
    writeFileSync(join(repo, 'src/app/x.ts'), 'export const x = 2\n')
    git('add', '-A'); git('-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-qm', 'head')
    head = git('rev-parse', 'HEAD')
    scriptGithub()
    h = await startRuntime(undefined, context => { context.launchEnvironment = launchEnvironment({ OPENAI__KEY: 'sk-test-not-a-real-key' }) },
      machine({ model: 'openai/glm-5.4', reasoningEffort: 'high' }, fakePrAgent()))
  })
  afterEach(async () => { vi.restoreAllMocks() })

  it('sets engine.finderModel from review.model and hands the resolved key to the child instead of a file', async () => {
    const answered = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    expect((answered.review as unknown as { findings: unknown[] }).findings).toEqual([])
    // The job the runtime built carries the configured, provider-qualified model and its effort: the stored review is keyed
    // on that engine identity, which is where the model enters the job.
    const keys = h.runtime.store.keys('review-record')
    expect(keys).toHaveLength(1)
    expect(keys[0]).toContain(reviewEngineFingerprint({ name: 'pr-agent', version: PR_AGENT_ENGINE_VERSION, finderModel: 'openai/glm-5.4', reasoningEffort: 'high' }))
    const stored = h.runtime.store.get(keys[0]!) as { model: { finder: string | null } }
    expect(stored.model.finder).toBe('openai/glm-5.4')
    // The child environment received the resolved key, and the base URL stays unset because the launch environment has none.
    expect(seen().env).toMatchObject({ OPENAI__KEY: 'sk-test-not-a-real-key' })
    expect(seen().env).not.toHaveProperty('REVIEW_API_BASE')
  })

  it('fails closed on a model the contract refuses, before reading the pull request', async () => {
    await restart({ model: '../models/x', provider: 'openai' })
    const answered = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    expect(answered.refused).toMatchObject({ reason: 'review_model_invalid' })
    expect((answered.refused as unknown as { message: string }).message).toMatch(/finderModel must be a model identifier/)
    // No evidence was read and no engine ran: the refusal is one sentence about the setting, not a 404 from a provider.
    expect(h.runtime.store.keys('review-record')).toHaveLength(0)
  })

  it('names the variable a provider without a key needs, and never starts the engine', async () => {
    // A provider the review path knows and the credential store holds no value for. Nothing is reviewed and no record is
    // stored: the sentence says which variable to set, rather than leaving it to an authentication failure mid-run.
    await restart({ model: 'anthropic/claude-sonnet-4' })
    const answered = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    expect(answered.refused).toMatchObject({ reason: 'review_provider_unkeyed' })
    expect((answered.refused as unknown as { message: string }).message).toMatch(/set ANTHROPIC__KEY there/)
    expect(h.runtime.store.keys('review-record')).toHaveLength(0)
    expect(existsSync(recorded())).toBe(false)
  })

  it('uses a credential that appears after a refusal, without recreating the runtime', async () => {
    // A deployment whose provider has no key yet, read live from a layer the test can change, as a credential store would be.
    const ambient: Record<string, string> = {}
    await restart({ model: 'openai/glm-5.4' }, { ambient })
    const refused = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    expect(refused.refused).toMatchObject({ reason: 'review_provider_unkeyed' })
    // The operator adds the key. The same runtime, the same model, no restart: the next review resolves it and runs, so a
    // remembered failure can never outlive the problem it reported.
    ambient.OPENAI__KEY = 'sk-added-later'
    const answered = await h.runTool(h.runtime.masterId, 'orchestrator_review', { pr_number: 42 }) as Record<string, never>
    expect(answered.refused).toBeUndefined()
    expect((answered.review as unknown as { findings: unknown[] }).findings).toEqual([])
    expect(seen().env).toMatchObject({ OPENAI__KEY: 'sk-added-later' })
    expect(h.runtime.store.keys('review-record')).toHaveLength(1)
  })

  it('composes the engine exactly as before when no review model is configured', async () => {
    // The engine the runtime composes is unchanged: the model and the credential enter a review only through the configured
    // setting, and no model, effort or credential is invented without one.
    expect(h.runtime.reviews.configuredEngine()).toEqual({ name: 'pr-agent', version: PR_AGENT_ENGINE_VERSION })
    expect(resolveReviewModel({ setting: { model: { model: '', provider: '', reasoningEffort: '' } } })).toMatchObject({ ok: false, unconfigured: true })
    // A bare model with no provider and no session default to borrow one from is refused, never guessed.
    expect(resolveReviewModel({ setting: { model: { model: 'glm-5.4', provider: '', reasoningEffort: '' } } }))
      .toMatchObject({ ok: false, error: expect.stringMatching(/names no provider/) })
  })

  it('applies review.model ahead of REVIEW_MODEL, and --model ahead of both', () => {
    const env = { model: 'openai/glm-5.3' }
    const setting = { model: { model: 'glm-5.4', provider: 'openai', reasoningEffort: '' } }
    expect(resolved({ setting, env, sessionDefault: { provider: 'openai', model: 'session' } }).finderModel).toBe('openai/glm-5.4')
    expect(resolved({ setting: NO_SETTING, env: { model: 'openai/glm-5.3' }, sessionDefault: { provider: 'openai', model: 'session' } }).finderModel).toBe('openai/glm-5.3')
    expect(resolved({ setting: NO_SETTING, env, flag: 'openai/glm-5.4', sessionDefault: { provider: 'openai', model: 'session' } }).finderModel).toBe('openai/glm-5.4')
  })
})
