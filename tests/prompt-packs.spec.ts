/**
 * #148, the read-only prompt-pack validator: the #147 Slice A contract v2.2 test matrix, fixture by fixture.
 *
 * The canonicalization and identity vectors below are fixed expected values, not values read back from the code: a change to the
 * canonical bytes changes them and fails here. Every refusal case starts from a pack that passes clean and adds the one defect it
 * expects, so the code it asserts is the code that defect earns.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { inspectPack, listPacks, verifyPack } from '../src/packs/index.ts'
import { canonicalJson } from '../src/packs/jcs.ts'
import { configDigest, contentDigest } from '../src/packs/digest.ts'
import { validatePack, type PackSources } from '../src/packs/validate.ts'
import {
  ORCHESTRATOR_PARTS, PLUGIN_VERSION, REAL_FACTS, WORKER_PARTS, manifestOf, orchestratorPayload, packOf, payloadOf,
  validOrchestratorPack, validWorkerPack, workerPayload, writeRegistry, type PackFixture,
} from './fixtures/prompt-packs.ts'

/** The two files a fixture holds, as the validator reads them. */
const of = (pack: Pick<PackFixture, 'files'>): PackSources => ({ manifest: pack.files['manifest.json'], payload: pack.files['payload.json'] })
const result = (pack: Pick<PackFixture, 'files'>) => validatePack(of(pack), REAL_FACTS)
const codes = (pack: Pick<PackFixture, 'files'>) => { const validated = result(pack); return validated.ok ? [] : validated.failures.map(failure => failure.code) }

/** A pack with the given payload and a manifest rebuilt for it, so only the payload's content is under test. */
function built(role: 'worker' | 'orchestrator', payload: Record<string, unknown>, parts: readonly string[] = WORKER_PARTS,
  name = 'review-lens', version = '1.0.0'): PackFixture {
  return packOf(manifestOf(role, name, version, payload, parts), payload)
}

describe('RFC 8785 canonicalization', () => {
  it('sorts keys by UTF-16 code unit, not locale or insertion order', () => {
    expect(canonicalJson({ b: 1, a: 2, 'é': 3, Z: 4 })).toBe('{"Z":4,"a":2,"b":1,"é":3}')
    // RFC 8785 §3.2.3's own ordering: CR, "1", U+0080, U+00F6, U+20AC, U+30C6, U+1F600, U+FB33.
    const ordered = { '\u20ac': 'x', '\r': 'x', '\ufb33': 'x', '1': 'x', '\ud83d\ude00': 'x', '\u0080': 'x', '\u00f6': 'x', '\u30c6': 'x' }
    expect(canonicalJson(ordered)).toBe('{"\\r":"x","1":"x","\u0080":"x","\u00f6":"x","\u20ac":"x","\u30c6":"x","\ud83d\ude00":"x","\ufb33":"x"}')
  })
  it('writes Unicode as UTF-8, with no BOM, no trailing newline and no normalization', () => {
    const text = canonicalJson({ e: '\u20ac', u: '\u0001', cjk: '\u65e5\u672c\u8a9e', emoji: '\ud83d\ude00', combining: 'e\u0301' })
    expect(text).toBe('{"cjk":"\u65e5\u672c\u8a9e","combining":"e\u0301","e":"\u20ac","emoji":"\ud83d\ude00","u":"\\u0001"}')
    expect(text.startsWith('\uFEFF')).toBe(false)
    expect(text.endsWith('\n')).toBe(false)
  })
  it('writes numbers as ECMAScript does, and keeps arrays in payload order', () => {
    expect(canonicalJson({ one: 1.0, big: 1e21, small: 1e-7, negzero: -0, frac: 123.456, twenty: 1e20 }))
      .toBe('{"big":1e+21,"frac":123.456,"negzero":0,"one":1,"small":1e-7,"twenty":100000000000000000000}')
    expect(canonicalJson({ list: [3, 'a', { k: 1, j: 2 }, null, true] })).toBe('{"list":[3,"a",{"j":2,"k":1},null,true]}')
  })
  it('refuses what RFC 8785 cannot represent', () => {
    expect(() => canonicalJson({ n: Number.POSITIVE_INFINITY })).toThrow(/cannot canonicalize/)
    expect(() => canonicalJson({ s: '\ud800' })).toThrow(/lone surrogate/)
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => canonicalJson(cyclic)).toThrow(/cyclic/)
  })
})

