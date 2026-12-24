import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { agentEvents, type Agent, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
type Event = { type: string; data?: any }
/**
 * `Session` is a store-owned class in dsh-session-store since schema 12 and needs a live
 * SessionStore to construct, so this fixture records only the surface initializeRoleModel
 * reads: appended events, their request header, and the event list.
 */
async function fixture() {
  const ctx = new Context(); contexts.push(ctx)
  // The rc.4 SystemPrompt plugin injects sessionProjections and stays pending without it.
  ctx.reflect.provide('sessionProjections', { register: () => () => {} })
  await ctx.plugin(SystemPrompt)
  const resolve = vi.fn(value => Promise.resolve(value))
  const flush = vi.fn(() => Promise.resolve())
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const events: Event[] = []
  const session = {
    append: (type: string, data?: unknown) => { const event = { type, data }; events.push(event); return event },
    requestHeader: () => events.filter(event => event.type === 'request/header').at(-1)?.data?.header,
    snapshotEvents: () => events,
  }
  const agent = { ctx, session } as unknown as Agent
  let fallback: ModelSelection = { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') }
  const current = () => (session.requestHeader()?.config as ModelSelection | undefined) ?? fallback
  const request = () => agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal }, async () => current())
  const record = (selection: ModelSelection) => {
    const event = session.append('request/header', { header: { config: selection }, reason: 'initial' })
    ctx.emit('session/event', session as never, event as never)
  }
  const select = (selection: ModelSelection) => { fallback = selection }
  return { ctx, agent, resolve, flush, request, record, select }
}
it('keeps prompt variables and initial routing on the role model without saving the host default', async () => {
  const { ctx, agent, request, record, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: 'worker-provider', model: 'worker-model' })
  const selected = await request()
  expect(selected).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  record(selected)
  // A retry of the same assembled step keeps the same model even after the header is persisted.
  expect(await request()).toEqual(selected)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(selected)
})
it('lets a later explicit selection win without changing the in-flight assembled step', async () => {
  const { ctx, agent, request, select } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  select(manual)
  const event = agent.session.append('model/selection', manual); ctx.emit('session/event', agent.session as never, event as never)
  expect(await request()).toEqual({ provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, request } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  await ctx.systemPrompt.assemble()
  expect(await request()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})
it('seeds a new worker Session with the route its Ticket stored, and leaves one that already ran on its own model', async () => {
  // These are the two calls `Sessions.ensure` makes for a Ticket, with the route `sessionRoute` resolves: a fresh Session takes it,
  // and a Session that already has a request header is not touched, which is what keeps a retry or a restart from re-routing.
  const stored = { provider: 'zai', model: 'glm-5.3-flash' }
  const fresh = await fixture()
  await initializeRoleModel(fresh.ctx, fresh.agent, stored)
  await fresh.ctx.systemPrompt.assemble()
  expect(await fresh.request()).toEqual(stored)
  expect(fresh.agent.session.snapshotEvents().find(event => event.type === 'model/selection')?.data).toEqual(stored)
  const existing = await fixture()
  const kept = { provider: 'main', model: 'worker' }
  existing.record(kept)
  await initializeRoleModel(existing.ctx, existing.agent, stored)
  expect(existing.resolve).not.toHaveBeenCalled()
  await existing.ctx.systemPrompt.assemble()
  expect(await existing.request()).toEqual(kept)
})
