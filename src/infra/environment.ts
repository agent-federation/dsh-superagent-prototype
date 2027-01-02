/**
 * Process environment and CLI shims that bind git, gh, and lark-cli to the deployment's accounts and block disallowed commands.
 * Variables read by workers avoid `KEY|PASSWORD|SECRET|TOKEN` in their names because DSH strips credential-shaped variables from child environments.
 * Provides default-path guardrails rather than an OS-level security boundary, as workers run under the operator's OS user.
 */
import { lstat, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { lstatSync, realpathSync } from 'node:fs'
import { delimiter, dirname, join, resolve } from 'node:path'
import type { SubprocessOutputReader, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Deployment } from '../deployment.ts'
import { SetupError } from '../setup.ts'
import { CliError } from './commands.ts'
import { ghRoutingScript } from './routing-script.ts'

const MARKER = '# Written by dsh-superagent on every start; edits are lost.'
/** Markers of files written under the project's earlier names (`dsh-tag`, `dsh-go`, `dsh-freelancer`), which `dsh-superagent` owns and replaces too. */
const LEGACY_MARKERS = ['dsh-tag', 'dsh-go', 'dsh-freelancer'].map(name => `# Written by ${name} on every start; edits are lost.`)
/** Commands workers need, which `blockedCommands` cannot block: the shims and git. */
export const WORKER_COMMANDS: readonly string[] = ['gh', 'git', 'lark-cli']
export const workerBin = (stateDir: string): string => join(stateDir, 'worker-bin')
export const workerGitConfig = (stateDir: string): string => join(stateDir, 'worker-gitconfig')
/**
 * The directory of the `gh` shim a Worker runs first: it resolves the Ticket from the directory the call runs in, then hands the call to
 * that Ticket's own shim (`workerSetBin`) or, for a Ticket without a capability statement, to the deployment's (`workerBin`). See
 * `docs/design/per-ticket-capabilities.md` §3.1.
 */
export const workerRouteBin = (stateDir: string): string => join(stateDir, 'worker-route-bin')
/** The directory of one capability set's shims: `gh` answers for exactly the set's repositories. */
export const workerSetBin = (stateDir: string, set: string): string => join(stateDir, 'worker-bin', setBinName(set))
/** The git configuration of one capability set: the credential helper refuses another repository than the set names. */
export const workerSetGitConfig = (stateDir: string, set: string): string => join(stateDir, 'worker-gitconfigs', setBinName(set))
/**
 * The directory name of one capability set: `set-<name>-<length>`. The length is what makes the name one-to-one — the set's own
 * name writes `/` as `_` and `-` is a repository character, so without it `owner/a` and `owner_a` would name one directory, and so
 * would `owner/a+b` and `owner/a-b` (#403).
 */
export const setBinName = (set: string): string => `set-${set}-${set.length}`
/**
 * How a Ticket's repositories name their capability set: the sorted, lower-cased repositories joined by `-`, with `/` written `_`.
 * A set is a fixed list of identifiers, so the name round-trips well enough for an operator to read it; the shim itself never parses
 * it, and {@link setBinName} adds the length that makes its directory name one-to-one.
 */
export const capabilitySetName = (repositories: readonly string[]): string =>
  repositories.map(repository => repository.toLowerCase())
    // By codepoint, never by locale: this string names a directory, and a name that moved with the host's locale would not round-trip.
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .join('-').replaceAll('/', '_') || 'none'
/**
 * Shell code that removes our own shim directories from `PATH` before handing a call to the real CLI. Every directory of ours a `gh`
 * could re-enter belongs in the list: the deployment's, the router's, and each set's. A hand-off that left one on `PATH` would send
 * the real CLI's own `gh` back through a shim — `gh-agent` is `exec gh "$@"`, so the loop is one resolution away, and it hangs rather
 * than fails.
 */
const stripShimPaths = (roots: readonly string[]): string => [
  'rest=', 'IFS=:', 'set -f',
  'for entry in $PATH; do',
  '  keep=1',
  `  for self in ${roots.map(shellQuote).join(' ')}; do case $entry in "$self"|"$self"/*) keep=0 ;; esac; done`,
  '  [ "$keep" = 1 ] && rest="${rest:+$rest:}$entry"',
  'done',
  'set +f', 'unset IFS', 'PATH=$rest', 'export PATH',
].join('\n')
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const gitQuote = (value: string): string => `"${value.replace(/[\\"]/g, char => `\\${char}`)}"`
export const credentialHelper = (cli: string): string => `!${shellQuote(cli)} auth git-credential`

export function sameDirectory(a: string, b: string): boolean {
  const real = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
  return real(a) === real(b)
}
export function withoutDirectory(path: string, dir: string): string {
  return path.split(delimiter).filter(entry => !sameDirectory(entry, dir)).join(delimiter)
}

/**
 * The variables that tell git which repository, work tree and index to act on. A host started inside git, such as by
 * `git rebase --exec`, passes them on, and a git started below it would act on that repository. GIT_CEILING_DIRECTORIES is
 * kept: it names no repository, and it stops git's search for one where the operator chose.
 */
export const GIT_LOCATION: readonly string[] = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']

/**
 * Returns environment variable overrides that strip ambient GitHub tokens, interactive prompts, the repository the host's own
 * environment may name, and operator git identity/config overrides.
 */
export function agentVariables(stateDir: string): Record<string, string | undefined> {
  return {
    GH_TOKEN: undefined, GITHUB_TOKEN: undefined,
    // A worker's git finds the repository from its directory, never from the host's environment.
    ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
    GIT_CONFIG_GLOBAL: workerGitConfig(stateDir), GIT_CONFIG_NOSYSTEM: '1',
    // Clear environment git config overrides; configuration passed through the environment would otherwise reach every git command the agent runs.
    GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
    // When the credential helper has no answer, git must fail rather than prompt; `GIT_ASKPASS: ''` also overrides `core.askPass` and `SSH_ASKPASS`.
    GIT_ASKPASS: '', SSH_ASKPASS: undefined, GIT_TERMINAL_PROMPT: '0',
    // Clear operator commit identity variables; prompts specify commit identity and operator env vars would override what a worker sets.
    GIT_AUTHOR_NAME: undefined, GIT_COMMITTER_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_EMAIL: undefined,
  }
}

/** True when a regular file starts with the dsh-superagent marker in its first two lines; a symbolic link, directory, or other non-regular file never counts as written by dsh-superagent. */
async function written(file: string): Promise<boolean> {
  if (!(await lstat(file)).isFile()) return false
  const head = (await readFile(file, 'utf8')).split('\n', 2)
  return [MARKER, ...LEGACY_MARKERS].some(marker => head.includes(marker))
}
async function own(file: string, text: string, mode = 0o644): Promise<void> {
  let foreign = false
  try { foreign = !await written(file) } catch { /* The file does not exist yet. */ }
  if (foreign) throw new SetupError('foreignFile', { file })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, text, { mode })
  await rename(temporary, file)
}


