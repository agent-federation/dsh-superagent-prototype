/**
 * DSH `FileSystem` adapter over `GuardedRoot`.
 *
 * It serves the methods the v1 Worker tools actually call (`read`, `write`, `edit`) and
 * refuses the rest of the surface with a fixed `FS_IO_ERROR`, because the corresponding
 * tools (`read_image`, search, patch, move, delete) are outside the v1 surface.
 *
 * The adapter exposes an immutable identity so host code can check that a branded adapter
 * belongs to one Assignment and Worker Session, not merely that some guarded adapter exists.
 */
import { resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { FileSystem, FsError, FsTargetKey, FsVersion, fsErrorFromErrno } from '@deepseek-ai/dsh-fs'
import type { FsDirEntry, FsEditOutcome, FsEditRequest, FsInfo, FsMoveOutcome, FsPathInfo, FsTarget, FsWriteIntent,
  FsWriteOutcome } from '@deepseek-ai/dsh-fs'
import { GuardedFsError, GuardedRoot, versionOf, type GuardedWriteIntent } from './guarded-fs.ts'

/** Brand only this adapter sets; the authoritative check is the private instance registry below. */
export const GUARDED_FS = Symbol('dsh-superagent.guarded-fs')

/**
 * Instances created by this module's constructor. A copied brand and identity cannot join it,
 * so `assertAdapterFor` proves registration, not merely knowledge of public values.
 */
const GUARDED_INSTANCES = new WeakSet<object>()

/** What an adapter is bound to. Anchor id is minted by the host when the trusted anchor opens. */
export interface GuardedAdapterIdentity {
  anchorId: string
  ticketId: string
  assignmentId: string
  generation: number
  workerSessionId: string
}

/** The five identity fields, in the order they are checked. */
const IDENTITY_FIELDS = ['anchorId', 'ticketId', 'assignmentId', 'generation', 'workerSessionId'] as const

/**
 * Refuses unless `fs` is a guarded adapter bound to exactly `expected`. A missing brand,
 * a missing identity and each individual field mismatch are refused; all five fields are
 * compared.
 */
export function assertAdapterFor(fs: unknown, expected: GuardedAdapterIdentity): void {
  const candidate = fs as { [GUARDED_FS]?: unknown; identity?: Partial<GuardedAdapterIdentity> } | undefined
  if (candidate === undefined || candidate === null || !GUARDED_INSTANCES.has(candidate as object))
    throw new Error('The filesystem is not a guarded Worker filesystem')
  const identity = candidate.identity
  if (identity === undefined) throw new Error('The guarded filesystem has no identity')
  for (const field of IDENTITY_FIELDS) {
    if (identity[field] !== expected[field]) throw new Error(`The guarded filesystem belongs to another ${field}`)
  }
}

interface Waiter { attempt: () => void; signal?: AbortSignal; onAbort?: () => void }

/** Aggregate bound on memory and concurrency of buffered reads; reservations wait, they do not fail. */
export class BufferBudget {
  private used = 0
  private active = 0
  private readonly waiters: Waiter[] = []
  constructor(readonly maxBytes: number, readonly maxConcurrent: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('maxBufferedReadBytes must be a positive integer')
    if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent <= 0) throw new Error('maxConcurrentBufferedReads must be a positive integer')
  }
  private fits(bytes: number): boolean { return this.active < this.maxConcurrent && this.used + bytes <= this.maxBytes }
  /**
   * Reserves `bytes` once both the byte budget and the concurrency slot are free. A request
   * larger than the whole budget is refused at once; waiters can be aborted. The returned
   * function releases exactly once and wakes every waiter to re-check.
   */
  async reserve(bytes: number, signal?: AbortSignal): Promise<() => void> {
    if (bytes > this.maxBytes) throw new FsError(`A ${bytes}-byte read exceeds the ${this.maxBytes}-byte budget`, 'FS_TOO_LARGE')
    if (signal?.aborted) throw new FsError('The operation was aborted', 'FS_ABORTED')
    while (!this.fits(bytes)) {
      await new Promise<void>((resolveWait, rejectWait) => {
        const waiter: Waiter = { attempt: resolveWait, ...signal === undefined ? {} : { signal } }
        if (signal !== undefined) {
          waiter.onAbort = () => {
            const index = this.waiters.indexOf(waiter)
            if (index >= 0) this.waiters.splice(index, 1)
            rejectWait(new FsError('The operation was aborted', 'FS_ABORTED'))
          }
          signal.addEventListener('abort', waiter.onAbort, { once: true })
        }
        this.waiters.push(waiter)
      })
    }
    this.active += 1
    this.used += bytes
    let released = false
    return () => {
      if (released) return
      released = true
      this.active -= 1
      this.used -= bytes
      // Wake all: each re-checks; waking one could starve another that also fits.
      for (const waiter of this.waiters.splice(0)) {
        if (waiter.signal !== undefined && waiter.onAbort !== undefined) waiter.signal.removeEventListener('abort', waiter.onAbort)
        waiter.attempt()
      }
    }
  }
  get inUse(): number { return this.used }
  get inFlight(): number { return this.active }
}

