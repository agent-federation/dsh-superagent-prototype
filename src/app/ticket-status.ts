/**
 * One Ticket's standing, said in a chat (`#359`): `/status <ref>` and a message that names a Ticket mean "tell me about *that*
 * Ticket", and the reply is the same standing line every time, read from the Store.
 *
 * The reference is resolved in code, never by a model, and never by a guess. A bare number is not an identity in a deployment
 * that watches a whole organisation — `#346` names an issue in every repository that has one — so a reference that names
 * several Tickets is answered with the candidates and resolves to none. The three refusals say what there is instead, in the
 * reply and in the Decision's report, as an answer's report says what it read. Authority is the status question's own: an
 * admitted sender, a direct message, the same per-chat window, and nothing to a bot. The lookup is strictly read-only: it
 * changes no Ticket, carries out no command, and records no state beyond the answer itself.
 */
import { ticketStage, type Ticket } from '../core/index.ts'
import { preview } from './views/text.ts'

/** How many candidates a reply lists, the cards its source shows of the runtime's open Tickets: no more than that. */
export const MAX_CANDIDATES = 8
/** How much of a Ticket's title, a question or a report a standing line keeps. */
const TEXT_CHARS = 80
/** The least of a reference that is read as a Ticket's id: three hex digits, a prefix a person types of one. */
const ID_PREFIX = /^[0-9a-f]{3,}$/iu