/**
 * The body of the routed `gh` shim: it resolves the Ticket whose directory this call runs in, by asking the Ticket store, and hands the
 * call to that Ticket's own shim, or to the deployment's when the Ticket carries no capability statement (the transition state). A call
 * from outside every Ticket directory is refused: the shim cannot tell which authority to act with, so it acts with none.
 * The store is read on every call and never cached, so a Ticket that ended between two calls reaches nothing.
 * @param command - the deployment's own `gh` shim, absolute.
 * @param root - the directory the Ticket directories are made in.
 * @param store - the SQLite database `node:sqlite` reads for the answer.
 */
export function ghRouterBody(command: string, root: string, store: string, withoutShims: string): string {
  // Reads a Ticket by the canonical path of its directory and reports whether it is live and what set it carries; printed on stdout,
  // one word. Node is the executable that runs this plugin, so the shim needs nothing else to read the store.
  const read = [
    `import { DatabaseSync } from "node:sqlite"`,
    `import { realpathSync } from "node:fs"`,
    `const [root, here] = process.argv.slice(1)`,
    `if (!here.startsWith(root + "/")) { process.stdout.write("missing"); process.exit(0) }`,
    `const within = (path) => path === here || here.startsWith(path + "/")`,
    `let database`,
    `try { database = new DatabaseSync(process.env.DSH_SUPERAGENT_STORE, { readOnly: true }) } catch { process.stdout.write("absent"); process.exit(0) }`,
    `const rows = database.prepare("SELECT id, value FROM ticket WHERE open = 1").all()`,
    `for (const row of rows) {`,
    `  const ticket = JSON.parse(row.value)`,
    `  const directory = ticket.execution?.directory`,
    `  if (!directory) continue`,
    `  let canonical`,
    `  try { canonical = realpathSync(directory) } catch { continue }`,
    `  if (!within(canonical)) continue`,
    `  const reached = Object.values(ticket.capabilities?.connectors ?? {}).flatMap(scope => (scope?.grants ?? []).map(grant => grant.repository))`,
    `  if (!ticket.capabilities) { process.stdout.write("absent"); process.exit(0) }`,
    `  // By codepoint, exactly as capabilitySetName does: this string must name the same directory that function and setBinName name.`,
`  const set = reached.map(r => r.toLowerCase()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).join("-").replaceAll("/", "_") || "none"`,
`  process.stdout.write("set:" + set + "-" + set.length)`,
    `  process.exit(0)`,
    `}`,
    `process.stdout.write("missing")`,
  ].join('\n')
  return [
    `command=${shellQuote(command)}`,
    `root=${shellQuote(root)}`,
    `store=${shellQuote(store)}`,
    'here=$(pwd -P) || exit 1',
    'directory=',
    'walk=$here',
    'while :; do',
    '  case $walk in',
    '    "$root") break ;;',
    '    "$root"/*) break ;;',
    '  esac',
    '  parent=${walk%/*}',
    '  case $parent in',
    '    ""|"$walk") break ;;',
    '  esac',
    '  walk=$parent',
    'done',
    'case $walk in',
    '  "$root") ;;',
    // dash does not strip a prefix written as `"${var}"/`; the slash is part of the variable it strips.
    '  "$root"/*) strip=$walk/',
    '             rest=${here#"$strip"}',
    '             case $rest in */*) rest=${rest%%/*} ;; esac',
    '             directory=$walk/$rest ;;',
    'esac',
    // Outside every Ticket directory this shim is not a capability boundary at all: the runtime's own `gh` calls come from
    // its checkout, and a Worker that `cd`s out of its Ticket is the same case. Both act with the deployment's authority, as
    // they did before the slice — refusing here takes the poller down with the guardrail, which is what happened on 2027-01-02.
    'if [ -z "$directory" ]; then exec "$command" "$@"; fi',
    ...withoutShims.split('\n'),
    // `node -e` evaluates as CommonJS, so the reader imports what it needs.
    // The reader travels as a shell-quoted argument; it holds no single quotes of its own (the template below is written with double quotes).
    `row=$(DSH_SUPERAGENT_STORE=$store node --input-type=module -e '${read}' "$root" "$directory" 2>/dev/null) || row=`,
    'case $row in',
    '  missing) echo "gh: $directory is not a live Ticket of this installation, so this call acts for none" >&2; exit 1 ;;',
    '  absent) exec "$command" "$@" ;;',
    '  set:*) exec "$(dirname "$command")/set-${row#set:}/gh" "$@" ;;',
    '  *) echo "gh: the Ticket of $directory could not be read, so this call acts for none" >&2; exit 1 ;;',
    'esac',
  ].join('\n')
}

