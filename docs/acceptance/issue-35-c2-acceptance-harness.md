# U16-C acceptance harness (C-2/G3)

**Status:** runner and the AC-46/AC-48..AC-52 rows implemented; no fleet-host run yet, so no
runtime pass is claimed. The normative source is U16-C implementation specification **revision 13**
in `agent-federation/dsh-superagent-prototype#35`; this document does not replace it.

**Scope:** AC-36 and AC-43…AC-54, the runtime-evidence rows that block the C-2/G3 gate. AC-31…AC-42
not listed here stay governed by their existing definitions in #35.

**Frozen inputs:** specification revision 13; `BROKER_FS` provisioning per the #35 comment
“BROKER_FS provisioned; U15 pin deferred”; O-C1…O-C7 selections recorded in the implementation GO.

## 1. Principles

1. **One row, one artifact.** Every AC produces its own raw output and a machine-readable verdict.
   A summary table is derived, never hand-written.
2. **No pass by inspection.** A row can be `PASS` only from a recorded command, exit code and
   predicate evaluation. A missing prerequisite is `BLOCKED`, never `PASS`.
3. **Fail closed.** A timeout, an unreadable cgroup, an ambiguous unit state or a missing mount is a
   failure for the row unless the AC explicitly defines it as the expected outcome.
4. **No production state.** The harness uses the disposable contour in
   `docs/runbooks/c2-disposable-contour.md`; it never writes to the live acceptance store, live
   tickets or the production state directory.
5. **Raw evidence is not appended to.** After a run, the evidence directory is marked read-only
   (`0400` files, `0500` directories) and a rerun creates a new `run-id`. This is a convenience
   guard, not tamper-proof immutability: the owner can restore write permissions with `chmod`.

## 2. Layout

```
docs/acceptance/
  issue-35-c2-acceptance-harness.md   this contract
  c2-acceptance.manifest.json         machine-readable rows (commands filled by implementation)
  evidence/<run-id>/                  raw logs + per-AC JSON + summary.json (gitignored)
```

The runner is `scripts/acceptance/run-c2.sh` (`scripts/acceptance/run-c2.mjs` plus the acceptance
CLI `scripts/acceptance/c2-cli.ts`). It reads the manifest, executes one row at a time, and writes:

- `evidence/<run-id>/<AC>.stdout.log`, `<AC>.stderr.log`;
- `evidence/<run-id>/<AC>.json` — the row result;
- `evidence/<run-id>/summary.json` — aggregate verdicts and the environment fingerprint.

The run is reproducible from `run-id`, manifest digest and host fingerprint; paths outside the
evidence root are not evidence.

## 3. Runner contract

```text
run-c2.sh [--manifest <path>] [--only AC-43[,AC-44...]] [--run-id <id>]
          [--evidence-dir <path>] [--keep-going]
```

- Exit `0` only when every selected row is `PASS`; `1` when any row is `FAIL`; `2` when any row is
  `BLOCKED` and none failed; `3` on a harness error.
- A row with `"command": null` is `BLOCKED` with reason `not-implemented`; it never silently skips.
- Each command runs with a per-row timeout, a scrubbed environment, and no interactive input.
- Predicates are evaluated in order after the command; the first false predicate fails the row and is
  recorded with its expected and actual values.
- The runner never mutates the repository or the disposable contour's configuration; cleanup
  commands belong to the row's own `cleanup` field and run even on failure.

## 4. Row result schema

```json
{
  "ac": "AC-43",
  "status": "PASS | FAIL | BLOCKED",
  "reason": "predicate-failed | timeout | not-implemented | prerequisite-missing | harness-error",
  "startedAt": "2026-12-22T12:00:00Z",
  "finishedAt": "2026-12-22T12:00:04Z",
  "command": "…",
  "exitCode": 0,
  "predicates": [
    { "expr": ".outcome == \"resource_budget_exhausted\"", "expected": true, "actual": true, "ok": true }
  ],
  "artifacts": ["AC-43.stdout.log", "AC-43.stderr.log"],
  "notes": "…"
}
```

Every result also carries the host fingerprint from the runner: `hostname`, `uname -r`, cgroup
version, rootless Docker version, `BROKER_FS` device and `statfs` values, image digest, and the
specification revision.

## 5. Acceptance rows

