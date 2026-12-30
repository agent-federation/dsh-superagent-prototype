/**
 * The caller-facing one-shot review runner behind `scripts/review/run.ts`.
 *
 * It owns the mechanics of one invocation: validate the envelope, resolve the pinned checkout facts, run the supplied
 * engine on the changed files only, build `review.run/1`, and verify it into `review.receipt/1`. It writes nothing; a
 * CLI, a workflow or an in-process orchestrator decides where the returned objects go.
 *
 * The engine is injected so the host path can pass the composed PR-Agent adapter and a test can pass a fake. This is
 * not a Worker session and not an isolation boundary: a refusal, timeout or partial run is the engine's concern.
 *
 * The repository is either an existing clone (`checkout`) or a full, non-shallow `git bundle` (`repoBundle`) that the
 * runner clones into a private temporary directory it owns and removes afterwards, on success and on failure alike. A
 * bundle it cannot trust — not a bundle, shallow, partial (blobless or treeless) or missing one of the two pinned
 * commits — is refused before the engine runs.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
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
  /**
   * Absolute path of an existing clone holding both pinned commits. Exactly one of `checkout` and `repoBundle` is given;
   * naming both is refused rather than resolved by precedence.
   */
  checkout?: string
  /**
   * Absolute path of a full, non-shallow `git bundle` holding both pinned commits. The runner clones it into a private
   * temporary directory and removes that directory and its worktree when the run ends, whichever way it ends.
   */
  repoBundle?: string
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
  /**
   * Provider values the caller supplied. They go to the receipt verifier as `suppliedSecrets`, so a secret that reached
   * the artifact fails `bundle/no-secrets` instead of passing unexamined.
   */
  suppliedSecrets?: readonly string[]
  /**
   * Parent of the private directories a repository bundle is cloned into and a head is checked out in; defaults to the
   * system temporary directory. The runtime hands it the deployment's scratch root (#371).
   */
  tempRoot?: string
}
/** The facts resolved before the engine runs; the CLI's dry run prints these. */
export interface ReviewRunFacts {
  invocation: ReviewInvocation
  job: ReturnType<typeof invocationJob>
  paths: string[]
  remote?: string
  baseAncestor: true
  /** Set when the repository came from a bundle: its path and digest, and the temporary directory made for it. */
  bundle?: { path: string; digest: string; clone: string }
}
/** The two objects the caller writes or returns. */
export interface ReviewRunResult {
  artifact: ReviewArtifact
  receipt: ReviewReceipt
}

