/**
 * Attributable audit for management actions: who acted, under which scope, on what target, through which credential, with the
 * previous and new state digest, and with what result (`docs/010-management-api.md`). The running instance keeps the records
 * in memory in a fixed-size ring and mirrors them as JSON Lines under `<stateDir>` so the trail survives it. This is a
 * code-level record written by the same process it describes, and it does not make the action it names atomic with it: it is
 * not the host-owned append-only store of K-13.
 */
import { closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { CredentialError, DEFAULT_OPERATOR_TTL_MS, MAX_OPERATOR_TTL_MS, type CredentialDigests, type CredentialRotation, type CredentialStatus,
  type ManagementPrincipals, type ManagementScope } from './token.ts'

/** Path of the append-only JSON Lines audit trail, relative to the state directory, so the record survives the instance. */
export const MANAGEMENT_AUDIT_FILE = 'management-audit.jsonl'
/** Records kept in memory for the `GET audit` route; the JSON Lines file keeps the whole trail. */
export const AUDIT_MEMORY_LIMIT = 1000
const LINE_LIMIT = 64 * 1024
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
/** The plain-words reason a lifecycle change is refused when its audit record could not be durably appended. */
export const AUDIT_UNAVAILABLE = 'The management audit cannot record this change, so it was refused'
/** The marker `AuditRecord.error` carries when an action could not be recorded durably, so a caller can tell it apart. */
export const UNDURABLE = 'not-durably-recorded'
/** An action whose audit record could not be durably appended: the record is in memory only, and the caller must not act. */
export class UndurableAuditError extends Error {}
/** The `newDigest` of a credential that was revoked: it no longer names a credential any request could date. */
const REVOKED = 'revoked'

/** What an audited action is. Credential events are the lifecycle itself; `mutation` is a management call that changed state. */
export type AuditAction =
  | 'credential.issue' | 'credential.issue.refused'
  | 'credential.rotate' | 'credential.rotate.refused'
  | 'credential.revoke' | 'credential.revoke.refused'
  | 'mutation'

/** One record: the actor, its scope, the target and the digests before and after, and whether the action took effect. */
export interface AuditRecord {
  /** Sequence number within this instance's trail, starting at 1; the JSON Lines file continues it per write. */
  readonly seq: number
  readonly at: string
  readonly action: AuditAction
  /** The operator the request was admitted as; `service` is the instance acting for itself and `deployment` is code. */
  readonly actor: string
  /** The digest of the actor's name, for every action except the instance's own, so a person is named without being stored. */
  readonly actorDigest?: string
  /** The credential the caller presented: its id and its digest, never the credential. */
  readonly via: { readonly credentialId: string; readonly credential: string }
  /** The lifecycle scope of the action, or the route's `*:write` scope for a mutation. */
  readonly scope: ManagementScope | 'credentials:write'
  /** The kind of thing acted on (`credential`, `route`) and its name. */
  readonly target: { readonly kind: string; readonly id: string }
  /** The target's digest before and after the action; the previous one is absent for an issue, the new one when nothing changed. */
  readonly previousDigest?: string
  readonly newDigest?: string
  readonly result: 'applied' | 'refused'
  /** Why a refused action was refused, or what a rotation did: a bounded summary that names no credential. */
  readonly error?: string
}
/** A caller that may act: the operator it was admitted as, the credential it presented and the scopes that credential holds. */
export interface AuditActor { readonly operatorId: string; readonly credentialId: string; readonly scopes: readonly ManagementScope[] }
/** A lifecycle request as the management API takes it: who issues, for whom, under which id and scopes, and until when. */
export interface IssueRequest {
  readonly target: string
  readonly credentialId: string
  readonly scopes: readonly ManagementScope[]
  /** Epoch milliseconds; omitted means `DEFAULT_OPERATOR_TTL_MS` after the issue instant. */
  readonly expiresAt?: number
}
/** What to record for one action, before or after it succeeds. */
export type AuditEntry = Omit<AuditRecord, 'seq' | 'at' | 'via'>

/**
 * Owns the management audit trail of one instance. The host supplies the digest of a credential id and the digest of the
 * actor's name; `ManagementAudit` numbers, timestamps and stores each record once, so every lifecycle and mutation path
 * records the same shape.
 */
export class ManagementAudit {
  private readonly records: AuditRecord[] = []
  private sequence = 0
  private fd: number | undefined
  private unwritable?: string

  /** @param stateDir the instance state directory the JSON Lines trail is appended to, or `undefined` for memory only. */
  constructor(private readonly stateDir: string | undefined, private readonly credentialDigest: (credentialId: string) => string,
    private readonly now: () => number = () => Date.now()) {}

  /** Record one action by `actor`, through the credential it presented, numbering it and appending it to the trail. */
  record(actor: AuditActor, entry: AuditEntry): AuditRecord {
    // Only a person gets its name digest: the instance and a deployment acting in code are not people to trace.
    const actorDigest = entry.actor === 'deployment' || entry.actor === 'service' ? {} : { actorDigest: this.credentialDigest(entry.actor) }
    const record: AuditRecord = { seq: ++this.sequence, at: new Date(this.now()).toISOString(), ...entry, ...actorDigest,
      via: { credentialId: actor.credentialId, credential: this.credentialDigest(actor.credentialId) } }
    this.records.push(record)
    if (this.records.length > AUDIT_MEMORY_LIMIT) this.records.shift()
    this.append(record)
    return record
  }

  /**
   * Record a security-sensitive change, or fail: the record is kept in memory and returns only once it is durably appended to
   * the trail. A change that could not be recorded is refused before it happens, so a credential never comes into existence,
   * or stops existing, without a durable record of who did it (the policy `docs/010-management-api.md` states).
   * @throws Error when the trail could not be written; the action the caller was about to take must not be taken.
   */
  recordDurably(actor: AuditActor, entry: AuditEntry): AuditRecord {
    const record = this.record(actor, entry)
    if (this.stateDir === undefined || this.unwritable === undefined) return record
    // The in-memory record says so plainly, so a reader of `GET audit` never mistakes it for a durable one.
    this.records.splice(this.records.findIndex(item => item.seq === record.seq), 1, { ...record, error: UNDURABLE })
    throw new UndurableAuditError(AUDIT_UNAVAILABLE)
  }

  /** Records newest first, for the `GET audit` route; `after` keeps only those numbered above it and `limit` bounds the page. */
  list(options: { after?: number; limit?: number } = {}): AuditRecord[] {
    const limit = options.limit ?? 100
    return this.records.filter(record => options.after === undefined || record.seq > options.after)
      .slice(-limit).reverse()
  }

  /** Why the trail file cannot be appended to, when that happened; the in-memory records are unaffected. */
  get problem(): string | undefined {
    return this.unwritable
  }

  /** Close the trail file; a stopped instance appends nothing more. */
  dispose(): void {
    if (this.fd === undefined) return
    try { closeSync(this.fd) } catch { /* A closed or vanished file needs nothing more. */ }
    this.fd = undefined
  }

  /** Append one line, opening and checking the file lazily; a trail that cannot be written is reported and never blocks the action. */
  private append(record: AuditRecord): void {
    if (this.stateDir === undefined) return
    const directory = this.stateDir
    const line = `${JSON.stringify(record)}\n`
    // A record over the line limit drops its reason rather than its identity, actor, target and result.
    const written = Buffer.byteLength(line) > LINE_LIMIT ? `${JSON.stringify({ ...record, error: 'truncated' })}\n` : line
    try {
      const fd = this.fd ?? this.open(directory)
      writeSync(fd, written)
      this.unwritable = undefined
    } catch (error) {
      this.unwritable = `Cannot append the management audit trail: ${reason(error)}`
    }
  }

  /**
   * Open the trail for appending inside a private state directory: `0700` (created when absent), `O_NOFOLLOW` so a symlink
   * planted in place of the trail is refused, and `0600` so the trail stays private like the token beside it.
   */
  private open(directory: string): number {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if ((lstatSync(directory).mode & 0o077) !== 0) throw new Error('the state directory is not private')
    const fd = openSync(join(directory, MANAGEMENT_AUDIT_FILE), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
    try {
      fchmodSync(fd, 0o600)
    } catch (error) {
      closeSync(fd)
      throw error
    }
    this.fd = fd
    return fd
  }
}

/**
 * The operator credential lifecycle as the management API offers it: issue, list, rotate and revoke credentials at run time,
 * each taking effect on the next request, and each recorded in the management audit around the change it made (`issue` and
 * `rotate` after the credential exists, `revoke` after it is withdrawn). The service credential never reaches this class, so
 * the instance cannot issue, rotate or revoke anything. A refusal is recorded too, so a failed attempt is attributable like a
 * successful one.
 *
 * **Delegation ceiling.** A caller may grant only the scopes it holds itself, so `credentials:write` makes an operator a
 * credential administrator over its own authority and never a way to escalate: a caller can hand on at most what it has. The
 * rule deliberately constrains the scope set and not the target operator, so reassigning a scope an operator should lose is a
 * new issuance, while a credential narrower than the caller's can be handed to anyone the caller chooses to name. Beyond that,
 * rotation and revocation are delegation-neutral: the caller is named as their actor, so it never needs the retired secret.
 * The first credential administrator is bootstrapped in code by the deployment (`docs/010-management-api.md`).
 */
export class OperatorLifecycle {
  constructor(private readonly principals: ManagementPrincipals, private readonly audit: ManagementAudit,
    private readonly digests: CredentialDigests, private readonly now: () => number = () => Date.now()) {}

  /** Issue a credential for `request.target` within `actor`'s own scopes; a refused request is audited and rethrown. */
  issue(actor: AuditActor, request: IssueRequest): { credential: string; status: CredentialStatus; audit: AuditRecord } {
    const at = this.now()
    const expiresAt = request.expiresAt ?? at + DEFAULT_OPERATOR_TTL_MS
    try {
      this.delegation(actor, request)
      this.future(expiresAt, at)
      // The record is appended before the credential exists: one that cannot be recorded is never issued.
      this.audit.recordDurably(actor, { action: 'credential.issue', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: request.credentialId }, result: 'applied' })
      const issued = this.principals.issue({ actor: actor.operatorId, operatorId: request.target,
        credentialId: request.credentialId, scopes: request.scopes }, expiresAt)
      // The secret's digest needs the secret, so it is the one field an issuance completes after the durable append.
      const audit = this.audit.record(actor, { action: 'credential.issue', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: request.credentialId }, newDigest: this.digests.digest(issued.credential),
        result: 'applied', error: 'issued' })
      return { ...issued, audit }
    } catch (error) {
      // A refusal that cannot be recorded still refuses the request; it is reported as the durable-audit failure it is.
      this.refused(actor, 'credential.issue.refused', 'credential', request.credentialId, error)
      throw error
    }
  }

  /**
   * Rotate the credential `previousId` names into `request.credentialId`: the old secret stops working on the next request and
   * the new one starts. The retired credential is named by its id, so its secret never has to be presented again.
   */
  rotate(actor: AuditActor, previousId: string, request: IssueRequest): CredentialRotation & { audit: readonly AuditRecord[] } {
    const at = this.now()
    const expiresAt = request.expiresAt ?? at + DEFAULT_OPERATOR_TTL_MS
    const previousDigest = this.principals.digestOf(previousId)
    try {
      this.delegation(actor, request)
      this.future(expiresAt, at)
      if (this.principals.status(previousId) === undefined) throw new CredentialError('invalid', `Credential ${previousId} is not active`)
      // The record of the rotation is appended before the secret changes; the digests are completed once the new secret exists.
      this.audit.recordDurably(actor, { action: 'credential.rotate', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: previousId }, previousDigest, result: 'applied' })
      const rotated = this.principals.rotate(previousId, { actor: actor.operatorId, operatorId: request.target,
        credentialId: request.credentialId, scopes: request.scopes }, expiresAt)
      const retiredId = rotated.previousCredentialId
      const newDigest = this.digests.digest(rotated.credential)
      // Two records: the retired credential ending, and the replacement starting under the id it supersedes.
      const retired = this.audit.record(actor, { action: 'credential.rotate', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: retiredId }, previousDigest, newDigest, result: 'applied', error: `superseded by ${request.credentialId}` })
      const issued = this.audit.record(actor, { action: 'credential.rotate', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: request.credentialId }, previousDigest, newDigest, result: 'applied', error: `supersedes ${retiredId}` })
      return { ...rotated, audit: [retired, issued] }
    } catch (error) {
      this.refused(actor, 'credential.rotate.refused', 'credential', request.credentialId, error)
      throw error
    }
  }

  /**
   * Revoke the credential `credentialId` names; it is refused on the next request. The record names the credential being
   * ended, so revoking another operator's credential is attributable to the caller without a delegation check.
   */
  revoke(actor: AuditActor, credentialId: string): { status: CredentialStatus; audit: AuditRecord } {
    const previousDigest = this.principals.digestOf(credentialId)
    try {
      // Revocation is recorded after the credential stops working, and fails the request if the record cannot be appended: a
      // revocation that leaves no durable trace would disappear on restart with the next instance's memory.
      // The refusal to revoke without a durable record is checked first, so a trail that cannot be written leaves the
      // credential working rather than ending it unrecorded.
      this.audit.recordDurably(actor, { action: 'credential.revoke', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: credentialId }, previousDigest, newDigest: REVOKED, result: 'applied' })
      const status = this.principals.revoke(credentialId, actor)
      // The completed record names the id the credential was issued under, which a refusal by an unknown id never observed.
      const audit = this.audit.record(actor, { action: 'credential.revoke', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: status.credentialId }, previousDigest, newDigest: REVOKED, result: 'applied', error: 'revoked' })
      return { status, audit }
    } catch (error) {
      this.refused(actor, 'credential.revoke.refused', 'credential', credentialId, error)
      throw error
    }
  }

  /** Every credential this instance holds or retired, newest first, without secrets. */
  list(): CredentialStatus[] {
    return this.principals.list()
  }

  /**
   * Refuse a scope set that is not the caller's own authority to hand on: `credentials:write` administers credentials, and it
   * must not become a path from a narrower credential to a wider one.
   */
  private delegation(actor: AuditActor, request: IssueRequest): void {
    const beyond = request.scopes.filter(scope => !actor.scopes.includes(scope))
    if (beyond.length > 0) {
      throw new CredentialError('forbidden', `An issuer may grant only scopes it holds; it does not hold ${beyond.join(', ')}`)
    }
  }

  /**
   * Refuse a lifetime that has already run out, and one beyond the maximum: the lifecycle states the same bound the principal
   * enforces, so a caller's refusal names the lifetime rather than leaving the defect to be found by the principal.
   */
  private future(expiresAt: number, at: number): void {
    if (expiresAt - at <= 0) throw new CredentialError('invalid', 'An operator credential must expire in the future')
    if (expiresAt - at > MAX_OPERATOR_TTL_MS) throw new CredentialError('invalid', `An operator credential may live at most ${MAX_OPERATOR_TTL_MS} ms`)
  }

  /**
   * Record a refused lifecycle call: the target id, the bounded reason and, when the target exists, its digest. The refusal is
   * appended durably like the change it refused; when even that fails, the caller's request is refused for the same reason it
   * would have been, and the failure to record it is reported in place of the original reason.
   */
  private refused(actor: AuditActor, action: AuditAction, kind: string, id: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    const digest = this.principals.status(id) === undefined ? undefined : this.principals.digestOf(id)
    try {
      this.audit.recordDurably(actor, { action, actor: actor.operatorId, scope: 'credentials:write', target: { kind, id },
        ...digest !== undefined ? { previousDigest: digest } : {}, result: 'refused', error: message.slice(0, 200) })
    } catch (auditError) {
      // The request is refused either way: a refusal that cannot be recorded is reported as the audit failure it is, so the
      // caller learns that the trail is unusable rather than reading an ordinary refusal.
      throw auditError
    }
  }
}
