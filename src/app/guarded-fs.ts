/**
 * The containment core of the guarded Worker filesystem: every path is walked from one
 * anchored directory fd, one component at a time, with `O_NOFOLLOW`, and every operation
 * runs on the opened fd or on a name relative to a held parent fd.
 *
 * This is a policy boundary in trusted host code, not an OS sandbox: the Worker's
 * unrestricted shell remains a separate authority path, and the version guard is bounded
 * to operations serialized by this backend.
 */
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, opendirSync, readFileSync,
  readlinkSync, readSync, renameSync, unlinkSync, writeSync, type BigIntStats } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** Fixed refusal codes the adapter maps to FsError codes. */
export type GuardedFsCode = 'outside' | 'traversal' | 'invalidPath' | 'notRegular' | 'tooLarge' | 'staleVersion' | 'ambiguousEdit'
  | 'noMatch' | 'exists' | 'limit' | 'io'

/** A fixed-form refusal carrying one of the closed codes above. */
export class GuardedFsError extends Error {
  constructor(readonly code: GuardedFsCode, message: string) { super(message) }
}

/**
 * A publication that succeeded but whose follow-up metadata read failed. The target is
 * already committed; callers must not treat this as a pre-commit failure or retry blindly.
 */
export class GuardedCommitError extends GuardedFsError {
  readonly committed = true
  constructor(message: string, readonly cause?: unknown) { super('io', message) }
}

/** Test seams for the commit and read-stability branches; production passes none. */
export interface GuardedHooks {
  /** Runs immediately after a publication commits, before its metadata is read back. */
  afterPublish?: () => void
  /** Runs after the first fstat of a read, before the bytes are read. */
  afterFirstStat?: () => void
}

/** Enforceable limits; elapsed time is deliberately not one of them. */
export interface GuardedLimits {
  maxReadBytes: number
  maxWriteBytes: number
  maxPathComponents: number
  maxListEntries: number
}

/** One decoded `/proc/self/mountinfo` row. */
export interface MountEntry { mountPoint: string; fsType: string; source: string }

/** Parses mountinfo, decoding its octal escapes (`\040` space, `\011` tab, `\012` newline, `\134` backslash). */
export function parseMountInfo(text: string): MountEntry[] {
  const decode = (value: string): string => value.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8)))
  return text.split('\n').filter(Boolean).flatMap(line => {
    const [left, right] = line.split(' - ')
    if (!left || !right) return []
    const mountPoint = left.split(' ')[4]
    const [fsType, source] = right.split(' ')
    return mountPoint === undefined ? [] : [{ mountPoint: decode(mountPoint), fsType: fsType ?? '', source: decode(source ?? '') }]
  })
}

/**
 * The first mount point on the path from `stateDirectory` to `assignmentDirectory`
 * (the Assignment itself included) or inside it, or undefined. The state directory mount
 * is the anchor and is allowed; every other crossing is refused. Comparison is by path
 * components, never by string prefix.
 */
export function mountBoundary(mountInfo: string, stateDirectory: string, assignmentDirectory: string): string | undefined {
  const state = resolve(stateDirectory), assignment = resolve(assignmentDirectory)
  return parseMountInfo(mountInfo).map(entry => resolve(entry.mountPoint))
    .find(point => point !== state && point.startsWith(`${state}${sep}`)
      && (point === assignment || point.startsWith(`${assignment}${sep}`) || assignment.startsWith(`${point}${sep}`)))
}

export const DEFAULT_LIMITS: GuardedLimits = { maxReadBytes: 8 * 1024 * 1024, maxWriteBytes: 8 * 1024 * 1024, maxPathComponents: 256, maxListEntries: 10_000 }

/** What a write asks about the target's prior state. */
export type GuardedWriteIntent = { kind: 'createIfAbsent' } | { kind: 'replaceIfVersion'; version: string }

/** Whether an untyped value is exactly one of the two intents, with a well-formed version. */
export function isWriteIntent(value: unknown): value is GuardedWriteIntent {
  if (typeof value !== 'object' || value === null) return false
  const keys = Object.keys(value)
  if ((value as { kind?: unknown }).kind === 'createIfAbsent') return keys.length === 1
  const version = (value as { version?: unknown }).version
  return (value as { kind?: unknown }).kind === 'replaceIfVersion' && keys.length === 2
    && typeof version === 'string' && /^\d+:\d+:\d+:\d+:\d+$/.test(version)
}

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
 * The host-owned state directory, opened and checked once at startup. Everything below it
 * is opened relative to this fd, so a later swap of the path cannot redirect the walk.
 */
