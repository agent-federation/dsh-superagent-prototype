// @vitest-environment jsdom
// The operator's side of the panel (#344): the credential a tab holds and what it may change, the reason a widening save
// needs (#342), and the field a broken paste is refused in. Every step here goes through the panel, with no shell.
import { beforeEach, expect, it } from 'vitest'
import { approvalOrigin } from '../src/app/mutation-guard.ts'
import type { HistoryView } from '../src/client/api.ts'
import { OPERATOR_CREDENTIAL, server } from './fixtures/panel-server.ts'
import { all, click, field, find, mount, remount, signIn, signInBeforeMount, tab, text, type, usePanel } from './fixtures/panel.tsx'
import { PANEL_SCOPES } from '../src/client/operator.tsx'
import { zh } from '../src/client/locales.ts'

usePanel()
beforeEach(() => { server.mutations = 'accepted' })

it('says it is read-only and offers the field, then becomes mutable once the host admits the pasted credential', async () => {
  await mount()
  const line = () => document.querySelector('[data-testid="operator-panel"]')!
  // A fresh tab reads with the service credential: the line says so, names what the reads are, and offers no mutation.
  expect(line().getAttribute('data-state')).toBe('readonly')
  expect(line().textContent).toContain(zh.operatorReadOnly)
  expect(document.querySelector('[data-testid="operator-state"]')?.textContent).toBe(zh.operatorReadOnlyBody)
  expect(field<HTMLInputElement>(zh.operatorField).type).toBe('password')
  expect(all('.dt-savebar')).toHaveLength(0)

  await signIn()
  // The pasted credential is admitted as the host's operator, and the line says who and with which write scopes.
  expect(line().getAttribute('data-state')).toBe('mutable')
  expect(line().textContent).toContain(zh.operatorMutable)
  const shown = document.querySelector('[data-testid="operator-state"]')!.textContent!
  expect(shown).toContain(server.operatorId)
  expect(shown).toContain('settings:write')
  // The credential is presented with its claim, and only in the tab's memory: nothing of it is stored by the page.
  const admitted = server.headers.filter(header => header.principal === 'operator')
  expect(admitted.length).toBeGreaterThan(0)
  expect(admitted.every(header => header.authorization === `Bearer ${OPERATOR_CREDENTIAL}`)).toBe(true)
  expect(JSON.stringify(sessionStorage)).not.toContain(OPERATOR_CREDENTIAL.slice(-20))
  expect(document.body.innerHTML).not.toContain(OPERATOR_CREDENTIAL)
  // No mutation is gated any more: the save button of a draft is offered, where a read-only tab disables it with the reason.
  await click(tab(zh['tab.settings']))
  await click(find(zh['settingsGroup.execution'], '.dt-settings-link'))
  await type(field<HTMLInputElement>(zh.maxWorkers), '5')
  expect(find(zh.save).hasAttribute('disabled')).toBe(false)
  expect(find(zh.save).getAttribute('title')).toBeNull()
})

it('asks for a reason on a widening save, resends the same save with it, and shows it in the block\'s history', async () => {
  signInBeforeMount()
  await mount()
  await click(tab(zh['tab.settings']))
  await click(find(zh['settingsGroup.execution'], '.dt-settings-link'))
  const prepare = field<HTMLTextAreaElement>(zh.prepareCommand)
  await type(prepare, 'git worktree add "$DSH_SUPERAGENT_DIR"')
  await click(zh.save)
  // The instance admits the credential and refuses the change until a reason is recorded (#342): the panel asks for it.
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')
  expect(dialog?.textContent).toContain(zh.approvalTitle)
  expect(server.settings.executor.prepare).toBe('')
  // Canceling saves nothing, and the draft stays as it was with the reason it is missing.
  await click(zh.cancel)
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(server.settings.executor.prepare).toBe('')
  expect(all('.dt-savebar')[0]?.textContent).toContain(zh.approvalCanceled)
  expect(field<HTMLTextAreaElement>(zh.prepareCommand).value).toBe('git worktree add "$DSH_SUPERAGENT_DIR"')
  // Answering it resends the very save, which the host accepts with the reason.
  await click(zh.save)
  await type(field<HTMLTextAreaElement>(zh.approvalReason), 'the executor prepares a worktree per Ticket')
  await click(zh.approvalSend)
  expect(server.approvals).toEqual([{ block: 'executor', reason: 'the executor prepares a worktree per Ticket' }])
  // The host answers the history with the save as it stored it: its origin carries the reason the operator gave.
  server.history = { ...server.history, items: [{ revision: 5, savedAt: '2026-09-24T00:00:00Z',
    source: approvalOrigin('the executor prepares a worktree per Ticket') as HistoryView['items'][number]['source'],
    block: 'executor', policyVersion: '9876543210fedcba', policyChanged: false, notified: [],
    changes: [{ code: 'prepareCommand' }] }, ...server.history.items] }
  expect(server.settings.executor.prepare).toBe('git worktree add "$DSH_SUPERAGENT_DIR"')
  // The history shows the approved save with the reason its origin carries.
  const history = await openHistory()
  expect(history).toContain(zh['historySource.approved'])
  expect(history).toContain(zh.historyApproval.replace('{reason}', 'the executor prepares a worktree per Ticket'))
})

