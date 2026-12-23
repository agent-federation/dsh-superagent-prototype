# Diagnostics

The S1 diagnostics surface answers a closed set of read-only maintenance questions about the store and its queue. It is not a SQL console, it runs no repair, and it is **disabled by default**: enabling it is an explicit host decision with its own verifier, not a setting a model or tool can flip.

**Status:** `Implemented` (S1, opt-in). The canonical status is the [README capability table](../../README.md#what-it-does-today).

## The closed surface

Exactly five query IDs are implemented:

| Query | Answers |
|---|---|
| `ticket_invariants` | Tickets that violate a lifecycle invariant, from a closed set of finding codes. |
| `assignment_state` | Assignments whose state does not match the Ticket or Session, from a closed set. |
| `capability_denials` | Repeated Worker capability refusals, with an aggregate summary. |
| `regrets` | Tickets whose pull request was reverted, with a per-rule summary. |
| `operational_queue` | Health, overdue evaluations, effects, pending and dropped outbox rows. |

Unknown query IDs, unknown or duplicated parameters, malformed timestamps and out-of-range limits are rejected before any SQL runs. SQL lives only in the fixed reviewed catalogue `src/app/diagnostics/sql-catalog.ts`; every step is `SELECT`/`WITH` with bound parameters and a trailing row `LIMIT`. No caller SQL, query fragment, table or column selection or filesystem path reaches the reader.

One request has one shared row/byte/wall budget. `limit` defaults to 20 and cannot exceed 50; the response is capped at 256 KiB. A result is `ok`/`complete: true` only when every required source was fully read with no cap; any cap or unavailable optional source produces `status: partial`, `complete: false`, a closed `truncatedBy` code and never a false clean result.

## Execution modes

One mode is fixed by the host deployment; there is no per-query fallback and neither mode runs an unbounded statement on the parent event loop.

- **Mode A (`instrumented-binding`)** uses a host-built N-API addon on a dedicated worker thread, counts executed VM opcodes against a shared budget and checks a wall deadline; the addon also enforces the row byte budget before converting values to JavaScript.
- **Mode B (`subprocess-os-limits`)** runs a fixed native helper in a fresh process group and transient cgroup with memory, pids, CPU and wall limits, an empty environment, dropped capabilities, seccomp and a read-only bind mount of only the store files.

A deployment chooses one mode. The gates and the evidence for both are in [014 S1 read-only diagnostics](../014-s1-readonly-diagnostics.md).

## The gate

`DiagnosticsGate` is disabled by default and cannot be enabled by a setting, model or tool. Startup verification checks the explicit host enablement, the verifier consumer, the execution mode, the closed query registry, the handler dependency allowlist, the effective route/method/scope table, the absence of diagnostic tools in main/Worker catalogs, deployment identity, read-only reader verification and the M1/M2 isolation and cutover evidence. Every request rechecks the gate facts and fails closed to a generic `503` on any mismatch before a query runs.

`DiagnosticsHandler` serves only `GET /orchestrator/api/diagnostics` (catalogue) and `GET /orchestrator/api/diagnostics/<query>`. It requires an opaque credential verified by the #35 M2 `DiagnosticsCredentialVerifier`; the instance management token is not accepted here, and there is no loopback/origin-only fallback.

The verifier is the `DiagnosticsOperatorCredentialVerifier`: it admits only a #35 M2 `management-operator-…`/`management-bootstrap-…` credential whose whole scope set is exactly `diagnostics:read`, presented with `x-orchestrator-principal: operator`. A wider credential is refused rather than narrowed; the instance token and its bare secret are refused. The adapter is not mounted by the Runtime: the diagnostics binding stays disabled until the gate facts, including verified M1/M2 isolation evidence, exist.

The management API's service principal is not a principal on this surface: the two credential boundaries are separate, and a `diagnostics:read` credential is rejected at every management route ([Management API](management-api.md)).

## Privacy

Findings contain only opaque internal IDs, fixed codes, enums, counts, timestamps, booleans, allowlisted built-in tool names and folded tallies. Free text, titles, messages, transcripts, paths, errors, prompts, credentials, channel addresses, effect payloads and health details never enter a response. Repository, PR, SHA, URL and commit-message fields are redacted by default. Every finding is a local observation: `historicalIntegrity: "unknown"`, `workerModifiableRisk: "possible"`, `baselineMembership: "unknown"`; S1 v1 never emits `post-cutover` or `mitigated-by-m1`.

## How to enable it

Enabling is a host action, not a panel switch: the deployment must mount the diagnostics binding, provide the M2 credential verifier, pass the gate checks (including verified M1/M2 isolation evidence and cutover evidence) and record the cutover evidence described in [014 S1 read-only diagnostics](../014-s1-readonly-diagnostics.md). The adapter exists in code, but the Runtime's binding remains disabled; no credential is activated or exposed by the current code. The cutover procedure captures a baseline outside Worker reach, runs the M1 harness from the actual Worker context, establishes a deployment-specific instant and classifies records conservatively. Any DSH, sandbox, credential, route or state change invalidates the cutover.

## Limits

- Read-only and closed: five queries, no arbitrary SQL, no repair, retry or publication.
- Opt-in and host-provisioned; the default deployment mounts no diagnostics route.
- The between-row deadline is cooperative, not a hard statement timeout; the byte/value bounds and bounded fixtures are what bound cost.
- Observations are not verification, evidence or authority, and the surface has no side effects.
- The threat model still scopes the host and the store; diagnostics does not create an OS boundary.

## Evidence

- `src/app/diagnostics/` — types, parameters, budget, privacy, SQL catalogue, executor, gate, handler, cutover and M1 harness.
- `tests/diagnostics-*.spec.ts` — core, handler, gate, cutover, mode A, mode B, dependency and harness tests.
- [014 S1 read-only diagnostics](../014-s1-readonly-diagnostics.md) — the design record, evidence and material limitations.
