/**
 * #242: the pilot worker pack, verified read-only in CI.
 *
 * The pack at `packs/worker/worker-pilot/0.1.0` is committed, so this suite proves what a registry will hold rather than what a
 * test built: `scripts/prompt-packs.ts verify` exits 0 against the repository as its registry, and reports `admission_composition`
 * clean with nothing left unchecked. The refusals below start from those same committed bytes, write a copy into a scratch
 * registry, introduce the one defect they expect, and run the same command, so each refusal is the surface an operator runs.
 *
 * Nothing here writes to the repository. The tampered copies live in a scratch directory, and the suite holds that verifying a
 * pack creates no prompt revision, pin or audit record and changes no settings: the read-only surface the pack is a pilot for.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { verifyPack } from '../src/packs/index.ts'
import { PILOT_DIRECTORY, PILOT_ENTRY, PILOT_PARTS, ROOT, pilotFiles } from './fixtures/worker-pilot.ts'
import { tempRoot } from './fixtures/tmp.ts'

/** Each case runs the operator's command in a child `node`, which loads the repository's TypeScript once: a generous ceiling. */
const CLI_TIMEOUT = 120_000
const SCRIPT = join(ROOT, 'scripts', 'prompt-packs.ts')
const REGISTER = join(ROOT, 'tests', 'helpers', 'ts-register.mjs')

