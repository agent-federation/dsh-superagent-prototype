/**
 * A direct message from an admitted sender never ends in silence (`#354`), and the answering window that keeps a chat from
 * becoming a stream is one per flavour of answer, not one per chat (`#364`).
 *
 * Three outcomes, in this precedence: a chat command is `#350`'s path, a status question gets `#346`'s card, and anything else
 * a listed person addresses to the runtime directly gets one fixed sentence that says what the runtime does and what would make
 * it act — no model, no Ticket, no claimed work. An unknown slash command (`/costs`, `/help`) gets the same, in the shape that
 * names the verbs that exist. Both sentences are asserted verbatim: they are the runtime's voice, and changing them is a
 * deliberate edit to this file. What must stay silent — a sender the Policy does not admit, a bot — stays silent.
 *
 * The answers are composed when an Eval of a direct message starts, for a status question, and again when the main Session's
 * assessment would end the message as an `ignore`, which is the silence this ends. A work request still becomes a Ticket and
 * gets no fallback line: an accepted candidate ends the Eval that would have answered it.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Engine, key, type Trigger } from '../src/core/index.ts'
import { Commands } from '../src/infra/commands.ts'
import { telegramKind, telegramTrigger } from '../src/sources/telegram.ts'
import { telegramThreadForMessage, type TelegramMessage } from '../src/sources/telegram-trigger.ts'
import { ANSWER_WINDOW_MS, FALLBACK, UNKNOWN_VERB } from '../src/app/answer.ts'
import { MUTATION_SCOPES } from '../src/app/token.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { stubTelegram } from './fixtures/telegram.ts'

const BOT = { id: '999', username: 'dsh_bot' }
const TOKEN = '123456:TEST-TOKEN'
/** The owner's direct chat with the bot. */
const CHAT = 7018897067, OWNER = '7018897067', STRANGER = '555444', LISTED_BOT = '424242'
/** The operator credential the deployment holds: without one `/pause` would be refused instead of acted on. */
const BOOTSTRAP_SECRET = Buffer.from('d'.repeat(32)).toString('base64url')
const BOOTSTRAP = { operator: 'zaebee', scopes: [...MUTATION_SCOPES], credential: `management-bootstrap-${BOOTSTRAP_SECRET}`, credentialFile: '' }
/**
 * The next date this file gives a message, already past every answer the chat got in earlier tests: a message inside the
 * answered window is not assessed, and one answered there does not become a Ticket.
 */
let dates = Math.floor(Date.now() / 1000) + 3600
let h: Host
let sent: { chat_id: string; text: string }[]
beforeEach(async () => {
  // The Telegram Bot API, answering every sendMessage with the id of the message it would create.
  sent = []
  stubTelegram(sent)
  // A working spy on the Engine, so the runtime's own passes still decide everything (a suite cannot replace one silently).
  // A spy that lets the Engine decide everything the runtime's passes consider, as the whole suite relies on (a suite cannot
  // replace one of the Engine's methods silently in vitest 4, so this observes rather than stubs).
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
  // `observe` mode: a direct message the owner writes is an explicit candidate, which the main Session alone accepts, so a work
  // request it takes is the Ticket path's and every other direct message is what `#354`'s fallback answers.
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
    telegram: { enabled: true, config: { chats: [], directMessages: true } } },
  policy: { ...settings.policy, sources: { ...settings.policy.sources,
    telegram: { allowed: [{ id: OWNER, name: 'Owner' }], bots: [{ id: LISTED_BOT, name: 'Helper bot' }] } } } })
})
afterEach(async () => {
  // Whatever this test answered, the next one asks after that window.
  dates = Math.max(dates, Math.floor(Date.now() / 1000) + ANSWER_WINDOW_MS / 1000 + 1)
  vi.unstubAllGlobals()
  // A failing assertion must not leave the fake clock of a test behind.
  vi.useRealTimers()
  await h.stop()
})
let messageId = 100
/** One Telegram direct message to the bot, as the Source receives it, dated when the test asks for it unless it passes `date`. */
function message(text: string, options: { from?: string; bot?: boolean; date?: number } = {}): Trigger {
  // Telegram dates a message in whole seconds, so each message is dated a second after the last.
  const message = { message_id: ++messageId, date: options.date ?? dates++, chat: { id: CHAT, type: 'private' },
    from: { id: Number(options.from ?? OWNER), is_bot: options.bot ?? false, first_name: 'Owner' }, text } as unknown as TelegramMessage
  return telegramTrigger(message, BOT, telegramThreadForMessage(message, () => undefined))!
}
/** The receipt a message's answer is queued and settled under. */
const receiptOf = (trigger: Trigger): string => key('answer', trigger.id)
/** The Decisions that decided `trigger`. */
const decisionsOf = (trigger: Trigger) => h.runtime.store.read.recentDecisions().filter(item => item.triggerIds.includes(trigger.id))
/** The receipt status a Decision recorded for `trigger`, or undefined while it recorded no answer. */
const answeredWith = (trigger: Trigger) => {
  const audit = decisionsOf(trigger).find(item => item.kind === 'answer')?.audit as { answer?: { receipt?: { status?: string } } } | undefined
  return audit?.answer?.receipt?.status
}
/**
 * The answer Decision the store holds for `trigger` *now*, which is the record the trail keeps: a settlement restates that
 * Decision, so an object read before it settles is not what the trail holds afterwards.
 */
