/**
 * The consumer's cross-check, mirrored at write time (design §5.1 as settled by #331).
 *
 * `agent-board`'s `principalFromBinding` reads `entry.principal`, and for each of `federation`, `scope` and `role` present
 * on the entry it throws `AMBIGUOUS_PRINCIPAL('binding names a conflicting <field>')` when the field differs from the
 * principal string. Unknown fields are ignored. The writer must therefore never produce an entry its own reader would
 * reject: a mark whose four values disagree is refused, and the reason names the disagreement without inventing fields.
 *
 * The principal string's grammar is the consumer's (`<federation>/<scope>/<role>`); this module deliberately copies it
 * rather than importing agent-board, which is outside this repository. Where the consumer's parse differs from this one,
 * the consumer wins, and a disagreement it would accept but this code refuses fails closed (nothing is written).
 */

/** The identity a mark carries: the one principal string plus the three fields the consumer cross-checks against it. */
export interface MarkedIdentity {
  readonly federation: string
  readonly scope: string
  readonly role: string
  readonly principal: string
}

/**
 * `parsePrincipal`'s grammar for each component, copied from `dsh-plugins/packages/agent-board/lib.mjs:parsePrincipal`: a
 * federation and a role are `[a-z][a-z0-9-]{0,31}`, a scope is `[a-z][a-z0-9._-]{0,63}`. The schema (`config.ts`) applies the
 * same three patterns to the mark's fields, so a value the cross-check accepts here is one the consumer admits.
 */
export const PRINCIPAL_GRAMMAR: Readonly<Record<'federation' | 'scope' | 'role', RegExp>> = {
  federation: /^[a-z][a-z0-9-]{0,31}$/, scope: /^[a-z][a-z0-9._-]{0,63}$/, role: /^[a-z][a-z0-9-]{0,31}$/,
}

/** The cross-check result: `undefined` when the four values agree, otherwise a sentence naming the disagreement. */
export function identityDisagreement(identity: MarkedIdentity): string | undefined {
  const parts = identity.principal.split('/')
  if (parts.length !== 3 || parts.some(part => part === '')) return `principal ${quote(identity.principal)} is not <federation>/<scope>/<role>`
  const [federation, scope, role] = parts as [string, string, string]
  for (const [field, value] of [['federation', federation], ['scope', scope], ['role', role]] as const)
    if (!PRINCIPAL_GRAMMAR[field].test(value)) return `principal component ${field} ${quote(value)} is not admissible to agent-board`
  for (const [field, value] of [['federation', identity.federation], ['scope', identity.scope], ['role', identity.role]] as const)
    if (!PRINCIPAL_GRAMMAR[field].test(value)) return `${field} ${quote(value)} is not admissible to agent-board`
  for (const [field, value, expected] of [['federation', identity.federation, federation], ['scope', identity.scope, scope], ['role', identity.role, role]] as const)
    if (value !== expected) return `${field} ${quote(value)} disagrees with principal ${quote(identity.principal)} (expects ${field} ${quote(expected)})`
  return undefined
}

/** A value quoted for a configuration error sentence: the value itself, bounded, never anything else from the process. */
const quote = (value: string): string => JSON.stringify(value)
