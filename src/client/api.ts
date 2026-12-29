/** Same-origin client and polling hook for the orchestrator management API. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Api, ApiRequest, ApiResponse } from '../app/api.ts'
import { USER_ERRORS, type UserErrorCode } from '../core/errors.ts'
import type { TicketStage } from '../core/stage.ts'
import type { SetupProblem } from '../setup.ts'

/** Host rejection identified by a structured user error code and interpolation values. */
export interface UserFailure { code: UserErrorCode; values: Record<string, string> }
/**
 * Represents a failed management API request with a localized message and structured diagnostic details.
 * Thrown by API callers and inspected by UI views and draft state to distinguish validation issues, missing records,
 * and unreachable hosts (`details.unreachable` is set when `dsh-superagent` did not answer at all, such as during a restart,
 * in which case a 404 does not mean a record is missing).
 */
export class ApiError extends Error {
  constructor(message: string, readonly status: number,
    readonly details: { issues?: { path: string; message: string }[]; setup?: SetupProblem; user?: UserFailure; unreachable?: boolean
      code?: string } = {}) {
    super(message)
  }
  get issues() { return this.details.issues ?? [] }
  /**
   * The machine-readable code of a refusal the panel acts on rather than only reports, such as `operatorRequired` when the
   * panel's read-only credential may not perform a mutation (docs/010); undefined for ordinary failures.
   */
  get code() { return this.details.code }
  /** True when the host confirmed the record does not exist, rather than being unreachable. */
  get missing() { return this.status === 404 && !this.details.unreachable }
}
export interface ApiMessages {
  offline: string; notRunning: string; serverError: (status: number) => string; requestFailed: (status: number) => string
  setup: (problem: SetupProblem) => string
  user: (failure: UserFailure) => string
}
const isUserError = (code: unknown): code is UserErrorCode => typeof code === 'string' && Object.hasOwn(USER_ERRORS, code)

/** Map a failed management or capability response to a localized ApiError, keeping the host's structured details. */
function failureError(messages: ApiMessages, status: number, text: string, value: unknown): ApiError {
  const failure = (value ?? {}) as { error?: unknown; issues?: unknown; setup?: SetupProblem; code?: unknown
    values?: Record<string, string> }
  const issues = Array.isArray(failure.issues) ? failure.issues as { path: string; message: string }[] : []
  const user = isUserError(failure.code) ? { code: failure.code, values: failure.values ?? {} } : undefined
  // A refusal the panel must act on keeps its code even when it is not a user error message: `operatorRequired`,
  // `approvalRequired` and `scopesRequired` are answers to act on, not sentences to report.
  const refusal = typeof failure.code === 'string' ? failure.code : undefined
  // dsh-superagent always responds with a body; an empty 404 comes from the DSH web server when dsh-superagent routes are unmounted during startup or restart.
  const message = failure.setup ? messages.setup(failure.setup) : user ? messages.user(user)
    : typeof failure.error === 'string' ? failure.error : !text && status === 404 ? messages.notRunning
    : status >= 500 ? messages.serverError(status) : messages.requestFailed(status)
  return new ApiError(message, status, { issues, ...failure.setup ? { setup: failure.setup } : {}, ...user ? { user } : {},
    ...refusal ? { code: refusal } : {}, ...text ? {} : { unreachable: true } })
}
/**
 * Fetch the instance's bearer token from the DSH Peer-authenticated bootstrap route; the caller keeps it in memory only.
 * The route returns the token file's secret, and the panel presents it as the service credential the management API
 * authenticates: the instance principal, which may read but never mutate (docs/010-management-api.md).
 */
const SERVICE_CREDENTIAL_PREFIX = 'management-token-'
async function requestCapability(messages: () => ApiMessages): Promise<string> {
  const current = messages()
  let response: Response
  try {
    response = await fetch('/orchestrator/capability', { method: 'GET', headers: { 'x-orchestrator-request': '1' },
      cache: 'no-store', credentials: 'same-origin' })
  } catch {
    throw new ApiError(current.offline, 0, { unreachable: true })
  }
  const text = await response.text()
  let value: unknown
  try { value = text ? JSON.parse(text) : {} } catch { value = undefined }
  if (!response.ok) throw failureError(current, response.status, text, value)
  const token = (value as { token?: unknown } | undefined)?.token
  if (typeof token !== 'string' || token.length === 0) throw new ApiError(current.requestFailed(response.status), response.status)
  return token
}
/**
 * The header and value that present a credential as an operator, as `classify` in `src/app/http.ts` reads them: an operator
 * credential without this claim is not admitted as an operator at all.
 */