The predicates below are the minimum. The implementation may add checks but must not weaken these.
The `negativeControls` arrays in `c2-acceptance.manifest.json` are canonical; the table repeats
them verbatim so a review sees the same set in both files.

| AC | What the specification requires | Harness scenario | Pass predicate (machine-checkable) | Negative / edge control |
| --- | --- | --- | --- | --- |
| **AC-36** | Real rootless container: `SO_PEERCRED` and cgroup identity; a process inside the Assignment container is accepted, a host process and another container are refused; forged `pid`/`uid` fields are ignored; raw output attached | Start the real U15 image container for one Assignment; connect the broker from (a) inside the container, (b) the host, (c) a second container; send a forged `pid`/`uid` payload from each | Inside: accepted with the container's uid/cgroup. Host and second container: refused with `identity_mismatch`. Forged fields: the decision equals the real peer identity | host process refused; second container refused; forged pid/uid ignored; missing cgroup refused |
| **AC-43** | Capacity and overcommit fail closed: low `MemAvailable` or low disk refuses with `resource_budget_exhausted` before any Git spawn; filling reservations refuses the next operation; equality refuses; no unconfirmed kill; operation record still writable | Inject low memory/disk with the test hook, then fill reservations to the budget; attempt one more operation; compare equality and one block below | Refusal reasons are `resource_budget_exhausted`; zero Git children (`pgrep` empty); no temp repo; operation record written where the AC allows it | equality refuses; one block below admits; zero Git children on refusal; record writable after refusal |
| **AC-44** | Capability delivery and mount layout: `/run/dsh-broker` contains only `broker.sock`; `/run/dsh-git` only `origin.git`; `work/`, `operations/`, `quarantine/` invisible; `/tmp/dsh-capability` is root-owned `0400` and `/run` is not writable; no capability bytes in argv/env/inspect/logs; mounts are read-only from the expected sources | Inside the real container inspect the mounts and the capability file; try to create a file under `/run`; dump env/argv; inspect Docker config, labels, logs | Exact mount set; only the socket/mirror visible; capability exists `0400` root; `/run` write denied; no capability bytes in any inspected surface | extra mount refused; writable mount refused; missing capability fails closed; second capability write fails; capability absent from argv/env/inspect/logs |
| **AC-45** | Gate before every host Git spawn: mocked/corrupted `systemd-run` properties are detected; all `git bundle list-heads`, fetch/index-pack and push runs are in a named scope with verified limits; `RLIMIT_FSIZE` is `268435456`; a mismatch prevents any Git execution | Mock `systemd-run` to ignore/corrupt one property; run a bundle operation; spy on every host Git spawn; read `/proc/<gate>/limits` at gate stage | No Git execution on mismatch; every spawn has the expected scope name and limits; `Max file size` is 268435456 blocks/bytes as defined; side-effect marker untouched | mocked systemd-run property mismatch blocks all Git; orphan scope killed at startup; unrelated unit untouched |
| **AC-46** | Peak aggregate temp-dir bytes on a full thin-bundle pipeline: ≤338 MiB (≤384 MiB reservation); only `.pack`/`.idx`/small metadata; incoming bundle gone before push; over-limit pack refused with `EFBIG`, no push, no leftovers; leader-exits-child-alive keeps reservations | Stream a thin bundle whose prerequisite is only in the mirror; sample `du` continuously from stream start through cleanup; force an over-limit pack; run the leader/child scope test | Peak ≤338 MiB; file set matches; bundle absent before push; over-limit → `EFBIG`/refusal; child-alive → reservation charged, temp retained, quarantine; after child ends → released and removed | over-limit pack refused with EFBIG; leader-exits-child-alive keeps reservations; restart while child alive does not delete or unblock |
| **AC-47** | systemd user bus under uid 1003: broker with `XDG_RUNTIME_DIR`/`DBUS_SESSION_BUS_ADDRESS` removed still creates the scope explicitly; missing/unreadable bus fails closed; `MemoryMax=1 GiB`; one operation per Assignment; orphan scopes swept at startup | Unset both variables in the broker environment; run an operation; repeat with a missing/unreadable bus; inspect the unit properties | Scope created with explicit bus env; `MemoryMax=1 GiB`, `RuntimeMaxSec` as specified; second concurrent operation refused; missing bus → fail closed, no Git | missing user bus fails closed; second concurrent operation refused; dead broker scope swept at startup |
| **AC-48** | Object caps: with a test cap (e.g. 5), a 6-object bundle is refused by the pre-import header check; no fetch/index-pack, no pack files, no push, audited; spoofed pack header refused by Git and audited; post-import `rev-list` re-check is authoritative | Build a 6-object bundle under a cap of 5; spoof the pack header; run a bundle with more trees/blobs than the cap | Pre-import refusal `bundle_too_many_objects`; zero host Git spawns; no pack/idx; audit row present; spoof → refusal; low cap > trees/blobs → refusal after counting, scope terminated | six objects under a test cap of five refused; spoofed pack header refused; low cap with more trees/blobs refused after counting |
| **AC-49** | Concurrent Assignments: one has imported a large pack and is paused before push; the second admission counts the first operation's retained reservation; if the budget cannot fit both, the second is refused before spawning Git; the first still completes and cleans up; failed cleanup keeps reservation/quarantine visible | Use the test hook to pause Assignment A after import; start Assignment B; inspect admission, disk usage and both final states | B refused with `resource_budget_exhausted` when the budget cannot fit; A completes and cleans; failed cleanup → reservation retained and quarantine visible | second admission counts retained reservation; failed cleanup keeps reservation and quarantine visible |
| **AC-50** | ENOSPC: operation-record create/update and quarantine rename fail closed; no false release while files exist; no deletion; degraded mode refuses new Git/sandbox starts; restart sweep finds leftovers by scanning work roots | Fill `BROKER_FS`; force ENOSPC on record create/update and on quarantine rename; restart the broker with a recordless leftover directory | Record/rename failures reported; reservation retained; directory not deleted; degraded mode refuses; sweep quarantines/reports without deletion | ENOSPC on record create; ENOSPC on record update; ENOSPC on quarantine rename; no deletion while reservation is charged |
| **AC-51** | Admission arithmetic: first-operation admission and next-operation refusal; equality refuses and one block below admits; uses mounted `statfs.bavail * bsize`, not image size; after refusal the record/cleanup state is writable | Configure/mock a 1.5 GiB FS with 2 live mirrors and 1 active operation; test equality and one block below; inspect `freeBytes` source | Equality → `resource_budget_exhausted`; one block below → admitted; `freeBytes` equals `bavail * bsize`; record writable after refusal | equality refuses; one block below admits; freeBytes uses bavail * bsize |
| **AC-52** | `BROKER_FS` provisioning: missing mount → broker refuses before container creation and never binds the underlying `/`; bind source on a different device → refused; sentinel on the mount visible to rootlesskit/dockerd, underlying path has none; uid/mode/statfs checks | Remove/rename the mount; bind a same-path directory on `/`; write a sentinel; run a container with the RO bind | `broker_fs_source_unattested` before container creation; device identity matches; sentinel visible in the container and absent on the underlying path; uid 1003/mode 0700/statfs match | missing mount refuses before container creation; underlying / path is never bound; wrong device or owner fails closed; sentinel absent on underlying path; mount present but not visible to dockerd fails closed |
| **AC-53** | Fail-closed termination: a process ignoring SIGTERM or a failed kill produces a refusal within the bounded timeout; partial stdout is never success; reservation is not released before termination is confirmed; cleanup after termination/quarantine | Start a test scope whose process ignores SIGTERM; force a kill failure; close stdout mid-stream; inspect reservation and cleanup | Refusal within the timeout; no success from partial output; reservation charged until leader gone + scope empty + unit inactive + temp removed; cleanup only after | SIGTERM-ignoring process bounded; kill failure never reports success; partial stdout is not success; reservation held until termination is confirmed |
| **AC-54** | Vanished vs unreadable cgroup matrix, normal cleanup and startup sweep: vanished + leader gone + unit inactive → empty/clean; vanished + active unit/leader → quarantine; unreadable existing cgroup → quarantine; non-empty/descendant → quarantine; `ENOTDIR` same rule; normal cleanup releases only when empty | Simulate each row by removing/renaming the scope directory, injecting `EACCES`/`EIO`, keeping a child alive, and making the path prefix a file; run both normal cleanup and the startup sweep | Each row produces the expected `released / quarantined` verdict with the reservation state; no deletion on quarantine; no release on unreadable/non-empty | vanished scope with leader gone and unit inactive releases; vanished scope with active unit quarantines; unreadable existing cgroup quarantines; non-empty or ENOTDIR behaves per the table; startup sweep applies the same rule |

