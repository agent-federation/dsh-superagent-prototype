/** The bound on one turn (#374): the silence bound and the turn budget, and the ending that follows each. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { latestAssignment, ticketStage, waitsForPerson, type Assignment } from '../src/core/index.ts'
import { TurnWatcher, turnActivity, turnBegan, type TurnBound, type TurnSubject } from '../src/executor/watcher.ts'

import { feishu, startRuntime, type Host } from './fixtures/host.ts'

const MINUTE = 60_000
// The watcher's own clock is this file's: the fake timers below, and the fixture's real-CLI timings, must not move it.
const clockNow = () => now
let now = 0
/** An Assignment whose turn began at `began` and last heard from at `spoke`. */
const assignment = (began: string, spoke?: string, created = began): Assignment => ({
  id: 'assignment:turn:0', state: 'running', createdAt: created, startedAt: began,
  ...spoke ? { turn: { turnMessageAt: spoke } } : {} })
/** The subject a watcher reads, over values a test sets; `end` records what it was asked to end. */
function subject(overrides: Partial<TurnSubject> = {}) {
  // The clock starts at the Assignment's beginning and only the test moves it.
  let clock = Date.parse('2026-12-31T09:00:00.000Z')
  const ended: TurnBound[] = []
  let running: Assignment | undefined = assignment(new Date(clock).toISOString())
  const reads = {
    running: () => running, holds: () => false, personAt: () => undefined,
    end: (_ticketId: string, _assignment: Assignment, bound: TurnBound) => { ended.push(bound); running = undefined; return true },
    intervalMs: 60_000, now: () => clock, bounds: () => ({ stallTimeoutMinutes: 30, turnTimeoutMinutes: 180 }),
  }
  return {
    reads: { ...reads, ...overrides }, ended,
    advance: (ms: number) => { clock += ms },
    setRunning: (next: Assignment | undefined) => { running = next },
    get running() { return running },
  }
}

