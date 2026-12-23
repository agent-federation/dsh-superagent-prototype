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
 * produce a push the broker can import. The bundle therefore excludes only the
 * mirror's tips (never the clone's own unpublished commits), and `git bundle
 * create` copies the checkout's shallow boundary into the bundle so the broker
 * knows where the sent history ends.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { brokerRequest } from './client.ts'
import { MAX_BUNDLE_BYTES, MAX_BUNDLE_PREREQUISITES } from './bundle.ts'
import { CAPABILITY_PATH } from './layout.ts'
import type { BrokerResponse } from './protocol.ts'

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
  mirrorPath?: string
  realGit?: string
  tempRoot?: string
  maxStdinBytes?: number
  /** Test hooks. */
  request?: typeof brokerRequest
  runGit?: (argv: string[], binary: string) => Promise<GitResult>
  readCapability?: () => string
  readStdin?: () => Buffer
  writeStdout?: (text: string) => void
  writeStderr?: (text: string) => void
  timeoutMs?: number
}

interface ResolvedCli {
  socketPath: string
  capabilityPath: string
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

/** Reads the per-Assignment capability from its tmpfs file. */
export function readWorkerCapability(capabilityPath: string): string {
  let token: string
  try {
    token = readFileSync(capabilityPath, 'utf8').trim()
  } catch (error) {
    throw new WorkerCliError('capability_unavailable', `Cannot read the Assignment capability at ${capabilityPath}: ${String(error)}`)
  }
  if (token.length === 0 || token.length > 4096) throw new WorkerCliError('capability_unavailable', 'The Assignment capability is empty or malformed')
  return token
}

const capabilityOf = (cli: ResolvedCli, options: WorkerCliOptions): string =>
  options.readCapability ? options.readCapability() : readWorkerCapability(cli.capabilityPath)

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
  const capability = capabilityOf(cli, options)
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
    { v: 1, capability, op, argv: requestArgv, ...payload.length > 0 ? { stdinBytes: payload.length } : {} },
    payload.length > 0 ? payload : undefined)
  if (!response.ok) return reportBrokerFailure(cli, response)
  emit(cli, response)
  return response.exitCode ?? 0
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

async function runWorkerGitFetch(cli: ResolvedCli, rest: string[], options: WorkerCliOptions): Promise<number> {
  const capability = capabilityOf(cli, options)
  const response = await cli.request({ socketPath: cli.socketPath, timeoutMs: cli.timeoutMs }, { v: 1, capability, op: 'git.fetch' })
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
  const capability = capabilityOf(cli, options)
  const temp = mkdtempSync(join(cli.tempRoot, 'dsh-push-'))
  try {
    // A bundle can be thin only against commits the broker already holds, which are the mirror's tips.
    // A restarted broker may still have an empty or absent mirror, so the mirror is refreshed before every
    // attempt, including the retry after a refusal; the request is served from the broker's own data.
    const refresh = () => cli.request({ socketPath: cli.socketPath, timeoutMs: cli.timeoutMs }, { v: 1, capability, op: 'git.fetch' })
    const first = await refresh()
    if (!first.ok) return reportBrokerFailure(cli, first)
    for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt++) {
      const bundle = await bundleForPush(cli, temp, ref, attempt)
      if ('problem' in bundle) {
        cli.writeStderr(`dsh-broker: ${bundle.problem}\n`)
        return 1
      }
      const response = await sendBundle(cli, bundle, { capability, refspecs: [{ src: ref, dst: ref }], ...lease ? { lease } : {} })
      if (response.ok) {
        emit(cli, response)
        return response.exitCode ?? 0
      }
      // `bundle_invalid` means the broker could not build on the bundle's prerequisites, which includes a
      // mirror that changed between this clone's refresh and the push. The next attempt refreshes the mirror
      // again and rebuilds the bundle from it; every other refusal is reported as it is.
      if (attempt < PUSH_ATTEMPTS && response.error?.code === 'bundle_invalid') {
        const again = await refresh()
        if (!again.ok) return reportBrokerFailure(cli, again)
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
async function sendBundle(cli: ResolvedCli, bundle: PushBundle,
  request: { capability: string; refspecs: { src: string; dst: string }[]; lease?: { ref: string; expected: string } }): Promise<BrokerResponse> {
  const stats = statSync(bundle.path)
  if (stats.size > MAX_BUNDLE_BYTES)
    return { ok: false, error: { code: 'bundle_too_large', message: `The push bundle is ${stats.size} bytes, above the ${MAX_BUNDLE_BYTES} byte limit` } }
  const bytes = readFileSync(bundle.path)
  return cli.request({ socketPath: cli.socketPath, timeoutMs: cli.timeoutMs },
    { v: 1, capability: request.capability, op: 'git.push', refspecs: request.refspecs, ...request.lease ? { lease: request.lease } : {}, bundleBytes: bytes.length }, bytes)
}

/**
 * Builds one push attempt's bundle for `ref`.
 *
 * Thin only against what the broker holds: the mirror's tips. The commits this checkout publishes are
 * excluded too, unless that makes the bundle unbuildable, which happens when a local-only commit or a
 * rewrite makes published history part of what must be sent; that case keeps it and lets the broker's
 * object limit decide. `git bundle create` also copies this checkout's own shallow boundary into the
 * bundle, so the broker knows where the sent history ends; a shallow clone's boundary commit becomes a
 * prerequisite the broker's mirror supplies, which is why the push refreshes the mirror first.
 */
async function bundleForPush(cli: ResolvedCli, temp: string, ref: string, attempt: number): Promise<PushBundle | { problem: string }> {
  const mirror = await cli.runGit(['--git-dir', cli.mirrorPath, 'show-ref'], cli.realGit)
  const mirrorTips = mirror.code === 0 ? publishedTips(mirror.stdout).slice(0, MAX_BUNDLE_PREREQUISITES) : []
  const publishes = await cli.runGit(['for-each-ref', '--format=%(objectname) %(refname)'], cli.realGit)
  const published = publishes.code === 0 ? publishedTips(publishes.stdout).slice(0, MAX_BUNDLE_PREREQUISITES) : []
  const create = (file: string, tips: readonly string[]) =>
    cli.runGit(['bundle', 'create', file, ...[...new Set(tips)].map(oid => `^${oid}`), ref], cli.realGit)
  const path = join(temp, `push-${attempt}.bundle`)
  let result = await create(path, [...mirrorTips, ...published])
  if (result.code !== 0 && published.some(oid => !mirrorTips.includes(oid))) {
    const whole = join(temp, `push-${attempt}-whole.bundle`)
    const second = await create(whole, mirrorTips)
    if (second.code === 0) return { path: whole }
    result = second
  }
  if (result.code !== 0) {
    if (/Refusing to create empty bundle/i.test(`${result.stderr}\n${result.stdout}`))
      return { problem: `nothing to push: the broker already holds everything ${ref} adds` }
    return { problem: `cannot create the push bundle\n${result.stderr.trim()}` }
  }
  return { path }
}

/** CLI entry: `node worker-cli.js <gh|lark|git> [args...]`. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const [mode, ...rest] = argv
  try {
    if (mode === 'gh') return await runWorkerGh(rest)
    if (mode === 'lark' || mode === 'lark-cli') return await runWorkerLark(rest)
    if (mode === 'git') return await runWorkerGit(rest)
    process.stderr.write(`usage: ${basename(process.argv[1] ?? 'worker-cli.js')} <gh|lark|git> [args...]\n`)
    return 2
  } catch (error) {
    process.stderr.write(`dsh-broker: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main().then(code => { process.exitCode = code })
}
