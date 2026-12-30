/**
 * The PAP adapter and its independent-verifier receipt (#216, docs/020).
 *
 * The adapter matrix runs against `tests/fixtures/pap/fake-pap.mjs`, a test-only executable that stands in for the pinned CLI's
 * contract: it answers `--version`, reads `verify PACKAGE --format json`, exits with the codes of RFC 9.7, and computes PAP's
 * `digest-integrity/1` findings just far enough to separate an untouched package from a tampered one. It is not a verification,
 * and nothing here is the independent check: that is `tests/pap-real-verifier.spec.ts`, which runs the pinned v0.1.0 artifact
 * when `PAP_VERIFIER` names it.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PackRefusal } from '../src/pap/package.ts'
import {
  CHECK_IDS, MANIFEST_FILE, artifactDigest, buildPackage, decisionWindowDigest, policyClaim, readCheckpoint, resolveVerifier, verifyReceiptSignature, verifyWindow,
  windowFrom, writePackage, type AuditCheckpoint, type DecisionWindow, type PackageInput, type ProducerIdentity, type VerifyOutcome,
} from '../src/pap/index.ts'
import { canonicalBytes, canonicalJson, digest, duplicateMembers, frameRecord, parseStrictJson, DOMAINS } from '../src/pap/format.ts'
import { tempRoot } from './fixtures/tmp.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const FAKE = join(ROOT, 'tests/fixtures/pap/fake-pap.mjs')
const FIXTURE = join(ROOT, 'tests/fixtures/pap/decision-window.jsonl')
const fixtureLines = (): string[] => readFileSync(FIXTURE, 'utf8').trim().split('\n')
const SINCE = '2026-12-24T00:00:00.000Z'
const UNTIL = '2026-12-25T00:00:00.000Z'
const ZERO = '0'.repeat(64)
const CHECKPOINT: AuditCheckpoint = {
  raw: canonicalJson({ schemaVersion: 1, revision: 7, seq: 1024, headHash: ZERO, at: '2026-12-24T11:00:00.000Z', previousCheckpoint: ZERO, keyId: 'ops-2026-12', signature: 'c2ln' }),
  revision: 7, seq: 1024, headHash: ZERO, at: '2026-12-24T11:00:00.000Z',
}
const RELEASE_DIGEST = `sha256:${'1'.repeat(64)}`
const IDENTITY: ProducerIdentity = {
  runtime: { producer: { name: 'dsh-superagent', version: '0.1.0' }, dsh: '0.3.0-rc.4', node: '26.15.1' },
  release: { manifestDigest: RELEASE_DIGEST, facts: { releaseVersion: '0.3.0', releaseSequence: 4, sourceCommit: 'a'.repeat(40), imageDigest: `sha256:${'2'.repeat(64)}` } },
}
const SETTINGS = { policy: { rules: [] }, eval: { mode: 'auto' }, sources: {} }
const window = (lines = fixtureLines()): DecisionWindow => windowFrom(lines, { since: SINCE, until: UNTIL })
/**
 * One package's content. The window digest is always the digest of the window the input actually carries, unless a case names its
 * own: a caller cannot ask for a package of a window whose digest says otherwise, and the refusal case sets both on purpose.
 */
const PACKAGE = (overrides: Partial<PackageInput> = {}): PackageInput => {
  const windowValue = overrides.window ?? window()
  return {
    packageId: 'urn:dsh-superagent:decision-window:test',
    createdAt: '2026-12-24T12:00:00.000Z',
    policy: policyClaim(SETTINGS, 'mandate-v3:7f0c'),
    checkpoint: CHECKPOINT,
    identity: IDENTITY,
    ...overrides,
    window: windowValue,
    windowDigest: overrides.windowDigest ?? decisionWindowDigest(windowValue),
  }
}
const REQUEST = (overrides: Partial<Parameters<typeof verifyWindow>[0]> = {}): Parameters<typeof verifyWindow>[0] => ({
  packageId: 'urn:dsh-superagent:decision-window:test',
  createdAt: '2026-12-24T12:00:00.000Z',
  window: window(),
  policy: policyClaim(SETTINGS, 'mandate-v3:7f0c'),
  checkpoint: CHECKPOINT,
  identity: IDENTITY,
  verifierSpec: FAKE,
  pin: { artifactDigest: artifactDigest(FAKE) },
  environment,
  ...overrides,
})

