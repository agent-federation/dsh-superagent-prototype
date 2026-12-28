/**
 * Environment construction for host-side broker children.
 *
 * Every child environment is built from scratch instead of being inherited from the DSH process:
 * `GIT_*`, `GH_*`, `DOCKER_*`, `SSH_AUTH_SOCK`, `NODE_OPTIONS`, `LD_PRELOAD` and friends never
 * leak into host Git, `gh` or `lark-cli`, and Worker request fields are never interpolated into
 * host env or argv.
 */
import { join } from 'node:path'
import { homedir } from 'node:os'

/** Git configuration arguments pinned for every host Git child (never read from a repository). */
export const HOST_GIT_CONFIG_ARGS: readonly string[] = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'protocol.ext.allow=never',
  '-c', 'gc.auto=0',
  '-c', 'maintenance.auto=false',
  '-c', 'pack.writeReverseIndex=false',
  '-c', 'pack.threads=1',
  '-c', 'fetch.writeCommitGraph=false',
  '-c', 'fetch.unpackLimit=1',
  '-c', 'transfer.unpackLimit=1',
  '-c', 'receive.unpackLimit=1',
  '-c', 'advice.detachedHead=false',
  '-c', 'credential.helper=',
]

/** Host variables that are never inherited by a broker child; each builder constructs its environment from scratch. */
export const NEVER_INHERITED_HOST_VARIABLES: readonly string[] = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_CONFIG', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_NOSYSTEM', 'GIT_SSH', 'GIT_SSH_COMMAND',
  'GIT_ASKPASS', 'GIT_EXTERNAL_DIFF', 'GIT_EXEC_PATH', 'GIT_TEMPLATE_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX',
  'SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_HOST', 'GH_CONFIG_DIR', 'DOCKER_HOST', 'DOCKER_CONTEXT',
  'NODE_OPTIONS', 'LD_PRELOAD', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
]

/** The minimal fixed PATH for host children; the DSH process PATH is not inherited. */
export const HOST_PATH = '/usr/local/bin:/usr/bin:/bin'

/**
 * The host-side GitHub CLI configuration of the deployment: where the agent account's credentials live. Host
 * children are told this explicitly because a host Git child's `HOME` is a broker-owned temp directory.
 */
export interface HostCredentials {
  /** The deployment's host home, which holds the CLI's default config directory. */
  hostHome: string
  /** The host `GH_CONFIG_DIR`, when the deployment uses a non-default config directory. */
  ghConfigDir?: string
}

/**
 * The deployment's own GitHub CLI config directory: `~/.config/gh-agent`, the directory the documented `gh-agent`
 * wrapper signs the agent account in to (docs/006-deployment.md). It is distinct from `gh`'s default `~/.config/gh`,
 * which holds the operator's own account.
 */
export const AGENT_CLI_CONFIG_DIRECTORY = 'gh-agent'

/**
 * The `GH_CONFIG_DIR` under which a host child resolves the deployed GitHub CLI credentials, independently of the
 * child's own `HOME`: the configured directory, else the host home's agent CLI directory
 * (`<hostHome>/.config/gh-agent`). It is never the child's temp `HOME` config, which holds nothing, nor `gh`'s
 * default `<hostHome>/.config/gh`, which would be the operator's own account; `undefined` when the deployment names no
 * host home.
 */
export function hostGhConfigDir(options: Partial<HostCredentials>): string | undefined {
  if (options.ghConfigDir) return options.ghConfigDir
  if (options.hostHome) return join(options.hostHome, '.config', AGENT_CLI_CONFIG_DIRECTORY)
  return undefined
}

/**
 * The credential directory a host `gh` child must read on the host plane: the configured one, else the agent CLI's
 * directory under the deployment's host home. Unlike {@link hostGhConfigDir} it never answers nothing for a deployment
 * that names no host home: falling back to `gh`'s default `~/.config/gh` would run the call as the operator, so the
 * value is still recorded (`~/.config/gh-agent` under the process's own home) and `undefined` only where no directory
 * can be derived at all.
 */
export function hostAgentGhConfigDir(options: Partial<HostCredentials>): string | undefined {
  if (options.ghConfigDir) return options.ghConfigDir
  const home = options.hostHome ?? (() => { try { return homedir() } catch { return undefined } })()
  return home ? join(home, '.config', AGENT_CLI_CONFIG_DIRECTORY) : undefined
}

/**
 * The one place the runtime derives the deployment's host GitHub credentials (#153). The broker's `gh` children and
 * the host-plane review-thread resolver both read it, so the account that resolves a review thread is the account the
 * grant names, whichever plane runs the call — and never the operator's own `~/.config/gh`.
 */
export function deploymentHostCredentials(options: { hostHome?: string }): HostCredentials {
  return { hostHome: options.hostHome ?? homedir(),
    ghConfigDir: hostAgentGhConfigDir({ hostHome: options.hostHome, ...process.env.GH_CONFIG_DIR ? { ghConfigDir: process.env.GH_CONFIG_DIR } : {} }) }
}

export interface HostEnvironmentOptions extends Partial<HostCredentials> {
  /** Broker-owned home for the child (a temp dir for Git, the host home for CLI config). */
  home: string
  /** Fixed PATH; defaults to {@link HOST_PATH}. */
  path?: string
}

/**
 * Builds the complete environment map for a host Git child. Because `spawn` receives this map as the whole
 * environment, any variable not named here is absent. The GitHub CLI credential helper reads its configuration
 * from the explicit `GH_CONFIG_DIR`, so it resolves the deployment's credentials whatever the child's `HOME` is.
 */
export function hostGitEnvironment(options: HostEnvironmentOptions): Record<string, string> {
  const env: Record<string, string> = {
    HOME: options.home,
    XDG_CONFIG_HOME: join(options.home, '.config'),
    PATH: options.path ?? HOST_PATH,
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    GIT_SSH: '/bin/false',
    GIT_SSH_COMMAND: '/bin/false',
    GIT_ALLOW_PROTOCOL: 'https:file',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_OPTIONAL_LOCKS: '0',
  }
  const ghConfigDir = hostGhConfigDir(options)
  if (ghConfigDir) env.GH_CONFIG_DIR = ghConfigDir
  return env
}

/**
 * Builds the complete environment for a host `gh`/`lark-cli` child: controlled home/config, explicit
 * `GH_REPO` so `gh` never infers a repository from an untrusted working tree, and no inherited tokens or
 * Docker/git overrides.
 */
export function hostCliEnvironment(options: HostEnvironmentOptions & { repository?: string }): Record<string, string> {
  const env: Record<string, string> = {
    HOME: options.home,
    XDG_CONFIG_HOME: join(options.home, '.config'),
    PATH: options.path ?? HOST_PATH,
    LANG: 'C',
    LC_ALL: 'C',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    GIT_SSH: '/bin/false',
    GIT_SSH_COMMAND: '/bin/false',
    GIT_ALLOW_PROTOCOL: 'https:file',
  }
  const ghConfigDir = hostGhConfigDir(options)
  if (ghConfigDir) env.GH_CONFIG_DIR = ghConfigDir
  if (options.repository) env.GH_REPO = options.repository
  return env
}
