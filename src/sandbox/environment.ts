/**
 * Environment construction for host-side broker children.
 *
 * Every child environment is built from scratch instead of being inherited from the DSH process:
 * `GIT_*`, `GH_*`, `DOCKER_*`, `SSH_AUTH_SOCK`, `NODE_OPTIONS`, `LD_PRELOAD` and friends never
 * leak into host Git, `gh` or `lark-cli`, and Worker request fields are never interpolated into
 * host env or argv.
 */
import { join } from 'node:path'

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

export interface HostEnvironmentOptions {
  /** Broker-owned home for the child (a temp dir for Git, the host home for CLI config). */
  home: string
  /** Fixed PATH; defaults to {@link HOST_PATH}. */
  path?: string
  /** Host GH config directory, when the deployment uses a non-default one. */
  ghConfigDir?: string
}

/**
 * Builds the complete environment map for a host Git child. Because `spawn` receives this map as the whole
 * environment, any variable not named here is absent.
 */
export function hostGitEnvironment(options: HostEnvironmentOptions): Record<string, string> {
  return {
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
  if (options.ghConfigDir) env.GH_CONFIG_DIR = options.ghConfigDir
  if (options.repository) env.GH_REPO = options.repository
  return env
}
