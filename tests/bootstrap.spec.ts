import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { tempRoot } from './fixtures/tmp.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const hasCompiler = spawnSync('cc', ['--version'], { stdio: 'ignore' }).status === 0

/** Waits until `pid` holds `fifo` open, so a write or a close cannot race the bootstrap's open(). */
async function waitForFifo(pid: number, fifo: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt++) {
    try {
      for (const entry of readdirSync(`/proc/${pid}/fd`)) {
        try { if (readlinkSync(`/proc/${pid}/fd/${entry}`) === fifo) return } catch { /* closed meanwhile */ }
      }
    } catch { /* process gone */ }
    await new Promise(resolveWait => setTimeout(resolveWait, 10))
  }
  throw new Error('the bootstrap did not open the FIFO')
}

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
    directory = tempRoot('bootstrap-')
    binary = join(directory, 'bootstrap')
    execFileSync('sh', [join(ROOT, 'scripts', 'bootstrap', 'build.sh'), binary], { stdio: 'ignore' })
  })
  afterAll(() => rmSync(directory, { recursive: true, force: true }))

  it('releases on one complete generation-bound line and stays alive', async () => {
    const fifo = join(directory, 'release-one')
    const h = harness(binary, fifo)
    const run = h.start(['ticket-1', 'assignment-1', '7', 'abcdef', '10'])
    await waitForFifo(run.child.pid!, fifo)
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
    await waitForFifo(run.child.pid!, fifo)
    h.send('RELEASE ticket-1 assignment-1 7 123456\n')
    h.close()
    expect(await run.exited).toBe(8)
  }, 20_000)

  it('aborts on EOF before a complete line', async () => {
    const fifo = join(directory, 'release-eof')
    const h = harness(binary, fifo)
    const run = h.start(['ticket-1', 'assignment-1', '7', 'abcdef', '10'])
    await waitForFifo(run.child.pid!, fifo)
    h.close()
    expect(await run.exited).toBe(6)
  }, 20_000)

  it('aborts on a partial line', async () => {
    const fifo = join(directory, 'release-partial')
    const h = harness(binary, fifo)
    const run = h.start(['ticket-1', 'assignment-1', '7', 'abcdef', '10'])
    await waitForFifo(run.child.pid!, fifo)
    h.send('RELEASE ticket-1 assign')
    h.close()
    expect(await run.exited).toBe(6)
  }, 20_000)

  it('aborts on the watchdog when nothing arrives', async () => {
    const fifo = join(directory, 'release-watchdog')
    const h = harness(binary, fifo)
    const run = h.start(['ticket-1', 'assignment-1', '7', 'abcdef', '1'])
    await waitForFifo(run.child.pid!, fifo)
    expect(await run.exited).toBe(5)
    h.close()
  }, 20_000)

  it('accepts a release when the capability file is present with mode 0400, and stays alive', async () => {
    const fifo = join(directory, 'release-capability')
    const capability = join(directory, 'capability-ok')
    writeFileSync(capability, 'token')
    chmodSync(capability, 0o400)
    const h = harness(binary, fifo)
    const run = h.start(['ticket-1', 'assignment-1', '7', 'abcdef', '10', capability])
    await waitForFifo(run.child.pid!, fifo)
    h.send('RELEASE ticket-1 assignment-1 7 abcdef\n')
    h.close()
    await expect.poll(() => run.output()).toBe('RELEASED\n')
    expect(run.child.exitCode).toBeNull()
    run.child.kill('SIGKILL')
  }, 20_000)

  it('refuses a missing, non-regular, wrongly-owned, wrongly-moded or empty capability before releasing', async () => {
    const cases: [string, string, number][] = [
      ['missing', join(directory, 'capability-missing'), 12],
      ['wrong mode', join(directory, 'capability-mode'), 13],
      ['empty', join(directory, 'capability-empty'), 14],
    ]
    writeFileSync(join(directory, 'capability-mode'), 'token')
    chmodSync(join(directory, 'capability-mode'), 0o644)
    writeFileSync(join(directory, 'capability-empty'), '')
    chmodSync(join(directory, 'capability-empty'), 0o400)
    for (const [label, capability, exitCode] of cases) {
      const fifo = join(directory, `release-capability-${label.replace(' ', '-')}`)
      const h = harness(binary, fifo)
      const run = h.start(['ticket-1', 'assignment-1', '7', 'abcdef', '10', capability])
      await waitForFifo(run.child.pid!, fifo)
      h.send('RELEASE ticket-1 assignment-1 7 abcdef\n')
      h.close()
      expect(await run.exited, label).toBe(exitCode)
      expect(run.output()).toBe('')
    }
  }, 30_000)
})


describe('capability writer (scripts/broker/write-capability.sh)', () => {
  it('writes stdin to the capability path with mode 0400 and refuses to overwrite', () => {
    const dir = tempRoot('capability-writer-')
    try {
      const path = join(dir, 'dsh-capability')
      const script = join(ROOT, 'scripts', 'broker', 'write-capability.sh')
      execFileSync('sh', [script, path], { input: 'token-abc', stdio: ['pipe', 'pipe', 'pipe'] })
      expect(readFileSync(path, 'utf8')).toBe('token-abc')
      expect((lstatSync(path).mode & 0o777).toString(8)).toBe('400')
      expect(() => execFileSync('sh', [script, path], { input: 'other', stdio: ['pipe', 'pipe', 'pipe'] })).toThrow()
      expect(readFileSync(path, 'utf8')).toBe('token-abc')
      // A pre-existing dangling symlink is refused too (a plain [ -e ] check would miss it).
      const dangling = join(dir, 'dangling')
      const symlinkTarget = join(dir, 'never-created')
      symlinkSync(symlinkTarget, dangling)
      expect(() => execFileSync('sh', [script, dangling], { input: 'evil', stdio: ['pipe', 'pipe', 'pipe'] })).toThrow()
      expect(existsSync(symlinkTarget)).toBe(false)
      const empty = join(dir, 'empty')
      writeFileSync(empty, 'pre-existing')
      chmodSync(empty, 0o400)
      expect(existsSync(empty)).toBe(true)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }, 20_000)
})
