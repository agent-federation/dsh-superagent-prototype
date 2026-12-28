/**
 * Which model and provider a review runs on, decided before the review job is built (#299).
 *
 * One precedence. The host resolves all of it; the smoke scripts implement its flag/environment subset (`--model`, then
 * `REVIEW_MODEL`), because a script never sees a deployment's `review.model`:
 *
 *   `--model` (a script's own flag) > `review.model` (the deployment) > `REVIEW_MODEL` (this process's environment) > the
 *   session default model
 *
 * A model is recorded provider-qualified (`provider/model`) in the job's `engine.finderModel`: the form the job contract
 * accepts, the form a stored review is keyed on, and the form the review engine's provider resolver reads, so the provider
 * segment is exactly what decides whose credential {@link reviewCredentials} resolves.
 *
 * The reasoning effort is one of the contract's three values, checked by the contract's own schema: a deployment that
 * names an effort its engine cannot run fails at the start of a request, in one sentence naming the setting, and never as
 * a contract error after the pull request's evidence was read.
 *
 * Nothing here reads, copies or writes a credential value. It names the variables a review receives and lets the caller
 * resolve their values through its own seam into the DSH credential store.
 */
import { createHash } from 'node:crypto'
import { REVIEW_LIMITS, REVIEW_REASONING_EFFORTS, isModelIdentifier, reviewEngineModelProblem, type ReviewJob } from './contracts.ts'

/** The variable the container launcher and the smoke scripts already read for the model a review runs on. */
export const REVIEW_MODEL_ENV = 'REVIEW_MODEL'
/** The variable naming the provider a bare model name belongs to, when neither the name nor the setting does. */
export const REVIEW_PROVIDER_ENV = 'REVIEW_PROVIDER'
/** The variable naming the reasoning effort of the model `REVIEW_MODEL` names. */
export const REVIEW_EFFORT_ENV = 'REVIEW_REASONING_EFFORT'
/** The variable carrying the API base of the provider a review runs on: deployment-specific, never a secret. */
export const REVIEW_BASE_URL_ENV = 'REVIEW_API_BASE'
/**
 * The providers a review reads a key for, and the variable each key is resolved under.
 *
 * A provider outside this table and outside {@link REVIEW_KEYLESS_PROVIDERS} has no variable a review knows, so a review
 * pointed at it fails closed at the start of the request and names this table, instead of running with no key and failing
 * inside the engine as an authentication error.
 */
export const REVIEW_PROVIDER_KEYS: Readonly<Record<string, string>> = {
  openai: 'OPENAI__KEY',
  anthropic: 'ANTHROPIC__KEY',
  deepseek: 'DEEPSEEK__KEY',
}
/** The providers a review reads no key for: their engine authenticates another way, so only the base URL is resolved. */
export const REVIEW_KEYLESS_PROVIDERS: readonly string[] = ['vertex', 'bedrock']

/** How a deployment configures the review model: a provider-qualified or bare model name, and optionally an effort. */
export interface ReviewModelSetting { model: string; provider: string; reasoningEffort: string }
/** The deployment's review block as the review path reads it: the checkout a head is read from and the model it runs on. */
export interface ReviewSetting { checkout: string; model: ReviewModelSetting }
/** Where a resolved model came from. */
export type ReviewModelSource = 'flag' | 'environment' | 'setting' | 'session'
/** The model and effort a review runs on, the provider its credential resolves under, and the setting that decided it. */
export interface ResolvedReviewModel { finderModel: string; reasoningEffort?: string; provider: string; source: ReviewModelSource }
/** What the host knows when it resolves a review. */
export interface ReviewModelInput {
  setting: Pick<ReviewSetting, 'model'>
  /** A model one caller names ahead of `review.model`, such as a smoke script's `--model`. The runtime never sets it. */
  flag?: string
  /** `REVIEW_MODEL`, `REVIEW_PROVIDER` and `REVIEW_REASONING_EFFORT`, normally this process's environment. */
  env?: { model?: string; provider?: string; reasoningEffort?: string }
  /**
   * The route a review runs on when nothing configures a model: the session default, resolved by the host. Undefined
   * leaves the job without a model, which is the behaviour of a deployment that configures nothing.
   */
  sessionDefault?: { provider: string; model: string; reasoningEffort?: string }
}

/** The contract's own sentence for a model it refuses. */
const INVALID = 'finderModel must be a model identifier'
/** The setting a resolved model came from, as a sentence a person reads. */
const FROM: Readonly<Record<ReviewModelSource, string>> = { flag: '--model', environment: REVIEW_MODEL_ENV, setting: 'review.model',
  session: 'the session default model' }

/** Whether a string is one of the three effort names the review contract admits. */
export const isReviewEffort = (value: string): boolean => (REVIEW_REASONING_EFFORTS as readonly string[]).includes(value)

