import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HarnessError, evaluateExpression, evaluatePredicates, makeEvidenceReadOnly, parseArgs, predicateExpression,
  tokenizeExpression, validateRunId, type PredicateResult,
} from '../scripts/acceptance/run-c2.mjs'
import { isDigestPinnedImage } from '../scripts/acceptance/image-pin.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const RUNNER = join(ROOT, 'scripts', 'acceptance', 'run-c2.mjs')
const MANIFEST = join(ROOT, 'docs', 'acceptance', 'c2-acceptance.manifest.json')
const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    // Evidence may be read-only; make it writable again before removing.
    makeWritable(dir)
    rmSync(dir, { recursive: true, force: true })
  }
})
function makeWritable(path: string): void {
  try {
    if (!existsSync(path)) return
    const stats = statSync(path)
    if (!stats.isDirectory()) {
      chmodSync(path, 0o600)
      return
    }
    chmodSync(path, 0o700)
    for (const entry of readdirSync(path)) makeWritable(join(path, entry))
  } catch {
    /* best effort cleanup */
  }
}
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('C-2 acceptance predicate language', () => {
  const observed = {
    outcome: 'ok', count: 3, limit: 338, ratio: 0.5, flag: true, disabled: false, nothing: null,
    text: 'a "quoted" value', nested: { items: [{ code: 'first', bytes: 10 }, { code: 'second', bytes: 20 }] },
  }

  it('evaluates comparisons, paths, indexes, literals and boolean operators', () => {
    expect(evaluateExpression('.outcome == "ok"', observed)).toBe(true)
    expect(evaluateExpression('.outcome != "ok"', observed)).toBe(false)
    expect(evaluateExpression('.count == 3', observed)).toBe(true)
    expect(evaluateExpression('.ratio < 1', observed)).toBe(true)
    expect(evaluateExpression('.limit <= 338', observed)).toBe(true)
    expect(evaluateExpression('.limit > 338', observed)).toBe(false)
    expect(evaluateExpression('.limit >= 338', observed)).toBe(true)
    expect(evaluateExpression('.nested.items[1].code == "second"', observed)).toBe(true)
    expect(evaluateExpression('.nested.items[0].bytes == 10', observed)).toBe(true)
    expect(evaluateExpression('.flag == true', observed)).toBe(true)
    expect(evaluateExpression('.disabled == false', observed)).toBe(true)
    expect(evaluateExpression('.nothing == null', observed)).toBe(true)
    expect(evaluateExpression('count == 3', observed)).toBe(true)
    expect(evaluateExpression('.text == "a \\"quoted\\" value"', observed)).toBe(true)
    expect(evaluateExpression('.missing == null', observed)).toBe(true)
    expect(evaluateExpression('.missing == "x"', observed)).toBe(false)
  })

  it('applies ! before comparison and && before ||', () => {
    expect(evaluateExpression('!(.count == 3) || .limit == 338', observed)).toBe(true)
    expect(evaluateExpression('!(.count == 4) && .flag == true', observed)).toBe(true)
    expect(evaluateExpression('.flag == false || .count == 3 && .limit == 338', observed)).toBe(true)
    expect(evaluateExpression('(.flag == false || .count == 3) && .disabled == true', observed)).toBe(false)
  })

  it('does not compare different types with ordering operators', () => {
    expect(evaluateExpression('.count < "4"', observed)).toBe(false)
    expect(evaluateExpression('.missing < 4', observed)).toBe(false)
  })

  it('rejects malformed expressions instead of guessing', () => {
    expect(() => tokenizeExpression('.outcome === "ok"')).toThrow(HarnessError)
    expect(() => evaluateExpression('.outcome ==', observed)).toThrow(HarnessError)
    expect(() => evaluateExpression('(.outcome == "ok"', observed)).toThrow(HarnessError)
    expect(() => evaluateExpression('.nested.items[x] == 1', observed)).toThrow(HarnessError)
    expect(() => evaluateExpression('"unterminated', observed)).toThrow(HarnessError)
    expect(() => predicateExpression(42 as never)).toThrow(HarnessError)
  })

  it('records per-predicate expected/actual values and errors', () => {
    const results = evaluatePredicates([
      '.outcome == "ok"',
      { expr: '.count >= 4' },
      '.broken ==',
    ], observed)
    expect(results).toHaveLength(3)
    const [ok, failed, broken] = results as [PredicateResult, PredicateResult, PredicateResult]
    expect(ok).toMatchObject({ expected: true, actual: true, ok: true })
    expect(failed).toMatchObject({ expected: true, actual: false, ok: false })
    expect(failed.expr).toBe('.count >= 4')
    expect(broken.ok).toBe(false)
    expect(broken.error).toMatch(/Unexpected end/)
  })
})

