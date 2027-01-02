/**
 * Steering the runtime from a chat (`#350`): `/pause`, `/resume`, `/stop <target>`, `/stop all` and `/retry <target>`.
 *
 * Every test asserts the effect through the store and the operator's own trail, never the parsed verb: the pause a resume
 * lifts, the Ticket a stop ends, the assignment a retry replaces. A verb is carried out in its chat and never becomes a Ticket,
 * and what must refuse — a group, a sender the Policy does not admit, a deployment with no operator credential — refuses
 * without changing anything.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Commands } from '../src/infra/commands.ts'
import { MUTATION_SCOPES } from '../src/app/token.ts'
import type { Decision, Trigger } from '../src/core/index.ts'
import { telegramKind, telegramTrigger } from '../src/sources/telegram.ts'
import { telegramThreadForMessage, type TelegramMessage } from '../src/sources/telegram-trigger.ts'
import { CHAT_ORIGIN } from '../src/app/settings.ts'
import { GROUP_REFUSAL, UNAVAILABLE, chatCommand, targetOf } from '../src/app/commands-chat.ts'
import { commandsRemembered } from '../src/app/assessment.ts'
import { startRuntime, type Host } from './fixtures/host.ts'
import { stubTelegram } from './fixtures/telegram.ts'

const BOT = { id: '999', username: 'dsh_bot' }
const TOKEN = '123456:TEST-TOKEN'
/** The owner's direct chat with the bot, and a small group it is in. */
const CHAT = 7018897067, OWNER = '7018897067', GROUP = -1001234567890, STRANGER = '555444'
const BOOTSTRAP_SECRET = Buffer.from('d'.repeat(32)).toString('base64url')
const BOOTSTRAP = { operator: 'zaebee', scopes: [...MUTATION_SCOPES], credential: `management-bootstrap-${BOOTSTRAP_SECRET}`, credentialFile: '' }
let h: Host
let sent: { chat_id: string; text: string }[]
beforeEach(async () => {
  sent = []
  stubTelegram(sent)
  h = await startRuntime(undefined, undefined, { bootstrap: BOOTSTRAP })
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
  await h?.stop()
})
let messageId = 100
/** One Telegram message as the Source receives it: a direct message to the bot by default, or a group's mention of it. */
function message(text: string, options: { from?: string; group?: boolean; bot?: boolean } = {}): Trigger {
  const from = options.from ?? OWNER
  const chat = options.group ? { id: GROUP, type: 'supergroup', title: 'Team' } : { id: CHAT, type: 'private' }
  const mention = { type: 'mention', offset: 0, length: `${BOT.username}`.length + 1 }
  const body = options.group ? `@${BOT.username} ${text}` : text
  // A second further apart for each message, kept whole: Telegram dates a message in whole seconds, and a message's Thread and its
  // Evaluation both read that date, so two sent in the same second would share a step.
  const record = { message_id: ++messageId, date: Math.floor(Date.now() / 1000) + messageId, chat,
    from: { id: Number(from), is_bot: options.bot ?? false, first_name: 'Sender' },
    text: body, ...options.group ? { entities: [mention] } : {} } as unknown as TelegramMessage
  return telegramTrigger(record, BOT, telegramThreadForMessage(record, () => undefined))!
}
/** The Decisions that answer `trigger`, oldest first. */
const decisionsOf = (trigger: Trigger) => h.runtime.store.read.recentDecisions().filter(item => item.triggerIds.includes(trigger.id))
/** The receipt a command's reply is queued and settled under. */
const receiptOf = (trigger: Trigger): string => `chat-command-${trigger.id}`
/**
 * Route one message through the Source's intake and the runtime's passes, and wait until nothing waits, and until `until`
 * holds when the test gives one: a command is carried out, its Decision recorded and its reply queued by the pass that takes it,
 * and the turn of the event loop before a request pass sends what was queued. Each round asks the passes for their next work, so
 * a test never depends on the periodic pass firing on its own, and it stops at `until` rather than waiting past it.
 */
