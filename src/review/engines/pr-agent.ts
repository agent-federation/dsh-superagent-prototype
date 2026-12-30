/**
 * Optional PR-Agent review engine behind {@link ReviewEngine}.
 *
 * PR-Agent's plain-diff mode reads one unified diff, needs no Git host token, and writes the parsed review, token usage
 * and coverage to `--json-output`. This adapter hands it the pinned `job.diff`, a disposable copy of the reviewed-head
 * files, and a private HOME; it strips common Git host token variables, but the caller must not pass a credential
 * directory or an unlisted secret in `env`, and it never writes to the reviewed head.
 *
 * The adapter is intentionally strict: a missing executable, a timeout, a non-zero exit, malformed JSON, an
 * unreadable or partial coverage report, a finding outside the reviewed change, or a result the contract rejects all
 * become a closed refusal. It never turns an incomplete run into an `ok` review.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { z } from 'zod'
import type { ReviewEngine, ReviewedHead } from '../../app/review-engine.ts'
import { isRepositoryPath, ReviewResultContract, type ReviewJob, type ReviewResult } from '../contracts.ts'
import type { ReviewOutcome } from '../evidence.ts'
import { changedPaths } from '../diff-paths.ts'

/** PR-Agent release this adapter was written against. */
export const PR_AGENT_ENGINE_VERSION = '0.51.0'
/** The record schema caps findings at 500; refuse a result the persistence layer could not hold. */
const MAX_FINDINGS = 500
/** Bounded stderr kept in a refusal: enough to diagnose, never the whole process output. */
const MAX_DETAIL = 500

/** One completed process attempt, normalised so a timeout and an ordinary exit are distinguishable. */
export interface PrAgentProcessResult {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
}
/** Options one PR-Agent process is started with; the adapter keeps cwd, HOME and the timeout private to one run. */
export interface PrAgentProcessOptions { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; maxBuffer: number }
/** The process boundary a test can replace, so no test needs a real PR-Agent installation. */
export type PrAgentRunner = (command: string, args: string[], options: PrAgentProcessOptions) => Promise<PrAgentProcessResult>

/** Configuration of one optional PR-Agent engine. Nothing here is a secret: credentials stay in `env`. */
export interface PrAgentEngineOptions {
  /** Executable to run, `pr-agent` by default. */
  command?: string
  /** Arguments before the adapter's own flags; useful for a wrapper or a pinned virtual environment. */
  commandArgs?: string[]
  /** Environment for the child. The adapter does not inherit `process.env`; supply only the allowlisted provider/config values. */
  env?: NodeJS.ProcessEnv
  /** Model name recorded in the review result for attribution; PR-Agent reads the actual model from `env`/config. */
  model?: string
  /** Engine version recorded in `ReviewResult.engine`; defaults to {@link PR_AGENT_ENGINE_VERSION}. */
  engineVersion?: string
  /** Hard ceiling for one run; the job's own budget can lower it. */
  timeoutMs?: number
  /** Parent directory of the disposable run directory; the system temp directory by default. */
  tempRoot?: string
  /** Process runner; tests replace it, production uses `execFile`. */
  runner?: PrAgentRunner
  /** Clock used for `durationMs`; tests can make it deterministic. */
  now?: () => number
}

// PR-Agent's prompt asks for YAML block scalars, so a real response often carries a trailing newline on every
// string field. The schema trims at the boundary rather than letting that formatting become a contract failure.
const trimmedEnum = <T extends [string, ...string[]]>(values: T) => z.string().trim().pipe(z.enum(values))

const findingSchema = z.object({
  relevant_file: z.string().trim().min(1),
  issue_header: z.string().trim().min(1),
  issue_content: z.string().trim().min(1),
  start_line: z.number().int().min(1),
  end_line: z.number().int().min(1),
  existing_code: z.string().trim().nullish(),
  improved_code: z.string().trim().nullish(),
  confidence: z.number().int().min(0).max(10).nullish(),
}).loose()

const reviewSchema = z.object({
  key_issues_to_review: z.array(findingSchema),
  security_concerns: z.string().trim().nullish(),
  risk_level: trimmedEnum(['low', 'medium', 'high']).nullish(),
  relevant_tests: trimmedEnum(['Yes', 'No']).nullish(),
}).loose()

