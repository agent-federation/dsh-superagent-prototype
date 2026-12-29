/**
 * Mount the panel's Source settings page — the real `App`, `SettingsPage` and `SourceCard` components — over the fixture API,
 * pinned to one scenario: the Settings tab's Source group opening a fresh page, the English locale when `?locale=en` is
 * asked for (the capture does), and the light theme. The operator line above every page is part of what a fresh page shows:
 * the capture clicks **What can I change?** so the write scopes it says this tab cannot use are on screen. The page exposes
 * a handle the capture waits on: `ready` once the Source card and the operator line are on screen, and `probe` with what the
 * panel asked the API.
 */
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import { App } from '../../../src/client/app.tsx'
import { usePageForm } from '../../../src/client/deployment.tsx'
import { en, zh } from '../../../src/client/locales.ts'
import { settingsRoute } from '../../../src/client/route.ts'
import type { T } from '../../../src/client/text.ts'
import { install, probe, type Probe } from './api.ts'
import { hasApprovalReason, NO_COMMANDS, recordedApproval, SETUP_FIELDS } from './entry.ts'
import { SCENARIO } from './scenario.ts'

export interface CaptureHandle { probe: Probe; ready: boolean; dispose(): void }
// The panel reaches host modules the page can run nothing of: the rule an approved save's reason is read by
// (`../app/mutation-guard.ts`), the launch environment's commands and port, the deployment fields setup reads, and the
// capture's own scenario, which the settings view names. A capture runs no host code, so these module paths resolve to this
// page's own stand-ins; everything else the page imports is the checkout's.
void recordedApproval
void hasApprovalReason
void SCENARIO
void NO_COMMANDS
void SETUP_FIELDS
declare global { interface Window { __visualCapture?: CaptureHandle } }

/** The panel's copy, looked up in one dictionary, with `{name}` placeholders filled as `text.ts` does. */
const translator = (dictionary: Record<string, string>): T => ((key: string, params?: Record<string, unknown>) => {
  const template = dictionary[key] ?? key
  return params
    ? template.replace(/\{(\w+)\}/g, (placeholder: string, name: string) => name in params ? String(params[name]) : placeholder)
    : template
})

/** The panel root: `usePageForm` is a hook, so it must run inside a React render, not in `ready()` below. */
function CaptureApp({ dictionary }: { dictionary: Record<string, string> }) {
  // A Deployment form needs a host's configuration service, which a capture does not have: the page renders read-only.
  const form = usePageForm(undefined as ConfigForm<Record<string, unknown>> | undefined)
  return createElement(App, { t: translator(dictionary), openSession: async () => {}, deploymentForm: form })
}

/** The Source settings page, mounted; resolves once the Source card is on screen, or rejects with the page's errors. */
export function ready(): Promise<void> {
  // An unhandled rejection is a page error of this fixture like any other: it is reported, never lost.
  const rejections: unknown[] = []
  window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    rejections.push(event.reason)
    event.preventDefault()
  })
  const server = probe()
  install(server)
  const dictionary = new URLSearchParams(location.search).get('locale') === 'en' ? en : zh
  document.documentElement.lang = dictionary === en ? 'en' : 'zh-CN'
  // The panel remembers its last route; a capture always opens the Settings tab's Source group.
  sessionStorage.clear()
  sessionStorage.setItem('dsh-superagent/route', JSON.stringify({ route: settingsRoute('source'), stack: [], group: 'source' }))
  const failures: string[] = []
  window.addEventListener('error', (event: ErrorEvent) => { failures.push(String(event.message)) })
  const root = createRoot(document.getElementById('root') as HTMLElement)
  root.render(createElement(CaptureApp, { dictionary }))
  window.__visualCapture = { probe: server, ready: false, dispose: () => root.unmount() }
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 20_000
    const check = (): void => {
      if (document.querySelector('#dt-source-github .dt-card-title')) {
        // The operator line's detail is a disclosure: a capture shows what this tab may change, not only that it may not.
        const more = [...document.querySelectorAll<HTMLButtonElement>('button.dt-textlink')]
          .find(button => button.textContent === dictionary.operatorWhatCanIChange)
        if (more && more.getAttribute('aria-expanded') !== 'true') { more.click(); setTimeout(check, 50); return }
        window.__visualCapture!.ready = true
        resolve()
      } else if (Date.now() > deadline) {
        const shown = [...failures, ...rejections.map(String)].filter(Boolean).join('; ')
        const children = document.getElementById('root')?.childElementCount ?? 0
        reject(new Error(`the Source card or the operator line did not render: ${shown || 'no page error'}; the root holds `
          + `${children} children`))
      } else setTimeout(check, 50)
    }
    check()
  })
}
