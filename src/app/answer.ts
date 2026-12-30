/**
 * A direct status question in a chat, answered from the runtime's own state (`#346`).
 *
 * A chat message an allowed sender addresses to the instance, asking what is running right now, used to end as an `ignore`
 * whose reason claimed an answer nobody sent: a Decision that starts no Ticket creates no Outbox message, and the Outbox is
 * the only path to a Channel. This module supplies that missing answer. The question is recognised here, in code and without a
 * model; the card's figures are read from the Store; and the text goes out through the Source's own Channel, whose receipt
 * the Decision keeps. A message that asks for work, names a subject, or reads as anything else is left to the assessment and
 * the Ticket path exactly as before.
 */
import { threadKey, WINDOW_MS, type ChannelRef, type Decision, type DecisionKind, type Outbox, type Repositories, type Thread, type Ticket, type Trigger } from '../core/index.ts'
import type { Settings } from '../policy.ts'

/**
 * Phrase lists of the languages a person writes a status question in. They are question matchers, not prose: a word here only
 * decides which question is answered, never what it says.
 */
// i18n-exempt: question matchers below this line until the end of LISTS.
const LISTS = {
  /** A phrase that asks what is running now: load, work in progress, the queue. */
  load: ['в работе', 'в работе?', 'работа', 'работает', 'работают', 'работаешь', 'работаете', 'делаешь', 'делаете', 'делает', 'дела',
    'занят', 'заняты', 'занято', 'загрузка', 'нагрузка', 'очередь', 'что в работе', 'что делаешь', 'что делаете', 'what is running',
    'what are you doing', 'what are we running', 'in progress', 'in flight', 'load', 'queue', 'busy', 'going on', "what's going on",
    'whats up', "what's up", 'happening', 'running'],
  /** A phrase that asks for the runtime's own state: its status, its health, whether it is alive. */
  state: ['статус', 'состояние', 'здоровье', 'живой', 'жив', 'жива', 'живо', 'живы', 'status', 'state', 'health', 'alive'],
  /** Words a question may leave out before it counts as a bare status question about the runtime. */
  filler: ['what', 'is', 'are', 'the', 'in', 'progress', 'right', 'now', 'currently', 'going', 'on', 'how', 'it', 'its', 'your', 'of',
    'a', 'an', 'my', 'current', 'today', 'short', 'quick', 'quickly', 'update', 'updates', 'situation', 'report', 'please', 'any', 'there',
    'whats', 'up', 'we', 'you', 'doing', 'makes', 'much', 'many', 'happens', 'happening', 'state', 'status', 'health', 'load', 'queue', 'running', 'busy', 'alive',
    'instance', 'runtime', 'orchestrator', 'superagent', 'dsh', 'agent', 'bot', 'whats', 'any', 'there', 'much', 'many',
    'что', 'как', 'где', 'какой', 'какая', 'какие', 'каков', 'какова', 'сейчас', 'теперь', 'у', 'тебя', 'вас', 'него', 'тут', 'здесь',
    'идёт', 'идет', 'в', 'по', 'на', 'статус', 'статусы', 'состояние', 'здоровье', 'загрузка', 'очередь', 'делаешь', 'делаете', 'делает',
    'дела', 'делах', 'деле', 'чем', 'занят', 'заняты', 'занято', 'жив', 'живой', 'работает', 'работают', 'работаешь', 'работаете', 'работа', 'работе',
    'там', 'всё', 'все', 'пожалуйста', 'оркестратор', 'рантайм', 'система', 'систему', 'системы', 'сервис', 'сервиса', 'агент', 'агента',
    'инстанс', 'инстанса', 'короче', 'кратко', 'и', 'или', 'подскажи', 'скажи', 'ответь', 'мне', 'нам', 'ты', 'вы', 'он', 'она', 'оно',
    'это', 'есть', 'имеется', 'нибудь', 'пож', 'плиз', 'интересно', 'ну', 'так', 'а', 'же', 'ли', 'бы', 'уже', 'более', 'менее'],
  /** The runtime by name, which a question may name instead of addressing it. */
  runtime: ['runtime', 'orchestrator', 'superagent', 'сверхразум', 'dsh', 'agent', 'bot', 'агент', 'агенту', 'агентом', 'оркестратору',
    'оркестратора', 'оркестратором', 'сервис', 'сервиса', 'система', 'системы', 'инстанс', 'инстанса', 'рантайм', 'рантайма'],
  /** Words that ask for work, which leave the message to the Ticket path. */
  work: ['сделай', 'сделайте', 'сделать', 'добавь', 'добавьте', 'добавить', 'исправь', 'исправьте', 'исправить', 'почини', 'почините',
    'починить', 'реализуй', 'реализуйте', 'реализовать', 'напиши', 'напишите', 'написать', 'обнови', 'обновите', 'обновить', 'убери',
    'уберите', 'убрать', 'переведи', 'переведите', 'перевести', 'поменяй', 'поменяйте', 'поменять', 'измени', 'измените', 'изменить',
    'запусти', 'запустите', 'запустить', 'останови', 'остановите', 'остановить', 'проверь', 'проверьте', 'проверить', 'задеплой',
    'задеплойте', 'задеплоить', 'придумай', 'предложи', 'merge', 'fix', 'implement', 'add', 'create', 'make', 'change', 'update',
    'refactor', 'rewrite', 'write', 'open', 'review', 'deploy', 'restart', 'run', 'kill', 'stop', 'start', 'close', 'build', 'bump',
    'rename', 'remove', 'delete', 'move', 'send', 'post', 'commit', 'push', 'schedule', 'выпусти', 'собери', 'соберите'],
  /** Words that name a subject a question asks about, which is not the runtime's own state. */
  subject: ['pr', 'pull', 'request', 'issue', 'ticket', 'branch', 'repo', 'repository', 'deploy', 'deployment', 'ci', 'test', 'tests',
    'build', 'release', 'задач', 'задача', 'задачи', 'задачу', 'тикет', 'тикета', 'тикеты', 'pr', 'issue', 'ветк', 'репозитор',
    'деплой', 'деплоя', 'тест', 'тесты', 'сборк', 'релиз', 'релиза'],
} as const
// i18n-exempt: end
/** Lowercase words of `text`, without punctuation or symbols. */
export const words = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
/**
 * Whether `text` holds one of `list`: a multi-word phrase anywhere in it, or a single word that is one of its words or, for a
 * list word in Latin letters and four letters on, the beginning of one, so that "running" and "runs" both read as "run". A
 * Cyrillic word is matched whole: those matchers inflect by ending, not by beginning, and a Cyrillic stem would also catch every
 * word that merely starts the same ("в работе" would read out of "в работе над планом", which asks for work).
 */
