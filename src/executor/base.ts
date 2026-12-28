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
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { runAsWorker } from '../infra/environment.ts'

/** The named reason a workspace whose base is behind its remote is not prepared; see docs/003-execution.md. */
export const WORKSPACE_BASE_STALE = 'workspace_base_stale'

/** The commit the base clone is compared against when no base branch is configured: the remote's default branch. */
const DEFAULT_BASE_BRANCH = 'HEAD'

/** A base clone, and the branch whose `refs/remotes/origin/<branch>` must not be ahead of the clone's `HEAD`. */
export interface BaseClone {
  /** Host path of the base clone, whose `.git` the prepare command's worktrees belong to. */
  directory: string
  /** The base branch, or `HEAD` for the remote's default branch. */
  branch: string
}

/** The verdict of the guard on one base clone. */
export type BaseCheck =
  | { state: 'current' }
  | { state: 'stale'; branch: string; head: string; remote: string }
  /** Nothing to compare: no base clone, no Git history, no such remote branch, or a directory that is not a repository. */
  | { state: 'skipped'; reason: string }

/** The variables the prepare command receives, by name, so the guard reads the same values the command does. */
export type PrepareVariables = Readonly<Record<string, string>>
/** Runs one command as the worker sees it: the subprocess service the prepare command itself runs through. */
type Runner = Parameters<typeof runAsWorker>[0]

/**
 * The base clone a base path names. A path that already *is* a repository's working tree, or that holds a bare
 * repository, stands for itself; otherwise the path of the documented clone command stands for the clone it would create.
 * A branch that names no usable ref is treated as the remote's default branch rather than failing every Ticket.
 */
export function baseCloneOf(path: string, branch: string): BaseClone {
  const trimmed = branch.trim()
  const directory = existsSync(`${path}/.git`) || existsSync(`${path}/HEAD`) ? path : resolve(path, path.slice(path.lastIndexOf('/') + 1))
  return { directory, branch: trimmed && !trimmed.startsWith('-') ? trimmed : DEFAULT_BASE_BRANCH }
}


/** The separator a path starts with; a regular expression, because a one-character `startsWith` is not a test here./**
 * The absolute path `value` names, or `undefined` when it is not one the guard reads: `$NAME`, `${NAME}` and a leading
 * `~` are expanded with the variables the Executor passes, `#pattern` and `%pattern` remove a prefix or suffix of a
 * literal pattern, and `:offset` (with `:length`) selects. A name the command sets itself, a default, a command
 * substitution and a `~user` yield nothing rather than a guess.
/** The text one `$NAME` expansion of `expandPath` stands for, or the marker when the guard cannot know it.
/** Raised for a `${NAME…}` operator that is not a selection of the value, which the guard does not read./**
 * `value` as `${NAME<operator>}` gives it: `#pattern` removes the shortest matching prefix, `##pattern` the longest,
 * `%pattern` the shortest matching suffix, `%%pattern` the longest, and `:offset` with `:length` selects a substring. A
 * pattern is literal text where `*` matches any run and `?` one character.
 * @throws UNREADABLE for a default, an error or an assignment; an unknown operator is not guessed.
/** True when a prefix (`#`) or the suffix (`%`) of `value` of `size` characters matches the literal pattern parts./** Splits a command into words, honouring `'` and `"` quoting, and drops a trailing comment; `undefined` when a quote is open./** The words of a command, without its operator tokens./** True when a word is a path this guard can expand, rather than a literal such as a branch name or a ref./**
 * The base clone the documented refresh of docs/003-execution.md leaves at the remote's own default-branch checkout of a
 * bare mirror (a bare repository has no working tree, so `--work-tree` lets it be checked out as if it had one)./**
 * The base clone a host prepare command uses: the repository path it names with `-C` or `--work-tree`, or else the parent
 * of the Ticket directory when one of the two stands in a repository's working tree.
 *
 * This is a reading of the command, not its execution. A command that names no repository path, or builds one in a way
 * this cannot follow, has no base clone to compare — the same as a command that creates the workspace from a plain clone.
 * A standalone Ticket repository is not a base clone, because the Ticket directory itself is never one.
 * @returns the base clone, or `undefined` when the command names none.
/**
 * The variables a prepare command sets for itself, as far as the guard can read them: plain `NAME=value` assignments of
 * a command that are an absolute path once the Executor's own variables are expanded. A command such as the documented one
 * derives its clone path this way, and refuses itself when the assignment names no repository; anything the guard cannot
 * read (a command substitution, an exported or patterned value) is left unknown rather than guessed.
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

/** The two commits a base clone is compared by, read through Git as the worker sees it. */
type BaseCommits =
  | { read: true; head: string; remote: string | undefined }
  /** Nothing to compare, and why: no repository, no commit, or a history Git could not read. */
  | { read: false; reason: string }

