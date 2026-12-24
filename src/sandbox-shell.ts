/**
 * DSH plugin entry for the container-backed Worker shell (`dsh-superagent/sandbox-shell`).
 * Mounted in the Worker and Worker-subagent presets in place of `@deepseek-ai/dsh-bash-sandbox`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { ContainerBashExecutor, Config, type WorkerShellConfig } from './sandbox/worker-shell.ts'
import type { WorkerSandboxShellHost } from './sandbox/worker.ts'

export const name = 'dsh-superagent-sandbox-shell'
export const inject = ['subprocess', 'workerSandbox']
export { Config }

/** Registers the container-backed `ctx.shell` service in the current (isolated) preset scope. */
export function apply(ctx: Context, config: WorkerShellConfig = {}): ContainerBashExecutor {
  const host = ctx.get('workerSandbox') as unknown as WorkerSandboxShellHost | undefined
  if (!host || typeof host.targetFor !== 'function')
    throw new Error('dsh-superagent sandbox shell requires the workerSandbox service')
  return new ContainerBashExecutor(ctx, config, host)
}
