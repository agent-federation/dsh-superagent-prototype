# 009 Organization scope

This document designs organization-scope watching: one dsh-superagent deployment receives requests from any repository of one GitHub organization. It builds on [001 Domain model](001-domain.md), [002 Authorization](002-authorization.md) and [007 Architecture](007-architecture.md), and follows the Source recipe in [008 Cookbook](008-cookbook.md).

Status: stages 0, 1 and 2 below are the committed design and are implemented, and the migration contract was revised after an architecture and migration audit — it is normative for the stage 0 implementation. Everything listed under Out of scope stays out.

## Motivation

Today one Source watches one repository (001). Covering a whole organization with per-repository deployments costs one instance per repository: each carries a DSH profile, a state directory, a service port, a panel site and its own onboarding. A measured deployment runs ~330 MB RSS per instance on a shared 4-core host; an organization of 26 repositories cannot run 26 instances there, and each new repository repeats the full onboarding before the agent may even be mentioned.

The API makes the cheap part of organization scope nearly free: `GET /notifications` is account-wide and already delivers mentions from every repository the agent account can see; the watcher discards them today because `pollNotifications` filters by `deployment.repository`. Organization scope is therefore mostly a filter change plus repository-qualified identity.

## API constraints (verified)

- `GET /orgs/{org}/issues?filter=all&state=all&sort=updated&direction=asc&since=` covers every visible repository of the org in one call, includes pull requests (`pull_request` set), and supports the cursor parameters the repository streams already use.
- There is no organization-level comments endpoint (`/orgs/{org}/issues/comments` is 404); comments are polled per repository.
- Conditional requests answered with 304 do not count against the primary rate limit — the ETag trick in `readStream` carries over.
- The notifications endpoints require a personal access token (classic); a GitHub App installation token cannot read them. The rate limit is per authenticated account (5,000/hour); deployments sharing one account share one budget.

## Decisions

### One Thread id format

Thread ref ids are repository-qualified in **both** modes; the codebase keeps one format instead of branching everywhere.

- Thread ref id: `owner/name#number`; the thread key follows: `github:owner/name#12` (`threadKey` in `core/model.ts` stays `${source}:${id}`).
- `owner/name` is the canonical `full_name` as returned by the API, matching the existing `repository` resolution rule in `deployment.ts`.
- Trigger ids gain the repository in the number slot: `key('github-issue', 'owner/name#12')`, `key('github-ci', refId, revision)`; the comment id stays `key('github-comment', comment.html_url ?? fallback, …)`, and its fallback becomes the qualified ref. Comment ids were already URL-derived, so they already carried the repository.
- Legacy-format trigger ids are recomputed during migration together with every reference to them (below), so a re-delivered event deduplicates against its stored trigger instead of minting a second one.
- KV families follow: `github-cursor:<owner/name#n>`, `github-ci:<owner/name#n>`, and the `github-retry` map keys by the qualified ref.
- A repository rename changes thread ids of its org-mode threads (new Thread, subscriptions lost). Accepted for stage 1; URL-derived comment ids already behave this way today. Historical renames are recovered by migration provenance (below); only renames after a thread was created break its identity.

### The qualified ref end-to-end in the watcher

Stage 0 changes identity without changing behavior, so every consumer of a thread identity in the polling pipeline carries the qualified ref instead of re-deriving a bare number:

- **Notification retries**: the retry map's keys pass through `Number(key)` today and flow as a bare number into `readNotified`, `failed`, and the cursor access; they become qualified refs end-to-end.
- **Ticket PR aggregation**: `pollTicketPulls` aggregates open PRs across tickets by bare number and reads them against the deployment repository; aggregation happens per qualified ref, and each PR is read through a scoped `Commands` for its own repository — two repositories can legally hold the same PR number.
- **Round health detail**: `dropped`, `abandoned`, and per-item failure lines format bare numbers today (`sort((a, b) => a - b)`, `#${number}`); they carry refs through a dedicated formatter so no `##owner/name#12` artifacts or numeric sorts appear.
- **Thread-key construction**: `failed`, `nameThread`, and the CI describe call patch and label threads by building `github:${number}`; they take the ref instead.

The rule for stage 0 review: no `src/` code converts a GitHub thread ref id or retry-map key with `Number()`, and no code builds a `github:` thread key from a bare number.

