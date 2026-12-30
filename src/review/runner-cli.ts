#!/usr/bin/env node
/**
 * Thin CLI over `runReviewInvocation`. It parses flags, composes the PR-Agent engine, writes the returned artifact and
 * receipt under an absolute `--out`, and exits. The review mechanics live in `src/review/runner.ts`.
 *
 * `attested` is refused: it has no implementation yet (#222). This CLI never posts, merges or approves.
 *
 * Two engine profiles exist. `host` (the default) is the operator's own runner: it names the executable, the model, the
 * provider environment file and the allowlist. `container` is the review-engine runner profile of
 * `docs/design/reviewer-runtime-container.md`: the image owns the engine command and version, so `--engine-command`,
 * `--engine-version` and `--engine-env-file` are refused, and the only provider configuration is the named environment
 * allowlist read from this process's environment. The command line parses before working: an unknown flag is a usage
 * error even under `--dry-run`.
 *
 * Exit status is 0 for a `pass` or `unverified` run that produced a review, 1 for a receipt verdict of `fail`, and 2
 * when the command line was refused or when the envelope was accepted but no review came out of it (an engine refusal,
 * an unreadable input); an accepted envelope's failure still leaves a refusal-shaped artifact under `--out`.
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { artifactDigest, artifactText, invocationJob, parseReviewInvocation, verifyArtifact, VERIFIER_GATES,
  type ReviewArtifact, type ReviewReceipt } from './invocation.ts'
import { resolveReviewInvocation, runReviewInvocation, type ReviewRunOptions } from './runner.ts'
import { prAgentEngine, type PrAgentSetting } from './engines/configure.ts'
import { CONTAINER_PROVIDER_ENV_NAMES, resolveContainerProfile } from './engines/container-profile.ts'
import type { SignedDelegation, VerificationCheck } from './delegation.ts'

/** Every flag the CLI knows, and whether it takes a value. */
const FLAGS: Readonly<Record<string, 'value' | 'switch'>> = {
  '--invocation': 'value', '--out': 'value', '--checkout': 'value', '--repo-bundle': 'value', '--profile': 'value',
  '--delegation': 'value', '--issuer-key': 'value', '--remote': 'value', '--git': 'value', '--dry-run': 'switch',
  '--engine-command': 'value', '--engine-version': 'value', '--engine-env-file': 'value', '--engine-env-names': 'value',
  '--engine-model': 'value',
}
/** Host-profile flags that the container profile refuses, because the image, not the launcher, owns those values. */
const CONTAINER_REFUSED = ['--engine-command', '--engine-version', '--engine-env-file'] as const

/** A usage error: before any envelope is accepted, so it writes no artifact and exits 2. */
class UsageError extends Error {}