const sha256 = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`
const fileDigest = (path: string): string => `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`

/** A repository bundle the runner will not clone from, and the sentence the caller reads. */
export class ReviewBundleError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ReviewBundleError'
  }
}

function remoteRepository(git: (cwd: string, argv: string[]) => string, checkout: string): string | undefined {
  let url: string
  try { url = git(checkout, ['remote', 'get-url', 'origin']) } catch { return undefined }
  const https = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url)
  const ssh = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url)
  const match = https ?? ssh
  return match ? `${match[1]}/${match[2]}` : undefined
}

/** A Git binary and the calls the bundle and checkout paths make, always in a directory this run owns or was given. */
interface GitRunner { binary: string; run: (cwd: string, argv: string[], allowFailure?: boolean) => string }

function gitFor(options: Pick<ReviewRunOptions, 'git'>): GitRunner {
  const binary = options.git ?? '/usr/bin/git'
  if (!isAbsolute(binary)) throw new Error('the Git executable must be an absolute path')
  return { binary, run: (cwd, argv, allowFailure = false) => {
    try {
      return execFileSync(binary, ['-C', cwd, ...argv], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    } catch (error) {
      if (allowFailure) return ''
      // Git's own stderr explains the failure; its stdout is repository content and is never echoed.
      const stderr = typeof error === 'object' && error !== null && 'stderr' in error ? String((error as { stderr?: unknown }).stderr ?? '').trim().slice(0, 500) : ''
      throw new Error(`git ${argv.join(' ')} failed${stderr ? `: ${stderr}` : ''}`)
    }
  } }
}

/** The one repository input the caller named; none or both is a usage error, never a default. */
function requestRepository(options: Pick<ReviewRunOptions, 'checkout' | 'repoBundle'>): { checkout: string } | { bundle: string } {
  if (options.checkout !== undefined && options.repoBundle !== undefined)
    throw new Error('a checkout and a repository bundle are alternatives; pass one, not both')
  if (options.repoBundle !== undefined) {
    if (!isAbsolute(options.repoBundle)) throw new Error('the repository bundle must be an absolute path')
    return { bundle: options.repoBundle }
  }
  if (options.checkout === undefined) throw new Error('a checkout or a repository bundle is required')
  if (!isAbsolute(options.checkout)) throw new Error('the checkout must be an absolute path')
  return { checkout: options.checkout }
}

/**
 * Checks that `bundle` is a file Git can read as a bundle with at least one ref, before any directory is made.
 *
 * A bundle that is an ordinary file, a directory or an unreadable path is refused here. Whether it is shallow is not
 * visible in its header: Git records a shallow cut in the objects, not in the preamble, so a bundle made from a shallow
 * clone names no prerequisite. That answer comes from the clone below.
 */
function verifyBundleShape(bundle: string): void {
  try {
    if (!statSync(bundle).isFile()) throw new Error('not a regular file')
  } catch (error) {
    throw new ReviewBundleError(`the repository bundle ${bundle} cannot be read as a file: ${error instanceof Error ? error.message : String(error)}`)
  }
  const header = readFileSync(bundle, 'latin1').slice(0, 64 * 1024)
  if (!header.startsWith('# v2 git bundle') && !header.startsWith('# v3 git bundle'))
    throw new ReviewBundleError(`the repository bundle ${bundle} is not a git bundle: it has no bundle header; create it with \`git bundle create\` from a clone holding both pinned commits`)
  // A v3 bundle records the partial-clone filter it was cut with before its first object, so this needs no clone at all.
  if (/^@filter=/m.test(header.split(/\n\n/, 1)[0]!))
    throw new ReviewBundleError(`the repository bundle ${bundle} is partial: it was created with a partial-clone filter, so it leaves blob or tree objects out, and the review reads whole file contents and diffs; bundle without a filter`)
}

/**
 * Checks the clone made from `bundle`: it is a sha1 repository, neither blobless nor treeless, it names the delegated
 * head, and it holds both pinned commits.
 *
 * `git bundle verify` cannot check a bundle whose true history is not beside it, so the clone is the evidence. A bundle
 * cut from a range that starts at the pinned head names another commit as its head; one that lacks the base has no
 * object to resolve, because the clone was fetched with `clone.local=false` and holds the bundle's objects only.
 */
function verifyBundleClone(git: GitRunner, bundle: string, clone: string, invocation: ReviewInvocation): void {
  const format = git.run(clone, ['rev-parse', '--show-object-format'], true)
  if (format !== '' && format !== 'sha1')
    throw new ReviewBundleError(`the repository bundle ${bundle} could not be read as a sha1 repository (${format}); the review pins 40-character commit ids`)
  const partial = git.run(clone, ['config', '--get', 'remote.origin.promisor'], true) === 'true'
    || git.run(clone, ['config', '--get', 'remote.origin.partialclonefilter'], true).length > 0
  if (partial)
    throw new ReviewBundleError(`the repository bundle ${bundle} is partial: its clone is configured with a promisor remote (blobless or treeless), and the review reads whole file contents and diffs`)
  // `cat-file -e` succeeds on an absent object and only prints, so the object type is what decides: a commit has type
  // `commit`, and an object the bundle left out has none. The fetch ran with `clone.local=false`, so the clone holds the
  // bundle's objects and nothing else.
  const bundleHead = git.run(clone, ['rev-parse', 'refs/bundle/head'], true)
  if (bundleHead !== invocation.target.headSha)
    throw new ReviewBundleError(`the repository bundle ${bundle} names ${bundleHead} as its head, not the pinned head ${invocation.target.headSha}; bundle the delegated head`)
  for (const sha of [invocation.target.baseSha, invocation.target.headSha]) {
    if (git.run(clone, ['cat-file', '-t', sha], true) !== 'commit')
      throw new ReviewBundleError(`the repository bundle ${bundle} does not contain the pinned commit ${sha}; bundle from a clone that holds both pinned commits`)
  }
}

