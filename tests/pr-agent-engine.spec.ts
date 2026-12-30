/**
 * The optional PR-Agent engine: it runs the pinned diff through a disposable workspace, maps PR-Agent's structured
 * review into the existing contract, and refuses every incomplete operational or coverage result.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ReviewJob } from '../src/review/contracts.ts'
import { createPrAgentReviewEngine, PR_AGENT_ENGINE_VERSION, type PrAgentProcessResult, type PrAgentRunner } from '../src/review/engines/pr-agent.ts'
import { reviewJobOf } from '../src/review/service.ts'
import { tempRoot } from './fixtures/tmp.ts'

const BASE = '9f5d2c8b1a0e4f6d8c2b0a9e7f513d4c6b8a2e10'
const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012a3b4c5'
const REPOSITORY = 'acme/widgets'
const FILE = 'src/app/x.ts'
const MATH_DIFF = [
  'diff --git a/src/math.ts b/src/math.ts',
  '--- a/src/math.ts',
  '+++ b/src/math.ts',
  '@@ -1 +1 @@',
  '-export const add = (a, b) => a + b',
  '+export const add = (a, b) => a / b',
  '',
].join('\n')
const DIFF = [
  `diff --git a/${FILE} b/${FILE}`,
  `--- a/${FILE}`,
  `+++ b/${FILE}`,
  '@@ -1 +1 @@',
  '-export const x = 1',
  '+export const x = 2',
  '',
].join('\n')

/** A validated job at the pinned head, with the exact diff the adapter receives. */
const job = (overrides: Partial<Parameters<typeof reviewJobOf>[0]> = {}): ReviewJob => reviewJobOf({
  repository: REPOSITORY, prNumber: 42, headSha: HEAD, baseSha: BASE, baseSequence: 1, diff: DIFF,
  engine: { name: 'guardian', finderModel: 'deepseek-v4.1' }, ...overrides,
})

/** One valid PR-Agent v0.51.0 JSON document. */
const payload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  review: {
    key_issues_to_review: [{
      relevant_file: FILE, issue_header: 'Possible Bug', issue_content: 'x is off by one when the list is empty',
      start_line: 1, end_line: 1, existing_code: 'export const x = 2', improved_code: 'export const x = 3', confidence: 8,
    }],
    security_concerns: 'No', risk_level: 'medium', relevant_tests: 'No',
  },
  usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  coverage: { total_chunks: 0, failed_chunks: 0, files_not_reviewed: [], files_partially_reviewed: [] },
  ...overrides,
})

interface Invocation { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; workspaceFile?: string; agentConfig?: boolean }

/** A fake process boundary that writes the requested output and records exactly what the adapter handed it. */
function runnerFor(value: unknown, result: Partial<PrAgentProcessResult> = {}, calls: Invocation[] = []): PrAgentRunner {
  return async (command, args, options) => {
    const workspaceFile = await readFile(join(options.cwd, FILE), 'utf8').catch(() => undefined)
    const agentConfig = existsSync(join(options.cwd, '.pr_agent.toml'))
    calls.push({ command, args, cwd: options.cwd, env: options.env, timeoutMs: options.timeoutMs, workspaceFile, agentConfig })
    const output = args[args.indexOf('--json-output') + 1]
    if (output) await writeFile(output, typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
    return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false, ...result }
  }
}