/** Maps the containment refusals to the closed DSH error-code list. */
const CODE: Record<GuardedFsError['code'], ConstructorParameters<typeof FsError>[1]> = {
  outside: 'FS_PERMISSION_DENIED',
  traversal: 'FS_PERMISSION_DENIED',
  invalidPath: 'FS_NOT_FOUND',
  notRegular: 'FS_NOT_REGULAR_FILE',
  tooLarge: 'FS_TOO_LARGE',
  staleVersion: 'FS_STALE_VERSION',
  ambiguousEdit: 'FS_AMBIGUOUS_EDIT',
  noMatch: 'FS_EDIT_NOT_FOUND',
  exists: 'FS_NOT_OBSERVED',
  limit: 'FS_TOO_LARGE',
  io: 'FS_IO_ERROR',
}

/** The first bytes checked for text-ness on reads, as DSH does. */
const BINARY_SAMPLE = 8192
const normalize = (text: string): string => text.replaceAll('\r\n', '\n')
const restore = (text: string, crlf: boolean): string => crlf ? text.replaceAll('\n', '\r\n') : text

/** Decodes DSH text: NUL rules and fatal UTF-8; reports whether the file stores CRLF endings. */
function decodeText(bytes: Buffer, mutation = false): { text: string; crlf: boolean } {
  const sample = mutation ? bytes : bytes.subarray(0, BINARY_SAMPLE)
  if (sample.includes(0)) throw new FsError('The file is not text (NUL byte)', 'FS_NOT_TEXT')
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { throw new FsError('The file is not valid UTF-8', 'FS_NOT_TEXT') }
  return { text, crlf: text.includes('\r\n') }
}

/** Options the provisioning code supplies. */
export interface GuardedAdapterOptions {
  root: GuardedRoot
  identity: GuardedAdapterIdentity
  /** Aggregate buffered-read budget; defaults to 16 MiB. */
  maxBufferedReadBytes?: number
  /** Concurrent buffered reads; defaults to 4. */
  maxConcurrentBufferedReads?: number
}

/** DSH filesystem backed by one Assignment's guarded root. */
export class GuardedFileSystem extends FileSystem {
  declare readonly [GUARDED_FS]: true
  private readonly root: GuardedRoot
  private readonly boundIdentity: GuardedAdapterIdentity
  private readonly budget: BufferBudget
  private readonly locks = new Map<string, Promise<unknown>>()
  constructor(ctx: Context, options: GuardedAdapterOptions) {
    super(ctx)
    this.root = options.root
    this.boundIdentity = Object.freeze({ ...options.identity })
    this.budget = new BufferBudget(options.maxBufferedReadBytes ?? 16 * 1024 * 1024, options.maxConcurrentBufferedReads ?? 4)
    Object.defineProperty(this, GUARDED_FS, { value: true, writable: false, enumerable: false, configurable: false })
    GUARDED_INSTANCES.add(this)
  }
  /** The immutable Assignment and Worker Session identity this adapter is bound to. */
  get identity(): GuardedAdapterIdentity { return this.boundIdentity }

  /** The in-root path of a target this adapter produced. */
  private relativeOf(target: FsTarget): string {
    const root = resolve(this.root.root)
    const path = resolve(target.displayPath)
    if (path === root) return '.'
    if (!path.startsWith(`${root}${sep}`)) throw new FsError('The target is outside the guarded root', 'FS_PERMISSION_DENIED')
    return path.slice(root.length + 1)
  }

