/**
 * K-11.1 broker authority: the caller principal, the Ticket/Assignment grant and the
 * point-of-use binding of every broker-mediated operation (ADR §6.2.1, issue #119).
 *
 * A grant is an immutable record the host grant authority (the `workerSandbox` runtime)
 * holds; the Worker never holds one. A request names the grant it believes it has, and the
 * broker compares that name — and the Ticket, Assignment, audience, repository, operation
 * and scope the request carries — with the operator's current authority *for that request*,
 * not only with what was true when the container started. A revocation or generation change
 * therefore takes effect on the next request and is never "waited out" by a restarted Worker.
 *
 * This is protocol-level authority in trusted code. It is not an OS or UID boundary (K-1/K-2
 * remain absent), and it does not narrow the host credential (K-11.3): the deployment account
 * still authorizes every operation the broker performs on an allowed request.
 */
import { createHash, randomBytes } from 'node:crypto'
import { liveTicket, type Ticket } from '../core/index.ts'
import { DEFAULT_TICKET_TTL_MS, newDispatchNonce, newDispatchTicketId } from './dispatch.ts'
import type { AuthorizationTuple, DispatchAuthority, DispatchTicketRecord } from './dispatch.ts'

/**
 * The caller principal kinds. `worker` is an Assignment container; `coordinator` is the DSH
 * host plane asking for a Ticket's operations in process (it has no container peer identity
 * and is authenticated by being the broker's own host, not by `SO_PEERCRED`).
 */
export type PrincipalKind = 'worker' | 'coordinator'

/** The authenticated caller principal: kind, deployment instance and the account it acts for. */
export interface CallerPrincipal { kind: PrincipalKind; instanceId: string; accountId: string }

/** The role a request asks to act in; it must be one of the grant's audience roles. */
export type GrantRole = 'worker-tool' | 'control-plane'

/** An inclusive integer range `[min, max]`; a Ticket generation is 1 for its first Assignment. */
export interface GenerationRange { min: number; max?: number }

/** Audience of a grant: the roles that may act on it and the Ticket/Assignment generations it covers. */
export interface GrantAudience {
  roles: readonly GrantRole[]
  ticketGenerations: GenerationRange
  assignmentGenerations: GenerationRange
}

/** Repository, ref/head, path and connector-destination constraints, checkable from the panel. */
export interface GrantScopes {
  /** `owner/name` of the single repository the grant reaches. */
  repository: string
  fetchRefs: readonly string[]
  pushRefs: readonly string[]
  /** Heads whose write endpoints `gh` may reach (`git/refs` is never allowed). */
  ghRefHeads: readonly string[]
  /** Connector destinations (`im`/`api`) for `lark`. */
  connectorDestinations: readonly string[]
}

/** The optional Mandate/Policy basis a grant derives from, kept for the audit record. */
export interface GrantBasis { mandateId?: string; policyVersion?: string }

/** The immutable grant record held by the host grant authority and never by a Worker. */
export interface GrantRecord {
  grantId: string
  grantGeneration: number
  instanceId: string
  ticketId: string
  ticketGeneration: number
  assignmentId: string
  assignmentGeneration: number
  /** The one principal the grant is issued to; a grant is not transferable. */
  principal: CallerPrincipal
  audience: GrantAudience
  scopes: GrantScopes
  /** Monotonic revision of the grant record, bumped by every revocation. */
  revision: number
  issuedAt: number
  /** Expiry is mandatory; a grant is never open-ended. */
  expiresAt: number
  revokedAt?: number
  revocationReason?: string
  basis?: GrantBasis
}

/**
 * The grant identity a request names: what the caller believes its authority is. It also names the
 * capability that carried it, so each capability is bound to one grant on the host and a request that
 * presents a capability issued for another grant is refused.
 */
export interface GrantBinding { grantId: string; grantGeneration: number; role: GrantRole; capabilityNonce?: string }

/** Fail-closed reasons a grant is refused at issue time. */
export class GrantIssueError extends Error {
  constructor(readonly code: 'grant_invalid', message: string) {
    super(message)
    this.name = 'GrantIssueError'
  }
}

const ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,128}$/
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const CONNECTOR_DESTINATIONS = new Set(['im', 'api'])

