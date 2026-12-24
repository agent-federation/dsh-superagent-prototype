/** Consumer-side credential verifier contract owned by #35 M2; S1 never implements credential storage, issuance or rotation. */
import { validBootstrapCredential, validOperatorCredential, type OperatorGrant } from '../token.ts'
import { DIAGNOSTICS_READ_SCOPE } from './types.ts'

export type DiagnosticCredentialDenialReason = 'invalid' | 'malformed' | 'expired' | 'revoked' | 'wrong_scope' | 'wrong_instance'

export type DiagnosticCredentialVerification =
  | { status: 'authorized'; scope: typeof DIAGNOSTICS_READ_SCOPE; instanceId: string; operatorId: string; expiresAt: string; revoked: false }
  | { status: 'denied'; reason: DiagnosticCredentialDenialReason }
  | { status: 'unavailable'; reason?: string }

/**
 * Narrow verifier interface supplied by #35 M2. `DiagnosticsOperatorCredentialVerifier` below adapts #35 M2's operator
 * credential lifecycle to it; no adapter is mounted by the Runtime, whose diagnostics binding stays disabled, and the gate's
 * isolation and cutover evidence is still unmet for every deployment.
 */
export interface DiagnosticsCredentialVerifier {
  /** False when the credential subsystem is absent, unreadable or unverified; diagnostics must fail closed. */
  available(): boolean
  /** Verify a presented bearer credential and its scope/instance/expiry/revocation state; never authorize on error. */
  verify(presented: string, context: { instanceId: string; requiredScope: typeof DIAGNOSTICS_READ_SCOPE }):
    Promise<DiagnosticCredentialVerification> | DiagnosticCredentialVerification
}

/** The one #35 M2 credential source the adapter reads: exact-secret lookup and the grant of the credential found. */
export interface DiagnosticsOperatorCredentials {
  /** The named operator holding an active, unexpired presented credential, or `undefined` for any refused one. */
  operator(presented: string): OperatorGrant | undefined
}

/** The request header #35 M2 requires beside an operator credential (`docs/010-management-api.md`); no claim, no operator. */
export const OPERATOR_PRINCIPAL_CLAIM_HEADER = 'x-orchestrator-principal'
export const OPERATOR_PRINCIPAL_CLAIM = 'operator'
/**
 * The expiry a verified #35 M2 credential is reported under: the lifecycle that issued it owns its lifetime, and its grant
 * does not carry the instant, so the verdict states no deadline of its own rather than one this module invented.
 */
const NEVER_EXPIRES = new Date(Date.UTC(9999, 11, 31, 23, 59, 59, 999)).toISOString()

export interface DiagnosticsOperatorVerifierOptions {
  /** The scope `DiagnosticsOperatorCredentialVerifier` reports as verified; any other value leaves the verifier unavailable. */
  readonly scope: string
  /** The deployment's instance id; a verifier bound to no instance can confirm nothing. */
  readonly instanceId: string
  /** S1 ownership: nothing in the deployment has verified the M1/M2 isolation evidence for this instance yet. */
  readonly isolationVerified?: boolean
}

/**
 * The #35 M2 consumer adapter: S1's `DiagnosticsCredentialVerifier` over the operator credentials #35 M2 holds in memory
 * (`ManagementPrincipals`). It issues, stores, rotates and revokes nothing — those stay #35 M2's — and it admits only a
 * `management-operator-…` / `management-bootstrap-…` credential whose whole scope set is `diagnostics:read`.
 * An operator credential is deliberately narrower than the service token and the other read scopes: holding
 * `inspection:read`, `diagnostics:read` and a mutation scope (or any other scope) is refused rather than partially admitted.
 * The service token, a bare token file secret and any other principal are never classified here, so no broad-token fallback
 * exists. Every refusal, unknown state and exception fails closed.
 */
export class DiagnosticsOperatorCredentialVerifier implements DiagnosticsCredentialVerifier {
  constructor(private readonly credentials: DiagnosticsOperatorCredentials, private readonly options: DiagnosticsOperatorVerifierOptions) {}

  /** False unless #35 M2's credential source is present, the instance is known and isolation evidence is verified. */
  available(): boolean {
    return typeof this.credentials === 'object' && this.credentials !== null
      && typeof this.credentials.operator === 'function' && this.options.scope === DIAGNOSTICS_READ_SCOPE
      && typeof this.options.instanceId === 'string' && this.options.instanceId.length > 0
      && this.options.isolationVerified === true
  }

  verify(presented: string, context: { instanceId: string; requiredScope: typeof DIAGNOSTICS_READ_SCOPE }): DiagnosticCredentialVerification {
    if (!this.available()) return { status: 'unavailable' }
    if (context.requiredScope !== DIAGNOSTICS_READ_SCOPE) return { status: 'denied', reason: 'wrong_scope' }
    if (context.instanceId !== this.options.instanceId) return { status: 'denied', reason: 'wrong_instance' }
    if (typeof presented !== 'string' || presented.length === 0) return { status: 'denied', reason: 'malformed' }
    let grant: OperatorGrant | undefined
    try { grant = this.credentials.operator(presented) }
    catch { return { status: 'unavailable' } }
    // The form of a credential #35 M2 issues is its own check: a service token, a bare token file secret and a malformed
    // secret are all unknown to #35 M2, and an unknown, expired, rotated or revoked credential is one refusal.
    if (!grant || (!validOperatorCredential(presented) && !validBootstrapCredential(presented))) return { status: 'denied', reason: 'invalid' }
    // Exactly the one scope, not merely containing it: a credential that also reads inspection or mutates is a wider principal
    // the management API keeps, and S1 never narrows it into a diagnostics credential.
    if (!Array.isArray(grant.scopes) || grant.scopes.length !== 1 || grant.scopes[0] !== DIAGNOSTICS_READ_SCOPE) {
      return { status: 'denied', reason: 'wrong_scope' }
    }
    // S1 narrows on its own side of the contract: #35 M2's grant carries no expiry, so the verdict names one that never runs
    // out, and the gate's per-request recheck of #35 M2 is what ends a credential that expires, is rotated or is revoked.
    return { status: 'authorized', scope: DIAGNOSTICS_READ_SCOPE, instanceId: this.options.instanceId, operatorId: grant.operatorId,
      expiresAt: NEVER_EXPIRES, revoked: false }
  }
}