describe('domain-separated identities', () => {
  it('gives the fixtures their fixed content and config digests', () => {
    const worker = validWorkerPack(), orchestrator = validOrchestratorPack()
    expect(contentDigest(worker.manifest, worker.payload)).toBe('22c6a4f3d4d0dde0690e59aafa969b40b4005bc1a81b9d8d8344dc1fe6af547a')
    expect(configDigest(worker.payload)).toBe('37a5231215d1fe1d9a034c9b3ad500cdf2c10904100f7e585d91ee2469c031b8')
    // The orchestrator pack's baseline pins the built-in dispatch part, which the continue verb reworded (#394).
    expect(contentDigest(orchestrator.manifest, orchestrator.payload)).toBe('780078d1b2fb55ee2227667035adb624e6a8db63fdf79baaf40606e6d1cc6c9f')
  })
  it('excludes content_digest and signature from the bytes it covers', () => {
    const worker = validWorkerPack()
    const { content_digest: digest, ...identity } = worker.manifest
    expect(digest).toBe(contentDigest(identity, worker.payload))
    expect(contentDigest({ ...identity, signature: 'not verified' }, worker.payload)).toBe(digest as string)
  })
  it('joins with one 0x00 byte, so the characters backslash and zero are a different input', () => {
    const worker = validWorkerPack()
    const { content_digest: _digest, ...identity } = worker.manifest
    expect(contentDigest({ ...identity, name: 'review' }, worker.payload)).not.toBe(contentDigest({ ...identity, name: 'review\\0' }, worker.payload))
  })
  it('separates the domains: the same payload has a pack identity and a config identity', () => {
    const worker = validWorkerPack()
    expect(contentDigest(worker.manifest, worker.payload)).not.toBe(configDigest(worker.payload))
    expect(configDigest(worker.payload)).not.toBe(contentDigest(worker.payload, worker.payload))
  })
})

describe('read-only acceptance of valid packs', () => {
  it('accepts a valid worker pack and a valid orchestrator pack', () => {
    const worker = result(validWorkerPack())
    expect(worker.ok).toBe(true)
    expect(worker.ok && worker.pack).toMatchObject({ role: 'worker', name: 'review-lens', version: '1.0.0', id: 'review-lens@1.0.0',
      promptSchema: 'dsh-prompt-config/v1', signature: 'absent', unchecked: [], pluginVersion: PLUGIN_VERSION })
    expect(worker.ok && worker.pack.parts.map(part => part.part)).toEqual(['runtime/worker', 'runtime/work', 'runtime/handoff/worker'])
    const orchestrator = result(validOrchestratorPack())
    expect(orchestrator.ok).toBe(true)
    expect(orchestrator.ok && orchestrator.pack.parts.map(part => part.part))
      .toEqual(['runtime/orchestrator', 'runtime/dispatch', 'runtime/admission', 'runtime/handoff/orchestrator'])
  })
  it('reports a reserved signature as unverified rather than verified', () => {
    const worker = validWorkerPack()
    const manifest = { ...worker.manifest, signature: 'reserved-for-v1' }
    const validated = result(packOf({ ...manifest, content_digest: contentDigest(manifest, worker.payload) }, worker.payload))
    expect(validated.ok && validated.pack.signature).toBe('reserved_unsigned')
    expect(validated.ok && validated.pack.unchecked).toEqual(['signature (reserved; v1 does not verify it)'])
  })
})

