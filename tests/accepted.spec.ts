/**
 * The runtime acknowledges a chat's work itself (`#365`): when a person's direct message becomes a Ticket, the chat is told so
 * in one line — the Ticket's id and title, and that the result will come there — at the moment the Ticket starts, before any
 * worker runs, and once per Ticket rather than once per message. It is a fifth flavour of `#361`'s answer seam, recorded as an
 * `answer` Decision and delivered through the Source's Channel under a receipt of its own, so it spends no other flavour's
 * answering window. A stranger is still answered with silence, a bot with nothing, a status question still gets its card and a
 * fallback message still gets the fallback line and starts no Ticket, so it asks for no acknowledgement.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Engine, key, type Trigger } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { telegramKind, telegramTrigger } from '../src/sources/telegram.ts'
import { telegramThreadForMessage, type TelegramMessage } from '../src/sources/telegram-trigger.ts'
import { ACCEPTED, ANSWER_WINDOW_MS, FALLBACK } from '../src/app/answer.ts'
import { MUTATION_SCOPES } from '../src/app/token.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { stubTelegram } from './fixtures/telegram.ts'

const BOT = { id: '999', username: 'dsh_bot' }
const TOKEN = '123456:TEST-TOKEN'
/** The owner's direct chat with the bot. */
const CHAT = 7018897067, OWNER = '7018897067', STRANGER = '555444', LISTED_BOT = '424242'
const BOOTSTRAP_SECRET = Buffer.from('d'.repeat(32)).toString('base64url')
const BOOTSTRAP = { operator: 'zaebee', scopes: [...MUTATION_SCOPES], credential: `management-bootstrap-${BOOTSTRAP_SECRET}`, credentialFile: '' }
let dates = Math.floor(Date.now() / 1000) + 3600
let h: Host
let sent: { chat_id: string; text: string }[]
beforeEach(async () => {
  sent = []
  stubTelegram(sent)
  // A working spy on the Engine, so a suite cannot replace one of its methods silently (vitest 4 refuses that).
  const decide = Engine.prototype.decide
  if (!(decide as unknown as { mock?: unknown }).mock) {
    vi.spyOn(Engine.prototype, 'decide').mockImplementation(function (this: Engine, ...args: Parameters<Engine['decide']>) {
      return decide.apply(this, args)
    })
  }
  h = await startRuntime(undefined, undefined, { bootstrap: BOOTSTRAP })
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('')
  vi.spyOn(Commands.prototype, 'credential').mockImplementation(async (name: string) => name === 'TELEGRAM_BOT_TOKEN' ? TOKEN : undefined)
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' } : {
    default_branch: 'master', permissions: { push: true } })
  h.runtime.sources.register(telegramKind)
  const settings = h.runtime.store.settings()
  // `observe` mode: a direct message is a candidate only the main Session accepts, so a test says what became work and when.
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
    telegram: { enabled: true, config: { chats: [], directMessages: true } } },
  policy: { ...settings.policy, sources: { ...settings.policy.sources,
    telegram: { allowed: [{ id: OWNER, name: 'Owner' }], bots: [{ id: LISTED_BOT, name: 'Helper bot' }] } } } })
})
afterEach(async () => {
  dates = Math.max(dates, Math.floor(Date.now() / 1000) + ANSWER_WINDOW_MS / 1000 + 1)
  vi.unstubAllGlobals()
  vi.useRealTimers()
  await h.stop()
})
let messageId = 100
/** One Telegram direct message to the bot, dated a second after the last unless the test passes `date`. */
function message(text: string, options: { from?: string; bot?: boolean } = {}): Trigger {
  const message = { message_id: ++messageId, date: dates++, chat: { id: CHAT, type: 'private' },
    from: { id: Number(options.from ?? OWNER), is_bot: options.bot ?? false, first_name: 'Owner' }, text } as unknown as TelegramMessage
  return telegramTrigger(message, BOT, telegramThreadForMessage(message, () => undefined))!
}
/** The Answer Decisions that answer `trigger`, as the Store holds them now. */
const answersOf = (trigger: Trigger) => h.runtime.store.read.recentDecisions()
  .filter(item => item.triggerIds.includes(trigger.id) && item.kind === 'answer')
/** The acknowledgement Decision of `trigger`, when it got one. */
const acked = (trigger: Trigger) => answersOf(trigger).find(item => (item.audit as { answer?: { flavour?: string } }).answer?.flavour === 'accepted')
/** The Ticket `trigger` started, from the Store. */
const ticketOf = (trigger: Trigger) => h.runtime.store.tickets.list().find(ticket => ticket.origin.triggerIds.includes(trigger.id))
const receiptOf = (trigger: Trigger) => key('answer', trigger.id)
/** The runtime's own passes, as a Source's arrival drives them. */
async function passes(passes = 3) {
  for (let pass = 0; pass < passes; pass++) {
    await h.runtime.idle()
    await new Promise(resolve => setTimeout(resolve, 20))
    h.runtime.engine.evaluateDue()
  }
  await h.runtime.idle()
}
/** Receive a message and run the passes until its card reached the main Session. */
async function intake(trigger: Trigger) {
  h.runtime.receive(trigger)
  await passes()
  await vi.waitFor(() => expect(h.candidates()).toContain(trigger.id), { timeout: 5000 })
  await h.runtime.idle()
}
/** The accept of `trigger`, routed as the main Session routes it, with the worker's own acknowledgement beside it. */
const accept = (trigger: Trigger, title: string, acknowledgement = 'On it.') =>
  h.route({ kind: 'accept', trigger_id: trigger.id, title, worktree_name: 'accepted-line', acknowledgement })