const answerOf = (trigger: Trigger) => decisionsOf(trigger).filter(item => item.kind === 'answer').at(-1)!
/** The runtime's own passes, as a Source's arrival drives them: each one composes what the last queued. */
async function passes() {
  for (let pass = 0; pass < 3; pass++) {
    await h.runtime.idle()
    await new Promise(resolve => setTimeout(resolve, 20))
    h.runtime.engine.evaluateDue()
  }
}
/**
 * Route one message through the Source's intake and the runtime's passes, and drain every effect, until its answer settles at
 * `answered` when the test names one.
 */
async function intake(trigger: Trigger, answered?: 'sent' | 'throttled', delivered = false) {
  h.runtime.receive(trigger)
  await passes()
  await h.runtime.idle()
  if (answered) await vi.waitFor(() => expect(answeredWith(trigger) ?? 'pending').toBe(answered), { timeout: 3000 })
  // A work request's card is delivered to the main Session after a look at the Thread it came from, which takes a moment.
  if (delivered) await vi.waitFor(() => expect(h.candidates()).toContain(trigger.id), { timeout: 5000 })
  await h.runtime.idle()
}

/**
 * Drive one message and answer it as the runtime does: its card reaches the main Session, whose assessment of a message that
 * asks for no work is `ignore` — the silence `#354` ends.
 */
async function ignored(trigger: Trigger) {
  await intake(trigger, undefined, true)
  await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'nothing to do' })
  await h.runtime.idle()
}
/**
 * Do `work` with the clock moved past the chat's answering window, so its message is asked after the answer before it. A test
 * cannot wait thirty seconds, and the window reads the runtime's clock, which this moves as the runtime will see it.
 */
async function later<T>(work: () => Promise<T>): Promise<T> {
  // A whole window past the latest reading in the store, so the answers written meanwhile do not fade it back.
  const written = h.runtime.store.read.recentDecisions().map(item => Date.parse(item.at))
  vi.useFakeTimers({ toFake: ['Date'], now: Math.max(Date.now(), ...written) + ANSWER_WINDOW_MS + 1000 })
  try { return await work() } finally { vi.useRealTimers() }
}
/** Ask one message past the chat's answering window, and answer it as the main Session's assessment does, with an `ignore`. */
async function asked(trigger: Trigger) { await later(() => ignored(trigger)) }
/**
 * Ask one message far enough past every answer the trail holds that its chat's window cannot throttle it, and let the assessment
 * answer it as the main Session does. The message is dated, received and evaluated on the moved clock, because the window is read
 * where it arrives; only its delivery then runs on the real clock, which is where a settlement is watched.
 */
