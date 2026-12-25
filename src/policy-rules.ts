/**
 * The rule schemas the policy compiler must load without the runtime graph: `src/policy.ts` depends on the incident/setup
 * modules, which use TypeScript syntax Node's strip-only type loading does not support. Keeping the schemas in this leaf module
 * lets the compiler CLI run under `node --experimental-strip-types` while `policy.ts` re-exports them unchanged.
 */
import { z } from 'zod'
import { LIMITS } from './limits.ts'

export const RuleIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
/** An assessment rule; its instruction may also specify PR reviewers and whether to wait for their approval. */
export const RuleSchema = z.object({ id: RuleIdSchema, name: z.string().trim().min(1).max(LIMITS.ruleName), enabled: z.boolean(),
  instruction: z.string().trim().min(1).max(LIMITS.ruleInstruction) }).strict()
export type Rule = z.infer<typeof RuleSchema>
