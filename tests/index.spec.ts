import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Config, type Machine } from '../src/deployment.ts'
import { apply, operatorLine } from '../src/index.ts'
import { testMachine } from './fixtures/deployment.ts'
import { tempRoot } from './fixtures/tmp.ts'

/**
 * The stub Runtime, as the whole import path of `apply` sees it: one class with a `stop`, a `ready` and a `configured`
 * per test, so a test that needs a start which does not mount builds one from nothing without touching a shared registry.
 */
const start = vi.hoisted(() => ({
  machines: [] as { machine: Machine; restart: () => void }[],
  stops: [] as ReturnType<typeof vi.fn>[],
  /** What the next start's `ready` is: a mounted orchestrator, or a start whose orchestrator does not mount. */
  ready: Promise.resolve() as Promise<void>,
  /** The release of the next start; a start that mounts releases nothing before the plugin's disposal. */
  release: undefined as (() => Promise<void>) | undefined,
  /** What the next construction throws, as a constructor that takes the state lock throws when another process holds it. */
  construct: undefined as Error | undefined,
}))
vi.mock('../src/app/runtime.ts', () => ({ Runtime: class {
  ready = start.ready
  readonly machine: Machine
  readonly restart: () => void
  readonly stop: ReturnType<typeof vi.fn>
  constructor(_ctx: unknown, machine: Machine, restart: () => void) {
    if (start.construct) throw start.construct
    this.machine = machine; this.restart = restart
    this.stop = vi.fn(() => start.release ? start.release() : Promise.resolve())
    start.machines.push(this); start.stops.push(this.stop)
  }
  configured() { return true }
} }))
afterEach(() => {
  // Every process spy and stub of a test goes with it, and the next start mounts a mounted orchestrator that releases nothing
  // on its own — also when an assertion failed before the test could put either back.
  vi.restoreAllMocks()
  start.ready = Promise.resolve(); start.release = undefined; start.construct = undefined
})
/** A start at the machine settings the plugin resolved, and the release it holds. */
interface Started { machine: Machine; restart: () => void; stop: ReturnType<typeof vi.fn> }
const started = (index = -1): Started => {
  const at = index < 0 ? start.machines.length + index : index
  return { ...start.machines[at]!, stop: start.stops[at]! }
}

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
  const { machine } = started()
  expect(machine.promptMaxChars.get()).toBe(5000)
  commit(config.promptMaxChars, 8000)
  expect(machine.promptMaxChars.get()).toBe(8000)
  expect(handlers.has('loader/volatile-update')).toBe(false)
  expect(ctx.fiber.restart).not.toHaveBeenCalled()
})

it('names the operator credential file and its presentation at startup, and never the secret', () => {
  const secret = 'C'.repeat(43)
  const line = operatorLine(testMachine({ bootstrap: { operator: 'zaebee', scopes: ['inspection:read', 'settings:write'],
    credential: `management-bootstrap-${secret}`, credentialFile: '/srv/state/bootstrap-credential' } }))
  // The file to open, the form the management API admits it in, and the header that makes it an operator (#344).
  expect(line).toContain('/srv/state/bootstrap-credential')
  expect(line).toContain('management-bootstrap-<secret>')
  expect(line).toContain('x-orchestrator-principal: operator')
  expect(line).toContain('zaebee')
  // The secret itself never reaches a log line.
  expect(line).not.toContain(secret)
  // A deployment with no bootstrap credential says that, so the panel's read-only state is explainable from the log.
  expect(operatorLine(testMachine())).toContain('no operator credential')
})