describe('the turn watcher', () => {
  it('reads the turn it bounds from its recorded facts: its beginning and its last message', () => {
    const began = '2026-12-31T09:00:00.000Z', spoke = '2026-12-31T09:20:00.000Z'
    expect(turnBegan(assignment(began, spoke))).toBe(Date.parse(began))
    expect(turnActivity(assignment(began, spoke))).toBe(Date.parse(spoke))
    // Each fact is read in its order of authority: the turn's own start, where a message began it, the Assignment's start,
    // the Assignment's creation. It is not the earliest of them.
    const early = '2026-12-31T08:00:00.000Z'
    expect(turnBegan({ ...assignment(began, spoke), createdAt: early, turn: { turnMessageAt: spoke } })).toBe(Date.parse(began))
    expect(turnBegan({ ...assignment(began, spoke), createdAt: early, turn: { begunAt: spoke, turnMessageAt: spoke } })).toBe(Date.parse(spoke))
    expect(turnBegan({ ...assignment(began), createdAt: early, turn: { turnMessageAt: spoke } })).toBe(Date.parse(began))
    expect(turnActivity({ ...assignment(began), turn: { turnMessageAt: spoke } })).toBe(Date.parse(spoke))
  })
  it('bounds a turn that showed nothing for the silence bound as stalled', () => {
    const state = subject()
    const watcher = new TurnWatcher(state.reads)
    expect(watcher.passed('t', state.running!, Date.parse('2026-12-31T09:29:59.000Z'))).toBeUndefined()
    expect(watcher.passed('t', state.running!, Date.parse('2026-12-31T09:30:00.000Z'))).toBe('stalled')
  })
  it('answers the two bounds different questions: a heartbeat refreshes the silence and nothing of the budget', () => {
    const watcher = new TurnWatcher(subject().reads)
    // Three hours after it began, one message in near the end: 180m 30s of turn, and silent for 30 seconds.
    const spoke = assignment('2026-12-31T09:00:00.000Z', '2026-12-31T12:41:00.000Z')
    // A minute past the budget, its last message a moment ago: the budget is past, the silence is not.
    expect(watcher.passed('t', spoke, Date.parse('2026-12-31T12:41:30.000Z'))).toBe('timed_out')
    // A turn that also went quiet for the silence bound is stalled: that bound is asked first.
    expect(watcher.passed('t', spoke, Date.parse('2026-12-31T13:11:00.000Z'))).toBe('stalled')
    // A quiet but legitimately active turn under the silence bound is not stalled, whatever its age.
    expect(watcher.passed('t', assignment('2026-12-31T09:00:00.000Z'), Date.parse('2026-12-31T09:29:00.000Z'))).toBeUndefined()
  })
  it('is never a stall while a shell job or a subagent holds the turn, and never bounds a person\'s turn', () => {
    const held = new TurnWatcher(subject({ holds: () => true }).reads)
    expect(held.passed('t', assignment('2026-12-31T09:00:00.000Z'), Date.parse('2026-12-31T10:00:00.000Z'))).toBeUndefined()
    // A person's message began the turn that runs: it waits for that person for as long as it takes.
    const own = new TurnWatcher(subject({ personAt: () => '2026-12-31T09:05:00.000Z' }).reads)
    expect(own.passed('t', assignment('2026-12-31T09:00:00.000Z'), Date.parse('2026-12-31T13:00:00.000Z'))).toBeUndefined()
    // One that began before the Assignment's turn was the previous turn's, and this turn is bounded as any.
    const earlier = new TurnWatcher(subject({ personAt: () => '2026-12-31T08:00:00.000Z' }).reads)
    expect(earlier.passed('t', assignment('2026-12-31T09:00:00.000Z'), Date.parse('2026-12-31T09:40:00.000Z'))).toBe('stalled')
  })
  it('ends a turn once, and stops following it', () => {
    // A real timer over a clock the test hands forward, as the runtime's own sweep runs while a turn is quiet.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const state = subject({ intervalMs: 1 })
      const watcher = new TurnWatcher(state.reads)
      watcher.watch('t')
      // The same turn watched again, as a wake or a heartbeat does, is one watch.
      watcher.watch('t')
      state.advance(29 * MINUTE)
      vi.advanceTimersByTime(5)
      expect(state.ended).toEqual([])
      state.advance(2 * MINUTE)
      vi.advanceTimersByTime(5)
      expect(state.ended).toEqual(['stalled'])
      expect(watcher.watching('t')).toBe(false)
      // Nothing is ended again once the watch closed, and its timer is gone with the last turn.
      state.advance(120 * MINUTE)
      vi.advanceTimersByTime(5)
      expect(state.ended).toEqual(['stalled'])
      watcher.dispose()
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })
  it('ends a turn once when a sweep and a completion race it', () => {
    const watcher = new TurnWatcher(subject().reads)
    const turn = assignment('2026-12-31T09:00:00.000Z')
    let ends = 0
    const racing = new TurnWatcher({ ...subject().reads, end: () => { ends++; return false } })
    expect(racing.passed('t', turn, Date.parse('2026-12-31T09:31:00.000Z'))).toBe('stalled')
    // The ending that found no running turn changes nothing, and nothing there is ended again by this watcher.
    expect(watcher.watching('t')).toBe(false)
    expect(ends).toBe(0)
  })
  it('ends a turn once when the ending finds it already ended', () => {
    let ends = 0
    const state = subject({ end: () => { ends++; return false } })
    const watcher = new TurnWatcher(state.reads)
    watcher.watch('t')
    watcher.sweep()
    // A completion ended the turn as the bound fired: the watcher records nothing more, and its own ending does not count.
    expect(ends).toBe(0)
    expect(state.ended).toEqual([])
  })
  it('keeps the watch and names the failure when one turn cannot be read, instead of ending the timer\'s process', () => {
    const state = subject()
    const ended: TurnBound[] = []
    const failures: string[] = []
    let reads = 0
    const watcher = new TurnWatcher({ ...state.reads, running: () => {
      // The first look at this turn throws, as a record it cannot read does; every later look is the subject's own.
      if (reads++ === 0) throw new Error('an unreadable record')
      return state.running
    }, end: (_t, _a, bound) => { ended.push(bound); return true },
    failed: ticketId => { failures.push(ticketId) } })
    watcher.watch('broken')
    state.advance(31 * MINUTE)
    expect(() => watcher.sweep()).not.toThrow()
    // The failure is named, and the watch is **kept**: one unreadable look must not drop the bound from a running turn.
    expect(failures).toEqual(['broken'])
    expect(watcher.watching('broken')).toBe(true)
    expect(ended).toEqual([])
    // The next sweep reads it again and bounds it then, which is what keeping the watch buys.
    state.advance(MINUTE)
    watcher.sweep()
    expect(ended).toEqual(['stalled'])
    watcher.dispose()
  })
  it('stops following a turn whose Assignment no longer runs', () => {
    const state = subject()
    state.setRunning(undefined)
    const watcher = new TurnWatcher(state.reads)
    watcher.watch('t')
    watcher.sweep()
    expect(watcher.watching('t')).toBe(false)
    expect(state.ended).toEqual([])
  })
})

let h: Host
beforeEach(async () => {
  h = await startRuntime()
  // The runtime's watcher reads this file's clock from the launch on.
  now = Date.now()
  vi.spyOn(Date, 'now').mockImplementation(clockNow)
})
afterEach(async () => { vi.restoreAllMocks(); await h.stop() })
const idle = (sessionId: string) => {
  const agent = h.agents.get(sessionId)!
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
}
/** Hand the runtime's watcher `n` more minutes, which it reads through its own clock, and let its sweep run. */
const minutes = async (n: number, margin = 2_000) => {
  now += n * MINUTE + margin
  ;(h.runtime.executor as unknown as { watcher: { sweep(): void } }).watcher.sweep()
  await h.runtime.idle()
}
/** The worker's last words, as its Session holds them. */
const said = (sessionId: string, text: string) => {
  (h.agents.get(sessionId) as unknown as { session: { snapshotEvents: () => unknown[] } }).session.snapshotEvents =
    () => [{ type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }]
}

