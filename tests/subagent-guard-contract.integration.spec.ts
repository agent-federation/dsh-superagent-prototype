/**
 * R2 P0 (#167): the guard boundary against the real `@deepseek-ai/dsh-tool-subagent`.
 *
 * This spec pins the vendored `0.3.0-rc.4` registry tarball (its SHA-256 is asserted below) and registers the
 * package's real `apply()` where the Worker preset loads it. The composition keeps the production pieces the
 * boundary runs through — `ToolsService` with the shipped native registry, the real `Sessions` decoration
 * (`workOnly` guard and the capability-denial counter) over a real Store — and doubles only what sits behind the
 * boundary: the `ctx.subagents` provider (a recording stub standing in for the `spawn` backend) and the `llm`
 * route resolver. That is what lets a test observe "no provider call, no child" without starting a model.
 *
 * What P0 had to answer: which arguments the guard sees. The inspector guard is installed on the Worker's own
 * scope where DSH creates the Agent — the event `Sessions` itself decorates from — so it is chained ahead of
 * `workOnly` and records the frozen, model-supplied argument object before the tool parses it. The assertions below
 * read that record, not a guess: the real tool declares `provider`, `model` and `reasoning_effort` (snake_case
 * effort), and that is exactly what reaches the guard.
 *
 * The delegation policy the tests apply is a stand-in for the R2 guard the ticket keeps out of scope, so that the
 * boundary can be proven now: it admits the listed pairs and the Worker's own pair, and refuses everything else
 * before `startActivation`, reading the raw fields the tool itself parses and never a field of its own choosing.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope, scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as subagentTool from '@deepseek-ai/dsh-tool-subagent'
import ToolsService from '@deepseek-ai/dsh-tools'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { REVIEWER_PRESET, Sessions, WORKER_PRESET } from '../src/app/sessions.ts'
import type { Store } from '../src/app/store.ts'
import { testTicket } from './fixtures/ticket.ts'
import { sessionsHost } from './helpers/session-persistence.ts'

/** The exact P0 package: version, dev-dependency specifier and the SHA-256 of the vendored registry tarball. */
const PINNED_VERSION = '0.3.0-rc.4'
const SPECIFIER = 'file:.p0-package/deepseek-ai-dsh-tool-subagent-0.3.0-rc.4.tgz'
const TARBALL = '.p0-package/deepseek-ai-dsh-tool-subagent-0.3.0-rc.4.tgz'
const TARBALL_SHA256 = '43a1215b22dcb0462693ba83f1bc2471b72679e7954cb92b8ad917d44286db25'

/** The Worker's route at acceptance, and the delegation routes the Ticket lists. */
const WORKER_ROUTE = { provider: 'prov-a', model: 'model-worker' } as const
const LISTED = [
  { provider: 'prov-a', model: 'model-reviewed' },
  { provider: 'prov-a', model: 'model-research' },
] as const
const UNLISTED = { provider: 'prov-z', model: 'model-rogue' } as const
const EFFORT = 'high'
const MASTER_ID = 'orchestrator-p0'
const TICKET_ID = 'ticket-p0'
const WORKER_ID = `worker-${TICKET_ID}`
const PROVIDER = 'spawn'
const REVIEWER_ID = 'review-p0'
const repoRoot = new URL('..', import.meta.url)
const require = createRequire(import.meta.url)

/** One frozen argument object the guard chain was shown, and whether a guard refused it. */
type Seen = { name: string; arguments: Record<string, unknown>; frozen: boolean; via: 'inspector' | 'policy' | 'provider' }

const pair = (route: { provider: string; model: string }) => `${route.provider}/${route.model}`
const listed = (route: { provider: string; model: string }) =>
  pair(route) === pair(WORKER_ROUTE) || LISTED.some(item => pair(item) === pair(route))

/**
 * Read the route as the real tool's own parser reads it: `provider`, `model` and `reasoning_effort`, where an empty
 * string counts as omitted (`delegationModelRequest`, `src/model-selection.ts` of the pinned package). The guard
 * runs before the tool parses, so this stand-in reads the same raw fields rather than the tool's output.
 */
