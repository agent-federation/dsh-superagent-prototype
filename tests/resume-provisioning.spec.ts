/**
 * #303: a Ticket's Assignments share its one Worker Session, so a resume that starts a new Assignment must start the Worker
 * runtime that Assignment needs. A launch the Executor cannot provision fails before any work and before the Worker's first
 * command, reporting the runtime state on the Assignment rather than leaving a Session whose shell calls cannot run.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import { WorkerSandboxes } from '../src/app/worker-sandbox.ts'
import { DshExecutor } from '../src/executor/dsh.ts'
import { HealthBoard } from '../src/infra/health.ts'
import type { Ticket } from '../src/core/index.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { tempRoot } from './fixtures/tmp.ts'

let directory: string
let store: Store
let effects: Effects
let board: HealthBoard
beforeEach(() => {
  directory = tempRoot('resume-provisioning-')
  store = new Store(join(directory, 'db.sqlite'))
  board = new HealthBoard()
  effects = new Effects(store, board, () => Date.now())
  effects.start()
})
afterEach(async () => { await effects.drain(); store.close(); rmSync(directory, { recursive: true, force: true }) })

/** A host whose Worker sandbox is enabled but never started, as after a restart that could not bring it up. */
function host(sandboxEnabled: boolean) {
  const machine = { stateDir: directory, promptMaxChars: { get: () => 100000 }, admissionContextMaxPages: { get: () => 10 },
    admissionContextTimeoutMs: { get: () => 15000 },
    sandbox: { enabled: sandboxEnabled, brokerFs: '', socketRoot: join(directory, 'run'), dockerBinary: 'docker', dockerHost: 'unix:///nonexistent',
      image: '', bootstrapPath: '', bootstrapDigest: '', helperPath: join(directory, 'helper'), gatePath: join(directory, 'gate'),
      gitPath: join(directory, 'git'), releaseDirectory: '', releaseTimeoutSeconds: 10 } } as never
  const sandboxes = new WorkerSandboxes(new Context(), { machine, store: store as never, environment: () => [], deployment: () => testDeployment(),
    report: () => {} })
  const bound = Object.assign(Object.create(store), { settings: () => store.settings(), atomic: <T,>(work: () => T): T => work(),
    afterCommit: (work: () => void) => { work() }, triggers: store.triggers, get: (key: string) => store.get(key), set: (key: string, value: unknown) => store.set(key, value) })
  // The host's Cordis context offers no agent for this Ticket, which is what a launch reads first for its worker slot.
  const context = { agents: new Map(), on: () => () => {}, get: () => undefined }
  const executor = new DshExecutor({
    context: context as never, machine, store: bound, effects, health: board.claim('worker'),
    engine: {} as never,
    lifetime: new AbortController().signal, sessions: {} as never, closing: () => false, paused: () => false, environment: () => [],
    sourceLink: async () => ({}), repliedTo: () => undefined, sandbox: sandboxes,
  })
  return { executor, sandboxes }
}

/** An open Ticket whose single Assignment runs in a Session that outlives it, as resuming one would use. */
function ticket(): Ticket {
  return { id: 'ticket-1', title: 'Fix it', decisionId: 'decision-1', mandate: { strength: 'explicit', basis: { kind: 'request', rules: [] },
    policyVersion: 'v1', actor: { source: 'chat', id: 'alice' }, scope: 'small' } as never, channels: [],
    assignments: [{ id: 'assignment-1', state: 'running', createdAt: '2026-12-28T00:00:00.000Z', startedAt: '2026-12-28T00:00:00.000Z' }],
    inputs: [], undelivered: [], createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z',
    origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] },
    execution: { name: 'fix-it', directory: join(directory, 'work', 'ticket-1'), assignment: 'do it' } } as never
}

it('refuses a launch under a Worker sandbox that cannot provision one, naming the runtime state', () => {
  const { executor } = host(true)
  expect(executor.launchable(ticket())).toEqual({ ok: false, code: 'sandbox_not_provisioned',
    reason: 'The Worker sandbox has not started, so it cannot provision a sandbox for this Assignment' })
})
it('provisions nothing for a deployment without a Worker sandbox, whose Workers run on the host', () => {
  const { executor } = host(false)
  expect(executor.launchable(ticket())).toBeUndefined()
})