const checkId = (value: string, name: string): string => {
  if (!ID_PATTERN.test(value)) throw new GrantIssueError('grant_invalid', `${name} is malformed`)
  return value
}

const checkRange = (range: GenerationRange, name: string): GenerationRange => {
  if (!Number.isInteger(range.min) || range.min < 0) throw new GrantIssueError('grant_invalid', `${name}.min must be a non-negative integer`)
  if (range.max !== undefined && (!Number.isInteger(range.max) || range.max < range.min))
    throw new GrantIssueError('grant_invalid', `${name}.max must be an integer not below min`)
  return { min: range.min, ...range.max !== undefined ? { max: range.max } : {} }
}

const checkRefs = (refs: readonly string[], name: string): string[] => {
  for (const ref of refs) {
    if (typeof ref !== 'string' || ref.length === 0 || ref.length > 512 || !ref.startsWith('refs/') || /[\s\0]/.test(ref))
      throw new GrantIssueError('grant_invalid', `${name} contains an invalid ref`)
  }
  return [...new Set(refs)]
}

/** `fix` and `refs/heads/fix` name the same head; the grant stores the qualified form. */
export const deriveHead = (head: string): string => head.startsWith('refs/heads/') ? head : `refs/heads/${head}`

/** True when `generation` falls inside `range`. */
export const inGenerationRange = (generation: number, range: GenerationRange): boolean =>
  Number.isInteger(generation) && generation >= range.min && (range.max === undefined || generation <= range.max)

/**
 * Validates and normalizes a grant record before the host grant authority stores it.
 * Anything malformed fails closed: a grant is either fully inspectable or refused.
 */
export function validateGrant(record: GrantRecord): GrantRecord {
  checkId(record.grantId, 'grantId')
  if (!Number.isInteger(record.grantGeneration) || record.grantGeneration < 1) throw new GrantIssueError('grant_invalid', 'grantGeneration must be a positive integer')
  checkId(record.instanceId, 'instanceId')
  checkId(record.ticketId, 'ticketId')
  checkId(record.assignmentId, 'assignmentId')
  if (!REPOSITORY.test(record.scopes.repository)) throw new GrantIssueError('grant_invalid', 'scopes.repository must be owner/name')
  if (record.principal.instanceId !== record.instanceId)
    throw new GrantIssueError('grant_invalid', 'the principal instance must be the grant instance')
  checkId(record.principal.accountId, 'principal.accountId')
  if (record.audience.roles.length === 0 || record.audience.roles.some(role => role !== 'worker-tool' && role !== 'control-plane'))
    throw new GrantIssueError('grant_invalid', 'audience.roles must name at least one known role')
  if (!Number.isInteger(record.issuedAt) || !Number.isInteger(record.expiresAt) || record.expiresAt <= record.issuedAt)
    throw new GrantIssueError('grant_invalid', 'expiry is mandatory and must follow the issue time')
  if (!Number.isInteger(record.revision) || record.revision < 0) throw new GrantIssueError('grant_invalid', 'revision must be a non-negative integer')
  for (const destination of record.scopes.connectorDestinations) {
    if (!CONNECTOR_DESTINATIONS.has(destination)) throw new GrantIssueError('grant_invalid', `connector destination ${destination} is unknown`)
  }
  return {
    ...record,
    audience: {
      roles: [...new Set(record.audience.roles)],
      ticketGenerations: checkRange(record.audience.ticketGenerations, 'audience.ticketGenerations'),
      assignmentGenerations: checkRange(record.audience.assignmentGenerations, 'audience.assignmentGenerations'),
    },
    scopes: {
      repository: record.scopes.repository,
      fetchRefs: checkRefs(record.scopes.fetchRefs, 'scopes.fetchRefs'),
      pushRefs: checkRefs(record.scopes.pushRefs, 'scopes.pushRefs'),
      ghRefHeads: checkRefs(record.scopes.ghRefHeads.map(deriveHead), 'scopes.ghRefHeads'),
      connectorDestinations: [...new Set(record.scopes.connectorDestinations)],
    },
  }
}

/** What a scope check needs to know about the operation's payload. */
export interface GrantScopeInput {
  repository?: string
  refs?: readonly string[]
  /** The head a `gh` write endpoint (`git/refs/heads/<head>...`) names. */
  head?: string
  /** The `lark-cli` destination (`im`/`api`). */
  destination?: string
}

