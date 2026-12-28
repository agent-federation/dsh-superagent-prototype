/**
 * The Git workspace lifecycle of a Worker assignment, split by execution mode (#304).
 *
 * Host mode keeps the deployment's `executor.prepare` command: it runs on the host as the worker user and
 * builds the workspace there, typically as a `git worktree` of the deployment's base clone, and
 * `verifyDirectory` checks it as the host sees it.
 *
 * Sandbox mode has its own preparation, because a host workspace cannot be used inside the container: a
 * worktree's `.git` is an absolute pointer into a base clone the container never sees. The container's
 * workspace must be self-contained — a checkout whose `.git` lives inside the Assignment directory the
 * container mounts — and its only way to the remote is the broker-managed Assignment mirror
 * (`/run/dsh-git/origin.git`). The host therefore creates that checkout *before* the container starts:
 * the Assignment mirror is refreshed through the broker first (the container-visible `/run/dsh-git/<id>/git`
 * directory, which otherwise stays empty), and the checkout is cloned from the refreshed mirror with the same
 * shallow, single-branch clone the documented host-mode prepare command uses, so the bundle the Worker CLI
 * pushes for a shallow checkout keeps working (#150). Provisioning fails closed instead of falling back to
 * host preparation.
 *
 * `git worktree`, bare repositories and separate Git directories are refused at provisioning: Git resolves
 * them through a common directory, which would take the Worker's Git outside the mounted Assignment
 * directory whatever `.git` says.
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

/** Longest `refs/heads/<branch>` name that still keeps its loose ref inside the checkout's own `.git`. */
export const MAX_WORKSPACE_REF_BYTES = 1024

/** How the Git workspace of an assignment is prepared and verified. */
export type WorkspaceMode = 'host' | 'sandbox'

/**
 * The mode the executor prepares a workspace in. Sandbox whenever the Worker sandbox is enabled, so a
 * sandbox-enabled deployment never falls back to host preparation because a service is missing.
 */
export const workspaceMode = (options: { sandboxEnabled: boolean }): WorkspaceMode => options.sandboxEnabled ? 'sandbox' : 'host'

/** A workspace that cannot be provisioned this way; it fails the ticket before the Worker starts. */
export class WorkspaceError extends Error {}

/** The branch a sandbox workspace is checked out on, and the refs the checkout and the mirror share. */
export interface WorkspaceBase {
  /** The base branch, `sandbox.baseBranch`, which the preparation checks out when the mirror has no Ticket branch. */
  branch: string
}

/** Where the Assignment mirror is: its host path, and its path inside the started container. */
export interface WorkspaceMirror {
  host: string
  container: string
}

/** Everything one sandbox workspace is prepared and verified from. */
export interface SandboxWorkspacePlan {
  /** Host path of the workspace, which is also its path inside the container (the Assignment directory). */
  directory: string
  base: WorkspaceBase
  mirror: WorkspaceMirror
  /**
   * The Ticket's branch (`agent/<name>`), where the mirror carries it: the checkout is created on it then. A fresh
   * Ticket has no such remote branch yet, so its checkout stays on the base branch, which the Worker pushes.
   */
  branch?: string
}

