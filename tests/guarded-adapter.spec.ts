import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GuardedRoot, TrustedAnchor } from '../src/app/guarded-fs.ts'
import { BufferBudget, GUARDED_FS, GuardedFileSystem, assertAdapterFor, type GuardedAdapterIdentity } from '../src/app/guarded-adapter.ts'
import { tempRoot } from './fixtures/tmp.ts'

const identity: GuardedAdapterIdentity = { anchorId: 'anchor-1', ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1, workerSessionId: 'worker-ticket-1' }

describe('guarded DSH adapter', () => {
  let base: string
  let state: string
  let root: string
  let anchor: TrustedAnchor
  let guarded: GuardedRoot
  let context: Context
  let adapter: GuardedFileSystem
  beforeEach(() => {
    base = tempRoot('guarded-adapter-')
    state = join(base, 'state')
    root = join(state, 'work', 'ticket')
    mkdirSync(root, { recursive: true }); chmodSync(state, 0o700)
    writeFileSync(join(root, 'a.txt'), 'A')
    anchor = TrustedAnchor.open(state)
    guarded = GuardedRoot.open(anchor, root)
    context = new Context()
    adapter = new GuardedFileSystem(context, { root: guarded, identity })
  })
  afterEach(() => { guarded.close(); anchor.close(); rmSync(base, { recursive: true, force: true }) })

  it('resolves only inside the root, against the Assignment cwd', async () => {
    expect((await adapter.resolve('a.txt', { cwd: root })).displayPath).toBe(join(root, 'a.txt'))
    for (const path of ['../x', '/etc/passwd', '~/.dsh/x', 'a\0b']) await expect(adapter.resolve(path)).rejects.toThrow()
    await expect(adapter.resolve('a.txt', { cwd: '/tmp' })).rejects.toThrow(/working directory/)
  })

  it('reads, stats, streams and edits through the guarded root', async () => {
    const target = await adapter.resolve('a.txt')
    expect(await adapter.stat(target)).toMatchObject({ type: 'file', size: 1 })
    expect(await adapter.readText(target)).toBe('A')
    let streamed = ''
    for await (const chunk of await adapter.streamText(target)) streamed += chunk
    expect(streamed).toBe('A')
    const edited = await adapter.editText(target, { oldString: 'A', newString: 'B', replaceAll: false })
    expect(edited).toMatchObject({ before: 'A', after: 'B' })
    expect(await adapter.readText(target)).toBe('B')
  })

  it('synthesizes a write intent and refuses a stale explicit one', async () => {
    const created = await adapter.writeText(await adapter.resolve('new.txt'), 'N')
    expect(created.operation).toBe('create')
    const target = await adapter.resolve('new.txt')
    const before = await adapter.stat(target)
    const updated = await adapter.writeText(target, 'N2')
    expect(updated.operation).toBe('update')
    await expect(adapter.writeText(target, 'N3', { kind: 'replaceIfVersion', version: before!.version }))
      .rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    await expect(adapter.writeText(target, 'N4', { kind: 'createIfAbsent' })).rejects.toMatchObject({ code: 'FS_NOT_OBSERVED' })
  })

  it('refuses to resolve a symlink, and refuses lstat as outside the v1 surface', async () => {
    symlinkSync('/etc', join(root, 'link'))
    await expect(adapter.resolve('link/passwd')).rejects.toThrow()
    await expect(adapter.lstat('link')).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
  })

  it('resolves the Assignment root through ".", "./." and "./"', async () => {
    expect((await adapter.resolve('.')).displayPath).toBe(root)
    expect((await adapter.resolve('./.')).displayPath).toBe(root)
    expect((await adapter.resolve('./')).displayPath).toBe(root)
  })

  it('maps raw errno failures to typed FsError codes', async () => {
    await expect(adapter.resolve('missingdir/x.txt')).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
    await expect(adapter.resolve('a.txt/x')).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
    symlinkSync('/etc', join(root, 'link'))
    await expect(adapter.resolve('link/passwd')).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
    await expect(adapter.readText(await adapter.resolve('missing.txt'))).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
  })

  it('applies DSH text rules to reads and edits, keeping CRLF', async () => {
    writeFileSync(join(root, 'binary.bin'), Buffer.from([0, 1, 0xff, 0xfe, 0x41]))
    await expect(adapter.readText(await adapter.resolve('binary.bin'))).rejects.toMatchObject({ code: 'FS_NOT_TEXT' })
    writeFileSync(join(root, 'crlf.txt'), 'line1\r\nline2\r\n')
    const edited = await adapter.editText(await adapter.resolve('crlf.txt'), { oldString: 'line1\nline2', newString: 'line1\nchanged', replaceAll: false })
    expect(edited).toMatchObject({ before: 'line1\nline2\n', after: 'line1\nchanged\n' })
    expect(readFileSync(join(root, 'crlf.txt'), 'utf8')).toBe('line1\r\nchanged\r\n')
  })

  it('honors an aborted signal', async () => {
    const controller = new AbortController()
    controller.abort()
    const target = await adapter.resolve('a.txt')
    await expect(adapter.readText(target, controller.signal)).rejects.toMatchObject({ code: 'FS_ABORTED' })
    await expect(adapter.writeText(target, 'X', undefined, controller.signal)).rejects.toMatchObject({ code: 'FS_ABORTED' })
  })

  it('treats an omitted write intent as unconditional under concurrency', async () => {
    const target = await adapter.resolve('a.txt')
    const results = await Promise.allSettled([adapter.writeText(target, 'one'), adapter.writeText(target, 'two')])
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'fulfilled'])
  })

  it('returns a null basis instead of failing on an oversized existing file', async () => {
    writeFileSync(join(root, 'big.txt'), 'x'.repeat(8 * 1024 * 1024 + 1))
    const outcome = await adapter.writeText(await adapter.resolve('big.txt'), 'small')
    expect(outcome.before).toBeNull()
    expect(await adapter.readText(await adapter.resolve('big.txt'))).toBe('small')
  })

  it('refuses the methods outside the v1 surface', async () => {
    const target = await adapter.resolve('a.txt')
    const signal = new AbortController().signal
    await expect(adapter.readByteRange(target, { offset: 0, length: 1 })).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(adapter.readBytes(target, signal, 10)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(adapter.listDir(target)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(adapter.patchText(target, [])).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(adapter.deleteFile(target)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(adapter.moveFile(target, target, {})).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(adapter.watch(target, () => {}, signal)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
  })

  /** Starts one stream, then proves a second stream waits until the first is drained. */
  async function expectSecondStreamWaits(options: { maxBufferedReadBytes: number; maxConcurrentBufferedReads: number }): Promise<void> {
    writeFileSync(join(root, 'eight.txt'), '12345678')
    const bounded = new GuardedFileSystem(new Context(), { root: guarded, identity, ...options })
    const first = await bounded.streamText(await bounded.resolve('eight.txt'))
    const iterator = first[Symbol.asyncIterator]()
    expect((await iterator.next()).done).toBe(false)
    const second = await bounded.streamText(await bounded.resolve('eight.txt'))
    let secondDone = false
    const secondRun = (async () => { for await (const _chunk of second) { /* drain */ } secondDone = true })()
    await new Promise(resolveWait => setTimeout(resolveWait, 25))
    expect(secondDone).toBe(false)
    while (!(await iterator.next()).done) { /* drain the first and release */ }
    await secondRun
    expect(secondDone).toBe(true)
  }

  it('waits for the byte budget instead of failing', async () => {
    await expectSecondStreamWaits({ maxBufferedReadBytes: 10, maxConcurrentBufferedReads: 4 })
  })

  it('caps concurrent buffered reads even with a large byte budget', async () => {
    await expectSecondStreamWaits({ maxBufferedReadBytes: 1_000, maxConcurrentBufferedReads: 1 })
  })

  it('binds an immutable identity and a non-writable brand', () => {
    const supplied = { ...identity }
    const bound = new GuardedFileSystem(new Context(), { root: guarded, identity: supplied })
    supplied.ticketId = 'mutated'
    expect(bound.identity.ticketId).toBe('ticket-1')
    expect(Object.isFrozen(bound.identity)).toBe(true)
    expect(() => { (bound.identity as { ticketId: string }).ticketId = 'x' }).toThrow()
    expect(Object.getOwnPropertyDescriptor(bound, GUARDED_FS)).toMatchObject({ value: true, writable: false, configurable: false })
    expect(() => { (bound as unknown as Record<symbol, unknown>)[GUARDED_FS] = false }).toThrow()
  })

  it('checks all five identity fields and the brand', () => {
    expect(() => assertAdapterFor(adapter, identity)).not.toThrow()
    expect(() => assertAdapterFor({}, identity)).toThrow(/not a guarded/)
    expect(() => assertAdapterFor({ [GUARDED_FS]: true }, identity)).toThrow(/not a guarded/)
    for (const field of ['anchorId', 'ticketId', 'assignmentId', 'generation', 'workerSessionId'] as const) {
      const wrong = { ...identity, [field]: field === 'generation' ? 99 : 'other' }
      expect(() => assertAdapterFor(adapter, wrong)).toThrow(new RegExp(field))
    }
  })

  it('refuses a spoofed brand and identity', () => {
    const fake = { [GUARDED_FS]: true, identity: { ...identity } }
    expect(() => assertAdapterFor(fake, identity)).toThrow(/not a guarded/)
  })

  it('validates the budget and refuses impossible requests instead of deadlocking', async () => {
    expect(() => new BufferBudget(0, 1)).toThrow(/positive integer/)
    expect(() => new BufferBudget(10, 0)).toThrow(/positive integer/)
    const budget = new BufferBudget(4, 1)
    await expect(budget.reserve(8)).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
  })

  it('wakes every fitting waiter on release', async () => {
    const budget = new BufferBudget(10, 4)
    const holder = await budget.reserve(8)
    const second = budget.reserve(4), third = budget.reserve(4)
    holder()
    const [releaseSecond, releaseThird] = await Promise.all([second, third])
    expect(budget.inUse).toBe(8)
    releaseSecond(); releaseThird()
    expect(budget.inUse).toBe(0)
  })

  /** Starts a stream that holds the budget, then a second that waits; interrupts it and drains the first. */
  async function waitingSecondStream(options: { signal?: AbortSignal; interrupt: () => void }): Promise<unknown> {
    writeFileSync(join(root, 'eight.txt'), '12345678')
    const bounded = new GuardedFileSystem(new Context(), { root: guarded, identity, maxBufferedReadBytes: 8, maxConcurrentBufferedReads: 4 })
    const first = await bounded.streamText(await bounded.resolve('eight.txt'))
    const iterator = first[Symbol.asyncIterator]()
    await iterator.next()
    const second = await bounded.streamText(await bounded.resolve('eight.txt'), options.signal)
    const secondRun = (async () => { for await (const _chunk of second) { /* drain */ } })().then(() => undefined, (error: unknown) => error)
    await new Promise(resolveWait => setTimeout(resolveWait, 25))
    options.interrupt()
    while (!(await iterator.next()).done) { /* drain the first and release */ }
    return secondRun
  }

  it('maps a file that disappears while a stream waits for budget', async () => {
    const failure = await waitingSecondStream({ interrupt: () => rmSync(join(root, 'eight.txt')) })
    expect(failure).toMatchObject({ code: 'FS_NOT_FOUND' })
  })

  it('honors an abort while a stream waits for budget', async () => {
    const controller = new AbortController()
    const failure = await waitingSecondStream({ signal: controller.signal, interrupt: () => controller.abort() })
    expect(failure).toMatchObject({ code: 'FS_ABORTED' })
  })
})
