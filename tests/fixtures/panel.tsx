/** DOM rendering and interaction helpers for panel tests. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { expect, vi } from 'vitest'
import { App } from '../../src/client/app.tsx'
import { OperatorProvider } from '../../src/client/provider.tsx'
import { usePageForm } from '../../src/client/deployment.tsx'
import { zh } from '../../src/client/locales.ts'
import type { T } from '../../src/client/text.ts'
import { OPERATOR_CREDENTIAL, server, usePanelServer } from './panel-server.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true

export const translator = (dictionary: Record<string, string>): T => ((key: string, params?: Record<string, unknown>) => {
  const template = dictionary[key] ?? key
  return params ? template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match) : template
}) as T
/** The panel as one tab holds it: an operator credential pasted before the mount shows up with it in memory. */
function Panel({ t, held }: { t: T; held?: string | undefined }) {
  return <OperatorProvider credential={held}><App t={t} openSession={async id => { server.opened.push(id) }}
    deploymentForm={usePageForm(server.form)} /></OperatorProvider>
}
let root: Root | undefined
let container: HTMLElement | undefined
function unmount() {
  act(() => { root?.unmount() })
  root = undefined
  container?.remove()
}
export const usePanel = () => usePanelServer(unmount)

/** Flush pending fake-server responses and React state updates. */
export async function settle() {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(server.pending).toBe(0)
  })
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}
/**
 * Mount the panel. `signedIn` holds the fake host's operator credential before the first render, so the panel's first state
 * read presents it: the page opens mutable, as a tab whose operator pasted a credential does.
 */
export async function mount(dictionary: Record<string, string> = zh, { signedIn = false }: { signedIn?: boolean } = {}) {
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
  // A mount after a remount is a different tab: the credential a test pasted into the previous one is not carried over, so
  // the next mount starts read-only unless the test signed in before it again.
  const held = signedIn ? OPERATOR_CREDENTIAL : nextMountHeld()
  await act(async () => { root!.render(<Panel t={translator(dictionary)} held={held} />) })
  await settle()
  // The credential the mount holds is proven by a read the panel starts itself; let that read and the gate it decides land
  // before the test acts on the page.
  if (held !== undefined) {
    for (let poll = 0; poll < 40 && !document.body.textContent?.includes(zh.operatorMutable); poll++) {
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
    }
    await settle()
  }
}
export async function remount(dictionary: Record<string, string> = zh, options: { signedIn?: boolean } = {}) {
  unmount(); await mount(dictionary, options)
}

export const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
const CONTROLS = 'button, [role="button"], [role="tab"], [role="switch"], a'
export function find(name: string, selector = CONTROLS): HTMLElement {
  const match = all(selector).find(element => element.textContent?.trim() === name || element.getAttribute('aria-label') === name)
  if (!match) throw new Error(`No ${selector} named ${name}`)
  return match
}
export const tab = (name: string) => find(name, '[role="tab"]')
export async function click(target: string | HTMLElement) {
  const element = typeof target === 'string' ? find(target) : target
  await act(async () => { element.click() })
  await settle()
  // The panel reloads what a mutation changed itself, on its own timer: let that run before the test reads the page.
  await new Promise(resolve => setTimeout(resolve, 0))
  await settle()
}
export async function type(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : element instanceof HTMLSelectElement
    ? HTMLSelectElement.prototype
    : HTMLInputElement.prototype
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value)
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
  })
  await settle()
}
/** The page's text without its stylesheet. */
export const text = () => [...document.body.querySelectorAll('style')].reduce((all, style) => all.replace(style.textContent ?? '', ''),
  document.body.textContent ?? '')
export function field<E extends HTMLElement>(label: string): E {
  const labelled = (element: HTMLElement) => !!element.id && all('label').some(item => (item as HTMLLabelElement).htmlFor === element.id
    && item.textContent === label)
  const match = all('input, textarea, select').find(element => element.getAttribute('aria-label') === label || labelled(element))
  if (!match) throw new Error(`No field ${label}`)
  return match as unknown as E
}
export const at = (route: object) => sessionStorage.setItem('dsh-superagent/route', JSON.stringify({ route, stack: [] }))
/**
 * Hold the fake host's operator credential from the next mount on, as a tab that pasted one before this page opened: the
 * panel's first state read presents it, so the page opens mutable. A test that covers what an operator does with the form.
 */
export function signInBeforeMount() {
  ;(globalThis as { __dshPanelSignIn?: string }).__dshPanelSignIn = OPERATOR_CREDENTIAL
}
/** The credential the next mount starts with, if a test held one before it; a mount consumes the mark it reads. */
const nextMountHeld = (): string | undefined => {
  const held = (globalThis as { __dshPanelSignIn?: string }).__dshPanelSignIn
  delete (globalThis as { __dshPanelSignIn?: string }).__dshPanelSignIn
  return held
}
/**
 * Paste an operator credential into the panel, as its operator would: the field above every page, its Use button, then the
 * state read that proves it. The mount harness offers no shell, exactly like the panel it drives; a tab already holding a
 * credential forgets it first, so a second sign-in presents the new one.
 */
export async function signIn(credential = OPERATOR_CREDENTIAL) {
  const button = (name: string) => [...document.querySelectorAll('button')].find(item => item.textContent === name)
  // Let real time pass for the state read the paste starts: `settle` flushes fake-host responses, not timers.
  const settleRead = async () => { await new Promise(resolve => setTimeout(resolve, 250)); await settle() }
  const held = button(zh.operatorForget) ?? button(zh.operatorReplace)
  if (held) { await click(held); await settleRead() }
  await type(document.querySelector<HTMLInputElement>('#dt-operator-credential')!, credential)
  await click(zh.operatorUse)
  await settleRead()
}