it('states each language\'s acknowledgement verbatim, with the Ticket\'s id and title in it', () => {
  // The runtime's voice, asserted whole: changing it is a deliberate edit to this test.
  expect(ACCEPTED.en('t1', 'a direct message never ends in silence'))
    .toBe('Took t1 · a direct message never ends in silence. I will send the result here.')
  expect(ACCEPTED.ru('t1', 'a direct message never ends in silence'))
    .toBe('Взял: t1 · a direct message never ends in silence. Ответ пришлю сюда, когда будет результат.')
  expect(ACCEPTED.zh('t1', 'a direct message never ends in silence')).toBe('已接下 t1 · a direct message never ends in silence，有结果就发到这里。')
})

it('acknowledges the Ticket in the same pass it starts, before any worker runs, naming its id and title', { timeout: 60_000 }, async () => {
  const request = message('please fix the typo in the README')
  await intake(request)
  const marks = sent.length
  expect(acked(request), 'a message nobody accepted yet is no work').toBeUndefined()
  await accept(request, 'Fix the README typo')
  const ticket = ticketOf(request)!
  // The line exists the moment the accept returns — recorded inside the accept's own transaction, before the Ticket's worker was
  // started — and it names the Ticket the accept made, with its title as the Ticket has it.
  const line = acked(request)!
  expect(line).toBeDefined()
  expect(line.audit).toMatchObject({ answer: { flavour: 'accepted', text: ACCEPTED.en(ticket.id, 'Fix the README typo'),
    report: { ticketId: ticket.id, title: 'Fix the README typo', language: 'en', workStarted: true } } })
  expect(line.reason[0]!.code).toBe('answeredAccepted')
  // The chat reads that line, delivered under its own receipt, which settles as sent.
  await vi.waitFor(() => expect(sent.slice(marks).map(item => item.text)).toContain(ACCEPTED.en(ticket.id, 'Fix the README typo')), { timeout: 5000 })
  await vi.waitFor(() => expect((acked(request)!.audit as { answer: { receipt: { status: string } } }).answer.receipt.status).toBe('sent'), { timeout: 5000 })
  expect(h.runtime.outbox.status(receiptOf(request))).toBe('sent')
})

it('writes the line in each language the person wrote in', { timeout: 90_000 }, async () => {
  for (const [text, line, title] of [['исправь опечатку в README', ACCEPTED.ru, 'Mend the README once'],
    ['修复 README 里的错别字', ACCEPTED.zh, 'Mend the README twice']] as const) {
    const request = message(text)
    await intake(request)
    const marks = sent.length
    // The accept starts one Ticket per message, so each language's line is read for its own Ticket.
    await accept(request, title)
    const ticket = ticketOf(request)!
    const language = text === 'исправь опечатку в README' ? 'ru' : 'zh'
    expect(acked(request)!.audit).toMatchObject({ answer: { text: line(ticket.id, title), report: { language } } })
    await vi.waitFor(() => expect(sent.slice(marks).map(item => item.text)).toContain(line(ticket.id, title)), { timeout: 5000 })
  }
})

it('acknowledges once per Ticket: a follow-up that joins it adds no second line', { timeout: 90_000 }, async () => {
  const first = message('please fix the typo in the README')
  await intake(first)
  const marks = sent.length
  await accept(first, 'Fix the README typo')
  const ticket = ticketOf(first)!
  await vi.waitFor(() => expect(sent.slice(marks).map(item => item.text)).toContain(ACCEPTED.en(ticket.id, 'Fix the README typo')), { timeout: 3000 })
  const lines = sent.slice(marks).filter(item => item.text.startsWith('Took ')).length
  // The Ticket lives in this chat and follows it, so a follow-up written there reaches it.
  expect(h.runtime.store.tickets.get(ticket.id)!.channels.some(channel => channel.source === 'telegram')).toBe(true)
  // A follow-up that joins that live Ticket, which already has its line, adds none.
  const followup = message('and the second typo too', {})
  h.runtime.receive(followup)
  await passes()
  await h.runtime.idle()
  // The chat shows one line for one Ticket, whose id and title it names: the follow-up wrote none, whether it joined the Ticket's
  // work or was answered beside it.
  expect(sent.slice(marks).filter(item => item.text.startsWith('Took ')).map(item => item.text),
    'the follow-up wrote a second line').toEqual([ACCEPTED.en(ticket.id, 'Fix the README typo')])
  expect(acked(followup), 'a follow-up joined a Ticket that already has its line').toBeUndefined()

})