describe('role allow-list', () => {
  /** The worker overrides plus the part a refusal test adds, as one payload. */
  const refuseParts = (part: string): string[] => codes(built('worker', {
    ...payloadOf({ ...(workerPayload().overrides as Record<string, { text: string }>), [part]: { text: 'not mine' } }) }))
  const refuseField = (field: string, value: unknown): string[] => codes(built('worker', { ...workerPayload(), [field]: value }))
  it('refuses a worker pack that carries runtime/orchestrator', () => {
    expect(refuseParts('runtime/orchestrator')).toEqual(['cross_role_part'])
  })
  it('refuses a worker pack that carries runtime/admission', () => {
    expect(refuseParts('runtime/admission')).toEqual(['cross_role_part'])
  })
  it('refuses a worker pack that carries a team section', () => {
    expect(refuseField('scope', 'Team text.')).toEqual(['team_section'])
    expect(refuseField('communication', 'Team text.')).toEqual(['team_section'])
    expect(refuseField('delivery', 'Team text.')).toEqual(['team_section'])
  })
  it('refuses inline skill text', () => {
    expect(refuseField('skills', { release: 'Tag on Fridays.' })).toEqual(['inline_skills'])
  })
  it('refuses every part a role does not own, with the code the contract names', () => {
    expect(refuseParts('runtime/shared')).toEqual(['shared_part'])
    expect(refuseParts('runtime/environment')).toEqual(['generated_part'])
    expect(refuseParts('runtime/policy')).toEqual(['generated_part'])
    expect(refuseParts('runtime/policy/none')).toEqual(['generated_part'])
    expect(refuseParts('skill/github')).toEqual(['skill_part'])
    expect(refuseParts('skill/feishu')).toEqual(['skill_part'])
    expect(refuseParts('runtime/unknown')).toEqual(['unknown_part'])
  })
  it('refuses an orchestrator pack that carries a worker-only part', () => {
    const payload = { ...orchestratorPayload(), overrides: { ...(orchestratorPayload().overrides as object), 'runtime/work': { text: 'not mine' } } }
    expect(codes(built('orchestrator', payload, ORCHESTRATOR_PARTS, 'dispatch-lens', '2.1.0'))).toEqual(['cross_role_part'])
  })
  it('refuses a payload field the PromptConfig does not have', () => {
    expect(codes(built('worker', { ...workerPayload(), extra: true }))).toEqual(['invalid_payload'])
  })
  it('refuses an unknown role instead of inventing one', () => {
    const payload = workerPayload()
    // The manifest schema admits exactly the two contract roles, so `reviewer` is an invalid manifest, never a silent default.
    const manifest = { ...manifestOf('worker', 'review-lens', '1.0.0', payload, WORKER_PARTS), role: 'reviewer' }
    expect(codes(packOf(manifest, payload))).toEqual(['invalid_manifest'])
  })
})

describe('manifest and schema', () => {
  const worker = validWorkerPack()
  // Written straight, without `manifestOf`'s schema: these cases test that the validator itself refuses a bad shape.
  const rebuilt = (changes: Record<string, unknown>) => {
    const manifest = { ...worker.manifest, ...changes }
    return codes(packOf({ ...manifest, content_digest: contentDigest(manifest, worker.payload) }, worker.payload))
  }
  it('refuses an unsupported schema version, before reading the payload', () => {
    expect(codes({ files: { 'manifest.json': JSON.stringify({ ...worker.manifest, schema: 'dsh-prompt-pack/v2' }), 'payload.json': '{}' } }))
      .toEqual(['unsupported_schema'])
  })
  it('refuses a manifest that names a field the contract does not have', () => {
    expect(rebuilt({ extra: 1 })).toEqual(['invalid_manifest'])
  })
  it('refuses a malformed name, version or digest', () => {
    expect(rebuilt({ name: 'Review Lens' })).toEqual(['invalid_manifest'])
    // A digest that is not a digest is refused by its own check, before any digest comparison.
    expect(codes(packOf({ ...worker.manifest, content_digest: 'not-a-digest' }, worker.payload))).toEqual(['invalid_manifest'])
  })
  it('refuses a payload whose values are not a PromptConfig', () => {
    const payload = { overrides: { 'runtime/work': { text: 'x', base: 3 } } }
    expect(codes(built('worker', payload, ['runtime/work']))).toEqual(['invalid_payload'])
  })
})

