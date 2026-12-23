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

/**
 * Protocol version of the broker request envelope. Version 2 carries the authenticated
 * caller principal, the Ticket/Assignment generations, the grant binding, the request
 * nonce, the audience and the operation scope; version 1 requests are refused.
 */
export const GRANT_PROTOCOL_VERSION = 2 as const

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

/** The grant identity a request names: what the caller believes its authority is. */
export interface GrantBinding { grantId: string; grantGeneration: number; role: GrantRole }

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
export function grantScopeRefusal(scopes: GrantScopes, op: 'git.fetch' | 'git.push' | 'gh' | 'lark', input: GrantScopeInput): string | undefined {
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
export interface GrantAcceptance { ok: true; grant: GrantRecord }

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
  op: 'git.fetch' | 'git.push' | 'gh' | 'lark'
  scope: GrantScopeInput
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
 * It is host-owned (never in the container) and lives at least as long as the capabilities
 * it serves, so a replayed frame is refused for the whole life of its Assignment generation.
 */
export class GrantReplayCache {
  private readonly entries = new Map<string, Map<string, number>>()
  constructor(private readonly maxEntriesPerKey = 100_000) {}

  /** Records `nonce` for `key`; false when it was already seen (a replay). */
  record(key: string, nonce: string, at: number): boolean {
    let seen = this.entries.get(key)
    if (!seen) { seen = new Map(); this.entries.set(key, seen) }
    if (seen.has(nonce)) return false
    seen.set(nonce, at)
    // Bounded: the oldest nonce of an overfull key is dropped, never the newest.
    if (seen.size > this.maxEntriesPerKey) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    return true
  }

  /** Drops every nonce of a retired Assignment generation. */
  forget(key: string): void { this.entries.delete(key) }

  /** Number of nonces held for one key (tests and diagnostics). */
  size(key: string): number { return this.entries.get(key)?.size ?? 0 }
}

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
  /** The operation scope derived from the request payload (repository, refs, head, destination). */
  scope: GrantScopeInput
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
  if (!options.replay.record(`${request.assignmentId}:${request.assignmentGeneration}`, request.nonce, options.now))
    return deny('replay_detected', 'The request nonce has already been used for this Assignment generation')
  return { ok: true, grant }
}

/**
 * The grant's operation set: an operation is in it when the grant names a scope for it (fetch
 * refs, push refs, `gh` heads, connector destinations). The K-11.2 allowlist still checks the
 * argv of every `gh` and `lark` request afterwards; this check does not replace it.
 */
export function grantOperationAllowed(grant: GrantRecord, op: 'git.fetch' | 'git.push' | 'gh' | 'lark'): boolean {
  switch (op) {
    case 'git.fetch': return grant.scopes.fetchRefs.length > 0
    case 'git.push': return grant.scopes.pushRefs.length > 0
    case 'gh': return grant.scopes.ghRefHeads.length > 0
    case 'lark': return grant.scopes.connectorDestinations.length > 0
  }
}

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
 * The host grant authority of one process: immutable grant records keyed by id, revocable per
 * record, and the current Ticket/Assignment authorization state read live from the Ticket
 * store on every request. The broker only reads it; the coordinator issues, replaces and revokes.
 */
export class GrantAuthorityStore implements GrantAuthority {
  private readonly records = new Map<string, GrantRecord>()
  constructor(private readonly tickets: GrantTicketSource) {}

  /** Issues (or replaces with a newer generation/revision) a grant after validating it. */
  issue(record: GrantRecord): GrantRecord {
    const valid = validateGrant(record)
    const existing = this.records.get(valid.grantId)
    if (existing && (valid.grantGeneration < existing.grantGeneration
      || (valid.grantGeneration === existing.grantGeneration && valid.revision <= existing.revision)))
      throw new GrantIssueError('grant_invalid', 'A newer generation or revision of this grant already exists')
    this.records.set(valid.grantId, valid)
    return valid
  }

  grant(grantId: string): GrantRecord | undefined { return this.records.get(grantId) }

  /** Every stored grant, oldest first (for the panel and diagnostics). */
  list(): GrantRecord[] { return [...this.records.values()] }

  /** Revokes a grant: from the next request on it is refused per request. */
  revoke(grantId: string, at: number, reason: string): GrantRecord | undefined {
    const current = this.records.get(grantId)
    if (!current) return undefined
    const next: GrantRecord = { ...current, revision: current.revision + 1,
      revokedAt: current.revokedAt ?? at, revocationReason: current.revocationReason ?? reason }
    this.records.set(grantId, next)
    return next
  }

  /** The current Ticket/Assignment authorization state, re-read from the store on every call. */
  state(ticketId: string, assignmentId: string): GrantBindingState | undefined {
    return assignmentGrantState(this.tickets, ticketId, assignmentId)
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

/** How long a re-signed capability must outlive the grant it carries, so the grant is the expiry that decides. */
export const CAPABILITY_HEADROOM_SECONDS = 60

/**
 * Builds the grant record of one Assignment. Its expiry is the capability's remaining lifetime,
 * so an operation never runs after the connection that carried it would itself have expired;
 * the grant can only be stricter than the capability, never longer-lived.
 */
export function grantRecordFor(policy: AssignmentGrantPolicy, at: number, options: { instanceId: string; grantGeneration?: number; grantId?: string; capabilityExpiresAt?: number } ): GrantRecord {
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
