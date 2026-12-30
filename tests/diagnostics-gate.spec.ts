import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { registerHttp } from '../src/app/http.ts'
import { Store } from '../src/app/store.ts'
import { DiagnosticsGate, type DiagnosticsGateOptions } from '../src/app/diagnostics/gate.ts'
import { disabledDiagnosticsBinding } from '../src/app/diagnostics/handler.ts'
import { ModeUnavailableError, type DiagnosticSqlExecutor } from '../src/app/diagnostics/executor.ts'
import { FakeDiagnosticsVerifier, gateFactState, validGateOptions, type GateFactState } from './fixtures/diagnostics-gate.ts'
import { tempRoot } from './fixtures/tmp.ts'

let dir: string
let dbPath: string
let store: Store

beforeEach(() => {
  dir = tempRoot('diagnostics-gate-')
  dbPath = join(dir, 'orchestrator.sqlite')
  store = new Store(dbPath)
})
afterEach(() => {
  try { store.close() } catch { /* closed */ }
  rmSync(dir, { recursive: true, force: true })
})

describe('fail-closed diagnostics gate', () => {
  it('is disabled by default and mounts no route, verifier or diagnostic tool', async () => {
    const gate = DiagnosticsGate.disabled()
    expect(await gate.verifyStartup()).toEqual({ enabled: false, reason: 'disabled' })
    expect(gate.verifyRequest()).toEqual({ enabled: false, reason: 'disabled' })
    expect(gate.credentialVerifier()).toBeUndefined()
    expect(gate.sqlExecutor()).toBeUndefined()
    const binding = disabledDiagnosticsBinding()
    const register = vi.fn()
    expect(binding.mount({ register } as never, 3082)).toEqual([])
    expect(register).not.toHaveBeenCalled()
    expect(binding.gate.verifyRequest().enabled).toBe(false)

    const valid = validGateOptions(dbPath)
    const explicitlyOff = new DiagnosticsGate({ ...valid.options, enabled: false } as DiagnosticsGateOptions)
    expect(await explicitlyOff.verifyStartup()).toEqual({ enabled: false, reason: 'disabled' })
    expect(explicitlyOff.verifyRequest().enabled).toBe(false)
  })

  it('registers no diagnostics route through registerHttp while disabled', () => {
    const routes: unknown[] = []
    const ctx = { webServer: { host: '127.0.0.1', port: 3082, getOrigin: () => 'http://127.0.0.1:3082',
      register: (route: unknown) => { routes.push(route); return () => {} } } }
    registerHttp(ctx as never, { ready: Promise.resolve(), diagnostics: disabledDiagnosticsBinding(), managementToken: { read: () => 'x', verify: () => false } } as never)
    const paths = (routes as { path: string }[]).map(route => route.path)
    expect(paths).toEqual(['/orchestrator/capability', '/orchestrator'])
    expect(paths).not.toContain('/orchestrator/api/diagnostics')
  })

  it('fails closed on each missing or unverifiable implementation prerequisite', async () => {
    const valid = validGateOptions(dbPath)
    expect(await new DiagnosticsGate({ ...valid.options, verifier: undefined }).verifyStartup()).toEqual({ enabled: false, reason: 'verifier-unavailable' })
    const down = new FakeDiagnosticsVerifier(); down.availableState = false
    expect(await new DiagnosticsGate({ ...valid.options, verifier: down }).verifyStartup()).toEqual({ enabled: false, reason: 'verifier-unavailable' })
    expect(await new DiagnosticsGate({ ...valid.options, executor: undefined }).verifyStartup()).toEqual({ enabled: false, reason: 'mode-unavailable' })
    expect(await new DiagnosticsGate({ ...valid.options, executionMode: 'subprocess-os-limits' }).verifyStartup()).toEqual({ enabled: false, reason: 'mode-unavailable' })
    const failingExecutor: DiagnosticSqlExecutor = {
      mode: 'instrumented-binding', verify: async () => { throw new ModeUnavailableError('SENTINEL_MODE_ERROR') }, run: async () => { throw new Error('no') },
    }
    expect(await new DiagnosticsGate({ ...valid.options, executor: failingExecutor }).verifyStartup()).toEqual({ enabled: false, reason: 'mode-unavailable' })
    expect(await new DiagnosticsGate({ ...valid.options, expectedProfile: undefined }).verifyStartup()).toEqual({ enabled: false, reason: 'profile-mismatch' })
    const missingFacts = await new DiagnosticsGate({ ...valid.options, facts: undefined }).verifyStartup()
    expect(missingFacts.enabled).toBe(false)
    const throwingVerifier = { available: () => { throw new Error('SENTINEL') }, verify: () => ({ status: 'denied' as const, reason: 'invalid' as const }) }
    expect(await new DiagnosticsGate({ ...valid.options, verifier: throwingVerifier }).verifyStartup()).toEqual({ enabled: false, reason: 'verifier-unavailable' })
  })

  it('verifies startup and rechecks every fact on each request, disabling on mismatch or exception', async () => {
    type Injection = [string, (state: GateFactState, verifier: FakeDiagnosticsVerifier) => void, string]
    const injections: Injection[] = [
      ['extra query in registry', state => { state.registry.queryIds = [...state.registry.queryIds, 'extra'] }, 'registry-invalid'],
      ['changed finding code', state => { state.registry = { ...state.registry, findingCodes: { ...state.registry.findingCodes, ticket_invariants: ['open_without_assignment'] } } }, 'registry-invalid'],
      ['extra dependency', state => { state.dependencies = [...state.dependencies, '../core/engine.ts'] }, 'dependency-mismatch'],
      ['forbidden node dependency', state => { state.dependencies = ['handler.ts', 'node:fs'] }, 'dependency-mismatch'],
      ['empty dependencies', state => { state.dependencies = [] }, 'dependency-mismatch'],
      ['extra route', state => { state.routes = [...state.routes, 'POST /orchestrator/api/diagnostics diagnostics:read'] }, 'route-mismatch'],
      ['wrong route method', state => { state.routes = ['POST /orchestrator/api/diagnostics diagnostics:read', state.routes[1]!] }, 'route-mismatch'],
      ['worker diagnostic tool', state => { state.workerTools = [...state.workerTools, 'diagnostics_read'] }, 'diagnostic-tool-present'],
      ['main diagnostic tool', state => { state.mainTools = [...state.mainTools, 'orchestrator_diagnostics'] }, 'diagnostic-tool-present'],
      ['profile mismatch', state => { state.profile = { ...state.profile, dshVersion: 'other' } }, 'profile-mismatch'],
      ['artifact mismatch', state => { state.profile = { ...state.profile, artifactDigest: 'b'.repeat(64) } }, 'profile-mismatch'],
      ['schema mismatch', state => { state.profile = { ...state.profile, databaseSchemaVersion: 12 } }, 'profile-mismatch'],
      ['unverified reader', state => { state.readerVerified = false }, 'readonly-reader-unverified'],
      ['m1 unmet', state => { state.isolation = { ...state.isolation, m1: 'unmet' } }, 'isolation-unverified'],
      ['m2 unknown', state => { state.isolation = { ...state.isolation, m2: 'unknown' } }, 'isolation-unverified'],
      ['missing isolation evidence', state => { state.isolation = { ...state.isolation, evidenceRef: '' } }, 'isolation-unverified'],
      ['invalid isolation timestamp', state => { state.isolation = { ...state.isolation, verifiedAt: 'not-a-time' } }, 'isolation-unverified'],
      ['cutover unverified', state => { state.cutover = { verified: false } }, 'cutover-unverified'],
      ['missing cutover evidence', state => { state.cutover = { verified: true } }, 'cutover-unverified'],
      ['verifier unavailable', (_state, verifier) => { verifier.availableState = false }, 'verifier-unavailable'],
      ['fact exception', state => { state.throwOn = 'profile' }, 'gate-error'],
    ]
    for (const [name, mutate, reason] of injections) {
      // Per-request recheck after a successful startup.
      const request = validGateOptions(dbPath)
      const requestGate = new DiagnosticsGate(request.options)
      expect(await requestGate.verifyStartup(), name).toEqual({ enabled: true })
      expect(requestGate.verifyRequest(), name).toEqual({ enabled: true })
      mutate(request.state, request.verifier)
      expect(requestGate.verifyRequest(), name).toEqual({ enabled: false, reason })

      // Startup itself fails closed for the same injection.
      const startupState = gateFactState()
      const startupVerifier = new FakeDiagnosticsVerifier()
      const startup = validGateOptions(dbPath, startupState, startupVerifier)
      mutate(startup.state, startup.verifier)
      const startupGate = new DiagnosticsGate(startup.options)
      expect(await startupGate.verifyStartup(), name).toEqual({ enabled: false, reason })
      expect(startupGate.verifyRequest(), name).toEqual({ enabled: false, reason })
    }
  })

  it('keeps failing after a per-request change until the deployment is corrected', async () => {
    const valid = validGateOptions(dbPath)
    const gate = new DiagnosticsGate(valid.options)
    expect(await gate.verifyStartup()).toEqual({ enabled: true })
    valid.state.workerTools = [...valid.state.workerTools, 'diagnostics_read']
    expect(gate.verifyRequest()).toEqual({ enabled: false, reason: 'diagnostic-tool-present' })
    valid.state.workerTools = ['read']
    expect(gate.verifyRequest()).toEqual({ enabled: true })
  })
})
