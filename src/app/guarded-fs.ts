/**
 * The containment core of the guarded Worker filesystem: every path is walked from one
 * anchored directory fd, one component at a time, with `O_NOFOLLOW`, and every operation
 * runs on the opened fd or on a name relative to a held parent fd.
 *
 * This is a policy boundary in trusted host code, not an OS sandbox: the Worker's
 * unrestricted shell remains a separate authority path, and the version guard is bounded
 * to operations serialized by this backend.
 */
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync, readSync,
  renameSync, unlinkSync, writeSync, type BigIntStats } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'

/** Fixed refusal codes the adapter maps to FsError codes. */
export type GuardedFsCode = 'outside' | 'traversal' | 'invalidPath' | 'notRegular' | 'tooLarge' | 'staleVersion' | 'ambiguousEdit'
  | 'noMatch' | 'exists' | 'limit' | 'io'

/** A fixed-form refusal carrying one of the closed codes above. */
export class GuardedFsError extends Error {
  constructor(readonly code: GuardedFsCode, message: string) { super(message) }
}

/** Enforceable limits; elapsed time is deliberately not one of them. */
export interface GuardedLimits {
  maxReadBytes: number
  maxWriteBytes: number
  maxPathComponents: number
  maxListEntries: number
}

export const DEFAULT_LIMITS: GuardedLimits = { maxReadBytes: 8 * 1024 * 1024, maxWriteBytes: 8 * 1024 * 1024, maxPathComponents: 256, maxListEntries: 10_000 }

/** What a write asks about the target's prior state. */
export type GuardedWriteIntent = { kind: 'createIfAbsent' } | { kind: 'replaceIfVersion'; version: string }

/** A staging name that stays well below NAME_MAX even for a long target name. */
const temporaryName = (name: string): string => `.${name.slice(0, 64)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`

const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const READ_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const O_NOFOLLOW = constants.O_NOFOLLOW

/** The DSH-compatible opaque version: the BigInt stat identity of the target. */
export const versionOf = (stats: BigIntStats): string => `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`

/** Splits a model path into validated components; absolute, tilde, traversal, NUL and empty components are refused. */
export function components(path: string, max: number): string[] {
  if (typeof path !== 'string' || path === '' || path.includes('\0')) throw new GuardedFsError('invalidPath', 'A non-empty path without NUL is required')
  if (isAbsolute(path)) throw new GuardedFsError('outside', `Absolute path refused: ${path}`)
  if (path.startsWith('~')) throw new GuardedFsError('outside', `Tilde path refused: ${path}`)
  const parts = path.split('/')
  if (parts.some(part => part === '..')) throw new GuardedFsError('traversal', `Traversal refused: ${path}`)
  if (parts.some(part => part === '')) throw new GuardedFsError('invalidPath', `Empty path component refused: ${path}`)
  const kept = parts.filter(part => part !== '.')
  // A path of dots only names the root itself.
  if (kept.length === 0 && parts.every(part => part === '.')) return []
  if (kept.length === 0) throw new GuardedFsError('invalidPath', `No path component: ${path}`)
  if (kept.length > max) throw new GuardedFsError('limit', `Path has more than ${max} components`)
  return kept
}

/**
 * One anchored Assignment root. The anchor fd is opened once; a later rename of the
 * configured path does not change what "inside" means. Every method is synchronous, so no
 * fd number can be reused between its use and its close.
 */
export class GuardedRoot {
  private readonly locks = new Map<string, Promise<unknown>>()
  private closed = false
  private constructor(private readonly anchor: number, private readonly limits: GuardedLimits,
    private readonly directory: string) {}

  /** Opens `directory` as the anchor without following a final symlink. */
  static open(directory: string, limits: GuardedLimits = DEFAULT_LIMITS): GuardedRoot {
    const anchor = openSync(directory, DIRECTORY)
    const info = fstatSync(anchor, { bigint: true })
    if (!info.isDirectory()) { closeSync(anchor); throw new GuardedFsError('notRegular', `${directory} is not a directory`) }
    return new GuardedRoot(anchor, limits, directory)
  }

  /** The anchored directory, for display only. */
  get root(): string { return this.directory }

  /** Closes the anchor; later calls refuse. */
  close(): void {
    if (this.closed) return
    this.closed = true
    closeSync(this.anchor)
  }

  private ensureOpen(): void { if (this.closed) throw new GuardedFsError('io', 'The guarded root is closed') }

  /** Duplicates a directory fd so callers own and close their copy. */
  private dup(fd: number): number { return openSync(`/proc/self/fd/${fd}`, constants.O_RDONLY | constants.O_DIRECTORY) }

  /** Opens one component relative to a held directory fd, refusing symlinks. */
  private at(directory: number, name: string, flags: number, mode?: number): number {
    if (name === '..') throw new GuardedFsError('traversal', 'Traversal refused')
    return openSync(`/proc/self/fd/${directory}/${name}`, flags, mode)
  }

