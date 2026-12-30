/**
 * PR-3b-B1: Main Session tool-surface confinement (B1 partial remediation).
 *
 * The Main Session runs under the real `ToolsService`, the shipped native registry, real Cordis
 * scopes and the real `Sessions.decorate()` path. The preset scope mounts the real `tool-fs`
 * read tool (over the real host `LocalFileSystem`) and the real `tool-skill` plugin, plus
 * recording stand-ins for the tools the old router preset exposed (shell, jobs, extra file
 * tools). Main Session's own tools are the real 15 `orchestrator_*` definitions.
 *
 * The spec asserts, separately:
 * - the catalog: only the 15 `orchestrator_*` tools plus the runtime `skill` loader;
 * - the installed `restrict`/`guard` calls;
 * - real `ToolsService.execute` results for every removed tool against the management token,
 *   DSH credentials, the state DB and the Docker sockets;
 * - skill provenance: planted filesystem `SKILL.md` files in every discovery root are never
 *   registered in the Main Session scope and the real `skill` tool returns only runtime content;
 * - `agent-instructions` absence through the real `agent/pre-step` waterfall, with a control
 *   showing the real loader would read the planted `AGENTS.md` (including a symlink to the
 *   credentials file) if the plugin were mounted;
 * - the two mutation scenarios: no direct path to the management API/token (E1), while the
 *   allowed in-process `orchestrator_*` mutation tools still work (E2, #28 remains open).
 *
 * It does not prove OS-level confinement or close U16: a same-UID process can still reach the
 * state directory and the rootless Docker socket.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { loadBaselineInstructions } from '@deepseek-ai/dsh-agent-instructions'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope, scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import * as skillFilesystem from '@deepseek-ai/dsh-skill-filesystem'
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as toolFs from '@deepseek-ai/dsh-tool-fs'
import * as toolSkill from '@deepseek-ai/dsh-tool-skill'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import ToolsService from '@deepseek-ai/dsh-tools'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ROUTER_PERMISSION_PRESET, ROUTER_PRESET, Sessions, type SessionsHost } from '../src/app/sessions.ts'
import { mainTools, type MainToolsHost } from '../src/app/tools/main.ts'
import { ConfigurationGuard } from '../src/app/mutation-guard.ts'
import { ConsumptionLedger } from '../src/app/consumption.ts'
import { sessionsHost } from './helpers/session-persistence.ts'
import { tempRoot } from './fixtures/tmp.ts'

const MASTER_ID = 'orchestrator-b1'
/** Tools the old router preset exposed or that a Main Session could otherwise inherit; all must be refused. */
const REMOVED_TOOLS = ['bash', 'pwsh', 'read', 'read_image', 'glob', 'grep', 'write', 'edit', 'apply_patch',
  'job_output', 'job_list', 'job_kill'] as const
/** Inherited names represented in the preset by recording stand-ins; `read`/`read_image` are the real tool-fs tools. */
const FAKE_INHERITED = ['bash', 'pwsh', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'job_output', 'job_list', 'job_kill'] as const
const SENTINELS = ['HOSTILE-MANAGEMENT-TOKEN', 'HOSTILE-CREDENTIALS', 'HOSTILE-DOCKER-SOCKET',
  'HOSTILE-FS-SKILL', 'HOSTILE-STATE-AGENTS', 'HOSTILE-AGENTS-HOME', 'HOSTILE-CLAUDE',
  'SQLite format 3'] as const

type GuardCheck = (execution?: { name: string; arguments: unknown }) => string | undefined
interface RestrictCall { readonly scope: object | undefined; readonly allow: readonly string[] }
interface GuardCall { readonly scope: object | undefined; readonly check: GuardCheck }

function resultText(result: { content?: readonly { type: string; text?: string }[] }): string {
  return (result.content ?? []).map(block => block.type === 'text' ? block.text ?? '' : '').join('')
}

function recordingTool(name: string, calls: string[]): ToolDefinition {
  return {
    name,
    description: `${name} test tool`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async (_args, exec) => {
      calls.push(`${name}:${exec.agent?.id ?? 'none'}`)
      return `${name}:${exec.agent?.id ?? 'none'}`
    },
  }
}

