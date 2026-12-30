/**
 * #332 on the path the host used: the real plugin entry, DSH's own plugin activation, and a state directory whose lock a
 * live holder has. Nothing here stubs the Runtime, so the failure the host saw — a start that returned while its lock was
 * refused, leaving a web server answering with no orchestrator behind it — is the failure this file reproduces.
 */
import { Context } from '@deepseek-ai/cordis'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { lockSync } from 'proper-lockfile'
import { describe, expect, it, vi } from 'vitest'
import { Config } from '../src/deployment.ts'
import { apply } from '../src/index.ts'
import { tempRoot } from './fixtures/tmp.ts'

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
    const outer = tempRoot('orchestrator-start-')
    const stateDir = join(outer, 'state')
    try {
      // The state directory, private as the management token's checks require; the lock file is created inside it.
      mkdirSync(stateDir, { mode: 0o700 }); chmodSync(stateDir, 0o700)
      // A database the running build would read as schema 10: opening the store migrates it, which a start without the lock
      // must not do. The baseline start below is the one that does open it, so the comparison has both outcomes to tell apart.
      writeFileSync(join(stateDir, 'orchestrator.sqlite'), '')
      const initial = new DatabaseSync(join(stateDir, 'orchestrator.sqlite'))
      initial.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO kv VALUES ('schema', '10')")
      initial.close()
      // What the database is before any start of this test: the refused start must leave it exactly so.
      const database = join(stateDir, 'orchestrator.sqlite')
      const before = readFileSync(database)
      // A live lock younger than `stale`, as a SIGKILLed runtime's leaves one for 30 s. This process holds it, which is the
      // same refusal any other process's lock gives the start.
      const hold = lockSync(stateDir, { stale: 30_000 })
      try {
        // This is the shape the host showed: the plugin used to return as loaded while the lock refused it, so the web
        // server went on answering with no orchestrator behind it. A start must not return at all.
        const refused = await startPlugin(stateDir)
        expect(refused.ended).toBe(true)
        expect(refused.reason).toBe('1')
        expect(refused.written).toContain('Lock file is already being held')
        // The forced end is the lock's own line, not another failure of the empty test services.
        const failed = /error dsh-superagent could not start[^\n]*/
        expect(refused.written.match(failed)![0]).toContain('Lock file is already being held')
        // The lock guards the database, so a start the lock refused never opened it: the schema-10 database it found is byte
        // for byte as it was, though opening the store migrates it. A store opened before the lock would migrate it here —
        // the defect the 340 review found, and the mutation this assertion exists for (#340's review).
        expect(readFileSync(database)).toEqual(before)
      } finally { await hold() }
      // With the lock free the same start goes past it and opens the store, which shows that comparison has both outcomes.
      await startPlugin(stateDir)
      expect(readFileSync(database)).not.toEqual(before)
    } finally { rmSync(outer, { recursive: true, force: true }) }
  })
})