async function route(trigger: Trigger, until: () => boolean = () => true) {
  h.runtime.receive(trigger)
  for (let round = 0; round < 80; round++) {
    h.runtime.passes.request()
    await h.runtime.idle()
    if (until() && decisionsOf(trigger).length) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}
/** Route one command until it is carried out, recorded and answered, and return its `operate` Decision. */
async function decided(trigger: Trigger): Promise<Decision> {
  await route(trigger, () => (h.runtime.outbox.status(receiptOf(trigger)) === 'sent' || h.runtime.outbox.status(receiptOf(trigger)) === 'dropped')
    && decisionsOf(trigger).length > 0)
  const decisions = decisionsOf(trigger)
  expect(decisions.map(item => item.kind), 'the command got exactly one operate Decision').toEqual(['operate'])
  expect(h.runtime.outbox.status(receiptOf(trigger)), 'its reply went out').toBe('sent')
  return decisions[0]!
}
/**
 * Let the runtime's passes finish, and this runtime's chat receive what they send, before a test reads or clears what the chat
 * has: a pass may still hold a command for its next round.
 */
async function settle() {
  for (let round = 0; round < 5; round++) {
    await h.runtime.idle()
    h.runtime.engine.evaluateDue()
    await h.runtime.engine.commandDue()
    await h.runtime.idle()
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  await h.runtime.idle()
}
/** The operator's own trail records for one target, the records a management route's guard would write. */
const trail = (target: { kind: string; id: string }) => h.runtime.audit.list({ limit: 1000 }).filter(record => record.target.kind === target.kind
  && record.target.id === target.id)
/**
 * The code the Decision's own reason takes, which says what the command did: `operatedChat` for one that was carried out,
 * `operatedAlready` for one that changed nothing, `operatedRefused` for one the runtime refused. The audit says what the effect
 * was; this says what the trail claims of it, and the two must agree.
 */
const reasonCode = (decision: Decision): string | undefined => {
  const reason: unknown = decision.reason[0]
  return reason !== null && typeof reason === 'object' && 'code' in reason ? String((reason as { code: string }).code) : undefined
}
/** The last line any chat got since `from`, a direct message's or a group's: each command's reply names the chat that sent it. */
const reply = (from = 0) => sent.slice(from).at(-1)!.text
// Every test drives the runtime through several passes, deliveries and waits, which a shared host's load stretches past the default.
const LONG = 60_000

describe('chat commands', { timeout: LONG }, () => {
it('pauses and resumes the runtime from a direct message, records the operator action, and pauses nothing from a group', async () => {
  const commandTrigger = message('/pause')
  const pause = await decided(commandTrigger)
  expect(pause.kind).toBe('operate')
  expect((pause.audit as { operate: { outcome: string; who: string } }).operate.outcome).toBe('applied')
  expect(reply()).toMatch(/^Paused by Owner at \d\d:\d\d UTC/)
  // The effect, through the store: the runtime is paused, and nothing became a Ticket.
  expect(h.runtime.store.settings().paused).toBe(true)
  expect(h.runtime.store.tickets.list()).toEqual([])
  // The main Session never sees the command: no card of it reaches it for assessment.
  expect(h.candidates()).not.toContain(commandTrigger.id)
  // The operator's own trail holds the change, with the actor, the route's scope and the state around it, once.
  const recorded = trail({ kind: 'executor', id: 'pause' })
  expect(recorded).toHaveLength(1)
  expect(recorded[0]).toMatchObject({ action: 'mutation', actor: 'zaebee', scope: 'settings:write', result: 'applied',
    authorization: { principal: 'operator', scope: 'settings:write' } })
  expect(recorded[0]!.previousDigest).not.toBe(recorded[0]!.newDigest)
  // The settings version says why it changed, beside the pause it carries.
  expect(h.runtime.store.settingsHistory().filter(version => version.block === 'pause').at(-1)?.source).toMatch(new RegExp(`^${CHAT_ORIGIN}`))

  const resume = await decided(message('/resume'))
  expect(resume.kind).toBe('operate')
  expect(reply()).toMatch(/^Resumed by Owner/)
  expect(h.runtime.store.settings().paused).toBe(false)
  expect(trail({ kind: 'executor', id: 'pause' })).toHaveLength(2)

  // A group's `/pause` is refused with the one line that says why, and nothing is paused: the group is one the Source listens
  // to, so the chat hears the refusal rather than silence.
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources,
    telegram: { enabled: true, config: { chats: [{ chatId: String(GROUP), listen: 'mentions' }], directMessages: true } } } })
  sent.length = 0
  const group = await decided(message('/pause', { group: true }))
  expect(group.kind).toBe('operate')
  // The Decision says the command was refused, not applied: the reply went out, and what it says about the command is the
  // effect's, never the delivery's.
  expect(reasonCode(group)).toBe('operatedRefused')
  expect(reply()).toBe(GROUP_REFUSAL)
  expect((group.audit as { operate: { outcome: string; effect?: string } }).operate.outcome).toBe('refused')
  expect(h.runtime.store.settings().paused).toBe(false)
  expect(trail({ kind: 'executor', id: 'pause' })).toHaveLength(2)
})
it('stops one running Ticket by a prefix of its name or id, and answers with its title', async () => {
  const first = await h.acceptedTicket(message('please fix the README typo, that is the work'))
  const second = await h.acceptedTicket(message('please add the missing changelog entry, that is the work'))
  sent.length = 0
  const prefix = first.ticket.id.slice(0, 12)
  const stop = await decided(message(`/stop ${prefix}`))
  expect(stop.kind).toBe('operate')
  // The effect, through the store: that Ticket ended as a person's stop, and the other still runs.
  expect(h.runtime.store.tickets.get(first.ticket.id)!.ended).toMatchObject({ by: 'human', outcome: 'stopped' })
  expect(h.runtime.store.tickets.get(second.ticket.id)!.ended).toBeUndefined()
  expect(reply()).toContain(`Stopped ${first.ticket.id} “${first.ticket.title}” by Owner at`)
  // A command is not a Ticket, and the chat's reply names the Ticket it stopped.
  const command = h.runtime.store.triggers.get(stop.triggerIds[0]!)
  expect(h.runtime.store.tickets.list().filter(ticket => ticket.origin.triggerIds.includes(command!.id))).toEqual([])
  // The operator's trail records it as `POST tickets/:id/stop` records its own mutation.
  const recorded = trail({ kind: 'ticket', id: first.ticket.id })
  expect(recorded).toHaveLength(1)
  expect(recorded[0]).toMatchObject({ actor: 'zaebee', scope: 'tickets:write', result: 'applied' })

  // The same command again says it was already stopped, and applies nothing.
  sent.length = 0
  const again = await decided(message(`    /stop ${prefix}    `))
  expect((again.audit as { operate: { outcome: string } }).operate.outcome).toBe('already')
  expect(reply()).toContain('was already stopped')
  expect(trail({ kind: 'ticket', id: first.ticket.id })).toHaveLength(1)
})
it('names a Ticket by a word of its title when no id does', async () => {
  const { ticket } = await h.acceptedTicket(message('please add the missing changelog entry, that is the work'))
  // Its title is the request's words, and "changelog" is in no id: the target is a word of the title instead, and it names
  // exactly one Ticket.
  h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticket.id)!, title: 'Add the missing changelog entry' })
  sent.length = 0
  const stop = await decided(message('   /stop changelog   '))
  expect((stop.audit as { operate: { outcome: string } }).operate.outcome).toBe('applied')
  expect(reply()).toContain(`Stopped ${ticket.id}`)
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toMatchObject({ by: 'human', outcome: 'stopped' })
})
it('answers a bare /stop and an ambiguous prefix with usage or the candidates, and changes nothing', async () => {
  const first = await h.acceptedTicket(message('please fix the parser, that is the work'))
  const second = await h.acceptedTicket(message('please fix the printer, that is the work'))
  sent.length = 0
  const bare = await decided(message('/stop'))
  expect((bare.audit as { operate: { outcome: string } }).operate.outcome).toBe('refused')
  expect(reply()).toMatch(/^Usage: \/stop/)
  expect(h.runtime.store.tickets.get(first.ticket.id)!.ended).toBeUndefined()
  expect(h.runtime.store.tickets.get(second.ticket.id)!.ended).toBeUndefined()

  // A word no id holds but both titles do names both Tickets, and none is picked.
  for (const ticket of [first.ticket, second.ticket]) h.runtime.store.tickets.save({ ...h.runtime.store.tickets.get(ticket.id)!, title: `Fix the flaky widget ${ticket.id}` })
  sent.length = 0
  const ambiguous = await decided(message('/stop   widget'))
  expect((ambiguous.audit as { operate: { outcome: string; candidates?: string[] } }).operate).toMatchObject({ outcome: 'refused' })
  expect(reply()).toContain('matches 2 Tickets')
  expect(reply()).toContain(first.ticket.id)
  expect(reply()).toContain(second.ticket.id)
  expect(h.runtime.store.tickets.get(first.ticket.id)!.ended).toBeUndefined()
  expect(h.runtime.store.tickets.get(second.ticket.id)!.ended).toBeUndefined()

  // /stop all stops every running Ticket and says how many.
  sent.length = 0
  const all = await decided(message('/stop  all'))
  expect((all.audit as { operate: { outcome: string; stopped?: string[] } }).operate).toMatchObject({ outcome: 'applied' })
  expect(((all.audit as { operate: { stopped?: string[] } }).operate.stopped ?? []).sort()).toEqual([first.ticket.id, second.ticket.id].sort())
  expect(reply()).toContain('Stopped 2 running Tickets')
  expect(h.runtime.store.tickets.open()).toEqual([])
  // With none running, the same command changes nothing.
  sent.length = 0
  const none = await decided(message('/stop  all'))
  expect((none.audit as { operate: { outcome: string } }).operate.outcome).toBe('already')
  expect(reply()).toContain('Nothing to stop')
})
it('does one thing for two /pause in a row, and answers the second "already paused"', async () => {
  const firstTrigger = message('/pause')
  const first = await decided(firstTrigger)
  expect((first.audit as { operate: { outcome: string } }).operate.outcome).toBe('applied')
  sent.length = 0
  const secondTrigger = message('/pause')
  const second = await decided(secondTrigger)
  expect((second.audit as { operate: { outcome: string } }).operate.outcome).toBe('already')
  // The one answer whose effect is "nothing changed" says that in its reason, beside the receipt it went out under.
  expect(reasonCode(first)).toBe('operatedChat')
  expect(reasonCode(second)).toBe('operatedAlready')
  expect(reply()).toMatch(/^Already paused/)
  // One pause, one record, even though two commands were answered.
  expect(h.candidates(), 'the second command reached the main Session').not.toContain(secondTrigger.id)
  expect(trail({ kind: 'executor', id: 'pause' })).toHaveLength(1)
  // The runtime remembers each answered command by its id alone, so a long-lived process keeps a bounded record of them.
  expect(commandsRemembered()).toBeLessThanOrEqual(4096)
})
it('gives a sender outside the Policy no effect, no operator action and no reply, and records the refusal in the trail', async () => {
  const marks = sent.length
  const before = h.runtime.store.read.recentDecisions().length
  const trigger = message('/pause', { from: STRANGER })
  await route(trigger)
  const decisions = decisionsOf(trigger)
  expect(decisions.map(item => item.kind)).toEqual(['operate'])
  const operate = (decisions[0]!.audit as { operate: { outcome: string; did: string; reply?: unknown } }).operate
  expect(operate.outcome).toBe('refused')
  expect(operate.did).toBe('the sender is not on the Policy\'s list')
  expect(reasonCode(decisions[0]!)).toBe('operatedRefused')
  // Silence: nothing was sent to that chat, and no reply receipt was queued for it, so a stranger cannot make the instance
  // send a message — nor learn from an answer that its commands would work for anyone else.
  expect(sent.slice(marks), 'a sender the Policy does not admit got an answer').toEqual([])
  const receipt = h.runtime.store.receipts.get(`chat-command-${trigger.id}`) as { status?: string; attempts?: number } | undefined
  expect([receipt?.status, receipt?.attempts ?? 0], 'a reply receipt was queued and attempted').toEqual([undefined, 0])
  expect(h.runtime.store.read.recentDecisions().length).toBe(before + 1)
  expect(h.runtime.store.settings().paused).toBe(false)
  expect(trail({ kind: 'executor', id: 'pause' })).toEqual([])
  expect(h.runtime.store.tickets.list()).toEqual([])
})
it('makes the verbs unavailable, once and plainly, when the deployment holds no operator credential', async () => {
  await h.stop()
  sent = []
  h = await startRuntime(undefined, undefined, { bootstrap: { operator: '', scopes: [], credential: '', credentialFile: '' } })
  vi.spyOn(Commands.prototype, 'credential').mockImplementation(async (name: string) => name === 'TELEGRAM_BOT_TOKEN' ? TOKEN : undefined)
  h.runtime.sources.register(telegramKind)
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, telegram: { enabled: true, config: { chats: [], directMessages: true } } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, telegram: { allowed: [{ id: OWNER, name: 'Owner' }] } } } })
  const pause = await decided(message('/pause'))
  expect(pause.kind).toBe('operate')
  expect((pause.audit as { operate: { outcome: string } }).operate.outcome).toBe('refused')
  expect((pause.audit as { operate: { did: string } }).operate.did).toBe('this deployment holds no operator credential')
  expect(h.runtime.store.settings().paused).toBe(false)
  expect(trail({ kind: 'executor', id: 'pause' })).toEqual([])
})
it('retries one Ticket whose worker reported failed, and answers with the new state', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(message('please fix the flaky test, that is the work'))
  h.runtime.engine.report(ticket.id, { state: 'failed', summary: 'Could not reproduce the failure' })
  await h.runtime.idle()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  sent.length = 0
  const retry = await decided(message(`/retry ${ticket.id.slice(0, 10)}`))
  expect((retry.audit as { operate: { outcome: string } }).operate.outcome).toBe('applied')
  expect(reply()).toContain(`Retried ${ticket.id}`)
  // The effect: the stalled assignment ended as retried and a new one started.
  const assignments = h.runtime.store.tickets.get(ticket.id)!.assignments
  expect(assignments).toHaveLength(2)
  expect(assignments[0]!.endedReason).toBe('retried')
  // A new Assignment took the stalled one's place: the one the Executor launches, which it may already have started.
  expect(assignments.at(-1)!.endedReason).toBeUndefined()
  expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  expect(trail({ kind: 'ticket', id: ticket.id })[0]).toMatchObject({ actor: 'zaebee', scope: 'tickets:write', result: 'applied' })
  expect(sessionId).toContain(ticket.id)

  // A Ticket that is not retryable says so and changes nothing.
  await h.runtime.engine.stopTicket(ticket.id, 'a person stopped it')
  sent.length = 0
  const again = await decided(message(`/retry ${ticket.id}`))
  expect((again.audit as { operate: { outcome: string } }).operate.outcome).toBe('already')
  expect(reply()).toContain('not retryable')
  expect(h.runtime.store.tickets.get(ticket.id)!.assignments).toHaveLength(2)
})
it('continues one Ticket whose worker paused mid-work, from its own last report, and refuses one that failed', async () => {
  const { ticket, sessionId } = await h.acceptedTicket(message('please fix the flaky test, that is the work'))
  h.runtime.engine.report(ticket.id, { state: 'waiting', summary: 'types done, tsc clean, the shim unfinished' })
  await h.runtime.idle()
  sent.length = 0
  const cont = await decided(message(`/continue ${ticket.id.slice(0, 10)}`))
  expect((cont.audit as { operate: { outcome: string } }).operate.outcome).toBe('applied')
  expect(reply()).toContain(`Continued ${ticket.id}`)
  // The effect: the paused Assignment ended as continued, a new one took its place in the same Ticket, and it leads with the
  // worker's own last report, in the Session the Ticket already runs in.
  const assignments = h.runtime.store.tickets.get(ticket.id)!.assignments
  expect(assignments).toHaveLength(2)
  expect(assignments[0]!.endedReason).toBe('continued')
  expect(assignments.at(-1)!.endedReason).toBeUndefined()
  expect(h.runtime.store.tickets.get(ticket.id)!.inputs.at(-1)).toMatchObject({ kind: 'text', text: expect.stringContaining('types done') })
  expect(sessionId).toContain(ticket.id)
  // The operator's trail records it as `POST tickets/:id/continue` records its own mutation.
  expect(trail({ kind: 'ticket', id: ticket.id })[0]).toMatchObject({ actor: 'zaebee', scope: 'tickets:write', result: 'applied' })

  // A failed Ticket is retry's, not continue's: the verb says so and changes nothing.
  h.runtime.engine.report(ticket.id, { state: 'failed', summary: 'Could not reproduce the failure' })
  await h.runtime.idle()
  sent.length = 0
  const refused = await decided(message(`/continue ${ticket.id}`))
  expect((refused.audit as { operate: { outcome: string } }).operate.outcome).toBe('already')
  expect(reply()).toContain('not continuable')
  expect(reply()).toContain('reporting “failed”')
  expect(h.runtime.store.tickets.get(ticket.id)!.assignments).toHaveLength(2)
})
it('recognises only its own verbs, and leaves every other message the path it had', { timeout: LONG }, async () => {
  expect(chatCommand('/pause')).toEqual({ kind: 'pause', target: '' })
  expect(chatCommand(' /STOP  abc ')).toEqual({ kind: 'stop', target: 'abc' })
  expect(chatCommand('/stop all')).toEqual({ kind: 'stop', target: 'all' })
  expect(chatCommand(' /CONTINUE  abc ')).toEqual({ kind: 'continue', target: 'abc' })
  for (const text of ['/id', '/start', '/pause@dsh_bot', '/', 'please /pause', 'status?']) expect([text, chatCommand(text)]).toEqual([text, undefined])
  // A name resolves to running Tickets first, then a prefix of an id, then a word of a title.
  const ticket = (id: string, title: string, ended = false) => ({ id, title, ...ended ? { ended: { at: '2026-01-01T00:00:00Z', by: 'human', outcome: 'stopped' } } : {} }) as never
  expect(targetOf([ticket('abc123', 'Fix the parser'), ticket('abc999', 'Fix the printer')], 'abc')).toMatchObject({ candidates: [{ id: 'abc123' }, { id: 'abc999' }] })
  expect(targetOf([ticket('abc123', 'Fix the parser'), ticket('def456', 'Fix the printer')], 'printer')).toMatchObject({ ticket: { id: 'def456' } })
  // A word of a title names each Ticket whose title holds it.
  expect(targetOf([ticket('abc123', 'Fix this ticket'), ticket('def456', 'Handle that ticket')], 'ticket').candidates.map(item => item.id))
    .toEqual(['abc123', 'def456'])
  expect(targetOf([ticket('abc123', 'Fix the parser', true), ticket('abc999', 'Fix the printer')], 'nope')).toEqual({ candidates: [] })
})
})
