/**
 * Deployment configuration of the U16-C Worker execution sandbox.
 *
 * The sandbox is disabled by default; an existing deployment keeps its behavior
 * unless `sandbox.enabled` is set. When enabled, the configuration is validated
 * before any Worker can start and the broker fails closed if its host prerequisites
 * are missing.
 */
import { z } from 'zod'
import { isValidBranchName } from './bundle.ts'
import { defaultSocketRoot } from './layout.ts'

/**
 * Default fixed-size filesystem for broker data: the size of the provisioned BROKER_FS on the fleet
 * deployment (1664 MiB ext4 backing image, `-m 0`, mounted total `409856 * 4096 = 1,678,770,176` bytes,
 * 1.563 GiB). Startup compares the mounted `statfs` total with this value (+/- one block).
 */
export const DEFAULT_BROKER_FS_BYTES = 1_678_770_176
/** Default path of the host-only peer-identity helper binary under stateDir. */
export const DEFAULT_HELPER_PATH = 'broker/bin/dsh-peer-helper'
/** Default path of the host-only Git gate binary under stateDir. */
export const DEFAULT_GATE_PATH = 'broker/bin/dsh-git-gate'

/** Schema of the `sandbox` block of the dsh-superagent plugin configuration. */
export const SandboxConfigSchema = z.object({
  /** Turns on rootless-Docker Worker execution sandboxes. Off by default. */
  enabled: z.boolean().default(false),
  /** Dedicated fixed-size filesystem (mounted) holding every host-only broker file. */
  brokerFs: z.string().trim().default(''),
  /** Short directory for Unix sockets (AF_UNIX limit is 108 bytes); default `/run/user/<uid>/dsh-broker`. */
  socketRoot: z.string().trim().default(''),
  /** Immutable Worker toolchain image reference (U15), e.g. `name@sha256:<64 hex>` or `sha256:<64 hex>`. */
  image: z.string().trim().default(''),
  /** Absolute host path of the host-built static bootstrap binary. */
  bootstrapPath: z.string().trim().default(''),
  /** SHA-256 of the bootstrap binary (64 lowercase hex). */
  bootstrapDigest: z.string().trim().default(''),
  /** Host-only peer-identity helper binary; default `<stateDir>/broker/bin/dsh-peer-helper`. */
  helperPath: z.string().trim().default(''),
  /** Host-only Git gate binary; default `<stateDir>/broker/bin/dsh-git-gate`. */
  gatePath: z.string().trim().default(''),
  /** Absolute path of the host Git binary. */
  gitPath: z.string().trim().default('/usr/bin/git'),
  /** Absolute path of the Docker CLI. */
  dockerBinary: z.string().trim().default('/usr/bin/docker'),
  /** Pinned rootless Docker endpoint; default `unix:///run/user/<uid>/docker.sock`. */
  dockerHost: z.string().trim().default(''),
  /** Base branch mirrored into each Assignment and never pushed to. */
  baseBranch: z.string().trim().default('main'),
  /** Prefix of the Ticket branch name (`<prefix><ticket execution name>`). */
  branchPrefix: z.string().trim().default('agent/'),
  /** Lifetime of a per-Assignment capability token, in seconds. */
  capabilityTtlSeconds: z.number().int().min(60).max(7 * 24 * 3600).default(12 * 3600),
  /** Seconds the bootstrap waits for the release line. */
  releaseTimeoutSeconds: z.number().int().min(10).max(3600).default(120),
  /** Expected total size of BROKER_FS in bytes (mounted statfs total, +/- one block). */
  brokerFsBytes: z.number().int().min(1024 ** 3).max(1024 ** 4).default(DEFAULT_BROKER_FS_BYTES),
  /** Host directory holding per-sandbox release FIFOs; default `<stateDir>/sandbox/releases`. */
  releaseDirectory: z.string().trim().default(''),
}).strict()

export type SandboxConfig = z.infer<typeof SandboxConfigSchema>

/** Fills defaults that depend on stateDir or the host uid. */
export function resolveSandboxConfig(config: SandboxConfig, stateDir: string): SandboxConfig {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  return {
    ...config,
    socketRoot: config.socketRoot || defaultSocketRoot(uid),
    helperPath: config.helperPath || `${stateDir}/${DEFAULT_HELPER_PATH}`,
    gatePath: config.gatePath || `${stateDir}/${DEFAULT_GATE_PATH}`,
    dockerHost: config.dockerHost || `unix:///run/user/${uid}/docker.sock`,
    releaseDirectory: config.releaseDirectory || `${stateDir}/sandbox/releases`,
  }
}

/** Names the problems that prevent an enabled sandbox from starting. Empty when valid or disabled. */
export function validateSandboxConfig(config: SandboxConfig): string[] {
  if (!config.enabled) return []
  const problems: string[] = []
  if (!config.brokerFs.startsWith('/')) problems.push('sandbox.brokerFs must be an absolute path')
  if (!config.socketRoot.startsWith('/')) problems.push('sandbox.socketRoot must be an absolute path')
  if (!/^(?:[A-Za-z0-9][A-Za-z0-9._/:@-]*@sha256:[0-9a-f]{64}|sha256:[0-9a-f]{64})$/.test(config.image))
    problems.push('sandbox.image must be pinned to an immutable digest (name@sha256:<64 hex> or sha256:<64 hex>)')
  if (!config.bootstrapPath.startsWith('/')) problems.push('sandbox.bootstrapPath must be an absolute path')
  if (!/^[0-9a-f]{64}$/.test(config.bootstrapDigest)) problems.push('sandbox.bootstrapDigest must be 64 lowercase hex characters')
  for (const [name, value] of [['helperPath', config.helperPath], ['gatePath', config.gatePath], ['gitPath', config.gitPath],
    ['dockerBinary', config.dockerBinary], ['releaseDirectory', config.releaseDirectory]] as const) {
    if (!value.startsWith('/')) problems.push(`sandbox.${name} must be an absolute path`)
  }
  if (!config.dockerHost.startsWith('unix:///')) problems.push('sandbox.dockerHost must be a unix:/// rootless Docker endpoint')
  if (!isValidBranchName(config.baseBranch)) problems.push('sandbox.baseBranch must be a valid branch name')
  if (config.branchPrefix.length === 0 || !isValidBranchName(`${config.branchPrefix}probe`))
    problems.push('sandbox.branchPrefix must be a non-empty valid branch prefix')
  return problems
}
