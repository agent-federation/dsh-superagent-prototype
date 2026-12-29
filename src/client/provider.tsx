/** Shared panel React contexts, state polling, restart detection, and action runner hook. */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ApiError, caller, usePoll, type ApiMessages, type ApprovalAsk, type Call, type OperatorContext, type OperatorSession,
  type SetupView, type StateView } from './api.ts'
import type { Route } from './route.ts'
import STYLES from './client.css?raw'
import { errorText, setupText, valueLabel, type T } from './text.ts'

/** This tab's operator credential and the reason dialog a widening save waits behind. */
export interface OperatorState {
  /** The credential this tab holds, or `undefined` while it reads with the instance's credential only. */
  session: OperatorSession | undefined
  /** The credential the host refused, and why, so the panel says what happened to it instead of staying silently read-only. */
  refused: { credential: string; reason: string } | undefined
  /** The save a reason is being asked for, shown above every page until the operator answers it. */
  asking: ApprovalAsk | undefined
  /** Hold a credential for this tab, or drop it with `undefined`. */
  setSession(credential: string | undefined): void
  /** Report a credential the host refused: it is dropped, and the panel explains why it is read-only again. */
  refuse(credential: string, reason: string): void
  /** Record the operator and scopes `GET state` admitted, once a request carried this tab's credential. */
  describe(session: OperatorSession): void
}
export interface PanelContext {
  t: T
  call: Call
  operator: OperatorState
  navigate: (route: Route, replace?: boolean) => void
  back: () => void
  backLabel: string
  openSession: (sessionId: string) => Promise<void>
  notify: (text: string) => void
  restart: () => void
  /** Record that a mutation was refused for want of an operator credential, so every mutation control reads as unavailable. */
  needOperator: () => void
  /**
   * Whether a mutation control is unavailable because this tab holds no operator credential, or one without a mutation
   * scope. A widening save that needs a reason is not gated: the panel asks for the reason and resends the save itself.
   */
  operatorRequired: () => boolean
}
export interface PanelData {
  state: StateView | undefined
  /** Whether the panel's credential may only read, so every mutation control is unavailable. */
  operatorRequired: boolean
  operator: OperatorState
  error: Error | undefined
  reload: () => Promise<void>
  setup: SetupView | undefined
  /** Executor Sessions in an active turn, which a restart of `dsh-superagent` interrupts. */
  running: number
  /** Incremented each time dsh-superagent recovers from a restart so dependent views refetch. */
  restarts: number
}
const Panel = createContext<PanelContext | undefined>(undefined)
const PanelState = createContext<PanelData | undefined>(undefined)
export function usePanel(): PanelContext {
  const value = useContext(Panel)
  if (!value) throw new Error('dsh-superagent page rendered outside its panel')
  return value
}
export function usePanelData(): PanelData {
  const value = useContext(PanelState)
  if (!value) throw new Error('dsh-superagent page rendered outside its panel')
  return value
}
/**
 * Hold an operator credential before the panel's first render, as a page that reloaded into a tab's session would. It is
 * unproven like any pasted credential: the panel's first state read presents it, and the host's answer decides the gate.
 */
export function OperatorProvider({ credential, children }: { credential?: string | undefined; children: ReactNode }) {
  const [held] = useState<OperatorSession | undefined>(credential === undefined ? undefined : { credential })
  // Its own context value, not the panel's: the provider below creates that one, and reading it here would add a second
  // consumer of `Panel`, which the context then refuses.
  const value = useMemo(() => ({ held }), [held])
  return <Held.Provider value={value}>{children}</Held.Provider>
}
const Held = createContext<{ held: OperatorSession | undefined } | undefined>(undefined)
/** The credential held before the panel's first render; absent outside an operator provider. */
export function useHeldOperator(): OperatorSession | undefined {
  return useContext(Held)?.held
}
/**
 * Wrap an async action with re-entrancy protection, busy state, optional reload, and error toast reporting.
 * An action that mutates passes `{ mutation: true }`: once the panel is gated such an action is not sent at all, and a
 * refusal for want of an operator credential raises the gate for every mutation control instead of reporting a failure.
 * Reads are never gated.
 */
