# Organization scope

The GitHub Source can watch one repository or a whole organization. Organization mode keeps the incoming Triggers, Policy and Tickets the same; it widens what the Source reads and adds an organization-level issue stream.

**Status:** `Implemented` — account-wide notifications and the organization issue stream, with label admission. The canonical status is the [README capability table](../../README.md#what-it-does-today).

> [012 Federation boundary](../012-federation-boundary.md) records an audit at commit `c321145` (2026-12-19) and says organization mode is Stage 1 notification-based. That baseline predates the organization issue stream. [009 Organization scope](../009-organization-scope.md), `src/sources/github.ts` and `tests/sources.spec.ts` are the current description.

## What organization mode reads

Set `organization: owner` instead of `repository: owner/name`; the two keys are mutually exclusive and both are setup fields, so a change restarts the deployment. In organization mode the Source:

- receives account-wide notifications whose repository belongs to the organization (the owner segment is compared case-insensitively);
- polls the organization issue stream `GET /orgs/{org}/issues?filter=all&state=all&sort=updated&direction=asc&since=…` on the same polling cadence, follows every next page, and advances the shared `issues` cursor only after the whole window is processed;
- keeps mentions and subscriptions on the notification path.

The issue stream admits an item only when it is an **open Issue** (pull requests from that endpoint are skipped), belongs to the configured organization, passes the repository filter, and was updated since the cursor. Freshness uses `updated_at`, so adding a label to an older Issue can still admit it.

## Label admission

An Issue is admitted when either:

- it mentions the agent, or
- it carries one of the configured admission labels (default `ready-for-agent`, `agent-ready`).

An empty label list disables the label filter. `needs-human` suppresses admission even when another admission label is present. Admission is idempotent through the Issue Trigger id `key('github-issue', 'owner/name#n')`: an edit or a re-added label produces the same Trigger id, so one Issue never creates a second Trigger or Ticket. Removing the label stops later admission but does not revoke a live Ticket; that matches the Policy rule that a weakened rule does not immediately stop already accepted work ([002 Authorization](../002-authorization.md)).

A message that reaches the Policy is still subject to the allowed list and the admission table. An allowed sender's unaddressed Issue in the organization stream is an **inferred candidate**, not an explicit request.

## What stays repository-only

- Pull requests in organization mode are notification-only; the organization issue endpoint returns them too, but the Source skips them.
- Comments and default-branch CI remain repository-mode scopes.
- The Agent GitHub account's repository access still comes from the organization's own invitation; organization mode does not grant per-repository write access.

## How to configure it

[SETUP.md](../../SETUP.md) asks for the scope in question 2. In the panel, the GitHub Source card switches between repository and organization mode and offers the repository allow and deny filters; the admission labels are part of the Source's Policy card. The account wrapper and the permissions it needs are in [006 Deployment](../006-deployment.md).

## Limits

- No webhooks and no GitHub App; both modes poll `gh api`.
- Organization mode uses account-wide API reads; the Worker's own `gh`/`git` shell is not constrained by the host's `Commands.at` ([012 Federation boundary](../012-federation-boundary.md)).
- Repository removal or a label change stops future admission but does not cancel a running Ticket.
- The Source identity is the agent's GitHub account, not a federation participant: no UIA identity, delegation or registry metadata is attached ([012 Federation boundary](../012-federation-boundary.md)).

## Evidence

- `src/sources/github.ts` — the notification loop, the organization issue stream and label admission.
- `tests/sources.spec.ts` — organization windows, pagination, cursor/ETag handling, label admission and idempotence.
- [009 Organization scope](../009-organization-scope.md) — the design record and the migration contract.
- [002 Authorization](../002-authorization.md) — the admission table and what an inferred candidate means.
