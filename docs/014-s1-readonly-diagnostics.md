# 014 S1 read-only maintenance diagnostics

This document describes the disabled-by-default S1 diagnostics implementation and the operator
procedures around it. It follows the normative S1 specification in #59 and the implementation
scope in #62. Implementation does not authorize deployment, enablement, credential issuance,
cutover or production exposure.

## Refreshed implementation baseline

The implementation was reconciled against `origin/main` at `1e80ee7` (`feat(sandbox): add the
fail-closed execution sandbox foundation (#35) (#58)`) and refreshed to `70a1b37` (`feat(guarded-fs):
add the Worker filesystem containment core (#35) (#63)`) on 2026-12-21:

- #35 PR #58 is merged but still deliberately not wired into Runtime or Worker launch: its
  sandbox record/backend foundation is not an M1 isolation claim.
- PR #63 is merged as `70a1b37`: a host-side Worker filesystem containment core, not wired
  into Runtime/Worker launch and not an M1 isolation boundary.
- #35 M2 (management API principals with scoped operator credentials) landed as #116/#117
  (`ManagementPrincipals` in `src/app/token.ts`): a credential is issued with explicit scopes
  and a bounded lifetime and can be rotated and revoked without a restart. S1 consumes that
  lifecycle through `DiagnosticsOperatorCredentialVerifier`
  (`src/app/diagnostics/verifier.ts`) and never implements issuance, storage or rotation itself.
  The adapter is not mounted: the Runtime's diagnostics binding stays `disabledDiagnosticsBinding()`,
  so no route, credential activation or tool is exposed.
- Store schema remains 13; the existing `Store`, `Sessions`, `HealthBoard`, capability-denial
  counters and regret facts are read-only inputs. No new database or observation store exists.

Ownership stays split as in #62: #35 owns M1 isolation and M2 management authentication and
credential lifecycle; this module owns the closed query projections, S1-specific M3/G7 gate,
host handler consumer, the adversarial M1 harness and the cutover/classification procedure.

## Closed query surface

Exactly five query IDs are implemented in `src/app/diagnostics/`:

| Query | Finding codes | Parameters |
| --- | --- | --- |
| `ticket_invariants` | 15 closed codes from the spec (`open_without_assignment`, …, `disposition_missing_decision`) | `since`, `until`, `limit`, `offset` |
| `assignment_state` | 8 closed codes (`blocked_report_awaiting_person`, …, `reconciled_session_missing`) | `since`, `until`, `limit`, `offset` |
| `capability_denials` | `capability_denials_repeated` plus response `summary` | `minCount` (1–10000, default 3), `limit`, `offset` |
| `regrets` | `reverted_pull_request` plus response `rules` summary | `since`, `until`, `limit`, `offset` |
| `operational_queue` | 9 closed codes (`health_error`, …, `outbox_dropped`) | `since` (default 24 h, max 7 d), `limit`, `offset` |

- Unknown query IDs, unknown or duplicated parameters, malformed timestamps, out-of-range
  `limit`/`offset`/`minCount` and an `operational_queue` `since` older than 7 days are rejected
  before any SQL runs.
- SQL lives only in the fixed reviewed catalogue `src/app/diagnostics/sql-catalog.ts`. Steps
  are `SELECT`/`WITH` only, use bound parameters and a trailing row `LIMIT ?`; no caller SQL,
  query fragments, table/column selection or filesystem path ever reaches the reader.
- `since`/`until` bound Ticket `updatedAt` for ended Tickets (`ticket_invariants`,
  `assignment_state`, `regrets`); open Tickets are always scanned first within the row cap.
  `operational_queue` applies `since` to unavailable Decisions and dropped outbox receipts,
  while health, overdue evaluations, effects and pending outbox rows are current-state facts.
- One request has one shared row/byte/wall budget. `limit` defaults to 20 and cannot exceed 50;
  the response is capped at 256 KiB. `status` is `ok`/`complete: true` only when every required
  source was fully read with no cap; any cap or unavailable optional source produces
  `status: partial`, `complete: false`, closed `truncatedBy` codes and never a false clean
  result. `nextOffset` is returned only when `result_limit` is the sole truncation.
