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
import { FileSystem, FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import type { FsDirEntry, FsEditOutcome, FsEditRequest, FsInfo, FsMoveOutcome, FsPathInfo, FsTarget, FsWriteIntent,
  FsWriteOutcome } from '@deepseek-ai/dsh-fs'
import { GuardedFsError, GuardedRoot, versionOf, type GuardedWriteIntent } from './guarded-fs.ts'

/** Brand only this adapter sets; host code checks it together with the identity. */
export const GUARDED_FS = Symbol.for('dsh-superagent.guarded-fs')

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
  if (candidate === undefined || candidate === null || candidate[GUARDED_FS] !== true)
    throw new Error('The filesystem is not a guarded Worker filesystem')
  const identity = candidate.identity
  if (identity === undefined) throw new Error('The guarded filesystem has no identity')
  for (const field of IDENTITY_FIELDS) {
    if (identity[field] !== expected[field]) throw new Error(`The guarded filesystem belongs to another ${field}`)
  }
}

/** Aggregate bound on memory and concurrency of buffered reads; reservations wait, they do not fail. */
export class BufferBudget {
  private used = 0
  private active = 0
  private readonly waiters: (() => void)[] = []
  constructor(readonly maxBytes: number, readonly maxConcurrent: number) {}
  /**
   * Reserves `bytes` once both the byte budget and the concurrency slot are free. The
   * returned function releases exactly once and wakes the next waiter.
   */
  async reserve(bytes: number): Promise<() => void> {
    while (this.active >= this.maxConcurrent || this.used + bytes > this.maxBytes)
      await new Promise<void>(resolveWait => this.waiters.push(resolveWait))
    this.active += 1
    this.used += bytes
    let released = false
    return () => {
      if (released) return
      released = true
      this.active -= 1
      this.used -= bytes
      this.waiters.shift()?.()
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
  exists: 'FS_ALREADY_EXISTS',
  limit: 'FS_TOO_LARGE',
  io: 'FS_IO_ERROR',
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
  private readonly budget: BufferBudget
  private readonly boundIdentity: GuardedAdapterIdentity
  constructor(ctx: Context, private readonly options: GuardedAdapterOptions) {
    super(ctx)
    this.budget = new BufferBudget(options.maxBufferedReadBytes ?? 16 * 1024 * 1024, options.maxConcurrentBufferedReads ?? 4)
    // A frozen copy: a caller cannot mutate the identity the host check reads later.
    this.boundIdentity = Object.freeze({ ...options.identity })
    Object.defineProperty(this, GUARDED_FS, { value: true, writable: false, enumerable: false, configurable: false })
  }
  /** The immutable Assignment and Worker Session identity this adapter is bound to. */
  get identity(): GuardedAdapterIdentity { return this.boundIdentity }

  /** The in-root path of a target this adapter produced. */
  private relativeOf(target: FsTarget): string {
    const root = resolve(this.options.root.root)
    const path = resolve(target.displayPath)
    if (path === root) return '.'
    if (!path.startsWith(`${root}${sep}`)) throw new FsError('The target is outside the guarded root', 'FS_PERMISSION_DENIED')
    return path.slice(root.length + 1)
  }

  /** Runs one operation, mapping a containment refusal to its DSH code. */
  private async guarded<T>(run: () => Promise<T> | T): Promise<T> {
    try { return await run() } catch (error) {
      if (error instanceof GuardedFsError) throw new FsError(error.message, CODE[error.code])
      throw error
    }
  }
  private guardedSync<T>(run: () => T): T {
    try { return run() } catch (error) {
      if (error instanceof GuardedFsError) throw new FsError(error.message, CODE[error.code])
      throw error
    }
  }

  async resolve(path: string, options?: { cwd?: string; signal?: AbortSignal }): Promise<FsTarget> {
    if (options?.cwd !== undefined && resolve(options.cwd) !== resolve(this.options.root.root))
      throw new FsError('The working directory is outside the guarded root', 'FS_PERMISSION_DENIED')
    const parts = this.guardedSync(() => this.options.root.parts(path))
    const normalized = parts.join('/')
    // The root itself is already verified at open; only an existing prefix can hold a symlink.
    if (normalized !== '') {
      const existing = this.guardedSync(() => this.options.root.lstat(normalized))
      if (existing?.isSymbolicLink()) throw new FsError('Symbolic links are not followed', 'FS_PERMISSION_DENIED')
    }
    const displayPath = normalized === '' ? this.options.root.root : `${this.options.root.root}${sep}${normalized}`
    return { targetKey: FsTargetKey(`guarded:${this.options.identity.anchorId}:${normalized}`), displayPath }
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
    void signal
    return this.guardedSync(() => {
      const stats = this.options.root.stat(this.relativeOf(target))
      if (stats === undefined) return undefined
      return { version: FsVersion(versionOf(stats)), type: stats.isFile() ? 'file' as const : stats.isDirectory() ? 'directory' as const : 'other' as const,
        ...stats.isFile() ? { size: Number(stats.size) } : {} }
    })
  }

  async lstat(..._args: unknown[]): Promise<FsPathInfo | undefined> { return this.unsupported('lstat') }

  async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    void signal
    return this.guarded(async () => {
      const { data, release } = await this.options.root.readBoundedAsync(this.relativeOf(target), undefined,
        bytes => this.budget.reserve(bytes))
      try { return data.toString('utf8') } finally { release() }
    })
  }

  async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    void signal
    const relative = this.relativeOf(target)
    const root = this.options.root
    const budget = this.budget
    // The read and its reservation happen on the first consumption: an iterable that is
    // never iterated holds no budget. The whole file is validated before the first yield.
    return (async function* () {
      const { data, release } = await root.readBoundedAsync(relative, undefined, bytes => budget.reserve(bytes))
      try {
        const text = data.toString('utf8')
        for (let offset = 0; offset < text.length; offset += 64 * 1024) yield text.slice(offset, offset + 64 * 1024)
      } finally { release() }
    })()
  }

