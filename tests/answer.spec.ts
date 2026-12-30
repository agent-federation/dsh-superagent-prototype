/**
 * A direct status question in a chat, answered from the runtime's own state (`#346`): the route composes the card, the
 * Source's Channel sends it, the Decision keeps the receipt, and what must not be answered is not.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { key, type Trigger } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { telegramKind, telegramTrigger } from '../src/sources/telegram.ts'
import { telegramThreadForMessage, type TelegramMessage } from '../src/sources/telegram-trigger.ts'
import { ANSWER_WINDOW_MS, asksStatus, UNDELIVERED } from '../src/app/answer.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { stubTelegram } from './fixtures/telegram.ts'

const BOT = { id: '999', username: 'dsh_bot' }
const TOKEN = '123456:TEST-TOKEN'
/** The owner's direct chat with the bot. */
const CHAT = 7018897067, OWNER = '7018897067'
let h: Host
let sent: { chat_id: string; text: string; reply_to_message_id?: string }[]
let status: number
let body: unknown
beforeEach(async () => {
  status = 200
  body = undefined
  // The Telegram Bot API, answering every sendMessage with the id of the message it would create.
  sent = []
  stubTelegram(sent)
  h = await startRuntime(undefined, undefined, undefined)
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('')
  // The runtime reads its Telegram token through the credential seam, as the plugin does.
  vi.spyOn(Commands.prototype, 'credential').mockImplementation(async (name: string) => name === 'TELEGRAM_BOT_TOKEN' ? TOKEN : undefined)
  // A Telegram credential looks like this to the deployment's checks.
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' } : {
    default_branch: 'master', permissions: { push: true } })
  h.runtime.sources.register(telegramKind)

  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
    telegram: { enabled: true, config: { chats: [], directMessages: true } } },
  policy: { ...settings.policy, sources: { ...settings.policy.sources, telegram: { allowed: [{ id: OWNER, name: 'Owner' }] } } } })
})
afterEach(async () => {
  if (status !== 200) { status = 200; body = undefined }
  vi.unstubAllGlobals()
  // One test fakes only `Date` to move past the answering window; a failing assertion before its restore must not leave the
  // fake clock for the rest of the file.
  vi.useRealTimers()
  await h.stop()
})
let messageId = 100
/** The owner's message to the bot in its direct chat, as the Source receives it. */
function ownerMessage(text: string, overrides: Record<string, unknown> = {}, from = OWNER, bot = false): Trigger {
  const message = { message_id: ++messageId, date: Math.floor(Date.now() / 1000), chat: { id: CHAT, type: 'private' }, from: { id: Number(from), is_bot: bot, first_name: 'Owner' },
    text, ...overrides } as unknown as TelegramMessage
  return telegramTrigger(message, BOT, telegramThreadForMessage(message, () => undefined))!
}
/** A Trigger's chat Thread key as its Decisions are recorded on, where the Source keeps one Thread per chat. */
const chatOf = (trigger: Trigger) => `telegram:${trigger.threads[0]!.id.split(':')[0]}`
/** The receipt status a Decision recorded for `trigger`, or undefined while it recorded no answer. */
const answeredWith = (trigger: Trigger) => ((h.runtime.store.read.recentDecisions().find(item => item.triggerIds.includes(trigger.id)
  && item.kind === 'answer')?.audit as { answer?: { receipt?: { status?: string } } } | undefined)?.answer?.receipt?.status)
/**
 * Route one message through the Source's own intake and the runtime's passes, and drain every effect. A pass starts one Eval,
 * so this runs a few passes, and an answer's Decision settles with its delivery once the Source has answered.
 * @param answered - the receipt status an answer should reach, when the message is one.
 */
async function intake(trigger: Trigger, answered?: 'sent' | 'throttled' | 'failed') {
  h.runtime.receive(trigger)
  for (let pass = 0; pass < 3; pass++) {
    await h.runtime.idle()
    // A real turn of the event loop, so a scheduled dispatch or a delivery settles before the next pass.
    await new Promise(resolve => setTimeout(resolve, 20))
    h.runtime.engine.evaluateDue()
  }
  await h.runtime.idle()
  if (answered) await vi.waitFor(() => expect(answeredWith(trigger) ?? 'pending').toBe(answered), { timeout: 3000 })
  await h.runtime.idle()
}
/** The Decision that decided `trigger`, by its audit or its kind. */
const decisionOf = (trigger: Trigger) => h.runtime.store.read.recentDecisions().find(item => item.triggerIds.includes(trigger.id))

