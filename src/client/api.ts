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
  // A refusal the panel must act on keeps its code even when it is not a user error message.
  const refusal = !user && typeof failure.code === 'string' ? failure.code : undefined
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
 * Calls one management endpoint. The token comes from the capability route and stays in memory; the
 * `x-orchestrator-request` header marks the request as originating from this page. A 401 re-fetches the token once so a
 * delete-and-restart rotation keeps the open panel working.
 */
async function api<T>(messages: () => ApiMessages, path: string, method: string, body: unknown,
  acquire: () => Promise<string>, invalidate: () => void): Promise<T> {
  const json = body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  const send = async (secret: string): Promise<Response> => {
    try {
      return await fetch(`/orchestrator/api/${path}`, { method, ...json,
        headers: { 'x-orchestrator-request': '1', authorization: `Bearer ${SERVICE_CREDENTIAL_PREFIX}${secret}`, ...json.headers } })
    } catch {
      throw new ApiError(messages().offline, 0, { unreachable: true })
    }
  }
  let response = await send(await acquire())
  if (response.status === 401) {
    await response.text().catch(() => { /* The retry response carries the failure if the fresh token is also refused. */ })
    invalidate()
    response = await send(await acquire())
  }
  const text = await response.text()
  let value: unknown
  try { value = text ? JSON.parse(text) : {} } catch { value = undefined }
  if (!response.ok) throw failureError(messages(), response.status, text, value)
  return value as T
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
  const refresh = useRef<() => Promise<void>>(async () => {})
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    // Serialize requests so a manual reload after a mutation runs after the current poll finishes.
    let queue = Promise.resolve()
    const once = async () => {
      clearTimeout(timer)
      try {
        const value = await loader.current()
        if (active) setState(previous => same(previous.data, value) ? previous.error ? { data: previous.data as T } : previous : { data: value })
      } catch (failure) {
        if (active) setState(previous => ({ ...previous, error: failure instanceof Error ? failure : new Error(String(failure)) }))
      } finally {
        if (active) timer = setTimeout(run, document.hidden ? intervalMs * HIDDEN_FACTOR : intervalMs)
      }
    }
    const run = () => (queue = queue.then(once))
    const shown = () => { if (!document.hidden) void run() }
    refresh.current = run
    void run()
    document.addEventListener('visibilitychange', shown)
    return () => { active = false; clearTimeout(timer); document.removeEventListener('visibilitychange', shown) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, intervalMs])
  const reload = useCallback(() => refresh.current(), [])
  return { data: state.data, error: state.error, reload }
}

export const DECISION_FILTERS = ['work', 'stop', 'ignore', 'unavailable', 'all'] as const
export type DecisionFilter = typeof DECISION_FILTERS[number]
export const DECISION_KINDS: Readonly<Record<DecisionFilter, string>> = { work: 'accept,reopen', stop: 'stop', ignore: 'ignore',
  unavailable: 'unavailable', all: '' }

export type Call = <K extends keyof Api>(route: K, ...request: {} extends ApiRequest<K> ? [request?: ApiRequest<K>] : [request: ApiRequest<K>])
  => Promise<ApiResponse<K>>
/** Build a typed route caller that resolves localized error messages on each request and caches the capability token in memory. */
export function caller(messages: () => ApiMessages): Call {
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
    const values = (request ?? {}) as Record<string, unknown> & { query?: Record<string, unknown>; body?: unknown }
    const path = pattern.replace(/:(\w+)/g, (_match, name: string) => encodeURIComponent(String(values[name])))
    const query = Object.entries(values.query ?? {}).filter(([, value]) => value !== undefined && value !== '')
      .map(([name, value]) => `${name}=${encodeURIComponent(String(value))}`).join('&')
    return api(messages, query ? `${path}?${query}` : path, method, values.body, acquire, () => { token = undefined })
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
