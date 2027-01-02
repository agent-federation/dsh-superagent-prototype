/**
 * The operator path a chat command takes to a management route's effect (`#350`).
 *
 * A verb has no authority of its own: it may do exactly what its route may do, as `OPERATOR` does it. An instance token reads
 * but never mutates, so a command needs an operator credential, and the owner's is the one a deployment provisioned as its
 * bootstrap credential, which the runtime adopted at startup. This module presents that credential to the route's own service
 * — the pause save, the stop, the continue and the retry — and records the mutation here, before the command's reply goes out,
 * with the principal, scope, target and before/after digests the route's guard records for a request, and the reason the command
 * gives as a route gives an approval's. The credential stays in process: nothing here lists it, logs it or puts it in a Decision.
 */
import { attributed, mutationSnapshot, type AttributionHost, type MutationTarget } from './attribution.ts'
import type { AuditActor, ManagementAudit } from './audit.ts'
import type { ManagementScope } from './token.ts'
import { approvalDigest } from './mutation-guard.ts'
import { CHAT_ORIGIN, type SettingsDigests } from './settings.ts'

/** The management routes a command reaches, each exactly as its own route records and acts. */
export type OperatorRoute = 'POST executor/pause' | 'POST tickets/:id/stop' | 'POST tickets/:id/retry' | 'POST tickets/:id/continue'
/** The scope each route's record names, which the operator must hold, as the route table declares it. */
const SCOPES: Readonly<Record<OperatorRoute, ManagementScope>> = {
  'POST executor/pause': 'settings:write', 'POST tickets/:id/stop': 'tickets:write', 'POST tickets/:id/retry': 'tickets:write',
  'POST tickets/:id/continue': 'tickets:write',
}
/** What each route acted on, in words a person reads when the operator cannot reach it. */
const WHAT: Readonly<Record<OperatorRoute, string>> = {
  'POST executor/pause': 'paused or resumed the runtime', 'POST tickets/:id/stop': 'stopped a Ticket', 'POST tickets/:id/retry': 'retried a Ticket',
  'POST tickets/:id/continue': 'continued a Ticket',
}
/** The scopes a chat command's route needs, which the operator the command acts as must hold. */
export const CHAT_SCOPES: readonly ManagementScope[] = ['settings:write', 'tickets:write']
/** The reason each route's record cites, since a command's change is the operator's own, made from a chat. */
const REASON: Readonly<Record<OperatorRoute, string>> = {
  'POST executor/pause': 'Resumed from a direct message in a chat',
  'POST tickets/:id/stop': 'Stopped from a direct message in a chat',
  'POST tickets/:id/retry': 'Retried from a direct message in a chat',
  'POST tickets/:id/continue': 'Continued from a direct message in a chat',
}
/** The credential a command acts as: the deployment's operator, and the scopes that credential holds. */
export interface Operator {
  readonly operatorId: string
  readonly credentialId: string
  readonly scopes: readonly ManagementScope[]
}
/** The services a command reaches, and the state its mutation's before/after digests are read from. */
export interface OperatorHost {
  readonly attribution: AttributionHost
  readonly audit?: Pick<ManagementAudit, 'durable'>
  readonly settings: { pause(paused: boolean, origin: string, record?: undefined, onRecord?: (digests: SettingsDigests) => void): Promise<{ paused: boolean }> }
  readonly engine: { stopTicket(ticketId: string, reason?: string): unknown; retryTicket(ticketId: string): unknown
    continueTicket(ticketId: string): unknown }
}
/**
 * The operator a chat command acts as: the deployment-provisioned bootstrap credential, presented to the services the
 * management routes call. `pause`, `stop`, `continue` and `retry` write the trail entry a route's guard writes for the same
 * mutation, so a command leaves the same kind of record — who, under which scope, on what target, with the digests around it — once.
 */
