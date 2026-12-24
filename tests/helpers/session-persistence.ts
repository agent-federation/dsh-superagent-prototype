/**
 * Real DSH Session persistence stack and the minimal host around `Sessions.ensure()` for
 * the 2c-1 cold-recovery proof. Process A imports this to write Session headers through the
 * real `SessionStore` and `dsh-session-persistence-jsonl`; process B (the spec) imports it to
 * read them back in a fresh process, without any Agent state from A.
 */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { buildSessionHeader, type SessionHeader, type SessionId } from '@deepseek-ai/dsh-session'
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { bindScopeParent } from '@deepseek-ai/dsh-scope'
import { Effects } from '../../src/app/effects.ts'
import { Prompts } from '../../src/app/prompts.ts'
import { Sessions, type SessionsHost } from '../../src/app/sessions.ts'
import { Store } from '../../src/app/store.ts'
import type { Ticket } from '../../src/core/index.ts'
import { HealthBoard } from '../../src/infra/health.ts'

/** The real persistence stack: persisted Session data, the Session store and the JSONL backend. */
export interface PersistenceStack {
  readonly ctx: Context
  dispose(): Promise<void>
}

/** Opens the shipped JSONL backend at `root` with readable, uncompressed records. */
export async function openPersistenceStack(root: string): Promise<PersistenceStack> {
  const ctx = new Context()
  const fibers = [
    await ctx.plugin(PersistedSessionDataService),
    await ctx.plugin(SessionStore),
    await ctx.plugin({ name: jsonl.name, apply: jsonl.apply, Config: jsonl.Config }, { root, compression: 'none' }),
  ]
  return {
    ctx,
    dispose: async () => {
      for (const fiber of [...fibers].reverse()) await fiber.dispose()
    },
  }
}

/** A stored Session: the entered Session and the close of its real write handle. */
export interface StoredSession {
  readonly session: Awaited<ReturnType<Context['sessions']['prepare']>>
  /** Holds the Session's real write handle; `close` awaits its `close()` to completion. */
  close(): Promise<void>
}

/**
 * Creates one Session through the real SessionStore and JSONL backend and materializes its
 * header on disk. The handle is created by `JsonlSessionPersistence.create` from
 * `PersistedSessionDataService.createData` and is owned by the returned writable data;
 * `ctx.sessions.flush(session)` is the durability barrier that publishes a header-only log,
 * and `close()` is `SessionHandle.close()`, which completes pending durability and releases
 * write ownership.
 */
export async function createStoredSession(ctx: Context, header: SessionHeader): Promise<StoredSession> {
  const data = await ctx.sessionData.create(header)
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  await ctx.sessions.flush(session)
  return {
    session,
    close: async () => {
      detach()
      await data.close()
    },
  }
}

/** A restored Session read back from the real backend, with no live Agent from the writing process. */
export async function readStoredSession(ctx: Context, id: string): Promise<Awaited<ReturnType<Context['sessionData']['open']>>> {
  return await ctx.sessionData.open(id as SessionId, { mode: 'read' })
}

/** What a minimal test Agent needs to let `Sessions.decorate()` run. */
export interface TestAgent {
  readonly agent: Agent
  /** Tool names registered locally by the Agent's own scope. */
  readonly localTools: Map<string, unknown>
  /** Every `restrict()` rule installed on the Agent's scope, in call order. */
  readonly restricts: { allow: string[] }[]
  /** Every `guard()` check installed on the Agent's scope, in call order. */
  readonly guards: ((execution?: { name: string; arguments: unknown }) => string | undefined)[]
}

/**
 * Builds a test Agent over a real Session or over a restored header (such as a ReadonlySessionData
 * from `readStoredSession`), with the tool services `Sessions` calls.
 */
