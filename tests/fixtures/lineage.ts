/**
 * Identifiers and header metadata shared by the two processes of the 2c-4 adversarial
 * lineage matrix. Process A persists the chain; process B reads it cold.
 */
import type { SessionHeaderMeta, SessionId } from '@deepseek-ai/dsh-session'

export const MASTER_ID = 'orchestrator-2c4'
export const TICKET_ID = 'ticket-2c4'
export const WORKER_ID = `worker-${TICKET_ID}`
export const MID_CHILD = 'mid-child'
export const PLAIN_ROOT = 'plain-root'
export const ROUTER_SHAPED_ROOT = 'router-shaped-root'
export const FORK_WORKER = 'fork-ordinary-worker'
export const FORK_ORPHAN = 'fork-ordinary-orphan'
export const SIDE_WORKER = 'side-from-worker'
export const SIDE_ORPHAN = 'side-orphan'
export const REWIND_WORKER = 'rewind-from-worker'
export const REWIND_ORPHAN = 'rewind-orphan'
export const FORK_SOURCE = 'fork-source'
export const SEEDED_FORK = 'seeded-fork'
export const MID_TO_MASTER = 'mid-to-master'
export const INCOMPLETE_PARENT = 'incomplete-parent'
export const MISSING_PARENT = 'missing-parent'
/** Exact walk bound of `Sessions.lineage` (`MAX_LINEAGE_DEPTH`). */
export const DEPTH = 64
export const depthId = (index: number): string => `depth-${index}`
export const shortId = (index: number): string => `short-${index}`
/** Last Session of the 64-node chain: its descendant is `depth-exceeded`. */
export const DEEP_PARENT = depthId(DEPTH)
/** Last Session of the 63-node chain: its descendant is a positively proven independent root. */
export const SHORT_PARENT = shortId(DEPTH - 1)

/** Header metadata of a new subagent leaf under `parentSession`. */
export const leafMeta = (parentSession: string, cwd: string): SessionHeaderMeta => ({
  parentSession: parentSession as SessionId,
  origin: 'subagent',
  delegationDepth: 1,
  isSeeded: false,
  cwd,
})
