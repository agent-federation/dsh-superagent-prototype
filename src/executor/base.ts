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
 *
 * A deployment that serves several repositories names one clone per repository rather than one clone (#317): a
 * `baseCloneTemplate` writes `{repo}` for the repository's name, and `baseCloneRoots` bounds the directories it may expand
 * into. {@link baseCloneFor} decides which clone, if any, a Ticket's repository is compared against, and it decides it
 * from that Ticket's repository alone: a Ticket in one repository is never compared against another repository's clone.
 */
import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative as relative_, resolve } from 'node:path'
import { runAsWorker } from '../infra/environment.ts'
import { REPOSITORY_PLACEHOLDER } from '../policy.ts'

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

/**
 * The same grammar the GitHub Source applies to a repository, `owner/name` (#317): one owner and one name, so that the name
 * a template is expanded with is a repository name and never a path fragment such as `..` or `a/../../b`.
 */
const REPOSITORY = /^[A-Za-z0-9_.-]+\/([A-Za-z0-9_.-]+)$/

/**
 * The repository `owner/name` a Ticket belongs to, read from its execution environment's `DSH_SUPERAGENT_GITHUB_REPOSITORY`,
 * or `undefined` for a Ticket that did not start on a GitHub thread, or whose value is not `owner/name`. Nothing else is
 * consulted: the repository a Ticket is guarded against is the one its own prepare command reads.
 */
export function repositoryOf(environment: Record<string, string | undefined>): string | undefined {
  const value = environment.DSH_SUPERAGENT_GITHUB_REPOSITORY?.trim()
  return value !== undefined && REPOSITORY.test(value) ? value : undefined
}

/** The directory names that may never name a base clone, whatever grammar a deployment's repository names follow. */
const NOT_A_DIRECTORY = new Set(['', '.', '..', 'git', '.git'])

/**
 * The name a repository contributes to a template: the part after its owner. A name that is not a usable directory name
 * (`.git`, or anything that is not one path segment) yields `undefined` rather than a path fragment.
 */
export function repositoryDirectoryName(repository: string): string | undefined {
  const name = REPOSITORY.exec(repository)?.[1]
  if (name === undefined || NOT_A_DIRECTORY.has(name.toLowerCase())) return undefined
  return name
}

/** The `executor` settings a base clone is resolved from: the single clone (#311) and the per-repository template (#317). */
export interface BaseCloneSettings {
  /** The one clone every Ticket is compared against, when a deployment serves a single repository. */
  baseClone: string
  /** The template `{repo}` expands in, for a deployment that serves several repositories. */
  baseCloneTemplate: string
  /** The directories a template may expand into; empty allows every absolute expansion. */
  baseCloneRoots: readonly string[]
}

/**
 * Why a Ticket's repository is not guarded, in the words the startup notice and a refusal use: `unset` when the deployment
 * names no base clone at all, `unlisted` when the Ticket is not in a repository the settings name (it names none, or a
 * single clone belongs to another), and `invalid` when the settings meant to name one for it but cannot.
 */
export type BaseCloneMiss = { reason: 'unset' | 'unlisted'; detail: string } | { reason: 'invalid'; detail: string }

/**
 * The base clone a Ticket's repository is compared against, or why it is not guarded (#317).
 *
 * The single `baseClone` wins because a deployment that names one clone prepares every Ticket from it, as #311 assumed.
 * Otherwise the template decides, and only for a repository the Ticket itself names: an expansion that is not `owner/name`
 * with a usable name, or that leaves every configured root, names no clone and is reported as invalid instead of being
 * compared against some other repository's clone.
 */
export type BaseCloneChoice = { kind: 'base'; base: BaseClone; repository: string; source: 'baseClone' | 'template' } | { kind: 'miss'; miss: BaseCloneMiss }

/**
 * True when `path` is `root` or lies below it, by path components rather than by string prefix, so `/home/me/srcish` is not
 * below `/home/me/src`. Comparing the relative path keeps the filesystem root (`/`, whose `${root}${sep}` would be `//`)
 * and other roots of unusual spelling working: no separator is glued onto the root.
 */
const within = (root: string, path: string): boolean => {
  const relative = relative_(resolve(root), resolve(path))
  return relative === '' || (!relative.startsWith('..') && !isAbsolute(relative))
}

