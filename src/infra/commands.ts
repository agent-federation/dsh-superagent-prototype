/** Subprocess wrapper for running gh, lark-cli, and git commands under the deployment's configured accounts. */
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { Deployment } from '../deployment.ts'

/**
 * `execFile` promisified per call, not at module load (#357): a top-level `promisify(execFile)` is a module side effect, so a bundler
 * cannot drop this module from the browser bundle, and the panel imports `WORKER_COMMANDS` from `infra/environment.ts`, which imports
 * `CliError` from here. With no side effect at load, the panel's bundle holds the constant and none of the Node transport, and the panel
 * loads again instead of failing on `require("node:child_process")`.
 */
const execFileAsync = (): typeof execFile.__promisify__ => promisify(execFile)
const TIMEOUT_MS = 90_000
/**
 * Error thrown by Commands when a CLI invocation fails, capturing stderr diagnostics, API error codes, and exit status without echoing command arguments.
 * Source channels and pollers inspect its code to distinguish deleted conversations from retryable failures.
 */
export class CliError extends Error {
  constructor(message: string, readonly code?: number, readonly exitCode?: number) { super(message) }
}
/** Why a GitHub repository was refused: a well-formed repository outside the deployment's watched scope, or something that
 * is not a repository identifier at all. */
export type ScopeReason = 'outsideScope' | 'notRepositoryIdentifier'
/**
 * Error thrown by Commands when it refuses a repository or an API path outside the deployment's scope. Callers distinguish a
 * foreign but well-formed repository (`outsideScope`) from malformed or traversal-like input (`notRepositoryIdentifier`) by
 * its reason instead of parsing the message, which stays the one such refusals have always carried.
 */
export class ScopeError extends Error {
  constructor(readonly reason: ScopeReason, message: string) {
    super(message)
    this.name = 'ScopeError'
  }
}
/** Extracts a sanitized error from a failed subprocess without echoing argv, which may contain message text. */
export function commandError(error: unknown, program = 'command'): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const exitCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'number' ? error.code : undefined
  if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string') {
    const stderr = error.stderr.trim()
    let parsed: { error?: { code?: number; message?: string } } | undefined
    try { parsed = JSON.parse(stderr.slice(stderr.indexOf('{'))) as typeof parsed }
    catch { /* Non-JSON CLI diagnostics are retained below. */ }
    const code = parsed?.error?.code
    if (parsed?.error?.message) return new CliError(`${parsed.error.message}${code ? ` (${code})` : ''}`, code, exitCode)
    // `gh` exits non-zero on HTTP errors (such as `gh: Not Found (HTTP 404)`) and on `gh: HTTP 304`, which ETag polling relies on.
    if (stderr) return new CliError(stderr.slice(0, 2000), Number(/\bHTTP (\d{3})\b/.exec(stderr)?.[1]) || undefined, exitCode)
  }
  return new CliError(`${basename(program)} ${ended(error)}`, undefined, exitCode)
}
function ended(error: unknown): string {
  const { killed, signal, code } = (error ?? {}) as { killed?: boolean; signal?: string | null; code?: unknown }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'printed more output than it may'
  // `execFile` timeout terminates the process with SIGTERM and sets `killed: true`.
  if (killed && signal === 'SIGTERM') return `timed out after ${TIMEOUT_MS / 1000} s`
  if (signal) return `was stopped by ${signal}`
  if (typeof code === 'number') return `exited with code ${code}`
  return typeof code === 'string' ? `could not run: ${code}` : 'failed'
}
export interface Tally { skipped: number }
/** Parses array elements against a schema, skipping invalid items and incrementing `tally.skipped`. */
export function validItems<T>(item: z.ZodType<T>, list: readonly unknown[], tally?: Tally): T[] {
  const items = list.flatMap(value => { const parsed = item.safeParse(value); return parsed.success ? [parsed.data] : [] })
  if (tally) tally.skipped += list.length - items.length
  return items
}
/** Rewrites Feishu error 232011 (bot not in chat) with remediation instructions. */
function membership(error: unknown): unknown {
  if (!(error instanceof CliError) || error.code !== 232011) return error
  const hint = 'The Feishu bot is not a member of the chat. Add the bot in the chat settings, then retry.'
  return new CliError(hint, error.code, error.exitCode)
}
/**
 * Executes gh, lark-cli, and git subprocesses with deployment account credentials, timeouts, and abort signals.
 * Restricts GitHub API calls to the configured repository and translates CLI failures into CliError instances for Sources, MasterAssessor, Outbox, and Settings.
 */