/**
 * Evaluates one operation's payload against the grant's scopes. Every element must be inside
 * the grant; an element that cannot be attributed to a scope (for example an `gh` argv with a
 * repository or endpoint the grant does not name) is outside it.
 */
export function grantScopeRefusal(scopes: GrantScopes, op: GrantOperation, input: GrantScopeInput): string | undefined {
  if (input.repository !== undefined && input.repository.toLowerCase() !== scopes.repository.toLowerCase())
    return `repository ${input.repository} is outside the grant of ${scopes.repository}`
  const refs = input.refs ?? []
  switch (op) {
    case 'git.fetch':
      for (const ref of refs) if (!scopes.fetchRefs.includes(ref)) return `ref ${ref} is outside the grant's fetch scope`
      return undefined
    case 'git.push':
      for (const ref of refs) if (!scopes.pushRefs.includes(ref)) return `ref ${ref} is outside the grant's push scope`
      return undefined
    case 'review.thread':
      // The pull request, the thread and its author are the host's own read; nothing the caller sent is a scope.
      return undefined
    case 'gh':
      if (input.head !== undefined) {
        const head = input.head.startsWith('refs/heads/') ? input.head : `refs/heads/${input.head}`
        if (!scopes.ghRefHeads.includes(head)) return `head ${head} is outside the grant's gh scope`
      }
      return undefined
    case 'lark':
      if (input.destination === undefined || !scopes.connectorDestinations.includes(input.destination))
        return `connector destination ${input.destination ?? '(none)'} is outside the grant`
      return undefined
  }
}

/** One refuse-and-record answer of the point-of-use check. */
export interface GrantRefusal { ok: false; code: string; message: string }
/** The accepted grant decision, with everything the audit record and the dispatch need. */
export interface GrantAcceptance { ok: true; grant: GrantRecord; ticket?: DispatchTicketRecord }

/** The request fields the binding is checked against; the broker fills them from the parsed envelope. */
export interface GrantRequest {
  instanceId: string
  principal: CallerPrincipal
  binding: GrantBinding
  ticketId: string
  ticketGeneration: number
  assignmentId: string
  assignmentGeneration: number
  nonce: string
  op: GrantOperation
  scope: GrantScopeInput
  /** The capability nonce the capability file carries (C-2); recorded with the grant it was issued for. */
  capabilityNonce: string
}

/** The current authorization state of one Assignment, as the host grant authority computes it. */
export interface GrantBindingState {
  active: boolean
  ticketId: string
  ticketGeneration: number
  assignmentId: string
  assignmentGeneration: number
}

/**
 * The host-side replay cache: per Assignment generation, the request nonces already seen.
 *
 * It is host-owned (never in the container) and it never forgets an accepted nonce while the
 * credentials that could replay it are alive. A full cache therefore refuses a new request instead of
 * evicting an old nonce: evicting one would let the exact frame it came from run again under a grant
 * and capability that are still valid. Entries are dropped only when the Assignment is retired, which
 * also retires its grant and its container's capability, or when an operator clears one key.
 */
export class GrantReplayCache {
  private readonly entries = new Map<string, Map<string, number>>()
  constructor(private readonly maxEntriesPerKey = 100_000) {}

  /** Records `nonce` for `key` in one step. False when it was already seen, or when the key is full. */
  record(key: string, nonce: string, at: number): boolean {
    return this.admit([{ key, nonce }], at).accepted
  }

  /**
   * Atomically records a request's nonces for its key, all or nothing: false when one of them was
   * already seen, or when the key has no room for all of them. Nothing is recorded on a refusal, so a
   * refused request never consumes the nonces of one it was entitled to.
   */
  admit(entries: readonly { key: string; nonce: string }[], at: number): { ok: true; accepted: true } | { ok: false; accepted: false; reason: 'replay' | 'exhausted' } {
    const fresh = new Map<string, { nonce: string }[]>()
    for (const entry of entries) {
      const seen = this.entries.get(entry.key)
      if (seen?.has(entry.nonce)) return { ok: false, accepted: false, reason: 'replay' }
      const list = fresh.get(entry.key)
      if (list ? list.some(item => item.nonce === entry.nonce) : false) return { ok: false, accepted: false, reason: 'replay' }
      if (list) list.push({ nonce: entry.nonce }); else fresh.set(entry.key, [{ nonce: entry.nonce }])
    }
    // Room is checked for every key before anything is recorded, so a full key costs nothing.
    for (const [key, list] of fresh) {
      if ((this.entries.get(key)?.size ?? 0) + list.length > this.maxEntriesPerKey) return { ok: false, accepted: false, reason: 'exhausted' }
    }
    for (const [key, list] of fresh) {
      let seen = this.entries.get(key)
      if (!seen) { seen = new Map(); this.entries.set(key, seen) }
      for (const item of list) seen.set(item.nonce, at)
    }
    return { ok: true, accepted: true }
  }

