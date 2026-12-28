/**
 * K-11.4 authorization freshness and the dispatch linearization point (ADR §6.2.2, issue #120).
 *
 * ADR §6.2.1 binds a broker request to a caller and a grant. This module decides *how current* that
 * binding must be and *when* an operation becomes irrevocably started. After its point-of-use check
 * passed, the broker mints a single-use **dispatch ticket** bound to the authorization revision; the
 * dispatch authority accepts it in one commit against the current authorization state and the current
 * watermark, and that `started` commit — deliberately *before* the external call — is the
 * **linearization point**:
 *
 * - a revocation that committed first bumps the revision, revokes every outstanding ticket of the grant
 *   and publishes the watermark, so a start that arrives afterwards finds its ticket revoked and the
 *   operation never starts;
 * - a start that reached the revocation barrier first is already `started` at revision `N`, so a later
 *   revocation observes it as started, fences the in-flight call and records `fencedBy`;
 * - a crash between `started` and the external call leaves a ledger entry without `settled`: it is
 *   reported as `started, outcome unknown`, refuses new tickets for that grant and is never retried.
 *
 * The watermark (issue #121, decision D9) is a host-owned, signed, monotonic file owned by the
 * credential account. The dispatch authority reads it under the revocation barrier, and a missing,
 * unreadable, malformed, misowned or insecurely permissioned watermark, one older than a revision this
 * authority already accepted, or one that disagrees with the coordinator refuses as
 * `authorization_stale`. Ordering is decided by the revision, never by the wall clock; `expiresAt` is
 * checked in addition, so a skewed clock cannot extend or revive a ticket.
 *
 * This is protocol-level control in trusted host code: not an OS or UID boundary (K-1/K-2), and it
 * narrows no credential (K-11.3). The signature detects truncation and rollback; a holder of the key
 * can still forge the file, which is the credential-domain residual D9 accepts.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { RECORD_MODE } from './records.ts'

/** The ledger states of a dispatch ticket: issued, started (the linearization point), then settled or failed; a ticket revoked before its start stays revoked. */
export type DispatchState = 'issued' | 'started' | 'settled' | 'failed' | 'revoked'

/** The authorization state `s` of ADR §6.2.2: what a decision was made against. */
export interface AuthorizationTuple {
  /** The Ticket this authorization state belongs to; present in host-produced tuples, optional for older fixtures. */
  ticketId?: string
  ticketGeneration: number
  assignmentGeneration: number
  grantId: string
  grantGeneration: number
  mandateGeneration: number
  policyVersion: string
  /** Advanced by every revocation; ordering uses it and never wall-clock time. */
  revocationEpoch: number
}

/** One dispatch ticket as the ledger holds it. */
export interface DispatchTicketRecord {
  ticketId: string
  /** The single-use secret half of the ticket; never published and never written to the audit trail. */
  nonce: string
  grantId: string
  grantGeneration: number
  assignmentId: string
  /** A keyed SHA-256 over the operation identity and its payload; one ticket never covers another operation. */
  operationDigest: string
  /** The authorization state the decision was made against. */
  s: AuthorizationTuple
  /** The revision the decision was made at. */
  revision: number
  state: DispatchState
  issuedAt: number
  expiresAt: number
  /** When the `started` commit happened: the linearization point. */
  linearizedAt?: number
  settledAt?: number
  /** The event that fenced this ticket `issued`→`revoked` or fenced it while it was in flight. */
  fencedBy?: string
  /** Why the external operation failed after it had started, for `failed`. */
  failure?: string
}

/** The stable codes the dispatch authority refuses with: ADR §6.2.2's ticket codes plus the two this slice adds. */
export type DispatchCode =
  | 'ticket_stale' | 'ticket_revoked' | 'ticket_expired' | 'ticket_unknown' | 'ticket_malformed'
  | 'replay_detected' | 'replay_cache_exhausted'
  /** The decision is against an outdated, superseded or unverifiable authorization state. */
  | 'authorization_stale'
  /** An earlier start of this grant was never settled; its outcome is unknown. */
  | 'outcome_unknown'

/** A refusal of the dispatch authority. */
export class DispatchRefusal extends Error {
  constructor(readonly code: DispatchCode, message: string) {
    super(message)
    this.name = 'DispatchRefusal'
  }
}

const ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,128}$/
const NONCE_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/
const DIGEST_PATTERN = /^[0-9a-f]{64}$/

/** A fresh dispatch ticket id (`t-<32 hex>`). */
export const newDispatchTicketId = (): string => `t-${randomBytes(16).toString('hex')}`

/** A fresh dispatch ticket nonce: the single-use secret the authority accepts exactly once. */
export const newDispatchNonce = (): string => randomBytes(24).toString('hex')

/** A stable digest of any text; the ledger and the audit row carry this and never the payload. */
export const stableDigest = (text: string): string => createHash('sha256').update('dsh-dispatch-digest\0').update(text).digest('hex')

/**
 * The operation identity a ticket covers: the operation, its Assignment generation and its payload. Two
 * different payloads never share a ticket, and a ticket is never valid for a different digest.
 */
export const operationDigestOf = (input: { op: string; assignmentId: string; assignmentGeneration: number; payload: string }): string =>
  stableDigest(`${input.op}\n${input.assignmentId}\n${input.assignmentGeneration}\n${input.payload}`)

/** What a broker decision passes to the dispatch authority. */
export interface DispatchTicketRequest {
  ticketId: string
  nonce: string
  revision: number
  s: AuthorizationTuple
  operationDigest: string
  expiresAt: number
}

/** What a start names: the ticket's nonce (its single-use secret) and the digest that must still match. */
export interface StartRequest { nonce: string; operationDigest: string }

/** The accepted start: the ticket, and when it was linearized. */
export interface StartAcceptance { ok: true; ticket: DispatchTicketRecord; linearizedAt: number }

const tupleKey = (s: AuthorizationTuple): string =>
  [s.ticketGeneration, s.assignmentGeneration, s.grantId, s.grantGeneration, s.mandateGeneration, s.policyVersion, s.revocationEpoch].join('|')

const checkTuple = (s: AuthorizationTuple): void => {
  if (!ID_PATTERN.test(s.grantId)) throw new DispatchRefusal('ticket_malformed', 'The authorization state names no grant')
  if (!Number.isInteger(s.grantGeneration) || s.grantGeneration < 1) throw new DispatchRefusal('ticket_malformed', 'The grant generation is invalid')
  if (!Number.isInteger(s.ticketGeneration) || s.ticketGeneration < 1) throw new DispatchRefusal('ticket_malformed', 'The Ticket generation is invalid')
  if (!Number.isInteger(s.assignmentGeneration) || s.assignmentGeneration < 1) throw new DispatchRefusal('ticket_malformed', 'The Assignment generation is invalid')
  if (!Number.isInteger(s.revocationEpoch) || s.revocationEpoch < 0) throw new DispatchRefusal('ticket_malformed', 'The revocation epoch is invalid')
  if (!Number.isInteger(s.mandateGeneration) || s.mandateGeneration < 0) throw new DispatchRefusal('ticket_malformed', 'The mandate generation is invalid')
  if (typeof s.policyVersion !== 'string' || s.policyVersion.length === 0 || s.policyVersion.length > 128)
    throw new DispatchRefusal('ticket_malformed', 'The Policy version is invalid')
}

/** True when two tuples describe the same authorization state. */
export const sameTuple = (left: AuthorizationTuple, right: AuthorizationTuple): boolean =>
  left.ticketGeneration === right.ticketGeneration && left.assignmentGeneration === right.assignmentGeneration
  && left.grantId === right.grantId && left.grantGeneration === right.grantGeneration && left.mandateGeneration === right.mandateGeneration
  && left.policyVersion === right.policyVersion && left.revocationEpoch === right.revocationEpoch

/** A freshness probe that could not establish the watermark: this is a refusal, never an extension. */
export interface WatermarkFailure { ok: false; code: 'authorization_stale'; message: string }

/**
 * The watermark a probe read: its monotonic revision, the revocation epoch it carries and the digest of
 * the signed content it read. The epoch is descriptive for ordering (the revision is the only primitive),
 * but it is fenced against in-flight tickets, so a restart reads it back instead of starting from 0.
 */
export interface Watermark { ok: true; revision: number; revocationEpoch: number; digest: string }

