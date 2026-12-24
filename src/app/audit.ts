/**
 * Attributable audit for management actions: who acted, under which scope, on what target, through which credential, with the
 * previous and new state digest, and with what result (`docs/010-management-api.md`). The running instance keeps the records
 * in memory in a fixed-size ring and mirrors them as JSON Lines under `<stateDir>` so the trail survives it. This is a
 * code-level record written by the same process it describes, and it does not make the action it names atomic with it: it is
 * not the host-owned append-only store of K-13.
 *
 * Every record the trail gains from this instance on also carries `prevHash` and `hash`, a SHA-256 chain over the record's
 * canonical bytes (`audit-chain.ts`): the trail is tamper-evident between operator-signed checkpoints, and an offline verifier
 * (`scripts/audit-verify.ts`) recomputes it without the instance. The chain is an addition, not a replacement: the record
 * fields, the append order and the JSON Lines file stay as they were, and a trail a previous instance wrote without hashes is
 * reported as a legacy prefix rather than being rewritten.
 */
import { closeSync, constants, existsSync, fchmodSync, fdatasyncSync, fsyncSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { AUDIT_CHAIN_START_FILE, GENESIS_HASH, chainLink, isChained, recordHash, type AuditChainLink, type ChainStart } from './audit-chain.ts'
import { canonicalJson } from '../packs/jcs.ts'
import { CredentialError, DEFAULT_OPERATOR_TTL_MS, MAX_OPERATOR_TTL_MS, type CredentialDigests, type CredentialRotation, type CredentialStatus,
  type ManagementPrincipals, type ManagementScope } from './token.ts'
import type { MutationTarget } from './attribution.ts'

/**
 * A mutation whose state change committed but whose post-commit step (delivering a notice or a context update) failed. It is
 * applied, not refused: the record says so and carries the error, so the trail never claims a change did not happen when it did.
 */
export class PartialEffect extends Error {
  constructor(readonly outcome: unknown, readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause))
  }
}

/** Path of the append-only JSON Lines audit trail, relative to the state directory, so the record survives the instance. */
export const MANAGEMENT_AUDIT_FILE = 'management-audit.jsonl'
/** Records kept in memory for the `GET audit` route; the JSON Lines file keeps the whole trail. */
export const AUDIT_MEMORY_LIMIT = 1000
const LINE_LIMIT = 64 * 1024
const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
/**
 * What a trail already on storage holds: the last sequence a complete record used, how many bytes of complete lines, the hash of
 * the last chained record (or `undefined` when not one line is chained), and why the chain cannot be continued when it cannot.
 */
export interface TrailRecovery {
  readonly last: number
  readonly complete: number
  /** The `hash` the next record's `prevHash` must name, or `undefined` when no chained record is on the trail yet. */
  readonly head: string | undefined
  /**
   * Why this instance must not continue the chain: a complete chained line that is not the last complete line, a line that is not
   * chained after a chained one, or chain fields that do not verify. An instance that refuses to continue still records — in
   * memory only — rather than silently appending a record the chain would not hold.
   */
  readonly problem: string | undefined
}
/**
 * Recover a trail a previous instance left, so this one continues it instead of corrupting it. Only a line the append wrote
 * in full — one that ends in a newline — is a record: a trailing fragment of a crash is the torn tail. The byte length up to
 * the last newline is where the next append belongs, so the fragment is not glued to the record that follows it. A line that
 * does not parse is skipped for the sequence and still counted as complete: the append did finish it.
 */
export function recoverTrail(path: string): TrailRecovery {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { return { last: 0, complete: 0, head: undefined, problem: undefined } }
  const cut = text.lastIndexOf('\n')
  if (cut < 0) return { last: 0, complete: 0, head: undefined, problem: undefined }
  const complete = Buffer.byteLength(text.slice(0, cut + 1), 'utf8')
  const lines = text.slice(0, cut).split('\n')
  let last = 0
  const parsed: (Record<string, unknown> | undefined)[] = []
  for (const line of lines) {
    let record: Record<string, unknown> | undefined
    try { record = JSON.parse(line) as Record<string, unknown> } catch { /* An unparsable line names no record, and numbering continues above what the file does show. */ }
    parsed.push(record)
    if (record === undefined || typeof record !== 'object' || record === null) continue
    const seq = record.seq
    if (typeof seq === 'number' && Number.isInteger(seq) && seq >= last) last = seq
  }
  return { last, complete, ...chainOf(parsed) }
}