/** What writing the Worker environment needs of the deployment, for {@link writeEnvironment} and {@link writeEnvironmentFor}. */
export type EnvironmentDeployment = Pick<Deployment, 'stateDir' | 'repository' | 'github' | 'feishu'>

/**
 * Atomically writes worker CLI shims and the isolated git configuration file into the state directory, refusing to overwrite foreign files.
 * Each shim strips the shim directory from PATH before exec so wrapper scripts resolving `gh` or `lark-cli` by name reach the real binary.
 */
export async function writeEnvironment(deployment: EnvironmentDeployment, blockedCommands: readonly string[],
  sets: readonly (readonly string[])[] = []): Promise<void> {
  const { stateDir, repository, github, feishu } = deployment
  const dir = workerBin(stateDir)
  await mkdir(dir, { recursive: true })
  const before = (await readdir(dir)).filter(name => !name.startsWith('set-'))
  for (const name of before) { const file = join(dir, name); if (!await written(file)) throw new SetupError('foreignFile', { file }) }
  // Workers may be running concurrently: write each shim to a temp file and atomically rename it so no command ever resolves past the shim directory.
  const write = async (file: string, body: string): Promise<void> => {
    const temporary = `${file}.${process.pid}.tmp`
    await writeFile(temporary, `#!/bin/sh\n${MARKER}\n${body}\n`, { mode: 0o755 })
    await rename(temporary, file)
  }
  const kept = new Set<string>()
  const shim = async (name: string, body: string): Promise<void> => { await write(join(dir, name), body); kept.add(name) }
  const withoutShims = stripShimPaths([dir, workerRouteBin(stateDir)])
  const run = (program: string): string => `${withoutShims}\nexec ${shellQuote(program)} "$@"`
  const fail = (message: string): string => `echo ${shellQuote(message)} >&2\nexit 1`
  await shim('gh', run(github.cli))
  await shim('lark-cli', feishu ? run(feishu.cli) : fail('lark-cli is unavailable: this installation has no Feishu bot.'))
  for (const name of new Set(blockedCommands.filter(name => !WORKER_COMMANDS.includes(name)))) {
    await shim(name, fail(`${name} is blocked in this installation; use gh, which acts as ${github.login}.`))
  }
  for (const name of before) if (!kept.has(name)) await unlink(join(dir, name))
  await own(workerGitConfig(stateDir), gitConfiguration(github.cli))
  await writeSets(stateDir, dir, sets, { github, withoutShims, write })
}

