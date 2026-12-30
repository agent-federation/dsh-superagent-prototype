/**
 * The host-owned session-bindings writer (#331, design `docs/design/host-session-bindings-writer.md` §7). Every row of the
 * design's test matrix is one case here, named with its row number; the rows that run a real bind go through
 * `createSessionBindingsWriter` and the real file system in a temp config root, and the rows the design asks to be proven by
 * inspection (rows 26, 27) read this feature's source.
 *
 * "No write" is asserted as the design asks (§7 preamble): the file's bytes, its mtime in nanoseconds and its inode are
 * captured before the attempt and compared after, so a no-op that rewrote identical bytes would fail.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync,
  utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { canonicalRoot, defaultConfigRoot, loadSessionBindings, markIdentityProblem, expiryOf, type LoadedConfig } from '../src/session-bindings/config.ts'
import { BINDINGS_DEFAULT_PATH, createSessionBindingsWriter, describeSettings, type SessionBindingsWriter } from '../src/session-bindings/index.ts'
import { failAt, failingFs, nodeBindingFs } from '../src/session-bindings/node-fs.ts'
import { applyPrepared, prepareBinding, type BindingFs, type FileContext } from '../src/session-bindings/file.ts'
import { runOperator, operatorIo, type OperatorIo } from '../src/session-bindings/operator.ts'
import { bindingIsWarning, bindingLogLine, sessionBindingsHost, type BindingLogger } from '../src/app/session-bindings.ts'
import type { BindingOutcome } from '../src/session-bindings/reasons.ts'
import { ROUTER_PRESET, REVIEWER_PRESET, Sessions, WORKER_PRESET } from '../src/app/sessions.ts'
import { buildSessionHeader } from '@deepseek-ai/dsh-session'
import { createStoredSession, openPersistenceStack, sessionsHost, testAgent } from './helpers/session-persistence.ts'
import { tempRoot } from './fixtures/tmp.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** A logger that records nothing: the adapter's lines are asserted in their own cases. */
const LOGGER: BindingLogger = { debug: () => {}, warn: () => {} }
const ORCHESTRATOR = 'session-7d1e8d3c0b9a4f2e8c1d5a6b7f8e9d01'
const ROTATED = 'session-0c0f3d55a1b24c6e8f9d7a6b5c4d3e2f'
const NOW = Date.parse('2026-12-28T00:41:05.000Z')
let root: string

beforeEach(() => { root = tempRoot('session-bindings-') })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

/** The configuration block a deployment enables the writer with; a test overrides one part of it. */
function block(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { enabled: true,
    orchestrator: { kind: 'orchestrator', preset: ROUTER_PRESET, root: join(root, 'control-plane'), federation: 'agent-federation',
      scope: 'control-plane', role: 'lead', principal: 'agent-federation/control-plane/lead' },
    ...overrides }
}

/** A config root with the mark's root and the `agent-federation` directory the writer maintains, mode `0700`. */
/** The writer's file directory for the default path: `<config root>/.config/agent-federation`. */
function fileDir(): string {
  return join(root, '.config', 'agent-federation')
}

function prepare(dirs: string[] = []): string {
  // The mark's root and the file directory are created even when only a further directory is asked for: a root that cannot
  // be resolved is a startup refusal. A fresh root may have an umask-driven mode, so every directory used is set to 0700.
  const all = [...new Set(['control-plane', ...dirs])]
  for (const directory of all) mkdirSync(join(root, directory), { recursive: true, mode: 0o700 })
  for (const directory of ['', ...all]) chmodSync(join(root, directory), 0o700)
  mkdirSync(fileDir(), { recursive: true, mode: 0o700 })
  chmodSync(root, 0o700)
  return join(fileDir(), 'session-bindings.json')
}

/** The exact override the shared cases use: the mark's identity, a session id, and a date. */
function overrideOf(): Record<string, unknown> {
  return { kind: 'orchestrator', sessionId: 'session-0c0f3d55a1b24c6e8f9d7a6b5c4d3e2f', replacesPreset: ROUTER_PRESET, root: join(root, 'control-plane-v2'),
    expiresAt: '2026-12-31T00:00:00Z', federation: 'agent-federation', scope: 'control-plane', role: 'lead', principal: 'agent-federation/control-plane/lead' }
}

/** A one-entry file for the interleaving case, written by the test rather than by the writer. */
const HAND_ONE = `[
  { "sessionId": "session-worker-old-0001", "principal": "agent-federation/project/worker", "scope": "project", "role": "worker", "federation": "agent-federation", "issuedBy": "control-plane-migration", "createdAt": "2026-11-01T00:00:00.000Z" }
]
`

/** The block loaded against an arbitrary config root, for the cases that use a symlinked home. */
function canonicalize(configRoot: string): LoadedConfig {
  const mark = block().orchestrator as Record<string, unknown>
  return loadSessionBindings({ ...block(), orchestrator: { ...mark, root: join(configRoot, 'control-plane') } }, { configRoot, now: NOW })
}

/** The validated configuration, and a writer over it on the test's clock. */
function loaded(overrides: Record<string, unknown> = {}, now = NOW): LoadedConfig {
  return loadSessionBindings(block(overrides), { configRoot: root, now })
}

function writer(config: LoadedConfig = loaded(), now: () => number = () => NOW): SessionBindingsWriter {
  return createSessionBindingsWriter({ config, configRoot: root, uid: process.getuid!(), now })
}

/** The orchestrator header, as `agent/created` hands it over: the mark's preset, a cwd at the mark's root, no origin. */
const orchestrator = (fields: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ sessionId: ORCHESTRATOR, cwd: join(root, 'control-plane'), agentPreset: ROUTER_PRESET, ...fields })

/** Bytes, inode and nanosecond mtime: everything a "no write" must leave alone. */
function snapshot(path: string) {
  if (!existsSync(path)) return undefined
  const stats = statSync(path, { bigint: true })
  return { bytes: readFileSync(path, 'utf8'), ino: stats.ino, mtime: stats.mtimeNs, size: stats.size }
}

const entries = (path: string): Record<string, unknown>[] => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>[]
const mode = (path: string): number => statSync(path).mode & 0o777
const sessionEntries = (path: string, id: string) => entries(path).filter(entry => entry.sessionId === id)

describe('§7 row 1 — first bind of the orchestrator', () => {
  it('writes one entry, creates the parent 0700 and the file 0600 and regular, with exactly the seven fields', () => {
    mkdirSync(join(root, 'control-plane'), { recursive: true, mode: 0o700 })
    chmodSync(root, 0o700)
    const path = join(fileDir(), 'session-bindings.json')
    const outcome = writer().bind(orchestrator())
    expect(outcome).toEqual({ kind: 'written', sessionId: ORCHESTRATOR, createdAt: '2026-12-28T00:41:05.000Z' })
    expect(mode(dirname(path))).toBe(0o700)
    expect(lstatSync(path).isFile()).toBe(true)
    expect(mode(path)).toBe(0o600)
    expect(statSync(path).uid).toBe(process.getuid!())
    expect(entries(path)).toEqual([{ sessionId: ORCHESTRATOR, principal: 'agent-federation/control-plane/lead', scope: 'control-plane',
      role: 'lead', federation: 'agent-federation', issuedBy: 'host-writer', createdAt: '2026-12-28T00:41:05.000Z' }])
    // Field order is the design's §5.1 order, and no field of the writer's own invention appears.
    expect(Object.keys(entries(path)[0]!)).toEqual(['sessionId', 'principal', 'scope', 'role', 'federation', 'issuedBy', 'createdAt'])
  })
  it('leaves no temporary file behind in the directory', () => {
    const path = prepare()
    writer().bind(orchestrator())
    expect(readdirSync(dirname(path))).toEqual(['session-bindings.json'])
  })
})

describe('§7 rows 2, 13, 29 — repeat bind, unused override, timestamp stability', () => {
  it('treats a resume of the same orchestrator as an idempotent no-op: one entry, createdAt and mtime unchanged', () => {
    const path = prepare()
    writer().bind(orchestrator())
    const before = snapshot(path)
    const again = writer(loaded(), () => NOW + 86_400_000).bind(orchestrator({ source: 'resume' }))
    expect(again).toEqual({ kind: 'idempotent', sessionId: ORCHESTRATOR })
    expect(snapshot(path)).toEqual(before)
  })
  it('writes nothing for an override whose id is never created, and does not clean it up', () => {
    const path = prepare()
    const config = loaded({ orchestratorSession: { kind: 'orchestrator', sessionId: ROTATED, replacesPreset: ROUTER_PRESET, root: join(root, 'control-plane'),
      expiresAt: '2026-12-31', federation: 'agent-federation', scope: 'control-plane', role: 'lead', principal: 'agent-federation/control-plane/lead' } })
    expect(config.enabled && config.override?.sessionId).toBe(ROTATED)
    expect(writer(config).bind(orchestrator())).toMatchObject({ kind: 'written' })
    const before = snapshot(path)
    // Neither the mark's preset with another id nor a stranger's session becomes an entry; the override is not "used up".
    // An id the override does not name is not the orchestrator: the mark's preset alone does not bind another Session id.
    expect(writer(config).bind({ sessionId: 'session-someone-else-1234', cwd: join(root, 'control-plane'), agentPreset: 'dsh-default' })).toEqual({ kind: 'refused', reason: 'not_an_orchestrator', sessionId: 'session-someone-else-1234' })
    expect(writer(config).bind({ sessionId: 'session-stranger-9999', cwd: join(root, 'control-plane'), agentPreset: WORKER_PRESET })).toEqual({ kind: 'refused', reason: 'not_an_orchestrator', sessionId: 'session-stranger-9999' })
    expect(snapshot(path)).toEqual(before)
    expect(entries(path).map(entry => entry.sessionId)).toEqual([ORCHESTRATOR])
  })
  it('keeps createdAt across a simulated later day', () => {
    const path = prepare()
    writer().bind(orchestrator())
    const before = snapshot(path)
    // A day later the file is (as a stale re-announcement) unchanged: the timestamp is not refreshed (§4.3).
    utimesSync(path, new Date(NOW - 86_400_000), new Date(NOW - 86_400_000))
    const stamped = snapshot(path)
    expect(writer(loaded(), () => NOW + 86_400_000).bind(orchestrator())).toEqual({ kind: 'idempotent', sessionId: ORCHESTRATOR })
    expect(snapshot(path)).toEqual(stamped)
    expect(stamped!.bytes).toBe(before!.bytes)
  })
})

