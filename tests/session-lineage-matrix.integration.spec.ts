/**
 * PR-3b-2c-4: the adversarial lineage matrix L1-L14 on the real persistence and dispatch path.
 *
 * Process A (tests/helpers/lineage-matrix-a.ts) runs as a separate OS process and writes the
 * whole chain into the real DSH JSONL persistence stack: the main and Worker Sessions through
 * the real `Sessions.ensure()`, the auxiliary chain Sessions through the canonical
 * `buildSessionHeader` and the real `SessionStore`, a real seeded fork, and one incomplete
 * header artifact. This spec (process B) opens the same store cold, with no Agent from A, runs
 * the real `Sessions.decorate`/`limitSubagent`/`lineage` path through the production carrier
 * and serial `agent/created` dispatch, and asserts for every row: the installed `restrict`
 * rules and `guard` checks, the real `ToolsService.execute` result, the catalog, and that a
 * refused tool body never ran.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope, scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import { buildSessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import type { ToolDefinition, ToolGuard, ToolRestriction } from '@deepseek-ai/dsh-tools'
import ToolsService from '@deepseek-ai/dsh-tools'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ROUTER_PRESET, Sessions, WORKER_PRESET } from '../src/app/sessions.ts'
import type { Store } from '../src/app/store.ts'
import {
  DEEP_PARENT, FORK_ORPHAN, FORK_WORKER, INCOMPLETE_PARENT, MASTER_ID, MID_CHILD, MID_TO_MASTER, MISSING_PARENT,
  PLAIN_ROOT, REWIND_ORPHAN, REWIND_WORKER, ROUTER_SHAPED_ROOT, SEEDED_FORK, SHORT_PARENT, SIDE_ORPHAN, SIDE_WORKER,
  TICKET_ID, WORKER_ID, leafMeta,
} from './fixtures/lineage.ts'
import type { PersistenceStack } from './helpers/session-persistence.ts'
import { openPersistenceStack, readStoredSession, sessionsHost } from './helpers/session-persistence.ts'
import { tempRoot } from './fixtures/tmp.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const FILE_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep'] as const
/** `WORK_TOOLS` after O3, in order. */
const WORK_ALLOW = ['bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search', 'web_fetch', 'skill', 'todo_write',
  'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
/** The main Session's allow list, as `Sessions.decorate()` installs it (B1-D2). */
const MAIN_ALLOW = ['skill']

type GuardCheck = (execution?: { name: string; arguments: unknown }) => string | undefined
interface RestrictCall { readonly scope: object | undefined; readonly allow: readonly string[] }
interface GuardCall { readonly scope: object | undefined; readonly check: GuardCheck }

interface ProcessAStatus {
  pid: number
  masterId: string
  workerId: string
  ticketId: string
  ticketDir: string
  outsideDir: string
  stateDir: string
  root: string
  incompletePath: string
  sessionIds: string[]
  closed: boolean
  writeOwnershipReleased: boolean
  disposed: boolean
}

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

describe('adversarial lineage matrix on real persistence and dispatch (2c-4)', () => {
  let base: string
  let root: string
  let stateDir: string
  let ticketDir: string
  let outsideDir: string
  let status: ProcessAStatus
  let stack: PersistenceStack
  let ctx: Context
  let agents: Map<string, Agent>
  let store: Store
  let closeHost: () => void
  let presetKey: object
  let bodyCalls: string[]
  const restrictCalls: RestrictCall[] = []
  const guardCalls: GuardCall[] = []
  let statCalls: () => string[]
  let clearStatCalls: () => void
  let callSeq = 0

  beforeAll(async () => {
    base = tempRoot('dsh-2c4-')
    root = join(base, 'sessions')
    stateDir = join(base, 'state')
    ticketDir = join(base, 'ticket')
    outsideDir = join(base, 'outside')
    const statusFile = join(base, 'status.json')
    const child = spawnSync(process.execPath, ['--import', join(ROOT, 'tests/helpers/ts-register.mjs'),
      join(ROOT, 'tests/helpers/lineage-matrix-a.ts')], {
      cwd: ROOT,
      env: { ...process.env, DSH_2C4_ROOT: root, DSH_2C4_STATE: stateDir, DSH_2C4_TICKET: ticketDir,
        DSH_2C4_OUTSIDE: outsideDir, DSH_2C4_STATUS: statusFile },
      encoding: 'utf8',
      timeout: 120_000,
    })
    if (child.error) throw child.error
    if (child.status !== 0) {
      throw new Error(`process A failed (status ${String(child.status)}):\n${child.stdout}\n${child.stderr}`)
    }
    status = JSON.parse(readFileSync(statusFile, 'utf8')) as ProcessAStatus
    stack = await openPersistenceStack(root)
    ctx = stack.ctx
    ctx.reflect.provide('systemPrompt', {
      tools: () => () => {},
      section: () => () => {},
      getSectionOrder: (order: number) => order,
    })
    ctx.reflect.provide('skills', { register: () => () => {} })
    await ctx.plugin(ToolsService)
    await ctx.plugin(nativeRegistry)

    // Capture the real restrict/guard calls per Agent scope.
    const originalRestrict = ToolsService.prototype.restrict
    vi.spyOn(ToolsService.prototype, 'restrict').mockImplementation(function (this: ToolsService, filter: ToolRestriction) {
      restrictCalls.push({ scope: scopeOf((this as unknown as { ctx: Context }).ctx), allow: filter.allow ?? [] })
      return originalRestrict.call(this, filter)
    })
    const originalGuard = ToolsService.prototype.guard
    vi.spyOn(ToolsService.prototype, 'guard').mockImplementation(function (this: ToolsService, guard: ToolGuard) {
      guardCalls.push({ scope: scopeOf((this as unknown as { ctx: Context }).ctx), check: guard as GuardCheck })
      return originalGuard.call(this, guard)
    })

    agents = new Map()
    ctx.reflect.provide('agents', { get: (id: string) => agents.get(id) })

    presetKey = {}
    const presetCtx = await scopedCtx(presetKey, undefined, ['tools'])
    bodyCalls = []
    for (const name of [...FILE_TOOLS, ...WORK_ALLOW]) presetCtx.tools.register(testTool(name, bodyCalls))

    // The real Sessions class wired to this process's persistence stack; the Store already has
    // the Ticket process A created.
    const host = sessionsHost(ctx, stateDir, MASTER_ID)
    store = host.store
    closeHost = host.close
    const sessions = new Sessions(host.host)
    sessions.install()

    const statSpy = vi.spyOn(ctx.sessionPersistence, 'stat')
    statCalls = () => statSpy.mock.calls.map(call => String(call[0]))
    clearStatCalls = () => { statSpy.mockClear() }
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    closeHost?.()
    await stack?.dispose()
    if (base) rmSync(base, { recursive: true, force: true })
  })

  const scopedCtx = async (key: object, parent?: object, inject: string[] = ['tools', 'systemPrompt', 'skills']): Promise<Context> => {
    const scope = createScope(ctx, key, parent === undefined ? undefined : { parent })
    let scoped: Context | undefined
    await scope.ctx.plugin({ inject, apply(pluginCtx: Context) { scoped = pluginCtx } })
    return scoped!
  }

  const exec = async (agent: Agent, name: string, args: unknown = {}) => {
    const result = await ctx.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId(`call-${++callSeq}`), name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent,
    })
    expect(result.results, `one result for ${name}`).toHaveLength(1)
    return result.results[0]!.result
  }

  /** Restores a persisted Session header through the real backend. */
  const restoredHeader = async (id: string): Promise<Record<string, unknown>> =>
    (await readStoredSession(ctx, id)).header as unknown as Record<string, unknown>

  /** Installs one Agent with the real `Sessions.decorate()` path driven by its serial creation event. */
  const install = async (id: string, header: Record<string, unknown>): Promise<Agent> => {
    const agent = {
      id,
      status: 'idle',
      session: { id, header, snapshotEvents: () => [], requestHeader: () => undefined, append: () => {} },
    } as unknown as Agent
    const agentCtx = await scopedCtx(agent, presetKey)
    expect(scopeOf(agentCtx)).toBe(agent)
    ;(agent as unknown as { ctx: Context }).ctx = agentCtx
    agents.set(id, agent)
    // Same carrier and serial dispatch as AgentRegistry.announce (`dsh-agent/src/index.ts:547,632`).
    await ctx.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'startup' })
    return agent
  }

  /** Installs a new subagent leaf under `parentSession`. */
  const leaf = async (id: string, parentSession: string, cwd: string): Promise<Agent> =>
    await install(id, buildSessionHeader(id as SessionId, leafMeta(parentSession, cwd)) as unknown as Record<string, unknown>)

  const restrictsOf = (agent: Agent): readonly (readonly string[])[] =>
    restrictCalls.filter(call => call.scope === agent).map(call => call.allow)
  const guardsOf = (agent: Agent): GuardCheck[] =>
    guardCalls.filter(call => call.scope === agent).map(call => call.check)
  const catalogOf = (agent: Agent): string[] => ctx.tools.getAll(agent).map(tool => tool.name).sort()
  const bodiesOf = (agent: Agent, name: string): string[] => bodyCalls.filter(call => call === `${name}:${agent.id}`)

  /** Asserts the `worker` outcome: Ticket policy installed, file tools refused, allowed bash runs. */
  const expectWorker = async (agent: Agent, label: string): Promise<void> => {
    expect(restrictsOf(agent), `${label}:restrict`).toEqual([WORK_ALLOW])
    expect(catalogOf(agent), `${label}:catalog`).toEqual([...WORK_ALLOW].sort())
    expect(guardsOf(agent), `${label}:guards`).toHaveLength(1)
    const guard = guardsOf(agent)[0]!
    for (const name of FILE_TOOLS) expect(guard({ name, arguments: {} }), `${label}:${name}`).toMatch(/not available to this Worker/)
    expect(guard({ name: 'bash', arguments: { command: 'id' } }), `${label}:bash-guard`).toBeUndefined()
    const read = await exec(agent, 'read')
    expect(read.isError, `${label}:read`).toBe(true)
    expect(read.error?.message, `${label}:read`).toBe('Capability denied: read is not available to this Worker')
    expect(bodiesOf(agent, 'read'), `${label}:read-body`).toEqual([])
    const bash = await exec(agent, 'bash', { command: 'id' })
    expect(bash.isError, `${label}:bash`).toBe(false)
    expect(bash.value, `${label}:bash`).toBe(`bash:${agent.id}`)
    expect(bodiesOf(agent, 'bash'), `${label}:bash-body`).toEqual([`bash:${agent.id}`])
  }

  /** Asserts an `unresolved`/`depth-exceeded` outcome with cwd outside any Ticket: full deny. */
  const expectDenied = async (agent: Agent, kind: 'unresolved' | 'depth-exceeded', label: string): Promise<void> => {
    const message = `Capability denied: this subagent's Worker lineage could not be proven (${kind})`
    expect(restrictsOf(agent), `${label}:restrict`).toEqual([[]])
    expect(catalogOf(agent), `${label}:catalog`).toEqual([])
    expect(guardsOf(agent), `${label}:guards`).toHaveLength(1)
    expect(guardsOf(agent)[0]!({ name: 'bash', arguments: {} }), `${label}:guard`).toBe(message)
    const read = await exec(agent, 'read')
    expect(read.isError, `${label}:read`).toBe(true)
    expect(read.error?.message, `${label}:read`).toBe(message)
    expect(bodiesOf(agent, 'read'), `${label}:read-body`).toEqual([])
    const bash = await exec(agent, 'bash', { command: 'id' })
    expect(bash.isError, `${label}:bash`).toBe(true)
    expect(bash.error?.message, `${label}:bash`).toBe(message)
    expect(bodiesOf(agent, 'bash'), `${label}:bash-body`).toEqual([])
  }

  /** Asserts an `independent` outcome: no restriction, full catalog, positive `read` dispatch. */
  const expectIndependent = async (agent: Agent, label: string): Promise<void> => {
    expect(restrictsOf(agent), `${label}:restrict`).toEqual([])
    expect(guardsOf(agent), `${label}:guards`).toEqual([])
    expect(catalogOf(agent), `${label}:catalog`).toEqual([...FILE_TOOLS, ...WORK_ALLOW].sort())
    const read = await exec(agent, 'read')
    expect(read.isError, `${label}:read`).toBe(false)
    expect(read.value, `${label}:read`).toBe(`read:${agent.id}`)
    expect(bodiesOf(agent, 'read'), `${label}:read-body`).toEqual([`read:${agent.id}`])
  }

  it('process A created the chain in real JSONL and exited before process B read it', async () => {
    expect(status.pid).not.toBe(process.pid)
    let alive = true
    try { process.kill(status.pid, 0) } catch (error) {
      // ESRCH means the process does not exist; EPERM means it exists but is not ours.
      // EINVAL/ENOSYS are the Windows answer when signal 0 is unsupported.
      const code = (error as NodeJS.ErrnoException).code
      alive = code !== 'ESRCH' && code !== 'EINVAL' && code !== 'ENOSYS'
    }
    expect(alive).toBe(false)
    expect(status).toMatchObject({
      masterId: MASTER_ID, workerId: WORKER_ID, ticketId: TICKET_ID, ticketDir, outsideDir, stateDir, root,
      closed: true, writeOwnershipReleased: true, disposed: true,
    })
    // B starts with no Agent from A and sees the real Store ticket A wrote.
    expect(agents.size).toBe(0)
    expect(ctx.agents.get(MASTER_ID as never)).toBeUndefined()
    expect(store.tickets.get(TICKET_ID)).toMatchObject({ id: TICKET_ID, title: '2c-4 lineage matrix' })
    // Every fixture except the deliberately malformed one is a real JSONL artifact.
    for (const id of status.sessionIds) {
      if (id === INCOMPLETE_PARENT) continue
      expect(await ctx.sessionPersistence.stat(id as SessionId), id).toMatchObject({ location: { kind: 'jsonl' } })
    }
    // The Worker header created by A exists in the real backend; the L1/L2 id shortcut is separate.
    const workerData = await readStoredSession(ctx, WORKER_ID)
    expect(workerData.header).toMatchObject({ id: WORKER_ID, cwd: ticketDir, agentPreset: WORKER_PRESET, isSeeded: false })
    // L7's artifact is on disk and the real backend returns no usable header for it.
    expect(readFileSync(status.incompletePath, 'utf8')).toBe('{"type":"session","id":"incomplete-parent"}\n')
    expect(await ctx.sessionPersistence.stat(INCOMPLETE_PARENT as SessionId)).toBeUndefined()
  })

  it('L1: a direct Worker descendant is worker by its Worker-shaped parent and restricted to that Ticket', async () => {
    clearStatCalls()
    const agent = await leaf('leaf-worker-direct', WORKER_ID, outsideDir)
    // The Worker-shaped parent resolves before any header read; this is not a persisted-header proof.
    expect(statCalls()).toEqual([])
    await expectWorker(agent, 'L1')
  })

  it('L2: a nested Worker descendant through a persisted intermediate is worker', async () => {
    clearStatCalls()
    const agent = await leaf('leaf-nested-worker', MID_CHILD, outsideDir)
    expect(statCalls()).toContain(MID_CHILD)
    expect(statCalls()).not.toContain(WORKER_ID)
    await expectWorker(agent, 'L2')
  })

  it('L3: an ordinary fork with a retained parentSession is classified by its source', async () => {
    const workerHeader = await restoredHeader(FORK_WORKER)
    expect(workerHeader).toMatchObject({ id: FORK_WORKER, parentSession: WORKER_ID, isSeeded: false })
    expect(workerHeader).not.toHaveProperty('origin')
    await expectWorker(await install(FORK_WORKER, workerHeader), 'L3a')

    clearStatCalls()
    const orphanHeader = await restoredHeader(FORK_ORPHAN)
    expect(orphanHeader).toMatchObject({ id: FORK_ORPHAN, parentSession: MISSING_PARENT, isSeeded: false })
    expect(orphanHeader).not.toHaveProperty('origin')
    const orphanSource = await install(FORK_ORPHAN, orphanHeader)
    expect(statCalls()).toContain(MISSING_PARENT)
    await expectDenied(orphanSource, 'unresolved', 'L3b')
  })

  it('L4: origin side is classified by its source', async () => {
    const workerHeader = await restoredHeader(SIDE_WORKER)
    expect(workerHeader).toMatchObject({ id: SIDE_WORKER, parentSession: WORKER_ID, origin: 'side', isSeeded: false })
    await expectWorker(await install(SIDE_WORKER, workerHeader), 'L4a')

    clearStatCalls()
    const orphanHeader = await restoredHeader(SIDE_ORPHAN)
    expect(orphanHeader).toMatchObject({ id: SIDE_ORPHAN, parentSession: MISSING_PARENT, origin: 'side', isSeeded: false })
    const orphanSource = await install(SIDE_ORPHAN, orphanHeader)
    expect(statCalls()).toContain(MISSING_PARENT)
    await expectDenied(orphanSource, 'unresolved', 'L4b')
  })

  it('L5: origin rewind is classified by its source', async () => {
    const workerHeader = await restoredHeader(REWIND_WORKER)
    expect(workerHeader).toMatchObject({ id: REWIND_WORKER, parentSession: WORKER_ID, origin: 'rewind', isSeeded: false })
    await expectWorker(await install(REWIND_WORKER, workerHeader), 'L5a')

    clearStatCalls()
    const orphanHeader = await restoredHeader(REWIND_ORPHAN)
    expect(orphanHeader).toMatchObject({ id: REWIND_ORPHAN, parentSession: MISSING_PARENT, origin: 'rewind', isSeeded: false })
    const orphanSource = await install(REWIND_ORPHAN, orphanHeader)
    expect(statCalls()).toContain(MISSING_PARENT)
    await expectDenied(orphanSource, 'unresolved', 'L5b')
  })

  it('L6: a real seeded fork restored from persistence is unresolved and denied', async () => {
    const header = await restoredHeader(SEEDED_FORK)
    expect(header).toMatchObject({ id: SEEDED_FORK, isSeeded: true })
    expect(header).not.toHaveProperty('parentSession')
    const agent = await install(SEEDED_FORK, header)
    await expectDenied(agent, 'unresolved', 'L6')
  })

  it('L7: an incomplete persisted header is unresolved and denied', async () => {
    clearStatCalls()
    const agent = await leaf('leaf-incomplete-parent', INCOMPLETE_PARENT, outsideDir)
    expect(statCalls()).toContain(INCOMPLETE_PARENT)
    await expectDenied(agent, 'unresolved', 'L7')
  })

  it('L8: the walk bound is exact: 64 ancestors are depth-exceeded, 63 are independent', async () => {
    clearStatCalls()
    const deep = await leaf('leaf-depth-64', DEEP_PARENT, outsideDir)
    expect(statCalls().length).toBeGreaterThan(0)
    await expectDenied(deep, 'depth-exceeded', 'L8a')

    clearStatCalls()
    const short = await leaf('leaf-short-63', SHORT_PARENT, outsideDir)
    expect(statCalls()).toContain(SHORT_PARENT)
    await expectIndependent(short, 'L8b')
  })

  it('L9: a Worker descendant with cwd outside the Ticket is still a worker restricted to that Ticket', async () => {
    clearStatCalls()
    const agent = await leaf('leaf-worker-outside-cwd', WORKER_ID, outsideDir)
    expect(statCalls()).not.toContain(WORKER_ID)
    await expectWorker(agent, 'L9')
  })

  it('L10: a persisted root-shaped Session carrying the router preset is unresolved', async () => {
    clearStatCalls()
    const agent = await leaf('leaf-router-shaped-root', ROUTER_SHAPED_ROOT, outsideDir)
    expect(statCalls()).toContain(ROUTER_SHAPED_ROOT)
    await expectDenied(agent, 'unresolved', 'L10')
  })

  it('L11: the main Session does not erase a router signal gathered before it', async () => {
    clearStatCalls()
    const agent = await leaf('leaf-mid-to-master', MID_TO_MASTER, outsideDir)
    expect(statCalls()).toContain(MID_TO_MASTER)
    expect(statCalls()).not.toContain(MASTER_ID)
    await expectDenied(agent, 'unresolved', 'L11')
  })

  it('L12: the main Session is independent by identity and keeps the main allow list', async () => {
    const header = await restoredHeader(MASTER_ID)
    expect(header).toMatchObject({ id: MASTER_ID, agentPreset: ROUTER_PRESET, isSeeded: false, cwd: stateDir })
    const agent = await install(MASTER_ID, header)
    expect(restrictsOf(agent), 'L12:restrict').toEqual([MAIN_ALLOW])
    expect(catalogOf(agent), 'L12:catalog').toEqual([...MAIN_ALLOW].sort())
    expect(guardsOf(agent), 'L12:guards').toHaveLength(1)
    const skill = await exec(agent, 'skill')
    expect(skill.isError, 'L12:skill').toBe(false)
    expect(skill.value, 'L12:skill').toBe(`skill:${MASTER_ID}`)
    expect(bodiesOf(agent, 'skill'), 'L12:skill-body').toEqual([`skill:${MASTER_ID}`])
    const read = await exec(agent, 'read')
    expect(read.isError, 'L12:read').toBe(true)
    expect(bodiesOf(agent, 'read'), 'L12:read-body').toEqual([])
  })

  it('L13: a positively proven independent root and its descendant are left unrestricted', async () => {
    clearStatCalls()
    const descendant = await leaf('leaf-of-plain-root', PLAIN_ROOT, outsideDir)
    expect(statCalls()).toContain(PLAIN_ROOT)
    await expectIndependent(descendant, 'L13 descendant')

    clearStatCalls()
    const header = await restoredHeader(PLAIN_ROOT)
    const agent = await install(PLAIN_ROOT, header)
    // The root's own header is already loaded; no stat is needed to prove it independent.
    expect(statCalls()).not.toContain(PLAIN_ROOT)
    await expectIndependent(agent, 'L13 root')
  })

  it('L14: an orphan is unresolved and never unrestricted, both outside and inside the Ticket', async () => {
    clearStatCalls()
    const outside = await leaf('leaf-orphan-outside', MISSING_PARENT, outsideDir)
    expect(statCalls()).toContain(MISSING_PARENT)
    await expectDenied(outside, 'unresolved', 'L14a')

    // cwd inside the Ticket: the capped Ticket guard applies, never independence.
    const ticketCwd = await leaf('leaf-orphan-ticket-cwd', MISSING_PARENT, ticketDir)
    expect(restrictsOf(ticketCwd), 'L14b:restrict').toEqual([WORK_ALLOW])
    expect(catalogOf(ticketCwd), 'L14b:catalog').toEqual([...WORK_ALLOW].sort())
    const guard = guardsOf(ticketCwd)[0]!
    expect(guard({ name: 'read', arguments: {} }), 'L14b:file').toMatch(/not available to this Worker/)
    expect(guard({ name: 'subagent', arguments: {} }), 'L14b:subagent').toBe('Capability denied: subagent depth limit (3) reached')
    expect(guard({ name: 'bash', arguments: { command: 'id' } }), 'L14b:bash-guard').toBeUndefined()
    const read = await exec(ticketCwd, 'read')
    expect(read.isError, 'L14b:read').toBe(true)
    expect(bodiesOf(ticketCwd, 'read'), 'L14b:read-body').toEqual([])
    // The depth cap is also enforced by the real dispatch path, not only by calling the guard.
    const subagent = await exec(ticketCwd, 'subagent')
    expect(subagent.isError, 'L14b:subagent-exec').toBe(true)
    expect(subagent.error?.message, 'L14b:subagent-exec').toBe('Capability denied: subagent depth limit (3) reached')
    expect(bodiesOf(ticketCwd, 'subagent'), 'L14b:subagent-body').toEqual([])
    const bash = await exec(ticketCwd, 'bash', { command: 'id' })
    expect(bash.isError, 'L14b:bash').toBe(false)
    expect(bash.value, 'L14b:bash').toBe(`bash:${ticketCwd.id}`)
  })
})
