/**
 * Process A of the 2c-4 adversarial lineage matrix. Writes the whole chain into the real DSH
 * JSONL persistence stack: the main Session and the Worker through the real `Sessions.ensure()`,
 * the auxiliary chain Sessions through the canonical `buildSessionHeader` and the real
 * `SessionStore`, a real seeded fork, and one incomplete header artifact. It then flushes,
 * closes the real write handles, disposes the stack and exits. Process B (the spec) reads the
 * store cold, with no Agent from this process.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { buildSessionHeader, SessionSeq, type SessionHeaderMeta, type SessionId } from '@deepseek-ai/dsh-session'
import { ROUTER_PRESET } from '../../src/app/sessions.ts'
import {
  DEPTH, FORK_ORPHAN, FORK_SOURCE, FORK_WORKER, INCOMPLETE_PARENT, MASTER_ID, MID_CHILD, MID_TO_MASTER,
  MISSING_PARENT, PLAIN_ROOT, REWIND_ORPHAN, REWIND_WORKER, ROUTER_SHAPED_ROOT, SEEDED_FORK, SIDE_ORPHAN,
  SIDE_WORKER, TICKET_ID, WORKER_ID, depthId, shortId,
} from '../fixtures/lineage.ts'
import { testTicket } from '../fixtures/ticket.ts'
import { createStoredSession, openPersistenceStack, openSessionsWriter } from './session-persistence.ts'

const required = (name: string): string => {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

const root = required('DSH_2C4_ROOT')
const stateDir = required('DSH_2C4_STATE')
const ticketDir = required('DSH_2C4_TICKET')
const outsideDir = required('DSH_2C4_OUTSIDE')
const statusFile = required('DSH_2C4_STATUS')

for (const directory of [root, stateDir, ticketDir, outsideDir]) mkdirSync(directory, { recursive: true, mode: 0o700 })

const stack = await openPersistenceStack(root)
const { ctx } = stack
const writer = await openSessionsWriter(ctx, {
  stateDir,
  masterId: MASTER_ID,
  ticket: testTicket(TICKET_ID, ticketDir, '2c-4 lineage matrix'),
})

// L12 and L1/L2 roots: real `Sessions.ensure()` creates the main and Worker Sessions.
await writer.sessions.ensure(MASTER_ID, stateDir, 'dsh-superagent orchestrator', 'orchestrator')
await writer.sessions.ensure(WORKER_ID, ticketDir, '2c-4 lineage matrix', 'worker')

const write = async (id: string, meta: SessionHeaderMeta): Promise<void> => {
  writer.stored.push(await createStoredSession(ctx, buildSessionHeader(id as SessionId, meta)))
}

await write(MID_CHILD, { cwd: outsideDir, parentSession: WORKER_ID as SessionId, origin: 'subagent', isSeeded: false })
await write(PLAIN_ROOT, { cwd: outsideDir, isSeeded: false })
await write(ROUTER_SHAPED_ROOT, { cwd: outsideDir, isSeeded: false, agentPreset: ROUTER_PRESET })
await write(FORK_WORKER, { cwd: outsideDir, parentSession: WORKER_ID as SessionId, isSeeded: false })
await write(FORK_ORPHAN, { cwd: outsideDir, parentSession: MISSING_PARENT as SessionId, isSeeded: false })
await write(SIDE_WORKER, { cwd: outsideDir, parentSession: WORKER_ID as SessionId, origin: 'side', isSeeded: false })
await write(SIDE_ORPHAN, { cwd: outsideDir, parentSession: MISSING_PARENT as SessionId, origin: 'side', isSeeded: false })
await write(REWIND_WORKER, { cwd: outsideDir, parentSession: WORKER_ID as SessionId, origin: 'rewind', isSeeded: false })
await write(REWIND_ORPHAN, { cwd: outsideDir, parentSession: MISSING_PARENT as SessionId, origin: 'rewind', isSeeded: false })
await write(MID_TO_MASTER, { cwd: outsideDir, parentSession: MASTER_ID as SessionId, agentPreset: ROUTER_PRESET, isSeeded: false })
for (let index = 1; index <= DEPTH; index++) {
  await write(depthId(index), {
    cwd: outsideDir,
    isSeeded: false,
    ...(index > 1 ? { parentSession: depthId(index - 1) as SessionId } : {}),
  })
}
for (let index = 1; index < DEPTH; index++) {
  await write(shortId(index), {
    cwd: outsideDir,
    isSeeded: false,
    ...(index > 1 ? { parentSession: shortId(index - 1) as SessionId } : {}),
  })
}

// L6: a real seeded fork of a persisted source Session with one inherited event.
const sourceData = await ctx.sessionData.create(buildSessionHeader(FORK_SOURCE as SessionId, { cwd: outsideDir, isSeeded: false }))
const sourceSession = ctx.sessions.prepare(sourceData, { mode: 'create' })
await sourceData.flush()
const detachSource = ctx.sessions.enter(sourceSession)
ctx.sessions.announce(sourceSession)
sourceSession.append('session/end-seed', {})
await ctx.sessions.flush(sourceSession)
const seededData = await sourceData.fork(SEEDED_FORK as SessionId, { at: SessionSeq(0) })
await ctx.sessionPersistence.flush()
await seededData.close()
detachSource()
await sourceData.close()

// L7: a real header artifact overwritten with an incomplete header, read by the real backend.
const incomplete = await createStoredSession(ctx, buildSessionHeader(INCOMPLETE_PARENT as SessionId, {
  cwd: outsideDir, isSeeded: false,
}))
const incompleteLocation = await ctx.sessionPersistence.stat(INCOMPLETE_PARENT as SessionId)
if (!incompleteLocation?.location || incompleteLocation.location.kind !== 'jsonl') {
  throw new Error('Failed to resolve the incomplete parent JSONL path')
}
const incompletePath = incompleteLocation.location.path
await incomplete.close()
writeFileSync(incompletePath, '{"type":"session","id":"incomplete-parent"}\n')

const sessionIds = [MASTER_ID, WORKER_ID, MID_CHILD, PLAIN_ROOT, ROUTER_SHAPED_ROOT, FORK_WORKER, FORK_ORPHAN,
  SIDE_WORKER, SIDE_ORPHAN, REWIND_WORKER, REWIND_ORPHAN, MID_TO_MASTER, FORK_SOURCE, SEEDED_FORK, INCOMPLETE_PARENT,
  ...Array.from({ length: DEPTH }, (_, index) => depthId(index + 1)),
  ...Array.from({ length: DEPTH - 1 }, (_, index) => shortId(index + 1))]

// The service-wide durability barrier, then each real handle's close.
await writer.close()
// Write ownership was released before exit: these reopen and close in this still-running process.
for (const id of [MASTER_ID, WORKER_ID, PLAIN_ROOT, SEEDED_FORK]) {
  const probe = await ctx.sessionPersistence.open(id as SessionId, 'write')
  await probe.close()
}
writer.closeStore()
await stack.dispose()
const disposed = ctx.get('sessionPersistence') === undefined && ctx.get('sessionData') === undefined
  && ctx.get('sessions') === undefined

writeFileSync(statusFile, JSON.stringify({
  pid: process.pid,
  masterId: MASTER_ID,
  workerId: WORKER_ID,
  ticketId: TICKET_ID,
  ticketDir,
  outsideDir,
  stateDir,
  root,
  incompletePath,
  sessionIds,
  closed: true,
  writeOwnershipReleased: true,
  disposed,
}))