/** The freshness source: reads the coordinator's signed monotonic watermark. Called under the barrier. */
export interface FreshnessProbe { read(): Watermark | WatermarkFailure }

/** The signed watermark body. `revision` is the only ordering primitive; fields after it are descriptive. */
export interface WatermarkBody { v: 1; revision: number; revocationEpoch: number; updatedAt: number }

/** The signature over a watermark body: HMAC-SHA-256 over its compact JSON. */
export const signWatermark = (body: WatermarkBody, key: Buffer): string =>
  `hmac-sha256:${createHmac('sha256', key).update(JSON.stringify(body)).digest('hex')}`

/** Compares two signatures in constant time, so a mismatch says nothing about how much of one was right. */
export const sameSignature = (expected: string, given: string): boolean => {
  const left = Buffer.from(expected, 'utf8'), right = Buffer.from(given, 'utf8')
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right)
}

/** The digest of a published watermark: its body, its signature and the previous digest, so a rollback cannot be replayed as new. */
export const watermarkDigest = (body: WatermarkBody, signature: string, previous?: string): string =>
  stableDigest(`${JSON.stringify(body)}\n${signature}\n${previous ?? ''}`)

/** The directory mode the watermark's parent must have: writable by its owner only. */
export const WATERMARK_DIRECTORY_MODE = 0o700

/**
 * The reference freshness source (decision D9): a host-owned, signed, monotonic watermark file. It is
 * stored where the credential account owns it (`<stateDir>/credentials/freshness-watermark.json`, mode
 * 0600, its directory 0700) and read here under the revocation barrier; the file name and mode are the
 * location the deployment documents. Anything that cannot be established fails closed.
 */
export class WatermarkFileProbe implements FreshnessProbe {
  constructor(readonly path: string, private readonly key: Buffer) {}

