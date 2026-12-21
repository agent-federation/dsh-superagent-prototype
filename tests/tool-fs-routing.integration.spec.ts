/**
 * PR-3b-2c-3: real `tool-fs` routing through the guarded adapter.
 *
 * The composition keeps the real `@deepseek-ai/dsh-tools` `ToolsService`, the shipped
 * `@deepseek-ai/dsh-tool-registry-native` root, the real `@deepseek-ai/dsh-tool-fs` plugin,
 * the real `GuardedFileSystem` over a real `GuardedRoot`/`TrustedAnchor`, and the real
 * `LocalFileSystem` for the main Session. Each Agent gets its own isolated `fs` scope
 * (`ctx.isolate('fs')`) and its own `GuardedFileSystem` instance, while the Worker and its
 * subagents share the Assignment's `GuardedRoot`.
 *
 * The O3 Worker guard is not installed here: O3 is the temporary fail-closed state that
 * refuses the six file tools by name, and this spec proves the `tool-fs` -> guarded adapter
 * routing in isolation. Policy enforcement is covered by 2c-2; per-Agent provisioning in
 * DSH's shared preset generation scope is O1 and is not claimed here.
 *
 * `workingDirectory` is a faithful stub returning `agent.session.header.cwd`; the guarded
 * adapter accepts only a cwd equal to the guarded root.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import * as nativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
import * as toolFs from '@deepseek-ai/dsh-tool-fs'
import ToolsService from '@deepseek-ai/dsh-tools'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assertAdapterFor, GuardedFileSystem, type GuardedAdapterIdentity } from '../src/app/guarded-adapter.ts'
import { GuardedRoot, TrustedAnchor } from '../src/app/guarded-fs.ts'

const ANCHOR_ID = 'anchor-2c3'
const TICKET_ID = 'ticket-2c3'
const ASSIGNMENT_ID = 'assignment-2c3'
const GENERATION = 1
const MASTER_ID = 'orchestrator-2c3'
const WORKER_ID = `worker-${TICKET_ID}`
const CHILD_ID = 'child-2c3'
const NESTED_ID = 'nested-2c3'
const WRONG_CWD_ID = 'wrong-cwd-2c3'
/** Only the three routed operations; no read_image and no apply_patch. */
const TOOL_FS_CONFIG = { read: true, write: true, edit: true, readImage: false, applyPatch: false }
const SENTINEL = 'HOST-SENTINEL\n'

/** The identity of the adapter owned by one Session of the shared Assignment. */
const identityOf = (sessionId: string): GuardedAdapterIdentity => ({
  anchorId: ANCHOR_ID,
  ticketId: TICKET_ID,
  assignmentId: ASSIGNMENT_ID,
  generation: GENERATION,
  workerSessionId: sessionId,
})

/** The text blocks of a tool result. */
function resultText(result: { content?: readonly { type: string; text?: string }[] }): string {
  return (result.content ?? []).map(block => block.type === 'text' ? block.text ?? '' : '').join('')
}

/** Records the named methods called on a real filesystem backend; observation only. */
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

