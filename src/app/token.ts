/**
 * Management credentials and principals: the per-instance service token (`<stateDir>/management-token`, atomic `0600`
 * creation, cached reads, constant-time verification) and the in-process operator credentials that make a named operator
 * principal distinct from the service principal (`docs/010-management-api.md`).
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { join } from 'node:path'

export const MANAGEMENT_TOKEN_FILE = 'management-token'
/** Prefix of a service credential: the token file's text is the secret, this prefix makes it the presented credential. */
export const SERVICE_CREDENTIAL_PREFIX = 'management-token-'
/** Prefix of the deployment-provisioned bootstrap credential; its secret is the deployment's, not one this process minted. */
export const BOOTSTRAP_CREDENTIAL_PREFIX = 'management-bootstrap-'
/** Prefix of an operator credential. */
export const OPERATOR_CREDENTIAL_PREFIX = 'management-operator-'
const TOKEN_BYTES = 32
const CREDENTIAL_PATTERN = /^management-(?:token|operator|bootstrap)-[A-Za-z0-9_-]{43}$/
const READ_LIMIT = 128
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** Read-only scopes. Both principal kinds hold them: the panel, the launcher and diagnostics only inspect. */
export const READ_SCOPES = ['inspection:read', 'diagnostics:read'] as const
/**
 * Mutation scopes, one per management resource. The service principal holds none of them, so the instance token can
 * never change instance state; an operator credential is refused every mutation outside the scopes it was issued with.
 */
export const MUTATION_SCOPES = ['sources:write', 'threads:write', 'triggers:write', 'decisions:write', 'tickets:write',
  'executor:write', 'settings:write', 'policy:write', 'setup:write', 'prompts:write', 'credentials:write'] as const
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
  /** The credential this principal was admitted with, so an attributable record names it; `service` for the instance token. */
  readonly credentialId?: string
}

/** The operator an operator credential is issued for: a name, its scopes and an optional expiry. */
export interface OperatorGrant {
  readonly operatorId: string
  /** The credential id this grant was issued under, so a mutation audit record names the credential that made it. */
  readonly credentialId?: string
  readonly scopes: readonly ManagementScope[]
  /** Epoch milliseconds after which the credential is refused; omitted means the credential does not expire. */
  readonly expiresAt?: number
}

/** A token file that is missing, malformed, unreadable or owned by another user; never carries the token text. */
export class ManagementTokenError extends Error {}

/** Whether `text` is the canonical base64url text of a 32-byte secret, the secret every management credential carries. */
export function validSecret(text: string): boolean {
  return Buffer.from(text, 'base64url').length === TOKEN_BYTES && Buffer.from(text, 'base64url').toString('base64url') === text
}

/** Whether `text` is a deployment-provisioned bootstrap credential: `management-bootstrap-<43 base64url characters>`. */
export function validBootstrapCredential(text: string): boolean {
  return text.startsWith(BOOTSTRAP_CREDENTIAL_PREFIX) && operatorForm(text.slice(BOOTSTRAP_CREDENTIAL_PREFIX.length))
}

/** Whether a full **operator** credential has the issued form `management-operator-<43 base64url characters>`. */
export function validOperatorCredential(text: string): boolean {
  return text.startsWith(OPERATOR_CREDENTIAL_PREFIX) && operatorForm(text.slice(OPERATOR_CREDENTIAL_PREFIX.length))
}

/** Whether `text` is the canonical base64url text of an operator credential's secret, 43 characters for 32 bytes. */
const operatorForm = (text: string): boolean => text.length === 43 && validSecret(text)

/** Whether a full management credential has an issued form: the service token, an operator credential, or a bootstrap one. */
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
/** A credential id names one issued operator credential in the lifecycle routes and its audit records. */
const CREDENTIAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** The longest lifetime a deployment may issue an operator credential for, so a TTL is always bounded and deliberate. */
export const MAX_OPERATOR_TTL_MS = 24 * 60 * 60 * 1000
/**
 * The lifetime an operator credential gets when the caller states none: short by design (K-3.c), because a credential that
 * expires is a stolen one that stops working, while an unexpired one ends only when it is revoked or rotated.
 */
export const DEFAULT_OPERATOR_TTL_MS = 60 * 60 * 1000

