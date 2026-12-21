/**
 * Process A of the 2c-1 persistence proof. Creates the main Session and a Worker Session
 * through the real `Sessions.ensure()` over the real DSH JSONL persistence stack, flushes and
 * closes the real write handles, then exits. Process B (the spec) reads the store afterwards.
 *
 * The `sessionController` here is a bridge, not DSH's production controller: it receives the
 * `sessionId`, `workspaceId` (the cwd) and `agentPreset` that `Sessions.ensure()` passes and
 * builds the header with DSH's canonical `buildSessionHeader`. Production controller semantics
 * stay outside this proof.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { buildSessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import { createStoredSession, openPersistenceStack, sessionsHost, testAgent, type StoredSession } from './session-persistence.ts'
import { WORKER_PRESET, Sessions } from '../../src/app/sessions.ts'
import type { Ticket } from '../../src/core/index.ts'

const required = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

const root = required('DSH_2C1_ROOT')
const stateDir = required('DSH_2C1_STATE')
const ticketDir = required('DSH_2C1_TICKET')
const outsideDir = required('DSH_2C1_OUTSIDE')
const statusFile = required('DSH_2C1_STATUS')
const masterId = 'orchestrator-2c1'
const ticketId = 'ticket-2c1'
const workerId = `worker-${ticketId}`

for (const directory of [root, stateDir, ticketDir, outsideDir]) mkdirSync(directory, { recursive: true, mode: 0o700 })

const stack = await openPersistenceStack(root)
const { ctx } = stack
const { host, store, close: closeStore } = sessionsHost(ctx, stateDir, masterId)

const ticket: Ticket = {
  id: ticketId,
  title: 'O3 persistence proof',
  decisionId: 'decision-2c1',
  mandate: {
    strength: 'explicit',
    policyVersion: 'policy-2c1',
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
  origin: { triggerId: 'trigger-2c1', triggerIds: ['trigger-2c1'] },
  execution: { name: 'o3-persistence', directory: ticketDir, assignment: 'prove persistence' },
}
store.tickets.save(ticket)

const agents = new Map<string, ReturnType<typeof testAgent>>()
const stored: StoredSession[] = []
const controller = {
  resolveAgent: async (id: string) => agents.has(id) ? { agent: agents.get(id)!.agent } : { error: { code: 'session/not-found' } },
  create: async ({ sessionId, workspaceId, agentPreset }: { sessionId: string; workspaceId: string; agentPreset?: string }) => {
    if (agents.has(sessionId)) return
    // Same construction the production controller uses for a top-level Session: canonical header
    // from the requested cwd and preset, then the real persistence write handle.
    const header = buildSessionHeader(sessionId as SessionId, {
      cwd: workspaceId,
      ...(agentPreset === undefined ? {} : { agentPreset }),
      isSeeded: false,
    })
    const created = await createStoredSession(ctx, header)
    stored.push(created)
    agents.set(sessionId, testAgent(sessionId, created.session))
  },
  rename: async () => {},
}
ctx.reflect.provide('sessionController', controller)
ctx.reflect.provide('workspaceRegistry', { create: async (cwd: string) => ({ id: cwd }) })
ctx.reflect.provide('permissionPresets', { set: () => {} })
ctx.reflect.provide('agents', { get: (id: string) => agents.get(id)?.agent })

const sessions = new Sessions(host)
await sessions.ensure(masterId, stateDir, 'dsh-superagent orchestrator', 'orchestrator')
await sessions.ensure(workerId, ticketDir, 'O3 persistence proof', 'worker')

// Auxiliary Sessions for the recovery classification: an ordinary root, a Session carrying
// the router preset under a non-main id, and a router-preset child of the ordinary root.
const plain = await createStoredSession(ctx, buildSessionHeader('plain-root' as SessionId, { cwd: outsideDir, isSeeded: false }))
const routerRoot = await createStoredSession(ctx, buildSessionHeader('router-shaped-root' as SessionId, {
  cwd: outsideDir, isSeeded: false, agentPreset: 'dsh-superagent-router',
}))
const midRouter = await createStoredSession(ctx, buildSessionHeader('mid-router-root' as SessionId, {
  cwd: outsideDir, parentSession: 'plain-root' as SessionId, isSeeded: false, agentPreset: 'dsh-superagent-router',
}))
stored.push(plain, routerRoot, midRouter)
const sessionIds = [masterId, workerId, 'plain-root', 'router-shaped-root', 'mid-router-root']

// The service-wide durability barrier, then each real handle's close.
await ctx.sessionPersistence.flush()
for (const item of stored) await item.close()

// Write ownership was released before the process exits: each Session can be opened
// for writing again in this still-running process and closed cleanly.
for (const id of sessionIds) {
  const probe = await ctx.sessionPersistence.open(id as SessionId, 'write')
  await probe.close()
}

closeStore()
await stack.dispose()
// Cordis disposal removed the persistence services this process mounted.
const disposed = ctx.get('sessionPersistence') === undefined && ctx.get('sessionData') === undefined
  && ctx.get('sessions') === undefined

writeFileSync(statusFile, JSON.stringify({
  pid: process.pid,
  masterId,
  workerId,
  ticketId,
  ticketDir,
  outsideDir,
  stateDir,
  root,
  sessions: sessionIds,
  workerPreset: WORKER_PRESET,
  closed: true,
  writeOwnershipReleased: true,
  disposed,
}))