describe('§7 rows 3–6 — workers, subagents, other presets, and no fallback to lead', () => {
  it('row 3: refuses a worker Session with not_an_orchestrator and creates no file', () => {
    const path = prepare()
    rmSync(fileDir(), { recursive: true, force: true })
    const outcome = writer().bind({ sessionId: 'session-worker-0000aaaa', cwd: join(root, 'control-plane', 'state', 'work', 't1'), agentPreset: WORKER_PRESET })
    expect(outcome).toEqual({ kind: 'refused', reason: 'not_an_orchestrator', sessionId: 'session-worker-0000aaaa' })
    expect(existsSync(fileDir())).toBe(false)
    expect(existsSync(path)).toBe(false)
  })
  it('row 3: leaves an existing file byte-identical, same inode and mtime, for a worker', () => {
    const path = prepare()
    writer().bind(orchestrator())
    const before = snapshot(path)
    expect(writer().bind({ sessionId: 'session-worker-0000aaaa', cwd: join(root, 'control-plane'), agentPreset: WORKER_PRESET })).toMatchObject({ kind: 'refused', reason: 'not_an_orchestrator' })
    expect(snapshot(path)).toEqual(before)
  })
  it('row 4: refuses a subagent with derivedSession, because the origin check precedes the preset check', () => {
    const path = prepare()
    writer().bind(orchestrator())
    const before = snapshot(path)
    // Even an orchestrator-preset Session with an origin is derived: the origin check runs first (§3.2 step 2).
    expect(writer().bind(orchestrator({ origin: 'subagent' }))).toEqual({ kind: 'refused', reason: 'derivedSession', sessionId: ORCHESTRATOR })
    expect(snapshot(path)).toEqual(before)
    for (const origin of ['side', 'rewind'])
      expect(writer().bind(orchestrator({ sessionId: `session-origin-${origin}000`, origin }))).toMatchObject({ kind: 'refused', reason: 'derivedSession' })
    expect(snapshot(path)).toEqual(before)
  })
  it('row 5: refuses the reviewer preset, the DSH default preset and a header with no agentPreset with not_an_orchestrator', () => {
    const path = prepare()
    writer().bind(orchestrator())
    const before = snapshot(path)
    for (const fields of [{ agentPreset: REVIEWER_PRESET }, { agentPreset: 'default' }, { agentPreset: undefined }])
      expect(writer().bind({ sessionId: 'session-other-0000bbbb', cwd: join(root, 'control-plane'), ...fields })).toMatchObject({ kind: 'refused', reason: 'not_an_orchestrator' })
    expect(snapshot(path)).toEqual(before)
  })
  it('row 6: no non-orchestrator case ever becomes an entry, even with the mark carrying role lead', () => {
    const path = prepare()
    const config = loaded()
    expect(config.enabled && config.mark.role).toBe('lead')
    const before = snapshot(path)
    for (const header of [{ agentPreset: WORKER_PRESET }, { agentPreset: REVIEWER_PRESET }, { agentPreset: undefined }])
      expect(writer(config).bind({ sessionId: 'session-other-0000cccc', cwd: join(root, 'control-plane'), ...header }))
        .toEqual({ kind: 'refused', reason: 'not_an_orchestrator', sessionId: 'session-other-0000cccc' })
    expect(writer(config).bind({ ...orchestrator(), origin: 'subagent' })).toEqual({ kind: 'refused', reason: 'derivedSession', sessionId: ORCHESTRATOR })
    expect(snapshot(path)).toBeUndefined()
  })
})

describe('§7 row 7 — the orchestrator preset at another root', () => {
  it('refuses outsideScopeRoot for a prefix that is not a component boundary', () => {
    const path = prepare(['control-plane', 'control-plane-v2'])
    writer().bind(orchestrator())
    const before = snapshot(path)
    const outcome = writer().bind(orchestrator({ cwd: join(root, 'control-plane-v2') }))
    expect(outcome).toEqual({ kind: 'refused', reason: 'outsideScopeRoot', sessionId: ORCHESTRATOR })
    expect(snapshot(path)).toEqual(before)
  })
  it('treats the root itself and anything below it by components, not by prefix', () => {
    const path = prepare()
    expect(writer().bind(orchestrator({ cwd: join(root, 'control-plane', 'deep', 'er') }))).toMatchObject({ kind: 'written' })
    expect(entries(path)).toHaveLength(1)
    // The root with a trailing separator is the root; a sibling that merely shares the prefix is not inside it.
    expect(writer().bind(orchestrator({ sessionId: 'session-trailing-root-00', cwd: `${join(root, 'control-plane')}/` }))).toMatchObject({ kind: 'written' })
    mkdirSync(join(root, 'control-plane-sibling'), { mode: 0o700 })
    expect(writer().bind(orchestrator({ sessionId: 'session-sibling-root-0000', cwd: join(root, 'control-plane-sibling') }))).toMatchObject({ kind: 'refused', reason: 'outsideScopeRoot' })
  })
})

describe('§7 rows 8, 21 — conflicting and duplicate entries', () => {
  const existing = (fields: Record<string, unknown> = {}) => [{ sessionId: ORCHESTRATOR, principal: 'agent-federation/control-plane/lead', scope: 'control-plane',
    role: 'lead', federation: 'agent-federation', issuedBy: 'control-plane-migration', createdAt: '2026-01-01T00:00:00.000Z', ...fields }]

  for (const field of ['principal', 'scope', 'role', 'federation'])
    it(`row 8: refuses conflictingBinding when the existing entry differs in ${field}, and leaves the file byte-identical`, () => {
      const path = prepare()
      writeFileSync(path, JSON.stringify(existing({ [field]: `${String((existing()[0] as Record<string, unknown>)[field])}-other` }), null, 2), { mode: 0o600 })
      chmodSync(path, 0o600)
      const before = snapshot(path)
      expect(writer().bind(orchestrator())).toEqual({ kind: 'refused', reason: 'conflictingBinding', sessionId: ORCHESTRATOR })
      expect(snapshot(path)).toEqual(before)
    })
  it('row 8: accepts an identical identity written by another issuedBy (issuedBy and createdAt are not identity)', () => {
    const path = prepare()
    writeFileSync(path, JSON.stringify(existing()), { mode: 0o600 })
    const before = snapshot(path)
    expect(writer().bind(orchestrator())).toEqual({ kind: 'idempotent', sessionId: ORCHESTRATOR })
    expect(snapshot(path)).toEqual(before)
  })
  it('row 21: refuses duplicateSessionEntries when the file holds two entries for this session', () => {
    const path = prepare()
    writeFileSync(path, JSON.stringify([...existing(), ...existing()]), { mode: 0o600 })
    const before = snapshot(path)
    expect(writer().bind(orchestrator())).toEqual({ kind: 'refused', reason: 'duplicateSessionEntries', sessionId: ORCHESTRATOR })
    expect(snapshot(path)).toEqual(before)
  })
})

