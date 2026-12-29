import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Config, type Machine } from '../src/deployment.ts'
import { apply } from '../src/index.ts'

// Stub Runtime to capture the resolved Machine settings, restart callback and the release of a start.
const runtimes = vi.hoisted(() => [] as { machine: Machine; restart: () => void; ready: Promise<void>; stop: ReturnType<typeof vi.fn> }[])
// What the next start's `ready` is: a mounted orchestrator, or a start whose orchestrator does not mount.
const readyAtStart = vi.hoisted(() => ({ value: Promise.resolve() as Promise<void> }))
vi.mock('../src/app/runtime.ts', () => ({ Runtime: class {
  ready = readyAtStart.value
  stop = vi.fn(async () => {})
  constructor(_ctx: unknown, readonly machine: Machine, readonly restart: () => void) { runtimes.push(this) }
  configured() { return true }
} }))
/** Simulate the Cordis loader updating a volatile configuration reference in place. */
const commit = (reference: unknown, value: unknown) => { (reference as Record<symbol, (value: unknown) => void>)[Symbol.for('cosmokit.volatile.write')]!(value) }

function context() {
  const handlers = new Map<string, () => void>()
  // Every named logger the plugin asks for reports into these, so a test reads the self-check it recorded.
  const named = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const configure = vi.fn(() => () => {})
  const describe = vi.fn(() => [])
  const ctx = {
    on: vi.fn((name: string, handler: () => void) => { handlers.set(name, handler) }),
    inject: vi.fn((_services: string[], callback: (child: unknown) => void) => { callback({ effect: (effect: () => unknown) => effect(), settings: { configure } }) }),
    effect: vi.fn(),
    fiber: { restart: vi.fn(async () => {}) },
    get: vi.fn((name: string): unknown => name === 'settings' ? { describe } : undefined),
    // DSH's logger service: callable for a named logger, with the exporter registration the log sink makes.
    logger: Object.assign(vi.fn((_name?: string) => named),
      { info: vi.fn(), warn: vi.fn(), error: vi.fn(), exporter: vi.fn(() => vi.fn()), buffer: [] as unknown[] }),
  }
  return { ctx, handlers, configure, describe }
}

it('reads a limit DSH commits a new value of without a restart, and asks DSH to generate no settings page', async () => {
  const { ctx, handlers, configure } = context()
  const config = Config({ stateDir: '/srv/state', promptMaxChars: 5000 })
  await apply(ctx as never, config)
  expect(configure).toHaveBeenCalledExactlyOnceWith({ auto: false }, ctx.fiber)
  const { machine } = runtimes.at(-1)!
  expect(machine.promptMaxChars.get()).toBe(5000)
  commit(config.promptMaxChars, 8000)
  expect(machine.promptMaxChars.get()).toBe(8000)
  expect(handlers.has('loader/volatile-update')).toBe(false)
  expect(ctx.fiber.restart).not.toHaveBeenCalled()
})

it('asks DSH to read its settings entry again once a restart it started finished', async () => {
  const { ctx, describe } = context()
  let finish = () => {}
  ctx.fiber.restart.mockImplementation(() => new Promise<void>(resolve => { finish = resolve }))
  await apply(ctx as never, Config({ stateDir: '/srv/state' }))
  // Saving a Source account change restarts dsh-superagent, which re-runs setup and refreshes the settings descriptor.
  runtimes.at(-1)!.restart()
  await Promise.resolve()
  expect(describe).not.toHaveBeenCalled()
  finish()
  await vi.waitFor(() => { expect(describe).toHaveBeenCalledTimes(1) })
})

it('registers the process-log sink before anything else, so every notice of this start is written', async () => {
  const { ctx } = context()
  await apply(ctx as never, Config({ stateDir: '/srv/state' }))
  // One exporter, on the plugin's logger: the only second sink dsh-superagent adds to DSH's logger (#319).
  const service = ctx.logger as unknown as { exporter: ReturnType<typeof vi.fn> }
  expect(service.exporter).toHaveBeenCalledTimes(1)
  // Every severity, on the plugin's own records, measured per export for the production loader path.
  expect(service.exporter.mock.calls[0]![0]).toMatchObject({ levels: { default: 3 } })
  // The startup self-check goes through the same logger, so the line and the notices share one destination.
  const plugin = (ctx.logger as unknown as (name: string) => { info: ReturnType<typeof vi.fn> })('dsh-superagent')
  expect(plugin.info.mock.calls[0]![0]).toBe('%s')
  expect(String(plugin.info.mock.calls[0]![1])).toContain('log sink active')
})