/** One repository a run reads from, and the private directory made for a bundle. */
interface OpenedRepository {
  repository: string
  /** The temporary directory holding a bundle's clone; absent for the caller's own checkout. */
  root?: string
  bundle?: ReviewRunFacts['bundle']
}

/**
 * The repository the caller named: a bare clone of the bundle this run made and owns, or the checkout as given.
 *
 * Shape first, without touching the disk beyond reading the file's header. Then a new `0700` temporary directory holds a
 * bare clone of the bundle. The clone is bare on purpose: the reviewed head becomes a worktree of it, and a bare
 * repository can hold that worktree anywhere, so the worktree outlives the clone's directory without ever pointing at a
 * missing repository, as a `gitdir` file naming a removed directory would.
 *
 * The clone is SHA-1 explicitly. A newer Git would otherwise decide the format from the caller's
 * `init.defaultObjectFormat`, and an artifact computed over a SHA-256 clone would describe a repository no bundle of
 * this contract can be.
 *
 * All the Git that writes into the clone lives here, and it reads the one file the caller named: `fetch` brings the
 * bundle's single `HEAD` into a namespace of this run, so any other ref inside a bundle stays outside the clone. A
 * bundle that cannot be read as a repository is a refusal here, never a crash, and a failed read leaves no directory
 * behind.
 *
 * The caller disposes of it with {@link disposeRepository}, after the last Git that needs it.
 */
function openRepository(git: GitRunner, source: { checkout: string } | { bundle: string }, tempRoot: string,
  invocation: ReviewInvocation): OpenedRepository {
  if ('checkout' in source) return { repository: source.checkout }
  const bundle = source.bundle
  if (!existsSync(bundle)) throw new ReviewBundleError(`the repository bundle ${bundle} does not exist`)
  verifyBundleShape(bundle)
  const digest = fileDigest(bundle)
  const root = mkdtempSync(join(tempRoot, 'dsh-review-bundle-'))
  chmodSync(root, 0o700)
  const clone = join(root, 'repo')
  try {
    git.run(root, ['init', '--bare', '--quiet', '--object-format=sha1', clone])
    // `clone.local=false` keeps the clone a real copy: Git's default for a local path hardlinks every object of the
    // bundle's source repository into the clone, so objects the bundle never carried would look present here. A blobless
    // or treeless bundle fails this fetch with "missing blob object"; a shallow one with "Failed to traverse parents of
    // commit". The catch below decides which of the two the operator is told.
    git.run(clone, ['-c', 'clone.local=false', 'fetch', '--quiet', '--', bundle, 'HEAD:refs/bundle/head'])
    verifyBundleClone(git, bundle, clone, invocation)
  } catch (error) {
    rmSync(root, { recursive: true, force: true })
    if (error instanceof ReviewBundleError) throw error
    const failure = String(error)
    // Git's own words tell the two apart: a shallow bundle cannot be traversed past its shallow commit, and a blobless or
    // treeless one names the object it did not send. Both are refused before the engine, each with its own sentence.
    if (/missing (?:blob |tree )?object/i.test(failure) || lineStarting(failure, 'error: ')?.includes('filter'))
      throw new ReviewBundleError(`the repository bundle ${bundle} is partial: it leaves blob or tree objects out (a blobless or treeless bundle), and the review reads whole file contents and diffs; bundle without a filter`)
    if (/shallow|Failed to traverse parents/i.test(failure))
      throw new ReviewBundleError(`the repository bundle ${bundle} is shallow: its history is cut at a shallow commit, and the review needs the full history of both pinned commits (bundle from a full clone, without a depth limit)`)
    throw new ReviewBundleError(`the repository bundle ${bundle} could not be read as a repository: ${(error instanceof Error ? error.message : String(error)).slice(0, 500)}`)
  }
  return { repository: clone, root, bundle: { path: bundle, digest, clone: root } }
}