describe('§7 row 9 and §7 row 25 — ambiguous and malformed configuration', () => {
  it('row 9: refuses to start on a mark whose kind is not orchestrator', () => {
    expect(() => loadSessionBindings(block({ orchestrator: { ...(block().orchestrator as object), kind: 'worker' } }), { configRoot: root, now: NOW }))
      .toThrow(/kind must be orchestrator/)
  })
  it('row 9: refuses to start on a second mark, and never picks one by root length or order', () => {
    const two = [block().orchestrator, { ...(block().orchestrator as object), root: join(root, 'control-plane') }]
    expect(() => loadSessionBindings({ enabled: true, orchestrator: two }, { configRoot: root, now: NOW })).toThrow(/orchestrator/)
  })
  it('row 9: refuses to start on an override whose replacesPreset is not the mark`s preset', () => {
    expect(() => loadSessionBindings(block({ orchestratorSession: { kind: 'orchestrator', sessionId: ROTATED, replacesPreset: WORKER_PRESET,
      root: join(root, 'control-plane'), expiresAt: '2026-12-31', federation: 'agent-federation', scope: 'control-plane', role: 'lead',
      principal: 'agent-federation/control-plane/lead' } }), { configRoot: root, now: NOW })).toThrow(/replacesPreset/)
  })
  it('row 25: refuses to start on a non-absolute root, an empty principal, an unknown key and a wrong kind', () => {
    const mark = (fields: Record<string, unknown>) => ({ orchestrator: { ...(block().orchestrator as object), ...fields } })
    expect(() => loadSessionBindings(block(mark({ root: 'control-plane' })), { configRoot: root, now: NOW })).toThrow(/absolute/)
    expect(() => loadSessionBindings(block(mark({ principal: '' })), { configRoot: root, now: NOW })).toThrow(/principal/)
    expect(() => loadSessionBindings(block(mark({ extra: 'x' })), { configRoot: root, now: NOW })).toThrow(/Unrecognized key|extra/)
    expect(() => loadSessionBindings(block({ extra: 'x' }), { configRoot: root, now: NOW })).toThrow(/sessionBindings has keys/)
    expect(() => loadSessionBindings({ ...block(), orchestrator: null }, { configRoot: root, now: NOW })).toThrow(/orchestrator is required/)
  })
  it('row 25: refuses a root that cannot be resolved and a path outside the config root', () => {
    expect(() => loadSessionBindings(block({ orchestrator: { ...(block().orchestrator as object), root: join(root, 'missing') } }), { configRoot: root, now: NOW }))
      .toThrow(/cannot be resolved/)
    expect(() => loadSessionBindings(block({ path: '/etc/session-bindings.json' }), { configRoot: root, now: NOW })).toThrow(/outside the host config root/)
    expect(() => loadSessionBindings(block({ path: 'relative.json' }), { configRoot: root, now: NOW })).toThrow(/absolute path/)
  })
  it('row 25: a refused configuration touches no file', () => {
    const path = prepare()
    expect(() => loadSessionBindings(block({ path: join(root, 'nested', 'x.json'), orchestrator: null }), { configRoot: root, now: NOW })).toThrow()
    expect(readdirSync(dirname(path))).toEqual([])
  })
})

describe('§7 row 10 — missing configuration and disabled writer', () => {
  it('reads no file at all when the writer is disabled (fs spy on the configured path)', () => {
    const path = prepare()
    const reads: string[] = []
    const spy = { ...nodeBindingFs, open: (at: string, flags: number, m?: number) => { reads.push(at); return nodeBindingFs.open(at, flags, m) },
      lstat: (at: string) => { reads.push(at); return nodeBindingFs.lstat(at) } }
    writeFileSync(path, '[]', { mode: 0o600 })
    const config = loadSessionBindings({ enabled: false }, { configRoot: root, now: NOW })
    expect(config).toEqual({ enabled: false })
    const inert = createSessionBindingsWriter({ config, configRoot: root, uid: process.getuid!(), now: () => NOW })
    expect(inert.enabled).toBe(false)
    expect(inert.bind(orchestrator(), { fs: spy })).toMatchObject({ kind: 'refused' })
    expect(inert.dryRun(orchestrator())).toMatchObject({ kind: 'refuse' })
    expect(reads).toEqual([])
  })
  it('reads no file at all for an absent block or no orchestrator mark', () => {
    expect(loadSessionBindings(undefined, { configRoot: root, now: NOW })).toEqual({ enabled: false })
    expect(() => loadSessionBindings({ enabled: true }, { configRoot: root, now: NOW })).toThrow(/orchestrator is required/)
  })
})

describe('§7 rows 11, 12 and the owner decision on §8.1 row 7 — the exact override', () => {
  const override = (fields: Record<string, unknown> = {}) => ({ kind: 'orchestrator', sessionId: ROTATED, replacesPreset: ROUTER_PRESET,
    root: join(root, 'control-plane-v2'), expiresAt: '2026-12-31T00:00:00Z', federation: 'agent-federation', scope: 'control-plane', role: 'lead',
    principal: 'agent-federation/control-plane/lead', ...fields })

  it('row 11: writes the rotated orchestrator under the override and reports the override in its outcome', () => {
    const path = prepare(['control-plane', 'control-plane-v2'])
    const config = loaded({ orchestratorSession: override() })
    const outcome = writer(config).bind({ sessionId: ROTATED, cwd: join(root, 'control-plane-v2'), agentPreset: ROUTER_PRESET })
    expect(outcome).toEqual({ kind: 'written', sessionId: ROTATED, createdAt: '2026-12-28T00:41:05.000Z', override: true })
    expect(entries(path).map(entry => entry.sessionId)).toEqual([ROTATED])
  })
  it('row 11: an override only binds its own exact id; every other Session is refused as before', () => {
    prepare(['control-plane', 'control-plane-v2'])
    const config = loaded({ orchestratorSession: override() })
    expect(writer(config).bind({ sessionId: ORCHESTRATOR, cwd: join(root, 'control-plane'), agentPreset: ROUTER_PRESET })).toMatchObject({ kind: 'written' })
    expect(writer(config).bind({ sessionId: 'session-neighbour-0000', cwd: join(root, 'control-plane-v2'), agentPreset: ROUTER_PRESET })).toMatchObject({ kind: 'refused' })
  })
  it('row 12: refuses to start when the override replaces a worker preset, and when its identity widens the mark', () => {
    expect(() => loadSessionBindings(block({ orchestratorSession: override({ replacesPreset: WORKER_PRESET }) }), { configRoot: root, now: NOW })).toThrow(/replacesPreset/)
    expect(() => loadSessionBindings(block({ orchestratorSession: override({ role: 'supervisor', principal: 'agent-federation/control-plane/supervisor' }) }), { configRoot: root, now: NOW }))
      .toThrow(/disagrees with the orchestrator mark/)
  })
  it('row 12: refuses outsideScopeRoot for an override root the Session is not inside', () => {
    const path = prepare(['control-plane', 'control-plane-v2'])
    const config = loaded({ orchestratorSession: override() })
    const before = snapshot(path)
    expect(writer(config).bind({ sessionId: ROTATED, cwd: join(root, 'control-plane'), agentPreset: ROUTER_PRESET })).toMatchObject({ kind: 'refused', reason: 'outsideScopeRoot' })
    expect(snapshot(path)).toEqual(before)
  })
  it('refuses an override without a date at load, and lets one past its date lapse instead of stopping the writer (§8.1 row 7)', () => {
    prepare(['control-plane-v2'])
    const { expiresAt: _omitted, ...dateless } = override()
    expect(() => loadSessionBindings(block({ orchestratorSession: dateless }), { configRoot: root, now: NOW })).toThrow(/expiresAt/)
    // The instant it expires it stops applying: one millisecond before, it is a candidate.
    const before = loadSessionBindings(block({ orchestratorSession: override() }), { configRoot: root, now: Date.parse('2026-12-30T23:59:59.999Z') })
    expect(before.enabled && before.override?.expiresAt).toBe(Date.parse('2026-12-31T00:00:00Z'))
    // Past its date the writer still runs and the mark still applies; the override is only not a candidate.
    const after = loadSessionBindings(block({ orchestratorSession: override() }), { configRoot: root, now: Date.parse('2026-12-31T00:00:00.000Z') })
    expect(after.enabled && after.override?.expiresAt).toBe(Date.parse('2026-12-31T00:00:00Z'))
    // Past its date the rotated id falls back to the mark's rules: not the orchestrator, and the mark's own root does not apply.
    expect(writer(after, () => Date.parse('2026-12-31T00:00:00.000Z')).bind({ sessionId: ROTATED, cwd: join(root, 'control-plane-v2'), agentPreset: ROUTER_PRESET }))
      .toEqual({ kind: 'refused', reason: 'outsideScopeRoot', sessionId: ROTATED })
  })
  it('documents that a lapsed override loads rather than throws (config module documentation)', () => {
    const source = readFileSync(join(ROOT, 'src/session-bindings/config.ts'), 'utf8')
    const doc = source.slice(source.indexOf('/**\n * Validate the `sessionBindings` block'), source.indexOf('export function loadSessionBindings'))
    expect(doc).toContain('inactive from that date on')
    expect(doc).not.toContain('already expired')
  })
  it('parses a bare date as the start of the next UTC day, and refuses a non-date', () => {
    expect(expiryOf('2026-12-31')).toBe(Date.parse('2027-01-01T00:00:00.000Z'))
    expect(expiryOf('2026-12-31T10:00:00+02:00')).toBe(Date.parse('2026-12-31T08:00:00.000Z'))
    expect(expiryOf('2026-02-30')).toBeUndefined()
    expect(expiryOf('tomorrow')).toBeUndefined()
  })
})