export class Commands {
  private readonly scope?: string
  /**
   * @param resolved - returns the resolved deployment setup, or throws while setup is still pending.
   * @param environment - variables overriding `process.env` for every command (such as isolated git settings).
   * @param scope - the repository this view targets; present on views built by `at`.
   */
  constructor(private readonly resolved: () => Deployment, private readonly environment: Record<string, string | undefined>,
    private readonly signal: AbortSignal, scope?: string,
    private readonly resolveCredential: (ref: string) => Promise<string | undefined> = async () => undefined) {
    this.scope = scope
  }
  /** Resolves a credential reference through the host's credential seam (DSH credentials or its launch fallback). */
  async credential(ref: string): Promise<string | undefined> {
    const value = await this.resolveCredential(ref)
    return value && value.length > 0 ? value : undefined
  }
  get deployment(): Deployment { return this.resolved() }
  /** The repository this view targets: a scoped view's repository, or the deployment's own. */
  get repository(): string { return this.scope ?? this.deployment.repository }
  /** True when `repository` lies inside the deployment's scope: the exact repository in repository mode, or any repository
   * of the organization in organization mode. */
  private watched(repository: string): boolean {
    const { repository: own, organization } = this.deployment
    if (organization && !own) return repository.split('/')[0]!.toLowerCase() === organization.toLowerCase()
    return !!own && repository.toLowerCase() === own.toLowerCase()
  }
  /** A view that targets one repository. In organization mode a view is the only way to make a relative GitHub call: the
   * deployment has no default repository, so forgetting `at` fails instead of reaching a same-named repository elsewhere.
   * In repository mode the deployment's own view already targets every watched repository, and `at` returns it unchanged. */
  at(repository: string): Commands {
    // The identifier is validated here, before any scope is created: the boundary does not rely on upstream parsers.
    const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(repository)
    if (!match || match[1] === '.' || match[1] === '..' || match[2] === '.' || match[2] === '..')
      throw new ScopeError('notRepositoryIdentifier', `"${repository}" is not a repository identifier (owner/name)`)
    if (!this.watched(repository)) throw new ScopeError('outsideScope', `GitHub ${repository} is outside this deployment's scope`)
    if (!this.scope && !this.deployment.organization) return this
    if (this.scope?.toLowerCase() === repository.toLowerCase()) return this
    return new Commands(this.resolved, this.environment, this.signal, repository, this.resolveCredential)
  }
  withSignal(signal?: AbortSignal): Commands {
    return signal ? new Commands(this.resolved, this.environment, AbortSignal.any([this.signal, signal]), this.scope, this.resolveCredential) : this
  }
  async run(program: string, args: string[], cwd?: string): Promise<string> {
    try {
      const { stdout } = await execFileAsync()(program, args, { cwd, signal: this.signal, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...this.environment, GH_PROMPT_DISABLED: '1', LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } })
      return stdout
    } catch (error) { throw commandError(error, program) }
  }
  /** Runs the agent's GitHub CLI and parses its JSON output; callers should prefer `api`, which is restricted to the configured repository and validates output. */
  async gh<T>(args: string[]): Promise<T> { return JSON.parse(await this.run(this.deployment.github.cli, args)) as T }
  /**
   * Calls the GitHub API on a path within the configured repository, validating JSON output when a schema is provided
   * or returning raw CLI output (such as raw files or `--include` headers) when omitted.
   * @throws CliError with GitHub's HTTP status as `code` on failure.
   */
  async api<T>(schema: z.ZodType<T>, path: string, ...flags: string[]): Promise<T>
  async api(path: string, ...flags: string[]): Promise<string>
  async api<T>(schema: z.ZodType<T> | string, ...rest: string[]): Promise<T | string> {
    if (typeof schema === 'string') return this.run(this.deployment.github.cli, ['api', this.path(schema), ...rest])
    const [path = '', ...flags] = rest
    return schema.parse(await this.gh(['api', this.path(path), ...flags]))
  }
  /** Fetches all pages of a GitHub API list within the configured repository, skipping items that fail schema validation. */
  async pages<T>(item: z.ZodType<T>, path: string, tally?: Tally): Promise<T[]> {
    const pages = z.array(z.array(z.unknown())).parse(await this.gh(['api', this.path(path), '--paginate', '--slurp']))
    return validItems(item, pages.flat(), tally)
  }
  private path(path: string): string {
    const outside = /^\/|^[a-z]+:|(^|\/)\.\.?(\/|\?|$)/i.test(path)
    if (outside) throw new ScopeError('outsideScope', 'GitHub calls are restricted to the deployment\'s scope')
    const target = this.scope ?? this.deployment.repository
    if (!target) throw new Error('GitHub calls are scoped per repository in organization mode; name the repository with at()')
    return path ? `repos/${target}/${path}` : `repos/${target}`
  }
  /** Runs an account-wide GitHub API path (`notifications`), which no repository scope can prefix. */
  async apiAccount<T>(schema: z.ZodType<T>, path: string, ...flags: string[]): Promise<T>
  async apiAccount(path: string, ...flags: string[]): Promise<string>
  async apiAccount<T>(schema: z.ZodType<T> | string, ...rest: string[]): Promise<T | string> {
    if (typeof schema === 'string') return this.run(this.deployment.github.cli, ['api', schema, ...rest])
    const [path = '', ...flags] = rest
    return schema.parse(await this.gh(['api', path, ...flags]))
  }
  /** Fetches all pages of an account-wide GitHub API list, preserving schema validation and unreadable-item accounting. */
  async pagesAccount<T>(item: z.ZodType<T>, path: string, tally?: Tally): Promise<T[]> {
    const pages = z.array(z.array(z.unknown())).parse(await this.gh(['api', path, '--paginate', '--slurp']))
    return validItems(item, pages.flat(), tally)
  }
  /**
   * Runs the Feishu bot's `lark-cli` and returns the JSON `data` payload.
   * @throws CliError with Feishu's error code on failure (rewriting 232011 when the bot is not in the chat).
   */
  async lark<T>(args: string[], cwd?: string): Promise<T> {
    const bot = this.deployment.feishu
    if (!bot) throw new Error('The Feishu Source has no working bot CLI')
    const output = await this.run(bot.cli, [...args, '--as', 'bot', '--format', 'json'], cwd)
      .catch((error: unknown) => { throw membership(error) })
    const result = JSON.parse(output) as { ok: boolean; data: T; error?: { code?: number; message?: string } }
    const code = result.error?.code
    if (!result.ok) throw membership(new CliError(`${result.error?.message ?? 'Feishu command failed'}${code ? ` (${code})` : ''}`, code))
    return result.data
  }
  /** Runs `git` on PATH using the agent's isolated git environment and credential helper. */
  async git(args: string[], cwd: string): Promise<string> { return this.run('git', args, cwd) }
  /**
   * Runs one read-only `git` in `cwd` through this process's own file system, for the Sources, which have no Worker
   * subprocess service of their own: the deployment's clone is theirs to read, as the Executor reads it before a launch.
   * @returns the command's output, or `undefined` when it fails for any reason.
   */
  async read(cwd: string, args: string[]): Promise<string | undefined> {
    return this.git(['--no-pager', ...args], cwd).then(stdout => stdout, () => undefined)
  }
}