/**
 * What a lifecycle operation names: the caller that makes it, the operator it is for, the credential id it issues and the
 * scopes that credential holds. Every one of these ends in an attributable `ManagementAudit` record.
 */
export interface CredentialRequest {
  readonly actor: string
  readonly operatorId: string
  readonly credentialId: string
  readonly scopes: readonly ManagementScope[]
}
/** A rotated credential: the retired id, the replacement's id and secret, and the public state of both. */
export interface CredentialRotation extends CredentialRequest {
  readonly previousCredentialId: string
  readonly previous: CredentialStatus
  readonly credential: string
  readonly status: CredentialStatus
}
/** The public lifecycle state of one operator credential; it never carries the secret or the digest. */
export interface CredentialStatus {
  readonly credentialId: string
  readonly operatorId: string
  readonly scopes: readonly ManagementScope[]
  readonly issuedAt: number
  readonly expiresAt: number
  /** The credential this one replaced, when it was issued by a rotation. */
  readonly supersedes?: string
  /** `active` until its expiry instant, then `expired`; `rotated` and `revoked` end it at once. */
  readonly state: 'active' | 'expired' | 'rotated' | 'revoked'
}
/** Who made a lifecycle call over the management API: the operator it was admitted as, and the credential it presented. */
export interface OperatorAction {
  readonly operatorId: string
  readonly credentialId: string
}
/**
 * What a refused lifecycle call is: its request is invalid, it asks for authority the caller does not hold (`forbidden`), or
 * another credential already owns the id.
 */
export class CredentialError extends Error {
  constructor(readonly kind: 'invalid' | 'forbidden' | 'conflict', message: string) { super(message) }
}
/** Names credentials in audit records without containing them: a keyed SHA-256 digest, so a record is checkable and not replayable. */
export class CredentialDigests {
  constructor(private readonly secret: Buffer) {}
  /** A 64-character hexadecimal digest of a credential, an operator principal or a code-level actor. */
  digest(subject: string): string {
    return createHmac('sha256', this.secret).update(`management-credential\0${subject}`, 'utf8').digest('hex')
  }
}

/** A credential the instance holds: the secret, the lifecycle record, and the digest it is stored and audited under. */
interface Held {
  readonly secret: string
  readonly record: CredentialRecord
  readonly digest: string
  /** Whether the secret may still authenticate; a rotated or revoked credential keeps its record without this. */
  readonly live: boolean
}
/** A held credential's lifecycle record; rotation and revocation amend it in place so one history stays per credential. */
interface CredentialRecord {
  readonly credentialId: string
  readonly operatorId: string
  readonly scopes: readonly ManagementScope[]
  readonly issuedAt: number
  readonly expiresAt: number
  readonly supersedes?: string
  readonly digest: string
  rotatedAt?: number
  retiredBy?: string
  revokedAt?: number
  revokedBy?: string
}

/** The checks issue and rotate share, so a route and the code-level API refuse the same requests for the same reason. */
function checkedCall(call: Omit<CredentialRequest, 'scopes'>, scopes: readonly ManagementScope[], at: number, expiresAt: number): void {
  if (!OPERATOR_NAME.test(call.actor)) throw new CredentialError('invalid', 'An actor must be 1-64 characters of letters, digits and . _ @ + -')
  if (!OPERATOR_NAME.test(call.operatorId)) throw new CredentialError('invalid', 'An operator name must be 1-64 characters of letters, digits and . _ @ + -')
  if (!CREDENTIAL_ID.test(call.credentialId)) throw new CredentialError('invalid', 'A credential id must be 1-64 characters of letters, digits and . _ -')
  if (scopes.length === 0) throw new CredentialError('invalid', 'An operator credential needs at least one scope')
  for (const scope of scopes) if (!MANAGEMENT_SCOPES.includes(scope)) throw new CredentialError('invalid', `Unknown management scope: ${scope}`)
  if (new Set(scopes).size !== scopes.length) throw new CredentialError('invalid', 'An operator credential must not repeat a scope')
  if (!Number.isFinite(expiresAt)) throw new CredentialError('invalid', 'An operator credential expiry must be a finite timestamp')
  // A lifetime that has already run out is accepted: it yields an unusable credential, so a race at the expiry instant can
  // only make a credential weaker, never stronger. A lifetime beyond the maximum is a deliberate refusal.
  if (expiresAt - at > MAX_OPERATOR_TTL_MS) throw new CredentialError('invalid', `An operator credential may live at most ${MAX_OPERATOR_TTL_MS} ms`)
}