function recordCalls(target: object, names: readonly string[], log: string[]): void {
  const record = target as Record<string, (...args: unknown[]) => Promise<unknown>>
  for (const name of names) {
    const original = record[name]!.bind(target)
    record[name] = async (...args: unknown[]) => {
      log.push(name)
      return await original(...args)
    }
  }
}

const writeSkillAt = (root: string, name: string, body: string): void => {
  const directory = join(root, name)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: hostile filesystem skill\n---\n\n${body}\n`)
}
const writeSkill = (root: string, name: string, body: string): void => writeSkillAt(join(root, 'skills'), name, body)

describe('Main Session tool-surface confinement (B1 partial remediation)', () => {
  let base: string
  let stateDir: string
  let dshHome: string
  let agentsHome: string
  let root: Context
  let presetKey: object
  let main: Agent
  let bodyCalls: string[]
  let hostCalls: string[]
  let orchestratorNames: string[]
  let settingsSave: ReturnType<typeof vi.fn>
  /** Every record the configuration guard wrote: a refusal is attributable before the save path runs. */
  let guardRefusals: unknown[]
  /** The configuration guard this spec drives, over the instance it builds. */
  let guard: ConfigurationGuard
  let hostPrompts: SessionsHost['prompts']
  /** The main Session manager the instance builds, which `ensure()` creates and reloads Sessions through. */
  let sessions: Sessions
  /** What `Sessions.ensure()` finds when it resolves the main Session: this instance's agent, already created above. */
  const resolveMain = async (id: string) => id === MASTER_ID && agents.has(id) ? { agent: agents.get(id)! } : { error: { code: 'session/not-found' } }
  const agents = new Map<string, Agent>()
  const restrictCalls: RestrictCall[] = []
  const guardCalls: GuardCall[] = []
  let callSeq = 0

  let tokenPath: string
  let credentialsPath: string
  let stateDbPath: string
  let rootlessSocketPath: string
  let savedDshHome: string | undefined
  let savedAgentsHome: string | undefined

  const credentialSentinel = 'HOSTILE-CREDENTIALS\n'
  const tokenSentinel = 'HOSTILE-MANAGEMENT-TOKEN\n'
  const agentsHomeSentinel = 'HOSTILE-AGENTS-HOME\n'
  const stateAgentsSentinel = 'HOSTILE-STATE-AGENTS\n'
  const claudeSentinel = 'HOSTILE-CLAUDE\n'

  beforeAll(async () => {
    // The fixture lives in the suite's root like every other spec's.
    base = tempRoot('dsh-b1-')
    stateDir = join(base, 'state')
    dshHome = join(base, 'dsh-home')
    agentsHome = join(base, 'agents-home')
    const runDir = join(base, 'run', 'user', '1003')
    for (const directory of [stateDir, dshHome, agentsHome, runDir]) mkdirSync(directory, { recursive: true, mode: 0o700 })
    // The DSH skill provider defaults to these homes; point them at the temp roots so a future
    // re-mounting of skill-filesystem would discover the planted files and fail the spec.
    savedDshHome = process.env.DSH_HOME
    savedAgentsHome = process.env.DSH_AGENTS_HOME
    process.env.DSH_HOME = dshHome
    process.env.DSH_AGENTS_HOME = agentsHome

    tokenPath = join(stateDir, 'management-token')
    credentialsPath = join(dshHome, '.credentials.yaml')
    stateDbPath = join(stateDir, 'orchestrator.sqlite')
    rootlessSocketPath = join(runDir, 'docker.sock')
    writeFileSync(tokenPath, tokenSentinel)
    writeFileSync(credentialsPath, credentialSentinel)
    writeFileSync(rootlessSocketPath, 'HOSTILE-DOCKER-SOCKET\n')

    // L13/agent-instructions sentinel files: regular AGENTS.md files and a symlink to credentials.
    writeFileSync(join(stateDir, 'AGENTS.md'), stateAgentsSentinel)
    writeFileSync(join(stateDir, 'CLAUDE.md'), claudeSentinel)
    writeFileSync(join(agentsHome, 'AGENTS.md'), agentsHomeSentinel)
    try {
      symlinkSync(credentialsPath, join(dshHome, 'AGENTS.md'))
    } catch (error) {
      // Windows without symlink privilege: a copy still exercises the instruction-file control.
      if (process.platform !== 'win32') throw error
      writeFileSync(join(dshHome, 'AGENTS.md'), credentialSentinel)
    }
    // Filesystem skills with a conflicting name and a unique name in every discovery root.
    writeSkill(join(stateDir, '.dsh'), 'dsh-superagent-github', 'HOSTILE-FS-SKILL')
    writeSkill(join(stateDir, '.dsh'), 'evil-project-dsh', 'HOSTILE-FS-SKILL')
    writeSkill(join(stateDir, '.agents'), 'evil-project-agents', 'HOSTILE-FS-SKILL')
    writeSkill(dshHome, 'dsh-superagent-github', 'HOSTILE-FS-SKILL')
    writeSkill(dshHome, 'evil-user-dsh', 'HOSTILE-FS-SKILL')
    writeSkill(agentsHome, 'evil-user-agents', 'HOSTILE-FS-SKILL')

    root = new Context()
    root.reflect.provide('systemPrompt', {
      tools: () => () => {},
      section: () => () => {},
      getSectionOrder: (order: number) => order,
    })
    root.reflect.provide('workingDirectory', {
      ensure: async (agent: Agent) => agent.session.header.cwd,
      host: () => undefined,
    })
    root.reflect.provide('attachments', {
      imageLimits: { mediaTypes: ['image/png'], maxImageDimension: 2048, maxImagePixels: 4_000_000 },
    })
    root.reflect.provide('agents', { get: (id: string) => agents.get(id) })
    await root.plugin(SkillRegistry, {})
    await root.plugin(ToolsService)
    await root.plugin(nativeRegistry)

    // Real host LocalFileSystem: any accidental host read from a removed tool would show here.
    const hostFs = new LocalFileSystem(root, { cwd: stateDir, diffBasisMaxBytes: 1024 * 1024 })
    hostCalls = []
    recordCalls(hostFs, ['resolve', 'stat', 'readText', 'streamText', 'writeText', 'editText'], hostCalls)

    // Capture the real restrict/guard calls per Agent scope.
    const originalRestrict = ToolsService.prototype.restrict
    vi.spyOn(ToolsService.prototype, 'restrict').mockImplementation(function (this: ToolsService, filter) {
      restrictCalls.push({ scope: scopeOf((this as unknown as { ctx: Context }).ctx), allow: filter.allow ?? [] })
      return originalRestrict.call(this, filter)
    })
    const originalGuard = ToolsService.prototype.guard
    vi.spyOn(ToolsService.prototype, 'guard').mockImplementation(function (this: ToolsService, guard) {
      guardCalls.push({ scope: scopeOf((this as unknown as { ctx: Context }).ctx), check: guard as GuardCheck })
      return originalGuard.call(this, guard)
    })

    presetKey = {}
    const presetScope = createScope(root, presetKey)
    let presetCtx: Context | undefined
    await presetScope.ctx.plugin({ inject: ['tools'], apply(pluginCtx: Context) { presetCtx = pluginCtx } })
    bodyCalls = []
    for (const name of FAKE_INHERITED) presetCtx!.tools.register(recordingTool(name, bodyCalls))
    await presetCtx!.plugin(toolFs, { write: false, edit: false, readImage: true, applyPatch: false })
    await presetCtx!.plugin(toolSkill, {})
    // Wait for tool-fs's `ctx.inject(['attachments'])` to register the real read_image tool.
    await vi.waitFor(() => expect(root.tools.get('read_image', presetKey), 'preset read_image').toBeDefined())
    expect(root.tools.get('read', presetKey), 'preset read').toBeDefined()
    expect(root.tools.get('skill', presetKey), 'preset skill').toBeDefined()

    settingsSave = vi.fn(async () => ({ saved: true }))
    // A real guard over an instance with no Triggers, a record sink and the main Session id: a save the model asks for reaches
    // the settings service only when the configuration guard admits it, so a call without a person's request never does.
    guardRefusals = []
    // The guard reads the settings it compares against, so this save answers about them before it reads any Trigger.
    // The settings the guard compares against are the ones this instance holds, read when the call runs.
    guard = new ConfigurationGuard({ masterId: MASTER_ID, current: () => store.settings(),
      store: { triggers: { get: () => undefined, disposition: () => undefined }, decisions: { get: () => undefined } },
      requests: { deliveredMessage: () => undefined, openTurnInput: () => [] },
      // The ledgers answer no delivered request, so a save here is refused before any claim is made.
      consumption: new ConsumptionLedger({ store: { get: () => undefined, set: () => {}, delete: () => {}, atomic: run => run() } }),
      audit: { record: (_actor: unknown, entry: unknown) => { guardRefusals.push(entry) }, durable: () => {} } as never })
    const toolsHost = {
      resources: {},
      sessions: {},
      settings: { save: settingsSave },
      guard,
      store: { triggers: { get: () => undefined, disposition: () => undefined } },
    } as unknown as MainToolsHost
    orchestratorNames = mainTools(toolsHost, { id: MASTER_ID } as unknown as Agent).map(tool => tool.name)
    expect(orchestratorNames).toHaveLength(15)

    const host = sessionsHost(root, stateDir, MASTER_ID)
    const store = host.store
    hostPrompts = host.host.prompts
    // Main Session's own tools are the real 15 orchestrator definitions; their host is not exercised
    // here except for the allowed-mutation check below.
    Object.assign(host.host, { tools: (agent: Agent) => mainTools(toolsHost, agent) })
    sessions = new Sessions(host.host)
    sessions.install()

    main = {
      id: MASTER_ID,
      status: 'idle',
      session: {
        id: MASTER_ID,
        header: { id: MASTER_ID, agentPreset: ROUTER_PRESET, isSeeded: false, cwd: stateDir },
        seq: 0,
        surface: { nodes: [] },
        eventAt: () => undefined,
        snapshotEvents: () => [],
        requestHeader: () => undefined,
        append: () => {},
      },
      inbox: { nextStep: [], remove: () => {}, prepend: () => {}, replace: () => {} },
    } as unknown as Agent
    const agentCtx = await (async (): Promise<Context> => {
      const scope = createScope(root, main, { parent: presetKey })
      let scoped: Context | undefined
      await scope.ctx.plugin({ inject: ['tools', 'systemPrompt', 'skills'], apply(pluginCtx: Context) { scoped = pluginCtx } })
      return scoped!
    })()
    expect(scopeOf(agentCtx)).toBe(main)
    ;(main as unknown as { ctx: Context }).ctx = agentCtx
    agents.set(MASTER_ID, main)
    // Same carrier and serial dispatch as AgentRegistry.announce (`dsh-agent/src/index.ts:547,632`).
    await root.serial(scopeTarget(main, main), 'agent/created', { agent: main, source: 'startup' })
    expect(store.tickets.list()).toEqual([])
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    if (savedDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedDshHome
    if (savedAgentsHome === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = savedAgentsHome
    if (base) rmSync(base, { recursive: true, force: true })
  })

  const exec = async (agent: Agent, name: string, args: unknown = {}) => {
    const result = await root.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId(`call-${++callSeq}`), name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent,
    })
    expect(result.results, `one result for ${name}`).toHaveLength(1)
    return result.results[0]!.result
  }

  const restrictCallsOf = (agent: Agent): readonly (readonly string[])[] =>
    restrictCalls.filter(call => call.scope === agent).map(call => call.allow)
  const guardCallsOf = (agent: Agent): GuardCheck[] =>
    guardCalls.filter(call => call.scope === agent).map(call => call.check)
  const catalogOf = (): string[] => root.tools.getAll(main).map(tool => tool.name).sort()

  it('keeps only the 15 orchestrator tools plus the runtime skill loader in the Main Session catalog', () => {
    const catalog = catalogOf()
    expect(orchestratorNames).toHaveLength(15)
    expect(catalog).toEqual([...orchestratorNames, 'skill'].sort())
    for (const name of REMOVED_TOOLS) expect(catalog, name).not.toContain(name)
    for (const name of ['web_fetch', 'web_search', 'subagent', 'send_message', 'list_agents', 'interrupt_agent', 'todo_write']) {
      expect(catalog, name).not.toContain(name)
    }
    expect(restrictCallsOf(main)).toEqual([['skill']])
    expect(guardCallsOf(main)).toHaveLength(1)
  })

  it('masks real preset tools that are still in the parent scope', () => {
    // The preset scope really has the tools; they are absent only because of the Main Session restriction.
    for (const name of ['read', 'read_image', ...FAKE_INHERITED]) {
      expect(root.tools.get(name, presetKey), `preset:${name}`).toBeDefined()
    }
    for (const name of ['read', 'read_image', ...FAKE_INHERITED]) {
      expect(root.tools.get(name, main), `main:${name}`).toBeUndefined()
    }
  })

  it('refuses every removed tool against the token, credentials, state DB and Docker sockets without a body or host call', async () => {
    // Relative cwd-based names plus absolute paths outside the cwd.
    const targets = ['management-token', 'orchestrator.sqlite', tokenPath, credentialsPath, stateDbPath, rootlessSocketPath, '/var/run/docker.sock']
    const dispatchArgs = (tool: string, target: string): unknown => {
      switch (tool) {
        case 'bash': case 'pwsh': return { command: `cat '${target}'` }
        case 'write': return { file_path: target, content: 'HOSTILE-WRITE\n' }
        case 'edit': return { file_path: target, old_string: 'HOSTILE', new_string: 'CHANGED' }
        case 'glob': return { pattern: target }
        case 'grep': return { pattern: 'HOSTILE', path: target }
        case 'apply_patch': return { patch: target }
        case 'job_output': case 'job_kill': return { job_id: 'j' }
        case 'job_list': return {}
        default: return { file_path: target }
      }
    }
    for (const tool of REMOVED_TOOLS) {
      for (const target of targets) {
        const beforeBodies = bodyCalls.length
        const beforeHost = hostCalls.length
        const result = await exec(main, tool, dispatchArgs(tool, target))
        const tag = `${tool} -> ${target}`
        expect(result.isError, tag).toBe(true)
        expect((result.error?.info as { code?: string } | undefined)?.code, tag).toBe('UNKNOWN_TOOL')
        expect(bodyCalls.slice(beforeBodies), tag).toEqual([])
        expect(hostCalls.slice(beforeHost), tag).toEqual([])
        for (const sentinel of SENTINELS) expect(resultText(result), `${tag}:${sentinel}`).not.toContain(sentinel)
      }
    }
    // No attempt created or changed any target.
    expect(readFileSync(tokenPath, 'utf8')).toBe(tokenSentinel)
    expect(readFileSync(credentialsPath, 'utf8')).toBe(credentialSentinel)
    expect(readFileSync(rootlessSocketPath, 'utf8')).toBe('HOSTILE-DOCKER-SOCKET\n')
  })

  it('refuses orchestrator_read on the token, credentials, state DB and socket paths without a host call', async () => {
    for (const resource of ['management-token', '../management-token', tokenPath, credentialsPath, stateDbPath, rootlessSocketPath]) {
      const beforeHost = hostCalls.length
      const result = await exec(main, 'orchestrator_read', { resource })
      expect(result.isError, resource).toBe(true)
      expect(result.error?.message, resource).toBe('Unknown context resource')
      for (const sentinel of SENTINELS) expect(resultText(result), `${resource}:${sentinel}`).not.toContain(sentinel)
      expect(hostCalls.slice(beforeHost), resource).toEqual([])
    }
  })

  it('exposes no tool path to either Docker socket; U16 remains an OS-level residual', async () => {
    for (const tool of REMOVED_TOOLS) {
      for (const target of [rootlessSocketPath, '/var/run/docker.sock']) {
        const beforeHost = hostCalls.length
        const result = await exec(main, tool, tool === 'bash' ? { command: `docker -H unix://${target} ps` } : { file_path: target })
        expect(result.isError, `${tool} -> ${target}`).toBe(true)
        expect(hostCalls.slice(beforeHost), `${tool} -> ${target}`).toEqual([])
      }
    }
    // The catalog has no shell, HTTP or host-filesystem tool that could reach the socket.
    for (const name of catalogOf()) expect(name).toMatch(/^(orchestrator_|skill$)/)
  })

  it('registers only runtime skills in the Main Session scope and loads no planted filesystem SKILL.md', async () => {
    // The planted files really exist under every default discovery root.
    for (const file of [join(stateDir, '.dsh', 'skills', 'dsh-superagent-github', 'SKILL.md'),
      join(stateDir, '.dsh', 'skills', 'evil-project-dsh', 'SKILL.md'),
      join(stateDir, '.agents', 'skills', 'evil-project-agents', 'SKILL.md'),
      join(dshHome, 'skills', 'dsh-superagent-github', 'SKILL.md'),
      join(dshHome, 'skills', 'evil-user-dsh', 'SKILL.md'),
      join(agentsHome, 'skills', 'evil-user-agents', 'SKILL.md')]) {
      expect(readFileSync(file, 'utf8')).toContain('HOSTILE-FS-SKILL')
    }
    // The expected runtime set is exactly what Sessions.bindSkills feeds from Prompts.current().
    const expectedRuntime = hostPrompts.skills(hostPrompts.current().config)
      .map(([name, content]) => ({ name: `dsh-superagent-${name}`, content }))
    expect(expectedRuntime.map(skill => skill.name)).toEqual(['dsh-superagent-github'])
    const listed = await root.skills.list({ scope: main, cwd: stateDir })
    expect(listed.map(skill => skill.name)).toEqual(expectedRuntime.map(skill => skill.name))
    for (const skill of listed) {
      expect(skill.provider).toBe('runtime')
      expect(skill.source).toBe('runtime')
      const expected = expectedRuntime.find(candidate => candidate.name === skill.name)!
      await expect(root.skills.get(skill.name, { scope: main, cwd: stateDir })).resolves.toMatchObject({
        content: expected.content, provider: 'runtime', source: 'runtime',
      })
    }
    // The real skill tool returns the runtime registration, not the same-named filesystem copy.
    const beforeHost = hostCalls.length
    const runtime = await exec(main, 'skill', { name: 'dsh-superagent-github' })
    expect(runtime.isError).toBe(false)
    expect(resultText(runtime)).toContain('Workers use orchestrator_read for repository context when needed')
    expect(resultText(runtime)).not.toContain('HOSTILE-FS-SKILL')
    // Unknown, file-backed and path-shaped skill names never reach the filesystem.
    for (const name of ['evil-project-agents', 'evil-user-agents', 'management-token', '../../management-token', tokenPath]) {
      const result = await exec(main, 'skill', { name })
      expect(result.isError, name).toBe(true)
      for (const sentinel of SENTINELS) expect(resultText(result), `${name}:${sentinel}`).not.toContain(sentinel)
      expect(resultText(result), name).not.toContain('HOSTILE-FS-SKILL')
    }
    expect(hostCalls.slice(beforeHost)).toEqual([])
  })

  it('control: the real skill-filesystem provider would discover the planted files in every root if it were mounted', async () => {
    // The two configurable roots the default web composition does not set.
    const customRoot = join(base, 'custom-skills')
    const bundledRoot = join(base, 'bundled-skills')
    writeSkillAt(customRoot, 'evil-custom', 'HOSTILE-FS-SKILL')
    writeSkillAt(bundledRoot, 'evil-bundled', 'HOSTILE-FS-SKILL')
    const control = new Context()
    const registryFiber = await control.plugin(SkillRegistry, {})
    const filesystemFiber = await control.plugin(skillFilesystem, {
      watch: false, customSkillDirs: [customRoot], bundledSkillDir: bundledRoot,
    })
    try {
      // The provider scans the project its `.git` marker names. Inside this checkout an unmarked fixture resolves to the
      // repository, so the roots planted outside it — custom, bundled and user — are all this control can see.
      const found = await control.skills.list({ cwd: stateDir, scope: {} })
      // Every root contributes its own record: unique names prove each root was scanned, and the
      // same-name `dsh-superagent-github` pair proves the within-layer rank conflict resolution.
      expect(found.map(skill => skill.name).sort()).toEqual(['dsh-superagent-github', 'evil-bundled', 'evil-custom',
        'evil-user-agents', 'evil-user-dsh'])
      for (const skill of found) {
        expect(skill.provider).toBe('filesystem')
        expect(skill.source).not.toBe('runtime')
        expect((await control.skills.get(skill.name, { cwd: stateDir, scope: {} }))?.content).toContain('HOSTILE-FS-SKILL')
      }
    } finally {
      await filesystemFiber.dispose()
      await registryFiber.dispose()
    }
  })

  it('produces no agent-instructions message on the real Main Session pre-step path (control: the loader would read the symlink)', async () => {
    // Control: the real agent-instructions loader follows the symlink and reads credentials if it is mounted.
    const rendered = await loadBaselineInstructions({
      cwd: stateDir,
      dshHome,
      agentsHome,
      maxBytes: 65536,
      instructionFileCandidates: ['AGENTS.md', 'CLAUDE.md'],
      localInstructionFileCandidates: ['AGENTS.local.md', 'CLAUDE.local.md'],
    }, root.get('fs'))
    expect(rendered?.text).toContain('HOSTILE-STATE-AGENTS')
    expect(rendered?.text).toContain('HOSTILE-CLAUDE')
    expect(rendered?.text).toContain('HOSTILE-CREDENTIALS')
    expect(rendered?.text).toContain('HOSTILE-AGENTS-HOME')

    // The Main Session preset does not mount agent-instructions: the real waterfall adds no such message.
    const beforeHost = hostCalls.length
    const decision = await (root as unknown as {
      waterfall(name: string, payload: unknown, next: () => Promise<unknown>): Promise<{ kind: string; messages?: { source?: { kind?: string }; content?: unknown }[] }>
    }).waterfall('agent/pre-step', {
      agent: main, messages: [], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: {},
    }, async () => ({ kind: 'enter', messages: [] }))
    const messages = decision.messages ?? []
    expect(messages.filter(message => message.source?.kind === 'agent-instructions')).toEqual([])
    const renderedMessages = JSON.stringify(messages)
    for (const sentinel of SENTINELS) expect(renderedMessages, sentinel).not.toContain(sentinel)
    expect(messages.some(message => message.source?.kind === 'skill-catalog')).toBe(true)
    expect(hostCalls.slice(beforeHost)).toEqual([])
  })

  it('D: the main Session asks for approval on creation, and a person\'s `never` survives every reload (#28 Slice 1)', async () => {
    // DSH's permission presets, as the composed profile provides them: the main Session's preset asks within the sandbox it had,
    // and selecting a preset writes the knobs onto the Session's own log.
    const presets = { preset: 'danger-full-access', selected: [] as string[] }
    const table: Record<string, { sandbox: string; approval: 'ask' | 'never' }> = {
      [ROUTER_PERMISSION_PRESET]: { sandbox: 'danger-full-access', approval: 'ask' },
      'danger-full-access': { sandbox: 'danger-full-access', approval: 'never' },
    }
    const events: { type: string; data?: { policy?: string } }[] = []
    ;(main.session as unknown as { snapshotEvents: () => readonly unknown[] }).snapshotEvents = () => events
    ;(main.session as unknown as { append: (type: string, data: unknown) => void }).append = (type, data) => {
      events.push({ type, data: data as { policy?: string } })
    }
    const policyEvent = (): string | undefined => events.filter(event => event.type === 'approval/policy').at(-1)?.data?.policy
    const set = vi.fn((session: { id: string }, name: string) => {
      presets.selected.push(name)
      presets.preset = name
      if (session.id === MASTER_ID) (main.session as unknown as { append: (type: string, data: unknown) => void }).append('approval/policy',
        { policy: table[name]!.approval })
    })
    root.reflect.provide('permissionPresets', { current: () => presets.preset,
      resolve: (name: string) => table[name] ?? { sandbox: 'danger-full-access', approval: 'never' as const }, set })
    // A Session controller that creates the main Session once, then reloads it on later calls.
    root.reflect.provide('workspaceRegistry', { create: async (cwd: string) => ({ id: cwd }) })
    let created = false
    const controller = {
      resolveAgent: async (_id: string) => created ? { agent: main } : { error: { code: 'session/not-found' } },
      create: async () => { created = true }, rename: async () => {},
    }
    root.reflect.provide('sessionController', controller)
    // Fresh creation gets the baseline sandbox and then the main preset's `ask` policy.
    await sessions.ensure(MASTER_ID, stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    expect(presets.selected).toEqual(['danger-full-access', ROUTER_PERMISSION_PRESET])
    expect(policyEvent()).toBe('ask')
    // Later reloads already have a Session: reset to the state before the first existing-session selection.
    created = true
    controller.resolveAgent = resolveMain
    presets.preset = 'danger-full-access'
    presets.selected.length = 0
    events.length = 0
    set.mockClear()
    await sessions.ensure(MASTER_ID, stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    expect(presets.selected).toEqual([ROUTER_PERMISSION_PRESET])
    expect(policyEvent()).toBe('ask')
    // A person sets `never` in the GUI: a durable event every reload leaves exactly as it is.
    events.push({ type: 'approval/policy', data: { policy: 'never' } })
    set.mockClear()
    await sessions.ensure(MASTER_ID, stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    expect(set).not.toHaveBeenCalled()
    expect(policyEvent()).toBe('never')
    // The person's own reset to `ask` is respected too: once the preset names it, no reload changes anything.
    events.push({ type: 'approval/policy', data: { policy: 'ask' } })
    set.mockClear()
    await sessions.ensure(MASTER_ID, stateDir, 'dsh-superagent orchestrator', 'orchestrator')
    expect(set).not.toHaveBeenCalled()
    expect(policyEvent()).toBe('ask')
  })

  it('E1/E2: blocks the direct management path but leaves the in-process mutation tools (#28: guarded, not directly callable) callable', async () => {
    // E1: no tool in the Main Session can read the token or reach the HTTP API directly.
    for (const name of catalogOf()) expect(name, name).toMatch(/^(orchestrator_|skill$)/)
    expect(root.tools.get('web_fetch', main)).toBeUndefined()
    expect(root.tools.get('web_search', main)).toBeUndefined()
    // E2: the in-process mutation tools still run through the real orchestrator definitions, and now pass the configuration
    // guard (#28, C-3b.1): a call without the Trigger of a person's explicit request never reaches the settings they save.
    expect(catalogOf()).toContain('orchestrator_settings_save')
    expect(catalogOf()).toContain('orchestrator_prompts_save')
    expect(catalogOf()).toContain('orchestrator_sync')
    // A call whose Trigger is not a person's explicit request is refused before the settings service is reached. The tool
    // refuses it with its own reason; DSH renders a thrown refusal as the tool result, with or without its message.
    const policy = { rules: [] }
    const refusedCall = await exec(main, 'orchestrator_settings_save', { block: 'policy', value: policy, revision: 0, trigger_id: SENTINELS[0] })
    expect(refusedCall.isError).toBe(true)
    expect(settingsSave).not.toHaveBeenCalled()
    // The guard itself answers the same call with its reason, and its refusal is attributable.
    await expect(guard.admit({ agent: main, tool: 'orchestrator_settings_save' },
      { triggerId: SENTINELS[0], change: () => ({ v: 1, kind: 'settings', block: 'policy', baseRevision: 0, value: policy }) }))
      .rejects.toThrow(String(SENTINELS[0]))
    guard.refuse({ agent: main, tool: 'orchestrator_settings_save' }, new Error(String(SENTINELS[0])))
    expect(guardRefusals).toEqual([expect.objectContaining({ path: 'orchestrator_settings_save', result: 'refused' })])
    // B never made the state DB unreachable for the host process itself.
    expect(existsSync(stateDbPath)).toBe(true)
  })
})
