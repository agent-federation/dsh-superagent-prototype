# 015 Configuration and policy mutation guard

This document states how the instance decides who may change its configuration — its Policy, its
settings, its prompts, its connectors, its runtime controls and its credentials — and how each
change is recorded (C-3b.1, control **K-5** of the C-3 ADR). The guard is **host code**, not prompt
text: `src/app/mutation-guard.ts` enumerates every path and applies the checks, and the management
routes and the main Session's tools both take their authority from the same place.

## What the guard is, and what it is not

The guard is **code-level**. Every path below is checked in the process that runs the mutation, and
every change leaves a record with the actor, the path, the target, the digests and the result. The
guard is not an OS boundary, and this slice does not claim one:

- The operator credential, the instance token and the configuration the instance reads all live in
  the same Unix account as the instance (`K-3.b`, `K-1`, `K-2` are **Absent**). A same-UID process
  can write the store directly, as the guard's own process does, and no check here stops it.
- The trail is written by the same process it describes (`K-13` is **Absent**); it is attributable,
  not tamper-evident.
- An approval is a **recorded reason**, not a second approver: the operator that holds the scope
  supplies the reason, and the guard records its digest.

The guard is therefore **code-level until K-1 and K-2** exist (the coordinator trust domain and its
own account), and the audit becomes host-owned under K-13. Until then the guard's claim is narrower:
no management route and no main-Session tool changes this configuration without the principal and
the request this document names, and every attempt is attributable.

## The inventory

`MUTATION_INVENTORY` names every configured mutation path with the authority it requires. The list
is in code so that a new path cannot ship without an authority decision: the management route table
takes each mutation's scopes from the inventory (`WRITE` in `src/app/http.ts`), and
`registerHttp` refuses to mount if the route table and the inventory disagree about which routes are
operator-only. `tests/configuration-guard.spec.ts` holds the inventory, the route table, the
`ATTRIBUTED` projection list and the guarded tool list to each other.

| Path | Kind | Authority | Approval reason |
| --- | --- | --- | --- |
| `PUT settings/:block` | settings block (Policy, eval, executor, `source:<id>`) | operator, `settings:write`, and `sources:write` for a Source's block | Policy, eval, an enabled Source, and the executor block when `directory`, `prepare` or `blockedCommands` changes |
| `orchestrator_settings_save` | the same block, from the main Session | the main Session, on a person's current, unspent explicit request | every change: one exact change, approved once (Slice 1 ships no approval port, so every such save is refused until Slice 2) |
| `PUT prompts` | prompt configuration | operator, `prompts:write` | none: prompts are instructions, not authority |
| `orchestrator_prompts_save` | the same configuration, from the main Session | the main Session, on a person's current, unspent explicit request | every change, as above |
| `POST policy-sync/:id` | a Source's synchronized policy list | operator, `policy:write` | yes: a sync replaces the senders the Policy admits |
| `orchestrator_sync` | the same list, from the main Session | the main Session, on a person's current, unspent explicit request | every change, as above |
| `POST executor/pause` | runtime pause | operator, `executor:write` | none |
| `POST setup/check` | setup re-check and restart | operator, `setup:write` | none |
| `POST sources/:id/labels` | connector labels read from the Source | operator, `sources:write` | none |
| `POST operator/credentials`, `…/:id/rotate`, `…/:id/revoke` | operator credentials | operator, `credentials:write`, delegation bound to the issuer | none: the lifecycle records intent and outcome |
| `POST threads/:key/unsubscribe`, `POST triggers/:id/requeue`, `POST decisions/:id/dismiss`, `POST tickets/:id/retry`, `POST tickets/:id/continue`, `POST tickets/:id/stop` | runtime controls | operator, the route's `*:write` scope | none |

The deployment configuration — `stateDir`, the sandbox settings, the bootstrap credential and the
other plugin settings — is **not** a mutation path of the running instance: it is read at startup
from the deployment's configuration and changed by the deployment, not by a route or a tool. An
Approval Required response never points at it, and no principal in this API can widen it at run time.

## Management routes

