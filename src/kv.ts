/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { PromptVersion } from './app/prompts.ts'
import type { SandboxRecord } from './app/sandbox.ts'
import type { SettingsVersion } from './app/store.ts'
import type { SettingsSave } from './policy.ts'
import type { Retry } from './sources/github.ts'
import type { CiCache } from './sources/github-read.ts'
import type { CapabilityDeniedAggregate, CapabilityDeniedCounter } from './app/capability-denials.ts'
import type { ReviewRecord } from './review/records.ts'
import type { ReviewHeadLedger } from './review/heads.ts'
import type { DeliveredRequest } from './app/requests.ts'
import type { ConsumptionEntry } from './app/consumption.ts'
import type { DeliveryRecord, TrackedClaims, WakeHint, WebhookStatus } from './sources/github-webhook.ts'

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Migrations: the instant the last migration committed; notification reads never reach past it. */
  migration: { watermark: record<string>('migration-watermark') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /** The built-in text of a prompt part an override was edited from, by its `base`, which shows what an upgrade changed. */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /**
   * Delivered requests: one entry per candidate-card delivery to the main Session, by the Trigger it delivered, so a save can
   * show that the Trigger it cites is a request this Session received (`docs/design/agent-config-mutation-approval.md` §5).
   */
  requests: { delivered: family<DeliveredRequest, [triggerId: string]>('request-delivered:') },
  /**
   * Consumption: one entry per Trigger that spent a configuration-mutation request, keyed by Trigger id and holding the
   * change digest claimed under it. `pending` holds the Trigger until an operator resolves it; `confirmed` is durable.
   */
  consumption: { entry: family<ConsumptionEntry, [triggerId: string]>('config-consumption:') },
  /** Runtime: the main Session's ID. */
  runtime: { masterId: record<string>('master-id') },
  /** Sandbox: one durable lifecycle record per Worker execution container, keyed by its generation-derived id. */
  sandbox: { record: family<SandboxRecord, [id: string]>('sandbox-record:') },
  /** Worker capability denials: one bounded tool and refusal-class counter per Ticket, and one bounded aggregate for state polls. */
  capability: { denied: family<CapabilityDeniedCounter, [ticketId: string]>('capability-denied:'),
    deniedAggregate: record<CapabilityDeniedAggregate>('capability-denied-aggregate') },
  /**
   * Reviews: one record per (repository, pull request, reviewed head, engine), keyed by the canonical review job key
   * (`<repository>#<pr>@<headSha>:<engineFingerprint>`, the repository lowercased), written once and read back by the
   * same key. See docs/016-reviewer-workflow.md.
   */
  review: { record: family<ReviewRecord, [key: string]>('review-record:'),
    /** The heads one pull request was seen at, with the host's monotonic generation of each; see docs/015. */
    heads: family<ReviewHeadLedger, [repository: string, prNumber: number]>('review-heads:', (repository: string, prNumber: number) => `${repository.toLowerCase()}#${prNumber}`) },
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:') },
  /** Schema 11 migration: legacy main-Session queues imported into the effect table. */
  queues: { relays: record<{ id: string; text: string }[]>('relay-queue'), unsubscribed: record<string[]>('subscription-results'),
    prompts: record<number | null>('prompt-notification'), settings: record<number | null>('settings-notification') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /** Shared Source polling: instant (epoch ms) of each subscribed Thread's last poll attempt, pacing active and dormant Threads. */
  poll: { at: family<number, [thread: string]>('poll-at:') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads;
   * per-stream cursor, start times by kind, and ETag; default-branch CI state; per-PR CI fingerprint and revision (`revision`
   * counts reported CI changes so each produces a distinct Trigger ID); per-page CI caches with their ETags, next links and topology validation time;
   * and the last observed rate-limit remaining for the budget guard; per-repository default-branch commit read position for
   * revert detection; and the trail of webhook wakes that found nothing, oldest first (docs/018 §6).
   */
  github: { since: record<string>('github-since'), retries: record<Record<string, Retry>>('github-retry'),
    cursor: family<string, [ref: string]>('github-cursor:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    commits: family<{ since: string }, [repository: string]>('github-commits:'),
    branchCi: record<{ repository?: string; branch?: string; failures?: string[]; revision: number } & CiCache>('github-branch-ci'),
    /** The open pull requests each Ticket branch had, and when that listing answered, from one polling round to the next. */
    branches: record<Record<string, { at: string; branch: string; pulls: { number: number; head: string }[] }>>('github-branches'),
    ci: family<{ fingerprint: string; revision: number } & CiCache, [ref: string]>('github-ci:'),
    budget: record<number>('github-rate-remaining'),
    /** The wake trail: one line per wake that looked and found nothing, with the instants it looked. */
    wakes: record<string[]>('github-wakes') },
  /**
   * Webhook ingress: one delivery record per claimed delivery, the wake hint a delivery leaves for the poller, and the
   * ingress's own counters for retention and rejections. `delivery` is keyed by the family plus the full SHA-256 of the
   * delivery id, so listing the family lists the records; see docs/018-github-webhooks.md.
   */
  webhook: { delivery: family<DeliveryRecord, [digest: string]>('github-webhook-delivery:'),
    wake: record<WakeHint>('github-webhook-wake'),
    /** Delivery digests this process claimed, oldest first, bounded to the cap it reports; the keeper prunes it. */
    tracked: record<TrackedClaims>('github-webhook-tracked'),
    status: record<WebhookStatus>('github-webhook-status') },
  /**
   * Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:') },
  /** Telegram Source: next update offset and the bounded message-id -> Thread mapping rows for replies. */
  telegram: { offset: record<number>('telegram-offset'),
    thread: family<{ threadId: string; triggerId?: string; at: string }, [chatId: string, messageId: string]>('telegram-thread:') },
}
