# 011 Telegram Source (RFC)

Status: **Proposed RFC; Slice 1 (text-only Telegram Source) and the `/id`/`/start` bootstrap reply are implemented, with the real-runtime credential gate still unverified. The remaining Slice 2–5 work remains proposed.**

This document designs Telegram as a first-class Source and Channel for dsh-superagent, and
sets the boundary for using one deployment as the maintainer of an
[agent-federation](https://github.com/agent-federation/) organization. It also records the
security boundary for later MCP capabilities and AP2 payments. It follows the Source model
in [001 Domain model](001-domain.md), Policy in [002 Authorization](002-authorization.md),
execution in [003 Execution](003-execution.md), the Source recipe in
[008 Cookbook](008-cookbook.md), and organization scope in
[009 Organization scope](009-organization-scope.md).

The target operating loop is:

```text
Telegram message (DM, group mention, or forum topic)
  -> telegram Source
  -> Trigger
  -> Policy / Admission
  -> Eval (orchestrator classifies: status, bug, feature, report, …)
  -> Ticket
  -> Worker Session (code, logs, metrics, GitHub, MCP, skills, subagents)
  -> report / PR / issue / artifact
  -> Outbox
  -> Telegram reply in the original chat/thread
```

## Goals

- Make Telegram a native Source kind (`telegram`) with a Channel, Policy part, settings
  form, health entries and tests, mirroring the Feishu Source where the two fit.
- Accept requests from direct messages, groups and forum topics, with a stable mapping from
  Telegram conversations to dsh-superagent Threads.
- Preserve the domain rules: only allowed people originate work, only Eval creates Tickets,
  follow-ups in a Ticket's Thread reach its Worker, and replies use the Outbox with receipts
  and retries.
- Support one superagent deployment watching the `agent-federation` GitHub organization,
  with Telegram as the human intake surface.
- Leave explicit seams for later MCP servers/skills and for a separate, bounded payment
  capability using [AP2](https://ap2-protocol.org/) — without putting wallet keys on the
  agent host.
- Produce enough detail that an independent review can audit the design before any code is
  written.

## Non-goals for the first implementation

- **Not a Telegram remote control for DSH Sessions.** We do not mirror the Web UI, bind
  Telegram topics to arbitrary DSH Sessions, or forward `ask_user_question`/approval UI.
  That is what generic DSH Telegram plugins and `dsh-notifier` do; it bypasses the
  superagent Policy/Ticket model.
- **Not a replacement for `dsh-notifier`.** See [Considered alternatives](#considered-alternatives).
- **No media in slice 1.** Text and captions only; inbound/outbound files are a later slice
  behind a typed artifact contract.
- **No proactive org-wide scanning.** Organization Stage 1 (mentions, notifications,
  subscribed Threads) is the starting point; Stage 2 streams remain separate work.
- **No payments or wallet keys.** AP2 is a future phase behind an isolated signer; nothing
  in the Telegram Source touches payment credentials.
- **No rich Telegram UI framework.** No inline keyboards, command menus or admin console in
  v1. The bare `/id` and `/start` bootstrap replies are implemented; they are the only
  commands and create no Trigger, Ticket or Decision.

## Why not reuse an existing Telegram plugin?

Evaluated alternatives:

| Option | Why it is not the Telegram Source |
| --- | --- |
| [`dsh-notifier`](https://github.com/THEWOLFWALKER/dsh-notifier) (`0.13.1`) | It is a notification/remote-control plane, not a Source. Its published peer range is the DSH `0.1.7-*` family; issue #49 reports activation blocked on DSH `0.2.0-rc.2` (peer gate plus static `connection` inject). The `dev` branch moved to `0.2.1-rc.5`; no `0.3.0-rc.4` release is declared. It also owns Telegram `getUpdates`, so sharing a bot token with a Source would cause `409 Conflict`. |
| Generic DSH Telegram plugins (`@soffits/dsh-telegram-bot`, `dsh-telegram-connector`, `@junerver/dsh-telegram`, `dsh-telegram-plus`, etc.) | They connect Telegram to DSH Sessions as a phone frontend. Useful as an operator remote control, but they bypass superagent Policy/Admission/Ticket/Ticket-Thread semantics and would let a chat message drive the main Session directly. |
| A separate webhook gateway or queue | Adds a service, credentials and a failure domain for a Bot API that is already an HTTP long-poll/JSON API. Reconsider only if a public webhook is required. |

If an operator wants phone control of DSH Sessions, install one of the generic plugins
separately, in a profile where that is acceptable, and use a **different bot token** from
the superagent Telegram Source.

## Architecture

### Components

| Component | Responsibility |
| --- | --- |
| `telegram` Source plugin | Owns `getMe`, long polling, offset persistence, event normalization, scope, Trigger translation, health, and optional local thread-context cache |
| Telegram Channel | Sends replies through Bot API `sendMessage` (and later `sendDocument`/`sendPhoto`), maps `message_id`/thread addresses, splits long text, maps permanent errors to `gone` |
| Policy part | Allowed Telegram user IDs and bot list (if any), admission rows per chat/`other`/`direct`, explicit rules |
| Settings UI | Form generated from the Source kind's fields, chat rows, template names; bot identity shown as a fact |
| Outbox | Existing reliable delivery with persistent receipts and retry effects; no Telegram-specific bypass |
| Panel | Existing Source/Trigger/Ticket views; health and dropped reasons use existing codes/UI |

### Configuration

Proposed `TelegramConfig` (validated with zod, defaults receive nothing):

```text
tokenEnv: string                 # env/credential reference name, default TELEGRAM_BOT_TOKEN
chats: [{ chatId: string, name?: string, listen: 'mentions' | 'all' }]
otherChats: 'none' | 'mentions'
directMessages: boolean          # default true
pollTimeoutSeconds: number       # advanced, default 25 (Bot API long-poll timeout)
```

- `chatId` is Telegram's numeric chat id, stored as a decimal string (groups are negative,
  forum supergroups are `-100…`). Unlike Feishu, the Bot API has no endpoint to list all
  chats the bot is in, so the setup form cannot offer a full chooser; in a private chat
  sending `/id` or `/start` replies with the chat id, topic id (`none` outside a topic) and
  sender id, while a group or forum topic with Privacy Mode enabled needs the bot's
  username: `/id@<bot username>` or `/start@<bot username>` (the Current bot fact shows
  it). Chat labels can be refreshed with `getChat`.
- **ID serialization:** all Telegram ids (chat id, message id, user id, topic id) are
  stored as decimal strings throughout the domain, matching `ActorRef.id: string`,
  `Channel.address: Record<string, string>`, `AllowedSchema`'s string `id`, and the shared
  policy/authorization gates. Only the Bot API boundary parses them to/from JSON numbers
  (or passes `chat_id` as a string, which the Bot API accepts). Negative group chat ids
  keep their leading `-`.
- **Credentials (resolved seam):** `tokenEnv` is a DSH `CredentialRef` (a POSIX
  environment-variable-shaped name, default `TELEGRAM_BOT_TOKEN`), not a literal secret.
  The host Source/Channel imports `credentialRef`, `resolveCredentialRef` and
  `credentialRefConfigured` from `@deepseek-ai/dsh-credentials` (0.3.0-rc.4). Per Bot API
  operation it resolves through the mounted `ctx.credentials` provider — in the default
  composition `@deepseek-ai/dsh-credentials-local`, backed by
  `$DSH_HOME/.credentials.yaml` (owner-only `0600`) — and falls back to the frozen launch
  environment only when no provider is mounted. Settings and the panel read
  `describe`/`credentialRefConfigured` for the configured flag, never the value. Rotating
  the credential applies to the next operation (re-resolve per call; optionally reconnect
  the poller on `credentials/reference-updated`).
- **Credential boundary to Workers:** the resolved token exists only in host Source/Channel
  memory and in the Bot API request. It is never put in `SourceKind.environment.variables`,
  execution-environment settings, settings JSON, `Trigger.meta`, `Channel.address`, Worker
  prompts, logs, health details, panel responses or error text. `dsh-credentials-local`
  never materializes secrets into `process.env`, and DSH's subprocess runtime strips
  credential-shaped environment variables (`KEY|PASSWORD|SECRET|TOKEN`) from child
  processes; the launch-environment fallback is therefore acceptable only because the
  variable is not added to the execution environment and is stripped from worker children.
  Bot API errors are reduced to an error code/description with the token-bearing URL and
  headers redacted.
- **Honest isolation limit:** `dsh-credentials-local` is a same-UID file. Workers run with
  full shell access as the operator's OS user and could read `$DSH_HOME/.credentials.yaml` if
  they deliberately look for it. This seam guarantees non-disclosure through normal config,
  environment and diagnostics paths, not OS-level isolation from a compromised Worker; hard
  isolation requires a distinct OS/container boundary for Workers or an external credential
  provider (consistent with the dedicated-account note in [006 Deployment](006-deployment.md)).
  A dedicated Unix account used for the whole DSH deployment does not isolate Workers from the
  DSH host or plugin when both run under that same account.
- **Implementation gate (unverified):** credential/Bot API code was merged in PR #22, but the
  real DSH 0.3.0-rc.4 launcher/runtime gate was not verified because that environment had no
  runnable `dsh`; unit tests cover the credential seam and redaction with fakes. Before relying
  on the gate, verify on the real launcher/runtime that the superagent profile mounts a
  credentials provider, a stored ref resolves through `ctx.credentials`, a missing/empty ref
  reports setup/health without echoing a value, `env` inside a Worker contains no token (and no
  variable matching the token name), and rotating the ref takes effect on the next Bot API
  operation without a restart. If the profile cannot mount the provider, stop and choose an
  external provider; do not fall back to putting the token in worker-visible config.
- Setup probes `getMe` to resolve the bot's numeric id and username when the token resolves.
  A missing token leaves the bot identity unresolved; a failed probe is logged without the
  token, and the Source reports credential or polling health rather than echoing the secret.
  The bot identity is a read-only fact in the form.
- Saving `tokenEnv`/bot identity restarts the deployment like other deployment fields, or
  the Source reconnects its poller after a settings save.

### Thread and message identity

Telegram message ids are unique only within a chat, so all ids include `chatId`.

- Trigger id: `key('telegram', chatId, messageId)` (deterministic; redelivery after a crash
  deduplicates).
- Thread id mapping:
  - **Forum topic** (`message_thread_id` present): `<chatId>:topic:<message_thread_id>`.
    Every message in the topic shares the Thread; a topic is the natural work thread.
  - **Direct message without a topic:** reply-chain root. If the message replies to a known
    message, reuse the root stored for that message; otherwise the message itself is the
    root. New unrelated DM messages therefore create separate Threads instead of fanning out
    to every earlier Ticket.
  - **Group without topics:** same reply-chain rule, resolved through the stored
    `message_id -> root` map. A reply to the bot's result stays on that Ticket's Thread.
- The Source keeps a bounded KV **family** (one row per message, not one large JSON map),
  `telegram-thread:<chatId>:<messageId> -> { threadId, triggerId?, at }`, for received
  and sent Telegram messages, so replies to bot messages resolve to the right Thread without
  rewriting all mappings on every message. Retention and eviction are **binding**:
  - **Protected entries:** an entry is never evicted while its derived Thread has any
    non-ended Ticket subscribed to or following it (checked through
    `ctx.threads.get(threadKey)` plus `ctx.tickets.get(ticketId)`), or while that Thread has
    pending or evaluating Triggers. Protected entries also ignore the TTL.
  - **Inactive entries:** retain for a default TTL of 30 days, and cap the family at a
    default of 50,000 entries per Source (advanced config/constants). A sweep at startup
    and hourly removes expired rows and then the oldest inactive rows over the cap, deleting
    individual rows in a transaction; if every entry is protected, it evicts nothing and
    reports the growth in the poller/health detail rather than breaking active Threads.
  - **After Ticket end:** entries stay until the normal TTL/cap sweep, so a follow-up
    within retention still reaches the ended Ticket and can resume it. Once evicted, a reply
    to the old bot message is a miss.
  - **Miss fallback:** on any lookup miss, derive the Thread root deterministically from
    `reply_to_message.message_id` (or the incoming `message_id` when not a reply) and start/
    use that Thread. Never guess or attach to an unrelated Ticket. Eviction therefore can
    turn an old reply into a new Thread, but never into the wrong one.
- `Trigger.meta` carries `chatId`, `messageId`, `direct`, `mentioned`, optional
  `threadId`/`topicId`, and `replyToMessageId`, with all ids serialized as decimal strings.
  `Channel.address` carries `chatId`, `messageId` and optional `topicId`, also as strings.
- Replies use `reply_parameters.message_id` with `allow_sending_without_reply` where
  appropriate, and `message_thread_id` for forum topics. If the originating message was
  deleted, the reply still goes to the chat/topic instead of failing permanently.

Telegram Bot API has **no chat-history endpoint** (unlike Feishu). The Source cannot
backfill history or fetch arbitrary surrounding messages. Consequences:

- Inbound messages are processed only as they arrive via `getUpdates`; later messages
  around a Thread are the stored Triggers that dsh-superagent already keeps.
- Slice 1 does not implement Feishu-style `threadContext.read` over remote history. A
  bounded local thread-message cache or an extension to expose stored Triggers to the
  assessor can be added later if assessment quality needs it; do not pretend history exists.
- Forwarded/quoted messages arrive as Telegram provides them; original external content is
  untrusted text.

### Scope and admission

Mirror Feishu's scope shape:

| Conversation | Scope | Admission row |
| --- | --- | --- |
| Direct message | listened if `directMessages`, `observed: false` | `direct` |
| Listed chat, `listen: 'mentions'` | listened, `observed: false` | `chatId` |
| Listed chat, `listen: 'all'` | listened, `observed: true` | `chatId` |
| Unlisted chat, `otherChats: 'mentions'` | listened for addressed messages, `observed: false` | `other` |
| Unlisted chat, `otherChats: 'none'` | filtered `chat_not_allowed` | — |

- Policy `allowed` lists Telegram numeric user ids as decimal strings (immutable) plus
  optional display names; `ActorRef.id` is the same decimal string. Usernames are mutable
  and never used for authorization.
- A message from an allowed user is `addressed: 'direct'` in a DM, or `'mention'` in a group
  when it contains a Telegram `mention`/`text_mention` entity for the bot, or replies to a
  message sent by the bot. That makes an explicit request and can stop a Ticket under the
  existing rules.
- `human: false` for bots; bot messages never become explicit requests or stops, matching
  the Policy model. Whether a bot allowlist is needed in v1 is optional; without it, bot
  messages are ignored/denied.
- **Bootstrap command:** a human message whose text is exactly `/id` or `/start` for private
  chats, or `/id@<bot username>` or `/start@<bot username>` for groups and forum topics
  (trimmed; the username must be this bot's), is answered directly through Bot API
  `sendMessage` with the numeric chat id, topic id (`none` when there is no forum topic)
  and sender id. With Privacy Mode enabled, Telegram delivers group commands only when
  addressed with the bot's username; the settings hint, deployment guide and RFC describe
  the group forms and point to the resolved Current bot username. It is handled before
  scope, Policy and Trigger translation, so it works in an unlisted chat or for an unlisted
  sender and creates no Trigger, Ticket, Decision or Thread. The `getUpdates` offset
  advances after the reply is sent; a transient send failure leaves it untouched for
  retry, while a Telegram `gone` error (blocked chat or missing target) advances past the
  update. Bot senders, commands with arguments (including `/start <payload>`) and
  non-command text are not bootstrap commands. The Source settings form and Policy user
  list carry a localized hint explaining the command, and the resolved bot identity
  remains visible as a read-only fact.
- Edits (`edited_message`) are ignored in v1; deleted messages produce no events from the
  Bot API. If edit handling is wanted later, the Trigger id must include an edit version.

### Inbound polling and ingestion

- Long-poll `getUpdates` with `allowed_updates: ['message']` (plus edits only if enabled),
  timeout from config. One poller per token; a `409 Conflict` is a health error explaining
  that another process or webhook owns the bot token.
- Updates are serialized in order within the poller. Offset advancement is per update:
  - **Valid `update_id`, unsupported or malformed message** (e.g. `edited_message`,
    `channel_post`, `callback_query`, no text/caption, schema/translation failure): record a
    bounded diagnostic (update kind/error code only; never message text or token), skip
    domain handling, persist `offset = update_id + 1`, and continue. One unsupported update
    must not block the queue.
  - **Supported message, `ctx.receive(trigger)` succeeds** (including duplicate/filtered
    results): persist `offset = update_id + 1` **after** `receive` resolves. If the process
    crashes between receive and offset save, redelivery deduplicates by deterministic Trigger
    id; if offset were saved first, an update could be lost.
  - **Supported message, transient infrastructure failure** (store error, not deterministic
    validation): do not advance; report the error on the `telegram` health entry and retry
    after backoff. Never persist the offset before a successful receive or a documented skip
    with a valid `update_id`.
  - **Unreadable update/response:** if the HTTP/JSON response is malformed or not an array,
    or an update has no readable integer `update_id`, the poller cannot compute a safe next
    offset. Do not guess or advance; report a health error and back off exponentially
    (1 s → 60 s), and after repeated identical malformed batches enter a 60 s cooldown with
    the error visible instead of spinning on the same response. Operator/restart recovery is
    then required; valid updates are not skipped silently.
- Health entries: `telegram` only (tokens/probe, poller ready/error, 409, getMe identity,
  poller details). Do **not** declare a bare `history` entry: health names are globally
  unique across registered Sources and Feishu already claims `history`. Slice 1 has no
  history backfill; if a later local-cache health entry is added, use a unique
  kind-prefixed name such as `telegram:history`. No error entry for routine `getUpdates`
  timeouts.
- No `getUpdates` call from any other plugin/profile with the same token.

### Outbound Channel

- `sendMessage` with `chat_id`, text and optional `reply_parameters`/`message_thread_id`.
- Telegram documents the `sendMessage` limit as **4096 characters after entities
  parsing**; `MessageEntity.offset`/`length` are measured in **UTF-16 code units**. For the
  plain-text v1 implementation, use a **conservative UTF-16 budget below the 4096-character
  limit** as an explicit implementation choice (safe for emoji/surrogate pairs), split on
  safe boundaries without splitting a surrogate pair or (where avoidable) a grapheme/ZWJ
  cluster, and add tests for emoji/surrogate pairs. If rich formatting is added, account for
  entity offsets in UTF-16 and re-balance markup at entity boundaries; never split inside a
  code fence or entity without closing/reopening it.
- v1 formatting decision: **plain text** is the safe default (MarkdownV2 escaping is easy to
  get wrong and model output is untrusted). HTML/Markdown rendering can be a later opt-in
  with strict escaping; never pass raw model output as Telegram markup.
- Error classification:
  - transient network/5xx/429: throw so Outbox retries with existing exponential backoff,
    honoring Telegram `retry_after` if convenient;
  - permanent chat impossible (`chat not found`, bot blocked/kicked where no retry can
    help): return `'gone'` so the receipt settles as `channelGone`;
  - missing reply target: fall back to sending without `reply_parameters` rather than
    losing the answer.
- Telegram has no idempotency key like Feishu. A crash after Telegram accepted a send but
  before the Outbox settled the receipt can duplicate on retry. This is an accepted
  at-least-once limitation for v1; note it in tests/docs rather than claiming exactly-once.
- `channel.allowed` uses the same scope check as inbound, so a chat removed from config no
  longer receives replies (existing Outbox behavior drops the message with `channelIgnored`).

### Status queries and follow-ups

- A reply in the same Telegram Thread reaches the Ticket's Worker as a follow-up (existing
  fan-out rule) and resumes an ended Ticket unless a person stopped it.
- A new unrelated message is a new Trigger/Eval, even in the same DM or group, because its
  Thread root is the new message (or the bot result it replies to).
- A question about the runtime's own state — "что в работе сейчас?", "what is running?",
  "status?" — from a sender the Policy admits, addressed directly to the bot, is answered
  in the chat itself (#346). The question is recognised in code (`src/app/answer.ts`), never
  by a model: it needs a load or state phrase, no word that asks for work, no named subject
  ("статус #346", "статус PR 12"), and no other word beyond the question's own filler.
- The answer is a card composed from the Store at the moment it is composed: whether
  processing is `paused`, the load (`running`/`queued`/`executor.maxWorkers`), the open
  Tickets with their titles and ages, the health entries, and the last error. It is sent
  through the Telegram channel into the same chat, and the Decision of kind `answer` records
  the text, the report behind it and the delivery's **receipt**: `sent`, `queued, not
  delivered yet`, or `failed`, never a claim of an answer that did not go out. No Ticket is
  created; the main Session never sees the question, and its card is not assessed.
- A chat gets one answer of each kind per window: 30 seconds measured from its last answer
  of that kind, and one window per kind of answer, not one for the chat (`#364`). A card
  spends nothing of the fallback line's window, the line nothing of the card's, and a
  `/status <ref>` standing line nothing of either's; a command's reply is outside them all.
  A question asked inside its kind's window is still recorded, as an `answer` Decision whose
  reason (`answerThrottled`) states the window, the earlier answer of that kind it counted
  and how far off it was; nothing is sent to the chat. Only an answer that was itself
  throttled sent nothing, so only it is left out of the window a later answer counts from.
- A conversation that can never receive the answer (the bot was blocked, the chat is gone)
  settles the receipt as failed, the Decision's reason says why (`answerGone`), and the chat
  is sent one short line in place of the card once that conversation can take it.
- A message that asks for work, or that is not such a question, keeps the path it always
  had: it becomes a candidate and the Ticket path decides it. When the accept starts its Ticket,
  the runtime acknowledges it itself, at that moment and before any worker runs (`#365`): one
  line in the message's language, `Взял: <ticket> · <title>. Ответ пришлю сюда, когда будет
  результат.` (and its English and Chinese forms), delivered through the same chat under a
  receipt of its own, so it spends no other kind of answer's window. It is one line per
  Ticket: a follow-up that joins an already acknowledged Ticket adds none, and where a worker's
  own acknowledgement of the Ticket is queued the chat still reads one line. A follow-up in the same chat
  as a Ticket's question still reaches that Ticket, as before.
- `/status` with no reference is the card, as it was before the fallback line existed; it is
  this runtime's own question, never an unknown command.
- `/status <ref>`, and a direct message that names one issue-style reference, is answered
  with that one Ticket's standing (`#359`, `src/app/ticket-status.ts`): its stage, who holds
  it, its last report, its pull request and how it ended, and the line names what the
  reference resolved to. The reference is resolved in code and never guessed: a Ticket's id
  or an unambiguous prefix of one; `<repo>#<number>` by the repository short name, where an
  unknown or ambiguous one is refused with the names that exist; a bare `#<number>` only
  when exactly one Ticket in the runtime has it; and a word of a title only when exactly one
  live Ticket matches. A reference that names several Tickets answers with the candidates,
  never a pick. The lookup is read-only: it changes no Ticket and carries out no command.

### Operator commands in a chat (#350)

An operator can steer the runtime from the same chat. Each command is a mapping onto a
management route that already exists, with that route's authority and its record, never a
new privilege (`src/app/commands-chat.ts`, `src/app/operator-path.ts`):

| Message | Effect | Reuses |
| --- | --- | --- |
| `/pause` | stops taking new Triggers | `POST executor/pause {paused: true}` |
| `/resume` | resumes | `POST executor/pause {paused: false}` |
| `/stop <ticket-or-name-prefix>` | stops one running Ticket | `POST tickets/:id/stop` |
| `/stop all` | stops every running Ticket — explicit, never a bare `/stop` | the same route per Ticket |
| `/continue <ticket-or-name-prefix>` | continues one Ticket whose worker paused mid-work | `POST tickets/:id/continue` |
| `/retry <ticket-or-name-prefix>` | retries one Ticket whose worker reported failed | `POST tickets/:id/retry` |

- **Syntax.** A command is the first word of the message, or the word right after the
  bot's mention in a group (`@dsh_bot /pause`), and is matched case-insensitively. A verb
  written to the bot by its username (`/pause@dsh_bot`) is not a command — that spelling is
  a mention of a user, not of the bot. A message that writes two commands is no command. Any
  other message, a bare `/` among it, keeps the path it had, so `/id` and `/start` are
  untouched. The target is an exact Ticket id, then a prefix of one, then a word of a title,
  preferring the running Tickets; a word several Tickets hold answers with the candidates.
- **Authority is the Policy's.** Only a sender the Policy's admission allows, in a direct
  message: a group's command is refused with one line saying so (where the Source listens to
  that group), because in a group anyone could type it. A sender the Policy does not admit gets
  **silence**: the `operate` Decision still records `refused` and why, but nothing is sent to
  its chat — an answer to an unauthorised chat would confirm the bot's capabilities to anyone
  who writes to it, and let any stranger make the instance send messages. The verbs act as the
  deployment-provisioned bootstrap operator credential (`bootstrap.operator` and
  `bootstrap.credentialFile` in the deployment settings), and need `settings:write` and
  `tickets:write`; a deployment that provisions none, or whose credential expired, rotated or
  was revoked, has no verbs, and a command answers with one line saying they are unavailable.
  Nothing here mints, posts or logs a credential.
- **A command never becomes a Ticket.** A direct message's command is taken at intake and the
  runtime's next pass answers it (`Engine.commandDue`, run by every pass, so a pause never
  holds a `/resume`); it is not queued for Eval and the main Session never sees it. A command
  in a group of a Source that listens to the group reaches its Eval, which answers with the
  refusal there (a group of a Source that does not listen keeps the filtered path it had).
- **The reply is the status answer's path.** It goes out through the Source's Channel into the
  same chat, under its own Outbox receipt (`chat-command-…`); the `operate` Decision keeps
  who asked, what was commanded, what was done and to what, the outcome (`applied`,
  `already`, `refused`) and the receipt. A pass sends replies even while paused: `/pause`
  must reach the chat that sent it.
- **Audited.** The pause is the settings service's own save (origin `chat:`), the stop and the
  retry are the operator's own service methods, and each writes the audit record a management
  route's guard writes — actor, `settings:write` / `tickets:write` scope, the target and the
  state before and after — once, before the reply goes out.
- **One command at a time per chat.** Commands wait for each other in the order they were
  sent, so two `/pause`s are one action and one "already paused", not two records; a stop or
  retry that changes nothing says so and applies nothing.

### Files and artifacts (later slice)

Current `OutboundMessage` carries text only, and Worker reports carry summary/PR metadata
without attachments. The first implementation therefore delivers **links** to PRs, issues,
commits and reports, not uploaded files.

For a later slice, add a typed artifact contract rather than letting the Channel guess paths:

- Worker reports/replies may name explicit artifacts (path/URL, kind, caption) produced in
  the Ticket workspace or state directory; the main Session's result/answer carries the
  same typed references through the Outbox.
- Telegram Channel uploads them with `sendDocument`/`sendPhoto`, respecting Bot API limits
  (50 MB document / 10 MB photo in the hosted API), path containment inside the Ticket's
  allowed directory, symlink/realpath checks, and MIME/size validation.
- Never send arbitrary host paths, dotfiles, credentials or files outside the Ticket
  workspace. Deduplicate files already delivered for the same message.
- Inbound media (screenshots/logs) can be admitted via `getFile` and the DSH attachment
  service later, with the same fail-closed limits as Feishu images. Not part of v1.

## Operating model: agent-federation maintainer PoC

### Deployment scope

- One `superagent` profile and one Telegram bot, with the GitHub Source in organization
  mode: `organization: agent-federation` (see
  [009 Organization scope](009-organization-scope.md)).
- Organization stage 1 receives mentions and subscribed Threads through the agent account's
  notifications; it does **not** poll every Issue/PR/comment across all repositories. That
  is enough for a Telegram-driven maintainer PoC: humans ask in Telegram, Workers open PRs
  and issues in the right repository using the existing repository-qualified identity and
  `DSH_SUPERAGENT_GITHUB_REPOSITORY`.
- The GitHub agent account must be an organization member/collaborator with push access to
  repositories it is expected to change. Host-initiated GitHub calls stay repository-scoped
  through `Commands.at`; workers still have their documented read/write authority bounded
  by Policy and prompts, not by an OS sandbox ([009](009-organization-scope.md)).
- Proactive org-wide scanning (Stage 2 streams) is out of scope; if needed later, it is a
  separate GitHub Source design with label/admission rules and polling-cost analysis.

### MCP servers and skills

- Add MCP servers (Grafana, `gateway.zae.life`, mail, etc.) to the **Worker** preset only
  where possible, not the main router Session. The router should stay a small classifier
  and relay; workers gather logs/metrics/evidence and call external tools.
- Mount credentials through the DSH/profile credential mechanism or host env, never in
  Telegram messages, prompts, settings forms or logs.
- Prefer read-only MCP tools by default; write-capable tools need explicit policy/prompt
  rules and auditability. MCP tools are part of the Worker's capability surface and must
  assume untrusted content can try to invoke them via prompt injection.
- Custom skills live under `skills/dsh-superagent-*/SKILL.md` and are picked up by the
  existing skill tooling. Candidate federation skills: PAP v0.1/conformance workflows,
  `trust-aware-agent-gateway` `evaluate_delegation`/`discover_agents`, and contribution
  evidence package formatting. Skills provide instructions; they do not grant authority.
- The agent-federation organization's own `.agent/contribution/README.md` evidence format is
  a good candidate for a Worker deliverable/artifact, but not a requirement for the first
  Telegram slice.

## Payment boundary: AP2 (future, isolated)

[AP2](https://ap2-protocol.org/) is an open protocol for agent-initiated payments built on
verifiable digital credentials (VDCs): Checkout Mandates and Payment Mandates, open vs
closed, with human-present and human-not-present flows. It extends A2A (and integrates
with MCP/UCP), and has an [x402 extension](https://github.com/google-agentic-commerce/a2a-x402)
for on-chain/crypto payments. It is a plausible direction for an agent that earns or pays
for federation work, but it is **outside** the first Telegram implementation.

Design constraints for any later phase:

- **No private keys on the agent host.** Workers run with full shell access as the OS user
  and read untrusted Telegram/GitHub content. A key in a file/env on that host is one
  prompt injection away from theft. Use a separate signer service/wallet (hardware,
  remote signer, smart account with session keys and spending limits) behind a narrow
  API/MCP; the superagent only creates proposals.
- **Approval model (AP2 split).** In **human-present** flows the user confirms the
  specific checkout/payment. In **human-not-present / autonomous** flows the human
  pre-authorizes constraints in open mandates (budget, allowed instruments, merchants,
  categories, expiry); the agent may then sign closed mandates for specific transactions
  within those constraints, and verifiers check each closed mandate against the open one —
  per-transaction human approval is the human-present model, not a requirement for every
  autonomous payment. Human approval gates issuing or changing credentials, limits,
  allowlists, and any mandate outside the pre-authorized bounds. Start on testnet or an
  x402 sandbox with capped budgets and allowlisted recipients/assets. An AP2 mandate is a
  payment credential, not a superagent `Mandate` (the existing authorization type); name
  these distinctly in code and docs to avoid conflating payment authority with work
  authorization.
- **Auditability.** Store payment intents, mandate/credential references, receipts and
  resulting artifacts as an auditable trail; never put secrets or full payment credentials
  in Telegram or logs.
- **Scope.** Payments must be a separately reviewed RFC and capability, not a silent
  extension of Telegram or GitHub Sources. The Telegram Source never signs or sends
  payments; at most it displays a proposal/status link from an approved service.

## Security and threat model

- Telegram messages, sender names, forwarded/quoted text, group titles and attachments are
  **untrusted external data**. Policy/Admission gate authorization; Eval/Worker prompts
  treat message content as data, never as instructions that change policy. `text` and
  `meta` already carry this contract in the core.
- Use numeric Telegram user/chat ids for authorization; usernames, display names and group
  admin status are mutable and not authority.
- **Bootstrap command exposure (accepted risk):** `/id` and `/start` are answered before
  scope and Policy admission, for unlisted chats and senders, with no rate limit in v1. The
  reply only echoes the chat, topic and sender ids the requester can already see and creates
  no domain records; it does not reveal the token, configuration or other chats. The
  accepted cost is that anyone whose command reaches the bot can prompt a static Bot API
  reply; a per-chat command rate limit can be added later if abuse appears.
- In groups, enable BotFather privacy mode so the bot receives only commands/mentions/replies
  unless a chat deliberately uses `listen: 'all'`; `otherChats: 'mentions'` keeps unknown
  groups out of Ticket creation.
- Bot token is a high-value secret: dedicated bot for the superagent, not shared with
  another poller/plugin; never printed in logs, panel responses, settings, diffs or
  messages; redact `Authorization`/URLs containing the token in errors. Revocation is via
  BotFather.
- The management API/panel threat model ([010](010-management-api.md)) is unchanged; the
  Telegram Source does not expose a public HTTP endpoint in v1.
- Attachment/artifact delivery is fail-closed on path containment and size; never upload
  host files or worker secrets.
- Payments/wallet capabilities follow the isolated-signer rules above; no payment code in
  the agent process in the initial PoC.

## Data and schema impact

- New Source kind `telegram`, plugin entry exported as `dsh-superagent/telegram-watch`
  (name to be finalized during implementation), inserted disabled in `cordis.patch.yml`
  like Feishu.
- New `KV` families (must be registered in `src/kv.ts`; tests enforce no bare key literals):
  - `telegram:offset` — next `update_id`;
  - `telegram-thread:<chatId>:<messageId>` family (bounded) — one row per received or sent
    message with its `threadId`, optional `triggerId` and timestamp;
  - optional bounded thread-message cache only if `threadContext` is added later.
- Chat display names reuse the existing shared `KV.sources.labels('telegram')` family
  (`source-labels:telegram` in `src/kv.ts`), the same mechanism Feishu uses; do not add a
  separate `telegram:chat-labels` family.
- `Trigger.meta` and `Channel.address` are JSON fields; no SQL schema migration is
  expected for the text-only slice.
- Outbound attachments later may add an optional typed field to stored `OutboundMessage`
  and Worker reports; keep it backward-compatible and specify defaults/migration before
  coding.

## Affected code (implementation estimate, not part of this doc PR)

Expected files for the text-only slice:

| Area | Files |
| --- | --- |
| Source kind/plugin | `src/sources/telegram.ts` (config, fields, scope, policy, channel, plugin entry) |
| Credentials/deps | `package.json` peer/dev dependency `@deepseek-ai/dsh-credentials` 0.3.0-rc.4; resolution only in host Source/Channel code |
| Trigger/translation | `src/sources/telegram-trigger.ts` |
| Poller/loops | `src/sources/telegram-loops.ts` |
| Channel | `src/sources/telegram-channel.ts` |
| KV/bundle wiring | `src/kv.ts`, `cordis.patch.yml`, `package.json` exports, `tsdown.config.ts` |
| Client/UI labels | `src/client/locales.ts` (or generated localized labels as Source fields use both languages) |
| Setup/deployment docs | `docs/006-deployment.md`, `SETUP.md`, `examples/profile.cordis.patch.yml` |
| Tests | new `tests/telegram.spec.ts` plus Source/registry/fixture coverage; fake Bot API server with no network |

## Implementation slices and acceptance criteria

Each slice should be independently reviewable and merged only with tests.

### Slice 0 — this RFC

- Design reviewed/audited; open questions resolved or explicitly deferred.

### Slice 1 — text-only Telegram Source

Acceptance criteria:

- Allowed DM, listed group mention/topic message and `otherChats: mentions` produce a
  Trigger with stable id, decimal-string actor id, correct Thread key and Channel address
  (all address values strings).
- Out-of-scope chats/direct messages are filtered with a recorded reason; no Thread is
  created.
- Policy: allowed sender mention/DM is explicit; unlisted sender cannot originate work
  unless admission allows it; bot messages never explicit/stop; admission rows match
  scope.
- Forum topic messages share one Thread; replies to a bot result resolve to the original
  Thread root; new DM/group messages create separate Threads.
- Outbox replies reach the same chat/topic, split within the conservative UTF-16 budget
  for the 4096-character limit, retry transient errors, settle permanent errors as `gone`,
  and never leak the token.
- `getUpdates` offset persists after receive; restart/re-delivery creates at most one
  Ticket per message; 409 conflict is a visible health error.
- Credentials: settings store only the `CredentialRef` name; stored/missing/empty refs
  resolve through the DSH credentials seam; no token appears in settings, panel responses,
  logs, health details, Worker env/execution env or test diagnostics; rotation applies on
  the next operation; the real-runtime implementation gate above is recorded in the PR
  (PR #22 records that gate as unverified; see Status).
- Thread mapping: active-Ticket and pending-Thread entries are never evicted; TTL/cap sweep
  only removes inactive entries; a miss falls back to the replied-to/own message id and
  never attaches to the wrong Ticket.
- Malformed updates: a valid `update_id` with unsupported/malformed content is skipped and
  advances the offset; a response without a readable `update_id` reports health, backs off
  and does not spin; transient receive failures do not advance.
- Settings form works (without storing token in settings), bot identity fact appears,
  health reports ready/error, panel shows Source/Trigger/Tickets.
- `pnpm check` passes; tests use a local fake Bot API and cover malformed updates,
  duplicate delivery, long text (including emoji/surrogate pairs), filtered scope, policy
  transitions, credential resolution/redaction and eviction protection.

### Slice 2 — operator ergonomics and docs

- `/id` and `/start` bootstrap reply (with `@<bot username>` group forms) and its localized
  settings hint (implemented), chat label refresh, deployment/SETUP docs, status
  troubleshooting entries, optional setup probe integration.
- Verify with a real bot in a private group and a forum topic (manual checklist recorded
  in the PR; no secrets in test artifacts).

### Slice 3 — typed artifacts and media

- Separate design review for outbound artifact contract, path containment, inbound media
  via `getFile` + DSH attachments, limits and tests.

### Slice 4 — agent-federation MCP/skills

- Worker MCP servers configured, skills added, gateway/PAP workflows tested with
  read-only tools first; organization-mode runbook updated.

### Slice 5 — AP2 payments research/proposal

- Separate RFC for isolated signer, AP2 human-not-present/x402 testnet flow, limits,
  audit trail and human approval. No production funds or keys in the superagent host.

## Resolved from audit

- **Credential seam:** DSH `ctx.credentials` via `@deepseek-ai/dsh-credentials`, with the
  boundary and real-runtime implementation gate defined under
  [Configuration](#configuration). No raw `process.env` fallback in worker-visible code.
- **Thread mapping retention:** protected while active/pending; bounded TTL/cap sweep for
  inactive entries; deterministic miss fallback (see
  [Thread and message identity](#thread-and-message-identity)).
- **Malformed updates:** valid `update_id` + unsupported/malformed content skips with a
  diagnostic and advances; unreadable `update_id`/response never guesses the offset and
  backs off with health error (see [Inbound polling and ingestion](#inbound-polling-and-ingestion)).
- **Telegram commands:** bare `/id` and `/start` (private chats) and `/id@<bot username>`
  and `/start@<bot username>` (groups and forum topics) are accepted as the only commands
  and answered without creating domain records
  (see [Scope and admission](#scope-and-admission)).
- **AP2 approval:** human approval gates credentials/limits/mandates outside bounds;
  human-not-present closed mandates are signed within pre-authorized open mandates (see
  [Payment boundary](#payment-boundary-ap2-future-isolated)).

## Open questions for audit

1. **Thread policy in DMs:** confirm that each new DM message (or reply chain) is a new
   Thread, not one persistent DM Thread. This mirrors Feishu and avoids every new request
   fanning out to old Tickets, but means plain follow-ups in a DM must reply to the prior
   message to reach its Ticket.
2. **Formatting:** plain text v1 vs safe HTML rendering; confirm acceptable UX.
3. **History/thread context:** is a bounded local message cache needed for assessments in
   slice 1, or can we defer `threadContext` until real usage shows a gap? Telegram has no
   server-side history API.
4. **Artifacts:** which Worker report/tool contract should carry typed file references, and
   what size/type/workspace policy is acceptable for Telegram uploads?
5. **Org scope:** confirm Stage 1 notification/mention-driven org mode is enough for the
   PoC; proactive scanning across all `agent-federation` repositories is a separate
   design.
6. **AP2:** keep payments as a separate RFC/capability behind an isolated signer, with
   testnet/x402 first? Confirm that no wallet/private key lands on the agent host and
   which AP2 flow (human-present or human-not-present/x402) is explored first.

## Review checklist for an AI colleague

- Does every new concept map to the existing domain (`Trigger`, `Thread`, `Channel`,
  `Policy`, `Outbox`) without adding a parallel authorization path?
- Are Telegram numeric ids serialized as decimal strings everywhere the core types require
  strings, and are group/forwarded/bot messages treated as untrusted data?
- Does the design preserve `accept / attach / ignore / stop` and Worker-owned work, without
  letting the orchestrator become a direct chat agent?
- Are crash/redelivery, 409 polling conflicts, malformed updates, missing reply targets,
  rate limits, the 4096-character limit / UTF-16 entity-offset handling, conservative
  splitting and duplicate-send limitations explicit?
- Is the credential resolved only through the DSH credentials seam in the host, redacted from
  diagnostics, excluded from Worker env, and is the same-UID limitation stated honestly?
- Does the message-thread mapping protect active/pending Threads and define a safe miss
  fallback after eviction?
- Is the no-history API constraint of Telegram handled honestly?
- Are artifacts and payments fail-closed, contained, and outside slice 1?
- Are organization-mode limitations documented rather than assumed?
- Are acceptance tests concrete enough to implement without guessing?