export class TrustedAnchor {
  private closed = false
  private constructor(private readonly fd: number, readonly directory: string, readonly canonicalDirectory: string) {}

  /** Opens `directory` without following its final symlink and requires this user's private directory. */
  static open(directory: string): TrustedAnchor {
    const resolved = resolve(directory)
    const fd = openSync(resolved, DIRECTORY)
    try {
      const info = fstatSync(fd, { bigint: true })
      if (!info.isDirectory()) throw new GuardedFsError('notRegular', `${resolved} is not a directory`)
      if (typeof process.getuid === 'function' && Number(info.uid) !== process.getuid())
        throw new GuardedFsError('outside', `${resolved} is not owned by this user`)
      // The frozen contract names exactly 0700: 0500 or 0600 are also refused.
      if ((Number(info.mode) & 0o777) !== 0o700) throw new GuardedFsError('outside', `${resolved} must be a 0700 directory`)
      return new TrustedAnchor(fd, resolved, readlinkSync(`/proc/self/fd/${fd}`))
    } catch (error) { closeSync(fd); throw error }
  }
  /** A private duplicate of the anchor fd for one consumer. */
  duplicate(): number {
    if (this.closed) throw new GuardedFsError('io', 'The trusted anchor is closed')
    return openSync(`/proc/self/fd/${this.fd}`, constants.O_RDONLY | constants.O_DIRECTORY)
  }
  close(): void { if (!this.closed) { this.closed = true; closeSync(this.fd) } }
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
    private readonly directory: string, private readonly device: bigint, private readonly hooks: GuardedHooks) {}

  /**
   * Opens `assignmentDirectory` as the anchor by walking from the host-owned
   * `stateDirectory`: the state directory must be this user's private `0700` directory,
   * the Assignment must lie below it, every component is opened `O_NOFOLLOW`, and a
   * nested mount inside the Assignment is refused.
   */
  static open(anchor: TrustedAnchor, assignmentDirectory: string, limits: GuardedLimits = DEFAULT_LIMITS,
    hooks: GuardedHooks = {}): GuardedRoot {
    const assignment = resolve(assignmentDirectory)
    const below = relative(anchor.directory, assignment)
    if (below === '' || below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below))
      throw new GuardedFsError('outside', `Assignment ${assignment} is not below the trusted anchor`)
    let directory = anchor.duplicate()
    try {
      const trustedDevice = fstatSync(directory, { bigint: true }).dev
      const canonicalAssignment = resolve(anchor.canonicalDirectory, below)
      const crossed = mountBoundary(readFileSync('/proc/self/mountinfo', 'utf8'), anchor.canonicalDirectory, canonicalAssignment)
      if (crossed) throw new GuardedFsError('outside', `Mount boundary on the way to the Assignment: ${crossed}`)
      // Every component stays on the trusted anchor's device: a mount anywhere below it
      // would change the device (a same-device bind is caught by mountinfo above).
      for (const part of below.split(sep).filter(Boolean)) {
        const next = openSync(`/proc/self/fd/${directory}/${part}`, DIRECTORY)
        if (fstatSync(next, { bigint: true }).dev !== trustedDevice) {
          closeSync(next)
          throw new GuardedFsError('outside', `Mount boundary crossed at ${part}`)
        }
        closeSync(directory)
        directory = next
      }
      const anchorFd = directory
      directory = -1
      return new GuardedRoot(anchorFd, limits, assignment, trustedDevice, hooks)
    } finally {
      if (directory >= 0) closeSync(directory)
    }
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
    const path = `/proc/self/fd/${directory}/${name}`
    try { return openSync(path, flags, mode) } catch (error) {
      // A symlink component surfaces as ELOOP or (with O_DIRECTORY) ENOTDIR: classify it
      // as a containment refusal, not as a generic errno.
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        try {
          if (lstatSync(path).isSymbolicLink()) throw new GuardedFsError('outside', `Symlink component refused: ${name}`)
        } catch (inner) { if (inner instanceof GuardedFsError) throw inner }
      }
      throw error
    }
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
        if (fstatSync(next, { bigint: true }).dev !== this.device) {
          closeSync(next)
          throw new GuardedFsError('outside', `Mount boundary crossed at ${part}`)
        }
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
    try {
      const stats = fstatSync(fd, { bigint: true })
      if (stats.dev !== this.device) throw new GuardedFsError('outside', 'Mount boundary crossed at the target')
      return stats
    } finally { closeSync(fd) }
  }

  /** The validated components of a model path, without touching the filesystem. */
  parts(path: string): string[] { return components(path, this.limits.maxPathComponents) }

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

  /** The size of an existing regular file, read from an opened fd without reading the file. */
  measure(path: string, maxBytes = this.limits.maxReadBytes): number | undefined {
    return this.walk(path, (parent, name) => {
      let fd: number
      try { fd = this.at(parent, name, READ_FILE) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
      try {
        const stats = fstatSync(fd, { bigint: true })
        if (!stats.isFile()) throw new GuardedFsError('notRegular', 'Only regular files are readable')
        if (stats.nlink > 1n) throw new GuardedFsError('outside', 'Hardlinked file refused')
        if (stats.size > BigInt(maxBytes)) throw new GuardedFsError('tooLarge', `File exceeds ${maxBytes} bytes`)
        return Number(stats.size)
      } finally { closeSync(fd) }
    })
  }

  /** The version token of an existing regular file. */
  version(path: string): string | undefined {
    const stats = this.stat(path)
    if (!stats?.isFile()) return undefined
    return versionOf(stats)
  }

  /** Opens a regular file inside the root and returns its fd and first fstat, or throws. */
  private openRead(path: string, maxBytes: number): { fd: number; stats: BigIntStats } {
    return this.walk(path, (parent, name) => {
      const fd = this.at(parent, name, READ_FILE)
      try {
        const stats = fstatSync(fd, { bigint: true })
        this.hooks.afterFirstStat?.()
        if (!stats.isFile()) throw new GuardedFsError('notRegular', 'Only regular files are readable')
        // v1 refuses multi-linked files: a hardlink can name an inode that is also reachable outside.
        if (stats.nlink > 1n) throw new GuardedFsError('outside', 'Hardlinked file refused')
        if (stats.size > BigInt(maxBytes)) throw new GuardedFsError('tooLarge', `File exceeds ${maxBytes} bytes`)
        return { fd, stats }
      } catch (error) { closeSync(fd); throw error }
    })
  }

  /** Reads the prepared fd fully and checks that it did not change; the caller owns the fd and the release. */
  private completeRead(fd: number, stats: BigIntStats): Buffer {
    const buffer = Buffer.alloc(Number(stats.size))
    let offset = 0
    for (;;) {
      const read = readSync(fd, buffer, offset, buffer.length - offset, offset)
      if (read <= 0) break
      offset += read
    }
    if (offset !== buffer.length) throw new GuardedFsError('io', 'Short read')
    // A writer that changed the file after the size was read would otherwise yield a
    // silently truncated snapshot: compare the identity before returning it.
    const after = fstatSync(fd, { bigint: true })
    if (versionOf(after) !== versionOf(stats)) throw new GuardedFsError('io', 'The file changed during the read')
    return buffer
  }

  /**
   * Reads a whole regular file synchronously. The optional reservation is taken from the
   * opened fd's size before the buffer is allocated, and released on failure.
   */
  readBounded(path: string, maxBytes = this.limits.maxReadBytes, reserve?: (bytes: number) => () => void):
    { data: Buffer; release: () => void } {
    const { fd, stats } = this.openRead(path, maxBytes)
    let release: (() => void) | undefined
    try {
      release = reserve?.(Number(stats.size))
      return { data: this.completeRead(fd, stats), release: release ?? (() => {}) }
    } catch (error) {
      release?.()
      throw error
    } finally { closeSync(fd) }
  }

  /**
   * The asynchronous form used by the adapter: the reservation may wait for budget, and it
   * is still taken before the buffer is allocated.
   */
  async readBoundedAsync(path: string, maxBytes = this.limits.maxReadBytes, reserve?: (bytes: number) => Promise<() => void>):
    Promise<{ data: Buffer; release: () => void }> {
    const { fd, stats } = this.openRead(path, maxBytes)
    let release: (() => void) | undefined
    try {
      release = reserve === undefined ? undefined : await reserve(Number(stats.size))
      return { data: this.completeRead(fd, stats), release: release ?? (() => {}) }
    } catch (error) {
      release?.()
      throw error
    } finally { closeSync(fd) }
  }

  /** Reads a whole regular file as text, bounded; the reservation is released before returning. */
  readText(path: string, reserve?: (bytes: number) => () => void): string {
    const { data, release } = this.readBounded(path, this.limits.maxReadBytes, reserve)
    try { return data.toString('utf8') } finally { release() }
  }

  /** Reads a whole regular file as bytes, bounded; a file over the bound is refused rather than truncated. */
  readBytes(path: string, maxBytes = this.limits.maxReadBytes): Buffer {
    const { data, release } = this.readBounded(path, maxBytes)
    release()
    return data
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
  async write(path: string, content: string | Uint8Array, intent: GuardedWriteIntent): Promise<{ operation: 'create' | 'update'; version: string }> {
    // The type requires it; the runtime check keeps a JavaScript caller honest too, and
    // rejects null or an unknown shape, which would otherwise skip both guards.
    if (!isWriteIntent(intent)) throw new GuardedFsError('invalidPath', 'A valid write intent is required')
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
      } catch (error) {
        try { closeSync(tempFd) } catch { /* already closed */ }
        try { unlinkSync(`/proc/self/fd/${parent}/${temporary}`) } catch { /* already gone */ }
        throw error
      }
      // Publication is the commit point. A failure before it leaves the target untouched;
      // after it, cleanup and metadata errors must not read as "nothing happened".
      try {
        if (intent?.kind === 'createIfAbsent') {
          linkSync(`/proc/self/fd/${parent}/${temporary}`, `/proc/self/fd/${parent}/${name}`)
          try { unlinkSync(`/proc/self/fd/${parent}/${temporary}`) } catch { /* committed; a leftover staging name is harmless */ }
        } else {
          renameSync(`/proc/self/fd/${parent}/${temporary}`, `/proc/self/fd/${parent}/${name}`)
        }
      } catch (error) {
        try { unlinkSync(`/proc/self/fd/${parent}/${temporary}`) } catch { /* already gone */ }
        throw error
      }
      this.hooks.afterPublish?.()
      let after: BigIntStats | undefined
      try { after = this.statAt(parent, name) } catch (error) {
        throw new GuardedCommitError(`Published ${name} but could not read it back`, error)
      }
      if (!after) throw new GuardedCommitError(`Published ${name} but it is no longer readable`)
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
    const data = Buffer.from(content, 'utf8')
    if (data.length > this.limits.maxWriteBytes) throw new GuardedFsError('limit', `Write exceeds ${this.limits.maxWriteBytes} bytes`)
    return this.walk(path, (parent, name) => {
      const existing = this.statAt(parent, name)
      if (!existing?.isFile()) throw new GuardedFsError('notRegular', 'The edit target must be an existing regular file')
      if (existing.nlink > 1n) throw new GuardedFsError('outside', 'Hardlinked file refused')
      if (expected !== undefined && versionOf(existing) !== expected) throw new GuardedFsError('staleVersion', 'The target changed since it was read')
      const temporary = temporaryName(name)
      const tempFd = this.at(parent, temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600)
      try {
        let written = 0
        while (written < data.length) written += writeSync(tempFd, data, written, data.length - written)
        fsyncSync(tempFd)
        fchmodSync(tempFd, Number(existing.mode & 0o777n))
        closeSync(tempFd)
      } catch (error) {
        try { closeSync(tempFd) } catch { /* already closed */ }
        try { unlinkSync(`/proc/self/fd/${parent}/${temporary}`) } catch { /* already gone */ }
        throw error
      }
      try { renameSync(`/proc/self/fd/${parent}/${temporary}`, `/proc/self/fd/${parent}/${name}`) } catch (error) {
        try { unlinkSync(`/proc/self/fd/${parent}/${temporary}`) } catch { /* already gone */ }
        throw error
      }
      this.hooks.afterPublish?.()
      let after: BigIntStats | undefined
      try { after = this.statAt(parent, name) } catch (error) {
        throw new GuardedCommitError(`Published ${name} but could not read it back`, error)
      }
      if (!after) throw new GuardedCommitError(`Published ${name} but it is no longer readable`)
      return { operation: 'update' as const, version: versionOf(after) }
    })
  }

}
