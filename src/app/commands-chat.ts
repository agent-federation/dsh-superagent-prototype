/**
 * Steering the runtime from a chat (`#350`): `/pause`, `/resume`, `/stop <target>`, `/stop all`, `/continue <target>` and
 * `/retry <target>`.
 *
 * An operator's management routes already pause the runtime, stop a Ticket and retry one, each with its own authority and its
 * own audit record. This module is the mapping, not a second mechanism: the command is recognised here, in code and without a
 * model, so it never reaches an Eval and never becomes a Ticket; it is carried out through the same services the routes use,
 * reached as the deployment's operator; and the reply goes out through the Source's Channel, in the same chat, on the path a
 * status answer already takes. Authority stays the Policy's: only a sender its admission allows, in a direct message, may
 * command the runtime, and a deployment with no operator credential has no verbs at all. Each command is recorded as an
 * `operate` Decision that names who asked, what was commanded, what was done and to what, and the operator's own audit trail
 * keeps the mutation the route's service made.
 */
import { answerTo, canRetry, continuable, latestAssignment, liveTicket, type AnswerPlace, type OperateOutcome, type Ticket,
  type Trigger } from '../core/index.ts'
import type { ManagementPrincipals } from './token.ts'
import { preview } from './views/text.ts'

/** The kind of a chat command: one of the verbs this module knows. */
export type ChatCommandKind = 'pause' | 'resume' | 'stop' | 'continue' | 'retry'
/** A command a chat may carry out, with the target it names: `all` for every running Ticket, else empty when it names none. */
export interface ChatCommand { kind: ChatCommandKind; target: string }
/** Every command's word, its one used form and what it does: one table, so the parser, a usage line and the reason agree. */
const USAGE: Readonly<Record<ChatCommandKind, { word: string; use: string; line: string }>> = {
  pause: { word: '/pause', use: '/pause', line: 'Pauses the runtime: it stops taking new Triggers until /resume.' },
  resume: { word: '/resume', use: '/resume', line: 'Resumes the runtime it paused.' },
  stop: { word: '/stop', use: '/stop <ticket-or-name-prefix> | /stop all',
    line: 'Stops one running Ticket, named by its id or by a word of its title, or every running Ticket with /stop all.' },
  continue: { word: '/continue', use: '/continue <ticket-or-name-prefix>',
    line: 'Continues one Ticket, named by its id or by a word of its title, whose worker paused mid-work or was blocked.' },
  retry: { word: '/retry', use: '/retry <ticket-or-name-prefix>',
    line: 'Retries one Ticket, named by its id or by a word of its title, whose worker reported failed.' },
}
/** Each verb's word, so a message's first word decides the command; every other word is not a command. */
const VERBS: Readonly<Record<string, ChatCommandKind>> = { pause: 'pause', resume: 'resume', stop: 'stop', continue: 'continue',
  retry: 'retry' }
/**
 * Whether `text` opens with a slash command word this module does not know (`#354`): a person asking the bot to do something
 * with the syntax of a command, as `/help` or `/costs` does. A word addressed to another bot (`/pause@other_bot`) or a Source's
 * own command (`/cmd:args`) is not ours and is no such word either; a word the verbs know is theirs, and a slash inside a word
 * is none.
 */
export const unknownCommand = (text: string): boolean => {
  // The word is the message's first, which a group may precede with this bot's mention, as `chatCommand` reads it too.
  const opening = text.trim().replace(/^@[A-Za-z0-9_]+\s+/u, '')
  const word = /^\/(\p{L}+)$/u.exec(opening.split(/\s+/, 1)[0] ?? '')?.at(1)?.toLowerCase()
  return word !== undefined && VERBS[word] === undefined
}
/** Each verb as a message writes it in its first word, compiled once: the verbs are static, and a chat is a hot path. */
const OPENING: Record<ChatCommandKind, RegExp> = { pause: /^\/pause\b/iu, resume: /^\/resume\b/iu, stop: /^\/stop\b/iu,
  continue: /^\/continue\b/iu, retry: /^\/retry\b/iu }
/** The target of `/stop` that names every running Ticket; a stop with no target at all names none and must never read as this. */
export const ALL = 'all'