  read(): Watermark | WatermarkFailure {
    const problem = this.locationProblem()
    if (problem !== undefined) return watermarkFailure(problem)
    let text: string
    try {
      const stats = lstatSync(this.path)
      if (!stats.isFile() || stats.isSymbolicLink()) return watermarkFailure('The freshness watermark is not a regular file')
      if (typeof process.getuid === 'function' && stats.uid !== process.getuid())
        return watermarkFailure('The freshness watermark is not owned by the service user')
      if ((stats.mode & 0o077) !== 0) return watermarkFailure('The freshness watermark is readable or writable by another user')
      text = readFileSync(this.path, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return watermarkFailure(code === 'ENOENT' ? ABSENT : `The freshness watermark is unreadable: ${String(error)}`)
    }
    return this.parse(text)
  }

  /**
   * The watermark's location must be a plain absolute path inside its own directory: the path comes from the
   * deployment's state directory, never from a request, and a relative or traversal segment would let this
   * probe read or replace a file outside the credential directory.
   */
  private locationProblem(): string | undefined {
    if (!isAbsolute(this.path) || this.path.split('/').includes('..')) return 'The freshness watermark path is not an absolute path without parent segments'
    if (basename(this.path) === '..' || basename(this.path) === '.' || basename(this.path).length === 0) return 'The freshness watermark path names no file'
    return undefined
  }

  /** Verifies an already-read watermark body and signature. */
  verify(text: string): Watermark | WatermarkFailure { return this.parse(text) }

  private parse(text: string): Watermark | WatermarkFailure {
    let parsed: { body?: unknown; signature?: unknown; previous?: unknown }
    try {
      parsed = JSON.parse(text) as typeof parsed
    } catch {
      return watermarkFailure('The freshness watermark is not valid JSON')
    }
    const raw = parsed?.body as Record<string, unknown> | undefined
    const revision = raw?.revision, epoch = raw?.revocationEpoch
    if (!raw || raw.v !== 1 || typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0
      || typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 0 || typeof raw.updatedAt !== 'number'
      || typeof parsed.signature !== 'string' || (parsed.previous !== undefined && typeof parsed.previous !== 'string'))
      return watermarkFailure('The freshness watermark is incomplete')
    const body: WatermarkBody = { v: 1, revision, revocationEpoch: epoch, updatedAt: raw.updatedAt }
    if (!sameSignature(signWatermark(body, this.key), parsed.signature))
      return watermarkFailure('The freshness watermark signature does not verify')
    return { ok: true, revision, revocationEpoch: body.revocationEpoch, digest: watermarkDigest(body, parsed.signature, parsed.previous) }
  }

  /**
   * Publishes the next revision. The caller holds the revocation barrier, so no start can read the file
   * between this read and the rename; the rename itself is atomic and the content is fsynced first.
   * Only an absent file may be created; an unreadable, misowned or mispermissioned one refuses, so a
   * broken watermark is never silently replaced by a fresh one.
   */
  publish(body: Omit<WatermarkBody, 'v' | 'updatedAt'>, at: number): Watermark {
    const current = this.read()
    if (!current.ok) {
      if (!(current.message === ABSENT)) throw new DispatchRefusal(current.code, current.message)
      if (!Number.isInteger(body.revision) || body.revision < 0)
        throw new DispatchRefusal('authorization_stale', 'A watermark revision must be a non-negative integer')
      return this.write(body, at, undefined)
    }
    if (!Number.isInteger(body.revision) || body.revision <= current.revision)
      throw new DispatchRefusal('authorization_stale', 'A watermark revision must move forward')
    if (!Number.isInteger(body.revocationEpoch) || body.revocationEpoch < 0)
      throw new DispatchRefusal('ticket_malformed', 'The revocation epoch is invalid')
    return this.write(body, at, current.digest)
  }

  /** Writes one watermark body atomically: fsync the temp file, rename it into place. */
  private write(body: Omit<WatermarkBody, 'v' | 'updatedAt'>, at: number, previous: string | undefined): Watermark {
    const problem = this.locationProblem()
    if (problem !== undefined) throw new DispatchRefusal('authorization_stale', problem)
    // The temp file lives in the watermark's own private directory (0600), never beside it.
    const directory = dirname(this.path)
    mkdirSync(directory, { recursive: true, mode: WATERMARK_DIRECTORY_MODE })
    const full: WatermarkBody = { v: 1, revision: body.revision, revocationEpoch: body.revocationEpoch, updatedAt: at }
    const signature = signWatermark(full, this.key)
    const content = `${JSON.stringify({ body: full, signature, previous })}\n`
    const temporary = join(directory, `.${basename(this.path)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`)
    const fd = openSync(temporary, 'wx', RECORD_MODE)
    try {
      writeSync(fd, content)
      fsyncSync(fd)
    } catch (error) {
      closeSync(fd)
      try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
      throw error
    }
    closeSync(fd)
    try {
      chmodSync(temporary, RECORD_MODE)
      renameSync(temporary, this.path)
    } catch (error) {
      try { rmSync(temporary, { force: true }) } catch { /* best effort */ }
      throw error
    }
    return { ok: true, revision: full.revision, revocationEpoch: full.revocationEpoch, digest: watermarkDigest(full, signature, previous) }
  }
}

/** The message a read returns for an absent watermark, so a first publish can tell absence from damage. */
export const ABSENT = 'The freshness watermark does not exist'

const watermarkFailure = (message: string): WatermarkFailure => ({ ok: false, code: 'authorization_stale', message })

/**
 * The dispatch authority of one instance: the dispatch-ticket ledger with its states, the revocation
 * barrier, the freshness probe and the audit ledger every decision is appended to.
 *
 * Its mutating methods are synchronous on purpose: one start or one revocation runs to completion inside
 * the process that holds the barrier, so the two can never interleave and one wholly precedes the other.
 * The ledger entry is appended before the in-memory state moves, so a crash between the two leaves at
 * worst a start that was recorded and not yet observed, never a start that was observed and not recorded.
 */
export class DispatchAuthority {
  private readonly tickets = new Map<string, DispatchTicketRecord>()
  private readonly byNonce = new Map<string, string>()
  /** The highest revision this authority accepted or observed: a watermark below it is a rollback. */
  private accepted = 0
  private held = false

  constructor(readonly options: DispatchOptions) {}

  private clock(): number { return this.options.now?.() ?? Date.now() }

  /** The watermark location this authority reads (panel, diagnostics and documentation). */
  get watermarkPath(): string | undefined { return this.options.freshness instanceof WatermarkFileProbe ? this.options.freshness.path : undefined }

  /** True while a revocation or a start holds the barrier. */
  get barrierHeld(): boolean { return this.held }

