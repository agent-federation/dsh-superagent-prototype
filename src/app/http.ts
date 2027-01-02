/**
 * Loopback-only management HTTP routes: same-origin enforcement, then a management principal classified as service or
 * operator, then the scope the matched route requires, before route dispatch (`docs/010-management-api.md`).
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { THREAD_FILTERS, TICKET_FILTERS, type Api, type ApiResponse, type JsonLines, type RouteParams } from './api.ts'
import { CredentialError, READ_SCOPES, bearerToken, validCredential, type CredentialStatus, type ManagementPrincipals,
  type ManagementScope, type ManagementToken, type Principal } from './token.ts'
import { AuditRecordTooLargeError, AuditUnencodableError, PartialEffect, UndurableAuditError, type AuditActor,
  type IssueRequest, type ManagementAudit, type OperatorLifecycle }
  from './audit.ts'
import { NOT_APPLICABLE, attributed, mutationSnapshot, type Attribution, type AttributionHost, type MutationTarget, type Snapshot }
  from './attribution.ts'
import { ConfigurationRefusal, INVENTORY_ROUTES, approvalDigest, approvalOrigin, blockScopes, executorLimitsChanged, mutationPath, needsApproval,
  type GuardEntry } from './mutation-guard.ts'
import { sourceSkills } from './context.ts'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { OperatorPath } from './operator-path.ts'
import { PromptConflict, SKILL_NAME, SKILL_PREFIX, TEAM_SECTIONS, builtInBase, builtInParts, defaultPrompts, savePrompts, type Prompts }
  from './prompts.ts'
import { policyVersion, type SettingsOrigin, type SettingsSave } from '../policy.ts'
import { SettingsConflict, type Settings } from './settings.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { continuable, continuesSpent, UserError, type EngineForPeople, type Ticket } from '../core/index.ts'
import type { Deployment, Machine } from '../deployment.ts'
import type { RuntimeVersions } from '../preflight.ts'
import type { DshExecutor } from '../executor/dsh.ts'
import type { Health } from '../sources/host.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Sessions } from './sessions.ts'
import type { Store } from './store.ts'
import type { DiagnosticsHttpBinding } from './diagnostics/handler.ts'
import type { TextCache } from './cache.ts'
import type { LinkTarget, ViewHost } from './views/records.ts'
import type { Variable } from './execution-environment.ts'
import { policyHistory } from './settings-history.ts'
import { readCapabilityDeniedState } from './capability-denials.ts'
import { modeState, overview, type ModeState } from './views/overview.ts'
import { settingsView } from './views/settings.ts'
import { sourcesStatus, type SetupState } from './views/sources.ts'
import { decisionExport, decisionList, search, threadDetail, threadList } from './views/threads.ts'
import { regretAggregate } from './views/regret.ts'
import { executorLoad, ticketDetail, ticketList } from './views/tickets.ts'
import { capacityView, type CapacityInstance } from './views/capacity.ts'

export interface HttpHost {
  readonly store: Store
  /** Feishu message links resolved since startup, used by search to match AppLink URLs. */
  readonly sourceLinks: Pick<TextCache, 'entries'>
  readonly sources: SourceRegistry
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'history' | 'preview' | 'save' | 'defaultChanged'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery'>
  readonly settings: Pick<Settings, 'view' | 'save' | 'pause' | 'sync' | 'refreshLabels' | 'recordsItself'>
  readonly engine: EngineForPeople
  readonly executor: Pick<DshExecutor, 'activeCount'>
  readonly health: Record<string, Health>
  /**
   * This instance's own identity and health for `GET capacity` (`docs/023`): the Web server port the route answers on, the
   * configured instance id, and the runtime's health entry. Read on each request, never at registration.
   */
  readonly capacity: CapacityInstance
  readonly machine: Machine
  readonly managementToken: ManagementToken
  /** Operator credentials held by this instance; absent means no operator principal can be admitted. */
  readonly principals?: Pick<ManagementPrincipals, 'operator' | 'size' | 'list'>
  /** Operator credential lifecycle (issue, rotate, revoke) with its attributable audit; absent mounts no lifecycle route. */
  readonly lifecycle?: Pick<OperatorLifecycle, 'issue' | 'rotate' | 'revoke' | 'list'>
  /** The attributable audit trail of management actions; absent mounts no `GET audit` route and records no mutation. */
  readonly audit?: Pick<ManagementAudit, 'record' | 'durable' | 'list'>
  /**
   * The operator a chat command acts as (`#350`), when this host has one: `pause`, `stop` and `retry` call the same services
   * these routes call and write the same records their guards write. Absent, no chat command can reach the runtime.
   */
  readonly operatorPath?: OperatorPath
  /** What a mutation's target and before/after digests are projected from; absent records a route-only attribution. */
  readonly attribution?: AttributionHost
  /** Optional host diagnostics binding; absent or disabled mounts no diagnostics route. */
  readonly diagnostics?: DiagnosticsHttpBinding
  /** Read-only version facts shown on the Deployment page. */
  readonly versions: RuntimeVersions
  readonly masterId: string
  /**
   * The accept mode the instance runs on, with its block revision and whether it holds the instance back (#398): `/api/state`
   * reports it so the panel shows the mode without anyone opening Settings.
   */
  readonly mode?: ModeState
  /** Resolves once startup finishes or setup determines what is still missing. */
  readonly ready: Promise<void>
  /** Resolved deployment; throws if read while waiting for setup (`!configured()`). */
  readonly deployment: Deployment
  readonly setupProblem?: SetupProblem | undefined
  readonly feishuProblem?: SetupProblem | undefined
  configured(): boolean
  links(): LinkTarget
  ticketEnvironment(ticket: Ticket): Variable[]
  checkSetup(): void
  requestPass(): void
  models(): Promise<ModelCatalog>
}
/**
 * Represents a client-facing 400 or 404 error raised during management route parsing or lookup.
 * Route handlers throw it when request bodies are malformed or target records are missing, and registerHttp serializes its status and message in the HTTP response.
 */
class RouteError extends Error { constructor(readonly status: 400 | 404, message: string) { super(message) } }
/** Whether a settings value carries an `approval` field, which is the request's to record and never the block's to hold. */
function hasApprovalField(value: unknown): boolean {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, 'approval')
}
/** A capability-expanding or security-weakening settings save that cited no approval reason; answered `400 approvalRequired`. */
class ApprovalRequiredError extends Error { constructor(readonly block: string) { super(`${block} is a widening change: cite the approval reason`) } }
/**
 * Where one request's settings save leaves the record it took over from the settings service, so the request guard that
 * admitted the save writes it with the principal, scope and approval it admitted. One change, one record: the settings service
 * records nothing for a save whose record the guard owns. Each request makes its own box and passes it to the route, so two
 * concurrent saves can never take each other's record, actor or approval.
 */
