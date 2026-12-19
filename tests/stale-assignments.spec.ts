/** Startup reconciliation of stale running Assignments, seeded into the store before the Runtime opens. */
import { afterEach, expect, it, vi } from 'vitest'
import type { Ticket } from '../src/core/index.ts'
import { ticketCard } from '../src/app/cards.ts'
import { workerSessionId } from '../src/executor/dsh.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const waiting = { state: 'waiting' as const, summary: 'waiting for review', at: '2026-11-06T00:01:00.000Z' }
function ticket(id: string, createdAt: string, follows: Ticket['follows']): Ticket {
  return { id, title: id, decisionId: `decision-${id}`, channels: [],
    mandate: { strength: 'explicit', policyVersion: 'policy', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: 'scope' },
    assignments: [{ id: `assignment:${id}:0`, state: 'running', createdAt, startedAt: createdAt, report: waiting }],
    inputs: [], undelivered: [], follows, createdAt, updatedAt: createdAt,
    origin: { triggerId: `trigger-${id}`, triggerIds: [] } }
}

it('ends stale running Assignments on startup with explicit reasons, leaves live ones running, and logs one line per reconciled Ticket', async () => {
  const merged = ticket('stale-merged', '2026-11-01T00:00:00.000Z', [{ thread: 'github:acme/widgets#25', own: true,
    closed: { at: '2026-11-07T00:00:00.000Z', outcome: 'merged' } }])
  const closed = ticket('stale-closed', '2026-11-02T00:00:00.000Z', [{ thread: 'github:acme/widgets#26', own: false,
    closed: { at: '2026-11-07T00:00:00.000Z', outcome: 'closed' } }])
  const gone = ticket('stale-gone', '2026-11-03T00:00:00.000Z', [{ thread: 'github:acme/widgets#27', own: true }])
  const live = ticket('live', '2026-11-04T00:00:00.000Z', [{ thread: 'github:acme/widgets#28', own: true }])
  const logs: unknown[][] = []
  h = await startRuntime(store => { for (const item of [merged, closed, gone, live]) store.tickets.save(item) }, ctx => {
    vi.spyOn(ctx.logger, 'info').mockImplementation((...args: unknown[]) => { logs.push(args) })
    const agent = { id: workerSessionId('live'), status: 'idle', cancel: vi.fn(), whenIdle: async () => {} }
    ;(ctx.agents as unknown as Map<string, typeof agent>).set(agent.id, agent)
  })
  const state = (id: string) => h!.runtime.store.tickets.get(id)!
  const reconciled = () => logs.filter(args => typeof args[0] === 'string' && args[0].startsWith('dsh-superagent reconciled'))
  for (const [id, reason, text] of [
    ['stale-merged', 'threadMerged', 'The followed Thread merged'],
    ['stale-closed', 'threadClosed', 'The followed Thread closed'],
    ['stale-gone', 'sessionMissing', 'The worker Session no longer exists'],
  ] as const) {
    const item = state(id)
    expect(item.ended).toBeUndefined()
    expect(item.assignments).toEqual([expect.objectContaining({ state: 'ended', endedReason: reason, endedAt: expect.any(String) })])
    expect(ticketCard(item)).toMatchObject({ state: 'idle', ended_reason: text })
  }
  // A running Assignment with an open followed Thread and an existing worker Session is left untouched.
  const liveTicket = state('live')
  expect(liveTicket.ended).toBeUndefined()
  expect(liveTicket.assignments).toEqual([expect.objectContaining({ id: 'assignment:live:0', state: 'running' })])
  expect(liveTicket.assignments[0]).not.toHaveProperty('endedReason')
  expect(ticketCard(liveTicket)).not.toHaveProperty('ended_reason')
  expect(reconciled().map(args => args[1])).toEqual(['stale-merged', 'stale-closed', 'stale-gone'])
  expect(reconciled().map(args => args[3])).toEqual([
    'threadMerged: The followed Thread merged', 'threadClosed: The followed Thread closed', 'sessionMissing: The worker Session no longer exists'])
  // Re-running startup reconciliation changes and logs nothing more.
  logs.length = 0
  await h!.runtime.executor.resume()
  expect(reconciled()).toEqual([])
  expect(state('live').assignments).toEqual([expect.objectContaining({ id: 'assignment:live:0', state: 'running' })])
})
