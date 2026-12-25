/**
 * The shared subprocess transport of the one-shot FER backends.
 *
 * It spawns one CLI process, writes the caller's exact request bytes to stdin, captures bounded
 * stdout/stderr and the exit code, and kills the whole process group on its deadline. It parses
 * nothing and makes no judgement; a backend names its command, a validator owns the decision.
 */
import { spawn } from 'node:child_process'
import type {
  RemoteExecutionBackend,
  RemoteExecutionObservation,
  RemoteExecutionOptions,
  RemoteExecutionRequest,
} from '../remote-execution/backend.ts'

export interface FerCliCommand {
  readonly bin: string
  readonly args: readonly string[]
}

export interface FerCliBackendConfig {
  readonly id: string
  /** Working directory of the FER checkout (trusted configuration). */
  readonly cwd: string
  /** From-scratch environment: the caller decides every variable the child may see. */
  readonly env: Readonly<Record<string, string>>
  readonly command: FerCliCommand
  readonly timeoutMs: number
  /** Human label for a spawn failure, such as `FER M2A CLI`. */
  readonly label: string
}

/** The backend only needs these two names; the caller cannot extend the inherited environment. */
const INHERITED_ENV_NAMES = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'] as const

/** Build a child environment from scratch, then merge the caller's explicitly trusted entries. */
export function sanitizedEnvironment(
  base: Readonly<Record<string, string | undefined>>,
  extra: Readonly<Record<string, string>>,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of INHERITED_ENV_NAMES) {
    const value = base[name]
    if (value !== undefined) env[name] = value
  }
  env.NO_COLOR = '1'
  return { ...env, ...extra }
}

export interface FerCliRunOptions {
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly requestBytes: Uint8Array
  readonly command: FerCliCommand
  readonly timeoutMs: number
  readonly signal?: AbortSignal
  readonly label: string
}

export interface FerCliRunResult {
  readonly responseBytes: Uint8Array
  readonly stderrBytes: Uint8Array
  readonly exitCode: number | null
  readonly timedOut: boolean
}

/** stdout carries one terminal frame plus base64 artifacts; the cap is generous but bounded. */
const MAX_STDOUT_BYTES = 8 * 1024 * 1024
const MAX_STDERR_BYTES = 1024 * 1024

export async function runFerCli(options: FerCliRunOptions): Promise<FerCliRunResult> {
  const stdout: Uint8Array[] = []
  const stderr: Uint8Array[] = []
  let stdoutBytes = 0
  let stderrBytes = 0
  let timedOut = false
  let spawnFailure: Error | undefined

  const child = spawn(options.command.bin, [...options.command.args], { // NOSONAR: the binary and args are trusted backend configuration, not request input.
    cwd: options.cwd, // NOSONAR: the FER checkout is trusted operator configuration, not request input.
    env: { ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    // A new process group lets the deadline kill FER's descendants, not only the direct child.
    detached: process.platform !== 'win32',
  })

  const killTree = (): void => {
    if (child.pid === undefined) return
    if (process.platform === 'win32') { child.kill('SIGKILL'); return }
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }

  const deadline = setTimeout(() => {
    timedOut = true
    killTree()
  }, options.timeoutMs)
  const onAbort = (): void => { killTree() }
  if (options.signal?.aborted) onAbort()
  else options.signal?.addEventListener('abort', onAbort, { once: true })

  child.stdout.on('data', (chunk: Buffer) => {
    if (stdoutBytes >= MAX_STDOUT_BYTES) { killTree(); return }
    const kept = chunk.subarray(0, Math.max(0, MAX_STDOUT_BYTES - stdoutBytes))
    stdoutBytes += kept.length
    stdout.push(Uint8Array.from(kept))
  })
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderrBytes >= MAX_STDERR_BYTES) { killTree(); return }
    const kept = chunk.subarray(0, Math.max(0, MAX_STDERR_BYTES - stderrBytes))
    stderrBytes += kept.length
    stderr.push(Uint8Array.from(kept))
  })
  child.on('error', (error: Error) => { spawnFailure = error })
  child.stdin.on('error', () => { /* EPIPE after a fast exit is reported by the exit code. */ })
  child.stdin.end(Buffer.from(options.requestBytes))

  const exitCode = await new Promise<number | null>(resolve => {
    child.on('close', (code: number | null) => resolve(code))
  }).finally(() => {
    clearTimeout(deadline)
    options.signal?.removeEventListener('abort', onAbort)
  })

  if (spawnFailure) throw new Error(`Could not start the ${options.label} (${options.command.bin}): ${spawnFailure.message}`)

  return {
    responseBytes: concat(stdout),
    stderrBytes: concat(stderr),
    exitCode,
    timedOut,
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return bytes
}

/** One FER CLI process per request; subclasses only supply trusted configuration. */
export class FerCliBackend implements RemoteExecutionBackend {
  readonly id: string
  private readonly config: FerCliBackendConfig

  constructor(config: FerCliBackendConfig) {
    this.id = config.id
    this.config = config
  }

  async execute(request: RemoteExecutionRequest, options: RemoteExecutionOptions = {}): Promise<RemoteExecutionObservation> {
    const run = await runFerCli({
      cwd: this.config.cwd,
      env: this.config.env,
      requestBytes: request.requestBytes,
      command: this.config.command,
      timeoutMs: options.timeoutMs ?? this.config.timeoutMs,
      label: this.config.label,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    return {
      requestBytes: Uint8Array.from(request.requestBytes),
      responseBytes: run.responseBytes,
      stderrBytes: run.stderrBytes,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
    }
  }
}
