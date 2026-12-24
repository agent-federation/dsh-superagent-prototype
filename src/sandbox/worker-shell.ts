/**
 * Worker shell executor for U16-C.
 *
 * When the Worker sandbox is enabled, every `bash` / background job / subagent
 * shell call runs through `docker exec` inside the Assignment's attested rootless
 * container. In-container PIDs are recorded in `/tmp/dsh-jobs/<id>.pid` so `kill()`
 * can stop the process inside the container (killing only the host `docker exec`
 * client is not enough). When the sandbox is disabled (the default), the executor
 * keeps the previous host `bash -c` behavior through `ctx.subprocess`.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessOutputReader } from '@deepseek-ai/dsh-subprocess'
import { ShellExecutor } from '@deepseek-ai/dsh-shell'
import type { CollectedOutput, ShellExecRequest, ShellExecSpec, ShellExecution, ShellProcessRead,
  ShellProcessStatus, ShellProgram, ShellRunResult } from '@deepseek-ai/dsh-shell'
import z from '@deepseek-ai/schemastery'
import { CONTAINER_TMP_DIRECTORY } from './layout.ts'
import { randomToken } from './protocol.ts'
import type { ShellTarget, WorkerSandboxShellHost } from './worker.ts'

/** Plugin configuration of the container-backed Worker shell. */
export interface WorkerShellConfig {
  /** Fallback working directory when a request names none (default: process cwd). */
  cwd?: string
  timeoutMs?: number
  maxTimeoutMs?: number
  maxOutputBytes?: number
  maxSpillBytes?: number
  graceMs?: number
}

/** Schemastery configuration read by the DSH plugin loader. */
export const Config = z.object({
  cwd: z.string().default(''),
  timeoutMs: z.number().default(120_000),
  maxTimeoutMs: z.number().default(600_000),
  maxOutputBytes: z.number().default(64_000),
  maxSpillBytes: z.number().default(64 * 1024 * 1024),
  graceMs: z.number().default(3_000),
})

