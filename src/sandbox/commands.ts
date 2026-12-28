/**
 * Host `gh` / `lark-cli` execution for the U16-C broker.
 *
 * The Worker's argv is untrusted input: the broker validates the exact command form
 * against an allowlist, pins the repository, runs the host CLI from a host-owned empty
 * working directory under a sanitized environment (never the Assignment directory or
 * its git config), and returns bounded output.
 */
import { spawn } from 'node:child_process'
import { hostCliEnvironment, HOST_PATH } from './environment.ts'
import type { ReviewThreadTarget } from './review-threads.ts'

export interface HostCommandResult { code: number; stdout: string; stderr: string }

/** A refused CLI operation. */
export class SandboxCommandError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'SandboxCommandError'
  }
}

export interface HostCommandRunner {
  (argv: string[], options: { cwd: string; env: Record<string, string>; stdin?: string; timeoutMs?: number; maxBufferBytes?: number }): Promise<HostCommandResult>
}

const MAX_ARG_BYTES = 8192
const MAX_ARGS = 256
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_BUFFER = 1024 * 1024

/** Runs an absolute-path host command with bounded input/output and a hard timeout. */
export const runHostCommand: HostCommandRunner = (argv, options) => new Promise(resolve => {
  const [program, ...args] = argv
  if (!program || !program.startsWith('/')) { resolve({ code: 127, stdout: '', stderr: 'command must be an absolute path' }); return }
  const limit = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER
  let stdout = '', stderr = '', settled = false
  let timer: NodeJS.Timeout | undefined
  const child = spawn(program, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] })
  const finish = (result: HostCommandResult): void => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    resolve(result)
  }
  timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  timer.unref?.()
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => { if (stdout.length < limit) stdout += chunk.slice(0, limit - stdout.length) })
  child.stderr.on('data', (chunk: string) => { if (stderr.length < limit) stderr += chunk.slice(0, limit - stderr.length) })
  child.on('error', error => finish({ code: 127, stdout, stderr: stderr || String(error) }))
  child.on('close', code => finish({ code: code ?? 1, stdout, stderr }))
  if (options.stdin !== undefined) child.stdin.end(options.stdin)
  else child.stdin.end()
})

const GH_GROUPS: Readonly<Record<string, readonly string[]>> = {
  pr: ['view', 'list', 'create', 'edit', 'comment', 'close', 'reopen', 'ready', 'checks', 'diff', 'status', 'merge'],
  issue: ['view', 'list', 'create', 'comment', 'close', 'reopen', 'edit'],
  repo: ['view'],
  search: ['issues', 'prs', 'code'],
  run: ['list', 'view'],
  release: ['list', 'view'],
  label: ['list'],
}

function refused(message: string): never {
  throw new SandboxCommandError('gh_operation_refused', message)
}

function assertArgvShape(argv: readonly string[]): void {
  if (argv.length === 0 || argv.length > MAX_ARGS) refused('gh needs 1 to 256 arguments')
  for (const arg of argv) {
    if (typeof arg !== 'string' || arg.length === 0 || arg.length > MAX_ARG_BYTES || arg.includes('\0')) refused('gh argument is invalid')
    if (arg === '--hostname' || arg.startsWith('--hostname=')) refused('gh --hostname is not allowed')
  }
}

/** Positional arguments of `gh api`, skipping flags and the values of flags that take one. */
export function ghApiPositionals(args: readonly string[]): string[] {
  const takesValue = new Set(['-X', '--method', '-H', '--header', '-f', '--field', '-F', '--raw-field', '--input', '--jq', '-q',
    '-t', '--template', '--preview', '--cache'])
  const out: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '--') { out.push(...args.slice(index + 1)); break }
    if (takesValue.has(arg)) { index++; continue }
    if (arg.startsWith('-')) continue
    out.push(arg)
  }
  return out
}

/**
 * Validates `gh api` arguments.
 *
 * This limits the host call to the deployment repository and refuses operations that would
 * modify the repository itself or manipulate Git refs directly (which would bypass SandboxGit's
 * ref grant and force-with-lease). It is NOT a per-Ticket or per-operation grant: under O-C3 the
 * deployment account's repository-wide GitHub permissions remain an explicit priority-1 residual
 * (docs/012-federation-boundary.md). Non-root repository reads and writes (other than refs) are
 * allowed to the deployment account within the deployment repository.
 */