describe('tampering fails closed', () => {
  const worker = validWorkerPack()
  it('refuses a tampered payload and a tampered manifest', () => {
    const payload = { ...payloadOf(workerPayload().overrides as Record<string, { text: string }>),
      overrides: { ...(workerPayload().overrides as object), 'runtime/work': { text: 'Edited after review.' } } }
    expect(codes(packOf(worker.manifest, payload))).toEqual(['content_mismatch'])
    expect(codes(packOf({ ...worker.manifest, name: 'renamed' }, worker.payload))).toEqual(['content_mismatch'])
  })
  it('refuses a tampered digest', () => {
    expect(codes(packOf({ ...worker.manifest, content_digest: 'f'.repeat(64) }, worker.payload))).toEqual(['content_mismatch'])
  })
})

describe('baseline and prompt_schema compatibility', () => {
  const worker = validWorkerPack()
  const baseline = worker.manifest.baseline as { plugin_version: string; parts: Record<string, string> }
  const rebuilt = (changes: Record<string, unknown>) => {
    const manifest = { ...worker.manifest, ...changes }
    return validatePack({ manifest: JSON.stringify({ ...manifest, content_digest: contentDigest(manifest, worker.payload) }),
      payload: worker.files['payload.json'] }, REAL_FACTS)
  }
  it('refuses a baseline for another plugin version', () => {
    const validated = rebuilt({ baseline: { ...baseline, plugin_version: '9.9.9' } })
    expect(validated.ok ? [] : validated.failures.map(failure => failure.code)).toEqual(['incompatible_baseline'])
    expect(validated.ok === false && validated.failures[0]!.detail).toContain('plugin_version')
  })
  it('refuses a baseline hash that does not match the built-in text, and never restamps it', () => {
    const changed = { ...baseline, parts: { ...baseline.parts, 'runtime/work': 'a'.repeat(64) } }
    const validated = rebuilt({ baseline: changed })
    expect(validated.ok ? [] : validated.failures.map(failure => failure.code)).toEqual(['incompatible_baseline'])
    expect(JSON.parse(JSON.stringify(changed)).parts['runtime/work']).toBe('a'.repeat(64))
  })
  it('refuses a prompt_schema this plugin does not take', () => {
    const validated = rebuilt({ prompt_schema: 'dsh-prompt-config/v2' })
    expect(validated.ok ? [] : validated.failures.map(failure => failure.code)).toEqual(['incompatible_schema'])
  })
  it('leaves a baseline it cannot read unchecked instead of passing it', () => {
    const validated = validatePack(of(worker), undefined)
    expect(validated.ok).toBe(true)
    expect(validated.ok && validated.pack.unchecked).toEqual(['baseline (no source checkout to compare with)'])
  })
})

describe('the baseline pins exactly the overridden parts', () => {
  const worker = validWorkerPack()
  const rebuilt = (changes: Record<string, unknown>) => {
    const manifest = { ...worker.manifest, ...changes }
    return codes(packOf({ ...manifest, content_digest: contentDigest(manifest, worker.payload) }, worker.payload))
  }
  const baseline = worker.manifest.baseline as { plugin_version: string; parts: Record<string, string> }
  it('refuses a pack that overrides a part its baseline never pins', () => {
    // The reproduction from the review: a worker pack carrying runtime/work with an empty baseline.
    const payload = payloadOf({ 'runtime/work': { text: 'Unpinned part text.' } })
    expect(codes(built('worker', payload, []))).toEqual(['baseline_unpinned_part'])
    // One pin dropped from an otherwise complete baseline is refused too, and the refusal names the part.
    const { 'runtime/work': _dropped, ...rest } = baseline.parts
    const partial = rebuilt({ baseline: { ...baseline, parts: rest } })
    expect(partial).toEqual(['baseline_unpinned_part'])
  })
  it('refuses a baseline that pins a part the payload does not carry', () => {
    const payload = payloadOf({ 'runtime/work': { text: 'Only this part.' } })
    expect(codes(built('worker', payload, ['runtime/work', 'runtime/worker']))).toEqual(['baseline_extra_part'])
  })
  it('accepts a baseline that pins exactly the overridden parts', () => {
    const payload = payloadOf({ 'runtime/work': { text: 'Only this part.' } })
    expect(codes(built('worker', payload, ['runtime/work']))).toEqual([])
  })
})