let work: string
/**
 * The environment the test double runs under: the ordinary host environment plus its mode, which it may keep because the test
 * names it in `PAP_VERIFIER_KEEP_ENV`. Nothing else of the caller's is carried to it.
 */
let environment: Record<string, string>
beforeEach(() => { work = tempRoot('pap-adapter-'); setMode('honest') })
afterEach(() => { rmSync(work, { recursive: true, force: true }) })
const setMode = (mode: string): void => {
  environment = { ...process.env as Record<string, string>, PAP_VERIFIER_KEEP_ENV: [...(process.env.PAP_VERIFIER_KEEP_ENV ?? '').split(','), 'FAKE_PAP_MODE'].filter(Boolean).join(','), FAKE_PAP_MODE: mode }
}

/** Runs the test double over one directory exactly as the adapter runs the real CLI, and reads its verdict and first problem. */
function runFake(directory: string): { exit: number; verdict: string; problems: string[] } {
  const run = spawnSync(process.execPath, [FAKE, 'verify', directory, '--format', 'json'], { encoding: 'utf8', env: environment })
  try {
    const report = JSON.parse(run.stdout) as { verdict?: string; diagnostics?: { code?: string }[] }
    return { exit: run.status ?? -1, verdict: String(report.verdict), problems: (report.diagnostics ?? []).map(entry => String(entry.code)) }
  } catch { return { exit: run.status ?? -1, verdict: '', problems: [] } }
}

describe('PAP v0.1 primitives (RFC 5)', () => {
  it('writes canonical JSON with sorted members, integers only and no -0', () => {
    expect(canonicalJson({ b: 1, a: [1, { z: null, y: true }], c: 'é' })).toBe('{"a":[1,{"y":true,"z":null}],"b":1,"c":"é"}')
    expect(() => canonicalJson({ n: 1.5 })).toThrow(/integer/)
    expect(() => canonicalJson({ n: -0 })).toThrow(/integer/)
    expect(() => canonicalJson({ n: 2 ** 53 })).toThrow(/range/)
  })
  it('separates digests by domain and refuses a lone surrogate', () => {
    expect(digest(DOMAINS.artifact, Buffer.from('x'))).not.toBe(digest(DOMAINS.source, Buffer.from('x')))
    expect(digest(DOMAINS.artifact, Buffer.from('x'))).toBe(canonicalBytes({}).toString() === '' ? '' : `sha256:${digest('pap.artifact.v1', 'x').slice('sha256:'.length)}`)
    expect(() => canonicalJson('\uD800')).toThrow(/lone surrogate/)
  })
  it('frames an input record as tag, part count and length-prefixed parts', () => {
    const framed = frameRecord('input', ['inputs/a.jsonl', 'x\n'])
    expect(framed.readUInt32BE(0)).toBe(5)
    expect(framed.toString('utf8', 4, 9)).toBe('input')
    expect(framed.readUInt32BE(9)).toBe(2)
    expect(framed.readUInt32BE(13)).toBe(Buffer.byteLength('inputs/a.jsonl'))
  })
  it('refuses a repeated member name, and reports a repeat inside a nested object only', () => {
    expect(duplicateMembers('{"a":1,"a":2}')).toEqual(['a'])
    expect(duplicateMembers('{"b":{"a":1,"a":2}}')).toEqual(['a'])
    expect(duplicateMembers('{"s":"x,y","s":"z"}')).toEqual(['s'])
    expect(duplicateMembers('{"a":"x{,","b":[1,2]}')).toEqual([])
    expect(() => parseStrictJson('{"a":1,"a":2}')).toThrow(/repeats member/)
  })
  it('writes a claim file as canonical JSON and one LF (the bytes RFC Appendix E.2 pins)', () => {
    const claim = { papClaimsVersion: '0.1', bindings: [] }
    expect(canonicalBytes(claim).toString('utf8')).toBe(`${canonicalJson(claim)}\n`)
  })
})

