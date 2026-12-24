/** Test-only fakes and valid facts for the diagnostics gate/handler tests; never imported by src. */
import type { DiagnosticCredentialVerification, DiagnosticsCredentialVerifier } from '../../src/app/diagnostics/verifier.ts'
import { DIAGNOSTICS_EXPECTED_ROUTES, type DiagnosticsGateFacts, type DiagnosticsGateOptions,
  type DiagnosticsProfileFact, type DiagnosticsQueryRegistryFact } from '../../src/app/diagnostics/gate.ts'
import { DIAGNOSTICS_FINDING_CODES, DIAGNOSTICS_QUERY_IDS, DIAGNOSTICS_QUERY_PARAMS } from '../../src/app/diagnostics/types.ts'
import { TestSqliteExecutor } from './diagnostics.ts'

export const TEST_INSTANCE_ID = 'instance-1'
export const TEST_DIAGNOSTIC_TOKEN = 'diagnostic-token-ok'

export const TEST_PROFILE: DiagnosticsProfileFact = {
  name: 'dsh-superagent', dshVersion: '0.3.0-rc.4', prototypeCommit: '1e80ee7',
  databaseSchemaVersion: 13, artifactDigest: 'a'.repeat(64),
}

/** Test-only credential verifier double implementing the #35 M2 consumer contract; not a credential store. */
export class FakeDiagnosticsVerifier implements DiagnosticsCredentialVerifier {
  availableState = true
  calls: string[] = []
  /** Per-token override; a function may throw to simulate an unavailable verifier. */
  constructor(readonly tokens: Record<string, (context: { instanceId: string; requiredScope: string }) => DiagnosticCredentialVerification> = {}) {}

  available(): boolean { return this.availableState }

  verify(presented: string, context: { instanceId: string; requiredScope: 'diagnostics:read' }): DiagnosticCredentialVerification {
    this.calls.push(presented)
    if (presented === 'diagnostic-token-throw') throw new Error('SENTINEL_VERIFIER_ERROR')
    if (presented === 'diagnostic-token-unavailable') return { status: 'unavailable', reason: 'SENTINEL_VERIFIER_REASON' }
    if (presented === 'diagnostic-token-ok') {
      return { status: 'authorized', scope: 'diagnostics:read', instanceId: context.instanceId, operatorId: 'operator-1',
        expiresAt: '2030-01-01T00:00:00.000Z', revoked: false }
    }
    if (presented === 'diagnostic-token-wrong-scope') return { status: 'denied', reason: 'wrong_scope' }
    if (presented === 'diagnostic-token-wrong-instance') return { status: 'denied', reason: 'wrong_instance' }
    if (presented === 'diagnostic-token-expired') return { status: 'denied', reason: 'expired' }
    if (presented === 'diagnostic-token-revoked') return { status: 'denied', reason: 'revoked' }
    if (presented === 'diagnostic-token-bad-instance') {
      return { status: 'authorized', scope: 'diagnostics:read', instanceId: 'other-instance', operatorId: 'operator-1',
        expiresAt: '2030-01-01T00:00:00.000Z', revoked: false }
    }
    if (presented === 'diagnostic-token-past-expiry') {
      return { status: 'authorized', scope: 'diagnostics:read', instanceId: context.instanceId, operatorId: 'operator-1',
        expiresAt: '2020-01-01T00:00:00.000Z', revoked: false }
    }
    if (presented === 'diagnostic-token-revoked-authorize') {
      return { status: 'authorized', scope: 'diagnostics:read', instanceId: context.instanceId, operatorId: 'operator-1',
        expiresAt: '2030-01-01T00:00:00.000Z', revoked: true /* deliberately malformed test double */ } as never
    }
    const custom = this.tokens[presented]
    if (custom) return custom(context)
    return { status: 'denied', reason: 'invalid' }
  }
}

export interface GateFactState {
  registry: DiagnosticsQueryRegistryFact
  dependencies: string[]
  routes: string[]
  workerTools: string[]
  mainTools: string[]
  profile: DiagnosticsProfileFact
  readerVerified: boolean
  isolation: { m1: 'verified' | 'unmet' | 'unknown'; m2: 'verified' | 'unmet' | 'unknown'; verifiedAt?: string; evidenceRef?: string }
  cutover: { verified: boolean; evidenceRef?: string }
  throwOn?: string
}

export function gateFactState(): GateFactState {
  return {
    registry: {
      queryIds: [...DIAGNOSTICS_QUERY_IDS],
      findingCodes: Object.fromEntries(DIAGNOSTICS_QUERY_IDS.map(query => [query, [...DIAGNOSTICS_FINDING_CODES[query]!]])),
      params: Object.fromEntries(DIAGNOSTICS_QUERY_IDS.map(query => [query, [...DIAGNOSTICS_QUERY_PARAMS[query]!]])),
    },
    dependencies: ['types.ts', 'params.ts', 'executor.ts', 'gate.ts', 'service.ts', 'handler.ts', 'verifier.ts'],
    routes: [...DIAGNOSTICS_EXPECTED_ROUTES],
    workerTools: ['read', 'write', 'bash', 'orchestrator_report'],
    mainTools: ['orchestrator_route', 'orchestrator_read'],
    profile: { ...TEST_PROFILE },
    readerVerified: true,
    isolation: { m1: 'verified', m2: 'verified', verifiedAt: '2026-12-20T00:00:00.000Z', evidenceRef: 'host-evidence-1' },
    cutover: { verified: true, evidenceRef: 'cutover-evidence-1' },
  }
}

export function factsOf(state: GateFactState): DiagnosticsGateFacts {
  const check = (name: string) => { if (state.throwOn === name) throw new Error('SENTINEL_GATE_FACT_ERROR') }
  return {
    queryRegistry: () => { check('registry'); return state.registry },
    handlerDependencies: () => { check('dependencies'); return state.dependencies },
    effectiveRoutes: () => { check('routes'); return state.routes },
    workerToolNames: () => { check('workerTools'); return state.workerTools },
    mainToolNames: () => { check('mainTools'); return state.mainTools },
    profile: () => { check('profile'); return state.profile },
    readOnlyReaderVerified: () => { check('reader'); return state.readerVerified },
    isolationEvidence: () => { check('isolation'); return state.isolation },
    cutoverEvidence: () => { check('cutover'); return state.cutover },
  }
}

export function validGateOptions(dbPath: string, state: GateFactState = gateFactState(), verifier = new FakeDiagnosticsVerifier()):
  { options: DiagnosticsGateOptions; state: GateFactState; verifier: FakeDiagnosticsVerifier; executor: TestSqliteExecutor } {
  const executor = new TestSqliteExecutor(dbPath)
  return {
    state, verifier, executor,
    options: {
      enabled: true, instanceId: TEST_INSTANCE_ID, executionMode: 'instrumented-binding', executor, verifier,
      facts: factsOf(state), expectedProfile: { ...TEST_PROFILE },
    },
  }
}