  /** Serializes the adapter's own operations on one in-root path. */
  private async locked<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>(resolveGate => { release = resolveGate })
    const tail = previous.then(() => gate, () => gate)
    this.locks.set(key, tail)
    try { await previous.catch(() => {}); return await run() } finally {
      release()
      if (this.locks.get(key) === tail) this.locks.delete(key)
    }
  }

  private aborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw new FsError('The operation was aborted', 'FS_ABORTED')
  }

  /** Maps containment refusals and raw errno failures to typed `FsError`s. */
  private failure(error: unknown, path: string): Error {
    if (error instanceof GuardedFsError) return new FsError(error.message, CODE[error.code], { cause: error })
    if (error instanceof FsError) return error
    return fsErrorFromErrno('access', path, error) as Error
  }
  private async guarded<T>(run: () => Promise<T> | T, path = 'the guarded root'): Promise<T> {
    try { return await run() } catch (error) { throw this.failure(error, path) }
  }
  private guardedSync<T>(run: () => T, path = 'the guarded root'): T {
    try { return run() } catch (error) { throw this.failure(error, path) }
  }

  async resolve(path: string, options?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    this.aborted(options?.signal)
    if (options?.cwd !== undefined && resolve(options.cwd) !== resolve(this.root.root))
      throw new FsError('The working directory is outside the guarded root', 'FS_PERMISSION_DENIED')
    const cleaned = path.length > 1 ? path.replace(/\/+$/, '') : path
    const parts = this.guardedSync(() => this.root.parts(cleaned))
    const normalized = parts.join('/')
    // The root itself is already verified at open; only an existing prefix can hold a symlink.
    if (normalized !== '') {
      const existing = this.guardedSync(() => this.root.lstat(normalized), cleaned)
      if (existing?.isSymbolicLink()) throw new FsError('Symbolic links are not followed', 'FS_PERMISSION_DENIED')
    }
    const displayPath = normalized === '' ? this.root.root : `${this.root.root}${sep}${normalized}`
    const { anchorId, ticketId, assignmentId, generation } = this.boundIdentity
    return { targetKey: FsTargetKey(`guarded:${anchorId}:${ticketId}:${assignmentId}:${generation}:${normalized}`), displayPath }
  }

  // `processPath`, `fileUrl` and `contains` are pure derivations the abstract contract
  // requires; they read no file and add no authority.
  processPath(target: FsTarget): string { return target.displayPath }

  fileUrl(target: FsTarget): string { return pathToFileURL(target.displayPath).href }

  contains(parent: FsTarget, child: FsTarget): boolean {
    const root = resolve(parent.displayPath), candidate = resolve(child.displayPath)
    return candidate === root || candidate.startsWith(`${root}${sep}`)
  }

  async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    this.aborted(signal)
    const relative = this.relativeOf(target)
    return this.guardedSync(() => {
      const stats = this.root.stat(relative)
      if (stats === undefined) return undefined
      return { version: FsVersion(versionOf(stats)), type: stats.isFile() ? 'file' as const : stats.isDirectory() ? 'directory' as const : 'other' as const,
        ...stats.isFile() ? { size: Number(stats.size) } : {} }
    }, relative)
  }

  async lstat(..._args: unknown[]): Promise<FsPathInfo | undefined> { return this.unsupported('lstat') }

  /** Reads a whole text file through the budget, validating DSH text rules; the reservation is released before returning. */
  private async readVerified(relative: string, signal?: AbortSignal): Promise<{ text: string; crlf: boolean }> {
    const measured = this.guardedSync(() => this.root.measure(relative), relative)
    if (measured === undefined) throw new FsError(`cannot read "${relative}": not found`, 'FS_NOT_FOUND')
    const release = await this.budget.reserve(measured, signal)
    try {
      this.aborted(signal)
      const { data } = await this.root.readBoundedAsync(relative, measured, async () => () => {})
      return decodeText(data)
    } finally { release() }
  }

  async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    this.aborted(signal)
    const { text } = await this.guarded(() => this.readVerified(this.relativeOf(target), signal), this.relativeOf(target))
    return text
  }

  async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    this.aborted(signal)
    const relative = this.relativeOf(target)
    const adapter = this
    // The read and its reservation happen on the first consumption: an iterable that is
    // never iterated holds no budget. The whole file is validated before the first yield.
    return (async function* () {
      const measured = adapter.guardedSync(() => adapter.root.measure(relative), relative)
      if (measured === undefined) throw new FsError(`cannot read "${relative}": not found`, 'FS_NOT_FOUND')
      const release = await adapter.budget.reserve(measured, signal)
      try {
        // The abort may have arrived after the reservation, before any read.
        adapter.aborted(signal)
        let data: Buffer
        try { ({ data } = await adapter.root.readBoundedAsync(relative, measured, async () => () => {})) }
        catch (error) { throw adapter.failure(error, relative) }
        const { text } = decodeText(data)
        for (let offset = 0; offset < text.length; offset += 64 * 1024) {
          adapter.aborted(signal)
          yield text.slice(offset, offset + 64 * 1024)
        }
      } finally { release() }
    })()
  }

  async readBytes(..._args: unknown[]): Promise<Uint8Array> { return this.unsupported('readBytes') }

  async readByteRange(..._args: unknown[]): Promise<Uint8Array> { return this.unsupported('readByteRange') }

  async listDir(..._args: unknown[]): Promise<FsDirEntry[]> { return this.unsupported('listDir') }

  /** The best-effort LF basis for a write outcome: null when absent, binary or over the bound. */
  private async basis(relative: string, signal?: AbortSignal): Promise<string | null> {
    try { return normalize((await this.readVerified(relative, signal)).text) } catch { return null }
  }

  async writeText(target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal): Promise<FsWriteOutcome> {
    this.aborted(signal)
    if (content.includes('\0')) throw new FsError('A mutation may not write NUL content', 'FS_NOT_TEXT')
    const relative = this.relativeOf(target)
    return this.guarded(() => this.locked(relative, async () => {
      let intent: GuardedWriteIntent
      let before: string | null = null
      if (expected === undefined) {
        // DSH leaves the intent open for an unconditional create-or-overwrite. The stat and
        // the write are serialized here, so two concurrent callers both succeed.
        const stats = this.root.stat(relative)
        if (stats === undefined) intent = { kind: 'createIfAbsent' }
        else {
          if (!stats.isFile()) throw new FsError('The target is not a regular file', 'FS_NOT_REGULAR_FILE')
          intent = { kind: 'replaceIfVersion', version: versionOf(stats) }
          before = await this.basis(relative, signal)
        }
      } else if (expected.kind === 'createIfAbsent') intent = { kind: 'createIfAbsent' }
      else {
        intent = { kind: 'replaceIfVersion', version: String(expected.version) }
        before = await this.basis(relative, signal)
      }
      this.aborted(signal)
      const outcome = await this.root.write(relative, content, intent)
      return { operation: outcome.operation, version: FsVersion(outcome.version), before, after: content }
    }), relative)
  }

  async editText(target: FsTarget, edit: FsEditRequest, expected?: { version: FsVersion }, signal?: AbortSignal): Promise<FsEditOutcome> {
    this.aborted(signal)
    if (edit.oldString === '') throw new FsError('old_string must not be empty', 'FS_NOT_FOUND')
    const relative = this.relativeOf(target)
    return this.guarded(() => this.locked(relative, async () => {
      const { text, crlf } = await this.readVerified(relative, signal)
      const before = normalize(text)
      const oldString = normalize(edit.oldString), newString = normalize(edit.newString)
      const matches = before.split(oldString).length - 1
      if (matches === 0) throw new FsError('old_string was not found', 'FS_EDIT_NOT_FOUND')
      if (matches > 1 && !edit.replaceAll) throw new FsError(`old_string matched ${matches} times`, 'FS_AMBIGUOUS_EDIT')
      const after = edit.replaceAll ? before.split(oldString).join(newString) : before.replace(oldString, () => newString)
      const version = expected?.version ?? FsVersion(this.root.version(relative) ?? '')
      this.aborted(signal)
      const outcome = await this.root.write(relative, restore(after, crlf), { kind: 'replaceIfVersion', version: String(version) })
      return { version: FsVersion(outcome.version), before, after }
    }), relative)
  }

  async patchText(..._args: unknown[]): Promise<FsEditOutcome> { return this.unsupported('patchText') }

  async deleteFile(..._args: unknown[]): Promise<never> { return this.unsupported('deleteFile') }

  async moveFile(..._args: unknown[]): Promise<FsMoveOutcome> { return this.unsupported('moveFile') }

  private unsupported(name: string): never {
    throw new FsError(`${name} is not supported by the guarded filesystem`, 'FS_IO_ERROR')
  }
}