const outputSchema = z.object({
  review: reviewSchema,
  usage: z.object({
    prompt_tokens: z.number().int().min(0).optional(),
    completion_tokens: z.number().int().min(0).optional(),
    total_tokens: z.number().int().min(0).optional(),
  }).nullish(),
  coverage: z.object({
    total_chunks: z.number().int().min(0),
    failed_chunks: z.number().int().min(0),
    files_not_reviewed: z.array(z.string()),
    files_partially_reviewed: z.array(z.string()),
  }),
}).loose()

/** The default process boundary: `execFile` with a hard timeout, a bounded buffer and SIGKILL on expiry. */
const runProcess: PrAgentRunner = (command, args, options) => new Promise(resolve => {
  execFile(command, args, { cwd: options.cwd, env: options.env, timeout: options.timeoutMs, maxBuffer: options.maxBuffer,
    killSignal: 'SIGKILL', encoding: 'utf8' }, (error, stdout, stderr) => {
    const failure = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: NodeJS.Signals | null }) | null
    resolve({
      code: failure === null ? 0 : typeof failure.code === 'number' ? failure.code : null,
      signal: failure?.signal ?? null,
      stdout: String(stdout ?? ''),
      stderr: String(stderr ?? ''),
      // execFile marks a timeout and a maxBuffer overflow as killed; both are incomplete runs, never a review.
      timedOut: failure?.killed === true,
    })
  })
})

/** A one-line, bounded diagnostic that never repeats the child's whole output. */
function detail(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_DETAIL)
}
/** A closed refusal for every operational or contract failure of this adapter. */
function refuse(message: string): ReviewOutcome<ReviewResult> {
  return { ok: false, refusal: { reason: 'evidence_unavailable', message: `PR-Agent review refused: ${detail(message)}` } }
}
/** The PR-Agent run's own JSON is the fingerprint: equal output is one review, whatever its rendering. */
function fingerprint(raw: string): string {
  return `sha256:${createHash('sha256').update(raw).digest('hex')}`
}
/** Copy the reviewed-head files except PR-Agent repository config, which is author-controlled data and not a trust input. */
async function copyHead(root: string, destination: string): Promise<void> {
  await cp(root, destination, {
    recursive: true,
    force: true,
    filter: source => {
      const name = basename(source)
      if (name.startsWith('.pr_agent') || name === '.git') return false
      try {
        return !lstatSync(source).isSymbolicLink()
      } catch {
        return false
      }
    },
  })
}

/** What a raw PR-Agent document needs to map into the review contract without running the CLI. */
export interface PrAgentMappingOptions {
  /** The reviewed change the findings must stay inside. */
  changed: ReadonlySet<string>
  /** The model recorded for attribution; PR-Agent reads the real one from its own config. */
  model?: string
  /** The engine version named in the result and used in the shape error. */
  engineVersion: string
}

/**
 * Map a PR-Agent v0.51.0 plain-diff JSON document into a contract result, without running PR-Agent.
 *
 * The live adapter uses this after the process exits. The G-spike verifier uses the same function on the preserved raw
 * producer claim, so changing the normalized result without changing the raw JSON fails the binding check. Duration and
 * the run clock are the adapter's concern; the mapper records the raw-output fingerprint but no duration.
 */