  /** Drops every nonce of a retired Assignment generation (only once its grant and capability are dead). */
  forget(key: string): void { this.entries.delete(key) }

  /** Drops every nonce of an Assignment (all its generations), when the Assignment is retired. */
  forgetAssignment(assignmentId: string): void {
    for (const key of [...this.entries.keys()]) if (key.startsWith(`${assignmentId}:`)) this.entries.delete(key)
  }

  /** Number of nonces held for one key (tests and diagnostics). */
  size(key: string): number { return this.entries.get(key)?.size ?? 0 }
}

/** One request nonce to record: the Assignment generation it belongs to and the nonce itself. */
export interface ReplayEntry { key: string; nonce: string }

/** The host grant authority the broker consults at the point of use. */
export interface GrantAuthority {
  /** A live grant record by id, with its current revision and revocation state. */
  grant(grantId: string): GrantRecord | undefined
  /** The current Ticket/Assignment authorization state of the Assignment a grant names. */
  state(ticketId: string, assignmentId: string): GrantBindingState | undefined
}

export interface BindGrantOptions {
  instanceId: string
  /** The principal derived from the authenticated transport (never the value the caller sent). */
  authenticated: CallerPrincipal
  now: number
  authority: GrantAuthority
  replay: GrantReplayCache
  /** The grant the host issued the request's capability for; a capability names exactly one grant. */
  capabilityGrant?: { grantId: string; grantGeneration: number }
  /** The operation scope derived from the request payload (repository, refs, head, destination). */
  scope: GrantScopeInput
  /**
   * When the host holds a dispatch authority (K-11.4), the decision also mints a single-use dispatch
   * ticket bound to the current authorization revision and records its nonce. The operation then starts
   * only when the dispatch authority accepts that ticket.
   */
  dispatch?: DispatchAuthority
  /** The operation identity the ticket covers (operation, Assignment generation and payload digest). */
  operationDigest?: string
  /** How long the minted ticket may wait for its start. */
  ticketTtlMs?: number
}

const deny = (code: string, message: string): GrantRefusal => ({ ok: false, code, message })

/**
 * Step 2 (caller principal) of ADR §6.2.1: the claimed principal must be the authenticated one.
 * A principal of a kind that may not call a broker operation at all (anything but a Worker
 * container or the host coordinator) is refused before any grant is looked at.
 */
export function principalRefusal(claimed: CallerPrincipal, authenticated: CallerPrincipal): GrantRefusal | undefined {
  if (claimed.kind !== 'worker' && claimed.kind !== 'coordinator') return deny('principal_unknown', 'The caller principal kind is not accepted')
  if (claimed.kind !== authenticated.kind || claimed.instanceId !== authenticated.instanceId || claimed.accountId !== authenticated.accountId)
    return deny('principal_mismatch', 'The claimed principal is not the authenticated caller')
  return undefined
}

/**
 * Steps 4–7 of ADR §6.2.1, in order, for one request: the binding generations are current,
 * the grant exists with this generation, is not revoked or expired, belongs to this principal,
 * Ticket/Assignment pair and role, allows the operation in its scope, and its request nonce has
 * not been seen. The nonce is recorded only after every other check passed, so a refused
 * request never consumes a nonce it was not entitled to.
 */
