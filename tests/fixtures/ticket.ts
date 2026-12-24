import type { Ticket } from '../../src/core/index.ts'

/** A live Ticket whose execution directory is `directory`, for integration tests that do not run the Engine. */
export function testTicket(id: string, directory: string, title = `Ticket ${id}`): Ticket {
  return {
    id,
    title,
    decisionId: `decision-${id}`,
    mandate: {
      strength: 'explicit',
      policyVersion: 'policy-test',
      basis: { via: 'addressed', addressed: 'mention' },
      actor: { source: 'github', id: 'alice' },
      scope: 'test',
    },
    channels: [],
    assignments: [],
    inputs: [],
    undelivered: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    origin: { triggerId: `trigger-${id}`, triggerIds: [`trigger-${id}`] },
    execution: { name: id, directory, assignment: `prove ${id}` },
  }
}