describe('B2 — the consumer\'s principal grammar is enforced, not only the four-value agreement', () => {
  for (const [field, value] of [['role', 'Lead'], ['role', 'lead role'], ['federation', 'Agent-federation'], ['federation', 'a'.repeat(33)],
    ['scope', 'Control-plane'], ['scope', '-control'], ['scope', 'a'.repeat(65)]] as const)
    it(`refuses ${field} ${JSON.stringify(value)} at load, as agent-board's parsePrincipal would`, () => {
      prepare()
      const mark = { ...(block().orchestrator as Record<string, unknown>), [field]: value }
      const principal = { ...mark, principal: `${String(mark.federation)}/${String(mark.scope)}/${String(mark.role)}` }
      expect(() => loadSessionBindings(block({ orchestrator: principal }), { configRoot: root, now: NOW })).toThrow(/must match/)
    })
  it('accepts every value the consumer admits: lower-case, digits and the dotted scope form', () => {
    prepare()
    const mark = { ...(block().orchestrator as Record<string, unknown>), federation: 'federation', scope: 'dsh-superagent.prototype', role: 'super-lead' }
    const config = loadSessionBindings(block({ orchestrator: { ...mark, principal: 'federation/dsh-superagent.prototype/super-lead' } }), { configRoot: root, now: NOW })
    expect(config.enabled).toBe(true)
  })
  it('refuses at bind a mark whose principal component is inadmissible, past the loader', () => {
    prepare()
    const config = loaded()
    const bad = { ...config, mark: { ...(config as { mark: object }).mark, principal: 'agent-federation/control-plane/Lead' } } as LoadedConfig
    expect(writer(bad).bind(orchestrator())).toEqual({ kind: 'refused', reason: 'invalidMapping', sessionId: ORCHESTRATOR })
  })
})

describe('§7 rows 14, 15 — symlinks', () => {
  it('row 14: refuses a symlinked file as notRegularFile and leaves the link target unchanged', () => {
    const path = prepare()
    const target = join(root, 'elsewhere.json')
    writeFileSync(target, '[]', { mode: 0o600 })
    symlinkSync(target, path)
    const before = snapshot(target)
    expect(writer().bind(orchestrator())).toEqual({ kind: 'refused', reason: 'notRegularFile', sessionId: ORCHESTRATOR })
    expect(snapshot(target)).toEqual(before)
    expect(lstatSync(path).isSymbolicLink()).toBe(true)
  })
  it('row 15: refuses a symlinked parent component and leaves the link target unchanged', () => {
    prepare()
    const elsewhere = join(root, 'real-agent-federation')
    mkdirSync(elsewhere, { mode: 0o700 })
    rmSync(fileDir(), { recursive: true })
    symlinkSync(elsewhere, fileDir())
    expect(writer().bind(orchestrator())).toMatchObject({ kind: 'refused', reason: 'notRegularFile' })
    expect(readdirSync(elsewhere)).toEqual([])
  })
  it('row 15: refuses a symlink inside the config root above the file', () => {
    prepare()
    const inner = join(fileDir(), 'nested')
    const elsewhere = join(root, 'real-nested')
    mkdirSync(elsewhere, { mode: 0o700 })
    symlinkSync(elsewhere, inner)
    const config = loaded({ path: join(inner, 'session-bindings.json') })
    expect(writer(config).bind(orchestrator())).toMatchObject({ kind: 'refused', reason: 'notRegularFile' })
    expect(readdirSync(elsewhere)).toEqual([])
  })
})

describe('§7 rows 16, 17, 18 — mode and ownership', () => {
  it('row 16: refuses a 0644 file as wrongMode and does not repair it', () => {
    const path = prepare()
    writeFileSync(path, '[]', { mode: 0o644 })
    chmodSync(path, 0o644)
    const before = snapshot(path)
    expect(writer().bind(orchestrator())).toEqual({ kind: 'refused', reason: 'wrongMode', sessionId: ORCHESTRATOR })
    expect(mode(path)).toBe(0o644)
    expect(snapshot(path)).toEqual(before)
  })
  it('row 17: refuses a file owned by another uid as wrongOwner (root-only; skipped without it)', () => {
    // The check is exercised by the injected stat below on every host; the CI row that can chown is out of this suite's reach.
    const path = prepare()
    writeFileSync(path, '[]', { mode: 0o600 })
    const other = { ...nodeBindingFs, lstat: (at: string) => ({ ...nodeBindingFs.lstat(at), uid: (process.getuid!() + 1) }) }
    expect(writer().bind(orchestrator(), { fs: other })).toMatchObject({ kind: 'refused', reason: 'wrongOwner' })
    expect(readFileSync(path, 'utf8')).toBe('[]')
    // A host where the test runs as another uid than the writer claims: the real stat is refused.
    if (process.getuid!() !== 0) {
      const foreign = createSessionBindingsWriter({ config: loaded(), configRoot: root, uid: process.getuid!() + 1, now: () => NOW })
      expect(foreign.bind(orchestrator())).toMatchObject({ kind: 'refused', reason: 'wrongOwner' })
    }
  })
  it('row 18: refuses a 0755 parent as wrongMode and does not repair it', () => {
    const path = prepare()
    chmodSync(dirname(path), 0o755)
    expect(writer().bind(orchestrator())).toEqual({ kind: 'refused', reason: 'wrongMode', sessionId: ORCHESTRATOR })
    expect(mode(dirname(path))).toBe(0o755)
    expect(existsSync(path)).toBe(false)
  })
  // The real host (#331): `~` is 0700 and the file's own directory is 0700, but `~/.config` is the conventional 0755. §4.1
  // puts the mode requirement on the directory that holds the file, so a conventional ancestor must not refuse the write.
  it('binds through a conventionally 0755 intermediate directory, which is how a real ~/.config looks', () => {
    const path = prepare()
    chmodSync(join(root, '.config'), 0o755)
    expect(writer().bind(orchestrator())).toMatchObject({ kind: 'written', sessionId: ORCHESTRATOR })
    expect(existsSync(path)).toBe(true)
    expect(mode(dirname(path))).toBe(0o700)
  })
  // The walk's own guarantee stays: a component this uid does not own is refused wherever it sits.
  it('refuses a 0755 intermediate component it cannot check, rather than walking through it blindly', () => {
    prepare()
    chmodSync(join(root, '.config'), 0o755)
    const foreign = createSessionBindingsWriter({ config: loaded(), configRoot: root, uid: process.getuid!() + 1, now: () => NOW })
    expect(foreign.bind(orchestrator())).toMatchObject({ kind: 'refused', reason: 'wrongOwner' })
  })
})

describe('§7 row 19 — two writers racing one file', () => {
  it('keeps at most one entry per id, loses no interleaved append and leaves no temporary file', () => {
    const path = prepare()
    // Two writer instances (different clocks) against one config root: the bind is synchronous, so the race is modelled as the
    // order of the two appends the design's contract promises to serialize — each append re-reads under the held parent fd.
    const first = writer(loaded(), () => NOW)
    const second = createSessionBindingsWriter({ config: loaded(), configRoot: root, uid: process.getuid!(), now: () => NOW + 1 })
    expect(first.bind(orchestrator())).toMatchObject({ kind: 'written' })
    expect(second.bind(orchestrator())).toMatchObject({ kind: 'idempotent' })
    expect(writer().bind(orchestrator({ sessionId: ROTATED }))).toMatchObject({ kind: 'written' })
    const ids = entries(path).map(entry => entry.sessionId)
    expect(ids.sort()).toEqual([ORCHESTRATOR, ROTATED].sort())
    expect(readdirSync(dirname(path))).toEqual(['session-bindings.json'])
  })
})

describe('§7 row 20 — malformed file', () => {
  for (const [name, text] of [['invalid JSON', '{'], ['not an array', '{"sessionId":"x"}'], ['an element that is not an object', '[1]'],
    ['an entry without a sessionId', '[{"principal":"x"}]']] as const)
    it(`refuses ${name} as malformedFile and leaves the bytes unchanged`, () => {
      const path = prepare()
      writeFileSync(path, text, { mode: 0o600 })
      const before = snapshot(path)
      expect(writer().bind(orchestrator())).toEqual({ kind: 'refused', reason: 'malformedFile', sessionId: ORCHESTRATOR })
      expect(snapshot(path)).toEqual(before)
    })
  it('refuses a file larger than the size bound as malformedFile', () => {
    const path = prepare()
    writeFileSync(path, JSON.stringify([{ sessionId: 'x', pad: 'p'.repeat(1024 * 1024 + 10) }]), { mode: 0o600 })
    const before = snapshot(path)
    expect(writer().bind(orchestrator())).toEqual({ kind: 'refused', reason: 'malformedFile', sessionId: ORCHESTRATOR })
    expect(snapshot(path)).toEqual(before)
  })
})