const askedPastWindow = async (text: string) => later(async () => {
  vi.setSystemTime(Math.max(Date.now(), ...h.runtime.store.read.recentDecisions().map(item => Date.parse(item.at))) + 2 * (ANSWER_WINDOW_MS + 1000))
  const trigger = message(text)
  h.runtime.receive(trigger)
  await passes()
  await h.runtime.idle()
  // A message the runtime takes for work is delivered to the main Session before the Eval answers it, and an Eval whose Triggers
  // that Session holds is dismissed as a follow-up with no Decision of its own — so the assessment is the one that decides nothing
  // to do here, and `#354`'s line is composed where that Decision is recorded.
  if (h.candidates().includes(trigger.id)) await h.route({ kind: 'ignore', trigger_id: trigger.id, reason: 'nothing to do' })
  await h.runtime.idle()
  return trigger
})

it('states both sentences verbatim, and the verbs one names only the verbs that exist', () => {
  expect(FALLBACK).toEqual({
    en: 'This runtime takes work as a Ticket from an issue or a direct instruction, and answers status questions; for a plan like '
      + 'this, open an issue with the goal and the acceptance, or ask for the status of a named Ticket.',
    ru: 'Этот рантайм берёт работу в виде тикета из issue или прямой инструкции и отвечает на вопросы о статусе; для такого '
      + 'плана заведите issue с целью и критериями приёмки или спросите статус названного тикета.',
    zh: '本运行时只把 issue 或直接指令中的工作作为 Ticket 处理，并回答状态问题；像这样的计划，请建一个写明目标和验收标准的 issue，或询问某个 Ticket 的状态。',
  })
  expect(UNKNOWN_VERB).toBe('I know /pause, /resume, /stop <ticket>, /stop all and /retry <ticket>, and /status for the runtime or '
    + '/status <ticket> for one Ticket; for anything else, write what you want done and I will take it as a Ticket.')
})


it('answers the owner\'s real message, a plan, with the generic sentence and starts no work', async () => {
  const asked = message('давай спланируем, что делать дальше')
  await ignored(asked)
  // The chat got the runtime's own voice, verbatim, in the language the owner wrote in.
  expect(sent.map(item => item.text)).toEqual([FALLBACK.ru])
  // The receipt settled: the Decision states what the chat got, the line and not a status card another settlement would write.
  await vi.waitFor(() => expect(answeredWith(asked)).toBe('sent'), { timeout: 3000 })
  const decision = answerOf(asked)
  expect(decision.kind).toBe('answer')
  expect(decision.reason[0]!.code).toBe('answeredFallback')
  expect((decision.audit as { answer: { text: string; report: unknown } }).answer.text).toBe(FALLBACK.ru)
  expect((decision.audit as { answer: { report: unknown } }).answer.report).toEqual({ fallback: 'message', language: 'ru', workStarted: false })
  // The Decision says which line answered the message and that no work was started; no Decision is an ignore alone, and no
  // Ticket exists.
  expect((decision.audit as { answer: { report: unknown } }).answer.report).toEqual({ fallback: 'message', language: 'ru', workStarted: false })
  // The answer stands beside the ignore the assessment decided for the same message, and settling its delivery restated that one
  // answer rather than recording a second: the message has one answer, which is the one its chat's window counts, and the
  // assessment's own reason is still readable beside it.
  const kinds = decisionsOf(asked).map(item => item.kind)
  expect(kinds.filter(kind => kind === 'answer')).toHaveLength(1)
  expect([...kinds].sort()).toEqual(['answer', 'ignore'])
  const ignore = decisionsOf(asked).find(item => item.kind === 'ignore')!
  expect(ignore.reason[0]!.code, 'the assessment\'s own reason is kept beside the answer').toBe('said')
  // The card reached the main Session, and the assessment of it became the answer: no Ticket exists.
  expect(h.candidates()).toContain(asked.id)
  expect(h.runtime.store.tickets.list()).toEqual([])
})