/** The first line of `text` that starts with `prefix`, or undefined. */
function lineStarting(text: string, prefix: string): string | undefined {
  return text.split('\n').map(line => line.trim()).find(line => line.startsWith(prefix))
}

/** Removes the private bundle clone, when the run made one. The caller's own checkout is never touched. */
function disposeRepository(opened: OpenedRepository): void {
  if (opened.root !== undefined) rmSync(opened.root, { recursive: true, force: true })
}

/** The checkout facts of one invocation, resolved in the repository `checkout`. */
function resolveFrom(git: GitRunner, checkout: string, invocation: ReviewInvocation, override: string | undefined):
  Omit<ReviewRunFacts, 'invocation' | 'bundle'> {
  for (const sha of [invocation.target.baseSha, invocation.target.headSha]) git.run(checkout, ['cat-file', '-e', `${sha}^{commit}`])
  if (override !== undefined && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(override))
    throw new Error('the asserted remote must be owner/name')
  const remote = override ?? remoteRepository(git.run, checkout)
  if (override !== undefined && override.toLowerCase() !== invocation.target.repository.toLowerCase())
    throw new Error(`the asserted remote is ${override}, not the delegated ${invocation.target.repository}`)
  if (remote !== undefined && remote.toLowerCase() !== invocation.target.repository.toLowerCase())
    throw new Error(`the checkout remote is ${remote}, not the delegated ${invocation.target.repository}`)
  try { git.run(checkout, ['merge-base', '--is-ancestor', invocation.target.baseSha, invocation.target.headSha]) }
  catch { throw new Error('the delegated base is not an ancestor of the delegated head') }
  const diff = execFileSync(git.binary, ['-C', checkout, 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
    '--src-prefix=a/', '--dst-prefix=b/', invocation.target.baseSha, invocation.target.headSha],
  { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trimEnd()
  if (diff.length === 0) throw new Error('the checkout has no diff for the delegated commit pair')
  return { job: invocationJob(invocation, { diff }), paths: strictDiffPaths(diff), ...remote === undefined ? {} : { remote }, baseAncestor: true }
}

/** Parse the envelope and refuse the modes this slice cannot run; both entry points start here. */
function acceptInvocation(options: Omit<ReviewRunOptions, 'engine'>): ReviewInvocation {
  const invocation = parseReviewInvocation(options.invocation)
  if (invocation.verification.mode === 'attested')
    throw new Error('attested verification has no implementation in this slice')
  if (invocation.verification.mode === 'chain' && (options.delegation === undefined || options.trustedIssuerKey === undefined))
    throw new Error('chain verification requires a delegation and a pinned issuer key')
  return invocation
}

/** Resolve the envelope, checkout facts and changed paths without running an engine. */
export async function resolveReviewInvocation(options: Omit<ReviewRunOptions, 'engine'>): Promise<ReviewRunFacts> {
  const invocation = acceptInvocation(options)
  const git = gitFor(options)
  const repository = requestRepository(options)
  const opened = openRepository(git, repository, preparedTempRoot(options), invocation)
  try {
    const facts = resolveFrom(git, opened.repository, invocation, options.remote)
    return { invocation, ...facts, ...opened.bundle === undefined ? {} : { bundle: opened.bundle } }
  } finally {
    disposeRepository(opened)
  }
}

/** The parent of this run's private directories: the caller's, or the system temporary directory it named nothing. */
const tempRootOf = (options: { tempRoot?: string }): string => options.tempRoot ?? tmpdir()
/** The same, once the directory exists: a scratch root the deployment names may not have been created yet. */
const preparedTempRoot = (options: { tempRoot?: string }): string => {
  const root = tempRootOf(options)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}

/** The receipt arguments the caller supplied; `suppliedSecrets` is what lets `bundle/no-secrets` fail. */
function verification(options: Pick<ReviewRunOptions, 'now' | 'trustedIssuerKey' | 'suppliedSecrets'>): Parameters<typeof verifyArtifact>[1] {
  return { ...options.now === undefined ? {} : { now: options.now },
    ...options.trustedIssuerKey === undefined ? {} : { trustedIssuerKey: options.trustedIssuerKey },
    ...options.suppliedSecrets === undefined || options.suppliedSecrets.length === 0 ? {} : { suppliedSecrets: options.suppliedSecrets } }
}

/**
 * Run one invocation and return its artifact and receipt. It writes no file: the caller's out path is the CLI's.
 *
 * The reviewed head is checked out as a worktree of the repository the facts were resolved from, and the engine reads a
 * snapshot of the changed files. Both the worktree and, for a bundle, the private clone are removed in a `finally`, so
 * a success, an engine refusal and a thrown error all leave the temporary directory empty.
 */
export async function runReviewInvocation(options: ReviewRunOptions): Promise<ReviewRunResult> {
  const invocation = acceptInvocation(options)
  const git = gitFor(options)
  const repository = requestRepository(options)
  const tempRoot = preparedTempRoot(options)
  const opened = openRepository(git, repository, tempRoot, invocation)
  const worktreeRoot = mkdtempSync(join(tempRoot, 'dsh-review-'))
  const worktree = join(worktreeRoot, 'head')
  try {
    const { job, paths, remote } = resolveFrom(git, opened.repository, invocation, options.remote)
    const head = await checkoutHead(worktree, invocation.target.headSha, { path: opened.repository, headSha: invocation.target.headSha })
    const snapshot = join(worktreeRoot, 'files')
    const copied = await head.copy(paths, snapshot)
    const missing = paths.filter(path => !copied.includes(path))
    const outcome = await options.engine.run(job, { root: snapshot, paths: copied })
    const checkoutFacts: ReviewArtifact['checkout'] = {
      ...remote === undefined ? {} : { remote, remoteSource: options.remote === undefined ? 'origin' : 'override' },
      baseAncestor: true,
    }
    const engineFacts = (engineName?: string): ReviewArtifact['engine'] => ({ name: job.engine.name,
      ...job.engine.version === undefined ? {} : { version: job.engine.version },
      ...engineName === undefined ? {} : { engineName },
      ...job.engine.finderModel === undefined ? {} : { finderModel: job.engine.finderModel },
      configDigest: invocation.review.configDigest })
    if (!outcome.ok || outcome.raw === undefined) {
      const refusal = outcome.ok
        ? { reason: 'evidence_unavailable' as const, message: 'the engine did not preserve its raw output; chain cannot bind it' }
        : outcome.refusal ?? { reason: 'evidence_unavailable' as const, message: 'unknown engine refusal' }
      const raw = outcome.ok ? outcome.raw : undefined
      const artifact: ReviewArtifact = {
        schemaVersion: 1, kind: 'review.run/1', invocation, job,
        producer: raw === undefined ? {} : { raw, digest: sha256(raw) }, refusal, engine: engineFacts(),
        checkout: checkoutFacts, limitations: [refusal.message],
        ...options.delegation === undefined ? {} : { delegation: options.delegation },
      }
      return { artifact, receipt: verifyArtifact(artifact, verification(options)) }
    }
    const result = outcome.review
    const usage = result.usage === undefined ? undefined : { ...result.usage, ...result.durationMs === undefined ? {} : { durationMs: result.durationMs } }
    const artifact: ReviewArtifact = {
      schemaVersion: 1, kind: 'review.run/1', invocation, job,
      producer: { raw: outcome.raw, digest: sha256(outcome.raw) }, result, findingsDigest: reviewDigest(result),
      ...usage === undefined ? {} : { usage }, engine: engineFacts(result.engine), checkout: checkoutFacts,
      limitations: missing.length === 0 ? [] : [`paths absent from the reviewed head (deletions or non-regular files): ${missing.join(', ')}`],
      ...options.delegation === undefined ? {} : { delegation: options.delegation },
    }
    return { artifact, receipt: verifyArtifact(artifact, verification(options)) }
  } finally {
    await releaseHead(worktree, opened.repository).catch(() => undefined)
    rmSync(worktreeRoot, { recursive: true, force: true })
    disposeRepository(opened)
  }
}
