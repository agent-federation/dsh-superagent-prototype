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

/** Extracts the GraphQL query string from `gh api graphql -f query=...` arguments. */
function graphqlQuery(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '-f' || arg === '--field' || arg === '-F' || arg === '--raw-field') {
      const value = args[index + 1] ?? ''
      if (value.startsWith('query=')) return value.slice('query='.length)
    } else if (arg.startsWith('query=')) return arg.slice('query='.length)
  }
  return undefined
}

/**
 * Lists the field names called as `name(` in a GraphQL document, ignoring
 * parentheses inside string literals (ordinary and triple-quoted block strings).
 */
/**
 * One GraphQL document as the readers below need it: its code with every line comment (`# ...`) and block
 * comment removed, and its string literals removed from the code while their decoded values are kept.
 *
 * Everything the broker decides about a document reads this form, never the raw text: a comment is not
 * code (a `threadId` in a comment must not be read as one), a string is data (a field name or an
 * argument inside a literal is not code either), and both are single-sourced here so no reader can be
 * fooled by a decoy in one that another skips.
 */
export interface GraphqlDocument {
  /** The document with comments removed and each string literal replaced by `""` (or `""""""` for a block string). */
  code: string
  /** The decoded value of each string literal, in document order. */
  strings: string[]
  /** True when the document has an unterminated string or block comment; such a document is refused. */
  malformed: boolean
}

/** Reads one GraphQL document once, removing comments and string literals so no other reader sees them. */
export function readGraphqlDocument(source: string): GraphqlDocument {
  const strings: string[] = []
  let code = ''
  let malformed = false
  for (let index = 0; index < source.length;) {
    const char = source[index]!
    if (char === '#') {
      // A comment runs to the end of the line and is not part of the code.
      while (index < source.length && source[index] !== '\n') index++
      continue
    }
    if (source.startsWith('"""', index)) {
      const end = source.indexOf('"""', index + 3)
      if (end === -1) { malformed = true; break }
      strings.push(source.slice(index + 3, end))
      code += '""""""'
      index = end + 3
      continue
    }
    if (char === '"') {
      let value = ''
      let closed = false
      index++
      while (index < source.length) {
        const current = source[index]!
        if (current === '\\' && index + 1 < source.length) {
          const escaped = source[index + 1]!
          value += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped
          index += 2
          continue
        }
        if (current === '"') { closed = true; index++; break }
        value += current
        index++
      }
      if (!closed) { malformed = true; break }
      strings.push(value)
      code += '""'
      continue
    }
    code += char
    index++
  }
  return { code, strings, malformed }
}

/** The fields a document calls (a name directly before an argument list), in document order. */
export function graphqlCalledFields(query: string): string[] {
  const { code } = readGraphqlDocument(query)
  const called: string[] = []
  for (let index = 0; index < code.length; index++) {
    if (code[index] !== '(') continue
    let end = index
    while (end > 0 && /\s/.test(code[end - 1]!)) end--
    let nameStart = end
    while (nameStart > 0 && /[A-Za-z0-9_]/.test(code[nameStart - 1]!)) nameStart--
    if (nameStart < end) called.push(code.slice(nameStart, end))
  }
  return called
}

/** The root fields of a GraphQL operation: the names directly in its outermost selection set. */
export function rootFieldsOf(query: string): string[] {
  // Comments and string literals are already gone from `code`, so only braces and names remain to read.
  const { code } = readGraphqlDocument(query)
  const fields: string[] = []
  let depth = 0
  let expectField = false
  for (let index = 0; index < code.length; index++) {
    const char = code[index]!
    if (char === '(') { depth++; expectField = false; continue }
    if (char === ')') { depth--; continue }
    if (char === '{') { depth++; expectField = depth === 1; continue }
    if (char === '}') { depth--; expectField = false; continue }
    if (depth !== 1) continue
    if (/\s/.test(char) || char === ',') { expectField = true; continue }
    if (!expectField || !/[A-Za-z_]/.test(char)) { expectField = false; continue }
    let end = index
    while (end < code.length && /[A-Za-z0-9_]/.test(code[end]!)) end++
    if (code.startsWith('on ', end)) { expectField = false; index = end - 1; continue }
    fields.push(code.slice(index, end))
    expectField = false
    index = end - 1
  }
  return fields
}

