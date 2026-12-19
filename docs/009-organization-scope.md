# 009 Organization scope

This document designs organization-scope watching: one dsh-superagent deployment receives requests from any repository of one GitHub organization. It builds on [001 Domain model](001-domain.md), [002 Authorization](002-authorization.md) and [007 Architecture](007-architecture.md), and follows the Source recipe in [008 Cookbook](008-cookbook.md).

Status: stages 0 and 1 below are the committed design for implementation. Stage 2 is sketched, not committed. Everything listed under Out of scope stays out.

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
- KV families follow: `github-cursor:<owner/name#n>`, `github-ci:<owner/name#n>`, and the `github-retry` map keys by the qualified ref.
- A repository rename changes thread ids of its org-mode threads (new Thread, subscriptions lost). Accepted for stage 1; URL-derived comment ids already behave this way today.

### Two Source modes

- **repository mode** (unchanged): `repository: owner/name`; behavior and setup checks are as today.
- **organization mode**: `organization: owner`. The watcher receives notifications whose repository belongs to the org (owner segment, case-insensitive via `sameName`). Observed repository streams are **off** in stage 1: mentions and subscriptions arrive through notifications, and admission stays with the Policy (allowed list, labels once stage 2 lands).
- The two keys are mutually exclusive; both join `SETUP_FIELDS` so a change restarts the deployment.
- Stage 2 (sketched): the `issues` stream reads `GET /orgs/{org}/issues` instead and keeps the label filter and the `mentions()` check as admission; `comments` streams and default-branch CI remain repository-mode-only. Per-stream cursors and ETags carry over unchanged.

### Repository-scoped Commands

`Commands.path()` restricts calls to the configured repository today. Organization mode must not weaken this into "anything":

- `Commands.at(repository)` returns a scoped view that validates `repository` against the deployment — exact match in repository mode, or owner match in organization mode — and targets it; relative API paths inside resolve against that repository.
- Every read or write in organization mode goes through a scoped view: pollers pass the repository carried by the notification or trigger, `githubThreadContext` and `readGithub` take it from the trigger's thread ref, `sendGithub` derives it from the channel's thread key.
- The deployment-wide boundary is preserved: one instance can never touch a repository outside its scope.

### Addressing, search, reads, environment

- `ChannelRef.address` gains an optional `repository` (used by `githubLink`; legacy addresses fall back to `links.repository`, so no address migration is needed).
- `find`: `#12` resolves only in repository mode. In organization mode a number must be qualified (`owner/name#12`) or a `github.com` page URL; the panel placeholder and `prompts/cli.md` say so.
- Read resources: organization mode uses `github/<owner>/<name>/issues/<n>` (and `pulls`, `comments`, `reviews`, `thread`, `checks`); repository mode keeps the bare forms.
- Thread facts label the number as `owner/name#12`.
- Environment: `DSH_SUPERAGENT_GITHUB_REPOSITORY` resolves per ticket from the trigger's thread ref (the `values` function already receives the trigger), so the prepare command and Delivery requirements clone and address the right repository. `DSH_SUPERAGENT_GITHUB_NUMBER` and the commit-identity variables are unchanged.

### Setup

Organization mode startup checks: the CLI can read `orgs/<org>` and is signed in as the agent account. Per-repository push access is a documented precondition (org membership with write, as the collaborator rule today) and a missing push surfaces on first PR attempt rather than as a startup error.

## Migration (schema 12)

`SCHEMA_VERSION` moves 11 → 12; `OLDEST_SCHEMA` stays 10 and `migrateTo11` is unchanged. A new `migrateTo12` runs after it, so a schema-10 database converts 10 → 11 → 12 in one open.

Input: the `repository` of the GitHub Source settings (`owner/name` as configured). When unset, the instance has no GitHub threads and the migration is a no-op. The rewrite runs in the same transaction the store opens on migration, in place:

