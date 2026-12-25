/**
 * The independent-verifier receipt (`#216`, `docs/020`): what the pinned `pap` verifier said about one window's package, check
 * by check, with the identities that let a person find both halves of the claim again.
 *
 * Three identities meet here and are never merged: the **package identity** the verifier computed from the manifest, the
 * **decision-window digest** this host computed over the export lines, and the **verifier identity** — its build digest and the
 * SHA-256 of the file that ran. The receipt reports a verification result. `PASS` means the verifier's required checks and
 * dimensions were evaluated and positive; it is not a trust, authorization, correctness or confidentiality verdict (RFC 6.1–6.2).
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CHECK_IDS, canonicalBytes } from './format.ts'
import { signReceipt } from './receipt-key.ts'
import type { BuiltPackage, CheckVerdict, PackageInput, Receipt, Refusal, VerifierIdentity } from './types.ts'

/** The one sentence every receipt repeats, so a verdict lifted from it cannot be read as trust. */
export const PASS_LIMITS = 'A PASS is a verification result, not a trust or authorization verdict: it states that the pinned verifier'
  + ' evaluated the package\'s required checks and dimensions and found their mechanical assertions hold, and says nothing about'
  + ' whether the decisions were right, who may rely on them, or whether the local records were truthful when read.'

/** What the receipt takes from one verifier run. */
export interface ReportInput {
  readonly report: Record<string, unknown>
  readonly exitCode: number
  readonly identity: VerifierIdentity
  readonly input: PackageInput
  readonly built: BuiltPackage
  readonly recordedAt: string
}

/** The exit code each verdict carries (RFC 9.7); a report whose code disagrees with its verdict is not a report this host reads. */
export const VERDICT_EXIT: Readonly<Record<string, number>> = { PASS: 0, FAIL: 1, INCOMPLETE: 2, NOT_EVALUATED: 2, UNTRUSTED: 3, UNSUPPORTED: 4 }

/**
 * Builds the receipt from the verifier's report, or refuses when the report is not one this host can read: a missing verdict, a
 * verdict whose exit code disagrees, a package identity that is not the one that was submitted, or a report whose check set is
 * not the one the package declares. The verifier is trusted to run, not to be believed about which package it read.
 */
export function receiptFrom(input: ReportInput): { ok: true; receipt: Receipt } | { ok: false; refusal: Refusal } {
  const { report } = input
  const verdict = report.verdict
  if (typeof verdict !== 'string' || VERDICT_EXIT[verdict] === undefined) return invalid('the report carries no verdict this host understands')
  if (VERDICT_EXIT[verdict] !== input.exitCode) return invalid(`the report's verdict ${verdict} does not match the verifier's exit code ${input.exitCode}`)
  const packageSection = asObject(report.package)
  if (packageSection === undefined) return invalid('the report carries no package identity block')
  const identity = packageSection.identity
  if (identity !== null && typeof identity !== 'string') return invalid('the report\'s package identity is not a digest or null')
  if (identity !== input.built.packageIdentity) return { ok: false, refusal: { code: 'package_mismatch', message: identity === null
    ? 'the verifier could not compute a package identity for the submitted package'
    : `the verifier read package ${identity}, not the submitted ${input.built.packageIdentity}` } }
  const dimensions = asObject(report.dimensions)
  const coverage = asObject(report.coverage)
  if (dimensions === undefined || coverage === undefined) return invalid('the report carries no dimensions or coverage block')
  const specs = input.built.manifest.checkSpecs as { id: string; required?: boolean }[]
  const declared = specs.map(spec => spec.id)
  const required = new Set(specs.filter(spec => spec.required !== false).map(spec => spec.id))
  const results = asObject(dimensions.checks)
  const reported = Array.isArray(results?.results) ? results.results.map(entry => asObject(entry)).filter((entry): entry is Record<string, unknown> => entry !== undefined) : []
  const checks: CheckVerdict[] = []
  for (const checkId of declared) {
    const entry = reported.find(result => result.checkId === checkId)
    if (entry === undefined && required.has(checkId)) return invalid(`the verifier did not report the required check ${checkId}`)
    if (entry !== undefined && entry.required === false && required.has(checkId)) return invalid(`the verifier reported the declared required check ${checkId} as optional`)
    const record = Array.isArray(report.checks) ? report.checks.map(item => asObject(item)).find(item => item?.checkId === checkId) : undefined
    const diagnostics = Array.isArray(record?.diagnostics)
      ? record.diagnostics.map(item => asObject(item)).filter((item): item is Record<string, unknown> => item !== undefined)
        .map(item => ({ code: String(item.code ?? ''), severity: String(item.severity ?? '') }))
      : []
    checks.push({
      checkId: typeof checkId === 'string' ? checkId : String(checkId),
      outcome: typeof entry?.outcome === 'string' ? entry.outcome : 'NOT_EVALUATED',
      required: required.has(checkId),
      diagnostics,
    })
  }
  if (reported.some(entry => typeof entry.checkId === 'string' && !declared.includes(entry.checkId) && !CHECK_IDS.includes(entry.checkId as typeof CHECK_IDS[number])))
    return invalid('the report names a check the package did not declare')
  const identities = asObject(report.identities)
  const verifier = asObject(report.verifier)
  if (verifier !== undefined && typeof verifier.implementationDigest === 'string' && verifier.implementationDigest !== input.identity.implementationDigest)
    return invalid('the report names a different verifier build than the one that ran')
  const limitations = Array.isArray(report.limitations)
    ? report.limitations.map(value => typeof value === 'string' ? value : String((value as Record<string, unknown>)?.code ?? JSON.stringify(value)))
    : []
  const receipt: Receipt = {
    receiptVersion: '1',
    verdict,
    exitCode: input.exitCode,
    checks,
    package: { id: input.input.packageId, identity },
    verifier: input.identity,
    decisionWindow: {
      digest: input.input.windowDigest,
      since: input.input.window.since ?? null,
      until: input.input.window.until ?? null,
      records: input.input.window.records.length,
    },
    coverage: { full: coverage.full === true, dimensions: dimensionStatuses(dimensions), limitations },
    evaluatedAt: typeof report.evaluatedAt === 'string' ? report.evaluatedAt : '',
    recordedAt: input.recordedAt,
    verificationRecordIdentity: identities !== undefined && typeof identities.verificationRecordIdentity === 'string' ? identities.verificationRecordIdentity : null,
    limits: PASS_LIMITS,
  }
  return { ok: true, receipt }
}

const invalid = (message: string): { ok: false; refusal: Refusal } => ({ ok: false, refusal: { code: 'verifier_report_invalid', message } })
const asObject = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** Each dimension's own status, copied as the report states it: a status is never summarized into one word here. */
function dimensionStatuses(dimensions: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(dimensions)) {
    if (typeof value === 'string') { out[name] = value; continue }
    const section = asObject(value)
    if (section === undefined) continue
    const parts = Object.entries(section).filter(([, entry]) => typeof entry === 'string').map(([key, entry]) => `${key}=${String(entry)}`)
    out[name] = parts.length === 0 ? '(no status)' : parts.join(', ')
  }
  return out
}

/** Writes one signed receipt as canonical JSON with a terminal LF, atomically: the file name is the window digest's hex part. */
export function writeReceipt(directory: string, receipt: Receipt): { path: string; receipt: Receipt } {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const signed = signReceipt(directory, receipt)
  const path = join(directory, `receipt-${receipt.decisionWindow.digest.slice('sha256:'.length)}.json`)
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, canonicalBytes(signed), { mode: 0o600 })
  renameSync(temporary, path)
  return { path, receipt: signed }
}
