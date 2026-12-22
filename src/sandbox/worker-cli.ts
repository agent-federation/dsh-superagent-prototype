/**
 * In-container Worker CLI clients for U16-C (gh, lark-cli and git).
 *
 * The U15 image installs this module as the `gh`, `lark-cli` and `git` command
 * wrappers. `gh` and `lark-cli` send one allowlisted broker request each; `git`
 * runs locally and intercepts only `fetch` and `push`:
 * - `git fetch` asks the broker to refresh the Assignment mirror, then fetches
 *   from the read-only mirror mount;
 * - `git push` creates a bundle of the current ticket branch (excluding mirror
 *   tips that exist locally), sends the bundle bytes over the broker socket, and
 *   reports the broker's push result.
 * Every other git command runs the real image Git unchanged.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { brokerRequest } from './client.ts'
import { MAX_BUNDLE_BYTES, MAX_BUNDLE_PREREQUISITES } from './bundle.ts'
import { CAPABILITY_PATH } from './layout.ts'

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

function reportBrokerFailure(cli: ResolvedCli, response: { error?: { code: string; message: string } }): number {
  cli.writeStderr(`dsh-broker: ${response.error?.code ?? 'broker_error'}: ${response.error?.message ?? 'the broker refused the operation'}\n`)
  return 1
}

/** Runs one `gh` command through the broker allowlist. */
export async function runWorkerGh(argv: string[], options: WorkerCliOptions = {}): Promise<number> {
  const cli = resolveOptions(options)
  const capability = capabilityOf(cli, options)
  const stdin = cli.readStdin()
  if (stdin.length > cli.maxStdinBytes) {
    cli.writeStderr(`dsh-broker: the input is ${stdin.length} bytes, above the ${cli.maxStdinBytes} byte limit\n`)
    return 1
  }
  const response = await cli.request({ socketPath: cli.socketPath, timeoutMs: cli.timeoutMs },
    { v: 1, capability, op: 'gh', argv, ...stdin.length > 0 ? { stdinBytes: stdin.length } : {} },
    stdin.length > 0 ? stdin : undefined)
  if (!response.ok) return reportBrokerFailure(cli, response)
  if (response.stdout) cli.writeStdout(response.stdout)
  if (response.stderr) cli.writeStderr(response.stderr)
  return response.exitCode ?? 0
}

/** Runs one `lark-cli` command through the broker allowlist. */
export async function runWorkerLark(argv: string[], options: WorkerCliOptions = {}): Promise<number> {
  const cli = resolveOptions(options)
  const capability = capabilityOf(cli, options)
  const stdin = cli.readStdin()
  if (stdin.length > cli.maxStdinBytes) {
    cli.writeStderr(`dsh-broker: the input is ${stdin.length} bytes, above the ${cli.maxStdinBytes} byte limit\n`)
    return 1
  }
  const response = await cli.request({ socketPath: cli.socketPath, timeoutMs: cli.timeoutMs },
    { v: 1, capability, op: 'lark', argv, ...stdin.length > 0 ? { stdinBytes: stdin.length } : {} },
    stdin.length > 0 ? stdin : undefined)
  if (!response.ok) return reportBrokerFailure(cli, response)
  if (response.stdout) cli.writeStdout(response.stdout)
  if (response.stderr) cli.writeStderr(response.stderr)
  return response.exitCode ?? 0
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
  if (result.stdout) cli.writeStdout(result.stdout)
  if (result.stderr) cli.writeStderr(result.stderr)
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
  if (result.stdout) cli.writeStdout(result.stdout)
  if (result.stderr) cli.writeStderr(result.stderr)
  return result.code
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
    const bundlePath = join(temp, 'push.bundle')
    // Thin bundle: exclude objects already in the read-only mirror (prerequisites) that exist locally.
    // One `rev-list --ignore-missing --no-walk` resolves which mirror tips are present instead of one
    // `cat-file -e` spawn per tip.
    const mirrorList = await cli.runGit(['--git-dir', cli.mirrorPath, 'show-ref'], cli.realGit)
    const tips: string[] = []
    if (mirrorList.code === 0) {
      const candidates = [...new Set(mirrorList.stdout.split('\n').map(line => line.split(' ')[0] ?? '')
        .filter(oid => /^[0-9a-f]{40}$/.test(oid)))].slice(0, MAX_BUNDLE_PREREQUISITES)
      if (candidates.length > 0) {
        const present = await cli.runGit(['rev-list', '--ignore-missing', '--no-walk', ...candidates], cli.realGit)
        if (present.code === 0) {
          for (const line of present.stdout.split('\n')) {
            const oid = line.trim()
            if (/^[0-9a-f]{40}$/.test(oid) && !tips.includes(oid)) tips.push(oid)
          }
        }
      }
    }
    const bundle = await cli.runGit(['bundle', 'create', bundlePath, ref, ...tips.map(oid => `^${oid}`)], cli.realGit)
    if (bundle.code !== 0) {
      cli.writeStderr(`dsh-broker: cannot create the push bundle\n${bundle.stderr}`)
      return bundle.code
    }
    const stats = statSync(bundlePath)
    if (stats.size > MAX_BUNDLE_BYTES) {
      cli.writeStderr(`dsh-broker: the push bundle is ${stats.size} bytes, above the ${MAX_BUNDLE_BYTES} byte limit\n`)
      return 1
    }
    const bytes = readFileSync(bundlePath)
    const response = await cli.request({ socketPath: cli.socketPath, timeoutMs: cli.timeoutMs },
      { v: 1, capability, op: 'git.push', refspecs: [{ src: ref, dst: ref }], ...lease ? { lease } : {}, bundleBytes: bytes.length }, bytes)
    if (!response.ok) return reportBrokerFailure(cli, response)
    if (response.stdout) cli.writeStdout(response.stdout)
    if (response.stderr) cli.writeStderr(response.stderr)
    return response.exitCode ?? 0
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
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