function validateGhApi(args: readonly string[], repository: string): void {
  const positionals = ghApiPositionals(args)
  const endpoint = positionals[0]
  if (!endpoint) refused('gh api needs an endpoint')
  let method = 'GET'
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '-X' || arg === '--method') method = (args[index + 1] ?? 'GET').toUpperCase()
    else if (arg.startsWith('--method=')) method = arg.slice('--method='.length).toUpperCase()
    else if (arg.startsWith('-X') && arg.length > 2) method = arg.slice(2).toUpperCase()
  }
  // GraphQL carries no operation this allowlist admits. Until a reviewed replacement exists, every
  // document is refused, so no mutation can reach GitHub through the broker (#153 Slice 0).
  if (endpoint === 'graphql') refused('gh api graphql is not allowed: the broker admits no GraphQL operation')
  // An endpoint that names no repository reads nothing this repository's grant covers, so it is refused:
  // a grant authorizes operations in its repository, never account-wide reads.
  if (/^users\/[A-Za-z0-9-]+$/.test(endpoint))
    refused('gh api users/<login> is not scoped to a repository, so no grant covers it')
  if (endpoint.startsWith('repos/')) {
    const path = endpoint.split('?')[0] ?? ''
    // Percent-encoded separators or dot segments could hide `git/refs` or `..` from the checks below.
    if (path.includes('%') || path.includes('\\')) refused('gh api endpoint may not contain percent-encoded characters or backslashes')
    const parts = path.split('/').filter(part => part !== '')
    const owner = parts[1] ?? '', name = parts[2] ?? ''
    if (`${owner}/${name}`.toLowerCase() !== repository.toLowerCase()) refused(`gh api endpoint ${endpoint} is outside the deployment repository`)
    if (parts.length < 3 || parts.some(part => part === '..' || part === '.')) refused('gh api endpoint is invalid')
    if (!['GET', 'POST', 'PATCH', 'PUT', 'DELETE'].includes(method)) refused(`gh api method ${method} is not allowed`)
    const rest = parts.slice(3)
    if (rest.length === 0 && method !== 'GET') refused('gh api may not modify the repository itself')
    if (rest[0] === 'git' && (rest[1] === 'refs' || rest[1] === 'ref'))
      refused('gh api may not manipulate Git refs directly; use git push through the broker')
    return
  }
  refused(`gh api endpoint ${endpoint} is not allowed`)
}

/**
 * Refuse file-valued `gh` arguments that the host would resolve instead of the Worker.
 *
 * The Worker CLI materializes a readable body/notes/input file as stdin before it reaches the broker. Keeping
 * this host-side check means an older wrapper, or a hand-built broker request, cannot silently read a stale
 * host file at a path the Worker meant to provide.
 */
function validateGhFileArguments(argv: readonly string[]): void {
  const fileFlags = ['--body-file', '--notes-file', '--input']
  let hasFileArgument = false
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    const flag = fileFlags.find(candidate => argument === candidate || argument.startsWith(`${candidate}=`))
    if (flag === undefined) continue
    if (hasFileArgument) refused('pass at most one file-valued gh argument')
    hasFileArgument = true
    if (argument === flag) {
      const value = argv[index + 1]
      if (value !== '-') refused(`${flag} must use '-' and pipe the file from the Worker; the host resolves paths in its own filesystem`)
    } else if (argument !== `${flag}=-`) {
      refused(`${flag} must use '-' and pipe the file from the Worker; the host resolves paths in its own filesystem`)
    }
  }
}