  /** Runs `last` against the parent fd of a validated path, closing every intermediate fd. */
  private walk<T>(path: string, last: (parent: number, name: string) => T): T {
    this.ensureOpen()
    const parts = components(path, this.limits.maxPathComponents)
    let directory = this.dup(this.anchor)
    try {
      if (parts.length === 0) return last(directory, '.')
      for (const part of parts.slice(0, -1)) {
        const next = this.at(directory, part, DIRECTORY)
        closeSync(directory)
        directory = next
      }
      return last(directory, parts.at(-1)!)
    } finally {
      try { closeSync(directory) } catch { /* already closed */ }
    }
  }

  /** The normalized path used as the lock key, so equivalent spellings of one target serialize. */
  private lockKey(path: string): string { return components(path, this.limits.maxPathComponents).join('/') }

  /** Serializes operations on one target path; the version guarantee is bounded to this lock. */
  private async locked<T>(key: string, run: () => Promise<T> | T): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>(resolveGate => { release = resolveGate })
    const tail = previous.then(() => gate, () => gate)
    this.locks.set(key, tail)
    try {
      await previous.catch(() => {})
      return await run()
    } finally {
      release()
      if (this.locks.get(key) === tail) this.locks.delete(key)
    }
  }

  /** fstat of an existing target without blocking on special files, or undefined when absent. */
  private statAt(parent: number, name: string): BigIntStats | undefined {
    let fd: number
    try { fd = this.at(parent, name, READ_FILE) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    try { return fstatSync(fd, { bigint: true }) } finally { closeSync(fd) }
  }

  /** Whether `path` is a valid in-root relative path (no symlink is resolved here). */
  contains(path: string): boolean {
    try { components(path, this.limits.maxPathComponents); return true } catch { return false }
  }

  /** The target's metadata, or undefined when absent. Only regular files and directories are returned. */
  stat(path: string): BigIntStats | undefined {
    return this.walk(path, (parent, name) => {
      const stats = this.statAt(parent, name)
      if (!stats) return undefined
      if (!stats.isFile() && !stats.isDirectory()) throw new GuardedFsError('notRegular', 'Only regular files and directories are readable')
      return stats
    })
  }

  /** Path metadata of the final component without following it (so a symlink can be rejected by the caller). */
  lstat(path: string): BigIntStats | undefined {
    return this.walk(path, (parent, name) => {
      try { return lstatSync(`/proc/self/fd/${parent}/${name}`, { bigint: true }) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
    })
  }

  /** The version token of an existing regular file. */
  version(path: string): string | undefined {
    const stats = this.stat(path)
    if (!stats?.isFile()) return undefined
    return versionOf(stats)
  }

  /** Reads a whole regular file, bounded; a file over the bound is refused rather than truncated. */
  readText(path: string): string { return this.readBytes(path).toString('utf8') }

  /** Reads a whole regular file as bytes, bounded; a file over the bound is refused rather than truncated. */
  readBytes(path: string, maxBytes = this.limits.maxReadBytes): Buffer {
    return this.walk(path, (parent, name) => {
      const fd = this.at(parent, name, READ_FILE)
      try {
        const stats = fstatSync(fd, { bigint: true })
        if (!stats.isFile()) throw new GuardedFsError('notRegular', 'Only regular files are readable')
        // v1 refuses multi-linked files: a hardlink can name an inode that is also reachable outside.
        if (stats.nlink > 1n) throw new GuardedFsError('outside', 'Hardlinked file refused')
        if (stats.size > BigInt(maxBytes)) throw new GuardedFsError('tooLarge', `File exceeds ${maxBytes} bytes`)
        const buffer = Buffer.alloc(Number(stats.size))
        let offset = 0
        for (;;) {
          const read = readSync(fd, buffer, offset, buffer.length - offset, offset)
          if (read <= 0) break
          offset += read
        }
        if (offset !== buffer.length) throw new GuardedFsError('io', 'Short read')
        return buffer
      } finally { closeSync(fd) }
    })
  }

  /** Lists a directory's direct entry names, bounded. */
  list(path: string): string[] {
    return this.walk(path, (parent, name) => {
      const fd = this.at(parent, name, DIRECTORY)
      const directory = opendirSync(`/proc/self/fd/${fd}`)
      try {
        const entries: string[] = []
        for (;;) {
          const entry = directory.readSync()
          if (entry === null) break
          entries.push(entry.name)
          // Abort as soon as the bound is crossed: never materialize an unbounded listing.
          if (entries.length > this.limits.maxListEntries) throw new GuardedFsError('limit', `Directory has more than ${this.limits.maxListEntries} entries`)
        }
        // A code-unit comparison, not the default sort and not locale-dependent.
        return entries.sort((left, right) => left < right ? -1 : left > right ? 1 : 0)
      } finally { directory.closeSync(); closeSync(fd) }
    })
  }

  /** Creates a directory relative to its validated parent. */
  mkdir(path: string): void {
    this.walk(path, (parent, name) => { mkdirSync(`/proc/self/fd/${parent}/${name}`) })
  }

  /** Removes a regular file relative to its validated parent. */
  unlink(path: string): void {
    this.walk(path, (parent, name) => { unlinkSync(`/proc/self/fd/${parent}/${name}`) })
  }

  /**
   * Writes a whole file: a validated parent, a temporary file in that parent, fsync, then a
   * no-replace link for a create or a rename for an update. An error before publication
   * leaves the target untouched; a rename that succeeded is committed.
   */
  async write(path: string, content: string | Uint8Array, intent?: GuardedWriteIntent): Promise<{ operation: 'create' | 'update'; version: string }> {
    const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content)
    if (data.length > this.limits.maxWriteBytes) throw new GuardedFsError('limit', `Write exceeds ${this.limits.maxWriteBytes} bytes`)
    return this.locked(this.lockKey(path), () => this.walk(path, (parent, name) => {
      const existing = this.statAt(parent, name)
      if (existing && !existing.isFile()) throw new GuardedFsError('notRegular', 'Only a regular file can be replaced')
      if (existing && existing.nlink > 1n) throw new GuardedFsError('outside', 'Hardlinked file refused')
      if (intent?.kind === 'createIfAbsent' && existing) throw new GuardedFsError('exists', 'The target already exists')
      if (intent?.kind === 'replaceIfVersion' && (!existing || versionOf(existing) !== intent.version))
        throw new GuardedFsError('staleVersion', 'The target changed since it was read')
      const temporary = temporaryName(name)
      const tempFd = this.at(parent, temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600)
      try {
        let written = 0
        while (written < data.length) written += writeSync(tempFd, data, written, data.length - written)
        fsyncSync(tempFd)
        // Match DSH: preserve the rwx bits only, never setuid/setgid/sticky.
        if (existing) fchmodSync(tempFd, Number(existing.mode & 0o777n))
        closeSync(tempFd)
        if (intent?.kind === 'createIfAbsent') {
          linkSync(`/proc/self/fd/${parent}/${temporary}`, `/proc/self/fd/${parent}/${name}`)
          unlinkSync(`/proc/self/fd/${parent}/${temporary}`)
        } else {
          renameSync(`/proc/self/fd/${parent}/${temporary}`, `/proc/self/fd/${parent}/${name}`)
        }
      } catch (error) {
        try { closeSync(tempFd) } catch { /* already closed */ }
        try { unlinkSync(`/proc/self/fd/${parent}/${temporary}`) } catch { /* already gone */ }
        throw error
      }
      const after = this.statAt(parent, name)
      if (!after) throw new GuardedFsError('io', 'The written target disappeared')
      return { operation: existing ? 'update' as const : 'create' as const, version: versionOf(after) }
    }))
  }

  /**
   * Replaces the single (or every) exact match of `oldString`, bounded and atomic.
   * The version check and the publication are serialized by this backend's lock.
   */
  async edit(path: string, oldString: string, newString: string, replaceAll = false, expected?: string):
    Promise<{ before: string; after: string; version: string }> {
    if (oldString === '') throw new GuardedFsError('invalidPath', 'old_string must not be empty')
    return this.locked(this.lockKey(path), async () => {
      const before = this.readText(path)
      const matches = before.split(oldString).length - 1
      if (matches === 0) throw new GuardedFsError('noMatch', 'old_string was not found')
      if (matches > 1 && !replaceAll) throw new GuardedFsError('ambiguousEdit', `old_string matched ${matches} times`)
      const after = replaceAll ? before.split(oldString).join(newString) : before.replace(oldString, () => newString)
      const written = await this.writeLocked(path, after, expected)
      return { before, after, version: written.version }
    })
  }

  /** Write without taking the lock again (the caller already holds it). */
  private async writeLocked(path: string, content: string, expected?: string): Promise<{ operation: 'create' | 'update'; version: string }> {
    return this.walk(path, (parent, name) => {
      const existing = this.statAt(parent, name)
      if (!existing?.isFile()) throw new GuardedFsError('notRegular', 'The edit target must be an existing regular file')
      if (existing.nlink > 1n) throw new GuardedFsError('outside', 'Hardlinked file refused')
      if (expected !== undefined && versionOf(existing) !== expected) throw new GuardedFsError('staleVersion', 'The target changed since it was read')
      const temporary = temporaryName(name)
      const tempFd = this.at(parent, temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600)
      try {
        const data = Buffer.from(content, 'utf8')
        if (data.length > this.limits.maxWriteBytes) throw new GuardedFsError('limit', `Write exceeds ${this.limits.maxWriteBytes} bytes`)
        let written = 0
        while (written < data.length) written += writeSync(tempFd, data, written, data.length - written)
        fsyncSync(tempFd)
        fchmodSync(tempFd, Number(existing.mode & 0o777n))
        closeSync(tempFd)
        renameSync(`/proc/self/fd/${parent}/${temporary}`, `/proc/self/fd/${parent}/${name}`)
      } catch (error) {
        try { closeSync(tempFd) } catch { /* already closed */ }
        try { unlinkSync(`/proc/self/fd/${parent}/${temporary}`) } catch { /* already gone */ }
        throw error
      }
      const after = this.statAt(parent, name)
      return { operation: 'update' as const, version: versionOf(after!) }
    })
  }
}
