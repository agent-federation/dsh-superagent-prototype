/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, constants, lstatSync, readFileSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { SetupError } from './setup.ts'
import { resolveSandboxConfig, SandboxConfigSchema, validateSandboxConfig, type SandboxConfig } from './sandbox/config.ts'
import type { TelegramBot } from './sources/telegram-config.ts'
import { BOOTSTRAP_CREDENTIAL_PREFIX, validSecret } from './app/token.ts'
import { prAgentEnvNameAllowed, type PrAgentSetting } from './review/engines/configure.ts'
import type { ReviewSetting } from './review/model.ts'
import type { CheckoutSource } from './review/head.ts'
import type { SessionBindingsBlock } from './session-bindings/config.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  bootstrap: s.object({
    // Empty disables the bootstrap; a name is validated where the grant is read, so an incomplete setting fails there.
    operator: s.string().default('')
      .description('Operator name of the deployment-provisioned bootstrap credential; empty disables the bootstrap.'),
    scopes: s.array(s.string()).default([]).description('Scopes the bootstrap credential holds, which it cannot hand on beyond.'),
    credentialFile: s.string().default('').description('Absolute path of the file holding the bootstrap credential\'s secret (43 base64url characters), read at startup with the service token\'s private-file discipline.'),
  }).description('Deployment-provisioned bootstrap operator credential (C-3a.2). It admits one named operator that issues its own short-lived credentials; it is never a browser or panel credential.'),
  scratchRoot: s.string().default('')
    .description('Absolute path of the directory disposable Worker files are created in: each run\'s own directory is removed when it '
      + 'ends, and a startup removes what a crash left behind. Empty takes `<stateDir>/scratch`. Name a directory on a disk with room '
      + 'larger than the host\'s tmpfs: a full scratch root fails every Worker command (ENOSPC) and is reported as a health entry (#371).')
    .volatile(),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
  sandbox: s.object({
    enabled: s.boolean().default(false).description('Enable rootless-Docker Worker execution sandboxes (U16-C). Off by default.'),
    brokerFs: s.string().default('').description('Dedicated fixed-size filesystem holding host-only broker data.'),
    socketRoot: s.string().default('').description('Short directory for broker Unix sockets (default /run/user/<uid>/dsh-broker).'),
    image: s.string().default('').description('Immutable Worker toolchain image reference pinned by digest.'),
    bootstrapPath: s.string().default('').description('Absolute path of the host-built static bootstrap binary.'),
    bootstrapDigest: s.string().default('').description('SHA-256 of the bootstrap binary (64 lowercase hex).'),
    helperPath: s.string().default('').description('Host-only peer-identity helper binary (default <stateDir>/broker/bin/dsh-peer-helper).'),
    gatePath: s.string().default('').description('Host-only Git gate binary (default <stateDir>/broker/bin/dsh-git-gate).'),
    gitPath: s.string().default('/usr/bin/git').description('Absolute path of the host Git binary.'),
    dockerBinary: s.string().default('/usr/bin/docker').description('Absolute path of the Docker CLI.'),
    dockerHost: s.string().default('').description('Pinned rootless Docker endpoint (default unix:///run/user/<uid>/docker.sock).'),
    baseBranch: s.string().default('main').description('Base branch mirrored into each Assignment and never pushed to.'),
    branchPrefix: s.string().default('agent/').description('Prefix of the Ticket branch name.'),
    capabilityTtlSeconds: s.number().default(43200).description('Lifetime of a per-Assignment capability token, in seconds.'),
    releaseTimeoutSeconds: s.number().default(120).description('Seconds the bootstrap waits for the release line.'),
    brokerFsBytes: s.number().default(1610612736).description('Expected total size of BROKER_FS in bytes.'),
    releaseDirectory: s.string().default('').description('Host directory holding per-sandbox release FIFOs (default <stateDir>/sandbox/releases).'),
  }).description('U16-C Worker execution sandbox configuration. Disabled by default.'),
  // The optional PR-Agent review backend (#198). Absent, reviews stay on Guardian and a deployment is unchanged.
  prAgent: s.object({
    command: s.string().default('')
      .description('PR-Agent executable the review engine runs: a command name or an absolute path. Required when the block is present; empty leaves reviews on Guardian.'),
    commandArgs: s.array(s.string()).default([])
      .description('Arguments before the adapter\'s own flags, such as -m or a wrapper\'s flags. The adapter owns --diff-file and --json-output.'),
    model: s.string().default('')
      .description('Model name recorded in the review result for attribution. PR-Agent reads the model it actually uses from its own allowlisted configuration.'),
    engineVersion: s.string().default('')
      .description('PR-Agent version recorded in the review identity; empty takes the version this build was written against. It is a label, not a probe of the installed binary.'),
    timeoutMs: s.number().min(60_000).max(1_800_000).step(1).default(600_000)
      .description('Hard ceiling of one PR-Agent run in milliseconds; the review job\'s own budget can still lower it.'),
    tempRoot: s.string().pattern(/^$|^\//).default('')
      .description('Parent directory of the disposable PR-Agent run directory; empty takes the system temp directory.'),
    envNames: s.array(s.string()).default([])
      .description('Explicit allowlist of provider and configuration variable names the PR-Agent child may receive. The child environment starts empty and never inherits the deployment\'s environment; a name that looks like a token, credential or Git/SSH variable is refused.'),
    env: s.any().default({})
      .description('Values for allowlisted names set directly in the deployment file. Non-secret provider configuration belongs here; a secret is better kept in an operator-owned file. Volatile: read on each review.').volatile(),
    providerEnvFiles: s.array(absolute('Operator-owned NAME=value file retaining values for allowlisted names only.')).default([])
      .description('Environment files whose NAME=value lines fill allowlisted names; only allowlisted names are retained, so a file that also holds a Git token hands over only what was allowlisted. Volatile: read on each review.').volatile(),
  }).description('Optional PR-Agent review backend (#198). Absent, reviews run on Guardian and the deployment behaves exactly as before.'),
  review: s.object({
    checkout: s.string().pattern(/^$|^\//).default('')
      .description('Absolute path of the Git clone a reviewed head is read from. Empty keeps the legacy fallback to the Execution settings directory root; set this to the clone when that root is a parent directory.'),
    model: s.object({
      model: s.string().default('')
        .description('Model reviews run on, provider-qualified (openai/glm-5.4) or bare (glm-5.4, with review.model.provider). Empty takes REVIEW_MODEL, then the session default model. Volatile: read on each review.').volatile(),
      provider: s.string().default('')
        .description('Provider a bare review.model belongs to; empty takes REVIEW_PROVIDER, then the provider of the session default model. Volatile: read on each review.').volatile(),
      reasoningEffort: s.string().default('')
        .description("Reasoning effort both review passes run with: low, medium or high. Empty takes REVIEW_REASONING_EFFORT, then the session default's effort. Volatile: read on each review.").volatile(),
    }).description('The model reviews run on. The precedence is --model, then REVIEW_MODEL, then review.model.model, then the session default model.'),
  }).description('Host review checkout and model. The reviewed head is read from an existing clone; a review never clones or fetches on its own.'),
  // The optional host-owned session-bindings writer (#331, design §1.4). Off unless configured; the writer registers no tool.
  sessionBindings: s.any()
    .description('Host-owned `agent-federation/session-bindings.json` writer: one orchestrator mark, an exact-session override with an expiry, and the file path. Disabled by default. Operator surface: the `session-bindings check --dry-run` CLI.'),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  /** The directory disposable Worker files are created in; empty takes `<stateDir>/scratch` (#371). */
  scratchRoot: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
  sandbox: SandboxConfig
  /** The deployment-provisioned bootstrap credential: a named operator with explicit scopes whose secret comes from a file. */
  bootstrap: BootstrapGrant
  /** The optional PR-Agent review backend; only its command is required, and an empty command leaves reviews on Guardian. */
  prAgent: PrAgentSetting
  /** The host-side review: the clone a reviewed head is read from and the model it runs on. */
  review: ReviewSetting
  /** The host-owned session-bindings writer's block (#331), read as written (absent is absent); `Runtime` validates it at boot. */
  sessionBindings: SessionBindingsBlock | undefined
}
/** What the deployment provisions at startup so a fresh instance has one operator that can issue credentials for itself. */
export interface BootstrapGrant {
  readonly operator: string
  readonly scopes: readonly string[]
  /** The bootstrap credential as presented, or empty when the deployment provisions none. */
  readonly credential: string
  /**
   * The deployment's file the secret is read from, or empty when the deployment provisions none. It is a setting, not a
   * secret: the startup line names it, so the operator can find the credential that makes the instance administrable.
   */
  readonly credentialFile: string
}

/**
 * Read the deployment-provisioned bootstrap credential. The secret comes from a file the deployment owns and reads like the
 * service token: a regular file of the same user, `0600`, never a symlink and never logged. An incomplete or unreadable
 * bootstrap setting fails startup with the reason, because an instance that silently runs without its operator cannot be
 * administered.
 * @throws Error when the setting is incomplete, the file is unreadable, insecure or holds something other than the secret.
 */
export function bootstrapGrant(setting: { operator: string; scopes: readonly string[]; credentialFile: string }): BootstrapGrant {
  const { operator, scopes, credentialFile } = setting
  if (operator === '' && credentialFile === '' && scopes.length === 0) return { operator: '', scopes: [], credential: '', credentialFile: '' }
  if (operator === '') throw new Error('dsh-superagent bootstrap is incomplete: bootstrap.operator is required with bootstrap.credentialFile')
  if (credentialFile === '') throw new Error('dsh-superagent bootstrap is incomplete: bootstrap.credentialFile is required with bootstrap.operator')
  if (scopes.length === 0) throw new Error('dsh-superagent bootstrap needs at least one scope in bootstrap.scopes')
  return { operator, scopes: [...scopes], credential: managedSecret(credentialFile), credentialFile }
}

/**
 * Read the secret the deployment provisioned in `credentialFile`, under the private-file discipline the service token has:
 * a regular file of this user, `0600`, never a symlink and never logged, holding exactly the canonical secret.
 *
 * A start reads it through `bootstrapGrant`, which fails startup with the reason; a running instance reads the same file
 * again when its adopted credential has expired (#387), so the two reads are one predicate and a file a start accepts is a
 * file a re-adoption accepts. Re-reading it is not a privilege escalation: it is the deployment's own file, owned by the
 * process user, and a restart already reads it.
 * @throws Error naming the file, never its contents, when it is unreadable, insecure, foreign-owned or malformed.
 */
export function managedSecret(credentialFile: string): string {
  let stats
  try { stats = lstatSync(credentialFile) }
  catch (error) { throw new Error(`dsh-superagent cannot read the bootstrap credential at ${credentialFile}: ${reason(error)}`) }
  if (!stats.isFile()) throw new Error(`The bootstrap credential at ${credentialFile} is not a regular file`)
  if (stats.isSymbolicLink() || (stats.mode & 0o077) !== 0) throw new Error(`The bootstrap credential at ${credentialFile} must be a regular file only its owner can read (0600)`)
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) throw new Error(`The bootstrap credential at ${credentialFile} is not owned by this user`)
  const secret = readFileSync(credentialFile, 'utf8').trim()
  // The canonical form the authenticating classifier requires, so a file this accepts is one that can actually present.
  if (!validSecret(secret)) throw new Error(`The bootstrap credential at ${credentialFile} is malformed: expected 43 canonical base64url characters`)
  return `${BOOTSTRAP_CREDENTIAL_PREFIX}${secret}`
}

