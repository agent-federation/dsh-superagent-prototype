/**
 * In-container Worker CLI clients for U16-C (gh, lark-cli and git).
 *
 * The U15 image installs this module as the `gh`, `lark-cli` and `git` command
 * wrappers. `gh` and `lark-cli` send one allowlisted broker request each; `git`
 * runs locally and intercepts only `fetch` and `push`:
 * - `git fetch` asks the broker to refresh the Assignment mirror, then fetches
 *   from the read-only mirror mount;
 * - `git push` asks the broker to refresh the mirror, creates a bundle of the
 *   current ticket branch (excluding mirror tips the clone holds), sends the
 *   bundle bytes over the broker socket, and reports the broker's push result.
 *   A `bundle_invalid` refusal is retried once against a refreshed mirror.
 * Every other git command runs the real image Git unchanged.
 *
 * A shallow prepare clone, or a broker restarted with an empty mirror, must still
 * produce a push the broker can import. A checkout that is not shallow sends a
 * thin bundle excluding only the mirror tips (never its own unpublished commits);
 * a shallow checkout sends a complete bundle, because Git then records its boundary
 * commit as a prerequisite without a shallow-boundary list, and the broker must never
 * have to supply a commit its mirror might not hold.
 */
import { spawn } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { brokerRequest } from './client.ts'
import { MAX_BUNDLE_BYTES, MAX_BUNDLE_HEADER_BYTES, MAX_BUNDLE_PREREQUISITES, parseBundleHeader } from './bundle.ts'
import { CAPABILITY_PATH } from './layout.ts'
import { PROTOCOL_VERSION, requestNonce, type BrokerRequestEnvelope, type BrokerResponse, type RequestScope } from './protocol.ts'

export const DEFAULT_BROKER_SOCKET = '/run/dsh-broker/broker.sock'
export const DEFAULT_CAPABILITY_PATH = CAPABILITY_PATH
export const DEFAULT_MIRROR_PATH = '/run/dsh-git/origin.git'
export const DEFAULT_REAL_GIT = '/usr/bin/git'
export const DEFAULT_MAX_STDIN_BYTES = 1024 * 1024

/** The Worker CLI could not read its capability or run a local Git command. */
export class WorkerCliError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'WorkerCliError'
  }
}

export interface GitResult { code: number; stdout: string; stderr: string }

export interface WorkerCliOptions {
  socketPath?: string
  capabilityPath?: string
  bindingPath?: string
  mirrorPath?: string
  realGit?: string
  tempRoot?: string
  maxStdinBytes?: number
  /** Test hooks. */
  request?: typeof brokerRequest
  runGit?: (argv: string[], binary: string) => Promise<GitResult>
  readCapability?: () => string
  readBinding?: () => string
  readStdin?: () => Buffer
  writeStdout?: (text: string) => void
  writeStderr?: (text: string) => void
  timeoutMs?: number
}

interface ResolvedCli {
  socketPath: string
  capabilityPath: string
  bindingPath: string
  mirrorPath: string
  realGit: string
  tempRoot: string
  maxStdinBytes: number
  request: typeof brokerRequest
  runGit: (argv: string[], binary: string) => Promise<GitResult>
  readStdin: () => Buffer
  writeStdout: (text: string) => void
  writeStderr: (text: string) => void
  timeoutMs: number
}

const resolveOptions = (options: WorkerCliOptions): ResolvedCli => ({
  socketPath: options.socketPath ?? process.env.DSH_BROKER_SOCKET ?? DEFAULT_BROKER_SOCKET,
  capabilityPath: options.capabilityPath ?? process.env.DSH_BROKER_CAPABILITY ?? DEFAULT_CAPABILITY_PATH,
  // The binding is the credential file's second line, so it defaults to the capability file itself.
  bindingPath: options.bindingPath ?? process.env.DSH_BROKER_BINDING ?? options.capabilityPath ?? process.env.DSH_BROKER_CAPABILITY ?? DEFAULT_CAPABILITY_PATH,
  mirrorPath: options.mirrorPath ?? process.env.DSH_BROKER_MIRROR ?? DEFAULT_MIRROR_PATH,
  realGit: options.realGit ?? process.env.DSH_REAL_GIT ?? DEFAULT_REAL_GIT,
  tempRoot: options.tempRoot ?? tmpdir(),
  maxStdinBytes: options.maxStdinBytes ?? DEFAULT_MAX_STDIN_BYTES,
  request: options.request ?? brokerRequest,
  runGit: options.runGit ?? runRealGit,
  readStdin: options.readStdin ?? (() => {
    try {
      if (process.stdin.isTTY) return Buffer.alloc(0)
      return readFileSync(0)
    } catch {
      return Buffer.alloc(0)
    }
  }),
  writeStdout: options.writeStdout ?? ((text: string) => { process.stdout.write(text) }),
  writeStderr: options.writeStderr ?? ((text: string) => { process.stderr.write(text) }),
  timeoutMs: options.timeoutMs ?? 180_000,
})

