/**
 * The PAP adapter of one decision window (`#216`, `docs/020`): read a window, pack it, and put it to the pinned verifier.
 *
 * The order is fixed and every step is a gate: a verifier that is missing, unpinned or of another build is refused **before** a
 * package is written anywhere, so a refusal never leaves a package that looks verified; a package that cannot be packed is
 * refused with its code; a verifier run that produces no report is refused, never read as a pass. What comes back is either a
 * receipt — with the package identity, the verifier identity, the window digest and every check — or a refusal with one code.
 *
 * This module owns no HTTP, no token and no settings: the caller supplies the window lines it read through the export's own
 * consumer contract, and the caller's state directory supplies the checkpoint. It is the CLI (`scripts/pap-decision-window.ts`)
 * that wires those together, and a Worker or a test can call this directly.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MANIFEST_MEDIA_TYPE } from './format.ts'
import { PackRefusal, buildPackage, decisionWindowDigest } from './package.ts'
import { writePackage } from './package-writer.ts'
import { PASS_LIMITS, receiptFrom, writeReceipt } from './receipt.ts'
import { artifactDigest, pinRefusal, readVerifierVersion, resolveVerifier, runVerify, verifierIdentity, type ResolvedVerifier } from './verifier.ts'
import type { AuditCheckpoint, BuiltPackage, DecisionWindow, ProducerIdentity, ProducerPolicy, Receipt, ReceiptResult, Refusal } from './types.ts'

export * from './types.ts'
export { buildPackage, decisionWindowDigest, evidenceDocument, PackRefusal, MANIFEST_PATH } from './package.ts'
export { writePackage } from './package-writer.ts'
export { CHECK_IDS, PAP_VERSION, MANIFEST_MEDIA_TYPE, MANIFEST_FILE } from './format.ts'
export { PASS_LIMITS, receiptFrom } from './receipt.ts'
export { verifyReceiptSignature } from './receipt-key.ts'
export { PINNED_VERIFIER, PINNED_NPM_SHASUM, artifactDigest, resolveVerifier, runVerify } from './verifier.ts'
export { CHECKPOINT_FILE, policyClaim, readCheckpoint, windowFrom, windowPolicyVersion, WindowError } from './window.ts'

/** The pin an operator records for the verifier, out of band; any field present is a gate, and all absent means "whatever runs". */
export interface VerifierPin {
  readonly version?: string
  readonly implementationDigest?: string
  readonly artifactDigest?: string
}

/** The environment a verifier run reads its own switches from: `process.env` unless the caller names another. */
const verifierEnvironment = (request: { readonly environment?: Record<string, string | undefined> }): Record<string, string | undefined> => request.environment ?? process.env

/** What one verification run needs: the package's content, where to write it, and which verifier is pinned. */
export interface VerifyRequest {
  readonly packageId: string
  readonly title?: string
  readonly createdAt: string
  readonly window: DecisionWindow
  readonly policy: ProducerPolicy
  readonly checkpoint: AuditCheckpoint
  readonly identity: ProducerIdentity
  /** `PAP_VERIFIER`: the pinned external verifier. Unset is a refusal, never a skip. */
  readonly verifierSpec: string | undefined
  readonly pin?: VerifierPin
  /** The directory the package is written under, one subdirectory per window digest; absent keeps the package in memory only. */
  readonly workDirectory?: string
  /** Fixed evaluation clock for a reproducible run (RFC 9.8); absent uses the verifier's own clock. */
  readonly now?: string
  /** Where the receipt is kept; absent returns it without writing. */
  readonly receiptDirectory?: string
  /** The environment the verifier process reads its own switches from (a test double's mode); defaults to `process.env`. */
  readonly environment?: Record<string, string | undefined>
}

