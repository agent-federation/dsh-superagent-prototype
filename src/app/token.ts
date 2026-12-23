/**
 * Management credentials and principals: the per-instance service token (`<stateDir>/management-token`, atomic `0600`
 * creation, cached reads, constant-time verification) and the in-process operator credentials that make a named operator
 * principal distinct from the service principal (`docs/010-management-api.md`).
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { join } from 'node:path'

export const MANAGEMENT_TOKEN_FILE = 'management-token'
/** Prefix of a service credential: the token file's text is the secret, this prefix makes it the presented credential. */
export const SERVICE_CREDENTIAL_PREFIX = 'management-token-'
/** Prefix of an operator credential. */
export const OPERATOR_CREDENTIAL_PREFIX = 'management-operator-'
const TOKEN_BYTES = 32
const CREDENTIAL_PATTERN = /^management-(?:token|operator)-[A-Za-z0-9_-]{43}$/
const READ_LIMIT = 128
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** Read-only scopes. Both principal kinds hold them: the panel, the launcher and diagnostics only inspect. */
export const READ_SCOPES = ['inspection:read', 'diagnostics:read'] as const
/**
 * Mutation scopes, one per management resource. The service principal holds none of them, so the instance token can
 * never change instance state; an operator credential is refused every mutation outside the scopes it was issued with.
 */
export const MUTATION_SCOPES = ['sources:write', 'threads:write', 'triggers:write', 'decisions:write', 'tickets:write',
  'executor:write', 'settings:write', 'policy:write', 'setup:write', 'prompts:write'] as const
export type ReadScope = typeof READ_SCOPES[number]
export type MutationScope = typeof MUTATION_SCOPES[number]
export type ManagementScope = ReadScope | MutationScope
export const MANAGEMENT_SCOPES: readonly ManagementScope[] = [...READ_SCOPES, ...MUTATION_SCOPES]

/** Who a management request is: the instance acting for itself, or a named operator holding its own credential. */
export type PrincipalKind = 'service' | 'operator'

/** An admitted management request: its principal kind, the scopes it may use and, for an operator, its name. */
export interface Principal {
  readonly kind: PrincipalKind
  readonly scopes: readonly ManagementScope[]
  /** The operator's name; absent for the service principal, which is not a person. */
  readonly operatorId?: string
}

/** The operator an operator credential is issued for: a name, its scopes and an optional expiry. */
export interface OperatorGrant {
  readonly operatorId: string
  readonly scopes: readonly ManagementScope[]
  /** Epoch milliseconds after which the credential is refused; omitted means the credential does not expire. */
  readonly expiresAt?: number
}

/** A token file that is missing, malformed, unreadable or owned by another user; never carries the token text. */
export class ManagementTokenError extends Error {}

/** Whether `text` is the canonical base64url text of a 32-byte secret, the secret every management credential carries. */
function validSecret(text: string): boolean {
  return Buffer.from(text, 'base64url').length === TOKEN_BYTES && Buffer.from(text, 'base64url').toString('base64url') === text
}

/** Whether a full management credential has the issued form `management-(token|operator)-<43 base64url characters>`. */
export function validCredential(text: string): boolean {
  return CREDENTIAL_PATTERN.test(text) && validSecret(text.slice(text.indexOf('-', 'management-'.length) + 1))
}

