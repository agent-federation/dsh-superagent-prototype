/**
 * The caller-facing one-shot review runner behind `scripts/review/run.ts`.
 *
 * It owns the mechanics of one invocation: validate the envelope, resolve the pinned checkout facts, run the supplied
 * engine on the changed files only, build `review.run/1`, and verify it into `review.receipt/1`. It writes nothing; a
 * CLI, a workflow or an in-process orchestrator decides where the returned objects go.
 *
 * The engine is injected so the host path can pass the composed PR-Agent adapter and a test can pass a fake. This is
 * not a Worker session and not an isolation boundary: a refusal, timeout or partial run is the engine's concern.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { ReviewEngine } from '../app/review-engine.ts'
import { checkoutHead, releaseHead } from './head.ts'
import { invocationJob, parseReviewInvocation, verifyArtifact,
  type ReviewArtifact, type ReviewInvocation, type ReviewReceipt } from './invocation.ts'
import { strictDiffPaths } from './diff.ts'
import { reviewDigest } from './records.ts'
import type { SignedDelegation } from './delegation.ts'

/** One caller-supplied review job. The caller owns credential composition and chooses the engine. */
export interface ReviewRunOptions {
  invocation: ReviewInvocation | unknown
  /** Absolute path of an existing clone holding both pinned commits. */
  checkout: string
  /** The composed engine; it must agree with the invocation's engine or the receipt fails. */
  engine: ReviewEngine
  delegation?: SignedDelegation
  /** The pinned issuer public key, required for `chain`. */
  trustedIssuerKey?: string
  /** Absolute path of the Git executable; defaults to `/usr/bin/git`. */
  git?: string
  /** Asserted `owner/name` for an SSH alias or mirror; otherwise read from `remote.origin.url`. */
  remote?: string
  /** Clock used by the receipt. */
  now?: Date
}
/** The facts resolved before the engine runs; the CLI's dry run prints these. */
export interface ReviewRunFacts {
  invocation: ReviewInvocation
  job: ReturnType<typeof invocationJob>
  paths: string[]
  remote?: string
  baseAncestor: true
}
/** The two objects the caller writes or returns. */
export interface ReviewRunResult {
  artifact: ReviewArtifact
  receipt: ReviewReceipt
}

