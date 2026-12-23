/**
 * Host-only diagnostics HTTP handler and private operator sink: GET-only routes under
 * `/orchestrator/api/diagnostics`, same-origin defense in depth, fail-closed gate, and bearer
 * `diagnostics:read` verification through the narrow #35 M2 verifier consumer interface.
 * No findings, credentials or raw errors are logged, persisted or forwarded anywhere.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DiagnosticsParamError, isDiagnosticsQueryId } from './params.ts'
import { DiagnosticsGate } from './gate.ts'
import type { DiagnosticsService } from './service.ts'
import { OPERATOR_PRINCIPAL_CLAIM, OPERATOR_PRINCIPAL_CLAIM_HEADER, type DiagnosticsCredentialVerifier } from './verifier.ts'
import {
  DIAGNOSTICS_IDENTIFIER_POLICY, DIAGNOSTICS_QUERY_IDS, DIAGNOSTICS_QUERY_PATH, DIAGNOSTICS_READ_SCOPE,
  DIAGNOSTICS_SCHEMA_VERSION, type DiagnosticsCatalogResponse,
} from './types.ts'

export interface DiagnosticsHandlerOptions {
  readonly gate: DiagnosticsGate
  readonly service: DiagnosticsService
  readonly verifier?: DiagnosticsCredentialVerifier
  /** Whether the credential must carry #35 M2's operator claim; only a value exactly `false` relaxes it (`claimRequired`). */
  readonly requirePrincipalClaim?: boolean
  readonly sameOrigin: (req: Pick<IncomingMessage, 'headers'>, port: number) => boolean
  readonly port: number
  readonly now?: () => Date
}

const NO_STORE = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } as const

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { ...NO_STORE, ...extra })
  res.end(JSON.stringify(body))
}

function bearerCredential(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string') return undefined
  if (header.length <= 'Bearer '.length || header.length > 1024) return undefined
  if (header.slice(0, 'Bearer '.length).toLowerCase() !== 'bearer ') return undefined
  const value = header.slice('Bearer '.length)
  if (value.length === 0 || /[\r\n\0]/.test(value) || /\s/.test(value)) return undefined
  return value
}

/**
 * Whether a presented credential must also carry #35 M2's operator claim `x-orchestrator-principal: operator`: the claim
 * #35 M2 requires beside every operator credential on the management API (`docs/010-management-api.md`). It is mandatory
 * unless a host passes exactly `false`, so one #35 M2 principal never has two claim requirements depending on the entry
 * path; an unset, malformed or inherited value stays required. A repeated header arrives as an array, exactly as it does on
 * the management API, and is not one plain claim.
 */
export function claimRequired(requirePrincipalClaim: boolean | undefined): boolean {
  return requirePrincipalClaim !== false
}

/** Host handler for the closed diagnostics routes; mounted only when the gate verified at startup. */
export class DiagnosticsHandler {
  private readonly now: () => Date

