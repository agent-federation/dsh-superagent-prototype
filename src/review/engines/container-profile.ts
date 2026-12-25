/**
 * The review-engine runner image profile: the engine identity a container launches, and the provider values it may
 * receive (docs/design/reviewer-runtime-container.md, phase 1).
 *
 * In the container profile the image owns the engine, not the launcher. The executable and the PR-Agent release are
 * constants of this module, so a launcher cannot redirect the review to another binary or claim another version, and
 * there is no `--engine-version` flag at all. The caller does choose the model name the envelope records, and the
 * timeout and temp root (this process's `TMPDIR`, never a mounted directory).
 *
 * The only provider configuration that crosses the boundary is a named environment allowlist, read from this process's
 * own environment — that is the launcher's `--env`, and nothing else. There is no environment file: a file would have to
 * be mounted, and the design forbids a provider file inside the container's inputs or outputs. The values read here are
 * also what the caller hands the receipt verifier as `suppliedSecrets`, so `bundle/no-secrets` has something to compare.
 */
import type { PrAgentSetting } from './configure.ts'
import { PR_AGENT_ENV_VALUE_LIMIT, prAgentEnvNameAllowed } from './configure.ts'
import { PR_AGENT_ENGINE_VERSION } from './pr-agent.ts'

/** Where the image installs PR-Agent; the launcher cannot override it in the container profile. */
export const CONTAINER_ENGINE_COMMAND = '/opt/pr-agent/bin/pr-agent'
/** The PR-Agent release the image pins; the launcher cannot override it in the container profile. */
export const CONTAINER_ENGINE_VERSION = PR_AGENT_ENGINE_VERSION
/** The variables the image passes to PR-Agent by default: the provider key and its configuration-model name. */
export const CONTAINER_PROVIDER_ENV_NAMES = ['OPENAI__KEY', 'CONFIG__MODEL'] as const
/**
 * The provider variables the image treats as secrets by default: the key only.
 *
 * The engine environment and the secret scan are two different questions. `CONFIG__MODEL` is a model name the artifact
 * records on purpose (`job.engine.finderModel`), so scanning for it would fail every ordinary container review at
 * `bundle/no-secrets`; a key is never recorded and must always be found. The image owns this list, exactly as it owns
 * the engine command and version, so a deployment cannot widen or narrow the scan.
 */
export const CONTAINER_SECRET_ENV_NAMES = ['OPENAI__KEY'] as const

/** The container profile resolved from the launcher's environment, before the engine is composed. */
export interface ContainerProfile {
  /** The complete `PrAgentSetting` the profile composes: engine, model, budget and the allowlisted provider values. */
  setting: PrAgentSetting
  /** The secret values that were read, one per secret name that had a value, in the secret names' order. */
  suppliedSecrets: string[]
  /** The names whose values are the supplied secrets: the image's secret list, limited to names the environment allowlists. */
  secretNames: string[]
  /** The allowlisted names that were read (with or without a value). */
  envNames: string[]
}

/** A container profile the launcher may not build, and the sentence an operator reads. */
export class ContainerProfileError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContainerProfileError'
  }
}

/**
 * Builds the container profile's `PrAgentSetting` from the process environment.
 *
 * The allowlist defaults to {@link CONTAINER_PROVIDER_ENV_NAMES} and may be replaced by `--engine-env-names`; every name
 * still passes the adapter's own `prAgentEnvNameAllowed`, so a launcher cannot allowlist a token, a credential helper or
 * `PATH`. An allowlisted name that resolves to no value is reported instead of being passed empty, because an empty
 * provider key would surface later as an unexplained PR-Agent failure.
 *
 * `suppliedSecrets` lists the values of the secret names, never the names and never a configuration value: it is what the
 * receipt verifier compares against the artifact, so a model name the artifact records on purpose (`CONFIG__MODEL`) is not
 * in it, and a key that reached the artifact always is.
 */
export function resolveContainerProfile(options: { model?: string; timeoutMs: number; envNames?: readonly string[];
  secretNames?: readonly string[]; env?: NodeJS.ProcessEnv }): ContainerProfile {
  const envNames = [...new Set((options.envNames ?? CONTAINER_PROVIDER_ENV_NAMES).map(name => name.trim()).filter(Boolean))]
  const rejected = envNames.filter(name => !prAgentEnvNameAllowed(name))
  if (rejected.length)
    throw new ContainerProfileError(`the container profile may not pass ${rejected.join(', ')}: the allowlist names a variable the engine may not receive (a token, credential helper or PATH)`)
  const source = options.env ?? process.env
  const values: Record<string, string> = {}
  const missing: string[] = []
  for (const name of envNames) {
    const value = source[name]
    if (value === undefined || value.length === 0) { missing.push(name); continue }
    if (value.length > PR_AGENT_ENV_VALUE_LIMIT)
      throw new ContainerProfileError(`the container profile read ${name} as a value longer than ${PR_AGENT_ENV_VALUE_LIMIT} characters; that is a configuration mistake, not a key`)
    values[name] = value
  }
  if (missing.length)
    throw new ContainerProfileError(`the container profile allowlists ${missing.join(', ')} but the launcher passed no value; pass it as the container environment, never as a file`)
  // A secret name is only evidence of a leak when it was read: a name the launcher allowlists but the image does not treat
  // as a secret (or the other way round) is not scanned, so the scan always matches what the run actually received.
  const secretNames = (options.secretNames ?? CONTAINER_SECRET_ENV_NAMES).filter(name => values[name] !== undefined)
  return {
    setting: {
      command: CONTAINER_ENGINE_COMMAND,
      commandArgs: [],
      model: (options.model ?? '').trim(),
      engineVersion: CONTAINER_ENGINE_VERSION,
      timeoutMs: options.timeoutMs,
      tempRoot: '',
      envNames,
      env: values,
      providerEnvFiles: [],
    },
    suppliedSecrets: secretNames.map(name => values[name]!),
    secretNames,
    envNames,
  }
}