describe('malformed and oversized artifacts', () => {
  const worker = validWorkerPack()
  it('refuses JSON that does not parse, or nests too deeply to parse safely', () => {
    expect(codes({ files: { 'manifest.json': '{"schema":', 'payload.json': worker.files['payload.json'] } })).toEqual(['malformed_json'])
    const deep = `${'['.repeat(64)}${']'.repeat(64)}`
    expect(codes({ files: { 'manifest.json': worker.files['manifest.json'], 'payload.json': deep } })).toEqual(['malformed_json'])
    expect(codes({ files: { 'manifest.json': '{"a":1}', 'payload.json': worker.files['payload.json'] } })).toEqual(['unsupported_schema'])
  })
  it('refuses an oversized manifest or payload before parsing it', () => {
    expect(codes({ files: { 'manifest.json': `${worker.files['manifest.json']}${' '.repeat(65 * 1024)}`, 'payload.json': worker.files['payload.json'] } }))
      .toEqual(['oversized'])
    const huge = JSON.stringify({ overrides: Object.fromEntries(WORKER_PARTS.map(part => [part, { text: 'x'.repeat(300_000) }])) })
    expect(codes({ files: { 'manifest.json': worker.files['manifest.json'], 'payload.json': huge } })).toEqual(['oversized'])
  })
  it('refuses a part longer than a pack part may be', () => {
    const payload = { overrides: { 'runtime/work': { text: 'x'.repeat(200_001) } } }
    expect(codes(built('worker', payload, ['runtime/work']))).toEqual(['invalid_payload'])
  })
})

