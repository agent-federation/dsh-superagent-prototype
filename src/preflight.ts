/** Startup engine preflight against the package's `engines` and the running version facts shown on Deployment. */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import * as semver from 'semver'
import { packagePath, packageRoot } from './infra/paths.ts'

/** Engine ranges from `package.json` that a startup process must satisfy. */
export interface EngineRanges {
  dsh: string
  node: string
}

/** Running versions displayed read-only on the Deployment page. */
export interface RuntimeVersions {
  /** Running DSH version, or `null` when it could not be read and the engines.dsh startup check was skipped. */
  dsh: string | null
  commit: string
  schema: number
  node: string
}

export interface PreflightInput {
  /** Running DSH version; `undefined` when it cannot be determined, which skips only the DSH comparison. */
  dsh: string | undefined
  node: string
  engines?: EngineRanges
}

interface Manifest {
  name?: string
  version?: string
}

function manifestAt(path: string): Manifest | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as { name?: unknown; version?: unknown }
    return {
      ...(typeof value.name === 'string' ? { name: value.name } : {}),
      ...(typeof value.version === 'string' && value.version.trim() !== '' ? { version: value.version } : {}),
    }
  } catch {
    return undefined
  }
}

/** Read the DSH and Node requirements declared in `package.json`. */
export function readEngines(manifest = packagePath('package.json')): EngineRanges {
  let value: { engines?: { dsh?: unknown; node?: unknown } }
  try {
    value = JSON.parse(readFileSync(manifest, 'utf8')) as { engines?: { dsh?: unknown; node?: unknown } }
  } catch (error) {
    throw new Error(`dsh-superagent cannot read its package.json engines: ${error instanceof Error ? error.message : String(error)}`)
  }
  const dsh = value.engines?.dsh
  const node = value.engines?.node
  if (typeof dsh !== 'string' || dsh.trim() === '' || typeof node !== 'string' || node.trim() === '')
    throw new Error('dsh-superagent package.json must declare engines.dsh and engines.node ranges')
  return { dsh, node }
}

/** Whether a version lies inside an engine range, admitting prereleases as DSH's own compatibility check does. */
export function satisfiesRange(version: string, range: string): boolean {
  return semver.satisfies(version, range, { includePrerelease: true })
}

/**
 * Refuse startup on an engine mismatch, naming the required range and actual version in one message.
 * When both mismatch, one message names both requirements and both running versions.
 */
export function assertEngines({ dsh, node, engines = readEngines() }: PreflightInput): void {
  const nodeOk = satisfiesRange(node, engines.node)
  const dshOk = dsh === undefined || satisfiesRange(dsh, engines.dsh)
  if (nodeOk && dshOk) return
  if (!nodeOk && dsh !== undefined && !dshOk)
    throw new Error(`dsh-superagent requires Node ${engines.node} and DSH ${engines.dsh}; this process runs Node ${node} and DSH ${dsh}`)
  if (!nodeOk) throw new Error(`dsh-superagent requires Node ${engines.node}; this process runs Node ${node}`)
  throw new Error(`dsh-superagent requires DSH ${engines.dsh}; this process runs DSH ${dsh}`)
}

/** Find a package manifest with the expected name walking up from a file path inside it. */
function packageVersionFrom(filename: string, expectedName: string): string | undefined {
  let directory = dirname(filename)
  for (let depth = 0; depth < 8; depth++) {
    const manifestPath = join(directory, 'package.json')
    if (existsSync(manifestPath)) {
      const manifest = manifestAt(manifestPath)
      if (manifest?.version && manifest.name === expectedName) return manifest.version
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return undefined
}

/** Resolve a DSH package's manifest through Node's module resolution (including the profile resolution interception). */
function peerVersion(specifier: string): string | undefined {
  try {
    const require = createRequire(import.meta.url)
    try {
      const manifest = require.resolve(`${specifier}/package.json`)
      const version = manifestAt(manifest)?.version
      if (version) return version
    } catch { /* The package may not export its manifest; resolve its entry and walk up instead. */ }
    const entry = require.resolve(specifier)
    return packageVersionFrom(entry, specifier)
  } catch {
    return undefined
  }
}

/**
 * The running DSH version: the profile's installed DSH anchor when DSH supplies one, else the CLI entry or a resolved
 * DSH peer package. Returns `undefined` when none can be read, so the caller can log that the DSH check was skipped.
 */
export function dshRuntimeVersion(ctx?: unknown): string | undefined {
  const get = (ctx as { get?: (name: string) => unknown } | undefined)?.get
  if (typeof get === 'function') {
    const profile = get.call(ctx, 'profileContext') as { installAnchor?: unknown } | undefined
    if (profile && typeof profile.installAnchor === 'string') {
      const version = manifestAt(profile.installAnchor)?.version
      if (version) return version
    }
  }
  const entry = process.argv[1]
  if (entry) {
    try {
      const version = packageVersionFrom(realpathSync(entry), '@deepseek-ai/dsh')
      if (version) return version
    } catch { /* The process entry may not be the DSH CLI, such as under tests or another host. */ }
  }
  return peerVersion('@deepseek-ai/dsh-agent') ?? peerVersion('@deepseek-ai/dsh-session')
}

const isCommit = (value: string): boolean => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(value)

function readTrimmed(path: string): string | undefined {
  try {
    const value = readFileSync(path, 'utf8').trim()
    return value || undefined
  } catch {
    return undefined
  }
}

/** The `.git` directory of a checkout or linked worktree, or undefined when the directory has no git metadata. */
function gitDirOf(root: string): string | undefined {
  const dotGit = join(root, '.git')
  try {
    if (statSync(dotGit).isDirectory()) return dotGit
  } catch {
    return undefined
  }
  const pointer = readTrimmed(dotGit)
  const match = pointer ? /^gitdir:\s*(.+)$/.exec(pointer) : undefined
  return match?.[1] ? resolve(root, match[1].trim()) : undefined
}

/** Resolve HEAD through loose refs or packed-refs without spawning git or consulting PATH. */
function gitCommit(gitDir: string): string | undefined {
  const common = resolve(gitDir, readTrimmed(join(gitDir, 'commondir')) ?? '.')
  const head = [gitDir, common].map(dir => readTrimmed(join(dir, 'HEAD'))).find(value => value !== undefined)
  if (!head) return undefined
  if (isCommit(head)) return head
  const ref = /^ref:\s*(\S+)$/.exec(head)?.[1]
  if (!ref) return undefined
  for (const dir of [common, gitDir]) {
    const direct = readTrimmed(join(dir, ref))
    if (direct && isCommit(direct)) return direct
  }
  for (const dir of [common, gitDir]) {
    const packed = readTrimmed(join(dir, 'packed-refs'))
    if (!packed) continue
    for (const line of packed.split(/\r?\n/)) {
      const [sha, name] = line.trim().split(/\s+/)
      if (name === ref && sha && isCommit(sha)) return sha
    }
  }
  return undefined
}

/** Short commit hash of the prototype checkout, or `unknown` outside a git checkout. */
export function prototypeCommit(root = packageRoot()): string {
  const dir = gitDirOf(root)
  const commit = dir ? gitCommit(dir) : undefined
  return commit ? commit.slice(0, 7) : 'unknown'
}

/** Read the version facts shown on the Deployment page for this running instance. */
export function runtimeVersions(ctx: unknown, schema: number): RuntimeVersions {
  return { dsh: dshRuntimeVersion(ctx) ?? null, commit: prototypeCommit(), schema, node: process.versions.node }
}