/**
 * The head of the chain a trail already holds, and why it cannot be continued when it cannot. Every chained record after the
 * first must name the digest of the record before it and recompute to its own: a record whose own digest holds but whose
 * `prevHash` does not is an edited record re-sealed to look whole, and continuing above it would append to a chain that is
 * already broken. Records before this slice carry no chain fields; a chain above them is declared by the state directory, so
 * the first chained record starts at `0…0` and the unchained records before it are the declared legacy prefix.
 */
function chainOf(parsed: readonly (Record<string, unknown> | undefined)[]): { head: string | undefined; problem: string | undefined } {
  const carriesChain = (record: Record<string, unknown>): boolean => 'hash' in record || 'prevHash' in record
  const startsAt = parsed.findIndex(record => record !== undefined && carriesChain(record))
  let problem: string | undefined
  let previous: string | undefined
  let lastSeq: number | undefined
  let head: string | undefined
  let headIndex = -1
  // Everything before the first chained record is the unchained prefix: an earlier slice's records, declared or not.
  for (const [index, record] of parsed.entries()) {
    if (startsAt < 0 || index < startsAt) continue
    if (record === undefined) { problem ??= 'a record that is not JSON follows the records the chain holds'; continue }
    if (!carriesChain(record)) { problem ??= 'a record without chain fields follows the records the chain holds'; continue }
    if (!isChained(record)) { problem ??= 'a record that carries chain fields does not verify'; continue }
    if (record.prevHash !== (previous ?? GENESIS_HASH)) { problem ??= 'a record does not name the one before it, so the chain is broken'; continue }
    if (recordHash(record) !== record.hash) { problem ??= 'a record that carries chain fields does not verify'; continue }
    // The same sequence rule the verifier applies: each number once, in order, starting wherever the chain starts. A trail that
    // repeats or skips one cannot be continued either, and a re-opened instance must not append past the gap.
    const seq = typeof record.seq === 'number' ? record.seq : undefined
    if (seq === undefined || !Number.isInteger(seq) || (lastSeq !== undefined && seq !== lastSeq + 1)) {
      problem ??= 'a record does not carry the sequence that follows the one before it, so the chain is broken'
      continue
    }
    previous = record.hash
    lastSeq = seq
    head = record.hash
    headIndex = index
  }
  if (previous !== undefined && headIndex !== parsed.length - 1) {
    problem ??= 'a record without chain fields follows the records the chain holds'
  }
  return { head, problem }
}

/** The sequence number the last complete record in a trail used, for a reader that only needs the numbering. */
export function lastSequence(path: string): number {
  return recoverTrail(path).last
}

/**
 * Hand the trail to stable storage and return only once the device accepted it: `fdatasync` for the file's data, and `fsync`
 * of the directory for a trail this instance created, so an entry that existed only in the page cache survives a crash too.
 */
function filesync(fd: number, directory: string, created = false): void {
  fdatasyncSync(fd)
  if (!created) return
  const dir = openSync(directory, constants.O_RDONLY)
  try { fsyncSync(dir) } finally { closeSync(dir) }
}

/**
 * Write the declaration that this state directory's chain began above records already on its trail: the first sequence the chain
 * covers and the digest its first chained record names. The file is written whole into a temporary name, synchronized and
 * renamed over the declaration, so a reader sees the previous declaration or the new one and never a half-written file.
 */
function declareChainStart(directory: string, start: ChainStart): void {
  const temporary = join(directory, `${AUDIT_CHAIN_START_FILE}.${process.pid}.tmp`)
  // NOSONAR: the path is the private state directory this instance owns, named by the caller and never by a request.
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600) // NOSONAR
  try {
    try {
      fchmodSync(fd, 0o600)
      writeSync(fd, `${JSON.stringify({ firstSeq: start.firstSeq, prevHash: start.prevHash })}\n`)
      fdatasyncSync(fd)
    } finally { closeSync(fd) }
    renameSync(temporary, join(directory, AUDIT_CHAIN_START_FILE))
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* A temporary name that is already gone needs nothing more. */ }
    throw error
  }
  const dir = openSync(directory, constants.O_RDONLY)
  try { fsyncSync(dir) } finally { closeSync(dir) }
}