/**
 * Resolves the base clone of `repository` from the settings, and says why when it resolves none. Pure: it reads no
 * filesystem, so a clone that does not exist yet still resolves to the path the template names.
 *
 * @param settings - the executor settings, whose `baseBranch` names the branch the resolved clone is compared against.
 */
export function baseCloneFor(repository: string | undefined, settings: BaseCloneSettings & { baseBranch: string }): BaseCloneChoice {
  if (settings.baseClone) {
    if (repository === undefined) {
      return { kind: 'miss', miss: { reason: 'unlisted', detail: `this Ticket names no repository, so it cannot be the repository ${settings.baseClone} belongs to` } }
    }
    // A single clone belongs to a repository exactly when it is that repository's directory (`.../<name>`), which is the
    // layout a deployment that clones each repository into one directory per name already has.
    const name = repositoryDirectoryName(repository)
    return name !== undefined && resolve(settings.baseClone) === resolve(join(dirname(settings.baseClone), name))
      ? { kind: 'base', base: baseCloneOf(settings.baseClone, settings.baseBranch), repository, source: 'baseClone' }
      : { kind: 'miss', miss: { reason: 'unlisted', detail: `executor.baseClone is not the clone of ${repository}` } }
  }
  if (!settings.baseCloneTemplate) return { kind: 'miss', miss: { reason: 'unset', detail: 'neither executor.baseClone nor executor.baseCloneTemplate is set' } }
  if (repository === undefined) return { kind: 'miss', miss: { reason: 'unlisted', detail: 'this Ticket names no repository, and the template names one clone per repository' } }
  const name = repositoryDirectoryName(repository)
  if (name === undefined) return { kind: 'miss', miss: { reason: 'invalid', detail: `${repository} is not a repository name a template can expand: its name is not one directory name` } }
  // The template itself must be absolute: resolving a relative one against the process's working directory would name a
  // clone nobody configured, and that directory is not part of the deployment.
  const expanded = settings.baseCloneTemplate.split(REPOSITORY_PLACEHOLDER).join(name)
  if (!isAbsolute(expanded) || !isAbsolute(settings.baseCloneTemplate)) {
    return { kind: 'miss', miss: { reason: 'invalid', detail: `executor.baseCloneTemplate does not expand to an absolute path for ${repository}` } }
  }
  const directory = resolve(expanded)
  // The roots are absolute (the schema requires it), and they decide by path components: `/home/me/srcish` is not `/home/me/src`.
  if (settings.baseCloneRoots.length > 0 && !settings.baseCloneRoots.some(root => within(root, directory))) {
    return { kind: 'miss', miss: { reason: 'invalid', detail: `executor.baseCloneTemplate expands to ${directory} for ${repository}, which is outside executor.baseCloneRoots (${settings.baseCloneRoots.join(', ')})` } }
  }
  return { kind: 'base', base: { directory, branch: baseCloneOf(directory, settings.baseBranch).branch }, repository, source: 'template' }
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
export function unusableBaseMessage(directory: string, branch: string, reason: string, setting = 'executor.baseClone'): string {
  return `The base clone configured by ${setting} cannot be used: ${reason}. No workspace is prepared from it until the setting `
    + `names a Git repository whose branch executor.baseBranch (${branch}) is tracked (${BASE_CLONE_UNUSABLE}). Set ${setting} to the `
    + 'host path of the clone the prepare command adds worktrees to, or clear it to prepare without the stale-base guard.'
}

/**
 * The description of a repository the base clone settings cannot name a clone for, such as a template that expands outside
 * its roots: a configuration error, refused with `base_clone_unusable` rather than compared against some other clone.
 */
export function unresolvableBaseMessage(detail: string, branch: string): string {
  return `The stale-base guard cannot name a base clone for this Ticket: ${detail}. No workspace is prepared from a clone it cannot `
    + `identify (${BASE_CLONE_UNUSABLE}). Fix executor.baseCloneTemplate or executor.baseCloneRoots, or clear them to prepare without `
    + `the stale-base guard; executor.baseBranch is ${branch}.`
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
export const STALE_BASE_GUARD_INACTIVE = 'dsh-superagent: the stale-base guard is inactive because neither executor.baseClone nor '
  + 'executor.baseCloneTemplate is set. A workspace may be prepared from a base clone that is behind its remote, whose Worker then reads '
  + 'a tree older than the change its Ticket was dispatched for. Set executor.baseClone to the host path of the clone executor.prepare '
  + 'adds worktrees to (or executor.baseCloneTemplate, such as /home/me/src/{repo}, when it clones each repository by name), and '
  + 'executor.baseBranch to the branch it tracks, to refuse such a base with workspace_base_stale.'

/**
 * The one line a deployment with the guard on records at startup (#316, extended by #317 and #326): which repositories it covers
 * and which it does not, so that a repository whose Ticket is prepared unguarded is named rather than silent.
 *
 * The two settings cover differently, and the notice says which. A single `executor.baseClone` covers one repository, so the
 * watched repositories are what is covered and any other one is not. A template covers every repository a Ticket can name,
 * one clone each (#326), so an empty list means the Source names no repository, not that no repository is covered: the notice
 * then describes what the template covers instead of enumerating repositories there are none of.
 * @param args.watched the repositories the deployment's GitHub Source reads, `owner/name`, read from its settings: the one
 * repository of repository mode, or the allow-list of organization mode. An empty allow-list names no repository, not none.
 * @param args.branch the base branch the clones are compared against.
 */
export function staleBaseGuardNotice(args: { settings: BaseCloneSettings; watched: readonly string[]; branch: string }): string {
  const { settings, watched, branch } = args
  const roots = settings.baseCloneRoots.length ? ` below executor.baseCloneRoots (${settings.baseCloneRoots.join(', ')})` : ''
  // The order is baseCloneFor's: a set baseClone takes precedence, and the template is ignored then, so the notice names the
  // setting in effect rather than the one that merely is set. It claims no more than that: the clone below is the one that
  // belongs to a single repository, while a template names one per repository.
  const leading = settings.baseClone
    ? `the stale-base guard names the base clone executor.baseClone (${settings.baseClone}), the clone that belongs to one repository`
    : `the stale-base guard names a base clone per repository through executor.baseCloneTemplate (${settings.baseCloneTemplate})${roots}`
  const compares = `compares each Ticket's clone with refs/remotes/origin/${branch}`
  const trailing = ` A base clone that is behind its remote is refused with ${WORKSPACE_BASE_STALE}.`
  // A template names a clone for any repository a Ticket can name, so an empty list is not an empty coverage: say what the
  // template does. (A single baseClone with an empty list really does cover nothing, and keeps the fallback below.)
  if (settings.baseCloneTemplate && !settings.baseClone && watched.length === 0) {
    // The expansion can fail too: a name that is not one directory name, or a path outside the roots, is not a clone to check.
    const outside = roots ? `, or expands outside executor.baseCloneRoots (${settings.baseCloneRoots.join(', ')})` : ''
    return `dsh-superagent: ${leading}, and ${compares}. Covered: every repository a Ticket names, through the clone the template `
      + 'names for its name, and only while that clone is a Git repository: a Ticket in such a repository is compared with its '
      + `clone, and refused with ${BASE_CLONE_UNUSABLE} (prepared from nothing) when the path is not one. A Ticket the template `
      + `cannot name a clone for (its name is not one directory name${outside}) is prepared exactly as the prepare command says.`
      + trailing
  }
  const covered = watched.map(repository => {
    const choice = baseCloneFor(repository, { ...settings, baseBranch: branch })
    return choice.kind === 'base' ? `${repository} (${choice.base.directory})` : `${repository} (not guarded: ${choice.miss.detail})`
  })
  // In organization mode the allow-list is a list, not the organization's repository set: say so rather than imply coverage.
  const rest = settings.baseCloneTemplate && !settings.baseClone
    ? ' Every other repository is not covered: its Tickets are prepared exactly as the prepare command says.'
    : ' A Ticket in a repository this guard does not name is prepared exactly as the prepare command says.'
  return `dsh-superagent: ${leading}, and ${compares}. Covered: `
    + `${covered.join('; ') || 'no repository (the deployment has not named one yet)'}.${rest}` + trailing
}