export class OperatorPath {
  constructor(private readonly operator: () => Operator | undefined, private readonly host: OperatorHost) {}
  /** Whether the deployment holds an operator a command may act as: none means the verbs are unavailable. */
  available(): boolean { return this.operator() !== undefined }
  /** The operator a command acts as and the scopes it holds, or undefined when the deployment holds none that may. */
  who(): Operator | undefined { return this.operator() }
  /**
   * Pause or resume the runtime, as `POST executor/pause` does, and record it as that route's guard would: a widening change
   * cites why it was made, in the origin the settings service stores and the digest the trail keeps. Recording it is this
   * path's, so the settings service hands over the save's digests instead of writing a second record.
   */
  async pause(paused: boolean): Promise<void> {
    const actor = this.actor('POST executor/pause')
    const reason = paused ? 'Paused from a direct message in a chat' : REASON['POST executor/pause']
    let digests: SettingsDigests | undefined
    await this.host.settings.pause(paused, `${CHAT_ORIGIN}${reason}`, undefined, recorded => { digests = recorded })
    if (digests) this.write(actor, 'POST executor/pause', 'pause', digests)
  }
  /** Stop a Ticket, as `POST tickets/:id/stop` does, and record it as that route would. */
  stop(ticketId: string): void { this.change('POST tickets/:id/stop', ticketId) }
  /** Retry a Ticket, as `POST tickets/:id/retry` does, and record it as that route would. */
  retry(ticketId: string): void { this.change('POST tickets/:id/retry', ticketId) }
  /** Continue a Ticket a worker paused on, as `POST tickets/:id/continue` does, and record it as that route would. */
  continue(ticketId: string): void { this.change('POST tickets/:id/continue', ticketId) }
  /** One Ticket's change: the route's own service, then the route's own before/after record, before the reply goes out. */
  private change(route: OperatorRoute, ticketId: string): void {
    const actor = this.actor(route)
    const params = { id: ticketId }
    const before = mutationSnapshot(this.host.attribution, route, params)
    if (route === 'POST tickets/:id/stop') this.host.engine.stopTicket(ticketId, REASON[route])
    else if (route === 'POST tickets/:id/continue') this.host.engine.continueTicket(ticketId)
    else this.host.engine.retryTicket(ticketId)
    this.write(actor, route, ticketId, attributed(before, mutationSnapshot(this.host.attribution, route, params)))
  }
  /** The audit entry a route's request guard writes for the same change, durable before the caller learns it succeeded. */
  private write(actor: AuditActor, route: OperatorRoute, id: string, digests: Pick<SettingsDigests, 'previousDigest' | 'newDigest'>): void {
    const target: MutationTarget = mutationSnapshot(this.host.attribution, route, { id }).target
    try {
      this.host.audit?.durable(actor, { action: 'mutation', actor: actor.operatorId, scope: SCOPES[route], target, ...digests, result: 'applied',
        authorization: { principal: 'operator', scope: SCOPES[route], approval: approvalDigest(REASON[route]) } })
    } catch (error) {
      // The change stands; a record that could not be written says so in the trail's own problem, as a route's degraded answer does.
      console.warn('dsh-superagent could not record a chat command\'s mutation: %s', String(error))
    }
  }
  /**
   * The operator the route acts as, which must hold the route's scope.
   * @throws Error when no active operator holds it, which `available()` alone cannot tell: the command is then refused with this.
   */
  private actor(route: OperatorRoute): AuditActor {
    const operator = this.operator()
    // An operator object that carries no scope list holds no scope, rather than throwing inside a chat handler that must answer:
    // the command is refused with the one reason a missing scope gives.
    const scopes = operator?.scopes ?? []
    if (!operator || !scopes.includes(SCOPES[route])) {
      throw new Error(`no operator credential the deployment provisioned holds ${SCOPES[route]}, so a chat cannot ${WHAT[route]}`)
    }
    return { operatorId: operator.operatorId, credentialId: operator.credentialId, scopes }
  }
}
