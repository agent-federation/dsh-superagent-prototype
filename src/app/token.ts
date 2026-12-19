/** Per-instance management capability token: atomic `0600` creation in the state directory, cached reads and constant-time verification. */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { join } from 'node:path'

export const MANAGEMENT_TOKEN_FILE = 'management-token'
const TOKEN_BYTES = 32
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const READ_LIMIT = 128
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** A token file that is missing, malformed, unreadable or owned by another user; never carries the token text. */
export class ManagementTokenError extends Error {}

function validToken(text: string): boolean {
  return TOKEN_PATTERN.test(text) && Buffer.from(text, 'base64url').length === TOKEN_BYTES
    && Buffer.from(text, 'base64url').toString('base64url') === text
}

/** Extract the token from an `Authorization: Bearer <token>` header; the auth scheme is case-insensitive. */
export function bearerToken(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string' || header.length <= 'Bearer '.length) return undefined
  if (header.slice(0, 'Bearer '.length).toLowerCase() !== 'bearer ') return undefined
  return header.slice('Bearer '.length)
}

/**
 * Owns the instance's management token file at `<stateDir>/management-token`.
 * `initialize` creates the file atomically if absent and validates an existing one; reads cache by stat identity so a
 * delete-and-restart rotation is picked up. Any unusable state throws instead of admitting requests without authentication.
 */
export class ManagementToken {
  readonly path: string
  private cache?: { token: string; mtimeMs: number; size: number; ino: number; ctimeMs: number }

  constructor(readonly stateDir: string) {
    this.path = join(stateDir, MANAGEMENT_TOKEN_FILE)
  }

  /** Reject a state directory that is not this user's private `0700` directory; never repair an existing directory silently. */
  private validateStateDir(): void {
    let stats: Stats
    try { stats = lstatSync(this.stateDir) }
    catch (error) { throw new ManagementTokenError(`Cannot read state directory ${this.stateDir}: ${reason(error)}`) }
    if (!stats.isDirectory()) throw new ManagementTokenError(`State directory ${this.stateDir} is not a directory`)
    if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
      throw new ManagementTokenError(`State directory ${this.stateDir} is not owned by this user`)
    }
    if ((stats.mode & 0o077) !== 0) throw new ManagementTokenError(`State directory ${this.stateDir} has insecure permissions`)
  }

  /** Create the token with `O_CREAT|O_EXCL` and mode `0600` when absent, or validate the existing file without overwriting it. */
  initialize(): void {
    try { mkdirSync(this.stateDir, { recursive: true, mode: 0o700 }) }
    catch (error) { throw new ManagementTokenError(`Cannot create management token at ${this.path}: ${reason(error)}`) }
    this.validateStateDir()
    const token = randomBytes(TOKEN_BYTES).toString('base64url')
    let created = false
    let fd: number | undefined
    try {
      fd = openSync(this.path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
      created = true
      try {
        fchmodSync(fd, 0o600)
        const data = Buffer.from(token, 'utf8')
        let offset = 0
        while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset)
        fsyncSync(fd)
      } finally {
        const openFd = fd
        fd = undefined
        closeSync(openFd)
      }
    } catch (error) {
      if (fd !== undefined) { try { closeSync(fd) } catch { /* The open failed or was already closed. */ } }
      if (created) {
        try { unlinkSync(this.path) } catch { /* Best effort; the original error names the failure. */ }
        throw new ManagementTokenError(`Cannot create management token at ${this.path}: ${reason(error)}`)
      }
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new ManagementTokenError(`Cannot create management token at ${this.path}: ${reason(error)}`)
      }
    }
    // Validate either the newly created token or the pre-existing file, without rewriting it.
    this.read()
  }

  /** Read and validate the current token; returns the cached value while the file's stat identity matches the cache. */
  read(): string {
    this.validateStateDir()
    let fd: number
    try { fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new ManagementTokenError(`Management token is missing at ${this.path}`)
      }
      throw new ManagementTokenError(`Cannot read management token at ${this.path}: ${reason(error)}`)
    }
    try {
      const stats = fstatSync(fd)
      if (!stats.isFile()) throw new ManagementTokenError(`Management token at ${this.path} is not a regular file`)
      if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
        throw new ManagementTokenError(`Management token at ${this.path} is not owned by this user`)
      }
      if ((stats.mode & 0o077) !== 0) {
        throw new ManagementTokenError(`Management token at ${this.path} has insecure permissions`)
      }
      const cached = this.cache
      if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size
        && cached.ino === stats.ino && cached.ctimeMs === stats.ctimeMs) return cached.token
      const buffer = Buffer.alloc(READ_LIMIT)
      let length = 0
      while (length < buffer.length) {
        const bytes = readSync(fd, buffer, length, buffer.length - length, null)
        if (bytes === 0) break
        length += bytes
      }
      const token = buffer.subarray(0, length).toString('utf8')
      if (!validToken(token)) throw new ManagementTokenError(`Management token at ${this.path} is malformed`)
      this.cache = { token, mtimeMs: stats.mtimeMs, size: stats.size, ino: stats.ino, ctimeMs: stats.ctimeMs }
      return token
    } catch (error) {
      if (error instanceof ManagementTokenError) throw error
      throw new ManagementTokenError(`Cannot read management token at ${this.path}: ${reason(error)}`)
    } finally {
      closeSync(fd)
    }
  }

  /** Compare a presented token with the current token in constant time after a length check; unreadable state throws. */
  verify(presented: string | undefined): boolean {
    const expected = Buffer.from(this.read(), 'utf8')
    if (presented === undefined) return false
    const actual = Buffer.from(presented, 'utf8')
    if (actual.length !== expected.length) return false
    return timingSafeEqual(actual, expected)
  }
}
