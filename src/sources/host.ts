/** Host and context interfaces connecting Source plugins to the application; also imported by the web panel, so it must not import Node-only modules. */
import type { ChannelRef, ReceiveResult, OutboundMessage, Regret, Thread, ThreadFact, ThreadRef, Ticket, Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import type { Deployment } from '../deployment.ts'
import type { SourceRegistry } from './registry.ts'
import type { SetupProblem } from '../setup.ts'
import type { Family, Key } from '../kv.ts'
import { fill } from '../infra/text.ts'
import type { SourceKind } from './kind.ts'

/** Fixed English health templates (`{name}` placeholders); the panel localizes each `code` in the interface language. */
export const HEALTH_TEXT = {
  setupPending: 'Waiting for the deployment check',
  sourceOff: 'Off',
  sourceAbsent: 'Not loaded here: this profile has no {row} row',
  feishuCliUnset: 'The Source is on, and its bot lark-cli is not set',
  feishuBotMissing: 'Waiting for the Feishu bot',
  telegramCredentialUnset: 'The Telegram Source is on, and its bot credential {ref} is not set',
  webhookSecretUnset: 'The Webhook ingress is on, and its secret {ref} is not set',
  webhookBindFailed: 'The Webhook ingress could not bind 127.0.0.1:{port}: {error}',
  webhookAtCapacity: 'The Webhook ingress holds its {cap} delivery records; a delivery is retried after {retryAt}',
  pollFailures: '{count} consecutive failed polls; last: {error}',
  rateLimit: 'GitHub rate limit exceeded: {error}',
  budgetGuard: 'GitHub rate-limit headroom is low ({remaining} remaining); polling every {interval}s',
  scratchFull: 'The scratch root {path} is full ({error}), so Worker files cannot be written there',
  scratchUnwritable: 'The scratch root {path} cannot be written ({error}), so Worker files cannot be written there',
  operatorCredentialActive: 'The operator credential {operator} is usable until {expiresAt}',
  operatorCredentialExpired: 'The operator credential {operator} expired at {expiresAt}; the instance cannot be administered until '
    + 'a valid bootstrap credential is provisioned at {file} and adopted',
  operatorCredentialMissing: 'The operator credential {operator} expired at {expiresAt}, and the bootstrap credential {file} cannot '
    + 'be re-adopted: {error}',
  operatorCredentialAbsent: 'No operator credential: the deployment provisions no bootstrap.credentialFile, so only the instance '
    + 'token reads',
  evalModeAuto: 'The eval mode is {mode}: an inferred candidate that matches a rule is accepted',
  evalModeOff: 'The eval mode is {mode}: no inferred candidate is accepted, so only explicit requests become Tickets',
  evalModeObserving: 'The eval mode is {mode}: inferred candidates are assessed and recorded as would accept, and no Ticket is '
    + 'created from one, so this instance observes rather than acts',
  evalModeObservingUnsaved: 'The eval mode is {mode}, the schema default: the eval block was never saved here (revision {revision}), '
    + 'so inferred candidates are assessed and recorded as would accept, and no Ticket is created',
} as const
export type HealthCode = keyof typeof HEALTH_TEXT
/**
 * `starting` is the only transient state and `error` the only fault. `ready` means the part runs; `paused` means it is
 * stopped but not broken (switched off, still waiting for its credential); `absent` means it is deliberately not part of
 * this deployment, as an optional plugin row this profile does not load, so a summariser that treats `paused` as pending
 * reads it as neither pending nor failing.
 */
export type HealthState = 'starting' | 'ready' | 'paused' | 'absent' | 'error'
export type Health = { state: HealthState; detail: string; at?: string; code?: HealthCode; values?: Record<string, string> }
export function health(state: Health['state'], code: HealthCode, values: Record<string, string> = {}): Health {
  return { state, detail: fill(HEALTH_TEXT[code], values), code, ...Object.keys(values).length ? { values } : {} }
}
export interface SourceHost {
  readonly sources: SourceRegistry
  /**
   * The GitHub Source's webhook context, built on request so the ingress plugin exists only while its row loads: it
   * reports the Webhook health entry and reads the GitHub Source's configuration through the same seam. A host without
   * the ingress plugin, such as a test fixture, need not provide it.
   */
  webhookContext?(): SourceContext
  /**
   * Registers a listener the Webhook plugin calls after it writes a wake hint, so the GitHub poller's sleep ends at once
   * instead of at the next interval; returns the unsubscribe. A host without the poller loaded need not provide it.
   */
  onWake?(listener: () => void): () => void
  /**
   * Registers a listener the Settings service calls after any save that could change the GitHub Source's `webhooks`
   * block; the Webhook plugin re-reads the block and moves its listener to match.
   */
  onWebhookSettings?(listener: () => void): () => void
  /** Returns the context for one Source kind; its `report` writes only the health entries declared by the kind. */
  context(kind: KindDeclaration): SourceContext
}
/** Display label, URL, and facts (`null` removes a fact) that a Source publishes on a Thread. */
export interface ThreadDescription { label?: string; url?: string; facts?: Record<string, ThreadFact | null> }
/** Application capabilities exposed to a Source kind for reading state, ingesting triggers, managing threads/tickets, and reporting health. */
export interface SourceContext {
  readonly deployment: Deployment
  readonly commands: Commands
  /**
   * The Executor's own settings: the base clone it prepares each Ticket workspace from, whose `origin/<branch>` the Source reads a
   * Ticket's branch from (#362). A host without one, such as a test fixture, reads branches from GitHub's pull requests alone.
   */
  readonly executor?: { baseClone: string; baseCloneTemplate: string; baseCloneRoots: string[] }
  readonly ready: Promise<void>
  /**
   * Rings the poller that waits on this context — the Webhook plugin calls it once a wake hint has committed, so the
   * sleeping GitHub poller starts its next round at once. A context without a poller to ring omits it.
   */
  ringWake?(): void
  /** True once setup resolved the repository and accounts; Sources poll only then. */
  configured(): boolean
  /** Setup problem keeping this Source's account from running; only the Feishu bot check reports one. */
  readonly problem?: SetupProblem | undefined
  /** Returns a Source's configuration while enabled, or undefined while disabled or uninstalled. */
  config<C extends Record<string, unknown>>(kind: string): C | undefined
  /** Ingests a trigger into the Engine and schedules the next evaluation pass; callers should await completion before advancing read cursors. */
  receive(trigger: Trigger): ReceiveResult | Promise<ReceiveResult>
  atomic<T>(work: () => T): T
  /** Source-scoped KV records (such as read cursors); setting `undefined` removes an entry. */
  /** Source-scoped KV records; a context also names the store behind them, which the ingress's save rule is keyed by. */
  readonly state: { get<V>(key: Key<V>): V | undefined; set<V>(key: Key<V>, value: V | undefined): void
    keys<V>(family: Family<V, never>): Key<V>[]; readonly store?: object }
  threads: {
    get(key: string): Thread | undefined
    subscribed(source: string): Thread[]
    describe(key: string, description: ThreadDescription): void
    /** Sets or removes (`undefined`) keys in a Thread's `meta` after rereading it; a missing Thread is left alone. */
    patch(key: string, meta: Record<string, unknown>): void
  }
  tickets: {
    get(id: string): Ticket | undefined
    /** Open tickets, newest first. */
    open(): Ticket[]
    /** All tickets, newest first. */
    list(): Ticket[]
    /** Binds an open ticket to follow a Source Thread (`own` when opened by the ticket) so the Thread's close, not a ready report, ends the ticket. */
    bindThread(id: string, thread: ThreadRef, own: boolean): void
    /** Reports that a followed Thread closed at `at`; each open ticket following it ends once no `own` Thread remains open and no resumed work is still running. */
    threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void
    /** Records a revert fact on a ticket's disposition; observational only, with no new ticket and no notification. */
    recordRegret(id: string, regret: Regret): void
    /**
     * Records that the branch a Ticket's own work is on is `branch`, and, once known, the pull request (`prThread`) it opened: a
     * merge of that pull request ends the Ticket whether or not anything followed it first (see `merged`).
     */
    branch(id: string, branch: string, prThread?: string): void
    /** Records that the open pull request `prThread` was opened from `branch`, an open Ticket's own, which then follows it. */
    claim(prThread: string, branch: string): boolean
    /**
     * Reports that a pull request closed merged, and that its branch is an open Ticket's own work (`claimed`): the Ticket that
     * follows it, or opened it from its branch, ends with it once its work is finished.
     */
    merged(thread: ThreadRef, prThread: string, branch: string, at: string, claimed: boolean): void
    /** The branches open Tickets' own work is on, each once: the ones a Source looks for open pull requests on. */
    branches(): string[]
  }
  triggers: { get(id: string): Trigger | undefined; /** The newest Trigger on a Thread. */ latest(thread: string): Trigger | undefined }
  notify(message: OutboundMessage): void
  /** Reports the state of one of this kind's declared health entries; throws for undeclared entry names. */
  report(entry: string, health: Health): void
}
export const sourceContext = (host: SourceHost, kind: SourceKind): SourceContext => host.context(kind)
/** What a context needs to know of its kind: its id, and the health entries it declares (a list, or a function read once at registration). */
export interface KindDeclaration { readonly kind: string; readonly health: readonly string[] | (() => string[]) }
