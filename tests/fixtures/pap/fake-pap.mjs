#!/usr/bin/env node
/**
 * A test-only stand-in for the pinned `pap` CLI (`#216`). It is never a verification: it computes PAP v0.1's
 * `pap.check.digest-integrity/1` findings just far enough to report `PASS` over an untouched package and `FAIL` over a package
 * whose manifest declarations and payload bytes disagree, and it fails the way the real CLI does for an absent package.
 *
 *   FAKE_PAP_MODE=honest  (default) digest-integrity/1: PASS when every declared digest and byte count matches, else FAIL
 *   FAKE_PAP_MODE=always-pass         digest-integrity/1: PASS for a readable package
 *   FAKE_PAP_MODE=always-fail         digest-integrity/1: FAIL for a readable package
 *   FAKE_PAP_MODE=garbage             exit 0 with a stdout that is not one JSON document
 *   FAKE_PAP_MODE=usage               exit 64 with no report, as the real CLI does for an invalid policy
 *   FAKE_PAP_MODE=mismatch            report a PASS for another package identity
 *   FAKE_PAP_MODE=protocol            report a verdict whose exit code contradicts it
 *   FAKE_PAP_MODE=crash               exit 70 with no report
 *   FAKE_PAP_MODE=missing-check       PASS with no result for the declared required check
 *
 * The real CLI's contract the receipt depends on (RFC 9.2–9.9): `--version` prints `pap <v>` and an `implementationDigest:` line;
 * `verify PACKAGE --format json [--now ...]` writes one JSON report and exits 0/1/2/3/4, or 64/70/74 with no report.
 */
import { createHash } from 'node:crypto'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

const implementationDigest = process.env.FAKE_PAP_IMPLEMENTATION ?? `sha256:${'f'.repeat(64)}`
const mode = process.env.FAKE_PAP_MODE ?? 'honest'
const argv = process.argv.slice(2)

const fail = (code, name, message) => { process.stderr.write(`pap: ${name}: ${message}\n`); process.exit(code) }
const digest = (domain, bytes) => `sha256:${createHash('sha256').update(domain, 'utf8').update(Buffer.from([0])).update(bytes).digest('hex')}`

if (argv.includes('--version')) {
  process.stdout.write(`pap 0.1.0\npapVersion support: 0.1\nreportVersion support: 0.1\nimplementationDigest: ${implementationDigest}\n`)
  process.exit(0)
}
if (argv[0] !== 'verify') fail(64, 'pap.cli.usage', 'expected verify')
const packageDir = argv[1]
const format = argv[argv.indexOf('--format') + 1]
const nowIndex = argv.indexOf('--now')
if (packageDir === undefined || format !== 'json') fail(64, 'pap.cli.usage', 'verify needs PACKAGE and --format json')
if (!existsSync(packageDir) || !statSync(packageDir).isDirectory()) fail(74, 'pap.package.not-found', `no package at ${packageDir}`)
if (mode === 'crash') fail(70, 'pap.internal.error', 'the test double was told to crash')
if (mode === 'usage') fail(64, 'pap.trust.policy-invalid', 'the test double was told to refuse the invocation')

