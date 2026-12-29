/**
 * The file contract of the host-owned session-bindings file (design §4). Every path component below the host config root is
 * walked with `O_NOFOLLOW` from a held directory fd, so a symlink planted in place of the file or of any component is
 * refused rather than followed. The file is a regular file this uid owns with mode `0600` inside a `0700` directory; a
 * wrong mode or owner is refused, never repaired (§4.1). The existing document is preserved in full and only ever appended
 * to, atomically: a temporary file in the same directory, `fsync`, `rename`, and a directory `fsync`, with the temporary
 * removed on every failure that precedes the `rename` (§4.4).
 *
 * The file system calls are passed in (`BindingFs`), so a test can inject a failed write or a failing `rename` without
 * owning the directory, and this module imports nothing but `node:fs` flag words and `node:path`.
 */
import { constants } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { MAX_BINDINGS_BYTES } from './config.ts'
import type { BindingReason } from './reasons.ts'
import type { Identity } from './resolve.ts'

/** The shape of one entry the writer reads and writes (§5.1): exactly seven fields, nothing of its own invention. */
export interface BindingEntry {
  readonly sessionId: string
  readonly principal: string
  readonly scope: string
  readonly role: string
  readonly federation: string
  readonly issuedBy: string
  readonly createdAt: string
}

/** The stat fields the contract checks; the real calls return a superset. */
export interface FileStat {
  readonly isFile: boolean
  readonly isDirectory: boolean
  readonly isSymbolicLink: boolean
  readonly uid: number
  readonly mode: number
  readonly size: number
}

/**
 * The file system calls the contract uses, named after the `node:fs` calls they are. `rename`, `unlink` and the stat of an
 * open file take a path beginning with `/proc/self/fd/<fd>/`, which the kernel resolves against the held directory rather
 * than re-resolving the configured path.
 */
export interface BindingFs {
  lstat(path: string): FileStat
  /** The stat of an open descriptor: what a directory fd and an opened file are re-checked with. */
  fstat(fd: number): FileStat
  open(path: string, flags: number, mode?: number): number
  close(fd: number): void
  write(fd: number, data: Buffer): number
  fsync(fd: number): void
  read(fd: number, max: number): Buffer
  rename(from: string, to: string): void
  unlink(path: string): void
  mkdir(path: string, mode: number): void
}

/** A validated attempt: everything checked, nothing written yet; the operator CLI's `--dry-run` reports exactly this. */
export type PreparedWrite =
  | { readonly kind: 'append'; readonly text: string; readonly entries: number; readonly entry: BindingEntry }
  | { readonly kind: 'noop'; readonly entries: number }
  | { readonly kind: 'refuse'; readonly reason: BindingReason }

/** The outcome of an attempt that was actually run. */
export type WriteResult =
  | { readonly kind: 'written' }
  | { readonly kind: 'noop' }
  | { readonly kind: 'refuse'; readonly reason: BindingReason }
  /** The `rename` committed and a step after it failed: the entry is written, and the writer says so (§4.4). */
  | { readonly kind: 'committed'; readonly reason: 'writeFailed' }

/** Inputs of one attempt: where, as which uid, on which clock, and with which file system calls. */
export interface FileContext {
  readonly configRoot: string
  readonly path: string
  readonly uid: number
  readonly now: number
  readonly fs: BindingFs
}

const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const READ_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const TEMP_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
/** The fields that make up identity (§4.3): `issuedBy` and `createdAt` are not compared. */
const IDENTITY_FIELDS = ['principal', 'scope', 'role', 'federation'] as const

/**
 * Inspect the file and decide what the attempt does, without writing anything (§3.2 steps 8–9, §4.2, §4.3). Every check
 * that precedes the write happens here, so the operator CLI's `--dry-run` and the live bind share one validation path.
 */