export function bindGrant(request: GrantRequest, options: BindGrantOptions): GrantAcceptance | GrantRefusal {
  if (request.instanceId !== options.instanceId) return deny('invalid_request', 'The request names another deployment instance')
  const state = options.authority.state(request.ticketId, request.assignmentId)
  if (!state || !state.active)
    return deny('binding_stale', 'The Ticket or Assignment the request names is not active')
  if (state.ticketGeneration !== request.ticketGeneration || state.assignmentGeneration !== request.assignmentGeneration)
    return deny('binding_stale', 'The Ticket or Assignment generation in the request is no longer current')
  const grant = options.authority.grant(request.binding.grantId)
  if (!grant || grant.instanceId !== options.instanceId) return deny('grant_unknown', 'The grant named by the request is unknown')
  if (grant.grantGeneration !== request.binding.grantGeneration)
    return deny('grant_unknown', 'The grant generation named by the request is no longer current')
  if (grant.revokedAt !== undefined) return deny('grant_revoked', 'The grant has been revoked')
  if (grant.expiresAt <= options.now) return deny('grant_expired', 'The grant has expired')
  if (grant.principal.kind !== options.authenticated.kind || grant.principal.instanceId !== options.authenticated.instanceId
    || grant.principal.accountId !== options.authenticated.accountId)
    return deny('principal_mismatch', 'The grant is not issued to this principal')
  if (grant.ticketId !== request.ticketId || grant.assignmentId !== request.assignmentId
    || grant.ticketGeneration !== request.ticketGeneration || grant.assignmentGeneration !== request.assignmentGeneration)
    return deny('grant_scope', 'The grant is bound to another Ticket or Assignment')
  if (!inGenerationRange(request.ticketGeneration, grant.audience.ticketGenerations)
    || !inGenerationRange(request.assignmentGeneration, grant.audience.assignmentGenerations))
    return deny('grant_scope', 'The Ticket or Assignment generation is outside the grant audience')
  if (!grant.audience.roles.includes(request.binding.role)) return deny('grant_scope', 'The request role is not in the grant audience')
  if (!grantOperationAllowed(grant, request.op)) return deny('grant_scope', `The grant does not authorize ${request.op}`)
  const refusal = grantScopeRefusal(grant.scopes, request.op, options.scope)
  if (refusal !== undefined) return deny('grant_scope', refusal)
  // A capability is issued for exactly one grant: the host records which, so a capability obtained for one
  // grant can never be presented to act under another (it is checked before the replay key is spent).
  if (options.capabilityGrant !== undefined && (options.capabilityGrant.grantId !== grant.grantId
    || options.capabilityGrant.grantGeneration !== grant.grantGeneration))
    return deny('capability_mismatch', 'The capability was issued for another grant than the one the request names')
  // The request nonce is the replay key: it is fresh for every request, and a cache with no room refuses
  // rather than forgetting a nonce an accepted request could still be replayed from. The capability is
  // long-lived for its Assignment (the container holds one credential file), so its own nonce is not a
  // replay key — it is a one-time-by-construction transport credential whose grant this options record
  // names, which is what binds a capability to the one grant it was issued for.
  // Step 8 of §6.2.2: at the revision this decision reads, mint the dispatch ticket the operation must
  // present before it starts. A freshness failure refuses the request here (§6.2.2 rule 1).
  let ticket: DispatchTicketRecord | undefined
  if (options.dispatch) {
    const { revision, s } = options.dispatch.options.current()
    try {
      ticket = options.dispatch.issue({
        ticketId: newDispatchTicketId(), nonce: newDispatchNonce(), revision,
        s: { ...s, grantId: grant.grantId, grantGeneration: grant.grantGeneration }, operationDigest: options.operationDigest ?? '',
        expiresAt: options.now + (options.ticketTtlMs ?? DEFAULT_TICKET_TTL_MS),
      })
    } catch (error) {
      // A freshness failure, an unresolved earlier start or a replayed ticket refuses the request here
      // (ADR §6.2.2 rule 1): a failed freshness probe is a refusal, never an extension.
      const code = (error as { code?: unknown } | null)?.code
      const message = error instanceof Error ? error.message : String(error)
      return deny(typeof code === 'string' ? code : 'authorization_stale', message)
    }
  }
  // The request nonce is recorded only after every check, and only for a request that earned a ticket.
  const admission = options.replay.admit([{ key: replayKey(request.assignmentId, request.assignmentGeneration), nonce: request.nonce }], options.now)
  if (!admission.ok) {
    if (ticket && options.dispatch) options.dispatch.cancel(ticket.ticketId, 'the request nonce was refused')
    return admission.reason === 'replay'
      ? deny('replay_detected', 'The request nonce has already been used for this Assignment generation')
      : deny('replay_cache_exhausted', 'The replay cache for this Assignment generation is full; no request is admitted rather than forgetting an accepted nonce')
  }
  return ticket ? { ok: true, grant, ticket } : { ok: true, grant }
}