export const OPERATOR_PRINCIPAL_HEADER = 'x-orchestrator-principal'
/**
 * The operator credential this tab holds, and what the host said it may do. It lives in memory for the tab's lifetime: it is
 * never written to storage, never sent in a URL and never logged. The panel presents it on every request it makes with it —
 * reads included, which is how it learns the principal the host admits it as (docs/010-management-api.md).
 */
export interface OperatorSession {
  /** The credential as pasted, presented with the operator claim. */
  readonly credential: string
  /** The operator `GET state` names it as, once a request carried it. */
  operatorId?: string
  /** The scopes the host admitted it with; absent until a request carried it. */
  scopes?: readonly string[]
}
/**
 * What a caller of `call` may say about the reason a widening save needs: the panel asks its operator for one and resends the
 * same save. A caller that leaves this out takes the host's `approvalRequired` refusal as the save's answer.
 */
export interface ApprovalOptions {
  /** The block the save changes, as the host names it, shown while its reason is asked for. */
  readonly block: string
}
/** A save the host refuses until its operator cites a reason, as the panel shows it (the dialog), answers and joins it. */
export interface ApprovalAsk {
  readonly block: string
  /** The operator's answer: the reason, or `undefined` when they canceled. */
  readonly answer: (reason: string | undefined) => void
  /** Settles when the open dialog is answered, so another save can share its reason. */
  readonly joined: () => Promise<string | undefined>
}
/** The panel's operator state as the request path reads it. */
export interface OperatorContext {
  /** Read as each request is sent, so a credential pasted or cleared governs the very next request. */
  session(): OperatorSession | undefined
  /** The pending ask this request joins, if any, which is how a second save waits behind the open dialog. */
  pending(): ApprovalAsk | undefined
  /** Show the reason dialog for `ask`, or close it with `undefined`. */
  ask(ask: ApprovalAsk | undefined): void
  /**
   * Drop `credential` because the host refused it, and say why the tab reads again. A refused credential is cleared here,
   * in the request that saw the refusal, so nothing is sent with it again and the panel explains instead of reading silently.
   */
  refuse(credential: string, reason: string): void
}
/**
 * Calls one management endpoint. A tab holding an operator credential presents it, with the operator claim, on every request —
 * reads included, which is how the panel learns the principal the host admits it as and the scopes it holds — and a tab
 * holding none presents the instance's service credential, which may only read. The service token comes from the capability
 * route and stays in memory; the `x-orchestrator-request` header marks the request as originating from this page. A refused
 * service credential re-fetches the token once, so a delete-and-restart rotation keeps the open panel working; a refused
 * operator credential is answered as a refusal, which the panel clears and explains.
 */