describe('read-only surfaces', () => {
  const registryOf = (): string => writeRegistry([
    { role: 'worker', name: 'review-lens', version: '1.0.0', pack: validWorkerPack() },
    { role: 'orchestrator', name: 'dispatch-lens', version: '2.1.0', pack: validOrchestratorPack() },
  ])
  /** Every file under `root`, with the facts that would change if a surface wrote one. */
  function snapshot(root: string): string[] {
    const seen: string[] = []
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name)
        if (entry.isDirectory()) walk(path)
        else { const stat = statSync(path); seen.push(`${path}:${stat.size}:${stat.mtimeMs}`) }
      }
    }
    walk(root)
    return seen.sort()
  }
  it('lists, inspects and verifies every pack without touching the registry', () => {
    const registry = registryOf()
    try {
      const before = snapshot(registry)
      const listing = listPacks(registry, REAL_FACTS)
      expect(listing.packs.map(pack => pack.entry)).toEqual(['orchestrator/dispatch-lens/2.1.0', 'worker/review-lens/1.0.0'])
      expect(listing.packs.every(pack => pack.ok)).toBe(true)
      expect(inspectPack(registry, 'worker/review-lens/1.0.0', REAL_FACTS)).toMatchObject({ ok: true, role: 'worker', id: 'review-lens@1.0.0' })
      const verification = verifyPack(registry, 'orchestrator/dispatch-lens/2.1.0', REAL_FACTS)
      expect(verification).toMatchObject({ ok: true, unchecked: [] })
      expect(verification.checks.map(entry => entry.check)).toEqual(['manifest_schema', 'bounded_size', 'role_allow_list', 'content_digest',
        'config_digest', 'prompt_schema', 'baseline', 'baseline_pins', 'entry_identity', 'file_containment', 'admission_composition'])
      expect([...verification.checks, ...verification.baseline.parts].every(entry => entry.ok)).toBe(true)
      expect(snapshot(registry)).toEqual(before)
    } finally { rmSync(registry, { recursive: true, force: true }) }
  })
  it('reports a refused pack as refused and still reports the valid ones', () => {
    const registry = registryOf()
    try {
      writeFileSync(join(registry, 'packs', 'worker', 'review-lens', '1.0.0', 'payload.json'),
        JSON.stringify({ overrides: { 'runtime/orchestrator': { text: 'x' } } }))
      const listing = listPacks(registry, REAL_FACTS)
      expect(listing.packs.map(pack => `${pack.entry}:${pack.ok}`)).toEqual(['orchestrator/dispatch-lens/2.1.0:true', 'worker/review-lens/1.0.0:false'])
      expect(listing.packs[1]).toMatchObject({ failures: [{ code: 'content_mismatch' }] })
      expect(verifyPack(registry, 'worker/review-lens/1.0.0', REAL_FACTS).ok).toBe(false)
    } finally { rmSync(registry, { recursive: true, force: true }) }
  })
  it('does not claim a clean verification when the baseline could not be read', () => {
    const registry = registryOf()
    try {
      const sparse = { pluginVersion: PLUGIN_VERSION, partDigest: () => undefined }
      expect(verifyPack(registry, 'worker/review-lens/1.0.0', sparse)).toMatchObject({ ok: false,
        unchecked: ['baseline part (this installation cannot supply its built-in text)'] })
    } finally { rmSync(registry, { recursive: true, force: true }) }
  })
  it('reports a directory that is not a pack, and an entry that would leave the registry', () => {
    const registry = registryOf()
    try {
      mkdirSync(join(registry, 'packs', 'worker', 'empty', '1.0.0'), { recursive: true })
      expect(listPacks(registry, REAL_FACTS).notes).toEqual([{ entry: 'worker/empty/1.0.0', reason: 'no manifest.json' }])
      expect(inspectPack(registry, 'worker/../../etc', REAL_FACTS)).toMatchObject({ ok: false, failures: [{ code: 'unreadable' }] })
    } finally { rmSync(registry, { recursive: true, force: true }) }
  })
  it('reads no path outside the registry, whatever an entry or a directory name says', () => {
    const registry = registryOf()
    try {
      // A pack directory whose name is a traversal segment is skipped by the walk, never joined into a path.
      mkdirSync(join(registry, 'packs', 'worker', '..1.0.0', '1.0.0'), { recursive: true })
      const listing = listPacks(registry, REAL_FACTS)
      expect(listing.packs.every(pack => pack.ok)).toBe(true)
      expect(listing.notes.every(note => !note.reason.includes('..'))).toBe(true)
      // An entry naming a traversal, an absolute path or a parent is refused before any directory is joined.
      for (const entry of ['worker/../../etc/passwd', '/etc/passwd', 'worker/review-lens/..', 'worker/./1.0.0', '../worker/review-lens/1.0.0'])
        expect(inspectPack(registry, entry, REAL_FACTS)).toMatchObject({ ok: false, failures: [{ code: 'unreadable' }] })
    } finally { rmSync(registry, { recursive: true, force: true }) }
  })
  it('reports a registry it cannot read instead of throwing', () => {
    const missing = join(mkdtempSync(join(tmpdir(), 'prompt-packs-missing-')), 'not-there')
    expect(listPacks(missing, REAL_FACTS)).toMatchObject({ packs: [], notes: [{ reason: 'registry directory is not readable' }] })
  })
})