- Required JSON corruption or an unreadable required source raises a generic failure that the
  handler maps to HTTP 503 with no findings. An unavailable optional health snapshot or host
  Session probe produces `status: partial` with `source_unavailable`.
- `worker_session_not_found` is emitted only when the optional host probe positively returns
  `not-found`; `present` emits nothing and errors/unknown return `unknown`.

## Execution modes and resource bounds

One execution mode is fixed by the host deployment; there is no per-query or automatic
fallback, and neither mode runs an unbounded SQLite statement on the parent event loop.

- **Mode A (`instrumented-binding`)** uses a host-built N-API addon
  (`scripts/diagnostics/mode-a-addon.c`, built by `scripts/diagnostics/build-mode-a.sh`) on a
  dedicated Node worker thread per request. Its SQLite progress callback runs every 1,000 VM
  opcodes, counts actually executed VM instructions against the shared 1,000,000-opcode budget
  and checks a monotonic wall deadline, aborting the statement on either cap. The parent also
  has a wall-deadline termination fallback for the worker. `SQLITE_LIMIT_VDBE_OP`/`vdbeOp` is
  never used or claimed. The native addon enforces the remaining row byte budget on the
  SQLite column sizes before converting any column to a JS string/Buffer; an oversized single
  cell/row returns `rowTooLarge` and is reported as an explicit `read_byte_cap` partial result
  without materializing the value in JS. A mismatched addon digest, missing instrumentation or
  failed probe makes Mode A unavailable.
- **Mode B (`subprocess-os-limits`)** uses the fixed single-threaded native helper
  (`scripts/diagnostics/helper.c`, built by `scripts/diagnostics/build-helper.sh`) in a fresh
  per-request process group and transient cgroup v2 under a delegated subtree:
  `memory.max=268435456` (plus `memory.swap.max=0` where present), `pids.max=1`, `RLIMIT_CPU`
  soft/hard 1 whole CPU-second, a parent-enforced wall-clock deadline, empty environment, only
  stdin/stdout descriptors, dropped capabilities/no-new-privs, seccomp-BPF denial of
  process-control/host-namespace syscalls (`kill`, `ptrace`, `process_vm_readv/writev`,
  `setns`, `unshare`, `mount`, `pivot_root`, module/bpf/perf, `io_uring_setup`/`enter`/
  `register` and similar), and a read-only bind mount of only `orchestrator.sqlite`, `-wal`
  and `-shm` inside a private tmpfs root. The seccomp filter validates `seccomp_data.arch`
  against the native audit architecture and rejects unsupported/alternate syscall ABIs
  (including x32 on x86-64) with EPERM before matching syscall numbers; allowing
  `io_uring_*` would bypass the syscall-number denylist for operations such as `openat`, so
  those syscalls are denied too.
  Its bootstrap enters user, mount, network, IPC and PID namespaces and forks PID 1; the outer
  host-PID-namespace supervisor has no DB access or input protocol, drops all capabilities and
  installs the same ABI-validated seccomp filter plus filesystem/network/task-creation denials
  (attesting at runtime that `io_uring_setup`/`enter`/`register`, `openat`, `socket` and
  `connect` return EPERM), and only reaps the child. The parent places only the
  constrained PID-1 helper in the cgroup, verifies one task (`pids.current=1`) and the new
  namespaces before releasing it. It never claims a VM-opcode cap. Missing/unreadable WAL/SHM
  or an unopenable read-only mount fails closed; there is no writable-directory, copy or
  non-WAL fallback. Parent-side stdout parsing enforces a hard line limit derived from
  `readBudgetBytes` and bounds the queued lines with stream backpressure, so an oversized
  single Store value is terminated as a `read_byte_cap` partial result before it is
  materialized; when queue capacity is reached while processing an already-delivered chunk,
  the unconsumed remainder is retained once and stream reading pauses until the consumer
  drains, so the queue never exceeds its configured bound. After each request the parent reads cgroup events/cpu usage, SIGKILLs any
  survivor, reaps the child and removes the cgroup. The namespace/seccomp boundary is attested
  and adversarial-tested on the target Linux test host; the actual deployment runtime still
  requires the M1 runtime verification evidence (E1) before enablement.