### Two Source modes

- **repository mode** (unchanged): `repository: owner/name`; behavior and setup checks are as today.
- **organization mode**: `organization: owner`. The watcher receives notifications whose repository belongs to the org (owner segment, case-insensitive via `sameName`), and since stage 2 also polls organization Issues admitted by label. Mentions and subscriptions still arrive through notifications, and admission stays with the Policy (allowed list, labels and the admission table).
- The two keys are mutually exclusive; both join `SETUP_FIELDS` so a change restarts the deployment.

### Organization issue stream (stage 2)

Organization mode polls `GET /orgs/{org}/issues?filter=all&state=all&sort=updated&direction=asc&since=` each polling round, on the same `pollSeconds` cadence as notifications, through the account-wide `Commands.apiAccount` path. It shares the `issues` stream cursor and ETag record (`github-stream:issues`), follows every `Link: rel="next"` page for the window, and advances the cursor only after all pages are processed; the ETag is persisted only when the complete window fits on a single partial page.

- An item is admitted only when it is an open Issue (pull requests from the endpoint are skipped), belongs to the configured organization, passes the repository filter, and was updated since the stream started or its cursor (clamped to the polling horizon). Freshness uses `updated_at`, so an edit that adds an admission label to an older Issue is read.
- Admission requires one of the configured `labels` (default `ready-for-agent`, `agent-ready`) unless the Issue mentions the agent; an empty label list turns the label filter off. `needs-human` on the Issue suppresses admission even when another admission label is present.
- Admission is idempotent through the Issue Trigger ID (`key('github-issue', 'owner/name#n')`): an edit or a re-added label yields the same Trigger ID, which the Engine deduplicates, so one Issue never creates a second Trigger or Ticket. Removing the label stops later admission but does not revoke a live Ticket, matching the Policy-change rule.
- The organization issue stream observes the `issues` row for the Policy admission table, so an allowed sender's unaddressed Issue is an inferred candidate. Pull requests remain notification-only in organization mode; comments and default-branch CI remain repository-mode-only.

### Repository filter

Organization mode watches every repository of the owner by default. Two optional list fields narrow which repositories' notifications and organization Issues are admitted; both are written `owner/name` and match case-insensitively:

- `repositories`: allow-list; empty means the whole organization (the current behavior).
- `excludedRepositories`: deny-list; a repository on it is not admitted even when it is also on the allow-list.

The filter affects admission, not stream consumption:

- The account-wide notification stream and the organization issue stream continue to be polled.
- Notifications and organization Issues from repositories outside the filter are discarded.
- The global notification cursor and issue-stream cursor advance regardless of repository admission.
- Re-enabling a previously excluded repository does not automatically replay notifications or Issues received during the exclusion period.
- Pending retries for repositories excluded by the current filter are discarded as well.
- Re-enabling a repository resumes normal admission from the current cursor.

Repository filtering is therefore not a pause/resume mechanism and does not guarantee recovery of missed notifications or Issues. The filter applies in `pollNotifications` before any Issue or PR is read or Trigger is created, and in the organization issue stream before an Issue Trigger is created: an item from a repository that is not admitted creates no Trigger and no Ticket. It does not change `DSH_SUPERAGENT_GITHUB_REPOSITORY`, which still resolves per Ticket from the Trigger's thread ref.

The filter deliberately does not hide threads the agent already takes part in. Subscribed Threads (`pollThread`) and the pull requests of open Tickets (`pollTicketPulls`) are still polled through `assertWatched`'s owner check when their repository is later filtered out, so ongoing work and follow-up comments are not silently cut off; stopping that work is a Ticket decision. The filter also does not narrow the host's scoped read boundary: `Commands.at` still validates only the owner segment, not the filter lists.

Repository mode ignores both fields; its configured repository remains the only watched scope. Neither field joins `SETUP_FIELDS`, so saving the filter takes effect on the next poll without restarting dsh-superagent.

### Tiered thread polling

Subscribed Threads are polled through the shared `pollThreads` helper (`src/sources/poll.ts`), which paces each Thread by its activity inside the 14-day `POLL_HORIZON_MS` gate:

- **live Ticket attached:** every round, as before;
- **activity within 48 hours** (last Trigger, creation, or subscribed Ticket end): every 5 minutes;
- **dormant:** hourly, until the horizon ends.

The last poll attempt of each active or dormant Thread is recorded in `KV.poll.at`, so the pace survives a restart; live-ticket Threads need no pace record and write none, and records are dropped when their Thread leaves the horizon, is unsubscribed, or is deleted. A failed attempt is still paced and keeps its `pollError` until a later poll succeeds. The existing contracts stay intact: a PR whose subscribed Tickets have all ended is not re-read by thread polling, and later human comments still arrive through the notification stream, which is not paced by thread polling. Feishu topics use the same helper.

### Notification read window

A notification's `updated_at` is not a reliable lower bound for the Issue or PR activity it announces: GitHub can stamp it a few seconds after the comment it reports, so a read window starting at the cursor can land between the comment and its notification and skip the comment. The notification read-window rule is therefore:

- A notified Issue or PR starts its read window at the later of its stored per-thread cursor (`github-cursor:<ref>`) and the global notification cursor (`github-since`), then steps back to at most 60 seconds before the notification's own `updated_at` (`NOTIFICATION_LAG_MS`) so the announced activity is still reached.
- The lookback is bounded: it never steps more than one hour behind that base cursor (`NOTIFICATION_LOOKBACK_MS`), and the migration watermark (`KV.migration.watermark`) is a hard lower bound. Overlap re-reads are safe because Trigger IDs deduplicate.
- When the notification's `updated_at` is absent or unreadable, the read keeps the existing base-cursor window unchanged.
- The per-thread cursor advances to five seconds before the round start (`cursorAt(round.started)`) only after the Issue or PR and all of its comment reads succeed; a failed read keeps the previous cursor, and its pending retry reuses the window originally computed for the notification. The global notification cursor advances to the same round boundary only after the round's notification items have been processed.

### Branch CI identity

`branchCiTrigger` uses the thread ref `ci:<branch>`, not an Issue/PR number, and the baseline lives in one KV record (`github-branch-ci`). This is deliberate and stays:

- Branch CI is repository-mode-only (above), so the `deployment` itself scopes the identity: there is exactly one configured repository, and `ci:<branch>` cannot collide. Organization mode never creates branch-CI threads. The qualified scheme therefore does not apply to `ci:` refs.
- The unqualified identity is not fully safe across a **repository change** today: when the new repository has a default branch of the same name, `pollBranchCi` reuses the stored failure baseline and would silently swallow an identical failure set. The fix rides with stage 0: `KV.github.branchCi` gains a `repository` field, and a record whose `repository` differs from the configured one re-establishes the baseline on the first poll. Legacy records without the field are treated as unknown, which re-establishes the baseline — safe without a data rewrite.
- Migration touches no `ci:` thread key: it contains no bare number, so the number rewrite cannot reach it.

### Repository-scoped Commands

`Commands.path()` restricts calls to the configured repository today. Organization mode must not weaken this into "anything". The invariant:

> Every GitHub API call the host initiates — Sources, Channels, thread context, assessment reads, CI polling, delivery — resolves its repository through a scope-validated view. No host component holds an unscoped GitHub client in organization mode.

- `Commands.at(repository)` returns a scoped view. Validation parses `owner/name` and matches the owner segment case-insensitively (`sameName`) against the deployment's scope — never a string prefix — and the existing per-call rejection of absolute paths and traversal stays. The repository is canonicalized on first use from the API's `full_name` where a response supplies it.
- **Fail closed by construction**: in organization mode the deployment has no default repository, so the unscoped Commands cannot resolve any relative path — a call that forgot `at()` throws instead of reaching GitHub. In repository mode the unscoped form keeps today's exact behavior.
- **Honesty about workers**: this invariant binds host-initiated calls. Workers run `gh` in bash with the agent account and can read repositories beyond the deployment today (`prompts/cli.md`: subscription controls push, not read); writes are governed by prompts and Mandates, not by Commands. Organization mode does not change worker authority; it changes only which repositories the host itself addresses.
- Required tests: cross-owner rejection, case-difference equivalence, traversal and absolute-path rejection in both modes, the unscoped-call failure in organization mode, and unchanged repository-mode behavior.

