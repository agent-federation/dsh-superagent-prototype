import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_LIMITS, GuardedFsError, GuardedRoot, components, nestedMount } from '../src/app/guarded-fs.ts'

describe('guarded root', () => {
  let base: string
  let state: string
  let root: string
  let outside: string
  let guarded: GuardedRoot
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'guarded-fs-'))
    state = join(base, 'state')
    root = join(state, 'work', 'ticket')
    outside = join(base, 'outside')
    mkdirSync(root, { recursive: true }); mkdirSync(outside)
    chmodSync(state, 0o700)
    writeFileSync(join(root, 'a.txt'), 'A')
    writeFileSync(join(outside, 'secret.txt'), 'SECRET')
    guarded = GuardedRoot.open(state, root)
  })
  afterEach(() => { guarded.close(); rmSync(base, { recursive: true, force: true }) })

  it('reads and lists inside the anchored root', () => {
    mkdirSync(join(root, 'sub'))
    writeFileSync(join(root, 'sub', 'b.txt'), 'B')
    expect(guarded.readText('a.txt')).toBe('A')
    expect(guarded.readText('sub/b.txt')).toBe('B')
    expect(guarded.list('.')).toEqual(['a.txt', 'sub'])
    expect(guarded.version('a.txt')).toMatch(/^\d+:\d+:\d+:\d+:\d+$/)
  })

  it('refuses traversal, absolute, tilde, NUL and empty components', () => {
    for (const path of ['../outside/secret.txt', '/etc/passwd', '~/.dsh/x', 'a\0b', 'a//b', '', '.', 'a/../b']) {
      expect(() => guarded.readText(path), path).toThrow(GuardedFsError)
    }
    expect(components('a/./b', 10)).toEqual(['a', 'b'])
    expect(() => components('a/b', 1)).toThrow(/more than 1/)
  })

  it('refuses symlinks at any component', () => {
    symlinkSync(outside, join(root, 'link'))
    expect(() => guarded.readText('link/secret.txt')).toThrow()
    expect(guarded.lstat('link')?.isSymbolicLink()).toBe(true)
  })

  it('keeps the anchor inode after the configured path is renamed', () => {
    renameSync(root, join(base, 'moved'))
    expect(guarded.readText('a.txt')).toBe('A')
    expect(guarded.root).toBe(root)
  })

  it('creates only when absent and replaces with a version guard', async () => {
    const created = await guarded.write('new.txt', 'N', { kind: 'createIfAbsent' })
    expect(created.operation).toBe('create')
    expect(guarded.readText('new.txt')).toBe('N')
    await expect(guarded.write('new.txt', 'again', { kind: 'createIfAbsent' })).rejects.toThrow(/already exists/)
    const version = guarded.version('new.txt')!
    await guarded.write('new.txt', 'N2', { kind: 'replaceIfVersion', version })
    expect(guarded.readText('new.txt')).toBe('N2')
    await expect(guarded.write('new.txt', 'N3', { kind: 'replaceIfVersion', version })).rejects.toThrow(/changed since/)
  })

  it('serializes version-guarded writes in one backend and refuses the stale one', async () => {
    const version = guarded.version('a.txt')!
    const results = await Promise.allSettled([
      guarded.write('a.txt', 'FIRST', { kind: 'replaceIfVersion', version }),
      guarded.write('a.txt', 'SECOND', { kind: 'replaceIfVersion', version }),
    ])
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
    expect(guarded.readText('a.txt')).toBe('FIRST')
  })

  it('serializes equivalent path spellings under one lock, and handles a long name', async () => {
    const version = guarded.version('a.txt')!
    const results = await Promise.allSettled([
      guarded.write('a.txt', 'X', { kind: 'replaceIfVersion', version }),
      guarded.write('./a.txt', 'Y', { kind: 'replaceIfVersion', version }),
    ])
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected'])
    const long = 'n'.repeat(250)
    await guarded.write(long, 'L')
    expect(guarded.readText(long)).toBe('L')
  })

  it('preserves only rwx mode bits on replace', async () => {
    chmodSync(join(root, 'a.txt'), 0o4755)
    await guarded.write('a.txt', 'M')
    expect(execFileSync('stat', ['-c', '%a', join(root, 'a.txt')], { encoding: 'utf8' }).trim()).toBe('755')
  })

  it('edits one unique match atomically and refuses ambiguous or missing ones', async () => {
    writeFileSync(join(root, 'e.txt'), 'hello hello')
    await expect(guarded.edit('e.txt', 'hello', 'hi')).rejects.toThrow(/matched 2/)
    const edited = await guarded.edit('e.txt', 'hello', 'hi', true)
    expect(edited).toMatchObject({ before: 'hello hello', after: 'hi hi' })
    expect(guarded.readText('e.txt')).toBe('hi hi')
    await expect(guarded.edit('e.txt', 'absent', 'x')).rejects.toThrow(/not found/)
  })

  it('refuses hardlinked files as a documented residual', () => {
    linkSync(join(outside, 'secret.txt'), join(root, 'alias.txt'))
    expect(() => guarded.readText('alias.txt')).toThrow(/Hardlinked/)
  })

  it('refuses non-regular files without blocking', () => {
    execFileSync('mkfifo', [join(root, 'fifo')])
    expect(() => guarded.readText('fifo')).toThrow(/regular/)
  })

  it('enforces size, component and listing limits', async () => {
    writeFileSync(join(root, 'big.txt'), 'x'.repeat(50))
    const small = GuardedRoot.open(state, root, { ...DEFAULT_LIMITS, maxReadBytes: 10, maxWriteBytes: 5, maxPathComponents: 2 })
    try {
      expect(() => small.readText('big.txt')).toThrow(/exceeds 10 bytes/)
      await expect(small.write('w.txt', 'toolong')).rejects.toThrow(/exceeds 5 bytes/)
      expect(guarded.lstat('w.txt')).toBeUndefined()
      expect(() => small.readText('a/b/c')).toThrow(/more than 2/)
    } finally { small.close() }
    for (let index = 0; index < 5; index++) writeFileSync(join(root, `many-${index}`), 'x')
    const bounded = GuardedRoot.open(state, root, { ...DEFAULT_LIMITS, maxListEntries: 3 })
    try { expect(() => bounded.list('.')).toThrow(/more than 3/) } finally { bounded.close() }
  })

  it('anchors only below a trusted state directory', () => {
    expect(() => GuardedRoot.open(state, outside)).toThrow(/not below the state directory/)
    chmodSync(state, 0o755)
    expect(() => GuardedRoot.open(state, root)).toThrow(/insecure permissions/)
    chmodSync(state, 0o700)
    symlinkSync(outside, join(state, 'link'))
    expect(() => GuardedRoot.open(state, join(state, 'link', 'x'))).toThrow()
  })

  it('refuses a nested mount inside the Assignment, by component boundary', () => {
    const at = '/state/work/ticket'
    expect(nestedMount(`100 1 0:50 / ${at} rw - ext4 /dev/sda rw`, at)).toBeUndefined()
    expect(nestedMount(`100 1 0:50 / ${at} rw - ext4 /dev/sda rw\n101 1 0:50 / ${at}/sub rw - ext4 /dev/sda rw`, at)).toBe(`${at}/sub`)
    expect(nestedMount(`100 1 0:51 / ${at}/sub rw - xfs /dev/sdb rw`, at)).toBe(`${at}/sub`)
    expect(nestedMount(`100 1 0:50 / ${at}-other rw - ext4 /dev/sda rw`, at)).toBeUndefined()
    expect(nestedMount(`100 1 0:50 / /state/work/a\\040b rw - ext4 /dev/sda rw`, '/state/work')).toBe('/state/work/a b')
  })

  it('never reads outside during a symlink-swap race', async () => {
    const dir = join(root, 'dir'), link = join(root, 'swap'), held = join(root, 'held')
    mkdirSync(dir)
    writeFileSync(join(dir, 'inside.txt'), 'INSIDE')
    writeFileSync(join(outside, 'inside.txt'), 'SECRET')
    symlinkSync(outside, link)
    const attacker = spawn(process.execPath, ['-e', `
      const fs = require('node:fs')
      const dir = ${JSON.stringify(dir)}, link = ${JSON.stringify(link)}, held = ${JSON.stringify(held)}
      const until = Date.now() + 1500
      while (Date.now() < until) {
        try { fs.renameSync(dir, held); fs.renameSync(link, dir); fs.renameSync(dir, link); fs.renameSync(held, dir) } catch {}
      }`], { stdio: 'ignore' })
    let escapes = 0
    const until = Date.now() + 1200
    while (Date.now() < until) {
      try { if (guarded.readText('dir/inside.txt').includes('SECRET')) escapes++ } catch { /* refused or raced */ }
    }
    attacker.kill('SIGKILL')
    await new Promise(resolveExit => attacker.once('exit', resolveExit))
    expect(escapes).toBe(0)
  }, 20_000)
})
