/** Startup reconciliation of stale running Assignments, seeded into the store before the Runtime opens. */
import { afterEach, expect, it, vi } from 'vitest'
import type { Ticket, Trigger, TriggerDisposition } from '../src/core/index.ts'
import { ticketCard } from '../src/app/cards.ts'
import { workerSessionId } from '../src/executor/dsh.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const waiting = { state: 'waiting' as const, summary: 'waiting for review', at: '2026-11-06T00:01:00.000Z' }
function ticket(id: string, createdAt: string, follows: Ticket['follows'], overrides: Partial<Ticket> = {}): Ticket {
  return { id, title: id, decisionId: `decision-${id}`, channels: [],
    mandate: { strength: 'explicit', policyVersion: 'policy', basis: { via: 'listed' }, actor: { source: 'feishu', id: 'ou_alice' }, scope: 'scope' },
    assignments: [{ id: `assignment:${id}:0`, state: 'running', createdAt, startedAt: createdAt, report: waiting }],
    inputs: [], undelivered: [], follows, createdAt, updatedAt: createdAt,
    origin: { triggerId: `trigger-${id}`, triggerIds: [] }, ...overrides }
}
/** A person's follow-up on a Ticket's own Thread, delivered and taken into a worker step before the Thread closed. */
function followup(id: string, ticketId: string): { trigger: Trigger; disposition: TriggerDisposition; input: Ticket['inputs'][number] } {
  const trigger: Trigger = { id: `followup-${id}`, source: 'github', threads: [{ source: 'github', id: `acme/widgets#${id}` }],
    actor: { source: 'github', id: 'alice' }, human: true, at: '2026-11-05T00:20:00.000Z', text: 'Also fix the second login path.', meta: {} }
  const disposition: TriggerDisposition = { fanout: [ticketId], acked: [ticketId], at: '2026-11-05T00:21:00.000Z' }
  const input: Ticket['inputs'][number] = { id: `input:${trigger.id}`, kind: 'trigger', triggerId: trigger.id, human: true,
    at: '2026-11-05T00:20:00.000Z', readAt: '2026-11-05T00:20:00.000Z' }
  return { trigger, disposition, input }
}