/** The isolated git configuration every Worker's git reads: no operator settings, one credential helper, LFS filters. */
function gitConfiguration(cli: string): string { return gitConfigurationWith(credentialHelper(cli)) }
/** The same configuration with a helper given as a shell command, which is what a set's own `gh` is. */
function writeSetGitConfig(path: string, helper: string): Promise<void> {
  return mkdir(dirname(path), { recursive: true }).then(async () => {
    await writeFile(`${path}.${process.pid}.tmp`, gitConfigurationWith(helper), { mode: 0o644 })
    await rename(`${path}.${process.pid}.tmp`, path)
  })
}
function gitConfigurationWith(helper: string): string {
  return [
    MARKER,
    // Make git refuse to commit without an explicit identity set by the worker instead of guessing from the operator's OS user.
    '[user]', '\tuseConfigOnly = true',
    '[credential]', '\thelper =',
    '[credential "https://github.com"]', `\thelper = ${gitQuote(helper)}`,
    '[url "https://github.com/"]', '\tinsteadOf = git@github.com:', '\tinsteadOf = ssh://git@github.com:',
    // Include Git LFS filters because the operator's global gitconfig (which usually holds them) is ignored.
    '[filter "lfs"]', '\tclean = git-lfs clean -- %f', '\tsmudge = git-lfs smudge -- %f', '\tprocess = git-lfs filter-process', '\trequired = true',
  ].join('\n') + '\n'
}

/**
 * Writes the per-set shims and git configurations, and the routed `gh` that picks one of them for the Ticket a call runs in. A set that
 * is no longer named is removed; the routed shim refuses a directory that maps to no live Ticket, so a set left behind is never reached.
 */