  /** The highest revision this authority accepted, as the ledger sees it. */
  get acceptedRevision(): number { return this.accepted }

  /**
   * Adopts the revision floor of a persisted watermark at startup. Without it a restart forgets the
   * highest revision it accepted, so a watermark rolled back across the restart would be accepted as
   * fresh; the same read that seeds the grant authority seeds this one (#300).
   */
  adoptAcceptedRevision(revision: number): boolean {
    if (!Number.isInteger(revision) || revision < 0) return false
    if (revision <= this.accepted) return false
    this.accepted = revision
    return true
  }

  /** Every ledger entry, oldest first, as copies. */
  list(): DispatchTicketRecord[] { return [...this.tickets.values()].map(copy) }

  /** One ticket by id, as a copy. */
  get(ticketId: string): DispatchTicketRecord | undefined {
    const ticket = this.tickets.get(ticketId)
    return ticket === undefined ? undefined : copy(ticket)
  }

  /** Every ticket of one grant, as copies. */
  forGrant(grantId: string): DispatchTicketRecord[] { return this.list().filter(ticket => ticket.grantId === grantId) }

  /** The `started` entry of a grant that never settled, if any: the outcome of that operation is unknown. */
  unresolved(grantId: string): DispatchTicketRecord | undefined {
    for (const ticket of this.tickets.values()) if (ticket.grantId === grantId && ticket.state === 'started') return copy(ticket)
    return undefined
  }

  /** Runs `body` under the revocation barrier. A nested acquisition joins the held barrier. */
  private underBarrier<T>(body: () => T): T {
    if (this.held) return body()
    this.held = true
    try {
      return body()
    } finally {
      this.held = false
    }
  }

  /**
   * The freshness read every decision and every start performs under the barrier: the watermark must be
   * readable, must not be older than a revision this authority already accepted, and must agree with the
   * coordinator's current revision. Anything else is `authorization_stale`.
   */
  private freshRevision(): number {
    const read = this.options.freshness.read()
    if (!read.ok) throw new DispatchRefusal(read.code, read.message)
    if (read.revision < this.accepted)
      throw new DispatchRefusal('authorization_stale', 'The freshness watermark is older than a revision this authority already accepted')
    if (read.revision !== this.options.current().revision)
      throw new DispatchRefusal('authorization_stale', 'The authorization revision has moved since the decision')
    this.accepted = Math.max(this.accepted, read.revision)
    return read.revision
  }

  /**
   * Step 1 of ADR §6.2.2: mint a dispatch ticket for a decision made at `revision`, under `s`. A grant
   * with an unresolved start gets no new ticket, and a nonce is never issued twice.
   */
  issue(request: DispatchTicketRequest): DispatchTicketRecord {
    return this.underBarrier(() => {
      if (!ID_PATTERN.test(request.ticketId) || !NONCE_PATTERN.test(request.nonce) || !DIGEST_PATTERN.test(request.operationDigest)
        || !Number.isInteger(request.expiresAt) || request.expiresAt <= 0)
        throw new DispatchRefusal('ticket_malformed', 'The dispatch ticket request is malformed')
      checkTuple(request.s)
      if (!Number.isInteger(request.revision) || request.revision < 0)
        throw new DispatchRefusal('ticket_malformed', 'The dispatch ticket revision is invalid')
      if (this.tickets.has(request.ticketId) || this.byNonce.has(request.nonce))
        throw new DispatchRefusal('replay_detected', 'The dispatch ticket id or nonce has already been used')
      const hanging = this.unresolved(request.s.grantId)
      if (hanging)
        throw new DispatchRefusal('outcome_unknown',
          `An earlier start of this grant was never settled (ticket ${hanging.ticketId}, started at ${hanging.linearizedAt ?? hanging.issuedAt}); its outcome is unknown and an operator must reconcile it`)
      const revision = this.freshRevision()
      if (revision !== request.revision)
        throw new DispatchRefusal('authorization_stale', 'The authorization revision moved between the decision and the dispatch ticket')
      const at = this.clock()
      const ticket: DispatchTicketRecord = {
        ticketId: request.ticketId, nonce: request.nonce, grantId: request.s.grantId, grantGeneration: request.s.grantGeneration,
        assignmentId: '', operationDigest: request.operationDigest, s: { ...request.s }, revision, state: 'issued',
        issuedAt: at, expiresAt: Math.min(request.expiresAt, at + (this.options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS)),
      }
      this.store(ticket, 'issued')
      return copy(ticket)
    })
  }

