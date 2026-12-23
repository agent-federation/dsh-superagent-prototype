// @vitest-environment jsdom
// The panel holds only the read-only service credential, so a mutation the host answers with `operatorRequired` leaves the
// panel gated: it says why and offers no further mutation, instead of presenting a refused call as success.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { zh } from '../src/client/locales.ts'
import { useAction, usePanel, needsOperator, PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean }
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const translator = ((key: string) => (zh as Record<string, string>)[key] ?? key) as T
let root: Root | undefined
let container: HTMLElement | undefined
afterEach(() => { act(() => { root?.unmount() }); container?.remove(); root = undefined; container = undefined; vi.unstubAllGlobals() })

it('recognizes the gate answer and nothing else as a mutation the panel may not make', () => {
  // The exact shape `registerHttp` answers a service-credential mutation with (docs/010).
  expect(needsOperator(Object.assign(new Error('Operator credential required'), { status: 403, code: 'operatorRequired' }))).toBe(true)
  // Ordinary failures stay ordinary: they are reported, not mistaken for the gate.
  for (const failure of [new Error('disk full'), Object.assign(new Error('Unauthorized'), { status: 401 }),
    Object.assign(new Error('Same-origin management request required'), { status: 403 }),
    Object.assign(new Error('Prompt too long'), { status: 400, code: 'promptTooLong' }), undefined, 'nope']) {
    expect(needsOperator(failure)).toBe(false)
  }
})

it('gates every mutation after the first refusal and keeps reads working', async () => {
  // The panel's reads succeed; its writes are refused the way the API refuses a service-credential mutation.
  const sent: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url, 'http://127.0.0.1').pathname
    if (path === '/orchestrator/capability') return Response.json({ token: 'secret' })
    const method = init?.method ?? 'GET'
    sent.push(`${method} ${path}`)
    if (method !== 'GET') return Response.json({ error: 'Operator credential required', code: 'operatorRequired' }, { status: 403 })
    if (path.endsWith('/state')) return Response.json({ paused: false, load: { running: 0, queued: 0, maxWorkers: 1 }, setup: {
      machine: { stateDir: '/srv', worktreeRoot: '/srv', blockedCommands: [], promptMaxChars: 1, admissionContextMaxPages: 1,
        admissionContextTimeoutMs: 1 }, problem: null, feishuProblem: null, accounts: null }, masterId: 'master', health: {},
      versions: { dsh: '0', commit: '0', schema: 1, node: '0' }, capabilityDenied: { total: 0, tools: [], tickets: [] } })
    return Response.json({ items: [], next_offset: null })
  }))
  /** A page with one mutation control and one read, rendered inside the real panel provider. */
  function Page() {
    const { call, t, operatorRequired } = usePanel()
    const mutate = useAction(() => call('POST executor/pause', { body: { paused: true } }), { mutation: true })
    const read = useAction(() => call('GET tickets', { query: { state: 'open' } }))
    return <div>
      <button type="button" onClick={() => { void mutate.run() }}>pause</button>
      <button type="button" onClick={() => { void read.run() }}>read</button>
      <span data-testid="gated">{String(operatorRequired())}</span>
      <span data-testid="reason">{t('operatorRequired')}</span>
    </div>
  }
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
  await act(async () => { root!.render(<PanelProvider t={translator} interval={60_000}><Page /></PanelProvider>) })
  const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
  await flush()
  const button = (name: string) => [...container!.querySelectorAll('button')].find(item => item.textContent === name)!
  expect(container.querySelector('[data-testid="gated"]')?.textContent).toBe('false')
  await act(async () => { button('pause').click() })
  await flush()
  // Refused once: the gate is raised, the reason is the localized sentence, and no second mutation is sent.
  expect(container.querySelector('[data-testid="gated"]')?.textContent).toBe('true')
  expect(container.querySelector('[data-testid="reason"]')?.textContent).toBe(zh.operatorRequired)
  const mutations = () => sent.filter(item => item.startsWith('POST'))
  expect(mutations()).toEqual(['POST /orchestrator/api/executor/pause'])
  await act(async () => { button('pause').click() })
  await flush()
  expect(mutations()).toEqual(['POST /orchestrator/api/executor/pause'])
  // Reads still go out after the gate is raised.
  await act(async () => { button('read').click() })
  await flush()
  expect(sent.some(item => item.startsWith('GET /orchestrator/api/tickets'))).toBe(true)
})