export function testAgent(id: string, session: {
  header: unknown
  snapshotEvents?: () => readonly unknown[]
  requestHeader?: () => unknown
  append?: (type: string, data: unknown) => void
}): TestAgent {
  const agentCtx = new Context()
  const preset = {}
  const localTools = new Map<string, unknown>()
  const restricts: { allow: string[] }[] = []
  const guards: ((execution?: { name: string; arguments: unknown }) => string | undefined)[] = []
  const tools = {
    register: (tool: { name: string }) => {
      localTools.set(tool.name, tool)
      return () => localTools.delete(tool.name)
    },
    // The preset's inherited tools; `Sessions.workOnly` reads them through the parent scope.
    get: (name: string, scope?: object) => scope === preset ? { name } : undefined,
    restrict: (rule: { allow: string[] }) => {
      restricts.push(rule)
      return () => {}
    },
    guard: (check: (execution?: { name: string; arguments: unknown }) => string | undefined) => {
      guards.push(check)
      return () => {}
    },
  }
  agentCtx.reflect.provide('tools', tools)
  agentCtx.reflect.provide('skills', { register: () => () => {} })
  agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
  const inbox = { nextTurn: [] as unknown[], nextStep: [] as unknown[], remove: () => false }
  // A real Session's methods read private state, so they keep their receiver when present.
  const live = session as {
    snapshotEvents?: () => readonly unknown[]
    requestHeader?: () => unknown
    append?: (type: string, data: unknown) => void
  }
  const agent = {
    id,
    ctx: agentCtx,
    inbox,
    followup: () => {},
    steer: () => {},
    status: 'idle',
    inject: () => {},
    session: {
      id,
      header: session.header,
      snapshotEvents: live.snapshotEvents?.bind(session) ?? (() => []),
      requestHeader: live.requestHeader?.bind(session) ?? (() => undefined),
      append: live.append?.bind(session) ?? (() => {}),
    },
    cancel: () => {},
    whenIdle: async () => {},
  } as unknown as Agent
  bindScopeParent(agent, preset)
  return { agent, localTools, restricts, guards }
}

/** Options of a writer that creates Sessions through the real `Sessions.ensure()` over real persistence. */
export interface SessionWriterOptions {
  readonly stateDir: string
  readonly masterId: string
  readonly ticket: Ticket
}

/**
 * A process-A writer: the real persistence host, the real `Sessions` class and a bridge
 * `sessionController` that turns the id, cwd and preset `Sessions.ensure()` passes into a
 * canonical header and stores it through the real JSONL backend.
 */
export interface SessionWriter {
  readonly ctx: Context
  readonly store: Store
  readonly agents: Map<string, TestAgent>
  readonly sessions: Sessions
  /** Every stored Session whose write handle `close()` owns. */
  readonly stored: StoredSession[]
  /** Flushes the backend and closes every stored write handle; the Store stays open. */
  close(): Promise<void>
  /** Closes the Store. */
  closeStore(): void
}

/**
 * Wires the real `Sessions` class to a bridge `sessionController` over the real persistence stack.
 * The bridge receives exactly the `sessionId`, `workspaceId` (cwd) and `agentPreset` that
 * `Sessions.ensure()` passes and builds the header with DSH's canonical `buildSessionHeader`.
 */
export async function openSessionsWriter(ctx: Context, options: SessionWriterOptions): Promise<SessionWriter> {
  const { host, store, close: closeStore } = sessionsHost(ctx, options.stateDir, options.masterId)
  store.tickets.save(options.ticket)
  const agents = new Map<string, TestAgent>()
  const stored: StoredSession[] = []
  const controller = {
    resolveAgent: async (id: string) => agents.has(id) ? { agent: agents.get(id)!.agent } : { error: { code: 'session/not-found' } },
    create: async ({ sessionId, workspaceId, agentPreset }: { sessionId: string; workspaceId: string; agentPreset?: string }) => {
      if (agents.has(sessionId)) return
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
  // The bundle's preset table: the main Session's `ask` policy is what the Session is created with, and a person's `never` sticks.
  ctx.reflect.provide('permissionPresets', { set: () => {}, current: () => 'dsh-superagent-main',
    resolve: (name: string) => name === 'dsh-superagent-main' ? { sandbox: 'danger-full-access', approval: 'ask' }
      : { sandbox: 'danger-full-access', approval: 'never' } })
  ctx.reflect.provide('agents', { get: (id: string) => agents.get(id)?.agent })
  const sessions = new Sessions(host)
  return {
    ctx, store, agents, sessions, stored,
    close: async () => {
      await ctx.sessionPersistence.flush()
      await Promise.all(stored.map(item => item.close()))
    },
    closeStore,
  }
}

/** A minimal `Sessions` host over the real Store, Prompts and Effects. */
export function sessionsHost(ctx: Context, stateDir: string, masterId: string): { host: SessionsHost; store: Store; close: () => void } {
  const store = new Store(`${stateDir}/orchestrator.sqlite`)
  const board = new HealthBoard()
  const prompts = new Prompts(store, () => 1_000_000, () => undefined, () => false)
  const effects = new Effects(store, board)
  const host: SessionsHost = {
    context: ctx,
    store,
    prompts,
    effects,
    health: board.claim('models'),
    masterId,
    lifetime: new AbortController().signal,
    closing: () => false,
    environment: () => [],
    tools: () => [],
  }
  return { host, store, close: () => store.close() }
}
