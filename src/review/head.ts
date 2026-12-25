/**
 * The reviewed head as files: a detached worktree of the repository at the job's head commit, read only for the paths
 * the pull request changed. Writing nothing into the reviewed tree, it hands the reviewer copies of exactly those
 * files; a path that is absolute, escapes the root, or resolves through a symlink outside it is never copied.
 */
import { execFile } from 'node:child_process'
import { copyFile, lstat, mkdir, readdir, realpath, rm, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { REVIEW_LIMITS, isRepositoryPath } from './contracts.ts'

const run = promisify(execFile)

/**
 * The git subcommands a review may run: a closed allowlist, and the only Git the host's review path (`git()` below)
 * executes. Each entry is read-only, judged by what it writes rather than by its name:
 *
 * - `rev-parse` resolves a revision to the object it names and prints it; it writes no ref and no object.
 * - `rev-list` counts a range's commits and only ever runs with `--count`, so it prints a number, never a revision a
 *   caller could use.
 * - `diff` between two pinned commits prints their difference; `--no-ext-diff` and `--no-textconv` stop it running a
 *   configured helper, so it reads repository content and writes none.
 * - `worktree` runs as `add --detach`, `remove --force` and `prune`. Add and remove touch only the worktree's
 *   administrative entries under `.git/worktrees`, never a ref or an object of the reviewed repository, and the
 *   checkout is detached, so no branch can move. Prune forgets a worktree whose directory is gone and changes no
 *   repository content.
 * - `merge-base` computes the merge base of two commits, or with `--is-ancestor` answers from the commit graph
 *   whether one commit is an ancestor of another. The host calls it only as `merge-base --is-ancestor <base> <head>`,
 *   so it walks the graph, writes no ref and prints nothing. It belongs in the closed set because that ancestry
 *   answer is what binds a review to a base its head actually descends from. Its other forms, which print an object
 *   name, and every ref-writing or fetching subcommand stay outside the set.
 *
 * The list is enforcement on the host path only: `git()` checks every call against it. The command-line runner
 * (`runner-cli.ts`) uses its own Git binary and never routes through `git()`, so there the list records the same
 * read-only intent instead of guarding it; that file states the boundary.
 */
export const REVIEW_GIT_COMMANDS = ['worktree', 'rev-parse', 'rev-list', 'diff', 'merge-base'] as const

/** A git failure with the operation that failed, never the repository's contents. */
export class ReviewGitError extends Error {
  readonly code?: number
  constructor(message: string, code?: number) {
    super(message)
    this.code = code
    this.name = 'ReviewGitError'
  }
}

/** Runs one read-only git command in `cwd`; a failure is reported by subcommand, not by echoing repository output. */
export async function git(cwd: string, args: string[]): Promise<string> {
  const [command, ...rest] = args
  if (!command || !(REVIEW_GIT_COMMANDS as readonly string[]).includes(command)) throw new ReviewGitError(`git ${command ?? ''} is not a review command`)
  try {
    return (await run('git', ['-C', cwd, ...args], { timeout: 120_000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })).stdout
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? Number((error as { code?: unknown }).code) : undefined
    // git's own stderr explains the failure; its stdout is repository content and is never kept.
    const detail = typeof error === 'object' && error !== null && 'stderr' in error ? String((error as { stderr?: unknown }).stderr ?? '').trim().slice(0, REVIEW_LIMITS.path) : ''
    throw new ReviewGitError(`git ${command} failed${detail ? `: ${detail}` : ' in the review checkout'}`, Number.isFinite(code) ? code : undefined)
  }
}

/** The paths a snapshot copies from a reviewed head: the requested repository-relative paths, de-duplicated, in order. */
export function reviewPaths(paths: readonly string[]): string[] {
  const seen = new Set<string>()
  const kept: string[] = []
  for (const path of paths) {
    if (!isRepositoryPath(path) || seen.has(path)) continue
    seen.add(path)
    kept.push(path)
  }
  return kept
}

/** Whether `target` stays inside `root` once both are resolved. */
function inside(root: string, target: string): boolean {
  const path = relative(root, target)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

/**
 * A reviewed head checked out at one commit under `root`. The checkout is detached: it is never a branch, so nothing
 * here can move a ref or push.
 */
export class ReviewCheckout {
  readonly root: string
  readonly headSha: string
  readonly repository: string
  constructor(root: string, headSha: string, repository: string) {
    this.root = root
    this.headSha = headSha
    this.repository = repository
  }
  /** Copies the given repository-relative paths of the reviewed head into `destination`, returning those copied. */
  async copy(paths: readonly string[], destination: string): Promise<string[]> {
    const copied: string[] = []
    for (const path of reviewPaths(paths)) {
      const source = join(this.root, path)
      const target = join(destination, path)
      try {
        const info = await lstat(source)
        if (!info.isFile()) continue
        // The resolved file must still lie under the checkout: a symlinked file inside it may not point outside.
        // Compare real paths on both sides, or a temporary root that is itself behind a symlink (macOS /var) is missed.
        const real = await realpath(source), root = await realpath(this.root)
        if (!inside(root, real)) continue
        await mkdir(dirname(target), { recursive: true })
        await copyFile(real, target)
        copied.push(path)
      } catch { /* A path the head does not hold as a regular file is not copied. */ }
    }
    return copied
  }
}

/** A repository checkout a reviewed head may be read from; the tree must hold the job's head commit. */
export interface CheckoutSource { path: string; headSha: string }

/**
 * Checks out `headSha` of the checkout at `source` into `worktree`, detached and read-only to the caller, and returns
 * the checkout. The caller removes it with {@link releaseHead}.
 */
export async function checkoutHead(worktree: string, headSha: string, source?: CheckoutSource): Promise<ReviewCheckout> {
  if (!source) throw new ReviewGitError('No repository checkout is configured for reviews')
  if (source.headSha !== headSha) throw new ReviewGitError(`The review checkout holds ${source.headSha}, not the reviewed head ${headSha}`)
  await rm(worktree, { recursive: true, force: true })
  await mkdir(dirname(worktree), { recursive: true })
  await git(source.path, ['worktree', 'add', '--detach', '--force', worktree, headSha])
  const resolved = (await git(worktree, ['rev-parse', 'HEAD'])).trim()
  if (resolved !== headSha) {
    await releaseHead(worktree, source.path)
    throw new ReviewGitError(`The reviewed worktree resolved to ${resolved}, not ${headSha}`)
  }
  return new ReviewCheckout(worktree, headSha, source.path)
}

/** Releases a reviewed worktree from its repository and removes it, whichever of the two still exists. */
export async function releaseHead(worktree: string, repository?: string): Promise<void> {
  if (repository) await git(repository, ['worktree', 'remove', '--force', worktree]).catch(() => undefined)
  await rm(worktree, { recursive: true, force: true }).catch(async () => {
    await stat(worktree).catch(() => undefined)
  })
}

/**
 * Removes what an interrupted run left under a review root: every entry there is a per-run directory, and no review
 * survives its own run. A review in progress owns its directory, so a prune runs only at startup, before any request.
 * Each review root also holds the reviewed worktree's git administrative entry, whose directory went with the prune.
 */
export async function pruneReviewWorktrees(root: string, repository?: string): Promise<number> {
  let names: string[]
  try {
    names = await readdir(root)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    await rm(join(root, name), { recursive: true, force: true })
    // The git worktree's administrative entry goes with its directory: prune drops the ones whose tree is gone.
    removed++
  }
  // The worktree's administrative entry under the checkout's git directory has no directory left to describe.
  if (repository) await git(repository, ['worktree', 'prune']).catch(() => undefined)
  return removed
}

/**
 * The diff between two pinned commits, read from Git objects rather than from the pull request.
 *
 * GitHub serves a pull request's diff for whatever its head is at that moment, so a head that moves away and back (an ABA
 * transition) could hand back a diff of neither captured commit while every pull request read agrees. Commits are
 * immutable, so this is the only diff that provably belongs to the pair a review is bound to. An abbreviated, zero-padded
 * tree diff states exactly what the commits change, and is bounded at the caller.
 */
export async function commitDiff(repositoryPath: string, baseSha: string, headSha: string): Promise<string> {
  return await git(repositoryPath, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', baseSha, headSha])
}
