/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { SetupError } from './setup.ts'
import { resolveSandboxConfig, SandboxConfigSchema, validateSandboxConfig, type SandboxConfig } from './sandbox/config.ts'
import type { TelegramBot } from './sources/telegram-config.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const absolute = (description: string) => s.string().pattern(/^\//).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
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
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
  sandbox: SandboxConfig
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
  const sandbox = resolveSandboxConfig(SandboxConfigSchema.parse(config.sandbox ?? {}), stateDir)
  const problems = validateSandboxConfig(sandbox)
  if (problems.length) throw new Error(`dsh-superagent sandbox configuration is invalid: ${problems.join('; ')}`)
  return { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, sandbox }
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