export function prepareBinding(context: FileContext, sessionId: string, identity: Identity): PreparedWrite {
  let parent = -1
  try {
    parent = openParent(context)
    const target = readTarget(context, parent)
    if ('reason' in target) return { kind: 'refuse', reason: target.reason }
    const parsed = parseDocument(target.text)
    if ('reason' in parsed) return { kind: 'refuse', reason: parsed.reason }
    const mine = parsed.entries.filter(entry => entry.sessionId === sessionId)
    if (mine.length > 1) return { kind: 'refuse', reason: 'duplicateSessionEntries' }
    const existing = mine[0]
    if (existing) return sameIdentity(existing, identity) ? { kind: 'noop', entries: parsed.entries.length }
      : { kind: 'refuse', reason: 'conflictingBinding' }
    const entry: BindingEntry = { sessionId, principal: identity.principal, scope: identity.scope, role: identity.role,
      federation: identity.federation, issuedBy: 'host-writer', createdAt: new Date(context.now).toISOString() }
    const entries = [...parsed.entries, entry]
    return { kind: 'append', text: `${JSON.stringify(entries, null, 2)}\n`, entries: entries.length, entry }
  } catch (error) {
    return { kind: 'refuse', reason: thrownReason(error) }
  } finally {
    if (parent >= 0) try { context.fs.close(parent) } catch { /* already closed */ }
  }
}

/**
 * Run one attempt end to end: prepare, then on `append` write the whole document atomically (§4.4). A refusal writes
 * nothing, leaves no temporary file, and leaves the target byte-identical.
 */
export function applyBinding(context: FileContext, sessionId: string, identity: Identity): WriteResult {
  const prepared = prepareBinding(context, sessionId, identity)
  if (prepared.kind !== 'append') return prepared
  return writeDocument(context, prepared.text)
}

/** The directory components below the config root and the file name, or a refusal for a path outside the root. */
interface Components { readonly parents: readonly string[]; readonly file: string }

function componentsOf(context: FileContext): Components | { readonly reason: BindingReason } {
  if (!isAbsolute(context.path)) return { reason: 'writeFailed' }
  const below = relative(context.configRoot, context.path)
  if (below === '' || below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below)) return { reason: 'writeFailed' }
  const parts = below.split(sep)
  return { parents: parts.slice(0, -1), file: parts.at(-1)! }
}

/**
 * Walk from the config root to the directory that holds the file and open it `O_NOFOLLOW`; a parent that is absent is
 * created `0700` (§4.1), a parent that is a symlink or a non-directory is `notRegularFile`, and a foreign owner or a wrong
 * mode on the way refuses before the file is read. The caller closes the returned fd.
 */
function openParent(context: FileContext): number {
  const components = componentsOf(context)
  if ('reason' in components) throw new Refusal(components.reason)
  const { fs } = context
  let current = fs.open(context.configRoot, DIRECTORY)
  try {
    const root = fs.fstat(current)
    if (!root.isDirectory) throw new Refusal('notRegularFile')
    if (root.uid !== context.uid) throw new Refusal('wrongOwner')
    for (const component of components.parents) {
      const at = `/proc/self/fd/${current}/${component}`
      let info: FileStat
      try { info = fs.lstat(at) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Refusal(missingReason(error))
        fs.mkdir(at, 0o700)
        info = fs.lstat(at)
      }
      if (!info.isDirectory) throw new Refusal('notRegularFile')
      if (info.uid !== context.uid) throw new Refusal('wrongOwner')
      if ((info.mode & 0o777) !== 0o700) throw new Refusal('wrongMode')
      const next = fs.open(at, DIRECTORY)
      fs.close(current)
      current = next
    }
    return current
  } catch (error) {
    try { fs.close(current) } catch { /* already closed */ }
    throw error
  }
}

/**
 * Read the target through the held parent fd: regular, this uid's, `0600`, not a symlink (which the flag refuses), not a
 * FIFO or a device (which `isFile` refuses), and within the size bound. A file that does not exist yet is empty: the atomic
 * write creates it by `rename`.
 */
function readTarget(context: FileContext, parent: number): { readonly text: Buffer } | { readonly reason: BindingReason } {
  const components = componentsOf(context)
  if ('reason' in components) return components
  const { fs } = context
  const at = `/proc/self/fd/${parent}/${components.file}`
  let info: FileStat
  try { info = fs.lstat(at) } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { text: Buffer.alloc(0) } : { reason: missingReason(error) }
  }
  if (!info.isFile) return { reason: 'notRegularFile' }
  if (info.uid !== context.uid) return { reason: 'wrongOwner' }
  if ((info.mode & 0o777) !== 0o600) return { reason: 'wrongMode' }
  if (info.size > MAX_BINDINGS_BYTES) return { reason: 'malformedFile' }
  let fd = -1
  try {
    fd = fs.open(at, READ_FILE)
    const opened = fs.fstat(fd)
    if (!opened.isFile) return { reason: 'notRegularFile' }
    if (opened.uid !== context.uid) return { reason: 'wrongOwner' }
    if ((opened.mode & 0o777) !== 0o600) return { reason: 'wrongMode' }
    if (opened.size > MAX_BINDINGS_BYTES) return { reason: 'malformedFile' }
    return { text: fs.read(fd, MAX_BINDINGS_BYTES + 1) }
  } catch (error) {
    return { reason: missingReason(error) }
  } finally {
    if (fd >= 0) try { fs.close(fd) } catch { /* already closed */ }
  }
}