  constructor(private readonly options: DiagnosticsHandlerOptions) {
    this.now = options.now ?? (() => new Date())
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if ((req.method ?? 'GET') !== 'GET') {
        if (!res.writableEnded && !res.destroyed) res.writeHead(405, { ...NO_STORE, allow: 'GET' })
        if (!res.writableEnded && !res.destroyed) res.end()
        return
      }
      if (!this.options.sameOrigin(req, this.options.port)) { send(res, 403, { error: 'Same-origin request required' }); return }
      const gate = this.options.gate.verifyRequest()
      if (!gate.enabled) { send(res, 503, { error: 'Diagnostics unavailable' }); return }
      const authFailure = await this.authorize(req)
      if (authFailure) { send(res, authFailure[0], { error: authFailure[1] }); return }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const pathname = url.pathname
      if (pathname === DIAGNOSTICS_QUERY_PATH) {
        if ([...url.searchParams.keys()].length > 0) { send(res, 400, { error: 'Invalid diagnostics parameters' }); return }
        const catalog: DiagnosticsCatalogResponse = {
          schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
          executionMode: this.options.gate.executionMode,
          identifierPolicy: DIAGNOSTICS_IDENTIFIER_POLICY,
          queries: DIAGNOSTICS_QUERY_IDS,
        }
        send(res, 200, catalog)
        return
      }
      if (!pathname.startsWith(`${DIAGNOSTICS_QUERY_PATH}/`)) { send(res, 404, { error: 'Unknown diagnostics query' }); return }
      const rest = pathname.slice(DIAGNOSTICS_QUERY_PATH.length + 1)
      if (rest.length === 0 || rest.includes('/') || rest.includes('%')) { send(res, 404, { error: 'Unknown diagnostics query' }); return }
      if (!isDiagnosticsQueryId(rest)) { send(res, 404, { error: 'Unknown diagnostics query' }); return }
      const raw: Record<string, string> = {}
      for (const [name, value] of url.searchParams.entries()) {
        if (Object.hasOwn(raw, name)) { send(res, 400, { error: 'Invalid diagnostics parameters' }); return }
        raw[name] = value
      }
      const response = await this.options.service.query(rest, raw)
      send(res, 200, response)
    } catch (error) {
      if (error instanceof DiagnosticsParamError) { send(res, 400, { error: 'Invalid diagnostics parameters' }); return }
      send(res, 503, { error: 'Diagnostics unavailable' })
    }
  }

  private async authorize(req: IncomingMessage): Promise<[number, string] | undefined> {
    const verifier = this.options.verifier ?? this.options.gate.credentialVerifier()
    if (!verifier) return [503, 'Diagnostics authentication unavailable']
    let available = false
    try { available = verifier.available() === true } catch { available = false }
    if (!available) return [503, 'Diagnostics authentication unavailable']
    if (claimRequired(this.options.requirePrincipalClaim)
      && req.headers[OPERATOR_PRINCIPAL_CLAIM_HEADER] !== OPERATOR_PRINCIPAL_CLAIM) return [401, 'Unauthorized']
    const credential = bearerCredential(req.headers.authorization)
    if (!credential) return [401, 'Unauthorized']
    let decision
    try {
      decision = await verifier.verify(credential, { instanceId: this.options.gate.instanceId, requiredScope: DIAGNOSTICS_READ_SCOPE })
    } catch {
      return [503, 'Diagnostics authentication unavailable']
    }
    if (!decision || typeof decision !== 'object') return [401, 'Unauthorized']
    if (decision.status === 'unavailable') return [503, 'Diagnostics authentication unavailable']
    if (decision.status === 'denied') {
      return decision.reason === 'wrong_scope' || decision.reason === 'wrong_instance' ? [403, 'Forbidden'] : [401, 'Unauthorized']
    }
    if (decision.status !== 'authorized') return [401, 'Unauthorized']
    if (decision.scope !== DIAGNOSTICS_READ_SCOPE || decision.instanceId !== this.options.gate.instanceId) return [403, 'Forbidden']
    if (decision.revoked !== false || typeof decision.expiresAt !== 'string' || !Number.isFinite(Date.parse(decision.expiresAt))
      || Date.parse(decision.expiresAt) <= this.now().getTime() || typeof decision.operatorId !== 'string' || decision.operatorId.length === 0) {
      return [401, 'Unauthorized']
    }
    return undefined
  }
}

/** Minimal web-server route registration surface used by the diagnostics binding. */
export interface DiagnosticsWebRouteHost {
  register(route: {
    kind: 'prefix'
    path: string
    auth: 'anonymous'
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/** A host-owned binding that mounts diagnostics routes only when the gate verified at startup; disabled exposes no route. */
export interface DiagnosticsHttpBinding {
  readonly gate: DiagnosticsGate
  mount(webServer: DiagnosticsWebRouteHost, port: number): (() => void)[]
}

export interface DiagnosticsBindingOptions {
  readonly gate: DiagnosticsGate
  readonly service: DiagnosticsService
  readonly verifier?: DiagnosticsCredentialVerifier
  /** Mandatory unless exactly `false`, as on `DiagnosticsHandler`; the binding never relaxes it by omitting the field. */
  readonly requirePrincipalClaim?: boolean
  readonly sameOrigin: (req: Pick<IncomingMessage, 'headers'>, port: number) => boolean
  readonly now?: () => Date
}

/** Creates the host binding; when the gate is disabled/unverified, `mount` registers nothing. */
export function createDiagnosticsBinding(options: DiagnosticsBindingOptions): DiagnosticsHttpBinding {
  return {
    gate: options.gate,
    mount(webServer, port) {
      if (!options.gate.startupStatus().enabled) return []
      const verifier = options.verifier ?? options.gate.credentialVerifier()
      if (!verifier) return []
      const handler = new DiagnosticsHandler({ gate: options.gate, service: options.service, ...(verifier ? { verifier } : {}),
        requirePrincipalClaim: claimRequired(options.requirePrincipalClaim),
        sameOrigin: options.sameOrigin, port, ...(options.now ? { now: options.now } : {}) })
      return [webServer.register({
        kind: 'prefix', path: DIAGNOSTICS_QUERY_PATH, auth: 'anonymous',
        handler: (req, res) => handler.handle(req, res),
      })]
    },
  }
}

/** The default binding for a deployment without #35 M2: disabled and mounting no endpoint. */
export function disabledDiagnosticsBinding(): DiagnosticsHttpBinding {
  const gate = DiagnosticsGate.disabled()
  return { gate, mount: () => [] }
}