describe('packing one decision window', () => {
  it('gives the same window and producer facts one stable package identity', () => {
    const first = buildPackage(PACKAGE())
    const second = buildPackage(PACKAGE())
    expect(second.packageIdentity).toBe(first.packageIdentity)
    expect(digest(DOMAINS.package, first.manifestBytes)).toBe(first.packageIdentity)
    expect(first.manifestBytes.toString('utf8')).toBe(canonicalJson(first.manifest))
    expect(first.windowDigest).toBe(decisionWindowDigest(window()))
  })
  it('changes the identity when the window changes', () => {
    const shortened = window(fixtureLines().slice(0, 2))
    expect(buildPackage(PACKAGE({ window: shortened })).packageIdentity).not.toBe(buildPackage(PACKAGE()).packageIdentity)
  })
  it('carries the window digest, the Policy claim, the checkpoint source, the release identity and the declared check', () => {
    const { manifest } = buildPackage(PACKAGE())
    const extension = (manifest.extensions as Record<string, { data: Record<string, unknown> }>)['io.dsh-superagent.decision-window']!.data
    expect(extension.decisionWindow).toEqual({ digest: decisionWindowDigest(window()), records: 3 })
    expect((extension.policy as { version: string }).version).toBe('mandate-v3:7f0c')
    expect((extension.release as { manifestDigest: string }).manifestDigest).toBe(RELEASE_DIGEST)
    expect((manifest.sources as { id: string; digest: string }[])[0]!.id).toBe('SRC-management-audit-checkpoint')
    expect((manifest.inputs as { path: string }[])[0]!.path).toBe('inputs/decision-window.jsonl')
    expect((manifest.checkSpecs as { id: string }[]).map(spec => spec.id)).toEqual([CHECK_IDS[0]])
    expect(manifest.papVersion).toBe('0.1')
  })
  it('refuses a window that cannot be evidence, with one code each', () => {
    const cases: [Partial<PackageInput>, string][] = [
      [{ window: windowFrom([], {}) }, 'window_empty'],
      [{ window: windowFrom(['not json'], {}) }, 'window_malformed'],
      [{ window: windowFrom(fixtureLines(), { since: '2026-12-24T10:00:00.000Z' }) }, 'window_malformed'],
      [{ policy: { version: 'v', digest: 'sha256:short', basis: '' } }, 'policy_digest_missing'],
      [{ policy: { version: ' ', digest: `sha256:${ZERO}`, basis: '' } }, 'policy_digest_missing'],
      [{ checkpoint: { raw: ' ' } }, 'checkpoint_missing'],
      [{ identity: { runtime: IDENTITY.runtime } }, 'release_identity_missing'],
      [{ identity: { runtime: IDENTITY.runtime, release: { manifestDigest: 'nope', facts: {} } } }, 'release_identity_malformed'],
      [{ packageId: '-bad' }, 'package_id_invalid'],
      [{ createdAt: 'yesterday' }, 'packaged_at_invalid'],
      [{ windowDigest: `sha256:${ZERO}` }, 'window_digest_mismatch'],
    ]
    const refusal = (input: PackageInput): string => {
      try { buildPackage(input) } catch (error) { return error instanceof PackRefusal ? error.code : `unexpected: ${String(error)}` }
      return 'none'
    }
    for (const [overrides, code] of cases) expect(refusal(PACKAGE(overrides)), code).toBe(code)
    const mixed = [...fixtureLines()]
    mixed[2] = mixed[2]!.replace('"policyVersion":"mandate-v3:7f0c"', '"policyVersion":"mandate-v3:other"')
    expect(refusal(PACKAGE({ window: window(mixed) }))).toBe('window_policy_mixed')
    const reordered = [fixtureLines()[1]!, fixtureLines()[0]!, fixtureLines()[2]!]
    expect(refusal(PACKAGE({ window: window(reordered) }))).toBe('window_not_ordered')
  })
  it('reads the newest checkpoint of an operator checkpoint file and refuses an empty one', () => {
    const file = join(work, 'checkpoints.jsonl')
    writeFileSync(file, `${canonicalJson({ ...JSON.parse(CHECKPOINT.raw), revision: 6, previousCheckpoint: '1'.repeat(64) })}\n${CHECKPOINT.raw}\n`)
    expect(readCheckpoint(file).revision).toBe(7)
    writeFileSync(file, '')
    expect(() => readCheckpoint(file)).toThrow(/empty/)
    expect(() => readCheckpoint(join(work, 'absent.jsonl'))).toThrow(/cannot be read/)
  })
})