/** The receipt or the refusal that stands in its place. */
export type VerifyOutcome = (ReceiptResult & {
  /** The package as built, when one was built; `undefined` for a refusal before packing. */
  readonly built?: BuiltPackage
  /** Where the package directory is, when one was written. */
  readonly packageDirectory?: string
  /** Where the receipt file is, when it was written. */
  readonly receiptPath?: string
  /**
   * The verifier's own report over a package a **caller prepared** (`verifyPackage`), for a caller that wants its diagnostics.
   * It is absent for `verifyWindow`, which reports through the receipt or the refusal: an edited or unpinned package has no
   * receipt to print its report on.
   */
  readonly verifierReport?: Record<string, unknown>
})

/**
 * Verifies one window against the pinned verifier: resolve and pin the verifier, pack, write, run, receipt. A refusal happens
 * before the next step, and a refused package directory is removed rather than left behind.
 */
export function verifyWindow(request: VerifyRequest): VerifyOutcome {
  const resolved = resolveVerifier(request.verifierSpec)
  if ('code' in resolved) return { ok: false, refusal: resolved as Refusal }
  const version = readVerifierVersion(resolved)
  if ('code' in version) return { ok: false, refusal: version }
  const identity = verifierIdentity(resolved, version.version, version.implementationDigest)
  const pinned = pinRefusal(identity, request.pin ?? {})
  if (pinned !== undefined) return { ok: false, refusal: pinned }

  const windowDigest = decisionWindowDigest(request.window)
  let built: BuiltPackage
  try {
    built = buildPackage({
      packageId: request.packageId,
      ...(request.title === undefined ? {} : { title: request.title }),
      createdAt: request.createdAt,
      window: request.window,
      policy: request.policy,
      checkpoint: request.checkpoint,
      identity: request.identity,
      windowDigest,
    })
  } catch (error) {
    if (error instanceof PackRefusal) return { ok: false, refusal: { code: error.code, message: error.message } }
    throw error
  }

  const directory = request.workDirectory === undefined ? undefined : writePackage(built, request.workDirectory)
  try {
    const run = runVerify(resolved, directory ?? writeTemporaryPackage(built), {
      ...(request.now === undefined ? {} : { now: request.now }),
      environment: verifierEnvironment(request),
    })
    if ('code' in run) return { ok: false, refusal: run, built, ...(directory === undefined ? {} : { packageDirectory: directory }) }
    const recordedAt = new Date().toISOString()
    const receipt = receiptFrom({ report: run.report, exitCode: run.exitCode, identity, input: {
      packageId: request.packageId,
      ...(request.title === undefined ? {} : { title: request.title }),
      createdAt: request.createdAt,
      window: request.window,
      policy: request.policy,
      checkpoint: request.checkpoint,
      identity: request.identity,
      windowDigest,
    }, built, recordedAt })
    if (!receipt.ok) return { ...receipt, built, ...(directory === undefined ? {} : { packageDirectory: directory }) }
    const written = request.receiptDirectory === undefined ? undefined : writeReceipt(request.receiptDirectory, receipt.receipt)
    return { ok: true, receipt: written?.receipt ?? receipt.receipt, built, ...(directory === undefined ? {} : { packageDirectory: directory }),
      ...(written === undefined ? {} : { receiptPath: written.path }) }
  } finally {
    // A package under a caller's work directory stays for a person to open; the in-memory path's scratch copy does not.
    if (directory === undefined) scrub(scratchDirectories)
  }
}

/**
 * Runs the pinned verifier over a package directory **the caller prepared**, and returns its report and exit code uninterpreted.
 * It is the adapter's own run — the same resolution, pin and scrubbed environment — for a caller that edits a packed copy (a
 * tamper check, an operator's review): there is no receipt here because the package is no longer the one that was packed.
 */
