/**
 * #274, B1: the read-only scoped preview of a role prompt pack (the #147 Slice B contract §3).
 *
 * Every preview here starts from a pack Slice A validated and a full `PromptConfig`; the expected result and canonical
 * `result_digest` vectors are fixed values, not values read back from the code, so a change to the scoping or to the digest
 * construction fails here. The suite also holds the boundary the slice is authorized under: the preview writes nothing to a
 * registry or a config file, and the modules that compute it import no writer, store, route, tool or settings code.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { PromptConfig } from '../src/app/prompts.ts'
import { canonicalJson } from '../src/packs/jcs.ts'
import { previewPack } from '../src/packs/preview.ts'
import { RESULT_DOMAIN, resultDigest } from '../src/packs/result.ts'
import { inspectPack } from '../src/packs/index.ts'
import { validatePack } from '../src/packs/validate.ts'
import { WORKER_PARTS, manifestOf, packOf, REAL_FACTS, validOrchestratorPack, validWorkerPack, writeRegistry, type PackFixture } from './fixtures/prompt-packs.ts'
import { tempRoot } from './fixtures/tmp.ts'

/** A valid worker pack that omits `runtime/handoff/worker`: an allowed part the preview must remove from the role-owned set. */
function workerPackWithoutHandoff(): PackFixture {
  const parts = WORKER_PARTS.filter(part => part !== 'runtime/handoff/worker')
  if (parts.length !== 2) throw new Error('the worker allow-list no longer holds three parts')
  const payload = { overrides: { 'runtime/worker': { text: 'Worker-pack worker text.  Spaces kept.' }, 'runtime/work': { text: 'Worker-pack work text.' } } }
  return packOf(manifestOf('worker', 'review-lens', '1.0.0', payload, parts), payload)
}

const ROOT = join(import.meta.dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'prompt-packs.ts')
const REGISTER = join(ROOT, 'tests', 'helpers', 'ts-register.mjs')

/** A validated pack from a fixture; a fixture that ever stops validating fails here rather than the preview case. */
function validated(pack: PackFixture) {
  const result = validatePack({ manifest: pack.files['manifest.json'], payload: pack.files['payload.json'] }, REAL_FACTS)
  if (!result.ok) throw new Error(`fixture pack is invalid: ${JSON.stringify(result.failures)}`)
  return result.pack
}

/** A full config, as a saved revision holds it: the team sections and skills always, and overrides when it has them. */
const configOf = (overrides?: PromptConfig['overrides']): PromptConfig => ({
  communication: 'Communication text.', scope: 'Scope text.', delivery: 'Delivery text.', skills: { 'release-notes': 'Skill text.' },
  ...overrides ? { overrides } : {},
})

/** The preview of a fixture pack, failing the case when it refused: every case below starts from a config it can preview. */
function preview(config: PromptConfig, baseRevision: number, pack = validated(validWorkerPack()), currentRevision = baseRevision) {
  const result = previewPack(pack, config, baseRevision, currentRevision)
  if (!result.ok) throw new Error(`expected a preview, got ${result.code}: ${result.detail}`)
  return result
}

/** The preimage of a `result_digest`, computed independently of `src/packs/result.ts`. */
const preimage = (result: unknown): string =>
  createHash('sha256').update(RESULT_DOMAIN, 'utf8').update(Buffer.from([0x00]))
    .update(Buffer.from(canonicalJson(result), 'utf8')).digest('hex')

/** The three worker parts the valid worker pack sets. */
const PACK_WORKER = { text: 'Worker-pack worker text.  Spaces kept.' }, PACK_WORK = { text: 'Worker-pack work text.' },
  PACK_HANDOFF = { text: 'Worker-pack handoff text.' }

