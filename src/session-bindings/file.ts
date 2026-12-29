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

/**
 * A validated attempt: everything checked, nothing written yet; the operator CLI's `--dry-run` reports exactly this. `text`
 * is the whole document the attempt would write, `decidedFrom` the bytes of the file the decision was made on, and
 * `replaced` the content that decision replaces (absent when the file does not exist yet).
 */
export type PreparedWrite =
  | { readonly kind: 'append'; readonly text: string; readonly entries: number; readonly entry: BindingEntry
    readonly decidedFrom: Buffer; readonly replaced: Buffer | undefined; readonly override?: true
    /** Where the walk stopped: a parent directory that does not exist yet, which only a bind would create. */
    readonly missingParent: number | undefined }
  | { readonly kind: 'noop'; readonly entries: number }
  | { readonly kind: 'refuse'; readonly reason: BindingReason }

/** The outcome of an attempt that was actually run. */
export type WriteResult =
  | { readonly kind: 'written'; readonly entries: number }
  | { readonly kind: 'noop' }
  /** The file changed between the decision and the rename (§4.4 step 1): nothing was written. */
  | { readonly kind: 'refuse'; readonly reason: 'staleFile' }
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
 * Inspect the file and decide what the attempt does, without writing anything (§3.2 steps 8–9, §4.2, §4.3, §4.4 step 1). Every
 * check that precedes the write happens here, so the operator CLI's `--dry-run` and the live bind share one validation path.
 *
 * The preparation is side-effect free: a parent directory that does not exist yet is *reported* as creatable `0700`, never
 * created, so a dry run leaves the file system exactly as it found it (the owner's decision on §8.1 row 4). Only
 * `applyBinding` creates it.
 */
export function prepareBinding(context: FileContext, sessionId: string, identity: Identity): PreparedWrite {
  let parent = -1
  try {
    const opened = openParent(context, false)
    if (!('parent' in opened)) {
      // A parent that does not exist yet holds no entries: the attempt proceeds from an empty document, and only a real bind
      // creates the parents, so a dry run never does.
      const created = new Date(context.now).toISOString()
      const decision = decideDocument({ bytes: Buffer.alloc(0), exists: false }, sessionId, identity, created)
      if (typeof decision === 'string') return { kind: 'refuse', reason: decision }
      if (decision.kind === 'noop') return decision
      return { kind: 'append', text: `${decision.text}\n`, entries: decision.entries, entry: decision.entry, decidedFrom: Buffer.alloc(0), replaced: undefined, missingParent: opened.missing }
    }
    parent = opened.parent
    const target = readTarget(context, parent)
    if ('reason' in target) return { kind: 'refuse', reason: target.reason }
    const decision = decideDocument(target, sessionId, identity, new Date(context.now).toISOString())
    if (typeof decision === 'string') return { kind: 'refuse', reason: decision }
    if (decision.kind === 'noop') return { kind: 'noop', entries: decision.entries }
    return { kind: 'append', text: `${decision.text}\n`, entries: decision.entries, entry: decision.entry, decidedFrom: target.bytes,
      replaced: target.exists ? target.bytes : undefined, missingParent: undefined }
  } catch (error) {
    return { kind: 'refuse', reason: thrownReason(error) }
  } finally {
    if (parent >= 0) try { context.fs.close(parent) } catch { /* already closed */ }
  }
}

/**
 * The §4.3 decision for one document: append a new entry, the identical entry is a no-op, or the static reason it refuses
 * with. It is one function because the preparation and the re-check before the rename must decide by the same rule.
 */
function decideDocument(target: { readonly bytes: Buffer; readonly exists: boolean }, sessionId: string, identity: Identity, createdAt: string):
  { readonly kind: 'append'; readonly text: string; readonly entries: number; readonly entry: BindingEntry }
  | { readonly kind: 'noop'; readonly entries: number } | BindingReason {
  const parsed = parseDocument(target.bytes)
  if ('reason' in parsed) return parsed.reason
  const mine = parsed.entries.filter(entry => entry.sessionId === sessionId)
  if (mine.length > 1) return 'duplicateSessionEntries'
  const existing = mine[0]
  if (existing) return sameIdentity(existing, identity) ? { kind: 'noop', entries: parsed.entries.length } : 'conflictingBinding'
  const entry: BindingEntry = { sessionId, principal: identity.principal, scope: identity.scope, role: identity.role,
    federation: identity.federation, issuedBy: 'host-writer', createdAt }
  // The document keeps the shape the file already has: an array stays an array, and a wrapper object keeps its own key and
  // every other field it carries (§4.1, §4.2). A wrapper is never converted to an array.
  const text = parsed.shape === 'array' ? JSON.stringify([...parsed.entries, entry], null, 2) : withWrapper(parsed, [...parsed.entries, entry])
  return { kind: 'append', text, entries: parsed.entries.length + 1, entry }
}

/**
 * Run one attempt end to end: prepare, then on `append` write the whole document atomically (§4.4). A refusal writes
 * nothing, leaves no temporary file, and leaves the target byte-identical.
 */
export function applyBinding(context: FileContext, sessionId: string, identity: Identity): WriteResult {
  const prepared = prepareBinding(context, sessionId, identity)
  if (prepared.kind !== 'append') return prepared
  return writePrepared(context, sessionId, identity, new Date(context.now).toISOString(), prepared)
}

/** Write a prepared attempt: the exported seam the preparation, the write-level re-check and the atomic write share. */
export function applyPrepared(context: FileContext, sessionId: string, identity: Identity, prepared: Extract<PreparedWrite, { kind: 'append' }>,
  createdAt = new Date(context.now).toISOString()): WriteResult {
  return writePrepared(context, sessionId, identity, createdAt, prepared)
}

/** The write of one prepared attempt (§4.4): the write-level re-check first, then the atomic rename. */
function writePrepared(context: FileContext, sessionId: string, identity: Identity, createdAt: string,
  prepared: Extract<PreparedWrite, { kind: 'append' }>): WriteResult {
  return writeDocument(context, sessionId, identity, createdAt, prepared)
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

/** Where the walk got to: the held parent directory, or a parent component that does not exist yet. */
type Walked = { readonly parent: number } | { readonly missing: number }

/**
 * Walk from the config root to the directory that holds the file and open it `O_NOFOLLOW`. A parent that is absent is
 * created `0700` only when `create` is set (§4.1); a dry run reports `missing` instead, so it leaves the file system exactly
 * as it found it (the owner's decision on §8.1 row 4). A parent that is a symlink or a non-directory is `notRegularFile`,
 * and a foreign owner or a wrong mode on the way refuses before the file is read. The caller closes `parent`.
 *
 * `missing` is returned rather than thrown, so "the parent does not exist yet" is a reported condition of the preparation
 * (§4.4 step 1) and not an error.
 */
function openParent(context: FileContext, create: boolean): Walked {
  const components = componentsOf(context)
  if ('reason' in components) throw new Refusal(components.reason)
  const { fs } = context
  let current = fs.open(context.configRoot, DIRECTORY)
  try {
    const home = fs.fstat(current)
    if (!home.isDirectory) throw new Refusal('notRegularFile')
    if (home.uid !== context.uid) throw new Refusal('wrongOwner')
    // §4.1 puts the `0700` requirement on the directory that holds the file, which is the last component of the walk. The
    // components above it are checked for what the walk is for — a directory this uid owns, opened `O_NOFOLLOW`, so a
    // planted symlink is refused — but not for their mode: `~/.config` is conventionally `0755`, and requiring `0700` of
    // every ancestor refused every bind on a real host (#331, found by running the CLI against the host's own file).
    const last = components.parents.length - 1
    for (const [at, component] of components.parents.entries()) {
      const path = `/proc/self/fd/${current}/${component}`
      let info: FileStat
      try { info = fs.lstat(path) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Refusal(missingReason(error))
        if (!create) { fs.close(current); return { missing: at } }
        fs.mkdir(path, 0o700)
        info = fs.lstat(path)
      }
      if (!info.isDirectory) throw new Refusal('notRegularFile')
      if (info.uid !== context.uid) throw new Refusal('wrongOwner')
      if (at === last && (info.mode & 0o777) !== 0o700) throw new Refusal('wrongMode')
      const next = fs.open(path, DIRECTORY)
      fs.close(current)
      current = next
    }
    return { parent: current }
  } catch (error) {
    try { fs.close(current) } catch { /* already closed */ }
    throw error
  }
}

/**
 * Read the target through the held parent fd: regular, this uid's, `0600`, not a symlink (which the flag refuses), not a
 * FIFO or a device (which `isFile` refuses), and within the size bound. A file that does not exist yet is empty and
 * reported as absent, so a self-check never opens this uid's FIFO.
 */
function readTarget(context: FileContext, parent: number): { readonly bytes: Buffer; readonly exists: boolean } | { readonly reason: BindingReason } {
  const components = componentsOf(context)
  if ('reason' in components) return components
  const { fs } = context
  const at = `/proc/self/fd/${parent}/${components.file}`
  let info: FileStat
  try { info = fs.lstat(at) } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { bytes: Buffer.alloc(0), exists: false } : { reason: missingReason(error) }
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
    return { bytes: fs.read(fd, MAX_BINDINGS_BYTES + 1), exists: true }
  } catch (error) {
    return { reason: missingReason(error) }
  } finally {
    if (fd >= 0) try { fs.close(fd) } catch { /* already closed */ }
  }
}

/** The wrapper object a file may use instead of a bare array (§4.1): its bindings and every other field it carried. */
interface Wrapper { readonly shape: 'wrapper'; readonly key: string; readonly document: Record<string, unknown>; readonly entries: BindingEntry[] }

/**
 * Parse the document: a bare array of entries, or the wrapper object that holds them under a `bindings` array (§4.1, and the
 * shape the consumer reads). Each entry is an object with a non-empty string `sessionId`; anything else is `malformedFile`.
 */
function parseDocument(text: Buffer): { readonly shape: 'array'; readonly entries: BindingEntry[] } | Wrapper | { readonly reason: BindingReason } {
  // An absent file reads as no bytes at all; a file that exists and is empty is not a JSON document.
  if (text.length === 0) return { shape: 'array', entries: [] }
  let document: unknown
  try { document = JSON.parse(text.toString('utf8')) } catch { return { reason: 'malformedFile' } }
  if (Array.isArray(document)) return validEntries(document) ? { shape: 'array', entries: document as BindingEntry[] } : { reason: 'malformedFile' }
  if (typeof document === 'object' && document !== null) {
    const record = document as Record<string, unknown>
    if (!Array.isArray(record.bindings) || !validEntries(record.bindings)) return { reason: 'malformedFile' }
    return { shape: 'wrapper', key: 'bindings', document: record, entries: record.bindings as BindingEntry[] }
  }
  return { reason: 'malformedFile' }
}

/** Whether every element is an entry object with a non-empty string `sessionId`. */
function validEntries(document: unknown[]): boolean {
  return document.every(entry => typeof entry === 'object' && entry !== null && !Array.isArray(entry)
    && typeof (entry as { sessionId?: unknown }).sessionId === 'string' && (entry as { sessionId: string }).sessionId !== '')
}

/** The wrapper written back with its own key, its other fields and their order, and the new entries in place of the old. */
function withWrapper(wrapper: Wrapper, entries: BindingEntry[]): string {
  return JSON.stringify({ ...wrapper.document, [wrapper.key]: entries }, null, 2)
}

/**
 * The identity an existing entry names, with a field it omits taken from its `principal` — which is what the consumer does
 * (`principalFromBinding` parses `principal` and cross-checks the fields only when they are present). A file written by
 * `onboard-principal` carries no `federation` field; comparing raw fields would call that entry a conflict with the very
 * identity it names, and the first bind on such a host would refuse instead of being idempotent (§4.3).
 */
function identityOf(entry: BindingEntry): Identity | undefined {
  const parts = entry.principal.split('/')
  if (parts.length !== 3 || parts.some(part => part === '')) return undefined
  return { principal: entry.principal, federation: entry.federation ?? parts[0], scope: entry.scope ?? parts[1], role: entry.role ?? parts[2] }
}

/** Whether the existing entry carries the same identity fields as the resolved one, omitting nothing that it derives (§4.3). */
function sameIdentity(entry: BindingEntry, identity: Identity): boolean {
  const existing = identityOf(entry)
  return existing !== undefined && IDENTITY_FIELDS.every(field => existing[field] === identity[field])
}

/**
 * The §4.3 self-check against the text the rename is about to replace (§4.4 step 1). It refuses `staleFile` when the file no
 * longer holds the bytes the decision was made on — a second writer or the operator editing it (§8.2) — and, when it does
 * hold them, re-derives the decision from those bytes: a document that would now be a no-op or a different refusal means the
 * preparation and the write disagree. It returns the document to write, or the refusal.
 */
function recheckBeforeWrite(target: { readonly exists: boolean; readonly bytes: Buffer }, prepared: Extract<PreparedWrite, { kind: 'append' }>):
  WriteResult | undefined {
  const unchanged = target.exists === (prepared.replaced !== undefined)
    && (target.exists ? prepared.replaced!.equals(target.bytes) : target.bytes.length === 0)
  return unchanged ? undefined : { kind: 'refuse', reason: 'staleFile' }
}

/**
 * The atomic write (§4.4): a `0600` temporary in the same directory, the whole document, `fsync`, `rename` over the target,
 * `fsync` of the directory. The decision and the rename are close together and cover the same bytes: if the file changed
 * between the preparation and this point, the attempt is refused as `staleFile` and the newer content stays. Any failure
 * before the `rename` removes the temporary and leaves the target as it was; a failed directory `fsync` after it is reported
 * as committed, not as a plain success.
 */
function writeDocument(context: FileContext, sessionId: string, identity: Identity, createdAt: string, prepared: Extract<PreparedWrite, { kind: 'append' }>): WriteResult {
  const components = componentsOf(context)
  if ('reason' in components) return { kind: 'refuse', reason: components.reason }
  const { fs } = context
  const at = (name: string): string => `/proc/self/fd/${parent}/${name}`
  let parent = -1
  let temporary: string | undefined
  let tempFd = -1
  try {
    const opened = openParent(context, true)
    if (!('parent' in opened)) throw new Refusal('notRegularFile')
    parent = opened.parent
    const target = readTarget(context, parent)
    if ('reason' in target) return { kind: 'refuse', reason: target.reason }
    const stale = recheckBeforeWrite(target, prepared)
    if (stale) return stale
    const recheck = decideDocument(target, sessionId, identity, createdAt)
    if (typeof recheck === 'string') return { kind: 'refuse', reason: recheck }
    if (recheck.kind === 'noop') return { kind: 'refuse', reason: 'staleFile' }
    temporary = `session-bindings.json.${temporarySuffix()}.tmp`
    tempFd = fs.open(at(temporary), TEMP_FILE, 0o600)
    const data = Buffer.from(prepared.text, 'utf8')
    let written = 0
    while (written < data.length) written += fs.write(tempFd, data.subarray(written))
    fs.fsync(tempFd)
    fs.close(tempFd)
    tempFd = -1
    fs.rename(at(temporary), at(components.file))
    temporary = undefined
    try { fs.fsync(parent) } catch { return { kind: 'committed', reason: 'writeFailed' } }
    return { kind: 'written', entries: prepared.entries }
  } catch (error) {
    return { kind: 'refuse', reason: thrownReason(error) }
  } finally {
    if (tempFd >= 0) try { fs.close(tempFd) } catch { /* already closed */ }
    if (temporary !== undefined && parent >= 0) try { fs.unlink(at(temporary)) } catch { /* already gone */ }
    if (parent >= 0) try { fs.close(parent) } catch { /* already closed */ }
  }
}

/**
 * The random part of the temporary file's name: eight bytes from the platform's secure random source, hex-encoded. The
 * web platform's `crypto.getRandomValues` is the source, so this feature imports no key or hash API at all (§6).
 */
function temporarySuffix(): string {
  const bytes = Buffer.alloc(8)
  globalThis.crypto.getRandomValues(bytes)
  return bytes.toString('hex')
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