const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs } = config
  const scratch = String(readable(config.scratchRoot, '')).trim()
  if (scratch !== '' && !isAbsolute(scratch)) throw new Error('dsh-superagent scratchRoot must be an absolute path, or empty for <stateDir>/scratch')
  const sandbox = resolveSandboxConfig(SandboxConfigSchema.parse(config.sandbox ?? {}), stateDir)
  const problems = validateSandboxConfig(sandbox)
  if (problems.length) throw new Error(`dsh-superagent sandbox configuration is invalid: ${problems.join('; ')}`)
  const bootstrap = bootstrapGrant(config.bootstrap ?? { operator: '', scopes: [], credentialFile: '' })
  return { stateDir, scratchRoot: scratch, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, sandbox, bootstrap,
    prAgent: prAgentSetting(config.prAgent), review: reviewSetting(config.review), sessionBindings: config.sessionBindings }
}

/** Read a plain or volatile value; an absent block uses the fallback. */
function readable<T>(value: T | { get(): T } | undefined, fallback: T): T {
  if (value === undefined) return fallback
  return typeof (value as { get?: unknown }).get === 'function' ? (value as { get(): T }).get() : value as T
}

/**
 * Reads the optional PR-Agent block, refusing an allowlist that could hand the child a credential or a shell-variable name.
 * An absent block reads as an empty command, which keeps reviews on Guardian and leaves a deployment unchanged.
 */