/** The plain-words reason a lifecycle change is refused when its audit record could not be durably appended. */
export const AUDIT_UNAVAILABLE = 'The management audit cannot record this change, so it was refused'
/** The marker `AuditRecord.error` carries when an action could not be recorded durably, so a caller can tell it apart. */
export const UNDURABLE = 'not-durably-recorded'
/** An action whose audit record could not be durably appended: the record is in memory only, and the caller must not act. */
export class UndurableAuditError extends Error {}
/**
 * An action whose audit record would not fit one trail line, refused before it is numbered or written: the record names a field
 * longer than the trail can hold, and a record that had to be rewritten to fit would no longer match its own chain digest.
 */
export class AuditRecordTooLargeError extends Error {}
/**
 * An action whose audit record RFC 8785 cannot canonicalize (a lone surrogate in a string, a non-finite number), refused before it
 * is numbered: the chain digest is taken over canonical bytes, so a record without them could be neither chained nor written.
 */
export class AuditUnencodableError extends Error {}
/** The `newDigest` of a credential that was revoked: it no longer names a credential any request could date. */
const REVOKED = 'revoked'

/** What an audited action is. Credential events are the lifecycle itself; `mutation` is a management call that changed state. */
export type AuditAction =
  | 'credential.issue' | 'credential.issue.refused'
  | 'credential.rotate' | 'credential.rotate.refused'
  | 'credential.revoke' | 'credential.revoke.refused'
  | 'mutation'

/**
 * One chained record: the actor, its scope, the target and the digests before and after, whether the action took effect, and the
 * two fields the SHA-256 chain adds around them (`prevHash` and `hash`, from {@link AuditChainLink}).
 */
export interface AuditRecord extends AuditChainLink {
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
  /** The target's digest before and after the action; an issue has no earlier one, an intent and a revocation no later one. */
  readonly previousDigest?: string
  readonly newDigest?: string
  readonly result: 'intent' | 'applied' | 'refused' | 'appliedWithErrors'
  /** Why a refused action was refused, or what a rotation did: a bounded summary that names no credential. */
  readonly error?: string
  /**
   * How a mutation was authorized, as the trail keeps it: the principal, the scope it acted under, the Trigger a tool save
   * cited and the digest of an approval reason. It records no secret and no free text.
   */
  readonly authorization?: MutationAuthorization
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
/**
 * What to record for one action, before or after it succeeds. A configuration mutation adds how it was authorized — the
 * principal, the Trigger it cited and the digest of its approval reason (`mutation-guard.ts`) — so a reader of the trail
 * tells a panel save from a tool save, and an approved widening change from a routine one.
 */
export type AuditEntry = Omit<AuditRecord, 'seq' | 'at' | 'via' | 'prevHash' | 'hash'>
/** How a mutation was authorized, as the trail keeps it: the principal, what it acted on, and the approval's digest. */
export interface MutationAuthorization { readonly principal: 'main-session' | 'operator' | 'deployment'; readonly scope: string
  readonly trigger?: string; readonly thread?: string; readonly sender?: string; readonly approval?: string
  /** A tool save's approval: `allowed`, `refused`, or `absent` when no approval port was composed; never a reason. */
  readonly approvalOutcome?: 'allowed' | 'refused' | 'absent' | 'unavailable'
  /** The digest of the canonical change a tool save claimed or was refused for. */
  readonly changeDigest?: string }

/**
 * Owns the management audit trail of one instance. The host supplies the digest of a credential id and the digest of the
 * actor's name; `ManagementAudit` numbers, timestamps and stores each record once, so every lifecycle and mutation path
 * records the same shape.
 */
export class ManagementAudit {
  private readonly records: AuditRecord[] = []
  private sequence = 0
  private fd: number | undefined
  /**
   * Whether this instance created the trail, so its directory entry is synchronized on the first durable append. It is
   * decided once, when the file is first opened, and never by a later append.
   */
  private created = false
  /** The byte length of the complete records found when the trail was opened; anything past it is a torn tail to cut off. */
  private torn: number | undefined
  private unwritable?: string
  /**
   * The `hash` the next record names as `prevHash`. It is the head of the chain recovered from storage, or the declared start
   * above a legacy trail; `undefined` only when there is nothing yet to anchor the chain.
   */
  private head: string | undefined
  /** A state directory whose trail already held records when this chain began, so the chain start is written on the first append. */
  private declare: { readonly firstSeq: number; readonly prevHash: string } | undefined
  /**
   * Why this instance cannot continue the chain on storage. The records are still made and kept in memory — a management panel
   * that reads `GET audit` keeps working — but none is appended: an append above a trail the chain does not hold would be the very
   * mixing the chain exists to expose, and `problem` says so to every reader.
   */
  private unchained?: string