/**
 * The grant's operation set: an operation is in it when the grant names a scope for it (fetch
 * refs, push refs, `gh` heads, connector destinations). The K-11.2 allowlist still checks the
 * argv of every `gh` and `lark` request afterwards; this check does not replace it.
 *
 * A review-thread resolve (#153) is in the grant's set exactly when the grant has an `gh` scope:
 * it acts on a pull request of the grant's repository whose head is a granted one, and the host
 * derives both from GitHub rather than from the request.
 */
export function grantOperationAllowed(grant: GrantRecord, op: GrantOperation): boolean {
  switch (op) {
    case 'git.fetch': return grant.scopes.fetchRefs.length > 0
    case 'git.push': return grant.scopes.pushRefs.length > 0
    case 'gh': return grant.scopes.ghRefHeads.length > 0
    case 'lark': return grant.scopes.connectorDestinations.length > 0
    case 'review.thread': return grant.scopes.ghRefHeads.length > 0
  }
}

/** The broker operations a grant can authorize. */
export type GrantOperation = 'git.fetch' | 'git.push' | 'gh' | 'lark' | 'review.thread'

/** Reduces a value to a stable digest for the audit record; never the value itself. */
export const digestOf = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 32)

/** A fresh grant id (`g-<32 hex>`). */
export const newGrantId = (): string => `g-${randomBytes(16).toString('hex')}`

/** The Ticket store the host grant authority reads current authorization state from. */
export interface GrantTicketSource { tickets: { get(id: string): Ticket | undefined } }

/** Resolves an Assignment's current Ticket/Assignment authorization state, or nothing when it is not active. */
export function assignmentGrantState(tickets: GrantTicketSource, ticketId: string, assignmentId: string): GrantBindingState | undefined {
  const ticket = tickets.tickets.get(ticketId)
  if (!ticket) return undefined
  const index = ticket.assignments.findIndex(assignment => assignment.id === assignmentId)
  if (index === -1) return undefined
  const assignment = ticket.assignments[index]!
  // The generation is the Assignment's 1-based ordinal among the Ticket's Assignments, the same
  // fence the sandbox runtime and the capability use: a new Assignment invalidates older grants.
  return { active: liveTicket(ticket) && assignment.state === 'running', ticketId, assignmentId,
    ticketGeneration: index + 1, assignmentGeneration: index + 1 }
}

/**
 * A grant record the host may hand out without handing out the store's authority: every object and
 * array is a fresh copy, so a caller that mutates what it received cannot change what the store will
 * authorize next.
 */
export function copyGrant(record: GrantRecord): GrantRecord {
  return {
    ...record,
    principal: { ...record.principal },
    audience: { roles: [...record.audience.roles], ticketGenerations: { ...record.audience.ticketGenerations },
      assignmentGenerations: { ...record.audience.assignmentGenerations } },
    scopes: { repository: record.scopes.repository, fetchRefs: [...record.scopes.fetchRefs], pushRefs: [...record.scopes.pushRefs],
      ghRefHeads: [...record.scopes.ghRefHeads], connectorDestinations: [...record.scopes.connectorDestinations] },
    ...record.basis ? { basis: { ...record.basis } } : {},
  }
}

/**
 * The host grant authority of one process: immutable grant records keyed by id, revocable per
 * record, and the current Ticket/Assignment authorization state read live from the Ticket store on
 * every request. The broker only reads it; the coordinator issues, replaces and revokes.
 *
 * The store keeps its own copy of every record and never returns a reference to it: `issue`, `grant`
 * and `list` all return copies, so host code that mutates a returned object changes its own view and
 * nothing the next authorization decision reads.
 *
 * It also holds the coordinator's authorization revision and state tuple `s` (ADR §6.2.2, K-11.4): the
 * revision advances on exactly the events that matter (revocation, Assignment end/recreate, Ticket
 * end/resume/revise, Mandate or Policy change), a decision is made at the revision it reads, and the
 * dispatch authority refuses a ticket whose revision or tuple has since moved. The revision is the only
 * ordering primitive; wall-clock time is never used to order two events.
 */