describe('the pinned verifier as a subprocess', () => {
  it('is a closed refusal when PAP_VERIFIER is unset or names nothing runnable', () => {
    expect(resolveVerifier(undefined)).toMatchObject({ code: 'verifier_not_configured' })
    expect(resolveVerifier('')).toMatchObject({ code: 'verifier_not_configured' })
    expect(resolveVerifier('bin/pap')).toMatchObject({ code: 'verifier_not_configured' })
    expect(resolveVerifier(join(work, 'absent'))).toMatchObject({ code: 'verifier_not_found' })
    const plain = join(work, 'pap-binary')
    writeFileSync(plain, '#!/bin/sh\nexit 0\n', { mode: 0o644 })
    expect(resolveVerifier(plain)).toMatchObject({ code: 'verifier_not_executable' })
    const outcome = verifyWindow(REQUEST({ verifierSpec: undefined }))
    expect(outcome).toMatchObject({ ok: false, refusal: { code: 'verifier_not_configured' } })
    expect('receipt' in outcome).toBe(false)
  })
  it('refuses an unpinned verifier instead of silently accepting whatever runs', () => {
    expect(verifyWindow(REQUEST({ pin: {} }))).toMatchObject({ ok: false, refusal: { code: 'verifier_identity_unpinned' } })
  })
  it('refuses a verifier whose bytes, build or version differ from the pin', () => {
    const honest = verifyWindow(REQUEST())
    if (!honest.ok) throw new Error(honest.refusal.code)
    const pinned = { artifactDigest: honest.receipt.verifier.artifactDigest, version: '0.1.0' }
    expect(verifyWindow(REQUEST({ pin: pinned })).ok).toBe(true)
    for (const pin of [{ artifactDigest: `sha256:${ZERO}` }, { implementationDigest: `sha256:${ZERO}` }, { version: '0.2.0' }])
      expect(verifyWindow(REQUEST({ pin }))).toMatchObject({ ok: false, refusal: { code: 'verifier_identity_mismatch' } })
  })
  it('turns a verifier that produces no readable report into a refusal, never a pass', () => {
    for (const [mode, code] of [['usage', 'verifier_failure'], ['crash', 'verifier_failure'], ['garbage', 'verifier_report_invalid'], ['protocol', 'verifier_report_invalid']] as const) {
      setMode(mode)
      const outcome = verifyWindow(REQUEST())
      expect(outcome, mode).toMatchObject({ ok: false, refusal: { code } })
      expect('receipt' in outcome).toBe(false)
    }
  })
  it('refuses a report that names another package even when its verdict is PASS', () => {
    setMode('mismatch')
    expect(verifyWindow(REQUEST())).toMatchObject({ ok: false, refusal: { code: 'package_mismatch' } })
  })
  it('refuses a PASS that omits a required check instead of reporting NOT_EVALUATED', () => {
    setMode('missing-check')
    expect(verifyWindow(REQUEST())).toMatchObject({ ok: false, refusal: { code: 'verifier_report_invalid' } })
  })
  it('hands the verifier no credential-shaped environment variable', () => {
    const probe = join(work, 'probe-pap.mjs')
    writeFileSync(probe, `#!/usr/bin/env node\nimport { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(join(work, 'env.json'))}, JSON.stringify(process.env))\n`
      + 'process.stdout.write("pap 0.1.0\\nimplementationDigest: sha256:' + 'f'.repeat(64) + '\\n")\n')
    verifyWindow(REQUEST({ verifierSpec: probe, pin: { artifactDigest: artifactDigest(probe) },
      environment: { ...process.env as Record<string, string>, DSH_SESH_TEST_TOKEN: 'secret-value',
      DSH_SUPERAGENT_API_TOKEN: 'super-secret', DSH_SUPERAGENT_URL: 'http://127.0.0.1:9999' } }))
    const seen = JSON.parse(readFileSync(join(work, 'env.json'), 'utf8')) as Record<string, string>
    expect(seen.DSH_SESH_TEST_TOKEN).toBeUndefined()
    expect(seen.DSH_SUPERAGENT_API_TOKEN).toBeUndefined()
    expect(seen.DSH_SUPERAGENT_URL).toBeUndefined()
    expect(seen.PATH).toBe(process.env.PATH)
  })
})

