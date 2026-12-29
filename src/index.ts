/** Main plugin entry: mounts the Runtime and provides its restart callback for deployment account changes. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { Runtime } from './app/runtime.ts'
import { Config, machineOf, type DeploymentConfig, type Machine } from './deployment.ts'
import { installLogSink } from './infra/log-sink.ts'
import { assertEngines, dshRuntimeVersion, readEngines } from './preflight.ts'

export const name = 'dsh-superagent'
export const inject = ['agents', 'sessionController', 'modelController', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets', 'tools', 'systemPrompt', 'skills', 'webServer', 'llm', 'subprocess']
export { Config }
export async function apply(ctx: Context, config: DeploymentConfig): Promise<void> {
  // DSH's ctx.logger records into memory and writes no process log, so without this sink every notice this plugin
  // records is silent (#319). Registered first, so a failure below is stated through it.
  const { ready: logSink } = installLogSink(ctx)
  // Every notice of this plugin, a failing start included, is recorded on its own named logger, where the process log
  // receives it: `ctx.logger.error` calls the service-level logger, which the sink registered for this name does not serve.
  const logger = ctx.logger('dsh-superagent')
  // Fail here, naming the required range and running version, instead of failing later inside a DSH or Node runtime call.
  const dsh = dshRuntimeVersion(ctx)
  if (!dsh) logger.warn('dsh-superagent could not determine the running DSH version; skipping the engines.dsh startup check')
  assertEngines({ dsh, node: process.versions.node, engines: readEngines() })
  const machine = machineOf(config)
  // The management panel provides its own settings UI, so disable DSH's auto-generated settings page.
  ctx.inject(['settings'], child => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  // Volatile limits update in place without a restart; account changes restart dsh-superagent. DSH's settings service stops
  // serving this entry while dsh-superagent restarts and rereads it only on a configuration write, so trigger `describe()`
  // after restart to keep open configuration forms editable without a page reload.
  // TODO: drop the read once DSH's settings service rereads an entry whose plugin becomes active again.
  const restart = (): void => {
    ctx.fiber.restart().then(() => { ctx.get('settings')?.describe() }).catch((error: unknown) => { logger.error('dsh-superagent restart failed: %s', String(error)) })
  }
  // Everything this start does before it serves is one guarded start, the construction included: a constructor that fails
  // throws past every caller's guard, and the loader's catch then keeps the process serving (see below).
  let runtime: Runtime | undefined
  let failure: { error: unknown } | undefined
  try {
    runtime = new Runtime(ctx, machine, restart)
    ctx.effect(() => async () => { await runtime?.stop() })
    await runtime.ready
  } catch (error) {
    failure = { error }
  }
  if (failure) {
    // This start does not mount the orchestrator, so it must not outlive it: a state lock another process holds is the
    // common case (a restart that beats the stale window), and a start left serving here answers the web UI with no
    // management API, no Source and no workers while a supervisor reports it active. Releasing frees the lock, the database
    // and the timers the failed start took; the process log then says why, and the process ends for `Restart=on-failure`.
    // Neither the release nor the sink may stop that: nothing the start took is left behind, but a teardown that throws
    // must not become the reason this start is ending, and a sink that rejects must not stop the exit below.
    try {
      await runtime?.stop()
    } catch (stopError) {
      logger.warn('dsh-superagent could not release a failed start cleanly: %s', String(stopError))
    }
    try {
      await logSink
    } catch { /* the sink states its own failure on stdout */ }
    logger.error('dsh-superagent could not start, so the process exits non-zero to be restarted: %s', String(failure.error))
    // The loader swallows a rejected `apply`: on the startup path it catches the failure, logs it and keeps the process —
    // and with it the web server — running (cordis-plugin-loader, `loader.update`), so this start ends the process itself,
    // non-zero, for `Restart=on-failure` to retry. A process that cannot mount its orchestrator is not a runtime, and a
    // supervisor that sees `active` supervises nothing. Ending here, after the sink wrote its line synchronously, keeps the
    // sentence that says why from being lost with the process.
    process.exit(1)
  }
  // Nothing failed, so the start mounted the orchestrator; the failure path above ended the process.
  const mounted = runtime as Runtime
  await logSink
  logger.info(mounted.configured() ? 'dsh-superagent ready; the Superagent sidebar entry opens the management panel' : `dsh-superagent is waiting for setup: ${mounted.setupProblem?.detail ?? ''}`)
  logger.info(operatorLine(machine))
}
/**
 * The startup line that says how to become this instance's operator: the file the deployment provisioned, the credential
 * form it is presented in, and the header that makes it an operator. The file path is public — it is a setting of the
 * deployment — while the secret inside it is never read here, logged, or named: a deployment whose operator credential is a
 * secret nobody can find is a deployment that cannot be administered (`docs/runbooks/org-runtime.md`).
 */
export function operatorLine(machine: Machine): string {
  const { operator, credentialFile } = machine.bootstrap
  if (credentialFile === '') {
    return 'dsh-superagent has no operator credential: the deployment sets no bootstrap.credentialFile, so the management panel is read-only until one is provisioned'
  }
  return `dsh-superagent operator: paste the 43-character secret from ${credentialFile} into the panel's operator field; the API admits it as `
    + `Authorization: Bearer management-bootstrap-<secret> with x-orchestrator-principal: operator (operator ${operator})`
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
