# Sources

A Source is a stream of events. A Source kind is a reusable implementation; a Source instance is one configuration of a kind: whether it runs and what it listens to. A Source holds its read position, defines what counts as an event, translates each event into a Trigger and the Threads it belongs to, and defines the Channel addresses for replies ([001 Domain model](../001-domain.md)).

**Status:** GitHub and Feishu are `Implemented`; Telegram is `Partially implemented` (text-only Slice 1, runtime credential gate unverified). The canonical status is the [README capability table](../../README.md#what-it-does-today).

## GitHub

The GitHub Source polls `gh api`; it does not use webhooks or a GitHub App by default. An optional, disabled-by-default webhook ingress can wake that poll loop early, and it never reads GitHub itself ([018 GitHub webhook ingress](../018-github-webhooks.md)). The Source reads mentions and subscribed threads, and it can receive new Issues, pull requests, comments and the default branch's CI when the receive-all switches for those scopes are on. Replies go back as thread replies, pull-request comments and review-thread replies.

It runs in one of two modes:

- **Repository mode** — `repository: owner/name`; observed streams and default-branch CI belong to that repository.
- **Organization mode** — `organization: owner`; account-wide notifications plus an organization issue stream. See [Organization scope](organization-scope.md) for the admission rules and what stays notification-only.

The agent acts through a GitHub CLI wrapper signed in as the agent account, not the operator's account ([006 Deployment](../006-deployment.md)). The host validates the repository scope on its own `gh` calls; a Worker shell is not constrained the same way ([012 Federation boundary](../012-federation-boundary.md)).

## Feishu

The Feishu Source is optional. It reads mentions in the configured chats and replies in the same topic; a chat can be set to receive every message or only mentions. It needs a Feishu or Lark app with a bot and the `lark-cli` wrapper ([006 Deployment](../006-deployment.md)). Direct messages and topic threads are part of the Source's scope.

## Telegram

The Telegram Source is a text-only Slice 1, disabled by default. It polls `getUpdates`, stores the offset after a receive, maps forum topics and replies to a stable Thread, and sends replies through the persistent Outbox. The settings store only a `CredentialRef`; the token is resolved host-side through the DSH credentials seam and is redacted from settings, panel responses, logs, health details and the Worker environment.

It is `Partially implemented`, not finished: the runtime credential gate against a real DSH deployment is unverified, and media, typed artifacts, operator ergonomics and the federation MCP/skills work are later slices ([011 Telegram Source](../011-telegram-source.md)).

## How to configure a Source

Setup is agent-assisted: [SETUP.md](../../SETUP.md) collects the Source, scope and allowed list one question at a time. Manual setup, account wrappers and Source fields are in [006 Deployment](../006-deployment.md). The panel's **Settings → Sources** group edits the same configuration; a save that the deployment needs to restart returns `restarting: true`, and the setup checks report a missing account or scope.

## Limits

- GitHub is polled, so latency follows the polling interval. The optional wake-only webhook ingress ([018](../018-github-webhooks.md)) can start the next round early; it is `Partially implemented` (Slice 1: no public endpoint, no Funnel and no App installation authorized yet).
- In organization mode, pull requests are notification-only; comments and default-branch CI stay repository-mode-only ([009 Organization scope](../009-organization-scope.md)).
- Feishu is optional and needs a bot app; the `lark-cli` wrapper is part of the deployment.
- Telegram is text-only and disabled by default; the credential gate is unverified, and media is not implemented.
- Source identities are per Source. The host never maps a GitHub login, a Feishu user and a Telegram user to one person; that mapping is prompt text, not an authorization fact ([001 Domain model](../001-domain.md)).
- A Source's identity is not a federation participant. No UIA identity, delegation or registry metadata is attached to it ([012 Federation boundary](../012-federation-boundary.md)).

## Evidence

- `src/sources/kind.ts`, `src/sources/registry.ts` — the Source contract and registry.
- `src/sources/github.ts`, `feishu.ts`, `telegram.ts` and their `*-trigger.ts`, `*-channel.ts`, `*-loops.ts` parts — the three implementations.
- `src/sources/github-webhook.ts`, `github-webhook-ingress.ts` and `tests/github-webhook.spec.ts` — the wake-only ingress.
- `tests/sources.spec.ts`, `tests/telegram.spec.ts`, `tests/feishu-read.spec.ts`, `tests/feishu-image.spec.ts`, `tests/github-webhook.spec.ts` — behavior and scope tests.
- [001 Domain model](../001-domain.md), [006 Deployment](../006-deployment.md), [008 Cookbook](../008-cookbook.md), [009 Organization scope](../009-organization-scope.md), [011 Telegram Source](../011-telegram-source.md), [018 GitHub webhook ingress](../018-github-webhooks.md).
