/**
 * Compatibility entry point for the G-spike: the delegation implementation lives in `src/review/delegation.ts` so the
 * production CLI and the spike verify the same envelope. The spike files import this path unchanged.
 */
export * from '../../src/review/delegation.ts'