it('answers bare `/status` with the card, which `#354` had made the verbs line', { timeout: 60_000 }, async () => {
  // `/status` is this runtime's own question though it is no verb of `#350`'s, so an unknown slash command is no longer what it
  // reads as: the card answers it, as it did before the fallback line existed.
  const bare = message('/status')
  await later(() => intake(bare, 'sent'))
  expect(sent.at(-1)!.text).toContain('Runtime status')
  expect(sent.at(-1)!.text).not.toBe(UNKNOWN_VERB)
  expect((answerOf(bare).audit as { answer: { flavour: string } }).answer.flavour).toBe('status')
})

it('answers a question about a subject with the generic sentence, a question the card\'s recognition refuses by design', async () => {
  const marks = sent.length
  await asked(message('что сделано по спринту?'))
  expect(sent.slice(marks).map(item => item.text)).toEqual([FALLBACK.ru])
})

it('answers an unknown slash command with the verbs that exist', { timeout: 60_000 }, async () => {
  // The verbs line reads a `/command` this runtime does not know; a command addressed to another bot is that bot's message.
  const command = message('/costs')
  await later(() => intake(command))
  expect(sent.at(-1)!.text).toBe(UNKNOWN_VERB)
  expect((answerOf(command).audit as { answer: { report: unknown } }).answer.report).toEqual({ fallback: 'unknownCommand',
    language: 'en', workStarted: false })
  expect(decisionsOf(command).filter(item => item.kind === 'ignore')).toEqual([])
})

it('answers the owner\'s follow-up with the same sentence', async () => {
  const followup = message('ну что, какой следующий шаг по плану?')
  await ignored(followup)
  expect(sent.map(item => item.text)).toEqual([FALLBACK.ru])
  await vi.waitFor(() => expect(answeredWith(followup)).toBe('sent'), { timeout: 3000 })
  expect(answerOf(followup).reason[0]!.code).toBe('answeredFallback')
  expect((answerOf(followup).audit as { answer: { text: string } }).answer.text).toBe(FALLBACK.ru)
  expect(h.runtime.store.tickets.list()).toEqual([])
})

/**
 * The Policy's answering window, in seconds, stated as a deployment states it: each flavour of answer is measured against its
 * own window of this length. A test states the shortest the Policy allows, so its messages fall inside the window they mean to
 * sit in rather than waiting a whole one.
 */
const WINDOW = 1

it('sends nothing twice inside the answering window, and records the later message as throttled', { timeout: 60_000 }, async () => {
  // A message asked past the window is answered; one that follows inside it is not sent again.
  const answerLine = message('давай спланируем, что делать дальше')
  await asked(answerLine)
  const marks = sent.length
  const second = message('и что теперь?')
  await ignored(second)
  expect(sent.slice(marks), 'the chat got a second answer inside the window').toEqual([])
  expect(answerOf(second).reason[0]).toMatchObject({ code: 'answerThrottled', values: { window: '30' } })
  expect((answerOf(second).audit as { answer: { receipt: { status: string } } }).answer.receipt.status).toBe('throttled')
  // A throttled answer sent nothing, so it does not reset the window: the third message, dated inside the line's window rather
  // than past it, is throttled by the line too — the throttled answer is never the one its Decision names.
  const inWindow = Date.parse(answerOf(answerLine)!.at) / 1000 + 10
  const third = message('и что теперь опять?', { date: Math.floor(inWindow) })
  await later(async () => {
    vi.setSystemTime(new Date(Math.floor(inWindow) * 1000))
    await ignored(third)
  })
  expect(sent.slice(marks), 'the chat got a third answer inside the window').toEqual([])
  expect(answerOf(third).reason[0]).toMatchObject({ code: 'answerThrottled', values: { at: answerOf(answerLine)!.at } })
})