const sha256 = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`

/**
 * The CLI-side git runner. It is a separate closed helper, not a bypass of a missing check: `head.ts`'s guarded
 * `git()` enforces the host path, while this CLI needs `cat-file` and `remote get-url` before it can create a worktree.
 * The commands issued here are the read-only set documented at the call sites: `cat-file -e`, `remote get-url`,
 * `merge-base --is-ancestor` and `diff`; none writes a ref, object or worktree.
 */
function remoteRepository(git: (cwd: string, argv: string[]) => string, checkout: string): string | undefined {
  let url: string
  try { url = git(checkout, ['remote', 'get-url', 'origin']) } catch { return undefined }
  const https = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url)
  const ssh = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url)
  const match = https ?? ssh
  return match ? `${match[1]}/${match[2]}` : undefined
}

function gitFor(options: Omit<ReviewRunOptions, 'engine' | 'invocation'> & { invocation: ReviewInvocation }): {
  binary: string; run: (cwd: string, argv: string[]) => string } {
  const binary = options.git ?? '/usr/bin/git'
  if (!isAbsolute(binary)) throw new Error('the Git executable must be an absolute path')
  return { binary, run: (cwd, argv) => execFileSync(binary, ['-C', cwd, ...argv], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim() }
}

/** Resolve the envelope, checkout facts and changed paths without running an engine. */
export async function resolveReviewInvocation(options: Omit<ReviewRunOptions, 'engine'>): Promise<ReviewRunFacts> {
  const invocation = parseReviewInvocation(options.invocation)
  if (invocation.verification.mode === 'attested')
    throw new Error('attested verification has no implementation in this slice')
  if (!isAbsolute(options.checkout)) throw new Error('the checkout must be an absolute path')
  if (invocation.verification.mode === 'chain' && (options.delegation === undefined || options.trustedIssuerKey === undefined))
    throw new Error('chain verification requires a delegation and a pinned issuer key')
  const git = gitFor({ ...options, invocation })
  for (const sha of [invocation.target.baseSha, invocation.target.headSha]) git.run(options.checkout, ['cat-file', '-e', `${sha}^{commit}`])
  const override = options.remote
  if (override !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(override))
    throw new Error('the asserted remote must be owner/name')
  const remote = override ?? remoteRepository(git.run, options.checkout)
  if (override !== undefined && override.toLowerCase() !== invocation.target.repository.toLowerCase())
    throw new Error(`the asserted remote is ${override}, not the delegated ${invocation.target.repository}`)
  if (remote !== undefined && remote.toLowerCase() !== invocation.target.repository.toLowerCase())
    throw new Error(`the checkout remote is ${remote}, not the delegated ${invocation.target.repository}`)
  try { git.run(options.checkout, ['merge-base', '--is-ancestor', invocation.target.baseSha, invocation.target.headSha]) }
  catch { throw new Error('the delegated base is not an ancestor of the delegated head') }
  const diff = execFileSync(git.binary, ['-C', options.checkout, 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
    '--src-prefix=a/', '--dst-prefix=b/', invocation.target.baseSha, invocation.target.headSha],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trimEnd()
  if (diff.length === 0) throw new Error('the checkout has no diff for the delegated commit pair')
  return { invocation, job: invocationJob(invocation, { diff }), paths: strictDiffPaths(diff), ...remote === undefined ? {} : { remote }, baseAncestor: true }
}

/** Run one invocation and return its artifact and receipt. It never writes a file. */
export async function runReviewInvocation(options: ReviewRunOptions): Promise<ReviewRunResult> {
  const facts = await resolveReviewInvocation(options)
  const { invocation, job, paths, remote } = facts
  const worktreeRoot = mkdtempSync(join(tmpdir(), 'dsh-review-'))
  try {
    const head = await checkoutHead(join(worktreeRoot, 'head'), invocation.target.headSha, { path: options.checkout, headSha: invocation.target.headSha })
    const snapshot = join(worktreeRoot, 'files')
    const copied = await head.copy(paths, snapshot)
    const missing = paths.filter(path => !copied.includes(path))
    const outcome = await options.engine.run(job, { root: snapshot, paths: copied })
    if (!outcome.ok || outcome.raw === undefined) {
      const refusal = outcome.ok
        ? { reason: 'evidence_unavailable' as const, message: 'the engine did not preserve its raw output; chain cannot bind it' }
        : outcome.refusal ?? { reason: 'evidence_unavailable' as const, message: 'unknown engine refusal' }
      const raw = outcome.ok ? outcome.raw : undefined
      const artifact: ReviewArtifact = {
        schemaVersion: 1, kind: 'review.run/1', invocation, job,
        producer: raw === undefined ? {} : { raw, digest: sha256(raw) }, refusal,
        engine: { name: job.engine.name, ...job.engine.version === undefined ? {} : { version: job.engine.version },
          ...job.engine.finderModel === undefined ? {} : { finderModel: job.engine.finderModel }, configDigest: invocation.review.configDigest },
        checkout: { ...remote === undefined ? {} : { remote, remoteSource: options.remote === undefined ? 'origin' : 'override' }, baseAncestor: true },
        limitations: [refusal.message], ...options.delegation === undefined ? {} : { delegation: options.delegation },
      }
      const receipt = verifyArtifact(artifact, { ...options.now === undefined ? {} : { now: options.now },
        ...options.trustedIssuerKey === undefined ? {} : { trustedIssuerKey: options.trustedIssuerKey } })
      return { artifact, receipt }
    }
    const result = outcome.review
    const usage = result.usage === undefined ? undefined : { ...result.usage, ...result.durationMs === undefined ? {} : { durationMs: result.durationMs } }
    const artifact: ReviewArtifact = {
      schemaVersion: 1, kind: 'review.run/1', invocation, job,
      producer: { raw: outcome.raw, digest: sha256(outcome.raw) }, result, findingsDigest: reviewDigest(result),
      ...usage === undefined ? {} : { usage },
      engine: { name: job.engine.name, ...job.engine.version === undefined ? {} : { version: job.engine.version },
        ...result.engine === undefined ? {} : { engineName: result.engine },
        ...job.engine.finderModel === undefined ? {} : { finderModel: job.engine.finderModel }, configDigest: invocation.review.configDigest },
      checkout: { ...remote === undefined ? {} : { remote, remoteSource: options.remote === undefined ? 'origin' : 'override' }, baseAncestor: true },
      limitations: missing.length === 0 ? [] : [`paths absent from the reviewed head (deletions or non-regular files): ${missing.join(', ')}`],
      ...options.delegation === undefined ? {} : { delegation: options.delegation },
    }
    const receipt = verifyArtifact(artifact, { ...options.now === undefined ? {} : { now: options.now },
      ...options.trustedIssuerKey === undefined ? {} : { trustedIssuerKey: options.trustedIssuerKey } })
    return { artifact, receipt }
  } finally {
    await releaseHead(join(worktreeRoot, 'head'), options.checkout).catch(() => undefined)
    rmSync(worktreeRoot, { recursive: true, force: true })
  }
}
