/**
 * The `fer.mvp/0` M2A adapter of the one-shot remote-execution boundary.
 *
 * It starts the FER CLI as a subprocess, writes the caller's exact request bytes to stdin and
 * captures stdout/stderr and the exit code. It imports no FER module, parses no response and
 * makes no judgement: a validator elsewhere owns the decision. The environment is built from
 * scratch, so no DSH token, model key, SSH agent or unrelated host variable reaches FER.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type {
  RemoteExecutionBackend,
  RemoteExecutionObservation,
  RemoteExecutionOptions,
  RemoteExecutionRequest,
} from '../remote-execution/backend.ts'

export interface FerM2aBackendOptions {
  /** Path to the `fer-poc` checkout that holds `src/mvp/m2a/cli.ts`. */
  readonly ferRoot: string
  /** Lifecycle file FER persists; the caller keeps it inside the run directory. */
  readonly lifecyclePath: string
  /** Bun executable; defaults to `bun` on PATH. */
  readonly bunBinary?: string
  /** Wall-clock bound for the whole FER process, including teardown. */
  readonly timeoutMs?: number
  /** Extra environment entries, merged over the sanitized base. */
  readonly env?: Readonly<Record<string, string>>
  /** Test seam: the process to run. Defaults to `bun run src/mvp/m2a/cli.ts` in `ferRoot`. */
  readonly command?: { readonly bin: string; readonly args: readonly string[] }
}

const DEFAULT_TIMEOUT_MS = 120_000
/** stdout carries one terminal frame plus base64 artifacts; the cap is generous but bounded. */
const MAX_STDOUT_BYTES = 8 * 1024 * 1024
const MAX_STDERR_BYTES = 1024 * 1024

const encoder = new TextEncoder()

function sanitizedEnvironment(base: Readonly<Record<string, string | undefined>>, extra: Readonly<Record<string, string>>): Record<string, string> {
  // Built from scratch: an inherited variable reaches FER only if it is named here.
  const env: Record<string, string> = {}
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL']) {
    const value = base[name]
    if (value !== undefined) env[name] = value
  }
  env.NO_COLOR = '1'
  env.FER_MVP_PROVIDER = 'fake'
  return { ...env, ...extra }
}

/** The `fer.mvp/0` M2A backend: one subprocess per request, raw bytes captured, no judgement. */
export class FerM2aBackend implements RemoteExecutionBackend {
  readonly id = 'fer-m2a'
  private readonly options: FerM2aBackendOptions
  private readonly bunBinary: string
  private readonly timeoutMs: number
  private readonly env: Record<string, string>

  constructor(options: FerM2aBackendOptions) {
    this.options = options
    if (!options.command) {
      const cli = join(options.ferRoot, 'src/mvp/m2a/cli.ts')
      if (!existsSync(cli)) throw new Error(`FER M2A CLI not found at ${cli}`)
    }
    this.bunBinary = options.bunBinary ?? 'bun'
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.env = sanitizedEnvironment(process.env, {
      FER_MVP_LIFECYCLE: options.lifecyclePath,
      ...options.env,
    })
  }

  async execute(request: RemoteExecutionRequest, options: RemoteExecutionOptions = {}): Promise<RemoteExecutionObservation> {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs
    const stdout: Uint8Array[] = []
    const stderr: Uint8Array[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let timedOut = false
    let spawnFailure: Error | undefined

    const command = this.options.command ?? { bin: this.bunBinary, args: ['run', 'src/mvp/m2a/cli.ts'] }
    const child = spawn(command.bin, [...command.args], {
      cwd: this.options.ferRoot,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // A new process group lets the deadline kill FER's descendants, not only the direct child.
      detached: process.platform !== 'win32',
    })

    /** End the whole process group on POSIX; fall back to the direct child elsewhere. */
    const killTree = (): void => {
      if (child.pid === undefined) return
      if (process.platform === 'win32') { child.kill('SIGKILL'); return }
      try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
    }

    const deadline = setTimeout(() => {
      timedOut = true
      killTree()
    }, timeoutMs)
    const onAbort = (): void => { killTree() }
    // An already-aborted signal never fires `abort`; end the child now instead of waiting.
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
    child.stdin.end(Buffer.from(request.requestBytes))

    const exitCode = await new Promise<number | null>(resolve => {
      child.on('close', (code: number | null) => resolve(code))
    }).finally(() => {
      clearTimeout(deadline)
      options.signal?.removeEventListener('abort', onAbort)
    })

    if (spawnFailure) throw new Error(`Could not start the FER M2A CLI (${this.bunBinary}): ${spawnFailure.message}`)

    const join = (chunks: Uint8Array[]): Uint8Array => {
      const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
      const bytes = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.length
      }
      return bytes
    }

    return {
      requestBytes: Uint8Array.from(request.requestBytes),
      responseBytes: join(stdout),
      stderrBytes: join(stderr),
      exitCode,
      timedOut,
    }
  }
}

/** The exact bytes the backend sends, as a helper for callers and tests. */
export const utf8 = (text: string): Uint8Array => encoder.encode(text)
