/** Shared panel React contexts, state polling, restart detection, and action runner hook. */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { caller, usePoll, type ApiMessages, type Call, type SetupView, type StateView } from './api.ts'
import type { Route } from './route.ts'
import STYLES from './client.css?raw'
import { errorText, setupText, valueLabel, type T } from './text.ts'

export interface PanelContext {
  t: T
  call: Call
  navigate: (route: Route, replace?: boolean) => void
  back: () => void
  backLabel: string
  openSession: (sessionId: string) => Promise<void>
  notify: (text: string) => void
  restart: () => void
  /** Record that a mutation was refused for want of an operator credential, so every mutation control reads as unavailable. */
  needOperator: () => void
  /** Whether a mutation control is unavailable because this panel holds only the read-only service credential. */
  operatorRequired: () => boolean
}
export interface PanelData {
  state: StateView | undefined
  /** Whether the panel's credential may only read, so every mutation control is unavailable. */
  operatorRequired: boolean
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
      // A mutation the panel may not make needs an operator credential: say so plainly and mark the panel gated.
      if (mutation && needsOperator(failure)) needOperator()
      else notify(errorText(failure))
      return false
    }
    finally { running.current = false; setBusy(false) }
  }
  return { run, busy }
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
  const call = useMemo(() => caller(() => messages(copy.current)), [])
  const [toast, setToast] = useState<{ text: string; id: number }>()
  const notify = useCallback((text: string) => setToast({ text, id: Date.now() }), [])
  // The panel's credential is the instance's service credential, which may read but never mutate (docs/010). Until a trusted
  // operator path exists for the panel, its mutation controls are marked unavailable rather than failing on each click.
  const [operatorRequired, setOperatorRequired] = useState(false)
  const needOperator = useCallback(() => setOperatorRequired(true), [])
  // Poll at 1s during a restart until the server goes down and answers again, or time out after 30s if the restart completed between polls.
  const [restarting, setRestarting] = useState<{ down: boolean }>()
  const [restarts, setRestarts] = useState(0)
  const restart = useCallback(() => setRestarting({ down: false }), [])
  const { data: state, error, reload } = usePoll(() => call('GET state'), [call], restarting ? 1000 : interval)
  if (restarting && !!error !== restarting.down) {
    setRestarting(error ? { down: true } : undefined)
    if (!error) setRestarts(restarts + 1)
  }
  useEffect(() => {
    if (!restarting) return
    const timer = setTimeout(() => setRestarting(undefined), 30_000)
    return () => clearTimeout(timer)
  }, [restarting])
  const context = useMemo(() => ({ t, call, navigate, back, backLabel, openSession, notify, restart,
    needOperator, operatorRequired: () => operatorRequired }), [t, call, navigate, back, backLabel, openSession, notify, restart,
    operatorRequired, needOperator])
  const data = useMemo(() => ({ state, error, operatorRequired, reload, setup: state?.setup, running: state?.load.running ?? 0, restarts }),
    [state, error, operatorRequired, reload, restarts])
  return <Panel.Provider value={context}><PanelState.Provider value={data}>
    <style>{STYLES}</style>
    {children}
    {toast && <Toast key={toast.id} text={toast.text} onDone={() => setToast(undefined)} />}
  </PanelState.Provider></Panel.Provider>
}