### Addressing, search, reads, environment

- `ChannelRef.address` gains an optional `repository` (used by `githubLink`; legacy addresses fall back to `links.repository`, so no address migration is needed).
- `find`: `#12` resolves only in repository mode. In organization mode a number must be qualified (`owner/name#12`) or a `github.com` page URL; the panel placeholder and `prompts/cli.md` say so.
- Read resources: organization mode uses `github/<owner>/<name>/issues/<n>` (and `pulls`, `comments`, `reviews`, `thread`, `checks`); repository mode keeps the bare forms.
- Thread facts label the number as `owner/name#12`.
- Environment: `DSH_SUPERAGENT_GITHUB_REPOSITORY` resolves per ticket from the trigger's thread ref (the `values` function already receives the trigger), so the prepare command and Delivery requirements clone and address the right repository. `DSH_SUPERAGENT_GITHUB_NUMBER` and the commit-identity variables are unchanged.

### Setup

Organization mode startup checks: the CLI can read `orgs/<org>` and is signed in as the agent account. Per-repository push access is a documented precondition (org membership with write, as the collaborator rule today) and a missing push surfaces on first PR attempt rather than as a startup error.

## Migration contract (schema 12)

`SCHEMA_VERSION` moves 11 → 12; `OLDEST_SCHEMA` stays 10 and the `migrateTo11` implementation is unchanged. A database opens only inside one transaction; the migration contract below is binding for the stage 0 implementation.

### Dispatcher (two-step, explicit)

The store's migration dispatch is hardcoded to `migrateTo11` today (`if (migrating) migrateTo11(this)` followed by an unconditional version stamp). Raising `SCHEMA_VERSION` alone would run migration 11 on a schema-10 database and stamp it 12 without ever running migration 12 — and would wrongly re-run migration 11 on a schema-11 database. The dispatcher must sequence explicitly:

```ts
if (version < 11) migrateTo11(this)
if (version < 12) migrateTo12(this)
```

Both steps run inside the same `atomic` transaction, and the version stamp follows them. A failure of either step leaves the database at its old version, unchanged, as the existing error handling requires.

### Provenance of legacy threads

Legacy `github:<n>` keys carry no repository, and a deployment may have changed its repository over time. Migration therefore establishes provenance per thread before rewriting; it never assumes the currently configured repository.

Evidence, per legacy thread `github:<n>`, gathered from rows reachable through that key:

1. The Thread's own `meta.url` (the Issue/PR page URL `pollThread` and binding write there).
2. The `url` of every Trigger joined through `trigger_thread` on that thread — Issue, PR, comment, and CI triggers all carry a canonical `github.com/<owner>/<name>/…` URL, and branch-CI triggers carry the commit page URL of their repository.
3. The `address.url` of every `ChannelRef` on tickets following the thread.

Each URL is parsed with the generic `github.com/<owner>/<name>/…` shape (no deployment restriction). Resolution per legacy thread:

- **Evidence agrees** — every owner/name pair found is the same (`sameName`) → rewrite to that repository.
- **Evidence conflicts** — the pairs disagree, for example the Thread's `meta.url` names `acme/backend` while a joined trigger's URL names `acme/frontend` → **fail migration**, naming the thread key and the conflicting repositories. The migration never breaks a tie by majority, by the newest URL, or by the currently configured repository: identity is being rewritten, and a wrong assignment attaches historical context and subscriptions to an unrelated issue.
- **No evidence** — no URL anywhere on the thread: the candidates are `distinct(settings-history repositories ∪ the currently configured repository)` — the `repository` of every GitHub Source block in the `KV.settings.version` snapshots, plus the `repository` the migration runs against. Exactly one candidate → rewrite to it. None, or more than one → **fail migration**, naming the unresolvable keys and which case failed; the operator either restores the original repository configuration, resolves the keys manually, or starts a new state directory. The currently configured repository is a fallback candidate only and never overrides evidence found on the thread.

Nothing is ever silently assigned.

Worth stating plainly: the unqualified format is already broken across repository switches today — switching to a second repository reuses and re-patches the same `github:<n>` keys, so pre-switch identity is partially destroyed before migration runs. Provenance repairs what evidence survives; the qualified format prevents recurrence.

### Complete inventory