/** Parse the document: an array of entries, each an object with a non-empty string `sessionId`; anything else is `malformedFile`. */
function parseDocument(text: Buffer): { readonly entries: BindingEntry[] } | { readonly reason: BindingReason } {
  // An absent file reads as no bytes at all; a file that exists and is empty is not a JSON document.
  if (text.length === 0) return { entries: [] }
  let document: unknown
  try { document = JSON.parse(text.toString('utf8')) } catch { return { reason: 'malformedFile' } }
  if (!Array.isArray(document)) return { reason: 'malformedFile' }
  for (const entry of document) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return { reason: 'malformedFile' }
    const sessionId = (entry as { sessionId?: unknown }).sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return { reason: 'malformedFile' }
  }
  return { entries: document as BindingEntry[] }
}

/** Whether the existing entry carries the same identity fields as the resolved one (§4.3). */
function sameIdentity(entry: BindingEntry, identity: Identity): boolean {
  return IDENTITY_FIELDS.every(field => entry[field] === identity[field])
}

/**
 * The atomic write (§4.4): a `0600` temporary in the same directory, the whole document, `fsync`, `rename` over the target,
 * `fsync` of the directory. Any failure before the `rename` removes the temporary and leaves the target as it was; a
 * failure after it is reported as committed.
 */
function writeDocument(context: FileContext, text: string): WriteResult {
  const components = componentsOf(context)
  if ('reason' in components) return { kind: 'refuse', reason: components.reason }
  const { fs } = context
  let parent = -1
  let temporary: string | undefined
  let tempFd = -1
  const at = (name: string): string => `/proc/self/fd/${parent}/${name}`
  try {
    parent = openParent(context)
    // Re-read under the held parent fd, so the decision and the rename are close together (§4.4 step 1).
    const target = readTarget(context, parent)
    if ('reason' in target) return { kind: 'refuse', reason: target.reason }
    if ('reason' in parseDocument(target.text)) return { kind: 'refuse', reason: 'malformedFile' }
    temporary = `session-bindings.json.${randomBytes(8).toString('hex')}.tmp`
    tempFd = fs.open(at(temporary), TEMP_FILE, 0o600)
    const data = Buffer.from(text, 'utf8')
    let written = 0
    while (written < data.length) written += fs.write(tempFd, data.subarray(written))
    fs.fsync(tempFd)
    fs.close(tempFd)
    tempFd = -1
    fs.rename(at(temporary), at(components.file))
    temporary = undefined
    try { fs.fsync(parent) } catch { return { kind: 'committed', reason: 'writeFailed' } }
    return { kind: 'written' }
  } catch (error) {
    return { kind: 'refuse', reason: thrownReason(error) }
  } finally {
    if (tempFd >= 0) try { fs.close(tempFd) } catch { /* already closed */ }
    if (temporary !== undefined && parent >= 0) try { fs.unlink(at(temporary)) } catch { /* already gone */ }
    if (parent >= 0) try { fs.close(parent) } catch { /* already closed */ }
  }
}

/** A refusal raised inside the walk, carrying its static reason. */
class Refusal extends Error {
  readonly reason: BindingReason
  constructor(reason: BindingReason) { super(reason); this.reason = reason }
}

/** The refusal a thrown error becomes: a walk refusal keeps its reason, and any I/O failure is `writeFailed`. */
function thrownReason(error: unknown): BindingReason {
  return error instanceof Refusal ? error.reason : 'writeFailed'
}

/** The reason a file system error becomes: a path component that vanished or looped under the walk, or an I/O failure. */
function missingReason(error: unknown): BindingReason {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' ? 'notRegularFile' : 'writeFailed'
}

/** Eight bytes from the platform's secure random source, hex-encoded: the temporary name never repeats in a directory. */
function randomBytes(size: number): Buffer {
  const bytes = Buffer.alloc(size)
  globalThis.crypto.getRandomValues(bytes)
  return bytes
}