export class GrantAuthorityStore implements GrantAuthority {
  private readonly records = new Map<string, GrantRecord>()
  /** The grant each live capability was issued for, keyed by the capability nonce the container holds. */
  private readonly capabilities = new Map<string, { grantId: string; grantGeneration: number; assignmentId: string }>()
  /** The coordinator's authorization revision; 0 until the first event that matters. */
  private revision = 0
  /** The authorization state tuple `s` of the last advance, by Revision. */
  private tuple: AuthorizationTuple | undefined
  /** The revocation epoch adopted from the persisted watermark; it fences tickets minted before the restart. */
  private epochFloor = 0
  /** The dispatch authority (K-11.4); without one, no ticket is minted and no operation starts. */
  dispatch: DispatchAuthority | undefined
  constructor(private readonly tickets: GrantTicketSource) {}

  /** Issues (or replaces with a newer generation/revision) a grant after validating it. */
  issue(record: GrantRecord): GrantRecord {
    const valid = validateGrant(record)
    const existing = this.records.get(valid.grantId)
    if (existing && (valid.grantGeneration < existing.grantGeneration
      || (valid.grantGeneration === existing.grantGeneration && valid.revision <= existing.revision)))
      throw new GrantIssueError('grant_invalid', 'A newer generation or revision of this grant already exists')
    // The store keeps its own copy of the normalized record, never the caller's object.
    const stored = copyGrant(valid)
    this.records.set(valid.grantId, stored)
    return copyGrant(stored)
  }

  grant(grantId: string): GrantRecord | undefined {
    const stored = this.records.get(grantId)
    return stored === undefined ? undefined : copyGrant(stored)
  }

  /** Every stored grant, oldest first (for the panel and diagnostics), each as a copy. */
  list(): GrantRecord[] { return [...this.records.values()].map(copyGrant) }

  /** Revokes a grant: from the next request on it is refused per request. A second revocation keeps the first. */
  revoke(grantId: string, at: number, reason: string): GrantRecord | undefined {
    const current = this.records.get(grantId)
    if (!current) return undefined
    if (current.revokedAt !== undefined) return copyGrant(current)
    const next: GrantRecord = { ...current, revision: current.revision + 1, revokedAt: at, revocationReason: reason }
    this.records.set(grantId, next)
    return copyGrant(next)
  }

  /**
   * Adopts the revision floor of a persisted watermark after a restart: the file keeps moving
   * forward across process lifetimes, so an in-memory store that started at 0 would refuse its
   * first publish ("a watermark revision must move forward") and leave every dispatch refused as
   * `ticket_malformed`. The tuple itself is not persisted and stays unset until the next advance, which
   * rebuilds it from the live grant; the epoch floor keeps the restarted tuple from regressing the epoch
   * the watermark already published.
   */
  adoptRevision(revision: number, revocationEpoch = 0): boolean {
    if (!Number.isInteger(revision) || revision < 0) return false
    if (Number.isInteger(revocationEpoch) && revocationEpoch > this.epochFloor) this.epochFloor = revocationEpoch
    if (revision <= this.revision) return false
    this.revision = revision
    return true
  }

  /** The current authorization revision and state tuple a decision is made against (ADR §6.2.2). */
  authorization(): { revision: number; s: AuthorizationTuple } {
    // The revision is the ordering primitive and outlives the tuple: after a restart the floor is
    // adopted from the watermark, while `s` stays the empty state until the next advance. Reporting 0
    // here would hide the adopted floor and make the very next publish ask for revision 1 again (#300).
    return {
      revision: this.revision,
      s: this.tuple
        ? { ...this.tuple }
        : { ticketId: '', ticketGeneration: 0, assignmentGeneration: 0, grantId: '', grantGeneration: 0, mandateGeneration: 0, policyVersion: '', revocationEpoch: this.epochFloor },
    }
  }

  /**
   * Advances the authorization revision, in the same commit as the change that caused it, to the tuple
   * `s` that describes the state after it; the revision is the only ordering primitive.
   */
  advance(tuple: AuthorizationTuple): { revision: number; s: AuthorizationTuple } {
    this.revision += 1
    this.tuple = { ...tuple }
    return { revision: this.revision, s: { ...this.tuple } }
  }