  /**
   * @param stateDir the instance state directory the JSON Lines trail is appended to, or `undefined` for memory only
   * @param synchronize the call that hands the trail to storage; a test supplies one that fails, to hold the boundary
   */
  constructor(private readonly stateDir: string | undefined, private readonly credentialDigest: (credentialId: string) => string,
    private readonly now: () => number = () => Date.now(), private readonly synchronize: (fd: number, directory: string, created: boolean) => void = filesync) {
    // The first record a reopened instance numbers must follow the trail already on storage, so the trail is recovered now,
    // not when the file is first appended to: the sequence continues it, a torn tail left by a crash is remembered so the first
    // append repairs the file before writing, and the head of the chain is where the next record's `prevHash` continues from.
    if (stateDir !== undefined) {
      const recovered = recoverTrail(join(stateDir, MANAGEMENT_AUDIT_FILE))
      this.sequence = recovered.last
      this.torn = recovered.complete
      this.head = recovered.head ?? GENESIS_HASH
      if (recovered.problem !== undefined) this.unchained = `Cannot continue the management audit chain: ${recovered.problem}`
      // A trail that already holds records and no chain yet starts one at the next record, from the genesis: the start is declared
      // on disk, so a verifier reads the records before it as an unchained legacy prefix instead of a chain missing its genesis.
      else if (recovered.head === undefined && recovered.last > 0) this.declare = { firstSeq: recovered.last + 1, prevHash: GENESIS_HASH }
    }
  }

  /**
   * Record one action by `actor`, through the credential it presented, numbering it and appending it to the trail.
   * @throws AuditRecordTooLargeError when the record would not fit one trail line; nothing is numbered or written.
   */
  record(actor: AuditActor, entry: AuditEntry): AuditRecord {
    const record = this.numbered(actor, entry)
    this.append(record, false)
    // A line that could not be written is not on the trail, so the chain must not name it as the next record's predecessor: the
    // trail stays as storage has it and this instance records nothing more there (`problem` says why).
    if (this.unwritable !== undefined) this.unchained = this.unwritable
    return record
  }

  /** Number and keep one record in memory; its append is the caller's step, so a durable one can synchronize it. */
  private numbered(actor: AuditActor, entry: AuditEntry): AuditRecord {
    // Only a person gets its name digest: the instance and a deployment acting in code are not people to trace.
    const actorDigest = entry.actor === 'deployment' || entry.actor === 'service' ? {} : { actorDigest: this.credentialDigest(entry.actor) }
    const body = { seq: this.sequence + 1, at: new Date(this.now()).toISOString(), ...entry, ...actorDigest,
      via: { credentialId: actor.credentialId, credential: this.credentialDigest(actor.credentialId) } }
    // Everything that can make a record unwritable is decided here, before the sequence is taken: the line has to be one the
    // trail can hold (`AuditRecordTooLargeError`) and one RFC 8785 can canonicalize, or the chain digest cannot be taken at all.
    // Burning a number on a record that is then refused would leave the trail numbering past a gap for good.
    if (Buffer.byteLength(JSON.stringify({ ...body, prevHash: GENESIS_HASH, hash: GENESIS_HASH })) > LINE_LIMIT) {
      throw new AuditRecordTooLargeError(`The audit record does not fit one trail line of ${LINE_LIMIT} bytes`)
    }
    try { canonicalJson(body) } catch (error) {
      throw new AuditUnencodableError(`The audit record cannot be canonicalized: ${reason(error)}`)
    }
    // The sequence is consumed only now, and the link is taken over exactly the bytes `append` writes.
    const unchained = body as typeof body & { seq: number }
    this.sequence = unchained.seq
    // Every record this instance makes is chained: the link is computed at numbering time, so the record in memory and the line
    // on disk hash the same, and the head moves only once the record exists. An instance that cannot continue the chain keeps the
    // record without a link rather than naming a predecessor it does not have.
    const record = (this.unchained === undefined
      ? { ...unchained, ...chainLink(unchained, this.head ?? GENESIS_HASH) }
      : unchained) as AuditRecord
    if (this.unchained === undefined) this.head = record.hash
    this.records.push(record)
    if (this.records.length > AUDIT_MEMORY_LIMIT) this.records.shift()
    return record
  }