it('answers a direct status question from the runtime\'s own state, and the channel sends it', async () => {
  // A known store state: one ready Ticket whose worker is working, and a paused-into-health part is not needed for the card.
  await h.acceptedTicket(ownerMessage('please fix the README typo, that is the work'))
  sent.length = 0
  const question = ownerMessage('что в работе сейчас?')
  await intake(question, 'sent')
  // The Source's Channel sent the card into the same chat, replying to the question.
  expect(sent).toHaveLength(1)
  expect(sent[0]!.chat_id).toBe(String(CHAT))
  expect(sent[0]!.text).toContain('Runtime status')
  // The Ticket's worker is working in this fixture, so the card counts it running.
  expect(sent[0]!.text).toContain('Load: 1 running, 0 queued, 3 workers at most')
  expect(sent[0]!.text).toContain('Open Tickets (1):')
  expect(sent[0]!.text).toContain('(running, open for under a minute)')
  expect(sent[0]!.text).toContain('State: running')
  expect(sent[0]!.text).toContain('Health:')
  // The Decision records the receipt, and the receipt says sent.
  const decision = h.runtime.store.read.recentDecisions().find(item => item.triggerIds.includes(question.id))!
  expect(decision.kind).toBe('answer')
  const receipt = (decision.audit as { answer: { receipt: { id: string; status: string }; text: string } }).answer.receipt
  expect(receipt).toEqual({ id: key('answer', question.id), status: 'sent' })
  expect((decision.audit as { answer: { text: string } }).answer.text).toBe(sent[0]!.text)
  expect(h.runtime.outbox.status(receipt.id)).toBe('sent')
  // No Ticket was created for the question, and the main Session was not asked to assess it.
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.origin.triggerIds.includes(question.id))).toEqual([])
  expect(h.candidates()).not.toContain(question.id)
})

it('still makes a Ticket of a work request in the same chat', async () => {
  const request = ownerMessage('please fix the typo in the README')
  await intake(request)
  expect(h.candidates()).toContain(request.id)
  const result = await h.route({ kind: 'accept', trigger_id: request.id, title: 'Fix the README typo', worktree_name: 'fix-readme-typo',
    acknowledgement: 'On it: fixing the README typo.' })
  expect(result.ticket).toMatchObject({ ticket_id: expect.any(String) })
  expect(h.runtime.store.read.recentDecisions().find(item => item.triggerIds.includes(request.id))?.kind).toBe('accept')
})

it('gives a sender outside the policy no answer and no reply record', async () => {
  const stranger = ownerMessage('что в работе сейчас?', {}, '555444')
  await intake(stranger)
  expect(sent).toEqual([])
  expect(h.runtime.store.read.recentDecisions().filter(item => item.triggerIds.includes(stranger.id) && item.kind === 'answer')).toEqual([])
  expect(h.runtime.store.read.recentDecisions().find(item => item.triggerIds.includes(stranger.id))?.kind).toBe('ignore')
})

it('answers two questions inside the window once, and records the second as throttled', async () => {
  const first = ownerMessage('status?')
  await intake(first, 'sent')
  const second = ownerMessage('what is the status now')
  await intake(second, 'throttled')
  // The chat got one message; the second question is answered, in the trail, as throttled by the first.
  expect(sent).toHaveLength(1)
  const throttled = h.runtime.store.read.recentDecisions().find(item => item.triggerIds.includes(second.id))!
  expect(throttled.kind).toBe('answer')
  expect((throttled.audit as { answer: { receipt: { status: string } } }).answer.receipt.status).toBe('throttled')
  expect(throttled.reason[0]!.code).toBe('answerThrottled')
  // The window the answer names is measured from the first answer: once it has passed, the next question is answered again.
  expect(ANSWER_WINDOW_MS).toBe(30_000)
  const answeredAt = Date.parse(h.runtime.store.read.recentDecisions().find(item => item.triggerIds.includes(first.id))!.at)
  // The clock moves past the window, and the timers the delivery runs on do not: the window is over by the next question.
  vi.useFakeTimers({ toFake: ['Date'], now: answeredAt + ANSWER_WINDOW_MS + 1000 })
  let third: Trigger | undefined
  try { third = ownerMessage('what is running now?'); await intake(third) } finally { vi.useRealTimers() }
  await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 3000 })
  expect(h.runtime.store.read.recentDecisions().find(item => item.triggerIds.includes(third!.id))).toMatchObject({ kind: 'answer' })
})