describe('C-2 acceptance runner arguments', () => {
  it('parses the documented options', () => {
    expect(parseArgs([])).toEqual({ manifest: null, only: null, runId: null, evidenceDir: null, keepGoing: false, help: false, mutableEvidence: false })
    expect(parseArgs(['--manifest', 'm.json', '--only', 'AC-46,AC-51', '--run-id', 'r1', '--evidence-dir', 'ev', '--keep-going']))
      .toEqual({ manifest: 'm.json', only: ['AC-46', 'AC-51'], runId: 'r1', evidenceDir: 'ev', keepGoing: true, help: false, mutableEvidence: false })
    expect(parseArgs(['--help']).help).toBe(true)
  })

  it('rejects unknown options and missing values', () => {
    expect(() => parseArgs(['--nope'])).toThrow(HarnessError)
    expect(() => parseArgs(['--only'])).toThrow(HarnessError)
    expect(() => parseArgs(['--manifest', '--only', 'AC-46'])).toThrow(HarnessError)
  })
  it('accepts only a single safe path component as the run id', () => {
    for (const valid of ['run-1', 'c2-2026-12-22-1', 'a.b_c', 'A1']) expect(validateRunId(valid)).toBe(valid)
    for (const invalid of ['', '.', '..', '../escape', 'a/b', 'a\\b', '-lead', '.hidden', 'x'.repeat(129), 'with space'])
      expect(() => validateRunId(invalid), JSON.stringify(invalid)).toThrow(HarnessError)
  })
})

describe('C-2 acceptance image pin validation', () => {
  it('accepts only an immutable sha256 digest reference', () => {
    expect(isDigestPinnedImage(`dsh-superagent-worker@sha256:${'a'.repeat(64)}`)).toBe(true)
    expect(isDigestPinnedImage(`registry.example:5000/ns/worker@sha256:${'0'.repeat(64)}`)).toBe(true)
    for (const bad of ['dsh-superagent-worker:latest', 'dsh-superagent-worker', '',
      `worker@sha512:${'a'.repeat(64)}`, `worker@sha256:${'a'.repeat(63)}`, `worker@sha256:${'A'.repeat(64)}`,
      `one@two@sha256:${'a'.repeat(64)}`]) expect(isDigestPinnedImage(bad), bad).toBe(false)
  })
})

describe('C-2 acceptance manifest', () => {
  interface ManifestRow { id: string; command: string | null; cleanup: string | null; predicates: { expr: string }[]; negativeControls: string[] }
  interface Manifest { rows: ManifestRow[] }
  const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8')) as Manifest

  it('keeps all thirteen C-2 rows and the canonical negative controls', () => {
    expect(manifest.rows.map(row => row.id)).toEqual([
      'AC-36', 'AC-43', 'AC-44', 'AC-45', 'AC-46', 'AC-47', 'AC-48', 'AC-49', 'AC-50', 'AC-51', 'AC-52', 'AC-53', 'AC-54',
    ])
    for (const row of manifest.rows) expect(row.negativeControls.length).toBeGreaterThan(0)
    const ac46 = manifest.rows.find(row => row.id === 'AC-46')!
    expect(ac46.negativeControls).toEqual([
      'over-limit pack refused with EFBIG',
      'leader-exits-child-alive keeps reservations',
      'restart while child alive does not delete or unblock',
    ])
  })

  it('fills commands and predicates for AC-46 and AC-48..AC-52 and leaves unimplemented rows explicitly null', () => {
    for (const id of ['AC-46', 'AC-48', 'AC-49', 'AC-50', 'AC-51', 'AC-52']) {
      const row = manifest.rows.find(candidate => candidate.id === id)!
      expect(row.command, id).toContain('DSH_ACCEPTANCE_CLI')
      expect(row.command, id).toContain(id)
      expect(row.predicates.length, id).toBeGreaterThan(0)
    }
    for (const id of ['AC-36', 'AC-43', 'AC-44', 'AC-45', 'AC-47', 'AC-53', 'AC-54']) {
      const row = manifest.rows.find(candidate => candidate.id === id)!
      expect(row.command, id).toBeNull()
      expect(row.predicates, id).toEqual([])
    }
  })

  it('every manifest predicate parses', () => {
    for (const row of manifest.rows) {
      for (const predicate of row.predicates) expect(() => tokenizeExpression(predicate.expr), `${row.id}: ${predicate.expr}`).not.toThrow()
    }
  })
})

