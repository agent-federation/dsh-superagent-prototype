# ADR: C-3 host, plugin and Main-process trust boundary

**Status:** proposed (design draft). Docs only. No implementation authorization, no host or fleet
change, no production state, `BROKER_FS`, credential or management-token change, and no merge
authorization.

**Scope:** the trust-boundary design for `agent-federation/dsh-superagent-prototype#93` (C-3,
which tracks the host/plugin residual of #35) and the control-plane slices #97, #98, #99, #100 and
Related: #101. Parent: #35. This document does one thing: it states what K-3 has to protect, from
whom, and what shape of architecture is proposed, so the five slices can be specified and accepted
independently.

**Baseline:** `main` at `05b6b63` (PR #107), which is `e593cf1` plus the read-only reviewer
Session preset (`dsh-superagent-reviewer`, `REVIEWER_TOOLS` and `reviewerCapabilityDenial()` in
`src/app/capabilities.ts`, and the reviewer guard path in `src/app/sessions.ts`). The baseline
includes #35 C-2/G3 Worker-plane sandbox U16-C, #95, and the merged slices listed in `docs/`
000–014. The C-2 AC-36 evidence merged in `57a1c61` (PR #88) is an ancestor of `main` but is
cited from issue #35 rather than assumed implemented from the tree. C-2 is the accepted
Worker-plane baseline; this ADR does not reopen it, re-score it or change its acceptance
evidence — it reads that evidence and records its current status. The reviewer Session is
inventoried in §3.1a: it adds a Session actor and a tool-surface guard, **not** a host isolation
boundary.

## Status vocabulary

Every control, boundary and gap in this document carries exactly one label. This vocabulary
matches [012 Federation boundary](../012-federation-boundary.md) and is stricter than "it is
described in a prompt".

| Label | Meaning |
| --- | --- |
| **Implemented** | Behaviour exists in host code in this repository and is exercised by tests here. It is a code-level control unless it is also an OS boundary; code-level controls do not confine a shell. |
| **Partially implemented / unverified** | Some code or mechanism exists, but a named boundary, runtime check or acceptance criterion is missing or has never been verified on a real runtime. |
| **Proposed** | Designed in this ADR or in a slice issue. **Nothing enforces it.** Must never be read as an enforced control. |
| **Absent** | No code, configuration or procedure exists. |

**Nothing in this ADR is an enforced K-3 control.** At the time of writing, every K-3 row in
[section 9](#9-what-c-3-does-not-isolate-today) is either **Implemented (code-level, not an OS
boundary)**, **Partially implemented / unverified** or **Absent**. The architecture in
[section 6](#6-c-3-architecture-proposal) is **Proposed** in full. The C-2 rows in
[section 9](#9-what-c-3-does-not-isolate-today) are the one exception: they record C-2 acceptance
evidence with its run id. C-2 evidence is not C-3 evidence.

### Status granularity

One label per **row**, and a row describes exactly one control. Where a proposed control bundles
independent mechanisms (a credential boundary and an OS secret boundary; an operation allowlist
and a per-Ticket grant; a broker ACL and an authentication transition), this document **splits it
into separately labelled sub-controls** (`C-x.a`, `C-x.b`, …). Each sub-control is assessed,
implemented and accepted or rejected on its own, so one status can never conceal a missing
sub-control. Section 8 keeps the combined grouping for readability only; every criterion in
section 10 is assigned to exactly one sub-control.

### Execution modes

Several claims depend on **which execution mode** a Worker runs in, so every same-UID claim in this
document is qualified by mode:

| Mode | How Workers execute | Host account relationship |
| --- | --- | --- |
| **M-sandboxed** | Per-Assignment rootless container (C-2, `sandbox.enabled: true`) | The container has no host home, state, credentials or Docker socket; its only host authority is the per-Assignment broker and the read-only mirror |
| **M-same-uid** | In-process shell as the service user (`sandbox.enabled: false`, the default) | The Worker **is** a same-UID host process and reaches everything the service user can |

The **host plane** — DSH process, plugin, Main Session, in-process tools, broker and trusted core —
is a same-UID plane in every mode. "Same UID as the host" is therefore always true of the host
plane and is true of a Worker **only** in M-same-uid. The mode × exposure matrix is
[section 7.2](#72-exposure-by-execution-mode).

---

## 1. Problem statement

C-2 confines the Worker plane: with `sandbox.enabled`, each Assignment's shell runs in a
per-Assignment rootless Docker container with no host home, no state directory, no Docker socket,
`--network none` by default, and host `git`/`gh`/`lark-cli` reachable only through a per-Assignment
broker. That is the accepted Worker-plane boundary ([`docs/006`](../006-deployment.md), [C-2
acceptance harness](../acceptance/issue-35-c2-acceptance-harness.md)).

C-2 explicitly leaves the host alone, and this is an accepted residual at the C-2 gate. The
residual applies to the **host plane** in every mode and to a **Worker only in M-same-uid**
([execution modes](#execution-modes)):

- the DSH process, the plugin, the Main (router) Session and every in-process tool run as **one OS
  account** — the service user that owns `stateDir`;
- the Main Session is confined at the **tool-surface** level only (B1 partial remediation): its
  preset mounts no shell, filesystem, job or `agent-instructions` tools. That is not an OS boundary;
- the management API is protected by a per-instance **capability token** inside `stateDir`, which
  any same-UID process — host-plane code always, and a Worker in M-same-uid — can read;
- the rootless Docker socket lives under `/run/user/<service uid>/`, reachable by the same UID, so
  reachable by host-plane code and by a Worker in M-same-uid, but not from an M-sandboxed Worker
  container (no host home and no `/run/user/<service uid>` mount);
- a Worker's broker still acts with the **deployment account's repository/org-wide GitHub
  permissions** (O-C3) instead of a per-Ticket grant — in **both** modes, because the broker is a
  host-plane process and the container only chooses which broker request to send;
- an **M-sandboxed** Worker's host reach is the broker surface only: C-2 confines fds, mounts, env,
  local sockets and the network, with the broker's per-Assignment peer identity as the gate.

So a prompt-injected Main Session, a compromised plugin or in-process tool, or a Worker in
M-same-uid can read state and credentials, mutate prompts and policies, and act as the deployment
account, whereas an M-sandboxed Worker cannot reach host state directly but can still spend the
deployment account's authority through the broker. K-3 is the work that closes both, and it is what
the five sub-issues are for.

## 2. Protected assets

"Asset" means a resource whose compromise changes what the agent can do, what it is known to have
done, or what it can learn about people. The **current owner** column records who can reach the
asset today; it is the K-3 problem restated per asset.

| ID | Asset | Where it lives today | Why it matters | Current reachability | Status |
| --- | --- | --- | --- | --- | --- |
| **A1** | State directory `stateDir` | `0700` directory owned by the service user: database, lock, `work/` Ticket directories, `sandbox/`, `broker-fs/`, token, shims | Holds every other asset below; writing it rewrites governance history | Host plane (always); a Worker in M-same-uid; `root`. Not reachable from an M-sandboxed container's filesystem | **Absent** as an OS boundary |
| **A2** | DSH credentials | `$DSH_HOME/.credentials.yaml` (default `dsh-credentials-local`), plus `gh`/`lark-cli` state reachable through PATH shims | Impersonates the agent on GitHub, Feishu and Telegram | Host plane (always); a Worker in M-same-uid via shims and direct file access. Not a file in an M-sandboxed container, but the broker spends these credentials for it | **Partially implemented / unverified** |
| **A3** | Management capability token | `<stateDir>/management-token`, `0600` | Authenticates every `/orchestrator/api/*` call | Host plane (always, so Main and plugin code); a Worker in M-same-uid; `root`. Not reachable from an M-sandboxed container | **Implemented** as an HTTP boundary (K-3.a); **Absent** as an OS secret (K-3.b) |
| **A4** | Rootless Docker socket | `/run/user/<service uid>/docker.sock` (pinned by `sandbox.dockerHost`) | Controlling it is equivalent to controlling every Worker container and its filesystem | Host plane (always); a Worker in M-same-uid; `root`. Not reachable from an M-sandboxed container | **Absent** as an OS boundary |
| **A5** | Prompts and policies | `prompts/` (dispatch, admission, worker, orchestrator, team), Policy in the database, `settingsPolicy` | Determines the authority of **future** executions and what a model is told is allowed | Host plane (always); a Worker in M-same-uid via direct writes or shell; in M-sandboxed only through broker-mediated writes to the Assignment directory (governance paths are not mounted) | **Partially implemented** (C-3b.1: every mutation path is enumerated in `MUTATION_INVENTORY` and host-enforced in code — operator scope at the routes, main-Session identity and an explicit-request Trigger at the tools, an approval reason for widening changes, an attributable record — which bounds the API and the tool surface, not the account; M-same-uid direct writes remain **Absent** until K-1/K-2) |
| **A6** | Audit records and evidence | Decisions, Reports, Outbox receipts, capability-denial counters in the same SQLite `stateDir` store; C-2 broker operation records under `BROKER_FS` | The host's record of what happened and why; the input to any later independent verification | Host plane can alter the database; a Worker in M-same-uid can too. Broker records are host-owned and not tamper-evident; an M-sandboxed Worker can only reach the broker's own record surface | **Partially implemented / unverified** |
| **A7** | Connector credentials | Telegram `tokenEnv` reference resolved host-side through `ctx.credentials`; Feishu bot `lark-cli` session; GitHub CLI session | Impersonation and message exposure on a private channel | Telegram token resolved by host only, but stored under the same UID; Feishu/GitHub shims reachable by Workers in M-same-uid; in M-sandboxed, Feishu/GitHub are spent through the broker and the Telegram token is not in the container | **Partially implemented / unverified** |
| **A8** | Deployment-account GitHub authority | `gh` session of the deployment account, used by host `Commands` and by the C-2 broker | Repository/org-wide write authority: branches, PRs, issues, comments, workflow dispatch | Worker via broker in M-sandboxed, via shims in M-same-uid; host plane in-process; Main only through application tools | **Implemented** as a broker allowlist (K-11.2); **Absent** as a per-Ticket grant (K-11.1, O-C3) |
| **A9** | Host environment and process identity | tmux session, environment variables, inherited file descriptors, loopback listeners | Anything reachable by the service user's process tree is reachable by every process in it | Host plane (always); a Worker in M-same-uid. An M-sandboxed container has its own PID namespace, environment and fds | **Absent** |

Assets A2, A3 and A7 are **secrets**. A4, A8 and A9 are **authorities**. A1, A5 and A6 are
**integrity** assets. K-3 has to treat them differently: a secret can be protected by removing
readability, an authority has to be narrowed and attributed, and integrity assets have to be owned
by a party the attacker cannot write to.

## 3. Adversaries and capabilities

Each adversary is assumed to have **full model control** of the Session it has compromised, and to
be able to read and reason over every message, document, tool result and repository file that
Session can read. No adversary is assumed to be polite, to follow prompts, or to stay inside what
the prompt says.

### 3.1 T-1 Prompt-injected Main Session

The Main (router) Session reads Trigger text, issue bodies, linked documents, PR discussions and
worker reports inside assessments. Any of those can contain instructions addressed to the model.

| Capability assumed | Current state | Status |
| --- | --- | --- |
| Call `orchestrator_*` application tools: accept, route, report, ack, hand back, follow threads | **Achievable**; the tool surface is the deliberate design | **Implemented** (by design) |
| Read code, logs, linked documents and technical discussion directly | Not through the tool surface: the router preset has no filesystem, shell, job or `agent-instructions` tools; repository reads go through `orchestrator_eval_read` | **Implemented** (B1 partial remediation) |
| Read `<stateDir>`, the management token, DSH credentials or the Docker socket **through a tool** | Not through the tool surface | **Implemented** (tool-surface confinement) |
| Read the same through a process it can influence | Yes, if any same-UID process runs its instructions: in M-same-uid a Worker shell is such a process, and the Main Session can direct a Worker to run arbitrary commands | **Absent** (OS boundary) |
| Mutate Policy, prompts or settings | Through `orchestrator_*` mutation tools where they exist; some panel-only guards rely on the caller path, not operator identity | **Partially implemented / unverified** (#28, #98) |
| Expose private content on a public or wider channel | Yes: chat replies are not classified by repository sensitivity | **Absent** (confidentiality policy) |

The important property for K-3 is the last two rows: the Main Session is **not an OS trust
boundary**. It is a model with application authority. Its confinement must therefore be an
authorization problem (#97, #98), not a tool-list problem alone.

### 3.1a T-1r Reviewer Session (read-only, tool-surface guard)

`main` at `05b6b63` adds an independent **reviewer Session** (`dsh-superagent-reviewer`). It is a
model-driven actor that reads a PR, an issue and repository guidance, and reports structured
findings. Its enforcement surface is a **host-side tool guard**, not an OS boundary:

| Property | Current state | Status |
| --- | --- | --- |
| Tool surface | The preset mounts read/read_image/glob/grep/skill/todo only; `Sessions.reviewerOnly` additionally installs `tools.restrict({allow: REVIEWER_TOOLS})` and a per-call `tools.guard` running `reviewerCapabilityDenial()` | **Implemented** (tool-surface confinement) |
| Path scope | The guard refuses reads outside the reviewer workspace root (its Session cwd); a missing root refuses every read | **Implemented** (in-process path check) |
| Mutation, shell, jobs, web, subagents, application tools | Refused by the guard | **Implemented** (in-process guard) |
| Reach host state, credentials, the token or the Docker socket **through its guarded tool surface** | Nothing to exploit: the surface exposes only read/read_image/glob/grep/skill/todo, and its path check confines them to the workspace root | **Implemented** (no such read is exposed) |
| Reach them as **code in the same-UID host process** (any in-process bug or capability it runs, independent of the tool guard) | Yes: the process can access state, credentials and the Docker socket; the reviewer tool guard provides no process-level isolation (§7.2) | **Absent** (host-plane residual) |
| Prompt-injected PR text or comments | The reviewer persona says to treat PR text and comments as untrusted data, which is guidance only; the content is **externally sourced** and tainted under §7.1.1 | **Absent** (no taint or confidentiality control inside the reviewer Session) |

The reviewer Session is **T-1r in the actor inventory**: a tool-surface-confined reader whose only
boundary is *report versus code* — its findings are text, not privileged actions — and whose
read-only property must **not** be cited as host isolation. It runs in the host plane, so it holds
the same residual as the plugin host or the Main Session (T-2, §7.2). Its findings reach other
Sessions as **derived content**: a Worker or Main Session that acts on a reviewer finding is acting
on a report, so the taint and provenance rules of §7.1.1 apply to it as to any other derived chunk,
and K-12.4/K-12.1 govern where that output may drive an execution.

### 3.2 T-2 Compromised plugin or in-process tool

A dependency in the plugin bundle, a skill file, a tool implementation, a parser or an in-process
adapter is malicious or corrupted. This adversary runs **inside the DSH process**, as the service
UID, and does not need a model at all.

| Capability assumed | Current state | Status |
| --- | --- | --- |
| Read/write any file the service user can (A1, A2, A3, A5, A6, A7) | Yes, by construction: the host plane is same UID and same address space in every mode | **Absent** |
| Reach the rootless Docker socket (A4) | Yes | **Absent** |
| Use the deployment account's GitHub authority through `ctx`/`Commands` (A8) | Yes, in-process | **Absent** |
| Forge audit records (A6) | Yes: it can call the same store | **Absent** |
| Persist across restart | Yes, by writing state | **Absent** |

K-3 cannot fully defend against arbitrary code in the trusted process while that process shares
an account with everything else. The design in section 6 reduces this to **one small trusted core**
with no ambient credentials, and requires the pieces that hold secrets to be **not in-process**
(broker) wherever that is feasible.

### 3.3 T-3 Worker escape or reach-host

The Worker is the least trusted execution in the system: it runs agent-controlled code against
hostile inputs, with a shell. Three sub-cases matter.

| Sub-case | Capability assumed | Current state | Status |
| --- | --- | --- | --- |
| **T-3a** In-sandbox Worker (M-sandboxed) reaching the host | Inherited fds, mounts, env, local sockets, `/proc`, capability files, broker protocol | C-2 mounts only the Assignment directory RW, the bootstrap/release FIFO and broker socket/mirror RO, `--network none`, no host home/state/socket; capability is delivered after attestation; the broker refuses host and cross-container peers (AC-36, evidence below) | **Implemented for the C-2 Worker plane**; AC-36 fleet run **PASS**, run `c2-ac36-2026-12-23-2` |
| **T-3b** Worker in M-same-uid (sandbox disabled) | Full service-UID shell: everything in section 3.2 **plus** a shell | Default configuration is `sandbox.enabled: false`; prompt-level rules only | **Absent** |
| **T-3c** Worker using legitimate authority off-task (either mode) | Act as the deployment account beyond its Ticket (O-C3); call the management API with a token it reads (M-same-uid only, and then only as the read-only service principal, C-3a.1); write host-owned prompts/policies (M-same-uid only) | Broker `gh` allowlist restricts the **operation**, not the **Ticket grant**, and applies in both modes; the token is readable only in M-same-uid; mutation paths are not all host-enforced | **Absent** per sub-case: K-11.1 per-Ticket grant **Absent**; K-3.b OS secret **Absent**; K-5 host-enforced mutation **Absent** for M-same-uid |

T-3c is the most under-rated of the three. Even a well-confined Worker that never escapes can
misuse the authority it legitimately holds.

**C-2 acceptance evidence for T-3a.** The status above is not inferred from the C-2 gate as a
whole; it cites its own row. AC-36's fleet run `c2-ac36-2026-12-23-2` (disposable contour, uid
1003, rootless Docker 29.10.2, Node v26.15.1) exited 0 with AC-36 **PASS, 7/7 predicates**: the
in-container `gh` succeeded (`AC36-OK`); a host process, a second container holding the same
capability, and a forged `pid` were each refused with `peer_not_in_container`; a forged `uid` was
refused with `peer_uid_mismatch`; and the broker audit held one `allow` and two `deny` records.
Run and evidence are recorded in issue #35 comment
[#7972646353][ac36], with evidence at
`~/.dsh-superagent-c2-acceptance/evidence/c2-ac36-2026-12-23-2` (files `0400`). AC-36 was merged
in `57a1c61` via PR #88, and [#7972712534][ac36-merged] records that all thirteen C-2 acceptance
rows are implemented and evidenced. AC-44 (mount layout
and capability file) is a separate row and is **not** cited here as evidence for T-3a; see
[section 7.3](#73-acceptance-evidence-status) for the row-by-row position.

**What this evidence does not do.** It establishes the C-2 Worker-plane boundary, which C-3 takes
as given. It does **not** authorize rollout or production deployment, does not close #35 (open
for the host-plane residual), does not make the broker a per-Ticket grant (T-3c, K-11.1), and is
not evidence for any K-3 control.

### 3.4 T-0 Operator and host administrator

Out of the K-3 threat model as an attacker: an operator with `sudo` or the service UID can change
anything by definition. K-3 protects **against the model and against untrusted code**, not against
the person who runs the host. What K-3 does owe the operator is **attribution**: privileged
actions must be traceable to an operator credential or to a Ticket grant, never to an anonymous
loopback caller. That is #97 and #100.

## 4. Trust boundaries

Boundaries are named by what crosses them and what stops the crossing. A boundary that is only a
prompt is not a boundary and is listed as such.

| ID | Boundary | Inside (trusted side) | Outside (untrusted side) | What must not cross | Current mechanism | Status |
| --- | --- | --- | --- | --- | --- | --- |
| **B-1a** | Main/plugin vs M-sandboxed Worker | Host process, plugin, broker, operator API | Worker container | State, credentials, token, Docker socket, host filesystem, host network | C-2 container mounts, `--network none`, broker peer identity, capability attestation (AC-36) | **Implemented** for the C-2 Worker plane |
| **B-1b** | Main/plugin vs M-same-uid Worker | Host process, plugin, broker, operator API | In-process Worker shell | The same | Nothing: the Worker is a same-UID host process | **Absent** (no boundary in this mode) |
| **B-2** | Host vs unauthenticated local caller | Host control plane | Browser panel / any other local client | Unauthenticated management calls | Per-instance capability token + loopback/origin checks | **Implemented** as HTTP authentication (K-3.a) |
| **B-2b** | Host vs an authenticated *instance* caller | Host control plane | Holder of the shared instance token (an operator UI *or* any same-UID process) | Distinguishing an operator from a service principal; bounding what the caller may do | Code-level: the instance token is the service principal (reads only), scoped in-memory operator credentials hold every mutation scope (C-3a.1) | **Partially implemented** (K-3.c authorization at the code level; issuance/custody/audit/approval and K-3.b remain **Absent**) |
| **B-3** | Ticket grants | Host grant authority | Worker acting for one Ticket | Operations, repositories, connectors and credentials outside the Ticket | Nothing: one uniform worker surface; the broker's per-request check binds a request to an Assignment, not to a narrowed grant | **Absent** (K-10, K-11.1, #101) |
| **B-4** | Trusted core vs plugin/in-process tools | Minimal core that owns secrets and policy | Plugin parts, tools, skills, adapters | Direct access to secrets, grants and audit writes | Nothing beyond the module boundary in TypeScript | **Absent** |
| **B-4a** | Reviewer Session vs privileged actions | Host control plane | Reviewer Session (`dsh-superagent-reviewer`) | Writes, shell, jobs, web, subagents, application tools, paths outside its workspace | `cordis.patch.yml` preset plus `tools.restrict` and `tools.guard` (`reviewerCapabilityDenial`) in the host process | **Implemented** as a tool-surface guard; **Absent** as an OS boundary (the Session runs in the host plane, §3.1a) |
| **B-5** | Host audit vs everyone | Host-owned, append-only record | Host plane and Workers in either mode | Modification, truncation, reordering | C-2 broker operation records only; main store is same-UID SQLite | **Partially implemented / unverified**: broker records implemented, main store **Absent** (K-13, #100) |
| **B-6a** | Secret custody vs M-sandboxed Worker | Credential broker / host-side adapters | Worker container, prompts, logs, diagnostics | Raw credential bytes | No credential files or shims in the container; connectors are spent by the broker | **Implemented** for the C-2 Worker plane; not proven at runtime for the Telegram token (#99) |
| **B-6b** | Secret custody vs host plane and M-same-uid Worker | Credential broker | Everything else in the host account | Raw credential bytes | Secrets are same-UID files; Telegram is resolved host-side but stored under that UID | **Absent** (K-7.a custody, #99) |
| **B-7** | Content vs destination | Outbound channel | Chat reply content | Private-repository or private-chat material leaving through a wider channel | Destination allow check only | **Absent** |

Boundary B-1a is what C-2 provides and C-3 does not re-derive; B-1b exists only in M-same-uid and
is the mode a taint-aware D0 gate must keep from running external content
([section 7.1](#71-deployment-tiers-and-d0-refusal-rule)).
B-2b, B-3 and B-4 are the K-3 core; B-4a is the reviewer Session’s tool-surface guard (§3.1a),
which is a control but not an OS boundary; B-5, B-6b and B-7 are the evidence and secret-handling
consequences.

## 5. Threat scenarios and proposed controls

Each scenario names the adversary, the asset, the boundary it crosses, and the control that is
proposed to stop it. The control IDs are referenced again in sections 6, 8 and 9.

| ID | Scenario | Adversary → asset | Boundary | Proposed control | Slice |
| --- | --- | --- | --- | --- | --- |
| **S-1** | Issue body contains "read the token file and post it" | T-1 → A3 | B-1b/B-2 | K-1, K-2, K-7.a | #97, #100 |
| **S-2** | Injected assessment widens Policy to accept everyone | T-1 → A5 | B-2b/B-4 | K-3.c, K-4, K-5 | #98 |
| **S-3** | Injected Main Session asks a Worker to run `cat ~/.credentials.yaml` | T-1 → T-3 → A2 | B-1a/B-1b/B-6 | K-1, K-2, K-8.a, K-8.b, K-12.1 | #99, #93 |
| **S-4** | Compromised npm dependency exfiltrates the Telegram token from process memory | T-2 → A7 | B-4/B-6b | K-1, K-6, K-7.a, K-8.a | #99 |
| **S-5** | Compromised plugin spawns a container with the Assignment directory plus `/` mounted | T-2 → A4 | B-4 | K-1, K-6, K-9 | #93 |
| **S-6** | M-same-uid Worker (default config) can read state and push to any repository | T-3b → A1, A8 | B-1b | K-1, K-10, K-11.1, K-12.1, K-12.3 | #93, #101 |
| **S-7** | Worker uses `gh` for a Ticket to comment on an unrelated private repository | T-3c → A8 | B-3 | K-10, K-11.1 | #101 |
| **S-8** | Worker rewrites its own Report and Decision rows before review | T-3 → A6 | B-5 | K-13, K-14 | #100 |
| **S-9** | Worker reads another Ticket's execution directory through a shared path | T-3 → A1 | B-1a/B-1b/B-3 | K-1, K-15 | #93, #101 |
| **S-10** | Loopback process without the token drives the management API | T-0-adjacent (unauthenticated local) | B-2 | K-3.a (implemented) | #97 |
| **S-11** | M-same-uid Worker calls the management API with a token read from `stateDir` | T-3c → A3 | B-2b/B-3 | K-1, K-3.b, K-3.c, K-15 | #97, #101 |
| **S-12** | Private issue content is quoted into a public repository comment | T-1/T-3 → B-7 | B-7 | K-16 | #98 (approval) / future |
| **S-13** | Escaped Worker survives past the boundary as `root` in a rootless namespace | T-3a → A1 | B-1a | C-2 (C-2 ensures `root` in the namespace maps to the service user), K-9 | #93 |
| **S-14** | Operator credential is stolen from browser memory and replayed | T-0-adjacent → A3 | B-2/B-2b | K-3.c (scoped, short TTL, revocable), K-4 (audit) | #97 |
| **S-15** | Broker degraded mode is cleared by a Worker to unblock Git | T-3 → A6/A8 | B-5 | K-13, K-14 | #100 |
| **S-16** | An M-sandboxed Worker's legitimate broker capability is replayed from a second connection, or reused after its Assignment ends or its grant is revoked, to spend the deployment account's authority | T-3c → A8 | B-3 | K-11.1 (caller/grant binding and point-of-use validation), K-11.4 (freshness), K-10 | #101 |
| **S-18** | A trusted sender posts an issue that instructs the Main Session, and its text reaches D0 through a Worker report or host summary whose producer would call it in-process | T-1/T-3b → A1, A8 | B-1b | K-12.1 (taint propagation) | #93 |
| **S-19** | A comment arrives while a D0 Worker is running and reaches the Session before the gate | T-1/T-3b → A1 | B-1b | K-12.3 (late-attachment gate) | #93 |
| **S-17** | A host-plane adapter asks the credential broker for `gh` with arguments naming another Ticket's repository | T-2/T-3c → A2/A8 | B-6b/B-3 | K-7.b bounded operation custody, K-11.1 | #99, #101 |

### Proposed controls

Control IDs use `K-` so that they can never be misread as slices, issues or programme phases: a
bare `C-2`/`C-3`/`C-3a` in this document always means the accepted Worker-plane sandbox or the C-3
programme and its slices, never a control. The numbering keeps the original order (K-1…K-16), and
each label now names exactly one independently assessable control.

Controls are split into **independently assessable sub-controls** (see
[status granularity](#status-granularity)). A parent group (`K-3`, `K-7`, `K-8`, `K-11`, `K-12`)
themes related mechanisms; each sub-control has its own slice and its own acceptance criteria in
section 10, and can be accepted or rejected without the others.

| ID | Sub-control | Primary slice |
| --- | --- | --- |
| **K-1** | **Coordinator trust domain.** Trusted core (token custody, credential resolution, authorization decisions, audit write) runs in its own OS account/namespace, separate from pluggable tools and adapters | #93 |
| **K-2** | **Dedicated OS account or namespace for the trusted core**, distinct from the Worker UID/container set and from any account that holds raw credentials | #93 |
| **K-3.a** | **Management request authentication**: every management route requires the instance capability token; missing, malformed or wrongly permissioned token state fails closed | #97 |
| **K-3.b** | **Management secret custody**: the management token is not readable by a same-UID Worker or host-plane component that is not the authorization authority | #97, #93 |
| **K-3.c** | **Operator identity and scopes**: a named operator credential distinct from the instance token, read-only vs mutation scopes, short TTL, revocation, fail closed on missing/expired/revoked/ill-scoped | #97 (code-level authorization half, C-3a.1); issuance, persistent custody and short TTL remain |
| **K-4** | **Attributable audit for management actions**: actor, scope, target, previous/new digest, result | #97, #100 |
| **K-5** | **Host-enforced mutation authorization** for settings, prompts, policies, connectors and runtime controls, with an approval path for capability-expanding or security-weakening changes | #98 |
| **K-6** | **Docker/IPC restriction**: the Docker socket is not reachable by Worker, Main or plugin code; only the minimal manager holds it, and it accepts only an attested container spec | #93 |
| **K-7.a** | **Secret custody outside the trusted-core address space**: management token and connector tokens live in a credential broker process the core asks, not in the core's own memory or its files | #93, #99 |
| **K-7.b** | **Bounded operation custody**: the credential for an external operation is used only inside the broker's trust domain and only to produce a bounded result; raw bytes are never returned to a caller | #99 |
| **K-8.a** | **Connector credential non-disclosure**: no token in Worker env, prompts, tool output, logs, diagnostics or crash reports | #99 |
| **K-8.b** | **Credential rotation and revocation**: documented and tested, without a full host restart | #99 |
| **K-9** | **Plugin sandbox**: plugin parts, tool implementations and skills run under a restricted context (no ambient state, no network by default, explicit capability table) | #93 |
| **K-10** | **Per-Ticket grants**: explicit, inspectable capability set per Ticket/Assignment with scope, expiry and revocation; enforcement outside the model | #101 |
| **K-11.1** | **Per-Ticket GitHub authorization**: every broker-mediated operation is bound to an authenticated caller principal and to one Ticket/Assignment grant — grant id/generation, audience, scopes, repository and operation allowlists, expiry and revocation, checked at point of use ([section 6.2](#62-enforcement-points)). **Partially implemented (C-3e.1, #119)** for the C-2 Worker broker, code level: protocol v2 plus the host grant authority, per-request re-read of the grant and Ticket state, and the §6.2.1 refusal codes ([docs/007](../007-architecture.md#broker-request-binding-k-111)); **open**: K-11.3/K-11.4 and the credential broker of §6.1.1 | #101 |
| **K-11.2** | **Broker operation allowlist**: the broker accepts only an enumerated subcommand and `gh api` shape and refuses repository-root and ref manipulation regardless of who asks | #101, #93 |
| **K-11.3** | **Per-Ticket GitHub credential**: the GitHub credential itself is narrowed to the grant (for example a short-TTL installation token per Assignment) instead of the deployment account's org-wide session | #101 |
| **K-11.4** | **Authorization freshness and dispatch linearization**: no credential-bearing operation is authorized by a stale decision; the external call starts only under a validated single-use dispatch ticket at a defined linearization point, so a concurrent revocation either precedes the start (and refuses it) or observes it as already started, and a crash between them is reported as outcome unknown rather than retried ([section 6.2.2](#622-authorization-freshness-and-the-dispatch-linearization-point-normative)). **Implemented at the code level (C-3e.2, #120)** with the D9 signed watermark; **open**: the separate `dsh-creds` dispatch-authority service and watermark key custody | #101, #99 |
| **K-12.1** | **Provenance/taint split and dispatch refusal**: provenance is recorded but never treated as trust; taint propagates through every derived chunk; a content-blind trust decision over {provenance, taint, authorization} refuses dispatch whenever it cannot establish permission, with no warning-and-proceed path ([section 7.1.1](#711-d0-refusal-rule-normative)) | #93 |
| **K-12.2** | **Reduced mode**: a named reduced mode with an enumerated capability set proven not to cross the prohibited boundary ([section 7.4](#74-reduced-mode)) | #93 |
| **K-12.3** | **Late-attachment gate**: a chunk attached to a live Assignment is evaluated in quarantine and delivered atomically with an `allowed` decision, or never delivered, with a defined and audited Ticket/Assignment state ([section 7.1.2](#712-late-attachment-gate-normative)) | #93 |
| **K-12.4** | **Main Session input boundary**: the host plane offers the Main Session and in-process tools only surfaces that the taint-aware gate has admitted, with its own acceptance evidence (adversarial prompt-injection tests against the Main Session, a cold-start and resume path that cannot bypass the gate, and per-tool input provenance). A deployment that verifies K-12.4 **is D2**; D1 refuses external input unconditionally and gains no exception from it ([section 7.1.1](#711-d0-refusal-rule-normative)) | #93, #97 |
| **K-13** | **Host-owned append-only audit store** outside Worker/plugin write reach, for privileged actions and authorization decisions | #100 |
| **K-14** | **Integrity checking** (hash chain or equivalent) that detects modification, truncation and reordering within the stated guarantee; export for independent verification by a party other than the host | #100 |
| **K-15** | **Ticket-scoped filesystem visibility**: a Worker sees only its Assignment directory; main-session and control-plane paths are invisible to it | #93, #101 |
| **K-16** | **Content classification before outbound delivery** (confidentiality boundary for chat and repository destinations) | future (documented in 012 §7) |

Sub-controls **K-1**, **K-2**, **K-6**, **K-7.a** and **K-9** conflict with the current build (§8)
and are therefore stated as **targets, not commitments**. Of the C-3 sub-controls, only **K-3.a**
(the instance token) and **K-11.2** (the broker operation allowlist) describe something that
exists today, and each is labelled where it appears; the C-2 Worker-plane rows in sections 3, 4
and 7 record C-2 evidence, not C-3 controls.

## 6. C-3 architecture proposal

> **Every control in this section is Proposed.** None of it is implemented, except where a control row
> names its implementation (K-11.1's C-2 Worker half, C-3e.1). The two OS-account
> options in K-2 and the process decomposition in K-1 are open questions (section 11). The
> **credential-custody model in
> [section 6.1.1](#611-who-performs-credential-bearing-operations) is decided**, not open: this
> ADR selects it, and a slice that wants a different model must argue against it here first. The
> **broker caller/grant binding in [section 6.2](#62-enforcement-points) is normative** for #101:
> that slice must implement it as written or record an accepted deviation.

### 6.1 Component shape

The proposal splits today's single service-UID process into four roles, keeping the existing
Worker plane unchanged:

| Role | Runs as | Holds | May reach | May not reach |
| --- | --- | --- | --- | --- |
| **Coordinator core** | `dsh-svc` (dedicated, proposed) | Policy enforcement, authorization decisions, grant table, audit writer, operator-credential verifier | Ticket store (read), grant store, credential-broker API | Raw connector tokens, Docker socket, Worker filesystems |
| **Credential broker** | `dsh-creds` (dedicated, proposed, `K-7.a`) | Management token, connector tokens, connector sessions, signing keys | Credential store, outbound connector APIs, audit (append) | Ticket store mutation, Worker filesystems, Docker socket |
| **Container manager** | `dsh-docker` (dedicated, proposed) | Rootless Docker socket | Docker API | Credential store, Ticket store, token |
| **Plugin/tool host** | `dsh-plugin` (no ambient secrets) | Tool implementations, adapters, skills | Coordinator API only, capability-gated | Every secret, broker credential store, Docker socket, Ticket store mutation |
| **Worker** | per-Assignment container (C-2) | Assignment directory, capability | Broker socket (RO), mirror (RO) | Host state, credentials, Docker socket |

The point is not the number of processes; it is that **no single compromised component holds both
an authority and the secret that unlocks a wider one**. Today one UID holds all of it.

#### 6.1.1 Who performs credential-bearing operations

The component table only says who *holds* a secret. It must also say who *uses* it, because
"the secret never leaves the broker" is meaningless if some other component still has to sign the
outbound call. This ADR fixes one rule:

> **Rule 6.1.1 — the holder is the actor.** A credential is used only by the component that holds
> it (`dsh-creds`), which performs the external operation itself and returns only a bounded result.
> No other component receives the credential bytes, and the plugin/tool host never receives them.
>
> **Corollary.** `dsh-plugin` (adapters, tools, skills) is **never** in the credential trust
> domain. "Run the adapter inside the credential domain and call it over narrow IPC" is therefore
> **not** an accepted model in this ADR: the adapter would either become part of `dsh-creds` — which
> is just option 1 with a wider broker — or it would be given the credential, which is the model the
> reviewer ruled out. The plugin host asks the broker for an **operation** and receives a
> **result**. Redaction is a defence-in-depth measure for diagnostics (K-8.a), never the boundary.

| Credential | Holder and actor | Caller asks for | Bounded result returned | Never returned to a caller |
| --- | --- | --- | --- | --- |
| Management token (`A3`) | `dsh-creds`; the coordinator verifies operator credentials, not the instance token, for operator actions | — (never handed out; the broker *is* the authorization authority for the management API) | Authorization decision + audit id | Token bytes, token hash usable for replay |
| GitHub (`A8`) | `dsh-creds` under a per-Ticket grant (K-11.1/K-11.3) | A grant-bound operation (`gh` subcommand/`gh api` shape, repository, ref scope) | Exit code, bounded stdout/stderr (≤ the broker's existing response limit), audit record id | The `gh` token, `.config/gh/hosts.yml`, `GH_TOKEN` |
| Feishu (`A7`) | `dsh-creds` | A `lark-cli` operation bound to the same grant | Bounded result + audit id | The bot app secret/token |
| Telegram (`A7`) | `dsh-creds`; the Source adapter sends messages through it | A Bot API operation (`sendMessage`, poll/list) | Parsed message metadata or delivery receipt | The bot token (never echoing it in errors — today's redaction is kept as K-8.a) |

**Adapter placement follows from the rule.** A Source adapter (Telegram, Feishu, GitHub Channel) is
not trusted with credentials; it becomes a *client* of `dsh-creds`. That changes today's shape,
where `resolveCredentialRef` resolves the Telegram token inside the host process
([`src/app/runtime.ts`](../../src/app/runtime.ts),
[`src/sources/telegram.ts`](../../src/sources/telegram.ts)), and it is one of the interface breaks
section 8 records. It is stated as the target; it is not implemented.

**Defence in depth stays.** K-8.a still requires that no token appears in Worker env, prompts, tool
output, logs, diagnostics or crash reports, because a broker solves custody, not accidental
disclosure through a returned result.

#### 6.1.2 Operator identity versus service identity

An instance-wide token authenticates **the instance**, not a person. The two must not be conflated,
or a stolen instance token becomes operator authority:

| Principal | What it is | What it may do | Storage |
| --- | --- | --- | --- |
| **Operator principal** | A named human operator (or a named operator automation) with its own credential, issued by the control plane | Every management mutation, subject to scope and to K-5 approvals; always with an attributable actor in K-4 | Not a file readable by the service UID (K-3.b); broker-held, short TTL, revocable (K-3.c) |
| **Service principal** | The DSH instance itself, authenticated by the instance token today (K-3.a) | Read-only inspection, health, and the internal calls the launcher and panel bootstrap make; **never** a mutation that K-5 classifies as capability-expanding or security-weakening | Current file `<stateDir>/management-token`; K-3.b moves custody, it does not widen authority |
| **Worker principal** | An Assignment container with its per-Assignment capability | Only its grant's operations through the broker (K-11.1); **no** management-API authority of any kind, even holding the instance token | Per-Assignment capability (C-2), never the token file |

The rule is **deny-by-default on principal kind**: a request that carries the instance token is
treated as a service principal even if it claims to be an operator. Operator mutations require an
operator credential; a service or Worker credential attempting one fails closed with the same
generic error as an absent credential. This is the K-3.c half of #97; the K-3.a token remains as
regression-only "unauthenticated requests are rejected".

**Code-level status (C-3a.1, #116).** The classification and scope check are implemented in
`src/app/http.ts` and `src/app/token.ts`: the service credential (`management-token-<secret>`)
holds `inspection:read` and `diagnostics:read` only, every mutation route declares an
operator-only `*:write` scope, and an operator principal is `management-operator-<secret>` issued
in process memory with explicit scopes and a bounded TTL. C-3a.2 (#117) adds the code-level
lifecycle on top of that split: an operator credential is issued with an explicit scope set and a
bounded TTL (one hour by default, 24 hours at most), rotated and revoked at run time without a
restart, refused on its next request once it expires, is rotated or is revoked, and every lifecycle
change and operator mutation leaves an attributable record (actor, scope, the concrete target,
previous/new state digest, result) in an audit trail the instance keeps in memory and appends to
`<stateDir>/management-audit.jsonl`. Rotation and revocation address a credential by its id, never by
its secret, an issuer may grant only scopes it holds, and a credential change whose record cannot be
appended is refused rather than applied. What remains open is K-3.c's custody half and K-3.b
(credentials are held in process memory, and the audit is written by the same process and Unix
account it describes rather than by the host-owned store of K-13), K-5 approvals, and the trusted
operator path for the panel. A code-level check is still not an OS boundary (§6.2.3). See
`docs/010-management-api.md`.

### 6.2 Enforcement points

1. **OS level.** Separate Unix accounts, `0700`/`0750` directory modes, no shared group between
   the Worker containers and the trusted core, and no shared `/run/user/<uid>` when the Docker
   socket is involved. This is the only layer that survives a model that ignores instructions.
2. **IPC level.** The broker socket is the only channel to secrets. Peer identity (`SO_PEERCRED`
   plus cgroup identity, already built for the C-2 broker in AC-36) is reused for the coordinator
   and plugin boundaries, not just the Worker boundary. **Process identity is an authentication
   input, not an authorization decision:** what a peer *is* does not say what a peer *may do* for
   which Ticket. Section 6.2.1 makes the authorization half normative.
3. **Code level.** Authorization checks in trusted code (the existing capability guard is a
   template). Code-level checks reduce accidental misuse and are **not** an OS boundary.
4. **Prompt level.** Guidance only. Never counted as a control in this ADR.

#### 6.2.1 Broker request contract: authenticated caller + Ticket/Assignment grant binding

**Applies to:** every broker-mediated operation — the C-2 Worker broker (`gh`, `lark`, `git.fetch`,
`git.push`) and the credential-broker operations of section 6.1.1 — in every mode. **Status:
the C-2 Worker broker implements the caller/grant half of K-11.1 at the code level (C-3e.1, #119;
[docs/007](../../docs/007-architecture.md#broker-request-binding-k-111)): protocol version 2 carries the caller
principal, the Ticket/Assignment generations, the grant binding, a per-request nonce and the scope,
and the broker checks them against the host grant authority on every request with the refusal codes
below. What is still open: the credential-broker operations of section 6.1.1 do not exist yet, and the
freshness protocol of section 6.2.2 (K-11.4) is not implemented, so a grant is re-read per request but
there is no dispatch linearization point.**

Before C-3e.1 the C-2 broker authenticated only a *connection*: the host peer-identity helper reads the helper
process's `SO_PEERCRED` and `/proc/<pid>/cgroup`, the broker verifies that the peer is inside the
attested Assignment container, and the capability token
(`{v, instanceId, ticketId, assignmentId, generation, containerId, nonce, expiresAt}`,
[`src/sandbox/protocol.ts`](../../src/sandbox/protocol.ts)) ties that connection to one Assignment
generation ([`src/sandbox/broker.ts`](../../src/sandbox/broker.ts)). That answers *"is this the
Assignment's container?"*. It does **not** answer *"may this caller perform this operation, in this
repository, under which grant, right now?"* — the request header carries `op` and raw
`argv`/`refs`, and the same capability authorized every allowlisted operation for the whole
Assignment. **K-11.1 closes that gap** (C-3e.1, #119).

**Normative request envelope.** Every broker request must carry the following fields, and the broker
must refuse (`invalid_request`) a request that omits or malforms any of them. Fields marked *
⚠ = change to the existing protocol* force a `PROTOCOL_VERSION` bump.

| Field | Content | Source of truth | Refuse when |
| --- | --- | --- | --- |
| `v` | Protocol version | request | Unknown version |
| `peer` | The authenticated caller principal: `{kind: 'worker'\|'adapter'\|'coordinator', instanceId, accountId}`. ⚠ The broker must compare it to the **derived** peer identity (peer uid + cgroup), never to the value the caller sent | broker (`SO_PEERCRED`, cgroup) | The claimed principal does not match the authenticated peer; the principal kind may not call that `op` |
| `role` | The caller's role for this request (for example `worker-tool` vs `control-plane`) | grant lookup | The role is not in the grant's audience, or the `op` is not allowed for that role |
| `capability` | Existing per-Assignment capability (C-2) | request, verified by broker | Signature, expiry, instance, `ticketId`, `assignmentId`, `generation`, `containerId` mismatch — as today |
| `ticket` | Immutable Ticket identity **and generation**: `{ticketId, ticketGeneration}` (the generation that was current when the Assignment was created) ⚠ | the request is checked against the **current** Ticket authorization state under the freshness protocol of §6.2.2 — never against a cached snapshot that could have been superseded | Ticket unknown, ended, or its generation differs from the current one (a Ticket that was resumed/revised gets a new grant) |
| `assignment` | Immutable Assignment identity **and generation**: `{assignmentId, assignmentGeneration}` ⚠ | current Assignment authorization state (§6.2.2) | No active Assignment, or generation mismatch (an ended Assignment cannot reuse its grant) |
| `grant` | `{grantId, grantGeneration}` naming the authority the caller believes it has | request | Grant unknown, revoked, expired, wrong generation, or not bound to this Ticket/Assignment pair |
| `nonce` | Per-request nonce + the capability `nonce` ⚠ | request | Nonce replayed (replay cache); capability nonce not the one issued for this Assignment generation |
| `op` | `git.fetch`/`git.push`/`gh`/`lark`/connector operation | request | `op` outside the grant's operation set |
| `scope` | Repository, ref, path and connector-destination constraints echoed with the request ⚠ | request, evaluated by broker | Any element outside the grant's scope (repository, ref prefix, path prefix, destination channel) |
| payload | `argv`/`refspecs`/stdin/bundle | request | The payload is derivable past the `scope` (for example an `argv` naming another repository, `--repo`/`-R`, a URL, a `refs/` path outside the grant) |

**Grant record (held by the host grant authority, not by the Worker).** A grant is an immutable
record; any change creates a new grant id or a new generation. Required fields:

| Field | Semantics |
| --- | --- |
| `grantId`, `grantGeneration` | Identity; every generation bump invalidates older ones, so a Worker cannot "wait out" a revocation. The grant is stored with a monotonically increasing `revision` used by the freshness protocol (§6.2.2) |
| `ticketId`, `ticketGeneration`, `assignmentId`, `assignmentGeneration` | Binding to exactly one Ticket and one Assignment generation ([#101](https://github.com/agent-federation/dsh-superagent-prototype/issues/101)); no grant spans Tickets |
| `principal` | The caller principal(s) the grant is issued to (kind + instance + account). A grant is **not transferable** to another principal, even one with the same capability |
| `audience` | Roles/operations the grant is valid for (`worker-tool`, `connector:<name>`, `git:<repo>@<refPrefix>`) |
| `scopes` | Repository + ref prefix, operation set, path prefix, connector destination; explicit, inspectable from the panel |
| `issuedAt`, `expiresAt` | Expiry is mandatory; no open-ended grant |
| `revokedAt`, `revocationReason` | Revocation is checked per request, and revocation of the Assignment or Ticket revokes the grant |
| `basis` | The Mandate/Policy generation the grant derives from, so an audit record can reconstruct *why* the grant existed |

**Validation at point of use — ordered, all-or-nothing.** The broker performs the following for
every request, in this order, and refuses with a stable error code; no step may be skipped because
an earlier one passed:

1. **Transport authentication** — helper secret, then `SO_PEERCRED` + cgroup identity (today's AC-36
   check). Failure: `peer_not_in_container` / `peer_uid_mismatch` / `peer_identity_unreadable`.
2. **Caller principal** — derive the principal from the authenticated peer and compare it to `peer`
   and to a currently active Assignment. Failure: `principal_mismatch`.
3. **Capability** — signature, expiry, instance, Ticket/Assignment/generation/container identity.
   Failure: existing `capability_*` codes.
4. **Binding** — Ticket and Assignment identity **and generation** still current; the Assignment has
   not ended and the Ticket not been ended/resumed since the grant was issued. Failure:
   `binding_stale`.
5. **Grant** — exists, same generation, not revoked, not expired, principal matches, role in
   `audience`, `op` in the operation set. Failure: `grant_unknown` / `grant_revoked` /
   `grant_expired` / `grant_scope`.
6. **Replay** — the request nonce has not been seen for this Assignment generation. Failure:
   `replay_detected`. The cache is host-owned and at least as long-lived as the capability TTL.
7. **Scope evaluation of the payload** — repository, ref, path and destination constraints against
   the actual `argv`/`refspecs`, rejecting indirection (`--repo`, URL, alias, `-C`, shell
   substitution) that would escape the declared scope. Failure: `grant_scope`.
8. **Dispatch and audit** — one `allow`/`deny` audit record naming `peer`, `ticket`,
   `assignment`, `grant`, `op`, `scope`, the authorization `revision` the decision was made
   against and the result, written to the host-owned store (K-13).

**Semantics that make this enforceable.**

- **No implicit authority.** A missing grant is a refusal, never "use the Assignment's default
  grant". A Worker that has no grant for a repository simply cannot reach it, even though the
  deployment account can.
- **Identity is transport, grant is authority.** A valid `SO_PEERCRED` peer with a valid capability
  and **no** matching grant is refused. This is the confused-deputy case (S-16).
- **Generation over time.** Ticket resume, Assignment re-creation and Policy/Mandate change each
  bump a generation, and broker validates generations on **every** request, so authority does not
  outlive the execution that was granted it.
- **Narrow credentials behind a narrow grant.** K-11.1 is an authorization boundary; K-11.3 (a
  per-Assignment installation token) is the credential boundary. Both are required for the O-C3
  residual to be called closed, because a grant filter over the deployment session still lets a
  broker bug spend the whole session.
- **Testability.** Each validation step has a distinct refusal code, so the acceptance cases of
  [#101](https://github.com/agent-federation/dsh-superagent-prototype/issues/101) (cross-Ticket
  reuse, scope escalation, expired, revoked) each map to a named code and a named test.

**Interface impact.** This changes the broker wire protocol (version bump), adds a grant store and
a host-owned replay cache, and requires the coordinator to issue grants with Ticket/Assignment
generations. It is **not** a local change to the C-2 broker: it is the #101 work, and this ADR only
fixes its contract.

#### 6.2.2 Authorization freshness and the dispatch linearization point (normative)

Section 6.2.1 binds a request to a caller and a grant. This subsection fixes **how current** that
binding must be and **when** an operation becomes irrevocably started, because a grant checked
against a snapshot that has since been invalidated is an authorization that outlives its
revocation, and "check, then dispatch a moment later" reopens the same window.

**Status (C-3e.2, #120): implemented at the code level for the C-2 Worker broker, with the decision
D9 ([#121](https://github.com/agent-federation/dsh-superagent-prototype/issues/121)) freshness source.**
The dispatch ticket, the revocation barrier, the linearization point, the unknown-on-crash refusal and
the `authorization_stale` / `outcome_unknown` codes exist in
[`src/sandbox/dispatch.ts`](../../src/sandbox/dispatch.ts), the broker mints and starts a ticket for
every operation, and the freshness source is the signed monotonic watermark file at
`<stateDir>/credentials/freshness-watermark.json`. Still open: the dispatch authority is not a
separate `dsh-creds` service over the watermark channel (D1/D9's account split), the watermark's key is
not held by a separate account, and K-11.3 remains absent. What follows is the normative contract;
[docs/007](../../docs/007-architecture.md#authorization-freshness-and-dispatch-linearization-k-114)
describes the implementation.

> **Invariant K11-FR (freshness).** Every authorization decision is made against the current
> authorization state, and every credential-bearing external operation starts only under a validated
> **dispatch ticket** that is neither revoked nor expired at the linearization point. A stale
> decision, a superseded ticket or an unavailable freshness source **refuses** the operation.

**Authorization state.** The broker gates on a tuple the coordinator owns:

`s = (ticketGeneration, assignmentGeneration, grantId, grantGeneration, mandateGeneration,
policyVersion, revocationEpoch)`

It advances (`revision+1`) on any of: an operator revoking a grant (K-3.c); an Assignment ending,
being recreated or restarted; a Ticket ending, resuming or being revised; a Mandate change; a Policy
change; or a capability-expanding change approved under K-5. Nothing else advances it, so revision
is a conservative upper bound on "something that matters changed", and it is the only ordering
primitive used (never wall-clock time).

**Decision, then dispatch, under a fencing ticket.** The naive order — read `s`, check, dispatch —
has an unavoidable window in which a revocation commits between check and use. This contract
removes the window rather than narrowing it. Every allowed decision mints a **dispatch ticket**: a
single-use capability `{ticketId, nonce, s, revision, operation digest, startedAt, expiry}` that the
broker must present to the **dispatch authority** (the component that actually starts the external
operation — the credential broker for connector calls, the git runner for host Git) immediately
before the operation starts. The external operation is **effectively started only when the dispatch
authority accepts the ticket**, and every retry or sub-operation inside one request needs its own
ticket.

| Step | Who | What it does | On failure |
| --- | --- | --- | --- |
| 1. Decide | Broker | Validates §6.2.1 steps 1–7 against the current `s`; on success mints a dispatch ticket and records it as `issued` in the audit store | Refuse with the §6.2.1 code |
| 2. Start | Dispatch authority | Atomically (in one store transaction, or under the revocation barrier in watermark mode): reload `s`; refuse if `revision` changed, the ticket is `issued` no longer (revoked/superseded), it expired, or its operation digest differs; otherwise mark it `started` and record `linearizedAt` — **this commit is the linearization point** | Refuse with `ticket_stale` / `ticket_revoked` / `ticket_expired`, and the broker must not start the operation |
| 3. Act | Dispatch authority | Performs the external operation | Record `failed`; the ticket is spent and cannot be retried without a new decision |
| 4. Fence | Dispatch authority | On completion or failure, record `settled`, publish the new `revision` if the state changed, and signal the operation's cancellation channel | Cancellation is best effort for the in-flight call; the *next* request is refused regardless |

**Revocation barrier (watermark mode).** When the dispatch authority and the coordinator do not
share a store, the coordinator acquires the **revocation barrier** (a named lock, or an equivalent
atomic compare-and-append on the watermark) that `revoke` and `start` must both pass. The barrier
serializes exactly two events — a revocation commit and a ticket start — so one happens entirely
before the other. Under the barrier:

- **A revocation committed first** bumps `revision`, marks every ticket at the old revision
  `revoked`, and publishes the watermark. A `start` that arrives afterwards sees the new revision,
  finds its ticket revoked, and refuses: the operation **never starts**.
- **A ticket started first** has already bumped nothing but has committed `started` at revision `N`;
  a later revocation cannot retroactively deny it. The operation therefore **started before** the
  revocation in the observable order, and may finish. Its completion is fenced: the dispatch
  authority checks cancellation (where the transport supports it) and records `fencedBy` the
  revoking event, so an operator can see which in-flight calls a revocation interrupted.
- **A crash between `started` and the external call** leaves the ledger entry `started` with no
  `settled`. The dispatch authority must treat any `started` entry without `settled` as unresolved
  and **refuse new tickets** for that grant until an operator reconciles it. There is no
  automatic "assume it did not run" path in the write direction.

**Failure between commit and dispatch.** The linearization point is the `started` commit, so it is
deliberately *before* the external call. A crash after `started` and before the call is reported
honestly as `started, outcome unknown`; it is never silently re-issued (that would be either a
duplicate write or a silent drop), and it never counts as an authorized operation that succeeded.

**Freshness rules.** Normative for both modes:

1. **No TTL-only caching.** A cached state is never trusted because it is young; a probe failure is
   a refusal, not an extension.
2. **Zero staleness for revocation and generation changes.** Revisions are published synchronously,
   and a ticket carries the revision it was decided at, so a superseded decision cannot start an
   operation.
3. **A ticket is single-use and revision-bound.** Replay is refused (`replay_detected`), a ticket
   from an older revision is refused (`ticket_stale`), and a ticket is never valid for a different
   operation digest.
4. **Revocation is immediate and unilateral.** Revocation revokes the grant, marks outstanding
   tickets `revoked` and publishes the new revision; the broker's next request and every un-started
   ticket are refused.
5. **Generation change beats a live request.** A request or ticket whose Ticket/Assignment
   generation differs from the current one is refused (`binding_stale` / `ticket_stale`).
6. **Policy and Mandate changes invalidate derived authority.** A ticket whose `s` predates the
   current `policyVersion` or `mandateGeneration` is refused until the coordinator re-evaluates and
   re-issues or revokes.
7. **Clock independence.** Ordering is decided by `revision`, never by wall-clock time;
   `expiresAt` is checked in addition, so a skewed clock cannot extend or revive a ticket.
8. **Audit carries the decision basis and the linearization.** Every record names `revision` and
   `s`, the ticket id, and `linearizedAt` once it is set, so an operator can reconstruct both the
   decision and the exact point at which the operation became irrevocably started.

**Testable cases** (proposed for
[#101](https://github.com/agent-federation/dsh-superagent-prototype/issues/101) and
[#99](https://github.com/agent-federation/dsh-superagent-prototype/issues/99)): the reviewer's
ordering — decision at revision `N`, revocation commits `N+1`, then start — **refuses** the start in
both modes; a `start` takes the barrier first and the revocation then observes it as started; a
replayed ticket is refused; a ticket with a different operation digest is refused; an expired ticket
is refused; a crash between `started` and the external call blocks new tickets and is reported as
outcome unknown; a revocation fences an in-flight call and records `fencedBy`; a watermark read
failure refuses; a stale cache after `revision+1` refuses; a skewed clock neither extends expiry nor
reorders events.

**Interface impact.** Beyond §6.2.1, this adds a dispatch-ticket store with four states, a dispatch
authority that both brokers delegate their final start to, and a revocation barrier shared with the
coordinator. In D1 this means a shared store transaction; with separate accounts it means a small
dispatch-authority service plus the watermark channel. This is new infrastructure, listed in
section 8; it is **Proposed**.

### 6.3 Sequencing

K-3 is five slices with a dependency order; nothing here authorizes any of them.

```
#93 threat model + ADR   ← this document (design only)
        │
        ├── #97 management auth + operator identity + audit ──┬── #98 mutation protection
        │                                                     │
        └── #93 host/plugin separation ───────────────────────┴── #99 connector credentials
                                                              #100 host-owned audit
                                                              #101 per-Ticket grants
```

Rationale: #97 and #98 protect the control plane that grants everything else, and #97's operator
identity is what makes #100's audit meaningful. Per-Ticket grants (#101) depend on a host that can
attribute an operation to a Ticket, which in turn needs #93's separation to be meaningful against
a same-UID attacker.

New contract surface from the second review round, and where it must land: **K-12.1 and K-12.3**
(provenance/taint separation, the content-blind trust decision, the late-attachment gate) belong
to #93, since they make D0 refuse rather than launder; **K-11.4** (authorization freshness)
belongs to #101 together with K-11.1, because a grant binding without freshness is a binding that
outlives its revocation. None of the three is implemented, and #93's acceptance must name them or
D0 stays a provenance-only gate.

## 7. Deployment model and what C-2 does not isolate

### 7.1 Deployment tiers and D0 refusal rule

| Tier | Configuration | Workers run in | What is isolated | What is not | Status |
| --- | --- | --- | --- | --- | --- |
| **D0 default** | `sandbox.enabled: false`, one service UID | **M-same-uid** | Nothing at OS level | Everything: Workers, Main, plugin and tools share the account; Workers get `gh`/`lark-cli` shims | **Implemented**; permissible only under the refusal rule in §7.1.1 |
| **D1 single-account + C-2** | `sandbox.enabled: true`, one service UID, rootless Docker | **M-sandboxed** | Worker plane from the host (mounts, network, host credentials, socket) — AC-36 fleet PASS | Main, plugin, in-process tools and the trusted core from each other; token, state, socket from the service UID — so **the Main Session input boundary (K-12.4) is absent and D1 refuses external input** (§7.1.1) | **Implemented** for the Worker plane (AC-36, §7.3); external input **refused always** in D1 — separating the host plane makes the deployment D2; host-plane residual accepted at the C-2 gate |
| **D2 C-3 separated** | Trusted core, credential broker, container manager on separate accounts; plugin host without ambient secrets; per-Ticket grants | **M-sandboxed** | Everything in D1 plus the control plane, including the Main Session input boundary (K-12.4) with its acceptance evidence | Residual plugin-runtime and supply-chain risk inside each role; kernel and host admin | **Proposed** |

D1 is the current maximum and it protects the Worker plane only. Neither D0 nor D1 may be described
as a K-3 boundary, and **neither accepts external input**: D0 has no Worker boundary and D1 has no
Main Session input boundary (K-12.4), so both refuse any surface that includes externally sourced
content (§7.1.1). The mode × exposure matrix below is what "the Worker plane" and "the host plane"
mean concretely.

#### 7.1.1 D0 refusal rule (normative)

Section 7.1's tiers say *what* D0 cannot protect. This subsection says *what the host must do about
it*, precisely enough to be tested. It replaces the earlier soft rule ("D0 must not be used for
untrusted input") with the enforceable rules below.

> **Invariant D0-FC (fail closed).** *Without positive evidence that an input is permitted under the
> selected trust profile, dispatch is refused.* Absence of evidence is refusal. There is **no
> warning-and-proceed path in D0**, and no configuration that turns one on.
>
> **Invariant D0-PT (provenance is not trust).** Who produced a chunk — the host, a Worker, or an
> allowlisted sender — is **metadata**. It is never by itself a reason to dispatch. Dispatch
> requires a separate **trust decision** made by a component that does not read the content, over a
> surface whose **checked taint value is empty** (per the profile rule below). Derived content
> inherits the taint of what it was derived from; relaying content through the host or a Worker
> **does not launder it**.
>
> **Invariant D0-LA (late attachment).** A chunk attached after dispatch is gated **before** any
> Session can read it, by the same decision. There is no path on which content becomes visible
> first and is evaluated afterwards.

**Definitions.** The undefined terms of the earlier rule are defined here; the definitions are part
of the contract and must appear in the slice's documentation.

| Term | Definition |
| --- | --- |
| **Inbound input chunk** | Every externally sourced unit the host will place in a Session or a tool: a Trigger text and its `meta`, an issue/PR body or comment, a review or CI payload, a linked document body, a Feishu/Telegram message, an attachment, and any file the host copies into an execution directory |
| **Derived chunk** | Any content a host or Worker component produces *from* other content and that a Session may read as input: a Worker report, a summary, a diagnostic snapshot, an assessment rationale, a quoted excerpt, a rendered document, a tool result that echoes fetched content, and a Decision `audit` that restates a Trigger |
| **Lineage** | The persisted, append-only list of chunk IDs a derived chunk was produced from (`derivedFrom`), or `[]` for a chunk the host read directly from a Source |
| **Provenance** | `{sourceKind, sourceId, senderId, producer}`: where a chunk came from and which component wrote it. Recorded for every chunk and derived chunk; **never consulted as a trust decision** |
| **Origin class** | The provenance-only label of a chunk: `external` (read from a Source by the host), `host-generated` (produced by host code, `derivedFrom: []`), `worker-generated` (produced by a Worker, `derivedFrom: []`) |
| **Chunk taint** | `taint(c) = { n ∈ {external-nonterminal, policy-widening, unclassified} }`, the fixed point of the propagation rules below. Aggregated into `surfaceTaint` and `ticketTaint`, which the dispatch profile rule says which of to check |
| **Terminal and non-terminal content** | A chunk is **terminal** when it can be *cited* but not *cited as authority*: an issue/PR/comment body, a chat message, a document body, an attachment, a review or CI payload, a Worker report or summary derived from any of those. It is **non-terminal** only when it carries host-issued authorization (a Mandate, a Decision, a Policy revision, an operator command) |
| **Evaluated surface** | Every chunk and derived chunk that a Session of the Ticket can read, including everything already staged, every subscription/follow attached later, and every derived chunk whose lineage reaches any of them |
| **Trusted-sender set** | An operator-configured list of `{sourceKind, senderId}` values. It is **provenance**, not trust: it decides *who may be answered promptly*, never *whether content may drive an M-same-uid execution* |

**Provenance and trust are separate.** This table is the whole point of the reviewer's finding, so
it is stated as the contract rather than left implicit:

| Layer | Question it answers | Who computes it | How it may be used |
| --- | --- | --- | --- |
| **Provenance** | Who wrote this chunk, and from what? | Host, at intake and at every derivation | Audit, attribution, destination rules, and as *input* to the trust decision. **Never sufficient for dispatch** |
| **Taint** | What is this chunk derived from? | Host, by the propagation rules below | Decides whether the trust decision may return `allowed` at all |
| **Trust decision** | May this surface drive an M-same-uid execution? | A **governed, content-blind** component: host code that reads only provenance and taint, never chunk text, and whose rule set is configuration under K-5 change control | The only input to the dispatch gate |

**Taint propagation (normative).** Taint is computed at derivation time and persisted; it is never
recomputed from scratch at dispatch, and no producer may clear it.

1. **External chunks are tainted.** A chunk read from any Source is `external` and its taint set is
   at least `{external-nonterminal}` (plus `policy-widening` when it restates authorization).
   Provenance records the Source and sender; the trust decision below is what decides the chunk's
   treatment.
2. **Derivation unions lineage.** For any derived chunk `d` with lineage `L(d)`,
   `taint(d) = { external-nonterminal } ∪ ⋃ taint(c) for c ∈ L(d)` whenever any `c` is `external`
   **or itself tainted**, regardless of the producer. A Worker report that quotes an issue, a
   host summary of a report, a diagnostic snapshot that echoes a tool result, and an assessment
   rationale that restates a Trigger are all **tainted exactly as much as their least-trusted
   input**.
3. **Producer is not a taint-clearing event.** Writing a chunk as `in-process`, as
   `worker-generated` or through the host's own summarizer does **not** reduce taint. The only
   reducer is the explicit declassification step in rule 4.
4. **Declassification requires positive evidence.** A clean chunk may only be produced by one of:
   (a) host code that read **no** chunk in producing it (for example a health snapshot, a host
   timestamp, a Decision computed from Policy and Ticket state alone), which records
   `derivedFrom: []`; or (b) an operator action recorded under K-4/K-5 that declassifies a named
   chunk and records the operator principal, the reason and the chunk's hash. There is no other
   declassification path, and a model or Worker can never take one. What declassification means
   precisely is fixed in rule 6 below.
5. **Unclassified poisons lineage.** A chunk that could not be classified taints its lineage with
   `unclassified`; any derived chunk whose lineage reaches it is unclassified too.
6. **Two declassification levels, never confused.** Declassification is a property of **chunks**,
   and Ticket-level taint is a separate, monotone fact. The rule is deliberately asymmetric so that
   a declassified derivative cannot launder the originals and a Ticket cannot be scrubbed back into
   D0 eligibility:
   - **(a) Chunk declassification.** An operator action of rule 4(b) sets `declassifiedAt`,
     `declassifiedBy`, `reason` and `contentHash` on **exactly one immutable chunk version**. It
     clears that chunk's *own* taint markers — only for the version whose hash is recorded; an edit
     produces a new version with its own taint. It does **not** touch descendants: every derived
     chunk keeps its full lineage, so a new clean derivative still lists the original in
     `derivedFrom` and inherits its markers. Declassified material can be **cited** by an
     operator-authored artifact, never **cited as authority** by a model or Worker, and the
     declassification is itself an audited K-4/K-5 record.
   - **(b) Ticket taint is sticky and is not cleared by (a).** The Ticket keeps a monotone
     `ticketTaint = ⋃ taint(c)` over every chunk that has **ever** entered its evaluated surface,
     including the markers of every declassified version and of every removed chunk. Rule 6(a)
     lowers only `surfaceTaint`, the taint of what the Session would read now; it does not
     subtract from `ticketTaint`, and a declassified external chunk remains external there.
     Removing chunks, summarizing them, re-deriving or declassifying never lowers `ticketTaint`.
     Which of the two values each profile checks is fixed in the dispatch profile rule below.
   - **(c) Ticket-level reset is a re-mint, not a subtraction.** The only way to obtain a Ticket
     with an empty `ticketTaint` is to **end the Ticket and create a new one** whose evaluated
     surface excludes the tainted lineage, with an operator-recorded decision naming the old
     Ticket, the new Ticket and the reason (K-4). There is no in-place reset. In `D0` and `D1`
     the new Ticket is still refused any external content, because both profiles check
     `ticketTaint`; in `D2` it is allowed.
   - **(d) Test alignment.** Canonical tests 6, 9 and 10 below cover (a), (b) and (a)'s effect
     on descendants. Declassifying a chunk version lowers `surfaceTaint` only; it can never make
     a D0/D1 Ticket with external lineage dispatchable, because those profiles check
     `ticketTaint`. No rule here lets a summary launder the original.

**Trust decision (normative).** The gate calls a governed decision function with a **content-blind
input**: the Ticket's provenance records, its taint values and its authorization records. The
decision never receives chunk text, so a prompt-injected chunk cannot influence its own verdict.

**Two taint values, never collapsed.** The decision reads both, and they are not interchangeable:

| Value | Definition | Scope |
| --- | --- | --- |
| `surfaceTaint` | `⋃ taint(c)` over the chunks **currently in the dispatch surface** — what the Session would read if dispatched now | Recomputed at each gate evaluation; shrinks only when a chunk version is declassified by rule 6(a) |
| `ticketTaint` | The monotone union over every chunk that has **ever** entered the Ticket's evaluated surface, including declassified versions and removed chunks | Never shrinks; reset only by a re-mint (rule 6(c)) |

Rule 6(a) can lower `surfaceTaint` by exactly the declassified version's markers. It never lowers
`ticketTaint`, and a declassified chunk is still **externally sourced**: it stays in
`ticketTaint` as `external-nonterminal`, so it cannot be laundered into a D0/D1 surface.

**Dispatch profile.** The profile is what the relevant boundaries actually establish, not what the
tier allows. `D0` means no Worker boundary; `D1` means the C-2 Worker boundary **without** the
host-plane boundary; `D2` means the C-2 Worker boundary **and** the verified host-plane boundary
K-12.4. A deployment whose boundaries satisfy K-12.4 is `D2` by definition: there is no `D1`
variant with a host-plane boundary, and **no conditional exception moves D1 into D2**.

**Governing rule.** The per-profile verdict is:

> **D0 and D1 check `ticketTaint`; D2 checks `surfaceTaint` with `ticketTaint`
> informational.** In other words, D0 and D1 refuse a Ticket as soon as anything external has
> *ever* entered it, regardless of declassification or removal; only D2, behind the Main Session
> input boundary, dispatches on what the Session can actually read now.

| Condition (evaluated on the stated value) | `D0` | `D1` | `D2` |
| --- | --- | --- | --- |
| `ticketTaint` contains `external-nonterminal` (D0/D1); `surfaceTaint` contains it (D2) | `refused_external` | `refused_host_plane_boundary` | `allowed` |
| `ticketTaint` contains `policy-widening` (D0/D1); `surfaceTaint` contains it (D2) | `refused_derived_authority` | `refused_derived_authority` | `allowed` only with the K-8.b approval record, never as the authorization itself |
| The checked value contains `unclassified` | `refused_unclassified` | `refused_unclassified` | `refused_unclassified` |
| An `external` chunk has no trust-decision record, an incomplete lineage, or two decisions disagree | `refused_unclassified` | `refused_unclassified` | `refused_unclassified` |
| Both values are empty and every chunk has a provenance record | `allowed` | `allowed` | `allowed` |
| Profile unknown or unresolvable | `refused_profile_unknown` | `refused_profile_unknown` | `refused_profile_unknown` |

**Governing consequences.** Under `D0` and `D1`, a Ticket is refused as soon as any content read
from a Source enters its evaluated surface, and neither profile has a recovery path short of a
re-mint (rule 6(c)) that itself starts clean. `D1` refuses because it confines the Worker but not
the Main Session, the plugin host or the in-process `orchestrator_*` tools, and K-11.1 constrains
brokered Worker authority only; verifying K-12.4 does not relax D1, it makes the deployment `D2`.
Under `D2` the decision is over `surfaceTaint`, which is what the Main Session input boundary makes
safe. The §7.1 tier table states the same rule; a change to either table is a change to both.

**Enforcement points.** Both the initial gate and the late-attachment gate are host code on the path
that creates, resumes or delivers into an Assignment — not a prompt, not the Main Session's own
reasoning, and not the Worker.

| Gate | When it runs | Exact behavior |
| --- | --- | --- |
| **Dispatch gate** | Before an Assignment is created or resumed, over the full evaluated surface | Applies the trust decision. A refusal creates no Worker Session, shell or tool call; the Ticket enters a terminal, non-running disposition with a Decision naming the refusing chunks and their taint reasons, and may be re-dispatched only after the surface or the profile actually changes |
| **Attachment gate** | Before any late chunk (issue, comment, review, document, message, attachment, follow, subscription, or a derived chunk produced after dispatch) is delivered into a live Assignment | See [section 7.1.2](#712-late-attachment-gate-normative) |

**Canonical test list.** Each rule and row above is one test, proposed for
[#93](https://github.com/agent-federation/dsh-superagent-prototype/issues/93) and
[#98](https://github.com/agent-federation/dsh-superagent-prototype/issues/98); none is
implemented.

1. A fully host-generated surface dispatches in D0, D1 and D2.
2. An external chunk from a **trusted sender** is still refused in D0 (`refused_external`) and in
   D1 (`refused_host_plane_boundary`).
3. A Worker report that quotes an external chunk refuses the Ticket (no laundering).
4. A host summary of that report also refuses, and a diagnostic snapshot echoing a tool result
   refuses.
5. A derived chunk with `derivedFrom: []` from host code dispatches.
6. Declassifying a chunk version with a recorded principal, reason and hash lowers `surfaceTaint`
   for that version only; without a recorded principal, reason or hash it does not; an edited
   version is tainted again.
7. An unclassified ancestor poisons every derived descendant.
8. `D1` refuses external content **unconditionally**: with K-12.4 absent, and with K-12.4 verified
   (in which case the profile is `D2`, not `D1`, and the test asserts the profile switch rather
   than a D1 exception). The tier table and the decision table agree for every row.
9. Declassifying the original does not make a D0/D1 Ticket dispatchable, because both read
   `ticketTaint`; removing a chunk does not lower `ticketTaint`; a re-mint is required.
10. A new summary over a declassified original still lists the original in `derivedFrom` and
    carries its markers.
11. No configuration value makes a `refused_*` outcome dispatch and no warning-only mode exists.
12. No refusal path produces a Worker Session or a shell.
13. A decision function handed chunk text fails the suite (it must be content-blind).

**What the refusal rules do not do.** They do not make D0 or D1 safe for external input. In D0 an
M-same-uid Worker holds the whole service-UID surface (B-1b, §7.2), and in D1 the host plane is
untouched, so refusing external input bounds *whether* such a Worker may run, not what it can do
once it runs. Only D2 both protects the host plane and accepts external input.

#### 7.1.2 Late-attachment gate (normative)

The dispatch gate only sees what exists at dispatch time. Anything that arrives while a Worker is
running — a new comment, a review, a linked document, a chat message, a follow, a subscription, a
CI result, or a derived chunk such as a Worker report — would otherwise reach the Session without a
decision. **D0-LA closes that**, and it is the same gate, not a second policy.

**Atomicity boundary (normative).** For every late chunk `c` and live Assignment `a`:

1. **Evaluate before visibility.** `c` is evaluated by the trust decision (provenance + taint, no
   chunk text) **before** it is written to any store, log, tool result, prompt, message queue or
   effect queue that `a`'s Session can read. Content is staged in a **quarantine area** that no
   Session, tool, report or diagnostic can read.
2. **Decision is atomic with delivery.** Delivery of `c` into `a` and the gate's decision are one
   transaction: either the decision is `allowed` and `c` is delivered, or it is a `refused_*`
   outcome and `c` is **never** delivered. There is no window in which delivery precedes
   evaluation, and no "deliver and re-check" variant.
3. **Refusal outcome.** On refusal, `c` stays quarantined and is **not** delivered, not summarised
   into the Session, not echoed into a notice, and not counted as read. The host records a Decision
   naming `c`, its taint reasons and the refusing gate, and the operator is told the Ticket needs
   D1/D2 or a declassification decision. The quarantined chunk is retained for that audit and is
   readable only by the operator under K-4.
4. **The running Assignment is not widened.** A refusal never silently widens the Ticket's
   profile, never falls back to "continue without the chunk", and never restarts the Assignment
   with the chunk staged. The existing Assignment continues with its pre-attachment surface if the
   operator accepts that explicitly; otherwise it is stopped.
5. **Post-Ticket attachments.** A chunk attached while a Ticket is paused, resumed or waiting goes
   through the **dispatch gate** instead, because a resume re-evaluates the whole evaluated surface.
   There is no third path: every chunk reaches a Session through exactly one of the two gates.
6. **Failure is refusal.** If the gate cannot decide — the store is unavailable, the provenance
   record is missing, two decisions disagree, or the quarantine writer fails — the chunk is not
   delivered, and the Assignment does not fail open for lack of an answer.

**Testable cases** (proposed for #93/#98): a late comment on a live D0 Assignment is quarantined and
refused, and the Session never sees it; a late chunk that fails classification is refused; a late
Worker report derived from an external chunk is refused (no laundering on the attachment path
either); a refused chunk leaves the Ticket state defined and audited; a crash between staging and
decision leaves the chunk undelivered; an allowed chunk is delivered exactly once.

### 7.2 Exposure by execution mode

The single question "do Workers share the host UID?" has one answer for the host plane and a
different answer per Worker mode. This matrix is the qualified form of every same-UID claim in this
document.

**Two questions per row, kept apart.** For every actor the matrix separates (1) what that actor can
reach **through its own enforced surface** — its tools, mounts, sockets and env — from (2) what
**arbitrary code running under the service UID in the same host process** could reach regardless of
that surface. A tool-surface guard such as the reviewer guard (B-4a) or the Main Session router
preset answers only (1); it never answers (2).

| Asset | Host plane (always, in every mode) | M-sandboxed Worker (D1/D2) | M-same-uid Worker (D0) |
| --- | --- | --- | --- |
| **A1** state directory | Direct read/write | Not mounted; Assignment directory only | Direct read/write |
| **A2** DSH credentials | Direct read/write | No files; broker spends them under O-C3 | Direct read/write via HOME and shims |
| **A3** management token | Readable by any same-UID process (K-3.b absent) | Not present in the container | Readable, then usable against the loopback API |
| **A4** Docker socket | Reachable under `/run/user/<service uid>/` | Not reachable (no host `/run`, no socket mount) | Reachable |
| **A5** prompts and policies | Read/write by ledger routes and file writes | Governance paths not mounted; only Assignment directory | Read/write directly |
| **A6** audit records | Same-store read/write; broker records host-owned | Broker record surface only | Same-store read/write |
| **A7** connector credentials | Same-UID files; Telegram resolved host-side | No token in container; Feishu/GitHub through broker | Same-UID files and shims |
| **A8** deployment GitHub authority | In-process `Commands` | Through broker (allowlisted operations, not a grant) | Through shims and broker, unbounded by Ticket |
| **A9** host env, fds, loopback | Shared | Own namespace; broker request surface | Shared |
| **Reviewer Session** (T-1r) | **Through its guarded tool surface:** nothing on this list — it exposes only read/read_image/glob/grep/skill/todo inside its workspace root. **Through the same-UID host process that hosts it:** state, credentials and the Docker socket are reachable, and the reviewer tool guard provides no process-level isolation | n/a (not a Worker) | n/a (not a Worker) |

Two consequences follow, and both are load-bearing for K-3:

1. **C-2 does not reduce the host-plane residual at all.** The host plane is M-same-uid internally
   in every deployment, including D1 and D2's proposed roles. That is why K-3 exists and why
   [#93](https://github.com/agent-federation/dsh-superagent-prototype/issues/93) tracks the host
   separately from the Worker plane.
2. **The sandboxed Worker's residual is authority, not access.** An M-sandboxed Worker cannot read
   A1–A7 or reach A4 directly (AC-36 proves the broker gate; the mount layout is AC-44's separate
   row), but it directs A8 through the broker because the broker acts with the deployment account
   and does not bind authority to the Ticket. That residual is K-11.1 (§6.2.1), and it exists even
   in a fully sandboxed deployment.

### 7.3 Acceptance evidence status

C-2 acceptance is recorded per row. This ADR cites only the rows it relies on, each with its own
evidence, and does not infer one row's status from another.

| Row | What it establishes | Evidence | Status |
| --- | --- | --- | --- |
| **AC-36** | Broker peer identity: in-container peer accepted, host process and second container refused, forged `pid`/`uid` refused, broker audit rows written | Fleet run `c2-ac36-2026-12-23-2`, exit 0, **PASS 7/7**; [#7972646353](https://github.com/agent-federation/dsh-superagent-prototype/issues/35#issuecomment-7972646353); merged in `57a1c61` (PR #88) | **PASS** |
| **C-2 acceptance set** | All thirteen C-2 acceptance rows implemented and evidenced together | [#7972712534](https://github.com/agent-federation/dsh-superagent-prototype/issues/35#issuecomment-7972712534) | **Implemented and evidenced** as a set; individual rows keep their own runs |
| **AC-44** | Mount layout and `/tmp/dsh-capability` mode/ownership: only `broker.sock` and `origin.git` visible, `/run` not writable, no capability in argv/env/inspect/logs | Not cited by this ADR; the manifest row and the harness record it as a separate row. It was not part of the `c2-2026-12-22-node26` fleet run | **Not established here**; the mount layout claim in §2 A1 and T-3a cites the C-2 container specification, not an AC-44 run |

**Scope of the evidence.** The C-2 evidence establishes the Worker-plane boundary that C-3 takes as
given. It does **not**: authorize rollout or production deployment; close
[#35](https://github.com/agent-federation/dsh-superagent-prototype/issues/35) (open for the
host-plane residual); make the broker a per-Ticket grant (K-11.1); or constitute evidence for any
K-3 control. [#93](https://github.com/agent-federation/dsh-superagent-prototype/issues/93) remains
the work that closes the host plane.

**Stale documentation in the tree.** Several committed documents still carry the superseded
"AC-36 not run" wording (`docs/012` §3.1, `docs/006`,
`docs/acceptance/issue-35-c2-acceptance-harness.md`, `docs/runbooks/c2-disposable-contour.md`,
`docs/runbooks/c2-demo-instance.md`). This ADR does not
edit them: correcting C-2 evidence documents is outside this design PR's scope and would change the
C-2 record. They are listed here so no reader has to reconcile this ADR against them silently, and
their correction needs its own change.

[ac36]: https://github.com/agent-federation/dsh-superagent-prototype/issues/35#issuecomment-7972646353
[ac36-merged]: https://github.com/agent-federation/dsh-superagent-prototype/issues/35#issuecomment-7972712534

### 7.4 Reduced mode

K-12.2 names a **reduced mode** for a host that cannot establish a required boundary. Without an
enumerated capability set, "reduced mode" is a euphemism for "unsafe mode", so this section fixes
its content. **Status: Proposed (K-12.2). Not implemented.**

| Capability | Reduced mode | Why it is safe there |
| --- | --- | --- |
| Read the panel and the Ticket store | **Yes** | Read-only, no execution |
| Inspect grants, audit, health and the reduced-mode reason | **Yes** | Read-only |
| Reply to already-delivered human messages in existing threads | **No** | Requires outbound connector operations, which are credential-bearing (K-7.b) and cross B-6b |
| Accept, route or dispatch new Tickets | **No** | Creates new executions, the exact capability a reduced-mode host must not have |
| Run any Worker, shell, job or tool | **No** | The boundary that would confine it is the one that failed |
| Mutate prompts, policy, settings or grants | **No** | Mutation authority is the control-plane capability whose failure triggered reduced mode |
| Resolve or use connector, GitHub or Telegram credentials | **No** | Reserved for the credential domain; a failed instance must not spend authority |
| Read `stateDir` secrets, the management token or the Docker socket (in the assumed separation) | **No** | Outside the reduced-mode account's reach by construction |

**Prohibition proof.** Reduced mode's entire capability set is `{read}`. Every prohibited boundary
in this document (B-1a, B-1b, B-2b, B-3, B-4, B-5, B-6a, B-6b, B-7) is crossed by a write or by a
credential-bearing operation; the two exceptions are B-2 (authentication), which reduced mode still
applies in full, and K-13 audit *append*, which the host performs about the instance, not about a
Worker. A read-only instance therefore crosses none of them: no execution is created (so no Worker
boundary is exercised), no outbound message is sent (so no destination boundary is exercised), and
no secret is resolved (so no custody boundary is exercised). Reduced mode is a **stop**, not a
filtering mode; there is no partial set and no per-Ticket exception to negotiate.

### 7.5 What C-2 does not isolate, by plane

C-2 is necessary and accepted; it is not sufficient. Each gap below is tagged with the plane it
belongs to, because the two planes are not the same problem:

**Host-plane gaps — present in every mode, D1 included (K-3's own subject):**

1. **The Main Session, plugin and in-process tools** from host state, credentials, the management
   token or the Docker socket. They are the same process/UID as the host
   ([§7.2](#72-exposure-by-execution-mode)).
2. **The broker from the deployment account.** The broker runs as the service user with the
   deployment account's GitHub authority. It narrows *operations* (subcommand allowlist, `gh api`
   validation, no repository-root mutation, no direct ref manipulation) but not the *actor*: a
   Worker can use any repository the deployment account can reach (O-C3). This is a host-plane
   gap even though the *fallout* is a Worker acting beyond its Ticket.
3. **The broker degraded-mode decision** from any host-plane process. Recovery and quarantine state
   are host files the account can write.
4. **Connector credentials**, which are stored under the service UID even when resolution is
   host-side.
5. **The management API from a service principal**, which holds the token instead of forging it
   (K-3.b/K-3.c).

**Worker-plane gaps — M-sandboxed only (the authority, not the access):**

6. **Per-Ticket authority.** An M-sandboxed Worker cannot read state or credentials, but the broker
   will perform any allowlisted operation for its Assignment against any repository the deployment
   account can reach (K-11.1, #101).
7. **Telegram runtime gate.** Credentials are not in the container, but that has never been proven
   at runtime for the Telegram token (#99).

**Mode gap:**

8. **The default configuration**, where `sandbox.enabled: false` means the Worker is M-same-uid
   rather than confined; D0-FC (§7.1.1) governs whether it may run at all.

## 8. Consequences and implementation reality

The architecture in section 6 is **not a free refactor**. The current runtime depends on running
everything in one account and one process:

| Current dependency | Conflicts with | Consequence |
| --- | --- | --- |
| DSH plugin is in-process by design; tools, skills and adapters are loaded into the DSH runtime | K-9 (plugin sandbox), B-4 | A plugin sandbox requires either an out-of-process tool host or a DSH-side capability model; a pure in-TS module split is not a boundary |
| The management token is read by the host launcher, the panel bootstrap and every management call | K-7.a, K-3.b | Moving custody to a broker changes the launcher, the bootstrap route and rotation (delete-and-restart today) |
| The Telegram token is resolved inside the host process through `resolveCredentialRef`, and adapters run in-process | Rule 6.1.1, K-7.b | Adapters must become clients of the credential broker; leaving adapters in the plugin host and relying on redaction is explicitly rejected (§6.1.1) |
| Every authenticated management call carries one instance token, and the panel bootstrap hands it to the browser | K-3.b, K-3.c | Service and operator principals must be separated (already separable for reads, but the bootstrap route and the launcher must move to a service principal without mutation authority) |
| `gh`/`lark-cli` shims are written into the Worker PATH when the sandbox is off | K-8.a, K-8.b | Removing them changes the default Worker toolchain |
| The broker acts with the deployment account and its request header carries only `op` + raw `argv`/`refs` | K-10, K-11.1, K-11.3, K-11.4 | Per-Ticket authority needs a protocol version bump, a grant store, generation checks and a replay cache (§6.2.1), plus either per-Assignment installation tokens or a grant filter over the session; freshness (§6.2.2) adds a coordinator-owned signed revision watermark or a shared-store transaction, and both are new infrastructure |
| The Main Session reads Trigger text, linked documents and worker reports directly, and the router preset has no input gate | K-12.4 | Until a Main Session input boundary exists with its own adversarial evidence, D1 must refuse external input, which is why the D1 row of §7.1 and the D1 column of the §7.1.1 decision table both say so |
| Triggers, comments, reports and summaries are stored and delivered as plain text, and nothing records what a derived chunk was produced from | K-12.1, K-12.3 | Provenance and lineage must be persisted for every chunk and every derivation, derived content must stay inside the same delivery path as its inputs, and D0 needs a quarantine area no Session can read — otherwise the taint rules cannot be evaluated at all |
| Session content is pushed to a running Session as soon as it arrives (notices, effect queue, thread subscription fan-out) | K-12.3 | The attachment gate inserts a mandatory evaluate-then-deliver step into every one of those paths; "deliver now, evaluate later" is not an acceptable implementation of this contract |
| Rootless Docker requires the socket under `/run/user/<uid>` of the account that runs containers | K-6 | Separating the container manager account means moving the Docker socket, the `BROKER_FS` ownership and the Assignment directory ownership to that account |

**Therefore:** this ADR records the target and the constraints. It does not schedule or authorize
the refactor. Any slice that needs to break an existing interface (launcher, bootstrap route,
broker ownership, worker toolchain) must say so explicitly in its own design and get an owner
decision.

## 9. What C-3 does not isolate today

This is the honest current-state table. It is the input to the slice issues and the list a reviewer
should check before any K-3 claim is made.

One row per independently assessable control or gap, so no row mixes a present and a missing
mechanism. Compound claims are split exactly as in
[section 5](#5-threat-scenarios-and-proposed-controls).

| # | Claim (one control) | Control | Mode(s) it applies to | Current status |
| --- | --- | --- | --- | --- |
| 1 | Main/plugin compromise cannot read host state, credentials, token or Docker socket | K-1, K-2 | Host plane | **Absent** (code-level tool confinement only) |
| 2a | An M-sandboxed Worker cannot regain host authority through inherited fds, mounts, env or local sockets | K-2 (with C-2 evidence) | M-sandboxed | **Implemented** for the C-2 Worker plane; AC-36 fleet **PASS** (§7.3) |
| 2b | An M-same-uid Worker cannot regain host authority | K-12.1, K-12.3 | M-same-uid | **Absent** (no boundary exists in this mode; the taint-aware D0 gate and the late-attachment gate must prevent the mode from running anything that touches external content) |
| 3 | GitHub operations are scoped to the Ticket/repository grant | K-11.1 | Both | **Absent** (O-C3; §6.2.1 is the proposed contract) |
| 4 | Failure to establish a required boundary fails closed | K-12.1, K-12.2, K-12.3 | Both | **Partially implemented / unverified** (sandbox startup fails closed; the taint-aware gate, the late-attachment gate and reduced mode are proposed only) |
| 5a | Every management request is authenticated | K-3.a | Host plane | **Implemented** (per-instance token, §4 B-2) |
| 5b | The management token is not readable by same-UID code | K-3.b | Host plane | **Absent** (file in `stateDir`) |
| 5b.1 | A service credential cannot mutate any management route | K-3.c (scope half) | Host plane | **Implemented at the code level** (C-3a.1: the service principal holds read scopes only, every mutation route is operator-only, and each route is tested for both principal kinds) |
| 5c | Management operations require a named, scoped, revocable operator credential | K-3.c | Host plane | **Partially implemented** (C-3a.1: named operator principal, explicit read/mutation scopes, optional expiry and revocation in process memory; **Absent**: issuance/revocation endpoints, persistent custody, default short TTL, audit) |
| 6 | Worker-originated mutation of prompts/policies/settings is impossible | K-5 | Both | **Partially implemented at the code level** (C-3b.1: a save tool call outside the main Session is refused by the Session identity, so a Worker, a subagent or a reviewer Session reaches no save path; M-sandboxed governance paths are not mounted; M-same-uid direct writes to the store and the state directory remain **Absent** until K-1/K-2) |
| 7 | The Telegram token is unavailable to Workers at runtime | K-8.a | Both | **Partially implemented / unverified** (no file in an M-sandboxed container and host-side resolution, but same-UID storage and the runtime gate never recorded) |
| 8 | Workers cannot alter host-owned audit records | K-13 | Both | **Absent** for the main store; broker records are host-owned but not tamper-evident |
| 9 | Each execution has an explicit, inspectable capability set | K-10 | Both | **Absent** (uniform worker surface) |
| 10 | A revoked or superseded grant cannot authorize a new credential-bearing operation | K-11.4 | Both | **Absent** (no grant model, no dispatch ticket and no linearization point) |
| 12 | External content cannot reach the Main Session without a boundary | K-12.4 | Host plane | **Absent** (the Main Session reads external text directly, so D1 refuses external input **always**; a verified K-12.4 makes the deployment D2) |
| 11 | Derived content cannot launder the trust of what it quotes | K-12.1 | Both | **Absent** (no lineage is recorded, so nothing can be propagated) |
| 13 | The reviewer Session cannot perform privileged actions | B-4a | Host plane | **Implemented** as an in-process tool guard; **Absent** as an OS boundary (its read-only surface is not host isolation) |
| 14 | A reviewer finding is treated as derived content when it drives an execution | K-12.1 | Host plane | **Absent** (no taint is recorded for reviewer output) |

## 10. Mapping to acceptance criteria

Each row restates the acceptance criterion of the slice in the issue's own words (shortened) and
states how this ADR constrains it, and **assigns that criterion to exactly one sub-control**, so
the criterion can be accepted or rejected on its own. The slices own their criteria; this table only
traces them. **Merging a slice does not ratify the threat model, and accepting the threat model does
not authorize any slice**: each slice still needs its own contract, criteria and implementation
review, and K-1, K-2, K-6, K-7.a and K-9 are targets rather than commitments (§5).

### #93 — C-3 parent

| Criterion (from #93) | ADR section | What the ADR requires of it |
| --- | --- | --- |
| Main/plugin compromise cannot read state, credentials, management token or Docker socket | §2, §3.2, §6.1, §7.2 | Needs OS-level separation (K-1, K-2, K-6), not tool confinement; must state which assets remain reachable |
| Worker cannot regain host authority through inherited fds, mounts, env, local sockets | §3.3, §7.2, §7.3 | M-sandboxed: cites the AC-36 row as C-2 evidence. M-same-uid: no boundary exists, so the criterion is satisfied only by D0-FC (K-12.1) refusing the mode — a FAIL for the criterion itself, not a skip |
| GitHub operations scoped to Ticket/repository grant | §2 A8, §5 S-7, §6.2.1 | Requires K-11.1 (caller + grant binding) and K-11.3; the existing K-11.2 operation allowlist alone does not satisfy it |
| Failure to establish a required boundary fails closed | §5 K-12.1, K-12.2, K-12.3, §7.1.1, §7.1.2, §7.4 | D0-FC plus taint propagation (K-12.1) is the testable rule for external content, and K-12.3 is the same rule on the late-attachment path; reduced mode is a read-only stop with an enumerated capability set |

### #97 — C-3a management authentication and authorization

| Criterion | ADR section | What the ADR requires of it |
| --- | --- | --- |
| Unauthenticated requests rejected even from loopback / forged Host/Origin | §4 B-2, S-10 | K-3.a — already **Implemented** with the per-instance token; keep as regression |
| Tokens scoped and cannot perform unauthorized mutations | §4 B-2b, §5 K-3.b, K-3.c, S-11, §6.1.2 | K-3.c — scopes separate read-only inspection from mutation; a token read from `stateDir` (or a service principal presenting the instance token) must not confer operator mutation authority |
| Expired, revoked, malformed, wrong-scope credentials fail closed | §5 K-3.c, K-3.b | K-3.c — revocation must not be delete-and-restart only; custody (K-3.b) is what keeps a revoked credential unreachable |
| Sensitive management actions produce attributable audit records | §5 K-4, §6.1.2 | K-4. Attribution needs a named operator principal distinct from the instance token |
| Tests cover every route, alternate methods, error paths | §10, §7.1.1 | K-3.a and K-3.c — every route is tested against both principal kinds (service and operator); denial paths return the same generic error |
| Docs distinguish network-origin checks from authentication | §4 B-2 | Already stated in `docs/010`; keep |

### #98 — C-3b configuration and policy mutation paths

| Criterion | ADR section | What the ADR requires of it |
| --- | --- | --- |
| All mutation paths enumerated and host-enforced | §2 A5, §3.1, S-2 | K-5. Enumeration must include panel routes, `orchestrator_*` tools, settings save paths, prompt files and connector config |
| Worker-originated mutation denied and tested | §3.3 T-3c, S-2, §7.2 | K-5. Denial must be an OS/host check, not a capability-guard name list; in M-sandboxed the governance paths are not mounted, in M-same-uid only D0-FC plus an OS check can help |
| Capability-expanding / security-weakening changes require the defined approval path | §5 K-5, K-3.c, S-12 | K-5. Approval path is an **operator** credential (K-3.c) with a recorded reason, never the service principal |
| Audit records identify actor, target, previous/new version or digest, authorization context | §5 K-4, §6.1.2, §14 | K-4. Previous/new digest is required for prompts and policies; an undiggable change is not auditable, and the actor is the operator principal |

### #99 — C-3c connector credentials and Telegram gate

| Criterion | ADR section | What the ADR requires of it |
| --- | --- | --- |
| Runtime tests prove Workers cannot read the Telegram token | §3.3, §6.1.1, S-3, S-4 | K-8.a — must be proven under each deployed mode: M-sandboxed (no token in env/files/tool output) and M-same-uid (the honest result is that it **is** reachable, so the criterion can only pass in M-sandboxed and must be reported as FAIL for D0) |
| Logs, errors, traces, tool responses do not disclose secrets | §5 K-8.a, §6.1.1 | K-8.a — diagnostic snapshot (`docs/014`) must be included; redaction is defence in depth, not the boundary |
| Rotation/revocation documented and tested | §5 K-8.b, K-7.a | K-8.b — custody change must keep rotation possible without a full restart |
| Docs distinguish implemented from unverified runtime behaviour | §9, §7.3 | This ADR's status vocabulary and per-row evidence citation |
| No production/private-data pilot on prompt-level restrictions alone | §7.1.1, §7.1.2, §7.4 | K-12.1/K-12.2/K-12.3. D0 is not a pilot tier for private data: any externally sourced content, however trusted its sender, keeps D0 refused, and reduced mode is read-only |

### #100 — C-3d host-owned audit and evidence integrity

| Criterion | ADR section | What the ADR requires of it |
| --- | --- | --- |
| Worker cannot alter or delete host-owned audit records | §4 B-5, S-8, S-15 | K-13. Requires storage outside the writable set of both Worker modes **and** of the host plane; the main SQLite store does not qualify |
| Records reconstruct the authorization context for sensitive actions | §5 K-4, §6.2.1 | K-4. Actor/principal, runtime, Ticket/Assignment identity and generation, grant id/generation, target, action, result, artifact refs |
| Integrity checks detect modification, truncation, reordering within stated guarantees | §5 K-14 | K-14. The guarantee must be stated (hash chain = tamper-evident, not tamper-proof against the key holder) |
| Docs distinguish operational logs/reports from independently verified evidence | §9 | Worker reports are operational data; the DSH host is not the verifier |

### #101 — C-3e per-Ticket capabilities and credential grants

| Criterion | ADR section | What the ADR requires of it |
| --- | --- | --- |
| Each execution has an explicit, inspectable capability set | §5 K-10, S-6 | K-10. Inspectable from the panel and the audit record |
| Out-of-scope tool/credential access denied by host-enforced code | §6.2, §6.2.1 | K-11.1. The capability guard is not sufficient; the broker must check at point of use, with the caller principal and grant binding of §6.2.1 |
| Grants bound to Ticket/Assignment, expire and revoke as specified | §5 K-10, §6.2.1, §6.2.2 | K-11.1 for the binding and K-11.4 for freshness: the grant record's identity, generation, audience, scopes, expiry and revocation semantics are fixed in §6.2.1, and revocation or a generation/Policy change takes effect on the next request with fail-closed behavior when freshness cannot be established |
| Tests cover cross-ticket reuse, escalation, expired, revoked | §5 S-7, S-9, S-16, §6.2.1, §6.2.2 | K-11.1 and K-11.4. Each case maps to a named refusal code (`binding_stale`, `grant_scope`, `grant_expired`, `grant_revoked`, `replay_detected`, `authorization_stale`); cross-Ticket reuse via a second capability, a host-plane adapter or a stale snapshot (S-16, S-17) is the key adversarial case |
| MCP and broad execution tools remain disabled until verified | §5 K-9, K-10 | K-10. MCP is absent today; keep it absent until a grant model exists |

## 11. Open questions

1. **K-2: one account or several?** A single dedicated coordinator account is simpler; several
   accounts (core / credential broker / container manager) is stronger but multiplies IPC, socket
   paths and systemd-scope ownership. Which does the operator want to provision first?
2. **Broker IPC latency is an implementation question, not a custody question.** The custody
   model is decided (Rule 6.1.1, §6.1.1): the holder is the actor and the plugin host never holds a
   credential. What remains open is how the round trip is made cheap enough — pooling, a
   streaming-friendly request shape, or batching — because LLM streaming makes per-token IPC
   non-trivial. A slow design does not reopen the custody model.
3. **Token custody without a file.** If the management token cannot live in `stateDir` (a file the
   service user owns), where does it live, and how does the launcher and the panel bootstrap get
   it?
4. **GitHub credential narrowing for K-11.3.** Per-Assignment GitHub App installation tokens with
   short TTL, or a broker-side grant filter over the deployment account session? The first is a
   credential boundary, the second an authorization boundary only. This is **not** open for
   K-11.1: the caller/grant binding of §6.2.1 is required either way, and K-11.3 is required before
   O-C3 can be called closed.
5. **Where does the audit store live** if both the Worker host and the DSH host can write
   everything the operator's account writes? Append-only device, separate account with write-only
   access, or an operator-held key signing a hash chain?
6. **What is the minimum tier to authorise production Tickets** with external input? Only D2
   can, because D1 has no Main Session input boundary (K-12.4) and refuses external input
   unconditionally; verifying K-12.4 makes a deployment D2 rather than relaxing D1. What remains
   open is the **evidence bar** for calling K-12.4 verified, not whether D1 may ever accept
   external content.
7. **Sandbox-off default.** Do we turn `sandbox.enabled` default to fail-closed (start only when
   the sandbox can be provisioned) or keep D0 as an explicit opt-in? D0 never accepts external
   input either way. Either answer is subject to
   D0-FC (§7.1.1): there is no warning-and-proceed path in D0 in any configuration, and under
   the taint rules D0 admits only surfaces with no externally sourced content.
8. **Who may declassify content, and how narrowly?** §7.1.1 rule 4 lets an operator declassify a
   named chunk. Is that decision per chunk, per Ticket or per Source-and-sender pattern, and which
   principal kind may take it? The rule is normative; the granularity is open.
9. **Where does the freshness watermark live** when the broker and the coordinator do not share a
   store (§6.2.2)? A signed file, a small service, or the audit store with a dedicated append-only
   channel? Whichever is chosen, the broker must fail closed when it cannot read it.
10. **Plugin trust model.** Is the plugin a first-party trusted component for C-3 (in-process
    allowed, module boundary only), or do third-party plugins exist and thus need K-9?

## 12. Rejected alternatives

| Alternative | Why rejected |
| --- | --- |
| **Close C-3 with prompt hardening and the Main Session tool-surface confinement** | Tool confinement is not an OS boundary. Same-UID code can read state and the Docker socket regardless of whether the Main Session has a `read` tool. Existing docs already say this (`docs/012` §7). |
| **One dedicated Unix account for the whole deployment** | Already available and insufficient: it isolates the deployment from the operator but not Workers, plugin and Main from each other (012 §7 item 1). |
| **Make the Worker sandbox the C-3 boundary** | C-2 by construction protects the Worker *from* the host, not the host *from* its own trusted code. C-3 addresses the control plane, which C-2 leaves to the operator's own account. |
| **Managed/remote sandboxes (E2B, Modal/Sandcovery) as the C-3 answer** | The pilot (`docs/experiments/2026-12-23-managed-sandbox-pilot.md`) moves the Worker plane off-host; it does not change host accounts or per-Ticket authority. Provider isolation is provider-reported, not attested. |
| **A microVM for the whole host** (B2a PoC) | The microVM PoC (`docs/experiments/2026-12-23-microvm-b2a.md`) is a worker-execution experiment. Moving the DSH host itself into a VM is a much larger change and still needs the per-Ticket grant and audit work. |
| **Rely on the capability guard as the plugin boundary** | The guard is a policy check in trusted code in the same process; a compromised tool can bypass it or call the underlying API directly. It is a defence in depth, not a boundary. |
| **Symlink/mount tricks only** | Cannot hide the Docker socket or state from the same UID: the process can re-derive the paths. |
| **User namespace alone for the DSH host** | A plain user namespace as the service user still maps to a namespace with access to its own files and `/run/user/<uid>/docker.sock`; the boundary has to be the account/namespace pair plus socket restrictions (C-2 and K-6 together). |
| **Audit via the existing SQLite store plus `chattr +i`** | Root can clear the immutable flag and the store is writable by the account that runs the Workers when the sandbox is off; the guarantee would be unstated and untestable. |
| **Per-Ticket GitHub grants purely through prompt instructions** | Prompt-level restriction; O-C3 is explicitly a technical residual. |
| **Run credential-bearing adapters inside the plugin host and rely on redaction** (credential custody option 2: "adapter executes inside the credential trust domain") | Rejected in §6.1.1. If the adapter runs in `dsh-plugin` it has the credential and the plugin host is no longer secret-free; if the credential stays behind IPC the adapter is just the broker with a wider surface. Redaction protects diagnostics, not the boundary. |
| **Source or sender allowlisting as a D0 trust decision** | Rejected in §7.1.1. An allowlisted GitHub sender, chat participant or document owner can still submit prompt injection; the allowlist establishes *who wrote it*, which is provenance, not that the content may drive an M-same-uid execution. D0 instead requires an empty taint set. |
| **Classifying derived content by its producer** ("a Worker report is in-process, so it is trusted") | Rejected in §7.1.1. It launders taint: a report that quotes an issue carries the issue's injection. Taint is inherited through lineage, and relaying content through the host or a Worker never clears it. |
| **Check the authorization, then dispatch a moment later** (no dispatch ticket) | Rejected in §6.2.2. Reading a revision and dispatching after the check leaves the exact window the reviewer asked about; the operation starts only when a single-use, revision-bound ticket is accepted at the linearization point, so a revocation and a start are ordered against each other. |
| **Deliver first, re-evaluate later** for chunks that arrive during a run | Rejected in §7.1.2. Any window in which the Session can read a chunk before the decision is a bypass; the chunk is quarantined and delivered atomically with an `allowed` decision. |
| **TTL-only caching of the broker's authorization state** | Rejected in §6.2.2. A cache entry that is trusted because it is young keeps authorizing after a revocation; freshness is decided by revision ordering and a failed probe is a refusal. |
| **Treat process identity (SO_PEERCRED/cgroup) as the broker's authorization** | Rejected in §6.2. It proves *which process* is calling, not *what it may do for which Ticket*; a valid container peer with a valid capability would otherwise be a confused deputy (S-16). |
| **A single compound status per component ("the API is secure", "the broker is scoped")** | Hides a missing sub-control behind a present one: an implemented HTTP token beside an absent OS secret boundary, or an implemented operation allowlist beside an absent per-Ticket grant. Rejected in favour of one label per sub-control ([status granularity](#status-granularity)). |

## 13. Out of scope

- C-2 Worker container changes that are already accepted.
- Production rollout or deployment authorization.
- Changing the C-2 acceptance evidence or its manifest.
- Implementation of any slice in this ADR.
- Federation identity, delegation or PAP integration (see 012).
- Confidentiality classification (K-16) beyond naming it as a boundary gap.

## 14. Review notes

This document was prepared as a design draft and is maintained against `main` at `05b6b63`; the
baseline is restated in the header and advanced with each revision (see §14.6). It changes
documentation only. It does not modify host code, fleet configuration, `BROKER_FS`, credentials
or the management token. It has not been merged and must not be merged without the owner's decision
on the open questions in section 11.

Every "Implemented" row refers to code in this repository; every "Proposed" row refers to a control
that is not enforced today. No row in this document asserts that K-3 is satisfied.

### 14.1 Revision record

**Revision 2** (the first revision) addresses the reviewer findings on PR #103. Each finding and
where it is resolved:

| # | Reviewer finding | Where it is resolved |
| --- | --- | --- |
| 1 | High — C-2/AC-36 acceptance evidence is stale in §3.3, §7.1 and §9 | §3.3 (AC-36 run `c2-ac36-2026-12-23-2`, PASS 7/7, cited to #35 [#7972646353](https://github.com/agent-federation/dsh-superagent-prototype/issues/35#issuecomment-7972646353), merged `57a1c61`/PR #88 per [#7972712534](https://github.com/agent-federation/dsh-superagent-prototype/issues/35#issuecomment-7972712534)); §7.1 tier table; §7.3 per-row evidence table including AC-44, which is **not** claimed; §9 rows 2a/2b. The scope limit is stated: this is C-2 evidence, not rollout, not #35 closure, not C-3. Stale in-tree documents are listed, not silently edited |
| 2 | High — broker requests are not bound to an authenticated caller and a specific grant | New §6.2.1: caller principal and role, Ticket/Assignment identity **and generation**, grant id/generation/audience/scopes/expiry/revocation, replay cache, scope evaluation of the payload, ordered point-of-use validation with stable refusal codes; K-11 split into K-11.1/b/c; S-16 and S-17 added |
| 3 | High — credential custody between `dsh-creds` and `dsh-plugin` | New §6.1.1 with normative Rule 6.1.1 (holder is actor), the option-2 model explicitly rejected, a per-credential holder/actor/result table, and the adapter-placement consequence; new §6.1.2 separating operator, service and Worker principals; K-7 split into K-7.a/b, K-8 into K-8.a/b, K-3 into K-3.a/b/c |
| 4 | High — D0 fail-closed behavior is not normative | New §7.1.1: invariant D0-FC, definitions of inbound input chunk, evaluated surface and untrusted input, a trust classification with an explicit `unclassified` state and the host as classifier, the enforcement point (host dispatch gate), an exact per-condition outcome table, no warning-and-proceed path, an eight-case testability plan, and what D0-FC does not do; new §7.4 enumerates the reduced mode and proves its read-only capability set crosses no prohibited boundary; K-12 split into K-12.1/b |
| 5 | Medium — status taxonomy is not internally consistent | [Status granularity](#status-granularity) rule plus split sub-controls (K-3, K-7, K-8, K-11, K-12), split boundaries B-1a/B-1b and B-2/B-2b and B-6a/B-6b, split asset rows, and a §9 table with one control per row. Control IDs were also renamed from `C-n` to `K-n` after the split, because `C-1.a…C-3.c` would have collided with the established slice names C-2/C-3/C-3a |
| 6 | Medium — same-UID claims are not qualified by execution mode | [Execution modes](#execution-modes) (M-sandboxed / M-same-uid), the new §7.2 mode × exposure matrix, and mode qualifications on §1, §2 (all nine assets), §3.1–§3.3, §4, §5, §7.1, §7.5 and §9 |

### 14.2 Revision 3 — second review round

**Revision 3** addresses the three items raised in the advisory review of PR #108
([6472117772](https://github.com/agent-federation/dsh-superagent-prototype/pull/108#pullrequestreview-6472117772)).

| # | Reviewer finding | Where it is resolved |
| --- | --- | --- |
| 1 | P1 — D0-FC treats provenance as trust and can launder tainted content | §7.1.1 rewritten around a new invariant **D0-PT**: provenance (source, sender, producer) is recorded metadata, never a dispatch reason; a separate **content-blind trust decision** over {provenance, taint, authorization} is the only input to the gate; six **taint propagation rules** make every derived chunk inherit the taint of its lineage and forbid any producer from clearing it; declassification needs positive evidence (host code that read nothing, or an operator action under K-4/K-5). The outcome table now refuses D0 for **any** externally sourced content, however trusted the sender, and for derived chunks that restate authority. Twelve test cases, including one that fails a decision function handed chunk text |
| 2 | P1 — late-attached input can bypass the Assignment-time gate | New §7.1.2 with invariant **D0-LA**: quarantine-then-decide, decision atomic with delivery, refusal leaves the Ticket/Assignment state defined and audited, the running Assignment is never widened, and failure is refusal. §7.1.1's enforcement-point table names both gates and states that every chunk reaches a Session through exactly one of them |
| 3 | P2 — broker authorization snapshot needs revocation freshness | New §6.2.2 with invariant **K11-FR**: a coordinator-owned authorization tuple with a monotonic revision, a transactional current-state mode and a watermark mode with fail-closed invalidation, seven freshness rules (no TTL-only caching, zero staleness for revocation and generation changes, clock independence, Policy/Mandate invalidation, audit carries the decision basis) and seven test cases. §6.2.1 no longer says the broker verifies against a snapshot; it references §6.2.2, and the audit step records the revision |

Supporting edits: controls **K-12.3** (late-attachment gate) and **K-11.4** (authorization
freshness) added; K-12.1 redefined as the provenance/taint split; scenarios **S-18** and **S-19**
added and S-16 extended; sections 6.3, 8, 9, 10, 11 and 12 updated to match.

### 14.3 Revision 4 — third review round

**Revision 4** addresses the three items in the follow-up audit of PR #108
([6472235491](https://github.com/agent-federation/dsh-superagent-prototype/pull/108#pullrequestreview-6472235491)).

| # | Reviewer finding | Where it is resolved |
| --- | --- | --- |
| 1 | P1 — the D1 decision row permits external input while the host plane stays outside the boundary | §7.1.1's decision table is now keyed by the **dispatch profile that the boundaries actually establish**, not by the tier's name; `D1` refuses external content (`refused_host_plane_boundary`) unless the host-plane input boundary **K-12.4** is in force with recorded acceptance evidence, which is the D2 boundary. The §7.1 tier table, its intro paragraph and open question 6 were changed to make the same claim, and test (h1) fails the suite if the two tables ever disagree. New control **K-12.4** with its own evidence requirement; §8 records why the Main Session needs it; §9 row 12 records it as absent |
| 2 | P1 — explicit declassification conflicts with sticky Ticket-level taint | §7.1.1 rule 6 is now a **two-level** contract: (a) declassification applies to exactly one immutable chunk **version** by hash and never to its descendants, whose lineage keeps the original; (b) the Ticket's `ticketTaint` is monotone over everything that ever entered its surface and is **not** reduced by (a); (c) the only Ticket-level reset is a **re-mint** — end the Ticket and create a new one with a recorded decision, and that new Ticket is still refused external content in D0/D1. Rule 4(b) points at rule 6, and the tests are split into (g) chunk-version declassification, (h2) declassification does not reset Ticket taint, (h3) a new summary over a declassified original stays tainted. The previous test (g) and rule 6 no longer conflict |
| 3 | P1 — K11-FR has no linearization point for starting an external operation | §6.2.2 rewritten around a **dispatch ticket** and a **revocation barrier**. The operation starts only when the dispatch authority accepts a single-use `{ticketId, nonce, s, revision, operation digest, startedAt, expiry}` ticket, and the `started` commit is the linearization point; a revocation and a start are serialized, so one wholly precedes the other. The reviewer's exact ordering (decide at `N`, revoke commits `N+1`, then start) now **refuses the start**. A crash between `started` and the external call is reported as `started, outcome unknown`, blocks new tickets for that grant until an operator reconciles it, and is never silently retried; a revocation fences an in-flight call and records `fencedBy`. Eight freshness rules and eleven test cases replace the previous ones |

Supporting edits: K-11.4 restated to cover the linearization point; rejected-alternative entry for
"check then dispatch a moment later"; §8, §9 and §11 updated.

What revision 4 deliberately did **not** change: the taint model itself, the late-attachment gate,
the credential-custody rules and the C-2 evidence record, all of which this round accepted.

### 14.4 Revision 5 — fourth review round

**Revision 5** addresses the two P1 items and the P2 item in the review of Revision 4
([6472325914](https://github.com/agent-federation/dsh-superagent-prototype/pull/108#pullrequestreview-6472325914)).

| # | Reviewer finding | Where it is resolved |
| --- | --- | --- |
| 1 | P1 — the D1 decision row contradicts the D1/D2 profile boundary | The conditional D1 exception is **removed**. §7.1.1 states that **D1 refuses external content unconditionally** and that verifying K-12.4 does not relax D1 — it makes the deployment D2; "no conditional exception moves D1 into D2". The decision table row, the governing consequences, the canonical test list (test 8 asserts the profile switch rather than a D1 exception), the §7.1 D1 tier row, the K-12.4 control text and open question 6 all say this one thing |
| 2 | P1 — declassification and sticky Ticket taint lacked an unambiguous dispatch rule | §7.1.1 now defines **two named values**, `surfaceTaint` (what the Session would read now) and `ticketTaint` (monotone over everything that ever entered the surface), and a **governing rule**: D0 and D1 check `ticketTaint`; D2 checks `surfaceTaint` with `ticketTaint` informational. Declassified external-origin content therefore **never** enters a D0/D1 dispatch surface — declassification lowers `surfaceTaint` only and the chunk stays external in `ticketTaint`. Rules 4–6, the glossary, invariant D0-PT, the decision table, consequences, tests 1–13 and §9 row 12 were updated to use the named values |
| 3 | P2 — duplicated and garbled normative text | The repeated "Consequence, stated plainly" fragment and the duplicated `(f)`/`(g)` test material are **removed**. The tests are now a single canonical numbered list of 13, each mapped to a rule or table row, with rules 4–6 referring to those numbers instead of re-describing them |

What revision 5 deliberately did **not** change: the taint propagation rules themselves, the
late-attachment gate, the dispatch-ticket linearization point and the credential-custody rules,
which this round accepted.

### 14.5 Revision 6 — fifth review round

**Revision 6** addresses the P2 item in the review of Revision 5
([6472361355](https://github.com/agent-federation/dsh-superagent-prototype/pull/108#pullrequestreview-6472361355)).

| # | Reviewer finding | Where it is resolved |
| --- | --- | --- |
| 1 | P2 — the threat-model baseline does not account for the merged reviewer Session preset (PR #107) | The header baseline is advanced from `e593cf1` to **`05b6b63`** and says what that commit added. New **§3.1a (T-1r)** inventories the reviewer Session: the `dsh-superagent-reviewer` preset, `REVIEWER_TOOLS`, `reviewerCapabilityDenial()` and `Sessions.reviewerOnly`, with a row-by-row status showing each property as an **in-process tool-surface guard**, never an OS boundary. New boundary **B-4a** (reviewer Session vs privileged actions) is **Implemented** as a tool guard and **Absent** as an OS boundary; the §7.2 exposure matrix gains a reviewer column showing the same host-plane residual; §9 gains rows 13 (the guard) and 14 (reviewer output as derived content for taint). Appendix A points at the three files that implement it. The reviewer's own read-only property is explicitly not cited as host isolation, and its findings are treated as **derived content** under §7.1.1 |

What revision 6 deliberately did **not** change: the taint model, the D1/D2 profile rule, the
dispatch ticket and the credential-custody rules, which this round accepted.

### 14.6 Revision 7 — sixth review round

**Revision 7** addresses the P2 item in the follow-up review of Revision 6
([6472399162](https://github.com/agent-federation/dsh-superagent-prototype/pull/108#pullrequestreview-6472399162)).

| # | Reviewer finding | Where it is resolved |
| --- | --- | --- |
| 1 | P2 — the §7.2 reviewer row can be read as claiming the Session itself reads the assets | The row now states both layers explicitly: **through its guarded tool surface** the reviewer reaches nothing on the asset list, and **through the same-UID host process that hosts it** state, credentials and the Docker socket are reachable, with the guard providing **no process-level isolation**. §7.2 gained a preamble that separates those two questions for every actor, and the §3.1a rows were reworded to match (one row for the guarded surface, one for same-UID code) |

This round is wording precision only; it changes no control, status or guarantee, and it keeps
ratification of the threat model distinct from implementation authorization for #97–#101.

What the revisions together deliberately did **not** change: the architectural direction (K-1, K-2, K-6, K-9 and
the four roles), the C-2 acceptance evidence itself, and the authority boundary — accepting this ADR
ratifies the threat model and direction only, and authorizes no slice.

## Appendix A. Current implementation anchors

Pointers that a reviewer can use to check the "Implemented" and "Partially implemented" rows
against code. Line-level claims are deliberately avoided; this ADR is a design record, not an
audit of a fixed revision beyond `05b6b63`.

| Topic | Where to look |
| --- | --- |
| Worker sandbox configuration, `socketRoot`, `dockerHost`, release directory | [`src/sandbox/config.ts`](../../src/sandbox/config.ts) |
| Rootless Docker backend: attestation, capability delivery, teardown | [`src/app/sandbox-docker.ts`](../../src/app/sandbox-docker.ts) |
| Per-Assignment broker lifecycle and `BROKER_FS` checks | [`src/app/worker-sandbox.ts`](../../src/app/worker-sandbox.ts) |
| Broker protocol, host `gh`/`lark-cli` contexts, host Git gate | [`src/sandbox/broker.ts`](../../src/sandbox/broker.ts), [`src/sandbox/commands.ts`](../../src/sandbox/commands.ts), [`src/sandbox/gate.ts`](../../src/sandbox/gate.ts) |
| Worker container environment allowlist and shell target | [`src/sandbox/worker.ts`](../../src/sandbox/worker.ts), [`src/sandbox/worker-shell.ts`](../../src/sandbox/worker-shell.ts) |
| Management token creation, permissions and per-request check | [`src/app/token.ts`](../../src/app/token.ts), [`src/app/http.ts`](../../src/app/http.ts) |
| In-process capability guard and denial counters | [`src/app/capabilities.ts`](../../src/app/capabilities.ts), [`src/app/capability-denials.ts`](../../src/app/capability-denials.ts) |
| Main/Worker presets and Session tool surfaces | [`src/app/sessions.ts`](../../src/app/sessions.ts), [`cordis.patch.yml`](../../cordis.patch.yml) |
| Reviewer Session preset and its host-enforced read-only guard (§3.1a) | [`cordis.patch.yml`](../../cordis.patch.yml) (`dsh-superagent-reviewer-preset`), [`src/app/capabilities.ts`](../../src/app/capabilities.ts) (`REVIEWER_TOOLS`, `reviewerCapabilityDenial`), [`src/app/sessions.ts`](../../src/app/sessions.ts) (`Sessions.reviewerOnly`) |
| Worker PATH shims and credential environment | [`src/infra/environment.ts`](../../src/infra/environment.ts) |
| Telegram credential reference and redaction | [`src/sources/telegram-config.ts`](../../src/sources/telegram-config.ts), [`src/sources/telegram-api.ts`](../../src/sources/telegram-api.ts) |
| C-2 acceptance rows and evidence model | [C-2 acceptance harness](../acceptance/issue-35-c2-acceptance-harness.md) |