  /**
   * Record a security-sensitive change, or fail: the record is kept in memory, appended, and synchronized to storage, and
   * returns only once all three succeeded. A change that could not be recorded durably is refused before it happens, so a
   * credential never comes into existence, or stops existing, without a record that outlives a crash.
   * @throws UndurableAuditError when the trail could not be written or synchronized; the caller must not act on it.
   * @throws AuditRecordTooLargeError when the record would not fit one trail line; nothing is numbered or written.
   */
  recordDurably(actor: AuditActor, entry: AuditEntry): AuditRecord {
    return this.durable(actor, entry)
  }

  /**
   * Append a durable record and synchronize the trail, bypassing the routine append's "never fails the action" rule: the
   * returned record is on storage, and any failure to write or to synchronize throws.
   * @throws UndurableAuditError when the trail could not be written or synchronized; the caller must not act on it.
   */
  durable(actor: AuditActor, entry: AuditEntry): AuditRecord {
    // Unlike `record`, the append here synchronizes the trail: the record returns only from stable storage, and a failed
    // write or sync throws instead of leaving the caller to act on a record that is only in the page cache.
    if (this.unchained !== undefined) {
      // Nothing durable can be recorded while the chain cannot be continued: the change is refused, exactly as it is when the
      // trail itself cannot be written, and the in-memory record says plainly that it is not on storage.
      return this.undurable(actor, entry, this.unchained)
    }
    const record = this.numbered(actor, entry)
    this.append(record, true)
    if (this.stateDir === undefined || this.unwritable === undefined) return record
    // The record is in memory only, so it is not part of the chain on storage either: the next record must not name a head that
    // was never written, and nothing more is appended to this trail.
    this.unchained = this.unwritable
    // The in-memory record says so plainly, so a reader of `GET audit` never mistakes it for a durable one.
    this.records.splice(this.records.findIndex(item => item.seq === record.seq), 1, { ...record, error: UNDURABLE })
    throw new UndurableAuditError(AUDIT_UNAVAILABLE)
  }

  /**
   * Keep one record in memory, mark it `not-durably-recorded` and refuse the caller: what an append that could not reach
   * stable storage, or a chain this instance must not extend, leaves behind.
   * @throws UndurableAuditError always; the caller must not act on it.
   */
  private undurable(actor: AuditActor, entry: AuditEntry, why: string): never {
    const record = this.numbered(actor, entry)
    this.records.splice(this.records.findIndex(item => item.seq === record.seq), 1, { ...record, error: UNDURABLE })
    this.unwritable = why
    throw new UndurableAuditError(AUDIT_UNAVAILABLE)
  }

  /** Records newest first, for the `GET audit` route; `after` keeps only those numbered above it and `limit` bounds the page. */
  list(options: { after?: number; limit?: number } = {}): AuditRecord[] {
    const limit = options.limit ?? 100
    return this.records.filter(record => options.after === undefined || record.seq > options.after)
      .slice(-limit).reverse()
  }

  /**
   * Why nothing more is written to the trail: it cannot be appended to, or its chain cannot be continued from what storage holds.
   * Either way the in-memory records are unaffected, and a reader is told rather than left with a trail that quietly stopped.
   */
  get problem(): string | undefined {
    return this.unchained ?? this.unwritable
  }

  /** Close the trail file; a stopped instance appends nothing more. */
  dispose(): void {
    if (this.fd === undefined) return
    try { closeSync(this.fd) } catch { /* A closed or vanished file needs nothing more. */ }
    this.fd = undefined
  }

