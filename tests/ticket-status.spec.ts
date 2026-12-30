/**
 * `/status <ref>`, and a message that names one Ticket (`#359`): the reply is the same standing line every time, read from the
 * Store, and the reference is resolved in code and never guessed. Each of the four resolution orders has its test, the two
 * refusals answer with what they know and create no state, and a reference the runtime cannot resolve to one Ticket answers
 * with the candidates rather than a pick.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Commands } from '../src/infra/commands.ts'
import { key, threadKey, type ReportState, type Ticket, type Trigger } from '../src/core/index.ts'
import { telegramKind, telegramTrigger } from '../src/sources/telegram.ts'
import { telegramThreadForMessage, type TelegramMessage } from '../src/sources/telegram-trigger.ts'
import { asksStatus } from '../src/app/answer.ts'
import { resolveTicket, statusRef, ticketAnswer } from '../src/app/ticket-status.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

const BOT = { id: '999', username: 'dsh_bot' }
const TOKEN = '123456:TEST-TOKEN'
const CHAT = 7018897067, OWNER = '7018897067', STRANGER = '555444'
let h: Host
let sent: { chat_id: string; text: string }[]
beforeEach(async () => {
  sent = []
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/sendMessage')) {
      const payload = JSON.parse(String(init?.body ?? '{}')) as { chat_id?: string; text?: string }
      sent.push({ chat_id: String(payload.chat_id ?? ''), text: payload.text ?? '' })
      return new Response(JSON.stringify({ ok: true, result: { message_id: 9000 + sent.length } }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 })
  }))
  h = await startRuntime(undefined, undefined, undefined)
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('')
  vi.spyOn(Commands.prototype, 'credential').mockImplementation(async (name: string) => name === 'TELEGRAM_BOT_TOKEN' ? TOKEN : undefined)
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' } : {
    default_branch: 'master', permissions: { push: true } })
  h.runtime.sources.register(telegramKind)
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, telegram: { enabled: true, config: { chats: [], directMessages: true } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, telegram: { allowed: [{ id: OWNER, name: 'Owner' }] } } } })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  await h.stop()
})
let messageId = 100
/** The owner's direct message to the bot, as the Source receives it. */
function message(text: string, from = OWNER): Trigger {
  const record = { message_id: ++messageId, date: Math.floor(Date.now() / 1000) + messageId, chat: { id: CHAT, type: 'private' },
    from: { id: Number(from), is_bot: false, first_name: 'Sender' }, text } as unknown as TelegramMessage
  return telegramTrigger(record, BOT, telegramThreadForMessage(record, () => undefined))!
}
/** The Decisions recorded for `trigger`, oldest first. */
const decisionsOf = (trigger: Trigger) => h.runtime.store.read.recentDecisions().filter(item => item.triggerIds.includes(trigger.id))
/** Every Decision the trail holds, as the tests read them: a question's own Decisions are those that carry its Trigger. */
const trail = () => h.runtime.store.read.recentDecisions()
/**
 * Route one message through the Source's intake and the runtime's passes, until `until` holds, and let what it recorded settle.
 */