describe('scoped preview: the worker pack into a team config', () => {
  it('sets the pack parts, removes an omitted allowed part and preserves everything else', () => {
    const config = configOf({
      'runtime/worker': { text: 'Team worker text.', base: 'prompt-built-in:abc' },
      'runtime/handoff/worker': { text: 'Team handoff text.' },
      'runtime/orchestrator': { text: 'Team orchestrator text.' },
      'skill/github': { text: 'Team GitHub skill text.' },
    })
    const result = preview(config, 41, validated(workerPackWithoutHandoff()))
    // runtime/work is set by the pack; runtime/handoff/worker is an allowed part the pack omits, so its override is removed.
    expect(result.changedParts).toEqual(['runtime/work', 'runtime/worker'])
    expect(result.removedParts).toEqual(['runtime/handoff/worker'])
    // runtime/work had no override to lose: only the worker text that already existed is a local edit the pack replaces.
    expect(result.overwrittenLocalEdits).toEqual(['runtime/worker'])
    expect(result.preservedParts).toEqual(['runtime/orchestrator', 'skill/github'])
    expect(result.result).toEqual(configOf({
      // The replaced override keeps the `base` its team edit recorded; the pack's text is what that edit becomes.
      'runtime/worker': { text: PACK_WORKER.text, base: 'prompt-built-in:abc' },
      'runtime/work': PACK_WORK,
      'runtime/orchestrator': { text: 'Team orchestrator text.' },
      'skill/github': { text: 'Team GitHub skill text.' },
    }))
    expect(result.baseRevision).toBe(41)
    expect(result.currentRevision).toBe(41)
    expect(result.expectedRevision).toBe(42)
    expect(result.role).toBe('worker')
    expect(result.pack).toEqual({
      role: 'worker', name: 'review-lens', version: '1.0.0', id: 'review-lens@1.0.0', plugin_version: '0.1.0',
      // The digest of the pack this case validates, which differs from the fixture vector: its payload omits the handoff part.
      content_digest: 'sha256:ce9dd7ef60cfe4536d5ae6d0879ea1ab6382de2654e60ee3e0d916d01cd56fec',
      config_digest: 'sha256:b8040677d2d6917b9f54212df24541c6447f7ec58a8390aee18720780dec9bbf',
    })
  })

  it('never touches the other role: an orchestrator override survives byte for byte', () => {
    const config = configOf({ 'runtime/admission': { text: 'Orchestrator-only text.', base: 'prompt-built-in:def' } })
    const result = preview(config, 7)
    expect(result.result.overrides?.['runtime/admission']).toEqual(config.overrides!['runtime/admission'])
    expect(result.result.overrides?.['runtime/admission']).toBe(config.overrides!['runtime/admission'])
    expect(result.preservedParts).toEqual(['runtime/admission'])
    // A pack that carried an orchestrator part by other means cannot put it into the worker's override set either.
    const smuggled = { ...validated(validWorkerPack()), parts: [...validated(validWorkerPack()).parts, { part: 'runtime/admission', text: 'Smuggled.' }] }
    const held = preview(config, 7, smuggled)
    expect(held.result.overrides?.['runtime/admission']).toEqual(config.overrides!['runtime/admission'])
    expect(held.changedParts).not.toContain('runtime/admission')
  })

  it('leaves a team edit outside the role, and the team sections, skills and field order untouched', () => {
    const config = configOf({ 'runtime/shared': { text: 'Team shared text.' }, 'runtime/policy': { text: 'Team policy {version} {mode} {rules}' } })
    const result = preview(config, 3)
    expect(result.preservedParts).toEqual(['runtime/policy', 'runtime/shared'])
    const { overrides: _ignored, ...rest } = result.result
    const { overrides: _original, ...original } = config
    expect(rest).toEqual(original)
    for (const key of ['communication', 'scope', 'delivery', 'skills'] as const) expect(result.result[key]).toBe(config[key])
    expect(Object.keys(result.result)).toEqual(Object.keys(config))
    expect(result.result.overrides?.['runtime/shared']).toBe(config.overrides!['runtime/shared'])
  })

  it('sets a part the config never held, and keeps the config\'s own override order', () => {
    const config = configOf({ 'runtime/worker': { text: 'Team worker text.' } })
    const result = preview(config, 0, validated(workerPackWithoutHandoff()))
    expect(result.changedParts).toEqual(['runtime/work', 'runtime/worker'])
    expect(result.removedParts).toEqual([])
    expect(result.overwrittenLocalEdits).toEqual(['runtime/worker'])
    expect(Object.keys(result.result.overrides ?? {})).toEqual(['runtime/worker', 'runtime/work'])
    expect(result.result.overrides).toEqual({ 'runtime/worker': { text: PACK_WORKER.text }, 'runtime/work': PACK_WORK })
  })

  it('reports an override already holding the pack text as neither changed nor overwritten', () => {
    const config = configOf({ 'runtime/work': { text: PACK_WORK.text } })
    const result = preview(config, 1)
    expect(result.changedParts).toEqual(['runtime/handoff/worker', 'runtime/worker'])
    expect(result.overwrittenLocalEdits).toEqual([])
    expect(result.result.overrides?.['runtime/work']).toEqual(PACK_WORK)
  })

  it('changes nothing when the config already holds the pack result', () => {
    const config = configOf({ 'runtime/worker': PACK_WORKER, 'runtime/work': PACK_WORK, 'runtime/handoff/worker': PACK_HANDOFF })
    const result = preview(config, 9)
    expect(result.changedParts).toEqual([])
    expect(result.removedParts).toEqual([])
    expect(result.overwrittenLocalEdits).toEqual([])
    expect(result.preservedParts).toEqual([])
    expect(result.result).toEqual(config)
    expect(result.expectedRevision).toBe(10)
  })

  it('sorts changed and removed parts by code unit order, whatever order the pack parts arrive in', () => {
    const pack = validated(workerPackWithoutHandoff())
    const config = configOf({ 'runtime/work': { text: 'a' }, 'runtime/worker': { text: 'c' }, 'runtime/handoff/worker': { text: 'b' },
      'runtime/admission': { text: 'd' } })
    // The pack parts arrive in the reverse of the allow-list order, and the result must not depend on that.
    const result = preview(config, 1, { ...pack, parts: [...pack.parts].reverse() })
    expect(result.changedParts).toEqual(['runtime/work', 'runtime/worker'])
    expect(result.removedParts).toEqual(['runtime/handoff/worker'])
    expect(result.preservedParts).toEqual(['runtime/admission'])
    expect([...result.changedParts]).toEqual([...result.changedParts].sort())
  })
})