/** True when `target` is `root` or lies below it once both are resolved. */
function within(root: string, target: string): boolean {
  const path = relative(resolve(root), resolve(target))
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`))
}

/** The real path of `path`, or a resolved spelling when it does not exist. */
function canonical(path: string): string {
  try {
    return realpathSync.native(path) // NOSONAR(S8707): a host-owned path canonicalized for the containment check; no command is built from it.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return resolve(path)
  }
}

/** The stats of `path`, or `undefined` when nothing is there (any other error still surfaces). */
export function lstatOrUndefined(path: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path) // NOSONAR(S8707): the host-owned Ticket directory or a path under it; the result is only checked.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

const refusal = (directory: string, detail: string): WorkspaceError =>
  new WorkspaceError(`The workspace ${directory} cannot be used by the Worker sandbox: ${detail}. A sandbox workspace must be a `
    + 'self-contained checkout whose Git directory lives inside the Assignment directory the container mounts; a host worktree, a '
    + 'separate Git directory or a pointer to another repository is not usable in the container.')

/**
 * True when `<directory>/.git` is a directory or a `gitdir:` file whose Git directory resolves inside
 * `directory`: the only layout a container workspace can have.
 */
export function selfContainedGitDirectory(directory: string): boolean {
  const dotGit = join(directory, '.git')
  const entry = lstatOrUndefined(dotGit)
  if (entry === undefined) return false
  const root = canonical(directory)
  if (entry.isDirectory() && !entry.isSymbolicLink()) return within(root, canonical(dotGit))
  if (!entry.isFile() || entry.isSymbolicLink()) return false
  // A `.git` file holds one `gitdir:` line; the value is read without a backtracking pattern.
  const target = readFileSync(dotGit, 'utf8') // NOSONAR(S8707): the .git pointer of the host-owned Ticket directory; the
    .split('\n') // resolved target is checked by within() before it is trusted, and no command is built from it.
    .find(line => line.startsWith('gitdir:'))?.slice('gitdir:'.length).trim()
  if (target === undefined || target.length === 0) return false
  const gitdir = canonical(resolve(root, target))
  // The Assignment directory itself, or one of its ancestors, names a repository through .git/worktrees/<name>.
  return within(root, gitdir) && gitdir !== root
}

/**
 * True when the repository in `directory` is a plain checkout. A worktree, a bare layout and a separate Git
 * directory record their common directory, which the container does not mount.
 */
export function plainCheckout(directory: string): boolean {
  const dotGit = join(directory, '.git')
  const entry = lstatOrUndefined(dotGit)
  if (entry === undefined || !entry.isDirectory() || entry.isSymbolicLink()) return false
  for (const name of ['commondir', 'gitdir']) if (lstatOrUndefined(join(dotGit, name)) !== undefined) return false
  return true
}

/**
 * Refuses a workspace the sandbox could not use, before any Worker starts (#304): `<directory>/.git` must
 * resolve inside the Assignment directory, and the repository must be a plain checkout. A Ticket directory
 * that holds no repository is not a Git Ticket and is allowed as it is.
 */
export function verifySandboxWorkspace(directory: string): void {
  const entry = lstatOrUndefined(join(directory, '.git'))
  if (entry === undefined) return
  if (entry.isSymbolicLink()) throw refusal(directory, '.git is a symbolic link')
  if (!selfContainedGitDirectory(directory)) throw refusal(directory, 'its Git directory resolves outside that directory')
  if (!plainCheckout(directory)) throw refusal(directory, 'it is a git worktree, a bare repository or a separate Git directory')
}

/** Whether a branch name keeps its loose ref inside the checkout's own `.git` (a longer one would be packed). */
export const branchFitsWorkspace = (branch: string): boolean =>
  branch.length > 0 && !/[\u0000-\u001f\u007f\r\n]/.test(branch) && Buffer.byteLength(`refs/heads/${branch}`, 'utf8') <= MAX_WORKSPACE_REF_BYTES

/** Single-quotes one value for `sh`. */
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

/**
 * The host-side command that creates a sandbox workspace. It runs as the worker user, with the ticket's
 * execution environment, exactly where `executor.prepare` runs today — but it builds a checkout the container
 * can use, from the mirror the container fetches from.
 *
 * The mirror is refreshed first, outside this script, through the broker; so an existing checkout is the
 * recovered workspace of a restarted Assignment and is left alone.
 */
export function sandboxPrepareScript(plan: SandboxWorkspacePlan): string {
  const dir = shellQuote(plan.directory)
  // This script runs on the host, which knows the mirror only at its host path; the checkout's origin is the path the
  // container will read it at, because the Worker's Git only ever runs inside the container.
  const source = shellQuote(plan.mirror.host)
  const origin = shellQuote(plan.mirror.container)
  const base = plan.base.branch
  const ticket = plan.branch
  const remote = ticket !== undefined && ticket !== base ? ticket : undefined
  return [
    'set -eu',
    `dir=${dir}`,
    'if [ ! -d "$dir/.git" ]; then',
    '  # A directory that holds anything but a checkout is ambiguous: refuse rather than clone into it.',
    '  if [ -d "$dir" ]; then',
    '    for entry in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do',
    '      [ -e "$entry" ] || continue',
    '      printf \'dsh-superagent: %s is not empty and holds no checkout\\n\' "$dir" >&2',
    '      exit 4',
    '    done',
    '  fi',
    '  # The Assignment mirror is refreshed by the broker before this runs; without it there is nothing to clone.',
    `  [ -d ${source}/objects ] || { printf 'dsh-superagent: the Assignment mirror %s is missing\\n' ${source} >&2; exit 5; }`,
    '  rmdir -- "$dir" 2>/dev/null || true',
    // The mirror is a local path in the container and Git ignores --depth for local clones, so the clone is not
    // shallow: the Worker CLI sends a thin bundle against the mirror's tips, as it does for any full checkout.
    // --single-branch keeps it to the base branch's history.
    `  git clone --quiet --single-branch --branch ${shellQuote(base)} --origin origin -- ${source} "$dir"`,
    ...remote === undefined ? [] : [
      `  if git -C "$dir" rev-parse --verify --quiet ${shellQuote(`refs/remotes/origin/${remote}`)} >/dev/null; then`,
      `    git -C "$dir" checkout --quiet -B ${shellQuote(remote)} ${shellQuote(`refs/remotes/origin/${remote}`)}`,
      `    git -C "$dir" update-ref -d ${shellQuote(`refs/remotes/origin/${remote}`)}`,
      '  else',
      // A fresh Ticket: its branch is not on the remote yet, so the checkout creates it on the base branch and
      // the Worker pushes it; the Assignment mirror is granted that head, so the broker accepts the push.
      `    git -C "$dir" checkout --quiet -b ${shellQuote(remote)}`,
      '  fi',
    ],
    'fi',
    'cd "$dir"',
    'current=$(git symbolic-ref --quiet --short HEAD) || { printf \'dsh-superagent: %s is on no branch\\n\' "$dir" >&2; exit 6; }',
    // The Worker pushes the branch it is on, so the mirror is the remote of that branch.
    'git config --unset-all remote.origin.url >/dev/null 2>&1 || true',
    `git config remote.origin.url ${origin}`,
    'git config --unset-all remote.origin.fetch >/dev/null 2>&1 || true',
    `git config --add remote.origin.fetch ${shellQuote('+refs/heads/*:refs/heads/*')}`,
    'git config --unset-all remote.origin.pushurl >/dev/null 2>&1 || true',
    'git config "$(printf \'branch.%s.remote\' "$current")" origin',
    'git config "$(printf \'branch.%s.merge\' "$current")" "$(printf \'refs/heads/%s\' "$current")"',
    // The reflog records the host path of the mirror, which the container does not have.
    'rm -rf .git/logs',
    'exit 0',
  ].join('\n')
}

/**
 * Prepares the sandbox workspace before its container starts, or refuses it. A recovered checkout is
 * verified after the container starts (`sandboxWorkspaceProbeScript`).
 *
 * @param run the host-side command runner: `run(argv, cwd)` resolves with the command's stdout.
 */
export async function prepareSandboxWorkspace(input: {
  plan: SandboxWorkspacePlan
  run(argv: string[], cwd: string): Promise<string>
}): Promise<void> {
  const { plan } = input
  if (!branchFitsWorkspace(plan.base.branch))
    throw new WorkspaceError(`The sandbox workspace cannot use ${plan.base.branch} as its base branch: refs/heads/ plus the name is longer `
      + `than ${MAX_WORKSPACE_REF_BYTES} bytes, so Git would write the branch outside the mounted .git directory`)
  if (lstatOrUndefined(join(plan.directory, '.git')) === undefined) {
    try {
      await input.run(['sh', '-c', sandboxPrepareScript(plan)], resolve(plan.directory, '..'))
    } catch (error) {
      // Nothing was prepared, so the failure is the workspace's, not a leftover of a previous attempt.
      throw new WorkspaceError(`The sandbox workspace could not be prepared inside the Assignment directory: ${String(error)}`)
    }
  }
  if (lstatOrUndefined(join(plan.directory, '.git')) === undefined)
    throw new WorkspaceError(`The sandbox workspace could not be prepared inside the Assignment directory: ${plan.directory} holds no checkout afterwards`)
  verifySandboxWorkspace(plan.directory)
}

/**
 * The single in-container script that verifies a started container's workspace as the Worker sees it: the
 * mounted directory is the repository root, on a branch the mirror serves, a plain checkout whose origin is the
 * Assignment mirror, and `git status` succeeds. Each refusal prints why and exits non-zero.
 *
 * `recovered` relaxes the branch requirement to the preparation's two outcomes (the base branch, or the Ticket's
 * own branch on the base branch's history) for a container restarted over an Assignment's existing checkout.
 */
export function sandboxWorkspaceProbeScript(plan: SandboxWorkspacePlan, options: { recovered?: boolean } = {}): string {
  const dir = shellQuote(plan.directory)
  const gitdir = shellQuote(join(plan.directory, '.git'))
  const mirror = shellQuote(plan.mirror.container)
  const branch = shellQuote(plan.base.branch)
  return [
    'set -u',
    `cd ${dir} 2>/dev/null || { printf 'the Assignment directory %s is not usable in the container\\n' ${dir} >&2; exit 10; }`,
    'git rev-parse --git-dir >/dev/null 2>&1 || { printf \'git cannot read the workspace repository in %s\\n\' "$PWD" >&2; exit 11; }',
    'current=$(git symbolic-ref --short -q HEAD) || { printf \'the workspace is on no branch\\n\' >&2; exit 12; }',
    ...options.recovered ? [
      // A recovered checkout is on either branch the preparation leaves: the base branch or the Ticket's own.
      `case "$current" in ${[plan.base.branch, ...plan.branch ? [plan.branch] : []].map(name => shellQuote(name)).join('|')}) ;; *)`
      + ` { printf 'the workspace is on %s, which the Assignment mirror does not serve\\n' "$current" >&2; exit 13; } ;; esac`,
    ] : [
      // The preparation checks out the Ticket's own branch when the mirror serves it, and otherwise that branch on
      // the base branch's history; either is the workspace this process prepared.
      `case "$current" in ${[plan.base.branch, ...plan.branch && plan.branch !== plan.base.branch ? [plan.branch] : []].map(name => shellQuote(name)).join('|')}) ;; *)`
      + ` { printf 'the workspace is on %s, not on %s\\n' "$current" ${branch} >&2; exit 13; } ;; esac`,
    ],
    // `.git` must be a real directory: the preparation always creates one, and a swapped `gitdir:` file could point the
    // Worker at a repository elsewhere on a path this check would not resolve (the preparation ran earlier, on the host).
    `{ [ -d ${gitdir} ] && [ ! -L ${gitdir} ] && [ ! -e ${gitdir}/commondir ]; } || { printf 'the workspace is a git worktree, a separate Git directory or a redirected .git\\n' >&2; exit 16; }`,
    `[ "$(git rev-parse --show-toplevel 2>/dev/null)" = ${dir} ] || { printf 'the repository is not rooted at %s\\n' ${dir} >&2; exit 14; }`,
    `[ "$(git rev-parse --absolute-git-dir 2>/dev/null)" = ${gitdir} ] || { printf 'the Git directory is not %s\\n' ${gitdir} >&2; exit 15; }`,
    `[ "$(git config --get remote.origin.url 2>/dev/null)" = ${mirror} ] || { printf 'the workspace origin is not the Assignment mirror %s\\n' ${mirror} >&2; exit 17; }`,
    'git status --porcelain >/dev/null 2>&1 || { printf \'git status fails in the workspace\\n\' >&2; exit 18; }',
    'exit 0',
  ].join('\n')
}