interface SaveRecordHandoff { block: SettingsSave; origin: SettingsOrigin; digests: { previousDigest: string; newDigest: string } }
interface RecordBox { handoff?: SaveRecordHandoff }
/** The resource a handed-over save's record names: a Source's block is connector configuration, the rest is settings. */
const recordKind = (block: SettingsSave): string => block.startsWith('source:') ? 'source' : block === 'pause' ? 'runtime' : 'settings'
/**
 * The target a handed-over save's record names: the block it saved, and nothing else. The trail keeps the approval reason's
 * digest in `authorization.approval` and never its text, which the settings revision's origin holds for the panel.
 */
const recordTarget = (block: SettingsSave): string => block
async function readBody(req: IncomingMessage, maxBytes = 128 * 1024): Promise<unknown> {
  let size = 0; const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk); size += bytes.length
    if (size > maxBytes) throw new RouteError(400, `Request exceeds ${maxBytes} bytes`)
    chunks.push(bytes)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown }
  catch { throw new RouteError(400, 'The request body is not JSON') }
}
function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(value))
}
function isJsonLines(value: unknown): value is JsonLines {
  return typeof value === 'object' && value !== null && 'jsonl' in value
    && typeof (value as { jsonl?: { [Symbol.iterator]?: unknown } }).jsonl?.[Symbol.iterator] === 'function'
}
/**
 * One answer for every refused credential: an absent, malformed, unknown, expired, revoked, wrongly scoped or wrongly claimed
 * credential all get it, so a caller cannot learn which check failed or which principal kinds the instance issues.
 */
const UNAUTHORIZED = { error: 'Unauthorized' } as const
/**
 * The answer to an admitted principal that is not allowed to mutate: an operator credential without the route's mutation
 * scope, or the read-only service principal on any mutation. It is not a credential failure, so it does not answer `401`;
 * it tells a caller that holds a valid credential that this operation needs an operator credential it does not have, and the
 * panel gates its mutation controls on it. It still names no route and grants nothing.
 */
const OPERATOR_REQUIRED = { error: 'Operator credential required', code: 'operatorRequired' } as const
/**
 * The answer to an operator credential that holds part of a mutation's authority: a settings save of a Source's block needs
 * `settings:write` and `sources:write`, so a credential holding one is admitted and still refused, with the scopes the path
 * requires named. It names no route and grants nothing, as `OPERATOR_REQUIRED` does.
 */
const scopesRequiredResponse = (scopes: readonly ManagementScope[]) => ({ error: 'Operator credential lacks the scopes this operation requires',
  code: 'scopesRequired', scopes }) as { error: string; code: string; scopes?: readonly ManagementScope[] }
const SCOPES_REQUIRED: typeof scopesRequiredResponse = scopesRequiredResponse
/**
 * The answer to a capability-expanding or security-weakening change that cited no approval reason: the credential holds the
 * authority, so the request is admitted and the change is refused until the reason is recorded. The answer names the field.
 */
const APPROVAL_REQUIRED = { error: 'This change expands capability or weakens a control: cite the approval reason in approval',
  code: 'approvalRequired' } as const
