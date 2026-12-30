/**
 * PR-3b-2c-2: production `ToolsService.execute` enforcement for the O3 file-tool removal.
 *
 * The composition keeps the real `@deepseek-ai/dsh-tools` `ToolsService`, the shipped
 * `@deepseek-ai/dsh-tool-registry-native` root plugin, real Cordis scopes for the main
 * Session, the Worker and its subagents, and the real `Sessions` decoration (`workOnly`,
 * `limitSubagent`, `CapabilityDenials`). Only the model provider and the tool bodies are
 * test doubles, plus the `systemPrompt`/`skills` services and the minimal `agents` registry
 * required to mount `ToolsService` and run `Sessions.decorate`.
 *
 * The Agent scope mimics DSH's composition: `AgentLoop` mints it with `createScope(loopCtx,
 * agent)` (`dsh-agent-loop/src/agent.ts:146`), and `dsh-agent-preset-registry` binds its parent
 * to the preset generation (`bindScopeParent(key, generation.key)`, `src/index.ts:309`).
 * `Sessions.install()` is then invoked through the production carrier and serial dispatch
 * (`scopeTarget(agent, agent)`, `dsh-agent/src/index.ts:547`, `ctx.serial(entry.carrier,
 * 'agent/created', ...)` at `:632`), awaited before any catalog read or tool call.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope, scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import ToolsService from '@deepseek-ai/dsh-tools'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readCapabilityDenial } from '../src/app/capability-denials.ts'
import { ROUTER_PRESET, Sessions, WORKER_PRESET } from '../src/app/sessions.ts'
import type { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { testTicket } from './fixtures/ticket.ts'
import { sessionsHost } from './helpers/session-persistence.ts'
import { tempRoot } from './fixtures/tmp.ts'

const FILE_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep'] as const
/** `WORK_TOOLS` after O3, in order. */
const WORK_ALLOW = ['bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search', 'web_fetch', 'skill', 'todo_write',
  'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
/** The main Session's allow list, as `Sessions.decorate()` installs it (B1-D2). */
const MAIN_ALLOW = ['skill']
const MASTER_ID = 'orchestrator-2c2'
const TICKET_ID = 'ticket-2c2'
const WORKER_ID = `worker-${TICKET_ID}`
const GUARD_REASON = (name: string): string => `Capability denied: ${name} is not available to this Worker`

/** A test tool body that records every call. */
function testTool(name: string, calls: string[]): ToolDefinition {
  return {
    name,
    description: `${name} test tool`,
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    execute: async (_args, exec) => {
      calls.push(`${name}:${exec.agent?.id ?? 'none'}`)
      return `${name}:${exec.agent?.id ?? 'none'}`
    },
  }
}

/** The text blocks of a tool result. */
function resultText(result: { content?: readonly { type: string; text?: string }[] }): string {
  return (result.content ?? []).map(block => block.type === 'text' ? block.text ?? '' : '').join('')
}

describe('production ToolsService dispatch for Worker file tools (2c-2)', () => {
  let base: string
  let ticketDir: string
  let outsideDir: string
  let stateDir: string
  let root: Context
  let store: Store
  let sessions: Sessions
  let agents: Map<string, Agent>
  let inheritedCalls: string[]
  let main: Agent
  let worker: Agent
  let child: Agent
  let nested: Agent
  let callSeq = 0

  const exec = async (agent: Agent, name: string, args = '{}') => {
    const result = await root.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId(`call-${++callSeq}`), name, arguments: args }],
      signal: new AbortController().signal,
      agent,
    })
    expect(result.results, `one result for ${name}`).toHaveLength(1)
    return result.results[0]!.result
  }

  beforeAll(async () => {
    base = tempRoot('dsh-2c2-')
    stateDir = join(base, 'state')
    ticketDir = join(base, 'ticket')
    outsideDir = join(base, 'outside')
    for (const directory of [stateDir, ticketDir, outsideDir]) mkdirSync(directory, { recursive: true, mode: 0o700 })

    root = new Context()
    root.reflect.provide('systemPrompt', {
      tools: () => () => {},
      section: () => () => {},
      getSectionOrder: (order: number) => order,
    })
    root.reflect.provide('skills', { register: () => () => {} })
    await root.plugin(ToolsService)
    // The shipped native root plugin installs `ctx.tools.setRoot(new NativeToolRegistry())`.
    await root.plugin(nativeRegistry)

    const host = sessionsHost(root, stateDir, MASTER_ID)
    store = host.store
    store.tickets.save(testTicket(TICKET_ID, ticketDir, '2c-2 dispatch proof'))
    agents = new Map()
    root.reflect.provide('agents', { get: (id: string) => agents.get(id) })
    sessions = new Sessions(host.host)
    sessions.install()

    const scopedCtx = async (key: object, parent?: object, inject: string[] = ['tools', 'systemPrompt', 'skills']): Promise<Context> => {
      const scope = createScope(root, key, parent === undefined ? undefined : { parent })
      let scoped: Context | undefined
      await scope.ctx.plugin({ inject, apply(pluginCtx: Context) { scoped = pluginCtx } })
      return scoped!
    }

    // The preset scope stands for the composition preset that registers the inherited tools.
    const presetKey = {}
    const presetCtx = await scopedCtx(presetKey, undefined, ['tools'])
    inheritedCalls = []
    for (const name of [...FILE_TOOLS, ...WORK_ALLOW]) presetCtx.tools.register(testTool(name, inheritedCalls))

    const makeAgent = async (id: string, header: Record<string, unknown>): Promise<Agent> => {
      const agent = {
        id,
        status: 'idle',
        session: { id, header, snapshotEvents: () => [], requestHeader: () => undefined, append: () => {} },
      } as unknown as Agent
      const agentCtx = await scopedCtx(agent, presetKey)
      // The service resolves the Agent as its scope key, as ToolsService's restrict/guard reads it.
      expect(scopeOf(agentCtx)).toBe(agent)
      ;(agent as unknown as { ctx: Context }).ctx = agentCtx
      agents.set(id, agent)
      // Same carrier and serial dispatch as AgentRegistry.announce (`dsh-agent/src/index.ts:547,632`).
      await root.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'startup' })
      return agent
    }

    main = await makeAgent(MASTER_ID, { id: MASTER_ID, agentPreset: ROUTER_PRESET, isSeeded: false, cwd: stateDir })
    worker = await makeAgent(WORKER_ID, { id: WORKER_ID, agentPreset: WORKER_PRESET, isSeeded: false, cwd: ticketDir })
    child = await makeAgent('child-2c2', { id: 'child-2c2', origin: 'subagent', parentSession: WORKER_ID, delegationDepth: 1, isSeeded: false, cwd: outsideDir })
    nested = await makeAgent('nested-2c2', { id: 'nested-2c2', origin: 'subagent', parentSession: 'child-2c2', delegationDepth: 2, isSeeded: false, cwd: outsideDir })
  })

  afterAll(async () => {
    store?.close()
    if (base) rmSync(base, { recursive: true, force: true })
  })

  it('E1/E3/E4: the Worker, direct and nested subagent catalogs exclude the six file tools and keep the work tools', () => {
    for (const [label, agent] of [['main', main], ['worker', worker], ['child', child], ['nested', nested]] as const) {
      const names = root.tools.getAll(agent).map(tool => tool.name).sort()
      if (label === 'main') {
        // The main Session keeps only the runtime skill loader by identity; host file tools are masked.
        expect(names, label).toEqual([...MAIN_ALLOW].sort())
        expect(names).not.toContain('read')
      } else {
        expect(names, label).toEqual([...WORK_ALLOW].sort())
        for (const name of FILE_TOOLS) expect(names, `${label}:${name}`).not.toContain(name)
      }
    }
  })

  it('E5b: a hidden inherited file tool without a local shadow is refused by name with toolDenied and never executes', async () => {
    const before = readCapabilityDenial(store, TICKET_ID)
    const beforeCalls = inheritedCalls.length
    const result = await exec(worker, 'read', '{"file_path":"/etc/hostname"}')
    expect(result.isError).toBe(true)
    expect(result.error?.message).toBe(GUARD_REASON('read'))
    expect(resultText(result)).toContain(GUARD_REASON('read'))
    expect(inheritedCalls.slice(beforeCalls)).toEqual([])
    const after = readCapabilityDenial(store, TICKET_ID)!
    expect(after.total).toBe((before?.total ?? 0) + 1)
    expect(after.tools.find(item => item.tool === 'read')?.reasons).toEqual({ toolDenied: 1 })
  })

  it('E5a: an unknown name is refused by the real guard as toolNotAllowed, and an unregistered policy-allowed name fails as UNKNOWN_TOOL', async () => {
    const before = readCapabilityDenial(store, TICKET_ID)
    // The real workOnly guard runs before dispatch and refuses a name outside the Ticket capability set.
    const unknown = await exec(worker, 'mystery_tool', '{}')
    expect(unknown.isError).toBe(true)
    expect(unknown.error?.message).toBe('Capability denied: mystery_tool is not part of this Ticket\'s capability set')
    const afterUnknown = readCapabilityDenial(store, TICKET_ID)!
    expect(afterUnknown.total).toBe((before?.total ?? 0) + 1)
    expect(afterUnknown.tools.find(item => item.tool === 'mystery_tool')?.reasons).toEqual({ toolNotAllowed: 1 })
    // A name the guard permits but no registry registers reaches the dispatcher and fails as UNKNOWN_TOOL.
    const missing = await exec(worker, 'orchestrator_report', '{}')
    expect(missing.isError).toBe(true)
    expect(missing.error?.info?.code).toBe('UNKNOWN_TOOL')
    expect(readCapabilityDenial(store, TICKET_ID)!.total).toBe(afterUnknown.total)
  })

  it('E2: every shadow file tool of the Worker is visible in its own catalog and refused through ToolsService.execute', async () => {
    await expectShadowMatrix(worker)
    expect(root.tools.getAll(worker).map(tool => tool.name).filter(name => (FILE_TOOLS as readonly string[]).includes(name))).toEqual([])
  })

  it('E3: every shadow file tool of a direct subagent is visible in its own catalog and refused', async () => {
    await expectShadowMatrix(child)
    expect(root.tools.getAll(child).map(tool => tool.name).filter(name => (FILE_TOOLS as readonly string[]).includes(name))).toEqual([])
  })

  it('E4: every shadow file tool of a nested subagent is visible in its own catalog and refused', async () => {
    await expectShadowMatrix(nested)
    expect(root.tools.getAll(nested).map(tool => tool.name).filter(name => (FILE_TOOLS as readonly string[]).includes(name))).toEqual([])
  })

  it('E6: allowed tools still execute through the real pipeline, in the Worker and its subagents', async () => {
    for (const [label, agent] of [['worker', worker], ['child', child], ['nested', nested]] as const) {
      const before = readCapabilityDenial(store, TICKET_ID)
      const calls = inheritedCalls.length
      const result = await exec(agent, 'bash', '{"command":"id"}')
      expect(result.isError, label).toBe(false)
      expect(result.value, label).toBe(`bash:${agent.id}`)
      expect(inheritedCalls.slice(calls)).toEqual([`bash:${agent.id}`])
      expect(readCapabilityDenial(store, TICKET_ID)?.total).toBe(before?.total)
    }
  })

  it('E7: the denial counters keep only Ticket, tool name, reason and counts, never paths or arguments', () => {
    const counter = store.get(KV.capability.denied(TICKET_ID))!
    expect(counter.ticketId).toBe(TICKET_ID)
    for (const entry of counter.tools) {
      expect(Object.keys(entry).sort()).toEqual(['count', 'lastAt', 'reasons', 'tool'])
      for (const reason of Object.keys(entry.reasons)) expect(['toolDenied', 'toolNotAllowed']).toContain(reason)
    }
    const stored = JSON.stringify(counter)
    for (const secret of [ticketDir, outsideDir, '/etc/hostname', 'file_path', '{"command"']) {
      expect(stored, secret).not.toContain(secret)
    }
    const aggregate = JSON.stringify(store.get(KV.capability.deniedAggregate))
    for (const secret of [ticketDir, outsideDir, '/etc/hostname', 'file_path']) expect(aggregate, secret).not.toContain(secret)
  })

  it('E8: the main Session keeps only its allow list, executes skill, refuses read, and adds no Worker denial to the Ticket', async () => {
    const before = JSON.stringify(readCapabilityDenial(store, TICKET_ID))
    const calls = inheritedCalls.length
    const read = await exec(main, 'read', '{"file_path":"/etc/hostname"}')
    expect(read.isError).toBe(true)
    expect(inheritedCalls.slice(calls)).toEqual([])
    const skill = await exec(main, 'skill', '{"name":"probe"}')
    expect(skill.isError).toBe(false)
    expect(skill.value).toBe(`skill:${MASTER_ID}`)
    expect(inheritedCalls.slice(calls)).toEqual([`skill:${MASTER_ID}`])
    expect(JSON.stringify(readCapabilityDenial(store, TICKET_ID))).toBe(before)
  })

  /** E2/E3/E4: for each of the six names, register a local shadow, call it, and assert the guard evidence. */
  async function expectShadowMatrix(agent: Agent): Promise<void> {
    for (const name of FILE_TOOLS) {
      const before = readCapabilityDenial(store, TICKET_ID)
      const beforeEntry = before?.tools.find(item => item.tool === name)
      const shadowCalls: string[] = []
      const dispose = agent.ctx.tools.register(testTool(name, shadowCalls))
      try {
        // The local registration is not masked by restrict(): it is visible in the Agent's own catalog.
        expect(root.tools.getAll(agent).map(tool => tool.name), `${agent.id}:${name}`).toContain(name)
        const result = await exec(agent, name, '{"file_path":"/etc/hostname"}')
        expect(result.isError, `${agent.id}:${name}`).toBe(true)
        expect(result.error?.message, `${agent.id}:${name}`).toBe(GUARD_REASON(name))
        expect(resultText(result), `${agent.id}:${name}`).toContain(GUARD_REASON(name))
        expect(shadowCalls, `${agent.id}:${name}`).toEqual([])
        const after = readCapabilityDenial(store, TICKET_ID)!
        expect(after.total, `${agent.id}:${name}`).toBe((before?.total ?? 0) + 1)
        const entry = after.tools.find(item => item.tool === name)!
        expect(entry.count, `${agent.id}:${name}`).toBe((beforeEntry?.count ?? 0) + 1)
        expect(entry.reasons, `${agent.id}:${name}`).toEqual({ toolDenied: (beforeEntry?.reasons.toolDenied ?? 0) + 1 })
        expect(Object.keys(entry).sort(), `${agent.id}:${name}`).toEqual(['count', 'lastAt', 'reasons', 'tool'])
      } finally {
        dispose()
      }
    }
  }
})
