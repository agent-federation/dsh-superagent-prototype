# Panel

The web panel is the human view of one deployment. It answers three questions in order: does anything need me now, is the system healthy and doing the right thing, and what happened to one piece of work from Trigger to Eval to Ticket.

**Status:** `Implemented` (read-only panel). The canonical status is the [README capability table](../../README.md#what-it-does-today).

## What it shows

The tabs follow the workflow:

| Tab | Shows |
|---|---|
| Overview | Tickets needing action, system problems, activity for the last 24 hours and Executor load; each block links to its detail page. |
| Source | Source state, setup problems, filtered Triggers and dropped messages; a read-only instance card shows the effective GitHub mode, target, repository filters, allowed senders, admission labels and panel URL. |
| Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h or All Threads; each Thread shows its Triggers newest first, Decisions and Subscriptions. |
| Eval | Decisions with their reason and matched rules. |
| Execution | Executor state, Pause processing, and Tickets by Open, Pending, Working, Waiting for a Trigger or Ended; a Ticket page shows actions, authorization, waiting Inputs, Subscriptions and Assignments. |
| Settings | Sources, Eval, Execution, Prompts and Deployment, each with its save history. |

Search finds Triggers by text, id, Feishu message id or a stored link, Threads by a reference such as `#12` or a GitHub URL, and Tickets by title or matching Thread.

## What it can change

The panel holds the instance's **service credential** and presents it to the management API. That credential is read-only by construction: it can read every management view and cannot mutate. A mutation is refused with `403 operatorRequired` until an operator credential is presented.

This version does not put an operator credential in the browser. A trusted operator path (host-side authenticated operator context and a narrow action capability instead of a long-lived bearer in browser code) is a follow-up slice ([010 Management API](../010-management-api.md)). The panel learns the admitted principal's kind and scopes from `GET state` and gates its mutation controls from the first render, so a read-only panel does not look operational until a click fails.

## How to open it

The panel is served by the deployment's Web server. [SETUP.md](../../SETUP.md) prints the URL and the **Superagent** entry in the sidebar; [006 Deployment](../006-deployment.md) has the manual start, port and status commands. `scripts/dsh-superagent status` reports setup problems, and the **Deployment** tab shows the running DSH, prototype commit, database schema and Node version.

## Limits

- The panel is read-only for mutations; an operator must use the management API with an operator credential.
- The panel is part of the same loopback and same-user boundary as the management API. Same-UID processes and `root` can read the state directory and the token; the panel's credential split is code-level, not an OS boundary ([010 Management API](../010-management-api.md)).
- The panel is not a federation view. It shows one deployment's Triggers, Tickets and Executor state, not other participants ([012 Federation boundary](../012-federation-boundary.md)).

## Evidence

- `src/client/` — the panel views, controls, settings and routes.
- `tests/panel-*.spec.tsx`, `tests/views.spec.ts`, `tests/client.spec.tsx` — rendering, routing and state gates.
- [005 Panel](../005-panel.md) — the design record, including the three questions and the one-place-per-concept rule.
- [010 Management API](../010-management-api.md) — the credential and scope boundary behind the panel.