export function verifyPackage(request: { readonly verifierSpec: string | undefined; readonly pin?: VerifierPin
  readonly packageDirectory: string; readonly now?: string; readonly environment?: Record<string, string | undefined> }): VerifyOutcome {
  const resolved = resolveVerifier(request.verifierSpec)
  if ('code' in resolved) return { ok: false, refusal: resolved as Refusal }
  const version = readVerifierVersion(resolved)
  if ('code' in version) return { ok: false, refusal: version }
  const identity = verifierIdentity(resolved, version.version, version.implementationDigest)
  const pinned = pinRefusal(identity, request.pin ?? {})
  if (pinned !== undefined) return { ok: false, refusal: pinned }
  const run = runVerify(resolved, request.packageDirectory, {
    ...(request.now === undefined ? {} : { now: request.now }),
    environment: verifierEnvironment(request),
  })
  if ('code' in run) return { ok: false, refusal: run }
  const verdict = typeof run.report.verdict === 'string' ? run.report.verdict : 'UNKNOWN'
  return { ok: false, refusal: { code: 'verifier_report_invalid', message: `the verifier reported ${verdict} (exit ${run.exitCode}) over the package as delivered` }, verifierReport: run.report }
}

/** The scratch directories a package was written to, so the in-memory path can remove them after the run. */
const scratchDirectories: string[] = []
function writeTemporaryPackage(built: BuiltPackage): string {
  const base = mkdtempSync(join(tmpdir(), 'pap-window-'))
  const directory = writePackage(built, base)
  scratchDirectories.push(directory, base)
  return directory
}
function scrub(directories: string[]): void {
  while (directories.length > 0) {
    const directory = directories.pop()
    if (directory !== undefined) rmSync(directory, { recursive: true, force: true })
  }
}


/** The one media type a package manifest carries; a reader that writes DSSE envelopes names it (RFC Appendix F.10). */
export const SIGNED_MANIFEST_PAYLOAD_TYPE = MANIFEST_MEDIA_TYPE

/** The line a receipt text report ends with, so no report ends on a verdict a person could lift out of context. */
export const REPORT_LIMITS_LINE = `Limits: ${PASS_LIMITS}`

/** A receipt as the text a person reads: one line per identity, one per check, and the limits statement. */
export function formatReceipt(receipt: Receipt): string {
  const dimensions = Object.entries(receipt.coverage.dimensions).map(([name, status]) => `  ${name}: ${status}`)
  return [
    `Receipt (verification result, not a trust or authorization verdict)`,
    `Verdict: ${receipt.verdict} (exit ${receipt.exitCode})`,
    `Package: ${receipt.package.id}`,
    `Package identity: ${receipt.package.identity ?? '(not computed)'}`,
    `Decision window: ${receipt.decisionWindow.records} records, ${receipt.decisionWindow.since ?? '(start)'} .. ${receipt.decisionWindow.until ?? '(end)'}`,
    `Decision window digest: ${receipt.decisionWindow.digest}`,
    `Verifier: ${receipt.verifier.command}`,
    `Verifier build: ${receipt.verifier.implementationDigest}`,
    `Verifier artifact: ${receipt.verifier.artifactPath} (${receipt.verifier.artifactDigest})`,
    `Verification record: ${receipt.verificationRecordIdentity ?? '(not reported)'}`,
    `Evaluated at: ${receipt.evaluatedAt}`,
    `Coverage: ${receipt.coverage.full ? 'full' : 'incomplete'}`,
    ...dimensions.map(line => `Dimension${line.startsWith(' ') ? '' : ' '}${line}`),
    `Checks: ${receipt.checks.length}`,
    ...receipt.checks.map(check => `  ${check.checkId}: ${check.outcome}${check.required ? '' : ' (optional)'}${check.diagnostics.length === 0 ? '' : ` [${check.diagnostics.map(entry => entry.code).join(', ')}]`}`),
    ...(receipt.coverage.limitations.length === 0 ? [] : [`Limitations: ${receipt.coverage.limitations.join(', ')}`]),
    REPORT_LIMITS_LINE,
  ].join('\n')
}

/** A refusal as the text a person reads: the code and what was not done. */
export const formatRefusal = (refusal: Refusal): string => `Refused: ${refusal.code}: ${refusal.message}\nNo receipt: nothing was verified.`

/** The verifier's artifact digest, so a caller can compare it with the pin it recorded before running anything. */
export const describeVerifier = (resolved: ResolvedVerifier): { artifactPath: string; artifactDigest: string } =>
  ({ artifactPath: resolved.artifactPath, artifactDigest: artifactDigest(resolved.artifactPath) })