/** The provider and model a name names, split at its first `/`; a bare name has no provider. */
export const splitReviewModel = (value: string): { provider?: string; model: string } => {
  const at = value.indexOf('/')
  return at <= 0 ? { model: value } : { provider: value.slice(0, at), model: value.slice(at + 1) }
}

/**
 * The provider-qualified name a review job records, and the provider it runs under.
 *
 * A name that carries a provider keeps it, unless that provider segment is a one-letter drive (`C:/models/...`), which is a
 * filesystem path and not a provider this host can call. A bare name takes the provider named beside it (the setting's
 * `provider`, or `REVIEW_PROVIDER`), and failing that the provider the session default runs on: a deployment whose
 * sessions run on one provider reviews with a model that provider serves without repeating its name everywhere.
 */
export function reviewProviderOf(input: { name: string; provider?: string; fallback?: string }):
  { provider: string; finderModel: string } | { error: string } {
  const name = input.name.trim()
  const split = splitReviewModel(name)
  // A `C:/models/...` name is a filesystem path, not a provider: it is treated as a bare name and qualified below.
  const drive = split.provider !== undefined && /^[A-Za-z]$/.test(split.provider) && split.model.startsWith('/')
  if (!isModelIdentifier(drive ? split.model : name))
    return { error: `${name || '(empty)'} is ${INVALID}: expected 1 to ${REVIEW_LIMITS.model} characters, and segments separated by a single '/', '.', ':' or '@'` }
  if (split.provider !== undefined && !drive) {
    if (!isModelIdentifier(split.provider) || split.model.length === 0 || !isModelIdentifier(split.model))
      return { error: `${name} is ${INVALID}: a provider-qualified name needs a provider and then a model` }
    return { provider: split.provider, finderModel: name }
  }
  const provider = input.provider?.trim() || input.fallback?.trim()
  if (!provider) return { error: `${name} names no provider: write it as <provider>/${name}, or name the provider in review.model.provider` }
  if (!isModelIdentifier(provider)) return { error: `the review provider ${provider} is ${INVALID}` }
  return { provider, finderModel: `${provider}/${name}` }
}

/**
 * The model the deployment configures, with where it came from: a flag a caller passed, then the setting, then the
 * environment, then the session default.
 *
 * The setting outranks `REVIEW_MODEL` on purpose. `REVIEW_MODEL` is not a general model override: it is the variable the
 * review image and the smoke scripts have always read, and a service that inherits it from its own launching shell (a
 * deploy script, a Docker `--env`, a shell profile) must not silently move every review a configured deployment runs. The
 * precedence the deployment documents is therefore `--model` > `review.model` > `REVIEW_MODEL` > the session default, in
 * which `--model` is a caller's flag and `REVIEW_MODEL` is the fallback for a deployment that configures no model.
 */
function selected(input: ReviewModelInput): { value: string; source: ReviewModelSource } | undefined {
  const flag = input.flag?.trim()
  if (flag) return { value: flag, source: 'flag' }
  const setting = input.setting.model.model.trim()
  if (setting) return { value: setting, source: 'setting' }
  const env = input.env?.model?.trim()
  if (env) return { value: env, source: 'environment' }
  // A variable that was set to whitespace is a model written and not a model, reported like the blank setting above.
  if ((input.env?.model?.length ?? 0) > 0) return { value: '', source: 'environment' }
  return undefined
}

/** The first non-empty effort among the candidates, or the empty string when none is set. */
const firstEffort = (...values: (string | undefined)[]): string => values.map(value => value?.trim() ?? '').find(value => value.length > 0) ?? ''

/**
 * Resolves the model and reasoning effort one review runs on, or the sentence explaining why it cannot.
 *
 * The model follows the precedence above. The effort is the first one named: `review.reasoningEffort`, then
 * `REVIEW_REASONING_EFFORT`, then — only when the model itself is the session default — the session default's effort. A
 * model the deployment names gets the effort that same deployment chose, or the provider's own default, never the effort
 * of a different model the deployment happens to run its sessions on.
 */
