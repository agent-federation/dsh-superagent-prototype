/**
 * The Stage A decision record: what the second DSH context concluded, over which evidence.
 *
 * The record names the validator Session, the hashes it measured and the FER report verdict it
 * recorded but did not use. It grants nothing and is not an authorization.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { Digest, PocDecision } from './contracts.ts'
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
  readonly now: string
}

export function buildDecision(input: DecisionInput): PocDecision {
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
    limitations: input.result.limitations,
    createdAt: input.now,
  })
}

/** Write the decision as canonical, human-readable JSON with owner-only permissions. */
export async function writeDecision(path: string, decision: PocDecision): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  await writeFile(path, `${JSON.stringify(decision, null, 2)}\n`, { mode: 0o600 })
}
