/**
 * PR-3b-2c-1: real persistence header round-trip and cold recovery.
 *
 * Process A (tests/helpers/session-persistence-a.ts) runs as a separate OS process and creates
 * the main Session and a Worker Session through the real `Sessions.ensure()` over the real
 * DSH JSONL persistence stack. This spec (process B) opens the same store afterwards with no
 * Agent state from A, reads the headers back, and checks the lineage classification and the
 * restrictions actually installed in the scope.
 *
 * Bridge limit: the test `sessionController` in process A is a bridge that receives the ids,
 * cwd and preset from `Sessions.ensure()` and uses DSH's canonical `buildSessionHeader`; it is
 * not the production `SessionController`. Production controller semantics stay outside this proof.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ROUTER_PRESET, Sessions, WORKER_PRESET } from '../src/app/sessions.ts'
import type { TestAgent } from './helpers/session-persistence.ts'
import { openPersistenceStack, readStoredSession, sessionsHost, testAgent, type PersistenceStack } from './helpers/session-persistence.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const FILE_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep']
/** `WORK_TOOLS` after O3, in order. */
const WORK_ALLOW = ['bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search', 'web_fetch', 'skill', 'todo_write',
  'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent']
/** The main Session's allow list, as `Sessions.decorate()` installs it. */
const MAIN_ALLOW = ['skill', 'bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill']
const MASTER_ID = 'orchestrator-2c1'
const TICKET_ID = 'ticket-2c1'
const WORKER_ID = `worker-${TICKET_ID}`
const PLAIN_ROOT = 'plain-root'
const ROUTER_SHAPED_ROOT = 'router-shaped-root'
const MID_ROUTER_ROOT = 'mid-router-root'
/** The exact first record of a top-level 0.3.0-rc.4 header with a preset. */
const HEADER_KEYS = ['agentPreset', 'createdAt', 'cwd', 'delegationDepth', 'id', 'isSeeded', 'type', 'version']

interface ProcessAStatus {
  pid: number
  masterId: string
  workerId: string
  ticketId: string
  ticketDir: string
  outsideDir: string
  stateDir: string
  root: string
  sessions: string[]
  workerPreset: string
  closed: boolean
  writeOwnershipReleased: boolean
  disposed: boolean
}

