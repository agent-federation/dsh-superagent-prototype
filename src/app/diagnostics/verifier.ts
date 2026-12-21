/** Consumer-side credential verifier contract owned by #35 M2; S1 never implements credential storage, issuance or rotation. */
import { DIAGNOSTICS_READ_SCOPE } from './types.ts'

export type DiagnosticCredentialDenialReason = 'invalid' | 'malformed' | 'expired' | 'revoked' | 'wrong_scope' | 'wrong_instance'

export type DiagnosticCredentialVerification =
  | { status: 'authorized'; scope: typeof DIAGNOSTICS_READ_SCOPE; instanceId: string; operatorId: string; expiresAt: string; revoked: false }
  | { status: 'denied'; reason: DiagnosticCredentialDenialReason }
  | { status: 'unavailable'; reason?: string }

/**
 * Narrow verifier interface supplied by #35 M2. Until that mechanism exists and is verified for a deployment,
 * no real implementation is mounted: tests use a fake verifier only, and the diagnostics gate stays disabled.
 */
export interface DiagnosticsCredentialVerifier {
  /** False when the credential subsystem is absent, unreadable or unverified; diagnostics must fail closed. */
  available(): boolean
  /** Verify a presented bearer credential and its scope/instance/expiry/revocation state; never authorize on error. */
  verify(presented: string, context: { instanceId: string; requiredScope: typeof DIAGNOSTICS_READ_SCOPE }):
    Promise<DiagnosticCredentialVerification> | DiagnosticCredentialVerification
}