async function writeSets(stateDir: string, deploymentsBin: string, sets: readonly (readonly string[])[],
  context: { github: Deployment['github']; withoutShims: string; write(file: string, body: string): Promise<void> }): Promise<void> {
  const { withoutShims, write } = context
  const named = new Map<string, readonly string[]>()
  for (const set of sets) named.set(capabilitySetName(set), set)
  for (const [name, set] of named) await writeSet(stateDir, name, set, context)
  const kept = new Set([...named].map(([name]) => setBinName(name)))
  // A set that is no longer named, and an entry left by the naming before the length was part of it (#403), are both removed.
  for (const name of await readdir(workerBin(stateDir)).catch(() => [] as string[])) {
    if (namesSet(name) && !kept.has(name)) await rm(workerBinPath(stateDir, name), { recursive: true, force: true })
  }
  for (const name of await readdir(join(stateDir, 'worker-gitconfigs')).catch(() => [] as string[])) {
    if (namesSet(name) && !kept.has(name)) await rm(join(stateDir, 'worker-gitconfigs', name), { force: true })
  }
  await mkdir(workerRouteBin(stateDir), { recursive: true })
  await write(join(workerRouteBin(stateDir), 'gh'), ghRouterBody(join(deploymentsBin, 'gh'), join(stateDir, 'work'), join(stateDir, 'orchestrator.sqlite'), withoutShims))
}

/** Whether a `worker-bin` or `worker-gitconfigs` entry is a capability set's, by the prefix {@link setBinName} writes. */
const namesSet = (directoryName: string): boolean => directoryName.startsWith('set-')
/** The path of one of those entries, by the directory name {@link setBinName} made. */
const workerBinPath = (stateDir: string, directoryName: string): string => join(stateDir, 'worker-bin', directoryName)
/** Writes one set's `gh` and the git configuration that hands the credential request to it. */
async function writeSet(stateDir: string, name: string, set: readonly string[],
  context: { github: Deployment['github']; write(file: string, body: string): Promise<void> }): Promise<void> {
  const { github, write } = context
  const bin = workerSetBin(stateDir, name)
  await mkdir(bin, { recursive: true })
  await write(join(bin, 'gh'), ghRoutingScript(github.cli, set, stripShimPaths([bin, workerBin(stateDir), workerRouteBin(stateDir)])))
  // The set's own `gh` is its credential helper: git meets the same decision `gh` makes, and a repository outside the set is answered
  // with nothing, so git fails the operation rather than falling back to another helper.
  const helper = `!${shellQuote(join(bin, 'gh'))} auth git-credential`
  await writeSetGitConfig(workerSetGitConfig(stateDir, name), helper)
}

/**
 * Writes the capability set of a live Ticket (#403). {@link writeEnvironment} writes the sets of the open Tickets, and it runs on the
 * setup path and on a settings change — never after a Ticket is born, which in a serving runtime is after the last of those. The
 * router then hands the Ticket's `gh` to a set directory only that restart would have made, and every call died at `exec: not found`.
 *
 * The set alone is written, and only when it is missing: the rest of the environment belongs to setup and has not changed since.
 * The Executor calls this as the statement is installed and again as the Ticket launches, so a set a restart lost is repaired by
 * that Ticket's own launch.
 * @param repositories - the repositories the Ticket carries, as `carriedRepositories` reads its statement.
 */
export async function writeEnvironmentFor(deployment: EnvironmentDeployment, repositories: readonly string[]): Promise<void> {
  const { stateDir, github } = deployment
  const name = capabilitySetName(repositories)
  if (await lstat(join(workerSetBin(stateDir, name), 'gh')).then(() => true, () => false)) return
  const write = async (file: string, body: string): Promise<void> => {
    const temporary = `${file}.${process.pid}.tmp`
    await writeFile(temporary, `#!/bin/sh\n${MARKER}\n${body}\n`, { mode: 0o755 })
    await rename(temporary, file)
  }
  await writeSet(stateDir, name, repositories, { github, write })
}

export function applyEnvironment(variables: Record<string, string | undefined>, stateDir: string, path: string): () => void {
  // The router first, then the deployment's own bin: without this the capability slice is inert — the shims are written and
  // never reached, which is the worst of both worlds (a guardrail nobody consults).
  const values = { ...variables, PATH: [workerRouteBin(stateDir), workerBin(stateDir), path].join(delimiter) }
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]))
  const apply = (env: Record<string, string | undefined>): void => { for (const [name, value] of Object.entries(env)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } }
  apply(values)
  return () => { apply(previous) }
}