  /**
   * Step 2 of ADR §6.2.2: start the operation. Under the barrier this reloads the current revision and
   * `s`, refuses when the ticket is unknown, already used, revoked, fenced, expired or stale, and only
   * then consumes the nonce and commits `started` with `linearizedAt`.
   */
  start(request: StartRequest): StartAcceptance {
    return this.underBarrier(() => {
      const ticketId = this.byNonce.get(request.nonce)
      const ticket = ticketId === undefined ? undefined : this.tickets.get(ticketId)
      const refuse = (code: DispatchCode, message: string): never => {
        if (ticket) this.record(ticket, 'refused', code)
        throw new DispatchRefusal(code, message)
      }
      if (!ticket) return refuse('ticket_unknown', 'The dispatch ticket is unknown')
      if (ticket.state === 'started' || ticket.state === 'settled' || ticket.state === 'failed')
        return refuse('replay_detected', 'The dispatch ticket has already been started; a ticket is single-use')
      if (ticket.state === 'revoked') return refuse('ticket_revoked', 'The dispatch ticket was revoked before it started')
      if (ticket.operationDigest !== request.operationDigest)
        return refuse('ticket_stale', 'The dispatch ticket was issued for another operation')
      const at = this.clock()
      if (ticket.expiresAt <= at) return refuse('ticket_expired', 'The dispatch ticket has expired')
      let currentRevision: number
      let current: AuthorizationTuple
      try {
        currentRevision = this.freshRevision()
        current = this.options.current().s
      } catch (error) {
        if (error instanceof DispatchRefusal) return refuse(error.code, error.message)
        throw error
      }
      // A decision's tuple carries the grant it was made for. Another Assignment's advance moves the coordinator's
      // revision and the current tuple to that other grant, but it must not invalidate this ticket; only a change to
      // this grant, or to policy/revocation state shared by every grant, does.
      const sameGrant = current.grantId === ticket.s.grantId
      const sharedFresh = current.mandateGeneration === ticket.s.mandateGeneration
        && current.policyVersion === ticket.s.policyVersion && current.revocationEpoch === ticket.s.revocationEpoch
      if (sameGrant ? currentRevision !== ticket.revision || !sameTuple(current, ticket.s) : !sharedFresh)
        return refuse('authorization_stale', 'The authorization state changed between the decision and the start; a revocation precedes this start')
      const started: DispatchTicketRecord = { ...ticket, state: 'started', linearizedAt: at }
      this.store(started, 'started')
      return { ok: true, ticket: copy(started), linearizedAt: at }
    })
  }

  /**
   * Step 4 of ADR §6.2.2: settle or fail a started ticket. A revocation that arrived meanwhile stays
   * recorded as `fencedBy`, so an operator can see which in-flight calls a revocation interrupted.
   */
  settle(ticketId: string, outcome: { ok: true } | { ok: false; failure: string }, at = this.clock()): DispatchTicketRecord | undefined {
    return this.underBarrier(() => {
      const ticket = this.tickets.get(ticketId)
      if (!ticket || ticket.state !== 'started') return undefined
      const next: DispatchTicketRecord = outcome.ok
        ? { ...ticket, state: 'settled', settledAt: at }
        : { ...ticket, state: 'failed', settledAt: at, failure: outcome.failure.slice(0, 500) }
      this.store(next, next.state)
      return copy(next)
    })
  }

