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
import { testTicket } from '../fixtures/ticket.ts'
import { WORKER_PRESET } from '../../src/app/sessions.ts'
import { createStoredSession, openPersistenceStack, openSessionsWriter } from './session-persistence.ts'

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
const writer = await openSessionsWriter(ctx, { stateDir, masterId, ticket: testTicket(ticketId, ticketDir, 'O3 persistence proof') })

await writer.sessions.ensure(masterId, stateDir, 'dsh-superagent orchestrator', 'orchestrator')
await writer.sessions.ensure(workerId, ticketDir, 'O3 persistence proof', 'worker')

// Auxiliary Sessions for the recovery classification: an ordinary root, a Session carrying
// the router preset under a non-main id, and a router-preset child of the ordinary root.
const plain = await createStoredSession(ctx, buildSessionHeader('plain-root' as SessionId, { cwd: outsideDir, isSeeded: false }))
const routerRoot = await createStoredSession(ctx, buildSessionHeader('router-shaped-root' as SessionId, {
  cwd: outsideDir, isSeeded: false, agentPreset: 'dsh-superagent-router',
}))
const midRouter = await createStoredSession(ctx, buildSessionHeader('mid-router-root' as SessionId, {
  cwd: outsideDir, parentSession: 'plain-root' as SessionId, isSeeded: false, agentPreset: 'dsh-superagent-router',
}))
writer.stored.push(plain, routerRoot, midRouter)
const sessionIds = [masterId, workerId, 'plain-root', 'router-shaped-root', 'mid-router-root']

// The service-wide durability barrier, then each real handle's close.
await writer.close()

// Write ownership was released before the process exits: each Session can be opened
// for writing again in this still-running process and closed cleanly.
for (const id of sessionIds) {
  const probe = await ctx.sessionPersistence.open(id as SessionId, 'write')
  await probe.close()
}

writer.closeStore()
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