export function prAgentSetting(block: DeploymentConfig['prAgent'] | undefined): PrAgentSetting {
  const envNames = readable(block?.envNames, [])
  const env = readable(block?.env, {})
  const providerEnvFiles = readable(block?.providerEnvFiles, [])
  if (!envNames.every(name => typeof name === 'string')) throw new Error('dsh-superagent prAgent.envNames must be a list of variable names')
  const envValues = env as Record<string, unknown>
  if (typeof envValues !== 'object' || envValues === null || Array.isArray(envValues)
    || Object.values(envValues).some(value => typeof value !== 'string'))
    throw new Error('dsh-superagent prAgent.env must be an object of string values')
  const rejected = envNames.filter(name => !prAgentEnvNameAllowed(name))
  if (rejected.length) throw new Error(`dsh-superagent prAgent.envNames may not name ${rejected.join(', ')}: a token, credential or Git/SSH variable is never handed to PR-Agent`)
  return { command: block?.command ?? '', commandArgs: [...(block?.commandArgs ?? [])], model: block?.model ?? '',
    engineVersion: block?.engineVersion ?? '', timeoutMs: block?.timeoutMs ?? 600_000, tempRoot: block?.tempRoot ?? '',
    envNames: [...envNames], env: { ...env }, providerEnvFiles: [...providerEnvFiles] }
}

