import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { GuardedRoot, TrustedAnchor } from '../src/app/guarded-fs.ts'
import { GUARDED_FS, GuardedFileSystem, assertAdapterFor, type GuardedAdapterIdentity } from '../src/app/guarded-adapter.ts'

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
    base = mkdtempSync(join(tmpdir(), 'guarded-adapter-'))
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
    await expect(adapter.writeText(target, 'N4', { kind: 'createIfAbsent' })).rejects.toMatchObject({ code: 'FS_ALREADY_EXISTS' })
  })

  it('reports a symlink through lstat and refuses to resolve it', async () => {
    symlinkSync('/etc', join(root, 'link'))
    expect(await adapter.lstat('link')).toMatchObject({ type: 'symlink' })
    await expect(adapter.resolve('link/passwd')).rejects.toThrow()
  })

  it('refuses the methods outside the v1 surface', async () => {
    const target = await adapter.resolve('a.txt')
    const signal = new AbortController().signal
    await expect(adapter.readByteRange(target, { offset: 0, length: 1 })).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(adapter.listDir(target)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(adapter.patchText(target, [])).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(adapter.deleteFile(target)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(adapter.moveFile(target, target, {})).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(adapter.watch(target, () => {}, signal)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
  })

  it('bounds aggregate buffered reads across streams', async () => {
    writeFileSync(join(root, 'eight.txt'), '12345678')
    const bounded = new GuardedFileSystem(new Context(), { root: guarded, identity, maxBufferedReadBytes: 10 })
    const first = await bounded.streamText(await bounded.resolve('eight.txt'))
    const secondTarget = await bounded.resolve('eight.txt')
    await expect(bounded.streamText(secondTarget)).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    for await (const _chunk of first) { /* consume and release */ }
    const second = await bounded.streamText(secondTarget)
    for await (const _chunk of second) { /* works after release */ }
  })

  it('checks all five identity fields and the brand', () => {
    expect(() => assertAdapterFor(adapter, identity)).not.toThrow()
    expect(() => assertAdapterFor({}, identity)).toThrow(/not a guarded/)
    expect(() => assertAdapterFor({ [GUARDED_FS]: true }, identity)).toThrow(/no identity/)
    for (const field of ['anchorId', 'ticketId', 'assignmentId', 'generation', 'workerSessionId'] as const) {
      const wrong = { ...identity, [field]: field === 'generation' ? 99 : 'other' }
      expect(() => assertAdapterFor(adapter, wrong)).toThrow(new RegExp(field))
    }
  })
})
