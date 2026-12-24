/** A worker's background work in DSH: waiting for its shell jobs and subagents, and stopping them. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import { expect, expectTypeOf, it, vi } from 'vitest'
import { stopSubagents, untilQuiet, type SubagentService } from '../src/executor/background.ts'
import { jobRegistry } from './fixtures/host.ts'

/**
 * A context with DSH's job registry and subagents, and an idle worker agent with `running` live subagents (one by default,
 * `child-1`). `onStatus` receives the temporary `agent/status` listener stopSubagents installs.
 */
function setup(
  waitForTreeWork: (root: Agent) => Promise<boolean>,
  options: {
    running?: number
    descendants?: readonly string[]
    interrupt?: (id: string, authority: unknown) => void
    clear?: (id: string) => void
  } = {},
) {
  const jobs = jobRegistry()
  const agent = { id: 'worker-t1', status: 'idle', whenIdle: async () => {}, inbox: { nextTurn: [], nextStep: [] }, cancel: vi.fn() } as unknown as
    Agent & { status: string; cancel: ReturnType<typeof vi.fn> }
  const ids = options.descendants ?? ['child-1']
  const children = new Map(ids.map(id => [id, { id, inbox: { clear: vi.fn(() => options.clear?.(id)) } }]))
  const members = new Map<string, Agent>([[agent.id, agent]])
  for (const child of children.values()) members.set(child.id, child as unknown as Agent)
  let statusListener: ((payload: { agent: Agent; status: string }) => void) | undefined
  const subagents = {
    waitForTreeWork: vi.fn(waitForTreeWork),
    capacityOf: vi.fn(() => ({ running: options.running ?? ids.length, limit: 8 })),
    listDescendants: vi.fn(async () => ids.map((id, index) => ({
      kind: 'child' as const, id, parentId: agent.id, depth: 1, mode: 'continuable' as const, label: id,
      activity: 'running' as const, hasChildren: false, index,
    }))),
    interrupt: vi.fn(options.interrupt ?? (() => {})),
  }
  const services: Record<string, unknown> = { jobs: jobs.service, subagents }
  const ctx = {
    get: (name: string) => services[name],
    agents: { get: (id: string) => members.get(id) },
    on: vi.fn((event: string, listener: (payload: { agent: Agent; status: string }) => void) => {
      if (event === 'agent/status') statusListener = listener
      return vi.fn()
    }),
  } as unknown as Context
  return { ctx, agent, jobs, subagents, children, status: (next: string) => {
    (agent as unknown as { status: string }).status = next
    statusListener?.({ agent, status: next })
  } }
}

it('derives its subagent calls from the pinned DSH service type', () => {
  expectTypeOf<SubagentService>().toEqualTypeOf<Pick<SubagentRuntime, 'waitForTreeWork' | 'capacityOf' | 'listDescendants' | 'interrupt'>>()
})

it('is not quiet when an end during the subagent check woke the worker, whose own idle looks again', async () => {
  const { ctx, agent, jobs } = setup(async () => {
    // The job settles meanwhile, and its end wakes the worker.
    jobs.end(id); (agent as { status: string }).status = 'running'
    return false
  })
  const id = jobs.run('worker-t1')
  expect(await untilQuiet(ctx, agent, new AbortController().signal)).toBe(false)
})

it('stops waiting for subagents that never settle once the host stops', async () => {
  let joining!: () => void
  const joined = new Promise<void>(resolve => { joining = resolve })
  const { ctx, agent } = setup(() => { joining(); return new Promise(() => {}) })
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  // The host stops while the wait for its subagents runs.
  await joined
  stop.abort()
  expect(await quiet).toBe(false)
})

it('looks at the jobs only when one ends, not at each output of a noisy one', async () => {
  const { ctx, agent, jobs } = setup(async () => false)
  const id = jobs.run('worker-t1')
  const stop = new AbortController()
  const quiet = untilQuiet(ctx, agent, stop.signal)
  await new Promise(resolve => setTimeout(resolve, 0))
  const looked = jobs.service.list.mock.calls.length
  for (let line = 0; line < 100; line++) jobs.output(id)
  expect(jobs.service.list.mock.calls.length).toBe(looked)
  jobs.end(id)
  expect(await quiet).toBe(true)
})

it('joins a worker\'s subagents once for the looks that wait on them, as DSH cannot cancel the join', async () => {
  const { ctx, agent, subagents } = setup(() => new Promise(() => {}))
  for (let look = 0; look < 3; look++) {
    const stop = new AbortController()
    const quiet = untilQuiet(ctx, agent, stop.signal)
    stop.abort()
    expect(await quiet).toBe(false)
  }
  expect(subagents.waitForTreeWork).toHaveBeenCalledTimes(1)
})

it('interrupts every descendant and clears live children\'s inboxes so they release without draining the root tree', async () => {
  const { ctx, agent, subagents, children } = setup(async () => false, { descendants: ['child-1', 'child-2'] })
  await stopSubagents(ctx, agent)
  expect(subagents.listDescendants).toHaveBeenCalledWith(agent.id)
  expect(subagents.interrupt).toHaveBeenCalledTimes(2)
  expect(subagents.interrupt).toHaveBeenCalledWith('child-1', { kind: 'ancestor', agent })
  expect(subagents.interrupt).toHaveBeenCalledWith('child-2', { kind: 'ancestor', agent })
  expect(children.get('child-1')!.inbox.clear).toHaveBeenCalled()
  expect(children.get('child-2')!.inbox.clear).toHaveBeenCalled()
  expect(subagents.waitForTreeWork).toHaveBeenCalledWith(agent)
  expect(ctx.agents.get(agent.id)).toBe(agent)
})

it('gives up waiting for subagents that do not settle within 10 seconds, and cancels the turn their ends woke', async () => {
  const { ctx, agent, subagents } = setup(() => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let stopped = false
    const stopping = stopSubagents(ctx, agent).then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
  } finally { vi.useRealTimers() }
  expect(subagents.interrupt).toHaveBeenCalledWith('child-1', { kind: 'ancestor', agent })
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})

it('cancels a turn that a child\'s end wakes while its tree stops, keeping the worker\'s inbox when asked', async () => {
  const state = setup(async () => {
    state.status('running')
    return true
  }, { running: 1 })
  await stopSubagents(state.ctx, state.agent, true)
  expect(state.agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: true })
})

it('does not touch a worker with no live subagents, keeping its tree open', async () => {
  const { ctx, agent, subagents, children } = setup(async () => false, { running: 0 })
  await stopSubagents(ctx, agent)
  expect(subagents.capacityOf).toHaveBeenCalledWith(agent)
  expect(subagents.listDescendants).not.toHaveBeenCalled()
  expect(subagents.interrupt).not.toHaveBeenCalled()
  expect(children.get('child-1')!.inbox.clear).not.toHaveBeenCalled()
  expect(agent.cancel).not.toHaveBeenCalled()
})

it('still cancels the worker and reports an interrupt that failed', async () => {
  const { ctx, agent, subagents } = setup(async () => false, { interrupt: () => { throw new Error('UNAUTHORIZED') } })
  await expect(stopSubagents(ctx, agent)).rejects.toThrow('UNAUTHORIZED')
  expect(subagents.interrupt).toHaveBeenCalled()
  expect(agent.cancel).toHaveBeenCalledWith({ kind: 'user' }, { keepInbox: false })
})
