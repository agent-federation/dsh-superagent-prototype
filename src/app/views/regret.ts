/** Regret facts on Ticket dispositions: a Ticket's fact and the per-admission-rule aggregate export. */
import type { Regret, Ticket } from '../../core/index.ts'
import { capabilityDeniedSummary, type CapabilityDeniedSummary } from '../capability-denials.ts'
import type { Store } from '../store.ts'

export const REGRET_AGGREGATE_SCHEMA_VERSION = 2
/** Per-rule regret counts: the Tickets accepted under an admission rule and how many of them carry a regret fact. */
export interface RuleRegretAggregate {
  ruleId: string
  ruleName: string
  accepted: number
  regrets: number
}
export interface RegretAggregateView {
  schemaVersion: typeof REGRET_AGGREGATE_SCHEMA_VERSION
  rules: RuleRegretAggregate[]
  /** Disposition-independent counts of Worker capability denials, per Ticket and tool name. */
  capabilityDenied: CapabilityDeniedSummary
}

/** The regret fact recorded on a Ticket's disposition (its origin Trigger's disposition), if any. */
export const ticketRegret = (store: Pick<Store, 'triggers'>, ticket: Pick<Ticket, 'origin'>): Regret | undefined =>
  store.triggers.disposition(ticket.origin.triggerId)?.regret

/**
 * Aggregates all Tickets by the admission rules their Mandate matched. Every configured rule is listed in policy
 * order; a rule id retained on a Ticket but no longer configured follows in id order. Multi-rule Tickets count once
 * under each matched rule, and Tickets with no matched rules (such as explicitly routed requests) appear under none.
 */
export function regretAggregate(store: Pick<Store, 'settings' | 'tickets' | 'triggers' | 'get' | 'keys'>): RegretAggregateView {
  const rules = store.settings().policy.rules
  const rows = new Map<string, RuleRegretAggregate>()
  for (const rule of rules) rows.set(rule.id, { ruleId: rule.id, ruleName: rule.name, accepted: 0, regrets: 0 })
  for (const ticket of store.tickets.list()) {
    const regret = ticketRegret(store, ticket)
    for (const ruleId of new Set(ticket.mandate.basis.rules ?? [])) {
      let row = rows.get(ruleId)
      if (!row) rows.set(ruleId, row = { ruleId, ruleName: ruleId, accepted: 0, regrets: 0 })
      row.accepted += 1
      if (regret) row.regrets += 1
    }
  }
  const ordered = rules.map(rule => rows.get(rule.id)!)
  const removed = [...rows.values()].filter(row => !rules.some(rule => rule.id === row.ruleId))
    .sort((a, b) => a.ruleId.localeCompare(b.ruleId))
  return { schemaVersion: REGRET_AGGREGATE_SCHEMA_VERSION, rules: [...ordered, ...removed], capabilityDenied: capabilityDeniedSummary(store) }
}
