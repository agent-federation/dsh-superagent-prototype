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


/** The separator a path starts with; a regular expression, because a one-character `startsWith` is not a test here. */
const ABSOLUTE = new RegExp('^[/]', 'u')

/**
 * The absolute path `value` names, or `undefined` when it is not one the guard reads: `$NAME`, `${NAME}` and a leading
 * `~` are expanded with the variables the Executor passes, `#pattern` and `%pattern` remove a prefix or suffix of a
 * literal pattern, and `:offset` (with `:length`) selects. A name the command sets itself, a default, a command
 * substitution and a `~user` yield nothing rather than a guess.
 */
export function expandPath(value: string, variables: PrepareVariables): string | undefined {
  if (/~[^/\s"']/u.test(value) || /\S\+=\s/u.test(value)) return undefined
  const marker = String.fromCharCode(0)
  const unquoted = value.replace(/^(["'])(.*)\1$/u, '$2')
  const homed = unquoted.replace(/^~(?=\/|$)/u, () => variables['HOME'] ?? marker)
  const segments = [...homed.matchAll(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?:([:#%][^{}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))/g)]
  let expanded = ''
  let end = 0
  for (const segment of segments) {
    expanded = `${expanded}${homed.slice(end, segment.index)}`
    const value = replaced(segment[1] ?? segment[3], segment[2], variables, marker)
    expanded = `${expanded}${value}`
    end = segment.index + segment[0].length
  }
  expanded = `${expanded}${homed.slice(end)}`
  if (!ABSOLUTE.test(expanded)) return undefined
  if (expanded.includes(marker)) return undefined
  return resolve(expanded)
}

/** The text one `$NAME` expansion of `expandPath` stands for, or the marker when the guard cannot know it. */
function replaced(name: string | undefined, operator: string | undefined, variables: PrepareVariables, marker: string): string {
  const known: string | undefined = variables[name ?? '']
  if (typeof known !== 'string') return marker
  if (operator === undefined) return known
  try {
    return shortened(known, operator)
  } catch {
    return marker
  }
}

/** Raised for a `${NAME…}` operator that is not a selection of the value, which the guard does not read. */
const UNREADABLE = 'unreadable'

/**
 * `value` as `${NAME<operator>}` gives it: `#pattern` removes the shortest matching prefix, `##pattern` the longest,
 * `%pattern` the shortest matching suffix, `%%pattern` the longest, and `:offset` with `:length` selects a substring. A
 * pattern is literal text where `*` matches any run and `?` one character.
 * @throws UNREADABLE for a default, an error or an assignment; an unknown operator is not guessed.
 */
function shortened(value: string, operator: string): string {
  const selection = /^:?(-?\d+)?(?::(-?\d+))?$/u.exec(operator)
  if (selection) {
    const offset = Number(selection[1] ?? 0)
    let from = Math.min(value.length, offset)
    if (offset < 0) from = Math.max(0, value.length + offset)
    if (selection[2] === undefined) return value.slice(from)
    const length = Number(selection[2])
    if (length < 0) return value.slice(from, value.length + length)
    return value.slice(from, from + length)
  }
  const removal = /^:?([#%])([#%]?)(.*)$/u.exec(operator)
  if (!removal) throw new Error(UNREADABLE)
  const prefix = removal[1] === '#'
  const longest = removal[2] !== ''
  // Literal parts of the pattern, so that only a plain `*` and `?` are wildcards.
  const parts = removal[3]!.split('*').flatMap(part => part.split('?'))
  const matches: number[] = []
  for (let size = 0; size <= value.length; size++) {
    if (wildcard(value, size, prefix, parts)) matches.push(size)
  }
  if (matches.length === 0) return value
  let size = matches[0]!
  if (longest) size = matches[matches.length - 1]!
  if (prefix) return value.slice(size)
  return value.slice(0, value.length - size)
}

/** True when a prefix (`#`) or the suffix (`%`) of `value` of `size` characters matches the literal pattern parts. */
function wildcard(value: string, size: number, prefix: boolean, parts: string[]): boolean {
  const text = prefix ? value.slice(0, size) : value.slice(value.length - size)
  if (parts.length === 1) return text === parts[0]
  // Each pattern part must appear in order, the first at the start and the last at the end.
  let at = text.startsWith(parts[0]!) ? parts[0]!.length : -1
  if (at < 0) return false
  for (const part of parts.slice(1, -1)) {
    const found = text.indexOf(part, at)
    if (found < 0) return false
    at = found + part.length
  }
  const last = parts[parts.length - 1]!
  return text.endsWith(last) && text.length - last.length >= at
}

/**
 * A split command: its words, whether each is an operator token (which holds no path), and the index of the word each
 * belongs to, so words that make up one shell invocation (up to the next `;`, `&&`, `||`, `|` or newline) are known.
 */
interface Words { words: string[]; operators: boolean[]; commands: number[] }

/** Splits a command into words, honouring `'` and `"` quoting, and drops a trailing comment; `undefined` when a quote is open. */
export function split(command: string): Words | undefined {
  const found: string[] = [], operators: boolean[] = [], commands: number[] = []
  let word = '', open: '"' | "'" | undefined, started = false, statement = 0
  const end = (): void => { if (started) { found.push(word); operators.push(false); commands.push(statement); word = ''; started = false } }
  for (const char of command) {
    if (open !== undefined) { if (char === open) open = undefined; else word += char; continue }
    if (char === '#' && !started) break
    if (char === "'" || char === '"') { open = char; started = true; continue }
    // A newline separates statements as `;` does; whitespace and shell operators end the word and hold no path.
    if (/[\s;|&()]/.test(char)) {
      end()
      if (char === '\n' || char === ';' || char === '&' || char === '|') { found.push(char); operators.push(true); commands.push(statement); statement = found.length }
      continue
    }
    word += char; started = true
  }
  if (open !== undefined) return undefined
  end()
  return { words: found, operators, commands }
}
/** The words of a command, without its operator tokens. */
export function words(command: string): string[] | undefined {
  const split2 = split(command)
  return split2 && split2.words.filter((_, index) => !split2.operators[index])
}
/** True when a word is a path this guard can expand, rather than a literal such as a branch name or a ref. */
const pathWord = (word: string): boolean => /^["']?[@\/~\$]/u.test(word)

/**
 * The base clone the documented refresh of docs/003-execution.md leaves at the remote's own default-branch checkout of a
 * bare mirror (a bare repository has no working tree, so `--work-tree` lets it be checked out as if it had one).
 */
const bareMirrorCheckout = (command: string, variables: PrepareVariables): BaseClone | undefined => {
  const parts = split(command)
  if (!parts) return undefined
  for (let index = 0; index < parts.words.length; index++) {
    const token = parts.words[index]!
    if (parts.operators[index] || !/^(?:-C|-c|--git-dir|--work-tree)(?:=.*)?$/u.test(token)) continue
    const named = token.includes('=') ? token.slice(token.indexOf('=') + 1) : parts.words[index + 1]
    if (named === undefined || !pathWord(named)) continue
    const gitDir = expandPath(named, variables)
    if (gitDir !== undefined && existsSync(`${gitDir}/HEAD`)) return baseCloneOf(gitDir, '')
  }
  return undefined
}

/**
 * The base clone a host prepare command uses: the repository path it names with `-C` or `--work-tree`, or else the parent
 * of the Ticket directory when one of the two stands in a repository's working tree.
 *
 * This is a reading of the command, not its execution. A command that names no repository path, or builds one in a way
 * this cannot follow, has no base clone to compare — the same as a command that creates the workspace from a plain clone.
 * A standalone Ticket repository is not a base clone, because the Ticket directory itself is never one.
 * @returns the base clone, or `undefined` when the command names none.
 */
export function baseCloneFrom(command: string, variables: PrepareVariables): BaseClone | undefined {
  if (command.trim().length === 0) return undefined
  const repository = variables['DSH_SUPERAGENT_GITHUB_REPOSITORY']
  // A Ticket without a repository keeps its Ticket directory as the workspace, where no worktree is added.
  if (typeof repository === 'string' && repository.length === 0) return undefined
  const ticket: string | undefined = variables['DSH_SUPERAGENT_DIR']
  if (ticket === undefined || !ticket.startsWith('/')) return undefined
  // The variables the command sets for itself, then the Executor's own, which win.
  const resolved: PrepareVariables = { ...assignedVariables(command, variables), ...variables }
  const branch = resolved['DSH_SUPERAGENT_BASE_BRANCH'] ?? ''
  const parts = split(command)
  for (const [index, token] of (parts?.words ?? []).entries()) {
    // Only a path a Git invocation names to select its repository counts, and only where that invocation also creates
    // the worktree: a clone script's `-C` names where the clone runs, not where a workspace's worktree comes from.
    if (parts?.operators[index] || !/^(?:-C|--work-tree)(?:=.*)?$/u.test(token)) continue
    const named = token.includes('=') ? token.slice(token.indexOf('=') + 1) : parts?.words[index + 1]
    if (named === undefined || !pathWord(named)) continue
    // The same shell invocation creates the worktree: a statement of a clone script that sets its clone up does not.
    const start = parts!.commands[index] ?? 0
    const statement = parts!.words.slice(start, parts!.commands.findLastIndex(at => at === start) + 1)
    const creates = statement.includes('worktree')
    // A plain clone into the Ticket directory makes it the workspace, not a worktree of a base clone.
    const clone = statement.includes('clone') && statement.some(word => expandPath(word, resolved) === resolve(ticket))
    const path = expandPath(named, resolved)
    if (path !== undefined && path !== resolve(ticket) && creates && !clone && existsSync(`${path}/.git`)) return baseCloneOf(path, branch)
  }
  const mirror = bareMirrorCheckout(command, resolved)
  if (mirror !== undefined) return mirror
  const parent = resolve(ticket, '..')
  return existsSync(`${parent}/.git`) ? baseCloneOf(parent, branch) : undefined
}

/**
 * The variables a prepare command sets for itself, as far as the guard can read them: plain `NAME=value` assignments of
 * a command that are an absolute path once the Executor's own variables are expanded. A command such as the documented one
 * derives its clone path this way, and refuses itself when the assignment names no repository; anything the guard cannot
 * read (a command substitution, an exported or patterned value) is left unknown rather than guessed.
 */
export function assignedVariables(command: string, variables: PrepareVariables): PrepareVariables {
  const found: Record<string, string> = {}
  const words = split(command)?.words ?? []
  // The command runs top to bottom, so an assignment may use an earlier one.
  for (const word of words) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(word)
    if (!match) continue
    const name = match[1]!
    const raw = match[2]!
    const value = expandPath(raw, { ...variables, ...found })
    if (value !== undefined) found[name] = value
  }
  return found
}

/** Runs one Git command in a base clone with the worker's environment; its trimmed output, or `undefined` when it fails. */
async function git(subprocess: Runner, directory: string, args: string[], signal: AbortSignal,
  env: Record<string, string | undefined>): Promise<string | undefined> {
  return runAsWorker(subprocess, ['git', '--no-pager', ...args], directory, signal, env)
    .then(output => output.trim()).catch(() => undefined)
}

/**
 * Checks whether `base` is behind `refs/remotes/origin/<branch>`: `stale` when its commit is an ancestor of the remote
 * ref, `current` when it is at or ahead of it or on a divergent branch, and `skipped` when there is nothing to compare.
 * A skipped check never refuses an assignment: only a provably stale base does.
 */
export async function checkBaseClone(subprocess: Runner, base: BaseClone, signal: AbortSignal,
  env?: Record<string, string | undefined>): Promise<BaseCheck> {
  if (!existsSync(base.directory)) return { state: 'skipped', reason: `there is no base clone at ${base.directory}` }
  const head = await git(subprocess, base.directory, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], signal, env ?? {})
  if (head === undefined) return { state: 'skipped', reason: `${base.directory} has no commit` }
  const remote = await git(subprocess, base.directory, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base.branch}^{commit}`],
    signal, env ?? {})
  if (remote === undefined) return { state: 'skipped', reason: `${base.directory} has no refs/remotes/origin/${base.branch}` }
  if (head === remote) return { state: 'current' }
  const ancestry = await runAsWorker(subprocess, ['git', '--no-pager', 'merge-base', '--is-ancestor', head, remote], base.directory, signal,
    env ?? {}).then(() => 0, (error: unknown) => (error as { exitCode?: number }).exitCode)
  if (ancestry === 0) return { state: 'stale', branch: base.branch, head, remote }
  // Ahead of the remote (exit 1) is legitimate; any other failure leaves nothing proven.
  return ancestry === 1 ? { state: 'current' } : { state: 'skipped', reason: `the history of ${base.directory} could not be compared` }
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