  /**
   * Append one line, opening and checking the file lazily. A routine appends the line and reports a failure without failing
   * the action; a durable append then synchronizes the file to storage, so the record has left the page cache.
   */
  private append(record: AuditRecord, durable: boolean): void {
    if (this.stateDir === undefined) return
    if (this.unchained !== undefined) return
    // The bytes written are the record's own: the chain digest was taken over exactly this record, so the line is never
    // rewritten here. A record that would not fit the line limit is refused before it is numbered (see `numbered`).
    const line = `${JSON.stringify(record)}\n`
    try {
      const fd = this.fd ?? this.open(this.stateDir)
      writeSync(fd, line)
      // Every byte of the line is in the file, but possibly only in the page cache: a durable append waits for the device.
      if (durable) this.sync(fd)
      this.unwritable = undefined
    } catch (error) {
      this.unwritable = `Cannot append the management audit trail: ${reason(error)}`
    }
  }

  /**
   * Hand the trail to stable storage through the injected `synchronize`, which returns only once the device accepted the
   * append; the directory entry of a trail this instance created is included on that first synchronization.
   */
  private sync(fd: number): void {
    this.synchronize(fd, this.stateDir!, this.created)
    this.created = false
  }

  /**
   * Open the trail for appending inside a private state directory: `0700` (created when absent), `O_NOFOLLOW` so a symlink
   * planted in place of the trail is refused, and `0600` so the trail stays private like the token beside it.
   */
  private open(directory: string): number {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if ((lstatSync(directory).mode & 0o077) !== 0) throw new Error('the state directory is not private')
    const path = join(directory, MANAGEMENT_AUDIT_FILE)
    // A file that does not exist yet is created here; its directory entry is synchronized on the first durable append. A trail
    // that already exists was written by an earlier instance, and the constructor has already continued its numbering.
    if (!existsSync(path)) this.created = true
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
    try {
      fchmodSync(fd, 0o600)
      // A crash may have left a torn tail after the last complete record. The repair cuts it off and synchronizes the cut
      // before anything is appended: the next record must begin its own line, not be glued to the fragment.
      if (this.torn !== undefined && fstatSync(fd).size > this.torn) {
        ftruncateSync(fd, this.torn)
        fdatasyncSync(fd)
      }
      this.torn = undefined
      // A chain that starts above a trail already on storage is declared before the first record it covers: the declaration is
      // written whole, renamed into place and the directory synchronized, so a verifier either sees it or sees no chain at all.
      if (this.declare !== undefined) {
        declareChainStart(directory, this.declare)
        this.declare = undefined
      }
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
 * **Delegation.** A caller may issue only for **its own operator id**, with a scope set it holds itself, so
 * `credentials:write` administers credentials over the caller's own authority and is neither a route to a wider scope nor a
 * way to act under another operator's name: the audit names the operator a credential was issued as, and only the operator
 * that issued a credential can obtain one under that name. Reassigning a scope an operator should lose is therefore a new
 * issuance by that operator, or a revocation of its current credential, not an issuance in its name by somebody else.
 * Rotation and revocation are delegation-neutral: the caller is named as their actor, so either one never needs the retired
 * secret. The deployment bootstraps a credential in code by issuing for any name it chooses
 * (`ManagementPrincipals.issueOperator`), which is the trusted provisioning step the HTTP lifecycle does not offer
 * (`docs/010-management-api.md`).
 */
export class OperatorLifecycle {
  /** The operations in flight: a lifecycle change is a read-check-write sequence, so only one may run at a time. */
  private running = false

  constructor(private readonly principals: ManagementPrincipals, private readonly audit: ManagementAudit,
    private readonly digests: CredentialDigests, private readonly now: () => number = () => Date.now()) {}

  /**
   * Run one lifecycle change exclusively. Each is a check-then-act sequence over the credential store, so two at once could
   * both pass a check and act on the same credential; a second one arriving while the first runs is refused, which the caller
   * sees as `409` and can retry.
   */
  private exclusive<T>(operation: () => T): T {
    if (this.running) throw new CredentialError('conflict', 'Another operator credential change is in progress')
    this.running = true
    try { return operation() } finally { this.running = false }
  }

  /**
   * Issue a credential for `request.target` within `actor`'s own scopes; a refused request is audited and rethrown. The trail
   * says what was intended before the credential exists and what became of it after, so an intent is never read as a change.
   */
  issue(actor: AuditActor, request: IssueRequest): { credential: string; status: CredentialStatus; audit: AuditRecord } {
    return this.exclusive(() => this.issuing(actor, request))
  }

  private issuing(actor: AuditActor, request: IssueRequest): { credential: string; status: CredentialStatus; audit: AuditRecord } {
    const at = this.now()
    const expiresAt = request.expiresAt ?? at + DEFAULT_OPERATOR_TTL_MS
    let intent: AuditRecord
    try {
      this.delegation(actor, request)
      this.future(expiresAt, at)
      if (this.principals.status(request.credentialId) !== undefined) {
        throw new CredentialError('conflict', `Credential ${request.credentialId} already exists`)
      }
      // The intent is on storage before the credential exists: one whose intent cannot be recorded is never issued.
      intent = this.audit.recordDurably(actor, { action: 'credential.issue', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: request.credentialId }, result: 'intent' })
    } catch (error) {
      this.refused(actor, 'credential.issue.refused', 'credential', request.credentialId, error)
      throw error
    }
    try {
      const issued = this.principals.issue({ actor: actor.operatorId, operatorId: request.target,
        credentialId: request.credentialId, scopes: request.scopes }, expiresAt)
      // The applied record completes the intent with the digest of the secret the principal minted. It is synchronized too,
      // so a restart can tell a completed change from one whose intent has no terminal record.
      const applied: AuditEntry = { action: 'credential.issue', actor: actor.operatorId, scope: 'credentials:write',
      target: { kind: 'credential', id: request.credentialId }, newDigest: this.digests.digest(issued.credential),
      result: 'applied', error: `issued after intent ${intent.seq}` }
      let audit: AuditRecord
      try {
        audit = this.audit.durable(actor, applied)
      } catch (error) {
        // The secret was minted but cannot be reported durably, so it is withdrawn: a credential nobody holds a record of
        // must not stay live either.
        this.principals.discard(request.credentialId)
        throw error
      }
      return { ...issued, audit }
    } catch (error) {
      this.outcomeFailed(actor, 'credential.issue', { kind: 'credential', id: request.credentialId }, intent, error)
      throw error
    }
  }

  /**
   * Rotate the credential `previousId` names into `request.credentialId`: the old secret stops working on the next request and
   * the new one starts. The retired credential is named by its id, so its secret never has to be presented again.
   */
  rotate(actor: AuditActor, previousId: string, request: IssueRequest): CredentialRotation & { audit: readonly AuditRecord[] } {
    return this.exclusive(() => this.rotating(actor, previousId, request))
  }

  private rotating(actor: AuditActor, previousId: string, request: IssueRequest): CredentialRotation & { audit: readonly AuditRecord[] } {
    const at = this.now()
    const expiresAt = request.expiresAt ?? at + DEFAULT_OPERATOR_TTL_MS
    const previousDigest = this.principals.digestOf(previousId)
    let intent: AuditRecord
    try {
      this.delegation(actor, request)
      this.owned(actor, previousId, 'rotation')
      this.future(expiresAt, at)
      if (this.principals.status(previousId) === undefined) throw new CredentialError('invalid', `Credential ${previousId} is not active`)
      if (this.principals.status(request.credentialId) !== undefined) {
        throw new CredentialError('conflict', `Credential ${request.credentialId} already exists`)
      }
      // The intent names the credential being replaced and is on storage before the secret changes.
      intent = this.audit.recordDurably(actor, { action: 'credential.rotate', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: previousId }, previousDigest, result: 'intent' })
    } catch (error) {
      this.refused(actor, 'credential.rotate.refused', 'credential', previousId, error)
      throw error
    }
    try {
      const rotated = this.principals.rotate(previousId, { actor: actor.operatorId, operatorId: request.target,
        credentialId: request.credentialId, scopes: request.scopes }, expiresAt)
      const retiredId = rotated.previousCredentialId
      const newDigest = this.digests.digest(rotated.credential)
      // Two applied records complete the intent, and both are synchronized before the previous credential is ended: a trail
      // that cannot record the rotation leaves the old credential working and the replacement unused, never the operator
      // holding neither.
      const retired = this.audit.durable(actor, { action: 'credential.rotate', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: retiredId }, previousDigest, newDigest, result: 'applied',
        error: `superseded by ${request.credentialId} after intent ${intent.seq}` })
      const issued = this.audit.durable(actor, { action: 'credential.rotate', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: request.credentialId }, previousDigest, newDigest, result: 'applied', error: `supersedes ${retiredId}` })
      this.principals.commitRotation(retiredId, request.credentialId)
      // The answer describes the rotation as it now stands: the previous credential has ended, and the replacement is active.
      return { ...rotated, previous: this.principals.status(retiredId) ?? rotated.previous, audit: [retired, issued] }
    } catch (error) {
      // A replacement whose rotation cannot be recorded is withdrawn, so it is neither live nor undisclosed: the caller heard an
      // error and the old credential still works, and no credential exists that nobody was told about.
      this.principals.discard(request.credentialId)
      this.outcomeFailed(actor, 'credential.rotate', { kind: 'credential', id: previousId }, intent, error)
      throw error
    }
  }