async function intake(trigger: Trigger, until: () => boolean = () => decisionsOf(trigger).length > 0) {
  h.runtime.receive(trigger)
  for (let round = 0; round < 60; round++) {
    h.runtime.passes.request()
    await h.runtime.idle()
    if (until()) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  await h.runtime.idle()
}
/**
 * Receive `trigger` in a chat whose last answer is older than the window: the chat's window is read from the runtime's clock, so
 * the clock moves past every record the trail holds — and past one written a moment after it — rather than the test waiting.
 */
async function later(trigger: Trigger, timeout = 5000) {
  vi.setSystemTime(Math.max(Date.now(), ...trail().map(item => Date.parse(item.at))) + 2 * 31_000)
  trigger.at = new Date(Date.now()).toISOString()
  await intake(trigger)
  // A settlement a moment after the answer reads the clock; one window past it leaves the next answer room to be sent.
  vi.setSystemTime(Date.now() + 2 * 31_000)
  await vi.waitFor(() => expect(h.runtime.outbox.status(key('answer', trigger.id))).toBe('sent'), { timeout }).catch(() => undefined)
  await h.runtime.idle()
}
/**
 * Ask one question from an old answer, and return the single line its chat got, its Trigger and its `answer` Decision: a
 * question is answered once, and a second line would be the chat's silence or a duplicate reached through another path.
 */
async function asked(text: string, from = OWNER, timeout = 5000) {
  const marks = sent.length
  const trigger = message(text, from)
  await later(trigger)
  // The answer's receipt settles once the chat has it, which says the line left through the Source's own Channel.
  await vi.waitFor(() => expect(h.runtime.outbox.status(key('answer', trigger.id))).toBe('sent'), { timeout: 5000 }).catch(() => undefined)
  const lines = sent.slice(marks).map(item => item.text)
  expect(lines, `${text}: one answer`).toHaveLength(1)
  const decision = decisionsOf(trigger).find(item => item.kind === 'answer')!
  expect(decision, `${text} was answered`).toBeDefined()
  return { trigger, text: lines[0]!, decision }
}
/** The id a fixture Ticket is stored under, from the short stem that names it in a test. */
const id = (stem: string) => stem.padEnd(32, '0')
/** What the Decision's audit kept of the answer: its flavour, text, report and receipt. */
const answerAudit = (decision: { audit?: Record<string, unknown> }) =>
  decision.audit?.answer as { flavour: string; text: string; report: Record<string, unknown>; receipt: { status: string } }
/** Every Ticket the store holds, and the Decisions it recorded, as a value a test compares across a question. */
const tickets = () => JSON.stringify(h.runtime.store.tickets.list())
/** A Ticket as the Store shapes it: enough of one for a reference to name and a line to read. */
function ticket(stem: string, title: string, options: { follows?: string[]; ended?: boolean; report?: ReportState } = {}): Ticket {
  const id = stem.padEnd(32, '0')
  return { id, title, decisionId: `decision-${id}`, mandate: { strength: 'explicit' } as Ticket['mandate'], channels: [],
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z', origin: { triggerId: `origin-${id}`, triggerIds: [`origin-${id}`] }, inputs: [], undelivered: [],
    assignments: [{ id: `assignment-${id}`, state: 'running', createdAt: '2026-12-30T00:00:00.000Z', startedAt: '2026-12-30T00:00:00.000Z',
      ...options.report ? { report: { state: options.report, summary: 'PR #12 is ready for review', at: '2026-12-30T00:05:00.000Z' } } : {} }],
    ...options.follows ? { follows: options.follows.map(thread => ({ thread, own: true })) } : {},
    ...options.ended ? { ended: { at: '2026-12-30T00:10:00.000Z', by: 'human' as const, outcome: 'stopped' as const } } : {} }
}
/** The same Ticket with an origin issue and a pull request, as one accepted from an issue and then following its PR carries. */
const withPull = (ticket: Ticket, issue: string, pull: string): Ticket => ({ ...ticket, follows: [{ thread: issue, own: true }, { thread: pull, own: true }] })
/** One Ticket that carries issue `#346` in `widgets` and follows its pull request, and another that carries `#346` in `gadgets`. */
const CARRIER_ONE = withPull(ticket('aaa111', 'Fix the login button'), 'github:acme/widgets#346', 'github:acme/widgets#350')
const CARRIER_TWO = withPull(ticket('bbb222', 'Add a retry line'), 'github:acme/gadgets#346', 'github:acme/gadgets#351')
/** The Tickets a resolution test names: four plain objects, which `resolveTicket` reads without a Store. */
const TICKETS = {
  first: CARRIER_ONE,
  second: CARRIER_TWO,
  third: ticket('ccc333', 'Fix the settings page', { follows: ['github:acme/widgets#77'], report: 'ready' }),
  ended: ticket('ddd444', 'Fix the old header', { follows: ['github:acme/widgets#12'], ended: true }),
}
/** The two Tickets that carry issue `#346`, one in each repository, seeded into the Store a chat question reads. */
const CARRIERS = [CARRIER_ONE, CARRIER_TWO]

it('reads `/status <ref>` and the one reference a message names, and a bare `/status` as the card', () => {
  expect(statusRef('/status dsh-superagent-prototype#346')).toEqual({ ref: 'dsh-superagent-prototype#346' })
  expect(statusRef('/status #346')).toEqual({ ref: '#346' })
  expect(statusRef('/status aaa111')).toEqual({ ref: 'aaa111' })
  expect(statusRef('/status@dsh_bot #346')).toEqual({ ref: '#346' })
  // Bare `/status`, and a `/status` the runtime cannot read as one reference, are no question about a Ticket.
  expect(statusRef('/status')).toEqual({})
  expect(statusRef('  /status  ')).toEqual({})
  expect(statusRef('/status #346 #347')).toEqual({ unknown: '#346 #347' })
  // A message names one reference, and only one (the one a word before it may qualify).
  expect(statusRef('what about dsh-superagent-prototype#346?')).toEqual({ ref: 'dsh-superagent-prototype#346' })
  expect(statusRef('#346')).toEqual({ ref: '#346' })
  expect(statusRef('#346 and #347')).toEqual({})
  expect(statusRef('#346 is failing')).toEqual({ ref: '#346' })
  expect(statusRef('please fix the README, see #346')).toEqual({ ref: '#346' })
  expect(statusRef('no reference here')).toEqual({})
  // The card's question is `/status` itself; a reference gives it another answer, and never the runtime's card.
  expect(asksStatus('/status')).toBe(true)
  expect(asksStatus('/status@dsh_bot')).toBe(true)
  expect(asksStatus('/status #346')).toBe(false)
})

it('resolves a Ticket id, or an unambiguous prefix of one, before any number or word', () => {
  const all = Object.values(TICKETS)
  expect(resolveTicket(all, 'ccc333').standing?.ticket).toBe(id('ccc333'))
  expect(resolveTicket(all, 'CCC33').standing?.ticket).toBe(id('ccc333'))
  // A prefix that names several is no resolution: the candidates are the answer.
  const shared: Ticket[] = [ticket('ab' + '1000', 'One'), ticket('ab' + '1001', 'Two')]
  expect(resolveTicket(shared, 'ab' + '1').standing).toBeUndefined()
  expect(resolveTicket(shared, 'ab' + '1').candidates.map(candidate => candidate.ticket)).toEqual([id('ab1000'), id('ab1001')])
  // The id is read first, so a word that looks like one never falls through to a title.
  expect(resolveTicket([{ ...ticket('aaaaaa', 'abcdef'), id: 'abcdef' }], 'abcdef').standing?.ticket).toBe('abcdef')
})

it('resolves `<repo>#<number>` by the repository short name, and refuses an unknown one with the names that exist', () => {
  const all = Object.values(TICKETS)
  expect(resolveTicket(all, 'widgets#346').standing?.ticket).toBe(id('aaa111'))
  expect(resolveTicket(all, 'gadgets#346').standing?.ticket).toBe(id('bbb222'))
  expect(resolveTicket(all, 'WIDGETS#77').standing?.ticket).toBe(id('ccc333'))
  expect(resolveTicket(all, 'widgets#999').refusal).toEqual({ refusal: 'unknown', what: 'widgets#999' })
  // A short name the runtime does not know is refused with the names that exist, never searched for.
  expect(resolveTicket(all, 'mobile#346')).toEqual({ candidates: [], refusal: { refusal: 'unknown-repository', what: 'mobile',
    known: ['gadgets', 'widgets'] } })
  expect(ticketAnswer(resolveTicket(all, 'mobile#346'), 'mobile#346').text)
    .toContain('No repository “mobile” is known to this runtime; it knows gadgets, widgets.')
})

it('resolves a bare number only when exactly one Ticket has it, and answers with the candidates otherwise', () => {
  const all = Object.values(TICKETS)
  expect(resolveTicket(all, '#77').standing?.ticket).toBe(id('ccc333'))
  expect(resolveTicket(all, '#346').standing).toBeUndefined()
  expect(resolveTicket(all, '#346').candidates.map(candidate => [candidate.ticket]))
    .toEqual([[id('aaa111')], [id('bbb222')]])
  expect(resolveTicket(all, '#999').candidates).toEqual([])
})

it('resolves a word of a title only when exactly one live Ticket matches, and answers with the candidates otherwise', () => {
  const all = Object.values(TICKETS)
  expect(resolveTicket(all, 'button').standing?.ticket).toBe(id('aaa111'))
  expect(resolveTicket(all, 'FIX').standing).toBeUndefined()
  // Two live Tickets hold "fix"; the ended one is no candidate of a word of a title.
  expect(resolveTicket(all, 'fix').candidates.map(candidate => candidate.ticket).sort()).toEqual([id('aaa111'), id('ccc333')])
  // "Fix" is a title's word only where a title holds it whole: "Add a retry line" is no candidate.
  expect(resolveTicket(all, 'retry').standing?.ticket).toBe(id('bbb222'))
  // The reply reads them in a fixed order, whatever order the Store listed them in.
  expect(ticketAnswer(resolveTicket([TICKETS.third, TICKETS.first], 'fix'), 'fix').text.split('\n').slice(1, 3))
    .toEqual([id('aaa111'), id('ccc333')].map(stem => expect.stringContaining(stem)))
  expect(resolveTicket(all, 'header').candidates).toEqual([])
  expect(resolveTicket(all, 'nothing-here').refusal).toEqual({ refusal: 'unknown', what: 'nothing-here' })
})

it('answers `/status <id>` with the standing line, names what it resolved to, and changes nothing but the answer', { timeout: 60_000 }, async () => {
  const { ticket: accepted } = await h.acceptedTicket(message('please fix the README typo'))
  const before = tickets()
  const stem = accepted.id.slice(0, 8)
  const answer = await asked(`/status ${accepted.id}`, OWNER, 20_000)
  // A Ticket whose Threads name no repository is named by its title: the resolution the line shows is the one it made.
  expect(answer.text).toBe([`Ticket ${accepted.title} · Ticket ${accepted.id} · ${accepted.title}`, 'Stage: working',
    `Holder: assignment ${accepted.assignments.at(-1)!.id}, running`, 'Last report: none yet'].join('\n'))
  expect(answerAudit(answer.decision)).toMatchObject({ flavour: 'ticket',
    report: { resolved: accepted.id, ref: accepted.id, state: 'working', candidates: [] } })
  // A prefix of the id, in any case, resolves the same Ticket, and the reply says so in its first line.
  const prefixed = await asked(`/status ${stem.toUpperCase()}`, OWNER, 20_000)
  expect(prefixed.text.split('\n')[0]).toBe(`Ticket ${accepted.title} · Ticket ${accepted.id} · ${accepted.title}`)
  // The lookup changed no Ticket, and recorded no command beside the one answer.
  expect(tickets()).toBe(before)
  expect(decisionsOf(answer.trigger).map(item => item.kind)).toEqual(['answer'])
})

it('answers with the candidates when a bare number names several Tickets, and starts no work', { timeout: 60_000 }, async () => {
  for (const item of CARRIERS) h.runtime.store.tickets.save(item)
  const before = tickets()
  const answer = await asked('/status #346', OWNER, 20_000)
  expect(answer.text).toBe(['“#346” names 2 Tickets, so no one Ticket is answered:',
    `- widgets#350 · Ticket ${id('aaa111')} · working · Fix the login button`,
    `- gadgets#351 · Ticket ${id('bbb222')} · working · Add a retry line`,
    'Name one by its id or by its repository and number (widgets#<number>).'].join('\n'))
  expect(answerAudit(answer.decision).report).toEqual({ resolved: null, ref: '#346', candidates: [id('aaa111'), id('bbb222')] })
  // The candidates are the answer: no Ticket was created, changed or ended, and no command was carried out.
  expect(tickets()).toBe(before)
  expect(decisionsOf(answer.trigger).map(item => item.kind)).toEqual(['answer'])
  // Naming one of them is the answer the bare number withheld.
  const one = await asked('/status widgets#346', OWNER, 20_000)
  // The line names the Ticket by its pull request, the latest issue it is known by; the issue's number names it too.
  expect(one.text.split('\n')[0]).toBe(`Ticket widgets#350 · Ticket ${id('aaa111')} · Fix the login button`)
  expect(one.text).toContain('Pull request: acme/widgets#350')
})

it('refuses an unknown repository short name with the names that exist, and creates no state', { timeout: 60_000 }, async () => {
  for (const item of CARRIERS) h.runtime.store.tickets.save(item)
  const before = tickets()
  const answer = await asked('/status mobile#346', OWNER, 20_000)
  expect(answer.text).toContain('No repository “mobile” is known to this runtime; it knows gadgets, widgets.')
  expect(answerAudit(answer.decision).report).toEqual({ resolved: null, ref: 'mobile#346', refusal: 'unknown-repository',
    known: ['gadgets', 'widgets'] })
  expect(tickets()).toBe(before)
  expect(decisionsOf(answer.trigger).map(item => item.kind)).toEqual(['answer'])
})

it('answers a message that names one Ticket, and keeps bare `/status` the card', { timeout: 60_000 }, async () => {
  for (const item of CARRIERS) h.runtime.store.tickets.save(item)
  const named = await asked(`what is the state of widgets#346? let me know`, OWNER, 20_000)
  expect(answerAudit(named.decision).flavour).toBe('ticket')
  expect(named.text.split('\n')[0]).toBe(`Ticket widgets#350 · Ticket ${id('aaa111')} · Fix the login button`)
  // Bare `/status` is the runtime's card — the regression the flavour seam made visible — and never the verbs line.
  const card = await asked('/status', OWNER, 20_000)
  expect(card.text).toContain('Runtime status')
  expect(answerAudit(card.decision).flavour).toBe('status')
  expect(h.candidates()).not.toContain(card.trigger.id)
  // A work request stays a Ticket: it is not a question about a reference it happens to name.
  const request = message('please fix the button, it is broken')
  await h.runtime.receive(request)
  await h.runtime.idle()
  await vi.waitFor(() => expect(h.candidates()).toContain(request.id), { timeout: 5000 })
  expect(decisionsOf(request).filter(item => item.kind === 'answer')).toEqual([])
})

it('gives a stranger no answer to a `/status <ref>` question', { timeout: 30_000 }, async () => {
  const marks = sent.length
  const trigger = message(`/status ${TICKETS.first.id}`, STRANGER)
  await later(trigger, 20_000)
  expect(sent.slice(marks)).toEqual([])
  expect(decisionsOf(trigger).filter(item => item.kind === 'answer')).toEqual([])
})
