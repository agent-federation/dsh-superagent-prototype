/**
 * #332 on the path the host used: the real plugin entry, DSH's own plugin activation, and a state directory whose lock a
 * live holder has. Nothing here stubs the Runtime, so the failure the host saw — a start that returned while its lock was
 * refused, leaving a web server answering with no orchestrator behind it — is the failure this file reproduces.
 */
import { Context } from '@deepseek-ai/cordis'
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import { describe, expect, it, vi } from 'vitest'
import { Config } from '../src/deployment.ts'
import { apply } from '../src/index.ts'

/** The process ended, and a test answers that call instead of leaving the runner. */
class Exit extends Error {}

/** What one start of the plugin entry did: whether it returned to the loader, why it ended the process, and its log. */
interface Start { ended: boolean; reason?: string; written: string }

describe('a real start against a state directory another process holds (#332)', () => {
  /**
   * One start of the real plugin entry on DSH's own context. The services the plugin injects are empty stand-ins: a start
   * that cannot take the state lock gives up before it asks any of them, which is the whole point here.
   */
  async function startPlugin(stateDir: string): Promise<Start> {
    const ctx = new Context()
    for (const name of ['agents', 'sessionController', 'modelController', 'sessionPersistence', 'workspaceRegistry', 'permissionPresets',
      'tools', 'systemPrompt', 'skills', 'webServer', 'llm', 'subprocess']) ctx.reflect.provide(name, {})
    const written: string[] = []
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => { written.push(String(chunk)); return true }) as never)
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Exit(String(code)) }) as never)
    const plugin = { name: 'dsh-superagent', inject: [] as string[], apply: (pluginCtx: Context) => apply(pluginCtx, Config({ stateDir })) }
    try {
      // The loader's own call: what `apply` returns is all a loader waits for before the process goes on serving.
      await (ctx.plugin as unknown as (plugin: object, config: object) => Promise<unknown>)(plugin, {})
      return { ended: false, written: written.join('') }
    } catch (error) {
      // The start ended the process instead of returning; the reason it did so is in what the process log received.
      if (!(error instanceof Exit)) throw error
      return { ended: true, reason: error.message, written: written.join('') }
    } finally { write.mockRestore(); exit.mockRestore() }
  }

  it('ends the process, serving nothing, while the state lock is younger than the stale window', async () => {
    const outer = mkdtempSync(join(tmpdir(), 'orchestrator-start-'))
    const stateDir = join(outer, 'state')
    try {
      // The state directory, private as the management token's checks require; the lock file is created inside it.
      mkdirSync(stateDir, { mode: 0o700 }); chmodSync(stateDir, 0o700)
      // The same start with the lock free: on these empty services it goes past the lock and fails on the first thing it
      // asks them, which is the baseline the held start has to be told apart from — the lock is not what let it that far.
      const baseline = await startPlugin(stateDir)
      // The holder is this process: a live lock younger than `stale`, as a SIGKILLed runtime's leaves one for 30 s.
      const held = lockSync(stateDir, { stale: 30_000 })
      try {
        // This is the shape the host showed: the plugin used to return as loaded while the lock refused it, so the web
        // server went on answering with no orchestrator behind it. A start must not return at all.
        const { ended, reason, written } = await startPlugin(stateDir)
        expect(ended).toBe(true)
        expect(reason).toBe('1')
        expect(written).toContain('error dsh-superagent could not start')
        expect(written).toContain('Lock file is already being held')
        // The forced end is the held lock's, not the empty services': the baseline never reported the lock at all.
        const failed = /error dsh-superagent could not start[^\n]*/
        expect(written.match(failed)![0]).toContain('Lock file is already being held')
        expect(baseline.written).not.toContain('Lock file is already being held')
        expect(baseline.written.match(failed)![0]).not.toContain('Lock file is already being held')
      } finally { await held() }
    } finally { rmSync(outer, { recursive: true, force: true }) }
  })
})