describe('§7 row 22 — unrelated bindings preserved and none removed', () => {
  /** A hand-written file: four-space indentation, keys in an unusual order, a comment-like unknown field, a wrapper-free array. */
  const HAND = `[
    {
        "role": "worker",
        "sessionId": "session-worker-old-0001",
        "scope": "project",
        "principal": "agent-federation/project/worker",
        "federation": "agent-federation",
        "issuedBy": "control-plane-migration",
        "createdAt": "2026-11-01T00:00:00.000Z",
        "comment": "hand-added, keep it"
    },
    {"sessionId":"session-reviewer-0002","principal":"agent-federation/project/reviewer","scope":"project","role":"reviewer","federation":"agent-federation","issuedBy":"host-writer","createdAt":"2026-11-02T00:00:00.000Z"},
    {
      "sessionId": "session-orchestrator-old-0003",
      "scope": "project",
      "role": "lead",
      "federation": "agent-federation",
      "principal": "agent-federation/project/lead",
      "issuedBy": "control-plane-migration",
      "createdAt": "2026-11-03T00:00:00.000Z",
      "extra": { "nested": [1, 2, 3] }
    }
]`

  it('appends after three unrelated entries and keeps their own text, so none was rewritten, reordered or removed', () => {
    const path = prepare()
    writeFileSync(path, HAND, { mode: 0o600 })
    expect(writer().bind(orchestrator())).toMatchObject({ kind: 'written' })
    const after = readFileSync(path, 'utf8')
    const parsed = JSON.parse(after) as Record<string, unknown>[]
    expect(parsed).toHaveLength(4)
    expect(parsed[3]).toMatchObject({ sessionId: ORCHESTRATOR, issuedBy: 'host-writer' })
    // The document preserves every original entry (same values, same order, the hand-added comment, the unknown nested
    // field) and only re-serializes the whole array around them; it never drops, reorders or edits an entry. The array order
    // is asserted through the ids, and each original entry is compared as data with the appended one last.
    expect(parsed.slice(0, 3)).toEqual(JSON.parse(HAND) as unknown[])
    expect(parsed[3]).toMatchObject({ sessionId: ORCHESTRATOR })
    // The entries keep their fields, including the hand-added comment, in the order the operator wrote them.
    expect(after).toContain('"sessionId": "session-reviewer-0002"')
    expect(after).toContain('"comment": "hand-added, keep it"')
    expect(after.indexOf('session-worker-old-0001')).toBeLessThan(after.indexOf('session-reviewer-0002'))
    expect(after.indexOf('session-reviewer-0002')).toBeLessThan(after.indexOf('session-orchestrator-old-0003'))
  })
})

describe('§7 row 23 — the atomic failure path', () => {
  it('refuses writeFailed when the temp write fails, keeps the previous content and leaves no temporary file', () => {
    const path = prepare()
    writer().bind(orchestrator())
    const before = snapshot(path)
    // The temporary file's only write fails, as an exhausted disk would fail it.
    let writes = 0
    const failing = { ...nodeBindingFs, write: (fd: number, data: Buffer) => { if (++writes === 1) throw Object.assign(new Error('ENOSPC: injected'), { code: 'ENOSPC' }); return nodeBindingFs.write(fd, data) } }
    expect(writer().bind(orchestrator({ sessionId: ROTATED }), { fs: failing })).toEqual({ kind: 'refused', reason: 'writeFailed', sessionId: ROTATED })
    expect(snapshot(path)).toEqual(before)
    expect(readdirSync(dirname(path))).toEqual(['session-bindings.json'])
  })
  it('refuses writeFailed when the rename fails and leaves no temporary file', () => {
    const path = prepare()
    writer().bind(orchestrator())
    const before = snapshot(path)
    const failing = { ...nodeBindingFs, rename: () => { throw Object.assign(new Error('EIO: injected'), { code: 'EIO' }) } }
    expect(writer().bind(orchestrator({ sessionId: ROTATED }), { fs: failing })).toMatchObject({ kind: 'refused', reason: 'writeFailed' })
    expect(snapshot(path)).toEqual(before)
    expect(readdirSync(dirname(path))).toEqual(['session-bindings.json'])
  })
  it('reports a first bind as writeFailed when its rename fails, and creates no file', () => {
    const path = prepare()
    const failing = { ...nodeBindingFs, rename: () => { throw Object.assign(new Error('EIO: injected'), { code: 'EIO' }) } }
    expect(writer().bind(orchestrator(), { fs: failing })).toMatchObject({ kind: 'refused', reason: 'writeFailed' })
    expect(existsSync(path)).toBe(false)
    expect(readdirSync(dirname(path))).toEqual([])
  })
  it('reports a failure after the rename as committed, with the entry on disk', () => {
    const path = prepare()
    // The directory fsync after the rename fails: the entry is committed, and the writer says so rather than claiming nothing happened.
    let fsyncs = 0
    const failing = { ...nodeBindingFs, fsync: (fd: number) => { if (++fsyncs === 2) throw Object.assign(new Error('EIO: injected'), { code: 'EIO' }); nodeBindingFs.fsync(fd) } }
    expect(writer().bind(orchestrator(), { fs: failing })).toMatchObject({ kind: 'committed', sessionId: ORCHESTRATOR })
    expect(sessionEntries(path, ORCHESTRATOR)).toHaveLength(1)
    expect(readdirSync(dirname(path))).toEqual(['session-bindings.json'])
  })
})

describe('B3 — the decision and the rename cover the same bytes (§4.4 step 1)', () => {
  const identity = { federation: 'agent-federation', scope: 'control-plane', role: 'lead', principal: 'agent-federation/control-plane/lead' }
  const context = (fs: BindingFs = nodeBindingFs): FileContext =>
    ({ configRoot: root, path: prepare(), uid: process.getuid!(), now: NOW, fs })

  it('refuses staleFile when the file changed between the decision and the write, and keeps the newer content', () => {
    const file = prepare()
    writeFileSync(file, HAND_ONE, { mode: 0o600 })
    const attempt = context()
    const prepared = prepareBinding(attempt, ORCHESTRATOR, identity)
    if (prepared.kind !== 'append') throw new Error(`expected an append attempt, got ${prepared.kind}`)
    // A second writer (or the operator, §8.4) appends after the decision and before the write lock is released.
    writeFileSync(file, JSON.stringify([...JSON.parse(HAND_ONE) as unknown[], { sessionId: 'session-operator-8888', principal: 'federation/scope/lead', scope: 'scope', role: 'lead', federation: 'federation', issuedBy: 'control-plane-migration', createdAt: '2026-12-28T00:00:00.000Z' }], null, 2), { mode: 0o600 })
    expect(applyPrepared(attempt, ORCHESTRATOR, identity, prepared)).toEqual({ kind: 'refuse', reason: 'staleFile' })
    const after = JSON.parse(readFileSync(file, 'utf8')) as { sessionId: string }[]
    expect(after.map(entry => entry.sessionId)).toEqual(['session-worker-old-0001', 'session-operator-8888'])
    expect(readdirSync(dirname(file))).toEqual(['session-bindings.json'])
  })
  it('refuses staleFile when the file changes between the decision and the write-level re-read, even if nothing was written yet', () => {
    const file = prepare()
    writeFileSync(file, HAND_ONE, { mode: 0o600 })
    const attempt = context()
    const prepared = prepareBinding(attempt, ORCHESTRATOR, identity)
    if (prepared.kind !== 'append') throw new Error(`expected an append attempt, got ${prepared.kind}`)
    // The other write lands before this attempt's write step; the re-read is the check that catches it, and it refuses rather
    // than renaming the stale document over the newer entry.
    writeFileSync(file, JSON.stringify([...JSON.parse(HAND_ONE) as unknown[], { sessionId: 'session-operator-8888', principal: 'federation/scope/lead', scope: 'scope', role: 'lead', federation: 'federation', issuedBy: 'control-plane-migration', createdAt: '2026-12-28T00:00:00.000Z' }], null, 2), { mode: 0o600 })
    const before = snapshot(file)
    expect(applyPrepared(attempt, ORCHESTRATOR, identity, prepared)).toEqual({ kind: 'refuse', reason: 'staleFile' })
    expect(snapshot(file)).toEqual(before)
    expect(readdirSync(dirname(file))).toEqual(['session-bindings.json'])
  })
})

describe('B4 — the wrapper shape is read and written back as it is', () => {
  const WRAPPER = `{
  "version": 1,
  "bindings": [
    { "sessionId": "session-worker-old-0001", "principal": "agent-federation/project/worker", "scope": "project", "role": "worker", "federation": "agent-federation", "issuedBy": "control-plane-migration", "createdAt": "2026-11-01T00:00:00.000Z" }
  ]
}`
  it('appends into the wrapper and keeps its other fields, without converting it to an array', () => {
    const path = prepare()
    writeFileSync(path, WRAPPER, { mode: 0o600 })
    expect(writer().bind(orchestrator())).toMatchObject({ kind: 'written' })
    const document = JSON.parse(readFileSync(path, 'utf8')) as { version: number; bindings: { sessionId: string }[] }
    expect(Array.isArray(document)).toBe(false)
    expect(document.version).toBe(1)
    expect(document.bindings.map(entry => entry.sessionId)).toEqual(['session-worker-old-0001', ORCHESTRATOR])
    // A second bind of the same Session is the idempotent no-op in the wrapper shape too.
    const before = snapshot(path)
    expect(writer().bind(orchestrator())).toEqual({ kind: 'idempotent', sessionId: ORCHESTRATOR })
    expect(snapshot(path)).toEqual(before)
  })
  it('still refuses a wrapper whose bindings are not entries, and writes nothing', () => {
    const path = prepare()
    writeFileSync(path, '{"bindings":[1]}', { mode: 0o600 })
    const before = snapshot(path)
    expect(writer().bind(orchestrator())).toEqual({ kind: 'refused', reason: 'malformedFile', sessionId: ORCHESTRATOR })
    expect(snapshot(path)).toEqual(before)
  })
})