/** Parsed flags; a repeated flag is the last value given, and an empty value is a usage error. */
function parseArgs(argv: readonly string[]): Map<string, string | true> {
  const flags = new Map<string, string | true>()
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at]!
    if (!arg.startsWith('--')) throw new UsageError(`unexpected argument ${arg}`)
    const kind = FLAGS[arg]
    if (kind === undefined) throw new UsageError(`unknown flag ${arg}`)
    if (kind === 'switch') { flags.set(arg, true); continue }
    const value = argv[at + 1]
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} requires a value`)
    flags.set(arg, value)
    at++
  }
  return flags
}

const flags = ((): Map<string, string | true> => {
  try { return parseArgs(process.argv.slice(2)) } catch (error) {
    // No envelope was accepted and no artifact can exist; the usage sentence is the whole output.
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
    return new Map()
  }
})()
function flag(name: string): string | undefined {
  const value = flags.get(name)
  return typeof value === 'string' ? value : undefined
}
function required(name: string): string {
  const value = flag(name)
  if (value === undefined || value.length === 0) throw new Error(`${name} is required`)
  return value
}
const json = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))
const list = (value: string | undefined): string[] => (value ?? '').split(',').map(item => item.trim()).filter(Boolean)

/** The engine profile one run uses: its setting and the provider values it supplied. */
/** The engine profile one run uses: its setting and the provider values it supplied to the receipt. */
interface Profile { setting: PrAgentSetting; suppliedSecrets: string[] }

function hostProfile(timeoutMs: number, envNames: string[]): Profile {
  return {
    setting: {
      command: required('--engine-command'),
      commandArgs: [],
      model: flag('--engine-model') ?? '',
      engineVersion: flag('--engine-version') ?? '0.51.0',
      timeoutMs, tempRoot: '',
      envNames,
      // The host profile reads each allowlisted name from this process's environment, which is the option the CLI has
      // always offered (`prAgentChildEnvironment`: the literal `env` map first, the operator's file after it), and the
      // container profile does the same through `resolveContainerProfile`. Nothing read here is written to a file.
      env: Object.fromEntries(envNames.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]!])),
      providerEnvFiles: flag('--engine-env-file') === undefined ? [] : [flag('--engine-env-file')!],
    },
    suppliedSecrets: envNames.includes('OPENAI__KEY') && process.env.OPENAI__KEY !== undefined ? [process.env.OPENAI__KEY] : [],
  }
}

/** The container profile of `docs/design/reviewer-runtime-container.md`: the image's engine, the environment's key. */
function containerProfile(timeoutMs: number): Profile {
  const resolved = resolveContainerProfile({ model: flag('--engine-model'), timeoutMs,
    envNames: flag('--engine-env-names') === undefined ? CONTAINER_PROVIDER_ENV_NAMES : list(flag('--engine-env-names')) })
  return { setting: resolved.setting, suppliedSecrets: resolved.suppliedSecrets }
}

/** The refusal-shaped `review.run/1` the catch path writes when the engine or the runtime refused after the envelope. */
function refusalArtifact(options: Pick<ReviewRunOptions, 'invocation' | 'delegation'>, message: string): ReviewArtifact {
  const invocation = parseReviewInvocation(options.invocation)
  return {
    schemaVersion: 1, kind: 'review.run/1', invocation,
    job: invocationJob(invocation, { diff: '' }), producer: {},
    refusal: { reason: 'evidence_unavailable', message: message.slice(0, 2_000) },
    engine: { name: invocation.review.engine.name, ...invocation.review.engine.version === undefined ? {} : { version: invocation.review.engine.version },
      ...invocation.review.engine.finderModel === undefined ? {} : { finderModel: invocation.review.engine.finderModel },
      configDigest: invocation.review.configDigest },
    limitations: [message.slice(0, 2_000)], ...options.delegation === undefined ? {} : { delegation: options.delegation },
  }
}

/**
 * The receipt of an artifact the verifier threw on. A thrown verifier is neither a pass nor a refusal with evidence, so
 * the run still leaves a receipt, and that receipt says exactly that: every check is named — the ones the verifier
 * reached and passed are marked checked, and the ones it never reached are failed (a check a receipt omits would read as
 * one the artifact did not need) — the verdict is `fail`, and `receipt/failure` names the verifier's own error. The
 * message is the `Error`'s bounded text, never a stack, so a reader can tell an adapter crash from a refusal without a
 * provider key or a raw reason reaching the file.
 */
export function failureReceipt(artifact: ReviewArtifact, error: unknown, options: Pick<ReviewRunOptions, 'trustedIssuerKey'>,
  now = new Date()): ReviewReceipt {
  let passed = new Set<string>()
  const invocation = (artifact as Partial<ReviewArtifact> | undefined)?.invocation
  let mode: ReviewReceipt['mode'] = invocation?.verification?.mode ?? 'none'
  try {
    // The artifact without its delegation: a copy with the key removed, never one set to `undefined`, which the canonical
    // form the verifier digests has no way to represent.
    const { delegation: _delegation, ...withoutDelegation } = artifact
    const partial = verifyArtifact(withoutDelegation as ReviewArtifact, { trustedIssuerKey: options.trustedIssuerKey, now })
    passed = new Set(partial.checks.filter(check => check.ok).map(check => check.id))
    if (partial.mode === 'chain') mode = 'chain'
  } catch { /* the invocation itself does not parse: nothing in front of the throw can be checked here */ }
  const reason = (error instanceof Error ? error.message : String(error)).slice(0, 500)
  let digest: string
  try {
    digest = artifactDigest(artifact)
  } catch {
    // A malformed artifact may have no canonical form; the failure receipt still has to exist and say so.
    digest = 'unavailable'
  }
  const checks: VerificationCheck[] = VERIFIER_GATES.map(id => passed.has(id)
    ? { id, ok: true, detail: 'checked before the failure named in receipt/failure' }
    : { id, ok: false, detail: 'not checked: the verifier threw before this check ran' })
  checks.push({ id: 'receipt/failure', ok: false, detail: `the verifier threw instead of returning a verdict: ${reason}` })
  return { schemaVersion: 1, kind: 'review.receipt/1', mode, verdict: 'fail',
    artifactDigest: digest, checks, authority: { mode: 'artifact', basis: 'none' }, createdAt: now.toISOString() }
}

/**
 * The two documents of one run, as the CLI leaves them on disk: the artifact as the run shaped it, and the receipt —
 * the one the run verified, or the one the artifact verifies into. When `verifyArtifact` throws instead of returning a
 * verdict, the receipt is the failure receipt that names the throw, because a run that got this far still owes its
 * reader a receipt. `verify` defaults to `verifyArtifact` and is the module's own test seam: no flag names it, so the
 * command line cannot choose a verifier.
 */
export function runDocuments(artifact: ReviewArtifact, receiptText: string | undefined,
  options: Pick<ReviewRunOptions, 'trustedIssuerKey' | 'suppliedSecrets'>, verify: typeof verifyArtifact = verifyArtifact,
): { artifact: string; receipt: string } {
  const text = artifactText(artifact)
  if (receiptText !== undefined) return { artifact: text, receipt: receiptText }
  try {
    const verified = verify(artifact, {
      ...options.trustedIssuerKey === undefined ? {} : { trustedIssuerKey: options.trustedIssuerKey },
      ...options.suppliedSecrets === undefined ? {} : { suppliedSecrets: options.suppliedSecrets } })
    return { artifact: text, receipt: JSON.stringify(verified, null, 2) + '\n' }
  } catch (error) {
    const failure = failureReceipt(artifact, error, options)
    console.error(`the receipt verifier failed: ${failure.checks.at(-1)!.detail}`)
    return { artifact: text, receipt: JSON.stringify(failure, null, 2) + '\n' }
  }
}

/**
 * Writes the two documents of {@link runDocuments} under `out`. An unwritable `out` is reported by the directory it
 * names.
 */
function writeOutputs(out: string, artifact: ReviewArtifact, receiptText: string | undefined,
  options: Pick<ReviewRunOptions, 'trustedIssuerKey' | 'suppliedSecrets'>): { receipt: string } {
  const documents = runDocuments(artifact, receiptText, options)
  const receipt = documents.receipt
  try {
    mkdirSync(out, { recursive: true })
    if (!statSync(out).isDirectory()) throw new Error('not a directory')
    writeFileSync(join(out, 'review.run.json'), documents.artifact, { mode: 0o600 })
    writeFileSync(join(out, 'review.receipt.json'), receipt, { mode: 0o600 })
  } catch (error) {
    throw new Error(`the output directory ${out} is not writable by this runner: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { receipt }
}