Every persisted location that can hold a GitHub thread reference, and its transformation:

| Location | Contents | Transformation |
| --- | --- | --- |
| `thread.key` | thread key `github:<n>` | rewrite to `github:<repo>#<n>` |
| `thread.value.ref.id` | bare `<n>` | rewrite to `<repo>#<n>` |
| `thread.value.correlated[]` | thread keys | rewrite |
| `thread.value.meta.url` | page URL | keep (provenance evidence) |
| `thread.value.subscriptions[]`, `context[]` | ticket ids | keep |
| `thread.value.pending[]`, `evaluating.triggerIds` | trigger hash ids | rekeyed through the trigger-id renumbering |
| `ticket.value.channels[].thread` | thread keys | rewrite |
| `ticket.value.follows[].thread` | thread keys | rewrite |
| `ticket.value.origin` (`triggerId`, `triggerIds[]`), `ticket.value.inputs[].triggerId` | trigger hash ids | rekeyed through the trigger-id renumbering |
| `decision.thread` column and `decision.value.threadKey` | thread key (`threadKey` is the only thread reference in the decision value) | rewrite; `decision.value.triggerIds[]` rekeyed through the trigger-id renumbering |
| `trigger_thread.thread` | thread key | rewrite |
| `trigger.value.threads[].id` | ref id `<n>` | rewrite to `<repo>#<n>` |
| `trigger.value.channel.thread` | thread key | rewrite |
| `trigger.value.channel.address`, `trigger.value.url`, `meta.number` | address number/url, page URL, number | keep (URLs are provenance evidence) |
| `trigger.id`, `disposition.id`, `trigger_thread.id` | hash ids | issue/pull/CI-numbered trigger ids are **recomputed** from the qualified ref, with every reference (below); comment ids are URL-derived and stay |
| `disposition.value` | evalId, decisionId, fanout ticket ids | keep — no thread references |
| `outbox.value.channel.thread` | thread key | rewrite (queued reply bodies) |
| `outbox.id` | message hash id | keep |
| `effect` rows (`assessment`, `launch`, `delivery`, `relay`, `notice`, `reply`) | keys are eval/assignment/ticket/request/message hash ids; `assessment` payloads carry a `triggerId` | `assessment` payloads rekeyed through the trigger-id renumbering; the rest carry no trigger ids |
| `kv` `github-cursor:<n>` | per-thread read cursor | rekey |
| `kv` `github-ci:<n>` | per-PR CI fingerprint | rekey |
| `kv` `github-retry` | map keyed by bare number | rekey map keys |
| `kv` `github-since` | notification cursor timestamp | keep |
| `kv` `github-stream:<id>` | per-stream cursor, start times and ETag (repository streams and the organization issue stream's `issues` record) | keep |
| `kv` `github-branch-ci` | branch-CI baseline | keep; gains `repository` going forward (Branch CI identity) |
| `kv` `source-labels:github` | empty for GitHub | keep |
| `kv` `github-ended:<n>` | schema 10 only | absent at schema 11; folded into `follows` by migration 11 |

### Invariant check

After the rewrites, in the same transaction, migration asserts: no `thread.key` matches `^github:\d+$`; no GitHub thread ref id is a bare number; no `github-cursor:<digits>` or `github-ci:<digits>` KV keys remain; no `ticket`/`decision`/`outbox`/`trigger_thread` row still references a legacy key. Any leftover aborts the entire migration transaction. The database remains at the schema version it had before opening (10 or 11), with no partial migration committed, and the error names the offending records.

### Trigger id renumbering

The migration recomputes the primary keys of triggers whose id hashes a bare-number reference — issue, pull request, and numbered-CI triggers — and moves every reference to the old id with them: `trigger_thread.id`, `disposition.id`, ticket origins and trigger inputs, decision `triggerIds`, thread `pending` and `evaluating.triggerIds`, and `assessment` effect payloads. A trigger is renamed only when its stored id equals the id the old format computes from its own value, so ids of unknown provenance are left alone. After the upgrade, a re-delivered event deduplicates against the stored trigger: the crash window between saving a trigger and advancing its cursor cannot mint a second one. Comment triggers keep their URL-derived ids, which never changed; a comment trigger stored without a usable URL (GitHub supplies them) and a `rewind` across the upgrade instant remain the only re-delivery windows, and operators should not rewind across the upgrade.

### Order per instance

Upgrade the binary → restart (the migration runs against the still-configured `repository`, which is also the provenance fallback input) → then switch the Source to organization mode. An `organization` config cannot be saved while the database is at schema 11; `validate` rejects it, so no org-mode record can precede its keys.

## Affected code

Stage 0 (thread keys and migration, no behavior change) and stage 1 (organization mode) touch:

| File | Change |
| --- | --- |
| `src/sources/github-trigger.ts` | `githubRefId`/`parseGithubThread` helpers; `githubAddress` parses any repository and leaves scope validation to the caller; `githubChannel`/`githubPage` carry the repository; trigger builders mint qualified ids; `PullRef` gains `repository` |
| `src/sources/github.ts` | notification filter by org owner; repository from the notification payload into every read; `Round.read` and `pulls` keyed by ref id; `pollTicketPulls`/`pollThread` parse ref ids; `nameThread` labels; `environment.values` per-trigger repository; branch-CI baseline record gains `repository`; stage 2: org issues stream |
| `src/sources/github.ts` (watcher consumers) | retry map keyed and passed as qualified refs (no `Number(key)`); ticket-PR aggregation per ref with per-repository scoped reads; `dropped`/`abandoned`/failure lines through a ref formatter; `failed`/`nameThread`/CI describe build keys from the ref |
| `src/sources/github-pull.ts` | `pullNumber` parses `owner/name#n`; `agentPull` compares the ticket's repository; binding refs qualified |
| `src/sources/github-read.ts` | `githubThreadContext` and `readGithub` read through `Commands.at`; org-form resources |
| `src/sources/github-channel.ts` | `sendGithub` derives the repository from the thread key; `githubLink` falls back over `address.repository` |
| `src/deployment.ts` | `organization` in `GithubAccountsSchema`; org verification in `resolveDeployment`; `SETUP_FIELDS`; `Deployment.organization`; the panel's `accounts` reports the scope |
| `src/infra/commands.ts` | `path()` org boundary; `Commands.at(repository)`; unscoped relative calls fail in organization mode |
| `src/app/store.ts` | sequenced migration dispatcher (`< 11` → 11, `< 12` → 12), one transaction |
| `src/app/migration.ts` | `migrateTo12`: provenance, inventory rewrites, invariant check |
| `src/app/runtime.ts` | `pullEndNotices` takes the repository per ticket |
| `src/app/prompts.ts`, `prompts/*.md` | watcher-scope wording (`cli.md`), admission scope (`admission.md`), find hints |
| `SETUP.md`, `README.md` | the repository question gains the organization option; the doc list gains this file |
| `tests/` | `sources.spec`, `commands.spec`, `migration.spec` (schema-10 and schema-11 fixtures, multi-repository history, unresolvable-provenance failure), `github-read.spec`, `environment.spec`, `deployment.spec`, `registry.spec` |

`core/` is untouched: thread keys are opaque strings to the Engine, Tickets and Policy.

Stage 0 checklist, verified by review and tests before merge:

- No code in `src/` converts a GitHub thread ref id or retry-map key with `Number()`, and no code builds a `github:` key from a bare number.
- Every Issue/PR read reached from a Ticket, a retry, or a health detail carries its repository through a scoped `Commands`.
- Required tests: a notification-retry round trip with qualified refs; `pollTicketPulls` across two repositories holding the same PR number; health-detail formatting of dropped and abandoned refs; `failed`/`nameThread` writing qualified keys; and the unchanged repository-mode behavior throughout.

## Out of scope

Organization-wide comment streams, pull request streams and default-branch CI (polling cost grows per repository and the admission table would flood the Eval path); org-level webhooks (an inbound endpoint changes the Source model; reconsidered together with a GitHub App, which loses the notifications channel that makes mention-driven scope cheap here); auto-merge, Feishu, and Mandate semantics.

## Open questions

1. Whether per-repository label policies should later replace the single organization issue stream and label list; stage 2 keeps one stream over the organization endpoint.
2. Whether a webhook-based redesign should key threads by node id instead of `owner/name#n`, which would also absorb repository renames; considered with the App/webhooks phase.
