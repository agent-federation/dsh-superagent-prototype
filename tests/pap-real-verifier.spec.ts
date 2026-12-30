/**
 * The independent check of #216 (docs/020): the **pinned external** PAP v0.1.0 `pap` verifier, run as a subprocess over a package
 * this host packed, and over a copy of that package after each kind of tampering.
 *
 * It is opt-in. `PAP_VERIFIER` names the installed v0.1.0 artifact (an executable, its `dist/node-entry.js`, or its package
 * directory) and `PAP_VERIFIER_SHA256` the SHA-256 of the file that runs. Without both, every case here is reported as skipped —
 * and a skipped real-verifier test is **not** the independent check: `tests/pap-adapter.spec.ts` runs against a test double and
 * proves the adapter's mechanics, not that the pinned verifier accepts a package this host writes. CI runs this file with the
 * artifact installed from the pinned npm release (`.github/workflows/ci.yml`).
 *
 * Nothing here imports the verifier. It is resolved, hashed, run and read exactly as the adapter runs it.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { policyClaim, resolveVerifier, verifyPackage, verifyWindow, type AuditCheckpoint, type DecisionWindow, type ProducerIdentity, type Receipt, type VerifyOutcome } from '../src/pap/index.ts'
import { canonicalJson } from '../src/pap/format.ts'
import { tempRoot } from './fixtures/tmp.ts'

const SPEC = process.env.PAP_VERIFIER
const EXPECTED_SHA256 = process.env.PAP_VERIFIER_SHA256
const configured = SPEC !== undefined && SPEC !== '' && EXPECTED_SHA256 !== undefined && /^[0-9a-f]{64}$/.test(EXPECTED_SHA256)
/** Each case starts a real verifier process; the budget is generous for a slow host and still catches a hung one. */
const CASE_TIMEOUT = 120_000
const FIXTURE = new URL('./fixtures/pap/decision-window.jsonl', import.meta.url)
const ZERO = '0'.repeat(64)
const RELEASE = `sha256:${'1'.repeat(64)}`
const CHECKPOINT: AuditCheckpoint = {
  raw: canonicalJson({ schemaVersion: 1, revision: 7, seq: 1024, headHash: ZERO, at: '2026-12-24T11:00:00.000Z', previousCheckpoint: ZERO, keyId: 'ops-2026-12', signature: 'c2ln' }),
  revision: 7, seq: 1024, headHash: ZERO, at: '2026-12-24T11:00:00.000Z',
}
const IDENTITY: ProducerIdentity = {
  runtime: { producer: { name: 'dsh-superagent', version: '0.1.0' }, dsh: '0.3.0-rc.4', node: process.version },
  release: { manifestDigest: RELEASE, facts: { releaseVersion: '0.3.0', sourceCommit: 'a'.repeat(40) } },
}
const window = (records = readFileSync(FIXTURE, 'utf8').trim().split('\n')): DecisionWindow =>
  ({ since: '2026-12-24T00:00:00.000Z', until: '2026-12-25T00:00:00.000Z', records })
const REQUEST = (overrides: Partial<Parameters<typeof verifyWindow>[0]> = {}): Parameters<typeof verifyWindow>[0] => ({
  packageId: 'urn:dsh-superagent:decision-window:216',
  createdAt: '2026-12-24T12:00:00.000Z',
  window: window(),
  policy: policyClaim({ policy: { rules: [] }, eval: { mode: 'auto' }, sources: {} }, 'mandate-v3:7f0c'),
  checkpoint: CHECKPOINT,
  identity: IDENTITY,
  verifierSpec: SPEC,
  ...(configured ? { pin: { artifactDigest: `sha256:${EXPECTED_SHA256}` } } : {}),
  // A fixed clock makes the run deterministic; a package's `createdAt` is a claim and never freshness (RFC 5.11).
  now: '2026-12-24T12:30:00Z',
  ...overrides,
})

const skip = configured ? undefined : 'PAP_VERIFIER and PAP_VERIFIER_SHA256 are unset: this file verified nothing, and a skip is not the independent check'
/** One directory per case, removed after it: a packed package, or a copy of one the case edits. */
let work: string