describe('scoped preview: the orchestrator pack', () => {
  it('preserves every worker override, including the worker handoff, byte for byte', () => {
    const workerOverrides: NonNullable<PromptConfig['overrides']> = {
      'runtime/worker': { text: 'Team worker text.' }, 'runtime/work': { text: 'Team work text.' },
      'runtime/handoff/worker': { text: 'Team handoff text.' },
    }
    const config = configOf({ ...workerOverrides, 'runtime/dispatch': { text: 'Team dispatch text.' } })
    const result = preview(config, 12, validated(validOrchestratorPack()))
    expect(result.removedParts).toEqual([])
    expect(result.changedParts).toEqual(['runtime/admission', 'runtime/dispatch', 'runtime/handoff/orchestrator', 'runtime/orchestrator'])
    expect(result.overwrittenLocalEdits).toEqual(['runtime/dispatch'])
    expect(result.preservedParts).toEqual(['runtime/handoff/worker', 'runtime/work', 'runtime/worker'])
    for (const part of Object.keys(workerOverrides)) expect(result.result.overrides?.[part]).toBe(workerOverrides[part])
    expect(result.result.overrides?.['runtime/dispatch']).toEqual({ text: 'Orchestrator-pack dispatch text.' })
    expect(result.expectedRevision).toBe(13)
  })
})

describe('result_digest: fixed canonical vectors', () => {
  it('is SHA-256("dsh-prompt-result:v1" || 0x00 || JCS(result))', () => {
    expect(RESULT_DOMAIN).toBe('dsh-prompt-result:v1')
    for (const value of [configOf(), { a: 1, b: [true, null, 'x'] }, { '\u00e9': 'e', z: 0 }, {}]) expect(resultDigest(value)).toBe(preimage(value))
    // The tag separates the domain: a pack or a payload digest is not this digest, and `0x00` is a byte, not `\0` characters.
    expect(resultDigest({})).toMatch(/^[0-9a-f]{64}$/)
    expect(resultDigest({ a: 1 })).not.toBe(createHash('sha256').update(RESULT_DOMAIN).update(Buffer.from('\\0')).update(Buffer.from('{"a":1}')).digest('hex'))
  })

  it('hashes equal values equally whatever order their keys were written in', () => {
    expect(resultDigest({ b: 1, a: 2, overrides: { 'runtime/x': { text: 't', base: 'b' } } }))
      .toBe(resultDigest({ overrides: { 'runtime/x': { base: 'b', text: 't' } }, a: 2, b: 1 }))
  })

  it('gives this preview its fixed result and digest', () => {
    const config = configOf({
      'runtime/worker': { text: 'Team worker text.', base: 'prompt-built-in:abc' },
      'runtime/handoff/worker': { text: 'Team handoff text.' },
      'runtime/orchestrator': { text: 'Team orchestrator text.' },
    })
    const result = preview(config, 41)
    const expected = {
      communication: 'Communication text.', scope: 'Scope text.', delivery: 'Delivery text.', skills: { 'release-notes': 'Skill text.' },
      overrides: {
        'runtime/orchestrator': { text: 'Team orchestrator text.' },
        'runtime/worker': { text: PACK_WORKER.text, base: 'prompt-built-in:abc' },
        'runtime/work': PACK_WORK,
        'runtime/handoff/worker': PACK_HANDOFF,
      },
    }
    expect(result.result).toEqual(expected)
    expect(result.resultDigest).toBe(`sha256:${RESULT_DIGEST_VECTOR}`)
    expect(result.resultDigest).toBe(`sha256:${preimage(expected)}`)
  })

  it('is identical for two previews with unchanged inputs, and moves when the result moves', () => {
    const config = configOf({ 'runtime/worker': { text: 'Team worker text.' } })
    const first = preview(config, 5), second = preview(config, 5)
    expect(first.resultDigest).toBe(second.resultDigest)
    expect(preview({ ...config, scope: 'Another scope.' }, 5).resultDigest).not.toBe(first.resultDigest)
    // The revision is output, not result: the same config at another revision has the same result and the next number.
    const later = preview(config, 6)
    expect(later.resultDigest).toBe(first.resultDigest)
    expect(later.expectedRevision).toBe(7)
  })
})