**AC-46 measurement note.** AC-46 measures a sampled peak: a 10 ms timer plus one sample right
after every host Git invocation and at the `imported` stage, over a thin bundle of 5 × 12 MiB
(about 60 MiB, near the 64 MiB `MAX_BUNDLE_BYTES` cap). The post-import Git boundary captures the
moment the incoming bundle, the imported pack and its index all exist. This demonstrates the
sampled peak for this fixture and the absence of loose objects; it is not a formal upper bound for
arbitrary execution. The hard limits are the 64 MiB bundle cap and the 384 MiB per-operation disk
reservation, and the sampled peak is compared against the 338 MiB predicate.

## 6. Manifest

`c2-acceptance.manifest.json` is the machine-readable form. Each row has:

```json
{
  "id": "AC-43",
  "specRef": "#35 revision 13; AC-43",
  "requires": ["broker", "broker-fs", "test-hooks"],
  "command": null,
  "timeoutSeconds": 300,
  "predicates": [],
  "cleanup": null,
  "negativeControls": ["equality refuses", "one block below admits"]
}
```

A `null` command means **not implemented**: the runner reports `BLOCKED`. The implementation fills
the command, predicates and cleanup when the corresponding slice lands; changing a predicate needs a
review, not a silent edit during a run.

## 7. Current status