/** A Ticket's stage in the panel's words: the stage `ticketStage` classifies, or how the Ticket ended. */
export function ticketState(ticket: Ticket): string {
  if (ticket.ended) return ticket.ended.outcome
  const stage = ticketStage(ticket)
  if (stage.stage === 'person') return `person/${stage.action}`
  return stage.stage === 'working' && stage.action ? 'working/queued' : stage.stage
}
/** A repository-qualified Thread key, `github:<owner>/<repo>#<number>`: an issue or a pull request the Ticket follows. */
const REF = /^github:([^#]+)#([1-9]\d*)$/u
/** The issue-style references a Ticket is known by, in the order it followed them: its origin issue first, its pull requests after. */
const pulled = (ticket: Ticket): { repository: string; number: number }[] =>
  (ticket.follows ?? []).flatMap(follow => { const [, repository, number] = REF.exec(follow.thread) ?? []
    return repository ? [{ repository, number: Number(number) }] : [] })
/**
 * Every repository a Ticket is known by: those its followed Threads name, and those its messages came from, so a Ticket its
 * own Threads do not qualify is still named by the repository its origin was reported in.
 */
const repositories = (ticket: Ticket): string[] => pulled(ticket).map(ref => ref.repository).concat(ticket.channels.flatMap(channel => {
  // A Ticket is read back from the Store as JSON, where the shape is a claim rather than a guarantee: a channel a migration or a
  // hand-edited row left without its address names no repository, rather than throwing inside a handler that must answer.
  const repository = channel.address?.repository
  return typeof repository === 'string' && repository ? [repository] : []
}))
/** Names in the runtime's own alphabetical order, whatever a locale would make of them: the one a reply lists them in. */
const byName = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0
/** The distinct short names of `repositories`, in order: what an unknown short name is answered with. */
const shortNames = (repositories: readonly string[]): string[] =>
  repositories.map(repository => repository.split('/').at(-1)!).filter((name, index, all) => all.indexOf(name) === index)
/** Whether `ref` names `ticket`, whose repository short name is `short` and whose number is `number`. */
const names = (ticket: Ticket, short: string, number: number): boolean => pulled(ticket)
  .some(ref => ref.repository.split('/').at(-1)!.toLowerCase() === short && ref.number === number)

/** How one Ticket stands, as the store holds it: what a standing line names. */
export interface TicketStanding {
  /** The Ticket's id, as the runtime keys it and a person may name it whole or by a prefix. */
  ticket: string
  title: string
  /** Which Ticket it is: the repository short name and number it is known by, or its title when no Thread says one. */
  known: string
  /** Its stage, or how it ended (see `ticketState`). */
  state: string
  /** Who holds it now: the question it waits for, or the assignment its worker holds. */
  holder: string
  /** Its last report: what its worker last reported, and the start of what it said. */
  report?: { state: string; summary: string }
  /** The pull request it follows, where it follows one. */
  pull?: string
  /** How it ended, and the person's or the host's reason where the store kept one. */
  ended?: { outcome: string; reason?: string }
}

/** The standing of `ticket`, read as the store holds it now. */
export function standingOf(ticket: Ticket): TicketStanding {
  const assignment = ticket.assignments.at(-1)
  const pull = pulled(ticket).at(-1)
  const title = preview(ticket.title, TEXT_CHARS)
  const stage = ticketStage(ticket)
  return { ticket: ticket.id, title, known: pull ? `${pull.repository.split('/').at(-1)}#${pull.number}` : title, state: ticketState(ticket),
    holder: ticket.ended ? `none: ended by ${ticket.ended.by}`
      : ticket.attention ? `a person: the question “${preview(ticket.attention.question, TEXT_CHARS)}” waits for an answer`
        : !assignment ? 'no assignment yet'
          : stage.stage === 'working' && stage.action ? `assignment ${assignment.id}, queued to start`
            : `assignment ${assignment.id}, ${assignment.state}`,
    ...assignment?.report ? { report: { state: assignment.report.state, summary: preview(assignment.report.summary, TEXT_CHARS) } } : {},
    ...pull ? { pull: `${pull.repository}#${pull.number}` } : {},
    ...ticket.ended ? { ended: { outcome: ticket.ended.outcome,
      ...ticket.ended.reason ? { reason: preview(ticket.ended.reason, TEXT_CHARS) } : {} } } : {} }
}

/**
 * Why a reference named no one Ticket: a repository short name the runtime does not know, which is answered with the names
 * that exist; a short name two repositories share, which is answered with the full names to choose between; or a word that
 * names no Ticket at all.
 */
export type Refusal = { refusal: 'unknown-repository'; what: string; known: string[] }
  | { refusal: 'ambiguous-repository'; what: string; known: string[] }
  | { refusal: 'unknown'; what: string }
/** What a reference resolved to, or the Tickets it named instead: a resolution the chat can read. */
export interface Found { standing?: TicketStanding; candidates: TicketStanding[]; refusal?: Refusal }
/**
 * What a message asks about: `ref` the reference it names, `unknown` a `/status` this runtime cannot read as a reference,
 * and neither for `/status` alone, which asks the runtime's card.
 */
export interface Asked { ref?: string; unknown?: string }

/** What a reference names, when it names one: `<repo>#<number>`, `<owner>/<repo>#<number>` or a bare `#<number>`. */
const REFERENCE = /^(?:([\w.-]+)\/)?(?:([\w.-]+))?(#[1-9]\d*)$/u
/**
 * The reference a message asks about, when it asks about one: what follows `/status`, or — in a message that is no command —
 * the one issue-style reference it names. A message naming several asks about none of them, and `/status` with no reference is
 * the runtime's card, as it always was.
 */
export function statusRef(text: string): Asked {
  // A command is its first word, and the reference is the next one: no expression here has to scan a message's whole length.
  const opened = text.trim().match(/^\/status(?:@\w+)?/iu)
  if (opened) {
    const rest = text.trim().slice(opened[0].length).trim()
    if (!rest) return {}
    // `/status` takes one reference: a usage line, a second word or a verb is a command this runtime does not carry out.
    return REFERENCE.test(rest) || (rest.split(/\s+/u).length === 1 && !/[#/]/u.test(rest)) ? { ref: rest } : { unknown: rest }
  }
  const found = [...text.matchAll(/(?:^|[^\p{L}\p{N}_#/&-])((?:[\w.-]+\/)?[\w.-]+#\d+|#\d+)(?![\p{L}\p{N}_])/gu)]
  // A message that names one of them, in a direct message that is no command and asks for no work, is a question about it.
  return found.length === 1 ? { ref: found[0]![1]! } : {}
}
/** Whether `word` is a word of `ticket`'s title, matched whole and case-insensitively. */
const titled = (ticket: Ticket, word: string): boolean =>
  ticket.title.toLowerCase().split(/[^\p{L}\p{N}]+/u).includes(word.toLowerCase())

/**
 * Resolve `ref` against `tickets`, in the order `#359` fixes and never by a guess: a Ticket's id or an unambiguous prefix of
 * one; `<repo>#<number>` by the repository's short name, whose absence or ambiguity is a refusal naming the short names there
 * are; a bare `#<number>` only when exactly one Ticket has it; and a word of a title only among live Tickets, and only when
 * exactly one matches. A reference naming several Tickets resolves to none of them: it answers with them as candidates.
 */
export function resolveTicket(tickets: readonly Ticket[], ref: string): Found {
  const one = (list: readonly Ticket[]): Found => list.length === 1 ? { standing: standingOf(list[0]!), candidates: [] }
    : { candidates: list.slice(0, MAX_CANDIDATES).map(standingOf) }
  // 1. The runtime's own key, whole or an unambiguous prefix: a hex id no title or number is.
  if (ID_PREFIX.test(ref)) {
    const exact = tickets.filter(ticket => ticket.id.toLowerCase() === ref.toLowerCase())
    const prefix = tickets.filter(ticket => ticket.id.toLowerCase().startsWith(ref.toLowerCase()))
    const found = exact.length ? exact : prefix
    if (found.length) return one(found)
  }
  const reference = REFERENCE.exec(ref)
  if (reference) {
    const [, owner, name, hash = ''] = reference
    // The number the reference ends in: what a Ticket carrying it is named by.
    const number = Number(hash.slice(1))
    const short = name?.toLowerCase(), target = owner && name ? `${owner}/${name}`.toLowerCase() : undefined
    const known = [...new Set(tickets.flatMap(repositories))].sort(byName)
    // 2. `<repo>#<number>`: the repository short name the Source reports it by. An unknown or ambiguous one is refused with the
    // names there are rather than searched for in a repository that may not be meant.
    if (short) {
      // The owner sharpens the short name; one that names no repository here is no more a repository than an unknown name is.
      if (target && !known.some(repository => repository.toLowerCase() === target))
        return { candidates: [], refusal: { refusal: 'unknown-repository', what: `${owner}/${name}`, known: shortNames(known) } }
      const repos = known.filter(repository => repository.split('/').at(-1)!.toLowerCase() === short
        && (!target || repository.toLowerCase() === target))
      if (!repos.length) return { candidates: [], refusal: { refusal: 'unknown-repository', what: name!, known: shortNames(known) } }
      // Two repositories of one organisation with the same short name are told apart by the owner, or not at all.
      if (repos.length > 1) return { candidates: [], refusal: { refusal: 'ambiguous-repository', what: name!, known: repos } }
      // A number no Ticket carries in that repository has no Ticket to answer with; it is not a word of a title.
      const found = tickets.filter(ticket => names(ticket, short, number))
      return found.length ? one(found) : { candidates: [], refusal: { refusal: 'unknown', what: ref } }
    }
    // 3. A bare number is an identity only when exactly one Ticket in the runtime has it, whatever repository it is in.
    const bare = tickets.filter(ticket => pulled(ticket).some(item => item.number === number))
    if (bare.length) return one(bare)
  }
  // 4. A word of a title, among live Tickets only: a word of a title names work, not a record.
  const live = tickets.filter(ticket => !ticket.ended && titled(ticket, ref))
  return live.length ? one(live) : { candidates: [], refusal: { refusal: 'unknown', what: ref } }
}

/** What a standing line's answer is made of: the Ticket and the line composed for it. */
export interface TicketAnswer { text: string; report: Record<string, unknown> }
/** How `ticket` stands, one fact to a line: what it resolved to, who holds it, its last report, its PR, and how it ended. */
export function standingLine(standing: TicketStanding): string {
  const lines = [`Ticket ${standing.known} · Ticket ${standing.ticket} · ${standing.title}`, `Stage: ${standing.state}`, `Holder: ${standing.holder}`,
    `Last report: ${standing.report ? `${standing.report.state}: ${standing.report.summary}` : 'none yet'}`]
  if (standing.pull) lines.push(`Pull request: ${standing.pull}`)
  if (standing.ended) lines.push(`Ended: ${standing.ended.outcome}${standing.ended.reason ? ` — ${standing.ended.reason}` : ''}`)
  return lines.join('\n')
}
/** One candidate as a reply lists it, the stage the standing line names among them. */
const candidate = (standing: TicketStanding): string => `- ${standing.known} · Ticket ${standing.ticket} · ${standing.state} · ${standing.title}`
/** The sentence that says a reference named several Tickets, resolving to none: the candidates, and how to name one of them. */
function candidates(what: string, list: readonly TicketStanding[]): string {
  return `“${what}” names ${list.length} Tickets, so no one Ticket is answered:\n${list.map(candidate).join('\n')}`
    + `\nName one by its id or by its repository and number (${list[0]!.known.split('#')[0]}#<number>).`
}
/** The reply a reference that resolved to one Ticket gets. */
export function ticketAnswer(found: Found, ref: string): TicketAnswer {
  // Candidates are read in a fixed order, the one the Store keeps them in whatever order a caller listed them, so a reply is
  // the same answer every time it is composed from the same store.
  const list = found.candidates.slice().sort((a, b) => byName(a.ticket, b.ticket))
  // A resolution is named: what the reference became is read in the reply, never taken on faith.
  if (found.standing) return { text: standingLine(found.standing), report: { resolved: found.standing.ticket, ref,
    known: found.standing.known, state: found.standing.state, candidates: [] } }
  if (list.length) return { text: candidates(ref, list), report: { resolved: null, ref, candidates: list.map(item => item.ticket) } }
  const miss = found.refusal ?? { refusal: 'unknown', what: ref }
  if (miss.refusal === 'unknown-repository' || miss.refusal === 'ambiguous-repository') {
    const why = miss.refusal === 'unknown-repository' ? `No repository “${miss.what}” is known to this runtime`
      : `Two repositories are called “${miss.what}”`
    return { text: `${why}${miss.known.length ? `; it knows ${miss.known.join(', ')}` : ' yet, and it knows none'}.`
      + `\nName the Ticket by its repository and number, such as ${miss.known.at(0) ?? '<repo>'}#<number>.`,
    report: { resolved: null, ref, refusal: miss.refusal, known: miss.known } }
  }
  return { text: `No Ticket of this runtime matches “${miss.what}”, so there is none to report.`, report: { resolved: null, ref, refusal: 'unknown' } }
}