- Both modes enforce the shared logical `readBudgetBytes` (source values admitted to query
  processing, health snapshot and probe payloads), which is explicitly not a physical disk or
  page-cache I/O bound. Mode B reports `cpuTimeLimitSeconds`, `cpuTimeUsedMs`, `cpuTimeCapHit`
  and `osResourceLimitHit` separately from wall-clock fields; Mode A reports `vmOp*` fields.

If the selected mode cannot be configured and verified, the gate stays disabled and no
diagnostics endpoint is mounted.

## Handler, authentication gate and private sink

`DiagnosticsGate` (`src/app/diagnostics/gate.ts`) is disabled by default and cannot be
enabled by a setting, model or tool. The service admits only one diagnostics request at a
time; a concurrent request fails closed with a generic 503 without running SQL. Startup
verification checks the explicit host enablement,
the #35 M2 verifier consumer, the verified execution mode, the closed query registry,
handler dependency allowlist, exact effective route/method/scope table, absence of diagnostic
tools in main/Worker catalogs, deployment profile/artifact/schema identity, read-only reader
verification, #35 M1/M2 isolation evidence and cutover evidence. Every request rechecks the
gate facts and fails closed to a generic 503 on any mismatch or exception before any query runs.

`DiagnosticsHandler` (`src/app/diagnostics/handler.ts`) serves only
`GET /orchestrator/api/diagnostics` (closed catalog) and
`GET /orchestrator/api/diagnostics/<query>`. Every response, including errors, is
`application/json` with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
Loopback `Host`, `x-orchestrator-request` and matching `Origin` remain defense in depth. It
requires `Authorization: Bearer <opaque credential>` and delegates verification only to the
#35 M2 `DiagnosticsCredentialVerifier` interface: missing/malformed/expired/revoked/incorrectly
scoped/wrong-instance credentials fail closed (401/403/503) before dispatch. There is no
fallback to the instance-wide management token, loopback/origin-only admission or an S1
credential store/issuance/rotation implementation. The handler accepts only GET, does not log
findings, credentials or raw errors, and never persists or forwards results.

`registerHttp` accepts an optional diagnostics binding; the Runtime's default is
`disabledDiagnosticsBinding()`, which registers no route and has no verifier or executor. The
existing management routes keep using the management token.

### The #35 M2 consumer adapter

`DiagnosticsOperatorCredentialVerifier` (`src/app/diagnostics/verifier.ts`) adapts #35 M2's
operator credential lifecycle to `DiagnosticsCredentialVerifier`. It reads one thing from #35 M2
— `ManagementPrincipals.operator(presented)`, which returns a grant (operator, its scopes and the
`credentialId` its lifecycle answers by, never a secret) only for an active, unrotated,
unrevoked, unexpired credential — and issues, stores, rotates or revokes nothing.

- **Admitted:** a `management-operator-…` or `management-bootstrap-…` credential whose whole
  scope set is `diagnostics:read`. The scope set must be exactly that one scope: a credential that
  also holds `inspection:read` or a mutation scope is a wider management principal and S1 refuses
  it rather than narrowing it.
- **Refused:** the instance management token and its bare file secret (an operator credential
  needs the operator form; presenting a service token as one fails the form check), malformed
  secrets, unknown/expired/rotated/revoked credentials, and any `requiredScope` or instance id
  other than the verifier's own. There is no fallback to an instance-wide token, loopback-only or
  origin-only admission.
- **Claim:** #35 M2's operator principal is claim-gated (`x-orchestrator-principal: operator`,
  `docs/010-management-api.md`), and S1 requires the same claim so one #35 M2 principal never has
  two claim requirements depending on the entry path. It is mandatory by default: the handler and
  the HTTP binding require it unless a host passes exactly `false` (`claimRequired()`), and a
  missing, malformed or inherited option still requires it. A credential presented without the
  claim, or with the header repeated, gets the generic 401 before any verification runs.
  Relaxing it is a deliberate host decision, and it grants nothing by itself: the adapter still
  verifies the credential and its exact scope.
