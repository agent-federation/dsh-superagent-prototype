/**
 * The `fer.mvp/0` M2A adapter of the one-shot remote-execution boundary.
 *
 * It starts the FER CLI as a subprocess, writes the caller's exact request bytes to stdin and
 * captures stdout/stderr and the exit code. It imports no FER module, parses no response and
 * makes no judgement: a validator elsewhere owns the decision. The environment is built from
 * scratch, so no DSH token, model key, SSH agent or unrelated host variable reaches FER.
 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type {
  RemoteExecutionBackend,
  RemoteExecutionObservation,
  RemoteExecutionOptions,
  RemoteExecutionRequest,
} from '../remote-execution/backend.ts'
import { runFerCli, type FerCliCommand } from './fer-cli-runner.ts'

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
  readonly command?: FerCliCommand
}

const DEFAULT_TIMEOUT_MS = 120_000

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
    const run = await runFerCli({
      cwd: this.options.ferRoot,
      env: this.env,
      requestBytes: request.requestBytes,
      command: this.options.command ?? { bin: this.bunBinary, args: ['run', 'src/mvp/m2a/cli.ts'] },
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      label: 'FER M2A CLI',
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

/** The exact bytes the backend sends, as a helper for callers and tests. */
export const utf8 = (text: string): Uint8Array => encoder.encode(text)