const manifestBytes = readFileSync(join(packageDir, 'assurance-package.json'))
const manifest = JSON.parse(manifestBytes.toString('utf8'))
const packageIdentity = digest('pap.package.v1', manifestBytes)
const problems = []
const artifacts = []
for (const artifact of manifest.artifacts ?? []) {
  const bytes = readFileSync(join(packageDir, artifact.path))
  const computed = digest('pap.artifact.v1', bytes)
  artifacts.push({ id: artifact.id, computed })
  if (computed !== artifact.digest) problems.push({ artifact: artifact.id, code: 'pap.integrity.artifact-mismatch' })
  if (bytes.length !== artifact.bytes) problems.push({ artifact: artifact.id, code: 'pap.integrity.artifact-size' })
}
const inputs = []
for (const input of manifest.inputs ?? []) {
  const bytes = readFileSync(join(packageDir, input.path))
  const normalized = bytes.toString('utf8').replace(/\r\n?/g, '\n')
  const framed = (tag, parts) => {
    const u32 = value => { const out = Buffer.alloc(4); out.writeUInt32BE(value); return out }
    const tagBytes = Buffer.from(tag)
    return Buffer.concat([u32(tagBytes.length), tagBytes, u32(parts.length), ...parts.flatMap(part => { const p = Buffer.from(part); return [u32(p.length), p] })])
  }
  const computed = digest('pap.input.file.v1', framed('input', [input.path, normalized]))
  inputs.push({ id: input.id, computed })
  if (computed !== input.digest) problems.push({ input: input.id, code: 'pap.integrity.input-mismatch' })
}
const sources = []
for (const source of manifest.sources ?? []) {
  if (source.path === undefined) { sources.push({ id: source.id, status: 'referenced' }); continue }
  const computed = digest('pap.source.raw.v1', readFileSync(join(packageDir, source.path)))
  sources.push({ id: source.id, computed })
  if (computed !== source.digest) problems.push({ source: source.id, code: 'pap.integrity.source-mismatch' })
}
const claims = []
for (const [kind, ref] of Object.entries(manifest.claims ?? {})) {
  const bytes = readFileSync(join(packageDir, ref.path))
  if (digest('pap.claims.v1', bytes) !== ref.digest) problems.push({ claim: kind, code: 'pap.integrity.claim-mismatch' })
  claims.push({ kind, digest: ref.digest })
}
const outcome = mode === 'always-pass' ? 'PASS' : mode === 'always-fail' ? 'FAIL' : problems.length > 0 ? 'FAIL' : 'PASS'
const verdict = mode === 'mismatch' ? 'PASS' : outcome === 'PASS' ? 'PASS' : 'FAIL'
const declared = (manifest.checkSpecs ?? []).map(spec => spec.id)
const report = {
  reportVersion: '0.1',
  verdict,
  evaluatedAt: nowIndex >= 0 ? argv[nowIndex + 1] : new Date().toISOString(),
  package: { identity: mode === 'mismatch' ? `sha256:${'e'.repeat(64)}` : packageIdentity, papVersion: '0.1' },
  verifier: { id: 'pap.verifier.reference', version: '0.1.0', implementationDigest, checkerIdentities: [`sha256:${'a'.repeat(64)}`] },
  policy: { state: 'ABSENT', digest: null, id: null },
  dimensions: {
    integrity: { package: 'PASS', artifacts: outcome === 'PASS' ? 'PASS' : 'FAIL' },
    sources: { integrity: sources.length === 0 ? 'NOT_EVALUATED' : outcome === 'PASS' ? 'PASS' : 'FAIL', availability: 'NOT_APPLICABLE' },
    checks: { results: declared.map(id => ({ checkId: id, outcome: problems.some(p => p.code.startsWith('pap.integrity')) && id === 'pap.check.digest-integrity/1' ? 'FAIL' : outcome === 'PASS' ? 'PASS' : 'FAIL', required: true })) },
    signature: { validity: 'NOT_APPLICABLE' },
    trust: { signerIdentity: 'NOT_APPLICABLE', policyDecision: 'NOT_EVALUATED', checkerRecognition: 'NOT_EVALUATED', profileRecognition: 'NOT_EVALUATED' },
    humanReview: { status: 'NOT_APPLICABLE' },
    semanticTruth: 'NOT_EVALUATED',
    legalEnforceability: 'NOT_EVALUATED',
  },
  checks: declared.map(id => ({ checkId: id, checkVersion: id.split('/')[1], outcome: problems.length === 0 ? 'PASS' : 'FAIL', diagnostics: problems.map(p => ({ code: p.code, severity: 'error' })) })),
  identities: { packageIdentity, artifacts: artifacts.map(a => ({ id: a.id, computed: a.computed })), sources: sources.filter(s => s.computed).map(s => ({ id: s.id, computed: s.computed })), checkerIdentity: `sha256:${'a'.repeat(64)}`, verificationRecordIdentity: `sha256:${'b'.repeat(64)}` },
  coverage: { full: true, checksEvaluated: declared.length, checksPassed: outcome === 'PASS' ? declared.length : 0, checksFailed: outcome === 'PASS' ? 0 : declared.length, requiredChecks: declared },
  limitations: [],
  diagnostics: problems.map(p => ({ code: p.code, severity: 'error', scope: 'integrity' })),
}
if (mode === 'garbage') { process.stdout.write('not a report {\n'); process.exit(0) }
if (mode === 'protocol') { process.stdout.write(`${JSON.stringify({ ...report, verdict: 'PASS' })}\n`); process.exit(1) }
if (mode === 'missing-check') { report.dimensions.checks.results = [] }
const exit = mode === 'mismatch' ? 0 : verdict === 'PASS' ? 0 : 1
process.stdout.write(`${JSON.stringify(report)}\n`)
process.exit(exit)
