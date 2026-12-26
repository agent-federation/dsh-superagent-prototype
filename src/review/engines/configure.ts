/**
 * Composes the optional PR-Agent engine from a deployment's configuration and the host's reviewed head.
 *
 * The deployment names the executable, its arguments, the model, the engine version, the timeout, the temp root and — the
 * only source of credentials — an explicit allowlist of provider/config variable names, each read from a value the
 * operator supplied or from an operator-owned environment file. The child environment is built from that allowlist
 * alone: `process.env` is never inherited, so a variable this allowlist does not name (a Git host token, a credential
 * helper, `GH_CONFIG_DIR`, the deployment's own service secret) cannot reach PR-Agent.
 *
 * The host hands this engine the disposable copy of the reviewed head the review service checked out. The adapter copies
 * it into its own workspace and never writes to it, so the reviewed checkout a review is read from stays untouched.
 *
 * Nothing here is the #222 boundary: the child runs as the deployment user with the host's view of the network, and the
 * engine has no cancellation. The allowlist removes credentials, not reach, so this module claims neither isolation nor
 * egress control.
 */
import { readFileSync } from 'node:fs'
import type { ReviewEngine, ReviewedHead } from '../../app/review-engine.ts'
import type { ReviewEngineConfig } from '../service.ts'
import type { ReviewJob } from '../contracts.ts'
import type { ReviewOutcome } from '../evidence.ts'
import { createPrAgentReviewEngine, PR_AGENT_ENGINE_VERSION, type PrAgentEngineOptions, type PrAgentRunner } from './pr-agent.ts'

/** Largest environment value a deployment may hand the child; a larger value is a configuration mistake, not a secret size. */
export const PR_AGENT_ENV_VALUE_LIMIT = 8_000
/** Largest environment file read for the allowlist; a provider file is a handful of lines, never a document. */
const MAX_ENV_FILE_BYTES = 64 * 1024

/**
 * The PR-Agent configuration a deployment sets, as the deployment schema parsed it. Every value is optional except
 * `command`: an absent block leaves reviews on Guardian, and a block without command names nothing to run.
 */
export interface PrAgentSetting {
  /** Executable run as the review engine: `pr-agent`, or an absolute path. */
  command: string
  /** Arguments before the adapter's own flags, such as `-m` or a wrapper's flags. */
  commandArgs: readonly string[]
  /** Model name recorded for attribution; PR-Agent reads the model itself through the allowlisted configuration. */
  model: string
  /** Engine version recorded in the review identity; empty takes the version this build was written against. */
  engineVersion: string
  /** Hard ceiling of one run in milliseconds; the review job's own budget can still lower it. */
  timeoutMs: number
  /** Parent directory of the disposable run directory; empty takes the system temp directory. */
  tempRoot: string
  /** Allowlisted variable names read from `env`. */
  envNames: readonly string[]
  /** Allowlisted variable values the operator sets in the deployment file itself. */
  env: Readonly<Record<string, string>>
  /** Operator-owned files whose `NAME=value` lines retain values for allowlisted names only. */
  providerEnvFiles: readonly string[]
}

/** The identity reviews run under, and the adapter that runs them: what {@link prAgentEngine} resolves. */
export interface PrAgentComposition {
  /** The engine identity the review job carries and the stored record keys on. */
  identity: ReviewEngineConfig
  /** The engine the host runs a job with. */
  engine: ReviewEngine
  /** Why the configured block could not be used, when it could not: the deployment then refuses PR-Agent requests. */
  problem?: string
}

/**
 * Environment variable names a child may never be given, whatever the deployment allowlists: a Git host credential, a
 * credential helper, a Git configuration location, or anything named like a secret. The allowlist is a provider and
 * configuration list, never a way to hand PR-Agent access to the host it runs on.
 */
const FORBIDDEN = /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|^(?:GIT|SSH|GH|GITHUB)_/i
/** Non-secret configuration names the secret-shaped filter would otherwise reject. */
const NON_SECRET_CONFIG = new Set(['CONFIG__CUSTOM_MODEL_MAX_TOKENS'])
/** The names a value may be given under: an uppercase shell-variable name. */
const NAME = /^[A-Z][A-Z0-9_]{0,127}$/

/** Whether a name is one the child may be handed: an uppercase variable name the adapter cannot use as a Git credential. */
export function prAgentEnvNameAllowed(name: string): boolean {
  // PATH is fixed by the adapter; letting the allowlist replace it would let a deployment choose the child's command lookup.
  return NAME.test(name) && name !== 'PATH' && (!FORBIDDEN.test(name) || NON_SECRET_CONFIG.has(name))
}

/**
 * Reads the `NAME=value` lines of one environment file, keeping only the allowlisted names.
 *
 * A file is operator-owned configuration, not a credential helper: it may hold the provider key. Values of names outside
 * the allowlist are ignored rather than forwarded, so a file that also carries a Git token hands over only what was
 * allowlisted. A missing or unreadable file is an operator error, reported as one sentence naming the file.
 */