  /** The current Ticket/Assignment authorization state, re-read from the store on every call. */
  state(ticketId: string, assignmentId: string): GrantBindingState | undefined {
    return assignmentGrantState(this.tickets, ticketId, assignmentId)
  }

  /** Records which grant the capability a container holds was issued for; it is the only grant that credential may act under. */
  bindCapability(capabilityNonce: string, grant: Pick<GrantRecord, 'grantId' | 'grantGeneration' | 'assignmentId'>): void {
    this.capabilities.set(capabilityNonce, { grantId: grant.grantId, grantGeneration: grant.grantGeneration, assignmentId: grant.assignmentId })
  }

  /** The grant a capability was issued for, while that capability and its Assignment are alive. */
  capabilityGrant(capabilityNonce: string): { grantId: string; grantGeneration: number } | undefined {
    const entry = this.capabilities.get(capabilityNonce)
    return entry === undefined ? undefined : { grantId: entry.grantId, grantGeneration: entry.grantGeneration }
  }

  /** Forgets a capability: the container is gone, so neither its nonce nor its grant binding can act again. */
  forgetCapability(capabilityNonce: string): void { this.capabilities.delete(capabilityNonce) }

  /** Forgets every capability of an Assignment, when the Assignment is retired. */
  forgetAssignmentCapabilities(assignmentId: string): void {
    for (const [nonce, entry] of [...this.capabilities]) if (entry.assignmentId === assignmentId) this.capabilities.delete(nonce)
  }
}

/**
 * The host grant authority's policy: the grant a caller may hold for one Assignment, derived
 * from the same facts that bound the Git pipeline, the `gh` repository pin and the `lark-cli`
 * connector. It is deliberately not a widening of the K-11.2 allowlist: it only says which
 * portion of the deployment's existing reach belongs to this Ticket and Assignment.
 */
export interface AssignmentGrantPolicy {
  ticketId: string
  ticketGeneration: number
  assignmentId: string
  assignmentGeneration: number
  repository: string
  fetchRefs: readonly string[]
  pushRefs: readonly string[]
  /** Heads (with `refs/heads/` or bare) `gh api .../git/refs/heads/<head>` may reach. */
  ghRefHeads: readonly string[]
  connectorDestinations?: readonly string[]
  principal: CallerPrincipal
  roles?: readonly GrantRole[]
  ttlSeconds: number
  basis?: GrantBasis
}

/**
 * Builds the grant record of one Assignment. Its expiry is the capability's remaining lifetime,
 * so an operation never runs after the connection that carried it would itself have expired;
 * the grant can only be stricter than the capability, never longer-lived.
 */
export function grantRecordFor(policy: AssignmentGrantPolicy, at: number, options: { instanceId: string; grantGeneration?: number; grantId?: string; capabilityExpiresAt?: number }): GrantRecord {
  const expiresAt = options.capabilityExpiresAt !== undefined
    ? Math.min(at + policy.ttlSeconds * 1000, options.capabilityExpiresAt)
    : at + policy.ttlSeconds * 1000
  return validateGrant({
    grantId: options.grantId ?? newGrantId(),
    grantGeneration: options.grantGeneration ?? 1,
    instanceId: options.instanceId,
    ticketId: policy.ticketId, ticketGeneration: policy.ticketGeneration,
    assignmentId: policy.assignmentId, assignmentGeneration: policy.assignmentGeneration,
    principal: { ...policy.principal },
    audience: {
      roles: [...(policy.roles ?? ['worker-tool'])],
      ticketGenerations: { min: policy.ticketGeneration, max: policy.ticketGeneration },
      assignmentGenerations: { min: policy.assignmentGeneration, max: policy.assignmentGeneration },
    },
    scopes: {
      repository: policy.repository,
      fetchRefs: [...policy.fetchRefs],
      pushRefs: [...policy.pushRefs],
      ghRefHeads: [...policy.ghRefHeads],
      connectorDestinations: [...(policy.connectorDestinations ?? [])],
    },
    revision: 0,
    issuedAt: at,
    expiresAt,
    ...policy.basis ? { basis: policy.basis } : {},
  })
}

/** The replay-cache key of one Assignment generation. */
export const replayKey = (assignmentId: string, assignmentGeneration: number): string => `${assignmentId}:${assignmentGeneration}`