/** The header and value by which a caller presents itself as a named operator; see `classify`. */
const CLAIMED_PRINCIPAL_HEADER = 'x-orchestrator-principal'
const CLAIM_OPERATOR = 'operator'
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const host = req.headers.host
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  return req.headers['x-orchestrator-request'] === '1' && (req.headers.origin === undefined || req.headers.origin === `http://${host}`)
}
/** Maps errors to HTTP status codes and structured payloads that the panel localizes in the interface language. */
function failure(error: unknown): [number, Record<string, unknown>] {
  // A mutation that committed and then failed to deliver its follow-up answers 200 with the change and the delivery error: the
  // state changed, and a caller that retried would undo nothing while reporting a failure that did not happen.
  if (error instanceof PartialEffect) return [200, { ...error.outcome as Record<string, unknown>, deliveryError: error.message, applied: true }]
  if (error instanceof z.ZodError) {
    const issues = error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message }))
    return [400, { error: `Invalid settings: ${issues.map(issue => issue.path).join(', ')}`, issues }]
  }
  if (error instanceof SetupError) return [400, { error: error.message, setup: error.problem }]
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  // A lifecycle call is refused for its request alone, so its answer names the problem without naming a credential.
  if (error instanceof CredentialError) {
    return [error.kind === 'conflict' ? 409 : error.kind === 'forbidden' ? 403 : 400, { error: error.message }]
  }
  // A lifecycle change that cannot be recorded durably was refused rather than applied: the instance cannot honour the
  // attributable-audit contract, so the caller is told that, and the change did not happen.
  if (error instanceof UndurableAuditError) return [500, { error: error.message }]
  // A record the trail cannot hold — too large for one line, or not canonicalizable — is refused for the request alone, and
  // nothing was numbered or written.
  if (error instanceof AuditRecordTooLargeError || error instanceof AuditUnencodableError) return [400, { error: error.message }]
  // A guarded tool call refused before its path ran: the reason is the host's, not a request parse, so it answers 400.
  if (error instanceof ConfigurationRefusal) return [400, { error: error.message, code: error.code }]
  // A reviewed change that cited no approval reason is refused for that reason alone, with the field the caller must fill.
  if (error instanceof ApprovalRequiredError) return [400, { ...APPROVAL_REQUIRED, block: error.block }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

function machineView({ stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }: Machine) {
  return { stateDir, promptMaxChars: promptMaxChars.get(), admissionContextMaxPages: admissionContextMaxPages.get(),
    admissionContextTimeoutMs: admissionContextTimeoutMs.get() }
}
function setupView(runtime: HttpHost) {
  const resolved = runtime.configured() ? runtime.deployment : undefined
  return {
    machine: machineView(runtime.machine), problem: runtime.setupProblem ?? null, feishuProblem: runtime.feishuProblem ?? null,
    accounts: resolved ? { repository: resolved.repository || undefined, organization: resolved.organization, agent: resolved.github.login, feishu: resolved.feishu ? { appId: resolved.feishu.appId, brand: resolved.feishu.brand, botId: resolved.feishu.botId, name: resolved.feishu.name } : null } : null,
  }
}
/** Build the `/orchestrator/api/state` response consumed by the management panel and `scripts/dsh-superagent status` (`docs/006-deployment.md`). */
export function stateView(runtime: HttpHost, principal: Principal = { kind: 'service', scopes: READ_SCOPES }) {
  const settings = runtime.store.settings()
  return { setup: setupView(runtime), load: { ...executorLoad(runtime.store, runtime.executor.activeCount()),
    maxWorkers: settings.executor.maxWorkers },
    masterId: runtime.masterId, paused: settings.paused,
    // The accept mode, so an instance that observes rather than acts says so without anyone opening Settings (#398).
    mode: runtime.mode ?? modeState(settings, runtime.store.blockRevision('eval')),
    health: runtime.health, versions: runtime.versions,
    // The principal this request was admitted as: the panel reads with the instance's service credential, so it learns
    // before rendering that a mutation needs an operator credential it does not hold, and an operator's own name and scopes
    // are what it shows and gates on once its credential is pasted (docs/010).
    principal: { kind: principal.kind, scopes: principal.scopes, ...principal.operatorId === undefined ? {}
      : { operatorId: principal.operatorId } },
    capabilityDenied: readCapabilityDeniedState(runtime.store) }
}
const views = (runtime: HttpHost): ViewHost => ({ store: runtime.store, sources: runtime.sources, links: runtime.links() })
const setupState = (runtime: HttpHost): SetupState => ({ deployment: runtime.configured() ? runtime.deployment : undefined,
  problem: runtime.setupProblem, feishuProblem: runtime.feishuProblem })
export type StateView = ReturnType<typeof stateView>
/** Builds a ticket's detail view; `environment` is empty while waiting for setup because it requires the resolved deployment. */
function ticketPage(runtime: HttpHost, id: string) {
  const detail = ticketDetail(views(runtime), id), ticket = runtime.store.tickets.get(id)
  if (!detail || !ticket) throw new RouteError(404, 'Ticket not found')
  return { ...detail, environment: runtime.configured() ? runtime.ticketEnvironment(ticket) : [] }
}
export type TicketPageView = ReturnType<typeof ticketPage>
function promptsView(runtime: HttpHost, revision: number | undefined, offset: number) {
  const current = runtime.prompts.current()
  const shown = revision === undefined || revision === current.revision ? current : runtime.prompts.version(revision)
  // Each built-in part with the key of its text, which an override records as its base, and for the overrides shown whose
  // built-in text changed since, the text they were edited from when known.
  const parts = Object.entries(builtInParts()).map(([key, part]) => ({ key, ...part, base: builtInBase(part.text) }))
  return { masterId: runtime.masterId, current: shown, defaults: defaultPrompts(), sections: TEAM_SECTIONS, skillName: SKILL_NAME.source,
    builtin: Object.keys(sourceSkills), skillPrefix: SKILL_PREFIX, parts, defaultChanged: runtime.prompts.defaultChanged(shown.config),
    ...runtime.sessions.status(), ...runtime.prompts.history(offset) }
}
export type PromptsView = ReturnType<typeof promptsView>

interface Input<K extends keyof Api> {
  params: RouteParams<K>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>
  /** The principal the request was admitted as, for routes that report or check it rather than act. */
  principal: Principal
  /** Who makes an attributable change: the principal's operator id and the credential id it presented, recorded in the audit. */
  actor: AuditActor
  /** The approval reason a settings or prompts save cited, read once by the request's guard; never the audit's copy. */
  approval?: string | undefined
  /** This request's own box for a save's record, which the route fills and its guard then writes. */
  record?: RecordBox
}
type Routes = { [K in keyof Api]: (input: Input<K>) => ApiResponse<K> | Promise<ApiResponse<K>> }
const offset = z.coerce.number().int().nonnegative().catch(0)
const limit = (fallback: number, max: number) => z.coerce.number().int().positive().catch(fallback).transform(value => Math.min(max, value))
const TicketsQuery = z.object({ state: z.enum(TICKET_FILTERS).catch('open'), offset, limit: limit(20, 1000) })
const ThreadsQuery = z.object({ filter: z.enum(THREAD_FILTERS).catch('subscribed'), offset, limit: limit(20, 1000) })
const ThreadQuery = z.object({ limit: limit(50, 100), before: z.string().optional(), around: z.string().optional() })
const DecisionsQuery = z.object({ kind: z.string().default(''), window: z.literal('24h').optional().catch(undefined), offset,
  limit: limit(30, 200) })
const ExportQuery = z.object({ since: z.string().optional(), until: z.string().optional() })
const count = z.coerce.number().int().nonnegative()
/** Parses an optional inclusive time bound and normalizes it to the form stored in `at`. */
function timeBound(value: string | undefined, name: string): string | undefined {
  if (value === undefined || value === '') return undefined
  const time = Date.parse(value)
  if (!Number.isFinite(time)) throw new RouteError(400, `${name} must be an ISO 8601 timestamp`)
  return new Date(time).toISOString()
}
const PromptsQuery = z.object({ revision: count.optional(), offset: count.default(0) })
const SourceBlock = z.templateLiteral(['source:', z.string().regex(/^[a-z][a-z0-9-]*$/)])
const SettingsBlockSchema = z.union([z.enum(['policy', 'eval', 'executor']), SourceBlock])
/**
 * The save request: the block's whole value, the revision it edits, and, for a capability-expanding or security-weakening
 * change, `approval` — the reason the operator records, which the audit keeps as a digest and the stored save keeps in its
 * origin so the panel can show what was approved without the trail carrying free text.
 */
// A reason is the reason it names: an empty or whitespace-only field is no approval at all, so a widening save that sends one
// is refused exactly as a save that omits the field is, and never recorded as approved with nothing behind it.
const Approval = z.string().trim().min(1).max(500).optional().catch(undefined)
const SaveRequest = z.object({ value: z.unknown(), revision: z.number().int().nonnegative(), approval: Approval })
const PromptsRequest = z.object({ config: z.unknown(), baseRevision: z.number().int().nonnegative(), approval: Approval })

/**
 * What a route requires beyond an admitted principal: the scopes it needs, and for a mutation an operator rather than the
 * service principal. A mutation's scopes come from `MUTATION_INVENTORY` (`mutation-guard.ts`), so a route's authority is
 * decided in one place and a route the inventory does not name refuses to mount; the settings-save entry there lists both
 * scopes a Source's block needs, because the route admits either block and the scope is checked per block below.
 */
interface Access { readonly scopes?: readonly ManagementScope[]; readonly operator?: true }

const READ = { scopes: ['inspection:read'] } as const satisfies Access
const WRITE = (path: string) => ({ scopes: mutationPath(path)?.scopes, operator: true }) as const satisfies Access

/**
 * The access each management route requires, keyed exactly like the route table: reads need `inspection:read`, mutations
 * need their resource's mutation scope and an operator principal. A route without an entry is a programming error and is
 * refused, never admitted by default.
 */
function accessTable(): Record<string, Access> {
  const table: Record<string, Access> = {
    'GET state': READ, 'GET capacity': READ, 'GET overview': READ, 'GET search': READ, 'GET sources': READ, 'GET settings': READ,
    'GET threads': READ, 'GET threads/:key': READ, 'GET decisions': READ, 'GET decisions/export': READ,
    'GET decisions/aggregate': READ, 'GET tickets': READ, 'GET tickets/:id': READ, 'GET policy/history': READ,
    'GET models': READ, 'GET prompts': READ,
    // Preview composes the prompt of a candidate config and persists nothing, so the read-only service credential may use it.
    'POST prompts/preview': READ,
    'GET audit': READ, 'GET operator/credentials': READ,
    'POST sources/:id/labels': WRITE('POST sources/:id/labels'), 'POST threads/:key/unsubscribe': WRITE('POST threads/:key/unsubscribe'),
    'POST triggers/:id/requeue': WRITE('POST triggers/:id/requeue'), 'POST decisions/:id/dismiss': WRITE('POST decisions/:id/dismiss'),
    'POST tickets/:id/retry': WRITE('POST tickets/:id/retry'), 'POST tickets/:id/continue': WRITE('POST tickets/:id/continue'),
    'POST tickets/:id/stop': WRITE('POST tickets/:id/stop'),
    'POST executor/pause': WRITE('POST executor/pause'), 'PUT settings/:block': WRITE('PUT settings/:block'),
    'POST policy-sync/:id': WRITE('POST policy-sync/:id'), 'POST setup/check': WRITE('POST setup/check'), 'PUT prompts': WRITE('PUT prompts'),
    // The lifecycle: an operator may read the credential list and needs `credentials:write` to issue, rotate or revoke.
    'POST operator/credentials': WRITE('POST operator/credentials'),
    'POST operator/credentials/:id/rotate': WRITE('POST operator/credentials/:id/rotate'),
    'POST operator/credentials/:id/revoke': WRITE('POST operator/credentials/:id/revoke'),
  }
  return table
}

/**
 * Classify a present credential as the service or an operator principal. The instance token always means the service
 * principal, whatever the request claims; an operator credential needs `x-orchestrator-principal: operator` besides, so a
 * caller that deliberately presents an operator credential must also declare that it acts as a named operator.
 * Unusable token state throws, and the caller refuses the request.
 */
function classify(runtime: HttpHost, req: Pick<IncomingMessage, 'headers'>, credential: string): Principal | undefined {
  // The instance token always means the service principal, and a caller that presents it has no principal to claim: with the
  // operator claim it is refused like any other unusable credential rather than admitted as an operator or as service.
  if (runtime.managementToken.verify(credential)) {
    return req.headers[CLAIMED_PRINCIPAL_HEADER] === undefined ? { kind: 'service', scopes: READ_SCOPES, credentialId: 'service' } : undefined
  }
  if (req.headers[CLAIMED_PRINCIPAL_HEADER] !== CLAIM_OPERATOR) return undefined
  const grant = runtime.principals?.operator(credential)
  if (!grant) return undefined
  return { kind: 'operator', operatorId: grant.operatorId, scopes: grant.scopes, credentialId: grant.credentialId }
}

/**
 * The scopes a route needs of this request: the route's declared scopes, or, for a settings save, the scopes the block it
 * names requires — a Source's block is connector configuration and needs `sources:write` beside `settings:write`. A block the
 * request cannot parse is read as an ordinary block, so an unparsable request is refused for authority before its body says
 * anything else.
 */
function routeScopes(route: { key: string; params: Record<string, string> }, access: Access): readonly ManagementScope[] {
  const declared = access.scopes ?? []
  return route.key === 'PUT settings/:block' ? blockScopes(declared, route.params.block ?? '') : declared
}
/** Whether an admitted principal holds every scope of a route: mutations only as an operator holding all of them. */
function admits(principal: Principal, scopes: readonly ManagementScope[], access: Access): boolean {
  if (!scopes.every(scope => principal.scopes.includes(scope))) return false
  return access.operator !== true || principal.kind === 'operator'
}
/** The message of an error without a stack, for a bounded audit record. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
/**
 * Record one management mutation — applied, applied with a failed follow-up step, or refused — naming the operator and the
 * credential it presented, the scope it needed, the concrete target and the digests of that target's state before and after. A
 * mutation refused for want of authority records the target its path names without digests: nothing was read, and the
 * attempt is still attributable.
 */
function mutationRecord(runtime: HttpHost, actor: AuditActor, scope: string, target: MutationTarget, digests: Pick<Attribution, 'previousDigest' | 'newDigest'> | undefined,
  result: 'applied' | 'appliedWithErrors' | 'refused', error?: string, authorization?: GuardEntry['authorization']): void {
  if (!runtime.audit) return
  const record = { action: 'mutation' as const, actor: actor.operatorId, scope: scope as ManagementScope, target,
    ...digests ?? {}, result, ...error !== undefined ? { error: error.slice(0, 200) } : {},
    ...authorization === undefined ? {} : { authorization } }
  // A record that cannot be written (memory only) answers the request it describes all the same: the trail reports its own
  // problem through `ManagementAudit.problem`, and a refusal is never turned into a server error by its own record.
  try { runtime.audit.record(actor, record) } catch { /* Nothing more a refusal can do; the request is answered as refused. */ }
}
/**
 * Record an applied mutation durably before its answer goes out: the change stands, so its record is on storage before the
 * caller learns it succeeded. The record names no secret; when it cannot be written the answer carries `audit: "degraded"`,
 * which says the state changed and the trail did not.
 */
function durableMutation(runtime: HttpHost, actor: AuditActor, scope: ManagementScope, target: MutationTarget,
  digests: Pick<Attribution, 'previousDigest' | 'newDigest'> | undefined, result: 'applied' | 'appliedWithErrors', error?: string,
  authorization?: GuardEntry['authorization']): boolean {
  if (runtime.audit === undefined) return true
  try {
    runtime.audit.durable(actor, { action: 'mutation', actor: actor.operatorId, scope, target,
      ...digests ?? {}, result, ...error !== undefined ? { error: error.slice(0, 200) } : {},
      ...authorization === undefined ? {} : { authorization } })
    return true
  } catch { return false }
}
/**
 * The routes whose lifecycle owns their audit records: issue, rotate and revoke record an intent, an outcome and, on failure, a
 * refusal with the credential's own digests, so one lifecycle action never produces a second, less informative record. A
 * request that failed before the lifecycle ran — a body it could not read or parse — has no lifecycle record, so the route
 * records that refusal itself, which is why the recorder below answers a `RouteError` even for these routes.
 */
const LIFE_CYCLED = new Set(['POST operator/credentials', 'POST operator/credentials/:id/rotate', 'POST operator/credentials/:id/revoke'])
/** Who an attributable record names: the admitted operator (or the instance, or code), the credential and its scopes. */
function actorOf(principal: Principal): AuditActor {
  return { operatorId: principal.operatorId ?? 'service', credentialId: principal.credentialId ?? 'service', scopes: principal.scopes }
}
/** The target and state projection of a mutation's route, or a route-only projection when the host mounts no attribution. */
function snapshot(runtime: HttpHost, route: string, params: Record<string, string>): Snapshot {
  // Without an attribution host, or for a route its projection does not know, the record names the route alone: a projection
  // that cannot be read must not fail a mutation that already ran, and the route-only target still identifies the attempt.
  if (runtime.attribution === undefined) return { target: routeTarget(route, params), state: null }
  try { return mutationSnapshot(runtime.attribution, route, params) }
  catch { return { target: routeTarget(route, params), state: null } }
}
/**
 * The digests of a mutation's snapshots, or the not-applicable markers for one whose state was never read: an unreadable
 * snapshot records the markers instead of failing a request whose change already happened.
 */
function attributable(before: Snapshot | undefined, after: Snapshot): Pick<Attribution, 'previousDigest' | 'newDigest'> {
  if (before === undefined) return { previousDigest: NOT_APPLICABLE, newDigest: NOT_APPLICABLE }
  try { return attributed(before, after) }
  catch { return { previousDigest: NOT_APPLICABLE, newDigest: NOT_APPLICABLE } }
}
/**
 * The host a mount-time attribution check reads: the store and derived values answer as an instance that has stored nothing,
 * so projecting a route fails only when the route itself has no projection.
 */
function snapshotHost(): AttributionHost {
  const empty = { get: () => undefined, list: () => [] }
  const settings = () => ({ blocks: {}, sources: {}, policy: { sources: {} }, paused: false })
  return { store: { settings, tickets: empty, threads: empty, triggers: empty, decisions: empty } as unknown as AttributionHost['store'],
    settings, promptRevision: () => 0, setupProblem: () => undefined }
}
/** The parameters a route's pattern names, each as a placeholder, so a mount-time projection can parse the route. */
function sampleParams(route: string): Record<string, string> {
  const params: Record<string, string> = {}
  for (const part of route.split(' ')[1]!.split('/')) if (part.startsWith(':')) params[part.slice(1)] = 'sample'
  return params
}
/**
 * The target a refused mutation's path names, without reading its state: the route with each captured id in its place, such
 * as `POST tickets/t9/stop`, so two refused attempts on different tickets stay distinguishable.
 */
function routeTarget(route: string, params: Record<string, string>): MutationTarget {
  const [method, pattern] = route.split(' ') as [string, string]
  return { kind: 'route', id: `${method} ${pattern.split('/').map(part => part.startsWith(':') ? params[part.slice(1)] ?? part : part).join('/')}` }
}

/**
 * Whether a refused route is a mutation the principal is not allowed to make, rather than an unknown route or a read: such
 * a request gets `OPERATOR_REQUIRED` instead of the generic `401`, because its credential is admitted but lacks authority.
 */
function operatorRequired(route: { key: string }, access: Record<string, Access>): boolean {
  return access[route.key]?.operator === true
}

/** The longest identifier a lifecycle request may carry, and how many scopes: the trail line has room for far more than these. */
const IDENTIFIER_LIMIT = 256
const SCOPE_LIMIT = 64
/** A lone surrogate has no UTF-8 encoding, so the name could be neither recorded nor compared: the request is refused instead. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u
/**
 * The issue and rotate request body: the operator the credential is for, the id the caller gives it and the scopes it holds.
 * The expiry is a bounded, explicit lifetime: a non-positive one would issue a credential that is already expired, and the
 * principal refuses one beyond `MAX_OPERATOR_TTL_MS`, so the route does not repeat those bounds.
 */
const Encodable = z.string().max(IDENTIFIER_LIMIT).refine(value => !LONE_SURROGATE.test(value), 'must be encodable as UTF-8')
const IssueBody = z.object({ operator_id: Encodable, credential_id: Encodable,
  scopes: z.array(Encodable).max(SCOPE_LIMIT), ttl_ms: z.number().optional() })
/** The audit page query: records newer than `after` and at most `limit` of them. */
const AuditQuery = z.object({ after: count.optional(), limit: limit(100, 500) })
/**
 * The lifecycle request from its body, with the caller's own identity as the actor: the route records who acted, never the
 * operator a credential is issued for, so rotating somebody else's credential names the caller in its audit record.
 * @throws RouteError when the body is missing, unreadable or not the lifecycle request shape; the caller refuses it and the
 * route records that refusal, because no lifecycle record exists for a body the lifecycle never saw.
 */
function lifecycleRequest(actor: AuditActor, body: unknown): { actor: AuditActor; request: IssueRequest } {
  let parsed: z.infer<typeof IssueBody>
  try { parsed = IssueBody.parse(body) } catch (error) { throw new RouteError(400, `The lifecycle request body is invalid: ${errorMessage(error)}`) }
  const at = Date.now()
  // The scopes are checked by the lifecycle itself, which refuses an unknown, repeated or empty scope set as an invalid request.
  return { actor, request: { target: parsed.operator_id, credentialId: parsed.credential_id, scopes: parsed.scopes as ManagementScope[],
    expiresAt: parsed.ttl_ms === undefined ? undefined : at + parsed.ttl_ms } }
}
/** The route bound to a lifecycle dependency this host mounts; without one the route is unknown, and refused like any other. */
function lifecycle(runtime: HttpHost): Pick<OperatorLifecycle, 'issue' | 'rotate' | 'revoke' | 'list'> {
  if (!runtime.lifecycle) throw new RouteError(404, 'Operator credential lifecycle is not mounted')
  return runtime.lifecycle
}

function routes(runtime: HttpHost, panelOrigin: () => string): Routes {
  const { store } = runtime
  const ticket = (id: string) => { if (!store.tickets.get(id)) throw new RouteError(404, 'Ticket not found'); return id }
  const promptBody = (input: { body: (maxBytes?: number) => Promise<unknown> }) => input.body(4 * runtime.machine.promptMaxChars.get() + 4096)
  return {
    'GET state': ({ principal }) => stateView(runtime, principal),
    // Read-only per-instance capacity (`docs/023`, section 2): no host metric, no lease and no mutation, the ordinary read scope.
    'GET capacity': () => capacityView({ store, executor: runtime.executor, health: runtime.health, machine: runtime.machine,
      configured: () => runtime.configured(), get deployment() { return runtime.deployment }, setupProblem: runtime.setupProblem,
      capacity: runtime.capacity }),
    'GET overview': () => overview(views(runtime), runtime.health, policyVersion(store.settings()),
      executorLoad(store, runtime.executor.activeCount()), runtime.setupProblem ?? runtime.feishuProblem),
    'GET search': ({ query }) => search(views(runtime), query.q ?? '', runtime.sourceLinks),
    'GET sources': () => sourcesStatus(views(runtime), runtime.health, setupState(runtime)),
    'GET settings': () => settingsView({ store, sources: runtime.sources, health: runtime.health, setup: setupState(runtime),
      stateDir: runtime.machine.stateDir, panelUrl: panelOrigin() }),
    'POST sources/:id/labels': ({ params }) => runtime.settings.refreshLabels(params.id),
    'GET threads': ({ query }) => {
      const { filter, offset, limit } = ThreadsQuery.parse(query)
      return threadList(views(runtime), filter, offset, limit)
    },
    'GET threads/:key': ({ params, query }) => {
      const { limit, before, around } = ThreadQuery.parse(query)
      const detail = threadDetail(views(runtime), params.key, before, limit, around)
      if (!detail) throw new RouteError(404, 'Thread not found')
      return detail
    },
    'POST threads/:key/unsubscribe': async ({ params }) => {
      // The unsubscribe commits first; a failed delivery of the context update after it leaves the mutation applied, and the
      // audit records it as applied with that error rather than as a mutation that never happened.
      const removed = runtime.engine.unsubscribe(params.key)
      try {
        return { removed, thread: params.key, context_delivery: await runtime.sessions.delivery(`subscription:${params.key}`) }
      } catch (error) {
        throw new PartialEffect({ removed, thread: params.key }, error)
      }
    },
    'POST triggers/:id/requeue': ({ params }) => {
      const queued = runtime.engine.reevaluate(params.id)
      runtime.requestPass()
      return { queued }
    },
    'GET decisions': ({ query }) => {
      const { kind, window, offset, limit } = DecisionsQuery.parse(query)
      const since = window ? new Date(Date.now() - 86_400_000).toISOString() : ''
      return decisionList(views(runtime), kind.split(',').filter(Boolean), offset, limit, since)
    },
    'GET decisions/export': ({ query }) => {
      const { since, until } = ExportQuery.parse(query)
      return { jsonl: decisionExport(store, { since: timeBound(since, 'since'), until: timeBound(until, 'until') }) }
    },
    'GET decisions/aggregate': () => regretAggregate(store),
    'POST decisions/:id/dismiss': ({ params }) => { runtime.engine.dismiss(params.id); return { dismissed: true } },
    'GET tickets': ({ query }) => {
      const { state, offset, limit } = TicketsQuery.parse(query)
      return ticketList(views(runtime), state, offset, limit)
    },
    'GET tickets/:id': ({ params }) => ticketPage(runtime, params.id),
    'POST tickets/:id/retry': ({ params }) => { const id = ticket(params.id); runtime.engine.retryTicket(id); return { retried: true } },
    // A continue answers with the state it resumed and the bound it spent, so a caller sees what was resumed and how many are left.
    'POST tickets/:id/continue': ({ params }) => {
      const id = ticket(params.id)
      const before = store.tickets.get(id)
      const report = before ? continuable(before) : undefined
      const spent = before ? continuesSpent(before) + 1 : 0
      runtime.engine.continueTicket(id)
      return { continued: true, state: report?.state ?? '', spent, bound: store.settings().executor.continueBound }
    },
    'POST tickets/:id/stop': ({ params }) => { const id = ticket(params.id); runtime.engine.stopTicket(id); return { stopped: true } },
    'POST executor/pause': async ({ body, record }) => runtime.settings.pause(z.object({ paused: z.boolean() }).parse(await body()).paused, 'panel',
      record && ((savedBlock, savedOrigin, digests) => { record.handoff = { block: savedBlock, origin: savedOrigin, digests } })),
    'PUT settings/:block': async ({ params, body, approval, record }) => {
      const block = SettingsBlockSchema.parse(params.block)
      const known = !block.startsWith('source:') || runtime.sources.instances().some(instance => `source:${instance.id}` === block)
      if (!known) throw new RouteError(404, 'Source not found')
      const request = SaveRequest.parse(await body())
      // An approval a caller records inside the block's value is never read as authority: it would leave the settings the
      // schema rejects, or a value the panel would show as approved when nothing approved it. Only the request's own field
      // (the body's `approval`, or the one the request guard read before the route ran) counts.
      if (hasApprovalField(request.value)) throw new RouteError(400, 'Cite the approval reason in the request\'s approval field, not in the block value')
      const approved = request.approval ?? (approval === undefined || approval === '' ? undefined : approval)
      // A capability-expanding or security-weakening change is admitted only with the reason the operator records, and the
      // save stores that reason in its origin so the panel shows what was approved without the audit trail holding free text.
      // A widening change needs the reason: the Policy, the accept mode, an enabled Source's configuration, and executor settings
      // that move where a Worker runs or what it may run. A narrowing save — a disabled Source — needs none.
      const widening = block === 'executor'
        ? executorLimitsChanged(request.value, runtime.store.settings().executor)
        : needsApproval(block, request.value)
      if (widening && approved === undefined) throw new ApprovalRequiredError(block)
      const origin = approved === undefined ? 'panel' : approvalOrigin(approved) as SettingsOrigin
      // One change, one record: this request's guard records the save with the principal, scope and approval it admitted, so the
      // settings service hands the digests over into this request's own box instead of writing a second record.
      return runtime.settings.save(block, request.value, request.revision, origin,
        record && ((savedBlock, savedOrigin, digests) => { record.handoff = { block: savedBlock, origin: savedOrigin, digests } }))
    },
    'GET policy/history': () => policyHistory(store, runtime.sources, policyVersion(store.settings())),
    'POST policy-sync/:id': async ({ params, body, approval, record }) => {
      // The reason is the request's field; a request without a body names none, so the change is refused as unapproved.
      const request = await body().catch(() => ({}))
      const approved = approval ?? (z.object({ approval: z.string().trim().min(1).max(500).optional() }).safeParse(request).data?.approval)
      // A sync replaces the senders the Policy admits, so it is a widening change like any other Policy save: it needs the
      // reason the operator records, which the stored policy revision keeps in its origin.
      if (approved === undefined) throw new ApprovalRequiredError(`policy-sync:${params.id}`)
      const origin = approvalOrigin(approved) as SettingsOrigin
      return { policy: await runtime.settings.sync(params.id, record && ((savedBlock, savedOrigin, digests) => {
        record.handoff = { block: savedBlock, origin: savedOrigin, digests }
      })) }
    },
    'POST setup/check': () => { runtime.checkSetup(); return { restarting: true } },
    'GET models': () => runtime.models(),
    'GET audit': ({ query }) => {
      const { after, limit } = AuditQuery.parse(query)
      if (!runtime.audit) throw new RouteError(404, 'The management audit is not mounted')
      const items = runtime.audit.list({ after, limit })
      // `next` is the record to read after for the next page, or null when the newest records are already shown.
      return { records: items, next: items.length === limit ? items.at(-1)!.seq : null }
    },
    'GET operator/credentials': () => {
      // Credential state only: no secret and no digest ever leaves the instance through this route.
      return { credentials: runtime.principals?.list() ?? [] }
    },
    'POST operator/credentials': async ({ body, actor }) => {
      const request = lifecycleRequest(actor, await body())
      // The secret is returned once, to the caller that issued it; it is never listed or recorded.
      const issued = lifecycle(runtime).issue(request.actor, request.request)
      return { credential: issued.credential, status: issued.status, audit: issued.audit.seq }
    },
    'POST operator/credentials/:id/rotate': async input => {
      const request = lifecycleRequest(input.actor, await input.body())
      // The path names the credential by its id: its secret is never required again, so it never travels in a URL.
      const rotated = lifecycle(runtime).rotate(request.actor, input.params.id, request.request)
      return { credential: rotated.credential, previous: rotated.previous, status: rotated.status, audit: rotated.audit.map(record => record.seq) }
    },
    'POST operator/credentials/:id/revoke': ({ params, actor }) => {
      const revoked = lifecycle(runtime).revoke(actor, params.id)
      return { status: revoked.status, audit: revoked.audit.seq }
    },
    'GET prompts': ({ query }) => { const { revision, offset } = PromptsQuery.parse(query); return promptsView(runtime, revision, offset) },
    'PUT prompts': async input => {
      const request = PromptsRequest.parse(await promptBody(input))
      // A prompt configuration is the models' instructions; an approval reason a caller gives is stored with the version.
      return savePrompts(runtime, request.config, request.baseRevision, request.approval === undefined ? 'panel' : approvalOrigin(request.approval) as SettingsOrigin)
    },
    'POST prompts/preview': async input => runtime.prompts.preview(await promptBody(input)),
  }
}
function decoded(segment: string): string {
  try { return decodeURIComponent(segment) } catch { throw new RouteError(400, 'A path segment has a malformed escape') }
}
function match(table: Routes, method: string, segments: string[]) {
  for (const [route, run] of Object.entries(table)) {
    const [verb, path] = route.split(' ') as [string, string]
    const pattern = path.split('/')
    const fits = pattern.length === segments.length && pattern.every((part, index) => part.startsWith(':') || part === segments[index])
    if (verb !== method || !fits) continue
    const params: Record<string, string> = {}
    pattern.forEach((part, index) => { if (part.startsWith(':')) params[part.slice(1)] = decoded(segments[index]!) })
    return { key: route, run: run as (input: Input<keyof Api>) => unknown, params }
  }
  return undefined
}
export function registerHttp(ctx: Context, runtime: HttpHost): () => void {
  if (ctx.webServer.host !== '127.0.0.1') throw new Error('Orchestrator management requires a loopback Web server')
  const port = ctx.webServer.port
  if (port === undefined) throw new Error('Orchestrator management requires a TCP Web server port')
  // The capability route uses DSH's authenticated Browser Peer (cookie) to deliver the bearer token to the panel.
  // The management API stays anonymous at DSH's layer because the launcher and other non-browser callers present the
  // capability token directly; registerHttp verifies that token before dispatch. The loopback bind, Host, Origin and
  // x-orchestrator-request checks remain defense in depth (docs/010-management-api.md).
  const table = routes(runtime, () => ctx.webServer.getOrigin())
  const access = accessTable()
  for (const key of Object.keys(table)) {
    if (!access[key]) throw new Error(`Management route ${key} declares no access`)
  }
  for (const key of Object.keys(access)) {
    if (!(key in table)) throw new Error(`Management access for unknown route ${key}`)
  }
  // Every mutation must say what its audit record digests, so the trail never records only which route was called. Projecting
  // each one once here fails the mount, not a request, when a new mutation ships without its attribution.
  for (const key of Object.keys(table)) {
    if (access[key]?.operator === true) mutationSnapshot(snapshotHost(), key, sampleParams(key))
  }
  // A mutation's authority is decided once, in the inventory: every operator-only route is an inventory path and every
  // inventory route is operator-only, so a route added to one list and not the other fails startup instead of diverging.
  const inventoryRoutes = new Set(INVENTORY_ROUTES)
  for (const key of Object.keys(access)) {
    if ((access[key]?.operator === true) !== inventoryRoutes.has(key)) throw new Error(`Management route ${key} and MUTATION_INVENTORY disagree about its authority`)
  }
  const diagnosticsDisposers = runtime.diagnostics ? runtime.diagnostics.mount(ctx.webServer, port) : []
  const disposers = [
    ctx.webServer.register({ kind: 'exact', path: '/orchestrator/capability', auth: 'required', handler: async (req, res) => {
      if ((req.method ?? 'GET') !== 'GET') {
        res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' })
        res.end()
        return
      }
      try { json(res, 200, { token: runtime.managementToken.read() }) }
      catch { json(res, 500, { error: 'Management authentication unavailable' }) }
    } }),
    ctx.webServer.register({ kind: 'prefix', path: '/orchestrator', auth: 'anonymous', handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (!url.pathname.startsWith('/orchestrator/api/')) { res.writeHead(404); res.end(); return }
      if (!sameOrigin(req, port)) { json(res, 403, { error: 'Same-origin management request required' }); return }
      let route: ReturnType<typeof match>
      // The admitted request: its principal, the scopes this request needs, the scope its audit record names (the route's
      // first) and whether that route is a mutation. All four are set before any route runs, so dispatch below works from one
      // value instead of four that must agree.
      let admitted: { principal: Principal; scopes: readonly ManagementScope[]; scope: ManagementScope; mutation: boolean } | undefined
      // This request's own box for a settings save's record: the route fills it, and the record below is written from it.
      const record: RecordBox = {}
      try {
        const credential = bearerToken(req.headers.authorization)
        // An absent or malformed credential is classified like any other failed one and never reaches route dispatch.
        const principal = credential === undefined ? undefined
          : validCredential(credential) ? classify(runtime, req, credential) : undefined
        if (!principal) {
          // Every refused credential receives the same generic answer without route details (docs/010-management-api.md).
          json(res, 401, UNAUTHORIZED)
          return
        }
        route = match(table, req.method ?? 'GET', url.pathname.slice('/orchestrator/api/'.length).split('/'))
        // Unknown routes are classed with every refused credential, so a probe learns nothing about the route table.
        if (!route) { json(res, 401, UNAUTHORIZED); return }
        const declared = access[route.key]
        // A route without a declaration was refused at registration; refusing it here too keeps this path fail-closed.
        if (!declared) { json(res, 401, UNAUTHORIZED); return }
        const mutation = declared.operator === true
        const scopes = routeScopes(route, declared)
        const admittedRoute = admits(principal, scopes, declared)
        if (!admittedRoute) {
          // The credential is admitted; only the authority for this mutation is missing, which the panel tells apart. It is
          // recorded, so a valid credential attempting a mutation beyond its scopes is attributable.
          const refused = operatorRequired(route, access)
          const target = routeTarget(route.key, route.params)
          if (mutation) mutationRecord(runtime, actorOf(principal), scopes[0] ?? 'inspection:read', target, undefined, 'refused',
            refused ? 'Operator credential required' : 'Unauthorized')
          if (refused) {
            // An operator holding some of the scopes is told which ones the path needs; one holding none is told it needs an
            // operator credential at all, so a scope it does not hold is never named to it.
            const held = principal.kind === 'operator' && scopes.some(scope => principal.scopes.includes(scope))
            json(res, 403, held ? SCOPES_REQUIRED(scopes) : OPERATOR_REQUIRED)
            return
          }
          json(res, 401, UNAUTHORIZED)
          return
        }
        admitted = { principal, scopes, scope: scopes[0] ?? 'inspection:read', mutation }
      } catch {
        json(res, 500, { error: 'Management authentication unavailable' })
        return
      }
      // Who an attributable record names: the admitted operator, the credential id it presented and its scopes.
      const { principal, scopes, scope: recordedScope, mutation } = admitted
      const actor = actorOf(principal)
      // How a mutation was authorized, as its record keeps it: the operator principal and the scopes the path required; a
      // settings or prompts save adds the digest of the approval reason it cited, never the reason's text.
      let authorization: GuardEntry['authorization'] | undefined = mutation ? { principal: 'operator', scope: scopes.join(' ') } : undefined
      let streaming = false
      // A mutation is attributed by the target its path names and the digests of that target's state around the route: a
      // projection that cannot be read names the route alone, so an attribution problem never fails a mutation that ran.
      let before: Snapshot | undefined
      try {
        await runtime.ready
        // A mutation's state is read before its route runs, so its record digests what the change started from.
        if (mutation) before = snapshot(runtime, route.key, route.params)
        // The approval a settings or prompts save cites is read from the body before the route parses it, so the record can
        // keep its digest; the route then reads that body again, and every other route reads its own body once.
        let approval: string | undefined
        let bodyText = ''
        if (route.key === 'PUT settings/:block' || route.key === 'PUT prompts' || route.key === 'POST policy-sync/:id') {
          const request = await readBody(req)
          // A sync's body holds nothing but the reason a widening change cites, so it is read here like a save's.
          approval = (route.key === 'PUT prompts' ? PromptsRequest : SaveRequest).partial().parse(request).approval
          bodyText = JSON.stringify(request)
          if (approval !== undefined) authorization = { ...authorization!, approval: approvalDigest(approval) }
        }
        const body = async (maxBytes?: number) => bodyText === '' ? readBody(req, maxBytes) : JSON.parse(bodyText) as unknown
        const query = Object.fromEntries(url.searchParams)
        const result = await route.run({ params: route.params as never, query, body, principal, actor, approval, record })
        // A mutation that changed state is recorded durably before the answer: the caller learns it succeeded only when the
        // trail holds it, or with an explicit `audit: "degraded"` saying the state changed and the record could not be stored.
        // A settings save handed its record over: it is written once, here, under the principal, scope and approval admitted.
        if (record.handoff) {
          const { block, digests } = record.handoff
          if (!durableMutation(runtime, actor, recordedScope, { kind: recordKind(block), id: recordTarget(block) },
            digests, 'applied', undefined, authorization)) {
            json(res, 200, { ...result as Record<string, unknown>, audit: 'degraded' })
            return
          }
        } else if (mutation && !LIFE_CYCLED.has(route.key)) {
          const after = snapshot(runtime, route.key, route.params)
          const digests = attributable(before, after)
          if (!durableMutation(runtime, actor, recordedScope, after.target, digests, 'applied', undefined, authorization)) {
            json(res, 200, { ...result as Record<string, unknown>, audit: 'degraded' })
            return
          }
        }
        if (isJsonLines(result)) {
          streaming = true
          res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
          const lines = Readable.from((async function* () {
            let count = 0
            for (const item of result.jsonl) {
              yield `${JSON.stringify(item)}\n`
              // Let other requests and I/O run periodically while a fast client drains a large export.
              if (++count % 100 === 0) await new Promise<void>(resolve => setImmediate(resolve))
            }
          })())
          // Pipeline forwards backpressure from the response and ends it when the log is complete.
          await pipeline(lines, res)
          return
        }
        json(res, 200, result)
      } catch (error) {
        if (streaming) { if (!res.destroyed && !res.writableEnded) res.end(); return }
        // A mutation that did not happen is recorded too, so an attempt is attributable as well as its effect; a lifecycle
        // route refuses through its own records, and one whose state changed but whose follow-up delivery failed is applied.
        // A lifecycle route's request the lifecycle never saw left no lifecycle record, so its refusal is recorded here.
        const beforeLifecycle = LIFE_CYCLED.has(route.key) && error instanceof RouteError
        if (record.handoff) {
          // The save ran and its record is this guard's to write: a route that then failed is still a change to answer for.
          const { block, digests } = record.handoff
          mutationRecord(runtime, actor, recordedScope, { kind: recordKind(block), id: recordTarget(block) },
            digests, 'appliedWithErrors', errorMessage(error), authorization)
        } else if (mutation && (!LIFE_CYCLED.has(route.key) || beforeLifecycle)) {
          const after = snapshot(runtime, route.key, route.params)
          const digests = attributable(before, after)
          if (error instanceof PartialEffect) {
            // A committed change whose follow-up delivery failed is an applied record, so it is recorded durably like any
            // other applied mutation; one that cannot be stored is reported to the caller as degraded, not hidden.
            const stored = durableMutation(runtime, actor, recordedScope, after.target, digests, 'appliedWithErrors', errorMessage(error), authorization)
            const [status, body] = failure(error)
            json(res, status, stored ? body : { ...body, audit: 'degraded' })
            return
          }
          mutationRecord(runtime, actor, recordedScope, after.target, digests, 'refused', errorMessage(error), authorization)
        }
        json(res, ...failure(error))
      } finally {
        // Nothing outlives the request: its box went out of scope with it.
      }
    } })]
  const allDisposers = [...diagnosticsDisposers, ...disposers]
  return () => { for (const dispose of allDisposers.reverse()) dispose() }
}

/** Every management route key (`METHOD path`) for route-table tests; building the table performs no operation. */
export function managementRouteKeys(): string[] {
  return Object.keys(routes({ store: {} } as unknown as HttpHost, () => ''))
}

/**
 * The scope each management route requires and whether it is an operator-only mutation, for tests and documentation that
 * must cover every route. Service principals hold `READ_SCOPES` only, so `operator` entries are unreachable for them.
 */
export function managementRouteAccess(): Record<string, { scope: ManagementScope; operator: boolean }> {
  return Object.fromEntries(Object.entries(accessTable()).map(([key, entry]) => {
    const scopes = entry.scopes ?? ['inspection:read' as const]
    // `scope` is the path's first scope — the one its audit record names — and every path still needs all of them. The extra
    // scopes a Source's settings block requires are decided per block by `routeScopes`, beside the scope returned here.
    return [key, { scope: scopes[0] ?? 'inspection:read', operator: entry.operator === true }]
  }))
}
