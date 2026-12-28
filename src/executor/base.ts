/**
 * The staleness guard of a Ticket workspace's base clone (#311).
 *
 * The prepare command decides what a workspace contains, and the documented command only clones when the directory is
 * missing. A deployment that never refreshed its base clone therefore handed Workers a tree that silently predated the
 * change they were dispatched for. The Executor now refuses such an assignment instead of preparing from it: the guard
 * runs before the prepare command, compares the base clone's `HEAD` with `refs/remotes/origin/<baseBranch>`, and fails
 * the Ticket with the reason `workspace_base_stale`.
 *
 * "Behind" is an ancestor check, never equality: a base clone whose `HEAD` is an ancestor of the remote ref is behind and
 * is refused, while a base ahead of the remote, or one on a commit that is neither ancestor nor descendant, is accepted,
 * because an operator who commits in the clone does so deliberately and a divergent branch is not the failure this guard
 * names. The guard never fetches: a fetch inside prepare would make the workspace's provenance implicit, and the remote
 * ref it compares with is whatever the operator's own refresh left there.
 *
 * The guard reads the command and applies to an existing base clone. A prepare command that clones (no base clone yet, or
 * a Ticket repository of its own rather than a worktree of a shared one) has nothing stale to compare and prepares
 * normally.
 */
import { existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { runAsWorker } from '../infra/environment.ts'

/** The named reason a workspace whose base is behind its remote is not prepared; see docs/003-execution.md. */
export const WORKSPACE_BASE_STALE = 'workspace_base_stale'
/** The named reason a configured base clone cannot be read at all: a configuration error, not a stale base. */
export const BASE_CLONE_UNUSABLE = 'base_clone_unusable'

/** The commit the base clone is compared against when no base branch is configured: the remote's default branch. */
const DEFAULT_BASE_BRANCH = 'HEAD'

/** A base clone, and the branch whose `refs/remotes/origin/<branch>` must not be ahead of the clone's `HEAD`. */
export interface BaseClone {
  /** Host path of the base clone, whose `.git` the prepare command's worktrees belong to. */
  directory: string
  /** The base branch, or `HEAD` for the remote's default branch. */
  branch: string
}

/**
 * The verdict of the guard on the configured base clone.
 *
 * `unusable` means the setting names a path that does not exist or is not a Git repository: the deployment is misconfigured,
 * which is not the same as a base that exists and is behind. `skipped` is only about the comparison itself: the clone has
 * no commit yet, or no `refs/remotes/origin/<branch>` to be behind, which is nothing to refuse.
 */
export type BaseCheck =
  | { state: 'current' }
  | { state: 'stale'; branch: string; head: string; remote: string; behind?: number }
  | { state: 'unusable'; directory: string; reason: string }
  | { state: 'skipped'; reason: string }

/** The variables the prepare command receives, by name, so the guard reads the same values the command does. */
export type PrepareVariables = Readonly<Record<string, string>>
/** Runs one command as the worker sees it: the subprocess service the prepare command itself runs through. */
type Runner = Parameters<typeof runAsWorker>[0]

/**
 * The base clone `executor.baseClone` names, taken literally: the configured path is the clone, whether or not it exists
 * yet, and a path that is not a directory that exists is reported as unusable under the path the operator configured
 * rather than under a guess. A branch that is not a usable name falls back to the remote's default branch rather than
 * failing every Ticket.
 */
export function baseCloneOf(path: string, branch: string): BaseClone {
  const trimmed = branch.trim()
  return { directory: resolve(path), branch: trimmed && !trimmed.startsWith('-') ? trimmed : DEFAULT_BASE_BRANCH }
}

/** Runs one Git command in a base clone with the worker's environment; its trimmed output, or `undefined` when it fails. */
async function git(subprocess: Runner, directory: string, args: string[], signal: AbortSignal,
  env: Record<string, string | undefined>): Promise<string | undefined> {
  return runAsWorker(subprocess, ['git', '--no-pager', ...args], directory, signal, env)
    .then(output => output.trim()).catch(() => undefined)
}

/** What a merge-base probe reports: whether `head` is an ancestor of `remote`, or nothing it could tell. */
export type AncestorProbe = (head: string, remote: string) => boolean | undefined

/**
 * Whether `head` is behind `remote`: true exactly when `remote` exists, differs from `head`, and `head` is an ancestor of
 * it. A base at the remote tip is not behind; a base ahead of the remote, or on a commit neither contains, is not behind
 * either, because an operator who commits in the clone does so deliberately and a divergent branch is not this defect.
 * The ancestry comes entirely from `isAncestor`, so this decision is a pure function of what the caller measured.
 *
 * @param remote - the remote's commit, or `undefined` when the clone has no such remote-tracking ref.
 */
export function baseIsBehind(head: string, remote: string | undefined, isAncestor: AncestorProbe): 'behind' | 'current' | 'unknown' {
  if (remote === undefined) return 'unknown'
  if (head === remote) return 'current'
  const ancestor = isAncestor(head, remote)
  if (ancestor === undefined) return 'unknown'
  return ancestor ? 'behind' : 'current'
}

/** True when two host paths name the same directory, allowing for a symbolic link such as macOS's `/tmp`. */
function samePath(a: string, b: string): boolean {
  if (resolve(a) === resolve(b)) return true
  try {
    return realpathSync.native(a) === realpathSync.native(b)
  } catch {
    return false
  }
}

/** The two commits a base clone is compared by, read through Git as the worker sees it. */
type BaseCommits =
  | { read: true; head: string; remote: string | undefined }
  /** Nothing to compare, and why: no repository (a configuration error), no commit, or a history Git could not read. */
  | { read: false; unusable?: string; reason: string }

async function baseCommits(subprocess: Runner, base: BaseClone, signal: AbortSignal, env: Record<string, string | undefined>): Promise<BaseCommits> {
  // Both messages name the configured path itself: a normalised spelling is not what the operator can fix.
  if (!existsSync(base.directory)) return { read: false, unusable: `there is no directory at ${base.directory}`, reason: '' }
  // The checkout or repository root Git resolves from the path must be the path itself: a directory inside some other
  // repository, or one Git reads through an ambient GIT_DIR, is a configuration error, not a base that is behind.
  const top = await git(subprocess, base.directory, ['rev-parse', '--show-toplevel'], signal, env)
    ?? await git(subprocess, base.directory, ['rev-parse', '--absolute-git-dir'], signal, env)
  if (top === undefined || !samePath(top, base.directory)) return { read: false, unusable: `${base.directory} is not a Git repository`, reason: '' }
  const head = await git(subprocess, base.directory, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], signal, env)
  if (head === undefined) return { read: false, reason: `${base.directory} has no commit yet` }
  // A clone with no such remote-tracking ref is compared with what it has: nothing is ahead, so nothing is behind.
  const remote = await git(subprocess, base.directory, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base.branch}^{commit}`], signal, env)
  return { read: true, head, remote }
}

/**
 * Checks whether `base` is behind `refs/remotes/origin/<branch>`: `stale` when its commit is an ancestor of the remote
 * ref, `unusable` when the configured clone is not a Git repository, `current` when it is at, ahead of or off it, and
 * `skipped` when there is nothing to compare. Only a provably stale base or an unusable configuration refuses an
 * assignment.
 */
export async function checkBaseClone(subprocess: Runner, base: BaseClone, signal: AbortSignal,
  env: Record<string, string | undefined> = {}): Promise<BaseCheck> {
  const commits = await baseCommits(subprocess, base, signal, env)
  if (!commits.read) return commits.unusable !== undefined
    ? { state: 'unusable', directory: base.directory, reason: commits.unusable }
    : { state: 'skipped', reason: commits.reason }
  // The probe is a separate `git` child, which exits 0 for an ancestor and 1 for anything else; any other exit proves nothing.
  let ancestor: boolean | undefined
  if (commits.remote !== undefined && commits.remote !== commits.head) {
    ancestor = await runAsWorker(subprocess, ['git', '--no-pager', 'merge-base', '--is-ancestor', commits.head, commits.remote],
      base.directory, signal, env).then(() => true, (error: unknown) => (error as { exitCode?: number }).exitCode === 1 ? false : undefined)
  }
  const verdict = baseIsBehind(commits.head, commits.remote, () => ancestor)
  if (verdict === 'behind') {
    // How far behind, for the operator: the commits the remote has and the clone does not.
    const count = await git(subprocess, base.directory, ['rev-list', '--count', `${commits.head}..${commits.remote}`], signal, env)
    const behind = count === undefined ? undefined : Number(count)
    return { state: 'stale', branch: base.branch, head: commits.head, remote: commits.remote!, ...behind !== undefined && Number.isFinite(behind) ? { behind } : {} }
  }
  return verdict === 'current' ? { state: 'current' } : { state: 'skipped', reason: `the history of ${base.directory} could not be compared` }
}

/** A refusal of the stale-base guard, failing the Ticket before its workspace is prepared: stale, or misconfigured. */
export class StaleBaseError extends Error {
  constructor(readonly reason: typeof WORKSPACE_BASE_STALE | typeof BASE_CLONE_UNUSABLE, message: string) {
    super(message)
    this.name = 'StaleBaseError'
  }
}

/** "n commit(s)" for a count, the wording an operator reads. */
const commits = (count: number): string => `${count} commit${count === 1 ? '' : 's'}`

/**
 * The description of a configured base clone the guard cannot read, naming the setting to fix.
 * @param reason - what Git or the filesystem said about the path.
 */
export function unusableBaseMessage(directory: string, branch: string, reason: string): string {
  return `The base clone configured as executor.baseClone cannot be used: ${reason}. No workspace is prepared from it until the setting `
    + `names a Git repository whose branch executor.baseBranch (${branch}) is tracked (${BASE_CLONE_UNUSABLE}). Set executor.baseClone to the `
    + 'host path of the clone the prepare command adds worktrees to, or clear it to prepare without the stale-base guard.'
}

/**
 * The description of a stale base, naming the two commits, the reason `workspace_base_stale`, and the refresh that makes
 * the Ticket preparable again.
 * @param note - what else that state means for this Ticket, such as a workspace it already prepared.
 */
export function staleBaseMessage(stale: Extract<BaseCheck, { state: 'stale' }>, directory: string, note = ''): string {
  const distance = stale.behind === undefined ? 'behind' : `${commits(stale.behind)} behind`
  return `The base clone ${directory} (executor.baseClone, branch ${stale.branch}) is ${distance} its remote: its HEAD ${stale.head} is an `
    + `ancestor of refs/remotes/origin/${stale.branch} ${stale.remote}. No workspace is prepared from a base that predates the change its `
    + `Ticket was dispatched for (${WORKSPACE_BASE_STALE}). Refresh the clone, for example with "git -C ${directory} fetch --prune origin `
    + `${stale.branch}" followed by "git -C ${directory} merge --ff-only origin/${stale.branch}", and retry the Ticket.${note ? ` ${note}` : ''}`
}

/**
 * The one line a deployment that leaves the stale-base guard off records at startup: the guard is opt-in by
 * `executor.baseClone`, and a deployment that prepares through `executor.prepare` alone should know the hole exists.
 */
export const STALE_BASE_GUARD_INACTIVE = 'dsh-superagent: the stale-base guard is inactive because executor.baseClone is not set. A '
  + 'workspace may be prepared from a base clone that is behind its remote, whose Worker then reads a tree older than the change its '
  + 'Ticket was dispatched for. Set executor.baseClone to the host path of the clone executor.prepare adds worktrees to, and '
  + 'executor.baseBranch to the branch it tracks, to refuse such a base with workspace_base_stale.'