describe('real Session persistence and cold recovery (2c-1)', () => {
  let base: string
  let root: string
  let stateDir: string
  let ticketDir: string
  let outsideDir: string
  let status: ProcessAStatus
  let stack: PersistenceStack
  let ctx: Context
  let agents: Map<string, TestAgent>
  let closeHost: () => void

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'dsh-2c1-'))
    root = join(base, 'sessions')
    stateDir = join(base, 'state')
    ticketDir = join(base, 'ticket')
    outsideDir = join(base, 'outside')
    const statusFile = join(base, 'status.json')
    // Process A: a separate OS process, started and awaited to complete exit.
    const child = spawnSync(process.execPath, ['--import', join(ROOT, 'tests/helpers/ts-register.mjs'),
      join(ROOT, 'tests/helpers/session-persistence-a.ts')], {
      cwd: ROOT,
      env: { ...process.env, DSH_2C1_ROOT: root, DSH_2C1_STATE: stateDir, DSH_2C1_TICKET: ticketDir,
        DSH_2C1_OUTSIDE: outsideDir, DSH_2C1_STATUS: statusFile },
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
    agents = new Map()
    ctx.reflect.provide('agents', { get: (id: string) => agents.get(id)?.agent })
    // The real Sessions class wired to this process's persistence stack: `agent/created` runs
    // the same decorate/limitSubagent path the application runs.
    const host = sessionsHost(ctx, stateDir, MASTER_ID)
    closeHost = host.close
    const sessions = new Sessions(host.host)
    sessions.install()
  })

  afterAll(async () => {
    closeHost?.()
    await stack?.dispose()
    rmSync(base, { recursive: true, force: true })
  })

  it('writes the Worker and main Sessions from a separate process that has exited', () => {
    expect(status).toMatchObject({ masterId: MASTER_ID, workerId: WORKER_ID, workerPreset: WORKER_PRESET,
      ticketId: TICKET_ID, ticketDir, outsideDir, stateDir, root })
    expect(status.pid).not.toBe(process.pid)
    let alive = true
    try { process.kill(status.pid, 0) } catch (error) {
      // Only ESRCH means the process does not exist; EPERM means it exists but is not ours.
      alive = (error as NodeJS.ErrnoException).code !== 'ESRCH'
    }
    expect(alive).toBe(false)
    expect(status.closed).toBe(true)
    expect(status.writeOwnershipReleased).toBe(true)
    expect(status.disposed).toBe(true)
  })

  it('persists the canonical headers through the real JSONL backend, with delegationDepth present and zero', async () => {
    const expected: [string, { cwd: string; preset?: string; parentSession?: string }][] = [
      [WORKER_ID, { cwd: ticketDir, preset: WORKER_PRESET }],
      [MASTER_ID, { cwd: stateDir, preset: ROUTER_PRESET }],
      [PLAIN_ROOT, { cwd: outsideDir }],
      [ROUTER_SHAPED_ROOT, { cwd: outsideDir, preset: ROUTER_PRESET }],
      [MID_ROUTER_ROOT, { cwd: outsideDir, preset: ROUTER_PRESET, parentSession: PLAIN_ROOT }],
    ]
    for (const [id, want] of expected) {
      const snapshot = await ctx.sessionPersistence.stat(id as SessionId)
      expect(snapshot?.location, id).toMatchObject({ kind: 'jsonl' })
      const location = snapshot?.location as { kind: 'jsonl'; path: string }
      const disk = JSON.parse(readFileSync(location.path, 'utf8').split('\n')[0]!) as Record<string, unknown>
      // The physical contract: the first record is the tagged header, and delegationDepth is an own
      // number checked before any normalization to zero.
      const expectedKeys = [
        ...HEADER_KEYS.filter(key => key !== 'agentPreset' || want.preset !== undefined),
        ...(want.parentSession === undefined ? [] : ['parentSession']),
      ].sort()
      expect(Object.keys(disk).sort(), id).toEqual(expectedKeys)
      expect(disk.type, id).toBe('session')
      expect(disk.id, id).toBe(id)
      expect(disk.cwd, id).toBe(want.cwd)
      expect(disk.isSeeded, id).toBe(false)
      expect(Object.hasOwn(disk, 'delegationDepth'), id).toBe(true)
      expect(typeof disk.delegationDepth, id).toBe('number')
      expect(disk.delegationDepth, id).toBe(0)
      if (want.preset === undefined) expect(disk, id).not.toHaveProperty('agentPreset')
      else expect(disk.agentPreset, id).toBe(want.preset)
      if (want.parentSession === undefined) expect(disk, id).not.toHaveProperty('parentSession')
      else expect(disk.parentSession, id).toBe(want.parentSession)
      expect(disk, id).not.toHaveProperty('origin')
      // Disk header payload equals the adapter's stat header, with no field lost or normalized away.
      const { type: _type, ...payload } = disk
      expect(payload, id).toEqual(snapshot!.header)
      // And the cold read through the real backend returns the same header.
      const restored = await readStoredSession(ctx, id)
      expect(restored.header, id).toEqual(snapshot!.header)
      expect(restored.header).toMatchObject({ id: id as never, cwd: want.cwd, isSeeded: false })
    }
  })

  it('released the real write handles before process A exited', async () => {
    const reopened: string[] = []
    for (const id of status.sessions) {
      const handle = await ctx.sessionPersistence.open(id as SessionId, 'write')
      await handle.close()
      reopened.push(id)
    }
    expect(reopened).toEqual(status.sessions)
  })

  it('restores the main Session as independent and installs the main restriction by identity', async () => {
    const main = await readStoredSession(ctx, MASTER_ID)
    const agent = testAgent(MASTER_ID, main)
    agents.set(MASTER_ID, agent)
    await ctx.parallel('agent/created', { agent: agent.agent } as never)
    // The main Session keeps the host tools, including read; it gets no Worker restriction.
    expect(agent.restricts).toEqual([{ allow: MAIN_ALLOW }])
    expect(agent.guards).toHaveLength(1)
    expect(agent.localTools.size).toBe(0)
  })

  it('classifies descendants of unloaded persisted router Sessions through sessionPersistence.stat', async () => {
    // Neither root exists as an Agent in this process: both headers are read from persistence.
    expect(agents.has(ROUTER_SHAPED_ROOT)).toBe(false)
    expect(agents.has(MID_ROUTER_ROOT)).toBe(false)
    const stat = vi.spyOn(ctx.sessionPersistence, 'stat')
    try {
      // A persisted root-shaped Session with the router preset under a non-main id.
      const direct = testAgent('child-of-router-root', { header: { id: 'child-of-router-root', parentSession: ROUTER_SHAPED_ROOT, cwd: outsideDir, isSeeded: false } })
      agents.set('child-of-router-root', direct)
      await ctx.parallel('agent/created', { agent: direct.agent } as never)
      expect(stat).toHaveBeenCalledWith(ROUTER_SHAPED_ROOT)
      expect(direct.restricts).toEqual([{ allow: [] }])
      expect(direct.guards[0]!({ name: 'bash', arguments: { command: 'id' } })).toMatch(/could not be proven/)
      // A router-preset intermediate Session whose persisted parent is the ordinary plain root:
      // the signal gathered from the intermediate header must survive to the root decision.
      const indirect = testAgent('child-of-mid-router', { header: { id: 'child-of-mid-router', parentSession: MID_ROUTER_ROOT, cwd: outsideDir, isSeeded: false } })
      agents.set('child-of-mid-router', indirect)
      await ctx.parallel('agent/created', { agent: indirect.agent } as never)
      expect(stat).toHaveBeenCalledWith(MID_ROUTER_ROOT)
      expect(stat).toHaveBeenCalledWith(PLAIN_ROOT)
      expect(indirect.restricts).toEqual([{ allow: [] }])
      expect(indirect.guards[0]!({ name: 'bash', arguments: { command: 'id' } })).toMatch(/could not be proven/)
    } finally {
      stat.mockRestore()
    }
  })

  it('keeps a Worker-shaped parent restricted without the parent Agent loaded', async () => {
    // No Agent for the Worker is loaded in process B: the chain starts from the Worker-shaped id.
    // This case does not prove that a persisted Worker header drives classification (the id does);
    // the persisted-header input is proved by the router-root and intermediate-router cases above.
    expect(agents.has(WORKER_ID)).toBe(false)
    const child = testAgent('child-from-worker', { header: { id: 'child-from-worker', parentSession: WORKER_ID, cwd: outsideDir, isSeeded: false } })
    agents.set('child-from-worker', child)
    await ctx.parallel('agent/created', { agent: child.agent } as never)
    expect(child.restricts).toEqual([{ allow: WORK_ALLOW }])
    expect(child.guards).toHaveLength(1)
    for (const name of FILE_TOOLS) expect(child.guards[0]!({ name, arguments: {} })).toMatch(/not available to this Worker/)
    expect(child.guards[0]!({ name: 'bash', arguments: { command: 'id' } })).toBeUndefined()
  })

  it('restores the Worker Session from its persisted header and installs its own Worker policy', async () => {
    const worker = await readStoredSession(ctx, WORKER_ID)
    const agent = testAgent(WORKER_ID, worker)
    agents.set(WORKER_ID, agent)
    await ctx.parallel('agent/created', { agent: agent.agent } as never)
    expect(agent.restricts).toEqual([{ allow: WORK_ALLOW }])
    expect(agent.guards).toHaveLength(1)
    for (const name of FILE_TOOLS) expect(agent.guards[0]!({ name, arguments: {} })).toMatch(/not available to this Worker/)
    expect(agent.localTools.size).toBe(0)
  })

  it('keeps a nested Worker descendant restricted through its loaded parent', async () => {
    const child = testAgent('child-nested', { header: { id: 'child-nested', parentSession: 'child-from-worker', cwd: outsideDir, isSeeded: false } })
    agents.set('child-nested', child)
    await ctx.parallel('agent/created', { agent: child.agent } as never)
    expect(child.restricts).toEqual([{ allow: WORK_ALLOW }])
  })

  it('fails closed for an orphan whose parent is absent from persistence', async () => {
    const orphan = testAgent('orphan-1', { header: { id: 'orphan-1', parentSession: 'missing-parent', cwd: outsideDir, isSeeded: false } })
    agents.set('orphan-1', orphan)
    await ctx.parallel('agent/created', { agent: orphan.agent } as never)
    expect(orphan.restricts).toEqual([{ allow: [] }])
    expect(orphan.guards[0]!({ name: 'bash', arguments: { command: 'id' } })).toMatch(/could not be proven/)
  })

  it('leaves a positively proven independent root\'s descendant unrestricted', async () => {
    const child = testAgent('child-of-plain-root', { header: { id: 'child-of-plain-root', parentSession: PLAIN_ROOT, cwd: outsideDir, isSeeded: false } })
    agents.set('child-of-plain-root', child)
    await ctx.parallel('agent/created', { agent: child.agent } as never)
    expect(child.restricts).toEqual([])
    expect(child.guards).toEqual([])
  })
})
