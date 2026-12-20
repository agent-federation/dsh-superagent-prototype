/** Bounded per-Ticket counts of Worker capability denials: tool name, refusal class and count, never arguments or paths. */
import { KV } from '../kv.ts'
import type { CapabilityDenialReason } from './capabilities.ts'
import type { Store } from './store.ts'

/** The distinct tool names one Ticket's denial counter keeps before folding further names into an overflow tally. */
export const CAPABILITY_DENIED_MAX_TOOLS = 32
/** The longest tool name a denial counter stores; a longer model-supplied name is cut, never kept whole. */
export const CAPABILITY_DENIED_TOOL_NAME_LIMIT = 64

/** Counts of one job: how many denials and by which refusal class, with the last time seen. */
export interface CapabilityDeniedTally {
  count: number
  reasons: Partial<Record<CapabilityDenialReason, number>>
  lastAt: string
}
/** One tool's denial count on a Ticket, with the refusal classes that produced it. */
export interface CapabilityDeniedTool extends CapabilityDeniedTally { tool: string }
/** A Ticket's bounded capability-denial counter: one fixed-size record, with no per-call history. */
export interface CapabilityDeniedCounter {
  ticketId: string
  total: number
  tools: CapabilityDeniedTool[]
  /** Denials of further distinct tool names once `tools` reached its bound; the class tallies stay bounded too. */
  overflow?: CapabilityDeniedTally
  updatedAt: string
}
/** All Tickets' counters as the panel state and aggregate export expose them. */
export interface CapabilityDeniedSummary {
  total: number
  tools: { tool: string; count: number }[]
  tickets: CapabilityDeniedCounter[]
}
type DenialReader = Pick<Store, 'get' | 'keys'>
type DenialWriter = Pick<Store, 'get' | 'set' | 'atomic'>

const normalizeTool = (tool: string): string => {
  const name = typeof tool === 'string' ? tool.trim() : ''
  return (name || 'unknown').slice(0, CAPABILITY_DENIED_TOOL_NAME_LIMIT)
}
const tally = (current: CapabilityDeniedTally | undefined, reason: CapabilityDenialReason, at: string): CapabilityDeniedTally => ({
  count: (current?.count ?? 0) + 1,
  reasons: { ...current?.reasons, [reason]: (current?.reasons?.[reason] ?? 0) + 1 },
  lastAt: at,
})

/** Reads every Ticket's capability-denial counter, newest update first. */
export function listCapabilityDenials(store: DenialReader): CapabilityDeniedCounter[] {
  return store.keys(KV.capability.denied)
    .map(key => store.get(key as never) as CapabilityDeniedCounter | undefined)
    .filter((counter): counter is CapabilityDeniedCounter => counter !== undefined && counter.total > 0)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.ticketId.localeCompare(b.ticketId))
}

/** Reads one Ticket's capability-denial counter, or undefined when it has none. */
export function readCapabilityDenial(store: DenialReader, ticketId: string): CapabilityDeniedCounter | undefined {
  const counter = store.get(KV.capability.denied(ticketId))
  return counter && counter.total > 0 ? counter : undefined
}

/** Aggregates all Tickets' bounded denial counters across tools for the panel state and aggregate export. */
export function capabilityDeniedSummary(store: DenialReader): CapabilityDeniedSummary {
  const tickets = listCapabilityDenials(store)
  const byTool = new Map<string, number>()
  for (const counter of tickets) for (const tool of counter.tools) byTool.set(tool.tool, (byTool.get(tool.tool) ?? 0) + tool.count)
  return {
    total: tickets.reduce((sum, counter) => sum + counter.total, 0),
    tools: [...byTool].map(([tool, count]) => ({ tool, count })).sort((a, b) => a.tool.localeCompare(b.tool)),
    tickets,
  }
}

/**
 * Records Worker capability denials as bounded counts per Ticket and tool name.
 * The counter keeps only the tool name and a fixed refusal class, never the arguments or
 * path, and folds distinct tool names past {@link CAPABILITY_DENIED_MAX_TOOLS} into `overflow`.
 */
export class CapabilityDenials {
  constructor(private readonly store: DenialWriter) {}
  /** Increments one Ticket's counter for `tool` and `reason`, keeping the record bounded. */
  record(ticketId: string, tool: string, reason: CapabilityDenialReason, at = new Date().toISOString()): void {
    const key = KV.capability.denied(ticketId)
    this.store.atomic(() => {
      const current = this.store.get(key)
      const counter: CapabilityDeniedCounter = current ?? { ticketId, total: 0, tools: [], updatedAt: at }
      const name = normalizeTool(tool)
      const index = counter.tools.findIndex(item => item.tool === name)
      let tools = counter.tools
      let overflow = counter.overflow
      if (index >= 0) {
        tools = counter.tools.map((item, position) => position === index ? { ...item, ...tally(item, reason, at), tool: item.tool } : item)
      } else if (counter.tools.length < CAPABILITY_DENIED_MAX_TOOLS) {
        tools = [...counter.tools, { tool: name, count: 1, reasons: { [reason]: 1 }, lastAt: at }]
      } else {
        overflow = tally(overflow, reason, at)
      }
      this.store.set(key, { ticketId, total: counter.total + 1, tools, ...(overflow ? { overflow } : {}), updatedAt: at })
    })
  }
}