it('ends stale running Assignments on startup with explicit reasons, preserves unfinished closed-Thread work, leaves live ones running, and logs one line per reconciled Ticket', async () => {
  const merged = ticket('stale-merged', '2026-11-01T00:00:00.000Z', [{ thread: 'github:acme/widgets#25', own: true,
    closed: { at: '2026-11-07T00:00:00.000Z', outcome: 'merged' } }])
  const closed = ticket('stale-closed', '2026-11-02T00:00:00.000Z', [{ thread: 'github:acme/widgets#26', own: false,
    closed: { at: '2026-11-07T00:00:00.000Z', outcome: 'closed' } }])
  const gone = ticket('stale-gone', '2026-11-03T00:00:00.000Z', [{ thread: 'github:acme/widgets#27', own: true }])
  const live = ticket('live', '2026-11-04T00:00:00.000Z', [{ thread: 'github:acme/widgets#28', own: true }])
  const followLive = followup('follow-live', 'followup-live'), followGone = followup('follow-gone', 'followup-gone')
  const progress = { state: 'progress' as const, summary: 'continuing the follow-up', at: '2026-11-05T00:10:00.000Z' }
  const unfinishedLive = ticket('followup-live', '2026-11-05T00:00:00.000Z', [{ thread: 'github:acme/widgets#29', own: true,
    closed: { at: '2026-11-08T00:00:00.000Z', outcome: 'merged' } }], {
    assignments: [{ id: 'assignment:followup-live:0', state: 'running', createdAt: '2026-11-05T00:00:00.000Z',
      startedAt: '2026-11-05T00:00:00.000Z', report: progress }],
    inputs: [followLive.input], undelivered: [],
  })
  const unfinishedGone = ticket('followup-gone', '2026-11-06T00:00:00.000Z', [{ thread: 'github:acme/widgets#30', own: true,
    closed: { at: '2026-11-08T00:00:00.000Z', outcome: 'closed' } }], {
    assignments: [{ id: 'assignment:followup-gone:0', state: 'running', createdAt: '2026-11-06T00:00:00.000Z',
      startedAt: '2026-11-06T00:00:00.000Z', report: progress }],
    inputs: [followGone.input], undelivered: [],
  })
  // The Thread closed before this later Assignment was created; it has not reported ready.
  const resumedLive = ticket('resumed-live', '2026-11-07T00:00:00.000Z', [{ thread: 'github:acme/widgets#31', own: true,
    closed: { at: '2026-11-07T00:30:00.000Z', outcome: 'merged' } }], {
    assignments: [{ id: 'assignment:resumed-live:0', state: 'running', createdAt: '2026-11-07T01:00:00.000Z',
      startedAt: '2026-11-07T01:00:00.000Z' }],
  })
  const logs: unknown[][] = []
  h = await startRuntime(store => {
    for (const item of [merged, closed, gone, live, unfinishedLive, unfinishedGone, resumedLive]) store.tickets.save(item)
    for (const item of [followLive, followGone]) { store.triggers.save(item.trigger); store.triggers.saveDisposition(item.trigger.id, item.disposition) }
    // Hold launches queued by restart recovery so hostRestarted states stay observable.
    store.saveSettings({ ...store.settings(), paused: true })
  }, ctx => {
    vi.spyOn(ctx.logger, 'info').mockImplementation((...args: unknown[]) => { logs.push(args) })
    const agents = ctx.agents as unknown as Map<string, { id: string; status: string; cancel: ReturnType<typeof vi.fn>; whenIdle: () => Promise<void> }>
    // A restart within the process leaves its Sessions loaded at work; an Executor's own Session is at rest.
    for (const id of ['live', 'followup-live', 'resumed-live']) {
      const agent = { id: workerSessionId(id), status: id === 'live' ? 'idle' : 'running', cancel: vi.fn(), whenIdle: async () => {} }
      agents.set(agent.id, agent)
    }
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
  // The Sessions DSH still holds are decided by a probe that may finish after `startRuntime` returns, so the start's own
  // recovery is awaited by asking again: it changes nothing a second time.
  await h!.runtime.executor.resume()
  await h!.runtime.executor.resume()
  // Unfinished closed-Thread work whose Session is still at work, with its turn's end on record, keeps normal restart
  // recovery; a turn no runtime recorded ending did not survive, and its restarted Ticket is recorded interrupted (#380).
  for (const id of ['followup-live', 'resumed-live']) {
    const item = state(id)
    expect(item.ended).toBeUndefined()
    if (item.assignments[0]!.endedReason === 'hostRestarted') {
      expect(item.assignments[1]).toMatchObject({ state: 'pending' })
      expect(item.inputs).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'text', text: expect.stringContaining('The host restarted') })]))
      expect(ticketCard(item)).not.toHaveProperty('ended_reason')
    } else expect(item.assignments).toEqual([
      { ...item.assignments[0]!, state: 'ended', endedReason: 'interrupted' }])
  }
  // A closed Thread with unfinished work and no worker Session still reconciles as sessionMissing.
  expect(state('followup-gone').ended).toBeUndefined()
  expect(state('followup-gone').assignments).toEqual([expect.objectContaining({ state: 'ended', endedReason: 'sessionMissing' })])
  expect(state('followup-gone').inputs).toEqual([followGone.input])
  // A running Assignment with an open followed Thread whose Session is at rest runs in no worker: nothing resumes it, and it is
  // recorded interrupted, leaving the Ticket open and idle for a deliberate retry (#380).
  const liveTicket = state('live')
  expect(liveTicket.ended).toBeUndefined()
  expect(liveTicket.assignments).toEqual([expect.objectContaining({ id: 'assignment:live:0', state: 'ended', endedReason: 'interrupted' })])
  expect(liveTicket.inputs).toEqual([])
  expect(ticketCard(liveTicket)).toMatchObject({ state: 'person/interrupted', ended_reason: 'dsh-superagent restarted and no worker process was verifiably alive' })
  expect(reconciled().map(args => args[1])).toEqual(['stale-merged', 'stale-closed', 'stale-gone', 'followup-gone'])
  expect(reconciled().map(args => args[3])).toEqual([
    'threadMerged: The followed Thread merged', 'threadClosed: The followed Thread closed',
    'sessionMissing: The worker Session no longer exists', 'sessionMissing: The worker Session no longer exists'])
  // Re-running startup reconciliation changes and logs nothing more.
  logs.length = 0
  await h!.runtime.executor.resume()
  expect(reconciled()).toEqual([])
  expect(state('live').assignments).toEqual([expect.objectContaining({ id: 'assignment:live:0', state: 'ended', endedReason: 'interrupted' })])
})