/**
 * The operator credentials the running instance holds, in process memory only: custody is code-level, not K-3.b, so nothing
 * is written next to the service token. Each credential is a name, an explicit scope list, a bounded lifetime and a
 * revocation, and issue, rotate and revoke take effect on the caller's next request without a restart. The service credential
 * is never looked up here, so holding the instance token yields no operator principal. Verification is constant time over
 * every held secret and never throws: an unknown, malformed, expired, rotated or revoked credential is not admitted.
 */
export class ManagementPrincipals {
  private readonly held = new Map<string, Held>()
  private readonly identifiers = new Map<string, string>()
  private disposed = false

  /**
   * The keyed digests this instance names credentials by; the audit reads them and never their key. It is created once per
   * instance, so a credential's digest stays the same for every record it appears in.
   */
  readonly digests = new CredentialDigests(randomBytes(TOKEN_BYTES))

  constructor(private readonly now: () => number = () => Date.now(), private readonly random: (bytes: number) => string = bytes => randomBytes(bytes).toString('base64url')) {}

  /**
   * Issue a scoped operator credential under `credentialId`, expiring at `expiresAt`.
   * @returns the secret, returned once to the caller, and the credential's public lifecycle state.
   */
  issue(call: CredentialRequest, expiresAt: number): { credential: string; status: CredentialStatus } {
    const scopes = [...call.scopes]
    const at = this.now()
    checkedCall(call, scopes, at, expiresAt)
    if (this.identifiers.has(call.credentialId)) throw new CredentialError('conflict', `Credential ${call.credentialId} already exists`)
    return this.create(call, scopes, at, expiresAt)
  }

  /** Issue a credential for the deployment's own use; a programming error in the grant throws a plain `Error` and is not audited. */
  issueOperator(grant: OperatorGrant, now = Date.now()): string {
    if (!OPERATOR_NAME.test(grant.operatorId)) throw new Error('An operator name must be 1-64 characters of letters, digits and . _ @ + -')
    const scopes = [...grant.scopes]
    if (scopes.length === 0) throw new Error('An operator credential needs at least one scope')
    for (const scope of scopes) if (!MANAGEMENT_SCOPES.includes(scope)) throw new Error(`Unknown management scope: ${scope}`)
    if (new Set(scopes).size !== scopes.length) throw new Error('An operator credential must not repeat a scope')
    if (grant.expiresAt !== undefined && !Number.isFinite(grant.expiresAt)) throw new Error('An operator credential expiry must be a finite timestamp')
    const credentialId = `issued-${this.random(12)}`
    const expiresAt = grant.expiresAt ?? now + DEFAULT_OPERATOR_TTL_MS
    return this.create({ actor: grant.operatorId, operatorId: grant.operatorId, credentialId }, scopes, now, expiresAt).credential
  }

  /**
   * Replace the credential `previousId` names with a new secret under `call.credentialId`: the old secret is refused on the
   * next request and the new one works at once, both without a restart. Lifecycle operations name a credential by its id and
   * never by its secret, so a secret never has to travel in a URL, a log line or an audit record to be rotated or revoked.
   * @throws CredentialError when that credential is not active or the replacement is not a valid request.
   */
  rotate(previousId: string, call: CredentialRequest, expiresAt: number): CredentialRotation {
    const scopes = [...call.scopes]
    const at = this.now()
    checkedCall(call, scopes, at, expiresAt)
    const found = this.live(previousId, at)
    if (!found) throw new CredentialError('invalid', `Credential ${previousId} is not active`)
    if (this.identifiers.has(call.credentialId)) throw new CredentialError('conflict', `Credential ${call.credentialId} already exists`)
    const issued = this.create({ ...call, supersedes: found.record.credentialId }, scopes, at, expiresAt)
    return { ...call, scopes, previousCredentialId: found.record.credentialId, previous: this.statusOf(found.record), ...issued }
  }