const has = (text: string, list: readonly string[]): boolean => {
  const lowered = text.toLowerCase()
  const tokens = words(lowered)
  return list.some(phrase => phrase.includes(' ')
    ? new RegExp(`(?:^|[^\\p{L}\\p{N}])${phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^\\p{L}\\p{N}])`, 'u').test(lowered)
    : tokens.some(word => word === phrase || (phrase.length >= 4 && /^[a-z]+$/.test(phrase) && word.startsWith(phrase))))
}
/** Whether every word of `text` is one of `known` or begins one of them, as `has` reads a list. */
const allKnown = (text: string, known: readonly string[]): boolean =>
  words(text).every(word => known.includes(word) || known.some(entry => entry.length >= 4 && /^[a-z]+$/.test(entry) && word.startsWith(entry)))
/** Whether `text` is the status command itself, `/status`: the runtime's card, whichever command word a Source prefixes it with. */
export const statusCommand = (text: string): boolean => /^\s*\/status(?:@[\w]+)?\s*$/iu.test(text)
/**
 * Whether `text` asks the runtime itself for its current state. It needs a word of the load or state lists, must leave out
 * words that ask for work or name a subject ("status of #346", "статус PR 123"), and may use only those and the filler words:
 * anything else ("что с источником Telegram?", "what about the deploy?") asks about a subject rather than the runtime. The
 * `/status` command is the question spelled as a command, and asks it without the lists' words.
 */
