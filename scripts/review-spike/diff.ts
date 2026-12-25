/**
 * Compatibility entry point for the G-spike: the strict diff parser lives in `src/review/diff.ts` so the spike and the
 * production receipt verify the same paths. The spike files import this path unchanged.
 */
export * from '../../src/review/diff.ts'