/**
 * The commands `text` writes, in the order they appear, or none when it writes none. A command starts at a `/` that opens the
 * text or follows a space, so it is the whole message or one of its first words — a group mentions the bot before it
 * (`@dsh_bot /pause`), and a slash inside a word is no command. Its word is matched case-insensitively. A verb written to this
 * bot by its username (`/pause@dsh_bot`), as a built-in slash command may be, is not one here — its word carries an address, not
 * a command to carry out — so it keeps the path it had, and an unknown word is no command either, which leaves a Source's own
 * `/id` or `/start` alone.
 */
export function chatCommands(text: string): ChatCommand[] {
  const found: ChatCommand[] = []
  for (const match of text.matchAll(/(?:^|\s)\/(\p{L}+)(?![^\s/]*[@:])(?:\s+([^\s/]+(?:\s+[^\s/]+)*))?/gu)) {
    const word = VERBS[match[1]!.toLowerCase()]
    if (word) found.push({ kind: word, target: (match[2] ?? '').trim() })
  }
  return found
}
/**
 * The one command `text` writes, or undefined when it writes none or several: a message that commands two things at once is
 * answered as if it were no command, so a paraphrase of one message never carries out something it did not mean to. The
 * command is the first word of the message, or the word right after this bot's mention in a group (`@dsh_bot /pause`); a verb
 * anywhere else is a message about one, and keeps the path it had.
 */
export function chatCommand(text: string): ChatCommand | undefined {
  const found = chatCommands(text)
  if (found.length !== 1) return undefined
  const opening = text.trim().replace(/^@[A-Za-z0-9_]+\s+/u, '')
  return OPENING[found[0]!.kind].test(opening) ? found[0] : undefined
}
/** What the verbs read and do: the runtime's state and the operator's own service methods, the ones the management routes call. */
export interface ChatCommandHost {
  /** The runtime's state now: whether processing is paused, and every Ticket it holds, ended ones included. */
  state(): { paused: boolean; tickets: Ticket[] }
  /** The deployment's operator credentials in process; none means the verbs are unavailable. */
  readonly principals: Pick<ManagementPrincipals, 'size' | 'list'>
  /**
   * The operator a command acts as, and the scopes it holds, or undefined when the deployment provisions none that may: a
   * credential missing, expired, rotated or short of a scope a route needs leaves the verbs unavailable rather than acting
   * as somebody else.
   */
  readonly operator: () => { readonly operatorId: string; readonly scopes: readonly string[] } | undefined
  /** Pause or resume the runtime as the operator, as `POST executor/pause` does, with the same checks and the same record. */
  pause(paused: boolean): Promise<void>
  /** Stop a Ticket as the operator, as `POST tickets/:id/stop` does, with the same checks and the same record. */
  stop(ticketId: string): void
  /** Continue a Ticket as the operator, as `POST tickets/:id/continue` does, with the same checks and the same record. */
  continue(ticketId: string): void
  /** Retry a Ticket as the operator, as `POST tickets/:id/retry` does, with the same checks and the same record. */
  retry(ticketId: string): void
  now(): string
}
/** What carrying out a command did: the line the chat gets, how it ended, what was done (for the `already`/`refused` answers)
 * and the facts the Decision's audit keeps beside it. */
export interface Carried { text: string; outcome: 'applied' | 'already' | 'refused'; did: string; audit: Record<string, unknown> }
/** The sender a chat named, as a command's Decision and its reply name them. */
export type Who = (trigger: Trigger) => string

/** The reply every command gets when the deployment holds no operator credential: the verbs are unavailable, said plainly. */
export const UNAVAILABLE = 'Chat commands are unavailable: this deployment holds no operator credential, so nothing in a chat can pause, stop, continue or retry anything.'
/** The refusal a group gets, since a command in a group is not the operator's alone. */
export const GROUP_REFUSAL = 'Chat commands work only in a direct message to me: in a group, any member could type them.'

