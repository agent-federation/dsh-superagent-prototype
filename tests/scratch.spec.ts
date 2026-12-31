/**
 * Scratch has a root the deployment names (#371): a Worker run's directory lands under it, is removed when the run ends,
 * fails or throws, what a crash left is swept at the next startup once it is older than the bound, and a scratch root that
 * cannot take a directory is the `scratch` health entry `/status` shows.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Config, machineOf, type Machine } from '../src/deployment.ts'
import type { Assignment, Ticket } from '../src/core/index.ts'
import { createScratchRun, isNoSpace, SCRATCH_STALE_MS, scratchOf, sweepScratch, ScratchFullError } from '../src/infra/scratch.ts'
import { statusCard } from '../src/app/answer.ts'
import { SettingsSchema } from '../src/policy.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let directory: string, root: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'scratch-'))
  root = join(directory, 'scratch')
})
afterEach(() => { rmSync(directory, { recursive: true, force: true }); vi.restoreAllMocks() })

const entries = (path: string): string[] => existsSync(path) ? readdirSync(path) : []

it('places the default scratch root under the state directory, and reads one the deployment names', () => {
  expect(scratchOf('', '/srv/state')).toMatchObject({ root: '/srv/state/scratch', runs: '/srv/state/scratch/runs', command: '/srv/state/scratch/command' })
  expect(scratchOf('/var/lib/workers/scratch', '/srv/state').root).toBe('/var/lib/workers/scratch')
  expect(scratchOf('/var/lib/workers/scratch').within('/var/lib/workers/scratch/runs/x')).toBe(true)
  expect(scratchOf('/var/lib/workers/scratch').within('/var/lib/workers/scratch-other')).toBe(false)
  expect(machineOf(Config({ stateDir: '/srv/state', scratchRoot: '/var/lib/workers/scratch' })).scratchRoot).toBe('/var/lib/workers/scratch')
  expect(machineOf(Config({ stateDir: '/srv/state', scratchRoot: '' })).scratchRoot).toBe('')
  expect(() => machineOf(Config({ stateDir: '/srv/state', scratchRoot: 'relative/scratch' }))).toThrow('scratchRoot must be an absolute path')
  expect(() => scratchOf('', undefined)).toThrow()
})

it('names a run directory after its owner, with no readable host fact in it', () => {
  const run = createScratchRun(scratchOf(root, directory), 'launch')
  expect(run).toMatch(/\/scratch\/runs\/launch-[0-9a-f]{12}$/)
  expect(existsSync(run)).toBe(true)
  expect(() => createScratchRun(scratchOf(root, directory), 'Launch!')).toThrow('Invalid scratch owner')
})

it('reads only the coded ENOSPC as a full filesystem, and names it in the error the launch raises', () => {
  expect(isNoSpace(Object.assign(new Error('ENOSPC: no space left on device, mkdir'), { code: 'ENOSPC' }))).toBe(true)
  expect(isNoSpace(new Error('ENOSPC: no space left on device'))).toBe(false)
  expect(new ScratchFullError('/scratch', undefined).message).toContain('is full (ENOSPC)')
})

it('sweeps what a crash left under the root once it is older than the bound, and leaves what runs now alone', () => {
  const stale = join(root, 'runs', 'launch-000000000001'), fresh = join(root, 'runs', 'launch-000000000002')
  const staleCommand = join(root, 'command', 'prepare-000000000003'), freshCommand = join(root, 'command', 'prepare-000000000004')
  for (const path of [stale, fresh, staleCommand, freshCommand]) mkdirSync(join(path, 'tmp'), { recursive: true })
  // A link a crash left pointing nowhere is swept as the entry it is, never followed to whatever it names.
  symlinkSync(join(directory, 'gone'), join(root, 'runs', 'launch-000000000005'))
  const now = Date.now()
  const old = new Date(now - SCRATCH_STALE_MS - 60_000)
  for (const path of [stale, staleCommand]) utimesSync(path, old, old)
  expect(sweepScratch(root, SCRATCH_STALE_MS, now).sort()).toEqual(['launch-000000000001', 'launch-000000000005', 'prepare-000000000003'])
  expect(existsSync(join(directory, 'gone'))).toBe(false)
  expect(existsSync(stale) || existsSync(staleCommand)).toBe(false)
  expect(existsSync(fresh) && existsSync(freshCommand)).toBe(true)
  // Nothing left in an area removes the area itself; the other area is untouched.
  rmSync(fresh, { recursive: true, force: true })
  sweepScratch(root, SCRATCH_STALE_MS, now)
  expect(existsSync(join(root, 'runs'))).toBe(false)
  expect(existsSync(join(root, 'command'))).toBe(true)
})

describe('a Worker run', () => {
  let h: Host
  const runs = () => entries(join(root, 'runs'))
  const start = async (prepare = '', overrides: Partial<Machine> = {}) => {
    const host = await startRuntime(seed => {
      const settings = seed.settings()
      seed.saveSettings(SettingsSchema.parse({ ...settings, executor: { ...settings.executor, prepare } }))
    }, undefined, { scratchRoot: root, ...overrides })
    return host
  }
  /** The TMPDIR and argv a prepare command was given, as the launch handed them to the subprocess. */
  const prepares = (host: Host): { tmpdir?: string; argv: readonly string[] }[] => (host.subprocess.spawn as unknown as ReturnType<typeof vi.fn>).mock.calls
    .map((call: unknown[]) => ({ tmpdir: (call[0] as { env?: Record<string, string> }).env?.TMPDIR, argv: (call[0] as { argv: readonly string[] }).argv }))
    .filter(spawned => spawned.argv[0] === 'sh')
  /** The turn of a Session's agent ends, and DSH says so: the fixture's model answers nothing by itself. */
  const idle = (sessionId: string) => {
    const agent = h.agents.get(sessionId)!
    agent.status = 'idle'
    h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  }
  /** Accepts a Ticket and runs its launch now rather than at the effect queue's timer. */
  const launched = async (host: Host, id: string) => {
    const accepted = await host.acceptedTicket(feishu(id, '@bot 修一下回归'))
    await host.runtime.executor.resume()
    return accepted
  }

  it('gives the prepare command a scratch directory under the configured root, not /tmp, and removes it when the launch ends', async () => {
    h = await start('true')
    await launched(h, '1')
    await vi.waitFor(() => { expect(prepares(h)).toHaveLength(1) })
    await h.runtime.idle()
    const prefix = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    expect(prepares(h)[0]!.tmpdir).toMatch(new RegExp(`^${prefix}/runs/prepare-[0-9a-f]{12}/tmp$`))
    // The launch ended, so every directory it made — the prepare command's and its own — is gone.
    expect(runs()).toEqual([])
    expect(existsSync(root)).toBe(true)
    expect(h.runtime.health.scratch).toMatchObject({ state: 'ready' })
  })

  it('removes the run directory of a session that ends, and of one whose start throws', async () => {
    h = await start('true')
    const first = await launched(h, '2')
    await vi.waitFor(() => { expect(h.agents.has(first.sessionId)).toBe(true) })
    await h.runtime.idle()
    // The session's turn ends: no directory outlives it, and its worker slot is free again.
    idle(first.sessionId)
    await h.runtime.idle()
    expect(runs()).toEqual([])
    // The next launch's start of its Session throws once. The Ticket is marked failed and the launch leaves no directory.
    const executor = h.runtime.executor as unknown as { launchRun: (ticket: Ticket, assignment: Assignment) => Promise<void> }
    const run = executor.launchRun.bind(executor)
    executor.launchRun = async () => { throw new Error('the Session could not start') }
    const second = await launched(h, '3')
    // A failed launch waits on the queue rather than retrying at once, so the Ticket is driven by the queue's own dispatch.
    await h.runtime.pump()
    await vi.waitFor(() => { expect(h.runtime.store.tickets.get(second.ticket.id)!.assignments.at(-1)?.report).toMatchObject({ state: 'failed', summary: expect.stringContaining('the Session could not start') }) }, { timeout: 10_000 })
    expect(runs()).toEqual([])
    executor.launchRun = run
  })

  it('proves the scratch root at startup, so the entry does not wait for a launch a deployment may never make', async () => {
    // No prepare command and no Worker: the start itself answers whether the root takes a run directory, which is what the
    // `scratch` entry said it was waiting for (#371, and the panel showed `scratch:starting` forever).
    h = await start()
    expect(h.runtime.health.scratch).toMatchObject({ state: 'ready' })
    expect(h.runtime.health.scratch?.detail).toContain(root)
    // The proof is one run directory, made and removed: it leaves the root it proved and nothing else.
    expect(existsSync(root)).toBe(true)
    expect(readdirSync(join(root, 'runs')), 'the startup run is removed').toEqual([])
  })
  it('reports a root that cannot take a run before any Worker is launched', async () => {
    writeFileSync(root, '')
    h = await start()
    expect(h.runtime.health.scratch).toMatchObject({ state: 'error', code: 'scratchUnwritable', values: { path: root } })
  })
  it('reports a scratch root it cannot write as the scratch health entry, and /status shows it', async () => {
    // A root below a regular file: no run directory can be made under it, so the launch fails and says why.
    writeFileSync(root, '')
    h = await start('true')
    const accepted = await launched(h, '4')
    // The launch fails the Ticket with the reason instead of dying on a bare error, and says so through the queue.
    await h.runtime.pump()
    await vi.waitFor(() => { expect(h.runtime.store.tickets.get(accepted.ticket.id)!.assignments.at(-1)?.report).toMatchObject({ state: 'failed',
      summary: expect.stringContaining(`The scratch root ${root} cannot take a run directory`) }) })
    expect(h.runtime.health.scratch).toMatchObject({ state: 'error', code: 'scratchUnwritable', values: { path: root } })
    const settings = h.runtime.store.settings()
    const card = statusCard({ open: () => [], settings: () => settings, health: () => h.runtime.health, now: () => new Date().toISOString() })
    expect(card.text).toContain(`failing: scratch: The scratch root ${root} cannot be written`)
    expect(card.report.failing).toContain('scratch')
  })
})