/** Spawns a command through the DSH subprocess runtime, which strips credential-shaped environment variables. */
export async function runAsWorker(subprocess: SubprocessRuntime, argv: string[], cwd: string, signal: AbortSignal, env?: Record<string, string | undefined>): Promise<string> {
  const handle = subprocess.spawn({ argv, cwd, graceMs: 2000, signal, ...env ? { env } : {}, stdio: { stdin: 'ignore', stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 16 } } })
  const { exitCode } = await handle.done
  const read = (reader: SubprocessOutputReader | undefined): string => reader?.readFrom(0).text ?? ''
  if (exitCode === 0) return read(handle.collected.stdout)
  const ended = exitCode === null ? 'was stopped before it finished' : `exited with ${exitCode}`
  throw new CliError(read(handle.collected.stderr).trim() || `${argv.join(' ')} ${ended}`, undefined, exitCode ?? undefined)
}

/** Verifies that worker git invocations resolve the deployment's GitHub credential helper. */
export async function verifyEnvironment(deployment: Pick<Deployment, 'github' | 'stateDir'>, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const { github, stateDir } = deployment
  // `-z` separates fields with NUL and never quotes paths.
  const helpers = (await runAsWorker(subprocess, ['git', 'config', '-z', '--show-origin', '--get-all', 'credential.https://github.com.helper'], stateDir, AbortSignal.any([signal, AbortSignal.timeout(60_000)])).catch(() => '')).split('\0')
  if (helpers.join('\0') !== [`file:${workerGitConfig(stateDir)}`, credentialHelper(github.cli), ''].join('\0')) throw new SetupError('gitTooOld')
}

/** One offending key of a directory's git configuration: its scope, the file that sets it, and the key. */
export interface GitConfigOrigin {
  scope: string
  origin: string
  key: string
}

/** The origin `git config --show-origin` reports, as the place an operator edits: a file, or a `command line:` and the like. */
const originOf = (origin: string): string => origin.startsWith('file:') ? origin.slice('file:'.length) : origin

/** The scopes a directory's own configuration is read from, and the only scopes a refusal or a repair acts on. */
const OWN_SCOPES: readonly string[] = ['local', 'worktree']

/**
 * Reads the `credential.*` and `http.*extraheader` keys a directory's repository sets in its own configuration, with the scope
 * and the file that sets each one. Never its value: a helper's command line can carry a secret.
 *
 * The directory is Worker-writable: `--no-includes` and the environment below keep a repository's config from redirecting or
 * widening this host read. Nothing here is a barrier against the Worker itself, which runs as the operator's user, only a
 * reliable check of what the Worker's git will read.
 * @throws whatever git reports when the configuration cannot be read, which a caller must not treat as a clean one.
 */