it('asks DSH to read its settings entry again once a restart it started finished', async () => {
  const { ctx, describe } = context()
  let finish = () => {}
  ctx.fiber.restart.mockImplementation(() => new Promise<void>(resolve => { finish = resolve }))
  await apply(ctx as never, Config({ stateDir: '/srv/state' }))
  // Saving a Source account change restarts dsh-superagent, which re-runs setup and refreshes the settings descriptor.
  started().restart()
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
  const dir = tempRoot('preflight-index-')
  try {
    const manifest = join(dir, 'package.json')
    writeFileSync(manifest, JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.0' }))
    const { ctx } = context()
    ctx.get.mockImplementation((name: string) => name === 'profileContext' ? { installAnchor: manifest } : name === 'settings' ? { describe: vi.fn() } : undefined)
    const before = start.machines.length
    await expect(apply(ctx as never, Config({ stateDir: '/srv/state' })))
      .rejects.toThrow('dsh-superagent requires DSH ^0.3.0-rc.4; this process runs DSH 0.2.0')
    expect(start.machines).toHaveLength(before)
    expect(ctx.inject).not.toHaveBeenCalled()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** The process ended: a start that fails ends the process itself, and a test answers that call instead of leaving the runner. */
class Exit extends Error {}
/** A start whose orchestrator does not mount, as when a state lock another process holds is refused. */
function unmounted(failure = new Error('Lock file is already being held')): Error {
  const rejected = Promise.reject(failure)
  rejected.catch(() => {})
  start.ready = rejected
  return failure
}
/** Answers `process.exit` with an `Exit`, so the test does not leave the runner, and keeps the sink's unproven self-check quiet. */
function endOfProcess(): { exit: ReturnType<typeof vi.spyOn>; written: string[] } {
  const written: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation(((line: unknown) => { written.push(String(line)); return true }) as never)
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Exit(String(code)) }) as never)
  return { exit: vi.mocked(process.exit), written }
}

it('ends the process when a start cannot mount the orchestrator, after the log says why (#332)', async () => {
  const failure = unmounted()
  const { ctx } = context()
  const plugin = (ctx.logger as unknown as (name: string) => { info: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> })('dsh-superagent')
  const { exit } = endOfProcess()
  // DSH's plugin loader logs a rejected `apply` and keeps the process serving (`@deepseek-ai/cordis-plugin-loader`,
  // `loader.update`'s `.catch` on the startup path: `this.ctx.logger.error(error)`), so a start that only threw would still
  // answer the web UI with no orchestrator and `systemctl is-active` would still say active. It must end the process,
  // non-zero, and only after the release and the log line.
  await expect(apply(ctx as never, Config({ stateDir: '/srv/state' }))).rejects.toBeInstanceOf(Exit)
  expect(exit.mock.calls).toEqual([[1]])
  expect(started().stop).toHaveBeenCalledOnce()
  expect(started().stop.mock.invocationCallOrder[0]).toBeLessThan(exit.mock.invocationCallOrder[0]!)
  // The sentence that says why was recorded for the process log before the process ended; `tests/log-sink.spec.ts` proves
  // the sink writes a record like it, through DSH's own logger.
  expect(plugin.error.mock.calls).toEqual([[expect.stringContaining('could not start'), String(failure)]])
  // The ready line of a start that mounted is not written.
  expect(plugin.info.mock.calls.map(([format]) => format)).not.toContain('dsh-superagent ready; the Superagent sidebar entry opens the management panel')
})

it('ends the failed start for its own failure, though releasing it fails too (#332)', async () => {
  const failure = unmounted()
  // The release throws — a database already closed, a lock already gone — and it must not become the reason this process
  // ends, nor stop the log line or the exit that follow it.
  const release = vi.fn(async () => { throw new Error('database is not open') })
  start.release = release
  const { ctx } = context()
  const plugin = (ctx.logger as unknown as (name: string) => { warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> })('dsh-superagent')
  const { exit } = endOfProcess()
  await expect(apply(ctx as never, Config({ stateDir: '/srv/state' }))).rejects.toBeInstanceOf(Exit)
  expect(release).toHaveBeenCalledOnce()
  expect(plugin.warn.mock.calls).toEqual([[expect.stringContaining('could not release a failed start cleanly'), 'Error: database is not open']])
  expect(plugin.error.mock.calls).toEqual([[expect.stringContaining('could not start'), String(failure)]])
  expect(exit.mock.calls).toEqual([[1]])
})

it('ends a failed start when the process log cannot prove itself, as the sink states on stdout (#332)', async () => {
  unmounted()
  const { ctx } = context()
  // A logger that holds no record of the self-check: the sink cannot prove its write, says so on stdout, and that silence
  // must not stop the exit that follows it.
  const buffer = ctx.logger.buffer
  ;(ctx.logger as unknown as { buffer: unknown[] | null }).buffer = null
  const { exit, written } = endOfProcess()
  try {
    await expect(apply(ctx as never, Config({ stateDir: '/srv/state' }))).rejects.toBeInstanceOf(Exit)
  } finally { ctx.logger.buffer = buffer }
  expect(written[0]).toContain('log sink unproven')
  expect(exit.mock.calls).toEqual([[1]])
})

it('ends the process for a construction that throws, which is where the state lock used to fail (#332)', async () => {
  // A constructor that fails throws past every caller's guard unless the start's own try wraps it. This is the round the
  // host paid for, kept as a guard against the lock returning to a constructor.
  const held = new Error('Lock file is already being held')
  const before = start.stops.length
  start.construct = held
  const { ctx } = context()
  const plugin = (ctx.logger as unknown as (name: string) => { error: ReturnType<typeof vi.fn> })('dsh-superagent')
  const { exit } = endOfProcess()
  await expect(apply(ctx as never, Config({ stateDir: '/srv/state' }))).rejects.toBeInstanceOf(Exit)
  expect(exit.mock.calls).toEqual([[1]])
  expect(plugin.error.mock.calls).toEqual([[expect.stringContaining('could not start'), String(held)]])
  // No runtime was built, so there is nothing to release and no start it left behind.
  expect(start.stops).toHaveLength(before)
})

it('leaves a start that mounts serving until the plugin is disposed (#332)', async () => {
  const { ctx } = context()
  await apply(ctx as never, Config({ stateDir: '/srv/state' }))
  // The plugin's own disposal releases it; the start released nothing and ended nothing.
  expect(started().stop).not.toHaveBeenCalled()
})
