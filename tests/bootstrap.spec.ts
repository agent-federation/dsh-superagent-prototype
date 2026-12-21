import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, rmSync, writeSync, constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const hasCompiler = spawnSync('cc', ['--version'], { stdio: 'ignore' }).status === 0

/** A built bootstrap, a FIFO per test, and helpers to drive the protocol. */
function harness(binary: string, fifo: string) {
  execFileSync('mkfifo', ['-m', '600', fifo])
  const writer = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK)
  const start = (args: string[]): { child: ChildProcess; output: () => string; exited: Promise<number | null> } => {
    const child = spawn(binary, [fifo, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let text = ''
    child.stdout?.on('data', (chunk: Buffer) => { text += chunk.toString() })
    const exited = new Promise<number | null>(resolveExit => child.on('exit', code => resolveExit(code)))
    return { child, output: () => text, exited }
  }
  const send = (line: string): void => { writeSync(writer, line) }
  const close = (): void => { try { closeSync(writer) } catch { /* closed */ } }
  return { start, send, close }
}

describe.skipIf(!hasCompiler)('bootstrap release protocol', () => {
  let directory: string
  let binary: string
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'bootstrap-'))
    binary = join(directory, 'bootstrap')
    execFileSync('sh', [join(ROOT, 'scripts', 'bootstrap', 'build.sh'), binary], { stdio: 'ignore' })
  })
  afterAll(() => rmSync(directory, { recursive: true, force: true }))

  it('releases on one complete generation-bound line and stays alive', async () => {
    const fifo = join(directory, 'release-one')
    const h = harness(binary, fifo)
    const run = h.start(['ticket-1', 'assignment-1', '7', 'abcdef', '10'])
    h.send('RELEASE ticket-1 assignment-1 7 abcdef\n')
    h.close()
    await expect.poll(() => run.output()).toBe('RELEASED\n')
    expect(run.child.exitCode).toBeNull()
    run.child.kill('SIGKILL')
  }, 20_000)

  it('refuses a wrong nonce', async () => {
    const fifo = join(directory, 'release-wrong')
    const h = harness(binary, fifo)
    const run = h.start(['ticket-1', 'assignment-1', '7', 'abcdef', '10'])
    h.send('RELEASE ticket-1 assignment-1 7 123456\n')
    h.close()
    expect(await run.exited).toBe(8)
  }, 20_000)

  it('aborts on EOF before a complete line', async () => {
    const fifo = join(directory, 'release-eof')
    const h = harness(binary, fifo)
    const run = h.start(['ticket-1', 'assignment-1', '7', 'abcdef', '10'])
    h.close()
    expect(await run.exited).toBe(6)
  }, 20_000)

  it('aborts on a partial line', async () => {
    const fifo = join(directory, 'release-partial')
    const h = harness(binary, fifo)
    const run = h.start(['ticket-1', 'assignment-1', '7', 'abcdef', '10'])
    h.send('RELEASE ticket-1 assign')
    h.close()
    expect(await run.exited).toBe(6)
  }, 20_000)

  it('aborts on the watchdog when nothing arrives', async () => {
    const fifo = join(directory, 'release-watchdog')
    const h = harness(binary, fifo)
    const run = h.start(['ticket-1', 'assignment-1', '7', 'abcdef', '1'])
    expect(await run.exited).toBe(5)
    h.close()
  }, 20_000)
})
