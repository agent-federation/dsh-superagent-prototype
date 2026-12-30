import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_LIMITS, GuardedCommitError, GuardedFsError, GuardedRoot, TrustedAnchor, components, mountBoundary } from '../src/app/guarded-fs.ts'
import { tempRoot } from './fixtures/tmp.ts'

describe('guarded root', () => {
  let base: string
  let state: string
  let root: string
  let outside: string
  let guarded: GuardedRoot
  let anchor: TrustedAnchor
  beforeEach(() => {
    base = tempRoot('guarded-fs-')
    state = join(base, 'state')
    root = join(state, 'work', 'ticket')
    outside = join(base, 'outside')
    mkdirSync(root, { recursive: true }); mkdirSync(outside)
    chmodSync(state, 0o700)
    writeFileSync(join(root, 'a.txt'), 'A')
    writeFileSync(join(outside, 'secret.txt'), 'SECRET')
    anchor = TrustedAnchor.open(state)
    guarded = GuardedRoot.open(anchor, root)
  })
  afterEach(() => { guarded.close(); anchor.close(); rmSync(base, { recursive: true, force: true }) })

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
    await guarded.write(long, 'L', { kind: 'createIfAbsent' })
    expect(guarded.readText(long)).toBe('L')
  })

  it('preserves only rwx mode bits on replace', async () => {
    chmodSync(join(root, 'a.txt'), 0o4755)
    await guarded.write('a.txt', 'M', { kind: 'replaceIfVersion', version: guarded.version('a.txt')! })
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
    const small = GuardedRoot.open(anchor, root, { ...DEFAULT_LIMITS, maxReadBytes: 10, maxWriteBytes: 5, maxPathComponents: 2 })
    try {
      expect(() => small.readText('big.txt')).toThrow(/exceeds 10 bytes/)
      await expect(small.write('w.txt', 'toolong', { kind: 'createIfAbsent' })).rejects.toThrow(/exceeds 5 bytes/)
      expect(guarded.lstat('w.txt')).toBeUndefined()
      expect(() => small.readText('a/b/c')).toThrow(/more than 2/)
    } finally { small.close() }
    for (let index = 0; index < 5; index++) writeFileSync(join(root, `many-${index}`), 'x')
    const bounded = GuardedRoot.open(anchor, root, { ...DEFAULT_LIMITS, maxListEntries: 3 })
    try { expect(() => bounded.list('.')).toThrow(/more than 3/) } finally { bounded.close() }
  })

  it('anchors only below a trusted state directory', () => {
    expect(() => GuardedRoot.open(anchor, outside)).toThrow(/not below the trusted anchor/)
    for (const mode of [0o755, 0o500, 0o600]) {
      chmodSync(state, mode)
      expect(() => TrustedAnchor.open(state), mode.toString(8)).toThrow(/0700 directory/)
    }
    chmodSync(state, 0o700)
    symlinkSync(outside, join(state, 'link'))
    expect(() => GuardedRoot.open(anchor, join(state, 'link', 'x'))).toThrow()
  })

  it('keeps the opened anchor identity when an ancestor of the anchor path is swapped', () => {
    const realParent = join(base, 'real-parent'), otherParent = join(base, 'other-parent'), alias = join(base, 'alias')
    mkdirSync(join(realParent, 'state', 'work', 'ticket'), { recursive: true })
    mkdirSync(join(otherParent, 'state'), { recursive: true })
    chmodSync(join(realParent, 'state'), 0o700); chmodSync(join(otherParent, 'state'), 0o700)
    writeFileSync(join(realParent, 'state', 'work', 'ticket', 'marker.txt'), 'REAL')
    symlinkSync(realParent, alias)
    // The anchor is opened once, through the configured path (its ancestors are a deployment assumption).
    const anchored = TrustedAnchor.open(join(alias, 'state'))
    try {
      rmSync(alias); symlinkSync(otherParent, alias)
      const rooted = GuardedRoot.open(anchored, join(alias, 'state', 'work', 'ticket'))
      try { expect(rooted.readText('marker.txt')).toBe('REAL') } finally { rooted.close() }
    } finally { anchored.close() }
  })

  it('refuses a mount anywhere from the state directory to the Assignment, by component boundary', () => {
    const state = '/state', at = '/state/work/ticket'
    const row = (point: string, device = '0:50') => `100 1 ${device} / ${point} rw - ext4 /dev/sda rw`
    expect(mountBoundary(row(state), state, at)).toBeUndefined()
    // A mount on an intermediate component, on the Assignment itself (even a same-device bind), or inside it.
    expect(mountBoundary(row('/state/work'), state, at)).toBe('/state/work')
    expect(mountBoundary(row(at), state, at)).toBe(at)
    expect(mountBoundary(row(`${at}/sub`), state, at)).toBe(`${at}/sub`)
    expect(mountBoundary(row(`${at}/sub`, '0:51'), state, at)).toBe(`${at}/sub`)
    // Component boundaries, not string prefixes, and octal escapes are decoded.
    expect(mountBoundary(row('/state/work/ticket-other'), state, at)).toBeUndefined()
    expect(mountBoundary(row('/state/a\\040b'), state, '/state/a b/x')).toBe('/state/a b')
  })

  it('requires a write intent at runtime too', async () => {
    const untyped = guarded.write as unknown as (path: string, content: string, intent?: unknown) => Promise<unknown>
    await expect(untyped('a.txt', 'X')).rejects.toThrow(/valid write intent/)
    for (const bad of [null, {}, { kind: 'unexpected' }, { kind: 'replaceIfVersion' }, { kind: 'replaceIfVersion', version: 42 },
      { kind: 'replaceIfVersion', version: 'not-a-version' }, { kind: 'createIfAbsent', extra: 1 }])
      await expect((guarded.write as unknown as (path: string, content: string, intent: unknown) => Promise<unknown>)('a.txt', 'X', bad))
        .rejects.toThrow(/valid write intent/)
  })

  it('reports a publication whose metadata cannot be read back as committed', async () => {
    const hooked = GuardedRoot.open(anchor, root, DEFAULT_LIMITS,
      { afterPublish: () => { renameSync(join(root, 'a.txt'), join(root, 'vanished.txt')) } })
    try {
      const failure = await hooked.write('a.txt', 'X', { kind: 'replaceIfVersion', version: hooked.version('a.txt')! }).catch(error => error)
      expect(failure).toBeInstanceOf(GuardedCommitError)
      expect((failure as GuardedCommitError).committed).toBe(true)
    } finally { hooked.close() }
  })

  it('refuses a file that changed between its first stat and the end of the read', () => {
    let appended = false
    const hooked = GuardedRoot.open(anchor, root, DEFAULT_LIMITS,
      { afterFirstStat: () => { if (!appended) { appended = true; writeFileSync(join(root, 'a.txt'), 'A and more') } } })
    try {
      expect(() => hooked.readText('a.txt')).toThrow(/changed during the read/)
    } finally { hooked.close() }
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