/** True when the argv names a repository with `--repo <owner/name>` or `--repo=<owner/name>`. */
function namesRepository(argv: readonly string[]): boolean {
  return argv.some((argument, index) => argument === '--repo' || argument === '-R'
    ? typeof argv[index + 1] === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(argv[index + 1]!)
    : /^(?:--repo|-R)=[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(argument))
}

/** Validates a `gh` argv against the broker's allowlist before any host process starts. */
export function validateGhArgv(argv: readonly string[], repository: string): void {
  assertArgvShape(argv)
  validateGhFileArguments(argv)
  const [group, sub] = argv
  if (group === 'api') { validateGhApi(argv.slice(1), repository); return }
  // `gh graphql` is the same operation as `gh api graphql`; both are refused by the same check.
  if (group === 'graphql') { validateGhApi(['graphql', ...argv.slice(1)], repository); return }
  // `gh status` is the account-wide dashboard: it names no repository, so no grant covers it, and it is
  // not on the allowlist at all (with no subcommand-form groups left, every allowed group has subcommands).
  if (group === 'pr' || group === 'issue' || group === 'repo' || group === 'search' || group === 'run' || group === 'release' || group === 'label') {
    const allowed = GH_GROUPS[group]!
    if (!sub || !allowed.includes(sub)) refused(`gh ${group} ${sub ?? ''} is not allowed`)
    if (group === 'pr' && sub === 'merge' && !argv.includes('--auto') && !argv.includes('--disable-auto'))
      refused('gh pr merge is only allowed with --auto or --disable-auto')
    // Every other command reads or writes the commit repository when --repo is absent (GH_REPO), so a
    // search, which is not repository-bound that way, may run only against the grant's repository.
    if (group === 'search' && !namesRepository(argv)) refused('gh search must name the repository with --repo')
    return
  }
  refused(`gh ${group ?? ''} is not allowed`)
}

/** The repository and head a `gh` payload addresses, for the K-11.1 grant scope check. */
export interface GhRequestScope { repository?: string; head?: string }

/**
 * Derives the repository and the ref head a `gh` argv addresses, from the payload itself.
 *
 * The K-11.2 allowlist already pins every endpoint to the deployment repository; this derivation
 * is what the grant is evaluated against. It returns what the payload itself names — the repository
 * of an `api repos/<owner>/<name>/...` endpoint or of an explicit `--repo`/`-R` flag (a malformed one
 * is refused as unscopable), and the head of an allowed `git/refs/heads/<head>` endpoint — so the
 * grant check sees the real target rather than the repository the caller declares.
 */
export function ghRequestScope(argv: readonly string[], thisRepository?: string): { ok: true; scope: GhRequestScope } | { ok: false; message: string } {
  if (argv.length === 0) return { ok: false, message: 'gh needs at least one argument' }
  const repository = repositoryFlagOf(argv)
  if (repository === 'invalid') return { ok: false, message: 'gh names a repository that is not owner/name' }
  const [group] = argv
  if (group === 'api') {
    // `gh api` also accepts a leading slash on an endpoint ("/repos/..."), which the K-11.2 allowlist
    // refuses; normalizing here as well keeps the derived scope right for every accepted spelling,
    // so a form the allowlist ever admits cannot slip through as an empty (unscoped) repository.
    const raw = ghApiPositionals(argv.slice(1))[0] ?? ''
    const endpoint = raw.replace(/^\/+/, '')
    const match = /^repos\/([^/%\\]+)\/([^/%\\]+)(?:\/|$)/.exec(endpoint)
    if (match) {
      const path = endpoint.split('?')[0] ?? ''
      const head = /^repos\/[^/%\\]+\/[^/%\\]+\/git\/refs\/heads\/(.+)$/.exec(path)
      return { ok: true, scope: { repository: `${match[1]}/${match[2]}`, ...head ? { head: head[1]!.startsWith('refs/heads/') ? head[1]! : `refs/heads/${head[1]}` } : {} } }
    }
    return { ok: true, scope: {} }
  }
  // Every command the allowlist admits after this point operates on the commit repository when it names
  // none (\`GH_REPO\` in the container), so the grant's repository covers it even though this derivation
  // reports no explicit target; a command that would not is kept off the allowlist.
  return { ok: true, scope: repository === undefined ? {} : { repository } }
}

/** The repository a `gh` argv names explicitly, `undefined` when it names none, `'invalid'` when it is malformed. */
function repositoryFlagOf(argv: readonly string[]): string | undefined | 'invalid' {
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    const value = argument === '--repo' || argument === '-R' ? argv[index + 1]
      : argument.startsWith('--repo=') ? argument.slice('--repo='.length)
      : undefined
    if (value === undefined) continue
    return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) ? value : 'invalid'
  }
  return undefined
}

