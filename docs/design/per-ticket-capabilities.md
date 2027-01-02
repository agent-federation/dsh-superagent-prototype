# Per-Ticket capabilities and credential grants

**Status:** design record. Nothing here changes behaviour: this document and its pull request touch `docs/`
and nothing else — no setting, no code path, no source, no restart, and no credential was modified while it
was written. Every proposal below is marked *proposed* and needs its own authorisation. Issue:
[#101](https://github.com/agent-federation/dsh-superagent-prototype/issues/101) (C-3e), whose split into #119
(caller and Ticket/Assignment grant binding) and #120 (authorization freshness and dispatch linearization) is
already landed for the sandbox path, not for the default one.

**Scope.** What a Ticket may *carry* (repositories, connectors, operations), where a check on it can live, one
slice small enough for a single Ticket, and what that slice does not fix. It continues
[`connector-credentials.md`](connector-credentials.md), which established that connectors share one
process, one OS user and one credential file, and that a Worker acts as the deployment's GitHub account
`it-start`, which reaches every repository that account can reach. This document is about the *authority* side of that
finding, not the storage side.

**How to read the evidence.** Every claim cites `path:line` in inline code, at commit `92d84e5` (the `main`
this document was written against); the line numbers are exact at that commit, not links, so a reader checks
them with `sed -n "<line>p" <path>`. Claims about a configuration, a database or a running process are cited
into `src/` only when they follow from code that is in this repository; where a fact about the federation host
is named, it is quoted from `connector-credentials.md` and marked as that document's finding, and this
document adds no new host reading.

---

## 1. What a Ticket may carry

### 1.1 What a Ticket knows about itself today

A `Ticket` (`src/core/model.ts:328`) carries its `Mandate`, its Channels, its origin Triggers, its followed
Threads, its branch, its Assignments, its Inputs and an `execution` block. Of those, exactly three fields are
shaped like authority:

| Field | What it carries | What bounds it |
| --- | --- | --- |
| `mandate` (`src/core/model.ts:332`) | `strength`, `policyVersion`, `basis`, `actor`, `scope` (`src/core/model.ts:151`) | `basis` records *how the gate admitted the message* (`addressed`, `followup`, `admission`, `listed`, `bot`, `src/core/model.ts:141`); it names no repository, connector or operation |
| `origin` (`src/core/model.ts:360`) | `triggerId` and the batch's `triggerIds` | nothing; it is a provenance record |
| `execution` (`src/core/model.ts:388`) | worktree name, directory, assignment text, task class, model route | `task` is derived by the host from the assessment's direction and, the comment says, "selects a model only, and grants nothing" (`src/core/model.ts:374`) |

A Ticket therefore carries **authorization for a request** (who may ask, how strongly, under which Policy
version) and **no capability at all** (what the resulting Worker may touch). The two are different questions
and the model answers only the first.

The repository a Ticket is "about" exists, but only as a derived fact, in three places no single function
owns:

1. **The trigger's Thread id.** A GitHub Trigger's thread is `owner/name#number`
   (`src/sources/github-trigger.ts:101`), and the source
   parses it back into a repository for the execution environment
   (`src/sources/github.ts:241`). A pull request is the same shape
   (`src/sources/github-trigger.ts:107`).
2. **An execution-environment variable.** `DSH_SUPERAGENT_GITHUB_REPOSITORY` is the Trigger's
   repository, or the deployment's own repository when the Ticket did not start on a GitHub thread
   (`src/sources/github.ts:235`,
   `src/app/execution-environment.ts:39`). It is computed
   from `ticket.origin.triggerId` and the deployment (`src/app/runtime.ts:476`),
   so it changes if the trigger it reads changes, and it is empty for any Ticket that started on another
   Source only in organization mode, where the deployment names no repository.
3. **A host reader for one feature only.** The base-clone guard reads that variable and nothing else
   (`src/executor/base.ts:104`,
   `src/executor/dsh.ts:514`).

So the *statement* "this Ticket is about `agent-federation/dsh-superagent-prototype`" exists three times; the
*authority* "this Worker may act on it" exists zero times. That is the gap #101 names.

### 1.2 Where the missing statement would come from

The work order asks where a capability statement originates: the Trigger's origin, the Assignment, or an
operator's approval. The three are not alternatives — they answer different parts of the question, and only
one of them may be allowed to *widen* anything.

| Source of the statement | What it can honestly say | Why it cannot be the whole answer |
| --- | --- | --- |
| **The Trigger's origin** (its Source, its Thread, its `meta`) | which repository the message was written in: `meta.number`, `meta.isPr`, the thread id (`src/core/model.ts:41`); source-native `meta` is untrusted external data by the model's own comment (`src/core/model.ts:23`) | it is written by whoever composed the message, and a Ticket that also holds a Telegram Trigger holds a thread that names no repository at all |
| **The Assignment** | nothing new: an Assignment (`src/core/model.ts:252`) has an id, a state, a report and turn facts. A new Assignment is created on every retry, resume and restart (`src/core/tickets.ts:493`), so it is the wrong place to store a grant (see §2.4) | it is a lifecycle row, not a statement of authority |
| **The assessment / accept decision** | what the request is *for* — the same place `task` comes from today | a model's reading of an untrusted message is the input to the accept, but it must never be the author of a grant; issue #101 says so itself ("enforcement outside the LLM/prompt layer") |
| **The operator** (settings or approval) | the ceiling: which repositories and operations this deployment may lend at all | it does not know which one a particular Ticket needs |
| **The environment** (`ticketEnvironment`) | the concrete repository the Ticket's workspace is built from (`src/app/execution-environment.ts:39`) | it is a prompt-visible string, computed on demand, and not persisted on the Ticket |

The proposal that follows keeps the delegation rule simple enough to audit: **the host records the capability
on the Ticket when the Ticket is created, from facts the host already trusts; the Trigger may only name a
repository that the operator's settings already admit; and nothing after creation may widen it.**

### 1.3 The model *(proposed)*

```ts
// proposed: src/core/model.ts, next to Mandate
export type ConnectorId = string                     // a SourceKind's `kind`, e.g. 'github', 'telegram', 'feishu'
/** What a Ticket may do in a repository. `merge` is a policy over `write`, not a token scope (see §5). */
export type OperationClass = 'read' | 'write' | 'merge' | 'admin'
export interface RepositoryGrant {
  /** Canonical `owner/name`. */
  repository: string
  /** What this Ticket may do *in this repository*, from the closed list the host grants. Per repository, never one
   *  list for all of them: a Ticket may read one repository and write another, and a single list would have to widen
   *  both to the larger of the two. */
  operations: OperationClass[]
}
export interface CapabilityScope {
  /** What the Ticket may reach through this connector. Empty: nothing. Ordered and deduplicated by repository. */
  grants: RepositoryGrant[]
}
export interface Capabilities {
  /** Which of the deployment's connectors this Ticket may act through, and how. Installed once, at creation. */
  connectors: Partial<Record<ConnectorId, CapabilityScope>>
  /** The Decision that stated it and the Policy version it was stated under; audit only. */
  stated: { decisionId: string; policyVersion: string; basis: 'origin' | 'operator' }
}
```

and on the Ticket aggregate, one optional field, so that Tickets stored before it existed need no migration
(the same shape `route` took, `src/core/model.ts:388`):

```ts
// proposed: Ticket
capabilities?: Capabilities
```

The types that would have to grow, and how:

| Existing type | Change | Why |
| --- | --- | --- |
| `Ticket` (`src/core/model.ts:328`) | one optional `capabilities` field | a Ticket is the unit the work order names, and it already carries the one immutable authorization it has (`mandate`) |
| `Mandate` (`src/core/model.ts:151`) | **unchanged** | a Mandate answers "who may ask" and is revalidated as Policy changes (`src/policy.ts:300`); making it also hold "what the answer may touch" would re-open the widening question on every Policy save |
| `Assignment` (`src/core/model.ts:252`) | **unchanged** | grants must not be re-issued by a retry (see §2.4) |
| `Policy` port (`src/core/ports.ts:18`) | **unchanged** | the gate decides admissibility, not capability |
| Settings `executor` (`src/policy.ts:125`) or a new `capabilities` block | a ceiling: the repositories an operator lets a Ticket reach, and the operations per connector | the only place a *widening* can be decided, and it is already the place where worker limits and their approval reasons live (`src/app/mutation-guard.ts:125`) |
| `SourceKind.policy` (`src/policy.ts:106`) | optionally an admission-row field naming the Ticket's maximum authority from that sender | the natural home for "this Telegram chat may produce read-only work", which `connector-credentials.md` §6.1 already proposed |

The statement is installed by `Tickets.create` (`src/core/tickets.ts:40`), which already knows the origin
Trigger (`src/core/tickets.ts:45`) and already lets the host adjust the Ticket once, through `prepareTicket`
(`src/core/tickets.ts:52`) — the hook `execution` is produced in today.

### 1.4 The rules the statement obeys

1. **Intersection, never union — per repository.** A Ticket created from a batch of Triggers
   (`src/core/model.ts:360`) takes, for each repository, the *intersection* of the operation classes
   every Trigger of the batch would grant there, and no Trigger can add to what the settings allow.
   Intersecting repository by repository is what keeps the rule monotone: a Telegram Trigger, whose
   origin names no repository and so grants nothing, takes every entry of a Telegram+GitHub batch away,
   which is exactly what `connector-credentials.md` §5.2 shows is not true today. Two Triggers naming
   different repositories of the same owner intersect to nothing rather than to both.
2. **Stated once.** The field is written at creation and never after: attachment
   (`src/core/tickets.ts:181`), wake-up (`src/core/tickets.ts:352`)
   and retry must not extend it. A person who wants more access opens a Ticket whose origin states it,
   or asks an operator for a grant (stage 2, §4.3).
3. **Expiry is the Ticket's life.** There is no separate expiry clock to get wrong: the capability
   exists while the Ticket is live (`liveTicket`, `src/core/model.ts:391`)
   and the Worker Session itself ends with it. A separate TTL would be a second, redundant notion of
   "revoked" and a second thing to test.
4. **Revocation on end.** `Tickets.end` (`src/core/tickets.ts:454`)
   stops the Worker; whatever enforces the capability must read the live Ticket at the moment of use
   rather than a copy taken at launch (§2.4), and the launch must not be able to hand out a set the
   Ticket no longer carries (§3.3).

---

## 2. Where the check happens

### 2.1 The four candidates, as they exist today

| Candidate | Where the code is | What it can see | Who else uses it |
| --- | --- | --- | --- |
| **(a) Admission** (`trigger` → `ticket`) | `settingsPolicy(...).gate` (`src/policy.ts:273`); the Ticket's `mandate.basis` (`src/core/model.ts:141`) | who sent the message, on which Source, in which row; not what the Worker will do | the gate for every Source; Decision, revalidation on resume (`Policy.revalidate`, `src/policy.ts:300` and `src/core/tickets.ts:360`) |
| **(b) Workspace preparation** (`executor.prepare`) | `prepareDirectory` (`src/executor/dsh.ts:422`), which also runs the base-clone guard and `verifyDirectory` (`src/executor/dsh.ts:445`) | the prepared directory and one prepared clone | skipped for a reused directory; absent from the sandbox path (`src/executor/dsh.ts:423`) |
| **(c) The Worker's tool surface** — the `gh` shim and the git credential helper | `writeEnvironment` (`src/infra/environment.ts:79`): the `gh` shim (`src/infra/environment.ts:100`) and `worker-gitconfig` (`src/infra/environment.ts:106`), whose helper is `credentialHelper(github.cli)` (`src/infra/environment.ts:23`) | the argv of `gh`; the git credential request | every Worker, from one file per deployment; plus the deployer's own `gh` calls (`Commands`, `src/infra/commands.ts:130`) |
| **(d) The credential store** | `.credentials.yaml` via `dsh-credentials-local` (see `connector-credentials.md` §3.2) | a credential reference | every plugin in the process, and every process of the same OS user |

### 2.2 Why (a) and (d) are theatre

**(a) Admission is the wrong layer, and it is already in use.** The gate's whole vocabulary is about messages:
`admissible`, `strength`, `basis` (`src/core/ports.ts:11`) for a `ScopeResult`, and a `GateResult` for a
Trigger. It runs once per message, before anything knows what the Ticket will be asked to do, and its output
`mandate.basis` is revalidated on Policy change (`src/policy.ts:300`). Reading *capabilities* into it would
make every Policy save a re-issue of every open Ticket's reach — the widening problem moved, not solved. The
admission path can and should carry a *maximum* (§1.3, last row), but a maximum is not an enforcement point.

**(d) The credential store is the wrong object.** The store holds a reference to a value; the value has
whatever scope the token was minted with. The GitHub token on the federation host carries `repo`, `workflow`,
`gist` and `read:org` account-wide (`connector-credentials.md` §2.3), so *no* arrangement of references
narrows it. A store-level check could only say "this Ticket may not read this reference", which is a check on
a *lookup the Worker never performs*: the Worker's `gh` reads the CLI profile, and its shell can read the
file. Moving where the file lives without changing who can read it is the security equivalent of relabelling a
door.

A further reason applies to both: neither sees the operation the Worker actually performs. What a Worker does
with `gh` and `git` arrives as argv and as a credential request, and those are what (c) sees.

### 2.3 Why (b) is a real but narrow check

Workspace preparation is genuinely per-Ticket and genuinely detailed: it decides the clone
(`src/executor/base.ts:104`), runs the operator's command, and then verifies the directory with an isolated
git (`src/executor/dsh.ts:445`). That is why #390 was reported as a prepare failure that named a worktree.
But it is a check on **one moment and one directory**:

- it runs only when the Ticket has no directory yet (`src/executor/dsh.ts:870`),
  and a resumed or retried Ticket reuses the prepared directory;
- a reused workspace can carry a credential helper the previous holder left there — exactly the
  #390 mechanism, since `verifyDirectory` refuses `credential.*` keys in the *local* file but the
  `worker-gitconfig` that every Worker reads is global and shared
  (`src/infra/environment.ts:106`,
  `src/infra/environment.ts:50`);
- the sandbox path builds its workspace from a mirror and never runs the host prepare at all
  (`src/executor/dsh.ts:423`), so a check placed only there would protect half the deployments.

Preparation is therefore the right place to **assert** that the workspace and the environment agree with the
Ticket's capability (§3.3), and the wrong place to be the only thing standing between a Ticket and another
repository.

### 2.4 The enforcement point: the Worker's tool surface (c)

The `gh` shim and the git credential helper are the only place where **every** Worker GitHub action passes,
whatever produced it — the model, a subagent, a shell job, a script the Worker wrote five minutes ago — and
every Worker already gets them from one writer:

- `writeEnvironment` writes `<stateDir>/worker-bin/gh` (`src/infra/environment.ts:100`)
  and the shim directory is first on every Worker's `PATH`
  (`src/infra/environment.ts:120`);
- `worker-gitconfig` (`src/infra/environment.ts:106`) routes
  `git` credentials through the same CLI (`src/infra/environment.ts:111`),
  and `GIT_CONFIG_GLOBAL` points at it (`src/infra/environment.ts:50`);
- they can be written **per Ticket** without a new plugin, a new process, or a new setting: the
  environment a Ticket's Worker gets is already computed per Ticket
  (`src/app/execution-environment.ts:39`,
  `src/app/runtime.ts:476`), and the host already rewrites these
  files when they change (`src/app/settings.ts:285`).

Two properties make it honest rather than theatrical, and both are already true of other parts of this
codebase:

- **It is the last hop, not a hint.** `gh` is a shim only because the deployment publishes it first
  on `PATH`; a suite that tests *the shim's refusal* tests the same point the Worker hits. That is the
  same level as the `blockedCommands` feature, whose refusal is a shim and is documented as a guardrail
  (`src/infra/environment.ts:4`,
  `docs/003-execution.md` "Blocked commands fail when invoked by name").
- **Its residual is named by the code it sits next to.** The shim's file says what it is: guardrails
  "rather than an OS-level security boundary, as workers run under the operator's OS user"
  (`src/infra/environment.ts:4`), and the sandbox's own comments say
  the deployment account's repository-wide permissions stay an explicit residual
  (`src/sandbox/commands.ts:97`). A Worker can call the CLI by
  absolute path and the CLI reads its profile directly; these are the limits of §4.

What (c) deliberately does **not** claim: it is not an OS boundary, and it is not the credential store. It is
the point where the deployment's *intent* about a Worker's reach becomes a decision taken in trusted code over
model-controlled arguments — the same standard `capabilityDenial` already states for its own checks ("a policy
check in trusted code over model-controlled arguments, not an OS boundary", `src/app/capabilities.ts:6`).

### 2.5 What the sandbox path already does, and why this is not a duplicate

When the U16-C Worker sandbox is enabled, `gh` and `git` never reach the host with the Worker's authority:
requests travel to the broker, which validates `gh api` against the deployment repository
(`src/sandbox/commands.ts:128`), derives the repository and head the payload names
(`src/sandbox/commands.ts:207`) and checks them against the Assignment's grant scopes
(`src/sandbox/grant.ts:182`), whose `ghRefHeads` are the Ticket's own push refs
(`src/app/worker-sandbox.ts:684`). That is #119's work, and it is a *narrower* target than the one this
document designs.

The gap it leaves is the one this document is about, and it is **the default deployment**: without the
sandbox, the same check does not exist on the Worker's path at all, because the Worker talks to the CLI
directly. The slice in §3 therefore names the same rule ("this Ticket's repository, owner and name") and
installs it where the sandbox-free deployment meets it. When the sandbox is on, the broker remains the
enforcement point; §3.5 says how the two must agree.

---

## 3. The first slice

### 3.1 The slice

> **The Worker's `gh` shim and git credential helper act only in the repositories the Ticket carries,
> and the Ticket carries exactly the repository its origin states.**

Concretely, in `writeEnvironment` (`src/infra/environment.ts:79`) and the per-Ticket launch that calls it:

1. **`writeEnvironment` takes capability sets** instead of writing one `gh` and one gitconfig for the
   deployment: for each distinct set of carried repositories, one `<stateDir>/worker-bin-<slug>/gh`
   whose shim refuses any invocation that names, or reaches, a repository outside that set, and one
   `<stateDir>/worker-gitconfig-<slug>` whose helper refuses a credential request for another
   `host`/`path`. The unit is the **set**, not the repository and not the Ticket: a Ticket that carries
   several repositories needs one `PATH` directory and one `GIT_CONFIG_GLOBAL` naming all of them, so
   the set is what the shim and the helper are keyed on, and a Ticket that carries one repository is
   the set's only member.
2. **The launch selects the set.** `agentVariables`/`applyEnvironment` (`src/infra/environment.ts:45`)
   already build `GIT_CONFIG_GLOBAL` from the state directory; the per-Ticket path point is the
   Ticket's own environment (`ticketEnvironment`, `src/app/execution-environment.ts:39`).
   A Ticket that carries no repository gets the empty set: a shim that refuses every `gh` call and a git
   config with no helper; nothing else changes for it except that `DSH_SUPERAGENT_GITHUB_REPOSITORY` is
   empty only in organization mode (`src/sources/github.ts:235`,
   `src/sources/github.ts:243`), so the two would disagree in
   repository mode and the capability must win.
3. **The capability statement is read from the Ticket, never from the environment.** The environment
   variable remains what the prompt tells the model; the shim's allow-list comes from
   `ticket.capabilities`, which a Worker cannot write.

What "reach a repository" means for the shim, precisely, and what it costs:

| Invocation | How the shim decides | Cost |
| --- | --- | --- |
| `gh api repos/<o>/<n>/…` | the endpoint names the repository | exact |
| `gh api <other-endpoint>` (`users/…`, `notifications`, `graphql`, `repos/<o>` without a name) | refused: no repository is named, so no Ticket covers it | **this is the real cost.** A Worker prompt names one account-wide read today: `gh api users/<login>` for a reviewer's id (`prompts/team/delivery.md:17`). The deployment's own `repos/<own>` permissions probe is not on the Worker's path (`src/deployment.ts:320`), but any Worker check written the same way would be. The slice must give each such read a Ticket-scoped replacement or name the refusal as an explicit, reviewed exception |
| `gh pr`, `gh issue`, `gh repo`, `gh release`, `gh label`, `gh run`, `gh search` … with `--repo`/`-R <o>/<n>` | the flag names the repository | exact |
| the same without `--repo` | the command operates on `GH_REPO`, which the shim exports for the Ticket's repository (as the sandbox's host CLI already does, `src/sandbox/environment.ts:134`); without it, `gh` infers the repository from the working tree | the shim must export `GH_REPO`, or a Worker that `cd`s elsewhere is refused rather than refused-sometimes |
| `gh auth setup-git`, `gh auth git-credential` | the credential *request* is the decision, not the command: the helper receives `host=github.com`, `path=<o>/<n>` | exact |
| `git push`, `git fetch`, `git ls-remote https://github.com/<o>/<n>` | the transport asks the credential helper, so the request carries `path=<o>/<n>`, and the helper refuses another *before* git authenticates | exact as to **repository**; it says nothing about **operation**: a Ticket that may read but not write needs a read-only token (§4.3(2)) |
| a bare `gh api <path>` with `--method POST` on an own-repository endpoint | allowed by the repository rule; the operation class of §1.3 is not something argv can be trusted to classify in general | the slice must either restrict `gh api` writes to the few endpoints the Worker prompts use, or state that its guarantee is per repository, not per operation |
| a script that re-execs the real CLI by absolute path | **not stopped** | the residual of §4.1 |

### 3.2 What it costs

- **One module, one signature.** `writeEnvironment` and `agentVariables` gain a parameter; the launch
  gains one lookup. Nothing in `src/core/` changes except the optional field of §1.3, if that is
  included.
- **Two files per distinct capability set per start**, not per Ticket and not per repository: a
  deployment that watches one repository and whose Tickets carry that one repository needs exactly the
  files it has today, and a deployment whose Tickets all read one repository and write another needs
  two sets.
- **A new refusal path in a shell script.** The shim is `/bin/sh` (`src/infra/environment.ts:89`),
  so the parser must be small and fail closed: an argv it cannot attribute to the Ticket's
  repository is refused, never allowed.
- **A decision about which `gh` reads stay.** The account-wide reads listed in §3.1 are the real
  cost, and the honest options are (i) replace them with repository-scoped forms in the Worker
  prompts and the shims, or (ii) let an operator widen one Ticket's set through the setting of §1.3,
  which then shows up as a reviewable change.
- **The deployer's own calls keep their reach.** `Commands` (`src/infra/commands.ts:130`)
  is not the Worker's path and stays scoped as it is today
  (`src/infra/commands.ts:109`).

### 3.3 Where the rest of the host must agree, or the slice drifts

- **Preparation** asserts the prepared workspace's repository equals the Ticket's carried repository,
  using the reader that already exists (`src/executor/dsh.ts:514`,
  `src/executor/base.ts:105`), rather than installing a second
  enforcement there.
- **`settings.blockedCommands` and the shim writer must not fight.** The shim directory is rewritten
  on a settings save (`src/app/settings.ts:285`); a per-Ticket
  directory must be rewritten by the same call or the slice leaks on the first settings change.
- **`verifyEnvironment` follows.** It checks exactly the deployment-wide gitconfig today
  (`src/infra/environment.ts:142`,
  `src/infra/environment.ts:138`); it must check the set the
  start actually installed, or a start that half-installed the sets reports success.

### 3.4 The session tree must not reset the environment

A per-Ticket `PATH` and `GIT_CONFIG_GLOBAL` only survive if DSH's permission preset leaves them alone. A
Worker Session is created under `danger-full-access` (`src/app/sessions.ts:220`), which is DSH's own preset,
and a preset may set environment variables for the shells it governs. **The slice's first task is to prove on
a test host that a Worker shell sees the per-Ticket `PATH`/`GIT_CONFIG_GLOBAL` after `Sessions.ensure` has
applied the preset** — a test, not a reading, because the preset is DSH's and may change under the plugin. If
the preset overrides them, the slice has no foundation and must stop here.

### 3.5 When the sandbox is enabled

With the sandbox on, `gh` and `git` in the container reach the broker (`src/sandbox/commands.ts:97`,
`src/sandbox/grant.ts:182`). The slice installs shims on the host mode only; the broker's rule must remain the
same rule, and the acceptance test of §3.6 must run in both modes or state which one it covers.

### 3.6 Acceptance criteria and the test that would go red

**Acceptance criteria.**

- [ ] A Ticket whose set is `{owner/name}` gets a `gh` that answers for `owner/name` and refuses a call
      naming any other repository with a message that names the Ticket and its repository.
- [ ] A Ticket whose set is `{owner/a, owner/b}` gets one `gh` that answers for both, so a multi-repository
      Ticket does not lose access to either (§3.1, step 1), and one git credential helper that answers for
      both and refuses a third.
- [ ] The same Ticket's git credential helper refuses a credential request whose `path=` is a repository
      outside the set, and answers for every repository in it.
- [ ] A Ticket whose set is empty has a `gh` that refuses every call, and a git config with no helper.
- [ ] Operations are matched per repository: a Ticket that may write `owner/a` and only read `owner/b`
      is refused a write to `owner/b` while its read of `owner/b` and its write of `owner/a` pass (the
      slice enforces repository sets and, where it can, the classes of `RepositoryGrant`).
- [ ] The shim's rule is the host's, not the prompt's: the environment keeps telling the model the
      repository it works on, but the rule the shim applies is read from the Ticket the Worker cannot
      write.
- [ ] A Worker shell still sees the per-Ticket `PATH` and `GIT_CONFIG_GLOBAL` after the Session preset
      is applied (§3.4).
- [ ] All existing Worker use of `gh` for its own repository keeps working: `gh pr create`, `gh pr view`,
      `gh api repos/<own>/…`, `git push` — the deployment's own tests must not need a special case.

**The named test.** `tests/per-ticket-gh-shim.spec.ts`, in the style of the existing `describe('worker
shims')` in `tests/environment.spec.ts:25`, which already runs a written shim against a fake CLI. Its first
two cases are the ones the slice has to keep green; the third is the one that must be red before the slice:

```ts
it('answers for the set\'s repositories, and refuses one outside it', async () => {
  // writes the shims for the set ['owner/a', 'owner/b'] with a fake CLI that prints its argv
  const env = { PATH: [bin, real].join(':') }
  // both members of the set are reachable through the one shim the set installs
  for (const repo of ['owner/a', 'owner/b']) {
    const { stdout } = await exec(join(bin, 'gh'), ['api', `repos/${repo}/pulls/1`], { env })
    expect(JSON.parse(stdout).argv).toEqual(['api', `repos/${repo}/pulls/1`])
  }
  // outside the set: refused before the CLI runs, naming the Ticket and the repository
  await expect(exec(join(bin, 'gh'), ['api', 'repos/other/repo/pulls/1'], { env }))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('other/repo') })
})
```

**Would it go red without the slice?** Yes, and that is checkable rather than argued. The shim
`writeEnvironment` writes today is `exec '<cli>' "$@"` with no decision in it (`src/infra/environment.ts:98`,
`src/infra/environment.ts:100`), so run against those shims the "outside the set" case executes the CLI and
exits 0. The test also cannot find a shim for a set, because there is no set to name. The test file, run
against `92d84e5`, therefore fails — that is the "red" this slice is held to before it has a Worker Session
to test.

---

## 4. What it does not fix

### 4.1 The sentence this document owes

**The first slice reduces blast radius; it does not isolate the secret.** A Worker that names another
repository in `gh` is refused, and one that runs the deployment's CLI binary by the path it was configured
with (`deployment.github.cli`, `src/deployment.ts:305`) instead of by name, or reads the credential store
file, is not. The slice changes the *default path* from "any repository" to "the Ticket's repository"; it does
not make a determined Worker obey, and the work order asks for that sentence, so here it is without softening.

Concretely, after the slice a Worker can still:

1. **Call the CLI by absolute path.** `blockedCommands` documents the same limit for any blocked
   command ("Only calls by name fail; an absolute path still runs, so this is not a security
   boundary", `src/client/locales.ts:498`), and `gh`, `git` and `lark-cli` cannot be blocked at all
   (`src/infra/environment.ts:18`). A shim is the same kind of guard: it decides calls made by name.
2. **Read the credential store.** `.credentials.yaml` is a same-UID file under the Worker's `$HOME`
   (`connector-credentials.md` §5.3), and the Telegram bot token and webhook secret share it.
3. **Read the process environment.** `GH_TOKEN` is in the runtime's `/proc/<pid>/environ`
   (`connector-credentials.md` §7.4), and a shell can read it.
4. **Act through the token's own scopes.** `workflow`, `gist` and account-wide `repo` are properties of
   the token, not of the shim; the shim cannot narrow what the token was minted for.
5. **Change another Ticket's prepared workspace**, and so prepare a later Ticket's Worker with a
   different git configuration — the #390 class. The slice confines the *rule*, not the filesystem.

### 4.2 Why designing against #390, not against a polite Worker, changes the slice

#390 happened because one Worker wrote the shared clone's config and every later prepare refused, with
a message that named the wrong file. Three properties of that incident are design inputs here:

- **The shared object was the deployment's, not the Worker's.** The rule for this slice is therefore
  that everything a Worker is given by name (`gh`, the credential helper, the git config) must be
  **per Ticket and disposable**, never a deployment-wide file a Worker can edit. The slice installs
  per-Ticket sets for the same reason #390's second preferred remedy is per-worktree configuration.
- **The failure was loud but misattributed.** The slice's refusals must name the Ticket, its carried
  repository and the argument that named another one — never just "denied". (#390 and #391 are the
  same lesson in the guard this document leaves alone.)
- **It was found by a person, later.** The slice's refusals should be countable: one counter or audit
  line per refusal, so a Ticket that repeatedly tries another repository is visible before a person
  notices the consequence. Where it is surfaced (a health entry, the audit chain) is a decision for
  the implementing Ticket, not this one.

### 4.3 What the next stage would need

1. **A separate UID (or container) per Worker, and per connector.** A distinct OS user per Worker
   Session makes the credential store, `/proc/<pid>/environ` and the sibling Tickets' workspaces
   unreachable by permission rather than by refusal. This is C-2/G3 in
   [`worker-runtime-adr.md`](worker-runtime-adr.md), and it is the only thing that turns §4.1 items 1–3
   from "possible" into "not possible".
2. **Per-connector credentials with narrow scopes.** A read-only GitHub token for read-only Tickets
   (`connector-credentials.md` §6.2), a GitHub App installation token per repository instead of a user
   token, and a Telegram bot per connector instance. A shim can only enforce what the credential it
   hands out could do anyway; the token is the last boundary that survives a bypass.
3. **A broker that reads the store on the Worker's behalf.** With the sandbox enabled, the broker
   already mediates every operation for the Assignment's grant
   (`src/sandbox/grant.ts:45`,
   `src/sandbox/grant.ts:182`); the next stage extends that
   mediation to the default deployment and moves the credential out of the Worker-visible environment
   entirely.
4. **An operator-issued grant with expiry and revocation** for work that legitimately needs more than
   its origin states — the `expiresAt`/`revokedAt` shape the sandbox's `GrantRecord` already has
   (`src/sandbox/grant.ts:60`) — checked at the moment of use, and
   never re-issued by a retry or a resume.
5. **The connector boundary itself.** A Telegram-sent Ticket must not carry a GitHub capability at
   all until a person on GitHub's side approves it, which is the per-origin switch
   `connector-credentials.md` §6.1 proposed. This document's model can express it (§1.3, last row);
   the slice does not install it.

---

## 5. Open questions this design does not decide

1. **May an operator widen one Ticket's set?** §1.4 says no for the slice; §4.3(4) says yes later,
   with expiry and revocation. The order matters: a widening path added before the enforcement it
   contradicts is a new hole, not a feature.
2. **What replaces or replaces-with-refusal the account-wide reads** (`gh api users/<login>` and the
   permissions check, see §3.2) that Workers use today? The slice must answer this or refuse them;
   both are reviewable, silence is not.
3. **Does the capability belong on the Ticket or on the Worker Session?** It is stated on the Ticket
   here (§1.3) because that is the durable object and the one the issue names; the Session is a
   runtime detail that can be recreated.
4. **Which operation classes are real?** `read`/`write`/`merge`/`admin` is proposed; `merge` is not a
   token scope but a policy, and its enforcement is the shim's rule plus `gh pr merge`'s own
   restrictions, which a read-only class cannot express without a narrower token (§4.3(2)).

## 6. Acceptance against the work order

| Acceptance item | Where |
| --- | --- |
| Four questions answered with citations into `src/` | §1 (model and the types that grow), §2 (the point and the argument), §3 (the slice and its costs), §4 (what it does not fix) |
| The first slice has acceptance criteria and a named test that would go red without it | §3.6: `tests/per-ticket-gh-shim.spec.ts`, with the reason it is red at `92d84e5` |
| The document states what the slice does not protect against | §4.1, in the words the work order asked for |
| Nothing but `docs/` changes | this pull request touches `docs/design/per-ticket-capabilities.md`, its row in `docs/README.md`, and nothing else |
