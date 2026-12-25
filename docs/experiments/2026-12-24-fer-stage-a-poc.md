# FER Stage A PoC: protocol integration and independent validation

**Status:** experiment report for Stage A of [fer-poc#56](https://github.com/agent-federation/fer-poc/issues/56). It records one bounded synthetic run. It is not an isolation proof, a production-readiness claim, a Stage B result, or a statement about the DSH C-3 boundary.

**Plan:** [fer-poc PR #57](https://github.com/agent-federation/fer-poc/pull/57) (merged as `db20263`), `docs/stage-a-poc-plan.md` in `fer-poc`.

**Baselines:** `fer-poc` `main` at `db20263`; this repository's branch that introduced `src/fer-poc/`.

## 1. What Stage A is

One bounded synthetic request from a DSH initiating Session to FER's experimental `fer.mvp/0` M2A path, raw evidence preserved byte for byte, then a second, separate DSH Session that recomputes the bindings and records its own `ACCEPT` / `REJECT` / `INCOMPLETE`.

Stage A is a protocol and validation experiment:

- FER runs the deterministic M2A fake provider; no network, no provider key, no real sandbox.
- The DSH validator imports no FER runtime, schema or verifier code, and never uses `report.verdict` as an input to its decision.
- The two Sessions share one OS process and user. That is a logical Session/tool separation and nothing more.

## 2. Components

| Path | Role |
| --- | --- |
| `src/remote-execution/backend.ts` | Minimal one-shot `RemoteExecutionBackend`: exact request bytes in, raw response bytes out |
| `src/fer-poc/contracts.ts` | DSH-owned `PocTicket` and `fer.mvp/0` wire schemas |
| `src/fer-poc/request.ts` | Builds the exact request bytes and hashes them without JSON canonicalization |
| `src/fer-poc/fer-backend.ts` | Starts the FER M2A CLI with a from-scratch environment; captures raw stdout/stderr/exit code |
| `src/fer-poc/evidence.ts` | Writes and loads the raw bundle (`request.ndjson`, `response.ndjson`, artifacts, manifest) |
| `src/fer-poc/validator.ts` | DSH-owned checks and verdict; no FER imports |
| `src/fer-poc/decision.ts` | Records the decision over the measured hashes |
| `src/fer-poc/contexts.ts` | Two DSH tool contexts: initiator submits, validator validates and records |
| `scripts/fer-poc/stage-a.ts` | Reproducible runner |
| `tests/fer-poc/stage-a.spec.ts` | Control, tamper matrix, context separation, opt-in end-to-end |
| `fixtures/fer-poc/stage-a/` | Real FER M2A request, response and lifecycle bytes from one run |

## 3. What the validator checks

| Check | What a `PASS` means |
| --- | --- |
| `fer-poc.check.bundle/1` | Every file the manifest names exists and matches its recorded digest |
| `fer-poc.check.process/1` | FER exited `0` and the backend did not end it at a deadline |
| `fer-poc.check.response-frame/1` | Exactly one terminal NDJSON frame, valid UTF-8 JSON, supported shape |
| `fer-poc.check.request/1` | The request bytes are a valid `fer.mvp/0` frame |
| `fer-poc.check.ticket-binding/1` | The request bytes hash to the host-owned `PocTicket.requestDigest` |
| `fer-poc.check.response-binding/1` | Response and receipt IDs/digests bind to the Ticket and to the trusted adapter id |
| `fer-poc.check.input-digest/1` | Every `inputData` entry matches the declared input bytes and digest |
| `fer-poc.check.workload-consistency/1` | Nested v0.1 status and end time agree with the authoritative workload record |
| `fer-poc.check.workload/1` | The command completed with exit code `0` |
| `fer-poc.check.egress/1` | Request egress is `deny_all` and the receipt repeats it (consistency, not enforcement) |
| `fer-poc.check.artifact-integrity/1` | Artifact bytes, digests, receipt metadata, expected paths and output bounds agree |
| `fer-poc.check.artifact-bundle/1` | The bundle contains every artifact the response declares |
| `fer-poc.check.termination/1` | Teardown is provider-confirmed and agrees with FER's lifecycle file |

Decision rule: any `FAIL` → `REJECT`; no `FAIL` but missing or unevaluated evidence → `INCOMPLETE`; otherwise `ACCEPT`.

The FER report is stored in the response and recorded as `ferReportVerdict` on the decision; it never enters the rule.

## 4. Observed run

Command (from this repository checkout, with a sibling `fer-poc` checkout):

```bash
node scripts/fer-poc/stage-a.ts \
  --fer-root ../fer-poc \
  --state-dir /tmp/fer-stage-a \
  --run-id stage-a-1
```

Observed result:

- verdict `ACCEPT`;
- all 13 checks `PASS`;
- `ferReportVerdict: "PASS"` recorded but unused;
- decision written to `/tmp/fer-stage-a/fer-poc/runs/stage-a-1/decision.json`;
- evidence bundle: `request.ndjson`, `response.ndjson`, `stderr.log`, `exit.code`, `process.json`, `lifecycle.json`, one artifact file, `manifest.json`;
- host-owned Ticket at `/tmp/fer-stage-a/fer-poc/runs/stage-a-1/ticket.json`, outside the evidence directory.

The committed fixture is one real fake-provider response; the control test rebuilds the bundle around it and gets `ACCEPT` without running FER.

## 5. Tamper matrix

| Case | Observed |
| --- | --- |
| Control fixture | `ACCEPT` |
| Modified request (command changed) | `REJECT`, `ticket-binding` FAIL |
| Modified receipt `requestDigest` | `REJECT`, `response-binding` FAIL |
| Workload status disagrees with the nested receipt | `REJECT`, `workload-consistency` FAIL |
| Widened egress (`allow_all`) | `REJECT`, `egress` FAIL |
| Confirmed receipt against a failed lifecycle record | `REJECT`, `termination` FAIL |
| Artifact byte changed, manifest updated | `REJECT`, `artifact-integrity` FAIL |
| Artifact file removed from manifest | `INCOMPLETE` |
| Corrupted `process.json` with a recomputed manifest | `REJECT`, `process` FAIL (no thrown exception) |
| Symlink in the bundle pointing outside it | `REJECT`, `bundle` FAIL; the outside file is never read |
| Manifest entry swapped to a symlink after a successful first read | `REJECT`; `O_NOFOLLOW` refuses the reopened path |
| Duplicate `kind` member in the response, or a duplicate member in the manifest | `REJECT`; duplicate-aware parsing refuses the document |
| Directory listing above the entry cap | `REJECT`, `bundle` FAIL; the walk stops at the cap |
| Hardlink to a file outside the bundle | `REJECT`, `bundle` FAIL; `nlink != 1` is refused |
| Bundle root replaced by a symlink | `REJECT`, `bundle` FAIL; the root must be a real directory |
| Manifest entry over the per-file cap, or more files than the cap | `REJECT`, `bundle` FAIL; no exception |
| Lifecycle path outside the bundle with a matching name prefix | ignored by the writer; not in the manifest |
| `cleanup_unknown` error with partial evidence | `INCOMPLETE`, termination NOT_EVALUATED |
| FER `report.verdict` flipped to `FAIL` | decision unchanged: `ACCEPT` |
| FER deadline with a child process that would write after the kill | nothing is written; the process group is killed |
| Joint replacement of request and the bundle's `ticket.json` | `REJECT`, host-owned Ticket still disagrees |
| `ticket.json` forged inside the bundle | decision unchanged: `ACCEPT` (bundle copy is not authoritative) |
| Initiator calls validate; validator calls submit | both refused before any host action |

## 6. Acceptance mapping (Stage A only)

| fer-poc#56 criterion | Stage A result |
| --- | --- |
| DSH agent submits a bounded synthetic Ticket | Met: initiating DSH tool context submits one Ticket |
| FER executes in a distinct sandbox and returns output/exit | Not met: the fake provider simulates execution; no sandbox |
| Structured receipt with binding, status, timestamps, exit, cleanup | Met at the protocol level: `fer.mvp/0` result with digest, workload, termination, artifacts |
| DSH validates structure and binding independently | Met: DSH-owned validator, no FER imports |
| Second agent records accept/reject/insufficient decision | Met: second DSH tool context records the decision |
| Timeout/cleanup visible; unknown or failed never success | Met for cleanup (`unknown` → INCOMPLETE, `failed` → REJECT); timeout paths are covered by FER tests, not this run |
| Deliberate egress/isolation test | Not in Stage A; belongs to Stage B |
| Reproducible run and evidence | Met: runner, raw bundle, manifest, decision record |
| Short PoC report | This document |

## 7. Limitations

- The workload is simulated by FER's fake provider; no real command, sandbox, network or provider is exercised.
- Provider isolation, egress enforcement, attestation and real cleanup remain unproven and unclaimed.
- The two DSH Sessions share one OS process and user; this is not an OS trust boundary and not protection from a compromised initiator.
- The validator is deterministic. It demonstrates binding and integrity checks, not LLM judgement or prompt-injection resistance.
- FER can fabricate internally consistent evidence. Stage A tests protocol and consistency, not a malicious FER.
- No signature, key distribution or third-party witness is part of Stage A.
- FER's lifecycle file is used as a cross-check for teardown claims; an attacker rewriting both the response and the lifecycle file consistently would not be detected by this check alone.
- The evidence reader opens each file without following a symlink, refuses a hardlink (`nlink != 1`), checks the opened descriptor's real path against the bundle, and reads no more than the size it checked plus one detection byte. A bundle root that is itself a symlink is refused; symlinked ancestors of the run directory are environmental and outside the bundle's control.
- A file that grows after the size check is detected by that extra byte and fails the entry; a file that shrinks fails the manifest digest.

## 8. Reproduction and tests

```bash
# Unit, tamper, context-separation tests (no FER checkout needed)
pnpm exec vitest run tests/fer-poc/stage-a.spec.ts

# Opt-in end-to-end against a fer-poc checkout
FER_POC_ROOT=../fer-poc pnpm exec vitest run tests/fer-poc/stage-a.spec.ts
```

The committed fixture is a real response from the fake provider. Timestamps and measured durations differ between runs; the validator does not compare them to local time, so a fresh response and the fixture both validate.

## 9. Follow-ups

- Stage B: a live execution path that demonstrates raw-TCP denial, DNS/HTTP(S) and metadata probes, and real cleanup evidence. It needs its own authorization and is not started.
- A stronger separation of the validator (separate process or host) if a later claim requires it.
- A real-model validator run, if the PoC grows into a claim about agent judgement rather than deterministic checks.
- Signatures or an external witness only if the evidence must survive a party other than the producer.

## 10. Stage B continuation: execution and isolation are separate outcomes

The live Stage B integration (PR #189) keeps the Stage A protocol and adds three explicit separations:

- **Request field binding.** The validator checks `request.executionId` and `request.taskId` against the host-owned Ticket in addition to the request digest. A rebound digest cannot make another execution identity pass.
- **Isolation is its own record.** `decision.isolation` carries `status` (`verified` | `unverified` | `failed`), the basis (`egress`, `teardown`) and per-destination checks. The workload's result is not an input. A broker-owned probe artifact is the only source; a workload-supplied probe is refused by the broker. Stage C cannot report `verified` because teardown is FER-reported, not attested. A reachable numeric-IP or metadata destination is a failed isolation check: the run is not evidence of network isolation, even when execution evidence is otherwise consistent.
- **Collection is its own record.** `decision.collection` carries `collected` / `none` / `failed` / `not_evaluated`. A completed workload whose artifact collection failed (`output_collection_failed` from FER) is INCOMPLETE with a failed collection stage and `claimed_completed` wording — never REJECT for the workload and never ACCEPT without the artifact. Re-running the workload is not a reconcile.

`decision.signedBy` is a required member with the Stage C value `null`; the decision carries the corresponding limitation, including that digests bind content, not authority.

The live E2B run of 2026-12-24 is recorded as execution evidence with `isolation: failed` (raw TCP to numeric IPs and the metadata endpoint observed); it is not a Stage B isolation acceptance.
