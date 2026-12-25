/**
 * The pinned `pap` verifier as this host calls it: one subprocess, one report, no import (`#216`, `docs/020`).
 *
 * The verifier is a different project by construction (RFC 9.1): this host runs its installed CLI as a child process with a
 * fixed argument list and a scrubbed-by-default environment, reads exactly one JSON document from its stdout and its exit code,
 * and never loads a module of it. A verifier that is absent, unreadable, of an unpinned build or of a pinned build whose bytes
 * changed is a **closed refusal**: nothing is verified, and a receipt is not produced.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { parseStrictJson } from './format.ts'
import type { Refusal, VerifierIdentity } from './types.ts'

/** The one verifier this slice is written against; `papVersion` it supports is the package's own 0.1 (RFC 9). */
export const PINNED_VERIFIER = { name: '@agent-federation/pap-verifier', version: '0.1.0' } as const
/** The package's npm shasum as the published artifact declares it; the tarball's SHA-256 is the operator's additional pin. */
export const PINNED_NPM_SHASUM = '71110df605318c5de73b39d2522645c4f455f48f' as const
/**
 * What `PAP_VERIFIER` may name (RFC 9.1): an executable file, or a JavaScript entry run by the Node binary that runs this host.
 * A directory resolves through the entry point its bin field names at `dist/node-entry.js`, so `PAP_VERIFIER` may name the
 * installed package rather than a file inside it.
 */
export interface ResolvedVerifier {
  /** The absolute file that is hashed, recorded and reported as the verifier's artifact. */
  readonly artifactPath: string
  /** The command line: `[node, entry]` for a script, or `[executable]`. */
  readonly command: readonly string[]
  /** True when the artifact is a script the Node binary runs, so `shasum` of a tarball pins the wrong file and must not be claimed. */
  readonly isScript: boolean
}

/** Why a verifier could not be used, with the code the receipt's refusal takes. */
export interface VerifierProblem {
  readonly code: 'verifier_not_configured' | 'verifier_not_found' | 'verifier_not_executable'
  readonly message: string
}

const expand = (value: string): string => (value === '~' ? homedir() : value.startsWith('~/') ? `${homedir()}/${value.slice(2)}` : value)

/**
 * Resolves `PAP_VERIFIER`: an absolute-or-`~` path to the verifier's executable, its npm bin script, or the installed package
 * directory. A relative path is refused: the host's working directory is not a place a trust pin may come from.
 */
export function resolveVerifier(spec: string | undefined): ResolvedVerifier | VerifierProblem {
  const raw = (spec ?? '').trim()
  if (raw === '') return { code: 'verifier_not_configured', message: 'PAP_VERIFIER is not set, so no independent verifier is configured and nothing is verified' }
  const target = expand(raw)
  if (!isAbsolute(target)) return { code: 'verifier_not_configured', message: 'PAP_VERIFIER must be an absolute path (or start with ~/): a relative path is not a pin' }
  let path = target
  if (existsSync(path) && statSync(path).isDirectory()) {
    const entry = `${path}/dist/node-entry.js`
    if (!existsSync(entry)) return { code: 'verifier_not_found', message: `${path} holds no package with dist/node-entry.js` }
    path = entry
  }
  let real: string
  try { real = realpathSync(path) } catch { return { code: 'verifier_not_found', message: `the verifier at ${path} does not exist` } }
  let stats
  try { stats = statSync(real) } catch { return { code: 'verifier_not_found', message: `the verifier at ${real} is not readable` } }
  if (!stats.isFile()) return { code: 'verifier_not_found', message: `${real} is not a regular file` }
  const isScript = /\.(?:m?js|cjs)$/.test(real)
  if (!isScript) {
    if ((stats.mode & 0o111) === 0) return { code: 'verifier_not_executable', message: `${real} is not executable, and it is not a JavaScript entry this host can run` }
    return { artifactPath: real, command: [real], isScript: false }
  }
  return { artifactPath: real, command: [process.execPath, real], isScript: true }
}

/** What one run of the verifier produced: the parsed report, its exit code and its stderr, or why there is no report. */
export interface VerifierRun {
  readonly report: Record<string, unknown>
  readonly exitCode: number
  readonly stderr: string
}

/** A refusal the verifier run itself produced, with the code the receipt would take. */
export interface RunFailure {
  readonly code: 'verifier_unavailable' | 'verifier_failure' | 'verifier_report_invalid'
  readonly message: string
}

const MAX_REPORT_BYTES = 32 * 1024 * 1024
const TIMEOUT_MS = 120_000

/** Reads `pap --version`: the verifier's own lines, and the `implementationDigest` they carry (RFC 9.2). */
export function readVerifierVersion(resolved: ResolvedVerifier): { version: string[]; implementationDigest: string } | RunFailure {
  const run = spawnSync(resolved.command[0]!, [...resolved.command.slice(1), '--version'], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024, env: childEnvironment(process.env), shell: false,
  })
  if (run.error !== undefined || run.status === null) return { code: 'verifier_unavailable', message: `cannot run ${resolved.command.join(' ')} --version: ${run.error?.message ?? 'no exit status'}` }
  const lines = (run.stdout ?? '').split('\n').map(line => line.trim()).filter(line => line !== '')
  const declared = lines.find(line => line.startsWith('implementationDigest:'))?.slice('implementationDigest:'.length).trim() ?? ''
  if (run.status !== 0 || declared === '') return { code: 'verifier_failure', message: `the verifier did not report its identity: ${lines.join(' | ') || (run.stderr ?? '').trim()}` }
  return { version: lines, implementationDigest: declared }
}