function selection(args: unknown): { provider?: string; model?: string; effort?: string } {
  const fields = asRecord(args)
  const text = (value: unknown) => typeof value === 'string' && value !== '' ? value : undefined
  return { provider: text(fields.provider), model: text(fields.model), effort: text(fields.reasoning_effort) }
}

/** `args` as a plain record; anything else reads as no fields. */
function asRecord(args: unknown): Record<string, unknown> {
  return args !== null && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {}
}

/**
 * The fail-closed delegation policy a guard applies, standing in for the R2 guard the ticket keeps out of scope:
 * a raw form the tool could read in more than one way is refused, and only an exact listed pair, or the Worker's own
 * pair, is admitted. Nothing ambiguous reaches the provider.
 * @param args - the frozen arguments the model supplied.
 * @returns the refusal message, or undefined when the call is within the policy.
 */
function policy(args: unknown): string | undefined {
  const fields = asRecord(args)
  if ('reasoningEffort' in fields && 'reasoning_effort' in fields) {
    return 'Capability denied: the delegation names both reasoningEffort and reasoning_effort'
  }
  const malformed = ['provider', 'model', 'reasoning_effort'].find(key => fields[key] !== undefined && fields[key] !== '' && typeof fields[key] !== 'string')
  if (malformed !== undefined) return `Capability denied: the delegation names a non-string ${malformed}`
  const { provider, model, effort } = selection(args)
  if (provider === undefined && model === undefined) {
    // No explicit selection inherits the Worker's route, which is its own listed pair; an effort alone names no route.
    return effort === undefined ? undefined : 'Capability denied: the delegation names reasoning_effort without provider and model'
  }
  if (provider === undefined || model === undefined) return 'Capability denied: the delegated route needs both provider and model'
  return listed({ provider, model }) ? undefined : `Capability denied: the delegated route ${pair({ provider, model })} is not listed for this Ticket`
}

/** The text blocks of a tool result. */
function resultText(result: { content?: readonly { type: string; text?: string }[] }): string {
  return (result.content ?? []).map(block => block.type === 'text' ? block.text ?? '' : '').join('')
}