  /**
   * Revoke the credential `credentialId` names; it is refused on the next request. The record names the credential being
   * ended, so revoking another operator's credential is attributable to the caller without a delegation check.
   */
  revoke(actor: AuditActor, credentialId: string): { status: CredentialStatus; audit: AuditRecord } {
    return this.exclusive(() => this.revoking(actor, credentialId))
  }

  private revoking(actor: AuditActor, credentialId: string): { status: CredentialStatus; audit: AuditRecord } {
    const previousDigest = this.principals.digestOf(credentialId)
    let intent: AuditRecord
    try {
      this.owned(actor, credentialId, 'revocation')
      // The credential must be active before anything is claimed about it: an unknown or ended credential gets a refusal and
      // no intent, so the trail never says a revocation was attempted on a credential that was not there.
      if (!this.active(credentialId)) throw new CredentialError('invalid', `Credential ${credentialId} is not active`)
      // The intent is on storage before the credential stops working: one whose intent cannot be recorded keeps working.
      intent = this.audit.recordDurably(actor, { action: 'credential.revoke', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: credentialId }, previousDigest, result: 'intent' })
    } catch (error) {
      this.refused(actor, 'credential.revoke.refused', 'credential', credentialId, error)
      throw error
    }
    try {
      const status = this.principals.revoke(credentialId, actor)
      const audit = this.audit.durable(actor, { action: 'credential.revoke', actor: actor.operatorId, scope: 'credentials:write',
        target: { kind: 'credential', id: status.credentialId }, previousDigest, newDigest: REVOKED, result: 'applied',
        error: `revoked after intent ${intent.seq}` })
      return { status, audit }
    } catch (error) {
      this.outcomeFailed(actor, 'credential.revoke', { kind: 'credential', id: credentialId }, intent, error)
      throw error
    }
  }

  /**
   * Record that a change's intent did not apply, as durably as the change itself would have been: the terminal record is
   * synchronized, so a restart never leaves an intent whose outcome is only in memory.
   */
  private outcomeFailed(actor: AuditActor, action: AuditAction, target: MutationTarget, intent: AuditRecord, error: unknown): void {
    try {
      this.audit.durable(actor, { action, actor: actor.operatorId, scope: 'credentials:write', target, result: 'refused',
        error: `intent ${intent.seq} did not apply: ${reason(error)}` })
    } catch {
      // The original failure is what the caller must act on; the intent itself stays durable and is read as pending.
    }
  }

  /**
   * Refuse a lifecycle operation on a credential issued for another operator: rotate and revoke are bound to the caller's own
   * operator id exactly as issuance is, so `credentials:write` cannot end or replace a higher-privileged operator's
   * credential, and an operator's audit records come only from actions on its own credentials.
   */
  private owned(actor: AuditActor, credentialId: string, action: string): void {
    const status = this.principals.status(credentialId)
    if (status !== undefined && status.operatorId !== actor.operatorId) {
      throw new CredentialError('forbidden', `${action} is limited to the issuer's own credentials, not ${credentialId}`)
    }
  }

  /** Whether a credential is held and still active, which a revocation requires before its intent is recorded. */
  private active(credentialId: string): boolean {
    return this.principals.status(credentialId)?.state === 'active'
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
    if (request.target !== actor.operatorId) {
      throw new CredentialError('forbidden', `A credential is issued only for its issuer's own operator id, not for ${request.target}`)
    }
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