export function readProviderEnvFile(path: string, names: readonly string[]): { values: Record<string, string>; error?: string } {
  let text: string
  try {
    const bytes = readFileSync(path)
    if (bytes.byteLength > MAX_ENV_FILE_BYTES) return { values: {}, error: `The PR-Agent environment file ${path} is larger than ${MAX_ENV_FILE_BYTES} bytes` }
    text = bytes.toString('utf8')
  } catch (error) {
    return { values: {}, error: `The PR-Agent environment file ${path} could not be read: ${error instanceof Error ? error.message : String(error)}` }
  }
  const wanted = new Set(names)
  const values: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const at = trimmed.indexOf('=')
    if (at <= 0) continue
    const name = trimmed.slice(0, at).trim()
    if (!wanted.has(name)) continue
    const value = trimmed.slice(at + 1).trim().replace(/^(['"])(.*)\1$/, '$2')
    if (value.length > PR_AGENT_ENV_VALUE_LIMIT) return { values: {}, error: `The PR-Agent environment file ${path} sets ${name} to a value longer than ${PR_AGENT_ENV_VALUE_LIMIT} characters` }
    values[name] = value
  }
  return { values }
}

/**
 * Builds the child environment from the allowlist alone.
 *
 * The result starts empty: a name is in it only because the allowlist named it, and an allowlisted name with no value
 * anywhere is reported rather than passed empty, because a provider key that silently reads as unset would surface as
 * an unexplained PR-Agent failure. Files are read in order and an explicit `env` value wins over a file's.
 */
export function prAgentChildEnvironment(setting: Pick<PrAgentSetting, 'envNames' | 'env' | 'providerEnvFiles'>):
  { env: NodeJS.ProcessEnv; error?: string } {
  const names = [...new Set(setting.envNames)]
  const rejected = names.filter(name => !prAgentEnvNameAllowed(name))
  if (rejected.length) return { env: {}, error: `The PR-Agent environment allowlist names variables it may not pass (${rejected.join(', ')}); a token, credential helper or shell-variable name is never handed to PR-Agent` }
  const env: NodeJS.ProcessEnv = {}
  for (const file of setting.providerEnvFiles) {
    const read = readProviderEnvFile(file, names)
    if (read.error) return { env: {}, error: read.error }
    for (const [name, value] of Object.entries(read.values)) env[name] = value
  }
  for (const name of names) {
    const value = setting.env[name]
    if (value === undefined) continue
    if (value.length > PR_AGENT_ENV_VALUE_LIMIT) return { env: {}, error: `The PR-Agent environment value for ${name} is longer than ${PR_AGENT_ENV_VALUE_LIMIT} characters` }
    env[name] = value
  }
  const missing = names.filter(name => env[name] === undefined)
  if (missing.length) return { env: {}, error: `The PR-Agent environment allowlist names variables with no value in env or providerEnvFiles: ${missing.join(', ')}` }
  return { env }
}

/**
 * Resolves the configured PR-Agent block into the identity reviews are keyed on and the engine that runs them.
 *
 * The identity always names a `version` and, when the block sets one, a `finderModel`, so a PR-Agent review's fingerprint
 * identifies the backend even when the operator omitted the version. `engineVersion` is what the adapter prefixes every
 * refusal and summary with; the installed release is the operator's to pin, and the startup probe reports it.
 *
 * `commandArgs` may hold wrapper flags, but not the adapter's own `--diff-file` or `--json-output`: those are what bind the
 * run to the pinned diff and to the result that is read back.
 */
export function prAgentEngine(setting: PrAgentSetting, options: { runner?: PrAgentRunner } = {}): PrAgentComposition {
  const version = setting.engineVersion.trim() || PR_AGENT_ENGINE_VERSION
  const finderModel = setting.model.trim() || undefined
  const identity: ReviewEngineConfig = { name: 'pr-agent', version, ...finderModel === undefined ? {} : { finderModel } }
  const command = setting.command.trim()
  if (!command) return { identity, engine: unconfiguredPrAgent('no command is set'), problem: 'The PR-Agent configuration is invalid: pr-agent.command is required when the block is present' }
  if (setting.commandArgs.some(arg => arg === '--diff-file' || arg === '--json-output'))
    return { identity, engine: unconfiguredPrAgent('commandArgs overrides an adapter flag'), problem: 'The PR-Agent configuration is invalid: pr-agent.commandArgs must not set --diff-file or --json-output, which the adapter owns' }
  const environment = prAgentChildEnvironment(setting)
  if (environment.error) return { identity, engine: unconfiguredPrAgent(environment.error), problem: environment.error }
  const adapter: PrAgentEngineOptions = {
    command, commandArgs: [...setting.commandArgs], env: environment.env, engineVersion: version,
    ...finderModel === undefined ? {} : { model: finderModel },
    timeoutMs: setting.timeoutMs, ...setting.tempRoot ? { tempRoot: setting.tempRoot } : {},
    ...options.runner ? { runner: options.runner } : {},
  }
  const engine = createPrAgentReviewEngine(adapter)
  // The host hands the engine the disposable copy of the reviewed head the review service made; the adapter copies it into
  // its own workspace. Only the copy the service owns is offered, so no run can name the deployment's repository checkout.
  return { identity, engine: { run: (job: ReviewJob, head: ReviewedHead) => engine.run(job, head) } }
}

/** The engine a deployment whose PR-Agent block is unusable gets: every request refused with the configuration problem. */
function unconfiguredPrAgent(reason: string): ReviewEngine {
  return { run: async (): Promise<ReviewOutcome<never>> => ({ ok: false, refusal: { reason: 'evidence_unavailable', message: `PR-Agent review refused: ${reason}` } }) }
}