it('answers a status question inside a fallback line\'s window, and the line beside a card\'s (`#364`)', { timeout: 60_000 }, async () => {
  // The owner's own minute: a card inside the sentence's window is sent, and a sentence inside the card's is throttled by the
  // line before it, never by the card.
  const marks = sent.length
  const plan = message('давай спланируем, что делать дальше')
  await ignored(plan)
  expect(answerOf(plan).reason[0]!.code).toBe('answeredFallback')
  const question = message('что в работе сейчас?')
  await intake(question, 'sent')
  expect(sent.slice(marks).map(item => item.text)).toEqual([FALLBACK.ru, expect.stringContaining('Runtime status')])
  const card = answerOf(question)!
  expect((card.audit as { answer: { flavour: string } }).answer.flavour).toBe('status')
  expect((card.audit as { answer: { receipt: { status: string } } }).answer.receipt.status).toBe('sent')
  // A sentence inside the card's window is throttled by the sentence before it, and the card is not what it counted.
  const line = message('давай спланируем, что делать дальше')
  await ignored(line)
  expect(sent.slice(marks).map(item => item.text)).toEqual([FALLBACK.ru, expect.stringContaining('Runtime status')])
  expect(answerOf(line).reason[0]).toMatchObject({ code: 'answerThrottled', values: { at: answerOf(plan).at } })
})

it('answers the verbs line beside a sentence, and each flavour\'s own line is the one throttled (`#364`)', { timeout: 60_000 }, async () => {
  // A command is a room of its own: a `/help` no command is waiting for is answered with the verbs, and then kept to its own
  // window — one line. The sentence lies in the chat's room beside it, its window spent on the sentence alone.
  const verbs = message('/help')
  await later(() => intake(verbs))
  expect(sent.at(-1)!.text).toBe(UNKNOWN_VERB)
  expect(answerOf(verbs).reason[0]!.code).toBe('answeredFallback')
  const marks = sent.length
  // A command is a room of its own with its own window: a second `/help` inside the first line's window is the one throttled.
  const secondVerbs = message('/help')
  await intake(secondVerbs)
  await h.route({ kind: 'ignore', trigger_id: secondVerbs.id, reason: 'nothing to do' })
  await h.runtime.idle()
  expect(sent.slice(marks), 'a second verbs line inside its window').toEqual([])
  expect(answerOf(secondVerbs).reason[0]).toMatchObject({ code: 'answerThrottled', values: { at: answerOf(verbs).at } })
  // The chat beside it is another room: its card and its sentence are answered, and the sentence a second time is throttled by
  // the sentence, never by the verbs line.
  const question = message('что в работе сейчас?')
  await intake(question, 'sent')
  expect(sent.slice(marks).map(item => item.text)).toEqual([expect.stringContaining('Runtime status')])
  const line = message('давай спланируем, что делать дальше')
  await ignored(line)
  expect(sent.slice(marks).map(item => item.text)).toEqual([expect.stringContaining('Runtime status'), FALLBACK.ru])
  expect(answerOf(line).reason[0]!.code).toBe('answeredFallback')
  const repeat = message('и что теперь?')
  await ignored(repeat)
  expect(sent.slice(marks).map(item => item.text)).toEqual([expect.stringContaining('Runtime status'), FALLBACK.ru])
  expect(answerOf(repeat).reason[0]).toMatchObject({ code: 'answerThrottled', values: { at: answerOf(line).at } })
})

