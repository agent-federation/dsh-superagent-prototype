/** Identifier allowlist, default redaction and opaque-reference helpers for the private diagnostics response. */
import { createHash } from 'node:crypto'

/** SHA-256-derived opaque 32-hex identifier, stable for the same inputs and never reversible. */
export function opaqueId(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

/** An opaque SHA-256-derived 32-hex internal domain ID; non-opaque legacy ids are re-hashed, never emitted verbatim. */
export function safeInternalId(value: string): string {
  return /^[0-9a-f]{32}$/.test(value) ? value : opaqueId('internal-id', value)
}

/** Evidence ref built only from an allowlisted opaque internal ID, or `redacted` when none exists. */
export function ticketRef(ticketId: string): string { return `ticket/${safeInternalId(ticketId)}` }
export function decisionRef(decisionId: string): string { return `decision/${safeInternalId(decisionId)}` }

/** Fixed built-in DSH / orchestrator tool names whose denial counts may be projected in the private response. */
export const DIAGNOSTICS_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  'read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill',
  'web_search', 'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents',
  'interrupt_agent', 'orchestrator_read', 'orchestrator_ack', 'orchestrator_report', 'orchestrator_thread_unrelated',
  'orchestrator_thread_follow', 'orchestrator_trigger_handback',
])

/** Maps a possibly model-supplied tool name to an allowlisted built-in name or the folded bucket `unlisted`. */
export function allowlistedToolName(tool: string): string {
  return DIAGNOSTICS_TOOL_ALLOWLIST.has(tool) ? tool : 'unlisted'
}

/** Fixed evidence source names used in findings; never a caller-supplied string. */
export const EVIDENCE_SOURCES = {
  ticket: 'store.ticket',
  thread: 'store.thread',
  disposition: 'store.disposition',
  decision: 'store.decision',
  kv: 'store.kv',
  effect: 'store.effect',
  outbox: 'store.outbox',
  health: 'host.health',
  session: 'host.sessions',
} as const

/** Redacted fields reported for regret findings: source-native PR/repository/SHA/url/message never leave the handler. */
export const REGRET_REDACTED_FIELDS = ['repository', 'pullRequest', 'sha', 'url', 'message'] as const