/**
 * A new private directory for one run: created `0700` under this process's temporary directory, removed with the run. A
 * deployment that names a scratch root hands the runner `TMPDIR` of its own, so the run's worktree never lands on the host's
 * small tmpfs (#371).
 */
function mkdtempPrivate(prefix: string): string {
  const parent = tmpdir()
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const root = join(parent, `${prefix}-${process.pid}-${Date.now().toString(36)}`)
  mkdirSync(root, { recursive: false, mode: 0o700 })
  chmodSync(root, 0o700)
  return root
}

/** The run. Every failure after the envelope was accepted writes a refusal artifact; a usage error never does. */
async function main(): Promise<void> {
  if (flags.size === 0 && process.exitCode === 2) return
  const invocation = parseReviewInvocation(json(required('--invocation')))
  const profileName = flag('--profile') ?? 'host'
  if (profileName !== 'host' && profileName !== 'container') throw new UsageError(`--profile must be host or container, not ${profileName}`)
  const container = profileName === 'container'
  const refused = CONTAINER_REFUSED.filter(name => flags.has(name))
  if (container && refused.length)
    throw new UsageError(`--profile container does not take ${refused.join(', ')}: the image owns the engine command and version, and the provider key crosses only as --engine-env-names read from the container environment`)
  // The image runs the runner as an unprivileged user; a root caller would read the provider key with more privilege than
  // the profile grants. DSH_FORCE_PRIVILEGED=1 is the launcher's assertion that the process has already dropped privilege
  // and cannot report it (a host or container that runs rootless and sees uid 0), never a way to skip the check.
  if (container && process.getuid?.() === 0 && process.env.DSH_FORCE_PRIVILEGED !== '1')
    throw new UsageError("--profile container must run as the image's unprivileged user, not as root: the runner refuses to read a provider key as uid 0 (DSH_FORCE_PRIVILEGED=1 states that the launcher already dropped privilege)")
  const GIT = flag('--git') ?? '/usr/bin/git'
  if (!isAbsolute(GIT)) throw new Error('--git must be an absolute path')
  const checkout = flag('--checkout')
  if (checkout !== undefined && flag('--repo-bundle') !== undefined) throw new UsageError('--checkout and --repo-bundle are alternatives; pass one, not both')
  const input = checkout === undefined ? { repoBundle: required('--repo-bundle') } : { checkout }
  if (checkout !== undefined && !isAbsolute(checkout)) throw new Error('--checkout must be an absolute path')
  const needsChain = invocation.verification.mode === 'chain'
  const delegationPath = flag('--delegation')
  const issuerKeyPath = flag('--issuer-key')
  if (needsChain && (delegationPath === undefined || issuerKeyPath === undefined))
    throw new Error('chain verification requires --delegation and --issuer-key')
  const delegation = delegationPath === undefined ? undefined : json(delegationPath) as SignedDelegation
  const trustedIssuerKey = issuerKeyPath === undefined ? undefined : readFileSync(issuerKeyPath, 'utf8')
  // The profile resolves the engine and the provider values before any directory is made, so a missing key or a refused
  // allowlist name is a sentence, not an empty output directory. A dry run resolves the repository and prints the facts
  // and starts no engine, so it needs no engine: a missing `--engine-command` is reported by a real run, not by this one.
  const dryRun = flags.get('--dry-run') === true
  const profile = container ? containerProfile(invocation.budget.timeoutMs)
    : dryRun && flag('--engine-command') === undefined ? undefined : hostProfile(invocation.budget.timeoutMs, list(flag('--engine-env-names')))
  const composed = profile === undefined ? undefined : prAgentEngine(profile.setting)
  if (composed?.problem) throw new Error(composed.problem)
  if (dryRun) {
    const facts = await resolveReviewInvocation({ invocation, ...input, git: GIT, remote: flag('--remote'), delegation, trustedIssuerKey })
    console.log(JSON.stringify({ dryRun: true, profile: profileName, repository: facts.invocation.target.repository, prNumber: facts.invocation.target.prNumber,
      baseSha: facts.invocation.target.baseSha, headSha: facts.invocation.target.headSha, remote: facts.remote ?? null,
      baseAncestor: facts.baseAncestor, paths: facts.paths, engine: facts.job.engine, budget: facts.job.budget,
      ...facts.bundle === undefined ? {} : { bundle: facts.bundle.digest } }, null, 2))
    return
  }
  const out = required('--out')
  if (!isAbsolute(out)) throw new Error('--out must be an absolute path')
  const secrets = profile?.suppliedSecrets ?? []
  // Every run keeps its worktree in a `0700` directory of its own, removed with it, so a snapshot of the reviewed change
  // outlives neither the process nor the run. The container profile's HOME is the same directory.
  const root = mkdtempPrivate('dsh-review-run')
  try {
    const run = await runReviewInvocation({ invocation, ...input, engine: composed!.engine, git: GIT, remote: flag('--remote'),
      delegation, trustedIssuerKey, suppliedSecrets: secrets, tempRoot: root })
    const written = writeOutputs(out, run.artifact, JSON.stringify(run.receipt, null, 2) + '\n', { trustedIssuerKey, suppliedSecrets: secrets })
    const receipt = JSON.parse(written.receipt) as { verdict: string; mode: string; checks: { id: string; ok: boolean }[] }
    console.log(JSON.stringify({ verdict: receipt.verdict, mode: receipt.mode, profile: profileName, artifact: join(out, 'review.run.json'),
      receipt: join(out, 'review.receipt.json'), checks: receipt.checks.length,
      failed: receipt.checks.filter(check => !check.ok).map(check => check.id) }, null, 2))
    // An engine refusal is written as an artifact and also exits non-zero: a refused review is not a completed run, and
    // a launcher reading only the exit code must not mistake it for one. The bytes are on disk either way.
    const refused = run.artifact.refusal !== undefined || run.artifact.result === undefined
    process.exitCode = receipt.verdict === 'fail' ? 1 : refused ? 2 : 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(message)
    try {
      writeOutputs(out, refusalArtifact({ invocation, delegation }, message), undefined, { trustedIssuerKey, suppliedSecrets: secrets })
      console.error(`wrote the refusal artifact ${join(out, 'review.run.json')} and ${join(out, 'review.receipt.json')}`)
    } catch (writeError) {
      console.error(writeError instanceof Error ? writeError.message : String(writeError))
    }
    process.exitCode = 2
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

void main().catch(error => {
  // Before the envelope was accepted no artifact can exist, and this is the documented shape for a usage error.
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 2
})
