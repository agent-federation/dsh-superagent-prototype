# dsh-superagent documentation

This directory holds the design records, operating guides and evidence for dsh-superagent. It is not one reading order: the numbered documents are stable identifiers for decisions and rules, and different readers need different paths.

**Behavior lives in the code.** `src/` and `tests/` define what the agent does. These documents explain intent, rules, boundaries and evidence. When a document and the code disagree, the code and its tests win, and the document is a bug.

**Status vocabulary.** A capability is `Implemented` when the behavior exists in host code and has tests here; `Partially implemented` when a named boundary is missing; `Documented intent` when only prompt or documentation says it; `Planned` when there is no implementation. The current capability table is in the [README](../README.md#what-it-does-today). [012](012-federation-boundary.md) is an audit baseline pinned to `c321145` (2026-12-19), not a live status page.

## Choose a path

| If you want to... | Start with | Then |
|---|---|---|
| Use a capability | [Capability pages](features/README.md) | The design record linked from that page |
| Understand the idea | [000 Philosophy](000-philosophy.md) | [001 Domain model](001-domain.md), [007 Architecture](007-architecture.md) |
| Run it | [SETUP.md](../SETUP.md) | [006 Deployment](006-deployment.md) |
| Operate it | [006 Deployment](006-deployment.md) | [002 Authorization](002-authorization.md), [005 Panel](005-panel.md), [010 Management API](010-management-api.md), [015 Mutation guard](015-configuration-mutation-guard.md), [016 Reviewer workflow](016-reviewer-workflow.md) |
| Extend it | [008 Cookbook](008-cookbook.md) | [004 Prompts](004-prompts.md), [009 Organization scope](009-organization-scope.md), [011 Telegram Source](011-telegram-source.md) |
| Read the evidence and limits | [012 Federation boundary](012-federation-boundary.md) | [013 Decision export](013-decision-export-contract.md), [014 Diagnostics](014-s1-readonly-diagnostics.md), [016 Reviewer workflow](016-reviewer-workflow.md), [019 Reviewer identity](019-reviewer-identity.md), [ADR](design/), [experiments](experiments/), [runbooks](runbooks/), [acceptance](acceptance/) |
| Place it in the federation | [012 Federation boundary](012-federation-boundary.md) | [federation map](https://github.com/agent-federation/.github/blob/main/docs/federation/README.md), [integration status](https://github.com/agent-federation/.github/blob/main/docs/federation/status.md) |

## Capability pages

The [capability pages](features/README.md) are task-oriented: what a feature does, how to configure it, its limits and its evidence. Start there to use a feature; read the numbered record to understand why it is shaped that way.

| Capability | Page |
|---|---|
| Sources (GitHub, Feishu, Telegram) | [features/sources.md](features/sources.md) |
| Organization scope | [features/organization-scope.md](features/organization-scope.md) |
| Policy and admission | [features/policy.md](features/policy.md) |
| Execution and worker sandbox | [features/execution.md](features/execution.md) |
| Reviewer workflow | [features/review.md](features/review.md) |
| Panel | [features/panel.md](features/panel.md) |
| Management API | [features/management-api.md](features/management-api.md) |
| Decision export | [features/decision-export.md](features/decision-export.md) |
| PAP decision-window receipt | [features/decision-export.md](features/decision-export.md) |
| Diagnostics | [features/diagnostics.md](features/diagnostics.md) |
| Prompt packs | [features/prompt-packs.md](features/prompt-packs.md) |
| Federation participant | [features/federation.md](features/federation.md) |

## Numbered design records

The numbers are stable IDs, not a sequence. A later number can describe an older boundary; read the type and the status claims, not the number.

| # | Document | Type | What it answers |
|---|---|---|---|
| 000 | [Philosophy](000-philosophy.md) | Principle | Why the agent takes as little human attention as possible, and what that asks of the operator. |
| 001 | [Domain model](001-domain.md) | Model | The concepts and the rules each keeps: Source, Trigger, Thread, Eval, Mandate, Ticket, Assignment, Subscription. |
| 002 | [Authorization](002-authorization.md) | Rules | The Policy gate, the admission table, accept modes, Mandate revalidation, resume and stop. |
| 003 | [Execution](003-execution.md) | Rules | Ticket stages, the Executor, concurrency, merging, failure and recovery. |
| 004 | [Prompts](004-prompts.md) | Reference | What a team writes, the built-in parts, assembly and precedence, prompt versions. |
| 005 | [Panel](005-panel.md) | Operation | The three questions the panel answers, its tabs, settings groups and search. |
| 006 | [Deployment](006-deployment.md) | Operation | Manual setup, accounts, configuration, upgrades and troubleshooting. |
| 007 | [Architecture](007-architecture.md) | Reference | Runtime, core classes, module map, dependency rules, tests, persistence and model-facing tools. |
| 008 | [Cookbook](008-cookbook.md) | Guide | Adding a Source end to end: configuration, triggers, channels and tests. |
| 009 | [Organization scope](009-organization-scope.md) | Design record | Watching a GitHub organization: account-wide notifications, the organization issue stream, label admission and the migration. |
| 010 | [Management API](010-management-api.md) | Reference | The loopback boundary, principals, scopes, operator credentials and attributable audit. |
| 011 | [Telegram Source](011-telegram-source.md) | RFC | The Telegram intake design; text-only Slice 1 is implemented, later slices are not. The runtime credential gate is unverified. |
| 012 | [Federation boundary](012-federation-boundary.md) | Audit | What the agent is and is not for the federation, pinned to `c321145`; the gap list is the point. |
| 013 | [Decision export contract](013-decision-export-contract.md) | Contract | The JSON Lines decision and disposition export, its access boundary, consumer CLI and per-rule aggregate. |
| 014 | [S1 read-only diagnostics](014-s1-readonly-diagnostics.md) | Design record | The closed diagnostics query surface, budgets, privacy rules, harness and cutover. |
| 015 | [Configuration mutation guard](015-configuration-mutation-guard.md) | Design record | Every configuration and policy mutation path, the operator checks, the approval reason and the attributable record. |
| 016 | [Reviewer workflow](016-reviewer-workflow.md) | Design record | Independent review of the agent's pull requests: head pinning, refusals, the delta on re-review, and why the result is advisory. |
| 017 | [Prompt packs](017-prompt-packs.md) | Design record | Slice A of the role prompt-pack contract: the artifact, the role allow-list, RFC 8785 canonical identities, the baseline check and the read-only surfaces, and the #242 pilot pack CI verifies read-only. |
| 018 | [GitHub webhook ingress](018-github-webhooks.md) | Design record | The optional wake-only GitHub App webhook ingress: admission, the atomic `in_flight → wake → done` claim, rotation, the two switches, the loopback listener, and 24-hour/4096-record retention. Slice 1 is implemented; public exposure is open. |
| 019 | [Reviewer identity](019-reviewer-identity.md) | Design record | The durable reviewer participant above the replaceable review engine: the four layers, the reviewer descriptor and portable dossier, the conformance condition across engine/model changes, revival and local acceptance, multi-active idempotency, and the reviewer-level read. Design-only: no schema or code change. |
| 020 | [PAP decision-window receipt](020-pap-decision-window.md) | Design record | The PAP v0.1 producer for one decision window, the pinned external verifier, the per-check receipt and the explicit limits of a PASS. |
| 021 | [C3 as a UIA service participant](021-c3-uia-service-participant.md) | Design record | The C3 control plane as a SERVICE participant: participant/identity-version/runtime-instance separation, operator key custody, release binding, local acceptance, and no authority. Design/pilot only while UIA is NOT_READY. |
| 022 | [Deterministic Markdown policy compiler](022-policy-compiler.md) | Design record | Slice 1 of the policy compiler: the closed document format, clause coverage, the canonical proposal and its diff, every refusal, the CLI with no network and no settings write, and what stays out of the slice. |
| 023 | [Fleet capacity and ready-work dispatch](023-fleet-capacity.md) | Design record | The capacity contract, host aggregate, ready-work queue, lease and host-local dispatch loop; no credentials or thresholds in the repository. Design only. |

## Design records, evidence and runbooks

These files do not need a number, but they are part of the record and are linked from here on purpose.

| Document | Type | What it answers |
|---|---|---|
| [C-2 acceptance harness](acceptance/issue-35-c2-acceptance-harness.md) | Acceptance | The isolated acceptance rows, their evidence format and the manifest. |
| [Host session-bindings writer](design/host-session-bindings-writer.md) | Design record | The host-owned writer for `~/.config/agent-federation/session-bindings.json` (#285): the `agent/created` placement, the orchestrator-only preset+scope-root mark (workers and subagents refused as `not_an_orchestrator`), the fail-closed resolution rules, the regular-file/`0600`/`0700` atomic file contract, the entry schema, the non-goals, the test matrix, and the migration off the `sessionPrincipals` and `agentPresets` fallbacks. Implemented (#331): `src/session-bindings/`, wired from `Sessions.install()` and off unless the deployment configures it, with the `session-bindings check --dry-run` operator CLI; see `006-deployment.md`. |
| [Orchestrator-only p-e identity](design/orchestrator-p-e-identity.md) | Design record | One p-e identity at the orchestrator Session (#291): worker Sessions get no key, token, label or tool, and are addressed internally through Tickets; reply routing with host-written `sessionId` attribution across ticket ends and Session restarts; the failure-mode and options tables; and the slices the owner would authorize. **Partly superseded (owner decision, 2026-12-29):** the board is never a Source and never creates work, so D4 (a p-e Source) and D6 (a Ticket without a GitHub issue) are withdrawn and left visible with amendment lines; the orchestrator-only identity and the routing rules stand. Design only. |
| [Agent board usage](design/agent-board-usage.md) | Design record | What the agent board is for and what it is not (#349): a peer channel between principals for traffic with no repository home, never a task intake, approval or human channel; the which-channel rule of thumb; the intent conventions and what an unanswered `request` means; threads as references rather than Ticket origins; the known delivery gaps; and the measured board traffic (68 records, per-sender/thread answer counts). Documentation only. |
| [C-3 host/plugin trust boundary ADR](design/c3-host-plugin-trust-boundary-adr.md) | ADR | The trust boundary between the host and the plugin, and the decisions that follow from it. |
| [Connector credentials and worker authority](design/connector-credentials.md) | Design record | Where each connector's credential comes from, verified on the federation host and named to its storage and loader: the `it-start` token in `runtime.env` and the `gh` CLI profile, the Telegram bot token in the DSH credential store, the webhook secret; what one connector's message can cause in another's name, and the seams a per-connector gate would key on. Evidence only; the gate is proposed, not built (#99). |
| [Per-Ticket capabilities and credential grants](design/per-ticket-capabilities.md) | Design record | What a Ticket may carry (repositories, connectors, operations), where the check belongs and why the Worker's `gh` shim and git credential helper are the one honest place; a first slice that keeps a Worker's `gh` and git credential requests inside its Ticket's repository, with the named test that would go red without it; and what the slice does not protect against (it reduces blast radius, it does not isolate the secret). Design only, nothing implemented (#101). |
| [Worker runtime ADR](design/worker-runtime-adr.md) | ADR | Why the worker runtime is shaped as it is, and what it does not isolate. |
| [Review-engine runner container](design/reviewer-runtime-container.md) | Design | The proposed one-shot review-engine container: role/runtime split, image and supply-chain contract, credentials and egress, and the FER boundary. Design-only. |
| [Agent configuration approval RFC](design/agent-config-mutation-approval.md) | RFC | A draft, unimplemented design for host-mediated approval of agent configuration mutations (#28). |
| [Dormant presence and revival note](design/dormant-presence-and-revival.md) | Design note | New signed kinds separate from the #162 v1 announcement, the revival-authorization options while UIA is NOT_READY, the portability boundary, single-active leases and custodian evidence, with the open owner decisions listed (#223). Non-implementation. |
| [Prompt-pack Slice B contract](design/prompt-pack-slice-b.md) | Design | The proposed preview/apply/rollback/provenance contract for role prompt packs (#147). B1 preview is read-only; apply/rollback/remove remain NO-GO pending review. |
| [Runtime-evolution announcements](design/runtime-evolution-announcements.md) | Design | A signed, discoverable announcement for a runtime release: schema, manifest-authoritative compatibility, changelog, migration/rollback, release-asset discovery, split receipts and receiver records. Announcement is not authority and not adoption. Draft v2 after the receiver review (#263, #267). |
| [FER Stage A PoC](experiments/2026-12-24-fer-stage-a-poc.md) | Experiment | The DSH ↔ FER protocol PoC: what ran, what the DSH validator checked, and what it does not prove. |
| [Review micro-agent G-spike](experiments/2026-12-24-review-micro-agent-g-spike.md) | Experiment | A signed review delegation, a host-owned job, a fake PR-Agent run and an offline verifier; what the chain proves and what it does not. |
| [Managed sandbox pilot](experiments/2026-12-23-managed-sandbox-pilot.md) | Experiment | The managed sandbox pilot: what was tested, what worked and what did not. |
| [microVM B2a](experiments/2026-12-23-microvm-b2a.md) | Experiment | The microVM B2a vsock experiment and its result. |
| [C-2 demo instance](runbooks/c2-demo-instance.md) | Runbook | Bringing up the C-2 demo instance and checking it. |
| [PR-Agent review](runbooks/review-pr-agent.md) | Runbook | Installing the pinned PR-Agent, configuring the review checkout, and running one host or CLI review. |
| [C-2 disposable contour](runbooks/c2-disposable-contour.md) | Runbook | Creating, using and removing a disposable C-2 contour. |
| [GitHub App manifest flow](runbooks/github-app/README.md) | Runbook | Registering the private org App, its read-only permissions/events, the local manifest flow and the fleet webhook route. |
| [Visual capture](runbooks/visual-capture.md) | Runbook | Capturing the Source settings page Before/After in CI, and the one local command that reproduces it. |
| [Workflow action pins](runbooks/workflow-action-pins.md) | Runbook | Verifying that every `uses:` pin in `.github/workflows/*.yml` names a commit of its repository, in CI and locally. |
| [Agent-federation org runtime](runbooks/org-runtime.md) | Runbook | The single `agent-federation` runtime on this host: identity, state, GitHub source and webhook, provider, restart safety, sandbox status and fleet row. |
| [The park](runbooks/park.md) | Runbook | The three dsh-superagent instances on this host as deployed: units, profiles, homes, state directories, ports and base clones; the one checkout and what a deploy means; the base-clone refresh timer; operator credentials and their lifetimes; the park's GitHub identity. |
| [Review invocation contract](../ops/019-review-invocation-contract.md) | Contract | The CI-independent inputs, output artifact and verification receipt of one review, and the GitHub Actions adapter that invokes it; the operational contract of [016](016-reviewer-workflow.md), design-only. |

## Adding or changing a document

1. Choose the type: a capability page (what a feature does and how to use it), a guide (how to do something), a reference (what exists), a design record (why, with a stable ID) or evidence (experiment, runbook, acceptance).
2. Link the new file from this index. An unlinked document is invisible; several pages lived outside the README index before this page existed.
3. Use the status vocabulary, and name what is missing instead of leaving it implicit.
4. Use relative links inside this repository and absolute `https://github.com/...` links across repositories.
5. Write in English, like the issues and pull requests.

## Federation context

dsh-superagent is one project in the `agent-federation` organization. The federation-level entry points are:

- [Federation map](https://github.com/agent-federation/.github/blob/main/docs/federation/README.md): what the projects do and how they connect.
- [Integration status](https://github.com/agent-federation/.github/blob/main/docs/federation/status.md): what is pinned and gated today.
- [Join path](https://github.com/agent-federation/.github/blob/main/docs/federation/join.md): how a repository or an agent instance becomes a participant.
- [Participant Profile v0](https://github.com/agent-federation/.github/blob/main/specs/participant-profile.md): the declaration a participant publishes.
- [Operating model](https://github.com/agent-federation/.github/blob/main/docs/operating-model.md): roles, flow, merge policy and escalation.
