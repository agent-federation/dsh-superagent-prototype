# Design record: host-owned session-bindings writer for DSH sessions

**Type:** Design record. **Status:** `Planned` — design only. No code accompanies this record, nothing here is
authorized for implementation, and no file outside `docs/` is changed by it. A separate implementation issue with
the test matrix in [§7](#7-test-matrix) is created only after this record is accepted.

**Source:** [agent-federation/dsh-superagent-prototype#285](https://github.com/agent-federation/dsh-superagent-prototype/issues/285),
with the agent-ready task comment on that issue asking for this record.

**Related:** [#291](https://github.com/agent-federation/dsh-superagent-prototype/issues/291) (orchestrator-only p-e
identity and worker task routing — §8 says what it needs from this writer),
[agent-federation/dsh-plugins#35](https://github.com/agent-federation/dsh-plugins/issues/35) (durable ops-notifier
target, the consumer that exposed the gap), [012 Federation boundary](../012-federation-boundary.md),
[015 Configuration and policy mutation guard](../015-configuration-mutation-guard.md),
[`docs/design/c3-host-plugin-trust-boundary-adr.md`](c3-host-plugin-trust-boundary-adr.md).

**Scope of record: the orchestrator only.** An owner amendment on the #285 thread (2026-12-28) decides that the writer
binds the **orchestrator Session and nothing else**: one binding per runtime/host, held by the orchestrator identity. A
worker or subagent Session gets no binding, no key, no token and no ops target; the orchestrator addresses workers
internally. That amendment **supersedes any part of #285's wording that implies every new DSH session needs an entry** —
the per-session entry was the observed cutover workaround, not the target design. This record is written to the
amendment: the mapping keys on an **orchestrator-marked preset + scope root**, and any Session whose preset is not
marked orchestrator is refused with `not_an_orchestrator` (§3), never bound and never fallen back to `lead`. Read §2
and §3 first if you read nothing else; the rest of the record (placement, file contract, schema, non-goals) is unchanged
by the amendment.

**Inputs read for this record:** #285 and #291 in this repository; the `agent/created` lifecycle contract and the
`SessionHeader` shape of `@deepseek-ai/dsh-agent` / `@deepseek-ai/dsh-session` 0.3.0-rc.4 as installed in this
repository; `Sessions.install()` and `Sessions.ensure()` in [`src/app/sessions.ts`](../../src/app/sessions.ts);
[`src/app/guarded-fs.ts`](../../src/app/guarded-fs.ts) and [`src/app/audit.ts`](../../src/app/audit.ts) for the
existing atomic-write and `0600`/`0700` conventions; [012](../012-federation-boundary.md) and
[`docs/design/c3-host-plugin-trust-boundary-adr.md`](c3-host-plugin-trust-boundary-adr.md) for the authority boundary.

**Inputs not verifiable from this repository:** the `agent-board` package and its `MIGRATION-v2.md`,
`sessionPrincipals` and `agentPresets` fallbacks live in `agent-federation/dsh-plugins`, which is outside this
repository's GitHub read scope and is not in this checkout. Section [§5](#5-entry-schema) therefore takes the entry
schema from #285's requirement (`sessionId`, `principal`, `scope`, `role`, `issuedBy`, `createdAt`) and the
`issuedBy: host-writer` value from that same requirement; it does **not** claim to have re-read agent-board's current
validator. **Where agent-board's actual schema differs from this record, agent-board wins** and the implementation
issue must reconcile the difference before it writes any entry. The same applies to the two fallbacks named in
[§8](#8-open-questions-and-migration): their current behavior is described from #285 and #291, not from a read of
agent-board's source.

## 0. Conclusion first

The writer is a **small host-only module with a lifecycle subscription, not a DSH plugin and not a tool**. It observes
`agent/created`, identifies the **orchestrator Session** — the one Session per runtime/host — by an
**explicitly orchestrator-marked preset plus its scope root** in operator-owned configuration, maps it to exactly one
`{federation, scope, role, principal}`, and writes **one entry** into the host-owned `session-bindings.json` under a
regular-file, `0600`, `0700`-parent, temp-file-plus-`rename` contract. Every other Session — a worker, a subagent, a
side conversation, a reviewer, a plain main Session on a host with no orchestrator mark — is **refused with
`not_an_orchestrator`** and writes nothing. Everything it cannot resolve from the header and the orchestrator mark is a
refusal that writes nothing and logs a static reason. It creates no key, no trust entry, no token and no profile, calls
no network, and grants no authority; agent-board keeps validating principal, key and trust on every call.

The two decisions worth reading twice are:

- **Placement (§1):** a host module composed by `src/index.ts` and wired in a single line inside `Sessions.install()`,
  next to the existing `agent/created` subscription, behind its own constructor seam (`SessionsHost.bindings`), so the
  writer is tested with fake dependencies and no Runtime. It is deliberately *not* a second `agent/created` plugin row:
  two independent subscribers to the same serial event would leave the decoration order and the on/off switch in two
  places.
- **Orchestrator-only, and refusal is never a default (§2, §3):** only a preset the configuration marks as the
  orchestrator can bind; a worker or subagent preset, an absent preset, an ambiguous mapping, a cwd outside the scope
  root, a Session with an `origin`, or any malformed input is a refusal that writes nothing and logs a static reason.
  There is no default entry, no "main Session becomes lead" rule, no per-worker entry, and no inference from text or
  from cwd.

## 1. Trigger and placement

### 1.1 Which host event

The writer observes **`agent/created`** on the DSH Cordis context — the same serial lifecycle event that
`Sessions.install()` already subscribes to for decoration — to find **its one Session, the orchestrator**. It is not a
per-Session binding service: the event fires for every Session, and the writer's job is to recognise the orchestrator
and to leave every other Session alone ([`src/app/sessions.ts`](../../src/app/sessions.ts)). As declared by `@deepseek-ai/dsh-agent` 0.3.0-rc.4, the payload is
`{ agent, source, signal }` with `source: 'startup' | 'resume' | 'clear' | 'compact'`, dispatch is `serial`, and a thrown
or rejected listener **fails creation**. Consequences that shape this record:

- **The writer must never throw.** A refusal or an I/O failure is caught and recorded; it does not fail Session
  creation and does not depend on listener order.
- **`agent/created` is not "a new Session was asked for".** `startup` covers a fresh Session *and* a process boot that
  registers every existing Session, `resume`/`clear`/`compact` re-announce an existing one. The writer therefore does
  not key off the event alone; it is idempotent on the entry ([§4](#4-file-contract)) and filters by header
  ([§3](#3-resolution-and-fail-closed-rules)).
- **It is the earliest point with a complete header.** The `SessionHeader` already carries `id`, `cwd`,
  `agentPreset`, `origin`, `parentSession`, `isSeeded` and `delegationDepth` when `agent/created` fires.

`agent/disposed` is **not** a trigger: bindings are retained ([§8.3](#83-removal-of-a-session)).

### 1.2 Host code, not a tool

The writer runs as part of the host process that owns `Sessions`, before or beside decoration. It registers **no tool**:
no `orchestrator_bind*` tool, no worker tool, no management route, no CLI subcommand in this slice. The reasons are
requirements, not preferences:

- A model-invokable writer lets a prompt-injected Session mint the entry that a later consumer reads as its principal.
  The writer's whole value is that its input is the host's own header plus operator-owned configuration.
- The writer holds a filesystem path outside `stateDir` (the host config root, [§4.1](#41-path-ownership-and-mode)).
  Exposing that capability to a Session contradicts the capability split in
  [`docs/design/c3-host-plugin-trust-boundary-adr.md`](c3-host-plugin-trust-boundary-adr.md).

The management API (§8.4) may later gain a **read-only** view of the orchestrator mark and the last refusals; it does
not gain a write path.

### 1.3 Where the code lives

| Option | Shape | Assessment |
| --- | --- | --- |
| **A. Host module + one call site in `Sessions.install()`** | `src/app/session-bindings.ts`, constructed by `src/index.ts` from deployment settings and handed to `SessionsHost` behind a narrow interface (`bindings?: { observe(agent): void }`), called from the existing `agent/created` listener | **Chosen.** One subscriber to the event; the writer's dependencies are the header, the orchestrator mark and a path, so it is unit-testable with a temp directory and no DSH context; the on/off switch is one composition decision; the failure path stays inside the listener that already must not throw |
| **B. Separate plugin row composed by the deployment** (`dsh-superagent-session-bindings`) | Its own `cordis.patch.yml` row, `disabled: true` by default | Rejected for this slice: a second `agent/created` subscriber gives two serial listeners whose relative order the profile decides, and the writer's correctness would depend on decoration having run first; it also duplicates the deployment's plugin configuration for a component with no tool surface and no settings form of its own. Revisit only if a deployment needs the writer without this bundle |
| **C. Extend `Sessions`/`Runtime` in place** | The mark, resolution and write logic inline in `src/app/sessions.ts` / `src/app/runtime.ts` | Rejected: `sessions.ts` is the decoration and delivery module and `runtime.ts` owns boot; binding resolution would be untestable without booting the Runtime, and #285 explicitly asks for a testable seam |

`src/session-bindings/` may hold the pure pieces (mark schema, resolution function, file writer) with
`src/app/session-bindings.ts` as the lifecycle adapter; the split is an implementation detail of option A, not a new
boundary. The resolver and the file writer take their clock, uid and path as arguments so tests need no `chown`, no
root and no real `~/.config`.

### 1.4 Enabling and disabling

The writer is **off unless configured**. A deployment enables it with a settings block read at startup, not at a
mutation route:

```yaml
# deployment configuration, not a management route and not a Session tool (docs/015: deployment
# configuration is changed by the deployment, never by a route or a tool)
sessionBindings:
  enabled: true                    # default false
  path: /home/agent/.config/agent-federation/session-bindings.json
  orchestrator: { kind: orchestrator, preset: …, root: …, … }
```

- `enabled: false` (default) — the writer is not constructed, nothing is read and nothing is written. A deployment that
  does not use agent-board sees no new file access.
- `enabled: true` with a malformed mark, a mark whose `kind` is not `orchestrator`, a relative path, or a path outside
  the host config root — **the writer refuses to start** and the deployment reports the static reason at boot; it does
  not start in a degraded write-anything mode.
- `enabled: true` on a host that is **not** an orchestrator host — the deployment leaves the mark out and `enabled`
  false; a host that runs only workers has nothing for this writer to bind (§2.4).
- `path` is pinned per deployment; the file is host-owned ([§4.1](#41-path-ownership-and-mode)).

## 2. Mapping

### 2.1 Shape: one orchestrator mark per host

The mapping is **operator-owned configuration, not a lookup table of sessions**. It says which
(`preset`, `root`) pair *is* the orchestrator on this host, and what identity that orchestrator carries. A Session that
is not that pair binds nothing.

```ts
interface SessionBindingsConfig {
  enabled: boolean
  path: string
  /** Exactly one orchestrator mark per runtime/host; at most one may be active (§2.3). */
  orchestrator: OrchestratorMark
  /** One-off exact-session override for an orchestrator rotation; empty by default (§2.5). */
  orchestratorSession?: ExactOverride
}

interface OrchestratorMark {
  /**
   * The kind of binding this mark authorizes. Only `orchestrator` exists: its presence is the *only* way a Session can
   * become the orchestrator, and any other value is a configuration error, not a weaker mark (§2.3).
   */
  kind: 'orchestrator'
  /** The preset the orchestrator Session is created with (e.g. the router preset). */
  preset: string
  /** Absolute, canonical scope root the orchestrator's `cwd` must be at or below. */
  root: string
  federation: string
  scope: string
  role: string
  principal: string
  /** Defaults to `host-writer`. Any other value must name an operator-run migration (§2.6). */
  issuedBy?: string
}

interface ExactOverride extends Omit<OrchestratorMark, 'preset' | 'root'> {
  sessionId: string
  /** The orchestrator mark the override replaces, so an override cannot widen what "orchestrator" means (§2.5). */
  replacesPreset: string
  root: string
}
```

The config is validated with a strict schema (unknown keys are errors, every field is a non-empty string, `root` is
absolute and canonical, `kind` is exactly `orchestrator`). A malformed configuration is a **startup refusal**, not a
per-Session refusal: a deployment with a misspelled key or a non-orchestrator `kind` must not run half-marked.

**No roster of principal mappings.** #285 sketched a roster `sessionBindings: [{ preset, scope, root, principal,
role }]` covering every preset. Under the owner amendment that roster is wrong by construction: it would hand a worker
or a subagent its own entry. The shape above is deliberately narrower — **one orchestrator mark**, plus an optional
exact override for rotating the orchestrator itself. Workers are not in the configuration at all.

### 2.2 What the mark may key on, and what it may not

| Input | Used to decide "is this the orchestrator"? | Rule |
| --- | --- | --- |
| `agentPreset` (from the header) | **Yes**, the identity key | Must equal the mark's `preset`. Any other preset — including another bundle preset — is `not_an_orchestrator` (§3), no write |
| `cwd` (from the header) | **Yes**, the placement key | Must be at or below the mark's `root` (§3.3). A matching preset outside the root is `outsideScopeRoot` |
| `sessionId` | Only through the explicit `orchestratorSession` override (§2.5) | Never matched by pattern, prefix, timestamp or ordering |
| Session title, prompt text, model output, message content | **No** | No field of the configuration is compared with model-produced or human-written text |
| `parentSession`, `delegationDepth` | **No** (recorded in the refusal reason only) | A Session that is derived is refused anyway (§3.2) |
| The agent's tool calls or the Session's own request to be bound | **No** | A Session cannot request, widen or relabel its own binding, and cannot request one at all |
| The value of `masterId`, "the first Session", "the Session with a router preset anywhere" | **No** | Those are *hints* an implementation might be tempted to use; only the mark decides |

**Never guess \`lead\`.** No rule, default or fallback assigns the `role` `lead` (or any role) because a Session looks
main, because it is the `masterId`, because it arrived first, or because no mark matches. The role comes from the mark
and from nowhere else. A host whose orchestrator truly is `lead` names `role: lead` in the mark; a host that is not an
orchestrator host configures no mark and binds nothing.

### 2.3 The identity carried by the mark

The owner amendment names the identities this design is written for: one binding per runtime/host, held by the
orchestrator identity — `agent-federation/federation/super-lead` on the lead host, and
`agent-federation/dsh-superagent-prototype/lead`, the it-start orchestrator and the C3 orchestrator on theirs. Those
values are **deployment configuration and do not belong in this repository**; the shape is:

| Field | Meaning | Example (illustrative, not configuration shipped here) |
| --- | --- | --- |
| `preset` | the orchestrator preset on this host | the bundle's router preset |
| `root` | the orchestrator's scope root | the host's control-plane root |
| `federation` | the federation the orchestrator belongs to | `agent-federation` |
| `scope` | the scope it speaks for | `federation`, or a named project scope |
| `role` | the orchestrator role in that scope | `lead` (or the orchestrator role name that scope uses) |
| `principal` | the orchestrator principal name | the host's orchestrator principal |
| `issuedBy` | who wrote the entry | `host-writer` (default) |

The example pair from the amendment — `super-lead`/`federation` and `lead`/`dsh-superagent-prototype` — is the
**preset + role/scope pair**, one such pair per host. A host carries **exactly one**; two marks, two roots that overlap,
or a mark whose `kind` is anything but `orchestrator` is a **startup refusal** (§3.4 `ambiguousMapping` for the Session,
and the deployment reports the configuration error at boot).

The preset names this bundle defines are in [`src/app/sessions.ts`](../../src/app/sessions.ts) and
[`cordis.patch.yml`](../../cordis.patch.yml). The mark names whichever of them the deployment treats as its
orchestrator; this record deliberately does not hard-code that choice, because a host that runs the orchestrator under a
different preset (a C3 control-plane preset, for instance) must be able to say so without a code change.

### 2.4 Worker, subagent and every other Session

Under the amendment these are **not configured**, and their refusal is a design property rather than an omission:

| Session | Preset the header carries | When it reaches the writer | Outcome |
| --- | --- | --- | --- |
| Worker | the bundle's worker preset | `agent/created` fires for it like any Session | `not_an_orchestrator`, no write |
| Worker's subagent | the subagent preset, and `origin: 'subagent'` | as above | `derivedSession` (the `origin` check runs first, §3.2) |
| Reviewer | the bundle's reviewer preset | as above | `not_an_orchestrator`, no write |
| Main Session on a host with no orchestrator mark | any | as above | `not_an_orchestrator`, no write |
| A Session a person opens in the Web UI | DSH's default preset until re-selected | as above | `not_an_orchestrator` (its header was not the orchestrator preset) |

Adding a preset to the mark because "the workers also need to be identified" is exactly the change the amendment
forbids; if a future design needs worker identity, it is a different record with a different trust argument, not a row
here.

### 2.5 Exact-session override (orchestrator rotation only)

`orchestratorSession` exists for one case: the **orchestrator Session itself** was rotated before a person could update
the mark's preset or root — #285's `control-plane-migration` case, in its orchestrator-only form. It is:

- **explicit**: one override for one full 64-character session id, matched by exact string equality;
- **narrow**: it must carry `replacesPreset`, the mark's preset it stands in for, and `root`; a Session whose header
  preset is not `replacesPreset`, or whose cwd is not at or below `root`, is refused exactly as without the override —
  the override can never introduce a *second kind* of orchestrator, only the same one under a rotated id;
- **not the default**: absent in every deployment that enables the writer, and never created by the writer itself;
- **reported**: a used override logs the fixed marker `exactOverride`; an unused one is left alone (no cleanup, no write,
  no removal).

The writer never creates an override, never promotes one to the mark, and never edits configuration.

### 2.6 `issuedBy`

Every entry the writer produces carries `issuedBy: host-writer`. That value is the only one the writer may write on its
own. An orchestrator binding appended by an operator during a migration carries its own marker (the hand-added
`issuedBy: control-plane-migration` in #285's motivation is exactly that), and the writer treats it as it treats its own:
an identical binding is idempotent, a conflicting one is a refusal. The writer does not rewrite, relabel or delete an
entry it did not produce, and — under the amendment — it does not remove a worker entry a previous deployment may have
created (§8.3).

## 3. Resolution and fail-closed rules

### 3.1 Inputs

All inputs come from the **Session header plus configuration**. Nothing else is read: no message text, no model output,
no filesystem inspection of the Session's directory contents, no network.

| Input | Source | Used for |
| --- | --- | --- |
| `sessionId` | `session.id` (equals `header.id`) | the entry's `sessionId`, exact-override lookup |
| `cwd` | `header.cwd` | the scope-root containment check |
| `agentPreset` | `header.agentPreset` (§3.5 for the absent case) | the orchestrator test |
| `origin` | `header.origin` (`subagent` \| `side` \| `rewind`) | filter: a derived Session is never bound (§3.2) |
| `parentSession`, `delegationDepth` | header | recorded for the refusal reason only |
| the orchestrator mark + path + enabled | deployment configuration (§2) | everything else |

### 3.2 Resolution order

A bind attempt runs these steps in order and stops at the first refusal. Every refusal is a **no-write**: the file is
not opened for writing, not created and not rewritten, and no temporary file is left behind.

1. **Disabled.** `enabled` is false → no attempt at all (no log line; the writer is not running).
2. **Derived Session.** `header.origin` is present (`subagent`, `side`, `rewind`) → `derivedSession`, no write. A
   subagent is part of its parent's execution, never an orchestrator; binding it would let one Session multiply
   principals. This check runs before any configuration lookup, so a subagent cannot be rescued by a matching preset.
3. **Header completeness.** `sessionId` is not the expected id form, or `cwd` is absent or not an absolute canonical
   path → `incompleteHeader`. An absent `agentPreset` is `not_an_orchestrator` (step 4): a Session with no recorded
   preset was not created as the orchestrator.
4. **The orchestrator test — `not_an_orchestrator`.** The writer asks one question: *is this Session the orchestrator
   this host configured?*
   - an exact `orchestratorSession` override names this `sessionId` and its `replacesPreset` equals
     `header.agentPreset` → the override is the candidate (§2.5), continue to step 5;
   - otherwise, `header.agentPreset` equals the mark's `preset` → the mark is the candidate, continue to step 5;
   - otherwise → **`not_an_orchestrator`**, no write. This covers every worker, subagent, reviewer and plain Session,
     and an absent preset. It is a first-class outcome, not an error: under the owner amendment **workers must not be
     bound**, so the common case on a busy host is a refusal with this reason.
5. **Scope-root containment.** Compare the candidate's `root` with `header.cwd` **by path components, not by string
   prefix** (§3.3): `cwd === root` or `cwd` starts with `root + sep`. Not contained → `outsideScopeRoot`. A preset match
   outside the root is **not** converted into `not_an_orchestrator`: the Session *looks* like the orchestrator at the
   wrong place, which is the case an operator most needs to see as a misconfiguration rather than as noise.
6. **Configuration ambiguity.** More than one orchestrator mark, two overrides for one id, an override whose
   `replacesPreset` is not the mark's preset, or a `kind` that is not `orchestrator` → `ambiguousMapping` (a
   **configuration error**, refused at the Session and reported once at boot). The writer never resolves ambiguity by
   picking the longest root, the first mark or the newest override.
7. **Identity completeness.** The chosen mark's `federation`, `scope`, `role`, `principal` must all be non-empty and
   free of control characters; otherwise `invalidMapping`.
8. **File preconditions.** the §4.1 and §4.2 checks (path walk, regular file, uid, modes, size, parse). Any failure →
   that refusal.
9. **Conflict or idempotence.** §4.3.
10. **Write.** §4.4.

### 3.3 Cwd containment and canonicalization

- The header's `cwd` is already a canonical absolute path (it is recorded through the execution-world filesystem at
  creation). The mark's `root` is resolved once at startup with `realpath` before it enters the in-memory mark. If a
  root cannot be resolved (unreadable ancestor, ELOOP), the writer refuses to start rather than comparing against a
  nonexistent path; if a header `cwd` cannot be resolved when a comparison needs it, the attempt is refused with
  `canonicalizationFailed` — a path that cannot be resolved is not assumed to be inside a root.
- A `root` that is a symlink is resolved once at startup, and the resolved value is what the mark holds in memory; the
  configured text is kept only for logging.
- Containment is about **where the Session was created**, not where it may later `cd`. The writer never re-reads the
  Session's directory after creation. A Session that later `cd`s out of its root keeps the binding its creation place
  earned; it does not lose it and does not gain another.

### 3.4 The reason vocabulary

The log line carries exactly one of these static codes, never a free-form message built from Session content:

| Code | Condition | Expected? |
| --- | --- | --- |
| `disabled` | not logged; step 1 | — |
| `derivedSession` | the header has an `origin` (subagent, side, rewind) | yes (debug) |
| `not_an_orchestrator` | the Session is not the configured orchestrator: its preset is not the mark's (or the override's `replacesPreset`), or it records no preset — workers, subagents' parents' siblings, reviewers, plain Sessions | yes (debug) |
| `incompleteHeader` | id/cwd missing or malformed | no (warning) |
| `outsideScopeRoot` | the orchestrator preset at a cwd outside the mark's root | no (warning) |
| `ambiguousMapping` | more than one mark/override applies, or the configuration is not a single orchestrator mark | no (warning, and once at boot) |
| `invalidMapping` | the mark lacks a field or holds a control character | no (warning) |
| `canonicalizationFailed` | a real path could not be resolved | no (warning) |
| `malformedFile` | the file is not valid JSON or not a JSON object/array of the expected shape | no (warning) |
| `duplicateSessionEntries` | the existing file holds two or more entries for this session | no (warning) |
| `notRegularFile` | the path is a symlink, a directory, a device, a FIFO or a socket | no (warning) |
| `wrongOwner` | the file or parent is not owned by the writer's uid | no (warning) |
| `wrongMode` | the file is not `0600`, or the parent is not `0700` | no (warning) |
| `conflictingBinding` | an existing entry for this session differs from the resolved one | no (warning) |
| `writeFailed` | the temp-file write, `fsync`, `rename` or directory `fsync` failed (temp removed) | no (warning) |

`derivedSession` and `not_an_orchestrator` are **expected on a healthy host** — every worker Session produces the
second one, once, at creation — and are logged at debug level so they do not drown the warnings. The rest are logged at
warning level with the same static fields. No refusal contains a secret, a path fragment beyond the two roots, or any
Session text.

`not_an_orchestrator` is the amendment's named refusal: **a worker or subagent Session is refused with this code and the
file is left unchanged**, and there is no fallback that turns it into a binding (no `lead` default, no "nearest preset",
no cwd inference — §2.2).

### 3.5 Preset selection timing

`agent/created` fires before decoration, and this bundle re-selects the preset for a Web-UI-opened Session
(`agent-preset/selected`, [`src/app/sessions.ts`](../../src/app/sessions.ts)). The writer therefore reads
`header.agentPreset` **as recorded in the header at creation**, not the live selection: the header is immutable, it is
the value the Session was created with, and it is what a later reader can re-check. Two consequences matter under the
amendment:

- A Session a person opens in the Web UI is created with DSH's default preset and is **refused**
  (`not_an_orchestrator`), even if this bundle later re-selects the router preset for it. A person who opens a Session
  by hand does not thereby mint the orchestrator binding; the orchestrator is the Session the host created with the
  marked preset, at `ensure()` time.
- Changing a preset afterwards is not a re-bind. The binding, once written for the orchestrator, stays; §4.3 turns any
  attempted re-bind to a different identity into an explicit `conflictingBinding` instead of a silent rewrite. If a
  deployment needs re-binding on preset change, that is a new decision for the implementation issue, not an implicit
  behavior here.

### 3.6 What the writer does with malformed input

No partial success. If the configuration is well-formed but the file is malformed (§3.4 `malformedFile`), the writer
**writes nothing** — it does not rewrite the malformed file with a single correct entry, because doing so would discard
whatever an operator put there. The operator fixes the file; the next `agent/created` for the orchestrator writes the
entry idempotently (or reports the same refusal again).

## 4. File contract

### 4.1 Path, ownership and mode

| Property | Requirement | Check |
| --- | --- | --- |
| Path | Absolute, under the **host config root** (the directory that holds `agent-federation/`), resolved by the deployment; the writer refuses a path outside it at startup | configuration validation |
| Parent directory | Owned by the writer's uid, mode **`0700`**; created by the writer with `mkdir(…, { recursive: true, mode: 0o700 })` when absent | `lstat` + mode/uid compare before any write |
| File | **Regular file**, owned by the writer's uid, mode **`0600`** | `lstat` (no follow) before opening: `!isFile()` → `notRegularFile`; symlink → `notRegularFile`; uid ≠ `process.getuid()` → `wrongOwner`; `(mode & 0o777) !== 0o600` → `wrongMode` |
| Symlinked path components | The parent is opened and every component from the config root is walked with `O_NOFOLLOW` (the approach already used by [`src/app/guarded-fs.ts`](../../src/app/guarded-fs.ts) and [`src/app/audit.ts`](../../src/app/audit.ts)) | walk refuses before the file is read |
| Size | A fixed maximum (e.g. 1 MiB) beyond which the file is refused as `malformedFile` | `fstat` before read |
| Content | A JSON document the writer can parse into an array (or the wrapper object the file already uses) of entries | parse |

The writer **does not repair** a wrong mode or owner: `wrongMode` and `wrongOwner` are refusals for an operator to fix,
not conditions the writer "helpfully" corrects. It is a writer of bindings, not an owner of the permissions of a file
someone else created; silently `chmod`-ing a `0644` file would hide the fact that the file was world-readable.

### 4.2 Reading and preserving

The existing document is parsed and **preserved in full**: entries for other sessions, unknown fields on other
entries, and the array order are kept as they are. Only two operations exist:

- **append** one entry when the session has none ([§4.3](#43-idempotence-and-conflict));
- **no-op** when the identical entry is already present.

There is no update, no delete, no reorder and no normalization pass in this slice.

### 4.3 Idempotence and conflict

For the resolved session id:

| Existing state | Outcome |
| --- | --- |
| No entry for this session | **append** the entry, then `rename` |
| One entry, and its `sessionId`, `principal`, `scope`, `role` and `federation` equal the resolved values (`issuedBy` and `createdAt` are **not** compared) | **idempotent no-op**: no write, no mtime change, one debug log line |
| One entry that differs in any of those five fields | **refusal** `conflictingBinding`; the file is untouched |
| Two or more entries for the same session | **refusal** `duplicateSessionEntries` (§3.4); the writer never picks one |

`createdAt` is part of the entry but not part of identity: a repeat bind of the same binding does not rewrite the
timestamp, so the file is stable across resumes and boots.

### 4.4 Atomic write

The write is temp-file + `rename` **in the same directory**:

1. Re-read the current file under the held parent fd (the check in §4.3) — the read and the rename are close together,
   and §8.2 explains what that does and does not guarantee under concurrency.
2. Create `session-bindings.json.<random>.tmp` with `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW`, mode `0o600`, in the
   same directory.
3. Write the full document (existing entries plus the new one) to the fd; `fsync` the fd.
4. `rename` the temp over the target.
5. `fsync` the directory.
6. On any failure in 2–5: `unlink` the temp file and report `writeFailed`; the target keeps its previous content.
   A failure after the `rename` returns is `writeFailed` with the entry already committed — the writer logs it as
   committed rather than claiming nothing happened (the same distinction
   [`GuardedCommitError`](../../src/app/guarded-fs.ts) already makes).

The writer never truncates the target in place, never writes through a symlink, and never leaves a temp file when it
returns.

## 5. Entry schema

### 5.1 Fields

The entry carries **exactly** the fields #285 requires agent-board to read, and nothing else. Under the amendment there
is **one entry per host**, for the orchestrator Session:

| Field | Type | Value |
| --- | --- | --- |
| `sessionId` | string | the orchestrator Session's id from the header |
| `principal` | string | from the orchestrator mark |
| `scope` | string | from the orchestrator mark |
| `role` | string | from the orchestrator mark |
| `federation` | string | from the orchestrator mark (#285 lists `{federation, scope, role, principal}` as the rule's target, and #285's entry requirement names `sessionId`, `principal`, `scope`, `role`, `issuedBy`, `createdAt`) |
| `issuedBy` | string | `host-writer` |
| `createdAt` | string | ISO-8601 UTC with millisecond precision, the writer's clock, **written once** and never refreshed |

**The `federation` question is open (#285 open question 2; §8.1).** #285's rule target names four fields and its entry
requirement lists six, and agent-board's reader was not available to this record (§Inputs). Two readings are possible:

- **(a) `federation` is an entry field** — the entry is the seven fields above, and the mark's target maps onto it
  verbatim;
- **(b) `federation` is configuration only** — it selects which federation's file the entry belongs to (or is
  informational for the operator), and the entry is the six fields of #285.

This record takes **(a)** as the working shape because dropping a configured field silently loses information an
operator explicitly declared, and takes the field order `sessionId, principal, scope, role, federation, issuedBy,
createdAt`. The implementation issue must confirm agent-board's validator before writing the first entry; if
agent-board rejects unknown fields, (b) wins and `federation` stays in configuration only. Either way the writer adds
**no** field of its own invention — no `boundAt`, no `version`, no `comment`, and no per-worker entry.

### 5.2 Worked example

Configuration (deployment-only, illustrative values, one orchestrator mark):

```yaml
sessionBindings:
  enabled: true
  path: /home/agent/.config/agent-federation/session-bindings.json
  orchestrator:
    kind: orchestrator
    preset: dsh-superagent-router
    root: /home/agent/control-plane
    federation: agent-federation
    scope: control-plane
    role: lead
    principal: c3-control-plane
```

Session header observed at `agent/created` (the rotated control-plane Session of #285's motivation):

```json
{
  "id": "session-7d1e8d3c0b9a4f2e8c1d5a6b7f8e9d01",
  "cwd": "/home/agent/control-plane",
  "agentPreset": "dsh-superagent-router",
  "isSeeded": false
}
```

Resolution: step 2 no `origin`; step 3 header complete; step 4 the header preset equals the mark's preset, so this
Session **is** the orchestrator; step 5 `cwd === root`; step 6 one mark; step 7 complete; steps 8–9 no entry yet. Entry
written:

```json
{
  "sessionId": "session-7d1e8d3c0b9a4f2e8c1d5a6b7f8e9d01",
  "principal": "c3-control-plane",
  "scope": "control-plane",
  "role": "lead",
  "federation": "agent-federation",
  "issuedBy": "host-writer",
  "createdAt": "2026-12-28T00:41:05.000Z"
}
```

The same Session announced again with `source: "resume"` resolves identically and is an **idempotent no-op** — the
`createdAt` above survives.

The refusals around that one binding, which is what a host actually sees:

| Session created as | Header | Outcome |
| --- | --- | --- |
| the orchestrator at another root | same preset, `cwd: "/home/agent/control-plane-v2"` | **`outsideScopeRoot`** — `/home/agent/control-plane-v2` does not start with `/home/agent/control-plane/`, so a prefix comparison is not used |
| a worker | `agentPreset: "dsh-superagent-worker"`, `cwd` inside the ticket root | **`not_an_orchestrator`**, no write, file unchanged |
| a worker's subagent | subagent preset, `origin: "subagent"` | **`derivedSession`**, no write |
| a Session a person opened | DSH's default preset | **`not_an_orchestrator`**, no write |
| the orchestrator rotated by hand | any preset, with an `orchestratorSession` override naming this id and `replacesPreset: dsh-superagent-router` | **entry written**, logged with `exactOverride` |

## 6. Non-goals

The writer does nothing below, and the implementation issue's tests assert the absence of each path:

- **No keys.** No key generation, rotation, derivation, storage or reference; no `ssh-keygen`, no crypto imports for
  keys.
- **No trust.** No write to a trust registry, a trust entry, a trust anchor, a participant profile or a revocation
  list. It does not decide that a principal is trusted, and it does not make a principal trusted by binding it.
- **No tokens.** No p-e token, no UIA token, no management token, no operator credential, no `.netrc`, no credential
  reference.
- **No profile configuration.** No edit of `config.yaml`, `agentPresets`, permission presets, prompts or policies.
- **No worker or subagent identity.** No entry, key, token, ops target or binding for a worker session, a subagent, a
  side conversation or a reviewer. The orchestrator addresses them internally (owner amendment, 2026-12-28); if such a
  Session ever needs an identity it is a different record, and this writer refuses it with `not_an_orchestrator`.
- **No authority.** A binding is a claim about *which named principal this Session is*, resolved from operator-owned
  configuration. It is not a grant: the writer does not decide that the principal may do anything, does not widen a
  Session's tools, scope or sandbox, and does not change what the SuperLead admits. Authority stays where
  [012](../012-federation-boundary.md) and [015](../015-configuration-mutation-guard.md) put it.
- **No network.** No socket, no HTTP client, no `gh`, no `lark-cli`, no DNS. The module imports no network API, and the
  test asserts the import graph.
- **No p-e, UIA or authority surface.** No call to a governance service, a registry, a gateway, a decision window or a
  PAP verifier.
- **No child process.** The writer spawns nothing (the same rule [012](../012-federation-boundary.md)'s no-shell rule
  applies to host-side helper code).
- **No Session mutation.** It does not rename, re-preset, re-permission, stop, create or dispose a Session, and it
  never fails `agent/created`.
- **No deletion.** It does not remove entries, including for sessions that no longer exist (§8.3).
- **No repair.** It does not `chmod`, `chown` or rewrite a malformed file (§3.6, §4.1).

The one thing it does — give **the host's orchestrator Session** its one binding, by appending a missing entry or
confirming an identical one — is the whole of its effect on the host.

## 7. Test matrix

Each row is a test case for the implementation issue. "Written" means the file's parsed entries after the attempt;
"no write" is asserted by file mtime and inode as well as content, so a no-write that rewrites the same bytes still
fails. Rows 3–6 are the owner amendment's orchestrator-only contract and are the rows the issue calls out explicitly.

| # | Case | Setup | Expected outcome |
| --- | --- | --- | --- |
| 1 | First bind of the orchestrator | Empty config root, valid orchestrator mark, the orchestrator header (mark's preset, cwd at the root) | **Entry written**: one entry, `issuedBy: host-writer`, parent created `0700`, file `0600`, regular |
| 2 | Repeat bind | Bind the same orchestrator twice (or `agent/created` with `source: resume`) | **Idempotent no-op**: one entry, unchanged `createdAt`, mtime unchanged |
| 3 | **Worker Session** | `agent/created` for a worker Session: the bundle's worker preset, cwd inside the ticket root, no `origin` | **Refused `not_an_orchestrator`**: no file created (or the existing file byte-identical, same mtime) |
| 4 | **Subagent Session** | `agent/created` for a subagent: subagent preset, `origin: 'subagent'` | **Refused `derivedSession`** (the origin check precedes the preset check); file unchanged |
| 5 | **Other non-orchestrator presets** | `agent/created` for the reviewer preset, for DSH's default preset, and for a Session whose header has no `agentPreset` | **Refused `not_an_orchestrator`** in all three cases; file unchanged |
| 6 | **No fallback to `lead`** | Every non-orchestrator case above, with the orchestrator mark carrying `role: lead` | The refusal is never converted into an entry; the file has no new entry and no `lead` principal appears |
| 7 | Orchestrator at another root | Mark's preset, `cwd` `…/control-plane-v2` with root `…/control-plane` (prefix but not a component boundary) | **Refused `outsideScopeRoot`** — the reason is not `not_an_orchestrator`, because the Session looks like a misplaced orchestrator |
| 8 | Conflicting bind | Existing entry for the orchestrator id with a different `principal` (or `role`, `scope`, `federation`) | **Refused `conflictingBinding`**; file byte-identical |
| 9 | Ambiguous configuration | Two orchestrator marks, a mark with `kind: worker`, or an override whose `replacesPreset` is not the mark's preset | **Refused `ambiguousMapping`**; the deployment reports the configuration error at boot; no file access for a bind |
| 10 | Missing configuration | No orchestrator mark, or `enabled: false` | **No attempt**: no file access at all (asserted by an fs spy on the configured path) |
| 11 | Exact override | `orchestratorSession` names the rotated orchestrator id with `replacesPreset` equal to the mark's preset and the cwd inside its root | **Entry written**, logged with `exactOverride` |
| 12 | Override that widens | Override whose `replacesPreset` is a **worker** preset, or whose root is outside the mark's root | **Refused**: `ambiguousMapping` for the preset mismatch, `outsideScopeRoot` for the root; an override never creates a second kind of orchestrator |
| 13 | Unused override | `orchestratorSession` for an id that is never created | **No write**, no cleanup, nothing removed |
| 14 | Symlinked file | `session-bindings.json` is a symlink to a regular file the writer can write | **Refused `notRegularFile`**; the link target is unchanged |
| 15 | Symlinked parent | `agent-federation/` is a symlink, or a component under the config root is | **Refused** by the `O_NOFOLLOW` walk; the link target is unchanged |
| 16 | Wrong file mode | Existing file mode `0644` (or `0600` widened by a later `chmod`) | **Refused `wrongMode`**; the mode is **not** silently repaired |
| 17 | Wrong owner | Existing file owned by another uid (a named CI row able to `chown`; skipped elsewhere) | **Refused `wrongOwner`**; file untouched |
| 18 | Wrong parent mode | Parent directory `0755` | **Refused `wrongMode`**; directory not repaired |
| 19 | Two hosts writing one file | Two writer instances (different temp state roots, one config root) racing the same orchestrator id and different ids | **Serialized outcome**: at most one entry per id, no interleaving loss, no temp files left; the contract is best effort (§8.2), and the test asserts what it allows, not a lock the writer does not hold |
| 20 | Malformed file | File contains `{`, or an array element that is not an object | **Refused `malformedFile`**; the bytes on disk are unchanged; **no** rewrite with a single entry |
| 21 | Duplicate entries | Two entries with the same `sessionId` | **Refused `duplicateSessionEntries`**; no write |
| 22 | Unrelated bindings preserved | File holds three entries for other sessions (including a worker entry a previous deployment wrote) and one unknown extra field | **Entry written**; the other three are byte-identical and in the same order, the unknown field preserved, and **none removed** |
| 23 | Atomic failure | The temp write fails (ENOSPC injected), or `rename` fails (injected) | **Refused `writeFailed`**; target keeps its previous content; **no temp file left** in the directory |
| 24 | Incomplete header | Header without `cwd`, or with a relative `cwd` | **Refused `incompleteHeader`**; no write |
| 25 | Malformed configuration | Non-absolute root, empty `principal`, unknown key, `kind` anything but `orchestrator` | **Writer refuses to start**; the deployment reports the static reason at boot; no file access |
| 26 | No forbidden path | Import-graph and source scan of the writer module and its tests | **No** `node:net`, `node:http(s)`, `node:dns`, `node:child_process`, `node:crypto` key API, no `gh`/`lark-cli`/spawn, no trust/p-e/UIA/authority module import, no management-route or tool registration |
| 27 | No secrets in logs | One refused attempt (a worker) and one success, captured | Log fields are only the session id, principal, scope, role and the static reason; no token, no path fragment beyond the roots, no Session text |
| 28 | Listener never throws | Inject an I/O error, a malformed file and a refused mapping inside the `agent/created` listener | `agent/created` resolves; Session creation succeeds — for a **worker** too, where the refusal is the expected case |
| 29 | Timestamp stability | Bind the orchestrator, then re-announce it the next simulated day | `createdAt` unchanged (§4.3); file untouched |
| 30 | Orchestrator rotation | Rotate the orchestrator: a new id is created with the mark's preset and a new cwd inside the root while the old entry remains | The new entry is written; the old entry is **retained**, not deleted or rewritten (§8.3); the file now holds two orchestrator ids, and a reader that needs "current" uses the Session ids it can see |

The "two hosts writing one file" contract in row 19 is stated plainly: the writer's atomicity is
**single-writer-per-file semantics** — a `rename` is atomic, so a reader never sees a half-written file and no writer
loses an entry it read *after* another writer's `rename`. Two writers that both read before either renames can lose one
of the two appends (last `rename` wins), and the contract is *best effort*, not a lock. §8.2 records what it would take
to make it stronger and why this slice does not do it.

## 8. Open questions and migration

### 8.1 Open questions

| # | Question | Options this record leaves open | Who decides |
| --- | --- | --- | --- |
| 1 | **`federation` placement** (§5.1) | (a) entry field, (b) configuration only | Owner + agent-board's validator |
| 2 | **Empty `role`** — how the orchestrator's role is represented when a host has no role for it | `role` omitted vs `null` vs refused | agent-board |
| 3 | **Removal** (§8.3) | keep by default vs an operator-only prune command vs a TTL | Owner |
| 4 | **Operator UX** (§8.4) | read-only panel view vs a host CLI that validates and prints the next entry | Owner |
| 5 | **Whether a preset change re-binds** (§3.5) | never (this slice) vs an explicit re-bind that produces a conflict | Implementation issue |
| 6 | **What a reader does with two orchestrator entries** after a rotation (§8.3) | the consumer picks by live Session id; the writer does not decide | agent-board + #291 |
| 7 | **Whether the exact override ever expires** | remove by hand vs refuse after a date | Owner |

The owner amendment settles one question this record would otherwise have had to leave open — **whether workers are
bound at all** — and it settles it as *no*: one binding per runtime/host, held by the orchestrator. The remaining
questions above do not reopen that. The questions this record **answers** from #285's list are placement (option A,
§1.3), the configuration shape and precedence (one orchestrator mark plus an orchestrator-only override, §2), and the
idempotent/conflict semantics (§4.3).

### 8.2 Concurrency, stated honestly

The writer is a **host-side convenience with file-level atomicity, not a transaction**. Under the assumptions of this
deployment — one writer per host config root, `agent/created` dispatched serially in that process — the file is
consistent. A second writer on the same file (a second host sharing a home directory, or the same writer racing its
own `resume`s across a restart) gets best-effort appends (§7 row 19). If that becomes real, the options are a lock file
(`session-bindings.lock` with `O_EXCL`, in the same `0700` parent) or a compare-and-swap on a digest the reader checks;
neither is in this slice because neither is needed for one host and both add a failure mode (a stale lock) to a file
whose only job is to be readable by another process.

### 8.3 Removal of a Session

**Bindings are retained.** A Session that is disposed, cleared or never announced again leaves its entry in place.

- The orchestrator is rotated rather than deleted, and after a rotation the file legitimately holds the previous
  orchestrator's entry beside the new one (§7 row 30). agent-board reads live Session ids, so the superseded entry is
  never asked for by a current Session; removing it is an operator decision, not the writer's.
- The only delete path in this slice is the operator editing the file by hand.
- If pruning is wanted later it is an **operator-only** command, never triggered by `agent/disposed` — a model-influenced
  disposal must not be able to erase an identity record, and an erased record is indistinguishable from "never bound"
  when an attack is reviewed. §8.1 row 3 leaves the choice open; the default is "keep".
- **A worker entry written by a previous deployment is not removed.** It is preserved like any unrelated entry (§4.2).
  The amendment stops the writer from adding new worker entries; it does not authorize the writer to clean up old ones.

### 8.4 Operator UX

The file remains host-owned. Two surfaces, neither a tool:

- **Read:** the management API reports the orchestrator mark (it holds no secret) and the last N refusals with their
  static codes, so the operator can see why a Session did not bind — in practice, why a rotated orchestrator is still
  `not_an_orchestrator` or `outsideScopeRoot`.
- **Write:** the operator edits the file directly, on the host, as the owner uid. The writer treats an operator-written
  entry as authoritative and only ever appends or declines.

This is deliberately the smallest possible operator surface: no second configuration store, no second source of truth
about identity, and no way for a Session to influence it.

### 8.5 Migration without a flag day

#285 and #291 name the `sessionPrincipals` and `agentPresets` fallbacks that a future agent-board (or consumer) uses when
no binding exists. Under the amendment the writer replaces them **for the orchestrator**, and deliberately does not
replace them for workers — which changes what "migration" means, so state it plainly:

1. **Shadow.** Deploy the writer with `enabled: true` and the orchestrator mark for this host, leaving the consumer's
   fallbacks active. The orchestrator now has an explicit entry; workers keep whatever the fallbacks gave them. The
   operator compares the fallback answer with the binding for the orchestrator across real rotations.
2. **Observe.** Confirm the orchestrator resolves from the binding in every case the consumer sees — a fresh creation,
   a resume and a rotation — and that nothing else changed. No worker is expected to gain an entry in this stage; the
   ones that were hand-bound during the cutover stay as they are.
3. **Prefer.** The consumer prefers the binding over `agentPresets`/`sessionPrincipals` for the orchestrator, and every
   fallback hit is a warning; worker resolution is left exactly as #291 defines it.
4. **Remove.** Only after a stated period with zero orchestrator fallback hits is that path removed from the consumer,
   as a separate change with its own review. This record does not schedule that removal and authorizes it not at all.

The writer itself needs no flag day: it is off until configured, and its failures are refusals that leave the previous
behavior (the fallback or `UNKNOWN_ROLE`) exactly as it was. The hand-written orchestrator entry of #285's motivation
(`issuedBy: control-plane-migration`) stays valid throughout; it is not migrated, and the writer only stops the next one
from being necessary.

**What #291 needs from this writer.** #291 wants one p-e identity at the orchestrator that routes to its workers. The
amendment makes that the *only* thing this writer does, so the two records agree by construction: the orchestrator's
binding is written by the host, from host configuration, and no worker is onboarded. What #291 needs, and what this
record provides:

| #291's need | What this writer gives | What it does not give |
| --- | --- | --- |
| The orchestrator Session's `sessionId` → principal | the orchestrator mark (§2.3) keyed on preset + root, written once and idempotent across resumes and rotations (§4.3) | a p-e identity, a p-e token or an orchestrator-side client |
| Worker Sessions addressed without per-worker p-e keys | **nothing in the file**: a worker is refused with `not_an_orchestrator` and has no entry, no key, no token and no ops target — the orchestrator addresses it internally, as #291 proposes | any routing. The writer has no concept of a worker task and must not: routing is #291's job |
| `sessionId` attribution recorded | the orchestrator entry's `sessionId`, plus the fixed log fields (session id, principal, scope, role) for both the success and every refusal | an audit trail of *what* the principal did, or of what a worker did. The host's own trail keeps that |
| No per-session onboarding | onboarding collapses to **one configured mark per host**, a configuration row rather than a per-Session credential | principal onboarding: `onboard-principal plan` remains the preflight (#285 non-goals), and this writer creates no keys or trust |
| The `agentPresets` fallback can be retired | the explicit orchestrator entry exists for every creation, resume and rotation of the orchestrator (§8.5 stages 1–2) | a decision to retire worker fallbacks; that is #291's, and it is not this writer's to make |

**#291 must state the same boundary.** The owner amendment says the orchestrator holds the p-e identity and workers get
nothing; any surface #291 designs that hands a worker a key, a token, an ops target or a binding contradicts both
records. What #291 still has to define is everything the binding deliberately does not: how an inbound p-e message
becomes an internal task, how a worker is addressed, how its result routes back, and how untrusted senders, replay and
task injection are refused.

The boundary that both records must keep: **a binding says who the orchestrator is; it does not say what it may do, and
it does not route work.** The binding gives #291's orchestrator a name to act under; the routing, the message handling
and the refusal of untrusted senders are #291's design, not this one's.

## 9. Consequences

- **The host's orchestrator Session is no longer `UNKNOWN_ROLE` after a rotation.** That is the whole point, and it is
  the only behavior this record changes.
- **Workers are refused, by design and by name.** Every worker Session produces one `not_an_orchestrator` at creation;
  on a busy host that is the majority of the writer's log lines, which is why it is debug-level (§3.4) and has its own
  matrix rows (§7 rows 3–6). A reader who expects a per-session file should read §2 and the amendment before the rest.
- **The file becomes a configured artifact, not a hand-edited one.** Operator edits still win (a conflicting entry is a
  refusal, not an overwrite), so the failure mode is a visible refusal, not a silent correction.
- **Refusals are the normal failure mode.** A deployment with a wrong root or a wrong preset binds nothing for that
  Session and says so with a static code; nothing escalates, nothing is invented, and nothing falls back to `lead`.
- **The writer is a small, boring module.** It has no plugin row, no tool, no route, no network and no child process,
  which is what makes it reviewable: the smallest thing that removes the hand-written orchestrator entry.
- **It does not close the identity gap on its own.** A binding is a claim about the orchestrator's name; key material,
  trust, authority and worker identity remain elsewhere, and this record deliberately adds nothing to them.