/** The fixed `result_digest` of the fixture preview above: a change to the scoping or the canonical bytes changes it here. */
const RESULT_DIGEST_VECTOR = 'fd4dd3c516b9cf442d0b717b71240a2e4e20ee35d938c1c763385fc129a03121'

describe('scoped preview: refusals and no reservation', () => {
  it('refuses a baseRevision that is not the current revision, and names the current one', () => {
    const refused = previewPack(validated(validWorkerPack()), configOf(), 40, 41)
    expect(refused).toMatchObject({ ok: false, code: 'stale_base', currentRevision: 41 })
    expect(refused).not.toHaveProperty('result')
    expect(refused).not.toHaveProperty('resultDigest')
  })

  it('refuses a revision that is not a revision number', () => {
    const pack = validated(validWorkerPack())
    for (const given of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(previewPack(pack, configOf(), given)).toMatchObject({ ok: false, code: 'stale_base' })
      expect(previewPack(pack, configOf(), 0, given)).toMatchObject({ ok: false, code: 'stale_base' })
    }
  })

  it('predicts the next revision without reserving it, and mutates neither its pack nor its config', () => {
    const pack = validated(validWorkerPack())
    const config = configOf({ 'runtime/worker': { text: 'Team worker text.' } })
    const copy = structuredClone(config), packCopy = structuredClone(pack)
    const first = preview(config, 41), second = preview(config, 41)
    expect(first.expectedRevision).toBe(42)
    expect(second.expectedRevision).toBe(42)
    expect(config).toEqual(copy)
    expect(pack).toEqual(packCopy)
  })
})

