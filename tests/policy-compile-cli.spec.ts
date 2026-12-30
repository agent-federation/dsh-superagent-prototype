/**
 * The policy compiler's CLI (`#237`, docs/022): one Markdown file in, one proposal JSON file out, and nothing else — no network,
 * no settings read or write, no second write. A refusal exits non-zero and leaves the output path untouched.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { main, REFUSED, UsageError, USAGE, currentRules } from '../scripts/compile-policy.ts'
import { isPolicyProposal } from '../src/policy-compile.ts'
import { RuleSchema } from '../src/policy.ts'
import { tempRoot } from './fixtures/tmp.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SAMPLE = join(ROOT, 'tests/fixtures/policy/sample-policy.md')
const BROKEN = join(ROOT, 'tests/fixtures/policy/broken-policy.md')
const CLI = join(ROOT, 'scripts/compile-policy.ts')

let work: string = 'not started'
// Each test body calls start() first, so no test reads another's files (or an unset variable).
beforeEach(() => { work = tempRoot('policy-compile-') })
afterEach(() => { rmSync(work, { recursive: true, force: true }) })

/** The modules this run was started with, so a child process loads them exactly as this suite does. */
function nodeOptions(): string[] {
  const options: string[] = []
  const imports = process.env.NODE_LOADERS ?? ''
  if (imports !== '') options.push('--import', imports)
  return options
}

/** Start a test with its own empty directory, and name it `work`. */
function start(): void { work = tempRoot('policy-compile-') }

/** Run `main` with the output captured rather than printed. */
function run(argv: string[]): { status: number; stdout: string; stderr: string } {
  let stdout = '', stderr = ''
  const status = main(argv, { stdout: text => { stdout += text }, stderr: text => { stderr += text } })
  return { status, stdout, stderr }
}