/**
 * Read the review block: the checkout a head is read from and the model it runs on.
 *
 * An absent or empty path keeps the legacy fallback. The model values are read as written: `machineOf` runs at every pass,
 * so a model changed in the deployment file takes effect on the next review without a restart, and a value this build
 * cannot use is refused by the review itself with a sentence naming the setting, never at startup.
 */
export function reviewSetting(block: DeploymentConfig['review'] | undefined): ReviewSetting {
  const checkout = (block?.checkout ?? '').trim()
  if (checkout !== '' && !isAbsolute(checkout)) throw new Error('dsh-superagent review.checkout must be an absolute path')
  const model = block?.model
  return { checkout, model: { model: readable(model?.model, '').trim(), provider: readable(model?.provider, '').trim(),
    reasoningEffort: readable(model?.reasoningEffort, '').trim() } }
}

export const GithubAccountsSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  /** Organization mode: the watcher receives mentions from every repository of this owner. Mutually exclusive with `repository`. */
  organization: z.string().trim().regex(/^([A-Za-z0-9_.-]+)?$/, 'owner').default(''),
  cli: z.string().trim().default(''),
})
export const FeishuBotSchema = z.object({ cli: z.string().trim().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = { github: Object.keys(GithubAccountsSchema.shape),
  feishu: Object.keys(FeishuBotSchema.shape), telegram: ['tokenEnv'] }

export interface Deployment extends Machine {
  /** Repository mode: the one watched repository, canonical `owner/name`. Organization mode: empty — every GitHub call
   * must name its repository through a scope. */
  repository: string
  /** Organization mode: the watched owner; every watched repository's owner segment matches it. Repository mode: absent. */
  organization?: string
  github: { cli: string; login: string; noreply: string }
  feishu?: FeishuBot
  telegram?: TelegramBot
}
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  if (name.includes('/') && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  const candidates = isAbsolute(name) ? [name] : path.split(delimiter).filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).map(dir => join(dir, name))
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate } }
    catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