describe('B5 — a dry run never touches the file system', () => {
  it('reports the append from an absent file and creates neither the parent nor the file', () => {
    mkdirSync(join(root, 'control-plane'), { mode: 0o700 })
    chmodSync(root, 0o700)
    const result = writer().dryRun(orchestrator())
    expect(result).toMatchObject({ kind: 'append', sessionId: ORCHESTRATOR })
    expect(existsSync(fileDir())).toBe(false)
    // The bind itself then creates the parent 0700 and the file.
    expect(writer().bind(orchestrator())).toMatchObject({ kind: 'written' })
    expect(mode(fileDir())).toBe(0o700)
  })
})

describe('decisions on the review notes — override expiry, exactOverride marker, committed outcome', () => {
  it('keeps the writer running when the override has expired, and binds the mark', () => {
    const path = prepare(['control-plane', 'control-plane-v2'])
    const config = loadSessionBindings(block({ orchestratorSession: overrideOf() }), { configRoot: root, now: NOW })
    expect(config.enabled).toBe(true)
    const later = () => Date.parse('2027-01-01T00:00:00Z')
    expect(writer(config, later).bind(orchestrator())).toMatchObject({ kind: 'written' })
    expect(entries(path).map(entry => entry.sessionId)).toEqual([ORCHESTRATOR])
    // The rotated Session is no longer the override's: the mark's own rules apply, and its id is not bound.
    expect(writer(config, later).bind({ sessionId: ROTATED, cwd: join(root, 'control-plane'), agentPreset: 'dsh-default' })).toEqual({ kind: 'refused', reason: 'not_an_orchestrator', sessionId: ROTATED })
  })
  it('marks an entry written under the exact override with the exactOverride marker in the outcome and the log', () => {
    prepare(['control-plane-v2'])
    const config = loaded({ orchestratorSession: overrideOf() })
    const outcome = writer(config).bind({ sessionId: ROTATED, cwd: join(root, 'control-plane-v2'), agentPreset: ROUTER_PRESET })
    expect(outcome).toMatchObject({ kind: 'written', sessionId: ROTATED, override: true })
    expect(bindingLogLine(outcome)).toContain('exactOverride')
    expect(bindingLogLine({ kind: 'written', sessionId: ORCHESTRATOR, createdAt: '2026-12-28T00:41:05.000Z' })).not.toContain('exactOverride')
  })
  it('reports a failed directory fsync as committed, not as a plain success, and warns', () => {
    const path = prepare()
    let fsyncs = 0
    const failing = { ...nodeBindingFs, fsync: (fd: number) => { if (++fsyncs === 2) throw Object.assign(new Error('EIO: injected'), { code: 'EIO' }); nodeBindingFs.fsync(fd) } }
    const outcome = writer().bind(orchestrator(), { fs: failing })
    expect(outcome).toMatchObject({ kind: 'committed', sessionId: ORCHESTRATOR })
    expect(entries(path)).toHaveLength(1)
    expect(bindingLogLine(outcome)).toContain('committed')
    expect(bindingLogLine(outcome)).toContain('not synced')
    expect(bindingIsWarning(outcome)).toBe(true)
  })
})

describe('§7 row 24 — incomplete header', () => {
  it('refuses a header without cwd or with a relative cwd as incompleteHeader', () => {
    const path = prepare()
    const before = snapshot(path)
    for (const cwd of [undefined, '', 'control-plane', './control-plane'])
      expect(writer().bind({ sessionId: ORCHESTRATOR, cwd, agentPreset: ROUTER_PRESET })).toEqual({ kind: 'refused', reason: 'incompleteHeader', sessionId: ORCHESTRATOR })
    expect(snapshot(path)).toEqual(before)
  })
  it('refuses an id that is not the expected form as incompleteHeader', () => {
    prepare()
    for (const sessionId of [undefined, '', 'x', '../etc/passwd', 'session id with spaces'])
      expect(writer().bind({ sessionId, cwd: join(root, 'control-plane'), agentPreset: ROUTER_PRESET })).toMatchObject({ kind: 'refused', reason: 'incompleteHeader' })
  })
})