/** The service credential for a token file's text: the text itself is the secret, so only the prefixed form is a credential. */
export function serviceCredential(secret: string): string {
  return `${SERVICE_CREDENTIAL_PREFIX}${secret}`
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
      if (!validSecret(token)) throw new ManagementTokenError(`Management token at ${this.path} is malformed`)
      this.cache = { token, mtimeMs: stats.mtimeMs, size: stats.size, ino: stats.ino, ctimeMs: stats.ctimeMs }
      return token
    } catch (error) {
      if (error instanceof ManagementTokenError) throw error
      throw new ManagementTokenError(`Cannot read management token at ${this.path}: ${reason(error)}`)
    } finally {
      closeSync(fd)
    }
  }

  /**
   * Compare a presented credential with the service credential in constant time after a length check.
   * Only the full `management-token-<secret>` form admits the service principal: the bare token file text, which is the
   * secret itself, is not a credential, so a caller that misreads the file fails closed instead of passing as service.
   * An unusable token file throws, and the caller refuses the request instead of admitting it.
   */
  verify(presented: string | undefined): boolean {
    const expected = Buffer.from(serviceCredential(this.read()), 'utf8')
    if (presented === undefined) return false
    const actual = Buffer.from(presented, 'utf8')
    if (actual.length !== expected.length) return false
    return timingSafeEqual(actual, expected)
  }
}

/** An operator name is shown in diagnostics but never decides anything: bounded, printable and not credential-like. */
const OPERATOR_NAME = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,63}$/

/**
 * Operator credentials held by the running instance, one per named operator, in process memory only: the deployment issues
 * them through `issueOperator` and they are gone on restart. Nothing stores them next to the service token, so custody
 * (K-3.b) is unchanged and every operator credential is scoped. The service credential is never looked up here, so holding
 * the instance token cannot yield an operator principal. Verification is constant time over every held credential and never
 * throws: an unknown or malformed credential is simply not admitted.
 */
export class ManagementPrincipals {
  private readonly held = new Map<string, OperatorGrant & { readonly credential: string }>()

  /** Issue a scoped operator credential; an empty, unknown or repeated scope list or a non-finite expiry is a programming error. */
  issueOperator(grant: OperatorGrant, now = Date.now()): string {
    if (!OPERATOR_NAME.test(grant.operatorId)) {
      throw new Error('An operator name must be 1-64 characters of letters, digits and . _ @ + -')
    }
    if (grant.scopes.length === 0) throw new Error('An operator credential needs at least one scope')
    for (const scope of grant.scopes) if (!MANAGEMENT_SCOPES.includes(scope)) throw new Error(`Unknown management scope: ${scope}`)
    if (new Set(grant.scopes).size !== grant.scopes.length) throw new Error('An operator credential must not repeat a scope')
    // An expiry that has already passed is accepted: it yields an unusable credential, so a race at the expiry instant can
    // only make a credential weaker, never stronger. Only a non-finite expiry is a programming error.
    if (grant.expiresAt !== undefined && !Number.isFinite(grant.expiresAt)) {
      throw new Error('An operator credential expiry must be a finite timestamp')
    }
    const credential = `${OPERATOR_CREDENTIAL_PREFIX}${randomBytes(TOKEN_BYTES).toString('base64url')}`
    this.held.set(credential, { ...grant, scopes: [...grant.scopes], credential })
    return credential
  }

  /** Withdraw an operator credential; the caller's next request is refused like any absent credential. */
  revoke(credential: string): boolean {
    return this.held.delete(credential)
  }

  /** The operator holding an unexpired `presented` credential, or `undefined` for any unknown, malformed or expired one. */
  operator(presented: string, now = Date.now()): OperatorGrant | undefined {
    // Only an issued operator credential is compared: a service credential or a malformed one is never admitted here.
    if (!presented.startsWith(OPERATOR_CREDENTIAL_PREFIX) || !validCredential(presented)) return undefined
    let found: OperatorGrant | undefined
    const actual = Buffer.from(presented, 'utf8')
    for (const grant of this.held.values()) {
      // Compare against every held credential without an early return, so timing does not reveal a match position.
      if (timingSafeEqual(actual, Buffer.from(grant.credential, 'utf8'))) found = grant
    }
    if (found === undefined) return undefined
    if (found.expiresAt !== undefined && found.expiresAt <= now) return undefined
    return { operatorId: found.operatorId, scopes: found.scopes }
  }

  /** Whether any operator credential is held; the same-origin capability bootstrap needs one to identify the operator. */
  get size(): number {
    return this.held.size
  }
}
