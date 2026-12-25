#!/usr/bin/env node
/**
 * The launch gate of the review-engine runner image (#257, `docs/design/reviewer-runtime-container.md` phase 2).
 *
 *   node scripts/review/verify-image.ts --image <reference> [--allowlist <path>] [--repository <owner/name>]
 *                                       [--cosign <command>] [--offline] [--json]
 *
 * It answers two questions before a launcher runs a container:
 *
 *   1. **Policy.** Is the reference a digest, and is that digest an active entry of `ops/reviewer-image.digests.json`, whose
 *      expected keyless identity is this repository's `.github/workflows/review-image.yml` on `refs/heads/main`? A tag —
 *      `latest` above all — an unlisted digest, a retired digest and a malformed allowlist are refusals here, before any
 *      subprocess starts.
 *   2. **Signature.** With cosign installed, run `cosign verify` with exactly the identity arguments the allowlist names, and
 *      `cosign verify-attestation` for the build provenance and the SBOM. Their exit status is the verifier's; this script
 *      never re-derives a signature.
 *
 * `--offline` stops after the policy: it proves the allowlist decision and prints the exact cosign commands, but not that a
 * registry holds the digest or that anyone signed it. The runbook (`docs/runbooks/review-pr-agent.md`) is explicit about
 * which evidence each mode gives.
 *
 * Exit status: 0 the policy allows the digest and (unless `--offline`) cosign verified the signature and both attestations;
 * 1 the policy refuses the reference; 2 bad invocation or an unreadable allowlist; 3 the policy allowed the digest but
 * cosign refused it, or cosign or jq is missing. The script runs no container, pulls nothing and writes nothing.
 */
import { spawnSync } from 'node:child_process'
import { accessSync, constants, realpathSync, readFileSync, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  REVIEWER_IMAGE_ATTESTATION_TYPES, ReviewerImagePolicyError, cosignVerifyArguments, cosignVerifyAttestationArguments,
  decideReviewerImage, parseReviewerImageAllowlist, parseReviewerImageReference, reviewerImageReferenceText,
} from '../../src/ci/reviewer-image.ts'

const USAGE = 'usage: verify-image.ts --image <repository>@sha256:<digest> [--allowlist <path>] [--repository <owner/name>] ' +
  '[--cosign <command>] [--offline] [--json]'
const DEFAULT_ALLOWLIST = 'ops/reviewer-image.digests.json'

interface Result {
  image: string
  reference: string | null
  allowed: boolean
  entry: string | null
  sourceRevision: string | null
  reason: string | null
  /** The commands the policy resolved, printed whether or not they ran. */
  commands: string[][]
  signature: 'verified' | 'refused' | 'skipped' | 'unavailable'
  attestations: { type: string; verified: boolean }[]
  /** Whether a registry was asked at all: false under `--offline`, and after any policy refusal. */
  registryContacted: boolean
}

/** The real path of an executable. A host whose /tmp is a noexec mount refuses to start a binary mounted from it, so the
 * binary is resolved to the filesystem that holds it first; the argument list is spawned, never a shell. */
function realpath(path: string): string {
  try { return realpathSync(path) } catch { return path }
}

/** The first executable named `command` on PATH, or null: Node spawns no shell, so a bare name is resolved here. */
function resolveOnPath(command: string): string | null {
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (directory.length === 0) continue
    const candidate = join(directory, command)
    try {
      if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate }
    } catch {}
  }
  return null
}

/** Runs one command with its output captured; the caller decides what its status means. */
function run(command: string, args: string[]): { status: number; stdout: string; stderr: string } {
  // The command is spawned directly, never through a shell, so no argument can be read as shell syntax. A bare name is
  // resolved on PATH here, which is what lets a test hand in a stand-in cosign; a command that cannot be found is reported
  // as unavailable (status -1) rather than as a verifier's refusal.
  const executable = command.includes('/') ? command : resolveOnPath(command)
  if (executable === null) return { status: -1, stdout: '', stderr: `${command} is not on PATH` }
  // NOSONAR(typescript:S8701): the executable is an operator-selected local verifier (`--cosign`), never LLM or remote
  // input; spawnSync runs it without a shell, and this script is a local launch gate. The justification is the local CLI
  // trust boundary, not a claim that the path is untrusted-free.
  const result = spawnSync(realpath(executable), args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }) // NOSONAR
  if (result.error !== undefined) return { status: -1, stdout: '', stderr: result.error.message }
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

