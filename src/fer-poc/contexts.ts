/**
 * Two isolated DSH tool contexts for Stage A: the initiating Session and the validating Session.
 *
 * Each context is a real Cordis scope over the real `ToolsService`, with its own workspace and its
 * own tool registration. The initiator can only submit; the validator can only validate and record.
 * They share one OS process and user, which is a logical Session/tool separation, not an OS trust
 * boundary — the Stage A report states that limitation.
 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { z } from 'zod'
import { StageARunIdSchema } from './contracts.ts'

/** One tool a Stage A Session may call. */
export interface StageATool {
  readonly name: string
  readonly description: string
  readonly schema: z.ZodType
  execute(args: unknown, signal: AbortSignal): Promise<unknown>
}

/** The host-side actions the two Sessions drive; the tools only translate arguments. */
export interface StageAToolHost {
  submit(runId: string): Promise<unknown>
  validate(runId: string, validator: { sessionId: string; contextId: string }): Promise<unknown>
  record(runId: string, validator: { sessionId: string; contextId: string }): Promise<unknown>
}

export interface PocSession {
  readonly id: string
  readonly contextId: string
  readonly workspace: string
  /** Invoke the Session's one allowed tool through the real `ToolsService` dispatch. */
  call(name: string, args: unknown): Promise<unknown>
  dispose(): Promise<void>
}

export interface PocSessions {
  readonly initiator: PocSession
  readonly validator: PocSession
  dispose(): Promise<void>
}

interface OpenSessionInput {
  readonly sessionId: string
  readonly contextId: string
  readonly workspace: string
  readonly tools: readonly StageATool[]
}

async function openToolSession(input: OpenSessionInput): Promise<PocSession> {
  await mkdir(input.workspace, { recursive: true, mode: 0o700 }) // NOSONAR: fixed child of the operator state directory; the run id is validated.
  const root = new Context()
  root.reflect.provide('systemPrompt', {
    tools: () => () => {},
    section: () => () => {},
    getSectionOrder: (order: number) => order,
  })
  root.reflect.provide('skills', { register: () => () => {} })
  await root.plugin(ToolsService)
  await root.plugin(nativeRegistry)

  const agents = new Map<string, Agent>()
  root.reflect.provide('agents', { get: (id: string) => agents.get(id) })

  // A minimal Agent-shaped scope key: the Session identity the tool pipeline routes by.
  const agent = {
    id: input.sessionId,
    status: 'idle',
    session: {
      id: input.sessionId,
      header: { id: input.sessionId, cwd: input.workspace, isSeeded: false },
      snapshotEvents: () => [],
      requestHeader: () => undefined,
      append: () => {},
    },
  } as unknown as Agent
  agents.set(input.sessionId, agent)

  const presetKey = {}
  createScope(root, presetKey)
  const scope = createScope(root, agent, { parent: presetKey })
  let scoped: Context | undefined
  await scope.ctx.plugin({
    inject: ['tools', 'systemPrompt', 'skills'],
    apply(pluginCtx: Context) { scoped = pluginCtx },
  })
  const ctx = scoped!
  ;(agent as unknown as { ctx: Context }).ctx = ctx

  const allowed = new Set(input.tools.map(tool => tool.name))
  ctx.tools.guard(execution => execution && !allowed.has(execution.name)
    ? `Capability denied: ${execution.name} is not available in this Session`
    : undefined)
  for (const tool of input.tools) {
    const schema = tool.schema
    ctx.tools.register({
      name: tool.name,
      description: tool.description,
      parameters: z.toJSONSchema(schema),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
      },
      execute: async (args: unknown, execution: { signal: AbortSignal }) => tool.execute(schema.parse(args), execution.signal),
    })
  }

  let calls = 0
  return {
    id: input.sessionId,
    contextId: input.contextId,
    workspace: input.workspace,
    call: async (name: string, args: unknown) => {
      const batch = await root.tools.execute({
        calls: [{ type: 'tool-call', id: ToolCallId(`fer-poc-call-${++calls}`), name, arguments: JSON.stringify(args) }],
        signal: new AbortController().signal,
        agent,
      })
      const result = batch.results[0]?.result
      if (!result) throw new Error(`No tool result for ${name}`)
      if (result.isError) throw new Error(result.error.message ?? `${name} failed`)
      return result.value
    },
    dispose: async () => { await root.fiber.dispose() },
  }
}

/**
 * Open the initiating and validating Sessions. The initiator is created first and only submits;
 * the validator is created afterwards with a clean context and read-only evidence access.
 */
export async function openStageASessions(input: {
  stateDir: string
  runId: string
  host: StageAToolHost
}): Promise<PocSessions> {
  const runId = StageARunIdSchema.parse(input.runId)
  const root = join(input.stateDir, 'fer-poc', 'runs', runId)
  const initiatorId = `fer-poc-initiator-${runId}`
  const validatorId = `fer-poc-validator-${runId}`
  const initiator = await openToolSession({
    sessionId: initiatorId,
    contextId: `${initiatorId}:submit`,
    workspace: join(root, 'sessions', 'initiator'),
    tools: [{
      name: 'fer_poc_submit',
      description: 'Submit the bounded Stage A Ticket to the configured remote-execution backend and keep the raw evidence.',
      schema: z.strictObject({ runId: z.string().trim().min(1).max(128) }),
      execute: async args => input.host.submit((args as { runId: string }).runId),
    }],
  })
  const validator = await openToolSession({
    sessionId: validatorId,
    contextId: `${validatorId}:validate`,
    workspace: join(root, 'sessions', 'validator'),
    tools: [
      {
        name: 'fer_poc_validate',
        description: 'Validate the raw evidence of a Stage A run against the host-owned Ticket; never trusts the FER report.',
        schema: z.strictObject({ runId: z.string().trim().min(1).max(128) }),
        execute: async args => input.host.validate((args as { runId: string }).runId,
          { sessionId: validatorId, contextId: `${validatorId}:validate` }),
      },
      {
        name: 'fer_poc_record_decision',
        description: 'Record the independent DSH decision for a validated Stage A run.',
        schema: z.strictObject({ runId: z.string().trim().min(1).max(128) }),
        execute: async args => input.host.record((args as { runId: string }).runId,
          { sessionId: validatorId, contextId: `${validatorId}:validate` }),
      },
    ],
  })
  return {
    initiator,
    validator,
    dispose: async () => {
      await validator.dispose()
      await initiator.dispose()
    },
  }
}
