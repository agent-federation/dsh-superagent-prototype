# ADR: worker runtime boundary and remote execution backends

**Status:** proposed. Docs only; no implementation authorization, no deployment and no change to
the C-2/G3 gate.

**Context:** `dsh-superagent-prototype#35` is implementing the Worker-plane C-2/G3 runtime (local
rootless Docker under uid 1003, broker, `BROKER_FS`, per-Assignment container). In parallel,
`agent-federation/fer-poc` is building the M2b Sandcovery experiment: one remote sandbox,
create → exec → collect → typed terminate, with a finite evidence pack. Both are adjacent to
"remote workers", and without an explicit boundary they will be conflated.

## 1. Problem

“Run LLM workers in the cloud” mixes three different things:

1. **Worker session** — a long-lived DSH Worker that talks to an LLM, edits a workspace, uses a
   broker and returns commits/artifacts. It needs streaming, heartbeat, cancellation, credential
   injection, repo sync and a workspace.
2. **Isolated execution** — run one command and collect bounded artifacts. FER/Sandcovery M2b is
   this shape: one create, one exec, one collect, one terminate.
3. **Host confinement** — keep a Worker process from reaching DSH state/credentials on the same
   host. This is #35 C-2/G3, not FER.

Trying to express all three through one “provider” would either weaken C-2 or overstate what M2b
proves.

## 2. Decision

Use two narrow boundaries instead of one broad “runtime” abstraction:

| Boundary | Shape | Initial adapters |
| --- | --- | --- |
| **`WorkerRuntime`** | Long-lived Worker session: start, stream, cancel, heartbeat, workspace, credential broker, cleanup | host process (current), local rootless Docker C-2 (#35), cloud VM/session (future, separate design) |
| **`RemoteExecutionBackend`** | One-shot bounded task: create, exec, collect, terminate; no LLM credentials, no interactive session | FER/Sandcovery (M2b), later other providers |

Rules:

- **No silent fallback.** An Assignment declares the required runtime/backend capabilities; if the
  selected adapter cannot satisfy them, the Assignment fails closed. There is no host fallback for a
  remote-only Assignment and no remote fallback for a host-only one.
- **C-2 stays its own path.** #35 is not blocked on FER and does not reuse the FER protocol. The
  C-2 adapter is `WorkerRuntime: local-rootless-docker`; its evidence remains
  [the C-2 acceptance harness](../acceptance/issue-35-c2-acceptance-harness.md).
- **FER is additive.** M2b is integrated only as a `RemoteExecutionBackend` for non-interactive
  tasks. It is not a Worker session and not a substitute for C-2.
- **Cloud LLM workers are a separate future adapter.** They require a new design (session protocol,
  egress allowlist to the LLM, credential broker, workspace sync, quotas, reconciliation); M2b
  evidence does not authorize them.

The interface names are illustrative; the decision is the separation, not a frozen TypeScript
surface.

## 3. What M2b gives, and what it does not

| Property | M2b status |
| --- | --- |
| Remote one-shot command execution | **In scope**, one live evidence run |
| Bounded artifact transport with digests | **In scope**, caps and independent recomputation |
| Typed terminate: `destroyed`/`expired` vs 404/timeout/`destroying` | **In scope**, documented classification |
| Provider-reported cost/usage | **In scope**, labelled as estimate |
| Long-lived interactive session / streaming | **Not in scope** |
| LLM/GitHub/Telegram credentials in the sandbox | **Not in scope** (only a dedicated low-value Sandcovery key outside the sandbox) |
| Egress allowlist to an LLM provider | **Not in scope**; M2b uses `deny_all` |
| Workspace/repo persistence and push | **Not in scope**; only bounded artifacts |
| Isolation/attestation of the provider | **Not proven**; provider claims carry limitations |
| DSH acceptance or architecture-gate closure | **Not in scope** |

## 4. Integration sequence

| Phase | Work | Gate |
| --- | --- | --- |
| **P0** | Finish #35 C-2/G3 local worker runtime with the acceptance harness | AC-36, AC-43…AC-54 evidence |
| **P1** | Add a `RemoteExecutionBackend` adapter for FER/Sandcovery for non-interactive tasks (tests, builds, codegen) in the prototype | M2b evidence; no LLM credentials; `deny_all`; artifacts returned |
| **P2** | Design a cloud `WorkerRuntime` session adapter (streaming, workspace, broker, LLM egress allowlist, credential broker) | separate threat model + owner decision; not M2b |
| **P3** | Runtime selection by Assignment policy: host / local-docker / remote-fer / cloud-session | capability matrix + fail-closed tests |

P1 may reuse M2a/M2b protocol shapes, but the DSH adapter owns Assignment mapping, artifact landing
and evidence; FER remains outside the DSH runtime trust boundary.

## 5. Security boundaries

- A remote execution backend gets **no DSH state, management token, SSH agent, GitHub/Telegram
  credentials or LLM keys**. P1 is command-and-artifacts only.
- A cloud Worker session (P2) needs a credential broker and an explicit egress allowlist; `deny_all`
  cannot run an LLM worker. That is a new decision, not a config toggle.
- Provider isolation and egress enforcement remain **provider-reported**; neither C-2 nor M2b turns
  them into attested properties.
- C-2’s same-host threat model and the U16 main/plugin-process residual stay as recorded in #35;
  FER does not close them.

## 6. Consequences

Positive:

- #35 can ship without waiting for FER; FER can ship without pretending to be a Worker runtime.
- One evidence model per boundary; no “green C-2” claim from a remote sandbox.
- A future cloud session adapter has a named place, instead of being smuggled into a provider.

Negative / risks:

- Two abstractions to maintain; the boundary must stay minimal or it becomes a second platform.
- P1 artifact landing and failure mapping still need design in the prototype.
- P2 will expose gaps (streaming, egress, credentials, workspace) that M2b deliberately does not
  solve.

## 7. Open questions

1. What is the minimal `RemoteExecutionBackend` capability descriptor (artifact-only, no env,
   network denial, max bytes/TTL)?
2. How are FER artifacts landed into the Assignment workspace without creating a host path or
   executing untrusted bytes?
3. Which Assignment classes are eligible for P1 (tests/builds/codegen only, or also repo edits)?
4. For P2, what session transport should be used (reverse tunnel vs polling), and how should the
   credential broker, workspace sync and LLM egress allowlist work?
5. Who signs the P1/P2 evidence, and which #35 rows remain the Worker-plane gate?

## 8. Non-goals

No change to #35 revision 13, no M3/M4 in FER, no DSH integration claim from M2b, no scheduler,
retries, marketplace, multi-provider routing or production rollout. This ADR does not authorize
implementation of P1/P2; it records the boundary so the two tracks do not merge by accident.