- Runner: **implemented** (`scripts/acceptance/run-c2.sh`, `scripts/acceptance/run-c2.mjs`,
  `scripts/acceptance/c2-cli.ts`, `scripts/acceptance/prepare.sh`). Predicate language, exit codes,
  BLOCKED handling, per-row timeout, cleanup and read-only evidence are covered by
  `tests/acceptance-runner.spec.ts`.
- Manifest rows **AC-43, AC-45, AC-46, AC-47, AC-48, AC-49, AC-50, AC-51, AC-52** have commands
  and predicates. They execute against the real broker, real Git and real systemd user scopes;
  AC-52 additionally requires rootless Docker, a provisioned `BROKER_FS` mount and the
  digest-pinned U15 image (`<image>@sha256:<64 hex>`; a mutable tag is refused), and reports
  `BLOCKED (prerequisite-missing)` until those are set.
- Rows **AC-36, AC-44, AC-53, AC-54** still have `command: null` and are reported `BLOCKED
  (not-implemented)`; they were not part of the fleet run below.
- **Fleet-host run `c2-2026-12-22-node26`** on the disposable contour under Node `v26.15.1`
  (manifest sha256 `987eed5729aa667086cf71d71862b25285d03aca45356df8d197e0214cd13df5`):
  **AC-46, AC-48, AC-49, AC-50, AC-51, AC-52 PASS** (118/118 predicates), runner exit 0.
  Evidence is kept on the fleet host at
  `/home/agent/.dsh-superagent-c2-acceptance/evidence/c2-2026-12-22-node26` (files `0400`, run
  directory `0500`), including the host fingerprint and the AC-52 image id/repo digest.
- AC-43, AC-45 and AC-47 were added after that fleet run. Locally, on the development host
  (uid 1001, Node `v26.15.1`), a run of AC-43, AC-45..AC-51 (AC-52 needs rootless Docker)
  passed with exit 0: AC-45 40/40 and AC-47 43/43 predicates. This is development evidence only,
  not fleet acceptance. AC-47's
  per-Assignment check pauses a real broker push after bundle import and calls the same
  `SandboxGit.fetch` the broker dispatches to (the peer helper relays one broker connection per
  Assignment at a time, so a second broker socket would queue behind the paused one).
- Provisioned: a separate 1.5 GiB `BROKER_FS` mount owned by uid 1003, mode `0700`; the
  production `BROKER_FS` was not used.
- U15 image: built and pinned by digest in the rootless Docker store of uid 1003 (the digest is
  recorded by the operator and intentionally not committed to the repository); required for
  AC-36/AC-44/AC-46/AC-52.
- The manifest is a contract, not evidence. A row may be cited as passed only together with its
  recorded command, exit code, predicate evaluation and raw evidence.

## 8. Non-goals

No scheduler, no multi-provider runtime, no production rollout authorization, no change to the
frozen v0.1 contract or to the accepted U16 main-process residual. A green harness does not close
#35; it supplies the missing evidence for the C-2/G3 gate.