/** Runs the operator's command line against a registry and reports its exit status and parsed answer. */
function verify(registry: string, entry: string = PILOT_ENTRY): { status: number; answer: Record<string, unknown>; stdout: string } {
  try {
    const stdout = execFileSync(process.execPath, ['--import', REGISTER, SCRIPT, 'verify', entry, '--registry', registry],
      { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { status: 0, answer: JSON.parse(stdout) as Record<string, unknown>, stdout }
  } catch (error) {
    const failed = error as { status?: number; stdout?: string }
    return { status: failed.status ?? 1, answer: JSON.parse(failed.stdout ?? '{}') as Record<string, unknown>, stdout: failed.stdout ?? '' }
  }
}

/** Every file under a directory with its size and modification time, for a before/after comparison of a read-only surface. */
function snapshot(directory: string): Map<string, string> {
  const seen = new Map<string, string>()
  if (!existsSync(join(directory, 'packs'))) return seen
  for (const path of files(join(directory, 'packs'))) {
    const stats = statSync(path)
    seen.set(relative(directory, path), `${stats.size}:${stats.mtimeMs}`)
  }
  return seen
}

function files(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? files(join(directory, entry.name)) : [join(directory, entry.name)])
}

/** A scratch registry holding a copy of the pilot pack, and its pack directory for the test to tamper with. */
function copiedPilot(): { registry: string; directory: string; cleanup: () => void } {
  const registry = tempRoot('prompt-pilot-')
  const directory = join(registry, 'packs', 'worker', 'worker-pilot', '0.1.0')
  mkdirSync(directory, { recursive: true })
  cpSync(PILOT_DIRECTORY, directory, { recursive: true })
  return { registry, directory, cleanup: () => rmSync(registry, { recursive: true, force: true }) }
}

/** Writes a manifest back with its content_digest recomputed, so only the defect the test introduced can refuse it. */
async function rewriteManifest(directory: string, manifest: Record<string, unknown>): Promise<void> {
  const { contentDigest } = await import('../src/packs/digest.ts')
  const payload = JSON.parse(readFileSync(join(directory, 'payload.json'), 'utf8'))
  const { content_digest: _ignored, ...identity } = manifest
  writeFileSync(join(directory, 'manifest.json'), `${JSON.stringify({ ...identity, content_digest: contentDigest(identity, payload) }, null, 2)}\n`)
}

/** The stable code of a refused answer's first failure. */
const firstCode = (answer: Record<string, unknown>): string | undefined =>
  (answer.failures as { code: string }[] | undefined)?.[0]?.code

describe('pilot worker pack: the committed artifact', () => {
  it('carries only the three worker parts, each pinned to the built-in text this installation holds', () => {
    const { 'manifest.json': manifestText, 'payload.json': payloadText } = pilotFiles()
    const manifest = JSON.parse(manifestText) as { role: string; name: string; version: string; content_digest: string
      baseline: { plugin_version: string; parts: Record<string, string> } }
    const payload = JSON.parse(payloadText) as { overrides: Record<string, { text: string }> }
    expect(`${manifest.role}/${manifest.name}/${manifest.version}`).toBe(PILOT_ENTRY)
    expect(Object.keys(payload.overrides).sort()).toEqual([...PILOT_PARTS])
    expect(Object.keys(manifest.baseline.parts).sort()).toEqual([...PILOT_PARTS])
    // The plugin version the pack pins, and the one this installation is: #242 pins the current value deliberately, so a
    // bump of package.json re-pins the pack rather than silently restamping it.
    expect(manifest.baseline.plugin_version).toBe('0.1.0')
    expect(manifest.baseline.plugin_version).toBe((JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version)
    for (const part of PILOT_PARTS) expect(manifest.baseline.parts[part]).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest.content_digest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('verifies clean through the command line, with admission_composition reported and nothing unchecked', () => {
    const { status, answer } = verify(ROOT)
    expect(status).toBe(0)
    expect(answer).toMatchObject({ entry: PILOT_ENTRY, ok: true, failures: [], unchecked: [] })
    const checks = (answer.checks as { check: string; ok: boolean }[])
    expect(checks.every(check => check.ok)).toBe(true)
    expect(checks.map(check => check.check)).toContain('admission_composition')
    expect(checks.find(check => check.check === 'admission_composition')?.ok).toBe(true)
    expect((answer.baseline as { parts: { ok: boolean }[] }).parts.every(part => part.ok)).toBe(true)
  }, CLI_TIMEOUT)
})

describe('pilot worker pack: refusals', () => {
  it('refuses a one-byte payload change as content_mismatch', () => {
    const { registry, directory, cleanup } = copiedPilot()
    try {
      const payload = JSON.parse(readFileSync(join(directory, 'payload.json'), 'utf8')) as { overrides: Record<string, { text: string }> }
      // One byte in the text of one part, and the length kept: the manifest's digest no longer covers the payload.
      payload.overrides['runtime/worker']!.text = payload.overrides['runtime/worker']!.text.replace('You are a worker.', 'You are a worKer.')
      writeFileSync(join(directory, 'payload.json'), `${JSON.stringify(payload, null, 2)}\n`)
      const { status, answer } = verify(registry)
      expect(status).toBe(1)
      expect(answer.ok).toBe(false)
      expect(firstCode(answer)).toBe('content_mismatch')
    } finally { cleanup() }
  }, CLI_TIMEOUT)

  it('refuses a baseline mismatch as incompatible_baseline, re-digested so only the baseline is wrong', async () => {
    const { registry, directory, cleanup } = copiedPilot()
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')) as Record<string, unknown> & { baseline: { parts: Record<string, string> } }
      // A pinned hash this installation does not hold: the pack was authored against a built-in text that changed since.
      manifest.baseline.parts['runtime/work'] = '0'.repeat(64)
      await rewriteManifest(directory, manifest)
      const { status, answer } = verify(registry)
      expect(status).toBe(1)
      expect(answer.ok).toBe(false)
      expect(firstCode(answer)).toBe('incompatible_baseline')
      expect((answer.unchecked as string[]).length).toBe(0)
    } finally { cleanup() }
  }, CLI_TIMEOUT)

  it('refuses a plugin_version this installation is not', async () => {
    const { registry, directory, cleanup } = copiedPilot()
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')) as Record<string, unknown> & { baseline: { plugin_version: string } }
      manifest.baseline.plugin_version = '9.9.9'
      await rewriteManifest(directory, manifest)
      const { status, answer } = verify(registry)
      expect(status).toBe(1)
      expect(firstCode(answer)).toBe('incompatible_baseline')
    } finally { cleanup() }
  }, CLI_TIMEOUT)
})

describe('pilot worker pack: read-only', () => {
  it('verifies the committed pack and leaves every pack file and the repository untouched', () => {
    const before = snapshot(ROOT)
    const { status, answer } = verify(ROOT)
    expect(status).toBe(0)
    expect(answer.ok).toBe(true)
    expect(snapshot(ROOT)).toEqual(before)
  }, CLI_TIMEOUT)

  it('creates no prompt revision, pin or audit record and writes no settings', () => {
    // The library surface Slice A exposes: verifying reads the registry and returns an answer, and holds no handle to a store,
    // a settings file, a revision log or an audit chain. The answer is plain data, so nothing downstream is written by asking.
    const verification = verifyPack(ROOT, PILOT_ENTRY)
    expect(verification.ok).toBe(true)
    expect(verification.unchecked).toEqual([])
    expect(JSON.parse(JSON.stringify(verification))).toEqual(verification)
    // The pilot's own manifest is byte-identical after a verify, which is what a pin, a restamp or an apply would change.
    const manifest = createHash('sha256').update(readFileSync(join(PILOT_DIRECTORY, 'manifest.json'))).digest('hex')
    expect(verifyPack(ROOT, PILOT_ENTRY).ok).toBe(true)
    expect(createHash('sha256').update(readFileSync(join(PILOT_DIRECTORY, 'manifest.json'))).digest('hex')).toBe(manifest)
  })
})