describe('read-only: the preview writes nothing and reaches no store', () => {
  /** Every file under a directory, with its bytes and size: a before/after comparison of files no preview may touch. */
  function snapshot(directory: string): Map<string, string> {
    const seen = new Map<string, string>()
    const walk = (current: string): void => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const path = join(current, entry.name)
        if (entry.isDirectory()) walk(path)
        else seen.set(relative(directory, path), `${statSync(path).size}:${createHash('sha256').update(readFileSync(path)).digest('hex')}`)
      }
    }
    walk(directory)
    return seen
  }

  it('previews a registry pack and the current config without changing either file', () => {
    const registry = writeRegistry([{ role: 'worker', name: 'review-lens', version: '1.0.0', pack: validWorkerPack() }])
    const scratch = tempRoot('prompt-preview-config-')
    const configPath = join(scratch, 'config.json')
    writeFileSync(configPath, `${JSON.stringify(configOf({ 'runtime/worker': { text: 'Team worker text.' } }), null, 2)}\n`)
    try {
      const before = snapshot(registry), configBefore = snapshot(scratch)
      const inspection = inspectPack(registry, 'worker/review-lens/1.0.0')
      if (!inspection.ok) throw new Error('fixture pack is invalid')
      const config = JSON.parse(readFileSync(configPath, 'utf8')) as PromptConfig
      const expected = previewPack(inspection, config, 41)
      expect(expected.ok).toBe(true)
      expect(snapshot(registry)).toEqual(before)
      expect(snapshot(scratch)).toEqual(configBefore)
    } finally {
      rmSync(registry, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('imports no writer, store, route, tool, settings or versions module, and calls no filesystem write', () => {
    const closed = ['store', 'settings', 'versions', 'kv', 'migration', 'api', 'http', 'audit', 'sessions', 'tools', 'policy', 'commands']
    for (const file of ['preview.ts', 'result.ts']) {
      const source = readFileSync(join(ROOT, 'src', 'packs', file), 'utf8')
      const imports = [...source.matchAll(/^import\s[^;]*?from\s+'([^']+)'/gm)].map(match => match[1]!)
      expect(imports.length).toBeGreaterThan(0)
      // The only app module a preview may name is `prompts.ts`, and only for its `PromptConfig` type: the import is `import type`.
      for (const specifier of imports) expect(closed.some(name => specifier.includes(name))).toBe(false)
      expect(/writeFileSync|appendFileSync|mkdirSync|rmSync|unlinkSync|renameSync|openSync/.test(source)).toBe(false)
      if (file === 'preview.ts') {
        expect(imports).toEqual(['../app/prompts.ts', './contract.ts', './contract.ts', './result.ts', './validate.ts'])
        expect(source).toMatch(/^import type \{ PromptConfig \} from '\.\.\/app\/prompts\.ts'$/m)
        expect(source).toMatch(/^import type \{ PackRole \} from '\.\/contract\.ts'$/m)
      }
    }
  })
})

describe('prompt-packs preview command line', () => {
  /** Runs the CLI and reports its exit status and stdout, as an operator's shell would see them. */
  const run = (args: string[]): { status: number; stdout: string } => {
    try {
      return { status: 0, stdout: execFileSync(process.execPath, ['--import', REGISTER, SCRIPT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
    } catch (error) {
      const failed = error as { status?: number; stdout?: string }
      return { status: failed.status ?? 1, stdout: failed.stdout ?? '' }
    }
  }
  /** A registry holding the fixture pack and a full current config, fresh for one case. */
  function scratch(): { registry: string; configPath: string; cleanup: () => void } {
    const registry = writeRegistry([{ role: 'worker', name: 'review-lens', version: '1.0.0', pack: validWorkerPack() }])
    const directory = tempRoot('prompt-preview-cli-')
    const configPath = join(directory, 'config.json')
    writeFileSync(configPath, `${JSON.stringify(configOf({ 'runtime/worker': { text: 'Team worker text.' },
      'runtime/orchestrator': { text: 'Team orchestrator text.' } }), null, 2)}\n`)
    return { registry, configPath, cleanup: () => { rmSync(registry, { recursive: true, force: true }); rmSync(directory, { recursive: true, force: true }) } }
  }

  it('prints the preview and writes no file', () => {
    const { registry, configPath, cleanup } = scratch()
    try {
      const before = JSON.stringify([...readdirSync(registry, { recursive: true })].sort()), configBefore = readFileSync(configPath, 'utf8')
      const answer = run(['preview', 'worker/review-lens/1.0.0', '--registry', registry, '--config', configPath, '--base-revision', '41'])
      expect(answer.status).toBe(0)
      const printed = JSON.parse(answer.stdout) as { ok: boolean; resultDigest: string }
      expect(printed).toMatchObject({ ok: true, role: 'worker', baseRevision: 41, currentRevision: 41, expectedRevision: 42,
        changedParts: ['runtime/handoff/worker', 'runtime/work', 'runtime/worker'], removedParts: [],
        overwrittenLocalEdits: ['runtime/worker'], preservedParts: ['runtime/orchestrator'] })
      expect(printed.resultDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
      expect(JSON.stringify([...readdirSync(registry, { recursive: true })].sort())).toBe(before)
      expect(readFileSync(configPath, 'utf8')).toBe(configBefore)
    } finally { cleanup() }
  }, 120_000)

  it('exits 1 for an invalid pack or config, and 2 for a wrong invocation', () => {
    const { registry, configPath, cleanup } = scratch()
    try {
      const base = ['worker/review-lens/1.0.0', '--registry', registry, '--config', configPath]
      expect(run(['preview', ...base]).status).toBe(2)
      // A revision that is not a number is an output an operator asked for, so it is refused with its reason, not as usage.
      expect(run(['preview', ...base, '--base-revision', 'x']).status).toBe(1)
      expect(run(['preview', 'worker/review-lens/1.0.0', '--registry', registry, '--config', join(configPath, 'missing.json'), '--base-revision', '1']).status).toBe(1)
      expect(run(['preview', 'worker/not-there/1.0.0', '--registry', registry, '--config', configPath, '--base-revision', '1']).status).toBe(1)
      // A config that is not a full `PromptConfig` is refused, not completed from defaults.
      writeFileSync(configPath, '{"communication":"x"}\n')
      expect(run(['preview', ...base, '--base-revision', '1']).status).toBe(1)
    } finally { cleanup() }
  }, 120_000)
})
