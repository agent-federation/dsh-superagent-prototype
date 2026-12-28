# Design record: host-owned session-bindings writer for DSH sessions

**Type:** Design record. **Status:** `Planned` — design only. No code accompanies this record, nothing here is
authorized for implementation, and no file outside `docs/` is changed by it. A separate implementation issue with
the test matrix in [§7](#7-test-matrix) is created only after this record is accepted.

**Source:** [agent-federation/dsh-superagent-prototype#285](https://github.com/agent-federation/dsh-superagent-prototype/issues/285),
with the agent-ready task comment on that issue asking for this record.

**Related:** [#291](https://github.com/agent-federation/dsh-superagent-prototype/issues/291) (orchestrator-only p-e
identity and worker task routing — §8 says what it needs from this writer),
[agent-federation/dsh-plugins#35](https://github.com/agent-federation/dsh-plugins/issues/35) (durable ops-notifier
target, the consumer that exposed the gap), [012 Federation boundary](012-federation-boundary.md),
[015 Configuration and policy mutation guard](015-configuration-mutation-guard.md),
[`docs/design/c3-host-plugin-trust-boundary-adr.md`](c3-host-plugin-trust-boundary-adr.md).

**Inputs read for this record:** #285 and #291 in this repository; the `agent/created` lifecycle contract and the
`SessionHeader` shape of `@deepseek-ai/dsh-agent` / `@deepseek-ai/dsh-session` 0.3.0-rc.4 as installed in this
repository; `Sessions.install()` and `Sessions.ensure()` in [`src/app/sessions.ts`](../../src/app/sessions.ts);
[`src/app/guarded-fs.ts`](../../src/app/guarded-fs.ts) and [`src/app/audit.ts`](../../src/app/audit.ts) for the
existing atomic-write and `0600`/`0700` conventions; [012](012-federation-boundary.md) and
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
`agent/created`, maps the new Session's header through **explicit roster configuration** to exactly one
`{federation, scope, role, principal}`, and writes **one entry** into the host-owned `session-bindings.json` under a
regular-file, `0600`, `0700`-parent, temp-file-plus-`rename` contract. Everything it cannot resolve from the header and
the roster is a refusal that writes nothing and logs a static reason. It creates no key, no trust entry, no token and
no profile, calls no network, and grants no authority; agent-board keeps validating principal, key and trust on every
call.

The two decisions worth reading twice are:

- **Placement (§1):** a host module composed by `src/index.ts` and wired in a single line inside `Sessions.install()`,
  next to the existing `agent/created` subscription, behind its own constructor seam (`SessionsHost.bindings`), so the
  writer is tested with fake dependencies and no Runtime. It is deliberately *not* a second `agent/created` plugin row:
  two independent subscribers to the same serial event would leave the decoration order and the on/off switch in two
  places.
- **Unknown is a refusal, never a default (§3):** the writer refuses on an absent mapping, an ambiguous mapping, a
  cwd outside the scope root, a preset it does not know, a Session with an `origin`, and any malformed input. There is
  no default entry, no "main Session becomes lead" rule, and no inference from text.

## 1. Trigger and placement

### 1.1 Which host event

The writer observes **`agent/created`** on the DSH Cordis context — the same serial lifecycle event that
`Sessions.install()` already subscribes to for decoration
([`src/app/sessions.ts`](../../src/app/sessions.ts)). As declared by `@deepseek-ai/dsh-agent` 0.3.0-rc.4, the payload is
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

The management API (§8.4) may later gain a **read-only** view of the roster and the last refusal; it does not gain a
write path.

### 1.3 Where the code lives

| Option | Shape | Assessment |
| --- | --- | --- |
| **A. Host module + one call site in `Sessions.install()`** | `src/app/session-bindings.ts`, constructed by `src/index.ts` from deployment settings and handed to `SessionsHost` behind a narrow interface (`bindings?: { observe(agent): void }`), called from the existing `agent/created` listener | **Chosen.** One subscriber to the event; the writer's dependencies are the header, the roster and a path, so it is unit-testable with a temp directory and no DSH context; the on/off switch is one composition decision; the failure path stays inside the listener that already must not throw |
| **B. Separate plugin row composed by the deployment** (`dsh-superagent-session-bindings`) | Its own `cordis.patch.yml` row, `disabled: true` by default | Rejected for this slice: a second `agent/created` subscriber gives two serial listeners whose relative order the profile decides, and the writer's correctness would depend on decoration having run first; it also duplicates the deployment's plugin configuration for a component with no tool surface and no settings form of its own. Revisit only if a deployment needs the writer without this bundle |
| **C. Extend `Sessions`/`Runtime` in place** | The roster, resolution and write logic inline in `src/app/sessions.ts` / `src/app/runtime.ts` | Rejected: `sessions.ts` is the decoration and delivery module and `runtime.ts` owns boot; binding resolution would be untestable without booting the Runtime, and #285 explicitly asks for a testable seam |

`src/session-bindings/` may hold the pure pieces (roster schema, resolution function, file writer) with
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
  roster: [...]
```

- `enabled: false` (default) — the writer is not constructed, nothing is read and nothing is written. A deployment that
  does not use agent-board sees no new file access.
- `enabled: true` with a malformed roster, a relative path, or a path outside the host config root — **the writer
  refuses to start** and the deployment reports the static reason at boot; it does not start in a degraded
  write-anything mode.
- `path` is pinned per deployment; the file is host-owned ([§4.1](#41-path-ownership-and-mode)).

## 2. Mapping

### 2.1 Shape

The mapping is a **roster**: an ordered list of rules, each naming a preset and a scope root and the identity that
scope root carries.

```ts
interface SessionBindingsConfig {
  enabled: boolean
  path: string
  roster: BindingRule[]
  /** One-off exact-session entries; empty by default and never the normal path (§2.4). */
  sessionIds?: ExactBinding[]
}

interface BindingRule {
  /** The Session header's `agentPreset`; the preset name, never a free-text label. */
  preset: string
  /** Absolute, canonical scope root the Session's `cwd` must be inside (§3.3). */
  root: string
  federation: string
  scope: string
  role: string
  principal: string
  /** Defaults to `host-writer`. Any other value must name an operator-run migration (§2.5). */
  issuedBy?: string
}

interface ExactBinding extends Omit<BindingRule, 'preset' | 'root'> {
  sessionId: string
}
```

The config itself is validated with a strict schema (unknown keys are errors, every field is a non-empty string, `root`
is absolute and canonical). A malformed roster is a **startup refusal**, not a per-Session refusal: a deployment that
mispells a key must not silently bind half its Sessions.

### 2.2 What the roster may key on, and what it may not

| Input | Used for resolving an entry? | Rule |
| --- | --- | --- |
| `agentPreset` (from the header) | **Yes**, the primary key | Must equal a configured `preset`. A preset no rule names is `unknownPreset` (§3.4) |
| `cwd` (from the header) | **Yes**, the discriminator inside a preset | Must be at or below exactly one rule's `root` for that preset (§3.3) |
| `sessionId` | Only through an explicit `sessionIds` entry (§2.4) | Never matched by pattern, prefix, timestamp or ordering |
| Session title, prompt text, model output, message content, `parentSession`, `delegationDepth` | **No** | No field of the roster is compared with model-produced or human-written text, and no rule is chosen by a model's judgement |
| The agent's tool calls or the Session's own request to be bound | **No** | A Session cannot request, widen or relabel its own binding |

**Never guess `lead`.** No rule, default or fallback assigns the `lead` role (or any role) because a Session looks
main, because it is the `masterId`, because it arrived first, or because no other rule matched. The role comes from the
matched rule and from nowhere else; a roster that wants a `lead` binding names it explicitly, per preset and root.

### 2.3 Default roster shape used by this deployment (illustrative)

| `preset` | `root` | `role` | `principal` | `federation` / `scope` |
| --- | --- | --- | --- | --- |
| `dsh-superagent-router` | the deployment's control-plane root | `lead` | the control-plane principal name | deployment-specific |
| `dsh-superagent-worker` | the ticket root | `worker` | the worker principal name | deployment-specific |

These preset names are the ones this bundle defines ([`src/app/sessions.ts`](../../src/app/sessions.ts),
[`cordis.patch.yml`](../../cordis.patch.yml)); the roots, principals and scope strings are **deployment configuration and
do not belong in this repository**, matching the existing rule that credentials and environment-specific names are not
committed ([012](012-federation-boundary.md)). The table is illustrative of the shape only.

### 2.4 Exact-session override

`sessionIds` exists for a **one-off** — a Session rotated by hand before the roster was updated, exactly the
`control-plane-migration` case in #285's motivation. It is:

- **explicit**: one rule per full 64-character session id, matched by exact string equality;
- **not the default**: empty in every deployment that enables the writer, and never populated automatically by the
  writer itself;
- **not a bypass**: an exact rule still goes through the same checks — `preset` implied by the rule, cwd inside the
  roster root for that principal (an exact rule whose cwd is outside every root of its principal's federation scope is
  refused), same file contract, same conflict rules;
- **reported**: an exact rule that is used logs the same static fields as a roster hit plus the fixed marker
  `exactOverride`, and an exact rule that is unused is left alone (no cleanup, no write).

The writer never *creates* a `sessionIds` entry, never promotes one to the roster, and never edits configuration.

### 2.5 `issuedBy`

Every entry the writer produces carries `issuedBy: host-writer`. That value is the only one the writer may write on its
own. Entries appended by an operator during a migration carry their own marker (the hand-added
`issuedBy: control-plane-migration` in #285 is exactly that), and the writer **treats them as it treats its own**: an
identical binding is idempotent, a conflicting one is a refusal. The writer does not rewrite, relabel or delete an
entry it did not produce.

## 3. Resolution and fail-closed rules

### 3.1 Inputs

All inputs come from the **Session header plus configuration**. Nothing else is read: no message text, no model output,
no filesystem inspection of the Session's directory contents, no network.

| Input | Source | Used for |
| --- | --- | --- |
| `sessionId` | `session.id` (equals `header.id`) | the entry's `sessionId`, exact-override lookup |
| `cwd` | `header.cwd` | the scope-root containment check |
| `agentPreset` | `header.agentPreset` (§3.5 for the absent case) | roster rule selection |
| `origin` | `header.origin` (`subagent` \| `side` \| `rewind`) | filter: a derived Session is never bound (§3.2) |
| `parentSession`, `delegationDepth` | header | recorded for the refusal reason only |
| roster + path + enabled | deployment configuration | everything else |

### 3.2 Resolution order

A bind attempt runs these steps in order and stops at the first refusal. Every refusal is a **no-write**: the file is
not opened for writing, not created and not rewritten, and no temporary file is left behind.

1. **Disabled.** `enabled` is false → no attempt at all (no log line; the writer is not running).
2. **Derived Session.** `header.origin` is present (`subagent`, `side`, `rewind`) → `derivedSession`, no write. A
   subagent is part of its parent's execution, not an independent federation actor; binding it would let one Session
   multiply principals.
3. **Header completeness.** `sessionId` is not the expected id form, or `cwd` is absent or not an absolute canonical
   path, or `agentPreset` is absent → `incompleteHeader` (or `unknownPreset` when the preset is absent, §3.4).
4. **Exact override.** A `sessionIds` rule for this exact id exists → use it (subject to step 7's containment).
5. **Roster selection by preset.** No rule names this `agentPreset` → `unknownPreset`. Exactly one rule names it →
   candidate. Several rules name it → continue to step 6 (the cwd discriminates).
6. **Scope-root containment.** Compare `cwd` with each candidate rule's `root` **by path components after resolving
   both**: `cwd === root` or `cwd` starts with `root + sep`. A string prefix is not a match (`/srv/tickets-old` is not
   inside `/srv/tickets`). Zero candidates → `outsideScopeRoot`. More than one candidate (nested or duplicate roots) →
   `ambiguousMapping`, a **configuration error refused at the Session and reported once at boot**, never resolved by
   picking the longest or the first.
7. **Identity completeness.** The chosen rule's `federation`, `scope`, `role`, `principal` must all be non-empty and
   free of control characters; otherwise `invalidMapping`.
8. **File preconditions.** the §4.1 and §4.2 checks (path walk, regular file, uid, modes, size, parse). Any failure →
   that refusal.
9. **Conflict or idempotence.** §4.3.
10. **Write.** §4.4.

### 3.3 Cwd containment and canonicalization

- The header's `cwd` is already a canonical absolute path (it is recorded through the execution-world filesystem at
  creation). Each `root` is resolved once at startup with `realpath` before it enters the in-memory roster. If a root
  cannot be resolved (unreadable ancestor, ELOOP), the writer refuses to start rather than comparing against a
  nonexistent path; if a header `cwd` cannot be resolved when a comparison needs it, the attempt is refused with
  `canonicalizationFailed` — a path that cannot be resolved is not assumed to be inside a root.
- A `root` that is a symlink is resolved once at startup, and the resolved value is what the roster holds in memory; the
  configured text is kept only for logging.
- Containment is about **where the Session was created**, not where it may later `cd`. The writer never re-reads the
  Session's directory after creation, and a Worker that `cd`s elsewhere does not gain a different binding.

### 3.4 The reason vocabulary

The log line carries exactly one of these static codes, never a free-form message built from Session content:

| Code | Condition |
| --- | --- |
| `disabled` | not logged; step 1 |
| `derivedSession` | header has an `origin` |
| `incompleteHeader` | id/cwd/preset missing or malformed |
| `unknownPreset` | no rule names this preset (including an absent preset) |
| `outsideScopeRoot` | cwd is not at or below any rule root for that preset |
| `ambiguousMapping` | more than one rule matches preset and root |
| `invalidMapping` | the matched rule lacks a field or holds a control character |
| `canonicalizationFailed` | a real path could not be resolved |
| `malformedFile` | the file is not valid JSON or not a JSON object/array of the expected shape |
| `duplicateSessionEntries` | the existing file holds two or more entries for this session |
| `notRegularFile` | the path is a symlink, a directory, a device, a FIFO or a socket |
| `wrongOwner` | the file or parent is not owned by the writer's uid |
| `wrongMode` | the file is not `0600`, or the parent is not `0700` |
| `conflictingBinding` | an existing entry for this session differs from the resolved one |
| `writeFailed` | the temp-file write, `fsync`, `rename` or directory `fsync` failed (temp removed) |

`derivedSession`, `unknownPreset` and `outsideScopeRoot` are **expected** and logged at debug level (a subagent or a
Session outside the roster is normal); the rest are logged at warning level with the same static fields. No refusal
contains a secret, a path fragment beyond the two roots, or any Session text.

### 3.5 Preset selection timing

`agent/created` fires before decoration, and this bundle re-selects the preset for a Web-UI-opened Session
(`agent-preset/selected`, [`src/app/sessions.ts`](../../src/app/sessions.ts)). The writer therefore reads
`header.agentPreset` **as recorded in the header at creation**, not the live selection: the header is immutable, it is
the value the Session was created with, and it is what a later reader can re-check. A Session whose preset a person
changes afterwards keeps the binding of the preset it was created with; changing a preset is not a re-bind, and §4.3
turns any attempted re-bind into an explicit conflict instead of a silent rewrite. If a deployment needs re-binding on
preset change, that is a new decision for the implementation issue, not an implicit behavior here.

### 3.6 What the writer does with malformed input

No partial success. If the roster is well-formed but the file is malformed (§3.4 `malformedFile`), the writer
**writes nothing** — it does not rewrite the malformed file with a single correct entry, because doing so would discard
whatever an operator put there. The operator fixes the file (or removes it while no Session depends on it); the next
`agent/created` for that Session writes the entry idempotently.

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
   and §5 explains what that does and does not guarantee under concurrency.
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

The entry carries **exactly** the fields #285 requires agent-board to read, and nothing else:

| Field | Type | Value |
| --- | --- | --- |
| `sessionId` | string | the Session's id from the header |
| `principal` | string | from the matched rule |
| `scope` | string | from the matched rule |
| `role` | string | from the matched rule |
| `federation` | string | from the matched rule (#285 lists `{federation, scope, role, principal}` as the rule's target, and #285's entry requirement names `sessionId`, `principal`, `scope`, `role`, `issuedBy`, `createdAt`) |
| `issuedBy` | string | `host-writer` |
| `createdAt` | string | ISO-8601 UTC with millisecond precision, the writer's clock, **written once** and never refreshed |

**The `federation` question is open (#285 open question 2; §9).** #285's rule target names four fields and its entry
requirement lists six, and agent-board's reader was not available to this record (§Inputs). Two readings are possible:

- **(a) `federation` is an entry field** — the entry is the seven fields above, and the rule's target maps onto it
  verbatim;
- **(b) `federation` is configuration only** — it selects which federation's file the entry belongs to (or is
  informational for the operator), and the entry is the six fields of #285.

This record takes **(a)** as the working shape because dropping a configured field silently loses information an
operator explicitly declared, and takes the field order `sessionId, principal, scope, role, federation, issuedBy,
createdAt`. The implementation issue must confirm agent-board's validator before writing the first entry; if
agent-board rejects unknown fields, (b) wins and `federation` stays in configuration only. Either way the writer adds
**no** field of its own invention — no `boundAt`, no `version`, no `comment`.

### 5.2 Worked example

Configuration (deployment-only, illustrative values):

```yaml
sessionBindings:
  enabled: true
  path: /home/agent/.config/agent-federation/session-bindings.json
  roster:
    - preset: dsh-superagent-router
      root: /home/agent/control-plane
      federation: agent-federation
      scope: control-plane
      role: lead
      principal: c3-control-plane
    - preset: dsh-superagent-worker
      root: /home/agent/dsh-c3/tickets
      federation: agent-federation
      scope: dsh-superagent-prototype
      role: worker
      principal: it-start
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

Resolution: step 2 no `origin`; step 3 header complete; step 4 no exact override; step 5 one rule for
`dsh-superagent-router`; step 6 `cwd === root`; step 7 complete; steps 8–9 no entry yet. Entry written:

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

A second Session created with the same header except `cwd: "/home/agent/control-plane-v2"` is
**`outsideScopeRoot`**: `/home/agent/control-plane-v2` does not start with `/home/agent/control-plane/`, so a prefix
comparison is not used. A Session created with `cwd: "/home/agent/dsh-c3/tickets"` and
`agentPreset: "dsh-superagent-worker"` is bound as the worker; a Session created with `agentPreset: "dsh-agent-default"`
is **`unknownPreset`**; a subagent Session with `origin: "subagent"` under the worker's preset is **`derivedSession`**.

## 6. Non-goals

The writer does nothing below, and the implementation issue's tests assert the absence of each path:

- **No keys.** No key generation, rotation, derivation, storage or reference; no `ssh-keygen`, no crypto imports for
  keys.
- **No trust.** No write to a trust registry, a trust entry, a trust anchor, a participant profile or a revocation
  list. It does not decide that a principal is trusted, and it does not make a principal trusted by binding it.
- **No tokens.** No p-e token, no UIA token, no management token, no operator credential, no `.netrc`, no credential
  reference.
- **No profile configuration.** No edit of `config.yaml`, `agentPresets`, permission presets, prompts or policies.
- **No authority.** A binding is a claim about *which named principal this Session is*, resolved from operator-owned
  configuration. It is not a grant: the writer does not decide that the principal may do anything, does not widen a
  Session's tools, scope or sandbox, and does not change what the SuperLead admits. Authority stays where
  [012](012-federation-boundary.md) and [015](015-configuration-mutation-guard.md) put it.
- **No network.** No socket, no HTTP client, no `gh`, no `lark-cli`, no DNS. The module imports no network API, and the
  test asserts the import graph.
- **No p-e, UIA or authority surface.** No call to a governance service, a registry, a gateway, a decision window or a
  PAP verifier.
- **No child process.** The writer spawns nothing (the same rule [012](012-federation-boundary.md)'s no-shell rule
  applies to host-side helper code).
- **No Session mutation.** It does not rename, re-preset, re-permission, stop, create or dispose a Session, and it
  never fails `agent/created`.
- **No deletion.** It does not remove entries, including for sessions that no longer exist (§8.3).
- **No repair.** It does not `chmod`, `chown` or rewrite a malformed file (§3.6, §4.1).

The one thing it does — append a missing entry, or confirm an identical one — is the whole of its effect on the host.

## 7. Test matrix

Each row is a test case for the implementation issue. "Written" means the file's parsed entries after the attempt;
"no write" is asserted by file mtime and inode as well as content, so a no-write that rewrites the same bytes still
fails.

| # | Case | Setup | Expected outcome |
| --- | --- | --- | --- |
| 1 | First bind | Empty config root, valid roster, header matching one rule | **Entry written**: one entry, `issuedBy: host-writer`, parent created `0700`, file `0600`, regular |
| 2 | Repeat bind | Bind the same Session twice (or `agent/created` with `source: resume`) | **Idempotent no-op**: one entry, unchanged `createdAt`, mtime unchanged |
| 3 | Conflicting bind | Existing entry for the Session with a different `principal` (or `role`, `scope`, `federation`) | **Refused** `conflictingBinding`; file byte-identical |
| 4 | Unknown preset | Header `agentPreset: dsh-agent-default`, roster names only the bundle presets | **Refused** `unknownPreset`; no file created; debug-level log |
| 5 | Cwd outside scope | Header cwd `…/control-plane-v2` with root `…/control-plane` (prefix but not a component boundary) | **Refused** `outsideScopeRoot`; no file created |
| 6 | Ambiguous mapping | Two rules for one preset, one root nested inside the other, Session cwd inside both | **Refused** `ambiguousMapping`; boot reports the configuration error; no write |
| 7 | Missing mapping | Roster empty or no rule for the preset and no exact override | **Refused** `unknownPreset`; no write; **no** default or `lead` entry |
| 8 | Symlinked file | `session-bindings.json` is a symlink to a regular file the writer can write | **Refused** `notRegularFile`; the link target is unchanged |
| 9 | Symlinked parent | `agent-federation/` is a symlink, or a component under the config root is | **Refused** by the `O_NOFOLLOW` walk; the link target is unchanged |
| 10 | Wrong file mode | Existing file mode `0644` (or `0600` with the group/other bits set after a `chmod`) | **Refused** `wrongMode`; the mode is **not** silently repaired |
| 11 | Wrong owner | Existing file owned by another uid (skipped when the test cannot create one; run as a named CI row with `chown`) | **Refused** `wrongOwner`; file untouched |
| 12 | Wrong parent mode | Parent directory `0755` | **Refused** `wrongMode`; directory not repaired |
| 13 | Two hosts writing one file | Two writer instances (different temp `stateDir`s, same config root) racing the same Session and different Sessions | **Serialized outcome**: one entry per Session, no interleaving loss, no temp files left, at most one `conflictingBinding` never produced for an identical resolved entry. Documented as a best-effort contract (§5 note below) — the test asserts what the contract allows, not a lock it does not have |
| 14 | Malformed file | File contains `{`, or an array element that is not an object | **Refused** `malformedFile`; the bytes on disk are unchanged; **no** rewrite with a single entry |
| 15 | Duplicate entries | Two entries with the same `sessionId` | **Refused** `duplicateSessionEntries`; no write |
| 16 | Unrelated bindings preserved | File holds three entries for other sessions, one with an unknown extra field | **Entry written**; the other three are byte-identical and in the same order, the unknown field preserved |
| 17 | Atomic failure | The temp write fails (ENOSPC injected, or `rename` fails injected) | **Refused** `writeFailed`; target keeps its previous content; **no temp file left** in the directory |
| 18 | Derived Session | Header `origin: 'subagent'` (and `'side'`, `'rewind'`) on the worker preset, cwd inside the root | **Refused** `derivedSession`; no write |
| 19 | Incomplete header | Header without `cwd`, or with a relative `cwd` | **Refused** `incompleteHeader`; no write |
| 20 | Exact override | `sessionIds` entry for one Session outside every roster root, with its own root check satisfied | **Entry written**, logged with `exactOverride`; the roster is unaffected for other Sessions |
| 21 | Unused exact override | `sessionIds` entry for a Session that is never created | **No write**, no cleanup, nothing removed |
| 22 | Exact override conflict | Exact override disagrees with an existing hand-written entry for the same Session | **Refused** `conflictingBinding` |
| 23 | Writer disabled | `enabled: false` | **No attempt**: no file access at all (asserted by an fs spy on the configured path) |
| 24 | Malformed configuration | Roster with a non-absolute root, an empty `principal`, or an unknown key | **Writer refuses to start**; the deployment reports the static reason at boot; no file access |
| 25 | No forbidden path | Import-graph and source scan of the writer module and its tests | **No** `node:net`, `node:http(s)`, `node:dns`, `node:child_process`, `node:crypto` key API, no `gh`/`lark-cli`/spawn, no trust/p-e/UIA/authority module import, no management-route or tool registration |
| 26 | No secrets in logs | An attempt that logs a refusal and one that logs a success, captured | Log fields are only the session id, principal, scope, role and the static reason; no token, path fragment beyond the roots, or Session text |
| 27 | Listener never throws | Inject an I/O error, a malformed file and a refused mapping inside the `agent/created` listener | `agent/created` resolves; Session creation succeeds; the refusal is recorded |
| 28 | Timestamp stability | Bind, then relog the Session the next simulated day | `createdAt` unchanged (§4.3); file untouched |

The "two hosts writing one file" contract in row 13 is stated plainly: the writer's atomicity is
**single-writer-per-file semantics** — a `rename` is atomic, so a reader never sees a half-written file and no writer
loses an entry it read *after* another writer's `rename`. Two writers that both read before either renames can lose one
of the two appends (last `rename` wins), and the contract is *best effort*, not a lock. §8.2 records what it would take
to make it stronger and why this slice does not do it.

## 8. Open questions and migration

### 8.1 Open questions

| # | Question | Options this record leaves open | Who decides |
| --- | --- | --- | --- |
| 1 | **`federation` placement** (§5.1) | (a) entry field, (b) configuration only | Owner + agent-board's validator |
| 2 | **Empty `role`** — how a principal with no role (only a scope) is represented | `role` omitted vs `null` vs refused | agent-board |
| 3 | **Removal** (§8.3) | keep by default vs an operator-only prune command vs a TTL | Owner |
| 4 | **Operator UX** (§8.4) | read-only panel view vs a host CLI that validates and prints the next entry | Owner |
| 5 | **Whether a preset change re-binds** (§3.5) | never (this slice) vs an explicit re-bind that produces a conflict | Implementation issue |
| 6 | **Whether `dsh-superagent-reviewer` and subagent presets get rows** | none (this record's recommendation: a reviewer is not a federation actor; subagents are derived) | Owner, with #291 |
| 7 | **Whether the exact override ever expires** | remove by hand vs refuse after a date | Owner |

The questions this record **answers** are the ones #285 listed: placement is option A (§1.3), the config shape and
precedence are the roster with exact overrides and no other precedence (§2), and the idempotent/conflict semantics are
§4.3.

### 8.2 Concurrency, stated honestly

The writer is a **host-side convenience with file-level atomicity, not a transaction**. Under the assumptions of this
deployment — one writer per host config root, `agent/created` dispatched serially in that process — the file is
consistent. A second writer on the same file (a second host sharing a home directory, or the same writer racing its
own `resume`s across a restart) gets best-effort appends (§7 row 13). If that becomes real, the options are a lock file
(`session-bindings.lock` with `O_EXCL`, in the same `0700` parent) or a compare-and-swap on a digest the reader checks;
neither is in this slice because neither is needed for one host and both add a failure mode (a stale lock) to a file
whose only job is to be readable by another process.

### 8.3 Removal of a Session

**Bindings are retained.** A Session that is disposed, cleared or never announced again leaves its entry in place.

- agent-board reads current sessions; a stale entry for a session id that no longer exists is not a binding anyone
  asks for, and resolving it would need a second file (which is the state-snapshot work of a different layer, §6).
- The only delete path in this slice is the operator editing the file by hand.
- If pruning is wanted later it is an **operator-only** command, never triggered by `agent/disposed` — a model-influenced
  disposal must not be able to erase an identity record, and an erased record is indistinguishable from "never bound"
  when an attack is reviewed. §8.1 row 3 leaves the choice open; the default is "keep".

### 8.4 Operator UX

The file remains host-owned. Two surfaces, neither a tool:

- **Read:** the management API reports the roster (with secrets absent — the roster holds none) and the last N refusals
  with their static codes, for the operator to see why a Session did not bind.
- **Write:** the operator edits the file directly, on the host, as the owner uid. The writer treats an operator-written
  entry as authoritative and only ever appends or declines.

This is deliberately the smallest possible operator surface: no second configuration store, no second source of truth
about identity, and no way for a Session to influence it.

### 8.5 Migration without a flag day

#285 and #291 name the `sessionPrincipals` and `agentPresets` fallbacks that a future agent-board (or consumer) uses when
no binding exists. The writer replaces them by **making the explicit entry the normal case**, in stages:

1. **Shadow.** Deploy the writer with `enabled: true` and a roster that covers the control plane and the worker preset,
   with the fallbacks still active in the consumer. The file now has an entry for every new Session. The consumer's
   resolution order is unchanged, so nothing breaks if a Session was reflected wrongly; the operator compares the
   fallback answer with the binding for a week of real Sessions.
2. **Observe.** Once no new Session is `UNKNOWN_ROLE`, the operator reads the difference report the consumer can
   produce (fallback answer vs binding) and must see it empty for every live Session before stage 3.
3. **Prefer.** The consumer prefers the binding over `agentPresets`/`sessionPrincipals` but still falls back, and every
   fallback hit is a warning. New Sessions no longer depend on the fallbacks; old Sessions rotate out on their own.
4. **Remove.** Only after a stated period with zero fallback hits is the fallback path removed from the consumer, as a
   separate change with its own review. This record does not schedule that removal and authorizes it not at all.

The writer itself needs no flag day: it is off until configured, and its failures are refusals that leave the
previous behavior (the fallback or `UNKNOWN_ROLE`) exactly as it was. The hand-written entries of #285's motivation
(`issuedBy: control-plane-migration`) stay valid throughout; they are not migrated, and the writer only stops new ones
from being necessary.

**What #291 needs from this writer.** #291 wants one p-e identity at the orchestrator that routes to its workers. The
writer supports that by **binding the orchestrator Session's identity once, from host configuration**, so the
orchestrator does not need a hand-written entry or a per-worker p-e credential. What #291 needs from this record, and
what this record provides:

| #291's need | What this writer gives | What it does not give |
| --- | --- | --- |
| The orchestrator Session's `sessionId` → principal | a roster rule for `dsh-superagent-router` under the control-plane root (§2.3), idempotent across rotations (§4.3) | a p-e identity, a p-e token or an orchestrator-side client |
| Worker Sessions addressed without per-worker p-e keys | nothing structural: a worker's binding is still written, so a worker is a *named* principal in the file | routing. The writer has no idea what a worker is for and must not: routing is #291's job |
| `sessionId` attribution recorded | the `sessionId` field of every entry, plus the fixed log fields (session id, principal, scope, role) | an audit trail of *what* the principal did. agent-board and the host's own trail keep that |
| No per-session onboarding | the binding is a configuration row, not a per-Session credential | principal onboarding: `onboard-principal plan` remains the preflight (#285 non-goals), and this writer creates no keys or trust |
| The `agentPresets` fallback can be retired | the explicit entry exists for every new Session (§8.5 stages 1–2) | a decision to retire it; that is #291's and the owner's |

The boundary that #291 must keep: **a binding says who a Session is; it does not say what that Session may do, and it
does not route work.** If #291 wants the orchestrator to act as the single p-e participant, the binding gives it a name
to act under; the routing, the message handling and the refusal of untrusted senders are #291's design, not this one's.

## 9. Consequences

- **A new Session is no longer `UNKNOWN_ROLE` when the roster covers it.** That is the whole point, and it is the only
  behavior this record changes.
- **The file becomes a configured artifact, not a hand-edited one.** Operator edits still win (a conflicting entry is a
  refusal, not an overwrite), so the failure mode is a visible refusal, not a silent correction.
- **Refusals are the normal failure mode.** A deployment with a wrong root or a wrong preset binds nothing for that
  Session and says so with a static code; nothing escalates, nothing is invented.
- **The writer is a small, boring module.** It has no plugin row, no tool, no route, no network and no child process,
  which is what makes it reviewable: the smallest thing that removes the hand-written entry.
- **It does not close the identity gap on its own.** A binding is a claim about a Session's name; key material, trust
  and authority remain elsewhere, and this record deliberately adds nothing to them.