export function resolveReviewModel(input: ReviewModelInput):
  { ok: true; resolved: ResolvedReviewModel } | { ok: false; error: string; unconfigured?: boolean } {
  const pick = selected(input)
  // A setting that holds only whitespace is still a setting that was written, and it is reported as the invalid value it is
  // rather than falling through to the next candidate and leaving an operator's typo in place.
  const name = pick?.value ?? input.sessionDefault?.model?.trim() ?? ''
  // A value that was written and holds only whitespace is reported as the invalid model it is, naming where it was written.
  if (!name && (input.setting.model.model.length > 0 || (input.env?.model?.length ?? 0) > 0 && pick !== undefined))
    return { ok: false, error: `The review model from ${pick?.source === 'environment' ? FROM.environment : FROM.setting} cannot be used: ${INVALID}: the value is blank` }
  // Nothing names a model anywhere: that is the deployment that configured none, not one whose model is wrong. It is told
  // apart so a host can keep the engine's own identity instead of refusing reviews nobody asked to configure.
  if (!name) return { ok: false, unconfigured: true, error: `No review model is configured: set review.model, set ${REVIEW_MODEL_ENV} in the service environment, or give the session a default model` }
  // The provider is named by the setting, or by `REVIEW_PROVIDER`, or else by the model itself. The session default's
  // provider is deliberately not borrowed: a model id the session runs elsewhere need not exist on that provider.
  const beside = input.setting.model.provider.trim() || input.env?.provider
  const qualified = reviewProviderOf({ name, ...beside?.trim() ? { provider: beside } : {},
    // The session default is the only thing left that can name a provider for a model nobody qualified.
    ...name === input.sessionDefault?.model?.trim() && input.sessionDefault?.provider ? { fallback: input.sessionDefault.provider } : {} })
  const from = pick ? FROM[pick.source] : FROM.session
  if ('error' in qualified) return { ok: false, error: `The review model from ${from} cannot be used: ${qualified.error}` }
  const effort = firstEffort(input.setting.model.reasoningEffort, input.env?.reasoningEffort, pick === undefined ? input.sessionDefault?.reasoningEffort : '')
  const problem = reviewEngineModelProblem({ finderModel: qualified.finderModel, ...effort ? { reasoningEffort: effort as ReviewJob['engine']['reasoningEffort'] } : {} })
  // A refused effort is reported as the effort it is, not as a bad model: the two are different settings to fix.
  if (problem !== undefined)
    return { ok: false, error: effort && problem.startsWith('review.reasoningEffort')
      ? `The review reasoning effort ${effort} (from ${from}) cannot be used: ${REVIEW_REASONING_EFFORTS.join(', ')} are the supported efforts`
      : `The review model from ${from} cannot be used: ${problem}` }
  return { ok: true, resolved: { finderModel: qualified.finderModel, provider: qualified.provider, ...effort ? { reasoningEffort: effort } : {},
    source: pick?.source ?? 'session' } }
}

/** The variable names a review of a model is given, in resolution order. */
export interface ReviewCredentials { provider: string; names: string[] }
/** Why a review's provider has no credential a review can resolve: one closed reason and the sentence naming what to set. */
export interface ReviewCredentialProblem { reason: 'review_provider_unkeyed'; message: string }
/**
 * The allowlisted variable names a review's credential is resolved under, or why this provider has none.
 *
 * The base URL comes first because it is not a secret and a deployment often needs to set it; the key follows. A provider
 * in {@link REVIEW_KEYLESS_PROVIDERS} reads no key. Any other provider outside {@link REVIEW_PROVIDER_KEYS} is refused
 * here, before evidence is read, so a deployment pointed at a provider nobody wrote a key variable for learns so at the
 * start of the request rather than as an authentication failure inside the engine.
 */
export function reviewCredentials(finderModel: string): ReviewCredentials | ReviewCredentialProblem {
  const { provider } = splitReviewModel(finderModel)
  if (provider === undefined) return { reason: 'review_provider_unkeyed', message: `The review model ${finderModel} names no provider, so no review credential can be resolved for it` }
  const key = REVIEW_PROVIDER_KEYS[provider]
  if (key !== undefined) return { provider, names: [REVIEW_BASE_URL_ENV, key] }
  if (REVIEW_KEYLESS_PROVIDERS.includes(provider)) return { provider, names: [REVIEW_BASE_URL_ENV] }
  return { reason: 'review_provider_unkeyed', message: `The review provider ${provider} reads no credential: a review resolves a key for ${Object.keys(REVIEW_PROVIDER_KEYS).join(', ')}, or runs on ${REVIEW_KEYLESS_PROVIDERS.join(' or ')}` }
}
/** Whether a name whose value a review receives holds a secret: the key always does, the base URL never does. */
export const isReviewSecretName = (name: string): boolean => name !== REVIEW_BASE_URL_ENV

/**
 * Orders two strings by UTF-16 code unit: a total order that does not depend on the host's locale.
 *
 * A digest is compared between deployments, so the order it folds in must be the same everywhere. `localeCompare` is not:
 * two hosts with different `LANG` would order the same credential names differently and report two credential sets where
 * there is one, which is the false alarm the digest exists to rule out.
 */
const byCodeUnit = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0

/**
 * A digest of the credential names a review receives and which of them had a value, safe to log: it lets an operator
 * compare two deployments' credential sets without a key ever appearing in a log line or a record.
 */
export const reviewCredentialsDigest = (names: readonly string[]): string => createHash('sha256').update([...names].sort(byCodeUnit).join('\n')).digest('hex').slice(0, 16)