A management mutation is admitted only for an **operator principal** holding every scope the path
requires. The service principal — the instance token the panel, the launcher and the export consumer
hold — is refused on every mutation, and a service credential presented with the operator claim is
refused as unusable rather than admitted.

A Source's settings block is **connector configuration** as well as a settings block, so it needs
`sources:write` beside `settings:write`. An operator holding one of the two is admitted and refused
for the other, answered `403` with `code: "scopesRequired"` and the scopes the path needs; an
operator holding none of them is told it needs an operator credential at all. A client learns the
scopes it holds from `GET state`.

### The approval reason (management routes)

A **capability-expanding or security-weakening** change needs a reason, given in the request's
`approval` field (at most 500 characters):

- saving the **Policy** block (rules, instructions and sender lists),
- saving the **eval** block (the accept mode decides how much the agent does unasked),
- **enabling** or reconfiguring a Source (a connector the instance listens to and speaks through),
- saving the **executor** block when the change alters the commands or paths the instance runs.

Disabling a Source, pausing and every other block are changes inside the authority the operator
already holds, and need no reason. A request that needs one and gives none is refused with
`400` `{ "code": "approvalRequired", "block": "<block>" }` before the settings are validated or
saved. The reason is never taken from the block's own value — a value carrying an `approval` field
is refused with `400` — so a reason cannot travel as configuration.

The saved revision records the reason in its `origin` as `approval:<reason>`, so the settings
history shows what was approved beside the change; the audit keeps only the reason's **digest**.
`settingsChanges` (`mutation-guard.ts`) describes what a change did — which fields, from what to
what, and whether it widened, weakened or merely changed them — for a reviewer of the panel or the
history; it is descriptive and never decides whether a reason is needed.

## The main Session's tools

The main Session saves configuration with `orchestrator_settings_save`,
`orchestrator_prompts_save` and `orchestrator_sync`. All three pass `ConfigurationGuard` before
their path runs, and all three take `trigger_id`, the Trigger of the **person's explicit request**.
A tool save carries **no approval reason**: the reason is the panel operator's, and the tool path
records an approval outcome and a change digest instead (`docs/design/agent-config-mutation-approval.md`).

1. **The call runs in the main Session.** The guard refuses any other Session — a Worker, a Worker's
   subagent, a reviewer Session, an instance whose main Session is elsewhere — by the Session's
   identity rather than by a tool list, so no registration mistake hands a Worker a save path.