it('refuses keys of the previous configuration before registering anything', async () => {
  const { ctx } = context()
  await expect(apply(ctx as never, Config({ stateDir: '/srv/state', github: { cli: 'gh' } } as never))).rejects.toThrow('github (now on the GitHub Source)')
  expect(ctx.on).not.toHaveBeenCalled()
  expect(ctx.inject).not.toHaveBeenCalled()
})

it('refuses to start when the running DSH is outside engines.dsh, naming the range and version before constructing a Runtime', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-index-'))
  try {
    const manifest = join(dir, 'package.json')
    writeFileSync(manifest, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.0' }))
    const { ctx } = context()
    ctx.get.mockImplementation((name: string) => name === 'profileContext' ? { installAnchor: manifest } : name === 'settings' ? { describe: vi.fn() } : undefined)
    const before = runtimes.length
    await expect(apply(ctx as never, Config({ stateDir: '/srv/state' })))
      .rejects.toThrow('dsh-superagent requires DSH ^0.3.0-rc.4; this process runs DSH 0.2.0')
    expect(runtimes).toHaveLength(before)
    expect(ctx.inject).not.toHaveBeenCalled()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** The process ended where an operator could no longer have read why: a start that fails ends the process itself. */
class Exit extends Error {}

it('ends the process when a start cannot mount the orchestrator, after the log says why (#332)', async () => {
  // A start whose orchestrator never mounts, as when a state lock another process holds is refused.
  const failure = new Error('Lock file is already being held')
  const unmounted = Promise.reject(failure)
  unmounted.catch(() => {})
  readyAtStart.value = unmounted
  const { ctx } = context()
  const plugin = (ctx.logger as unknown as (name: string) => { info: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> })('dsh-superagent')
  // The test's logger holds no records, so the sink's self-check writes `LOG_SINK_UNPROVEN` and not the plugin's notices:
  // this keeps that one line, and with it the fact that the notice went nowhere, out of the way of reading what follows.
  const silence = vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never)
  // The start ends the process, and a test does not: the spy answers the call instead of leaving the runner.
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Exit(String(code)) }) as never)
  try {
    // DSH's plugin loader logs a rejected `apply` and keeps the process serving (`@deepseek-ai/cordis-plugin-loader`,
    // `loader.update`'s `.catch` on the startup path: `this.ctx.logger.error(error)`), so a start that only threw would
    // still answer the web UI with no orchestrator and `systemctl is-active` would still say active. It must end the
    // process, non-zero, which is what this test fails on when the exit is missing (#332).
    await expect(apply(ctx as never, Config({ stateDir: '/srv/state' }))).rejects.toBeInstanceOf(Exit)
    expect(exit.mock.calls).toEqual([[1]])
    // The sentence that says why was recorded for the process log before the process ended; `tests/log-sink.spec.ts`
    // proves the sink writes a record like it, through DSH's own logger.
    expect(plugin.error.mock.calls[0]![0]).toContain('could not start')
    expect(String(plugin.error.mock.calls[0]![1])).toContain('Lock file is already being held')
    // It released what it took first, so the lock it could not mount behind is free for the retry a supervisor makes next.
    expect(runtimes.at(-1)!.stop).toHaveBeenCalledExactlyOnceWith()
    expect(runtimes.at(-1)!.stop.mock.invocationCallOrder[0]).toBeLessThan(exit.mock.invocationCallOrder[0]!)
    // The ready line of a start that mounted is not written.
    expect(plugin.info.mock.calls.map(([format]) => format)).not.toContain('dsh-superagent ready; the Superagent sidebar entry opens the management panel')
    // A start that mounts ends nothing and keeps serving until the plugin's disposal.
    readyAtStart.value = Promise.resolve()
    await apply(ctx as never, Config({ stateDir: '/srv/state' }))
    expect(exit).toHaveBeenCalledTimes(1)
    expect(runtimes.at(-1)!.stop).not.toHaveBeenCalled()
  } finally { silence.mockRestore(); exit.mockRestore() }
})
