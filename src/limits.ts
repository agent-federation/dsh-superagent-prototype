/** Validation bounds shared between host schemas and management panel forms. */
export const LIMITS = {
  ruleName: 100,
  ruleInstruction: 2000,
  evalTimeoutSeconds: { min: 30, max: 600 },
  maxWorkers: { min: 1, max: 16 },
  prepareCommand: 4000,
  promptMaxChars: { min: 1000, max: 1_000_000 },
  admissionContextMaxPages: { min: 1, max: 100 },
  admissionContextTimeoutMs: { min: 1, max: 90_000 },
  /** The bound on a quiet turn, and on a turn's total time (#374); the defaults are the owner's decision of 2026-12-31. */
  stallTimeoutMinutes: { min: 1, max: 1440, default: 30 },
  turnTimeoutMinutes: { min: 1, max: 2880, default: 180 },
  /** How many times one Ticket may be continued from a paused state without a report that changes it (`#394`). */
  continueBound: { min: 0, max: 10, default: 2 },
} as const