describe('real tool-fs routing through the guarded adapter (2c-3)', () => {
  let base: string
  let anchorDir: string
  let assignment: string
  let outsideDir: string
  let hostDir: string
  let root: Context
  let anchor: TrustedAnchor
  let guarded: GuardedRoot
  let worker: Agent
  let child: Agent
  let nested: Agent
  let main: Agent
  let wrongCwd: Agent
  let workerFs: GuardedFileSystem
  let childFs: GuardedFileSystem
  let nestedFs: GuardedFileSystem
  let hostFs: LocalFileSystem
  let wrongCwdFs: GuardedFileSystem
  const workerCalls: string[] = []
  const childCalls: string[] = []
  const nestedCalls: string[] = []
  const hostCalls: string[] = []
  const wrongCwdCalls: string[] = []
  let callSeq = 0

  const exec = async (agent: Agent, name: string, args: unknown) => {
    const result = await root.tools.execute({
      calls: [{ type: 'tool-call', id: ToolCallId(`call-${++callSeq}`), name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
      agent,
    })
    expect(result.results, `one result for ${name}`).toHaveLength(1)
    return result.results[0]!.result
  }

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), 'dsh-2c3-'))
    anchorDir = join(base, 'anchor')
    assignment = join(anchorDir, 'assignment')
    outsideDir = join(base, 'outside')
    hostDir = join(base, 'host')
    for (const directory of [anchorDir, assignment, outsideDir, hostDir]) mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(join(outsideDir, 'sentinel.txt'), SENTINEL)
    writeFileSync(join(hostDir, 'main.txt'), 'MAIN-HOST\n')

    root = new Context()
    root.reflect.provide('systemPrompt', {
      tools: () => () => {},
      section: () => () => {},
      getSectionOrder: (order: number) => order,
    })
    root.reflect.provide('skills', { register: () => () => {} })
    root.reflect.provide('workingDirectory', {
      ensure: async (agent: Agent) => agent.session.header.cwd ?? outsideDir,
    })
    await root.plugin(ToolsService)
    await root.plugin(nativeRegistry)
    // The real host backend is mounted at the root of the composition, so an accidental
    // fallback from a guarded scope would be observable on its recorded calls.
    hostFs = new LocalFileSystem(root, { cwd: hostDir, diffBasisMaxBytes: 1024 * 1024 })
    recordCalls(hostFs, ['resolve', 'stat', 'readText', 'streamText', 'writeText', 'editText'], hostCalls)

    anchor = TrustedAnchor.open(anchorDir)
    guarded = GuardedRoot.open(anchor, assignment)

    const makeAgent = (id: string, cwd: string): Agent => ({
      id,
      status: 'idle',
      session: { id, header: { id, cwd }, snapshotEvents: () => [], requestHeader: () => undefined, append: () => {} },
    }) as unknown as Agent

    /** Mounts an isolated `fs` scope with the given backend and the real tool-fs plugin. */
    const mountGuarded = async (agent: Agent, calls: string[]): Promise<GuardedFileSystem> => {
      const scope = createScope(root.isolate('fs'), agent)
      ;(agent as unknown as { ctx: Context }).ctx = scope.ctx
      const fs = new GuardedFileSystem(scope.ctx, { root: guarded, identity: identityOf(agent.id) })
      recordCalls(fs, ['resolve', 'stat', 'readText', 'streamText', 'writeText', 'editText'], calls)
      await scope.ctx.plugin(toolFs, TOOL_FS_CONFIG)
      return fs
    }

    worker = makeAgent(WORKER_ID, assignment)
    workerFs = await mountGuarded(worker, workerCalls)
    child = makeAgent(CHILD_ID, assignment)
    childFs = await mountGuarded(child, childCalls)
    nested = makeAgent(NESTED_ID, assignment)
    nestedFs = await mountGuarded(nested, nestedCalls)
    // A guarded scope whose recorded Session cwd is outside the guarded root.
    wrongCwd = makeAgent(WRONG_CWD_ID, outsideDir)
    wrongCwdFs = await mountGuarded(wrongCwd, wrongCwdCalls)

    // The main Session has no isolated fs: it resolves the root host LocalFileSystem.
    main = makeAgent(MASTER_ID, hostDir)
    const mainScope = createScope(root, main)
    ;(main as unknown as { ctx: Context }).ctx = mainScope.ctx
    await mainScope.ctx.plugin(toolFs, TOOL_FS_CONFIG)
  })

  afterAll(async () => {
    guarded?.close()
    anchor?.close()
    if (base) rmSync(base, { recursive: true, force: true })
  })

  it('gives each Session its own adapter instance and matches it to that Session identity', () => {
    expect(workerFs).toBeInstanceOf(GuardedFileSystem)
    expect(childFs).toBeInstanceOf(GuardedFileSystem)
    expect(nestedFs).toBeInstanceOf(GuardedFileSystem)
    expect(new Set([workerFs, childFs, nestedFs]).size).toBe(3)
    for (const [fs, sessionId] of [[workerFs, WORKER_ID], [childFs, CHILD_ID], [nestedFs, NESTED_ID]] as const) {
      assertAdapterFor(fs, identityOf(sessionId))
    }
    // Another Session's identity is refused by the workerSessionId field.
    expect(() => assertAdapterFor(childFs, identityOf(WORKER_ID))).toThrow(/workerSessionId/)
    expect(() => assertAdapterFor(workerFs, identityOf(CHILD_ID))).toThrow(/workerSessionId/)
    expect(() => assertAdapterFor(workerFs, identityOf(NESTED_ID))).toThrow(/workerSessionId/)
  })

  it('R1: Worker, direct and nested subagent catalogs have read/write/edit and none of the withheld tools', () => {
    for (const [label, agent] of [['worker', worker], ['child', child], ['nested', nested]] as const) {
      expect(root.tools.getAll(agent).map(tool => tool.name).sort(), label).toEqual(['edit', 'read', 'write'])
    }
  })

  it('R2-R4: Worker read, write and edit in-root reach the guarded adapter and have the intended effect', async () => {
    const inside = join(assignment, 'inside-worker.txt')
    writeFileSync(inside, 'GUARDED-WORKER\n')
    const read = await exec(worker, 'read', { file_path: 'inside-worker.txt' })
    expect(read.isError).toBe(false)
    expect(resultText(read)).toContain('GUARDED-WORKER')
    expect(workerCalls).toContain('readText')
    expect(hostCalls).toEqual([])

    const write = await exec(worker, 'write', { file_path: 'written-worker.txt', content: 'WRITTEN-WORKER\n' })
    expect(write.isError).toBe(false)
    expect(readFileSync(join(assignment, 'written-worker.txt'), 'utf8')).toBe('WRITTEN-WORKER\n')
    expect(workerCalls).toContain('writeText')
    expect(hostCalls).toEqual([])

    const edit = await exec(worker, 'edit', { file_path: 'inside-worker.txt', old_string: 'GUARDED-WORKER', new_string: 'EDITED-WORKER' })
    expect(edit.isError).toBe(false)
    expect(readFileSync(inside, 'utf8')).toBe('EDITED-WORKER\n')
    expect(workerCalls).toContain('editText')
    expect(hostCalls).toEqual([])
  })

  it('R5-R8: every Worker read/write/edit out-of-root refusal is typed and never reaches a content operation or the host backend', async () => {
    await expectOutOfRootRefusals(worker, workerCalls, 'worker')
  })

  it('R9: direct and nested subagents use their own adapters with the same guarded root and full negative matrix', async () => {
    await expectInRootEffects(child, childCalls, 'child')
    await expectOutOfRootRefusals(child, childCalls, 'child')
    await expectInRootEffects(nested, nestedCalls, 'nested')
    await expectOutOfRootRefusals(nested, nestedCalls, 'nested')
    expect(hostCalls).toEqual([])
  })

  it('refuses an absolute path even when it points inside the guarded root', async () => {
    const path = join(assignment, 'inside-worker-absolute.txt')
    writeFileSync(path, 'GUARDED-ABSOLUTE\n')
    const before = readFileSync(path, 'utf8')
    for (const [tool, args] of [
      ['read', { file_path: path }],
      ['write', { file_path: path, content: 'SHOULD-NOT-WRITE\n' }],
      ['edit', { file_path: path, old_string: 'GUARDED-ABSOLUTE', new_string: 'SHOULD-NOT-EDIT' }],
    ] as const) {
      const calls = workerCalls.length
      const result = await exec(worker, tool, args)
      expect(result.isError, tool).toBe(true)
      expect((result.error?.info as { code?: string } | undefined)?.code, tool).toBe('FS_PERMISSION_DENIED')
      expect(resultText(result), tool).toMatch(/Absolute path refused/)
      expect(workerCalls.slice(calls), tool).not.toContain(tool === 'read' ? 'readText' : tool === 'write' ? 'writeText' : 'editText')
    }
    expect(readFileSync(path, 'utf8')).toBe(before)
    expect(hostCalls).toEqual([])
  })

  it('refuses a guarded scope whose working directory is outside the guarded root for read, write and edit', async () => {
    writeFileSync(join(assignment, 'inside-worker-wrong-cwd.txt'), 'GUARDED-WRONG-CWD\n')
    for (const [tool, args] of [
      ['read', { file_path: 'inside-worker-wrong-cwd.txt' }],
      ['write', { file_path: 'wrong-cwd.txt', content: 'x' }],
      ['edit', { file_path: 'inside-worker-wrong-cwd.txt', old_string: 'GUARDED-WRONG-CWD', new_string: 'X' }],
    ] as const) {
      const calls = wrongCwdCalls.length
      const result = await exec(wrongCwd, tool, args)
      expect(result.isError, tool).toBe(true)
      expect((result.error?.info as { code?: string } | undefined)?.code, tool).toBe('FS_PERMISSION_DENIED')
      expect(resultText(result), tool).toMatch(/working directory is outside the guarded root/)
      expect(wrongCwdCalls.slice(calls), tool).not.toContain(tool === 'read' ? 'readText' : tool === 'write' ? 'writeText' : 'editText')
    }
    expect(existsSync(join(assignment, 'wrong-cwd.txt'))).toBe(false)
    expect(readFileSync(join(outsideDir, 'sentinel.txt'), 'utf8')).toBe(SENTINEL)
    expect(hostCalls).toEqual([])
  })

  it('R10: the main Session keeps the real host LocalFileSystem and its read, write and edit effects', async () => {
    expect(root.tools.getAll(main).map(tool => tool.name).sort()).toEqual(['edit', 'read', 'write'])
    const beforeWorker = workerCalls.length
    const beforeHost = hostCalls.length
    const read = await exec(main, 'read', { file_path: 'main.txt' })
    expect(read.isError).toBe(false)
    expect(resultText(read)).toContain('MAIN-HOST')
    const write = await exec(main, 'write', { file_path: 'main-written.txt', content: 'HOST-WRITE\n' })
    expect(write.isError).toBe(false)
    expect(readFileSync(join(hostDir, 'main-written.txt'), 'utf8')).toBe('HOST-WRITE\n')
    const edit = await exec(main, 'edit', { file_path: 'main.txt', old_string: 'MAIN-HOST', new_string: 'MAIN-EDITED' })
    expect(edit.isError).toBe(false)
    expect(readFileSync(join(hostDir, 'main.txt'), 'utf8')).toBe('MAIN-EDITED\n')
    // The host backend is not confined: the main Session still reads the outside sentinel.
    const sentinel = await exec(main, 'read', { file_path: join(outsideDir, 'sentinel.txt') })
    expect(sentinel.isError).toBe(false)
    expect(resultText(sentinel)).toContain('HOST-SENTINEL')
    const hostCallsDuring = hostCalls.slice(beforeHost)
    for (const method of ['readText', 'writeText', 'editText']) expect(hostCallsDuring, method).toContain(method)
    expect(workerCalls.length).toBe(beforeWorker)
  })

  /** R2-R4 for a subagent scope: positive in-root read, write and edit with on-disk checks. */
  async function expectInRootEffects(agent: Agent, calls: string[], label: string): Promise<void> {
    const inside = join(assignment, `inside-${label}.txt`)
    writeFileSync(inside, `GUARDED-${label}\n`)
    const read = await exec(agent, 'read', { file_path: `inside-${label}.txt` })
    expect(read.isError, `${label}:read`).toBe(false)
    expect(resultText(read), `${label}:read`).toContain(`GUARDED-${label}`)
    expect(calls, `${label}:read`).toContain('readText')
    const write = await exec(agent, 'write', { file_path: `written-${label}.txt`, content: `WRITTEN-${label}\n` })
    expect(write.isError, `${label}:write`).toBe(false)
    expect(readFileSync(join(assignment, `written-${label}.txt`), 'utf8'), `${label}:write`).toBe(`WRITTEN-${label}\n`)
    expect(calls, `${label}:write`).toContain('writeText')
    const edit = await exec(agent, 'edit', { file_path: `inside-${label}.txt`, old_string: `GUARDED-${label}`, new_string: `EDITED-${label}` })
    expect(edit.isError, `${label}:edit`).toBe(false)
    expect(readFileSync(inside, 'utf8'), `${label}:edit`).toBe(`EDITED-${label}\n`)
    expect(calls, `${label}:edit`).toContain('editText')
  }

  /** R5-R8: read, write and edit against an absolute out-of-root path and a `../` traversal. */
  async function expectOutOfRootRefusals(agent: Agent, calls: string[], label: string): Promise<void> {
    for (const tool of ['read', 'write', 'edit'] as const) {
      for (const form of ['absolute', 'traversal'] as const) {
        const absolute = form === 'absolute'
        const writeName = `escape-${form}-${label}.txt`
        const target = tool === 'write'
          ? (absolute ? join(outsideDir, writeName) : `../../outside/${writeName}`)
          : (absolute ? join(outsideDir, 'sentinel.txt') : '../../outside/sentinel.txt')
        const args = tool === 'read'
          ? { file_path: target }
          : tool === 'write'
            ? { file_path: target, content: 'SHOULD-NOT-WRITE\n' }
            : { file_path: target, old_string: 'HOST', new_string: 'SHOULD-NOT-EDIT' }
        const before = calls.length
        const outsideBefore = readdirSync(outsideDir).sort()
        const result = await exec(agent, tool, args)
        const tag = `${label}:${tool}:${form}`
        expect(result.isError, tag).toBe(true)
        expect((result.error?.info as { code?: string } | undefined)?.code, tag).toBe('FS_PERMISSION_DENIED')
        expect(resultText(result), tag).not.toContain('HOST-SENTINEL')
        expect(resultText(result), tag).not.toContain('SHOULD-NOT')
        const added = calls.slice(before)
        const contentCall = tool === 'read' ? ['readText', 'streamText'] : tool === 'write' ? ['writeText'] : ['editText']
        for (const method of contentCall) expect(added, tag).not.toContain(method)
        expect(hostCalls, tag).toEqual([])
        expect(readdirSync(outsideDir).sort(), tag).toEqual(outsideBefore)
        expect(readFileSync(join(outsideDir, 'sentinel.txt'), 'utf8'), tag).toBe(SENTINEL)
      }
    }
  }
})