export type Probe = (argv: string[]) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  return argv => runAsWorker(subprocess, ['env', `PATH=${path}`, ...argv], cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
}

/**
 * The reviewed head's checkout: the directory root the Execution settings already name, at the head a request just read.
 *
 * A review needs the Git objects of the reviewed head, and only a clone of the watched repository holds them; the directory
 * root is where the deployment's clone and a Ticket's own checkout live. It is read when a review is requested, never at
 * setup, so a deployment with no reviews configured is unchanged. Without it the review refuses with its existing closed
 * reason that no checkout is configured, and the review tool names this setting.
 */
export function reviewCheckoutOf(directory: string, headSha: string, checkout = ''): CheckoutSource | undefined {
  const path = (checkout.trim() || directory).trim()
  if (!isAbsolute(path) || !/^[0-9a-f]{40}$/.test(headSha)) return undefined
  return { path, headSha }
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), push: z.boolean().nullable() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/** The organization as GitHub reports it, so the canonical login matches incoming notifications. */
const OrganizationAccess = z.object({ login: z.string().regex(/^[A-Za-z0-9_.-]+$/) })
/** Verify the agent's GitHub CLI identity and its access to the configured repository, or to the configured organization. */
export async function resolveDeployment(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<Deployment> {
  const { stateDir } = machine
  const accounts = GithubAccountsSchema.parse(github ?? {})
  if (accounts.repository && accounts.organization) throw new SetupError('scopeAmbiguous')
  const remote = accounts.repository
  const organization = accounts.organization
  if (!remote && !organization) throw new SetupError('scopeUnset')
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  const text = await probe([cli, 'api', 'user']).catch((error: unknown) => { throw new SetupError('agentCliSignedOut', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  const identity = { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com` }
  if (organization) {
    // Organization mode: the CLI must read the organization; per-repository push is an operator precondition and surfaces
    // on the first PR attempt (docs/009).
    const org = parsed(OrganizationAccess, await probe([cli, 'api', `orgs/${organization}`, '--jq', '{login: .login}']).catch((error: unknown) => {
      throw new SetupError('organizationUnreadable', { account: agent.login, organization, output: reason(error) })
    }))
    if (!org) throw new SetupError('organizationUnreported', { organization })
    return { ...machine, repository: '', organization: org.login, github: identity }
  }
  // Use the canonical repository name returned by GitHub so renamed repositories match incoming notifications.
  const access = parsed(RepositoryAccess, await probe([cli, 'api', `repos/${remote}`, '--jq', '{name: .full_name, push: .permissions.push}']).catch((error: unknown) => {
    throw new SetupError('repositoryUnreadable', { account: agent.login, repository: remote, output: reason(error) })
  }))
  if (!access) throw new SetupError('repositoryUnreported', { repository: remote })
  const repository = access.name
  if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository })
  return { ...machine, repository, github: identity }
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const run = (...args: string[]): Promise<string> => probe(['env', 'LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1', 'LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1', cli, ...args]).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name }
}