it('keeps a status question on the card and a work request a Ticket with no fallback', { timeout: 60_000 }, async () => {
  // A status question still gets the card from `#346`, and never the fallback.
  const question = message('что в работе сейчас?')
  await intake(question, 'sent')
  const answered = await settledAnswer(question)
  expect(sent.map(item => item.text)).toHaveLength(1)
  expect(sent[0]!.text).toContain('Runtime status')
  expect(sent[0]!.text).not.toContain(FALLBACK.ru)
  // The card was answered and settled as the card: its Decision states the text the chat got, not a fallback line.
  expect([answered.reasonCode, answered.answer.text]).toEqual(['answeredStatus', sent[0]!.text])
  expect(decisionsOf(question).filter(item => item.kind !== 'answer'), 'the card needed no assessment').toEqual([])
  // A work request still becomes a Ticket and gets the runtime's own acknowledgement of it, and no fallback line of its own.
  // A work request inside the card's window is no answer of any flavour, so the card's window does not touch it.
  const request = message('please fix the typo in the README')
  await intake(request, undefined, true)
  expect(h.candidates()).toContain(request.id)
  expect(decisionsOf(request).filter(item => item.kind === 'answer')).toEqual([])
  const marks = sent.length
  await h.route({ kind: 'accept', trigger_id: request.id, title: 'Fix the README typo', worktree_name: 'fix-readme-typo',
    acknowledgement: 'On it: fixing the README typo.' })
  // `#365`: the runtime acknowledged the Ticket itself at accept, so that is the one line the chat reads — the worker's own
  // acknowledgement, queued with the accept, takes its place rather than adding a second.
  const ticket = decisionsOf(request).find(item => item.kind === 'accept')!.ticketId!
  await vi.waitFor(() => expect(sent.slice(marks).map(item => item.text))
    .toEqual([`Took ${ticket} · Fix the README typo. I will send the result here.`]), { timeout: 5000 })
  expect(decisionsOf(request).map(item => item.kind)).toContain('accept')
  // The work request's one `answer` Decision is the acknowledgement the runtime wrote; no fallback line answered it.
  const answers = decisionsOf(request).filter(item => item.kind === 'answer')
  expect(answers.map(item => (item.audit as { answer: { flavour: string } }).answer.flavour)).toEqual(['accepted'])
})

it('acts on a command, which never gets the fallback, even inside the window of an answer', { timeout: 60_000 }, async () => {
  // An answer to a message just before opens the chat's window.
  await asked(message('давай спланируем, что делать дальше'))
  const pause = message('/pause')
  const marks = sent.length
  await intake(pause)
  await vi.waitFor(() => expect(h.runtime.outbox.status(`chat-command-${pause.id}`)).toBe('sent'), { timeout: 3000 })
  // The command acted, and its reply is the runtime's own line, not the fallback that a throttle would have recorded instead.
  expect(h.runtime.store.settings().paused).toBe(true)
  expect(sent.slice(marks)).toHaveLength(1)
  expect(sent.slice(marks)[0]!.text).toMatch(/^Paused by Owner/)
  expect(decisionsOf(pause).map(item => item.kind)).toEqual(['operate'])
})

it('gives a stranger silence and no reply record, and never answers a bot', async () => {
  for (const [label, from] of [['a stranger', message('давай спланируем, что делать дальше', { from: STRANGER })],
    ['a bot on the bot list', message('/help', { from: LISTED_BOT, bot: true })]] as const) {
    await intake(from)
    expect(sent, `${label} got an answer`).toEqual([])
    expect(h.runtime.store.receipts.get(receiptOf(from)), `a receipt was queued for ${label}`).toBeUndefined()
    expect(decisionsOf(from).filter(item => item.kind === 'answer'), `${label} got a fallback`).toEqual([])
  }
})

/**
 * How the store reads a Decision's reason back: an object, `{ code, values }`, where the Engine recorded the object; a plain
 * string where a score kept one. `values` and `code` read both without guessing.
 */
const values = (reason: unknown): Record<string, string> =>
  reason !== null && typeof reason === 'object' && 'values' in reason ? (reason as { values: Record<string, string> }).values : {}
/** A reason object's code, or undefined for a reason stored as plain text. */
const code = (reason: unknown): string | undefined => reason !== null && typeof reason === 'object' && 'code' in reason
  ? String((reason as { code: string }).code) : undefined
/**
 * The answer the trail holds for `trigger` once its delivery settled, read from the store at that moment: the Decision, its
 * text, its report and its reason. A settlement restates the Decision that answered the message — the same id, with the
 * receipt's state — so this waits for that restatement and reads it, never the object a test captured before it.
 */