async function api<T>(messages: () => ApiMessages, path: string, method: string, body: unknown,
  acquire: () => Promise<string>, invalidate: () => void, operator?: OperatorContext, approval?: ApprovalOptions): Promise<T> {
  // The body the request sends: the save's own, or the same save citing the reason a refused attempt did not.
  let request = body
  const mutation = method !== 'GET'
  for (;;) {
    const json = request === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) }
    // The credential is read as the request is sent, after the service token it also needs has arrived: a read started before
    // a credential was pasted presents that credential, which is how the panel proves a just-pasted one.
    let offered: OperatorSession | undefined
    const send = async (secret: string): Promise<Response> => {
      offered = operator?.session()
      const headers: Record<string, string> = { 'x-orchestrator-request': '1', ...json.headers,
        authorization: `Bearer ${offered === undefined ? `${SERVICE_CREDENTIAL_PREFIX}${secret}` : offered.credential}` }
      if (offered !== undefined) headers[OPERATOR_PRINCIPAL_HEADER] = 'operator'
      try {
        return await fetch(`/orchestrator/api/${path}`, { method, ...json, headers })
      } catch {
        throw new ApiError(messages().offline, 0, { unreachable: true })
      }
    }
    const parse = async (response: Response, sent: OperatorSession | undefined) => {
      const text = await response.text()
      let value: unknown
      try { value = text ? JSON.parse(text) : {} } catch { value = undefined }
      return { response, text, value, sent }
    }
    let answer = await parse(await send(await acquire()), offered)
    // A refused service credential may be a token rotated by delete-and-restart: read it once more and retry, which is what
    // keeps an open panel working across the rotation.
    if (answer.response.status === 401 && offered === undefined) {
      invalidate()
      answer = await parse(await send(await acquire()), operator?.session())
    }
    // An operator credential is not rotated here (the host does that through the lifecycle): a `401` it was offered for is the
    // host refusing it, so the tab drops it and says why instead of presenting it on every request from now on.
    if (answer.response.status === 401 && answer.sent !== undefined) operator?.refuse(answer.sent.credential, 'refused')
    // An answer about a credential this tab held before the paste in hand is no answer about the credential it holds now: the
    // read this paste starts, or the poll after it, says what the host makes of it. Such an answer is dropped, and the caller
    // sees a request cancelled in the meantime, not a failure of anything.
    if (answer.sent !== operator?.session()) throw new Superseded('the credential changed while the request ran')
    if (answer.response.ok) return answer.value as T
    const failure = failureError(messages(), answer.response.status, answer.text, answer.value)
    // A widening save the host admits and refuses until a reason is recorded: the panel asks its operator, and this save is
    // resent unchanged citing it, so the reason the block's origin keeps and the audit digests is the operator's own (docs/010).
    if (failure.code !== 'approvalRequired' || approval === undefined || operator === undefined) throw failure
    const reason = await asked(operator, approval.block)
    if (reason === undefined) throw failure
    request = { ...(request as Record<string, unknown>), approval: reason }
  }
}
/** A request superseded before its answer arrived: nothing to report, and nothing the caller may act on. */
class Superseded extends Error {}
/** Whether a poll should drop a failure: a superseded answer says nothing about the state it would have reported. */
export const superseded = (failure: unknown): boolean => failure instanceof Superseded
/**
 * Ask the panel's operator for the reason `block` needs, and wait for their answer; `undefined` means they canceled, and the
 * save then answers with the refusal it first received. A save refused while the dialog is already open waits behind the same
 * answer, so one dialog collects one reason for the saves that asked for it.
 */
function asked(operator: OperatorContext, block: string): Promise<string | undefined> {
  const open = operator.pending()
  if (open !== undefined) return open.joined()
  // Every save waiting on the one dialog: the one that opened it, and each that joined it while it stood. Answering it, or
  // closing it, settles all of them with the same reason.
  const waiting: ((reason: string | undefined) => void)[] = []
  const settle = (reason: string | undefined): void => { operator.ask(undefined); for (const done of waiting.splice(0)) done(reason) }
  return new Promise(resolve => {
    waiting.push(resolve)
    operator.ask({ block, answer: settle, joined: () => new Promise(join => { waiting.push(join) }) })
  })
}
const HIDDEN_FACTOR = 6
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)
/**
 * Poll an endpoint while mounted, backing off when the document is hidden.
 * Preserves the last successful value across dependency changes and errors, skips state updates when the response is unchanged,
 * and drops stale responses when `deps` or `intervalMs` changes start a new subscription.
 */