export function asksStatus(text: string): boolean {
  if (statusCommand(text)) return true
  const named = has(text, LISTS.load) || has(text, LISTS.state)
  if (!named) return false
  if (has(text, LISTS.work) || has(text, LISTS.subject)) return false
  if (/\p{N}{3,}|[#@]/u.test(text)) return false
  const known: readonly string[] = [...LISTS.load, ...LISTS.state, ...LISTS.filler]
  return allKnown(text, known)
}
/** Whether the message names the runtime, so its question needs no addressee to be about the runtime. */
export const addressesRuntime = (text: string): boolean => has(text, LISTS.runtime)

/**
 * The card the runtime composes for a status question: load, the open Tickets with their age, whether processing is paused,
 * the health of the parts, and the last error. Every figure is read from the Store; none is a model's guess.
 */
export interface StatusCard {
  /** The text delivered to the chat, cut to `MAX_ANSWER_CHARS`. */
  text: string
  /** The same facts for the Decision's audit: what was answered, and from what. */
  report: Record<string, unknown>
}
/** The most a card keeps of the whole text; longer cards are cut, never split. */
const MAX_ANSWER_CHARS = 3800, TITLE_CHARS = 80, MAX_TICKETS = 8
/** What composing an answer reads: the Store's open Tickets, the Settings, the health entries and the clock. */
export interface AnswerSource {
  open(): Ticket[]
  settings(): Pick<Settings, 'paused' | 'executor'>
  health(): Readonly<Record<string, { state: string; detail: string }>>
  now(): string
}
/** A Ticket's age in coarse units, as a card reads it. */
export function age(ms: number): string {
  if (ms < 60_000) return 'under a minute'
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} min`
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} h`
  return `${Math.floor(ms / 86_400_000)} d`
}
/** Whether a Ticket's latest Assignment runs, which a card calls working. */
const working = (ticket: Ticket): boolean => ticket.assignments.at(-1)?.state === 'running'
/** Whether a Ticket's latest Assignment waits to start, which a card calls queued. */
const queued = (ticket: Ticket): boolean => ticket.assignments.at(-1)?.state === 'pending'

/**
 * Compose the card of `source`'s current state. The card is in English, which the decision trail and the Logs read; the
 * `framing` line says so in the question's own language, so a person asking in another language is not left with a card
 * they cannot read.
 */
export function statusCard(source: AnswerSource): StatusCard {
  const now = Date.parse(source.now())
  const settings = source.settings()
  const tickets = source.open()
  const busy = tickets.filter(working), waiting = tickets.filter(queued)
  const maxWorkers = settings.executor.maxWorkers, paused = settings.paused
  const lines = ['Runtime status', '',
    `State: ${paused ? 'paused, so new work waits' : 'running'}`,
    `Load: ${busy.length} running, ${waiting.length} queued, ${maxWorkers} workers at most${busy.length ? '' : ' — nothing runs right now'}`]
  if (tickets.length) {
    lines.push('', `Open Tickets (${tickets.length}):`)
    for (const ticket of tickets.slice(0, MAX_TICKETS)) {
      const title = ticket.title.length > TITLE_CHARS ? `${ticket.title.slice(0, TITLE_CHARS).slice(0, -1)}…` : ticket.title
      const opened = Date.parse(ticket.createdAt)
      const for_ = Number.isFinite(opened) ? age(Math.max(0, now - opened)) : 'unknown'
      const state = working(ticket) ? 'running' : queued(ticket) ? 'queued' : 'idle'
      lines.push(`- ${ticket.id} ${title} (${state}, open for ${for_})`)
    }
    if (tickets.length > MAX_TICKETS) lines.push(`- and ${tickets.length - MAX_TICKETS} more`)
  } else lines.push('', 'No open Tickets.')
  const health = source.health()
  const entries = Object.entries(health).filter(([, entry]) => entry !== undefined)
  const failing = entries.filter(([, entry]) => entry!.state === 'error')
  const pausedParts = entries.filter(([, entry]) => entry!.state === 'paused')
  lines.push('', `Health: ${entries.length} parts reporting, ${failing.length} failing, ${pausedParts.length} paused`)
  for (const [name, entry] of failing.slice(0, 3)) lines.push(`- failing: ${name}: ${entry!.detail}`)
  lines.push(`Last error: ${failing.length ? failing[0]![1]!.detail : 'none reported'}`)
  const text = lines.join('\n')
  return { text: text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS - 1)}…` : text,
    report: { paused, running: busy.length, queued: waiting.length, open: tickets.length, maxWorkers, failing: failing.map(([name]) => name),
      lastError: failing.length ? failing[0]![1]!.detail : null, tickets: tickets.slice(0, MAX_TICKETS).map(ticket => ticket.id) } }
}
/** The sentence after a card, per language, saying what language the data above is in. */
export const FRAMING = {
  en: 'The status above is the runtime\'s own record, read at the time of the answer; no work was started.',
  // i18n-exempt: this sentence is written in the language it names.
  ru: 'Сводка выше — это собственные данные рантайма на момент ответа; работа по этому вопросу не запускалась (данные по-английски).',
  zh: '以上状态是运行时自身的记录，读取于回答之时；本次未启动任何工作（数据为英文）。',
} as const
/** The languages a question may be answered in, and the one every other question gets. */
export type AnswerLanguage = keyof typeof FRAMING
/** The language `text` was written in, among the ones a card is framed in, or English. */
export function languageOf(text: string): AnswerLanguage {
  return /[\u3400-\u4dbf\u4e00-\u9fff]/u.test(text) ? 'zh' : /[\u0400-\u04ff]/u.test(text) ? 'ru' : 'en'
}
/** The whole answer to a status question: the card in English and the framing line in the question's language. */
export function answerText(card: StatusCard, lang: AnswerLanguage): string { return `${card.text}\n\n${FRAMING[lang]}` }

/**
 * What a direct message from an admitted sender gets when it is neither a command, a status question, nor a request the Ticket
 * path takes (`#354`): one fixed sentence, in the language the message was written in, that says what this runtime does with a
 * message and what would make it act, so a person learns the interface from the chat instead of from silence. It is standing
 * text on purpose — no model composes it, and nothing in it depends on the message or on the Store — and `tests/no-silence.spec.ts`
 * asserts it verbatim, so an edit to the runtime's voice is a deliberate change to that test.
 */
export const FALLBACK: Readonly<Record<AnswerLanguage, string>> = {
  en: 'This runtime takes work as a Ticket from an issue or a direct instruction, and answers status questions; for a plan like '
    + 'this, open an issue with the goal and the acceptance, or ask for the status of a named Ticket.',
  // i18n-exempt: this sentence is written in the language it names.
  ru: 'Этот рантайм берёт работу в виде тикета из issue или прямой инструкции и отвечает на вопросы о статусе; для такого '
    + 'плана заведите issue с целью и критериями приёмки или спросите статус названного тикета.',
  zh: '本运行时只把 issue 或直接指令中的工作作为 Ticket 处理，并回答状态问题；像这样的计划，请建一个写明目标和验收标准的 issue，或询问某个 Ticket 的状态。',
}
/**
 * The sentence a person who typed a slash command this runtime does not know gets (`#354`): the verbs that exist, and the two
 * ways to make the runtime act, in one line. Standing text like `FALLBACK`, asserted verbatim by the same test.
 */
export const UNKNOWN_VERB = 'I know /pause, /resume, /stop <ticket>, /stop all and /retry <ticket>, and /status for the runtime or '
  + '/status <ticket> for one Ticket; for anything else, write what you want done and I will take it as a Ticket.'
/** The fallback line a message written in `text`'s language gets. */
export const fallbackText = (text: string): string => FALLBACK[languageOf(text)]

/**
 * What a message that starts a Ticket is acknowledged with (`#365`), in the language the message was written in: the Ticket's
 * id and its title as the Ticket has it, and where the result will come. It is standing text like `FALLBACK` — no model composes
 * it, and nothing in it depends on the Store — and it says what the runtime took, never that it will succeed. The `ticket` and
 * `title` are the whole line's data; the rest is fixed, so `tests/accepted.spec.ts` asserts each language's shape verbatim.
 */
export const ACCEPTED = {
  en: (ticket: string, title: string) => `Took ${ticket} · ${title}. I will send the result here.`,
  // i18n-exempt: this sentence is written in the language it names.
  ru: (ticket: string, title: string) => `Взял: ${ticket} · ${title}. Ответ пришлю сюда, когда будет результат.`,
  zh: (ticket: string, title: string) => `已接下 ${ticket} · ${title}，有结果就发到这里。`,
} as const
/** The acknowledgement line a message written in `text`'s language gets for the Ticket `ticket` its title names. */
export const acceptedText = (text: string, ticket: string, title: string): string => ACCEPTED[languageOf(text)](ticket, title)
/** The language an acknowledgement line is written in, for its Decision's report: the one the message was written in. */
export const acceptedLanguage = (text: string): AnswerLanguage => languageOf(text)

/**
 * Whether the Trigger is a direct message whose chat its answers are composed per, and whose Thread is the whole chat: a
 * Telegram direct message's Thread ends with that message, so the next question opens another; a Source whose Thread holds its
 * messages, such as GitHub's, is not, and a group is not either.
 */
export const windowed = (trigger: Trigger): boolean => direct(trigger) && trigger.threads[0]?.id.split(':').length === 2
/** Whether the Trigger is a direct message to the runtime, by the Source's own record of it on the Channel `#350` reads too. */
const direct = (trigger: Trigger): boolean => trigger.channel?.address.direct === 'true'
/**
 * The chat an answer is recorded on and counted per, when its Source keeps one Thread per chat: a Telegram Thread names its chat
 * as `<chatId>:<topic or root message>`, and the chat is where the answering window of each flavour is measured.
 */
export const chatThread = (trigger: Trigger): Thread => {
  const ref = trigger.threads[0]!
  const id = windowed(trigger) ? ref.id.split(':')[0]! : ref.id
  return { key: threadKey({ source: ref.source, id }), ref: { source: ref.source, id }, createdAt: trigger.at, subscriptions: [], correlated: [],
    pending: [], meta: {} }
}
/** Where an answer to `trigger` goes: the Channel it came from, where the Source recorded one. */
export const answerChannel = (trigger: Trigger): ChannelRef | undefined => trigger.channel
/** The Thread whose answering windows this answer shares, keyed as a Thread is. */
export const answerThread = (thread: Thread): string => threadKey(thread.ref)
/**
 * How long one chat goes without a second answer of the same flavour after one was composed (`#364`): the runtime's own default,
 * which a deployment states as the Policy's `limits.answerWindowSeconds`. It is one window per flavour, not one per chat — a
 * fallback line that says nothing about the runtime must not silence the card a question after it asks for.
 */
export const ANSWER_WINDOW_MS = WINDOW_MS
/**
 * The window a chat's answers are measured against, in milliseconds: the seconds the Policy states, and the runtime's own
 * default where it states none.
 */
export const answerWindow = (seconds?: number): number => (seconds ?? ANSWER_WINDOW_MS / 1000) * 1000
/**
 * Send the answer a Decision already records, under the receipt it was recorded with: the line goes to the Channel of the
 * message the answer replied to, as the assessor's own answers are queued. A runtime that acknowledges a chat's Ticket
 * (`#365`) sends that line once the accept that recorded it is committed, and sends nothing for one whose accept was refused.
 */
export function sendAnswer(host: { outbox: Pick<Outbox, 'send'>; triggers: Pick<Repositories['triggers'], 'get'> },
  decision: Decision, receipt: string): void {
  const trigger = decision.triggerIds[0] ? host.triggers.get(decision.triggerIds[0]) : undefined
  const text = (decision.audit?.answer as { text?: unknown } | undefined)?.text
  if (!trigger?.channel || typeof text !== 'string') return
  host.outbox.send({ id: receipt, channel: trigger.channel, text, kind: 'answer', decisionId: decision.id })
}
/** What a chat gets in place of an answer its conversation can never receive. */
export const UNDELIVERED = 'This conversation can no longer receive my answers, so the status question could not be answered here.'
/**
 * The undelivered line, written under an answer's delivery slot when its chat can never receive the answer: it replaces the
 * answer in the same slot, so the chat learns why nothing more is coming instead of the runtime going silent.
 */
export function undeliveredMessage(receipt: { id: string; channel: ChannelRef }, decisionId: string):
  { id: string; channel: ChannelRef; text: string; kind: 'answer'; decisionId: string; undelivered: true } {
  return { id: receipt.id, channel: receipt.channel, text: UNDELIVERED, kind: 'answer', decisionId, undelivered: true }
}