async function openHistory(): Promise<string> {
  await click(zh.configHistory)
  return all('.dt-timeline').map(item => item.textContent).join('\n')
}

it('refuses a credential without the issued form without sending it, and reports one the host refuses', async () => {
  await mount()
  // A broken paste is never attempted: the field says what a credential looks like, and nothing is sent with it.
  const before = server.requests.length
  await type(field<HTMLInputElement>(zh.operatorField), 'my-operator-token')
  await click(zh.operatorUse)
  expect(document.querySelector('[data-testid="operator-problem"]')?.textContent).toBe(zh.operatorInvalid)
  expect(field<HTMLInputElement>(zh.operatorField).getAttribute('aria-invalid')).toBe('true')
  expect(server.requests.length).toBe(before)
  expect(document.querySelector('[data-testid="operator-panel"]')?.getAttribute('data-state')).toBe('readonly')
  // Nothing was attempted with it: a mutation control of a draft is disabled with the reason, not offered.
  await click(tab(zh['tab.settings']))
  await click(find(zh['settingsGroup.execution'], '.dt-settings-link'))
  await type(field<HTMLInputElement>(zh.maxWorkers), '5')
  expect((find(zh.save) as HTMLButtonElement).disabled).toBe(true)
  expect(find(zh.save).getAttribute('title')).toBe(zh.operatorRequired)
  // A well-formed credential the host does not know is cleared, the tab says why it is read-only again, and no mutation is
  // attempted with it: the panel is mutable only for a credential the host admitted.
  await signIn(`management-bootstrap-${'X'.repeat(43)}`)
  expect(document.querySelector('[data-testid="operator-panel"]')?.getAttribute('data-state')).toBe('readonly')
  const refused = server.headers.length
  await click(zh.operatorUse)
  expect(server.requests.some(request => request.method !== 'GET')).toBe(false)
  expect(server.headers.slice(refused).every(header => header.principal === 'operator')).toBe(true)
  expect(document.querySelector('[data-testid="operator-panel"]')?.getAttribute('data-state')).toBe('readonly')
})

it('drops a well-formed credential the host refuses, says so, and sends the service credential again', async () => {
  await mount()
  const unknown = `management-bootstrap-${'X'.repeat(43)}`
  const seen = server.headers.length
  await type(field<HTMLInputElement>(zh.operatorField), unknown)
  await click(zh.operatorUse)
  // The request carried the credential, and the host refused it: the tab drops it and explains instead of presenting it on
  // every request from now on.
  const attempted = server.headers.slice(seen)
  expect(attempted.some(header => header.authorization === `Bearer ${unknown}`)).toBe(true)
  expect(text()).toContain(zh.operatorRefused)
  expect(field<HTMLInputElement>(zh.operatorField).value).toBe('')
  expect(document.querySelector('[data-testid="operator-panel"]')?.getAttribute('data-state')).toBe('readonly')
  // Nothing more is sent with it: the next read is the service credential again, and no mutation was attempted at all.
  const after = server.headers.length
  await click(tab(zh['tab.execution']))
  const next = server.headers.slice(after)
  expect(next.length).toBeGreaterThan(0)
  expect(next.every(header => header.authorization !== `Bearer ${unknown}` && header.principal === null)).toBe(true)
  expect(server.requests.some(request => request.method !== 'GET')).toBe(false)
})

it('moves the line to an operator whose credential is switched for another with the same scopes', async () => {
  const second = { credential: `management-operator-${'F'.repeat(43)}`, operatorId: 'second' }
  server.secondOperator = second
  signInBeforeMount()
  await mount()
  const shown = () => document.querySelector('[data-testid="operator-state"]')!.textContent!
  expect(shown()).toContain(server.operatorId)
  // The same operator, replaced by a credential the host admits the same way: the line keeps its name while the host reports
  // the same thing, so it does not flicker.
  await signIn(OPERATOR_CREDENTIAL)
  expect(shown()).toContain(server.operatorId)
  // The host admits the second credential with the same scopes; the line names its operator rather than the first.
  await signIn(second.credential)
  expect(shown()).toContain(second.operatorId)
  expect(shown()).not.toContain(server.operatorId)
  expect(document.querySelector('[data-testid="operator-panel"]')?.getAttribute('data-state')).toBe('mutable')
  expect(server.headers.filter(header => header.authorization === `Bearer ${second.credential}`).length).toBeGreaterThan(0)
})

it('says what each write scope lets its holder change, and forgets a credential on request', async () => {
  signInBeforeMount()
  await mount()
  await click(zh.operatorWhatCanIChange)
  expect(all('.dt-operator-scope-list li[data-granted]').map(item => item.querySelector('code')?.textContent))
    .toEqual(['settings:write', 'executor:write', 'prompts:write', 'sources:write', 'policy:write', 'tickets:write', 'triggers:write',
      'threads:write', 'decisions:write', 'setup:write', 'credentials:write'])
  expect(all('.dt-operator-scope-list li').map(item => item.textContent)).toEqual(PANEL_SCOPES.map((scope: string) => `${scope} ${zh[
    `scope.${scope}` as keyof typeof zh]}`))
  await click(zh.operatorForget)
  expect(document.querySelector('[data-testid="operator-panel"]')?.getAttribute('data-state')).toBe('readonly')
  expect(document.querySelector<HTMLInputElement>('#dt-operator-credential')).not.toBeNull()
})