export function mapPrAgentOutput(raw: string, options: PrAgentMappingOptions): ReviewOutcome<ReviewResult> {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return refuse(`PR-Agent wrote malformed JSON: ${String(error)}`)
  }
  const output = outputSchema.safeParse(parsed)
  if (!output.success) return refuse(`PR-Agent output does not match the supported v${options.engineVersion} shape: ${output.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`)
  const value = output.data
  // A partial run is not a clean review: refuse rather than expose findings with an unproven coverage claim.
  const gaps = value.coverage.failed_chunks > 0 || value.coverage.files_not_reviewed.length > 0 || value.coverage.files_partially_reviewed.length > 0
  if (gaps) {
    const parts = [
      ...value.coverage.failed_chunks > 0 ? [`${value.coverage.failed_chunks} failed chunk(s)`] : [],
      ...value.coverage.files_not_reviewed.length ? [`${value.coverage.files_not_reviewed.length} file(s) not reviewed`] : [],
      ...value.coverage.files_partially_reviewed.length ? [`${value.coverage.files_partially_reviewed.length} file(s) partially reviewed`] : [],
    ]
    return refuse(`PR-Agent reported incomplete coverage (${parts.join(', ')})`)
  }
  if (value.review.key_issues_to_review.length > MAX_FINDINGS)
    return refuse(`PR-Agent reported ${value.review.key_issues_to_review.length} findings, more than the ${MAX_FINDINGS} a review record can hold`)
  const findings: ReviewResult['findings'] = []
  for (const finding of value.review.key_issues_to_review) {
    const file = finding.relevant_file
    if (!isRepositoryPath(file)) return refuse(`PR-Agent reported a non-repository path: ${file}`)
    if (!options.changed.has(file)) return refuse(`PR-Agent reported a finding outside the reviewed change: ${file}`)
    if (finding.end_line < finding.start_line) return refuse(`PR-Agent reported an inverted line range for ${file}`)
    const anchor = finding.existing_code || null
    const evidence = anchor ?? finding.issue_content
    const problem = `${finding.issue_header}: ${finding.issue_content}`
    const fix = finding.improved_code || 'PR-Agent did not include a concrete fix'
    findings.push({
      file,
      line: finding.start_line,
      // PR-Agent classifies key issues as bugs, security or significant performance concerns; it does not
      // report a severity per finding. `major` is the conservative contract mapping, not a derived claim.
      severity: 'major',
      category: 'general',
      evidence,
      problem,
      fix,
      confidence: finding.confidence === null || finding.confidence === undefined ? 0 : finding.confidence * 10,
      anchor,
      verdict: null,
      impactScore: null,
      evidenceKind: 'reasoning',
      reproCommand: null,
      evidenceRef: null,
    })
  }
  const checked = ['diff',
    ...(value.review.security_concerns != null ? ['security'] : []),
    ...(value.review.risk_level != null ? ['risk'] : []),
    ...(value.review.relevant_tests != null ? ['tests'] : [])]
  const usage = value.usage
  const result: ReviewResult = {
    findings,
    summary: `PR-Agent ${options.engineVersion}: ${findings.length} finding(s); risk=${value.review.risk_level ?? 'unreported'}; security=${value.review.security_concerns ?? 'unreported'}`.slice(0, 20_000),
    status: findings.length ? 'findings' : 'ok',
    parseFailed: false,
    skepticStatus: 'off',
    checkedAspects: checked.slice(0, 100),
    notChecked: [],
    model: { finder: options.model ?? null, skeptic: null },
    reviewFingerprint: fingerprint(raw),
    engine: `pr-agent@${options.engineVersion}`,
  }
  if (usage && usage.prompt_tokens !== undefined && usage.completion_tokens !== undefined) {
    result.usage = { promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens,
      totalTokens: usage.total_tokens ?? usage.prompt_tokens + usage.completion_tokens }
  }
  const valid = ReviewResultContract.validate(result)
  return valid.ok ? { ok: true, review: valid.value } : refuse(`PR-Agent result violates the review contract: ${valid.errors.map(error => `${error.path}: ${error.message}`).join('; ')}`)
}

/**
 * Builds an optional {@link ReviewEngine} that runs PR-Agent v0.51.0 in plain-diff mode.
 *
 * The returned engine is not wired by this module: a deployment opts in by constructing it and assigning it to
 * `Runtime.reviewEngine` together with a matching `reviewEngineConfig`. It never posts, pushes or merges, and it does
 * not alter the `ReviewResult` contract or review persistence.
 */