export function useAction<A extends unknown[]>(action: (...args: A) => Promise<unknown>,
  { reload, mutation = false }: { reload?: () => Promise<unknown>; mutation?: boolean } = {}) {
  const { notify, needOperator, operatorRequired } = usePanel()
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const run = async (...args: A): Promise<boolean> => {
    // Interlock: once a refusal shows this panel may not mutate, no mutation is sent at all.
    if (running.current || (mutation && operatorRequired())) return false
    running.current = true
    setBusy(true)
    try { await action(...args); await reload?.(); return true }
    catch (failure) {
      // A mutation the panel may not make needs an operator credential: say so plainly and mark the panel gated. One the
      // panel did not make because its operator canceled the reason was answered, not failed, so nothing is reported.
      if (mutation && needsOperator(failure)) needOperator()
      else if (!cancelled(failure)) notify(errorText(failure))
      return false
    }
    finally { running.current = false; setBusy(false) }
  }
  return { run, busy }
}
/**
 * A gated mutation whose result the caller uses: `run` returns the value, or `undefined` when the gate stops the call. A
 * refusal for want of an operator credential raises the gate; any other failure is rethrown to the caller, which reports it
 * as the feature it belongs to (a labels refresh names the tool that failed), so nothing is reported as a silent success.
 */
export function useMutation<V>(action: () => Promise<V>, { reload }: { reload?: () => Promise<unknown> } = {}) {
  const { needOperator, operatorRequired } = usePanel()
  const [busy, setBusy] = useState(false)
  const running = useRef(false)
  const run = async (): Promise<V | undefined> => {
    if (running.current || operatorRequired()) return undefined
    running.current = true
    setBusy(true)
    try { const value = await action(); await reload?.(); return value }
    catch (failure) {
      if (needsOperator(failure)) { needOperator(); return undefined }
      if (cancelled(failure)) return undefined
      throw failure
    }
    finally { running.current = false; setBusy(false) }
  }
  return { run, busy }
}
/**
 * Whether the principal a management request was admitted as may read but not mutate. A state view that does not report the
 * principal is treated as read-only, so a gated control is honest where an enabled one would fail.
 */
export function readOnlyPrincipal(principal: { kind?: string; scopes?: readonly string[] } | undefined): boolean {
  if (principal?.kind !== 'operator') return true
  const scopes = principal.scopes ?? []
  return !scopes.some(scope => scope.endsWith(':write'))
}
/**
 * Whether a credential this tab holds may mutate. Its scopes come from the last `GET state` the host admitted with it, and a
 * credential no request has proven yet reports none, which keeps every mutation gated until the host admits it.
 */
export function readOnlyOperator(session: OperatorSession | undefined): boolean {
  return session === undefined || !(session.scopes ?? []).some(scope => scope.endsWith(':write'))
}
/**
 * Whether a failed management call asked for an approval reason its operator then canceled: the change was not made, and the
 * panel shows that where the save is rather than as a failure of the call.
 */
export function cancelled(failure: unknown): boolean {
  return failure instanceof ApiError && failure.code === 'approvalRequired'
}
/**
 * Whether a failed management call was refused because the panel's credential may read but not mutate. The management API
 * answers such a mutation with `403 {"error":"Operator credential required","code":"operatorRequired"}`; the panel shows that
 * mutation as unavailable instead of retrying or pretending it worked.
 */
export function needsOperator(failure: unknown): boolean {
  const code = (failure as { code?: unknown } | undefined)?.code
  return code === 'operatorRequired'
}

