# ADR: C-3 host, plugin and Main-process trust boundary

**Status:** proposed (design draft). Docs only. No implementation authorization, no host or fleet
change, no production state, `BROKER_FS`, credential or management-token change, and no merge
authorization.

**Scope:** the trust-boundary design for `agent-federation/dsh-superagent-prototype#93` (C-3,
which tracks the host/plugin residual of #35) and the control-plane slices #97, #98, #99, #100 and
Related: #101. Parent: #35. This document does one thing: it states what K-3 has to protect, from
whom, and what shape of architecture is proposed, so the five slices can be specified and accepted
independently.

**Baseline:** `main` at `e593cf1` (including #35 C-2/G3 Worker-plane sandbox U16-C, #95, and the
merged slices listed in `docs/` 000–014), plus the C-2 AC-36 evidence merged in `57a1c61`
(PR #88), which is newer than `e593cf1` and is cited from issue #35 rather than from the tree.
C-2 is the accepted Worker-plane baseline; this ADR does not reopen it, re-score it or change its
acceptance evidence — it reads that evidence and records its current status.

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
| **A5** | Prompts and policies | `prompts/` (dispatch, admission, worker, orchestrator, team), Policy in the database, `settingsPolicy` | Determines the authority of **future** executions and what a model is told is allowed | Host plane (always); a Worker in M-same-uid via direct writes or shell; in M-sandboxed only through broker-mediated writes to the Assignment directory (governance paths are not mounted) | **Partially implemented / unverified** (mutation paths not uniformly host-enforced) |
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
| **T-3c** Worker using legitimate authority off-task (either mode) | Act as the deployment account beyond its Ticket (O-C3); call the management API with a token it reads (M-same-uid only); write host-owned prompts/policies (M-same-uid only) | Broker `gh` allowlist restricts the **operation**, not the **Ticket grant**, and applies in both modes; the token is readable only in M-same-uid; mutation paths are not all host-enforced | **Absent** per sub-case: K-11.1 per-Ticket grant **Absent**; K-3.b OS secret **Absent**; K-5 host-enforced mutation **Absent** for M-same-uid |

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
| **B-2b** | Host vs an authenticated *instance* caller | Host control plane | Holder of the shared instance token (an operator UI *or* any same-UID process) | Distinguishing an operator from a service principal; bounding what the caller may do | Nothing: one token, unscoped, no operator identity, no revocation but delete-and-restart | **Absent** (K-3.c operator identity and scopes, K-3.b non-file custody, #97) |
| **B-3** | Ticket grants | Host grant authority | Worker acting for one Ticket | Operations, repositories, connectors and credentials outside the Ticket | Nothing: one uniform worker surface; the broker's per-request check binds a request to an Assignment, not to a narrowed grant | **Absent** (K-10, K-11.1, #101) |
| **B-4** | Trusted core vs plugin/in-process tools | Minimal core that owns secrets and policy | Plugin parts, tools, skills, adapters | Direct access to secrets, grants and audit writes | Nothing beyond the module boundary in TypeScript | **Absent** |
| **B-5** | Host audit vs everyone | Host-owned, append-only record | Host plane and Workers in either mode | Modification, truncation, reordering | C-2 broker operation records only; main store is same-UID SQLite | **Partially implemented / unverified**: broker records implemented, main store **Absent** (K-13, #100) |
| **B-6a** | Secret custody vs M-sandboxed Worker | Credential broker / host-side adapters | Worker container, prompts, logs, diagnostics | Raw credential bytes | No credential files or shims in the container; connectors are spent by the broker | **Implemented** for the C-2 Worker plane; not proven at runtime for the Telegram token (#99) |
| **B-6b** | Secret custody vs host plane and M-same-uid Worker | Credential broker | Everything else in the host account | Raw credential bytes | Secrets are same-UID files; Telegram is resolved host-side but stored under that UID | **Absent** (K-7.a custody, #99) |
| **B-7** | Content vs destination | Outbound channel | Chat reply content | Private-repository or private-chat material leaving through a wider channel | Destination allow check only | **Absent** |

Boundary B-1a is what C-2 provides and C-3 does not re-derive; B-1b exists only in M-same-uid and
is the mode D0 must refuse for untrusted input
([section 7.1](#71-deployment-tiers-and-d0-refusal-rule)).
B-2b, B-3 and B-4 are the K-3 core; B-5, B-6b and B-7 are the evidence and secret-handling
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
| **S-6** | M-same-uid Worker (default config) can read state and push to any repository | T-3b → A1, A8 | B-1b | K-1, K-10, K-11.1, K-12.1 | #93, #101 |
| **S-7** | Worker uses `gh` for a Ticket to comment on an unrelated private repository | T-3c → A8 | B-3 | K-10, K-11.1 | #101 |
| **S-8** | Worker rewrites its own Report and Decision rows before review | T-3 → A6 | B-5 | K-13, K-14 | #100 |
| **S-9** | Worker reads another Ticket's execution directory through a shared path | T-3 → A1 | B-1a/B-1b/B-3 | K-1, K-15 | #93, #101 |
| **S-10** | Loopback process without the token drives the management API | T-0-adjacent (unauthenticated local) | B-2 | K-3.a (implemented) | #97 |
| **S-11** | M-same-uid Worker calls the management API with a token read from `stateDir` | T-3c → A3 | B-2b/B-3 | K-1, K-3.b, K-3.c, K-15 | #97, #101 |
| **S-12** | Private issue content is quoted into a public repository comment | T-1/T-3 → B-7 | B-7 | K-16 | #98 (approval) / future |
| **S-13** | Escaped Worker survives past the boundary as `root` in a rootless namespace | T-3a → A1 | B-1a | C-2 (C-2 ensures `root` in the namespace maps to the service user), K-9 | #93 |
| **S-14** | Operator credential is stolen from browser memory and replayed | T-0-adjacent → A3 | B-2/B-2b | K-3.c (scoped, short TTL, revocable), K-4 (audit) | #97 |
| **S-15** | Broker degraded mode is cleared by a Worker to unblock Git | T-3 → A6/A8 | B-5 | K-13, K-14 | #100 |
| **S-16** | An M-sandboxed Worker's legitimate broker capability is replayed from a second connection, or reused after its Assignment ends, to spend the deployment account's authority | T-3c → A8 | B-3 | K-11.1 (caller/grant binding and point-of-use validation), K-10 | #101 |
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
| **K-3.c** | **Operator identity and scopes**: a named operator credential distinct from the instance token, read-only vs mutation scopes, short TTL, revocation, fail closed on missing/expired/revoked/ill-scoped | #97 |
| **K-4** | **Attributable audit for management actions**: actor, scope, target, previous/new digest, result | #97, #100 |
| **K-5** | **Host-enforced mutation authorization** for settings, prompts, policies, connectors and runtime controls, with an approval path for capability-expanding or security-weakening changes | #98 |
| **K-6** | **Docker/IPC restriction**: the Docker socket is not reachable by Worker, Main or plugin code; only the minimal manager holds it, and it accepts only an attested container spec | #93 |
| **K-7.a** | **Secret custody outside the trusted-core address space**: management token and connector tokens live in a credential broker process the core asks, not in the core's own memory or its files | #93, #99 |
| **K-7.b** | **Bounded operation custody**: the credential for an external operation is used only inside the broker's trust domain and only to produce a bounded result; raw bytes are never returned to a caller | #99 |
| **K-8.a** | **Connector credential non-disclosure**: no token in Worker env, prompts, tool output, logs, diagnostics or crash reports | #99 |
| **K-8.b** | **Credential rotation and revocation**: documented and tested, without a full host restart | #99 |
| **K-9** | **Plugin sandbox**: plugin parts, tool implementations and skills run under a restricted context (no ambient state, no network by default, explicit capability table) | #93 |
| **K-10** | **Per-Ticket grants**: explicit, inspectable capability set per Ticket/Assignment with scope, expiry and revocation; enforcement outside the model | #101 |
| **K-11.1** | **Per-Ticket GitHub authorization**: every broker-mediated operation is bound to an authenticated caller principal and to one Ticket/Assignment grant — grant id/generation, audience, scopes, repository and operation allowlists, expiry and revocation, checked at point of use ([section 6.2](#62-enforcement-points)) | #101 |
| **K-11.2** | **Broker operation allowlist**: the broker accepts only an enumerated subcommand and `gh api` shape and refuses repository-root and ref manipulation regardless of who asks | #101, #93 |
| **K-11.3** | **Per-Ticket GitHub credential**: the GitHub credential itself is narrowed to the grant (for example a short-TTL installation token per Assignment) instead of the deployment account's org-wide session | #101 |
| **K-12.1** | **Trust classification and dispatch refusal**: every execution carries a positive trust-profile classification, and dispatch is refused when classification is missing, ambiguous or unverifiable ([section 7.1](#71-deployment-tiers-and-d0-refusal-rule)) | #93 |
| **K-12.2** | **Reduced mode**: a named reduced mode with an enumerated capability set proven not to cross the prohibited boundary ([section 7.4](#74-reduced-mode)) | #93 |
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

> **Every control in this section is Proposed.** None of it is implemented. The two OS-account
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
Proposed (K-11.1, K-10, K-7.b). Nothing in this subsection is implemented today.**

Today the C-2 broker authenticates a *connection*: the host peer-identity helper reads the helper
process's `SO_PEERCRED` and `/proc/<pid>/cgroup`, the broker verifies that the peer is inside the
attested Assignment container, and the capability token
(`{v, instanceId, ticketId, assignmentId, generation, containerId, nonce, expiresAt}`,
[`src/sandbox/protocol.ts`](../../src/sandbox/protocol.ts)) ties that connection to one Assignment
generation ([`src/sandbox/broker.ts`](../../src/sandbox/broker.ts)). That answers *"is this the
Assignment's container?"*. It does **not** answer *"may this caller perform this operation, in this
repository, under which grant, right now?"* — the request header carries `op` and raw
`argv`/`refs`, and the same capability authorizes every allowlisted operation for the whole
Assignment. **K-11.1 closes that gap.**

**Normative request envelope.** Every broker request must carry the following fields, and the broker
must refuse (`invalid_request`) a request that omits or malforms any of them. Fields marked *
⚠ = change to the existing protocol* force a `PROTOCOL_VERSION` bump.

| Field | Content | Source of truth | Refuse when |
| --- | --- | --- | --- |
| `v` | Protocol version | request | Unknown version |
| `peer` | The authenticated caller principal: `{kind: 'worker'\|'adapter'\|'coordinator', instanceId, accountId}`. ⚠ The broker must compare it to the **derived** peer identity (peer uid + cgroup), never to the value the caller sent | broker (`SO_PEERCRED`, cgroup) | The claimed principal does not match the authenticated peer; the principal kind may not call that `op` |
| `role` | The caller's role for this request (for example `worker-tool` vs `control-plane`) | grant lookup | The role is not in the grant's audience, or the `op` is not allowed for that role |
| `capability` | Existing per-Assignment capability (C-2) | request, verified by broker | Signature, expiry, instance, `ticketId`, `assignmentId`, `generation`, `containerId` mismatch — as today |
| `ticket` | Immutable Ticket identity **and generation**: `{ticketId, ticketGeneration}` (the generation that was current when the Assignment was created) ⚠ | request, verified against the Ticket store **read snapshot the broker holds**, not against the store at dispatch time | Ticket unknown, ended, or its generation differs from the grant's (a Ticket that was resumed/revised gets a new grant) |
| `assignment` | Immutable Assignment identity **and generation**: `{assignmentId, assignmentGeneration}` ⚠ | request + broker's active-Assignment table | No active Assignment, or generation mismatch (an ended Assignment cannot reuse its grant) |
| `grant` | `{grantId, grantGeneration}` naming the authority the caller believes it has | request | Grant unknown, revoked, expired, wrong generation, or not bound to this Ticket/Assignment pair |
| `nonce` | Per-request nonce + the capability `nonce` ⚠ | request | Nonce replayed (replay cache); capability nonce not the one issued for this Assignment generation |
| `op` | `git.fetch`/`git.push`/`gh`/`lark`/connector operation | request | `op` outside the grant's operation set |
| `scope` | Repository, ref, path and connector-destination constraints echoed with the request ⚠ | request, evaluated by broker | Any element outside the grant's scope (repository, ref prefix, path prefix, destination channel) |
| payload | `argv`/`refspecs`/stdin/bundle | request | The payload is derivable past the `scope` (for example an `argv` naming another repository, `--repo`/`-R`, a URL, a `refs/` path outside the grant) |

**Grant record (held by the host grant authority, not by the Worker).** A grant is an immutable
record; any change creates a new grant id or a new generation. Required fields:

| Field | Semantics |
| --- | --- |
| `grantId`, `grantGeneration` | Identity; every generation bump invalidates older ones, so a Worker cannot "wait out" a revocation |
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
   `assignment`, `grant`, `op`, `scope` and the result, written to the host-owned store (K-13).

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

## 7. Deployment model and what C-2 does not isolate

### 7.1 Deployment tiers and D0 refusal rule

| Tier | Configuration | Workers run in | What is isolated | What is not | Status |
| --- | --- | --- | --- | --- | --- |
| **D0 default** | `sandbox.enabled: false`, one service UID | **M-same-uid** | Nothing at OS level | Everything: Workers, Main, plugin and tools share the account; Workers get `gh`/`lark-cli` shims | **Implemented**; permissible only under the refusal rule in §7.1.1 |
| **D1 single-account + C-2** | `sandbox.enabled: true`, one service UID, rootless Docker | **M-sandboxed** | Worker plane from the host (mounts, network, host credentials, socket) — AC-36 fleet PASS | Main, plugin, in-process tools and the trusted core from each other; token, state, socket from the service UID | **Implemented** for the Worker plane (AC-36, §7.3); host-plane residual accepted at the C-2 gate |
| **D2 C-3 separated** | Trusted core, credential broker, container manager on separate accounts; plugin host without ambient secrets; per-Ticket grants | **M-sandboxed** | Everything in D1 plus the control plane | Residual plugin-runtime and supply-chain risk inside each role; kernel and host admin | **Proposed** |

D1 is the current maximum and it protects the Worker plane only. Neither D0 nor D1 may be described
as a K-3 boundary. The mode × exposure matrix below is what "the Worker plane" and "the host plane"
mean concretely.

#### 7.1.1 D0 refusal rule (normative)

Section 7.1's tiers say *what* D0 cannot protect. This subsection says *what the host must do about
it*, precisely enough to be tested. It replaces the earlier soft rule ("D0 must not be used for
untrusted input") with an enforceable one.

> **Invariant D0-FC (fail closed).** *Without positive evidence that an input is permitted under the
> selected trust profile, dispatch is refused.* Absence of evidence is refusal. There is **no
> warning-and-proceed path in D0**, and no configuration that turns one on.

**Definitions.** The three undefined terms of the earlier rule are defined here; the definitions are
part of the contract and must appear in the slice's documentation.

| Term | Definition |
| --- | --- |
| **Inbound input chunk** | Every externally sourced unit the host will place in a Session or a tool: a Trigger text and its `meta`, an issue/PR body or comment, a review or CI payload, a linked document body, a Feishu/Telegram message, an attachment, and any file the host copies into an execution directory |
| **Evaluated surface** | The union of all inbound input chunks that can reach the Ticket at dispatch time, including every chunk already staged for its Assignment and every subscription/follow attached later |
| **Untrusted input** | Any evaluated-surface chunk that is not classified `in-process` and whose sender is not in the deployment's configured trusted-sender set for its source |

**Trust classification.** Every inbound input chunk gets a classification **at intake, by the
host**, and the classification travels with the chunk (it is persisted, not re-derived at
dispatch):

| Class | Meaning | Who assigns it |
| --- | --- | --- |
| `in-process` | Produced by the host itself or by a Worker of this instance (worker reports, host diagnostics, Decision text written by the host) | Host, structurally |
| `trusted-source` | An external source (repository, chat, document host) that the operator configured as trusted **and** a sender in the trusted-sender set for that source | Host, from deployed configuration |
| `untrusted` | Any other external chunk | Host, by default |
| `unclassified` | The chunk could not be classified: unknown source kind, unreadable sender identity, truncated or partially fetched document, attachment that could not be inspected | Host, on any classification error |

**Enforcement point and exact behavior.** Classification is evaluated by the **host dispatch gate**
on the path that creates or resumes an Assignment — not by a prompt, not by the Main Session's own
reasoning, not by the Worker. For each dispatch attempt in D0 the gate evaluates the Ticket's full
evaluated surface and applies:

| Condition | Required behavior | Resulting label |
| --- | --- | --- |
| Every chunk is `in-process` or `trusted-source`, with a positive classification record | Dispatch proceeds | `allowed` |
| Any chunk is `untrusted` | Dispatch is refused; the Ticket stays in a terminal, non-running disposition with a decision naming the refusing chunks; no Worker Session, shell or tool call is created; the operator may re-dispatch only after changing the profile to D1/D2 | `refused_untrusted` |
| Any chunk is `unclassified`, **or** any chunk has no classification record at all, **or** the classification record is ambiguous (for example a source that could be both `trusted-source` and `untrusted`, or a trusted-sender set that fails to load) | Dispatch is refused, exactly as `untrusted` | `refused_unclassified` |
| The selected trust profile is unknown, or the host cannot determine which profile is configured | Dispatch is refused; the instance reports the configuration error | `refused_profile_unknown` |
| The profile is D0 and the deployment has no trusted-sender set configured | Every external chunk is `untrusted`; only `in-process` Tickets dispatch | `refused_untrusted` for external input |

**What is testable, and by what.** Each row above is a single dispatch-gate outcome, so each is a
single test: (a) an in-process chunk dispatches; (b) one untrusted chunk among many refuses the
whole Ticket; (c) an unclassified chunk refuses; (d) a missing classification record refuses; (e) an
ambiguous classification refuses; (f) an unknown profile refuses; (g) no refusal path produces a
Worker Session or a shell; (h) no configuration value makes a `refused_*` outcome dispatch, and no
warning-only mode exists. These are acceptance tests for
[#93](https://github.com/agent-federation/dsh-superagent-prototype/issues/93) and
[#98](https://github.com/agent-federation/dsh-superagent-prototype/issues/98); they are
**Proposed**, not implemented.

**What D0-FC does not do.** It does not make D0 safe for trusted input in any stronger sense: an
M-same-uid Worker still holds the whole service-UID surface (B-1b, §7.2). It bounds *who can cause a
D0 Worker to run*, not what a D0 Worker can do once it runs. The only tier that both protects the
host plane and accepts external input is D2.

### 7.2 Exposure by execution mode

The single question "do Workers share the host UID?" has one answer for the host plane and a
different answer per Worker mode. This matrix is the qualified form of every same-UID claim in this
document.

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
| The broker acts with the deployment account and its request header carries only `op` + raw `argv`/`refs` | K-10, K-11.1, K-11.3 | Per-Ticket authority needs a protocol version bump, a grant store, generation checks and a replay cache (§6.2.1), plus either per-Assignment installation tokens or a grant filter over the session — both are new infrastructure |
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
| 2b | An M-same-uid Worker cannot regain host authority | K-12.1 | M-same-uid | **Absent** (no boundary exists in this mode; D0-FC must prevent the mode from running untrusted input) |
| 3 | GitHub operations are scoped to the Ticket/repository grant | K-11.1 | Both | **Absent** (O-C3; §6.2.1 is the proposed contract) |
| 4 | Failure to establish a required boundary fails closed | K-12.1 + K-12.2 | Both | **Partially implemented / unverified** (sandbox startup fails closed; D0-FC and reduced mode are proposed only) |
| 5a | Every management request is authenticated | K-3.a | Host plane | **Implemented** (per-instance token, §4 B-2) |
| 5b | The management token is not readable by same-UID code | K-3.b | Host plane | **Absent** (file in `stateDir`) |
| 5c | Management operations require a named, scoped, revocable operator credential | K-3.c | Host plane | **Absent** (service principal only; no operator identity, no scopes, no revocation except delete-and-restart) |
| 6 | Worker-originated mutation of prompts/policies/settings is impossible | K-5 | Both | **Absent** (mutation paths not uniformly host-enforced) |
| 7 | The Telegram token is unavailable to Workers at runtime | K-8.a | Both | **Partially implemented / unverified** (no file in an M-sandboxed container and host-side resolution, but same-UID storage and the runtime gate never recorded) |
| 8 | Workers cannot alter host-owned audit records | K-13 | Both | **Absent** for the main store; broker records are host-owned but not tamper-evident |
| 9 | Each execution has an explicit, inspectable capability set | K-10 | Both | **Absent** (uniform worker surface) |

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
| Failure to establish a required boundary fails closed | §5 K-12.1, K-12.2, §7.1.1, §7.4 | D0-FC is the testable rule for untrusted input; reduced mode is a read-only stop with an enumerated capability set |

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
| No production/private-data pilot on prompt-level restrictions alone | §7.1.1, §7.4 | K-12.1/K-12.2. D0 is not a pilot tier for private data: D0-FC refuses untrusted input and reduced mode is read-only |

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
| Grants bound to Ticket/Assignment, expire and revoke as specified | §5 K-10, §6.2.1 | K-11.1. The grant record's identity, generation, audience, scopes, expiry and revocation semantics are fixed in §6.2.1; the issue defines the deferral of unverifiable grants |
| Tests cover cross-ticket reuse, escalation, expired, revoked | §5 S-7, S-9, S-16, §6.2.1 | K-11.1. Each case maps to a named refusal code (`binding_stale`, `grant_scope`, `grant_expired`, `grant_revoked`, `replay_detected`); cross-Ticket reuse via a second capability or a host-plane adapter (S-16, S-17) is the key adversarial case |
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
6. **What is the minimum tier to authorise production Tickets** with external input: D1 with #97/#99
   accepted, or only D2? Note that D1 leaves the host plane at B-1b exposure (§7.2), so naming D1
   means accepting that host-plane residual explicitly.
7. **Sandbox-off default.** Do we turn `sandbox.enabled` default to fail-closed (start only when
   the sandbox can be provisioned) or keep D0 as an explicit opt-in? Either answer is subject to
   D0-FC (§7.1.1): there is no warning-and-proceed path in D0 in any configuration.
8. **Plugin trust model.** Is the plugin a first-party trusted component for K-3 (in-process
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

This document was prepared as a design draft on a branch from `main` at `e593cf1`. It changes
documentation only. It does not modify host code, fleet configuration, `BROKER_FS`, credentials or
the management token. It has not been merged and must not be merged without the owner's decision
on the open questions in section 11.

Every "Implemented" row refers to code in this repository; every "Proposed" row refers to a control
that is not enforced today. No row in this document asserts that K-3 is satisfied.

### 14.1 Revision record

**Revision 2** (this one) addresses the reviewer findings on PR #103. Each finding and where it is
resolved:

| # | Reviewer finding | Where it is resolved |
| --- | --- | --- |
| 1 | High — C-2/AC-36 acceptance evidence is stale in §3.3, §7.1 and §9 | §3.3 (AC-36 run `c2-ac36-2026-12-23-2`, PASS 7/7, cited to #35 [#7972646353](https://github.com/agent-federation/dsh-superagent-prototype/issues/35#issuecomment-7972646353), merged `57a1c61`/PR #88 per [#7972712534](https://github.com/agent-federation/dsh-superagent-prototype/issues/35#issuecomment-7972712534)); §7.1 tier table; §7.3 per-row evidence table including AC-44, which is **not** claimed; §9 rows 2a/2b. The scope limit is stated: this is C-2 evidence, not rollout, not #35 closure, not C-3. Stale in-tree documents are listed, not silently edited |
| 2 | High — broker requests are not bound to an authenticated caller and a specific grant | New §6.2.1: caller principal and role, Ticket/Assignment identity **and generation**, grant id/generation/audience/scopes/expiry/revocation, replay cache, scope evaluation of the payload, ordered point-of-use validation with stable refusal codes; K-11 split into K-11.1/b/c; S-16 and S-17 added |
| 3 | High — credential custody between `dsh-creds` and `dsh-plugin` | New §6.1.1 with normative Rule 6.1.1 (holder is actor), the option-2 model explicitly rejected, a per-credential holder/actor/result table, and the adapter-placement consequence; new §6.1.2 separating operator, service and Worker principals; K-7 split into K-7.a/b, K-8 into K-8.a/b, K-3 into K-3.a/b/c |
| 4 | High — D0 fail-closed behavior is not normative | New §7.1.1: invariant D0-FC, definitions of inbound input chunk, evaluated surface and untrusted input, a trust classification with an explicit `unclassified` state and the host as classifier, the enforcement point (host dispatch gate), an exact per-condition outcome table, no warning-and-proceed path, an eight-case testability plan, and what D0-FC does not do; new §7.4 enumerates the reduced mode and proves its read-only capability set crosses no prohibited boundary; K-12 split into K-12.1/b |
| 5 | Medium — status taxonomy is not internally consistent | [Status granularity](#status-granularity) rule plus split sub-controls (K-3, K-7, K-8, K-11, K-12), split boundaries B-1a/B-1b and B-2/B-2b and B-6a/B-6b, split asset rows, and a §9 table with one control per row. Control IDs were also renamed from `C-n` to `K-n` after the split, because `C-1.a…C-3.c` would have collided with the established slice names C-2/C-3/C-3a |
| 6 | Medium — same-UID claims are not qualified by execution mode | [Execution modes](#execution-modes) (M-sandboxed / M-same-uid), the new §7.2 mode × exposure matrix, and mode qualifications on §1, §2 (all nine assets), §3.1–§3.3, §4, §5, §7.1, §7.5 and §9 |

What revision 2 deliberately did **not** change: the architectural direction (K-1, K-2, K-6, K-9 and
the four roles), the C-2 acceptance evidence itself, and the authority boundary — accepting this ADR
ratifies the threat model and direction only, and authorizes no slice.

## Appendix A. Current implementation anchors

Pointers that a reviewer can use to check the "Implemented" and "Partially implemented" rows
against code. Line-level claims are deliberately avoided; this ADR is a design record, not an
audit of a fixed revision beyond `e593cf1`.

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
| Worker PATH shims and credential environment | [`src/infra/environment.ts`](../../src/infra/environment.ts) |
| Telegram credential reference and redaction | [`src/sources/telegram-config.ts`](../../src/sources/telegram-config.ts), [`src/sources/telegram-api.ts`](../../src/sources/telegram-api.ts) |
| C-2 acceptance rows and evidence model | [C-2 acceptance harness](../acceptance/issue-35-c2-acceptance-harness.md) |