/** The repository, pull request and comment a review comment reply endpoint names (`repos/<o>/<n>/pulls/<p>/comments/<c>/replies`). */
export function reviewReplyEndpoint(argv: readonly string[]): { repository: string; pullNumber: number; commentId: string } | undefined {
  const endpoint = ghApiPositionals(argv[0] === 'api' ? argv.slice(1) : argv)[0] ?? ''
  const match = /^repos\/([^/%\\]+)\/([^/%\\]+)\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(endpoint.replace(/^\/+/, ''))
  if (!match) return undefined
  return { repository: `${match[1]}/${match[2]}`, pullNumber: Number(match[3]), commentId: match[4]! }
}

/** Validates a `lark-cli` argv. Feishu is unverified for the current deployment (O-C4). */
export function validateLarkArgv(argv: readonly string[]): void {
  assertArgvShape(argv)
  if (argv[0] !== 'im' && argv[0] !== 'api') throw new SandboxCommandError('lark_operation_refused', `lark-cli ${argv[0] ?? ''} is not allowed`)
}

export interface SandboxCliOptions {
  repository: string
  ghCli: string
  larkCli?: string
  /** Host home holding the CLI configuration (never a broker temp dir). */
  hostHome: string
  ghConfigDir?: string
  /** Host-owned empty working directory, outside every Assignment directory. */
  cwd: string
  run?: HostCommandRunner
}

/** Parses the pull request a host `gh pr view` answered with. */
export function parsePullRequestView(stdout: string): { number: number; headRefName: string } | undefined {
  let value: unknown
  try { value = JSON.parse(stdout) } catch { return undefined }
  if (typeof value !== 'object' || value === null) return undefined
  const { number, headRefName, isCrossRepository } = value as Record<string, unknown>
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0 || typeof headRefName !== 'string' || headRefName === '') return undefined
  // A head branch name alone cannot identify a branch in another fork, so a cross-repository head is
  // not evidence about this repository and is refused.
  if (isCrossRepository === true) return undefined
  return { number, headRefName }
}

/** Runs host `gh` and `lark-cli` for one Assignment under the broker's sanitized environment. */
export class SandboxClis {
  private readonly run: HostCommandRunner
  constructor(private readonly options: SandboxCliOptions) {
    this.run = options.run ?? runHostCommand
  }

  /**
   * Runs one `gh` command. Every GraphQL request is already refused by the allowlist, and a review reply
   * endpoint must name the grant's repository, so nothing reaches the host CLI unvalidated.
   */
  async runGh(argv: readonly string[], stdin = '', scope?: { head?: string }): Promise<HostCommandResult> {
    validateGhArgv(argv, this.options.repository)
    const reply = reviewReplyEndpoint(argv)
    if (reply !== undefined && reply.repository.toLowerCase() !== this.options.repository.toLowerCase())
      throw new SandboxCommandError('gh_operation_refused', `the review reply endpoint ${reply.repository} is outside the grant's repository`)
    return this.run([this.options.ghCli, ...argv], {
      cwd: this.options.cwd,
      env: hostCliEnvironment({ home: this.options.hostHome, repository: this.options.repository,
        ...this.options.ghConfigDir ? { ghConfigDir: this.options.ghConfigDir } : {}, path: HOST_PATH }),
      stdin,
    })
  }

  /**
   * The target of the broker's one review-thread operation (#153): the deployment's own `gh`, the grant's repository and
   * the Ticket's head, with every child under the host CLI's sanitized environment. `undefined` when that environment
   * cannot be built, which disables the operation rather than running it with an inherited one.
   */
  reviewThreadTarget(head: string): ReviewThreadTarget | undefined {
    let env: Record<string, string>
    try {
      env = hostCliEnvironment({ home: this.options.hostHome, repository: this.options.repository,
        ...this.options.ghConfigDir ? { ghConfigDir: this.options.ghConfigDir } : {}, path: HOST_PATH })
    } catch { return undefined }
    return { ghCli: this.options.ghCli, repository: this.options.repository, head,
      run: argv => this.run([this.options.ghCli, ...argv], { cwd: this.options.cwd, env }) }
  }

  async runLark(argv: readonly string[], stdin = ''): Promise<HostCommandResult> {
    if (!this.options.larkCli) throw new SandboxCommandError('lark_unavailable', 'This deployment has no Feishu bot; lark-cli is unavailable')
    validateLarkArgv(argv)
    return this.run([this.options.larkCli, ...argv], {
      cwd: this.options.cwd,
      env: hostCliEnvironment({ home: this.options.hostHome, path: HOST_PATH }), stdin,
    })
  }
}