  /**
   * A revocation commit, under the same barrier a start passes. Outstanding `issued` tickets of the grant
   * are revoked, an in-flight `started` one is fenced, then the new revision is published. A start that
   * took the barrier first is therefore observed as started and a start that arrives after this finds
   * its ticket revoked; the two events are serialized, so one wholly precedes the other.
   */
  revoke(input: { grantId: string; reason: string; next: { revision: number; s: AuthorizationTuple }; publish: () => void }): { revision: number; revoked: string[]; fenced: string[] } {
    return this.underBarrier(() => {
      checkTuple(input.next.s)
      if (input.next.s.grantId !== input.grantId)
        throw new DispatchRefusal('ticket_malformed', 'The revocation names another grant than its authorization state')
      if (!Number.isInteger(input.next.revision) || input.next.revision <= this.accepted)
        throw new DispatchRefusal('authorization_stale', 'A revocation must advance the authorization revision')
      const read = this.options.freshness.read()
      if (!read.ok) throw new DispatchRefusal(read.code, read.message)
      // A revision is accepted before its watermark is published: a publish that fails after the file moved
      // must not let the new revision read back as a rollback on the next start.
      this.accepted = Math.max(this.accepted, input.next.revision)
      const revoked: string[] = []
      const fenced: string[] = []
      for (const ticket of [...this.tickets.values()]) {
        if (ticket.grantId !== input.grantId) continue
        if (ticket.state === 'issued') {
          this.store({ ...ticket, state: 'revoked', fencedBy: input.reason }, 'revoked')
          revoked.push(ticket.ticketId)
        } else if (ticket.state === 'started') {
          this.store({ ...ticket, fencedBy: input.reason }, 'fenced')
          fenced.push(ticket.ticketId)
        }
      }
      input.publish()
      return { revision: input.next.revision, revoked, fenced }
    })
  }

  /**
   * Withdraws a ticket that never reached a start, because the decision that minted it was refused for a
   * later reason (a replayed request nonce). The ledger keeps the attempt; the ticket can never start.
   */
  cancel(ticketId: string, reason: string): DispatchTicketRecord | undefined {
    return this.underBarrier(() => {
      const ticket = this.tickets.get(ticketId)
      if (!ticket || ticket.state !== 'issued') return undefined
      const next: DispatchTicketRecord = { ...ticket, state: 'revoked', fencedBy: reason }
      this.store(next, 'revoked')
      return copy(next)
    })
  }

  /** Drops a grant's settled and revoked history when its Assignment is retired (started entries are kept). */
  forget(grantId: string): void {
    for (const [id, ticket] of [...this.tickets]) {
      if (ticket.grantId !== grantId || ticket.state === 'started') continue
      this.tickets.delete(id)
      this.byNonce.delete(ticket.nonce)
    }
  }

  /** Writes the ledger entry before the in-memory state moves, so a crash cannot hide an accepted start. */
  private store(ticket: DispatchTicketRecord, event: DispatchEvent): void {
    this.record(ticket, event)
    this.tickets.set(ticket.ticketId, copy(ticket))
    this.byNonce.set(ticket.nonce, ticket.ticketId)
    if (event === 'issued' || event === 'started') this.accepted = Math.max(this.accepted, ticket.revision)
  }

  private record(ticket: DispatchTicketRecord, event: DispatchEvent, code?: DispatchCode): void {
    try {
      this.options.record({ ticket, event, ...code !== undefined ? { code } : {} })
    } catch { /* a ledger failure never changes the decision */ }
  }
}

/** What the authority hands to the ledger for one event. */
export interface DispatchLedgerEntry { ticket: DispatchTicketRecord; event: DispatchEvent; code?: DispatchCode }

/** The ledger events, one row each: they reconstruct the decision, the linearization and the outcome. */
export type DispatchEvent = 'issued' | 'started' | 'settled' | 'failed' | 'revoked' | 'fenced' | 'refused'

/** What a dispatch authority needs from its host. */
export interface DispatchOptions {
  /** The current authorization revision and tuple, as the coordinator computed them. */
  current: () => { revision: number; s: AuthorizationTuple }
  /** The signed monotonic watermark, read under the barrier. */
  freshness: FreshnessProbe
  /** Appends one ledger row. It must not throw for a refusal to stand; the authority ignores a throwing sink. */
  record: (entry: DispatchLedgerEntry) => void
  now?: () => number
  /** An issued ticket never waits longer than this for its start, whatever `expiresAt` says. */
  ticketTtlMs?: number
}

/** The default life of an issued dispatch ticket. */
export const DEFAULT_TICKET_TTL_MS = 60_000

/** A fresh copy of a ticket, so a caller cannot mutate what the authority will decide next on. */
const copy = (ticket: DispatchTicketRecord): DispatchTicketRecord => ({ ...ticket, s: { ...ticket.s } })