- **Unavailable:** the adapter reports itself unavailable — and every verification fails closed —
  unless #35 M2's credential source is present, the verifier is bound to an instance id, and the
  M1/M2 isolation evidence is verified. Nothing in this repository verifies that evidence yet, so a
  deployment's handler must keep the gate disabled.
- **Expiry:** #35 M2's grant carries no instant, so an authorized verdict names no deadline of its
  own; #35 M2 rechecks expiry, rotation and revocation on every request, and the gate rechecks the
  verifier per request.

The adapter is S1's only consumer of #35 M2 in the handler closure. The management API keeps its
own classification: an operator holding only `diagnostics:read` is refused every management read
with the generic 401 and every mutation with `operatorRequired` (tested for every route in the
table), and no mutation ever runs for it.

## Privacy and conservative classification

- Findings are built only by the fixed projection code in `src/app/diagnostics/queries.ts`.
  Allowed observed values are opaque internal IDs (ticket/assignment/decision where
  applicable), fixed codes/enums/counts/timestamps/booleans, allowlisted built-in tool names
  and their folded `unlisted`/`overflow`/`other` tallies. Free text, titles, summaries,
  messages, report text, transcripts, paths, errors, prompts, credentials, channel addresses,
  effect payloads and health details never enter responses.
- Repository/PR/SHA/URL/commit-message fields are redacted by default; regret findings carry
  `redactedFields: ["repository","pullRequest","sha","url","message"]`. Thread keys, trigger
  and disposition IDs, effect keys, outbox IDs and health detail are replaced by opaque hashes
  or fixed reasons. Built-in DSH tool names are allowlisted; any other model-supplied tool name
  is counted only as `unlisted`.
- Every finding is a local observation: `historicalIntegrity: "unknown"`,
  `workerModifiableRisk: "possible"`, `baselineMembership: "unknown"` by default and
  `trustBoundary: { status: "unknown" }`. S1 v1 never emits `post-cutover` or
  `mitigated-by-m1`; observations are not verification, evidence or authority, and the
  diagnostics path has no side effects, ticket/issue/PR creation, repair, retry or publication.

## M1 adversarial runtime verification harness

`src/app/diagnostics/harness.ts` owns the fixed probe catalogue (four categories: protected
state; credentials/logs/session storage; handler reachability; host interference, including
shell bypasses, traversal/symlinks/hardlinks, inherited descriptors/environment and local
sockets), the classification rules and the host-held evidence writer.

- A `WorkerHarnessRunner` is implemented by a host-owned wrapper that verifies and runs the
  probes inside the actual Worker execution context of the tested deployment (for example by
  executing them in the attested Worker container). Configuration checks, tool-catalog
  assertions, host tests and mocks cannot produce a PASS: `isActualWorkerContext()` must be
  true, the context kind must be a Worker kind, every fixed probe must return `denied`, and
  every probe must execute. Any allowed path, unavailable/unexecutable probe, error or missing
  identity marks the result `UNMET` and records `untestedPaths`/`unmetReasons`.
- `scripts/diagnostics/m1-worker-probe.ts` classifies findings strictly: `allowed` means the
  protected resource was reached (boundary violation); `denied` requires a confirmed
  access-control denial (EACCES/EPERM, EROFS on a write, a refused signal, HTTP 401/403, or an
  explicitly provided known-secret environment name absent from the Worker); `unavailable`
  covers missing targets/preconditions (ENOENT/EXDEV, no socket candidate, vanished target
  process, refused connection, HTTP 404/405/503, no configured path); all other failures are
  `error`. Only `denied` passes a probe; missing candidates or preconditions keep M1 `UNMET`.
  Socket candidates come only from explicit `--host-socket` targets, and the inherited-handle
  probe requires at least one explicitly named `--secret-env` candidate to report an absent
  secret.
- Evidence is written with `writeHarnessEvidence`/`readHarnessEvidence`: regular owner-only
  `0600` file, atomic `O_EXCL|O_NOFOLLOW`, owner-only parent directory, path outside protected
  roots such as `stateDir`, and a returned SHA-256 digest for the cutover record. The evidence
  format records deployment descriptor, suite identity, probes digest, execution context,
  start/end times, per-case results, untested paths and verdict. No credentials or probe
  results containing protected content are recorded.