export function isReviewThreadMutation(query: string): boolean {
  const document = readGraphqlDocument(query)
  if (document.malformed) return false
  if (!document.code.trimStart().startsWith('mutation')) return false
  // A GraphQL operation names its fields directly in its outermost selection set; arguments and nested
  // selections are other calls. The document must be that one mutation and ask for no other field beside it.
  const roots = rootFieldsOf(query)
  if (roots.length !== 1 || roots[0] !== 'resolveConversationFromComment') return false
  const args = resolveConversationArguments([`-f`, `query=${query}`])
  return args !== undefined && args.replyBound
}

/** Kept for callers that mean the whole review-thread mutation set. */
export const isResolveReviewThreadMutation = (query: string): boolean => isReviewThreadMutation(query)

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
  if (endpoint === 'graphql') {
    const query = graphqlQuery(args)
    // Only a mutation that resolves one review thread is allowed; the thread it names is checked
    // against the repository and the grant's heads before the host CLI runs (see `resolveReviewScope`).
    if (!query || !isReviewThreadMutation(query)) refused('gh api graphql is limited to review-thread resolve mutations')
    return
  }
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
  // `gh graphql` is the same operation as `gh api graphql`; both go through the same review-thread check.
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

/**
 * The review thread and reply a `ResolveConversationFromComment` mutation names.
 *
 * Resolving a thread by its own id would need a GraphQL read whose node id the broker cannot derive
 * from anything it is allowed to read; replying (REST, already allowlisted and repository-pinned)
 * gives the host a reply id, and `ResolveConversationFromComment` resolves the thread of that reply.
 * Both arguments must be that same reply id, so the mutation can only resolve a thread the caller has
 * just answered.
 */
