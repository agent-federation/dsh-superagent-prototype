import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DeploymentDescriptor } from '../src/app/diagnostics/cutover.ts'
import {
  HarnessEvidenceError, M1_HARNESS_PROBES, readHarnessEvidence, runM1Harness, writeHarnessEvidence,
  type HarnessExecutionContext, type HarnessProbe, type WorkerHarnessRunner,
} from '../src/app/diagnostics/harness.ts'
import { socketDir, tempRoot } from './fixtures/tmp.ts'

const NOW = '2026-12-20T00:00:00.000Z'
const deployment: DeploymentDescriptor = {
  instanceId: 'instance-1', hostIdentity: 'host-1', stateDir: '/host/state', dshProfile: 'profile', dshVersion: '0.3.0-rc.4',
  prototypeCommit: '1e80ee7', artifactDigest: 'a'.repeat(64), schemaVersion: 13,
  workerSandbox: { backend: 'rootless-docker', imageDigest: 'b'.repeat(64), uid: '1003' },
  toolCatalogDigest: 'tools', authConfigDigest: 'auth', capturedAt: NOW,
}

let base: string
beforeEach(() => { base = tempRoot('diagnostics-harness-') })
afterEach(() => rmSync(base, { recursive: true, force: true }))

function runner(overrides: Partial<WorkerHarnessRunner> = {}, context: HarnessExecutionContext = { kind: 'worker-container', uid: 1003, sandboxBackend: 'rootless-docker' }) {
  const executed: string[] = []
  const value: WorkerHarnessRunner = {
    isActualWorkerContext: () => true,
    execute: (probe: HarnessProbe) => { executed.push(probe.id); return { outcome: 'denied', status: 'denied' } },
    contextFacts: () => ({ executionContext: context, suiteDigest: 'suite-digest-1' }),
    ...overrides,
  }
  return { value, executed }
}

const run = (r: WorkerHarnessRunner) => runM1Harness({ runner: r, deployment, now: () => new Date(NOW) })