/** A Ticket as a reply names it: its title, cut as a panel row cuts it, in quotes. */
const named = (ticket: Ticket): string => `“${preview(ticket.title, 80)}”`
/** How a Ticket stands for a verb that won't act on it: what its worker last reported while it is open, or that it ended and how. */
const stateOf = (ticket: Ticket): string => {
  if (!liveTicket(ticket)) return `ended (${ticket.ended?.outcome ?? 'ended'})`
  const report = latestAssignment(ticket)?.report
  return report ? `reporting “${report.state}”` : 'running without a report'
}
/** The sender a reply names, and the instant the command was carried out, in UTC as the reason template keeps it. */
const by = (who: string, at: string): string => `${who} at ${at.slice(11, 16)} UTC`
/** `list` as a reply lists candidates: their ids and titles, cut to the reply's room. */
function listed(list: readonly Ticket[]): string {
  const shown = list.slice(0, 5).map(ticket => `- ${ticket.id} ${named(ticket)}`)
  if (list.length > 5) shown.push(`- and ${list.length - 5} more`)
  return shown.join('\n')
}
/** The usage line of a command, said when it names no Ticket or no Ticket could be found. */
const usage = (kind: ChatCommandKind): string => `Usage: ${USAGE[kind].use}. ${USAGE[kind].line}`

/** The Tickets `target` names among `tickets`: an exact id first, then a prefix of one, then a word of a title. */
export interface Target { ticket?: Ticket; candidates: Ticket[] }
export function targetOf(tickets: readonly Ticket[], target: string): Target {
  const wanted = target.toLowerCase()
  const exact = (list: readonly Ticket[]) => list.filter(ticket => ticket.id.toLowerCase() === wanted)
  const prefix = (list: readonly Ticket[]) => list.filter(ticket => ticket.id.toLowerCase().startsWith(wanted))
  const title = (list: readonly Ticket[]) => list.filter(ticket => ticket.title.toLowerCase().includes(wanted))
  const running = tickets.filter(liveTicket)
  for (const stage of [exact, prefix, title]) {
    // A target that names running Tickets is about them: an ended Ticket of the same name is not a candidate beside them.
    const live = stage(running)
    if (live.length === 1) return { ticket: live[0]!, candidates: live }
    if (live.length > 1) return { candidates: live }
    const all = stage(tickets)
    if (all.length === 1) return { ticket: all[0]!, candidates: all }
    if (all.length > 1) return { candidates: all }
  }
  return { candidates: [] }
}

/**
 * Carry out `command` for `trigger`, through the operator's own service methods, and compose the line the chat gets: what was
 * done, to what, and by whom, at what time. A pause, a resume, a stop and a retry that would change nothing say so ("already
 * paused", "already ended") and apply nothing, so two commands in a row make one effect; a stop or retry that names no one
 * Ticket answers with usage or with the candidates, and changes nothing.
 * @throws whatever the operator's service throws, which the caller records as a refusal with its reason.
 */
