/** Fixed, reviewed SQL statements for the five closed diagnostics queries and the execution-mode probes. No caller SQL exists. */

export type SqlParamKind = 'text' | 'int'

export interface SqlParamDefinition {
  readonly name: string
  readonly kind: SqlParamKind
}

export interface SqlStepDefinition {
  readonly id: string
  readonly sql: string
  readonly params: readonly SqlParamDefinition[]
  /** Internal gate/test probe, never reachable through the diagnostics handler. */
  readonly probe?: true
  /** Mode B helper implements this probe without SQL (test-only sleep/fork hooks). */
  readonly special?: true
}

const SAME_TICKET_CHECK = `
  SELECT t.id AS id, t.value AS value,
    EXISTS(SELECT 1 FROM trigger tr WHERE tr.id = json_extract(t.value, '$.origin.triggerId')) AS origin_exists,
    (SELECT COUNT(*) FROM json_each(COALESCE(json_extract(t.value, '$.origin.triggerIds'), json('[]'))) j
       WHERE NOT EXISTS (SELECT 1 FROM trigger tr2 WHERE tr2.id = j.value)) AS missing_origin_count,
    EXISTS(SELECT 1 FROM decision d WHERE d.id = json_extract(t.value, '$.decisionId')) AS decision_exists,
    (SELECT COUNT(*) FROM json_each(COALESCE(json_extract(t.value, '$.follows'), json('[]'))) f
       WHERE NOT EXISTS (SELECT 1 FROM thread th WHERE th.key = json_extract(f.value, '$.thread'))) AS missing_follow_count`

const TICKET_COLUMN = 'SELECT t.id AS id, t.value AS value FROM ticket t'
const TICKET_WINDOW = `(? IS NULL OR json_extract(t.value, '$.updatedAt') >= ?)
  AND (? IS NULL OR json_extract(t.value, '$.updatedAt') <= ?)`