  async readBytes(..._args: unknown[]): Promise<Uint8Array> { return this.unsupported('readBytes') }

  async readByteRange(..._args: unknown[]): Promise<Uint8Array> { return this.unsupported('readByteRange') }

  async listDir(..._args: unknown[]): Promise<FsDirEntry[]> { return this.unsupported('listDir') }

  async writeText(target: FsTarget, content: string, expected?: FsWriteIntent, signal?: AbortSignal): Promise<FsWriteOutcome> {
    void signal
    const relative = this.relativeOf(target)
    return this.guarded(async () => {
      let intent: GuardedWriteIntent
      let before: string | null = null
      if (expected === undefined) {
        const stats = this.options.root.stat(relative)
        if (stats === undefined) intent = { kind: 'createIfAbsent' }
        else {
          if (!stats.isFile()) throw new FsError('The target is not a regular file', 'FS_NOT_REGULAR_FILE')
          before = this.options.root.readText(relative)
          intent = { kind: 'replaceIfVersion', version: versionOf(stats) }
        }
      } else if (expected.kind === 'createIfAbsent') intent = { kind: 'createIfAbsent' }
      else {
        intent = { kind: 'replaceIfVersion', version: String(expected.version) }
        const stats = this.options.root.stat(relative)
        if (stats?.isFile()) before = this.options.root.readText(relative)
      }
      const outcome = await this.options.root.write(relative, content, intent)
      return { operation: outcome.operation, version: FsVersion(outcome.version), before, after: content }
    })
  }

  async editText(target: FsTarget, edit: FsEditRequest, expected?: { version: FsVersion }, signal?: AbortSignal): Promise<FsEditOutcome> {
    void signal
    const relative = this.relativeOf(target)
    return this.guarded(async () => {
      const stats = this.options.root.stat(relative)
      if (!stats?.isFile()) throw new FsError('The edit target is not a regular file', 'FS_NOT_REGULAR_FILE')
      const version = expected === undefined ? versionOf(stats) : String(expected.version)
      const result = await this.options.root.edit(relative, edit.oldString, edit.newString, edit.replaceAll, version)
      return { version: FsVersion(result.version), before: result.before, after: result.after }
    })
  }

  async patchText(..._args: unknown[]): Promise<FsEditOutcome> { return this.unsupported('patchText') }

  async deleteFile(..._args: unknown[]): Promise<never> { return this.unsupported('deleteFile') }

  async moveFile(..._args: unknown[]): Promise<FsMoveOutcome> { return this.unsupported('moveFile') }

  private unsupported(name: string): never {
    throw new FsError(`${name} is not supported by the guarded filesystem`, 'FS_IO_ERROR')
  }
}