describe('the runtime ending a turn', () => {
  it('records a hung wrapper stalled, releases its slot, keeps the ticket open and relays one report', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const relayed = h.relays(h.runtime.masterId).length
    await minutes(31)
    const ended = latestAssignment(ticket())!
    expect(ended).toMatchObject({ state: 'ended', endedReason: 'stalled', report: { state: 'stalled', summary: expect.stringContaining('stalled') } })
    expect(ticket().ended).toBeUndefined()
    expect(waitsForPerson(ticket())).toBe(true)
    expect(ticketStage(ticket())).toEqual({ stage: 'person', action: 'stalled' })
    // Its slot is released: the load an operator reads says so, as the turn going free is a fact of its own.
    expect(h.runtime.executor.activeCount()).toBe(0)
    // Its shell jobs and subagents were stopped, as an Assignment's end stops them.
    await vi.waitFor(() => expect(h.runtime.executor.activeCount()).toBe(0))
    expect(latestAssignment(ticket())!.endedReason).toBe('stalled')
    const reports = h.relays(h.runtime.masterId).slice(relayed).filter(item => item.kind === 'worker_report')
    expect(reports).toHaveLength(1)
    expect(reports[0]).toMatchObject({ state: 'stalled', ticket: { ticket_id: one.ticket.id } })
  })
  it('does not stall a turn that is doing its work: a long foreground command under the bound', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    await minutes(10)
    expect(latestAssignment(ticket())).toMatchObject({ state: 'running' })
    expect(latestAssignment(ticket())!.report).toBeUndefined()
    expect(h.runtime.executor.activeCount()).toBe(1)
  })
  it('never stalls a turn its background work holds, and stalls it once nothing does', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    const job = h.jobs.run(one.sessionId, 'pnpm test')
    await minutes(45)
    // A background job of the worker holds the turn: quiet is not idle while work runs for it.
    expect(latestAssignment(ticket())).toMatchObject({ state: 'running' })
    // The job ends, and the turn that wakes shows nothing: the silence bound counts it then.
    h.jobs.end(job)
    await vi.waitFor(() => expect(h.agents.get(one.sessionId)!.status).toBe('running'))
    await minutes(31)
    expect(latestAssignment(ticket())).toMatchObject({ state: 'ended', endedReason: 'stalled' })
  })
  it('records a turn past its budget timed out even though it was active throughout', () => {
    // A running turn that reported three hours ago began at least then, and spoke a minute ago: the budget is past and the
    // silence bound is not, so it is the budget the ending records. (A turn's span ends with DSH's reports of its turn ending,
    // so in real records the worker's activity inside it is what `turnMessageAt` carries at most once.)
    const watcher = new TurnWatcher(subject().reads)
    const long = assignment('2026-12-31T05:00:00.000Z')
    long.turn = { turnMessageAt: '2026-12-31T08:59:00.000Z' }
    expect(watcher.passed('t', long, Date.parse('2026-12-31T09:00:00.000Z'))).toBe('timed_out')
    // The same turn one minute later is stalled first: the silence bound is asked before the budget.
    expect(watcher.passed('t', long, Date.parse('2026-12-31T09:30:00.000Z'))).toBe('stalled')
  })
  it('ends the turn once when a completion arrives as its bound fires', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    expect(h.runtime.executor.endTurn(one.ticket.id, latestAssignment(ticket())!.id, 'stalled')).toBe(true)
    // A second completion of the same turn, as a sweep and a background completion racing, ends nothing.
    expect(h.runtime.executor.endTurn(one.ticket.id, latestAssignment(ticket())!.id, 'stalled')).toBe(false)
    const ended = latestAssignment(ticket())!
    expect(ended).toMatchObject({ state: 'ended', endedReason: 'stalled', report: { state: 'stalled' } })
    // Its turn then ends as turns do, and the Ticket finds nothing new to say.
    idle(one.sessionId)
    await h.runtime.idle(); await h.runtime.idle()
    expect(h.runtime.store.tickets.get(one.ticket.id)!.assignments).toHaveLength(1)
    expect(h.runtime.executor.activeCount()).toBe(0)
  })
  it('never bounds a turn a person started in the worker\'s Session', async () => {
    const one = await h.acceptedTicket(feishu('1', '@bot 修一'))
    const ticket = () => h.runtime.store.tickets.get(one.ticket.id)!
    // A person answers in the worker's Session, and the turn starts again.
    await new Promise(resolve => setTimeout(resolve, 5))
    h.ctx.emit('agent/inbox/claimed', { agent: h.agents.get(one.sessionId), message: { id: 'typed', role: 'user', content: [],
      source: { kind: 'user' } }, turn: 2 } as never)
    await minutes(400)
    expect(latestAssignment(ticket())).toMatchObject({ state: 'running' })
    expect(h.runtime.executor.activeCount()).toBe(1)
  })
})
