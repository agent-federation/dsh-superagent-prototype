/**
 * The Stage A decision record: what the second DSH context concluded, over which evidence.
 *
 * The record names the validator Session, the hashes it measured and the FER report verdict it
 * recorded but did not use. It grants nothing and is not an authorization.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Collection, Digest, Isolation, PocDecision } from './contracts.ts'
import { PocDecisionSchema } from './contracts.ts'
import type { ValidationResult } from './validator.ts'

export interface DecisionInput {
  readonly runId: string
  readonly ticketId: string
  readonly executionId: string
  readonly requestDigest: Digest
  readonly validator: { sessionId: string; contextId: string }
  readonly evidence: { manifestDigest: Digest; requestDigest: Digest; responseDigest: Digest }
  readonly result: ValidationResult
  /** Stage C has no signer; the member is required so Stage D flips a value, not a shape. */
  readonly signedBy?: string | null
  readonly now: string
}

export function buildDecision(input: DecisionInput): PocDecision {
  const signedBy = input.signedBy ?? null
  const unsignedLimitation = signedBy === null
    ? 'decision: unsigned — anything with write access to the run directory can rewrite this decision after the fact; policyDigest/configDigest bind the content of policy and configuration, not the identity that produced the decision'
    : undefined
  return PocDecisionSchema.parse({
    schemaVersion: 1,
    runId: input.runId,
    ticketId: input.ticketId,
    executionId: input.executionId,
    requestDigest: input.requestDigest,
    verdict: input.result.verdict,
    checks: input.result.checks,
    validator: input.validator,
    evidence: input.evidence,
    ...(input.result.ferReportVerdict ? { ferReportVerdict: input.result.ferReportVerdict } : {}),
    signedBy,
    isolation: input.result.isolation,
    collection: input.result.collection,
    limitations: unsignedLimitation
      ? [...input.result.limitations, unsignedLimitation]
      : [...input.result.limitations],
    createdAt: input.now,
  })
}

/** Write the decision as canonical, human-readable JSON with owner-only permissions. */
export async function writeDecision(path: string, decision: PocDecision): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, `${JSON.stringify(decision, null, 2)}\n`, { mode: 0o600 })
}