async function localSettings(directory: string, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<GitConfigOrigin[]> {
  const keys = ['git', '--no-pager', 'config', '--no-includes', '-z', '--show-scope', '--show-origin', '--get-regexp', '^(credential\\..*|http\\..*extraheader)$']
  // `git config --get-regexp` exits with code 1 when no keys match.
  const output = await runAsWorker(subprocess, keys, directory, AbortSignal.any([signal, AbortSignal.timeout(60_000)]), SAFE_GIT_ENV)
    .catch((error: unknown) => { if (error instanceof CliError && error.exitCode === 1) return ''; throw error })
  // With both options each record is the scope, the origin, and `key newline value`, each field NUL-terminated.
  const records = output.split('\0')
  const local: GitConfigOrigin[] = []
  // An output whose records do not divide evenly cannot be read as scopes and keys, and a partial read would miss one of them.
  if (output && records.length % 3 !== 1) throw new Error(`git reported ${JSON.stringify(records.length - 1)} config fields, which is not a scope, an origin and a setting`)
  for (let index = 0; index + 2 < records.length; index += 3) {
    const [scope, origin, setting] = [records[index]!, records[index + 1]!, records[index + 2]!]
    if (OWN_SCOPES.includes(scope!)) local.push({ scope: scope!, origin: origin!, key: setting!.split('\n')[0]! })
  }
  return local
}

/**
 * Verifies that a ticket directory's local or worktree git config defines no custom `credential.*` or `http.*extraheader`
 * keys, which the agent's git would read from the repository's own config and act on. A refusal names each key with the
 * file that sets it, never its value: a helper's command line can carry a secret.
 */
export async function verifyDirectory(directory: string, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  // The directory is Worker-writable: never let a repository's .git/config redirect this host check to another
  // file through include.path, and never let host Git settings or a repository-selecting environment leak in.
  const gitPath = join(directory, '.git')
  try { if (lstatSync(gitPath).isSymbolicLink()) throw new Error(`The repository in ${directory} has a symbolic link at .git; the Worker sandbox does not allow it.`) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const local = await localSettings(directory, subprocess, signal)
  if (local.length) throw new Error(`The git configuration of the repository in ${directory} sets ${local.map(setting => offending(directory, setting)).join(', ')}, which the agent's git would also read; remove them.`)
}

/**
 * Removes from a repository's own configuration, before anything is prepared from it, the `credential.*` and
 * `http.*extraheader` keys {@link verifyDirectory} refuses (#390, option 3). A base clone is a cache the deployment keeps, not
 * anyone's repository: the runtime hands each Worker its own git configuration, so a key of this kind in a clone came from a
 * turn, and it would reach every later Worker and refuse every later prepare. The repair names each key it removed and the
 * file it removed it from, and returns that as one line per key, or null when there was nothing to remove.
 *
 * Only those keys are removed, and only from the repository's own scopes: every other setting stays, so this repairs a known
 * bad set rather than making a directory pass. A configuration git cannot read, or a key that cannot be written away, throws
 * with the file named — never a pass it cannot justify.
 * @throws Error naming the repository's config file when git cannot read it or cannot remove a key.
 */
export async function repairDirectory(directory: string, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<string[] | null> {
  const bounded = (): AbortSignal => AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  const local = await localSettings(directory, subprocess, bounded()).catch((error: unknown) => {
    throw new Error(`The git configuration of the repository in ${directory} cannot be read, so the keys it sets were not checked: ${errorDetail(error)}`)
  })
  const lines: string[] = []
  // One pass per key and file: two spellings of a key can sit in the same scope, and the scope decides which file is written.
  for (const { scope, origin, key } of new Map(local.map(setting => [`${setting.scope}\0${setting.origin}\0${setting.key}`, setting])).values()) {
    const file = resolve(directory, originOf(origin))
    const args = ['git', '--no-pager', 'config', '--no-includes', ...scope === 'worktree' ? ['--worktree'] : ['--local'], '--unset-all', key]
    await runAsWorker(subprocess, args, directory, bounded(), SAFE_GIT_ENV).catch((error: unknown) => {
      throw new Error(`The git configuration of the repository in ${directory} cannot be repaired: ${file} sets ${key}, which could not be removed: ${errorDetail(error)}`)
    })
    lines.push(`Removed ${key} from ${file}, which no base clone or workspace should carry.`)
  }
  return lines.length ? lines : null
}

/** One offending key as a refusal or a repair names it: the file that sets it and the key, never the value, which can carry a secret. */
const offending = (directory: string, { origin, key }: GitConfigOrigin): string => {
  const file = originOf(origin)
  // `git config --show-origin` names a repository's local file relative to the directory it ran in: name the file itself.
  return `${file === '.git/config' ? resolve(directory, file) : file}: ${key}`
}


/** The environment of every host git read and repair: no system or operator configuration, no repository or prompt from the host. */
const SAFE_GIT_ENV: Record<string, string | undefined> = {
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
  GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined, GIT_NAMESPACE: undefined,
  GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined, GIT_CEILING_DIRECTORIES: undefined,
  GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/bin/false', GIT_DISCOVERY_ACROSS_FILESYSTEM: '0',
}

/** A failed git command's own explanation, for a refusal a person reads. */
const errorDetail = (error: unknown): string => error instanceof Error ? error.message : String(error)
