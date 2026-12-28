/** Main plugin entry: mounts the Runtime and provides its restart callback for deployment account changes. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { Runtime } from './app/runtime.ts'
import { Config, machineOf, type DeploymentConfig } from './deployment.ts'
import { installLogSink } from './infra/log-sink.ts'
import { assertEngines, dshRuntimeVersion, readEngines } from './preflight.ts'

export const name = 'dsh-superagent'
export const inject = ['agents', 'sessionController', 'modelController', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt', 'skills', 'webServer', 'llm', 'subprocess']
export { Config }
export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  // DSH's ctx.logger records into memory and writes no process log, so without this sink every notice this plugin
  // records is silent (#319). Registered first, so a failure below is stated through it.
  const { ready: logSink } = installLogSink(ctx)
  // Fail here, naming the required range and running version, instead of failing later inside a DSH or Node runtime call.
  const dsh = dshRuntimeVersion(ctx)
  if (!dsh) ctx.logger.warn('dsh-superagent could not determine the running DSH version; skipping the engines.dsh startup check')
  assertEngines({ dsh, node: process.versions.node, engines: readEngines() })
  const machine = machineOf(config)
  // The management panel provides its own settings UI, so disable DSH's auto-generated settings page.
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  // Volatile limits update in place without a restart; account changes restart dsh-superagent. DSH's settings service stops
  // serving this entry while dsh-superagent restarts and rereads it only on a configuration write, so trigger `describe()`
  // after restart to keep open configuration forms editable without a page reload.
  // TODO: drop the read once DSH's settings service rereads an entry whose plugin becomes active again.
  const restart = (): void => {
    ctx.fiber.restart().then(() => { ctx.get('settings')?.describe() }).catch((error: unknown) => { ctx.logger.error('dsh-superagent restart failed: %s', String(error)) })
  }
  const runtime = new Runtime(ctx, machine, restart)
  ctx.effect(() => async () => { await runtime.stop() })
  await runtime.ready
  await logSink
  ctx.logger.info(runtime.configured() ? 'dsh-superagent ready; the Superagent sidebar entry opens the management panel' : `dsh-superagent is waiting for setup: ${runtime.setupProblem?.detail ?? ''}`)
}
export type { Deployment, DeploymentConfig } from './deployment.ts'
export * from './core/index.ts'
// The optional PR-Agent review backend: composed from the deployment's `prAgent` block, and exported for a deployment that
// composes it itself. Without a configured command, reviews stay on Guardian.
export { createPrAgentReviewEngine, mapPrAgentOutput, PR_AGENT_ENGINE_VERSION, type PrAgentEngineOptions,
  type PrAgentMappingOptions, type PrAgentRunner } from './review/engines/pr-agent.ts'
export { prAgentEngine, prAgentChildEnvironment, prAgentEnvNameAllowed, readProviderEnvFile, type PrAgentComposition,
  type PrAgentSetting } from './review/engines/configure.ts'
export { checkPrAgentVersion, parsePrAgentVersion, type PrAgentVersionReport } from './review/engines/version.ts'
// The CLI-facing review invocation contract: envelope, one-document artifact, receipt verifier and strict diff scope.
export { ReviewInvocationSchema, parseReviewInvocation, invocationJob, artifactText, artifactDigest, verifyArtifact,
  type ReviewInvocation, type ReviewArtifact, type ReviewArtifactUsage, type ReviewReceipt } from './review/invocation.ts'
export { DiffScopeError, strictDiffPaths } from './review/diff.ts'
export { verifyDelegation, delegationDigest, type SignedDelegation, type ReviewDelegationPayload } from './review/delegation.ts'
export { runReviewInvocation, resolveReviewInvocation, type ReviewRunOptions, type ReviewRunResult, type ReviewRunFacts } from './review/runner.ts'