it('reads as one line in the chat when the worker acknowledges the same Ticket too, and the trail says which went', { timeout: 60_000 }, async () => {
  const request = message('please fix the typo in the README')
  await intake(request)
  const marks = sent.length
  await accept(request, 'Fix the README typo', 'On it: fixing the README typo.')
  const ticket = ticketOf(request)!.id
  await passes()
  await vi.waitFor(() => expect(sent.slice(marks).length).toBeGreaterThan(0), { timeout: 5000 })
  await h.runtime.idle()
  // The worker's acknowledgement takes the place of the runtime's line rather than adding a second: one message, one Ticket.
  expect(sent.slice(marks).map(item => item.text)).toEqual([ACCEPTED.en(ticket, 'Fix the README typo')])
  // The trail says which line went: the runtime recorded its acknowledgement, and the worker's acknowledgement of the same
  // message was queued under that line's receipt rather than beside it, so one Decision names the one line the chat read.
  const line = acked(request)!
  expect(line.reason[0]!.code).toBe('answeredAccepted')
  expect(h.runtime.outbox.status(key('answer', request.id))).toBe('sent')
  expect(h.runtime.outbox.status(key('ack', request.id)), 'the worker\'s acknowledgement added no second message').toBeUndefined()
})

it('spends no other answer\'s window and is not silenced by one (`#364`)', { timeout: 90_000 }, async () => {
  // A card just before the Ticket opens its own window, which the acknowledgement must not be counted in.
  const question = message('what is running now?')
  h.runtime.receive(question)
  await passes()
  const firstCard = h.runtime.store.read.recentDecisions().find(item => item.triggerIds.includes(question.id) && item.kind === 'answer')!.at
  const request = message('please fix the typo in the README')
  await intake(request)
  const marks = sent.length
  await accept(request, 'Fix the README typo')
  const ticket = ticketOf(request)!
  await vi.waitFor(() => expect(sent.slice(marks).map(item => item.text)).toContain(ACCEPTED.en(ticket.id, 'Fix the README typo')), { timeout: 5000 })
  // And the acknowledgement, recorded with a receipt of its own, silences no card asked after it.
  const after = message('что в работе сейчас?')
  h.runtime.receive(after)
  await passes()
  const cards = () => sent.map(item => item.text).filter(text => text.includes('Runtime status'))
  // The first card's window is still open, so this one is recorded as its own flavour would be — and not as silenced by the
  // acknowledgement, which is a different flavour with a receipt of its own.
  await vi.waitFor(() => expect(h.runtime.store.read.recentDecisions().some(item => item.triggerIds.includes(after.id)
    && item.kind === 'answer')).toBe(true), { timeout: 5000 })
  const throttled = h.runtime.store.read.recentDecisions().find(item => item.triggerIds.includes(after.id) && item.kind === 'answer')!
  expect(throttled.reason[0]).toMatchObject({ code: 'answerThrottled', values: { at: firstCard } })
  expect(cards()).toHaveLength(1)
})

it('names no line for a stranger, a bot, a status question or a fallback message', { timeout: 90_000 }, async () => {
  // A stranger's message is not work the chat hears about: the trail records the refusal, the chat nothing.
  const stranger = message('please fix the typo in the README', { from: STRANGER })
  h.runtime.receive(stranger)
  await passes()
  expect(h.runtime.store.read.recentDecisions().filter(item => item.triggerIds.includes(stranger.id)).length, 'the refusal is in the trail').toBeGreaterThan(0)
  expect(sent, 'the chat learns nothing').toEqual([])
  expect(acked(stranger)).toBeUndefined()
  // A bot's message is no person's work, and gets nothing.
  const bot = message('please fix the typo in the README', { from: LISTED_BOT, bot: true })
  h.runtime.receive(bot)
  await passes()
  expect(acked(bot)).toBeUndefined()
  // A status question still gets its card, and no acknowledgement.
  const question = message('what is running now?')
  h.runtime.receive(question)
  await passes()
  expect(sent.map(item => item.text).filter(text => text.includes('Runtime status'))).toHaveLength(1)
  expect(acked(question)).toBeUndefined()
  expect(ticketOf(question)).toBeUndefined()
  // A fallback message starts no Ticket, so it asks for no acknowledgement either.
  const plan = message('let us plan the next step together')
  h.runtime.receive(plan)
  await passes()
  await vi.waitFor(() => expect(h.candidates()).toContain(plan.id), { timeout: 10_000 })
  await h.route({ kind: 'ignore', trigger_id: plan.id, reason: 'nothing to do' })
  await h.runtime.idle()
  expect(sent.map(item => item.text)).toContain(FALLBACK.en)
  expect(acked(plan)).toBeUndefined()
  expect(ticketOf(plan)).toBeUndefined()
})