async function baseCommits(subprocess: Runner, base: BaseClone, signal: AbortSignal, env: Record<string, string | undefined>): Promise<BaseCommits> {
  if (!existsSync(base.directory)) return { read: false, reason: `there is no base clone at ${base.directory}` }
  const head = await git(subprocess, base.directory, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], signal, env)
  if (head === undefined) return { read: false, reason: `${base.directory} has no commit` }
  // A clone with no such remote-tracking ref is compared with what it has: nothing is ahead, so nothing is behind.
  const remote = await git(subprocess, base.directory, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base.branch}^{commit}`], signal, env)
  return { read: true, head, remote }
}

/**
 * Checks whether `base` is behind `refs/remotes/origin/<branch>`: `stale` when its commit is an ancestor of the remote
 * ref, `current` when it is at, ahead of or off it, and `skipped` when there is nothing to compare. A skipped check never
 * refuses an assignment: only a provably stale base does.
 */
export async function checkBaseClone(subprocess: Runner, base: BaseClone, signal: AbortSignal,
  env: Record<string, string | undefined> = {}): Promise<BaseCheck> {
  const commits = await baseCommits(subprocess, base, signal, env)
  if (!commits.read) return { state: 'skipped', reason: commits.reason }
  // The probe is a separate `git` child, which exits 0 for an ancestor and 1 for anything else; any other exit proves nothing.
  let ancestor: boolean | undefined
  if (commits.remote !== undefined && commits.remote !== commits.head) {
    ancestor = await runAsWorker(subprocess, ['git', '--no-pager', 'merge-base', '--is-ancestor', commits.head, commits.remote],
      base.directory, signal, env).then(() => true, (error: unknown) => (error as { exitCode?: number }).exitCode === 1 ? false : undefined)
  }
  const verdict = baseIsBehind(commits.head, commits.remote, () => ancestor)
  if (verdict === 'behind') return { state: 'stale', branch: base.branch, head: commits.head, remote: commits.remote! }
  return verdict === 'current' ? { state: 'current' } : { state: 'skipped', reason: `the history of ${base.directory} could not be compared` }
}

/** A `workspace_base_stale` refusal, failing the Ticket before its workspace is prepared from the stale base. */
export class StaleBaseError extends Error {
  constructor(readonly reason: typeof WORKSPACE_BASE_STALE, message: string) {
    super(message)
    this.name = 'StaleBaseError'
  }
}

/**
 * The description of a stale base, naming the two commits, the reason `workspace_base_stale`, and the refresh that makes
 * the Ticket preparable again.
 * @param note - what else that state means for this Ticket, such as a workspace it already prepared.
 */
export function staleBaseMessage(stale: Extract<BaseCheck, { state: 'stale' }>, directory: string, note = ''): string {
  return `The base clone ${directory} is behind its remote: its HEAD ${stale.head} is an ancestor of `
    + `refs/remotes/origin/${stale.branch} ${stale.remote}. No workspace is prepared from a base that predates the change its Ticket was `
    + `dispatched for (${WORKSPACE_BASE_STALE}). Refresh the clone, for example with "git -C ${directory} fetch --prune origin `
    + `${stale.branch}" followed by "git -C ${directory} merge --ff-only origin/${stale.branch}", and retry the Ticket.${note ? ` ${note}` : ''}`
}