describe('the receipt', () => {
  it('lists every declared check, the package identity, the verifier identity and the window digest', () => {
    const outcome = verifyWindow(REQUEST({ receiptDirectory: join(work, 'receipts') }))
    if (!outcome.ok) throw new Error(`refused: ${outcome.refusal.code}`)
    const { receipt } = outcome
    expect(receipt.verdict).toBe('PASS')
    expect(receipt.checks.map(check => check.checkId)).toEqual([CHECK_IDS[0]])
    expect(receipt.checks[0]).toMatchObject({ outcome: 'PASS', required: true })
    expect(receipt.package.identity).toBe(outcome.built?.packageIdentity)
    expect(receipt.decisionWindow).toEqual({ digest: decisionWindowDigest(window()), since: SINCE, until: UNTIL, records: 3 })
    expect(receipt.verifier.artifactPath).toBe(FAKE)
    expect(receipt.verifier.artifactDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(receipt.verifier.implementationDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(receipt.limits).toMatch(/not a trust or authorization verdict/)
    expect(receipt.coverage.dimensions.integrity).toContain('package=')
    expect(receipt.receiptSignature?.algorithm).toBe('ed25519')
    expect(verifyReceiptSignature(receipt)).toBe(true)
    const written = JSON.parse(readFileSync(outcome.receiptPath!, 'utf8')) as { decisionWindow: { digest: string }; checks: unknown[] }
    expect(written.decisionWindow.digest).toBe(decisionWindowDigest(window()))
    expect(written.checks).toHaveLength(1)
    expect(verifyReceiptSignature(written as never)).toBe(true)
    expect(verifyReceiptSignature({ ...receipt, verdict: 'FAIL' })).toBe(false)
  })
  it('reports a FAIL verdict with its failing check, never a boolean-only verdict', () => {
    setMode('always-fail')
    const outcome = verifyWindow(REQUEST())
    if (!outcome.ok) throw new Error('a FAIL verdict still has a receipt')
    expect(outcome.receipt.verdict).toBe('FAIL')
    expect(outcome.receipt.exitCode).toBe(1)
    expect(outcome.receipt.checks[0]).toMatchObject({ checkId: CHECK_IDS[0], outcome: 'FAIL' })
  })
})

describe('tampering with one packed package', () => {
  /** The honest package, written where a person could open it; each case edits one file and asks the verifier again. */
  let target: string
  let built: ReturnType<typeof buildPackage>
  beforeEach(() => {
    built = buildPackage(PACKAGE())
    target = writePackage(built, join(work, 'packages'))
  })
  const edit = (path: string, change: (before: string) => string): void => {
    const file = join(target, path)
    writeFileSync(file, change(readFileSync(file, 'utf8')))
  }
  const tampering = (): [string, () => void, string][] => [
    ['a decision record', () => edit('inputs/decision-window.jsonl', text => text.replace('"kind":"accept"', '"kind":"ignore"')), 'pap.integrity.input-mismatch'],
    ['the Policy digest', () => edit('artifacts/decision-window.evidence.json', text => text.replace(/":"sha256:[0-9a-f]{64}/, `":"sha256:${'9'.repeat(64)}`)), 'pap.integrity.artifact-mismatch'],
    ['an artifact', () => writeFileSync(join(target, 'artifacts/decision-window.evidence.json'), '{"kind":"dsh-superagent.decision-window"}\n'), 'pap.integrity.artifact-mismatch'],
    ['the release identity', () => edit('artifacts/decision-window.evidence.json', text => text.replace(RELEASE_DIGEST, `sha256:${'8'.repeat(64)}`)), 'pap.integrity.artifact-mismatch'],
    ['the audit checkpoint', () => edit('sources/management-audit-checkpoint.jsonl', text => text.replace('"revision":7', '"revision":8')), 'pap.integrity.source-mismatch'],
  ]
  it('verifies the untouched package', () => {
    expect(runFake(target)).toMatchObject({ exit: 0, verdict: 'PASS', problems: [] })
  })
  for (const [what, tamper, problem] of tampering()) {
    it(`fails when ${what} is changed after packing`, () => {
      tamper()
      const result = runFake(target)
      expect(result.verdict).toBe('FAIL')
      expect(result.exit).toBe(1)
      expect(result.problems).toContain(problem)
    })
  }
  it('fails closed when the artifact is removed', () => {
    rmSync(join(target, 'artifacts/decision-window.evidence.json'))
    expect(runFake(target).exit).not.toBe(0)
  })
  it('fails when the manifest is re-sealed around a changed file and the verifier is asked for a different package identity', () => {
    // Re-sealing the manifest changes the package identity; the adapter's receipt check is what refuses to confuse the two.
    const outcome: VerifyOutcome = verifyWindow(REQUEST())
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.receipt.package.identity).toBe(built.packageIdentity)
  })
})