/** Largest stdout/stderr retained by the in-container Git client (bytes). */
export const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024

/** Runs a real Git command inside the container and collects bounded output. */
export function runRealGit(argv: string[], binary = DEFAULT_REAL_GIT, maxBytes = MAX_GIT_OUTPUT_BYTES): Promise<GitResult> {
  return new Promise(resolve => {
    const child = spawn(binary, argv, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    const collect = (current: string, chunk: string): string => current.length >= maxBytes
      ? current
      : current + chunk.slice(0, maxBytes - current.length)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout = collect(stdout, chunk) })
    child.stderr.on('data', (chunk: string) => { stderr = collect(stderr, chunk) })
    child.on('error', error => resolve({ code: 127, stdout, stderr: `${stderr}${String(error)}` }))
    child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

/**
 * The credential file's two lines: the capability, then the non-secret binding the broker compares the
 * request with. A file with only a capability line still yields that capability; the CLI then refuses
 * to build a request because it has no binding to send, rather than sending one the broker cannot check.
 */
export function credentialLines(text: string): { capability: string; binding: string | undefined } {
  const [first = '', ...rest] = text.split('\n').map(line => line.trim()).filter(line => line.length > 0)
  return { capability: first, binding: rest.length > 0 ? rest.join('') : undefined }
}

/** Reads the per-Assignment capability (the first line of its credential file in the container tmpfs). */
export function readWorkerCapability(capabilityPath: string): string {
  let token: string
  try {
    token = credentialLines(readFileSync(capabilityPath, 'utf8')).capability
  } catch (error) {
    throw new WorkerCliError('capability_unavailable', `Cannot read the Assignment capability at ${capabilityPath}: ${String(error)}`)
  }
  if (token.length === 0 || token.length > 4096) throw new WorkerCliError('capability_unavailable', 'The Assignment capability is empty or malformed')
  return token
}

/** Reads the binding from the second line of the credential file next to the capability. */
export function readWorkerBindingFile(credentialPath: string): WorkerBinding {
  let text: string
  try {
    text = readFileSync(credentialPath, 'utf8')
  } catch (error) {
    throw new WorkerCliError('binding_unavailable', `Cannot read the Assignment binding at ${credentialPath}: ${String(error)}`)
  }
  const binding = credentialLines(text).binding
  if (binding === undefined) throw new WorkerCliError('binding_unavailable', 'The credential file carries no Assignment binding')
  return parseWorkerBinding(binding)
}

/** The capability and binding every request carries. */
interface WorkerCredential { capability: string; binding: WorkerBinding }

const credentialOf = (cli: ResolvedCli, options: WorkerCliOptions): WorkerCredential => ({
  capability: options.readCapability ? options.readCapability() : readWorkerCapability(cli.capabilityPath),
  binding: options.readBinding ? parseWorkerBinding(options.readBinding()) : readWorkerBindingFile(cli.bindingPath),
})

/** Builds the v2 request envelope: the claim the broker compares with its derived authority. */
function envelopeOf(credential: WorkerCredential, scope: RequestScope): BrokerRequestEnvelope {
  return {
    v: PROTOCOL_VERSION,
    capability: credential.capability,
    peer: credential.binding.peer,
    ticket: credential.binding.ticket,
    assignment: credential.binding.assignment,
    grant: credential.binding.grant,
    nonce: requestNonce(),
    scope,
  }
}

/** Writes a broker or Git result's output to the Worker's stdout and stderr, when it has any. */
function emit(cli: ResolvedCli, result: { stdout?: string | null; stderr?: string | null }): void {
  if (result.stdout) cli.writeStdout(result.stdout)
  if (result.stderr) cli.writeStderr(result.stderr)
}

function reportBrokerFailure(cli: ResolvedCli, response: { error?: { code: string; message: string } }): number {
  cli.writeStderr(`dsh-broker: ${response.error?.code ?? 'broker_error'}: ${response.error?.message ?? 'the broker refused the operation'}\n`)
  return 1
}

/** Runs one `gh` command through the broker allowlist. */
export async function runWorkerGh(argv: string[], options: WorkerCliOptions = {}): Promise<number> {
  return runWorkerCli('gh', argv, options)
}

/** Runs one `lark-cli` command through the broker allowlist. */
export async function runWorkerLark(argv: string[], options: WorkerCliOptions = {}): Promise<number> {
  return runWorkerCli('lark', argv, options)
}

/**
 * Sends one allowlisted `gh` or `lark` command to the broker with its stdin, and prints what it answered.
 * The Worker's input is bounded here, before any bytes cross the socket.
 */
async function runWorkerCli(op: 'gh' | 'lark', argv: string[], options: WorkerCliOptions): Promise<number> {
  const cli = resolveOptions(options)
  const credential = credentialOf(cli, options)
  const stdin = cli.readStdin()
  let requestArgv = argv
  let payload = stdin
  if (op === 'gh') {
    try {
      const materialized = materializeGhFileArgs(argv, stdin)
      requestArgv = materialized.argv
      payload = materialized.stdin
    } catch (error) {
      cli.writeStderr(`dsh-broker: ${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  if (payload.length > cli.maxStdinBytes) {
    cli.writeStderr(`dsh-broker: the input is ${payload.length} bytes, above the ${cli.maxStdinBytes} byte limit\n`)
    return 1
  }
  const response = await cli.request({ socketPath: cli.socketPath, timeoutMs: cli.timeoutMs },
    { ...envelopeOf(credential, scopeFor(op, requestArgv, credential.binding)), op, argv: requestArgv, ...payload.length > 0 ? { stdinBytes: payload.length } : {} },
    payload.length > 0 ? payload : undefined)
  if (!response.ok) return reportBrokerFailure(cli, response)
  emit(cli, response)
  return response.exitCode ?? 0
}

/**
 * The K-11.1 binding the container's broker calls carry (ADR §6.2.1): the caller principal, the
 * Ticket/Assignment identity and generations, the grant this container was started with, and the
 * scope its credential file licenses. The broker checks all of it against the operator's current
 * authority on every request; carrying it is not itself evidence of anything.
 */
export interface WorkerBinding {
  peer: { kind: 'worker'; instanceId: string; accountId: string }
  ticket: { ticketId: string; ticketGeneration: number }
  assignment: { assignmentId: string; assignmentGeneration: number }
  grant: { grantId: string; grantGeneration: number; role: 'worker-tool' }
  /** The refs the Assignment's mirror may carry; a fetch request echoes the refs it reads. */
  fetchRefs: string[]
  /** The heads the grant lets `gh` reach (`git/refs/heads/<head>` endpoints). */
  ghRefHeads: string[]
  /** The connector destinations the grant lets `lark-cli` reach. */
  destinations: ('im' | 'api')[]
}

/** Shape of the non-secret binding file (mode 0400) delivered next to the capability. */
export interface WorkerBindingFile {
  v: 1
  ticketId: string
  ticketGeneration: number
  assignmentId: string
  assignmentGeneration: number
  accountId: string
  instanceId: string
  grantId: string
  grantGeneration: number
  fetchRefs?: string[]
  ghRefHeads?: string[]
  destinations?: string[]
}

const BINDING_ID = /^[A-Za-z0-9_.:@-]{1,128}$/

/**
 * Parses the binding file. Anything malformed or incomplete fails closed: the CLI then refuses to
 * build a request instead of sending one whose binding the broker would have to guess.
 */
export function parseWorkerBinding(text: string): WorkerBinding {
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new WorkerCliError('binding_unavailable', 'The Assignment binding is not valid JSON') }
  const record = (typeof value === 'object' && value !== null ? value : {}) as Partial<WorkerBindingFile>
  const id = (candidate: unknown): candidate is string => typeof candidate === 'string' && BINDING_ID.test(candidate)
  const generation = (candidate: unknown): candidate is number => typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 1
  if (record.v !== 1 || !id(record.ticketId) || !generation(record.ticketGeneration) || !id(record.assignmentId)
    || !generation(record.assignmentGeneration) || !id(record.accountId) || !id(record.instanceId) || !id(record.grantId) || !generation(record.grantGeneration))
    throw new WorkerCliError('binding_unavailable', 'The Assignment binding is incomplete')
  const refs = (candidate: unknown): string[] => Array.isArray(candidate)
    ? candidate.filter((ref): ref is string => typeof ref === 'string' && ref.startsWith('refs/')).slice(0, 64)
    : []
  return {
    peer: { kind: 'worker', instanceId: record.instanceId!, accountId: record.accountId },
    ticket: { ticketId: record.ticketId, ticketGeneration: record.ticketGeneration },
    assignment: { assignmentId: record.assignmentId, assignmentGeneration: record.assignmentGeneration },
    grant: { grantId: record.grantId, grantGeneration: record.grantGeneration, role: 'worker-tool' },
    fetchRefs: refs(record.fetchRefs),
    ghRefHeads: refs(record.ghRefHeads),
    destinations: Array.isArray(record.destinations)
      ? record.destinations.filter((destination): destination is 'im' | 'api' => destination === 'im' || destination === 'api')
      : [],
  }
}

/** The scope a `gh` argv declares for the grant: the repository it names and the head it pushes to. */
export function ghScopeOf(argv: readonly string[]): { repository?: string; head?: string } {
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    if (argument.includes('github.com/')) {
      const match = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(argument)
      if (match) return { repository: match[1]! }
    }
    const value = argument === '--repo' || argument === '-R' ? argv[index + 1] : argument.startsWith('--repo=') ? argument.slice(7) : undefined
    if (value !== undefined) return { repository: value }
    // `gh api` accepts "/repos/..." too; declare the same repository the broker will derive.
    const endpoint = argument.replace(/^\/+/, '')
    if (endpoint.startsWith('repos/')) {
      const match = /^repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(endpoint)
      if (match) return { repository: match[1]! }
    }
  }
  return {}
}


/** Arguments `gh` resolves against the Worker's filesystem; the broker resolves paths on the host instead. */
const GH_FILE_ARGUMENTS = ['--body-file', '--notes-file', '--input'] as const

/**
 * Read every file-valued `gh` argument inside the Worker and send its bytes as stdin with `-`.
 *
 * The broker runs `gh` on the host, so a path such as `/tmp/pr-body.md` names a different file there. Reading it
 * in the Worker keeps a stale host file out of the command and makes the path the caller wrote mean what it says.
 * A missing file is refused instead of being passed through: passing it on would let the host silently read a
 * different file at the same path.
 */
function materializeGhFileArgs(argv: readonly string[], stdin: Buffer): { argv: string[]; stdin: Buffer } {
  const result = [...argv]
  let fileContent: Buffer | undefined
  let hasFileArgument = false
  const readFile = (path: string): Buffer => {
    try {
      return readFileSync(path)
    } catch (error) {
      throw new WorkerCliError('gh_file_unreadable', `cannot read ${path} in the Worker: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  for (let index = 0; index < result.length; index++) {
    const argument = result[index]!
    const flag = GH_FILE_ARGUMENTS.find(candidate => argument === candidate || argument.startsWith(`${candidate}=`))
    if (flag === undefined) continue
    const isEqualsForm = argument.startsWith(`${flag}=`)
    const path = isEqualsForm ? argument.slice(flag.length + 1) : result[index + 1]
    if (path === undefined) throw new WorkerCliError('gh_file_argument_missing', `${flag} needs a file path or -`)
    if (hasFileArgument) throw new WorkerCliError('gh_file_argument_ambiguous', 'pass at most one file-valued gh argument')
    hasFileArgument = true
    if (path === '-') continue
    if (isEqualsForm) result[index] = `${flag}=-`
    else result[index + 1] = '-'
    fileContent = readFile(path)
  }
  if (fileContent !== undefined && stdin.length > 0) {
    throw new WorkerCliError('gh_file_argument_ambiguous', 'a file-valued gh argument cannot be combined with piped stdin')
  }
  return { argv: result, stdin: fileContent ?? stdin }
}

/** Parses `--force-with-lease=<ref>:<expected>` into a normalized lease. */
export function parseLeaseFlag(args: readonly string[]): { ref: string; expected: string } | undefined {
  for (const arg of args) {
    if (arg === '--force-with-lease')
      throw new WorkerCliError('lease_mismatch', 'Bare --force-with-lease is not supported; use --force-with-lease=<branch>:<expected>')
    if (!arg.startsWith('--force-with-lease=')) continue
    const value = arg.slice('--force-with-lease='.length)
    const colon = value.indexOf(':')
    const rawRef = colon === -1 ? value : value.slice(0, colon)
    const expected = colon === -1 ? '' : value.slice(colon + 1)
    if (rawRef.length === 0) throw new WorkerCliError('lease_mismatch', 'The --force-with-lease ref is empty')
    const ref = rawRef.startsWith('refs/') ? rawRef : `refs/heads/${rawRef}`
    if (!/^refs\/heads\/[^\s]+$/.test(ref) || !/^([0-9a-f]{40})?$/.test(expected))
      throw new WorkerCliError('lease_mismatch', 'The --force-with-lease value is malformed')
    return { ref, expected }
  }
  return undefined
}

/** Extracts the branch name a push targets from its positional arguments, defaulting to the current branch. */
export function pushBranchOf(args: readonly string[], currentBranch: string): string {
  const positionals = args.filter(arg => !arg.startsWith('-'))
  // Positional args may be `origin` alone (push current branch) or `origin <refspec>`.
  const refspec = positionals.length >= 2 ? positionals[1] : positionals.length === 1 && positionals[0] !== 'origin' ? positionals[0] : undefined
  if (refspec === undefined) return currentBranch
  const destination = refspec.includes(':') ? refspec.slice(refspec.indexOf(':') + 1) : refspec
  return destination.replace(/^refs\/heads\//, '')
}

/**
 * Runs a git command. `fetch` refreshes the broker mirror and fetches from the read-only
 * mirror mount; `push` sends a bundle of the current branch through the broker; every
 * other command runs the real image Git.
 */
export async function runWorkerGit(argv: string[], options: WorkerCliOptions = {}): Promise<number> {
  const cli = resolveOptions(options)
  const [subcommand, ...rest] = argv
  if (subcommand === 'fetch') return runWorkerGitFetch(cli, rest, options)
  if (subcommand === 'push') return runWorkerGitPush(cli, rest, options)
  const result = await cli.runGit(argv, cli.realGit)
  emit(cli, result)
  return result.code
}

/** The declared scope of one request: the repository, refs, head and destination the payload touches. */
export function scopeFor(op: 'gh' | 'lark' | 'git.fetch' | 'review.thread', argv: readonly string[], binding: WorkerBinding): RequestScope {
  if (op === 'lark') return { destination: argv[0] }
  if (op === 'git.fetch') return { refs: [...binding.fetchRefs] }
  // A review-thread request names no repository, ref or destination: the broker binds it to the grant itself.
  if (op === 'review.thread') return {}
  return ghScopeOf(argv)
}


async function runWorkerGitFetch(cli: ResolvedCli, rest: string[], options: WorkerCliOptions): Promise<number> {
  const credential = credentialOf(cli, options)
  const refs = credential.binding.fetchRefs
  const response = await cli.request({ socketPath: cli.socketPath, timeoutMs: cli.timeoutMs },
    { ...envelopeOf(credential, { refs }), op: 'git.fetch', refs: [...refs] })
  if (!response.ok) return reportBrokerFailure(cli, response)
  const positionals = rest.filter(arg => !arg.startsWith('-'))
  const refspecs = positionals.slice(1)
  const fetchArgs = ['fetch', '--no-tags', ...rest.filter(arg => arg.startsWith('-') && arg !== '--tags'), cli.mirrorPath,
    ...refspecs.length > 0 ? refspecs : ['+refs/heads/*:refs/remotes/origin/*']]
  const result = await cli.runGit(fetchArgs, cli.realGit)
  emit(cli, result)
  return result.code
}

/** How often a push sends a bundle, retrying once after the broker refuses it as `bundle_invalid`. */
export const PUSH_ATTEMPTS = 2

/** One push attempt's bundle file, written into the client's temporary directory. */
export interface PushBundle { path: string }

/**
 * Tips are taken from refs the repository actually publishes. Local-only refs (backups, notes, stashes,
 * bisect and replace refs) are skipped: excluding one of them could drop commits the push must carry.
 */
export function publishedTips(showRef: string): string[] {
  const tips: string[] = []
  for (const line of showRef.split('\n')) {
    const [oid = '', ref = ''] = line.split(' ')
    if (!/^[0-9a-f]{40}$/.test(oid) || ref === '') continue
    if (ref.startsWith('refs/original/') || ref.startsWith('refs/rewritten/')) continue
    if (ref.startsWith('refs/notes/') || ref.startsWith('refs/stash') || ref.startsWith('refs/bisect/') || ref.startsWith('refs/replace/')) continue
    if (!tips.includes(oid)) tips.push(oid)
  }
  return tips
}

async function runWorkerGitPush(cli: ResolvedCli, rest: string[], options: WorkerCliOptions): Promise<number> {
  if (rest.includes('--force') || rest.includes('-f')) {
    cli.writeStderr('dsh-broker: bare --force is not allowed; use --force-with-lease=<branch>:<expected>\n')
    return 1
  }
  if (rest.includes('--dry-run') || rest.includes('-n')) {
    cli.writeStderr('dsh-broker: --dry-run is not supported in the Worker sandbox\n')
    return 1
  }
  let lease: { ref: string; expected: string } | undefined
  try {
    lease = parseLeaseFlag(rest)
  } catch (error) {
    cli.writeStderr(`dsh-broker: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  const current = await cli.runGit(['symbolic-ref', '--short', 'HEAD'], cli.realGit)
  if (current.code !== 0 || current.stdout.trim() === '') {
    cli.writeStderr(`dsh-broker: cannot push from a detached HEAD\n${current.stderr}`)
    return 1
  }
  const currentBranch = current.stdout.trim()
  const branch = pushBranchOf(rest, currentBranch)
  if (branch !== currentBranch) {
    cli.writeStderr(`dsh-broker: only the current branch (${currentBranch}) can be pushed in the Worker sandbox, not ${branch}\n`)
    return 1
  }
  const ref = `refs/heads/${branch}`
  if (lease && lease.ref !== ref) {
    cli.writeStderr(`dsh-broker: the lease ref ${lease.ref} differs from the pushed branch ${ref}\n`)
    return 1
  }
  const credential = credentialOf(cli, options)
  const pushed = [ref]
  const temp = mkdtempSync(join(cli.tempRoot, 'dsh-push-'))
  try {
    // A bundle can be thin only against commits the broker already holds, which are the mirror's tips.
    // A restarted broker may still have an empty or absent mirror, so the mirror is refreshed before every
    // attempt, including the retry after a refusal; the request is served from the broker's own data.
    // Every refresh declares one scope: the refs this push writes. A push names exactly those and nothing
    // else, so the same grant must cover what refreshed the mirror and what the mirror then accepts.
    const refresh = () => cli.request({ socketPath: cli.socketPath, timeoutMs: cli.timeoutMs },
      { ...envelopeOf(credential, { refs: credential.binding.fetchRefs.filter(ref => pushed.includes(ref)) }), op: 'git.fetch',
        refs: credential.binding.fetchRefs.filter(ref => pushed.includes(ref)) })
    const refreshed = async () => {
      const again = await refresh()
      if (!again.ok) reportBrokerFailure(cli, again)
      return again.ok
    }
    if (!await refreshed()) return 1
    for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt++) {
      const bundle = await bundleForPush(cli, temp, ref, attempt)
      if ('problem' in bundle) {
        // A bundle Git refuses here is refused for what this attempt asked of it: a mirror tip it could not
        // exclude in a list Git caps, or a complete bundle too large. The next attempt refreshes the mirror
        // and builds the bundle again from it, exactly as after a `bundle_invalid` refusal.
        if (attempt < PUSH_ATTEMPTS) {
          if (!await refreshed()) return 1
          cli.writeStderr(`dsh-broker: ${bundle.problem}; retrying after refreshing the mirror\n`)
          continue
        }
        cli.writeStderr(`dsh-broker: ${bundle.problem}\n`)
        return 1
      }
      const response = await sendBundle(cli, bundle, credential, { refspecs: [{ src: ref, dst: ref }], ...lease ? { lease } : {} })
      if (response.ok) {
        emit(cli, response)
        return response.exitCode ?? 0
      }
      // `bundle_invalid` means the broker could not build on the bundle's prerequisites, which includes a
      // mirror that changed between this clone's refresh and the push. The next attempt refreshes the mirror
      // again and rebuilds the bundle from it; every other refusal is reported as it is.
      if (attempt < PUSH_ATTEMPTS && response.error?.code === 'bundle_invalid') {
        if (!await refreshed()) return 1
        cli.writeStderr(`dsh-broker: the broker refused the push bundle (${response.error.message}); retrying after refreshing the mirror\n`)
        continue
      }
      return reportBrokerFailure(cli, response)
    }
    return 1
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

/** Sends one built bundle to the broker, refusing it here when it exceeds the broker's byte limit. */
async function sendBundle(cli: ResolvedCli, bundle: PushBundle, credential: WorkerCredential,
  request: { refspecs: { src: string; dst: string }[]; lease?: { ref: string; expected: string } }): Promise<BrokerResponse> {
  const stats = statSync(bundle.path)
  if (stats.size > MAX_BUNDLE_BYTES)
    return { ok: false, error: { code: 'bundle_too_large', message: `The push bundle is ${stats.size} bytes, above the ${MAX_BUNDLE_BYTES} byte limit` } }
  const bytes = readFileSync(bundle.path)
  return cli.request({ socketPath: cli.socketPath, timeoutMs: cli.timeoutMs },
    { ...envelopeOf(credential, { refs: request.refspecs.map(refspec => refspec.dst) }), op: 'git.push',
      refspecs: request.refspecs, ...request.lease ? { lease: request.lease } : {}, bundleBytes: bytes.length }, bytes)
}

/**
 * The commits a bundle names as prerequisites, or `undefined` when its header cannot be read. `git bundle
 * list-heads` prints only the refs, so the header itself is parsed: it leads the file, and a header larger than
 * the bounded read is one Git would refuse here anyway. `undefined` means "not established", never "none": a
 * caller that could not read the header must not treat the bundle as lacking prerequisites.
 */
export function bundlePrerequisites(path: string): string[] | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(MAX_BUNDLE_HEADER_BYTES)
    const read = readSync(fd, buffer, 0, buffer.length, 0)
    return parseBundleHeader(buffer.subarray(0, read)).prerequisites
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

const nothingToPush = (ref: string): { problem: string } => ({ problem: `nothing to push: the broker already holds everything ${ref} adds` })

/**
 * Builds one push attempt's bundle for `ref`.
 *
 * A checkout that is not shallow sends a thin bundle excluding the mirror's tips. A shallow checkout sends a
 * complete bundle: `git bundle create` records the checkout's boundary commit as a prerequisite without a
 * trailing shallow-boundary list, which leaves the broker walking into a boundary whose parent no repository
 * holds unless its mirror first supplies that commit. A complete bundle names no prerequisite, so it needs
 * nothing from a mirror that may be empty after a restart, or that may not hold the boundary commit at all
 * once the base branch moved on.
 *
 * The commits this checkout publishes are excluded from a thin bundle too, unless that makes the bundle
 * unbuildable, which happens when a local-only commit or a rewrite makes published history part of what
 * must be sent; that case keeps it and lets the broker's object limit decide.
 */
export async function bundleForPush(cli: ResolvedCli, temp: string, ref: string, attempt: number): Promise<PushBundle | { problem: string }> {
  const shallow = await cli.runGit(['rev-parse', '--is-shallow-repository'], cli.realGit)
  const path = join(temp, `push-${attempt}.bundle`)
  // Only a checkout Git proves not to be shallow may send a thin bundle. A failed query, or any answer other
  // than `true` or `false`, leaves the depth unknown, and unknown depth is not read as "not shallow": the
  // complete bundle needs no prerequisite, so it is correct for either depth and is what such a checkout sends.
  const depth = shallow.code === 0 ? shallow.stdout.trim() : ''
  if (depth === 'true') return completeBundle(cli, path, ref)
  if (depth !== 'false') {
    // A bundle this checkout has nothing to add to is still the answer here: the failed query only means the
    // push was not sent as the thin bundle a proven non-shallow checkout may send.
    const complete = await completeBundle(cli, path, ref)
    if ('problem' in complete) return complete
    cli.writeStderr(`dsh-broker: cannot read whether the checkout is shallow (${shallow.code === 0 ? `rev-parse said ${JSON.stringify(depth)}` : shallow.stderr.trim() || 'rev-parse failed'}); sending a complete bundle\n`)
    return complete
  }
  const mirror = await cli.runGit(['--git-dir', cli.mirrorPath, 'show-ref'], cli.realGit)
  const mirrorTips = mirror.code === 0 ? publishedTips(mirror.stdout).slice(0, MAX_BUNDLE_PREREQUISITES) : []
  const publishes = await cli.runGit(['for-each-ref', '--format=%(objectname) %(refname)'], cli.realGit)
  const published = publishes.code === 0 ? publishedTips(publishes.stdout).slice(0, MAX_BUNDLE_PREREQUISITES) : []
  // A tip listed twice is one exclusion; repeating it would spend the broker's prerequisite budget twice.
  const create = (file: string, tips: readonly string[]) =>
    cli.runGit(['bundle', 'create', file, ...[...new Set(tips)].map(oid => `^${oid}`), ref], cli.realGit)
  let result = await create(path, [...mirrorTips, ...published])
  if (result.code !== 0 && published.some(oid => !mirrorTips.includes(oid))) {
    const whole = join(temp, `push-${attempt}-whole.bundle`)
    result = await create(whole, mirrorTips)
    if (result.code === 0) return { path: whole }
  }
  if (result.code !== 0) {
    if (/Refusing to create empty bundle/i.test(`${result.stderr}\n${result.stdout}`)) return nothingToPush(ref)
    return { problem: `cannot create the push bundle\n${result.stderr.trim()}` }
  }
  // Excluding the mirror's tips only keeps a bundle small. One that still names a prerequisite grew past
  // `bundle.create.maxPrerequisites` (512 unless configured), and the broker refuses it however many of those
  // commits its mirror holds; the complete bundle is what such a push can send instead. A header this client
  // cannot read is not evidence of "no prerequisites" either: the bundle is not sent untested.
  const prerequisites = bundlePrerequisites(path)
  if (prerequisites === undefined || prerequisites.length > 0) {
    const complete = await completeBundle(cli, path, ref)
    if ('path' in complete) cli.writeStderr(prerequisites === undefined
      ? `dsh-broker: cannot read the push bundle's prerequisites, so ${ref} is sent as a complete bundle\n`
      : `dsh-broker: ${ref} adds history beyond ${MAX_BUNDLE_PREREQUISITES} mirror tips; sending a complete bundle\n`)
    return complete
  }
  return { path }
}

/**
 * Runs `dsh-broker review-thread <task> --pull <n> --comment <id>`, the one review-thread operation (#153).
 * The Worker names a pull request and the root review comment of a thread it wants resolved; the broker
 * derives the pull request's head, the thread and its author from GitHub and mutates nothing else.
 */
export async function runWorkerReviewThread(argv: string[], options: WorkerCliOptions = {}): Promise<number> {
  const cli = resolveOptions(options)
  const credential = credentialOf(cli, options)
  const usage = 'usage: dsh-broker review-thread resolve-thread --pull <number> --comment <root comment id>\n'
  let task: string | undefined, pullNumber: number | undefined, commentId: number | undefined
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!
    const value = (): string => { const next = argv[++index]; if (next === undefined) throw new WorkerCliError('invalid_request', usage); return next }
    if (argument === '--pull') pullNumber = Number(value())
    else if (argument === '--comment') commentId = Number(value())
    else if (argument.startsWith('-')) throw new WorkerCliError('invalid_request', usage)
    else if (task === undefined) task = argument
    else throw new WorkerCliError('invalid_request', usage)
  }
  const positive = (value: number | undefined): value is number => value !== undefined && Number.isInteger(value) && value > 0
  if (task === undefined || !positive(pullNumber) || !positive(commentId))
    throw new WorkerCliError('invalid_request', usage)
  const request = { task, pullNumber, commentId }
  const response = await cli.request({ socketPath: cli.socketPath, timeoutMs: cli.timeoutMs },
    { ...envelopeOf(credential, scopeFor('review.thread', [], credential.binding)), op: 'review.thread', ...request })
  if (!response.ok) return reportBrokerFailure(cli, response)
  // The operation's own decision is printed as JSON, so the caller reads what the host decided rather than an exit
  // status alone: a refusal is an allowed request whose decision was "no", and it is reported as such.
  cli.writeStdout(`${response.stdout ?? ''}\n`)
  return response.exitCode ?? 0
}

/** What one review-thread resolve decided, as the operation itself answers it (#153). */
export interface ReviewThreadResolveResult { code: number; outcome: unknown; stdout: string; stderr: string }

/**
 * Runs one review-thread resolve from the host plane, over the Assignment's own broker socket and with the credential
 * file its container uses (#153). The Executor Session tool calls this instead of reaching GitHub itself, so the
 * request is decided and audited by the same broker as a container's would be.
 */
export async function reviewThreadFromHost(options: WorkerCliOptions, pullNumber: number, commentId: number): Promise<ReviewThreadResolveResult> {
  const cli = resolveOptions(options)
  const credential = credentialOf(cli, options)
  const response = await cli.request({ socketPath: cli.socketPath, timeoutMs: cli.timeoutMs },
    { ...envelopeOf(credential, {}), op: 'review.thread', task: 'resolve-thread', pullNumber, commentId })
  if (!response.ok)
    return { code: 1, outcome: undefined, stdout: '', stderr: `dsh-broker: ${response.error?.code ?? 'broker_error'}: ${response.error?.message ?? 'the broker refused the operation'}\n` }
  let outcome: unknown
  try { outcome = JSON.parse(response.stdout ?? '') } catch { outcome = undefined }
  return { code: response.exitCode ?? 0, outcome, stdout: response.stdout ?? '', stderr: response.stderr ?? '' }
}

/**
 * Creates the complete bundle for `ref` at `path`: the branch and all the history this checkout holds, with
 * no prerequisite for the broker's mirror to supply.
 */
async function completeBundle(cli: ResolvedCli, path: string, ref: string): Promise<PushBundle | { problem: string }> {
  // Whatever a previous attempt left at this path is not the bundle sent: Git removes a failed create's file,
  // and a file this client cannot read must not become the push input if the complete bundle cannot be built.
  rmSync(path, { force: true })
  const result = await cli.runGit(['bundle', 'create', path, ref], cli.realGit)
  if (result.code === 0) return { path }
  if (/Refusing to create empty bundle/i.test(`${result.stderr}\n${result.stdout}`)) return nothingToPush(ref)
  return { problem: `cannot create the push bundle\n${result.stderr.trim()}` }
}

/** CLI entry: `node worker-cli.js <gh|lark|git|review-thread> [args...]`. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [mode, ...rest] = argv
  try {
    if (mode === 'gh') return await runWorkerGh(rest)
    if (mode === 'lark' || mode === 'lark-cli') return await runWorkerLark(rest)
    if (mode === 'git') return await runWorkerGit(rest)
    if (mode === 'review-thread') return await runWorkerReviewThread(rest)
    process.stderr.write(`usage: ${basename(process.argv[1] ?? 'worker-cli.js')} <gh|lark|git|review-thread> [args...]\n`)
    return 2
  } catch (error) {
    process.stderr.write(`dsh-broker: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().then(code => { process.exitCode = code })
}
