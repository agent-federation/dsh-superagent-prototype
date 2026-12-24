/**
 * The live `fer.mvp/0` M2b backend of the one-shot remote-execution boundary.
 *
 * It starts the FER M2b CLI as a subprocess, writes the caller's exact request bytes to stdin and
 * captures stdout/stderr and the exit code. It imports no FER module, parses no response and makes
 * no judgement: a validator elsewhere owns the decision.
 *
 * Live configuration is trusted input: the key reaches FER only as a file path, never as a value,
 * and the environment is built from scratch so no DSH token, model key, SSH agent or unrelated host
 * variable reaches the provider.
 */
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type {
  RemoteExecutionBackend,
  RemoteExecutionObservation,
  RemoteExecutionOptions,
  RemoteExecutionRequest,
} from '../remote-execution/backend.ts'
import { FerCliBackend, type FerCliCommand, sanitizedEnvironment } from './fer-cli-runner.ts'

export interface FerM2bLiveBackendOptions {
  /** Path to the `fer-poc` checkout that holds `src/mvp/m2b/cli.ts`. */
  readonly ferRoot: string
  /** Placement slug selected by trusted configuration. */
  readonly slug: string
  /** Provider template id; mutually exclusive with `image`. */
  readonly templateId?: string
  /** OCI image; mutually exclusive with `templateId`. */
  readonly image?: string
  /** 0400 key file path from trusted configuration: FER reads the value, DSH never does. */
  readonly keyFile: string
  /** Operator spend limit, recorded only; FER does not enforce it. */
  readonly spendCapMicroUsd: number
  /** Lifecycle file FER persists; the caller keeps it inside the run directory. */
  readonly lifecyclePath: string
  /** Bun executable; defaults to `bun` on PATH. */
  readonly bunBinary?: string
  /** Wall-clock bound for the whole FER process, including teardown. */
  readonly timeoutMs?: number
  /** Test seam: the process to run. Defaults to `bun run src/mvp/m2b/cli.ts` in `ferRoot`. */
  readonly command?: FerCliCommand
}

const DEFAULT_TIMEOUT_MS = 120_000

/** The live `fer.mvp/0` M2b backend: one subprocess per request, raw bytes captured, no judgement. */
export class FerM2bLiveBackend implements RemoteExecutionBackend {
  readonly id = 'fer-m2b-live'
  private readonly inner: FerCliBackend

  constructor(options: FerM2bLiveBackendOptions) {
    // Both undefined means "provider default", which is allowed; both set is not.
    if (options.templateId !== undefined && options.image !== undefined) {
      throw new Error('FerM2bLiveBackend accepts either templateId or image, not both')
    }
    if (!options.command) {
      const cli = join(options.ferRoot, 'src/mvp/m2b/cli.ts')
      if (!existsSync(cli)) throw new Error(`FER M2b CLI not found at ${cli}`)
    }
    // The key path is trusted operator configuration; the value is never read here.
    const keyFileIsRegular = Boolean(options.keyFile) && existsSync(options.keyFile) && statSync(options.keyFile).isFile() // NOSONAR: trusted operator configuration.
    if (!keyFileIsRegular) {
      throw new Error(`FerM2bLiveBackend key file is missing or not a regular file: ${options.keyFile}`)
    }
    if (!Number.isSafeInteger(options.spendCapMicroUsd) || options.spendCapMicroUsd < 0) {
      throw new Error('FerM2bLiveBackend spendCapMicroUsd must be a non-negative integer')
    }
    this.inner = new FerCliBackend({
      id: 'fer-m2b-live',
      cwd: options.ferRoot,
      env: sanitizedEnvironment(process.env, {
        FER_MVP_PROVIDER: 'sandcovery',
        FER_MVP_LIVE: '1',
        FER_MVP_SANDCOVERY_SLUG: options.slug,
        FER_MVP_SANDCOVERY_KEY_FILE: options.keyFile, // NOSONAR: a path from trusted operator configuration, never the key value.
        FER_MVP_SANDCOVERY_SPEND_CAP_MICRO_USD: String(options.spendCapMicroUsd),
        FER_MVP_LIFECYCLE: options.lifecyclePath, // NOSONAR: an operator-selected run path, not request input.
        ...(options.templateId === undefined ? {} : { FER_MVP_SANDCOVERY_TEMPLATE_ID: options.templateId }),
        ...(options.image === undefined ? {} : { FER_MVP_SANDCOVERY_IMAGE: options.image }),
      }),
      command: options.command ?? { bin: options.bunBinary ?? 'bun', args: ['run', 'src/mvp/m2b/cli.ts'] },
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      label: 'FER M2b CLI',
    })
  }

  async execute(request: RemoteExecutionRequest, options: RemoteExecutionOptions = {}): Promise<RemoteExecutionObservation> {
    return this.inner.execute(request, options)
  }
}