const ENV_OVERRIDES = { NO_COLOR: '1', TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat' } as const
const DEFAULT_CONFIG = { cwd: '', timeoutMs: 120_000, maxTimeoutMs: 600_000, maxOutputBytes: 64_000, maxSpillBytes: 64 * 1024 * 1024, graceMs: 3_000 }

/** Single-quotes one value for the container's `/bin/sh`. */
export const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`

/** Builds the in-container shell script that records its pid and runs the command. */
export function containerScript(command: string, jobId: string): string {
  return `mkdir -p ${CONTAINER_TMP_DIRECTORY}/dsh-jobs 2>/dev/null; printf '%s\\n' "$$" > ${CONTAINER_TMP_DIRECTORY}/dsh-jobs/${jobId}.pid 2>/dev/null; exec /bin/bash -c ${shellQuote(command)}`
}

/** Builds the in-container kill script for one job id. */
export function containerKillScript(jobId: string): string {
  return `p=$(cat ${CONTAINER_TMP_DIRECTORY}/dsh-jobs/${jobId}.pid 2>/dev/null) || exit 0; kill -TERM -"$p" 2>/dev/null; kill -TERM "$p" 2>/dev/null; sleep 1 2>/dev/null || true; kill -KILL -"$p" 2>/dev/null; kill -KILL "$p" 2>/dev/null; rm -f ${CONTAINER_TMP_DIRECTORY}/dsh-jobs/${jobId}.pid`
}

/** Builds the `docker exec` argv for one Worker command. */
export function containerExecArgv(target: Extract<ShellTarget, { mode: 'container' }>, workdir: string, script: string, stdin: boolean): string[] {
  const env: [string, string][] = [
    ['HOME', CONTAINER_TMP_DIRECTORY], ['TMPDIR', CONTAINER_TMP_DIRECTORY],
    ['XDG_CACHE_HOME', `${CONTAINER_TMP_DIRECTORY}/.cache`], ['XDG_CONFIG_HOME', `${CONTAINER_TMP_DIRECTORY}/.config`],
    ...Object.entries(target.environment),
  ]
  return [
    target.docker.binary, '--host', target.docker.host, 'exec',
    ...stdin ? ['-i'] : [],
    '-w', workdir,
    ...env.flatMap(([name, value]) => ['-e', `${name}=${value}`]),
    target.containerId, '/bin/sh', '-c', script,
  ]
}

/** Copies the parts of a ShellExecutor config with defaults applied. */
export function normalizeWorkerShellConfig(config: WorkerShellConfig = {}): typeof DEFAULT_CONFIG {
  return {
    cwd: config.cwd ?? DEFAULT_CONFIG.cwd,
    timeoutMs: config.timeoutMs ?? DEFAULT_CONFIG.timeoutMs,
    maxTimeoutMs: config.maxTimeoutMs ?? DEFAULT_CONFIG.maxTimeoutMs,
    maxOutputBytes: config.maxOutputBytes ?? DEFAULT_CONFIG.maxOutputBytes,
    maxSpillBytes: config.maxSpillBytes ?? DEFAULT_CONFIG.maxSpillBytes,
    graceMs: config.graceMs ?? DEFAULT_CONFIG.graceMs,
  }
}

interface Deadline {
  signal: AbortSignal
  firstCause(): 'timeout' | 'abort' | undefined
  dispose(): void
}

function armDeadline(spec: ShellExecSpec): Deadline {
  const controller = new AbortController()
  let cause: 'timeout' | 'abort' | undefined
  const onAbort = (): void => {
    if (!cause) cause = 'abort'
    controller.abort(spec.signal?.reason)
  }
  if (spec.signal?.aborted) onAbort()
  else spec.signal?.addEventListener('abort', onAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  if (spec.onExpiry !== 'none') {
    timer = setTimeout(() => {
      if (!cause) cause = 'timeout'
      controller.abort(new Error('BASH_TIMEOUT'))
    }, spec.timeoutMs)
  }
  return {
    signal: controller.signal,
    firstCause: () => cause,
    dispose: () => {
      if (timer) clearTimeout(timer)
      spec.signal?.removeEventListener('abort', onAbort)
    },
  }
}

/** The non-consuming stream readers exposed as `ShellProcess.observed`. */
interface ObservedStreams { stdout: SubprocessOutputReader; stderr: SubprocessOutputReader }
const emptyReader: SubprocessOutputReader = { readFrom: fromByte => ({ text: '', nextOffset: fromByte, lossy: false }) }
const finalOutput = (reader: SubprocessOutputReader): CollectedOutput => {
  const read = reader.readFrom(0)
  return { text: read.text, truncated: read.lossy, ...read.spillPath !== undefined ? { spillPath: read.spillPath } : {} }
}

/** The `ShellExecution` handle over one managed `docker exec` (or local `bash -c`) child. */
class ManagedShellProcess implements ShellExecution {
  status: ShellProcessStatus = 'running'
  exitCode: number | null = null
  signal: NodeJS.Signals | null = null
  readonly observed: ObservedStreams
  readonly done: Promise<void>
  private stdoutOffset = 0
  private stderrOffset = 0
  private resultPromise: Promise<ShellRunResult> | undefined

  constructor(private readonly spec: ShellExecSpec, private readonly handle: SubprocessHandle, private readonly deadline: Deadline,
    private readonly terminate: () => void) {
    this.observed = {
      stdout: handle.collected.stdout ?? emptyReader,
      stderr: handle.collected.stderr ?? emptyReader,
    }
    this.done = handle.done.then(outcome => {
      if (this.status === 'running') {
        this.status = this.deadline.firstCause() !== undefined || outcome.signal !== null ? 'killed' : 'completed'
      }
      this.exitCode = outcome.exitCode
      this.signal = outcome.signal
      this.deadline.dispose()
    }, () => {
      this.status = 'killed'
      this.deadline.dispose()
    })
  }

  readOutput(): ShellProcessRead {
    const out = this.observed.stdout.readFrom(this.stdoutOffset)
    const err = this.observed.stderr.readFrom(this.stderrOffset)
    this.stdoutOffset = out.nextOffset
    this.stderrOffset = err.nextOffset
    const separator = out.text.length > 0 && !out.text.endsWith('\n') ? '\n' : ''
    return {
      delta: out.text + (err.text.length > 0 ? `${separator}[stderr]\n${err.text}` : ''),
      lossy: out.lossy || err.lossy,
      ...out.spillPath !== undefined ? { stdoutSpillPath: out.spillPath } : {},
      ...err.spillPath !== undefined ? { stderrSpillPath: err.spillPath } : {},
    }
  }

  kill(): boolean {
    if (this.status !== 'running') return false
    this.status = 'killed'
    this.terminate()
    return true
  }

  result(): Promise<ShellRunResult> {
    this.resultPromise ??= this.done.then(() => {
      const cause = this.deadline.firstCause()
      return {
        exitCode: this.exitCode,
        signal: this.signal,
        timedOut: cause === 'timeout',
        aborted: cause === 'abort',
        timeoutMs: this.spec.timeoutMs,
        stdout: finalOutput(this.observed.stdout),
        stderr: finalOutput(this.observed.stderr),
      }
    })
    return this.resultPromise
  }
}

/** The `ctx.shell` provider mounted in the Worker preset for U16-C. */
export class ContainerBashExecutor extends ShellExecutor {
  private readonly settings: typeof DEFAULT_CONFIG

  constructor(ctx: Context, config: WorkerShellConfig = {}, private readonly host: WorkerSandboxShellHost) {
    super(ctx)
    this.settings = normalizeWorkerShellConfig(config)
  }

  override get program(): ShellProgram {
    return { dialect: 'bash', executable: 'bash' }
  }

  resolve(request: ShellExecRequest): ShellExecSpec {
    const timeoutMs = Math.min(Math.max(1, request.timeoutMs ?? this.settings.timeoutMs), this.settings.maxTimeoutMs)
    const stdoutMaxBytes = Math.max(1, request.stdoutMaxBytes ?? this.settings.maxOutputBytes)
    return {
      command: request.command,
      workdir: request.workdir ?? (this.settings.cwd !== '' ? this.settings.cwd : process.cwd()),
      timeoutMs,
      onExpiry: request.onExpiry ?? 'kill',
      stdoutMaxBytes,
      ...request.signal ? { signal: request.signal } : {},
      ...request.stdin !== undefined ? { stdin: request.stdin } : {},
      ...request.env !== undefined ? { env: request.env } : {},
      ...request.dshEnv !== undefined ? { dshEnv: request.dshEnv } : {},
      sandboxPolicy: request.sandboxPolicy,
    }
  }

  async execute(spec: ShellExecSpec): Promise<ShellExecution> {
    if (spec.signal?.aborted) throw spec.signal.reason ?? new Error('The shell call was aborted')
    const sessionId = spec.dshEnv?.DSH_SESSION_ID
    const target = this.host.targetFor({ workdir: spec.workdir, ...sessionId ? { sessionId } : {} })
    if (target.mode === 'unavailable') throw new Error(`Worker sandbox unavailable: ${target.reason}`)
    if (target.mode === 'local') return this.executeLocal(spec)
    return this.executeContainer(spec, target)
  }

  private executeLocal(spec: ShellExecSpec): ShellExecution {
    const deadline = armDeadline(spec)
    const handle = this.ctx.subprocess.spawn({
      argv: ['bash', '-c', spec.command],
      cwd: spec.workdir,
      stdio: {
        stdin: spec.stdin !== undefined ? { data: spec.stdin } : 'ignore',
        stdout: { maxBytes: spec.stdoutMaxBytes, spill: { maxBytes: this.settings.maxSpillBytes } },
        stderr: { maxBytes: this.settings.maxOutputBytes, spill: { maxBytes: this.settings.maxSpillBytes } },
      },
      graceMs: this.settings.graceMs,
      signal: deadline.signal,
      env: { ...ENV_OVERRIDES, ...spec.env, ...spec.dshEnv },
    })
    return new ManagedShellProcess(spec, handle, deadline, () => { try { handle.terminate() } catch { /* gone */ } })
  }

  private executeContainer(spec: ShellExecSpec, target: Extract<ShellTarget, { mode: 'container' }>): ShellExecution {
    const jobId = randomToken(8)
    const script = containerScript(spec.command, jobId)
    const argv = containerExecArgv(target, spec.workdir, script, spec.stdin !== undefined)
    const deadline = armDeadline(spec)
    // Capture the service while the context is active: the deadline may fire
    // during deactivation, when `ctx.subprocess` no longer resolves.
    const subprocess = this.ctx.subprocess
    const handle = subprocess.spawn({
      argv,
      cwd: target.hostCwd,
      stdio: {
        stdin: spec.stdin !== undefined ? { data: spec.stdin } : 'ignore',
        stdout: { maxBytes: spec.stdoutMaxBytes, spill: { maxBytes: this.settings.maxSpillBytes } },
        stderr: { maxBytes: this.settings.maxOutputBytes, spill: { maxBytes: this.settings.maxSpillBytes } },
      },
      graceMs: this.settings.graceMs,
      signal: deadline.signal,
      env: { DOCKER_HOST: target.docker.host, DOCKER_CONTEXT: '' },
    })
    const terminate = (): void => {
      // Capture the service while the executor is active. A deadline can fire
      // while the Cordis context is deactivating; accessing `ctx.subprocess`
      // then throws and would turn a shell timeout into a fatal load failure.
      void this.killInContainer(subprocess, target, jobId)
        .catch(() => { /* context or container already gone */ })
        .finally(() => { try { handle.terminate() } catch { /* gone */ } })
      const fallback = setTimeout(() => { try { handle.terminate() } catch { /* gone */ } }, 3000)
      fallback.unref?.()
    }
    const processHandle = new ManagedShellProcess(spec, handle, deadline, terminate)
    if (deadline.signal.aborted) processHandle.kill()
    else deadline.signal.addEventListener('abort', () => { processHandle.kill() }, { once: true })
    return processHandle
  }

  /** Stops the in-container pid recorded for `jobId`, then releases the docker exec client. */
  private async killInContainer(subprocess: typeof this.ctx.subprocess, target: Extract<ShellTarget, { mode: 'container' }>, jobId: string): Promise<void> {
    let handle
    try {
      handle = subprocess.spawn({
        argv: [target.docker.binary, '--host', target.docker.host, 'exec', target.containerId, '/bin/sh', '-c', containerKillScript(jobId)],
        cwd: target.hostCwd,
        stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
        graceMs: 1000,
        env: { DOCKER_HOST: target.docker.host, DOCKER_CONTEXT: '' },
      })
    } catch {
      // The service may have been disposed between capture and use.
      return
    }
    const timer = setTimeout(() => { try { handle.terminate() } catch { /* gone */ } }, 2500)
    timer.unref?.()
    try { await handle.done } catch { /* the container may be gone */ } finally { clearTimeout(timer) }
  }
}