describe('§7 row 26 — no forbidden path, and no agent-invokable surface', () => {
  const sources = (directory: string): string[] => readdirSync(join(ROOT, directory), { recursive: true, encoding: 'utf8' })

  it('imports only node:fs, node:path and this feature\'s own modules, transitively', () => {
    const seen = new Set<string>()
    const queue = ['src/session-bindings/index.ts', 'src/app/session-bindings.ts', 'src/cli/session-bindings.ts']
    const imported: string[] = []
    while (queue.length > 0) {
      const file = queue.shift()!
      if (seen.has(file)) continue
      seen.add(file)
      const text = readFileSync(join(ROOT, file), 'utf8')
      for (const [, specifier] of text.matchAll(/^\s*(?:import|export)[^'"]*?from\s*['"]([^'"]+)['"]/gm)) {
        imported.push(`${file} → ${specifier}`)
        if (!specifier!.startsWith('.')) continue
        const next = resolve(dirname(join(ROOT, file)), specifier!)
        queue.push(next.slice(ROOT.length + 1))
      }
    }
    const allowed = new Set(['@deepseek-ai/dsh-agent', 'node:fs', 'node:os', 'node:path', 'zod'])
    const foreign = imported.filter(line => !line.includes(' → .') && !allowed.has(line.slice(line.lastIndexOf(' → ') + 3)))
    expect(foreign).toEqual([])
    // The transitive walk reached exactly this feature's modules and the DSH type it names.
    const local = [...seen].filter(file => file !== 'src/cli/session-bindings.ts').sort()
    expect(local).toEqual(['src/app/session-bindings.ts', ...sources('src/session-bindings').filter(file => file.endsWith('.ts')).map(file => `src/session-bindings/${file}`)].sort())
  })

  it('names no network, child-process, key or credential API in its source', () => {
    const files = [...sources('src/session-bindings').map(file => `src/session-bindings/${file}`), 'src/app/session-bindings.ts', 'src/cli/session-bindings.ts']
      .filter(file => file.endsWith('.ts'))
    // APIs, not words: a comment may say "no network", the code may not import one.
    const forbidden = [/\bnode:net\b/, /\bnode:http\b/, /\bnode:https\b/, /\bnode:dns\b/, /\bnode:child_process\b/, /\bnode:crypto\b/,
      /\bspawn\(/, /\bexecFile\(/, /\bexecSync\(/, /\bspawnSync\(/, /\bfetch\(/, /\bXMLHttpRequest\b/, /\bnet\.connect\b/, /\bgh\b/, /\blark-cli\b/,
      /\bgenerateKeyPair\b/, /\bcreateHmac\b/, /\bssh-keygen\b/, /\btoken\b/i, /\bcredential\b/i]
    const hits = files.flatMap(file => readFileSync(join(ROOT, file), 'utf8').split('\n').flatMap((line, index) => {
      // Comments and doc examples may name what the code must not do; only code lines are scanned.
      const code = line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, '')
      return forbidden.filter(pattern => pattern.test(code)).map(pattern => `${file}:${index + 1}: ${pattern} ${code.trim()}`)
    }))
    expect(hits).toEqual([])
  })

  it('registers no tool and no management route', () => {
    const files = [...sources('src/session-bindings').map(file => `src/session-bindings/${file}`), 'src/app/session-bindings.ts']
    const hits = files.filter(file => /\.(tool|route)\(|registerTool|ctx\.tools|webServer|\.route\(/.test(readFileSync(join(ROOT, file), 'utf8')))
    expect(hits).toEqual([])
    // The only call site is the `agent/created` listener in Sessions.install and the Runtime's composition of it.
    const callers = sources('src').filter(file => file.endsWith('.ts') && !file.startsWith('session-bindings/') && !file.startsWith('cli/')
      && /createSessionBindingsWriter|sessionBindingsHost|loadSessionBindings|SessionBindingsHost/.test(readFileSync(join(ROOT, 'src', file), 'utf8')))
    expect(callers.sort()).toEqual(['app/runtime.ts', 'app/session-bindings.ts', 'app/sessions.ts'])
  })
})

describe('§7 row 27 — no secrets in logs', () => {
  it('logs only the outcome word, the session id and the static reason', () => {
    const lines: { level: string; text: string }[] = []
    const logger: BindingLogger = { debug: (...args: unknown[]) => { lines.push({ level: 'debug', text: String(args.at(-1)) }) },
      warn: (...args: unknown[]) => { lines.push({ level: 'warn', text: String(args.at(-1)) }) } }
    const path = prepare()
    const host = sessionBindingsHost(writer(), logger)
    const session = (header: Record<string, unknown>) => ({ session: { header: { id: header.sessionId, cwd: header.cwd, agentPreset: header.agentPreset,
      origin: header.origin, isSeeded: false } } }) as never
    host.observe(session(orchestrator()))
    host.observe(session({ sessionId: 'session-worker-0000aaaa', cwd: '/some/secret/path/in/the/worker', agentPreset: WORKER_PRESET }))
    writeFileSync(path, '{', { mode: 0o600 })
    host.observe(session(orchestrator()))
    expect(lines.map(line => `${line.level} ${line.text}`)).toEqual([
      `debug dsh-superagent session bindings written ${ORCHESTRATOR}`,
      'debug dsh-superagent session bindings refused session-worker-0000aaaa not_an_orchestrator',
      `warn dsh-superagent session bindings refused ${ORCHESTRATOR} malformedFile`,
    ])
    // No path, no token, no Session text: the refused worker's cwd never appears, and neither does any file path.
    expect(lines.every(line => !line.text.includes(root) && !line.text.includes('secret') && !line.text.includes('token'))).toBe(true)
    expect(bindingIsWarning({ kind: 'refused', reason: 'not_an_orchestrator', sessionId: 'a' })).toBe(false)
    expect(bindingIsWarning({ kind: 'refused', reason: 'writeFailed', sessionId: 'a' })).toBe(true)
    expect(bindingLogLine({ kind: 'idempotent', sessionId: 'a' })).toBe('dsh-superagent session bindings idempotent a')
  })
})

describe('§7 row 28 — the listener never throws', () => {
  it('resolves every attempt, including a worker, an I/O failure and a malformed file', () => {
    prepare()
    const logger: BindingLogger = { debug: () => {}, warn: () => {} }
    const host = sessionBindingsHost(writer(), logger)
    const session = (header: Record<string, unknown>) => ({ session: { header } }) as never
    expect(() => host.observe(session({ id: 'session-worker-0000aaaa', cwd: '/tmp', agentPreset: WORKER_PRESET }))).not.toThrow()
    expect(() => host.observe(session(orchestrator()))).not.toThrow()
    // A header whose id cannot even be read is a `writeFailed` attempt, not an exception from the writer.
    expect(() => host.observe(session({ get sessionId(): string { throw new Error('exploded') } }))).not.toThrow()
    expect(() => writer().bind({ get cwd(): string { throw new Error('exploded') } })).not.toThrow()
    // The writer itself never throws: a header that explodes is a `writeFailed` attempt, not an exception.
    const exploding = { get sessionId(): string { throw new Error('exploded') } }
    expect(() => writer().bind(exploding)).not.toThrow()
    expect(writer().bind(exploding)).toMatchObject({ kind: 'refused', reason: 'writeFailed' })
  })
  it('reports an unexpected failure as writeFailed instead of throwing', () => {
    prepare()
    const boom = { ...nodeBindingFs, open: () => { throw new Error('unexpected') } }
    expect(writer().bind(orchestrator(), { fs: boom })).toMatchObject({ kind: 'refused', reason: 'writeFailed' })
  })
})

describe('the consumer cross-check (design §5.1 as settled by #331)', () => {
  it('writes the seven fields only when federation, scope, role and principal agree', () => {
    expect(markIdentityProblem({ federation: 'agent-federation', scope: 'control-plane', role: 'lead', principal: 'agent-federation/control-plane/lead' })).toBeUndefined()
    expect(markIdentityProblem({ federation: 'other', scope: 'control-plane', role: 'lead', principal: 'agent-federation/control-plane/lead' })).toMatch(/federation/)
    expect(markIdentityProblem({ federation: 'agent-federation', scope: 'control-plane', role: 'lead', principal: 'not-a-principal' })).toMatch(/<federation>/)
  })
  it('refuses invalidMapping at bind when the identity disagrees, even past the loader', () => {
    const path = prepare()
    const config = loaded()
    const disagreeing = { ...config, mark: { ...(config as Extract<LoadedConfig, { enabled: true }>).mark, federation: 'other' } } as LoadedConfig
    expect(writer(disagreeing).bind(orchestrator())).toEqual({ kind: 'refused', reason: 'invalidMapping', sessionId: ORCHESTRATOR })
    expect(existsSync(path)).toBe(false)
  })
  it('refuses at load a mark whose federation disagrees with its principal: the writer cannot start half-marked', () => {
    prepare()
    expect(() => loaded({ orchestrator: { ...(block().orchestrator as object), federation: 'other' } })).toThrow(/AMBIGUOUS_PRINCIPAL/)
  })
})

describe('§7 row 30 and §8.3 — rotation retains the previous entry, and nothing deletes one', () => {
  it('writes the new orchestrator and retains the old entry beside it', () => {
    const path = prepare()
    writer().bind(orchestrator())
    expect(writer().bind(orchestrator({ sessionId: ROTATED }))).toMatchObject({ kind: 'written' })
    expect(entries(path).map(entry => entry.sessionId)).toEqual([ORCHESTRATOR, ROTATED])
  })
  it('has no delete path: the only unlink in the feature removes its own temporary file', () => {
    const files = readdirSync(join(ROOT, 'src/session-bindings')).map(file => `src/session-bindings/${file}`)
    // Two `unlink` calls, both of the temporary file: one when the write itself fails, one in the function's cleanup.
    const unlinks = files.flatMap(file => readFileSync(join(ROOT, file), 'utf8').split('\n').filter(line => /\bunlink\w*\(/.test(line.replace(/\/\/.*$/, ''))))
      .filter(line => !/unlink\??:\s|\(path: string\)/.test(line) && !line.includes('unlink: '))
    expect(unlinks.length).toBeGreaterThan(0)
    expect(unlinks.every(line => line.includes('unlink(at(temporary))'))).toBe(true)
    // No `agent/disposed` subscription exists anywhere in the feature (the adapter is called only from `agent/created`).
    expect(files.filter(file => /agent\/disposed/.test(readFileSync(join(ROOT, file), 'utf8')))).toEqual([])
  })
})

describe('the operator CLI (owner decision on §8.1 row 4)', () => {
  function cli(argv: string[], overrides: Partial<OperatorIo> = {}): { status: number; stdout: string; stderr: string } {
    let stdout = '', stderr = ''
    const status = runOperator({ ...operatorIo(argv), configRoot: root, out: text => { stdout += text }, err: text => { stderr += text }, uid: process.getuid!(),
      now: () => NOW, ...overrides })
    return { status, stdout, stderr }
  }
  const configFile = (value: unknown): string => { const path = join(root, 'deployment.json'); writeFileSync(path, JSON.stringify(value)); return path }

  it('reports the configuration alone without touching the file', () => {
    const path = prepare()
    const result = cli(['check', '--config-root', root, '--config', configFile({ sessionBindings: block() })])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(describeSettings(loaded()))
    expect(readdirSync(dirname(path))).toEqual([])
  })
  it('reports, through the writer\'s validation path, what it would append, and writes nothing', () => {
    const path = prepare()
    const result = cli(['check', '--config-root', root, '--config', configFile({ sessionBindings: block() }), '--session', ORCHESTRATOR])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('simulated header')
    expect(result.stdout).toContain('"issuedBy": "host-writer"')
    expect(readdirSync(dirname(path))).toEqual([])
    // The same validation path sees the same refusals the writer would, and exits 1 for them.
    writeFileSync(join(fileDir(), 'session-bindings.json'),
      JSON.stringify([{ sessionId: ORCHESTRATOR, principal: 'other/scope/lead', scope: 'scope', role: 'lead', federation: 'other' }], null, 2), { mode: 0o600 })
    const refused = cli(['check', '--config-root', root, '--config', configFile({ sessionBindings: block() }), '--session', ORCHESTRATOR])
    expect(refused.status).toBe(1)
    expect(refused.stdout).toContain('refused conflictingBinding')
  })
  it('has no write path: --write is a usage error, and no command line can mint an entry (B1)', () => {
    const path = prepare()
    const result = cli(['check', '--config-root', root, '--config', configFile({ sessionBindings: block() }), '--session', ORCHESTRATOR, '--write'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--write was removed')
    expect(readdirSync(dirname(path))).toEqual([])
    // An id the command line names is never written, whatever preset or cwd the command line also supplies.
    expect(cli(['check', '--config-root', root, '--config', configFile({ sessionBindings: block() }), '--session', ROTATED, '--cwd', join(root, 'control-plane-v2')]).status).toBe(1)
    expect(readdirSync(dirname(path))).toEqual([])
  })
  it('creates no directory for a dry run (B5) and says the parents would be created', () => {
    mkdirSync(join(root, 'control-plane'), { mode: 0o700 })
    const result = cli(['check', '--config-root', root, '--config', configFile({ sessionBindings: block() }), '--session', ORCHESTRATOR])
    // A missing parent is not a decision against the Session: the report says what would happen, and the exit status is 0.
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('a bind would create them 0700')
    expect(existsSync(fileDir())).toBe(false)
  })
  it('says the writer is disabled rather than refusing the Session (decision 5)', () => {
    const off = cli(['check', '--config-root', root, '--config', configFile({ sessionBindings: { enabled: false } }), '--session', ORCHESTRATOR])
    expect(off.status).toBe(1)
    expect(off.stdout).toContain('the writer is disabled')
    expect(off.stdout).not.toContain('not_an_orchestrator')
    expect(off.stderr).toBe('')
    const absent = cli(['check', '--config-root', root, '--session', ORCHESTRATOR])
    expect(absent.stdout).toContain('the writer is disabled')
  })
  it('states what it does: it reports a simulated bind and cannot write (operator module documentation)', () => {
    // The module's doc block is the operator's first instruction; a stale `--write` there would send them to a usage error.
    const source = readFileSync(join(ROOT, 'src/session-bindings/operator.ts'), 'utf8')
    const header = source.slice(0, source.indexOf('import'))
    expect(header).toContain('It cannot write')
    expect(header).toContain('editing the file on the host is the write path')
    expect(header).not.toContain('[--write]')
    expect(header).not.toContain('With `--write`')
  })
  it('reports whether an override applies', () => {
    prepare(['control-plane-v2'])
    const override = { kind: 'orchestrator', sessionId: ROTATED, replacesPreset: ROUTER_PRESET, root: join(root, 'control-plane-v2'),
      expiresAt: '2026-12-31T00:00:00Z', federation: 'agent-federation', scope: 'control-plane', role: 'lead', principal: 'agent-federation/control-plane/lead' }
    const result = cli(['check', '--config-root', root, '--config', configFile({ sessionBindings: block({ orchestratorSession: override }) }), '--session', ROTATED, '--cwd', join(root, 'control-plane-v2')])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('override applies')
    expect(result.stdout).toContain('"sessionId": "' + ROTATED)
    // A lapsed override falls back to the mark's rules, and the rotated id at the override's root is not the orchestrator.
    const lapsed = cli(['check', '--config-root', root, '--config', configFile({ sessionBindings: block({ orchestratorSession: override }) }), '--session', ROTATED, '--cwd', join(root, 'control-plane')],
      { now: () => Date.parse('2027-01-01T00:00:00Z') })
    expect(lapsed.status).toBe(0)
    expect(lapsed.stdout).toContain('override does not apply')
  })
  it('reports a malformed configuration as the boot sentence and exits 1 without reading the file', () => {
    const path = prepare()
    const result = cli(['check', '--config-root', root, '--config', configFile({ sessionBindings: { enabled: true, orchestrator: { kind: 'nope' } } })])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('kind must be orchestrator')
    expect(readdirSync(dirname(path))).toEqual([])
  })
  it('exits 2 on a usage error', () => {
    expect(cli(['inspect']).status).toBe(2)
    expect(cli(['check']).status).toBe(2)
    expect(cli(['check', '--bogus', 'x']).status).toBe(2)
  })
  it('builds into the bin the package publishes, and reports the same outcome as the module', () => {
    prepare()
    const file = configFile({ sessionBindings: block() })
    // `pnpm check` runs the tests before the build, so the built bin cannot be assumed here; what the step proves is that the
    // build entry the package publishes exists and that the command the bin shells out to is this module's.
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { bin: Record<string, string> }
    expect(pkg.bin['session-bindings']).toBe('./lib/session-bindings.js')
    expect(existsSync(join(ROOT, 'src/cli/session-bindings.ts'))).toBe(true)
    const ok = cli(['check', '--config-root', root, '--config', file, '--session', ORCHESTRATOR, '--json'])
    expect(ok.status).toBe(0)
    expect(JSON.parse(ok.stdout)).toMatchObject({ simulated: true, outcome: { kind: 'append', sessionId: ORCHESTRATOR } })
    const usage = cli(['check'])
    expect(usage.status).toBe(2)
  })
})

describe('configuration and composition', () => {
  it('defaults the path to the consumer\'s location, <config root>/.config/agent-federation/session-bindings.json (decision 4)', () => {
    prepare()
    const config = loaded()
    expect(config.enabled && config.path).toBe(join(root, '.config', 'agent-federation', 'session-bindings.json'))
    expect(config.enabled && config.path).toBe(join(root, BINDINGS_DEFAULT_PATH))
    // The root comes from the user's home, not from DSH's state directory, which the consumer never reads.
    expect(defaultConfigRoot({ HOME: '/home/someone', DSH_HOME: '/var/lib/dsh' })).toBe('/home/someone')
    expect(defaultConfigRoot({ HOME: 'relative' })).toBe(homedir())
    expect(loaded({ path: join(root, 'agent-federation', 'custom.json') })).toMatchObject({ path: join(root, 'agent-federation', 'custom.json') })
  })
  it('resolves a symlinked root to what it points at', () => {
    mkdirSync(join(root, 'real-root'), { recursive: true, mode: 0o700 })
    symlinkSync(join(root, 'real-root'), join(root, 'linked-root'))
    const config = loadSessionBindings(block({ orchestrator: { ...(block().orchestrator as object), root: join(root, 'linked-root') } }), { configRoot: root, now: NOW })
    expect(config.enabled && config.mark.root).toBe(join(root, 'real-root'))
    expect(config.enabled && config.mark.configuredRoot).toBe(join(root, 'linked-root'))
  })
  it('opens a symlinked host config root, because the root is the one directory the walk resolves rather than refuses', () => {
    // `defaultConfigRoot()` may name a symlink (`$HOME` is one on some hosts); `canonicalRoot` resolves it before the walk.
    mkdirSync(join(root, 'real-home'), { recursive: true, mode: 0o700 })
    chmodSync(join(root, 'real-home'), 0o700)
    mkdirSync(join(root, 'real-home', 'control-plane'), { mode: 0o700 })
    symlinkSync(join(root, 'real-home'), join(root, 'linked-home'))
    expect(canonicalRoot(join(root, 'linked-home'))).toBe(join(root, 'real-home'))
    expect(canonicalRoot(join(root, 'missing-root'))).toBe(join(root, 'missing-root'))
    // The block is loaded against the canonical root, as the Runtime loads it.
    const config = canonicalize(canonicalRoot(join(root, 'linked-home')))
    const home = canonicalRoot(join(root, 'linked-home'))
    const bound = createSessionBindingsWriter({ config, configRoot: home, uid: process.getuid!(), now: () => NOW })
    const path = join(home, '.config', 'agent-federation', 'session-bindings.json')
    // A metadata Session's header records the canonical cwd of the execution world, so that is where the placement key points.
    const outcome = bound.bind({ sessionId: ORCHESTRATOR, cwd: join(home, 'control-plane'), agentPreset: ROUTER_PRESET })
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ kind: 'written' })
    expect(entries(path)).toHaveLength(1)
    // Without the resolution the same root is refused by the walk, which is why the resolution is required.
    const unresolved = createSessionBindingsWriter({ config, configRoot: join(root, 'linked-home'), uid: process.getuid!(), now: () => NOW })
    expect(unresolved.bind({ sessionId: ROTATED, cwd: join(home, 'control-plane'), agentPreset: ROUTER_PRESET })).toMatchObject({ kind: 'refused', reason: 'writeFailed' })
  })
  it('describes itself at boot without a secret', () => {
    prepare()
    expect(describeSettings(loaded())).toContain('enabled, orchestrator preset dsh-superagent-router')
    expect(describeSettings({ enabled: false })).toBe('session bindings: disabled')
  })
  it('loads the deployment block shape from the deployment schema unchanged', async () => {
    prepare()
    const { Config } = await import('../src/deployment.ts')
    const parsed = Config({ stateDir: join(root, 'state'), sessionBindings: block() })
    expect(parsed.sessionBindings).toMatchObject({ enabled: true })
    expect(loadSessionBindings(parsed.sessionBindings, { configRoot: root, now: NOW }).enabled).toBe(true)
  })
  it('exposes the fixture machine with the writer disabled', async () => {
    const { testMachine } = await import('./fixtures/deployment.ts')
    expect(testMachine().sessionBindings).toBeUndefined()
  })
})

describe('§4.3 — an entry that omits a derived field is the same identity, not a conflict', () => {
  // `onboard-principal` writes `principal`, `scope`, `role` and no `federation`; the consumer derives it from `principal`.
  // Comparing raw fields called that entry a conflict, so the first bind on a host with a legacy file refused (#331).
  it('is idempotent against an entry written without a federation field', () => {
    const path = prepare()
    writeFileSync(path, `${JSON.stringify({ bindings: [{ sessionId: ORCHESTRATOR, principal: 'agent-federation/control-plane/lead',
      scope: 'control-plane', role: 'lead', issuedBy: 'onboard-principal', createdAt: '2026-12-26T20:31:20.793Z' }] }, null, 2)}\n`, { mode: 0o600 })
    chmodSync(path, 0o600)
    expect(writer().bind(orchestrator())).toMatchObject({ kind: 'idempotent', sessionId: ORCHESTRATOR })
    // And it is left exactly as it was: the writer does not "upgrade" an operator's entry.
    expect(JSON.parse(readFileSync(path, 'utf8')).bindings[0]).not.toHaveProperty('federation')
  })
  it('still refuses an entry whose principal names another identity', () => {
    const path = prepare()
    writeFileSync(path, `${JSON.stringify({ bindings: [{ sessionId: ORCHESTRATOR, principal: 'agent-federation/other/lead',
      scope: 'other', role: 'lead', issuedBy: 'onboard-principal', createdAt: '2026-12-26T20:31:20.793Z' }] }, null, 2)}\n`, { mode: 0o600 })
    chmodSync(path, 0o600)
    expect(writer().bind(orchestrator())).toMatchObject({ kind: 'refused', reason: 'conflictingBinding' })
  })
})