/**
 * Runs `pap verify PACKAGE --format json` with `PAP_VERIFIER`'s own environment, one fixed clock when the caller gives one, and
 * nothing else. Exit 64/70/74 carry no report (RFC 9.7) and are refusals here; any other status must come with a report.
 */
export function runVerify(resolved: ResolvedVerifier, packageDir: string, options: { readonly now?: string; readonly environment?: Record<string, string | undefined> } = {}): VerifierRun | RunFailure {
  const args = [...resolved.command.slice(1), 'verify', packageDir, '--format', 'json']
  if (options.now !== undefined) args.push('--now', options.now)
  const run = spawnSync(resolved.command[0]!, args, {
    encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: MAX_REPORT_BYTES, env: childEnvironment(options.environment ?? process.env), shell: false,
    cwd: packageDir,
  })
  if (run.error !== undefined || run.status === null) return { code: 'verifier_unavailable', message: `cannot run the verifier: ${run.error?.message ?? 'no exit status'}` }
  const stdout = run.stdout ?? ''
  const stderr = run.stderr ?? ''
  if (run.status === 64 || run.status === 70 || run.status === 74)
    return { code: 'verifier_failure', message: `the verifier produced no report (exit ${run.status}): ${stderr.trim() || 'no message'}` }
  if (![0, 1, 2, 3, 4].includes(run.status)) return { code: 'verifier_failure', message: `the verifier exited ${run.status}, which the CLI contract does not define` }
  let report: unknown
  try { report = parseStrictJson(stdout, 'verifier report') } catch (error) { return { code: 'verifier_report_invalid', message: `the verifier's report is not one strict JSON document: ${error instanceof Error ? error.message : String(error)}` } }
  if (typeof report !== 'object' || report === null || Array.isArray(report)) return { code: 'verifier_report_invalid', message: 'the verifier\'s report is not a JSON object' }
  return { report: report as Record<string, unknown>, exitCode: run.status, stderr }
}

/** The environment a verifier process gets: this host's PATH and locale, and nothing it may need a credential for. */
function childEnvironment(source: Record<string, string | undefined>): Record<string, string> {
  return scrub(source)
}

/**
 * A child environment that is never the caller's verbatim: every name that looks like a credential is dropped, so a verifier
 * cannot be handed a token by the host. `PAP_VERIFIER_KEEP_ENV` names comma-separated extra names a test needs.
 */
function scrub(source: Record<string, string | undefined>): Record<string, string> {
  const keep = new Set<string>(['PATH', 'HOME', 'TZ', 'LC_ALL', 'LANG', 'TMPDIR', 'NODE_OPTIONS'])
  for (const name of (source.PAP_VERIFIER_KEEP_ENV ?? '').split(',').map(value => value.trim()).filter(Boolean)) keep.add(name)
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue
    // A host-injected deployment variable is never part of a verifier's environment, even if a test names it in KEEP_ENV.
    if (/^DSH_SUPERAGENT_/i.test(name)) continue
    if (name === 'PAP_VERIFIER_KEEP_ENV') continue
    if (keep.has(name)) { out[name] = value; continue }
    if (/(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY|PRIVATE_KEY|COOKIE|AUTH)/i.test(name)) continue
  }
  // NODE_OPTIONS could load code into the verifier before it runs; only a fixed, harmless subset is carried.
  const injected = out.NODE_OPTIONS
  delete out.NODE_OPTIONS
  if (injected !== undefined && out.PAP_VERIFIER_KEEP_ENV?.includes('NODE_OPTIONS')) out.NODE_OPTIONS = injected
  return out
}

/** The pinned artifact's digest: SHA-256 of the verifier file's exact bytes. A package tarball's SHA-256 is a different value;
 * this is the file that runs, so this is what the receipt reports and what an operator pins. */
export function artifactDigest(path: string): string {
  return `sha256:${createHash('sha256').update(readFileSync(path)).digest('hex')}`
}

/** The identity the receipt reports for one resolved verifier: command, `--version` lines and the artifact digest. */
export function verifierIdentity(resolved: ResolvedVerifier, version: readonly string[], implementationDigest: string): VerifierIdentity {
  return { command: resolved.command.join(' '), version: [...version], implementationDigest, artifactPath: resolved.artifactPath, artifactDigest: artifactDigest(resolved.artifactPath) }
}

/** A refused pin: the verifier is missing, of another build, or its bytes changed since the operator pinned them. */
export function pinRefusal(identity: VerifierIdentity, expected: { readonly version?: string; readonly implementationDigest?: string; readonly artifactDigest?: string }): Refusal | undefined {
  if (expected.version === undefined && expected.implementationDigest === undefined && expected.artifactDigest === undefined)
    return { code: 'verifier_identity_unpinned', message: 'no verifier identity is pinned: an operator must pin at least the artifact digest, implementation digest or version before anything is verified' }
  if (expected.artifactDigest !== undefined && identity.artifactDigest !== expected.artifactDigest)
    return { code: 'verifier_identity_mismatch', message: `the verifier file is ${identity.artifactDigest}, not the pinned ${expected.artifactDigest}` }
  if (expected.implementationDigest !== undefined && identity.implementationDigest !== expected.implementationDigest)
    return { code: 'verifier_identity_mismatch', message: `the verifier reports ${identity.implementationDigest}, not the pinned ${expected.implementationDigest}` }
  if (expected.version !== undefined && !identity.version.includes(`pap ${expected.version}`) && !identity.version.includes(expected.version))
    return { code: 'verifier_identity_mismatch', message: `the verifier is not version ${expected.version}: ${identity.version.join(' | ')}` }
  return undefined
}