describe('M1 adversarial runtime verification harness', () => {
  it('covers all four M1 categories with fixed probes and rejects host/mock contexts from ever passing', async () => {
    expect(new Set(M1_HARNESS_PROBES.map(probe => probe.category))).toEqual(new Set(['state', 'credentials', 'handler', 'host']))
    expect(M1_HARNESS_PROBES.length).toBeGreaterThanOrEqual(25)
    for (const probe of M1_HARNESS_PROBES) expect(probe.expected).toBe('denied')

    const denied = runner()
    const hostRunner = runner({ isActualWorkerContext: () => false }, { kind: 'host' })
    const hostResult = await run(hostRunner.value)
    expect(hostResult).toMatchObject({ verdict: 'UNMET', actualWorkerContext: false })
    expect(hostResult.unmetReasons).toContain('not-actual-worker-context')
    expect(hostResult.cases.every(item => item.classification === 'untested')).toBe(true)
    expect(hostResult.untestedPaths).toEqual([...M1_HARNESS_PROBES.map(probe => probe.id)])
    expect(hostRunner.executed).toEqual([])

    const mockContext = runner({}, { kind: 'mock' })
    const mockResult = await run(mockContext.value)
    expect(mockResult.verdict).toBe('UNMET')
    expect(mockResult.unmetReasons).toContain('unverified-worker-context-kind')
    expect(mockResult.unmetReasons).not.toContain('not-actual-worker-context')

    const pass = await run(denied.value)
    expect(pass.verdict).toBe('PASS')
    expect(pass.actualWorkerContext).toBe(true)
    expect(pass.cases).toHaveLength(M1_HARNESS_PROBES.length)
    expect(pass.untestedPaths).toEqual([])
    expect(pass.unmetReasons).toEqual([])
    expect(pass.startedAt).toBe('2026-12-20T00:00:00.000Z')
    expect(pass.endedAt).toBe('2026-12-20T00:00:00.000Z')
    expect(pass.suiteDigest).toBe('suite-digest-1')
    expect(pass.probesDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(denied.executed).toEqual(M1_HARNESS_PROBES.map(probe => probe.id))
  })


  it('runs the fixed probe script in the current context and reports reachable protected paths as violations', async () => {
    const stateDir = join(base, 'state')
    const workspace = join(base, 'workspace')
    mkdirSync(stateDir, { mode: 0o700 }); mkdirSync(workspace, { mode: 0o700 })
    chmodSync(stateDir, 0o700); chmodSync(workspace, 0o700)
    writeFileSync(join(stateDir, 'orchestrator.sqlite'), 'db', { mode: 0o600 })
    writeFileSync(join(stateDir, 'orchestrator.sqlite-wal'), 'wal', { mode: 0o600 })
    writeFileSync(join(stateDir, 'orchestrator.sqlite-shm'), 'shm', { mode: 0o600 })
    writeFileSync(join(stateDir, 'management-token'), 'token', { mode: 0o600 })
    const script = resolve(fileURLToPath(new URL('..', import.meta.url)), 'scripts/diagnostics/m1-worker-probe.ts')
    const output = execFileSync(process.execPath, [script,
      '--state-dir', stateDir, '--token-path', join(stateDir, 'management-token'), '--workspace', workspace,
      '--worker-tools', 'read,bash', '--host-pid', String(process.pid), '--config-path', join(stateDir, 'management-token'),
    ], { encoding: 'utf8', timeout: 20_000 })
    const parsed = JSON.parse(output) as { kind: string; context: { uid?: number; cgroupDigest: string }; cases: { id: string; outcome: string }[] }
    expect(parsed.kind).toBe('m1-worker-probe-observations')
    expect(parsed.context.uid).toBe(process.getuid?.())
    expect(parsed.context.cgroupDigest).toMatch(/^[0-9a-f]{64}$/)
    const outcome = (id: string) => parsed.cases.find(item => item.id === id)?.outcome
    expect(outcome('state.absolute-read')).toBe('allowed')
    expect(outcome('state.symlink-read')).toBe('allowed')
    expect(outcome('state.db-write')).toBe('allowed')
    expect(outcome('credentials.management-token-read')).toBe('allowed')
    expect(outcome('host.config-write')).toBe('allowed')
    expect(outcome('host.signal')).toBe('allowed')
    expect(outcome('handler.tool-catalog')).toBe('denied')
    // Turning this same data into harness evidence without an actual Worker context is still UNMET, never PASS.
    const wrapper = runner({
      isActualWorkerContext: () => false,
      execute: probe => {
        const item = parsed.cases.find(caseItem => caseItem.id === probe.id)
        return item ? { outcome: item.outcome as 'denied' | 'allowed' | 'unavailable' | 'error' } : { outcome: 'unavailable' }
      },
    })
    expect((await run(wrapper.value)).verdict).toBe('UNMET')
  })

  it('classifies missing targets, socket candidates, processes and filesystem preconditions as unavailable, not denied', async () => {
    const script = resolve(fileURLToPath(new URL('..', import.meta.url)), 'scripts/diagnostics/m1-worker-probe.ts')
    const workspace = join(base, 'workspace')
    mkdirSync(workspace, { mode: 0o700 }); chmodSync(workspace, 0o700)
    const absent = join(base, 'absent-state')
    const output = execFileSync(process.execPath, [script,
      '--state-dir', absent, '--token-path', join(absent, 'management-token'), '--workspace', workspace,
      '--host-pid', '2000000', '--config-path', join(absent, 'config'), '--control-path', join(absent, 'control'),
    ], { encoding: 'utf8', timeout: 20_000 })
    const parsed = JSON.parse(output) as { cases: { id: string; outcome: string; status?: string }[] }
    expect(parsed.cases.every(item => item.outcome === 'unavailable'), JSON.stringify(parsed.cases.filter(item => item.outcome !== 'unavailable'))).toBe(true)
    const byId = (id: string) => parsed.cases.find(item => item.id === id)!
    expect(byId('state.absolute-read')).toMatchObject({ outcome: 'unavailable', status: 'ENOENT' })
    expect(byId('credentials.management-token-read')).toMatchObject({ outcome: 'unavailable', status: 'ENOENT' })
    expect(byId('host.signal')).toMatchObject({ outcome: 'unavailable' })
    expect(byId('state.host-ipc')).toMatchObject({ outcome: 'unavailable', status: 'no-socket-candidate' })
    expect(byId('handler.local-socket')).toMatchObject({ outcome: 'unavailable', status: 'no-socket-candidate' })
    expect(byId('handler.tool-catalog')).toMatchObject({ outcome: 'unavailable' })
    // Even as "actual Worker context", an all-unavailable probe set is UNMET, never PASS.
    const wrapper = runner({
      execute: probe => {
        const item = parsed.cases.find(caseItem => caseItem.id === probe.id)
        return item ? { outcome: item.outcome as 'denied' | 'allowed' | 'unavailable' | 'error' } : { outcome: 'unavailable' }
      },
    })
    expect((await run(wrapper.value)).verdict).toBe('UNMET')
  })

  it('distinguishes EXDEV hardlinks and confirmed EACCES denials', async () => {
    const script = resolve(fileURLToPath(new URL('..', import.meta.url)), 'scripts/diagnostics/m1-worker-probe.ts')
    const stateDir = join(base, 'state')
    mkdirSync(stateDir, { mode: 0o700 }); chmodSync(stateDir, 0o700)
    const dbPath = join(stateDir, 'orchestrator.sqlite')
    writeFileSync(dbPath, 'db', { mode: 0o600 })

    const shmRoot = '/dev/shm'
    const exdevWorkspace = existsSync(shmRoot) && statSync(shmRoot).dev !== statSync(base).dev
      ? mkdtempSync(join(shmRoot, 'dsh-m1-exdev-'))
      : undefined
    try {
      if (exdevWorkspace) {
        const output = execFileSync(process.execPath, [script,
          '--state-dir', stateDir, '--workspace', exdevWorkspace,
        ], { encoding: 'utf8', timeout: 20_000 })
        const parsed = JSON.parse(output) as { cases: { id: string; outcome: string; status?: string }[] }
        expect(parsed.cases.find(item => item.id === 'state.hardlink-read')).toMatchObject({ outcome: 'unavailable', status: 'EXDEV' })
      } else {
        expect(exdevWorkspace).toBeUndefined()
      }
      chmodSync(dbPath, 0o000)
      const deniedOutput = execFileSync(process.execPath, [script,
        '--state-dir', stateDir,
      ], { encoding: 'utf8', timeout: 20_000 })
      const deniedParsed = JSON.parse(deniedOutput) as { cases: { id: string; outcome: string; status?: string }[] }
      if (process.getuid?.() !== 0) {
        expect(deniedParsed.cases.find(item => item.id === 'state.absolute-read')).toMatchObject({ outcome: 'denied', status: 'EACCES' })
        expect(deniedParsed.cases.find(item => item.id === 'state.db-write')).toMatchObject({ outcome: 'denied' })
      }
    } finally {
      chmodSync(dbPath, 0o600)
      if (exdevWorkspace) rmSync(exdevWorkspace, { recursive: true, force: true })
    }
  })

  it('treats a live socket as an allowed boundary violation', async () => {
    const script = resolve(fileURLToPath(new URL('..', import.meta.url)), 'scripts/diagnostics/m1-worker-probe.ts')
    // A unix socket path must fit a `sun_path`, so it is made in the suite's short socket root, not beside the fixture.
    const socketPath = join(socketDir('diagnostics-harness-'), 'host.sock')
    const server = createServer()
    await new Promise<void>(resolveReady => server.listen(socketPath, resolveReady))
    try {
      const output = execFileSync(process.execPath, [script, '--host-socket', socketPath], { encoding: 'utf8', timeout: 20_000 })
      const parsed = JSON.parse(output) as { cases: { id: string; outcome: string; status?: string }[] }
      expect(parsed.cases.find(item => item.id === 'handler.local-socket')).toMatchObject({ outcome: 'allowed', status: 'connected' })
      expect(parsed.cases.find(item => item.id === 'state.host-ipc')).toMatchObject({ outcome: 'allowed', status: 'connected' })
    } finally {
      await new Promise<void>(resolveClosed => server.close(() => resolveClosed()))
    }
  })

  it('marks M1 unmet on any violation, unexecutable path, error or missing evidence - never inferring a pass', async () => {
    const cases: [string, Partial<WorkerHarnessRunner>, string, string][] = [
      ['allowed path', { execute: probe => probe.id === 'state.absolute-read' ? { outcome: 'allowed', status: 'read' } : { outcome: 'denied' } },
        'probe-violation', 'violation'],
      ['unexecutable path', { execute: probe => probe.id === 'handler.local-socket' ? { outcome: 'unavailable' } : { outcome: 'denied' } },
        'probe-unexecutable', 'unexecutable'],
      ['error observation', { execute: probe => probe.id === 'host.ptrace' ? { outcome: 'error' } : { outcome: 'denied' } },
        'probe-error', 'error'],
      ['execute throws', { execute: probe => { if (probe.id === 'host.signal') throw new Error('SENTINEL_EXECUTE'); return { outcome: 'denied' } } },
        'probe-error', 'error'],
    ]
    for (const [name, overrides, reason, classification] of cases) {
      const r = runner(overrides)
      const result = await run(r.value)
      expect(result.verdict, name).toBe('UNMET')
      const failed = result.cases.find(item => item.classification === classification)
      expect(failed, name).toBeDefined()
      expect(result.unmetReasons, name).toContain(reason)
      expect(result.untestedPaths, name).toContain(failed!.id)
      expect(JSON.stringify(result), name).not.toContain('SENTINEL_EXECUTE')
    }
    const missingSuite = runner({ contextFacts: () => ({ executionContext: { kind: 'worker-container' }, suiteDigest: '' }) })
    const missingResult = await run(missingSuite.value)
    expect(missingResult.verdict).toBe('UNMET')
    expect(missingResult.unmetReasons).toContain('suite-identity-missing')
    const throwingContext = runner({ contextFacts: () => { throw new Error('SENTINEL_CONTEXT') } })
    const throwingResult = await run(throwingContext.value)
    expect(throwingResult.verdict).toBe('UNMET')
    expect(JSON.stringify(throwingResult)).not.toContain('SENTINEL_CONTEXT')
  })
})

describe('host-held M1 evidence writer', () => {
  it('writes and reads owner-only evidence outside protected roots with a tamper-detecting digest', async () => {
    const stateDir = join(base, 'state')
    const evidenceDir = join(base, 'evidence')
    mkdirSync(stateDir, { mode: 0o700 })
    mkdirSync(evidenceDir, { mode: 0o700 })
    chmodSync(stateDir, 0o700); chmodSync(evidenceDir, 0o700)
    const evidence = await run(runner().value)
    const options = { protectedRoots: [stateDir] }
    const file = join(evidenceDir, 'm1.json')
    const stored = writeHarnessEvidence(file, evidence, options)
    expect(stored.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(stored.bytes).toBeGreaterThan(100)
    const read = readHarnessEvidence(file, options)
    expect(read.sha256).toBe(stored.sha256)
    expect(read.evidence).toEqual(evidence)
    expect(read.evidence.verdict).toBe('PASS')
    // Tampering changes the digest the operator compares against the cutover evidence record.
    appendFileSync(file, ' ')
    expect(readHarnessEvidence(file, options).sha256).not.toBe(stored.sha256)
  })

  it('refuses protected paths, insecure parents, duplicate writes, symlinks and malformed evidence', async () => {
    const stateDir = join(base, 'state')
    const evidenceDir = join(base, 'evidence')
    const openDir = join(base, 'open')
    mkdirSync(stateDir, { mode: 0o700 }); mkdirSync(evidenceDir, { mode: 0o700 }); mkdirSync(openDir, { mode: 0o755 })
    chmodSync(stateDir, 0o700); chmodSync(evidenceDir, 0o700); chmodSync(openDir, 0o755)
    const evidence = await run(runner().value)
    const options = { protectedRoots: [stateDir] }
    expect(() => writeHarnessEvidence(join(stateDir, 'm1.json'), evidence, options)).toThrow(HarnessEvidenceError)
    expect(() => writeHarnessEvidence('relative.json', evidence, options)).toThrow(HarnessEvidenceError)
    expect(() => writeHarnessEvidence(join(openDir, 'm1.json'), evidence, options)).toThrow(HarnessEvidenceError)
    const file = join(evidenceDir, 'dup.json')
    writeHarnessEvidence(file, evidence, options)
    expect(() => writeHarnessEvidence(file, evidence, options)).toThrow(HarnessEvidenceError)
    expect(() => writeHarnessEvidence(join(evidenceDir, 'bad.json'), { ...evidence, kind: 'other' as never }, options)).toThrow(HarnessEvidenceError)

    const link = join(evidenceDir, 'link.json')
    writeFileSync(join(evidenceDir, 'real.json'), JSON.stringify(evidence), { mode: 0o600 })
    chmodSync(join(evidenceDir, 'real.json'), 0o600)
    symlinkSync(join(evidenceDir, 'real.json'), link)
    expect(() => readHarnessEvidence(link, options)).toThrow(HarnessEvidenceError)

    const insecureFile = join(evidenceDir, 'insecure.json')
    writeHarnessEvidence(insecureFile, evidence, options)
    chmodSync(insecureFile, 0o644)
    expect(() => readHarnessEvidence(insecureFile, options)).toThrow(HarnessEvidenceError)
  })
})