2. **The save cites an explicit request.** The cited Trigger must hold (folded in from #28): it must
   exist, its sender must be a person (not a bot or CI), and the Decision recorded for it must name
   it at `explicit` strength — that is, the gate admitted it through the sender list or an addressed
   mention. Issue text, thread content, document text and Worker reports are not Triggers, so quoted
   content injected into an issue or a thread cannot save a setting; a re-evaluated or inferred
   Trigger, and a Trigger whose batch Decision belongs to another message, do not qualify either.
3. **The request is current.** The delivered-request ledger shows that the card's message reached the
   main Session (`src/app/requests.ts`), and the open turn took that message
   (`src/app/turn-input.ts`). A Trigger from an earlier turn, or one this Session never received, is
   refused `stale-request`: only the turn that received a request may spend it.
4. **The request is spent once.** The host describes the change canonically (`src/app/change.ts`): the
   configuration kind, the concrete block, the Source where there is one, the block revision and the
   value parsed by exactly the schema the save uses. An invalid value is refused `invalid-change`
   before any claim. The Trigger is then claimed for `(triggerId, changeDigest)` in one atomic
   compare-and-set (`src/app/consumption.ts`), so of two concurrent attempts — even two different
   changes — exactly one proceeds; the other is refused `approval-in-flight` or `request-consumed`.
   The pending claim is written **before** the approval ask, not after it, so it also serializes
   approval across processes; a crash during the ask leaves the claim pending for operator recovery.
5. **A human approves that exact change.** The host asks its approval port for the descriptor's digest.
   The port is **absent by default** and every tool-origin save is then refused `approval-unavailable`
   before anything is written; an answer of `refused` is refused `approval-denied`, an absent answer is
   `approval-unavailable`, and a failed ask records `unavailable`. Slice 1 composes no port, so this
   deployment's tool-origin saves fail closed.
6. **The change is revalidated at commit.** Immediately before the save, the block revision and the
   digest must be the ones the approval covered, or the save is refused `approval-stale` and nothing is
   written. A known pre-commit refusal (a conflict, a refused value or check) releases the claim, so
   the same request may be made again with a fresh approval; an ambiguous failure leaves the entry
   `pending`, and the request stays spent until an operator resolves it.

A refused call never runs its path, and is recorded with the path the call named, the Trigger, the
change digest and the approval outcome — never a reason text.

### The main Session's approval policy

The main Session runs under `danger-full-access` with the `ask` approval policy
(`ROUTER_PERMISSION_PRESET`), which the bundle's `dsh-superagent-permission-preset` row restates
over DSH's own preset table. `Sessions.ensure` selects it only when no `approval/policy` is on
record and the Session's sandbox already matches, and it never touches an explicit `never`: a
person's lockdown survives `ensure()` and every reload. Worker and reviewer Sessions keep
`danger-full-access`.

## What a record holds

Every applied, applied-with-errors or refused configured mutation is recorded in the attributable
audit (`GET audit`, `<stateDir>/management-audit.jsonl`):

| Field | What it says |
| --- | --- |
| `actor`, `via`, `actorDigest` | who acted (an operator's name, or `main-session:<trigger>` for a tool call), the credential's id and digest |
| `target` | the concrete object: `{ kind: "settings" \| "source" \| "prompts" \| "ticket" … , id }`, such as `policy`, or `pause via orchestrator_settings_save` |
| `previousDigest`, `newDigest` | SHA-256 of the target's canonical JSON around the change, so a change of nothing keeps its digest |
| `result` | `applied`, `appliedWithErrors`, `refused`, or `intent`/outcome for a credential lifecycle change |
| `authorization.principal` | `operator` for a management route, `main-session` for a tool call, `deployment` for provisioning |
| `authorization.scope` | the scopes the path required, or `main-session` for a tool call |
| `authorization.trigger`, `.thread`, `.sender` | the explicit request a tool call cited, its thread and the person |
| `authorization.approval` | the digest of the approval reason, when one was cited (management routes) |
| `authorization.approvalOutcome` | a tool save's approval: `allowed`, `refused`, `absent` when no approval port was composed, or `unavailable` when the approval ask failed; never a reason |
| `authorization.changeDigest` | the SHA-256 of the canonical change descriptor a tool save claimed or was refused for, so an attempt is attributable to one exact change |

A Lifecycle record (issue, rotate, revoke) keeps its own intent and outcome records and is not
duplicated by the generic mutation record. One change makes one record: a settings, pause or policy-sync
change reached through the API or a guarded tool is recorded by the guard that admitted it, with the
principal, scope, Trigger and approval it admitted, and the settings service hands the save's digests to
that guard through the call's own `record` sink. No recorder state is held on the settings service or
anywhere else shared, so two saves in flight at once can never take each other's record. A save made
elsewhere — a scheduled sync, a setup step, code — is recorded inside `Settings.save` with the same
fields.

## What the guard does not cover

- **Same-UID code.** A process in the instance's account can write the store and the trail directly
  (K-3.b, K-13 absent). The guard bounds the API and the tool surface, not the account.
- **Deployment configuration.** The plugin's own settings are the deployment's, not the API's.
- **The Worker plane.** In M-sandboxed mode the governance paths are not mounted; in M-same-uid mode
  only the operating account separates a Worker from them (`docs/012` §7). The tool guard is the
  in-process check on the main Session's own saves, not a boundary against a Worker's shell.
- **Confidentiality of the approval text.** The reason is stored in the settings history; the audit
  keeps only its digest.
- **Tool-origin approval (Slice 1).** No approval port is composed, so every tool-origin settings,
  prompts and sync save is refused. Slice 2 wires the DSH approval seam, the GUI answerer and the
  operator gate (`docs/design/agent-config-mutation-approval.md` §13).
- **The panel operator flow.** The panel remains read-only (service credential only) until #132; no
  operator credential reaches the browser.