| Table | Rewrite |
| --- | --- |
| `thread` | key and value: ref id and any embedded `github:<n>` refs become `github:<repo>#<n>`; subscriptions and meta move with the record |
| `ticket` | `follows[].thread`, `channels[].thread` |
| `decision` | `thread` column |
| `trigger_thread` | `thread` column |
| `trigger` | bodies: `threads[].id`, `channel.thread`; **primary keys (hash ids) are not recomputed** |
| `outbox` | bodies: `channel.thread` |
| `effect` | keys that embed a `github:` thread key; the exact kind list is verified against the live table during implementation |
| `kv` | `github-cursor:<n>` → `github-cursor:<repo>#<n>`, `github-ci:<n>` likewise, and the `github-retry` map keys |

Not rewritten: trigger and disposition primary keys. Consequence: after the upgrade, re-reads dedupe reliably only for URL-derived ids (comments). A `rewind` beyond the upgrade instant may re-mint an issue or CI candidate under the new id; the helper's normal minutes-wide window stays safe, and operators should not rewind across the upgrade.

Order per instance: upgrade the binary → restart (the migration runs against the still-configured `repository`) → then switch the Source to organization mode. An `organization` config cannot be saved while the database is at schema 11; `validate` rejects it, so no org-mode record can precede its keys.

## Affected code

Stage 0 (thread keys and migration, no behavior change) and stage 1 (organization mode) touch:

| File | Change |
| --- | --- |
| `src/sources/github-trigger.ts` | `githubRefId`/`parseGithubThread` helpers; `githubAddress` parses any repository and leaves scope validation to the caller; `githubChannel`/`githubPage` carry the repository; trigger builders mint qualified ids; `PullRef` gains `repository` |
| `src/sources/github.ts` | notification filter by org owner; repository from the notification payload into every read; `Round.read` and `pulls` keyed by ref id; `pollTicketPulls`/`pollThread` parse ref ids; `nameThread` labels; `environment.values` per-trigger repository; stage 2: org issues stream |
| `src/sources/github-pull.ts` | `pullNumber` parses `owner/name#n`; `agentPull` compares the ticket's repository; binding refs qualified |
| `src/sources/github-read.ts` | `githubThreadContext` and `readGithub` read through `Commands.at`; org-form resources |
| `src/sources/github-channel.ts` | `sendGithub` derives the repository from the thread key; `githubLink` falls back over `address.repository` |
| `src/deployment.ts` | `organization` in `GithubAccountsSchema`; org verification in `resolveDeployment`; `SETUP_FIELDS`; `Deployment.organization`; the panel's `accounts` reports the scope |
| `src/infra/commands.ts` | `path()` org boundary; `Commands.at(repository)` |
| `src/app/migration.ts` | `migrateTo12` |
| `src/app/runtime.ts` | `pullEndNotices` takes the repository per ticket |
| `src/app/prompts.ts`, `prompts/*.md` | watcher-scope wording (`cli.md`), admission scope (`admission.md`), find hints |
| `SETUP.md`, `README.md` | the repository question gains the organization option; the doc list gains this file |
| `tests/` | `sources.spec`, `commands.spec`, `migration.spec` (schema-11 fixtures), `github-read.spec`, `environment.spec`, `deployment.spec`, `registry.spec` |

`core/` is untouched: thread keys are opaque strings to the Engine, Tickets and Policy.

## Out of scope

Organization-wide comment streams and default-branch CI (polling cost grows per repository and the admission table would flood the Eval path); org-level webhooks (an inbound endpoint changes the Source model; reconsidered together with a GitHub App, which loses the notifications channel that makes mention-driven scope cheap here); auto-merge, Feishu, and Mandate semantics.

## Open questions

1. Which `effect` kinds embed thread keys in their `key` — verified against the live table during the migration implementation, not assumed.
2. Whether stage 2 should keep one org-issues stream or split label-admission per repository; the endpoint covers the org, but per-repository label policies may be wanted later.
3. Repository renames in organization mode: subscribe-by-repository-id is lossy; a webhook-based design could key threads by node id instead.