export function resolveConversationArguments(argv: readonly string[]): { threadId: string; replyId: string; replyBound: boolean } | undefined {
  // Called both with the full argv (`api graphql ...`) and with the arguments after `api`.
  const query = graphqlQuery(argv[0] === 'api' ? argv.slice(2) : argv.slice(1))
  if (query === undefined) return undefined
  const document = readGraphqlDocument(query)
  if (document.malformed || !/\bresolveConversationFromComment\s*\(/.test(document.code)) return undefined
  // Both ids must be literal strings of the `input` object itself: a variable (`threadId: $id`) names no
  // reply this host can read, and a comment is not code at all, so neither can supply an id.
  const ids = /\(\s*input\s*:\s*\{\s*threadId\s*:\s*""\s*,\s*replyId\s*:\s*""\s*\}\s*\)/.exec(document.code)
  if (ids === null || document.strings.length !== 2) return undefined
  const [threadId, replyId] = document.strings as [string, string]
  if (!/^[A-Za-z0-9_+/().=-]{1,256}$/.test(threadId) || !/^[A-Za-z0-9_+/().=-]{1,256}$/.test(replyId)) return undefined
  return { threadId, replyId, replyBound: threadId === replyId }
}

/**
 * The reply a GraphQL review-thread mutation resolves, and the repository it declares for it.
 * A GraphQL document carries no reply endpoint, so the caller declares the repository (`--repo` or
 * `repo=`); without one the mutation has no scope and is refused.
 */
export function graphqlReplyOf(argv: readonly string[]): { ok: true; repository: string; replyId: string } | { ok: false; message: string } | undefined {
  const args = resolveConversationArguments(argv)
  if (args === undefined) return undefined
  // A thread id that is not the reply's own id names a thread this request did not answer: the mutation
  // is not the reply-bound form, and only that form can be scoped.
  if (!args.replyBound)
    return { ok: false, message: 'a GraphQL review-thread resolve must name one reply as both its thread and its reply id' }
  const flag = argv.indexOf('--repo')
  const declared = argv.find(argument => argument.startsWith('repo='))?.slice('repo='.length) ?? (flag === -1 ? undefined : argv[flag + 1])
  if (declared === undefined || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(declared))
    return { ok: false, message: 'a GraphQL review-thread resolve must declare the repository of the reply it answers' }
  return { ok: true, repository: declared, replyId: args.replyId }
}

/** The repository, pull request and comment a review comment reply endpoint names (`repos/<o>/<n>/pulls/<p>/comments/<c>/replies`). */
export function reviewReplyEndpoint(argv: readonly string[]): { repository: string; pullNumber: number; commentId: string } | undefined {
  const endpoint = ghApiPositionals(argv[0] === 'api' ? argv.slice(1) : argv)[0] ?? ''
  const match = /^repos\/([^/%\\]+)\/([^/%\\]+)\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(endpoint.replace(/^\/+/, ''))
  if (!match) return undefined
  return { repository: `${match[1]}/${match[2]}`, pullNumber: Number(match[3]), commentId: match[4]! }
}

/** What the host learned about a review thread before a resolve mutation runs. */
export interface ReviewThreadScope { ok: true; number: number; headRefName: string }

/** Validates a `lark-cli` argv. Feishu is unverified for the current deployment (O-C4). */
export function validateLarkArgv(argv: readonly string[]): void {
  assertArgvShape(argv)
  if (argv[0] !== 'im' && argv[0] !== 'api') throw new SandboxCommandError('lark_operation_refused', `lark-cli ${argv[0] ?? ''} is not allowed`)
}

/**
 * Reads what the host can establish about a review reply before a resolve mutation runs: the pull
 * request the reply belongs to, and whether a `git/refs/heads/<head>` endpoint addresses the same one.
 * The host reads it with its own credential and sanitized environment, never the Worker's request.
 */
export type ReviewThreadResolver = (input: { repository: string; pullNumber?: number; commentId: string; head?: string }) =>
  Promise<ReviewThreadScope | { ok: false; message: string }>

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
  /**
   * Checks a review-thread resolve mutation's target against the repository and the grant's heads.
   * It is required: without it, `gh api graphql` review-thread mutations are refused rather than run
   * unchecked.
   */
  reviewThread?: ReviewThreadResolver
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

/** The host's own implementation of {@link ReviewThreadResolver}, over the deployment's `gh`. */
export function hostReviewThreadResolver(cli: Pick<SandboxCliOptions, 'repository' | 'ghCli' | 'hostHome' | 'ghConfigDir' | 'cwd'> & { run?: HostCommandRunner }): ReviewThreadResolver {
  const env = hostCliEnvironment({ home: cli.hostHome, repository: cli.repository,
    ...cli.ghConfigDir ? { ghConfigDir: cli.ghConfigDir } : {}, path: HOST_PATH })
  const run = cli.run ?? runHostCommand
  const read = async (argv: string[]): Promise<unknown> => {
    const result = await run([cli.ghCli, ...argv], { cwd: cli.cwd, env, timeoutMs: 30_000, maxBufferBytes: 64 * 1024 })
    if (result.code !== 0) throw new SandboxCommandError('gh_operation_refused', `the host could not read the review comment: ${result.stderr.trim().slice(0, 300)}`)
    try { return JSON.parse(result.stdout) } catch { throw new SandboxCommandError('gh_operation_refused', 'the host read of the review comment is not valid JSON') }
  }
  return async ({ repository, pullNumber, commentId, head }) => {
    // The reply's own pull request is read from the API, so a GraphQL caller cannot point the check at
    // a pull request of its choosing; a reply endpoint also names one, and the two must agree.
    const comment = await read(['api', `repos/${repository}/pulls/comments/${commentId}`]) as Record<string, unknown> | null
    const found = typeof comment?.pull_request_url === 'string'
      ? Number(/(?:^|\/)pulls\/(\d+)$/.exec(comment.pull_request_url)?.[1])
      : undefined
    if (found === undefined || !Number.isInteger(found) || found <= 0)
      throw new SandboxCommandError('gh_operation_refused', 'the host cannot tell which pull request the review comment belongs to')
    if (pullNumber !== undefined && found !== pullNumber)
      throw new SandboxCommandError('gh_operation_refused', 'the review comment does not belong to the pull request the reply names')
    const view = await read(['pr', 'view', String(found), '--repo', repository, '--json', 'number,headRefName,isCrossRepository'])
    const pull = parsePullRequestView(JSON.stringify(view))
    if (!pull || pull.number !== found) throw new SandboxCommandError('gh_operation_refused', 'the host could not identify the pull request')
    const scope = { number: pull.number, headRefName: pull.headRefName }
    if (head !== undefined) {
      const wanted = head.replace(/^refs\/heads\//, '')
      if (wanted !== scope.headRefName)
        throw new SandboxCommandError('grant_scope', `the review thread would resolve a thread of ${wanted}, outside the grant's heads (${scope.headRefName})`)
    }
    return { ok: true, ...scope }
  }
}

/** Runs host `gh` and `lark-cli` for one Assignment under the broker's sanitized environment. */
export class SandboxClis {
  private readonly run: HostCommandRunner
  private readonly reviewThread: ReviewThreadResolver
  constructor(private readonly options: SandboxCliOptions) {
    this.run = options.run ?? runHostCommand
    this.reviewThread = options.reviewThread ?? hostReviewThreadResolver({ ...options, run: this.run })
  }

  /**
   * Runs one `gh` command. A review-thread resolve mutation first has its target established by the
   * host: the thread's pull request must be the one the reply names, and, when the caller declared a
   * head, it must be the pull request's head — otherwise the mutation is refused before it runs.
   */
  async runGh(argv: readonly string[], stdin = '', scope?: { head?: string }): Promise<HostCommandResult> {
    validateGhArgv(argv, this.options.repository)
    const reply = reviewReplyEndpoint(argv)
    if (reply !== undefined && reply.repository.toLowerCase() !== this.options.repository.toLowerCase())
      throw new SandboxCommandError('gh_operation_refused', `the review reply endpoint ${reply.repository} is outside the grant's repository`)
    // A review-thread resolve is scoped by the reply it answers, wherever it is spelled: as a reply to a
    // review comment, or as a GraphQL mutation whose `--repo` names the repository. GitHub serves that
    // reply's id as the REST comment id, so the target is established from data the host reads, never
    // from the ids the query declares about itself.
    // A review-thread mutation is scoped by the reply it answers; one whose target this host cannot
    // establish is refused here rather than run. Only the reply-bound literal form can be established,
    // so the allowlist is re-checked on the payload that actually reaches the CLI.
    if (argv[0] === 'graphql' || (argv[0] === 'api' && argv[1] === 'graphql')) {
      const query = graphqlQuery(argv[0] === 'api' ? argv.slice(2) : argv.slice(1))
      if (query === undefined || !isReviewThreadMutation(query))
        throw new SandboxCommandError('gh_operation_refused', 'a GraphQL review-thread resolve must name one literal reply as both its thread and its reply id')
    }
    const graphqlReply = reply === undefined ? graphqlReplyOf(argv) : undefined
    if (graphqlReply !== undefined) {
      if (!graphqlReply.ok) throw new SandboxCommandError('gh_operation_refused', graphqlReply.message)
      if (graphqlReply.repository.toLowerCase() !== this.options.repository.toLowerCase())
        throw new SandboxCommandError('gh_operation_refused', `the review reply endpoint ${graphqlReply.repository} is outside the grant's repository`)
      const thread = await this.reviewThread({ repository: graphqlReply.repository, commentId: graphqlReply.replyId,
        ...scope?.head !== undefined ? { head: scope.head } : {} })
      if (!thread.ok) throw new SandboxCommandError('gh_operation_refused', thread.message)
    }
    const resolve = reply === undefined ? undefined : resolveConversationArguments(argv)
    if (resolve !== undefined && reply !== undefined) {
      const thread = await this.reviewThread({ repository: reply.repository, pullNumber: reply.pullNumber, commentId: reply.commentId,
        ...scope?.head !== undefined ? { head: scope.head } : {} })
      if (!thread.ok) throw new SandboxCommandError('gh_operation_refused', thread.message)
    }
    return this.run([this.options.ghCli, ...argv], {
      cwd: this.options.cwd,
      env: hostCliEnvironment({ home: this.options.hostHome, repository: this.options.repository,
        ...this.options.ghConfigDir ? { ghConfigDir: this.options.ghConfigDir } : {}, path: HOST_PATH }),
      stdin,
    })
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