export function usePoll<T>(load: () => Promise<T>, deps: readonly unknown[], intervalMs = 5000) {
  const [state, setState] = useState<{ data?: T; error?: Error }>({})
  const loader = useRef(load)
  loader.current = load
  // Identity of the subscription whose request is in flight, so a manual reload of the same subscription stands behind the
  // running request instead of reading again, and a reload after `deps` changed starts the new subscription's read at once.
  const live = useRef<object | undefined>(undefined)
  const refresh = useRef<() => Promise<void>>(async () => {})
  const reload = useCallback(() => refresh.current(), [])
  useEffect(() => {
    // The request already in flight: the same identity the body below installs as `live`, and only while this effect lives.
    const id = {}
    live.current = id
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const once = async () => {
      clearTimeout(timer)
      try {
        const value = await loader.current()
        // The first answer lands even when it equals the placeholder a caller shows meanwhile (`data` is `undefined` both
        // times), so a view that waits for data is not left waiting on a value that already arrived.
        if (active) setState(previous => previous.data !== undefined && same(previous.data, value) ? previous.error
          ? { data: previous.data as T } : previous : { data: value })
      } catch (failure) {
        if (active && !superseded(failure)) setState(previous => ({ ...previous, error: failure instanceof Error ? failure
          : new Error(String(failure)) }))
      } finally {
        if (active) timer = setTimeout(run, document.hidden ? intervalMs * HIDDEN_FACTOR : intervalMs)
      }
    }
    const run = () => { if (live.current === id) void once() }
    const shown = () => { if (!document.hidden) run() }
    refresh.current = async () => {
      // A reload of this subscription reads now, once: the request it replaces keeps its own answer to itself.
      const previous = live.current
      live.current = id
      await once()
      if (live.current !== id) live.current = previous
    }
    void run()
    document.addEventListener('visibilitychange', shown)
    return () => { active = false; clearTimeout(timer); document.removeEventListener('visibilitychange', shown) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, intervalMs])
  return { data: state.data, error: state.error, reload }
}

export const DECISION_FILTERS = ['work', 'stop', 'ignore', 'unavailable', 'operate', 'all'] as const
export type DecisionFilter = typeof DECISION_FILTERS[number]
export const DECISION_KINDS: Readonly<Record<DecisionFilter, string>> = { work: 'accept,reopen', stop: 'stop', ignore: 'ignore',
  unavailable: 'unavailable', operate: 'operate', all: '' }

/** One call's own options: the block a save changes, so a refusal for want of its reason asks the operator for one. */
export interface CallOptions { readonly approval?: ApprovalOptions }
export type Call = <K extends keyof Api>(route: K, ...request: {} extends ApiRequest<K> ? [request?: ApiRequest<K> & CallOptions]
  : [request: ApiRequest<K> & CallOptions]) => Promise<ApiResponse<K>>
/**
 * Build a typed route caller that resolves localized error messages on each request, caches the capability token in memory,
 * and presents this tab's operator credential on mutations, asking the panel for a reason when a widening save needs one.
 */
export function caller(messages: () => ApiMessages, operator?: OperatorContext): Call {
  let token: string | undefined
  let pending: Promise<string> | undefined
  const acquire = (): Promise<string> => {
    if (token !== undefined) return Promise.resolve(token)
    if (pending === undefined) {
      pending = requestCapability(messages).then(value => { token = value; return value }).finally(() => { pending = undefined })
    }
    return pending
  }
  return (route, ...[request]) => {
    const [method, pattern] = route.split(' ') as [string, string]
    const values = (request ?? {}) as Record<string, unknown> & { query?: Record<string, unknown>; body?: unknown
      approval?: ApprovalOptions }
    const path = pattern.replace(/:(\w+)/g, (_match, name: string) => encodeURIComponent(String(values[name])))
    const query = Object.entries(values.query ?? {}).filter(([, value]) => value !== undefined && value !== '')
      .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`).join('&')
    return api(messages, query ? `${path}?${query}` : path, method, values.body, acquire, () => { token = undefined }, operator,
      values.approval)
  }
}

export type StateView = ApiResponse<'GET state'>
export type SetupView = StateView['setup']
export type SettingsView = ApiResponse<'GET settings'>
export type Settings = { [B in keyof SettingsView['blocks']]: SettingsView['blocks'][B]['value'] }
export type SourceView = SettingsView['sources'][number]
export type SourceStatusRow = ApiResponse<'GET sources'>[number]
export type TicketRow = ApiResponse<'GET tickets'>['items'][number]
export type TicketPageView = ApiResponse<'GET tickets/:id'>
export type ThreadRow = ApiResponse<'GET threads'>['items'][number]
export type ThreadPageView = ApiResponse<'GET threads/:key'>
export type TriggerRow = ThreadPageView['timeline'][number]
export type DecisionRow = ApiResponse<'GET decisions'>['items'][number]
export type Problem = ApiResponse<'GET overview'>['problems'][number]
export type DroppedReply = SourceStatusRow['dropped'][number]
export type SearchView = ApiResponse<'GET search'>
export type TicketSummary = SearchView['tickets'][number]
export type { TicketStage }
export type HistoryView = ApiResponse<'GET policy/history'>
export type PromptsView = ApiResponse<'GET prompts'>
export type PromptConfig = PromptsView['defaults']
export type ThreadFacts = TicketRow['threads'][number]
export type Actor = TriggerRow['actor']