it('answers a status question inside another chat\'s card window, since each chat keeps its own (`#364`)', async () => {
  // The window is per chat, now per flavour within it: a card in another chat spends nothing of this chat's window, so a status
  // question here is answered even though the other chat got its card a moment ago.
  const other = ownerMessage('status?', { chat: { id: CHAT + 1, type: 'private' } })
  await intake(other, 'sent')
  const marks = sent.length
  // The question here is dated past every answer this chat got, as a person's next message is, while the other chat's card is
  // a moment old: the two chats' windows do not meet.
  const elsewhere = Date.now() + 2 * ANSWER_WINDOW_MS
  vi.useFakeTimers({ toFake: ['Date'], now: elsewhere })
  let question: Trigger | undefined
  try { question = ownerMessage('что в работе'); await intake(question) } finally { vi.useRealTimers() }
  // The card went out, and its Decision settled as sent: another chat's card spent no window of this one.
  await vi.waitFor(() => expect(sent.slice(marks).map(item => item.text)).toEqual([expect.stringContaining('Runtime status')]), { timeout: 3000 })
  await vi.waitFor(() => expect(h.runtime.outbox.status(key('answer', question!.id))).toBe('sent'), { timeout: 3000 })
})

it('keeps one answer per message, and counts the window from it once its delivery settled', async () => {
  const first = ownerMessage('status?')
  await intake(first, 'sent')
  // Settling restates the Decision that answered the message — the same id, its receipt now `sent` — rather than recording a
  // second answer for the same message.
  await vi.waitFor(() => expect(h.runtime.store.read.recentDecisions().filter(item => item.kind === 'answer' && item.triggerIds.includes(first.id))
    .map(item => (item.audit as { answer?: { receipt?: { status?: string } } }).answer?.receipt?.status)).toEqual(['sent']), { timeout: 3000 })
  const second = ownerMessage('what is the status now')
  await intake(second, 'throttled')
  // The restart of the first answer's receipt after a restart of the runtime does not count as a new answer, which would leave
  // the chat throttled for a second window it never used.
  const answered = h.runtime.store.read.recentDecisions().filter(item => item.kind === 'answer' && item.triggerIds.includes(first.id))
  expect(answered).toHaveLength(1)
  expect((answered[0]!.audit as { answer: { receipt: { status: string } } }).answer.receipt.status).toBe('sent')
})

it('settles a gone chat as failed in the trail, and sends the undelivered line once', async () => {
  // The Bot API refuses the chat for good: 403 means the bot may not write there.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }), { status: 403 })))
  const question = ownerMessage('статус')
  await intake(question, 'failed')
  const decision = h.runtime.store.read.recentDecisions().find(item => item.triggerIds.includes(question.id))!
  expect(decision.kind).toBe('answer')
  expect((decision.audit as { answer: { receipt: { status: string } } }).answer.receipt.status).toBe('failed')
  expect(decision.reason[0]!.code).toBe('answerGone')
  // The chat got the undelivered line once, under the answer's own receipt, and not the card again.
  await vi.waitFor(() => expect(h.runtime.store.receipts.get(key('answer', question.id))?.undelivered).toBe(true), { timeout: 3000 })
  const receipt = h.runtime.store.receipts.get(key('answer', question.id))!
  expect(receipt.text).toBe(UNDELIVERED)
  expect(h.runtime.outbox.status(key('answer', question.id))).toBe('dropped')
})

it('asks for the runtime\'s state only in questions about it', () => {
  for (const text of ['что в работе сейчас?', 'what is running?', 'status?', 'как дела?', 'статус системы', 'how much load is there'])
    expect([text, asksStatus(text)]).toEqual([text, true])
  for (const text of ['статус #346', 'status of PR 12', 'что с источником Telegram?', 'please fix the typo in the README',
    'что в работе сейчас? исправь тест', 'когда будет готово']) expect([text, asksStatus(text)]).toEqual([text, false])
})