describe('PR-Agent engine behind ReviewEngine', () => {
  let root: string
  let headRoot: string
  beforeEach(async () => {
    root = await tempRoot('pr-agent-engine-test-')
    headRoot = join(root, 'head')
    await mkdir(join(headRoot, 'src/app'), { recursive: true })
    await writeFile(join(headRoot, FILE), 'export const x = 2\n', 'utf8')
  })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  it('runs the pinned diff in a disposable copy and maps findings into the review contract', async () => {
    const calls: Invocation[] = []
    let clock = 0
    const engine = createPrAgentReviewEngine({ runner: runnerFor(payload(), {}, calls), model: 'deepseek-v4.1',
      engineVersion: PR_AGENT_ENGINE_VERSION, now: () => clock++ })
    const outcome = await engine.run(job(), { root: headRoot, paths: [FILE] })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.review).toMatchObject({
      status: 'findings', parseFailed: false, skepticStatus: 'off', engine: `pr-agent@${PR_AGENT_ENGINE_VERSION}`,
      model: { finder: 'deepseek-v4.1', skeptic: null }, checkedAspects: ['diff', 'risk', 'tests', 'security'].sort(),
      usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 }, durationMs: 1,
    })
    expect(outcome.review.findings).toHaveLength(1)
    expect(outcome.review.findings[0]).toMatchObject({
      file: FILE, line: 1, severity: 'major', category: 'general', problem: 'Possible Bug: x is off by one when the list is empty',
      evidence: 'export const x = 2', fix: 'export const x = 3', confidence: 80, anchor: 'export const x = 2',
      verdict: null, evidenceKind: 'reasoning',
    })
    expect(outcome.review.reviewFingerprint).toBe(`sha256:${createHash('sha256').update(JSON.stringify(payload())).digest('hex')}`)
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.command).toBe('pr-agent')
    expect(call.args.slice(-5)).toEqual(['--diff-file', expect.any(String), '--json-output', expect.any(String), 'review'])
    expect(call.args.at(-1)).toBe('review')
    expect(call.cwd).not.toBe(headRoot)
    expect(call.workspaceFile).toBe('export const x = 2\n')
    // The reviewed head is handed only as a copy; the adapter's process writes into the copy, not into headRoot.
    expect(await readFile(join(headRoot, FILE), 'utf8')).toBe('export const x = 2\n')
    expect(call.env.HOME).toContain('home')
    expect(call.env.CONFIG__PUBLISH_OUTPUT).toBe('false')
    expect(call.timeoutMs).toBe(600_000)
    // The disposable run directory is removed after the result.
    expect(await readdir(root)).toEqual(['head'])
  })

  it('does not forward Git host credentials to the PR-Agent child', async () => {
    const calls: Invocation[] = []
    const engine = createPrAgentReviewEngine({ runner: runnerFor(payload(), {}, calls),
      env: { ...process.env, GITHUB_TOKEN: 'ghs_secret', GH_TOKEN: 'ghp_secret', OPENAI__KEY: 'model-key' } })
    const outcome = await engine.run(job(), { root: headRoot, paths: [FILE] })
    expect(outcome.ok).toBe(true)
    expect(calls[0]!.env.GITHUB_TOKEN).toBeUndefined()
    expect(calls[0]!.env.GH_TOKEN).toBeUndefined()
    expect(calls[0]!.env.OPENAI__KEY).toBe('model-key')
  })

  it('reads the exact pinned diff and can record a clean run', async () => {
    const calls: Invocation[] = []
    const clean = payload({ review: { key_issues_to_review: [], security_concerns: 'No', risk_level: 'low', relevant_tests: 'Yes' } })
    const engine = createPrAgentReviewEngine({ runner: runnerFor(clean, {}, calls), timeoutMs: 12_000 })
    const outcome = await engine.run(job(), { root: headRoot, paths: [FILE] })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.review).toMatchObject({ status: 'ok', findings: [], checkedAspects: ['diff', 'risk', 'tests', 'security'].sort() })
    expect(calls[0]!.timeoutMs).toBe(12_000)
  })

  it('refuses a job without a diff and never starts the process', async () => {
    const calls: Invocation[] = []
    const engine = createPrAgentReviewEngine({ runner: runnerFor(payload(), {}, calls) })
    const outcome = await engine.run(job({ diff: undefined }), { root: headRoot, paths: [FILE] })
    expect(outcome.ok).toBe(false)
    expect(outcome.ok ? '' : outcome.refusal.message).toMatch(/no diff/)
    expect(calls).toHaveLength(0)
  })

  it('refuses a non-zero process exit with a bounded diagnostic', async () => {
    const engine = createPrAgentReviewEngine({ runner: runnerFor('', { code: 1, stderr: 'model endpoint refused the request' }) })
    const outcome = await engine.run(job(), { root: headRoot, paths: [FILE] })
    expect(outcome.ok).toBe(false)
    expect(outcome.ok ? '' : outcome.refusal).toMatchObject({ reason: 'evidence_unavailable' })
    expect(outcome.ok ? '' : outcome.refusal.message).toContain('exited with code 1')
    expect(outcome.ok ? '' : outcome.refusal.message).toContain('model endpoint refused')
  })

  it('refuses a timeout', async () => {
    const engine = createPrAgentReviewEngine({ runner: runnerFor('', { code: null, signal: 'SIGKILL', timedOut: true }), timeoutMs: 500 })
    const outcome = await engine.run(job(), { root: headRoot, paths: [FILE] })
    expect(outcome.ok).toBe(false)
    expect(outcome.ok ? '' : outcome.refusal.message).toContain('timed out after 500ms')
  })

  it('refuses when the executable cannot be started', async () => {
    const runner: PrAgentRunner = async () => { throw Object.assign(new Error('spawn pr-agent ENOENT'), { code: 'ENOENT' }) }
    const engine = createPrAgentReviewEngine({ runner })
    const outcome = await engine.run(job(), { root: headRoot, paths: [FILE] })
    expect(outcome.ok).toBe(false)
    expect(outcome.ok ? '' : outcome.refusal.message).toContain('could not be started')
  })

  it('refuses malformed JSON, unsupported shapes and a missing output file', async () => {
    const malformed = createPrAgentReviewEngine({ runner: runnerFor('{') })
    expect((await malformed.run(job(), { root: headRoot, paths: [FILE] })).ok).toBe(false)
    const unsupported = createPrAgentReviewEngine({ runner: runnerFor({ review: { key_issues_to_review: [] } }) })
    const unsupportedOutcome = await unsupported.run(job(), { root: headRoot, paths: [FILE] })
    expect(unsupportedOutcome.ok).toBe(false)
    expect(unsupportedOutcome.ok ? '' : unsupportedOutcome.refusal.message).toContain('does not match')
    const noFile: PrAgentRunner = async (_command, args) => {
      // Return success without writing the output file.
      void args
      return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false }
    }
    const missing = createPrAgentReviewEngine({ runner: noFile })
    const missingOutcome = await missing.run(job(), { root: headRoot, paths: [FILE] })
    expect(missingOutcome.ok).toBe(false)
    expect(missingOutcome.ok ? '' : missingOutcome.refusal.message).toContain('no readable JSON')
  })

  it('refuses incomplete coverage instead of presenting a clean review', async () => {
    const partial = payload({ coverage: { total_chunks: 2, failed_chunks: 1, files_not_reviewed: ['src/app/y.ts'], files_partially_reviewed: [] } })
    const engine = createPrAgentReviewEngine({ runner: runnerFor(partial) })
    const outcome = await engine.run(job(), { root: headRoot, paths: [FILE] })
    expect(outcome.ok).toBe(false)
    expect(outcome.ok ? '' : outcome.refusal.message).toContain('incomplete coverage')
    expect(outcome.ok ? '' : outcome.refusal.message).toContain('1 failed chunk')
  })

  it('refuses findings outside the reviewed change, invalid paths and inverted ranges', async () => {
    const outside = payload({ review: { ...payload().review as object, key_issues_to_review: [{
      relevant_file: 'src/app/other.ts', issue_header: 'Bug', issue_content: 'outside', start_line: 1, end_line: 1,
    }] } })
    const outsideOutcome = await createPrAgentReviewEngine({ runner: runnerFor(outside) }).run(job(), { root: headRoot, paths: [FILE] })
    expect(outsideOutcome.ok).toBe(false)
    expect(outsideOutcome.ok ? '' : outsideOutcome.refusal.message).toContain('outside the reviewed change')

    const absolute = payload({ review: { ...payload().review as object, key_issues_to_review: [{
      relevant_file: '/etc/passwd', issue_header: 'Bug', issue_content: 'absolute', start_line: 1, end_line: 1,
    }] } })
    const absoluteOutcome = await createPrAgentReviewEngine({ runner: runnerFor(absolute) }).run(job(), { root: headRoot, paths: [FILE] })
    expect(absoluteOutcome.ok).toBe(false)
    expect(absoluteOutcome.ok ? '' : absoluteOutcome.refusal.message).toContain('non-repository path')

    const inverted = payload({ review: { ...payload().review as object, key_issues_to_review: [{
      relevant_file: FILE, issue_header: 'Bug', issue_content: 'inverted', start_line: 3, end_line: 2,
    }] } })
    const invertedOutcome = await createPrAgentReviewEngine({ runner: runnerFor(inverted) }).run(job(), { root: headRoot, paths: [FILE] })
    expect(invertedOutcome.ok).toBe(false)
    expect(invertedOutcome.ok ? '' : invertedOutcome.refusal.message).toContain('inverted line range')
  })

  it('accepts a real captured PR-Agent response whose YAML block scalars carry trailing newlines', async () => {
    await writeFile(join(headRoot, 'src/math.ts'), 'export const add = (a, b) => a / b\n', 'utf8')
    const captured = JSON.parse(await readFile(new URL('./fixtures/pr-agent-review.json', import.meta.url), 'utf8')) as unknown
    const mathJob = job({ diff: MATH_DIFF })
    const outcome = await createPrAgentReviewEngine({ runner: runnerFor(captured), model: 'fake-model' })
      .run(mathJob, { root: headRoot, paths: ['src/math.ts'] })
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.review.findings[0]).toMatchObject({
      file: 'src/math.ts', line: 1, problem: 'Possible Bug: The add function now divides instead of adding.',
      evidence: 'export const add = (a, b) => a / b', fix: 'export const add = (a, b) => a + b', confidence: 90,
    })
    expect(outcome.review.findings[0]!.file).not.toContain('\n')
    expect(outcome.review.findings[0]!.problem).not.toContain('\n')
    expect(outcome.review.findings[0]!.fix).not.toContain('\n')
  })

  it('does not copy author-controlled PR-Agent repository config into the run', async () => {
    await writeFile(join(headRoot, '.pr_agent.toml'), 'prompts = "author controlled"\n', 'utf8')
    const calls: Invocation[] = []
    const engine = createPrAgentReviewEngine({ runner: runnerFor(payload(), {}, calls) })
    await engine.run(job(), { root: headRoot, paths: [FILE] })
    expect(calls[0]!.agentConfig).toBe(false)
    expect(existsSync(join(headRoot, '.pr_agent.toml'))).toBe(true)
  })
})