export const SQL_STEPS: Readonly<Record<string, SqlStepDefinition>> = Object.freeze({
  'ticket_invariants.open_tickets': {
    id: 'ticket_invariants.open_tickets',
    sql: `${SAME_TICKET_CHECK}
  FROM ticket t
  WHERE t.open = 1
  ORDER BY t.rowid DESC
  LIMIT ?`,
    params: [],
  },
  'ticket_invariants.ended_tickets': {
    id: 'ticket_invariants.ended_tickets',
    sql: `${SAME_TICKET_CHECK}
  FROM ticket t
  WHERE t.open IS NULL AND ${TICKET_WINDOW}
  ORDER BY json_extract(t.value, '$.updatedAt') DESC, t.id DESC
  LIMIT ?`,
    params: [
      { name: 'since1', kind: 'text' }, { name: 'since2', kind: 'text' },
      { name: 'until1', kind: 'text' }, { name: 'until2', kind: 'text' },
    ],
  },
  'ticket_invariants.threads': {
    id: 'ticket_invariants.threads',
    sql: `SELECT t.key AS key, t.value AS value,
    (SELECT COUNT(*) FROM json_each(COALESCE(json_extract(t.value, '$.subscriptions'), json('[]'))) j
       WHERE NOT EXISTS (SELECT 1 FROM ticket x WHERE x.id = j.value)) AS missing_subscription_count
  FROM thread t
  ORDER BY t.rowid
  LIMIT ?`,
    params: [],
  },
  'ticket_invariants.dispositions': {
    id: 'ticket_invariants.dispositions',
    sql: `SELECT d.id AS id, d.value AS value,
    (SELECT COUNT(*) FROM json_each(COALESCE(json_extract(d.value, '$.fanout'), json('[]'))) j
       WHERE NOT EXISTS (SELECT 1 FROM ticket x WHERE x.id = j.value)) AS missing_ticket_count,
    EXISTS(SELECT 1 FROM decision x WHERE x.id = json_extract(d.value, '$.decisionId')) AS decision_exists
  FROM disposition d
  ORDER BY d.rowid
  LIMIT ?`,
    params: [],
  },

  'assignment_state.open_tickets': {
    id: 'assignment_state.open_tickets',
    sql: `${TICKET_COLUMN}
  WHERE t.open = 1
  ORDER BY t.rowid DESC
  LIMIT ?`,
    params: [],
  },
  'assignment_state.ended_tickets': {
    id: 'assignment_state.ended_tickets',
    sql: `${TICKET_COLUMN}
  WHERE t.open IS NULL AND ${TICKET_WINDOW}
  ORDER BY json_extract(t.value, '$.updatedAt') DESC, t.id DESC
  LIMIT ?`,
    params: [
      { name: 'since1', kind: 'text' }, { name: 'since2', kind: 'text' },
      { name: 'until1', kind: 'text' }, { name: 'until2', kind: 'text' },
    ],
  },

  'capability_denials.counters': {
    id: 'capability_denials.counters',
    sql: `SELECT kv.key AS key, kv.value AS value
  FROM kv
  WHERE kv.key >= 'capability-denied' || ':' AND kv.key < 'capability-denied' || ';'
  ORDER BY kv.key
  LIMIT ?`,
    params: [],
  },
  'capability_denials.aggregate': {
    id: 'capability_denials.aggregate',
    sql: `SELECT kv.value AS value
  FROM kv
  WHERE kv.key = 'capability-denied' || '-aggregate'
  LIMIT ?`,
    params: [],
  },

  'regrets.tickets': {
    id: 'regrets.tickets',
    sql: `SELECT t.id AS id, t.value AS value, d.value AS disposition_value
  FROM ticket t
  LEFT JOIN disposition d ON d.id = json_extract(t.value, '$.origin.triggerId')
  WHERE ${TICKET_WINDOW}
  ORDER BY json_extract(t.value, '$.updatedAt') DESC, t.id DESC
  LIMIT ?`,
    params: [
      { name: 'since1', kind: 'text' }, { name: 'since2', kind: 'text' },
      { name: 'until1', kind: 'text' }, { name: 'until2', kind: 'text' },
    ],
  },

  'operational_queue.threads': {
    id: 'operational_queue.threads',
    sql: `SELECT t.key AS key, t.value AS value
  FROM thread t
  WHERE t.active = 1
  ORDER BY t.rowid
  LIMIT ?`,
    params: [],
  },
  'operational_queue.decisions': {
    id: 'operational_queue.decisions',
    sql: `SELECT d.id AS id, d.thread AS thread, d.value AS value, t.value AS thread_value, t.active AS thread_active
  FROM decision d
  LEFT JOIN thread t ON t.key = d.thread
  ORDER BY d.rowid DESC
  LIMIT ?`,
    params: [],
  },
  'operational_queue.effects': {
    id: 'operational_queue.effects',
    sql: `SELECT e.kind AS kind, e.key AS key, e.attempts AS attempts, e.due AS due, e.since AS since
  FROM effect e
  ORDER BY e.seq
  LIMIT ?`,
    params: [],
  },
  'operational_queue.outbox': {
    id: 'operational_queue.outbox',
    sql: `SELECT o.id AS id, o.value AS value, COALESCE(e.attempts, 0) AS attempts
  FROM outbox o
  LEFT JOIN effect e ON e.kind = 'reply' AND e.key = o.id
  ORDER BY o.rowid DESC
  LIMIT ?`,
    params: [],
  },

  'diagnostic_probe.one': {
    id: 'diagnostic_probe.one',
    sql: 'SELECT 1 AS one LIMIT ?',
    params: [],
    probe: true,
  },
  'diagnostic_probe.expensive': {
    id: 'diagnostic_probe.expensive',
    sql: `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 100000000)
  SELECT COUNT(*) AS n FROM c LIMIT ?`,
    params: [],
    probe: true,
  },
  'diagnostic_probe.memory': {
    id: 'diagnostic_probe.memory',
    // The helper allocates and touches the memory itself: RANDOMBLOB spends
    // enough CPU generating bytes that a loaded machine can hit RLIMIT_CPU
    // before the cgroup memory cap, making the memory-limit test flaky.
    sql: '',
    params: [],
    probe: true,
    special: true,
  },
  'diagnostic_probe.write': {
    id: 'diagnostic_probe.write',
    sql: 'CREATE TABLE diagnostics_write_probe (x INTEGER)',
    params: [],
    probe: true,
  },
  'diagnostic_probe.sleep': {
    id: 'diagnostic_probe.sleep',
    sql: '',
    params: [],
    probe: true,
    special: true,
  },
  'diagnostic_probe.fork': {
    id: 'diagnostic_probe.fork',
    sql: '',
    params: [],
    probe: true,
    special: true,
  },
  'diagnostic_probe.syscalls': {
    id: 'diagnostic_probe.syscalls',
    sql: '',
    params: [],
    probe: true,
    special: true,
  },
})

/** Ordered SQL steps each closed query reads in one shared budget and read snapshot. */
export const QUERY_STEPS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ticket_invariants: ['ticket_invariants.open_tickets', 'ticket_invariants.ended_tickets', 'ticket_invariants.threads', 'ticket_invariants.dispositions'],
  assignment_state: ['assignment_state.open_tickets', 'assignment_state.ended_tickets'],
  capability_denials: ['capability_denials.counters', 'capability_denials.aggregate'],
  regrets: ['regrets.tickets'],
  operational_queue: ['operational_queue.threads', 'operational_queue.decisions', 'operational_queue.effects', 'operational_queue.outbox'],
})

/** Resolves a fixed step definition; unknown IDs are a programming error and throw rather than constructing SQL. */
export function sqlStep(id: string): SqlStepDefinition {
  const step = SQL_STEPS[id]
  if (!step) throw new Error(`Unknown diagnostics SQL step: ${id}`)
  return step
}