function scratch(): string {
  work = tempRoot('pap-real-')
  return work
}

/** The unchanged window's receipt and its package directory, both from one real verifier run. */
function control(): { receipt: Receipt; directory: string } {
  const outcome = verifyWindow(REQUEST({ workDirectory: join(scratch(), 'packages') }))
  if (!outcome.ok) throw new Error(`the pinned verifier refused the control package: ${outcome.refusal.code}: ${outcome.refusal.message}`)
  if (outcome.packageDirectory === undefined) throw new Error('the control package has no directory')
  return { receipt: outcome.receipt, directory: outcome.packageDirectory }
}

/** Copies the control package, applies one edit, and runs the same verifier over the copy. */
function edited(change: (directory: string) => void): VerifyOutcome {
  const { directory } = control()
  const copy = `${directory}-edited-${Math.random().toString(36).slice(2, 8)}`
  cpSync(directory, copy, { recursive: true })
  change(copy)
  const outcome = verifyPackage({ verifierSpec: SPEC, pin: { artifactDigest: `sha256:${EXPECTED_SHA256}` }, packageDirectory: copy, now: '2026-12-24T12:30:00Z' })
  rmSync(copy, { recursive: true, force: true })
  return outcome
}

/** The verifier's own refusal of an edited copy, by the diagnostic the RFC names for that change. */
function expectRefusedWithout(outcome: VerifyOutcome, problem: string): void {
  const verdict = outcome.verifierReport === undefined ? undefined : String(outcome.verifierReport.verdict)
  expect(verdict, 'an edited package must not PASS').not.toBe('PASS')
  const diagnostics = outcome.verifierReport !== undefined && Array.isArray(outcome.verifierReport.diagnostics)
    ? (outcome.verifierReport.diagnostics as { code?: string }[]).map(entry => String(entry.code)) : []
  expect(diagnostics, `the verifier must name ${problem}`).toContain(problem)
}

it('is the artifact the deployment pinned', ({ skip: skipCase }) => {
  if (!configured) return skipCase(skip)
  const resolved = resolveVerifier(SPEC)
  if ('code' in resolved) throw new Error(`PAP_VERIFIER does not name a verifier: ${resolved.code}: ${resolved.message}`)
  const sha256 = createHash('sha256').update(readFileSync(resolved.artifactPath)).digest('hex')
  expect(sha256, `the verifier file is not the pinned ${EXPECTED_SHA256}`).toBe(EXPECTED_SHA256)
  const version = spawnSync(resolved.command[0]!, [...resolved.command.slice(1), '--version'], { encoding: 'utf8' })
  expect(version.stdout).toMatch(/^pap 0\.1\.0$/m)
}, CASE_TIMEOUT)