describe('the registry entry is an identity, and a pack file stays inside the registry', () => {
  const registryOf = (): string => writeRegistry([
    { role: 'worker', name: 'review-lens', version: '1.0.0', pack: validWorkerPack() },
    { role: 'orchestrator', name: 'dispatch-lens', version: '2.1.0', pack: validOrchestratorPack() },
  ])
  it('refuses a pack filed under an entry its manifest does not claim', () => {
    const registry = registryOf()
    try {
      const source = join(registry, 'packs', 'worker', 'review-lens', '1.0.0')
      const renamed = join(registry, 'packs', 'worker', 'renamed', '9.9.9')
      mkdirSync(renamed, { recursive: true })
      for (const file of ['manifest.json', 'payload.json'] as const) writeFileSync(join(renamed, file), readFileSync(join(source, file)))
      expect(inspectPack(registry, 'worker/renamed/9.9.9', REAL_FACTS)).toMatchObject({ ok: false, failures: [{ code: 'entry_mismatch' }] })
      const listed = listPacks(registry, REAL_FACTS).packs.find(pack => pack.entry === 'worker/renamed/9.9.9')
      expect(listed).toMatchObject({ ok: false, failures: [{ code: 'entry_mismatch' }] })
      expect(verifyPack(registry, 'worker/renamed/9.9.9', REAL_FACTS)).toMatchObject({ ok: false, failures: [{ code: 'entry_mismatch' }] })
    } finally { rmSync(registry, { recursive: true, force: true }) }
  })
  it('refuses a pack whose manifest.json or payload.json is a symlink outside the registry', () => {
    const registry = registryOf()
    const outside = mkdtempSync(join(tmpdir(), 'prompt-packs-outside-'))
    try {
      const source = join(registry, 'packs', 'worker', 'review-lens', '1.0.0')
      for (const file of ['manifest.json', 'payload.json'] as const) {
        // A valid artifact placed outside the registry, linked in: same bytes, but not a file of this registry.
        writeFileSync(join(outside, file), readFileSync(join(source, file)))
        rmSync(join(source, file))
        symlinkSync(join(outside, file), join(source, file))
        expect(inspectPack(registry, 'worker/review-lens/1.0.0', REAL_FACTS)).toMatchObject({ ok: false, failures: [{ code: 'symlink_escape' }] })
        expect(listPacks(registry, REAL_FACTS).packs.find(pack => pack.entry === 'worker/review-lens/1.0.0'))
          .toMatchObject({ ok: false, failures: [{ code: 'symlink_escape' }] })
        rmSync(join(source, file))
        writeFileSync(join(source, file), readFileSync(join(outside, file)))
      }
      expect(inspectPack(registry, 'worker/review-lens/1.0.0', REAL_FACTS).ok).toBe(true)
    } finally { rmSync(outside, { recursive: true, force: true }); rmSync(registry, { recursive: true, force: true }) }
  })
  it('reports the admission composition check, and every entry to a clean verify is present', () => {
    const registry = registryOf()
    try {
      const verification = verifyPack(registry, 'worker/review-lens/1.0.0', REAL_FACTS)
      expect(verification.ok).toBe(true)
      expect(verification.checks.map(check => check.check)).toEqual(['manifest_schema', 'bounded_size', 'role_allow_list',
        'content_digest', 'config_digest', 'prompt_schema', 'baseline', 'baseline_pins', 'entry_identity', 'file_containment',
        'admission_composition'])
      expect(verification.checks.every(check => check.ok)).toBe(true)
    } finally { rmSync(registry, { recursive: true, force: true }) }
  })
})

describe('the read-only boundary', () => {
  it('reaches no prompt, store, settings, route or tool module, and writes no file', () => {
    const modules = ['index.ts', 'validate.ts', 'digest.ts', 'jcs.ts', 'baseline.ts', 'admission.ts', 'contract.ts']
    const sources = modules.map(name => [name, readFileSync(join('src', 'packs', name), 'utf8')] as const)
    const writable = /from '\.\.\/app\/(store|settings|versions|http|api|runtime|tools|audit|token)/
    expect(sources.filter(([, text]) => writable.test(text)).map(([name]) => name)).toEqual([])
    expect(sources.filter(([, text]) => /writeFile|appendFile|mkdir|unlink|rmSync/.test(text)).map(([name]) => name)).toEqual([])
  })
})