describe('R2 P0: pinned dsh-tool-subagent guard boundary', () => {
  let base: string
  let ticketDir: string
  let stateDir: string
  let root: Context
  let store: Store
  let sessions: Sessions
  let agents: Map<string, Agent>
  let worker: Agent
  let reviewer: Agent
  const seen: Seen[] = []
  const started: Record<string, unknown>[] = []
  const resolved: unknown[] = []
  let callSeq = 0

  /** Run one tool call through the real `ToolsService` pipeline for `agent`. */
  const exec = async (agent: Agent, name: string, args: unknown) => {
    const result = await root.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId(`p0-${++callSeq}`), name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent,
    })
    expect(result.results, `one result for ${name}`).toHaveLength(1)
    return result.results[0]!.result
  }

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'dsh-p0-'))
    stateDir = join(base, 'state')
    ticketDir = join(base, 'ticket')
    for (const directory of [stateDir, ticketDir]) mkdirSync(directory, { recursive: true, mode: 0o700 })

    root = new Context()
    root.reflect.provide('systemPrompt', {
      tools: () => () => {},
      section: () => () => {},
      getSectionOrder: (order: number) => order,
      getContextOrder: (order: number) => order,
      context: () => () => {},
    })
    root.reflect.provide('skills', { register: () => () => {} })
    await root.plugin(ToolsService)
    await root.plugin(nativeRegistry)

    const host = sessionsHost(root, stateDir, MASTER_ID)
    store = host.store
    store.tickets.save(testTicket(TICKET_ID, ticketDir, 'P0 guard contract'))
    agents = new Map()
    root.reflect.provide('agents', { get: (id: string) => agents.get(id) })

    // The far side of the boundary: a recording provider (the spawn backend's shape) and the route resolver.
    const provider = {
      name: PROVIDER,
      capabilities: { agentOptions: true, agentPreset: true, outputSchema: false, depthLimit: true },
      inheritsParentContext: false,
    }
    root.reflect.provide('subagents', {
      getProvider: (name: string) => name === PROVIDER ? provider : undefined,
      resolveMaxDepth: (configured?: number | 'provider-managed') => configured === 'provider-managed' ? undefined : configured ?? 1,
      maxActiveSubagents: 8,
      startActivation: async (spec: Record<string, unknown> & { agentOptions?: { provider: string; model: string } }) => {
        // A real backend must not be reached without an exact resolved route.
        if (typeof spec.agentOptions?.provider !== 'string' || typeof spec.agentOptions?.model !== 'string') {
          throw new Error('the connector requires an exact resolved route')
        }
        const route = spec.agentOptions as { provider: string; model: string }
        seen.push({ name: 'subagent/provider', arguments: { provider: route.provider, model: route.model }, frozen: true, via: 'provider' })
        started.push(spec)
        return { childId: `child-${started.length}` as never, name: `agent-${started.length}`, result: Promise.resolve({ output: [], stopReason: 'completed' as const }), dispose: async () => {} }
      },
    })
    root.reflect.provide('llm', { resolveCallConfig: async (route: unknown) => { resolved.push(route); return route } })
    // The Host's subagent model-selection setting, as the real tool reads it: the listed routes plus the Worker's pair.
    const selectionSetting = { allowedRoutes: () => [...LISTED, WORKER_ROUTE].map(route => ({ ...route })), defaultRoute: () => undefined }
    root.reflect.provide('subagentModelSelection', selectionSetting)

    sessions = new Sessions(host.host)
    sessions.install()

    /** A scope with the services a composition context injects; no key leaves it the root context. */
    const scopedCtx = async (key: object | undefined, parent?: object, inject: string[] = ['tools', 'systemPrompt', 'skills']): Promise<Context> => {
      const scope = key === undefined ? undefined : createScope(root, key, parent === undefined ? undefined : { parent })
      let scoped: Context | undefined
      await (scope?.ctx ?? root).plugin({ inject, apply(pluginCtx: Context) { scoped = pluginCtx } })
      return scoped!
    }

    // The worker preset scope composes the real tool for model selection, as `cordis.patch.yml` does
    // (provider `spawn`, modelSelection true).
    const presetKey = {}
    const presetCtx = await scopedCtx(presetKey, undefined, ['tools', 'subagents', 'systemPrompt', 'skills'])
    await presetCtx.plugin({ name: subagentTool.name, apply: subagentTool.apply, Config: subagentTool.Config }, {
      provider: PROVIDER,
      toolName: 'subagent',
      modelSelection: true,
      modelDiscovery: false,
    })

    /**
     * An Agent over a scope that `Sessions.install()` decorates on creation. The inspector records what the guard
     * chain is shown and runs the stand-in policy; `Sessions` then chains the production `workOnly` guard after it.
     */
    const makeAgent = async (id: string, header: Record<string, unknown>, parent?: object, depth = 0): Promise<Agent> => {
      const agent = {
        id,
        status: 'idle',
        options: { subagentDepth: depth },
        model: { current: () => ({ ...WORKER_ROUTE }) },
        session: { id, header, snapshotEvents: () => [], requestHeader: () => undefined, append: () => {} },
      } as unknown as Agent
      // The profile preset the reviewer composes from: only the read tools it masks.
      const base = id === REVIEWER_ID ? await (async () => {
        const key = {}
        const ctx = await scopedCtx(key, undefined, ['tools'])
        for (const name of ['read', 'read_image', 'glob', 'grep', 'todo_write', 'skill']) {
          ctx.tools.register({ name, description: 'profile tool', parameters: { type: 'object', properties: {} },
            output: { schema: { type: 'string' }, render: () => [] }, execute: async () => name } as never)
        }
        return key
      })() : presetKey
      const agentCtx = await scopedCtx(agent, base, ['tools', 'systemPrompt', 'skills'])
      expect(scopeOf(agentCtx)).toBe(agent)
      ;(agent as unknown as { ctx: Context }).ctx = agentCtx
      agents.set(id, agent)
      // Recorded where DSH creates each Agent, ahead of the production decoration the creation event runs. The hook
      // serves that one creation, so it unsubscribes as soon as it has run.
      let created = () => {}
      created = root.on('agent/created', (payload: { agent: Agent }) => {
        if (payload.agent !== agent) return undefined
        created()
        if (id === REVIEWER_ID) return undefined
        agentCtx.tools.guard((execution?: { name: string; arguments: unknown }) => {
          if (execution === undefined || execution.name !== 'subagent') return undefined
          const frozen = Object.isFrozen(execution.arguments)
          seen.push({ name: execution.name, arguments: execution.arguments as Record<string, unknown>, frozen, via: 'inspector' })
          const refusal = policy(execution.arguments)
          if (refusal === undefined) return undefined
          seen.push({ name: execution.name, arguments: execution.arguments as Record<string, unknown>, frozen, via: 'policy' })
          return refusal
        })
        return undefined
      })
      await root.serial(scopeTarget(agent, agent), 'agent/created', { agent, source: 'startup' })
      return agent
    }

    worker = await makeAgent(WORKER_ID, { id: WORKER_ID, agentPreset: WORKER_PRESET, isSeeded: false, cwd: ticketDir })
    reviewer = await makeAgent(REVIEWER_ID, { id: REVIEWER_ID, agentPreset: REVIEWER_PRESET, isSeeded: false, cwd: ticketDir })
  })

  afterAll(async () => {
    store?.close()
    if (base) rmSync(base, { recursive: true, force: true })
  })

  it('pins the real package: version, dev-dependency specifier and vendored tarball SHA-256', () => {
    const manifest = JSON.parse(readFileSync(new URL('package.json', repoRoot), 'utf8')) as {
      dependencies: Record<string, string>; devDependencies: Record<string, string>
    }
    expect(manifest.devDependencies['@deepseek-ai/dsh-tool-subagent']).toBe(SPECIFIER)
    expect(manifest.dependencies['@deepseek-ai/dsh-tool-subagent']).toBeUndefined()
    const installed = JSON.parse(readFileSync(require.resolve('@deepseek-ai/dsh-tool-subagent/package.json'), 'utf8')) as { name: string; version: string }
    expect(installed.name).toBe('@deepseek-ai/dsh-tool-subagent')
    expect(installed.version).toBe(PINNED_VERSION)
    expect(createHash('sha256').update(readFileSync(new URL(TARBALL, repoRoot))).digest('hex')).toBe(TARBALL_SHA256)
    // The lockfile records the same specifier, so drift reaches CI as a lockfile change, not a silent swap.
    expect(readFileSync(new URL('pnpm-lock.yaml', repoRoot), 'utf8')).toContain(`specifier: ${SPECIFIER}`)
  })

  it('registers the real tool on the Worker with the argument names the guard reads', () => {
    const tool = root.tools.getAll(worker).find(item => item.name === 'subagent')
    expect(tool, 'the real subagent tool is registered on the Worker').toBeDefined()
    const properties = (tool!.parameters as { properties: Record<string, { type?: string }> }).properties
    // The actual names and casing: camelCase provider/model, snake_case reasoning_effort, no camelCase effort.
    for (const name of ['provider', 'model', 'reasoning_effort']) expect(properties[name]?.type, name).toBe('string')
    expect(Object.keys(properties)).not.toContain('reasoningEffort')
    expect((tool!.parameters as { required?: string[] }).required).toEqual(['description', 'prompt'])
  })

  it('lets a listed triple spawn a child whose selection is exactly the triple', async () => {
    const before = started.length
    const route = LISTED[0]!
    const args = { description: 'review', prompt: 'review it', provider: route.provider, model: route.model, reasoning_effort: EFFORT }
    const result = await exec(worker, 'subagent', args)
    expect(result.isError, resultText(result)).toBe(false)
    expect(resultText(result)).toContain('started subagent')
    expect(resultText(result)).toContain('agent-')
    // The real tool's schema accepted the plan's argument names and passed them through unchanged.
    const shown = seen.find(entry => entry.via === 'inspector' && entry.arguments.reasoning_effort === EFFORT)
    expect(shown, 'the guard saw the snake_case effort the tool declares').toBeDefined()
    expect(shown!.frozen).toBe(true)
    expect(shown!.arguments).toEqual(args)
    expect(Object.keys(shown!.arguments)).not.toContain('reasoningEffort')
    // The route was resolved for preflight before the child started: the provider is never called to pick a model.
    expect(resolved.at(-1)).toEqual({ provider: route.provider, model: route.model, reasoningEffort: EFFORT })
    expect(seen.filter(entry => entry.via === 'provider').at(-1)!.arguments).toEqual({ provider: route.provider, model: route.model })
    expect(started.length).toBe(before + 1)
    const spec = started.at(-1) as { agentOptions?: { provider: string; model: string; reasoningEffort?: string }; provider: string }
    expect(spec.provider).toBe(PROVIDER)
    expect(spec.agentOptions?.provider).toBe(route.provider)
    expect(spec.agentOptions?.model).toBe(route.model)
    expect(String(spec.agentOptions?.reasoningEffort)).toBe(EFFORT)
  })

  it('denies an unlisted pair before child creation, without a provider call', async () => {
    const before = started.length
    const resolvedBefore = resolved.length
    const result = await exec(worker, 'subagent', { description: 'rogue', prompt: 'x', ...UNLISTED })
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain(`Capability denied: the delegated route ${pair(UNLISTED)} is not listed`)
    expect(started.length).toBe(before)
    expect(resolved.length).toBe(resolvedBefore)
  })

  it('refuses a delegation from a review Session before the provider is called', async () => {
    const before = started.length
    const result = await exec(reviewer, 'subagent', { description: 'delegate', prompt: 'x', ...LISTED[0] })
    expect(result.isError).toBe(true)
    expect(resultText(result)).toContain('Capability denied: subagent is not available to the reviewer')
    expect(started.length).toBe(before)
  })

  it('fails closed on malformed, missing, non-string and ambiguous selections', async () => {
    const cases: { label: string; args: Record<string, unknown> }[] = [
      { label: 'missing provider', args: { description: 'd', prompt: 'p', model: LISTED[0]!.model } },
      { label: 'missing model', args: { description: 'd', prompt: 'p', provider: LISTED[0]!.provider } },
      { label: 'non-string provider', args: { description: 'd', prompt: 'p', provider: 7, model: LISTED[0]!.model } },
      { label: 'non-string model', args: { description: 'd', prompt: 'p', provider: LISTED[0]!.provider, model: { id: 'x' } } },
      { label: 'non-string effort', args: { description: 'd', prompt: 'p', provider: LISTED[0]!.provider, model: LISTED[0]!.model, reasoning_effort: 3 } },
      { label: 'both effort spellings', args: { description: 'd', prompt: 'p', provider: LISTED[0]!.provider, model: LISTED[0]!.model, reasoning_effort: EFFORT, reasoningEffort: EFFORT } },
      { label: 'effort without a pair', args: { description: 'd', prompt: 'p', reasoning_effort: EFFORT } },
    ]
    for (const item of cases) {
      const before = started.length
      const policyBefore = seen.filter(entry => entry.via === 'policy').length
      const result = await exec(worker, 'subagent', item.args)
      expect(result.isError, item.label).toBe(true)
      expect(resultText(result).startsWith('Error: Capability denied'), item.label).toBe(true)
      expect(started.length, `${item.label}: no provider call`).toBe(before)
      // The refusal came from the guard's fail-closed policy, not from the tool's own argument validation.
      expect(seen.filter(entry => entry.via === 'policy').length, `${item.label}: refused by the guard`).toBe(policyBefore + 1)
    }
  })
})