describe('compiling to a proposal file', () => {
  it('writes one canonical proposal, exits 0 and says what it wrote', () => {
    start()
    const output = join(work, 'policy.proposal.json')
    const result = run(['--input', SAMPLE, '--output', output])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`${SAMPLE} -> ${output}: 3 rules, 5 clauses, 3 changes`)
    const written = JSON.parse(readFileSync(output, 'utf8')) as unknown
    expect(isPolicyProposal(written)).toBe(true)
    expect((written as { rules: unknown[] }).rules.every(rule => RuleSchema.safeParse(rule).success)).toBe(true)
  })

  it('writes the same bytes for the same inputs, and the source path it was given', () => {
    start()
    const first = join(work, 'first.json'), second = join(work, 'second.json')
    expect(run(['--input', SAMPLE, '--output', first]).status).toBe(0)
    expect(run(['--input', SAMPLE, '--output', second]).status).toBe(0)
    expect(readFileSync(first, 'utf8')).toBe(readFileSync(second, 'utf8'))
    expect(JSON.parse(readFileSync(first, 'utf8')).source.path).toBe(SAMPLE)
  })

  it('diffs against --current rules, which it accepts as a rules list or as a whole settings file', () => {
    start()
    const rules = join(work, 'rules.json')
    writeFileSync(rules, JSON.stringify({ rules: [{ id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Explicit requests to correct a typo, wording, punctuation or existing translation. Preserve product promises and business meaning.' }] }))
    const fromRules = join(work, 'from-rules.json')
    expect(run(['--input', SAMPLE, '--output', fromRules, '--current', rules]).status).toBe(0)
    const settings = join(work, 'settings.json')
    writeFileSync(settings, JSON.stringify({ paused: false, policy: { rules: [{ id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Explicit requests to correct a typo, wording, punctuation or existing translation. Preserve product promises and business meaning.' }], sources: {} }, eval: { mode: 'observe' } }))
    const fromSettings = join(work, 'from-settings.json')
    expect(run(['--input', SAMPLE, '--output', fromSettings, '--current', settings]).status).toBe(0)
    expect(readFileSync(fromSettings, 'utf8')).toBe(readFileSync(fromRules, 'utf8'))
    const changes = (JSON.parse(readFileSync(fromRules, 'utf8')) as { diff: { changes: { id: string; change: string }[] } }).diff.changes
    expect(changes.find(change => change.id === 'copy')?.change).toBe('unchanged')
  })

  it('proposes every rule disabled with --disable', () => {
    start()
    const output = join(work, 'disabled.json')
    expect(run(['--input', SAMPLE, '--output', output, '--disable']).status).toBe(0)
    expect((JSON.parse(readFileSync(output, 'utf8')) as { rules: { enabled: boolean }[] }).rules.every(rule => !rule.enabled)).toBe(true)
  })
})

describe('refusals', () => {
  it('exits 1, writes no output, and prints every diagnostic with its line and code', () => {
    start()
    const output = join(work, 'never.json')
    const result = run(['--input', BROKEN, '--output', output])
    expect(result.status).toBe(REFUSED)
    expect(existsSync(output)).toBe(false)
    expect(result.stderr.split('\n')[0]).toBe(`${BROKEN}:11: duplicate-rule-id: Rule id "copy" is defined again; it was first defined on line 5.`)
    expect(result.stderr).toContain('refused, 7 diagnostics; no proposal was written')
  })

  it('leaves an existing output file untouched when it refuses', () => {
    start()
    const output = join(work, 'existing.json')
    writeFileSync(output, '{"kept":true}\n')
    const before = statSync(output).mtimeMs
    expect(run(['--input', BROKEN, '--output', output]).status).toBe(REFUSED)
    expect(readFileSync(output, 'utf8')).toBe('{"kept":true}\n')
    expect(statSync(output).mtimeMs).toBe(before)
  })

  it('exits 2 for a bad invocation or an unreadable input', () => {
    start()
    expect(run([]).status).toBe(USAGE)
    expect(run(['--input', SAMPLE]).status).toBe(USAGE)
    expect(run(['--input', SAMPLE, '--output', join(work, 'x.json'), '--bogus']).status).toBe(USAGE)
    expect(run(['--input', SAMPLE, '--output', join(work, 'missing-dir', 'x.json')]).status).toBe(USAGE)
    expect(run(['--input', join(work, 'missing.md'), '--output', join(work, 'x.json')]).status).toBe(USAGE)
    expect(existsSync(join(work, 'x.json'))).toBe(false)
  })

  it('exits 2 when --current is not a rules list', () => {
    start()
    const bad = join(work, 'bad.json')
    writeFileSync(bad, JSON.stringify({ rules: [{ id: 'copy' }] }))
    const output = join(work, 'x.json')
    expect(run(['--input', SAMPLE, '--output', output, '--current', bad]).status).toBe(USAGE)
    writeFileSync(bad, 'not json')
    expect(run(['--input', SAMPLE, '--output', output, '--current', bad]).status).toBe(USAGE)
    expect(existsSync(output)).toBe(false)
  })

  it('names the shapes --current accepts', () => {
    expect(currentRules({ rules: [] })).toEqual([])
    expect(currentRules({ policy: { rules: [] } })).toEqual([])
    expect(() => currentRules({ rules: 'x' })).toThrow(UsageError)
  })
})

describe('no network, no settings write', () => {
  it('does not import any HTTP client or settings module', () => {
    const source = readFileSync(CLI, 'utf8') + readFileSync(join(ROOT, 'src/policy-compile.ts'), 'utf8')
    for (const forbidden of ['node:http', 'node:https', 'node:net', 'node:tls', 'fetch(', 'settings.ts', 'app/api', 'app/http', 'SettingsSchema'])
      expect(source.includes(forbidden)).toBe(false)
  })

  it('makes no network call when run as a process, and refuses a refusal with a non-zero exit', () => {
    // A copy of the fixtures in a fresh directory, so every file a run creates would be visible here.
    start()
    copyFileSync(SAMPLE, join(work, 'policy.md'))
    copyFileSync(BROKEN, join(work, 'broken.md'))
    const report = join(work, 'network.log')
    const output = join(work, 'policy.proposal.json')
    const preload = join(ROOT, 'tests/fixtures/no-network.mjs')
    const env = { ...process.env, NO_NETWORK_REPORT: report }
    // A child with the same loaders as this run sees the project the way this suite does.
    const loader = nodeOptions()
    const stdout = execFileSync(process.execPath, [...loader, '--import', preload, CLI, '--input', join(work, 'policy.md'), '--output', output],
      { cwd: ROOT, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
    expect(stdout).toContain('3 rules, 5 clauses, 3 changes')
    expect(existsSync(output)).toBe(true)
    expect(existsSync(report)).toBe(false)
    let refusal: { status: number | null, stderr: string } | undefined
    try {
      execFileSync(process.execPath, [...loader, '--import', preload, CLI, '--input', join(work, 'broken.md'), '--output', join(work, 'broken.json')],
        { cwd: ROOT, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      const failed = error as { status?: number | null, stderr?: string }
      refusal = { status: failed.status ?? null, stderr: failed.stderr ?? '' }
    }
    expect(refusal?.status).toBe(REFUSED)
    expect(refusal?.stderr).toContain('no proposal was written')
    expect(existsSync(join(work, 'broken.json'))).toBe(false)
    // Node runs the TypeScript directly from the project root, as docs/022 says to run it.
  })
})