async function settledAnswer(trigger: Trigger) {
  const receipt = receiptOf(trigger)
  // The one record an answer keeps, oldest first: a settlement restates it, while a Decision that names the same receipt and is
  // recorded later is another answer's (an assessment's ignore beside it, which keeps that receipt too).
  const records = () => decisionsOf(trigger).filter(item => (item.audit as { answer?: { receipt?: { id?: string } } } | undefined)
    ?.answer?.receipt?.id === receipt).reverse()
  // Settled: the answer's records now state the receipt as it left `pending`, rather than as it was queued.
  const status = () => {
    const answered = records().map(item => (item.audit as { answer?: { receipt?: { status?: string } } } | undefined)?.answer?.receipt?.status)
    return answered.includes('sent') ? 'sent' : answered.includes('failed') ? 'failed' : 'pending'
  }
  await vi.waitFor(() => expect(status()).not.toBe('pending'), { timeout: 3000 })
  await h.runtime.idle()
  const decision = records().at(-1)!
  return { decision, answer: (decision.audit as { answer: { text: string; report: unknown } }).answer, reason: decision.reason[0]!,
    reasonCode: code(decision.reason[0]) }
}

it('settles every answer as what it sent: the card, the fallback line, and the verbs, never one as another', { timeout: 120_000 }, async () => {
  /**
   * One message, answered at the clock its chat reads and then settled: it is dated and received past the window every earlier
   * record left, and its Eval starts on that same clock, because the window is read where the message arrives. Only the delivery
   * then runs on the real clock; the receipt is watched there and the settled record read from the store.
   */

  // A status question: the settled Decision states the card it sent, with the receipt's state. It is asked before any fallback,
  // because a chat that got the card inside its window is sent nothing else: the chat is one, across this whole file.
  const card = await settledAnswer(await askedPastWindow('что в работе сейчас?'))
  expect(card.answer.text).toContain('Runtime status')
  expect([values(card.reason).state, card.reasonCode]).toEqual(['sent', 'answeredStatus'])
})

it('settles a fallback line, a verbs line and a gone chat as what they sent, never as a card', { timeout: 120_000 }, async () => {
  // The same moved clock, for messages that are all fallbacks: dated and received past the window, their Eval started on it.
  // A fallback line: settled, it is still the line, never the card a settlement would compose now. (A message built at this
  // clock carries its date; the clock itself only has to be past the chat's answer for it to be answered.)
  const line = await settledAnswer(await askedPastWindow('давай спланируем, что делать дальше'))
  expect(line.answer.text).toBe(FALLBACK.ru)
  expect(line.answer.text).not.toContain('Runtime status')
  expect(line.answer.report).toEqual({ fallback: 'message', language: 'ru', workStarted: false })
  expect([line.reasonCode, values(line.reason).state]).toEqual(['answeredFallback', 'sent'])

  // An unknown slash command: its own line, settled too.
  const verbs = await settledAnswer(await askedPastWindow('/costs'))
  expect(verbs.answer.text).toBe(UNKNOWN_VERB)
  expect(verbs.answer.text).not.toContain('Runtime status')
  expect([verbs.reasonCode, values(verbs.reason).state]).toEqual(['answeredFallback', 'sent'])

  // A fallback line whose chat can never receive it: failed, and still the line that was meant for the chat.
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }), { status: 403 })))
  const failed = await settledAnswer(await askedPastWindow('хмм, интересно'))
  expect(failed.answer.text).toBe(FALLBACK.ru)
  expect(failed.answer.text).not.toContain('Runtime status')
  expect(failed.reasonCode).toBe('fallbackGone')
  expect(values(failed.reason).reason).toBe('the conversation can never receive it')
})

it('answers a chat with nothing to act on in its own language, and in English for anything else', { timeout: 60_000 }, async () => {
  const marks = sent.length
  await asked(message('hmm, interesting'))
  expect(sent.slice(marks).map(item => item.text)).toEqual([FALLBACK.en])
})