it('verifies the control package offline and the receipt lists every declared check', ({ skip: skipCase }) => {
  if (!configured) return skipCase(skip)
  try {
    const { receipt } = control()
    expect(receipt.verdict, JSON.stringify(receipt.checks)).toBe('PASS')
    expect(receipt.exitCode).toBe(0)
    expect(receipt.checks).toEqual([{ checkId: 'pap.check.digest-integrity/1', outcome: 'PASS', required: true, diagnostics: [] }])
    expect(receipt.package.identity).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(receipt.decisionWindow.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(receipt.verifier.artifactDigest).toBe(`sha256:${EXPECTED_SHA256}`)
    expect(receipt.verifier.implementationDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(receipt.verificationRecordIdentity).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(receipt.coverage.full).toBe(true)
    expect(receipt.limits).toMatch(/not a trust or authorization verdict/)
  } finally { rmSync(work, { recursive: true, force: true }) }
}, CASE_TIMEOUT)

it('fails when a decision record is changed after packing', ({ skip: skipCase }) => {
  if (!configured) return skipCase(skip)
  try {
    expectRefusedWithout(edited(directory => {
      const file = join(directory, 'inputs/decision-window.jsonl')
      writeFileSync(file, readFileSync(file, 'utf8').replace('"kind":"accept"', '"kind":"ignore"'))
    }), 'pap.integrity.input-mismatch')
  } finally { rmSync(work, { recursive: true, force: true }) }
}, CASE_TIMEOUT)

it('fails when the Policy digest is changed after packing', ({ skip: skipCase }) => {
  if (!configured) return skipCase(skip)
  try {
    expectRefusedWithout(edited(directory => {
      const file = join(directory, 'artifacts/decision-window.evidence.json')
      writeFileSync(file, readFileSync(file, 'utf8').replace(/":"sha256:[0-9a-f]{64}/, `":"sha256:${'9'.repeat(64)}`))
    }), 'pap.integrity.artifact-mismatch')
  } finally { rmSync(work, { recursive: true, force: true }) }
}, CASE_TIMEOUT)

it('fails when an artifact is changed after packing', ({ skip: skipCase }) => {
  if (!configured) return skipCase(skip)
  try {
    expectRefusedWithout(edited(directory => {
      writeFileSync(join(directory, 'artifacts/decision-window.evidence.json'), '{"kind":"dsh-superagent.decision-window"}\n')
    }), 'pap.integrity.artifact-mismatch')
  } finally { rmSync(work, { recursive: true, force: true }) }
}, CASE_TIMEOUT)

it('fails when the release identity is changed after packing', ({ skip: skipCase }) => {
  if (!configured) return skipCase(skip)
  try {
    expectRefusedWithout(edited(directory => {
      const file = join(directory, 'artifacts/decision-window.evidence.json')
      writeFileSync(file, readFileSync(file, 'utf8').replace(RELEASE, `sha256:${'8'.repeat(64)}`))
    }), 'pap.integrity.artifact-mismatch')
  } finally { rmSync(work, { recursive: true, force: true }) }
}, CASE_TIMEOUT)

it('fails when the audit checkpoint is changed after packing', ({ skip: skipCase }) => {
  if (!configured) return skipCase(skip)
  try {
    expectRefusedWithout(edited(directory => {
      const file = join(directory, 'sources/management-audit-checkpoint.jsonl')
      writeFileSync(file, readFileSync(file, 'utf8').replace('"revision":7', '"revision":8'))
    }), 'pap.integrity.source-mismatch')
  } finally { rmSync(work, { recursive: true, force: true }) }
}, CASE_TIMEOUT)

it('fails closed when a declared artifact is missing', ({ skip: skipCase }) => {
  if (!configured) return skipCase(skip)
  try {
    const outcome = edited(directory => rmSync(join(directory, 'artifacts/decision-window.evidence.json')))
    expect(String(outcome.verifierReport?.verdict)).not.toBe('PASS')
  } finally { rmSync(work, { recursive: true, force: true }) }
}, CASE_TIMEOUT)

it('fails closed when the verifier is not the pinned one or is absent', ({ skip: skipCase }) => {
  if (!configured) return skipCase(skip)
  try {
    const unpinned = verifyWindow(REQUEST({ pin: { artifactDigest: `sha256:${'0'.repeat(64)}` } }))
    expect(unpinned.ok ? 'receipt' : unpinned.refusal.code).toBe('verifier_identity_mismatch')
    const absent = verifyWindow(REQUEST({ verifierSpec: join(scratch(), 'no-such-pap') }))
    expect(absent.ok ? 'receipt' : absent.refusal.code).toBe('verifier_not_found')
  } finally { rmSync(work, { recursive: true, force: true }) }
}, CASE_TIMEOUT)

it('is deterministic: one window and one clock give one package identity and one verification record', ({ skip: skipCase }) => {
  if (!configured) return skipCase(skip)
  try {
    const first = control().receipt
    const second = control().receipt
    expect(second.package.identity).toBe(first.package.identity)
    expect(second.verificationRecordIdentity).toBe(first.verificationRecordIdentity)
  } finally { rmSync(work, { recursive: true, force: true }) }
}, CASE_TIMEOUT)
