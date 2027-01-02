/**
 * Process environment and CLI shims that bind git, gh, and lark-cli to the deployment's accounts and block disallowed commands.
 * Variables read by workers avoid `KEY|PASSWORD|SECRET|TOKEN` in their names because DSH strips credential-shaped variables from child environments.
 * Provides default-path guardrails rather than an OS-level security boundary, as workers run under the operator's OS user.
 */
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { lstatSync, realpathSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import type { SubprocessOutputReader, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Deployment } from '../deployment.ts'
import { SetupError } from '../setup.ts'
import { CliError } from './commands.ts'

const MARKER = '# Written by dsh-superagent on every start; edits are lost.'
/** Markers of files written under the project's earlier names (`dsh-tag`, `dsh-go`, `dsh-freelancer`), which `dsh-superagent` owns and replaces too. */
const LEGACY_MARKERS = ['dsh-tag', 'dsh-go', 'dsh-freelancer'].map(name => `# Written by ${name} on every start; edits are lost.`)
/** Commands workers need, which `blockedCommands` cannot block: the shims and git. */
export const WORKER_COMMANDS: readonly string[] = ['gh', 'git', 'lark-cli']
export const workerBin = (stateDir: string): string => join(stateDir, 'worker-bin')
export const workerGitConfig = (stateDir: string): string => join(stateDir, 'worker-gitconfig')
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
 * Atomically writes worker CLI shims and the isolated git configuration file into the state directory, refusing to overwrite foreign files.
 * Each shim strips the shim directory from PATH before exec so wrapper scripts resolving `gh` or `lark-cli` by name reach the real binary.
 */
export async function writeEnvironment(deployment: Pick<Deployment, 'stateDir' | 'repository' | 'github' | 'feishu'>, blockedCommands: readonly string[]): Promise<void> {
  const { stateDir, repository, github, feishu } = deployment
  const dir = workerBin(stateDir)
  await mkdir(dir, { recursive: true })
  const before = await readdir(dir)
  for (const name of before) { const file = join(dir, name); if (!await written(file)) throw new SetupError('foreignFile', { file }) }
  // Workers may be running concurrently: write each shim to a temp file and atomically rename it so no command ever resolves past the shim directory.
  const kept = new Set<string>()
  const shim = async (name: string, body: string): Promise<void> => {
    const temporary = join(dir, `.${name}.${process.pid}.tmp`)
    await writeFile(temporary, `#!/bin/sh\n${MARKER}\n${body}\n`, { mode: 0o755 })
    await rename(temporary, join(dir, name))
    kept.add(name)
  }
  const withoutShims = [
    `self=${shellQuote(dir)}`, 'rest=', 'IFS=:', 'set -f',
    'for entry in $PATH; do [ "$entry" = "$self" ] || rest="${rest:+$rest:}$entry"; done',
    'set +f', 'unset IFS', 'PATH=$rest', 'export PATH',
  ].join('\n')
  const run = (program: string): string => `${withoutShims}\nexec ${shellQuote(program)} "$@"`
  const fail = (message: string): string => `echo ${shellQuote(message)} >&2\nexit 1`
  await shim('gh', run(github.cli))
  await shim('lark-cli', feishu ? run(feishu.cli) : fail('lark-cli is unavailable: this installation has no Feishu bot.'))
  for (const name of new Set(blockedCommands.filter(name => !WORKER_COMMANDS.includes(name)))) {
    await shim(name, fail(`${name} is blocked in this installation; use gh, which acts as ${github.login}.`))
  }
  for (const name of before) if (!kept.has(name)) await unlink(join(dir, name))
  await own(workerGitConfig(stateDir), [
    MARKER,
    // Make git refuse to commit without an explicit identity set by the worker instead of guessing from the operator's OS user.
    '[user]', '\tuseConfigOnly = true',
    '[credential]', '\thelper =',
    '[credential "https://github.com"]', `\thelper = ${gitQuote(credentialHelper(github.cli))}`,
    '[url "https://github.com/"]', '\tinsteadOf = git@github.com:', '\tinsteadOf = ssh://git@github.com/',
    // Include Git LFS filters because the operator's global gitconfig (which usually holds them) is ignored.
    '[filter "lfs"]', '\tclean = git-lfs clean -- %f', '\tsmudge = git-lfs smudge -- %f', '\tprocess = git-lfs filter-process', '\trequired = true',
  ].join('\n') + '\n')
}

/** Applies environment overrides and prepends worker shims to `process.env.PATH`, returning a restore callback. */
export function applyEnvironment(variables: Record<string, string | undefined>, stateDir: string, path: string): () => void {
  const values = { ...variables, PATH: [workerBin(stateDir), path].join(delimiter) }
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