  /**
   * Hold a credential whose secret the deployment provisioned, so a fresh instance has one operator that can issue for itself.
   * The secret is adopted as given, never minted here, and is subject to the same scope and lifetime checks as an issued one.
   * @throws Error when the grant is not a valid credential, which fails startup instead of running unadministered.
   */
  adopt(grant: OperatorGrant & { readonly credential: string }, now = Date.now()): string {
    // The same predicate that authenticates a presented credential, so a secret this accepts is one that can present.
    if (!validBootstrapCredential(grant.credential)) {
      throw new Error('The bootstrap credential must be management-bootstrap-<43 canonical base64url characters>')
    }
    if (!OPERATOR_NAME.test(grant.operatorId)) throw new Error('A bootstrap operator name must be 1-64 characters of letters, digits and . _ @ + -')
    const scopes = [...grant.scopes]
    if (scopes.length === 0) throw new Error('A bootstrap credential needs at least one scope')
    for (const scope of scopes) if (!MANAGEMENT_SCOPES.includes(scope)) throw new Error(`Unknown management scope: ${scope}`)
    if (new Set(scopes).size !== scopes.length) throw new Error('A bootstrap credential must not repeat a scope')
    const expiresAt = grant.expiresAt ?? now + DEFAULT_OPERATOR_TTL_MS
    const credentialId = `bootstrap-${grant.operatorId}`
    const digest = this.digests.digest(grant.credential)
    const record: CredentialRecord = { credentialId, operatorId: grant.operatorId, scopes, issuedAt: now, expiresAt, digest }
    this.held.set(digest, { secret: grant.credential, record, digest, live: true })
    // A trailing delimiter separates the deployment-issued credential on disk from the next append, as the token file's
    // text is not newline-terminated and an adopted secret must not be glued to a record.
    this.identifiers.set(credentialId, digest)
    return grant.credential
  }

  /** Withdraw a credential this instance minted but could not report: it ends as if revoked, and its record says so. */
  discard(credentialId: string): void {
    const found = this.found(credentialId)
    if (found === undefined || !found.live) return
    found.record.revokedAt = this.now()
    found.record.revokedBy = 'deployment'
    this.retire(found)
  }

  /**
   * End the credential a completed rotation replaced: the caller makes this its last step, once both credentials are
   * recorded, so a rotation whose records could not be written leaves the previous credential working and the replacement
   * unused instead of stranding an operator with neither.
   */
  commitRotation(previousId: string, replacementId: string): void {
    const found = this.found(previousId)
    if (found === undefined || !found.live) return
    found.record.rotatedAt = this.now()
    found.record.retiredBy = replacementId
    this.retire(found)
  }

  /**
   * Revoke the credential `credentialId` names; it is refused on the next request. A retired or expired credential is
   * refused here instead of being recorded a second time.
   * @throws CredentialError when no credential holds that id or it is no longer active.
   */
  revoke(credentialId: string, by: OperatorAction): CredentialStatus {
    const found = this.live(credentialId)
    if (!found) throw new CredentialError('invalid', `Credential ${credentialId} is not active`)
    found.record.revokedAt = this.now()
    found.record.revokedBy = by.operatorId
    this.retire(found)
    return this.statusOf(found.record)
  }

  /** The lifecycle state of the credential `credentialId` names; a retired credential keeps its state. */
  status(credentialId: string): CredentialStatus | undefined {
    const found = this.found(credentialId)
    return found === undefined ? undefined : this.statusOf(found.record)
  }

  /** The state of one credential record, from its expiry or the rotation or revocation that ended it. */
  private statusOf(record: CredentialRecord): CredentialStatus {
    const state = record.revokedAt !== undefined ? 'revoked' : record.rotatedAt !== undefined ? 'rotated'
      : record.expiresAt <= this.now() ? 'expired' : 'active'
    return { credentialId: record.credentialId, operatorId: record.operatorId, scopes: record.scopes, issuedAt: record.issuedAt,
      expiresAt: record.expiresAt, state, ...record.supersedes !== undefined ? { supersedes: record.supersedes } : {} }
  }

  /** Every credential this instance holds or retired, newest first, without secrets or digests. */
  list(): CredentialStatus[] {
    return [...this.held.values()].map(found => this.statusOf(found.record)).sort((left, right) => right.issuedAt - left.issuedAt)
  }

