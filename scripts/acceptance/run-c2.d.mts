/** Type declarations for scripts/acceptance/run-c2.mjs (plain ESM, so the runner needs no build). */
export class HarnessError extends Error {}
export interface PredicateResult { expr: string; expected: true; actual: boolean; ok: boolean; error?: string }
export interface RunOptions {
  manifest: string | null
  only: string[] | null
  runId: string | null
  evidenceDir: string | null
  keepGoing: boolean
  help: boolean
  mutableEvidence: boolean
}
export function tokenizeExpression(expression: string): { kind: string; value: string | number }[]
export function evaluateExpression(expression: string, observed: Record<string, unknown>): unknown
export function predicateExpression(predicate: string | { expr: string }): string
export function evaluatePredicates(predicates: (string | { expr: string })[], observed: Record<string, unknown>): PredicateResult[]
export function parseArgs(argv: string[]): RunOptions
export function validateRunId(runId: string): string
export function hostFingerprint(manifest: { specification?: string }, env: NodeJS.ProcessEnv): Record<string, unknown>
export function buildAcceptanceTools(root: string): { ok: true; cli: string; bin: string } | { ok: false; error: string }
export function makeEvidenceReadOnly(runDir: string): void
