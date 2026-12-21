/** Bounded per-Ticket counts of Worker capability denials: tool name, refusal class and count, never arguments or paths. */
import { KV } from '../kv.ts'
import type { CapabilityDenialReason } from './capabilities.ts'
import type { Store } from './store.ts'

/** The distinct tool names one Ticket's denial counter keeps before folding further names into an overflow tally. */
export const CAPABILITY_DENIED_MAX_TOOLS = 32
/** The distinct tool names the bounded aggregate record keeps before folding further names into `other`. */
export const CAPABILITY_DENIED_MAX_AGGREGATE_TOOLS = 128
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
/** The compact denial totals for frequently polled panel state: no per-Ticket counters. */
export interface CapabilityDeniedState {
  total: number
  tools: { tool: string; count: number }[]
  /** Denials of further distinct tool names once the aggregate `tools` reached its bound. */
  other?: number
}
/** The bounded aggregate record kept alongside per-Ticket counters, so state polls read one key. */
export interface CapabilityDeniedAggregate extends CapabilityDeniedState { updatedAt: string }
/** All Tickets' counters as the aggregate export exposes them. */
export interface CapabilityDeniedSummary extends CapabilityDeniedState {
  tickets: CapabilityDeniedCounter[]
}
type DenialReader = Pick<Store, 'get' | 'keys'>
type DenialStateReader = Pick<Store, 'get'>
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

/** Reads the compact aggregate record alone; GET state polling never scans historical Ticket counters. */
export function readCapabilityDeniedState(store: DenialStateReader): CapabilityDeniedState {
  const aggregate = store.get(KV.capability.deniedAggregate)
  if (!aggregate) return { total: 0, tools: [] }
  return { total: aggregate.total,
    tools: aggregate.tools.slice().sort((a, b) => a.tool.localeCompare(b.tool)),
    ...(aggregate.other ? { other: aggregate.other } : {}) }
}

/** Aggregates all Tickets' denial counters into the compact state totals plus each Ticket's counter for the export. */
export function capabilityDeniedSummary(store: DenialReader): CapabilityDeniedSummary {
  return { ...readCapabilityDeniedState(store), tickets: listCapabilityDenials(store) }
}

/**
 * Records Worker capability denials as bounded counts per Ticket and tool name.
 * The counter keeps only the tool name and a fixed refusal class, never the arguments or
 * path, and folds distinct tool names past {@link CAPABILITY_DENIED_MAX_TOOLS} into `overflow`.
 */
export class CapabilityDenials {
  constructor(private readonly store: DenialWriter) {}
  /**
   * Increments one Ticket's counter and the compact aggregate record for `tool` and `reason`,
   * keeping both records bounded.
   */
  record(ticketId: string, tool: string, reason: CapabilityDenialReason, at = new Date().toISOString()): void {
    const key = KV.capability.denied(ticketId)
    const aggregateKey = KV.capability.deniedAggregate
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
      // The global aggregate records every normalized tool name independently of whether
      // the Ticket counter retained it: an existing entry, a new one while capacity remains,
      // or `other`, so `total` always equals the sum of named counts and `other`.
      const aggregate: CapabilityDeniedAggregate = this.store.get(aggregateKey) ?? { total: 0, tools: [], updatedAt: at }
      let aggregateTools = aggregate.tools
      let other = aggregate.other
      const position = aggregate.tools.findIndex(item => item.tool === name)
      if (position >= 0) {
        aggregateTools = aggregate.tools.map((item, atPosition) => atPosition === position ? { ...item, count: item.count + 1 } : item)
      } else if (aggregate.tools.length < CAPABILITY_DENIED_MAX_AGGREGATE_TOOLS) {
        aggregateTools = [...aggregate.tools, { tool: name, count: 1 }]
      } else {
        other = (other ?? 0) + 1
      }
      this.store.set(key, { ticketId, total: counter.total + 1, tools, ...(overflow ? { overflow } : {}), updatedAt: at })
      this.store.set(aggregateKey, { total: aggregate.total + 1, tools: aggregateTools, ...(other ? { other } : {}), updatedAt: at })
    })
  }
}