export function createPrAgentReviewEngine(options: PrAgentEngineOptions = {}): ReviewEngine {
  const command = options.command ?? 'pr-agent'
  const commandArgs = options.commandArgs ?? []
  // No ambient environment: a caller that omits `env` gets a child with no credentials, not the operator's environment.
  const env = options.env ?? {}
  const engineVersion = options.engineVersion ?? PR_AGENT_ENGINE_VERSION
  const timeoutMs = options.timeoutMs ?? 600_000
  const tempRoot = options.tempRoot ?? tmpdir()
  const runner = options.runner ?? runProcess
  const now = options.now ?? (() => Date.now())

  return {
    async run(job: ReviewJob, head: ReviewedHead): Promise<ReviewOutcome<ReviewResult>> {
      const diff = job.diff?.trim() ? job.diff : undefined
      if (!diff) return refuse('the job carries no diff, so a file review would be invented')
      const changed = new Set([...changedPaths(diff), ...head.paths])
      if (!changed.size) return refuse('the diff names no reviewed path')
      const started = now()
      let workdir: string | undefined
      try {
        // The parent is the deployment's scratch root, made on demand so a first review never fails on a missing directory.
        await mkdir(tempRoot, { recursive: true, mode: 0o700 })
        workdir = await mkdtemp(join(tempRoot, 'dsh-pr-agent-'))
        const workspace = join(workdir, 'workspace')
        const home = join(workdir, 'home')
        const diffPath = join(workdir, 'changes.diff')
        const outputPath = join(workdir, 'review.json')
        await mkdir(workspace, { recursive: true })
        await mkdir(home, { recursive: true })
        try {
          await copyHead(head.root, workspace)
        } catch (error) {
          return refuse(`the reviewed head could not be copied into the disposable workspace: ${String(error)}`)
        }
        await writeFile(diffPath, diff, 'utf8')
        // Keep PR-Agent's own config and caches out of the operator's home and out of the reviewed files. Plain-diff
        // mode has no reason to receive a Git host credential, so common token variables never reach the child.
        const childEnv: NodeJS.ProcessEnv = { ...env, HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
          XDG_CACHE_HOME: join(home, '.cache'), CONFIG__PUBLISH_OUTPUT: 'false', CONFIG__VERBOSITY_LEVEL: '0' }
        for (const name of ['GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_PAT', 'GITHUB_OAUTH_TOKEN', 'GIT_ASKPASS', 'SSH_AUTH_SOCK']) delete childEnv[name]
        let processResult: PrAgentProcessResult
        try {
          processResult = await runner(command, [...commandArgs, '--diff-file', diffPath, '--json-output', outputPath, 'review'], {
            cwd: workspace, env: childEnv, timeoutMs: Math.min(timeoutMs, job.budget.timeoutMs), maxBuffer: 8 * 1024 * 1024,
          })
        } catch (error) {
          return refuse(`PR-Agent could not be started: ${String(error)}`)
        }
        if (processResult.timedOut) return refuse(`PR-Agent timed out after ${Math.min(timeoutMs, job.budget.timeoutMs)}ms`)
        // A process that could not be started resolves with no exit code; it is a refusal like any other failed start, and
        // the sentence names the command and Node's reason rather than leaving an unexplained null.
        if (processResult.code === null) return refuse(`PR-Agent could not be started: ${command}${processResult.stderr ? `: ${processResult.stderr}` : ''}`)
        if (processResult.code !== 0) return refuse(`PR-Agent exited with code ${String(processResult.code)}${processResult.stderr ? `: ${processResult.stderr}` : ''}`)
        let raw: string
        try {
          raw = await readFile(outputPath, 'utf8')
        } catch (error) {
          return refuse(`PR-Agent wrote no readable JSON result: ${String(error)}`)
        }
        const mapped = mapPrAgentOutput(raw, { changed, model: options.model, engineVersion })
        if (!mapped.ok) return mapped
        const result: ReviewResult = { ...mapped.review, durationMs: Math.max(0, Math.round(now() - started)) }
        const valid = ReviewResultContract.validate(result)
        return valid.ok ? { ok: true, review: valid.value, raw } : refuse(`PR-Agent result violates the review contract: ${valid.errors.map(error => `${error.path}: ${error.message}`).join('; ')}`)
      } catch (error) {
        // A filesystem or unexpected adapter failure is still a closed refusal; the caller never gets a thrown error.
        return refuse(`PR-Agent review failed before a result could be read: ${String(error)}`)
      } finally {
        if (workdir) await rm(workdir, { recursive: true, force: true }).catch(() => undefined)
      }
    },
  }
}