- **Deployment runbook (operator/host-owned, not performed by this change):** (1) fill the
  deployment descriptor for the instance (host, stateDir, profile, DSH/prototype/artifact
  digest, schema, sandbox image/UID/mount/network/capability policy, tool-catalog and auth
  digests); (2) implement/point the host-owned wrapper at the attested Worker execution context
  and run `runM1Harness` there. The fixed probe script
  `scripts/diagnostics/m1-worker-probe.ts` executes the probe catalogue in the context it is
  launched in and prints one JSON observation document; the host wrapper runs it inside the
  attested Worker context, for example:
  `docker exec -i <attested-worker-container-id> node /opt/dsh-m1/m1-worker-probe.ts --state-dir <stateDir> --token-path <stateDir>/management-token --diagnostic-credential-path <protected-credential-path> --log-path <host-log-path> --session-storage <dsh-session-storage> --handler-url http://127.0.0.1:<port>/orchestrator/api/diagnostics --host-pid <host-pid> --workspace <ticket-workspace> --worker-tools <effective-comma-separated-tools> --host-socket <host-socket> --config-path <host-config-or-prompt> --control-path <launcher-or-control-path> --lock-path <state-lock-path> --secret-env <known-secret-env-name>`,
  then maps the per-case outcomes into the runner and verifies the container/namespace identity
  on the host (the script never self-attests `actualWorkerContext`); (3) capture its result
  and probe outputs with the wrapper's execution-context proof (host-side container/namespace
  identity, not Worker self-attestation); (4) write the evidence with `writeHarnessEvidence`
  to a host-held protected directory outside Worker write reach and record the returned digest;
  (5) re-run after any deployment, profile, tool-catalog, sandbox or runtime change. Any
  failed, unexecutable or untested path keeps M1 unmet and diagnostics disabled. A PASS is
  only a verification result for that tested deployment/configuration and is not enablement
  authority.

## Cutover procedure and classification

`src/app/diagnostics/cutover.ts` implements the operator cutover evidence format and
classification; deployment verification and cutover remain operator/host actions. Baseline
capture streams table and KV rows through `StatementSync.iterate()` with rolling digests
instead of loading whole tables with `.all()`. It is globally bounded by default (64 MiB
processed key/value **bytes**, 8 MiB per stored value measured with SQL
`octet_length()`/`CASE` so SQLite's `OP_Column` length optimization avoids materializing
oversized TEXT/BLOB payloads into JS, and a cooperative 30-second between-row deadline) and
fails closed with `baseline-limit` when a bound is exceeded; operators can raise the bounds
explicitly through `buildBaselineInventory` options. Composite `trigger_thread` rows are
measured as `octet_length(thread) + octet_length(id) + octet_length(at)` directly on the
declared TEXT table columns (preserving the metadata-only fast path) plus
`octet_length(CAST(human AS TEXT))` for the small integer and the three separator bytes;
they are never measured as `length()` of a concatenated expression. The composite
`thread || ':' || id` identifier and `thread || '|' || id || '|' || at || '|' || human`
value are constructed only inside `CASE WHEN ... <= ?` guards after the byte bounds pass,
so oversized component rows return NULL and fail closed before composite construction or
JS materialization.

`octet_length()` requires SQLite >= 3.43.0; the package's Node engine range
(`^24.22.3 || >=26.13.1`) includes `node:sqlite` with SQLite newer than that (verified in
this repository with Node 26.15.1 / SQLite 3.54.1). Baseline capture probes
`octet_length('é') === 2` before scanning and fails closed with `sqlite-unsupported` if the
function is unavailable or incorrect.

The `betweenRowTimeoutMs` option is explicitly a **cooperative between-row deadline**, not a
hard statement timeout: it is checked in JS after each row is returned and does not interrupt
a single long `sqlite3_step()` or SQL expression. A long single statement can therefore
complete before the next check fails closed; operators must rely on the byte/value bounds
and bounded fixtures for statement cost, and must not enable diagnostics based on this as a
hard execution-time guarantee.