  /** The operator holding an unexpired, unrevoked `presented` credential, or `undefined` for any refused one. */
  operator(presented: string, now = this.now()): OperatorGrant | undefined {
    const found = this.presented(presented, now)
    if (!found) return undefined
    const { operatorId, scopes, credentialId } = found.record
    return { operatorId, credentialId, scopes }
  }

  /**
   * The digest an audit record names a credential by: the same digest it was issued under. A name this instance never held
   * is digested as itself, so a refusal still names its target and reveals nothing about a credential the instance does hold.
   */
  digestOf(credentialId: string): string {
    return this.found(credentialId)?.digest ?? this.digests.digest(credentialId)
  }

  /** Whether any credential is held and still active; the panel gates its mutation controls on it. */
  get size(): number {
    return [...this.held.values()].filter(found => this.accepted(found, this.now()) !== undefined).length
  }

  /** Drop every credential and its history: a stopped instance holds nothing a later request could use. */
  dispose(): void {
    this.disposed = true
    this.held.clear()
    this.identifiers.clear()
  }

  /** The held credential `credentialId` names — the id it was issued or rotated under — retired ones included. */
  private found(credentialId: string): Held | undefined {
    const digest = this.identifiers.get(credentialId)
    return digest === undefined ? undefined : this.held.get(digest)
  }

  /** Mint and hold a credential under its id and the digest of its secret, which is how a later rotation or revocation ends it. */
  private create(call: Omit<CredentialRequest, 'scopes'> & { readonly supersedes?: string }, scopes: readonly ManagementScope[], issuedAt: number, expiresAt: number): { credential: string; status: CredentialStatus } {
    const secret = `${OPERATOR_CREDENTIAL_PREFIX}${this.random(TOKEN_BYTES)}`
    const digest = this.digests.digest(secret)
    const record: CredentialRecord = { credentialId: call.credentialId, operatorId: call.operatorId, scopes, issuedAt, expiresAt, digest,
      ...call.supersedes !== undefined ? { supersedes: call.supersedes } : {} }
    this.held.set(digest, { secret, record, digest, live: true })
    this.identifiers.set(record.credentialId, digest)
    return { credential: secret, status: this.statusOf(record) }
  }

  /**
   * The active credential an id names; lifecycle operations address a credential this way and never by its secret.
   */
  private live(credentialId: string, at = this.now()): Held | undefined {
    const found = this.found(credentialId)
    return found === undefined ? undefined : this.accepted(found, at)
  }

  /** The active credential a presented secret belongs to: only a secret in the issued form is compared, and it is long. */
  private presented(secret: string, at = this.now()): Held | undefined {
    if (this.disposed || !validOperatorCredential(secret) && !validBootstrapCredential(secret)) return undefined
    // Credentials differ in length by kind — bootstrap and operator prefixed secrets — so the comparison is over their
    // fixed-length digests, which keeps timingSafeEqual usable and every comparison equal in size.
    let found: Held | undefined
    const actual = Buffer.from(this.digests.digest(secret), 'utf8')
    for (const held of this.held.values()) {
      // Compare against every held credential without an early return, so timing does not reveal a match position.
      if (timingSafeEqual(actual, Buffer.from(held.digest, 'utf8'))) found = held
    }
    return found === undefined ? undefined : this.accepted(found, at)
  }

  /** `found` as admitted at `at`: live, not rotated or revoked, and unexpired. */
  private accepted(found: Held, at: number): Held | undefined {
    if (this.disposed || !found.live || found.record.revokedAt !== undefined || found.record.rotatedAt !== undefined) return undefined
    return found.record.expiresAt <= at ? undefined : found
  }

  /** Stop accepting a credential's secret while keeping only its record, so its id still answers status and its audit stays. */
  private retire(found: Held): void {
    // The secret is replaced by a marker of its own length: only a digest key, its record and `live: false` remain, and a
    // constant-time comparison against every marker keeps the same work as against every live secret.
    const marker = '-'.repeat(found.secret.length)
    this.held.delete(found.digest)
    this.held.set(found.digest, { secret: marker, record: found.record, digest: found.digest, live: false })
  }
}