export async function carryOut(command: ChatCommand, trigger: Trigger, who: string, host: ChatCommandHost): Promise<Carried> {
  const sender = by(who, host.now())
  // A command in a group is not the operator's alone, so it changes nothing there, whatever the sender is, and says why.
  if (trigger.addressed !== 'direct') {
    return { outcome: 'refused', did: 'a command in a group is not the operator\'s alone', audit: { effect: 'none' }, text: GROUP_REFUSAL }
  }
  const { paused: isPaused, tickets } = host.state()
  if (command.kind === 'pause' || command.kind === 'resume') {
    const paused = command.kind === 'pause', word = USAGE[command.kind].word
    if (isPaused === paused) {
      return { outcome: 'already', did: `it was already ${paused ? 'paused' : 'running'}`, audit: { effect: 'none', paused },
        text: `Already ${paused ? 'paused' : 'running'}, so nothing changed (${word} by ${sender}).` }
    }
    await host.pause(paused)
    return { outcome: 'applied', did: `${paused ? 'paused' : 'resumed'} the runtime`, audit: { effect: paused ? 'paused' : 'resumed', paused },
      text: paused ? `Paused by ${sender}: new Triggers wait until /resume.` : `Resumed by ${sender}: new Triggers are taken again.` }
  }
  if (!command.target) {
    return { outcome: 'refused', did: 'it named no Ticket', audit: { effect: 'none' },
      text: `${usage(command.kind)}\nNothing was ${command.kind === 'stop' ? 'stopped' : 'retried'} (${USAGE[command.kind].word} by ${sender}).` }
  }
  if (command.kind === 'stop' && command.target.toLowerCase() === ALL) {
    const running = tickets.filter(liveTicket)
    if (!running.length) {
      return { outcome: 'already', did: 'no Ticket was running', audit: { effect: 'none', stopped: [] },
        text: `Nothing to stop: no Ticket is running (/stop all by ${sender}).` }
    }
    const stopped: string[] = []
    for (const ticket of running) { host.stop(ticket.id); stopped.push(ticket.id) }
    const count = `${stopped.length} running Ticket${stopped.length === 1 ? '' : 's'}`
    return { outcome: 'applied', did: `stopped ${count}`, audit: { effect: 'stopped', stopped },
      text: `Stopped ${count} (/stop all by ${sender}):\n${listed(running)}` }
  }
  const target = targetOf(tickets, command.target)
  if (target.candidates.length > 1) {
    return { outcome: 'refused', did: `“${command.target}” named ${target.candidates.length} Tickets`, audit: { effect: 'none', candidates: target.candidates.map(ticket => ticket.id) },
      text: `“${command.target}” matches ${target.candidates.length} Tickets; name one of them by its id:\n${listed(target.candidates)}\nNothing was ${command.kind === 'stop' ? 'stopped' : 'retried'} (${USAGE[command.kind].word} by ${sender}).` }
  }
  const ticket = target.ticket
  if (!ticket) {
    return { outcome: 'refused', did: `no Ticket matched “${command.target}”`, audit: { effect: 'none' },
      text: `No Ticket matches “${command.target}”, so nothing was ${command.kind === 'stop' ? 'stopped' : 'retried'} (${USAGE[command.kind].word} by ${sender}).` }
  }
  if (command.kind === 'stop') {
    if (!liveTicket(ticket)) {
      return { outcome: 'already', did: `${ticket.id} had already ended`, audit: { effect: 'none', ticket: ticket.id },
        text: `${ticket.id} ${named(ticket)} ${ticket.ended?.outcome === 'stopped' ? 'was already stopped' : `already ${stateOf(ticket)}`}, so nothing changed (/stop by ${sender}).` }
    }
    host.stop(ticket.id)
    return { outcome: 'applied', did: `stopped ${ticket.id} ${named(ticket)}`, audit: { effect: 'stopped', ticket: ticket.id },
      text: `Stopped ${ticket.id} ${named(ticket)} by ${sender}.` }
  }
  if (command.kind === 'continue') {
    if (!continuable(ticket)) {
      return { outcome: 'already', did: `${ticket.id} was not continuable`, audit: { effect: 'none', ticket: ticket.id },
        text: `${ticket.id} ${named(ticket)} is ${stateOf(ticket)}, so it is not continuable: only a running Ticket whose worker paused mid-work, or was blocked or bounded out of its turn, can be continued (/continue by ${sender}).` }
    }
    host.continue(ticket.id)
    return { outcome: 'applied', did: `continued ${ticket.id} ${named(ticket)}`, audit: { effect: 'continued', ticket: ticket.id },
      text: `Continued ${ticket.id} ${named(ticket)} by ${sender}: it resumes in its worktree from its worker's last report.` }
  }
  if (!canRetry(ticket)) {
    return { outcome: 'already', did: `${ticket.id} was not retryable`, audit: { effect: 'none', ticket: ticket.id },
      text: `${ticket.id} ${named(ticket)} is ${stateOf(ticket)}, so it is not retryable: only a running Ticket whose worker reported failed or blocked can be retried (/retry by ${sender}).` }
  }
  host.retry(ticket.id)
  return { outcome: 'applied', did: `retried ${ticket.id} ${named(ticket)}`, audit: { effect: 'retried', ticket: ticket.id },
    text: `Retried ${ticket.id} ${named(ticket)} by ${sender}: its stalled assignment ended and a new one started.` }
}

/**
 * The outcome an operator command asks the Engine to record and reply to: the reply `answer` such a command gets, in the chat it
 * is recorded in, under the receipt the host queued it with, and whom it spoke for, what it was and what it did.
 */
export const operateOutcome = (place: AnswerPlace, who: string, command: ChatCommand, carried: Carried,
  receipt: OperateOutcome['answer']['receipt']): OperateOutcome => ({
  answer: answerTo('operate', place, carried.text, {}, receipt), who, what: USAGE[command.kind].word, did: carried.did,
  outcome: carried.outcome, audit: carried.audit })
/** Every verb as a chat types it, in the order the table lists them: for a prompt, a hint or a help line. */
export const CHAT_COMMANDS: readonly string[] = Object.values(USAGE).map(entry => entry.word)