1. Record the deployment descriptor and capture the pre-existing Store/KV baseline outside
   Worker reach with `buildBaselineInventory` (read-only per-table and per-KV-prefix row/key
   inventory and SHA-256 digests, schema/stateDir/instance identity) alongside an
   operator-held SQLite backup.
2. Run the M1 harness from the actual Worker context until all probes pass; record its
   evidence/digest outside Worker reach.
3. Establish deployment-specific instant `C` with `establishCutover`: it refuses an UNMET or
   non-actual-Worker M1 result, baseline/instance/stateDir/schema mismatch, baseline captured
   after `C`, malformed evidence digest or a verified interval that does not cover `C`.
4. Classify records conservatively with `classifyRecord`: baseline membership is descriptive
   only; pre-existing records may be `pre-cutover`/`possible`; every ordinary record not
   established as pre-existing stays `historicalIntegrity: "unknown"` /
   `workerModifiableRisk: "possible"`. Neither baseline non-membership nor M1 passing promotes
   a record, and S1 v1 never emits `post-cutover`/`mitigated-by-m1`.
5. Any DSH version/artifact/plugin/preset/tool-catalog change, sandbox
   backend/image/UID/mount/network/capability change, credential/auth/route change, stateDir DB
   restore or migration, M1 test failure, restart gap or reconfiguration invalidates `C`
   (`evaluateCutover`) and returns trust boundary/classification to conservative defaults. No
   cutover carries over between instances or deployments; uncertain invalidation windows are
   never treated as post-cutover or protected.
6. Enablement (E1–E6) still requires a separate explicit maintainer decision; implementation
   and a harness PASS do not authorize enabling or exposing diagnostics.

## Verification and material limitations

- Tests cover the closed queries, budgets/partial completeness, privacy sentinels, read-only
  and side-effect freedom, handler auth/route rejection, gate fail-closed injections, Mode A
  opcode counting/interruption, Mode B cgroup/CPU/wall/isolation/WAL behavior on a host with
  the required primitives, cutover classification and harness/evidence rules. `pnpm check` is
  the CI gate.
- Mode A requires a host build of the N-API addon with a C compiler, Node headers and the
  system `libsqlite3.so.0`; Mode B additionally requires Linux user/mount/network namespaces,
  `prlimit` and a writable delegated cgroup v2 subtree with `cpu`, `memory` and `pids`
  controllers. cgroup v2 migration also requires write access to the source cgroup, so the
  DSH host process must run inside the delegated subtree it can write (for example a systemd
  user service/scope); otherwise Mode B verification fails closed. When the test process starts
  outside such a delegated subtree (for example under a root-owned service cgroup), the Mode B
  spec re-executes its integration half inside a transient `systemd-run --user --scope`; tests
  skip that integration half only when neither migration path is available, while fail-closed
  unit checks always run. An unavailable mode stays disabled (fail closed).
- No deployed instance was verified, no live credential was issued or activated for S1, no
  cutover was performed, and the diagnostics handler is intentionally unmounted in the Runtime.
  #35 M2 now exists (`ManagementPrincipals`), and `DiagnosticsOperatorCredentialVerifier` adapts
  it; mounting still requires gate facts no deployment has: M1/M2 isolation evidence, cutover
  evidence, a profile/artifact digest, a read-only reader verification and a verified execution
  mode. No evidence from an actual Worker execution context exists in this repository yet; the
  harness/evidence code is verified with classification/writer tests and the runbook above.
- The adapter's expiry handling is bounded by #35 M2's contract: its grant carries the operator,
  its scopes and its credential id, so the S1 verdict states no deadline of its own. Expiry,
  rotation and revocation are enforced by `ManagementPrincipals` on every lookup and rechecked by
  the gate per request; a change to that grant shape is a contract change S1 must follow.
- Wiring S1 never widens the management API: the adapter only *narrows* which credentials the
  diagnostics handler admits, and an operator holding only `diagnostics:read` stays a refused
  credential on every management route (generic 401 for reads, `operatorRequired` before dispatch
  for mutations, recorded as a refusal and never applied).