describe('C-2 acceptance runner execution', () => {
  function manifest(rows: Record<string, unknown>[]): string {
    const directory = temp('c2-runner-manifest-')
    const path = join(directory, 'manifest.json')
    writeFileSync(path, JSON.stringify({ manifestVersion: 'c2-ac/1', specification: 'test', rows }))
    return path
  }
  function run(manifestPath: string, evidenceRoot: string, extra: string[] = []) {
    return spawnSync(process.execPath, [RUNNER, '--manifest', manifestPath, '--run-id', 'run-1', '--evidence-dir', evidenceRoot, '--mutable-evidence', ...extra], {
      cwd: ROOT, encoding: 'utf8', timeout: 60_000,
    })
  }
  const row = (over: Record<string, unknown>) => ({ id: 'AC-99', timeoutSeconds: 10, cleanup: null, predicates: [], negativeControls: ['x'], ...over })

  it('returns 0 when every predicate holds and writes stdout, stderr, row JSON and summary', () => {
    const evidence = temp('c2-runner-evidence-')
    const path = manifest([row({ command: `printf '{"outcome":"ok","value":3}'`, predicates: [{ expr: '.outcome == "ok"' }, { expr: '.value == 3' }] })])
    const result = run(path, evidence)
    expect(result.status).toBe(0)
    const runDir = join(evidence, 'run-1')
    for (const file of ['AC-99.stdout.log', 'AC-99.stderr.log', 'AC-99.json', 'summary.json'])
      expect(existsSync(join(runDir, file)), file).toBe(true)
    const rowResult = JSON.parse(readFileSync(join(runDir, 'AC-99.json'), 'utf8')) as { status: string; exitCode: number; predicates: PredicateResult[] }
    expect(rowResult.status).toBe('PASS')
    expect(rowResult.exitCode).toBe(0)
    expect(rowResult.predicates.every(predicate => predicate.ok)).toBe(true)
    const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')) as { exitCode: number; rows: { ac: string; status: string }[]; manifestSha256: string }
    expect(summary.exitCode).toBe(0)
    expect(summary.rows).toEqual([{ ac: 'AC-99', status: 'PASS', reason: null }])
    expect(summary.manifestSha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('returns 1 for a false predicate and records expected/actual', () => {
    const evidence = temp('c2-runner-evidence-')
    const path = manifest([row({ command: `printf '{"outcome":"ok","value":2}'`, predicates: [{ expr: '.value == 3' }] })])
    const result = run(path, evidence)
    expect(result.status).toBe(1)
    const rowResult = JSON.parse(readFileSync(join(evidence, 'run-1', 'AC-99.json'), 'utf8')) as { status: string; reason: string; predicates: PredicateResult[] }
    expect(rowResult.status).toBe('FAIL')
    expect(rowResult.reason).toBe('predicate-failed')
    expect(rowResult.predicates[0]).toMatchObject({ expected: true, actual: false, ok: false })
  })

  it('returns 1 for a non-zero exit or non-JSON stdout', () => {
    const evidence = temp('c2-runner-evidence-')
    const exitPath = manifest([row({ command: `printf '{"outcome":"ok"}'; exit 7` })])
    const exitResult = run(exitPath, evidence)
    expect(exitResult.status).toBe(1)
    expect(JSON.parse(readFileSync(join(evidence, 'run-1', 'AC-99.json'), 'utf8'))).toMatchObject({ status: 'FAIL', reason: 'command-failed', exitCode: 7 })

    const badJson = manifest([row({ command: `printf 'not json'` })])
    const badResult = run(badJson, join(evidence, 'bad'))
    expect(badResult.status).toBe(1)
    expect(JSON.parse(readFileSync(join(evidence, 'bad', 'run-1', 'AC-99.json'), 'utf8'))).toMatchObject({ status: 'FAIL', reason: 'harness-error' })

    const empty = manifest([row({ command: 'true' })])
    const emptyResult = run(empty, join(evidence, 'empty'))
    expect(emptyResult.status).toBe(1)
    expect(JSON.parse(readFileSync(join(evidence, 'empty', 'run-1', 'AC-99.json'), 'utf8'))).toMatchObject({ status: 'FAIL', reason: 'harness-error' })
  })

  it('returns 2 and BLOCKED (not-implemented) for a null command, without evaluating predicates', () => {
    const evidence = temp('c2-runner-evidence-')
    const path = manifest([row({ command: null, predicates: [{ expr: '.outcome == "ok"' }] }), row({ id: 'AC-98', command: `printf '{"outcome":"ok"}'`, predicates: [{ expr: '.outcome == "ok"' }] })])
    const result = run(path, evidence)
    expect(result.status).toBe(2)
    const blocked = JSON.parse(readFileSync(join(evidence, 'run-1', 'AC-99.json'), 'utf8')) as { status: string; reason: string; predicates: unknown[] }
    expect(blocked).toMatchObject({ status: 'BLOCKED', reason: 'not-implemented', predicates: [] })
    expect(JSON.parse(readFileSync(join(evidence, 'run-1', 'AC-98.json'), 'utf8'))).toMatchObject({ status: 'PASS' })
  })

  it('returns 2 and BLOCKED (prerequisite-missing) when the command reports missing prerequisites', () => {
    const evidence = temp('c2-runner-evidence-')
    const path = manifest([row({ command: `printf '{"outcome":"prerequisite-missing","missing":"rootless Docker"}'`, predicates: [{ expr: '.outcome == "ok"' }] })])
    const result = run(path, evidence)
    expect(result.status).toBe(2)
    const rowResult = JSON.parse(readFileSync(join(evidence, 'run-1', 'AC-99.json'), 'utf8')) as { status: string; reason: string; predicates: unknown[]; observed: { missing: string } }
    expect(rowResult).toMatchObject({ status: 'BLOCKED', reason: 'prerequisite-missing', predicates: [] })
    expect(rowResult.observed.missing).toBe('rootless Docker')
  })

  it('returns 1 on a timeout and runs cleanup after a failure', () => {
    const evidence = temp('c2-runner-evidence-')
    const marker = join(temp('c2-runner-marker-'), 'cleanup-ran')
    const path = manifest([row({ timeoutSeconds: 1, command: 'sleep 5', predicates: [{ expr: '.outcome == "ok"' }], cleanup: `touch ${JSON.stringify(marker)}` })])
    const result = run(path, evidence)
    expect(result.status).toBe(1)
    expect(existsSync(marker)).toBe(true)
    expect(JSON.parse(readFileSync(join(evidence, 'run-1', 'AC-99.json'), 'utf8'))).toMatchObject({ status: 'FAIL', reason: 'timeout', timedOut: true })
  })

  it('stops after the first FAIL unless --keep-going is set', () => {
    const evidence = temp('c2-runner-evidence-')
    const path = manifest([
      row({ command: `printf '{"outcome":"ok","value":1}'`, predicates: [{ expr: '.value == 2' }] }),
      row({ id: 'AC-98', command: `printf '{"outcome":"ok"}'`, predicates: [{ expr: '.outcome == "ok"' }] }),
    ])
    expect(run(path, evidence).status).toBe(1)
    expect(existsSync(join(evidence, 'run-1', 'AC-98.json'))).toBe(false)
    const keep = run(path, join(evidence, 'keep'), ['--keep-going'])
    expect(keep.status).toBe(1)
    expect(existsSync(join(evidence, 'keep', 'run-1', 'AC-98.json'))).toBe(true)
  })

  it('returns 3 for a run id that would escape the evidence root, and creates nothing outside it', () => {
    const parent = temp('c2-runner-parent-')
    const evidence = join(parent, 'evidence')
    const path = manifest([row({ command: `printf '{"outcome":"ok"}'`, predicates: [{ expr: '.outcome == "ok"' }] })])
    for (const runId of ['../escape', '..', '.', 'a/b']) {
      const result = spawnSync(process.execPath, [RUNNER, '--manifest', path, '--run-id', runId, '--evidence-dir', evidence], { cwd: ROOT, encoding: 'utf8' })
      expect(result.status, runId).toBe(3)
    }
    expect(existsSync(join(parent, 'escape'))).toBe(false)
    expect(existsSync(evidence)).toBe(false)
  })

  it('returns 3 for an unknown AC id, a missing manifest or an existing run directory', () => {
    const evidence = temp('c2-runner-evidence-')
    const path = manifest([row({ command: `printf '{"outcome":"ok"}'` })])
    expect(run(path, evidence, ['--only', 'AC-999']).status).toBe(3)
    const missing = spawnSync(process.execPath, [RUNNER, '--manifest', join(evidence, 'absent.json')], { encoding: 'utf8' })
    expect(missing.status).toBe(3)
    mkdirSync(join(evidence, 'run-1'))
    const existing = run(path, evidence)
    expect(existing.status).toBe(3)
    expect(existing.stderr).toMatch(/already exists/)
  })

  it('marks completed evidence read-only by default', () => {
    const evidence = temp('c2-runner-evidence-')
    const path = manifest([row({ command: `printf '{"outcome":"ok"}'`, predicates: [{ expr: '.outcome == "ok"' }] })])
    const result = spawnSync(process.execPath, [RUNNER, '--manifest', path, '--run-id', 'run-1', '--evidence-dir', evidence], { cwd: ROOT, encoding: 'utf8' })
    expect(result.status).toBe(0)
    const runDir = join(evidence, 'run-1')
    expect(statSync(runDir).mode & 0o777).toBe(0o500)
    expect(statSync(join(runDir, 'summary.json')).mode & 0o777).toBe(0o400)
    expect(statSync(join(runDir, 'AC-99.stdout.log')).mode & 0o777).toBe(0o400)
    // makeEvidenceReadOnly is idempotent on an already read-only directory.
    expect(() => makeEvidenceReadOnly(runDir)).not.toThrow()
  })
})
