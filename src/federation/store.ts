/**
 * The operator-side files of the federation verifier (#181, slice 3 of the #171 decision).
 *
 * Slices 1 and 2 read and decide, and write nothing: [`readPin`](./trust.ts), [`readState`](./state.ts), [`acceptPin`](./trust.ts),
 * [`verifyRebootstrapWitness`](./witness.ts) and [`evaluateAnnouncement`](./lifecycle.ts) are pure. This module is where their results are written
 * down, and it is deliberately small:
 *
 * - the accepted `federation-pin`, `trust.pin.json`, in the instance's pin directory;
 * - `trust.state.json` and its sidecar `trust.state.digest`;
 * - the lock under which one operator process reads, decides and writes, so two acceptances never interleave;
 * - an all-or-nothing write: a refusal happens before the first byte is written, and the files are checked once more as the write starts.
 *
 * What this module does not do is decide anything. It never parses a decision, never repairs a document and never re-admits content: it writes what
 * a pure function produced. The state reader ([`readState`](./state.ts)) refuses a state that is not in the form it was written in, and that is what
 * the sidecar beside it is for. Co-location is not tamper evidence (018 section 12.1), and nothing here claims otherwise.
 *
 * Paths come from an operator command line, never from Worker or model output, so the writer follows the operator's own paths; like the #162
 * verifier it creates its lock exclusively, writes replacements through a same-directory temporary file, and never removes a lock it did not
 * acquire.
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { pinText, readPin, type Pin, type TrustRead } from './trust.ts'
import { stateDigest, stateText, type TrustState } from './state.ts'

/** The pin file an instance is accepted under, inside its pin directory. */
export const PIN_FILE_NAME = 'trust.pin.json' as const
/** The instance's state file, beside the pin. */
export const STATE_FILE_NAME = 'trust.state.json' as const
/** The state's sidecar, beside the state: `SHA-256` of the state text. */
export const STATE_DIGEST_FILE_NAME = 'trust.state.digest' as const

/** The files of one instance's store, under its pin directory. */
export interface StorePaths {
  /** The instance's pin directory. */
  readonly directory: string
  readonly pinPath: string
  readonly statePath: string
  readonly stateDigestPath: string
}

/** The paths of one instance's store under `directory`. */
export const storePaths = (directory: string): StorePaths => ({
  directory,
  pinPath: join(directory, PIN_FILE_NAME),
  statePath: join(directory, STATE_FILE_NAME),
  stateDigestPath: join(directory, STATE_DIGEST_FILE_NAME),
})

/** The reason a store transaction could not run: another process owns the lock. */
export class StoreLockedError extends Error {
  readonly lockPath: string
  constructor(lockPath: string) {
    super(`the store is in use by another federation-verify process; if none is running, remove ${lockPath} after confirming it is stale`)
    this.name = 'StoreLockedError'
    this.lockPath = lockPath
  }
}

/** The reason a write failed before it changed anything the decision depended on. */
export class StoreWriteError extends Error {
  readonly code: 'file_changed' | 'staging_failed'
  constructor(code: 'file_changed' | 'staging_failed', message: string) {
    super(message)
    this.name = 'StoreWriteError'
    this.code = code
  }
}

/** A pin read from the store's directory: readable, or the refusal that names why there is none. */
export type StorePinRead = TrustRead<{ pin: Pin }>

/** The exact bytes of one file, or `undefined` when it does not exist. */
const current = (path: string): string | undefined => existsSync(path) ? readFileSync(path, 'utf8') : undefined // NOSONAR: operator path

/** The pin file's text, or `undefined` when the store has no pin yet. */
export const readPinText = (paths: StorePaths): string | undefined => current(paths.pinPath)

/** The state file's text, or `undefined`: the reader treats that as `state_missing`, never as an empty store. */
export const readStateText = (paths: StorePaths): string | undefined => current(paths.statePath)

/** The sidecar's exact text, or `undefined` when it does not exist. */
export const readStateDigestText = (paths: StorePaths): string | undefined => current(paths.stateDigestPath)

/**
 * Every other file in the pin directory whose text names the instance, as `readPinDirectory` takes them. `readStorePin` reads these only to refuse a
 * second, different pin for one instance; a directory that does not exist has no files, which is a first run.
 */
export function otherPinFiles(paths: StorePaths, instanceId: string): { name: string; text: string }[] {
  if (!existsSync(paths.directory)) return []
  const files: { name: string; text: string }[] = []
  // sorted, so a store holding two pins reports the same one whichever order the filesystem lists them in
  for (const entry of readdirSync(paths.directory, { withFileTypes: true }).sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)) {
    if (!entry.isFile() || entry.name === PIN_FILE_NAME || entry.name.startsWith('.')) continue
    // NOSONAR: the directory is an operator CLI argument; the text is untrusted document input to readPin.
    const text = readFileSync(join(paths.directory, entry.name), 'utf8') // NOSONAR
    if (text.includes(`"${instanceId}"`)) files.push({ name: entry.name, text })
  }
  return files
}

/**
 * Reads the accepted pin of one store through the ordinary reader, bound by `options` to the pin or state version the caller already holds. A store
 * without a pin is refused `pin_invalid`: a fresh bootstrap is delivered out of band, never inferred from an empty directory.
 */