export function main(argv: readonly string[]): number {
  let values: Record<string, unknown>
  try {
    ({ values } = parseArgs({ args: [...argv], allowPositionals: false, options: {
      image: { type: 'string' },
      allowlist: { type: 'string', default: DEFAULT_ALLOWLIST },
      repository: { type: 'string' },
      cosign: { type: 'string', default: 'cosign' },
      offline: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    } }))
  } catch (error) {
    process.stderr.write(`verify-image: ${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`)
    return 2
  }
  if (values.help === true) { process.stdout.write(`${USAGE}\n`); return 0 }
  const image = values.image as string | undefined
  if (image === undefined || image.length === 0) { process.stderr.write(`verify-image: --image is required\n${USAGE}\n`); return 2 }
  const allowlistPath = values.allowlist as string
  const offline = values.offline === true
  const cosign = values.cosign as string
  const asJson = values.json === true

  const result: Result = { image, reference: null, allowed: false, entry: null, sourceRevision: null, reason: null,
    commands: [], signature: 'skipped', attestations: [], registryContacted: false }

  // The policy first: it needs no network, and a tag or an unlisted digest must not reach a registry request or a subprocess.
  let reference: string
  try {
    // NOSONAR(typescript:S8707): `--allowlist` is an operator-selected local file, not remote or LLM-supplied content.
    // The bytes are parsed and the document is schema-validated before it can decide anything.
    const allowlist = parseReviewerImageAllowlist(JSON.parse(readFileSync(allowlistPath, 'utf8')), values.repository as string | undefined) // NOSONAR
    const decision = decideReviewerImage(allowlist, image)
    if (!decision.allowed) {
      result.reason = decision.reason
      emit(result, asJson)
      return 1
    }
    result.allowed = true
    result.entry = decision.entry.id
    result.sourceRevision = decision.entry.sourceRevision
    result.reference = decision.reference
    reference = decision.reference
    result.commands = [cosignVerifyArguments(decision.entry, reference).args,
      ...REVIEWER_IMAGE_ATTESTATION_TYPES.map(type => cosignVerifyAttestationArguments(decision.entry, type, reference).args)]
  } catch (error) {
    const message = error instanceof ReviewerImagePolicyError
      ? error.message
      : `${allowlistPath} could not be read as the digest allowlist: ${error instanceof Error ? error.message : String(error)}`
    result.reason = message
    emit(result, asJson)
    return 2
  }

  if (offline) {
    emit(result, asJson)
    return 0
  }

  result.registryContacted = true
  const verified = run(cosign, result.commands[0]!)
  if (verified.status !== 0) {
    result.signature = verified.status === -1 ? 'unavailable' : 'refused'
    result.reason = verified.stderr.trim() || verified.stdout.trim() || `${cosign} exited ${verified.status}`
    emit(result, asJson)
    return 3
  }
  result.signature = 'verified'
  for (const command of result.commands.slice(1)) {
    const type = command[command.indexOf('--type') + 1]!
    const attestation = run(cosign, command)
    const ok = attestation.status === 0
    result.attestations.push({ type, verified: ok })
    if (!ok) {
      result.reason = attestation.stderr.trim() || `${type} did not verify`
      emit(result, asJson)
      return 3
    }
  }
  emit(result, asJson)
  return 0
}

/** Prints the decision: the JSON document, or the sentences a person reads before launching anything. */
function emit(result: Result, asJson: boolean): void {
  if (asJson) { process.stdout.write(JSON.stringify(result, null, 2) + '\n'); return }
  const lines = [`image: ${result.image}`]
  if (result.allowed) {
    lines.push(`policy: allowed by entry ${result.entry} of the digest allowlist`, `reference: ${result.reference}`,
      `source revision: ${result.sourceRevision}`)
    for (const command of result.commands) lines.push(`cosign ${command.map(word => (/^[A-Za-z0-9._:/@=-]+$/.test(word) ? word : JSON.stringify(word))).join(' ')}`)
    lines.push(`signature: ${result.signature}`)
    for (const attestation of result.attestations) lines.push(`attestation ${attestation.type}: ${attestation.verified ? 'verified' : 'refused'}`)
    if (result.signature === 'skipped') lines.push('offline: the policy allowed the digest; no signature or attestation was checked')
  } else {
    lines.push(`policy: REFUSED — ${result.reason}`)
  }
  if (!result.allowed || verificationFailed(result)) lines.push(`result: ${result.allowed ? 'NOT VERIFIED' : 'REFUSED'}`)
  else lines.push(`result: ${result.signature === 'verified' ? 'VERIFIED' : 'POLICY ONLY'}`)
  process.stdout.write(lines.join('\n') + '\n')
}

/** True when the run was not a clean pass: a refused signature, a refused attestation, or an unavailable cosign. */
function verificationFailed(result: Result): boolean {
  return result.signature === 'refused' || result.signature === 'unavailable' || result.attestations.some(attestation => !attestation.verified)
}

// Run only as a command; a test imports `main` and would otherwise get the process's own exit code.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = main(process.argv.slice(2))
