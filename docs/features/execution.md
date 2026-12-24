# Execution

An accepted Ticket is handed to an Executor. The Executor gets a persistent agent Session and a directory, does the work, and reports through a small structured vocabulary. The Ticket defines its own state; it does not follow the Session's state.

**Status:** `Implemented`; the optional worker sandbox is `Partially implemented`. The canonical status is the [README capability table](../../README.md#what-it-does-today).

## Ticket stages

An open Ticket has one stage, determined by what it is waiting for ([003 Execution](../003-execution.md)):

| Stage | Condition | Panel label |
|---|---|---|
| person / delivery | Delivering an Input to the Executor Session failed | Input undelivered |
| person / answer | The Ticket has an Attention | Awaiting answer |
| person / review | The latest Report is `ready` | Awaiting review |
| person / blocked, failed | The latest Report is `blocked` or `failed`, and no person's message reached the Ticket since | Blocked · Failed |
| working / queued | No Assignment, or a pending one | Queued |
| idle | The latest Report is `waiting`, or the Assignment ended | Waiting for a Trigger |
| working | Everything else | Working |

A `person` stage means the Ticket cannot continue without human input. A new human message releases a `blocked` or `failed` Ticket to its Executor.

## The Executor

- Each Ticket gets an Executor Session named `worker-<ticket id>` and a directory named after the Ticket's short name under the configured execution root (default `<stateDir>/work`).
- The `dsh-superagent-worker` preset contains the work tools, moves foreground shell commands to background jobs after 5 seconds, and lets the Worker receive new messages at its next step instead of waiting for a long command.
- The Main Session uses `dsh-superagent-router`: no shell, filesystem, job, `agent-instructions` or filesystem skill discovery tools; it has the application `orchestrator_*` tools and runtime-registered `dsh-superagent-*` skills only.
- The Worker preset mounts no dedicated filesystem tools (the shell is the file interface), and a host-side capability guard bounds the remaining in-process tools: `orchestrator_read` is Ticket-scoped, inter-agent and web tools are refused by default, and a subagent beyond the depth limit is refused. Spawned subagents use the `standard` preset and the same lineage classification.
- Reports are structured (`progress`, `waiting`, `ready`, `blocked`, `failed`, `dropped`), so the host can classify what the Ticket waits for without parsing free text.
- Worker slots, concurrency, retries, restart recovery and pause processing are described in [003 Execution](../003-execution.md); the panel's **Execution** tab shows the Executor state and lets an operator pause processing.

## How a Ticket ends

A `ready` Report without a pull request ends the Ticket as completed. With a pull request, the Ticket follows the pull request it started from and each pull request opened from its branch; it is done when none of them remain open. A later human comment on the Thread resumes an ended Ticket under the same Mandate, unless a person stopped it.

Auto-merge is **prompt-level Delivery guidance**, not host-enforced authority: the host has no merge-specific decision logic. By default the Executor never enables auto-merge as the agent account; another account's CLI must be named for it. The default instructions allow auto-merge only for a pull request opened for the Ticket, when it is ready, the required approvals cover the head commit, and additions plus deletions total fewer than 200 lines; before pushing another revision the Executor withdraws it. The constrained pilot in [012 Federation boundary](../012-federation-boundary.md) configures no merge CLI and leaves auto-merge disabled; autonomous merges are outside the approved operating scope.

## Worker sandbox

The U16-C worker sandbox is **disabled by default**. When enabled with `sandbox.enabled: true`, each Assignment's shell, background jobs and subagent shells run inside a per-Assignment rootless Docker container, and host `git`/`gh`/`lark-cli` run only through a per-Assignment broker. The container has `--network none` by default, no host home, state directory or Docker socket, only the Assignment directory writable plus read-only bootstrap, release, broker and mirror mounts, and a systemd user scope with verified limits.

Enabling it is host provisioning: a dedicated fixed-size `brokerFs`, a pinned Worker image, the host helper and gate binaries, and a working systemd user bus. Startup fails closed when a prerequisite is missing. The exact keys and provisioning steps are in [006 Deployment](../006-deployment.md); the boundary and the acceptance rows are in [007 Architecture](../007-architecture.md) and the [worker runtime ADR](../design/worker-runtime-adr.md).

## Broker authorization and freshness

Every broker-mediated `git`, `gh` and `lark-cli` operation is checked at the point of use against the Assignment's grant, and it starts only under a single-use **dispatch ticket** accepted by the dispatch authority at an explicit linearization point ([007 Architecture](../007-architecture.md#authorization-freshness-and-dispatch-linearization-k-114)). A revocation therefore either precedes the start and refuses it, or observes it as already started; a crash between the start and the call is reported as an unknown outcome and blocks new operations for that grant rather than retrying silently. The freshness source is a signed monotonic watermark at `<stateDir>/credentials/freshness-watermark.json`, and a failed freshness probe refuses.

## Limits

- Without the sandbox, Workers run with the `danger-full-access` preset as the operator's OS user. A Worker can execute a program by absolute path and read the operator's home directory; the tool-surface guards are not an OS boundary ([006 Deployment](../006-deployment.md), [012 Federation boundary](../012-federation-boundary.md)).
- The sandbox is optional and host-provisioned; its runtime acceptance rows require a run on the fleet host, and the main/plugin process residual is accepted, not closed.
- There is no per-Ticket credential or MCP grant. The Worker's `gh`/`git` shell is not constrained by the host's `Commands.at`.
- The host has no merge-specific decision logic; branch protection and the Delivery requirements are what enforce review and merge rules.

## Evidence

- `src/executor/dsh.ts`, `src/app/sessions.ts`, `src/app/capabilities.ts` — the Executor Session, presets and capability guard.
- `src/core/stage.ts`, `src/core/tickets.ts` — stages and Ticket lifecycle.
- `src/sandbox/` — broker, gate, layout, git, dispatch and worker-shell implementation.
- `tests/runtime.spec.ts`, `tests/runtime-concurrency.spec.ts`, `tests/stage.spec.ts`, `tests/worker-sandbox.spec.ts`, `tests/sandbox-*.spec.ts`, `tests/capabilities.spec.ts`, `tests/tool-dispatch.integration.spec.ts`.
- [003 Execution](../003-execution.md), [006 Deployment](../006-deployment.md), [007 Architecture](../007-architecture.md), [worker runtime ADR](../design/worker-runtime-adr.md).