const messages = (t: T): ApiMessages => ({
  offline: t('offline'), notRunning: t('hostNotRunning'), serverError: status => t('serverError', { status }),
    requestFailed: status => t('requestFailed', { status }),
  setup: problem => problem.values.output ? `${setupText(t, problem)}\n${problem.values.output}` : setupText(t, problem),
  // A refusal names a prompt part by its label.
  user: ({ code, values }) => t(`userError.${code}`, values.part ? { ...values, part: valueLabel(t, 'promptPart', values.part) } : values),
})
function Toast({ text, onDone, holdMs = 3000 }: { text: string; onDone: () => void; holdMs?: number }) {
  const done = useRef(onDone)
  done.current = onDone
  useEffect(() => { const timer = setTimeout(() => done.current(), holdMs + 1000); return () => clearTimeout(timer) }, [holdMs])
  return createPortal(<div className="dt-toast" role="status" style={{ ['--dt-toast-hold' as string]: `${holdMs}ms` }}>{text}</div>,
    document.body)
}
const stay = () => {}
const noSession = async () => {}
export function PanelProvider({ t, interval = 5000, openSession = noSession, navigate = stay, back = stay, backLabel = '', children }: {
  t: T; interval?: number; openSession?: (sessionId: string) => Promise<void>; navigate?: PanelContext['navigate']; back?: () => void
  backLabel?: string
  children: ReactNode
}) {
  // Read the current translator via ref so locale changes do not recreate `call` and restart polling.
  const copy = useRef(t)
  copy.current = t
  // A credential the provider is given was held before this render, as a tab keeps the one its operator pasted.
  const held = useHeldOperator()
  const [toast, setToast] = useState<{ text: string; id: number }>()
  const notify = useCallback((text: string) => setToast({ text, id: Date.now() }), [])
  // The panel reads with the instance's service credential and mutates with the operator credential its holder pasted, held
  // for this tab alone (docs/010). Without one it is gated from its first render rather than after a refused click; a refusal
  // raises the same gate, and only a credential the host admitted with a mutation scope lowers it again.
  const [refusedMutation, setRefusedMutation] = useState(false)
  const needOperator = useCallback(() => setRefusedMutation(true), [])
  const [session, hold] = useState<OperatorSession | undefined>(held)
  // The credential the request path presents, kept apart from the state so the layout render below updates it before any
  // effect, and a command a person clicks runs with the credential this render shows.
  const current = useRef<OperatorSession | undefined>(held)
  // A credential held from the first render is proven by that first answer, which is the last read started while the gate is
  // deciding: it arrives as one already refused, because the gate refused every mutation meanwhile.
  const [proving, setProving] = useState(held !== undefined)
  const [refused, setRefused] = useState<{ credential: string; reason: string }>()
  const [asking, setAsking] = useState<ApprovalAsk>()
  // The reason dialog a save waits behind, and the credential above: both are read by the request path between renders, so a
  // paste governs the very next request and a dialog answers the save that asked for it.
  useLayoutEffect(() => { current.current = session }, [session])
  const dialog = useRef<ApprovalAsk | undefined>(undefined)
  dialog.current = asking
  // The request path's view of this tab: the credential, the open reason dialog, and the refusal that clears it. `drop` is
  // read from a ref because the caller holding this context is made once and the callback must be this render's.
  const drop = useRef<(credential: string, reason: string) => void>(() => {})
  const operator = useRef<OperatorContext>({ session: () => current.current, pending: () => dialog.current,
    ask: ask => { dialog.current = ask; setAsking(ask) }, refuse: (credential, reason) => drop.current(credential, reason) })
  // `proving` starts the poll again as soon as a credential is pasted, so the panel learns its principal without waiting out
  // the interval: the state read presents the credential, and what the host admits it as is what the panel shows and gates on.
  const read = useRef<() => void>(() => {})
  const setSession = useCallback((credential: string | undefined) => {
    setRefused(undefined)
    hold(credential === undefined ? undefined : { credential })
    // A pasted credential is unproven until a request carries it, so nothing is sent with it on the operator's say-so alone.
    setRefusedMutation(false)
    // Prove it at once: the state read this starts presents it, and what the host admits it as is what the panel shows and
    // gates on. The read follows the ref, so a second paste for the poll it already started is still a new read.
    setProving(true)
    setTimeout(() => read.current(), 0)
  }, [])
  // A credential the host refused is dropped, and the tab says why it reads again; a refusal about a credential already
  // replaced leaves the one in hand alone.
  const refuse = useCallback((credential: string, reason: string) => {
    hold(previous => previous?.credential === credential ? undefined : previous)
    setRefused({ credential, reason })
  }, [])
  drop.current = refuse
  /**
   * Record what the host said about the credential in hand: its operator and scopes. A different credential — the one in hand
   * changed under a read already sent — is left to its own answer; the same credential takes the name and scopes the host
   * reported. A state view that names no operator is not an answer about the credential (a read that carried none), so it
   * leaves the name already shown.
   */
  const describe = useCallback((admitted: OperatorSession) => {
    if (admitted.operatorId === undefined) return
    hold(previous => previous?.credential !== admitted.credential ? previous
      : previous.operatorId === admitted.operatorId && previous.scopes === admitted.scopes ? previous : admitted)
  }, [])
  // The caller presents this tab's credential on every mutation and carries the reason dialog its saves wait behind. It is
  // created here, after the ref holding the credential, and reads that ref on each request, so it never sends a stale one.
  const call = useMemo(() => caller(() => messages(copy.current), operator.current), [])
  const operatorState = useMemo(() => ({ session, refused, asking, setSession, refuse, describe }), [session, refused, asking,
    setSession, refuse, describe])
  // Poll at 1s during a restart until the server goes down and answers again, or time out after 30s if the restart completed between polls.
  const [restarting, setRestarting] = useState<{ down: boolean }>()
  const [restarts, setRestarts] = useState(0)
  const restart = useCallback(() => setRestarting({ down: false }), [])
  const { data: state, error, reload } = usePoll(() => call('GET state'), [call, proving], restarting ? 1000 : interval)
  // `setSession` ends its callback with the read that proves a pasted credential, which is defined here rather than captured
  // so the callback can be made before the poll it calls.
  read.current = () => { void reload() }
  // A tab that may not mutate gates every mutation control: one holding no operator credential, or one holding a credential
  // the host has not admitted with a mutation scope. A refusal raises the same gate, and a credential the host admitted with
  // a mutation scope is what lowers it.
  const operatorRequired = refusedMutation || readOnlyOperator(session)
  // Once a request has carried this tab's credential, the state view names the principal the host admitted it as, which is
  // what the panel shows: the operator's own name and scopes rather than the service principal's. The credential is in the
  // deps as well as what the host reported, so switching to another credential with the same scopes re-runs this; what a
  // state view that names no operator means is `describe`'s to decide.
  const principal = state?.principal as { kind?: string; operatorId?: string; scopes?: readonly string[] } | undefined
  const described = session?.credential
  useEffect(() => {
    setProving(false)
    if (session === undefined || principal?.kind !== 'operator') return
    describe({ ...session, operatorId: principal.operatorId, scopes: principal.scopes ?? [] })
    // Read through the callback and its own state, not through the render that started the effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [described, state?.principal?.kind, (state?.principal as { operatorId?: string } | undefined)?.operatorId,
    JSON.stringify(state?.principal?.scopes)])
  if (restarting && !!error !== restarting.down) {
    setRestarting(error ? { down: true } : undefined)
    if (!error) setRestarts(restarts + 1)
  }
  useEffect(() => {
    if (!restarting) return
    const timer = setTimeout(() => setRestarting(undefined), 30_000)
    return () => clearTimeout(timer)
  }, [restarting])
  const context = useMemo(() => ({ t, call, navigate, back, backLabel, openSession, notify, restart, operator: operatorState,
    needOperator, operatorRequired: () => operatorRequired }), [t, call, navigate, back, backLabel, openSession, notify, restart,
    operatorState, operatorRequired, needOperator])
  const data = useMemo(() => ({ state, error, operatorRequired, operator: operatorState, reload, setup: state?.setup,
    running: state?.load.running ?? 0, restarts }), [state, error, operatorRequired, operatorState, reload, restarts])
  return <Panel.Provider value={context}><PanelState.Provider value={data}>
    <style>{STYLES}</style>
    {children}
    {toast && <Toast key={toast.id} text={toast.text} onDone={() => setToast(undefined)} />}
  </PanelState.Provider></Panel.Provider>
}
