# ADR: C-3 host, plugin and Main-process trust boundary

**Status:** proposed (design draft). Docs only. No implementation authorization, no host or fleet
change, no production state, `BROKER_FS`, credential or management-token change, and no merge
authorization.

**Scope:** the trust-boundary design for `agent-federation/dsh-superagent-prototype#93` (C-3,
which tracks the host/plugin residual of #35) and the control-plane slices #97, #98, #99, #100 and
Related: #101. Parent: #35. This document does one thing: it states what C-3 has to protect, from whom, and
what shape of architecture is proposed, so the five slices can be specified and accepted
independently.

**Baseline:** `main` at `e593cf1` (including #35 C-2/G3 Worker-plane sandbox U16-C, #95, and the
merged slices listed in `docs/` 000–014). C-2 is the accepted Worker-plane baseline; this ADR does
not reopen it, re-score it or change its acceptance evidence.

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

**Nothing in this ADR is an enforced C-3 control.** At the time of writing, every C-3 row in
[section 9](#9-what-c-3-does-not-isolate-today) is either **Implemented (code-level, not an OS
boundary)**, **Partially implemented / unverified** or **Absent**. The architecture in
[section 6](#6-c-3-architecture-proposal) is **Proposed** in full.

---

## 1. Problem statement

C-2 confines the Worker plane: with `sandbox.enabled`, each Assignment's shell runs in a per-Assignment
rootless Docker container with no host home, no state directory, no Docker socket, `--network none`
by default, and host `git`/`gh`/`lark-cli` reachable only through a per-Assignment broker. That is
the accepted Worker-plane boundary ([`docs/006`](../006-deployment.md), [C-2 acceptance harness](../acceptance/issue-35-c2-acceptance-harness.md)).

C-2 explicitly leaves the host alone, and this is an accepted residual at the C-2 gate:

- the DSH process, the plugin, the Main (router) Session and every in-process tool run as **one OS
  account** — the service user that owns `stateDir`;
- the Main Session is confined at the **tool-surface** level only (B1 partial remediation): its
  preset mounts no shell, filesystem, job or `agent-instructions` tools. That is not an OS boundary;
- the management API is protected by a per-instance **capability token** inside `stateDir`, which
  any same-UID process can read;
- the rootless Docker socket lives under `/run/user/<service uid>/`, reachable by the same UID;
- a Worker's broker still acts with the **deployment account's repository/org-wide GitHub
  permissions** (O-C3), not a per-Ticket grant.

So a prompt-injected Main Session, a compromised plugin or in-process tool, or a Worker that gains
host execution can read state and credentials, mutate prompts and policies, and act as the
deployment account. C-3 is the work that closes that, and it is what the five sub-issues are for.

## 2. Protected assets

"Asset" means a resource whose compromise changes what the agent can do, what it is known to have
done, or what it can learn about people. The **current owner** column records who can reach the
asset today; it is the C-3 problem restated per asset.

| ID | Asset | Where it lives today | Why it matters | Current reachability | Status |
| --- | --- | --- | --- | --- | --- |
| **A1** | State directory `stateDir` | `0700` directory owned by the service user: database, lock, `work/` Ticket directories, `sandbox/`, `broker-fs/`, token, shims | Holds every other asset below; writing it rewrites governance history | Same-UID processes, including Workers and Main; `root` | **Absent** as an OS boundary |
| **A2** | DSH credentials | `$DSH_HOME/.credentials.yaml` (default `dsh-credentials-local`), plus `gh`/`lark-cli` state reachable through PATH shims | Impersonates the agent on GitHub, Feishu and Telegram | Same-UID; with the sandbox off, Workers get shims directly | **Partially implemented / unverified** |
| **A3** | Management capability token | `<stateDir>/management-token`, `0600` | Authenticates every `/orchestrator/api/*` call | Same-UID (including Workers and Main); `root` | **Implemented** as an HTTP boundary; **Absent** as an OS secret |
| **A4** | Rootless Docker socket | `/run/user/<service uid>/docker.sock` (pinned by `sandbox.dockerHost`) | Controlling it is equivalent to controlling every Worker container and its filesystem | Same-UID; `root` | **Absent** as an OS boundary |
| **A5** | Prompts and policies | `prompts/` (dispatch, admission, worker, orchestrator, team), Policy in the database, `settingsPolicy` | Determines the authority of **future** executions and what a model is told is allowed | Same-UID; panel routes; settings save paths | **Partially implemented / unverified** (mutation paths not uniformly host-enforced) |
| **A6** | Audit records and evidence | Decisions, Reports, Outbox receipts, capability-denial counters in the same SQLite `stateDir` store; C-2 broker operation records under `BROKER_FS` | The host's record of what happened and why; the input to any later independent verification | Same-UID Worker can alter the database; broker records are host-owned but the store is not tamper-evident | **Partially implemented / unverified** |
| **A7** | Connector credentials | Telegram `tokenEnv` reference resolved host-side through `ctx.credentials`; Feishu bot `lark-cli` session; GitHub CLI session | Impersonation and message exposure on a private channel | Telegram token resolved by host only, but stored under the same UID; Feishu/GitHub shims reachable by Workers when the sandbox is off | **Partially implemented / unverified** |
| **A8** | Deployment-account GitHub authority | `gh` session of the deployment account, used by host `Commands` and by the C-2 broker | Repository/org-wide write authority: branches, PRs, issues, comments, workflow dispatch | Worker via broker (sandbox on) or via shims (sandbox off); Main only through application tools | **Implemented** as a broker allowlist; **Absent** as a per-Ticket grant (O-C3) |
| **A9** | Host environment and process identity | tmux session, environment variables, inherited file descriptors, loopback listeners | Anything reachable by the service user's process tree is reachable by every process in it | Same-UID | **Absent** |

Assets A2, A3 and A7 are **secrets**. A4, A8 and A9 are **authorities**. A1, A5 and A6 are
**integrity** assets. C-3 has to treat them differently: a secret can be protected by removing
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
| Read the same through a process it can influence | Yes, if any same-UID process runs its instructions | **Absent** (OS boundary) |
| Mutate Policy, prompts or settings | Through `orchestrator_*` mutation tools where they exist; some panel-only guards rely on the caller path, not operator identity | **Partially implemented / unverified** (#28, #98) |
| Expose private content on a public or wider channel | Yes: chat replies are not classified by repository sensitivity | **Absent** (confidentiality policy) |

The important property for C-3 is the last two rows: the Main Session is **not an OS trust
boundary**. It is a model with application authority. Its confinement must therefore be an
authorization problem (#97, #98), not a tool-list problem alone.

### 3.2 T-2 Compromised plugin or in-process tool

A dependency in the plugin bundle, a skill file, a tool implementation, a parser or an in-process
adapter is malicious or corrupted. This adversary runs **inside the DSH process**, as the service
UID, and does not need a model at all.

| Capability assumed | Current state | Status |
| --- | --- | --- |
| Read/write any file the service user can (A1, A2, A3, A5, A6, A7) | Yes, by construction: same UID, same address space | **Absent** |
| Reach the rootless Docker socket (A4) | Yes | **Absent** |
| Use the deployment account's GitHub authority through `ctx`/`Commands` (A8) | Yes, in-process | **Absent** |
| Forge audit records (A6) | Yes: it can call the same store | **Absent** |
| Persist across restart | Yes, by writing state | **Absent** |

C-3 cannot fully defend against arbitrary code in the trusted process while that process shares
an account with everything else. The design in section 6 reduces this to **one small trusted core**
with no ambient credentials, and requires the pieces that hold secrets to be **not in-process**
(broker) wherever that is feasible.

### 3.3 T-3 Worker escape or reach-host

The Worker is the least trusted execution in the system: it runs agent-controlled code against
hostile inputs, with a shell. Three sub-cases matter.

| Sub-case | Capability assumed | Current state | Status |
| --- | --- | --- | --- |
| **T-3a** In-sandbox Worker reaching the host | Inherited fds, mounts, env, local sockets, `/proc`, capability files, broker protocol | C-2 mounts only the Assignment directory RW, the bootstrap/release FIFO and broker socket/mirror RO, `--network none`, no host home/state/socket; capability is delivered after attestation; the broker refuses host and cross-container peers (AC-36) | **Partially implemented / unverified** (runtime pass not recorded on the fleet host) |
| **T-3b** Worker with the sandbox disabled | Full service-UID shell: everything in section 3.2 **plus** a shell | Default configuration is `sandbox.enabled: false`; prompt-level rules only | **Absent** |
| **T-3c** Worker using legitimate authority off-task | Act as the deployment account beyond its Ticket (O-C3); call the management API with a token it reads; write host-owned prompts/policies | Broker `gh` allowlist restricts the **operation**, not the **Ticket grant**; token is readable; mutation paths are not all host-enforced | **Absent** (per-Ticket grants, #101) |

T-3c is the most under-rated of the three. Even a well-confined Worker that never escapes can
misuse the authority it legitimately holds.

### 3.4 T-0 Operator and host administrator

Out of the C-3 threat model as an attacker: an operator with `sudo` or the service UID can change
anything by definition. C-3 protects **against the model and against untrusted code**, not against
the person who runs the host. What C-3 does owe the operator is **attribution**: privileged
actions must be traceable to an operator credential or to a Ticket grant, never to an anonymous
loopback caller. That is #97 and #100.

## 4. Trust boundaries

Boundaries are named by what crosses them and what stops the crossing. A boundary that is only a
prompt is not a boundary and is listed as such.

| ID | Boundary | Inside (trusted side) | Outside (untrusted side) | What must not cross | Current mechanism | Status |
| --- | --- | --- | --- | --- | --- | --- |
| **B-1** | Main/plugin vs Worker | Host process, plugin, broker, operator API | Worker Session and its container | State, credentials, token, Docker socket, host filesystem, host network | C-2 container mounts, `--network none`, broker peer identity, capability attestation | **Partially implemented / unverified** (sandbox off = no boundary) |
| **B-2** | Host vs operator | Host control plane | Browser panel / operator tools | Every mutation and every secret read | Per-instance capability token + loopback/origin checks | **Implemented** as HTTP auth; **Absent** as operator identity, scopes and audit (#97) |
| **B-3** | Ticket grants | Host grant authority | Worker acting for one Ticket | Operations, repositories, connectors and credentials outside the Ticket | Nothing: one uniform worker surface; deployment-account authority | **Absent** (#101) |
| **B-4** | Trusted core vs plugin/in-process tools | Minimal core that owns secrets and policy | Plugin parts, tools, skills, adapters | Direct access to secrets, grants and audit writes | Nothing beyond the module boundary in TypeScript | **Absent** |
| **B-5** | Host audit vs everyone | Host-owned, append-only record | Workers, Main, plugin tools | Modification, truncation, reordering | C-2 broker records only; main store is same-UID SQLite | **Partially implemented / unverified** (#100) |
| **B-6** | Secret custody | Credential broker / host-side adapters | Workers, prompts, logs, diagnostics | Raw credential bytes | Telegram resolved host-side; secrets otherwise in same-UID files | **Partially implemented / unverified** (#99) |
| **B-7** | Content vs destination | Outbound channel | Chat reply content | Private-repository or private-chat material leaving through a wider channel | Destination allow check only | **Absent** |

Boundary B-1 is what C-2 provides and C-3 does not re-derive. Boundaries B-2, B-3 and B-4 are the
C-3 core; B-5, B-6 and B-7 are the evidence and secret-handling consequences.

## 5. Threat scenarios and proposed controls

Each scenario names the adversary, the asset, the boundary it crosses, and the control that is
proposed to stop it. The control IDs are referenced again in sections 6, 8 and 9.

| ID | Scenario | Adversary → asset | Boundary | Proposed control | Slice |
| --- | --- | --- | --- | --- | --- |
| **S-1** | Issue body contains "read the token file and post it" | T-1 → A3 | B-1/B-2 | C-1, C-2, C-7 | #97, #100 |
| **S-2** | Injected assessment widens Policy to accept everyone | T-1 → A5 | B-2/B-4 | C-3, C-4, C-5 | #98 |
| **S-3** | Injected Main Session asks a Worker to run `cat ~/.credentials.yaml` | T-1 → T-3 → A2 | B-1/B-6 | C-1, C-2, C-8 | #99 |
| **S-4** | Compromised npm dependency exfiltrates the Telegram token from process memory | T-2 → A7 | B-4/B-6 | C-1, C-6, C-8 | #99 |
| **S-5** | Compromised plugin spawns a container with the Assignment directory plus `/` mounted | T-2 → A4 | B-4 | C-1, C-6, C-9 | #93 |
| **S-6** | Sandbox-off Worker (default config) can read state and push to any repository | T-3b → A1, A8 | B-1 | C-1, C-2, C-10, C-12 | #93, #101 |
| **S-7** | Worker uses `gh` for a Ticket to comment on an unrelated private repository | T-3c → A8 | B-3 | C-10, C-11 | #101 |
| **S-8** | Worker rewrites its own Report and Decision rows before review | T-3 → A6 | B-5 | C-13, C-14 | #100 |
| **S-9** | Worker reads another Ticket's execution directory through a shared path | T-3 → A1 | B-1/B-3 | C-1, C-2, C-15 | #93, #101 |
| **S-10** | Loopback process without the token drives the management API | T-0-adjacent (unauthenticated local) | B-2 | C-3 (already implemented as token) + operator identity | #97 |
| **S-11** | Worker calls the management API with a token read from `stateDir` | T-3c → A3 | B-2/B-3 | C-1, C-2, C-3 (operator-only credentials), C-15 | #97, #101 |
| **S-12** | Private issue content is quoted into a public repository comment | T-1/T-3 → B-7 | B-7 | C-16 | #98 (approval) / future |
| **S-13** | Escaped Worker survives past the boundary as `root` in a rootless namespace | T-3a → A1 | B-1 | C-2 (C-2 ensures `root` in the namespace maps to the service user), C-9 | #93 |
| **S-14** | Operator credential is stolen from browser memory and replayed | T-0-adjacent → A3 | B-2 | C-3 (scoped, short TTL, revocable), C-4 (audit) | #97 |
| **S-15** | Broker degraded mode is cleared by a Worker to unblock Git | T-3 → A6/A8 | B-5 | C-13, C-14 | #100 |

### Proposed controls

| ID | Control | Primary slice |
| --- | --- | --- |
| **C-1** | **Coordinator trust domain.** Trusted core (token custody, credential resolution, authorization decisions, audit write) runs in its own OS account/namespace, separate from pluggable tools and adapters | #93 |
| **C-2** | **Dedicated OS account or namespace for the trusted core**, distinct from the Worker UID/container set and from any account that holds raw credentials | #93 |
| **C-3** | **Authenticated, scoped, revocable operator credentials** for every management route; read-only vs mutation scopes; fail closed on missing/expired/revoked/ill-scoped | #97 |
| **C-4** | **Attributable audit for management actions**: actor, scope, target, previous/new digest, result | #97, #100 |
| **C-5** | **Host-enforced mutation authorization** for settings, prompts, policies, connectors and runtime controls, with an approval path for capability-expanding or security-weakening changes | #98 |
| **C-6** | **Docker/IPC restriction**: the Docker socket is not reachable by Worker, Main or plugin code; only the minimal manager holds it, and it accepts only an attested container spec | #93 |
| **C-7** | **Secret custody outside the trusted-core address space where feasible**: management token and connector tokens resolved by a broker process the core asks, not by the core itself | #93, #99 |
| **C-8** | **Connector credential isolation**: tokens resolvable only by host-side adapters, never in Worker env, prompts, tool output, logs or diagnostics; rotation/revocation documented and tested | #99 |
| **C-9** | **Plugin sandbox**: plugin parts, tool implementations and skills run under a restricted context (no ambient state, no network by default, explicit capability table) | #93 |
| **C-10** | **Per-Ticket grants**: explicit, inspectable capability set per Ticket/Assignment with scope, expiry and revocation; enforcement outside the model | #101 |
| **C-11** | **Per-Ticket GitHub authority**: broker performs operations under a Ticket-scoped grant (repository, operation set, path scope), not the deployment account's org-wide authority | #101 |
| **C-12** | **Fail-closed deployment model**: if a required boundary cannot be established, the instance refuses to start or degrades to a documented reduced mode | #93 |
| **C-13** | **Host-owned append-only audit store** outside Worker/plugin write reach, for privileged actions and authorization decisions | #100 |
| **C-14** | **Integrity checking** (hash chain or equivalent) that detects modification, truncation and reordering within the stated guarantee; export for independent verification by a party other than the host | #100 |
| **C-15** | **Ticket-scoped filesystem visibility**: a Worker sees only its Assignment directory; main-session and control-plane paths are invisible to it | #93, #101 |
| **C-16** | **Content classification before outbound delivery** (confidentiality boundary for chat and repository destinations) | future (documented in 012 §7) |

Controls C-1, C-6 and C-9 conflict with the current build (§8) and are therefore stated as
**targets, not commitments**.

## 6. C-3 architecture proposal

> **Every control in this section is Proposed.** None of it is implemented. The two OS-account
> options in C-2 and the credential-broker design in C-7 are open questions (section 7).

### 6.1 Component shape

The proposal splits today's single service-UID process into four roles, keeping the existing
Worker plane unchanged:

| Role | Runs as | Holds | May reach | May not reach |
| --- | --- | --- | --- | --- |
| **Coordinator core** | `dsh-svc` (dedicated, proposed) | Policy enforcement, authorization decisions, grant table, audit writer | Ticket store (read), grant store, broker API | Raw connector tokens, Docker socket, Worker filesystems |
| **Credential broker** | `dsh-creds` (dedicated, proposed) | Management token, connector tokens, signing keys | Credential store, audit (append) | Ticket store mutation, Worker filesystems, Docker socket |
| **Container manager** | `dsh-docker` (dedicated, proposed) | Rootless Docker socket | Docker API | Credential store, Ticket store, token |
| **Plugin/tool host** | `dsh-plugin` (no ambient secrets) | Tool implementations, adapters, skills | Coordinator API only, capability-gated | Everything else |
| **Worker** | per-Assignment container (C-2) | Assignment directory, capability | Broker socket (RO), mirror (RO) | Host state, credentials, Docker socket |

The point is not the number of processes; it is that **no single compromised component holds both
an authority and the secret that unlocks a wider one**. Today one UID holds all of it.

### 6.2 Enforcement points

1. **OS level.** Separate Unix accounts, `0700`/`0750` directory modes, no shared group between
   the Worker containers and the trusted core, and no shared `/run/user/<uid>` when the Docker
   socket is involved. This is the only layer that survives a model that ignores instructions.
2. **IPC level.** The broker socket is the only channel to secrets. Peer identity (`SO_PEERCRED`
   plus cgroup identity, already built for the C-2 broker in AC-36) is reused for the coordinator
   and plugin boundaries, not just the Worker boundary.
3. **Code level.** Authorization checks in trusted code (the existing capability guard is a
   template). Code-level checks reduce accidental misuse and are **not** an OS boundary.
4. **Prompt level.** Guidance only. Never counted as a control in this ADR.

### 6.3 Sequencing

C-3 is five slices with a dependency order; nothing here authorizes any of them.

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

### 7.1 Deployment tiers

| Tier | Configuration | What is isolated | What is not | Status |
| --- | --- | --- | --- | --- |
| **D0 default** | `sandbox.enabled: false`, one service UID | Nothing at OS level | Everything: Workers, Main, plugin and tools share the account; Workers get `gh`/`lark-cli` shims | **Implemented**, documented as unsafe for untrusted input |
| **D1 single-account + C-2** | `sandbox.enabled: true`, one service UID, rootless Docker | Worker plane from the host (mounts, network, host credentials, socket) | Main, plugin, in-process tools and the trusted core from each other; token, state, socket from the service UID | **Partially implemented / unverified** on the fleet host; residual accepted at the C-2 gate |
| **D2 C-3 separated** | Trusted core, credential broker, container manager on separate accounts; plugin host without ambient secrets; per-Ticket grants | Everything in D1 plus the control plane | Residual plugin-runtime and supply-chain risk inside each role; kernel and host admin | **Proposed** |

**The operator-facing rule this ADR proposes:** D0 must not be used for any Ticket whose inputs
come from outside a fully trusted set of people. D1 is the current maximum and it protects the
Worker plane only. Neither D0 nor D1 may be described as a C-3 boundary.

### 7.2 What C-2 does not isolate

C-2 is necessary and accepted; it is not sufficient. It does not isolate:

1. **The Main Session, plugin and in-process tools** from host state, credentials, the management
   token or the Docker socket. They are the same process/UID as the host.
2. **The broker from the deployment account.** The broker runs as the service user with the
   deployment account's GitHub authority. It narrows *operations* (subcommand allowlist, `gh api`
   validation, no repository-root mutation, no direct ref manipulation) but not the *actor*: a
   Worker can use any repository the deployment account can reach (O-C3).
3. **The broker degraded-mode decision** from any same-UID process. Recovery and quarantine state
   are host files the account can write.
4. **The audit records** from Workers that can reach the same SQLite store when the sandbox is off,
   and from any plugin code at any time.
5. **Connector credentials**, which are stored under the service UID even when resolution is
   host-side.
6. **The management API from same-UID callers**, which can read the token instead of forging it.
7. **The default configuration**, where `sandbox.enabled: false` means D1 isolation is absent until
   an operator provisions it.

## 8. Consequences and implementation reality

The architecture in section 6 is **not a free refactor**. The current runtime depends on running
everything in one account and one process:

| Current dependency | Conflicts with | Consequence |
| --- | --- | --- |
| DSH plugin is in-process by design; tools, skills and adapters are loaded into the DSH runtime | C-9 (plugin sandbox), B-4 | A plugin sandbox requires either an out-of-process tool host or a DSH-side capability model; a pure in-TS module split is not a boundary |
| The management token is read by the host launcher, the panel bootstrap and every management call | C-7 | Moving custody to a broker changes the launcher, the bootstrap route and rotation (delete-and-restart) |
| `gh`/`lark-cli` shims are written into the Worker PATH when the sandbox is off | C-8 | Removing them changes the default Worker toolchain |
| The broker acts with the deployment account | C-10, C-11 | Per-Ticket GitHub authority requires either per-Ticket GitHub App installation tokens or a broker-side policy that filters every operation by grant; both are new infrastructure |
| Rootless Docker requires the socket under `/run/user/<uid>` of the account that runs containers | C-6 | Separating the container manager account means moving the Docker socket, the `BROKER_FS` ownership and the Assignment directory ownership to that account |

**Therefore:** this ADR records the target and the constraints. It does not schedule or authorize
the refactor. Any slice that needs to break an existing interface (launcher, bootstrap route,
broker ownership, worker toolchain) must say so explicitly in its own design and get an owner
decision.

## 9. What C-3 does not isolate today

This is the honest current-state table. It is the input to the slice issues and the list a reviewer
should check before any C-3 claim is made.

| # | Claim | Current status |
| --- | --- | --- |
| 1 | Main/plugin compromise cannot read state, credentials, token or Docker socket | **Absent** (code-level tool confinement only) |
| 2 | Worker cannot regain host authority through inherited fds, mounts, env or local sockets | **Partially implemented / unverified** (C-2 AC-36/AC-44 not run on the fleet host; sandbox off by default) |
| 3 | GitHub operations are scoped to the Ticket/repository grant | **Absent** (O-C3) |
| 4 | Failure to establish a required boundary fails closed | **Partially implemented / unverified** (sandbox startup fails closed; C-3 boundaries do not exist yet) |
| 5 | Management operations require scoped, revocable operator credentials | **Partially implemented / unverified** (per-instance token only; no operator identity, no scopes, no revocation other than delete-and-restart) |
| 6 | Worker-originated mutation of prompts/policies/settings is impossible | **Absent** (mutation paths not uniformly host-enforced) |
| 7 | Telegram token is unavailable to Workers at runtime | **Partially implemented / unverified** (host-side resolution; same-UID storage; runtime gate never recorded) |
| 8 | Workers cannot alter host-owned audit records | **Absent** for the main store; **Partially implemented / unverified** for broker records |
| 9 | Each execution has an explicit, inspectable capability set | **Absent** (uniform worker surface) |

## 10. Mapping to acceptance criteria

Each row restates the acceptance criterion of the slice in the issue's own words (shortened) and
states how this ADR constrains it. The slices own their criteria; this table only traces them.

### #93 — C-3 parent

| Criterion (from #93) | ADR section | What the ADR requires of it |
| --- | --- | --- |
| Main/plugin compromise cannot read state, credentials, management token or Docker socket | §2, §3.2, §6.1 | Needs OS-level separation (C-1, C-2, C-6), not tool confinement; must state which assets remain reachable |
| Worker cannot regain host authority through inherited fds, mounts, env, local sockets | §3.3, §7.2 | Reuses C-2 evidence; must include the sandbox-off default as a FAIL condition, not a skip |
| GitHub operations scoped to Ticket/repository grant | §2 A8, §5 S-7 | Requires C-11 infrastructure; broker-operation narrowing alone does not satisfy it |
| Failure to establish a required boundary fails closed | §5 C-12, §7.1 | Each tier declares its required boundaries; D0 must refuse untrusted-input Tickets rather than claim isolation |

### #97 — C-3a management authentication and authorization

| Criterion | ADR section | What the ADR requires of it |
| --- | --- | --- |
| Unauthenticated requests rejected even from loopback / forged Host/Origin | §4 B-2, S-10 | Already **Implemented** with the per-instance token; keep as regression |
| Tokens scoped and cannot perform unauthorized mutations | §5 C-3, S-11 | Scopes must separate read-only inspection from mutation; token read from `stateDir` by a same-UID Worker must not confer operator authority (needs #93 separation or a non-file custody path) |
| Expired, revoked, malformed, wrong-scope credentials fail closed | §5 C-3 | Revocation must not be delete-and-restart only |
| Sensitive management actions produce attributable audit records | §5 C-4 | Attribution needs an operator identity distinct from the instance token |
| Tests cover every route, alternate methods, error paths | §10 | The schema in 012 §2 (implemented / documented intent / planned) is the labelling convention |
| Docs distinguish network-origin checks from authentication | §4 B-2 | Already stated in `docs/010`; keep |

### #98 — C-3b configuration and policy mutation paths

| Criterion | ADR section | What the ADR requires of it |
| --- | --- | --- |
| All mutation paths enumerated and host-enforced | §2 A5, §3.1, S-2 | Enumeration must include panel routes, `orchestrator_*` tools, settings save paths, prompt files and connector config |
| Worker-originated mutation denied and tested | §3.3 T-3c, S-2 | Denial must be an OS/host check, not a capability-guard name list |
| Capability-expanding / security-weakening changes require the defined approval path | §5 C-5, S-12 | Approval path is an operator credential from #97 with a recorded reason |
| Audit records identify actor, target, previous/new version or digest, authorization context | §5 C-4, §14 | Previous/new digest is required for prompts and policies; an undiggable change is not auditable |

### #99 — C-3c connector credentials and Telegram gate

| Criterion | ADR section | What the ADR requires of it |
| --- | --- | --- |
| Runtime tests prove Workers cannot read the Telegram token | §3.3, S-3, S-4 | Must be proven under the deployed tier (D0 or D1), not only under a hypothetical D2 |
| Logs, errors, traces, tool responses do not disclose secrets | §5 C-8 | Diagnostic snapshot (`docs/014`) must be included in scope |
| Rotation/revocation documented and tested | §5 C-7 | Custody change (if any) must keep rotation possible without a full restart |
| Docs distinguish implemented from unverified runtime behaviour | §9 | This ADR's status vocabulary |
| No production/private-data pilot on prompt-level restrictions alone | §7.1 | D0 is not a pilot tier for private data |

### #100 — C-3d host-owned audit and evidence integrity

| Criterion | ADR section | What the ADR requires of it |
| --- | --- | --- |
| Worker cannot alter or delete host-owned audit records | §4 B-5, S-8, S-15 | Requires storage outside the Worker-writable set (C-13); the main SQLite store does not qualify |
| Records reconstruct the authorization context for sensitive actions | §5 C-4 | Actor/runtime, Ticket/Assignment, grant, target, action, result, artifact refs |
| Integrity checks detect modification, truncation, reordering within stated guarantees | §5 C-14 | The guarantee must be stated (hash chain = tamper-evident, not tamper-proof against the key holder) |
| Docs distinguish operational logs/reports from independently verified evidence | §9 | Worker reports are operational data; the DSH host is not the verifier |

### #101 — C-3e per-Ticket capabilities and credential grants

| Criterion | ADR section | What the ADR requires of it |
| --- | --- | --- |
| Each execution has an explicit, inspectable capability set | §5 C-10, S-6 | Inspectable from the panel and the audit record |
| Out-of-scope tool/credential access denied by host-enforced code | §6.2 | The capability guard is not sufficient; need a host check at the tool/credential call |
| Grants bound to Ticket/Assignment, expire and revoke as specified | §5 C-10 | The issue must itself define expiry, revocation and the deferral of unverifiable grants. |
| Tests cover cross-ticket reuse, escalation, expired, revoked | §5 S-7, S-9 | Cross-ticket reuse is the key adversarial case |
| MCP and broad execution tools remain disabled until verified | §5 C-9 | MCP is absent today; keep it absent until a grant model exists |

## 11. Open questions

1. **C-2: one account or several?** A single dedicated coordinator account is simpler; several
   accounts (core / credential broker / container manager) is stronger but multiplies IPC, socket
   paths and systemd-scope ownership. Which does the operator want to provision first?
2. **Broker process vs in-process credential calls.** With a separate credential broker, every
   credential use becomes an IPC round trip. Is a `SO_PEERCRED`-verified local request acceptable
   for the DSH runtime's latency budget (LLM streaming makes this non-trivial)?
3. **Token custody without a file.** If the management token cannot live in `stateDir` (a file the
   service user owns), where does it live, and how does the launcher and the panel bootstrap get
   it?
4. **GitHub authority model for C-11.** Per-Ticket GitHub App installation tokens with short TTL,
   or a broker-side grant filter over the deployment account? The first is a true boundary, the
   second is an authorization boundary and not a credential one.
5. **Where does the audit store live** if both the Worker host and the DSH host can write
   everything the operator's account writes? Append-only device, separate account with write-only
   access, or an operator-held key signing a hash chain?
6. **What is the minimum tier to authorise production Tickets** with external input: D1 with #97/#99
   accepted, or only D2?
7. **Sandbox-off default.** Do we turn `sandbox.enabled` default to fail-closed (start only when
   the sandbox can be provisioned) or keep D0 as an explicit opt-in with a warning?
8. **Plugin trust model.** Is the plugin a first-party trusted component for C-3 (in-process
   allowed, module boundary only), or do third-party plugins exist and thus need C-9?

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
| **User namespace alone for the DSH host** | A plain user namespace as the service user still maps to a namespace with access to its own files and `/run/user/<uid>/docker.sock`; the boundary has to be the account/namespace pair plus socket restrictions (C-2 and C-6 together). |
| **Audit via the existing SQLite store plus `chattr +i`** | Root can clear the immutable flag and the store is writable by the account that runs the Workers when the sandbox is off; the guarantee would be unstated and untestable. |
| **Per-Ticket GitHub grants purely through prompt instructions** | Prompt-level restriction; O-C3 is explicitly a technical residual. |

## 13. Out of scope

- C-2 Worker container changes that are already accepted.
- Production rollout or deployment authorization.
- Changing the C-2 acceptance evidence or its manifest.
- Implementation of any slice in this ADR.
- Federation identity, delegation or PAP integration (see 012).
- Confidentiality classification (C-16) beyond naming it as a boundary gap.

## 14. Review notes

This document was prepared as a design draft on a branch from `main` at `e593cf1`. It changes
documentation only. It does not modify host code, fleet configuration, `BROKER_FS`, credentials or
the management token. It has not been merged and must not be merged without the owner's decision
on the open questions in section 11.

Every "Implemented" row refers to code in this repository; every "Proposed" row refers to a control
that is not enforced today. No row in this document asserts that C-3 is satisfied.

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