export function readStorePin(paths: StorePaths, options: Parameters<typeof readPin>[1] = {}): StorePinRead {
  const text = readPinText(paths)
  if (text === undefined) return { ok: false, failure: 'pin_invalid', detail: `no pin at ${paths.pinPath}: copy the accepted pin there before running this command` }
  const read = readPin(text, options)
  if (!read.ok) return read
  for (const file of otherPinFiles(paths, read.pin.instanceId)) {
    const other = readPin(file.text)
    if (other.ok && pinText(other.pin) !== pinText(read.pin))
      return { ok: false, failure: 'pin_duplicate', detail: `${file.name} and ${PIN_FILE_NAME} are two different pins for ${read.pin.instanceId}; keep one accepted pin per instance` }
  }
  return read
}

/** Whether the directory holds anything at all; an acceptance over a store that already holds files is refused, so it cannot overwrite a pin. */
export const storeHasFiles = (directory: string): boolean => existsSync(directory) && readdirSync(directory).some(name => !name.startsWith('.'))

/** The exclusive lock of one store directory; the transaction is one read/decide/write while it is held. */
class StoreLock {
  private readonly lockPath: string
  private readonly fd: number
  constructor(directory: string) {
    // NOSONAR: the directory is an operator CLI argument; this is a host-operator CLI, not Worker or model input.
    this.lockPath = join(directory, 'trust.lock')
    try { this.fd = openSync(this.lockPath, 'wx', 0o600) } catch (error) { // NOSONAR: operator-supplied store directory; host-operator CLI, never Worker/model input.
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StoreLockedError(this.lockPath)
      throw error
    }
  }
  release(): void {
    try { closeSync(this.fd) } catch { /* best effort */ }
    try { unlinkSync(this.lockPath) } catch { /* best effort */ } // NOSONAR: the lock this transaction created.
  }
}

/**
 * Runs one transaction under the store lock. The lock is taken before anything is read, so a concurrent acceptance cannot be invisible to this one,
 * and released in every exit path, including a throw. What `run` decides is its own; this function writes nothing.
 */
export function withStoreLock<T>(directory: string, run: () => T): T {
  mkdirSync(directory, { recursive: true, mode: 0o700 }) // NOSONAR: operator-supplied store directory; host-operator CLI, never Worker/model input.
  const lock = new StoreLock(directory)
  try { return run() } finally { lock.release() }
}

/** One file a transaction replaces: its path, its new text and the text the transaction read, which must still be there when it writes. */
export interface StoreWrite {
  readonly path: string
  readonly text: string
  /** The exact text the decision was made against; `undefined` means the file must not exist yet. */
  readonly expected: string | undefined
  /** A whitespace-insensitive comparison, for a sidecar read by trimming it: `${expected.trim()}\n` is what an edited file answers. */
  readonly trimmed?: string
}

/** `true` when a file still holds what the transaction read: the exact text, or the trimmed text where the reader trimmed it. */
const unchanged = (write: StoreWrite, have: string | undefined): boolean =>
  write.trimmed === undefined ? have === write.expected : have !== undefined && have.trim() === write.trimmed

/**
 * Replaces every file of one transaction, or none of them.
 *
 * The check runs first: each file must still hold exactly the text the decision was made against, so a concurrent editor is a refusal
 * (`file_changed`) rather than a silently replaced pin. Each replacement is then staged as `.<name>.<pid>.tmp` in the same directory, and the staged
 * files are renamed into place in order; a failure while staging removes the staging files and leaves the committed files as they were. No
 * temporary file survives a successful transaction.
 */
export function commitWrites(writes: readonly StoreWrite[]): void {
  for (const write of writes) {
    if (!unchanged(write, current(write.path)))
      throw new StoreWriteError('file_changed', `${write.path} changed while the command was deciding; run the command again`)
  }
  const staged: { temporary: string; path: string }[] = []
  try {
    for (const write of writes) {
      const temporary = join(dirname(write.path), `.${basename(write.path)}.${process.pid}.tmp`)
      writeFileSync(temporary, write.text, { mode: 0o600 }) // NOSONAR: operator path
      staged.push({ temporary, path: write.path })
    }
  } catch (error) {
    for (const { temporary } of staged) { try { unlinkSync(temporary) } catch { /* best effort */ } }
    throw new StoreWriteError('staging_failed', `could not stage the new files: ${(error as Error).message}`)
  }
  for (const { temporary, path } of staged) renameSync(temporary, path) // NOSONAR: operator path
}

/** The exact text a pin is written as: canonical (`pinText`), the bytes `readPin` reads back and `pinDigest` covers. */
export const pinFileText = (pin: Pin): string => `${pinText(pin)}\n`

/** The sidecar's text for a state. */
export const stateDigestFileText = (state: TrustState): string => `${stateDigest(state)}\n`

/** The state text a write produces: the canonical form `readState` requires. */
export const stateFileText = (state: TrustState): string => stateText(state)

/** The writes one acceptance makes: the next pin, its state, and the sidecar that names the state. */
export function acceptanceWrites(paths: StorePaths, pin: Pin, state: TrustState,
  before: { pin?: string; state?: string; stateDigest?: string }): StoreWrite[] {
  return [
    { path: paths.pinPath, text: pinFileText(pin), expected: before.pin },
    { path: paths.statePath, text: stateFileText(state), expected: before.state },
    // the sidecar is compared as the value it holds, not as the last bytes whoever wrote it chose
    { path: paths.stateDigestPath, text: stateDigestFileText(state),
      expected: before.stateDigest === undefined ? undefined : `${before.stateDigest.trim()}\n`,
      ...(before.stateDigest === undefined ? {} : { trimmed: before.stateDigest.trim() }) },
  ]
}

/** The pin directory an operator named with `--pin-dir`, or the directory of the `--pin` file they named instead. */
export const storeDirectory = (options: { pin?: string; pinDir?: string }): string | undefined =>
  options.pinDir ?? (options.pin === undefined ? undefined : dirname(options.pin))
