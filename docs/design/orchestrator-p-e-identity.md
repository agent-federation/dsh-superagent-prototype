# Design record: orchestrator-only p-e identity and worker task routing

**Type:** Design record. **Status:** `Proposed`, **partly superseded on 2026-12-29** — design only. No code
accompanies this record. Nothing here is authorized for implementation: the owner decides the implementation slice and
its sequence ([§10](#10-what-the-owner-decides)). No file outside `docs/` is changed.

**Owner decision (2026-12-29): the board is never a Source and never creates work — this record is partly withdrawn.**
The board is for operational communication, consultation and research between principals, not for handing work over.
What stays live is the record's **identity and routing content**: the orchestrator-only p-e principal (D1, D2), host-side
addressing of workers (D3), the unchanged Policy gate and the rule that p-e is never authority (D5, D10, §5), and reply
routing with host-written `sessionId` attribution (D8, D9, §6). What is withdrawn is the record's **intake premise**:
there will be no p-e Source (**D4**) and no Ticket without a GitHub issue (**D6**), so the S1/S2 slices that build them
are not scheduled ([§10](#10-what-the-owner-decides)). The owner dropped them because a board record is an unread peer
channel whose sender is never verified as a person, while a task may enter a runtime only through a GitHub thread or a
chat source that the runtime admits; the same decision is recorded, with the evidence behind it, in
[`docs/design/agent-board-usage.md`](agent-board-usage.md) (#349, §4 and §11). The original text is left standing below
wherever it is affected, with an *Owner decision (2026-12-29)* line beside it: a decision record that quietly changes
its mind is worth less than one that shows the change.

**Source:** [agent-federation/dsh-superagent-prototype#291](https://github.com/agent-federation/dsh-superagent-prototype/issues/291),
with the owner direction it records (trust-aware-agent-gateway#159, 21:27 UTC, 2026-12-26) and the agent-ready task
comments on that issue.

**Builds on:** [`docs/design/host-session-bindings-writer.md`](host-session-bindings-writer.md) (#285, merged in #296),
which binds **the orchestrator Session and nothing else** in the host-owned `session-bindings.json`. That record fixes
*who the orchestrator is*; this one takes that name as given and designs *what the orchestrator does with the p-e
identity it holds* — receive, admit, route, reply and refuse. The boundary both records keep: **a binding says who the
orchestrator is; it does not say what it may do, and it does not route work.**

**Related:** [#288](https://github.com/agent-federation/dsh-superagent-prototype/issues/288) (C3 onboarding and
cutover retro — the scope root, the label, the "no per-worker bindings" decision this record continues),
[#29](https://github.com/agent-federation/dsh-superagent-prototype/issues/29) (the per-instance management capability
token whose pattern this record reuses for the local caller), [#303](https://github.com/agent-federation/dsh-superagent-prototype/issues/303)
(the resumed-Session failure [§6](#6-reply-routing-and-sessionid-attribution) must not reproduce),
[#300](https://github.com/agent-federation/dsh-superagent-prototype/issues/300), [#302](https://github.com/agent-federation/dsh-superagent-prototype/issues/302)
(restart-safety of the dispatch state),
[#304](https://github.com/agent-federation/dsh-superagent-prototype/issues/304) / [#309](https://github.com/agent-federation/dsh-superagent-prototype/pull/309)
/ [#310](https://github.com/agent-federation/dsh-superagent-prototype/issues/310) (the Worker sandbox, and why this
runtime currently runs with it off),
[`docs/002-authorization.md`](../002-authorization.md), [`docs/003-execution.md`](../003-execution.md),
[`docs/012-federation-boundary.md`](../012-federation-boundary.md),
[`docs/design/c3-host-plugin-trust-boundary-adr.md`](c3-host-plugin-trust-boundary-adr.md),
[`docs/design/worker-runtime-adr.md`](worker-runtime-adr.md).

**Inputs read for this record:** #29, #285, #288, #291, #303 and PR #296 in this repository;
[`docs/design/host-session-bindings-writer.md`](host-session-bindings-writer.md); [`docs/002`](../002-authorization.md),
[`docs/003`](../003-execution.md), [`docs/012`](../012-federation-boundary.md);
`Trigger`, `TriggerDisposition`, `Ticket`, `Mandate` and the reply model in [`src/core/model.ts`](../../src/core/model.ts),
[`src/core/intake.ts`](../../src/core/intake.ts), [`src/core/replies.ts`](../../src/core/replies.ts),
[`src/policy.ts`](../../src/policy.ts); the Session wiring in [`src/app/sessions.ts`](../../src/app/sessions.ts)
(`WORK_TOOLS`, `MAIN_ALLOW`, `routed()`, `presetOf()`); the Worker sandbox configuration seam in
[`src/app/worker-sandbox.ts`](../../src/app/worker-sandbox.ts) and [`cordis.patch.yml`](../../cordis.patch.yml)
(`sandbox.enabled`, off by default); and the runtime this record was written on ([§3.2](#32-evidence-from-the-runtime-this-record-was-written-on)).

**Inputs not verifiable from this repository:** the p-e relay, `agent-board` and the authority host live outside this
repository's read scope and are not in this checkout. This record therefore **does not claim to have re-read the relay
protocol, the envelope fields or agent-board's validator**. Where it names a wire field (`messageId`, `sender`,
`signature`, `nonce`, `sentAt`) it means *whatever the relay's own verified envelope provides under that role*, and the
implementation slice's first step is to pin the actual schema ([§10](#10-what-the-owner-decides)). If the relay's
envelope differs, the relay's contract wins and the mapping is reconciled before any code.

**Authority:** this record grants none. It does not authorize a code change, a runtime restart, a key, a token, a
trust entry, a configuration change or a change to who may merge or deploy. It is a proposal for the owner to accept,
amend or reject.

## 0. Conclusion first

**One p-e identity, held by the orchestrator Session, is the only p-e principal in a runtime.** The orchestrator is the
Session #285's host-owned writer binds; its p-e label identifies that principal. Workers get **no p-e key, token, label,
tool or binding** — not as a hardening preference but because the worker surface cannot carry one (workers run
`WORK_TOOLS` plus their own `orchestrator_*` tools, and the C3 test recorded in #291 showed `board_post` unavailable to
a worker; [#288](https://github.com/agent-federation/dsh-superagent-prototype/issues/288)'s "do not create ~75
per-session bindings" decision is the same conclusion from the onboarding side).

**An inbound p-e message enters the same front door as every other Trigger.** The Source verifies the envelope,
de-duplicates it, and hands the host a `Trigger` with the sender as its actor, the relay timestamp, and the envelope
digest in `meta`. The ordinary Policy gate then decides — with the deterministic rules, the existing `observe` / `auto`
accept modes, the admission table and the recorded reason — whether it becomes a Ticket. p-e never hands a decision
result to the host: **p-e is input, and the local Policy is the decision** ([§4](#4-an-inbound-p-e-message-as-an-internal-task)).

**A Ticket is created only for a request.** A p-e message that only informs, asks a question the orchestrator can
answer, or relays a result reaches the orchestrator as context or an answer and starts no work. When p-e does start
work, it is the same `coding` Ticket a GitHub issue would create: same Mandate, same worker slot, same report, same
review and merge rules. **No GitHub issue is required for that Ticket; a GitHub issue is still required wherever the
deliverable is a merge, a release or a deploy, because those acts belong to the owner and to GitHub's own record.**

**Workers are addressed internally, by the host.** The orchestrator routes work by deciding, not by talking to a worker
directly: it accepts a Ticket, attaches a Trigger to one, or answers a question — all through the tools it already
holds, and the host creates, resumes or wakes <code>worker-&lt;ticketId&gt;</code>. A worker never learns the sender, the thread or any
p-e secret; its report returns to the orchestrator, and the orchestrator's reply goes back out under the one p-e
identity, stamped with the `sessionId` of the ticket and assignment that produced it ([§6](#6-reply-routing-and-sessionid-attribution)).

**The blast radius of a compromised orchestrator is the whole local authority the orchestrator already has** — which is
why Option A's value is not a smaller orchestrator, but that no worker, subagent or reviewer can be recruited directly by
a p-e sender ([§8](#8-options)). Option A is recommended for that reason and not because it is cheaper.

The three decisions worth reading twice:

- **The p-e Source is a Source, not a second intake path (§3).** It plugs into `SourceKind`, `Thread`, `Policy` and
  `Channel` exactly like GitHub, Feishu and Telegram; it does not call `Engine` directly. That is what lets replay,
  dedupe, the gate's reasoning, the audit record and the reply path be the existing, already-tested mechanisms rather
  than a parallel "internal task queue" with its own rules.
- **`sessionId` attribution is host-written and survives the Session (§6).** The ticket id, assignment and session ids
  are recorded on the Ticket and on the Outbox receipt when the reply is *queued*, never by the worker and never read
  back from a live Session at delivery time; an ended ticket or a restarted Session therefore cannot misattribute a
  reply, and cannot leave one undelivered either (#303).
- **Sandbox off is a prerequisite, not a detail (§8.4).** Under this runtime's current `sandbox.enabled: false`, a
  worker's shell runs with the host's own authority, and a same-UID process can read `stateDir`. That does **not**
  reopen the worker p-e question (workers still get no key and no p-e tool), but it does mean a prompt-injected worker
  could reach the orchestrator's local surface indirectly. The record states it instead of designing around it.

## 1. Context

### 1.1 What the owner asked for

The owner's direction after the C3 onboarding retro (#291, quoting trust-aware-agent-gateway#159):

> p-e should belong only to the orchestrator; the orchestrator should route work onward to its workers. (Currently the
> orchestrator appears to need a GitHub ticket before it can dispatch work to workers.)

Two problems sit behind it, and they are different problems:

1. **Identity does not scale.** Today every Session that wants a board call needs its own identity, key, token label and
   binding (#288's steps 3 and 6). Onboarding ~75 worker Sessions that way was rejected as "do not create ~75 per-session
   bindings"; the `agentPresets` fallback was to be evaluated in #288, and #285 became the durable design.
2. **Work only exists if GitHub speaks first.** A GitHub issue or comment becomes a Trigger, an Eval and a Ticket; a p-e
   message is not a Source, so it can inform the orchestrator's conversation but can never start a worker without
   someone opening an issue.

#285's landed record answers (1) for identity: one orchestrator mark per host, resolved from operator configuration, with
workers refused as `not_an_orchestrator`. This record answers what (1) leaves open — what the orchestrator does with that
identity — and (2): how a p-e message can become work without a GitHub issue, and where a GitHub issue is still needed.

### 1.2 What exists today

| Piece | Today | Why it constrains the design |
| --- | --- | --- |
| Sources | `github`, `feishu`, `telegram` under one `SourceKind` contract; each declares `scope()`, a Policy part and a Trigger translation | A p-e Source is a new implementation of an existing contract, not a new concept |
| Intake | `Engine` records a Trigger, the source scope filter runs before the domain, subscriptions fan out context, and the Policy gate decides accept/observe/off with a recorded reason ([`src/core/intake.ts`](../../src/core/intake.ts), [`src/policy.ts`](../../src/policy.ts)) | Replay, dedupe and "who may originate work" already have a home here |
| Triggers | `Trigger.actor` is a Source-native `{ source, id }`, `human` and `addressed` are Source-declared, `meta` is Source-native and never interpreted by the core | The sender and its verification must be classified **at the Source**, before the Policy sees it |
| Tickets | A Ticket carries a `Mandate` (with its `basis`), `origin` trigger ids, channels, assignments and inputs | An internal task is a Ticket, not a new object type |
| Workers | One <code>worker-&lt;ticketId&gt;</code> Session per Ticket, the `dsh-superagent-worker` preset, `WORK_TOOLS` plus Ticket-scoped `orchestrator_*` tools, no p-e tools | The worker cannot originate or answer a p-e call; the orchestrator must |
| Orchestrator | The persistent router Session: `orchestrator_*` tools only, no shell or filesystem, model can load only runtime-registered skills | Anything the design puts in the orchestrator's tool surface is reachable by a prompt-injected orchestrator turn; the record says so instead of assuming otherwise |
| Replies | The Outbox queues per-ticket replies to the Ticket's channels with receipts and retries; a `Channel.allowed` check decides whether a destination is still listened to | The p-e reply channel is a `Channel`; `sessionId` attribution must be written when the reply is queued |
| Sandbox | `sandbox.enabled` off by default; with it off a Worker's shell executes on the host ([§8.4](#84-what-this-runtime-does-not-isolate)) | A privilege statement, not a design constraint on this record's routing |

### 1.3 Non-equivalences this record keeps explicit

- **p-e message ≠ authorization.** An envelope proves *who sent it to this relay*, at most; it never proves the sender
  may have this runtime do something. Only the local Policy, acting on the Source's classification, does that.
- **Orchestrator identity ≠ worker identity.** The orchestrator's p-e label speaks for the orchestrator. A reply routed
  from a ticket speaks for the same principal and names the ticket in its attribution; it does not invent a worker
  principal.
- **Internal Ticket ≠ GitHub record.** A p-e-originated Ticket has full local Mandate, report and lifecycle records. It
  does **not** have a GitHub issue, so no GitHub reviewer, notification, label or merge rule applies to it unless the
  Ticket later opens a PR or is bound to one.
- **Replay protection ≠ authenticity.** A de-duplicated message can still be a genuine message from an allowed sender
  asking for something policy refuses; a verified signature does not make the request wise.

## 2. Decision

D4 and D6 are **withdrawn by the owner on 2026-12-29**; every other row stands. Each withdrawn row keeps its original
text, with the amendment in the same cell after an **Owner decision (2026-12-29)** line, so a reader sees both what was
decided and what replaced it.

| # | Decision | Rejected alternative |
| --- | --- | --- |
| D1 | **One p-e principal per runtime**, at the orchestrator Session: its p-e label, key custody and session binding are the orchestrator's, established per #285's orchestrator mark and provisioned once by the operator (`onboard-principal plan` remains the preflight) | Per-worker keys or tokens (Option B, §8) |
| D2 | **Workers, subagents, reviewers and side conversations get no p-e identity, key, token, tool, label or binding.** #285 refuses them as `not_an_orchestrator`; this record adds no worker path | `agentPresets`/cwd as a per-worker p-e identity (the #290 test showed it resolves a preset but not a board capability) |
| D3 | **Workers are addressed internally by the host.** The orchestrator routes through the tools it already has — accept a Trigger, attach a Trigger to a Ticket, answer a question — and the host creates, resumes or wakes <code>worker-&lt;ticketId&gt;</code>. There is no orchestrator→worker message bus, no worker mailbox and no direct agent-to-agent call | A direct session-to-session channel (the peer-to-peer question, §8.7) |
| D4 | **An inbound p-e message is a `Trigger` from a p-e `Source`.** The Source verifies the envelope, de-duplicates by message identity, classifies the sender, and translates to a Trigger whose `meta` carries the envelope digest and relay facts. It creates no Ticket itself and calls no Engine API beyond `receive` <br><br> **Owner decision (2026-12-29)** — withdrawn: the board is not a `Source`. An inbound p-e message carries information and consultation, never work; no p-e Source will be built, and a task reaches a runtime only through a GitHub thread or a chat Source it admits. See the status note above, [`docs/design/agent-board-usage.md`](agent-board-usage.md) §4, and [§8.1](#81-the-three-options). | An internal task queue beside the Engine ("orchestrator → tickets" bypass) |
| D5 | **The ordinary Policy gate decides.** No p-e-specific accept mode, no "trusted sender ⇒ accept" shortcut. Sender class enters the gate as the Trigger's actor and Source facts, and the admission table decides exactly as it does for chat Sources | p-e as an authority channel (§4.3) |
| D6 | **p-e may start a Ticket without a GitHub issue.** A verified, policy-accepted request from an allowed sender creates the same `coding` Ticket a GitHub request would, with a Mandate whose `basis` names the p-e Source and the envelope digest <br><br> **Owner decision (2026-12-29)** — withdrawn: there is no Ticket without a GitHub issue. No p-e-originated Ticket is ever created, so work starts only from a GitHub thread or a chat Source the runtime admits (D5, §4.4). Merges, releases and deploys stay with GitHub and the owner (D7, unchanged). See the status note above and [`docs/design/agent-board-usage.md`](agent-board-usage.md) §4. | Requiring an issue first (Option C) for *every* request |
| D7 | **A GitHub issue is still required where GitHub is the record or the authority:** a merge, a release, a deploy, a change to another repository's protected state, or anything whose review process is defined on GitHub. Those are not "tasks"; they are the owner's acts and GitHub's protections (§4.5) | Proxying a merge instruction over p-e |
| D8 | **Replies go out through the orchestrator's identity, attributed at queue time.** The Outbox receipt records the ticket, assignment and `sessionId` that produced the reply; the worker never writes to the p-e channel | A worker posting to p-e "as itself" |
| D9 | **Attribution and delivery survive the Ticket and the Session.** Ticket, assignment and session ids are recorded when the reply is queued; a Ticket that ended or a Session that restarted changes nothing about an already-queued reply, and does not break a later one (§6.4) | Reading `sessionId` from the live Session at send time (#303's shape of failure) |
| D10 | **Authority does not move.** The owner approves merges and deploys; a p-e message cannot stand in for an owner approval, a review approval or a Mandate. The orchestrator's own tool surface stays what it is; this design adds no mutation authority to it (§4) | "The owner said so over p-e, so the bot may merge" |
| D11 | **The relay's envelope is the Source's only input contract.** Unverifiable, duplicated, stale or malformed envelopes are refused at the Source with a static code, logged, and never reach the domain; they are not turned into low-confidence Triggers | Filing refusals as Triggers for later assessment |
| D12 | **Loop and spam bounds are host rules, not prompt rules:** a per-sender and per-thread rate window, a self-origin check (a message this runtime posted is never work), and no fan-out from a p-e Ticket back into p-e without a person or an owner rule in between (§5) | Relying on the orchestrator's prompt to avoid loops |

## 3. Orchestrator-only p-e identity and its session binding

### 3.1 The two records split the work

| Question | Answered by | This record |
| --- | --- | --- |
| Which Session is the orchestrator? | #285: one `orchestrator` mark per host, keyed on an orchestrator-marked preset + scope root, written once by a host module | **Assumes it.** D1/D2 are meaningful only on top of a Session that is known to be the orchestrator |
| What name does it act under? | #285: the mark's `federation`, `scope`, `role`, `principal` → one `session-bindings.json` entry | **Consumes it.** The p-e label is the operator's configuration for that principal, not a second identity |
| Who carried the p-e key/token, and how does a call get made? | — | **This record.** One p-e client, in the host, acting for the orchestrator Session |
| How do workers get work? | — | **This record.** Internally, by the host (§3.4) |
| How does a response get back? | — | **This record.** Under the orchestrator's identity, attributed at queue time (§6) |

### 3.2 Evidence from the runtime this record was written on

This record was written on `superagent-federation`, the `agent-federation` organization runtime (#307). Its facts, as
seen from the worker's side, are part of the evidence for the options and are worth stating because they decide two of
the arguments:

| Observed | Consequence for this design |
| --- | --- |
| One provider and one model route; a ticket exists with a dispatch tuple (ticket id, assignment, generation, watermark) that GitHub calls authenticate | The same tuple is a natural attribution key for a reply (§6.2) |
| A GitHub Source with per-source scope; org mode is notification-only | A p-e Source would be a **second** Source in the same process, with its own `scope()` and admission rows — not a mode of the GitHub Source |
| Ticket workers run as <code>worker-&lt;ticketId&gt;</code> in their own directory, each with a Worker sandbox seat | "One ticket, one worker Session" holds, which is what makes `sessionId` attribution meaningful |
| `sandbox.enabled: false` after #304/#309/#310; workers run shell commands on the host as the operator's OS user | Isolation is **not** a property this runtime currently has (§8.4); it is a stated prerequisite for any stronger claim, not a premise of this record |
| The C3 test recorded in #291: a fresh C3 worker Session resolved its preset through `agentPresets`/cwd but could not call `board_post`, because `workOnly` restricts it to `WORK_TOOLS` + `orchestrator_*` and the Session had no host `.dsh-c3`/key/trust context | Worker-level p-e access is not merely unwanted — under the current worker surface it does not work, and making it work would mean widening the worker surface, which the owner direction forbids |

Two failures found on this runtime also shape §6. The #303 defect is the one this record must not reproduce: a Ticket
whose assignment had ended was "resumed" for a later comment, the Session had no sandbox, and **every** later comment on
that thread went into the same broken path. The lesson generalises beyond the sandbox: **an ended ticket or a fresh
Session must not silently take over delivery of a message whose reply was already queued for another one.** And the
broker refusals seen before the #288 cutover (`ticket_malformed`, "no active Worker sandbox") are the same lesson at the
transport layer: a delivery that cannot be attributed must fail loudly, not be retried into a different Session.

### 3.3 The one p-e identity

| Property | Where it lives | Who may change it |
| --- | --- | --- |
| The p-e label (e.g. `c3-it-start` in #288) and its authority-table entry (token held on the authority host, secure handoff) | Operator/authority side; the runtime holds only a reference | Operator, out of band; never the orchestrator, never a worker |
| The local p-e client credential | The host's credential store, resolved host-side through the existing credential seam (as Telegram's `tokenEnv` reference is), never in settings, health, logs or a Worker's environment | Operator |
| The Session the identity belongs to | #285's orchestrator mark + the written binding entry | Operator configuration |
| The scope roots the identity may speak inside | The authority table's scope root (#288 decision 2) plus the configuration root the writer validates | Operator |

The p-e client is a **host capability bound to the orchestrator Session**, not a tool the orchestrator calls. It is
constructed by the deployment for the Session the writer bound; a call is made by the Source (poll or push) and by the
Channel (reply), both of which already exist in this codebase as host components. The orchestrator's model never sees a
credential, and no `orchestrator_p_e_*` tool is added: every p-e *write* this design needs is a reply the Communication
policy already authorises through the outbox, and the orchestrator already has a reply tool for that.

> **Open (O7, §13):** whether the orchestrator may ever need an explicit p-e action (for example "post a status to the
> relay"). This record says **no** for the first slice, and treats any such action as a new design with its own trust
> argument.

### 3.4 How worker Sessions are addressed without p-e keys or tokens

A worker is addressed by the orchestrator **deciding**, and the host doing:

```
orchestrator turn (router Session, orchestrator_* tools only)
  ├─ accepts a Trigger                → host creates Ticket + Mandate; Executor Session worker-<ticketId>
  ├─ attaches a Trigger to a Ticket   → host resumes or wakes that Ticket's worker with the Input
  ├─ requests status                  → host asks the worker for a report in-session
  ├─ answers a worker's question      → orchestrator_reply, as today
  └─ hands a Trigger back / unrelated → as today
```

| Addressable thing | Target the orchestrator names | What the host resolves |
| --- | --- | --- |
| A new piece of work | the Trigger id (from p-e or anywhere) | a new Ticket and its worker Session |
| An existing Ticket | the ticket id | its <code>worker-&lt;ticketId&gt;</code> Session, resumed if idle |
| A worker's open question | the ticket id whose attention is open | the question's `reply_to_trigger` tie, used to route the answer |
| Nothing (a Ticket at hand) | — | the orchestrator states a new request in its turn; the host opens a Ticket whose `origin` is the orchestrator's own turn |

That last row is the **first implementation slice's** route (§10): a person's or a sender's message creates a Trigger, the
orchestrator accepts it the way it accepts a GitHub comment, and nothing new is added to the worker side at all. There
is no worker mailbox, no worker label, no worker token — a worker cannot be addressed *by anyone but its host*, and the
host addresses it only through Ticket lifecycle operations that already exist.

**Why not let the orchestrator talk to a worker directly?** Three reasons, all mechanical:

1. Workers run `WORK_TOOLS` + their own `orchestrator_*`; there is no inter-agent message tool for them, and the
   capability guard refuses inter-agent tools by default ([`docs/003`](../003-execution.md)). Adding one would be a new
   capability, not a routing convenience.
2. A direct channel gives a compromised orchestrator turn a way to run *arbitrary text* as a worker's instructions,
   bypassing the Ticket/Mandate record that is the only place the *why* of a piece of work is written down.
3. The Ticket is the attribution key for everything else in this design (Mandate, report, reply `sessionId`, audit). A
   task that is not a Ticket would have none of them.

## 4. An inbound p-e message as an internal task

### 4.1 The shape: a Source, not a queue

```
relay ──envelope──▶ p-e Source                     (verify, de-duplicate, classify, rate-bound)
                       │  ctx.receive(trigger)
                       ▼
                    Engine.intake → source scope() → Trigger + TriggerDisposition
                       ▼
                    Policy gate  ── refuse ──▶ decision recorded, nothing runs
                       │ accept / observe / off
                       ▼
                    Eval (assess)  ── no request ──▶ orchestrator context only, no Ticket
                       │ a request
                       ▼
                    Decision ──▶ Ticket + Mandate ──▶ host creates worker-<ticketId> ──▶ worker turn
                       ▼
                    Report ──▶ orchestrator ──▶ Outbox ──▶ p-e Channel (attributed)
```

An "internal queue" is exactly what the Engine already is: Triggers wait for an Eval, Evals wait for a Decision, Tickets
wait for a worker slot. Nothing is gained by a second queue beside it, and a second queue would have to re-implement
dedupe, the gate, the Mandate and the audit record — the four things that make an internal task safe. A separate queue
is the shape **rejected** for D4.

### 4.2 The Trigger translation

The p-e Source produces a Trigger that the core already understands, with no core change:

| `Trigger` field | p-e value |
| --- | --- |
| `source` | the p-e Source key (a configured name, e.g. `pe`) |
| `threads` | one thread per conversation the envelope belongs to; a relay thread key <code>pe:&lt;relay-thread-id&gt;</code> for a thread message, and a per-sender direct thread for a direct message |
| `actor` | <code>{ source: &lt;pe key&gt;, id: &lt;relay sender id&gt; }</code> — the p-e sender's own id, so Policy allowed-lists and admission rows work unchanged |
| `human` | **Source-declared** from the envelope's sender class: `true` only when the relay attests a human person as the author and the sender id is in the configured person list; a bot, agent or unclassified sender is `false` |
| `addressed` | `direct` for a direct message to the orchestrator's label; `mention` when the envelope says the label was addressed; absent otherwise |
| `at` | the relay's own signed timestamp (`sentAt`) |
| `text` | the message body, exactly as the relay delivered it (no model summarisation, no stripping) |
| `url` | a link the relay provides, if any; never a constructed one |
| `meta` | Source-native and never interpreted by the core: `{ envelopeId, messageId, threadId, sender, senderClass, signatureVerified, nonce, sentAt, relayLabel, digest }` |
| `channel` | the p-e Channel resolving to the same thread, so the reply knows where to go |

Two properties matter for audit and are carried in `meta.digest`: a **canonical digest of the verified envelope bytes**
and the **verification result** (`signatureVerified` plus the verification key id/epoch if the relay provides one). The
Mandate's `basis` then names the p-e Source and this digest, so a later audit can point from a Ticket back to one exact
relay message — the local analogue of #288's "one signed board message read back and signature-verified" acceptance row.

### 4.3 Sender verification, replay protection, provenance, audit

| Concern | Mechanism | Where it fails closed |
| --- | --- | --- |
| **Sender verification** | The Source verifies the relay's envelope (signature/auth tag over the exact bytes, a known verification key/epoch, a sender id present and well-formed) before anything else. The result is recorded in `meta`; an unverified envelope is refused at the Source | `pe_unverified`, `pe_unknown_key`, `pe_malformed` — no Trigger is created; one refusal record |
| **Replay protection** | Two layers: (a) the envelope's `messageId`/`nonce` in a bounded, persisted seen-set with a retention window longer than the relay's own freshness window — the second delivery of the same message is dropped silently as a duplicate; (b) a stale envelope (`sentAt` outside the window, or `sentAt` in the future beyond skew) is refused. (c) idempotence at the domain layer as defense in depth: the `meta.digest` makes a re-delivered Trigger recognised by the Engine's existing Trigger store | `pe_replay` (silent drop, counted), `pe_stale`, `pe_future` |
| **Provenance** | `Trigger.actor`, `Trigger.at`, `meta.digest`, and the Mandate `basis` (Source, receiving scope/row, sender/rules, admission path) — the same fields a GitHub Ticket carries today, plus the digest | Mandate written with the digest; a Ticket without one cannot exist for a p-e Trigger |
| **Audit** | The existing local trail: Trigger, disposition, Eval, Decision, Mandate, Ticket, assignments, reports, outbox receipts; plus one p-e Source record per envelope (accepted / refused + static code) in bounded counters and in the Source's log | The bounded refusal counters are the observable; the full envelope is **not** stored in the refusal record (§4.3) |
| **Local policy check** | The unchanged Policy gate: Source scope, allowed list, admission table, bot list, accept mode, explicit vs inferred strength | Every existing refusal reason applies unchanged; p-e adds no bypass |
| **What still needs GitHub** | A merge, a release, a deploy or a change to a protected repository; a review whose process is defined on GitHub; anything whose durable record must be a GitHub issue. A p-e request may *produce* a PR; it cannot *merge* one (§4.5) | The Delivery rules and the merge CLI policy are unchanged |

**The sender classification is the Source's job, and it is deliberately narrow.** The Source may only classify a sender as
`human` when the relay attests a person *and* the id is in a configured list; it never infers personhood from the message
text, the display name or the thread. A sender class of "agent" or "unclassified" is a non-human actor: the gate's
existing rules (allowed list, admission rows, no implicit strength, no stop authority, no mention-based admission for
bots) decide what it may do, exactly as they do for a GitHub bot.

### 4.4 What is created, and what is not

| Inbound p-e message | What the host does | What the sender sees back |
| --- | --- | --- |
| Unverified, replayed, stale, malformed, over rate | Refused at the Source with a static code, counted, never a Trigger | Nothing (a refusal is not a dialog; a repeated offender is an operator signal, not a conversation) |
| Verified, from a sender the Policy refuses | Trigger + a Decision recording the refusal reason (as today for GitHub) | Nothing automatic; the orchestrator may acknowledge in its own turn only if the policy admits that turn |
| Verified, informational (a status, a result relay, a question the orchestrator can answer) | Trigger reaches the orchestrator as **context**, no Ticket | The orchestrator's answer through the outbox, or no reply |
| Verified, allowed, a work request | Trigger → Eval → Decision → **Ticket** with a Mandate naming the p-e Source and digest | The reply the ticket produces, or the orchestrator's acknowledgement |
| A reply to a worker's open question | Trigger reaches the Ticket that asked (attention ownership), answer routed as today | The worker's next report, relayed by the orchestrator |
| A stop instruction ("stop #123 on the board") | Only with **explicit human** strength and an allowed sender; an agent or bot stop is refused | The stop's outcome, as for any stop |

The "informational" row is where trust is most likely to be over-read. A p-e status relay from another runtime is
**evidence to the orchestrator**, and the orchestrator may quote it in a report; it is not a Decision, does not change a
Ticket's state, and cannot end, extend or re-scope work on its own.

### 4.5 Where GitHub is still required

| Act | Why GitHub still owns it |
| --- | --- |
| Merge | The owner approves merges (D10); branch protection, review bots and the merge policy are GitHub-side. A p-e message can request a merge; it cannot be one |
| Release / deploy | The deployment is the owner's act; releases are the owner's authority |
| A change to another repository's protected state | The host's GitHub scope is bounded (`Commands.at`); a p-e sender outside it cannot widen it |
| A review whose process is defined on GitHub | The reviewer workflow is keyed on PRs and pinned heads ([`docs/016`](../016-reviewer-workflow.md)) |
| "Who asked for this, and when" for a merged change | The PR and its issue are the durable, external record; a p-e Ticket's record is local and, per [`docs/012`](../012-federation-boundary.md), not tamper-evident |

The rule that follows is short: **p-e may start local work freely; anything that leaves a mark outside the runtime needs
the record that mark already has.**

## 5. Trust and authority boundary

### 5.1 p-e is informational, never authority

| A p-e message may | A p-e message may never |
| --- | --- |
| Request work from an allowed sender | Grant itself a Mandate, a stronger Mandate or an explicit-strength admission |
| Relay a result, a status or a question | Change a Ticket's state, end it, resume a stopped one, or re-scope it |
| Name a repository, ticket or PR | Widen the runtime's GitHub scope, model route, tool surface, sandbox or configuration |
| Ask for a review or a merge | Approve a review, approve a merge, enable auto-merge, release or deploy |
| Be quoted by the orchestrator in a report | Become a Decision, a policy rule or a saved setting |

### 5.2 Where authority still lives

| Act | Authority | Changed by this record |
| --- | --- | --- |
| Accepting work | Local Policy + Eval + Decision (unchanged) | No — p-e input enters the same gate |
| A Mandate's strength | Policy rules and the admission table (unchanged) | No |
| Merge | Owner (or the deployment's merge CLI with owner-set conditions), plus GitHub protections | No |
| Release / deploy | Owner | No |
| Configuration, prompts, sources, policy | Operator, through the mutation guard ([`docs/015`](../015-configuration-mutation-guard.md)) | No |
| Trust in a federation principal | The authority/trust documents and operator CLIs (read-only here, [`docs/features/federation.md`](../features/federation.md)) | No |
| Stopping work | A person's explicit stop; panel stop | No |

### 5.3 Checks that must not be skipped because a message arrived over p-e

1. **Signature/authentication verification** at the Source — every message, every time; no "trusted relay" fast path.
2. **Replay and freshness** — no re-delivery of a seen message, no acceptance of an envelope outside its window.
3. **Sender class is `human` only when attested** — a bot or agent sender is never treated as a person, even if it says
   it speaks for one.
4. **The Policy gate, including the allowed list and admission table** — p-e gets no admission rule it was not
   explicitly configured for.
5. **Mandate basis naming the Source and the envelope digest** — a Ticket without provenance cannot be created.
6. **The Delivery rules** — testing, review requests, merge policy and the ban on merging as the agent account apply to
   a p-e Ticket exactly as to a GitHub one.
7. **Confidentiality** — a reply to p-e is an outbound message to a chat surface; the "no private repository material
   outside its channel" rule ([`docs/012`](../012-federation-boundary.md) §3.4) applies to it, and is today prompt-only.
   This record does not fix that; it does not weaken it either.

### 5.4 What the orchestrator's own compromise does and does not do

The orchestrator Session's model can be prompt-injected by any Trigger it reads, p-e included. Under this design a
compromised orchestrator turn can do exactly what a compromised orchestrator turn could do before: accept work the
policy admits, attach Triggers, answer questions, and send messages through the communication policy. It **cannot**:
produce a merge approval, change configuration, widen scope, or hand a worker a p-e credential (there is none to hand).
What p-e *does* add is a broader set of inbound text to be injected with — which is why §5.3 items 3 and 4 exist, and
why the sender classification is host-side rather than model-side.

### 5.5 Untrusted sender, in one sentence

**An untrusted sender can ask, and may be answered; it cannot cause a Ticket unless an operator's policy says so, and
cannot cause an authority act at all.** That is the same sentence as for GitHub today, and the point of the design is
that p-e does not need a different one.

## 6. Reply routing and `sessionId` attribution

### 6.1 Who replies, and under which identity

A worker's result returns to the orchestrator as an Assignment Report — already the case — and the orchestrator decides
what to say. Replies to p-e go through the **existing Outbox and Communication policy**, but as a `Channel` bound to
the p-e Source's thread, with three additions over the GitHub and Telegram channels:

| Addition | Why |
| --- | --- |
| Every queued reply carries an **attribution block** (ticket id, assignment id, `sessionId`, report/trigger id, envelope source digest) | A p-e conversation is often one thread across many tickets; the reply must be traceable to the work that produced it without the orchestrator's prose being trusted for that |
| The reply is **addressable to a relay thread**, resolved from the Ticket that produced it | A Ticket remembers which Channel it came from; a reply to that thread does not need the orchestrator to reconstruct an address |
| The reply carries a **loop marker** (the reply's own relay `messageId` is recorded as *this runtime's own* output) | A relay echo of our own reply must never be ingested as work (§7 F6, §10 S3) |

### 6.2 The `sessionId` attribution record

Written by the host **when the reply is queued**, into the Outbox receipt and the Ticket:

```jsonc
{
  "kind": "p-e-reply",
  "thread": "pe:<relay-thread-id>",
  "ticketId": "…",
  "assignmentId": "…",
  "sessionId": "worker-<ticketId>'s DSH session id at the time the report was produced",
  "reportId": "…",                 // the Assignment Report the reply is derived from
  "originTrigger": "…",            // the p-e Trigger that started the work, if any
  "envelopeDigest": "sha256:…",    // provenance back to the exact inbound message
  "queuedAt": "…"
}
```

| Rule | Reason |
| --- | --- |
| The host writes it; the worker never does | A worker-authored field is not attribution, it is a claim |
| It is written at **queue** time from the live Ticket/assignment record | That record is the only point at which "which work produced this" is unambiguous |
| Delivery never re-reads the Session | A Session that has been disposed, restarted or replaced is still the Session that did the work |
| A re-queued reply (retry, transport failure) keeps its original attribution | Retries are transport, not new work |
| A reply with no resolvable ticket/assignment is not queued as a "ticket reply"; if the orchestrator answers conversationally, it is a plain conversational message with the orchestrator's own attribution and no ticket claim | Avoids inventing attribution |

### 6.3 What the human-visible record is

- **In the p-e thread:** the reply text, exactly as the Communication policy allows, with a short footer naming the
  ticket when the reply is the result of one. No technical telemetry, no report body, no test inventory.
- **In the panel/management API:** the ticket shows its p-e-originated Trigger, its disposition, its Mandate basis with
  the envelope digest, and every reply queued from it with the attribution block above.
- **In the decision export:** the Trigger and its disposition already appear; the digest rides in `meta`, so an auditor
  can reconcile an exported decision with a relay message without asking the orchestrator's prose.

### 6.4 What happens when the Ticket ended or the Session restarted

This is the #303 lesson, restated as rules:

| Situation | Rule | What must not happen |
| --- | --- | --- |
| The Ticket ended before the reply was sent | The already-queued reply still goes out with its attribution; the orchestrator must be able to *say* that work finished | The reply vanishes because the Ticket is gone, or is re-attributed to a new Ticket |
| A p-e message arrives on a thread whose Ticket ended | It is a **new** Trigger: the same intake as any fresh message, with a new Decision and, if accepted, a new Ticket. The old Ticket's record is not reopened | Silent "resume" of the ended Ticket's assignment — #303's exact shape — or attaching it to a Session that cannot run |
| A p-e answer arrives for a question whose Ticket was stopped or ended | Refused as `no_open_question` with a record; the sender is told nothing automatic | Routing the answer into a stopped Ticket, or letting it revive one |
| The orchestrator Session restarted (state survives, in-memory state does not) | Reply queued before the restart is delivered by the persisted Outbox; attribution is on the receipt, not in memory | Losing the attribution on restart, or re-reading a dead Session's id |
| The worker Session restarted mid-ticket | The report the orchestrator received keeps the `sessionId` that produced it; a later report carries the later id | Merging two sessions' outputs under one id |
| The runtime restarted between "accepted the message" and "queued the reply" | The Trigger is persisted, the Ticket is persisted, the reply is not yet queued: the orchestrator's next turn re-derives it from the Ticket's latest report | A reply that exists only in a lost conversation |

The last row's guarantee is the reason the attribution lives on the Ticket/Outbox (persisted, host-written) and not only
in the orchestrator's conversation: the conversation is the part that a restart can lose, and the record must not
depend on it.

## 7. Failure modes

One row per failure, with the refusal signal. `pe_*` codes are static Source codes; gate refusals reuse the existing
reason vocabulary.

| # | Failure | How it is caught | Expected refusal signal | What is *not* done |
| --- | --- | --- | --- | --- |
| F1 | **Untrusted sender** — signature invalid, unknown verification key, unparseable sender id | Envelope verification at the Source | `pe_unverified` / `pe_unknown_key` / `pe_malformed`; counted, logged; no Trigger | No Ticket, no acknowledgement, no Eval |
| F2 | **Untrusted sender, well-formed** — verifies, but its id is not in the allowed list or has no admission row | The unchanged Policy gate | Existing gate refusal reason recorded on the Trigger | No Ticket; the orchestrator does not "decide anyway" |
| F3 | **Replay / nonce reuse** — the same `messageId`/`nonce` delivered again, or a valid old envelope re-arriving | The persisted seen-set and the freshness window, plus domain idempotence by `meta.digest` | `pe_replay` (silent, counted) / `pe_stale` | No second Trigger, no second Eval |
| F4 | **Future-dated envelope** — `sentAt` beyond the skew window | Freshness check | `pe_future` | Refused; a clock-skew signal for the operator |
| F5 | **Spam / rate** — a sender or thread over its window | Rate bound at the Source, per sender and per thread, with a token bucket and a bounded queue | `pe_rate_limited`; counted; the window's count is visible to the operator | No Ticket; the orchestrator's conversation is not flooded |
| F6 | **Loop, two runtimes** — runtime A's reply becomes runtime B's Trigger, whose reply becomes A's Trigger… | The loop marker: any envelope whose author is **this runtime's own label/id** is dropped (`pe_self_origin`); a reply is never itself a work request; a configured hop budget per thread refuses beyond it | `pe_self_origin` / `pe_loop_budget` | No Ticket from our own output |
| F7 | **Loop, one runtime** — a Ticket's completion triggers a p-e message that re-opens the same Ticket | Tickets never re-open an ended one for a p-e Trigger (§6.4); a p-e reply cannot attach a Trigger | `no_open_question` / a new Trigger with a new Decision | No resurrection of ended work |
| F8 | **Task injection** — a message tries to instruct the worker directly, to name a tool, to claim authority, or to carry hidden instructions | The message is *data*: it becomes a Trigger and a Ticket; the worker's Assignment text is derived from the original source by the worker, per the routing policy | The ticket exists and the worker proceeds under the ordinary prompts (which already state that quoted content is data) | No special "sanitised" text that would let the orchestrator rewrite the request |
| F9 | **Cross-repo scope** — a sender asks for work in a repository outside the runtime's GitHub scope | The host's `Commands.at` scope and the worker's own Delivery rules; a p-e sender cannot widen either | Host GitHub calls refuse `out_of_scope`; the worker's PR attempt fails loudly | No scope widening from a message |
| F10 | **Orchestrator-only vs peer-to-peer** — another orchestrator addresses this one with a peer request | It is a p-e sender like any other: classified, gated, and if admitted becomes a Trigger (§8.7) | Gate reason, or a Ticket if policy admits | No implicit peer authority, no auto-accept between orchestrators |
| F11 | **Replay of an *authority-shaped* request** — e.g. a stop message replayed later | The stop path requires explicit human strength and a live ownership check | Stop refused with the existing reason | No stop from a stale message |
| F12 | **Broker/dispatch failure at delivery** (the pre-cutover `ticket_malformed` class) | The dispatch tuple is validated before a worker turn; a failure is surfaced, not retried into another Session | An explicit failed delivery on the Ticket, the orchestrator notified | No silent re-route to a different Session (#303) |
| F13 | **Duplicate work** — the same request arrives over p-e and GitHub | Both are Triggers; the Decision records both; the orchestrator may attach one to the other Ticket instead of opening a second | Ordinary Decision / attach | No dedupe by text similarity (too easy to suppress a real request) |
| F14 | **Relay outage** | The Source reports health like any other Source; nothing is invented from absence | Source health degraded; no Triggers | No fallback to reading the relay by other means |
| F15 | **Credential exposure** — the p-e client credential appears in an error, a log or a worker environment | Credential resolved host-side and redacted, as Telegram's is; the worker environment allowlist strips credential-shaped variables | Startup refusal or redacted error | No forwarding to a worker |

## 8. Options

### 8.1 The three options

| | **A. Orchestrator-only p-e + internal tasks through the existing Engine** | **B. Per-worker p-e keys** | **C. p-e notification-only, GitHub is the task channel** |
| --- | --- | --- | --- |
| Shape | One p-e principal at the orchestrator; p-e is a Source; accepted messages become Tickets; workers get nothing | Every worker Session gets its own p-e identity/key/token/binding and can be addressed directly | p-e is read into the orchestrator's conversation for awareness; work still requires a GitHub issue/comment |
| Status after 2026-12-29 | **A's intake half is rejected later:** the owner decided the board is never a Source and never creates work, so "p-e is a Source" and "accepted messages become Tickets" are withdrawn (see the *Owner decision (2026-12-29)* lines under D4 and D6 in [§2](#2-decision)). A's orchestrator-only identity and internal routing survive | Rejected in this record, and moot: with no p-e Source there is no p-e identity for a worker either (D2 survives) | Becomes the standing direction — with one difference: p-e is not read into intake at all, so awareness comes from a person quoting the thread on GitHub or chat, not from a Source |
| Identity count | 1 per runtime | 1 per Session (~75 in C3) | 1 per runtime |
| Onboarding effort | One operator provision per runtime: label, authority-table entry, credential reference, one Source block, one admission row (#288's remaining steps) | Per Session: label, key, authority entry, binding, plus the worker tool surface widened to carry a p-e client. Rejected by #288 as scaling the wrong way | Same as A for the identity, but every worker still needs a GitHub issue: no change to the bottleneck the owner named |
| Blast radius of a compromised credential | The orchestrator's authority: it can create Tickets, send replies — bounded by what a Ticket can do (PRs, tests) and by what it cannot (merge, config, scope) | Any single worker's credential is a p-e speaker; a compromised worker can address *other* workers and other runtimes directly | The same as A for reading; nothing can be triggered, so the p-e credential is read-only in effect — but the identity still holds a write path for replies |
| Auditability | High: Trigger → disposition → Eval → Decision → Mandate (with envelope digest) → assignments → reports → attributed replies. Every step is an existing persisted record | Harder: N principals, N attribution trails, and a reply "from a worker" that the host cannot tie to a Ticket without extra work | Highest for what is *spoken*, lowest for what is *done*: work is recorded on GitHub, p-e only in the conversation |
| Rust-proofing against loops | Good: replies are not work; self-origin is dropped; no worker can originate a p-e message | Bad: every worker is a p-e peer, so every worker must participate in loop control | Good, for the same reason as A |
| Worker-side change needed | **None** | Widens the worker preset/tool surface and the sandbox credential reach — the opposite of #285's orchestrator-only amendment and of the O3 file-tool removal | None |
| What still needs a GitHub issue | Merges, releases, deploys, protected-state changes (§4.5) | The same, plus every task unless the issue gate is removed | **Everything** |
| Failure mode when it breaks | One Source or one orchestrator Session degraded; workers are unaffected and still run existing Tickets | One worker's identity broken; the surface is N× as large to keep correct | The identity is nearly inert; the cost is the status quo |

### 8.2 Recommendation: **A** — as originally recorded

**Rejected later, in part (owner decision, 2026-12-29).** The paragraphs below are kept as written, because they record
why A was recommended at the time. Its strategic half still holds — the identity belongs to the orchestrator and workers
are addressed internally — but the part that made A different from C, "p-e is a Source that can start a Ticket", is
withdrawn: the board is never a Source and never creates work ([§2](#2-decision), [§8.1](#81-the-three-options)).

**Why A, in one paragraph.** The owner's direction already says the identity belongs to the orchestrator, and the two
structural facts on this runtime make it the only option that does not fight the code: the worker surface deliberately
excludes a p-e client (`WORK_TOOLS` + Ticket-scoped `orchestrator_*` tools, with inter-agent tools refused), and #285
has already established the orchestrator-only binding as the durable identity layer. Option B would widen the most
dangerous surface in the system — the shell-capable worker — with a credential and a peer address, and would re-create
the onboarding cost #288 rejected. Option C keeps the identity cheap but leaves the owner's actual complaint intact: work
still cannot start without a GitHub issue. A is the only option that (i) puts the identity where the authority already
is, (ii) lets a p-e request start work, and (iii) records that work in the same objects as a GitHub request, so every
existing safety property — Mandate, Eval, report, review, delivery rules — applies without a second rulebook.

**Why not B, concretely.** B's argument is that a worker could answer its own sender without the orchestrator in the
middle. That saving is small compared to what it costs: a per-worker identity must be provisioned, bound, rotated and
revoked for every Session; the worker's tool surface must then carry a credential the sandbox deliberately keeps out; and
every peer worker becomes an addressable p-e principal, which turns the loop question (F6/F7) into an N×N problem. B also
contradicts #285's amendment, and the #290 test recorded in #291 showed the fallback path does not produce a usable board
capability anyway.

**Why not C.** C is the safe status quo and worth keeping as an interim mode — a p-e Source can exist only for
awareness and replies before any admission rule admits work. But as the *answer*, it abdicates the requirement: the
orchestrator would still need a GitHub issue to dispatch work, which is the sentence the owner asked to remove.

**A is not permissive by construction.** The difference between A and "the orchestrator accepts anything p-e says" is
that A keeps the whole Policy gate in front of the Ticket: sender classification, allowed list, admission rows, accept
mode and explicit strength are unchanged. What changes is only *where a request may come from*, not *what counts as
authorized*.

### 8.3 Sizing the blast radius honestly

Option A's whole identity is the orchestrator's, and the orchestrator's authority is real. Two facts bound it, and both
belong in the record rather than in a footnote:

- **What a p-e-originated Ticket can do is what any Ticket can do**: open PRs, push to a ticket branch, run tests,
  comment. It cannot merge, release, deploy or change configuration — those stay with the owner and with the merge
  policy (§5.2). So an adversarial p-e sender that gets past the gate can spend worker time and create GitHub-visible
  work, which is a nuisance with a real cost, not an authority escalation.
- **What the orchestrator itself can do is already what a compromised orchestrator turn can do today.** Accepting work,
  attaching Triggers and replying are the orchestrator's existing powers; p-e adds a new *text* input, not a new tool.
  The mitigation is that the sender classification and the gate are host rules (§5.3), not model judgement.

### 8.4 What this runtime does not isolate

`sandbox.enabled` is off on this runtime after #304/#309/#310, so a worker's shell runs as the operator's OS user on the
host, and per [`docs/012`](../012-federation-boundary.md) a same-UID process can reach `stateDir`. It would be
dishonest to call Option A "safe" without saying this:

- Workers still get **no** p-e identity, so the isolation gap does not create a new p-e principal.
- But a prompt-injected worker could, in principle, reach the host's local surface (state, credential store) directly
  rather than through p-e. That risk exists today, is recorded in [`docs/012`](../012-federation-boundary.md) §7, and is
  **not created or fixed by this record**. The p-e design does not depend on the sandbox being on; it simply cannot
  claim isolation the runtime does not have, and a deployment that turns the sandbox on gets stronger assurance without
  changing this design.

### 8.5 How the Writer relates to this record

| #285's writer provides | This record needs from it | This record does **not** ask of it |
| --- | --- | --- |
| One orchestrator binding, written once, idempotent across resumes and rotations | The orchestrator's `sessionId → principal` mapping, which is the anchor the p-e label is configured against | A p-e token, key or label (it must not write those — that is its non-goal) |
| Workers refused `not_an_orchestrator` | The guarantee that no worker ever appears in the file as a principal, which is D2's precondition | Anything a worker would read from the file |
| Retained entries after rotation | A way for a reader to know which `sessionId` is *current* (the live Session ids) — used by §6.2 attribution to pick the right Session when more than one orchestrator entry exists | A deletion or pruning path |
| The static refusal vocabulary | Its reason codes can be reused verbatim for the p-e Source's operator report, so an operator reads one vocabulary | A merge of the two logs |

The one place the two records touch operationally is rotation: if the orchestrator Session is rotated, the *binding*
follows automatically (#285, idempotent) but the *p-e client* must follow the binding, not the old Session. That is why
the p-e client is constructed per bound Session rather than per process, and why a rotated orchestrator with no binding
is a startup warning for the p-e Source ("p-e identity has no orchestrator Session") rather than a silent fallback.

### 8.6 Interaction with the `agentPresets` fallback

The `agentPresets`/`sessionPrincipals` fallbacks let a consumer guess a principal from a preset and cwd when no binding
exists. #285 retires them for the orchestrator and deliberately leaves worker resolution to this record. This record's
answer is **no worker resolution at all**:

| Question the fallback was answering | This record's answer |
| --- | --- |
| "Which principal is this worker?" | None. Workers have no p-e principal; they work under their Ticket's Mandate |
| "May this worker post to the board?" | No. Worker p-e access is not restricted by a preset — it is absent from the worker tool surface (D2) |
| "Can the orchestrator still be recognised on a host where the writer is off?" | Yes, as today and as #285 stage 1 allows: the fallback stays for the orchestrator until a deployment removes it (its §8.5 stages) |
| Is the fallback still needed once A is implemented? | Only for the orchestrator, and only until #285's stage 4. The worker half of the fallback has no consumer once p-e is orchestrator-only |

That is what makes the migration cheap: the fallback's worker half is dead code for p-e purposes, and the orchestrator
half is #285's to retire.

### 8.7 Peer-to-peer messages, and why they are not a second mode

An orchestrator-only p-e identity does not mean "only I may speak". It means **only the orchestrator may hold the
identity**. A message from another runtime's orchestrator (peer A → peer B) is, to peer B's Source, an inbound message
from a sender that is not human: it is classified, gated and — if an operator configures an admission row for it —
admitted as a Trigger. Nothing about peer-to-peer needs a new protocol; what it needs is the decision, made here, that
**there is no implicit peer trust**: another orchestrator's word is not this orchestrator's authority (F10).

If a future design wants peer work to be accepted without a person, that is a federation delegation question — an issuer,
a subject, a scope, constraints, an expiry and revocation freshness, none of which exist in this repository today
([`docs/012`](../012-federation-boundary.md) §1, §7 item 6). This record does not pre-empt that decision and does not
build a peer mode.

## 9. Non-goals

This record does not design, authorize or imply:

- **A worker identity of any kind** — p-e or otherwise — including per-worker bindings, keys, labels, tokens, tools,
  ops targets or mailboxes. #285 refuses them; so does this record.
- **A direct agent-to-agent channel** between the orchestrator and a worker, or between two orchestrators.
- **A federation delegation or trust adapter.** The peer question of §8.7 is named, not answered.
- **Changes to the Policy gate, the admission table, the accept modes, the Mandate, the Ticket lifecycle, the Delivery
  rules, the review workflow or the merge policy.** p-e input enters them unchanged.
- **A p-e tool in the orchestrator's tool surface.** No `orchestrator_p_e_*` tool; the reply goes through the existing
  reply path.
- **Keys, trust entries, authority-table edits in this repository, or the secure token handoff procedure** (#288 owns
  that, out of band).
- **A tamper-evident or signed audit store.** The local trail stays local and mutable by the same UID
  ([`docs/012`](../012-federation-boundary.md) §3.3); the digest in `meta` makes a record *point* at a relay message, not
  *prove* it.
- **A confidentiality classifier for replies** ([`docs/012`](../012-federation-boundary.md) §3.4, §7 item 7).
- **A GitHub-issue bridge for p-e Tickets** (mirroring a p-e task as an issue), and **a p-e mirror for GitHub Tickets**.
- **Any change to who may merge or deploy.**
- **Any code change at all.** The test matrix below is a specification for a future implementation issue, not a
  statement that it exists.

## 10. What the owner decides

The first implementation slice is the owner's to authorize. This record proposes it; it does not schedule it.

**Slice status after 2026-12-29:** the owner decided the board is never a `Source` and never creates work, so **S1, S2
and S3 are not scheduled** — S1 and S2 exist only to build the withdrawn D4/D6, and S3 (rate bounds, self-origin drop)
is only meaningful once a p-e Source admits work. S0 (pinning the envelope contract) would be valid research only if
a read-only awareness feature were ever wanted, which the owner's decision does not ask for, and S4 (orchestrator
rotation) would apply only to a p-e identity the orchestrator later holds; neither authorizes anything. See the status
note at the top and [`docs/design/agent-board-usage.md`](agent-board-usage.md) §4.

| Slice | Content | Why in this order |
| --- | --- | --- |
| **S0 — pin the envelope** | Read the relay's actual envelope, verification and replay contract; reconcile §4.2/§4.3 with it; write the mapping table as a specification (no code) | Every other slice depends on the wire facts; this record could not re-read them from this repository |
| **S1 — p-e Source, read-only** | A p-e Source that verifies, de-duplicates, and ingests Triggers into the conversation (Option C's behavior) with **no admission rule that admits a Ticket**, plus the refusal counters and health row | Proves verification, freshness, replay and classification with zero new authority; reversible by disabling the Source |
| **S2 — admitted work** | One admission row admitting an explicit request from a named human sender to a Ticket (D6), and the reply channel with the attribution block (§6.2) | The owner's requirement, delivered incrementally: one sender, one repository scope, one review of the evidence |
| **S3 — bounds and loops** | The rate window, self-origin drop, hop budget, `pe_*` counters surfaced in the panel | Only meaningful once S2 admits work |
| **S4 — orchestrator rotation** | p-e client follows the binding across rotation (§8.5) | Needs a real rotation to test |

Each slice is separately reviewable, separately revertible (disable the Source), and adds authority only in S2. The
owner's gates on each: the Source's scope root, the admitted senders, the repositories the Tickets may touch, and whether
the sandbox must be on before S2 runs in a deployment with real data.

**S0 is not an authority step and does not have to wait for the owner.** Reading the relay's envelope, verification and
replay contract and writing the reconciled mapping table is research on a document, changes no code, configuration or
authority, and can be dispatched as soon as someone can read the relay's specification. It is listed here because
every later slice needs its output, not because it needs an owner decision; S1 onwards do.

## 11. Consequences

- **Onboarding collapses to one provision per runtime** instead of one per Session (#288's remaining steps), and a new
  worker needs nothing — it inherits routing by being a Ticket's worker.
- **Work can start without a GitHub issue**, so a runtime can take a request from its federation peers or its owner
  directly. Every such ticket still lands in the Ticket/Mandate/report trail, so it is as reviewable as a GitHub one.
- **The GitHub record is no longer universal.** Some Tickets have no issue behind them. Panels, exports and audits must
  read the p-e provenance from `meta`/the Mandate basis rather than assume a GitHub URL exists. This is a real cost of
  the option and it lands on the export and the operator.
- **The orchestrator becomes the single point of admission** for p-e work: its health, its model route and its rotation
  now matter for intake availability, not only for routing quality.
- **A refusal is the normal outcome** for most unfamiliar senders and for every replayed, stale or over-rate envelope;
  the operator's view is a bounded counter per `pe_*` code, not an inbox of failed messages.
- **Two rules now have to be maintained together** — this record's §5.3 and [`docs/012`](../012-federation-boundary.md)'s
  prerequisites — because neither claims isolation the runtime does not have. A change to one that weakens the other is a
  review failure.

## 12. Test matrix (specification for the implementation slice)

Nobody has run these; they are what S2 and S3 must satisfy. "Refused" means no Ticket, no Eval and one counted signal.

| # | Case | Setup | Expected |
| --- | --- | --- | --- |
| 1 | Verified human request | Signed envelope, sender in the allowed list, admission row for p-e requests | One Trigger, one Decision, one Ticket whose Mandate basis names the p-e Source and the envelope digest; a worker turn starts |
| 2 | Bad signature | Tampered body, valid structure | `pe_unverified`; no Trigger |
| 3 | Unknown key | Signature by a key outside the configured epoch | `pe_unknown_key`; no Trigger |
| 4 | Replayed message | The same `messageId`/`nonce` delivered twice | First creates a Trigger, second is `pe_replay` with no second Trigger and no second Ticket |
| 5 | Stale envelope | `sentAt` older than the window | `pe_stale`; no Trigger |
| 6 | Future envelope | `sentAt` beyond skew | `pe_future`; no Trigger |
| 7 | Untrusted but well-formed sender | Verified, sender not in the allowed list | Gate refusal recorded; no Ticket; the orchestrator may not "decide anyway" |
| 8 | Bot/agent sender claiming a person | Envelope sender class `agent` | Sender classed non-human: no explicit-strength stop, no mention admission; treated as a bot |
| 9 | Informational relay | Verified status message, no request | Trigger reaches the orchestrator as context, no Ticket, no worker turn |
| 10 | Self-origin | A message whose author is this runtime's own label | `pe_self_origin`; no Trigger (F6) |
| 11 | Rate limit | N+1 messages in the window from one sender | `pe_rate_limited`; the over-rate messages create nothing |
| 12 | Stop from a bot | Explicit stop-shaped message from an agent sender | Refused; no stop |
| 13 | Ended-ticket message | A new message on a thread whose Ticket ended | A fresh Trigger and Decision, **never** a resume of the ended assignment (#303) |
| 14 | Answer to a closed question | p-e answer after the Ticket ended | `no_open_question`; the ended Ticket is untouched |
| 15 | Attribution at queue time | A reply queued, then the Session restarted, then delivered | The receipt carries the original `sessionId`, ticket and assignment; delivery succeeds |
| 16 | Retry keeps attribution | Transport failure, then retry | The retried reply carries the same attribution block |
| 17 | Session restart mid-ticket | Worker restarted, then a second report | Two reports, two distinct `sessionId` values, never merged |
| 18 | Cross-repo request | Sender asks for a repository outside the host scope | Host GitHub call refused; no scope widening; the Ticket reports the failure |
| 19 | Merge request over p-e | A p-e message asking to merge | No merge path: the request may produce a PR and a review request, never an approval |
| 20 | Peer request | Another orchestrator's message | Classified non-human, gated; no implicit peer authority |
| 21 | Credential hygiene | p-e client configured, worker Session started | The credential appears in no settings, health, log line, Trigger text or worker environment |
| 22 | No p-e tool | Inspect the router Session's tool surface and the worker's | No p-e tool on either; the worker's surface is `WORK_TOOLS` + its `orchestrator_*` unchanged |
| 23 | Duplicate across Sources | The same request on GitHub and p-e | Two Triggers, two Decisions recorded; the orchestrator may attach instead of duplicating (F13) |
| 24 | Relay outage | Source cannot reach the relay | Health degraded, no Triggers, no invented messages |
| 25 | Orchestrator rotation | Rotate the bound Session | The p-e client follows the binding; the old Session's replies keep their attribution; a rotation with no binding warns at startup |

## 13. Open questions

| # | Question | Options | Who decides |
| --- | --- | --- | --- |
| O1 | **Relay envelope field names and verification** | Read the relay contract in S0 and adopt it verbatim | Owner + relay maintainers |
| O2 | **Sender classification source** | (a) relay-attested `human` + configured list, (b) configured list only, (c) relay only | Owner (this record proposes (a) with (b) as the minimum) |
| O3 | **Replay retention window** | Fixed window vs relay's stated window plus margin | Implementation issue |
| O4 | **Rate limits** | Per-sender and per-thread token buckets, with the numbers chosen by the operator | Owner at S3 |
| O5 | **Whether p-e may start a Ticket in organization mode for an arbitrary repository** | Repository allowlist vs any repository inside the configured scope root | Owner at S2 (this record assumes an allowlist) |
| O6 | **What "informational only" means for a status relay from a peer** | Quote-only in reports (this record) vs a formal evidence object | Owner, possibly with the federation track |
| O7 | **Whether the orchestrator ever needs an explicit p-e action** | None (this record) vs a future tool with its own trust argument | Owner |
| O8 | **Whether the p-e Source ships disabled by default** | Disabled (proposed) vs enabled with no admission rows | Owner at S1 |
| O9 | **Whether a p-e Ticket must leave a GitHub trace** (an issue or a PR) even when the work is local | None (this record) vs an optional issue mirror | Owner |

## 14. Status and next step

**Status:** `Proposed`; S0 (relay contract pinned) is recorded in [§15](#15-s0-the-pinned-relay-contract). Design only; no implementation authorization is implied by this record or by its merge, and the
owner decides whether, when and in which order the slices of §10 are built. Review by the super-lead and dsh-lead is the
next step; each open question in §13 is theirs or the owner's to settle, and each would change §4 or §6 in a stated way
rather than silently.

## 15. S0: the pinned relay contract

This section is S0 of [§10](#10-what-the-owner-decides), executed: it reads the actual agent-board / p-e contract and
reconciles [§4.2](#42-the-trigger-translation) and [§4.3](#43-sender-verification-replay-protection-provenance-audit)
with it. It is **research and specification only**. It changes no code, adds no Source and authorizes no slice; where the
wire cannot carry a role this record gave it, §15.6 names the design change rather than inventing a mapping.

### 15.1 Where the contract was read, and whether it is the real one

| Item | Value |
| --- | --- |
| Checkout read | `/home/agent/src/dsh-plugins/packages/agent-board/` — `lib.mjs`, `index.js`, `client.mjs`, `principal.mjs`, `test/envelope.test.mjs`, `docs/DETAIL.md`, at commit `59ec634` |
| Dispatched path | `/home/mint/projects/agent-federation/dsh-plugins/packages/agent-board/` — **did not exist on the host this record was written on**; `/home/agent/src/dsh-plugins` is the checkout that does, and is the one read here |
| Check | `lib.mjs`, `client.mjs`, `principal.mjs`, `test/envelope.test.mjs` and `docs/DETAIL.md` are **byte-identical** to `agent-federation/dsh-plugins` `main` at `449ab05`; `index.js` differs only in the timer service key (`'timer'` → `'std:timer'`, #38) |
| Package | `@agent-federation/agent-board` 0.2.1, ADR-001 Phase 1 |
| Layer boundary | This repository is the **message layer**; p-e is the **relay** and the durable append-only store. The contract below is the message layer's; where it defers to p-e (record ids, integrity digest, rate limits) this section says so and does not invent the p-e side |

Three sentences that shape everything below, from the code's own documentation
(`lib.mjs` header and `docs/DETAIL.md` of `agent-board`): **"The signature in this envelope is the
authorship fact this plugin verifies; the p-e store remains the durable transport."** The `from:`/`to:` record headers
and p-e's `deposited-by:` are **transport claims**, not authorship.

### 15.2 The envelope's real fields (`agent.message/2`)

Signed fields, sealed by `sealEnvelope` and verified by `verifyEnvelope`:

| Field | Type and limits (as coded) | Meaning |
| --- | --- | --- |
| `schemaVersion` | `2` | v2 is the only format ever sealed; `1` stays readable, never emitted |
| `kind` | `'agent.message/2'` | |
| `threadId` | string, 1–128 chars, no control characters | Conversation reference; generated (UUID) when the poster omits it, inherited by a reply |
| `from.principal` | <code>&lt;federation&gt;/&lt;scope&gt;/&lt;role&gt;[/&lt;instance&gt;]</code>, ≤256, grammar in `parsePrincipal` | **The sender identity.** Phase 1 refuses instance-bearing principals |
| `from.keyId` | 16 lowercase hex = first 16 hex of the SHA-256 of the SPKI DER public key | Which key signed; checked against the key the verifier used |
| `from.sessionId` | string, 1–160 chars | Poster's DSH Session id; audit correlation, **not identity** |
| `from.uia` | optional object (`participant_id`, `identity_version_id`, `runtime_id`, `profile_ref`) | Adapter-owned; never affects trust; not emitted in Phase 1 |
| `to` | exactly one of `{principal}`, `{federation, scope, role}` (all three together — and the code's error text lists them as `federation, role, scope`), or `{broadcast: true}` | **Recipient claim**, explicit; no default, no empty, no `*` string |
| `intent` | one of `note`, `question`, `answer`, `request`, `handoff`, `ack` | |
| `body` | string, ≤8192 chars; newlines and tabs allowed, other control characters refused | The message text |
| `replyTo` | optional; <code>relay-&lt;digits&gt;</code> (≥4) | Parent record id |
| `createdAt` | ISO-8601 string, `Date.parse`-able, ≤64 chars | **Poster-asserted** time; part of the signed bytes |
| `authority` | must be exactly `{mode: 'informational', mayAct: false}` | **The message layer already enforces "p-e is informational, never authority" in the wire format** |
| `messageId` | <code>sha256:&lt;64 hex&gt;</code> = SHA-256 of the canonical JSON of the unsigned envelope | Content identity |
| `signature` | base64url Ed25519 | **Ed25519 over the canonical JSON of the sealed envelope** (all fields except `signature`) |

Canonicalisation is `stableStringify`: JSON with recursively sorted keys, `undefined` members dropped, and the signed
bytes are never re-serialised. A verifier that re-serialises with an ordinary `JSON.stringify` will not reproduce them.

The **record** wraps the envelope for p-e:

```text
@p-e/x0
to: <recipientLabel(envelope.to)>
from: <fromLabel(envelope.from)>
[parent: relay-NNNN
parent-sha256: <64 hex>]
kind: agent-message

<stableStringify(envelope)>\n
```

and p-e's `get_relay` answer wraps the record with a header before a `---` separator:

```text
provenance: <string>
deposited-by: mcp/<p-e label>
integrity-sha256: <64 hex>
---
<record bytes>
```

`integrity-sha256` is the digest of **the record bytes after `---`**, not of the JSON payload alone (the plugin checks it
strictly before replying to a parent). Record ids are allocated by p-e as <code>relay-&lt;digits&gt;</code>, monotonically increasing in
string/numeric order; the plugin's own cursors order by that id.

### 15.3 Mapping: each role §4.2/§4.3 named → the real contract

| Role the record invented | Real field(s) | Absent / malformed → what the code does | Verdict |
| --- | --- | --- | --- |
| `messageId` (identity of one message, for dedupe) | the envelope's `messageId` (content hash) **and** p-e's record id `relay-NNNN` (transport address, parent reference) | Envelope: `verifyEnvelope` returns `'messageId is missing'` or `'messageId does not match the envelope'`. Record id: allocated by p-e on append; there is no message without one | **Mapping, corrected:** two identifiers with different jobs. Dedupe keys on the **record id** (a re-delivery is the same record); content identity is the `messageId`, which also changes when a body changes |
| `sender` (`Trigger.actor` id) | `from.principal` (string form `fromLabel`) | Malformed principal → `validateV2From` throws; the envelope does not verify | **Mapping** to `from.principal`, not to `from.sessionId` and not to a p-e credential label |
| `signature` / `signatureVerified` | `signature` (Ed25519, base64url) over the canonical sealed envelope; verified with the **current** public key from the **local trust registry**, keyed by the sender's `fromLabel`, and with `from.keyId` matched to that key | `verifyEnvelope` returns a **reason string or `null`** — never throws for a bad signature: `'signature is missing'`, `'signature is invalid'`, <code>'keyId &lt;x&gt; does not match the trusted key'</code>, `'signature check failed: …'`; `verifyEnvelopeWithTrust` turns those into `{verified: false, sender, keyStatus: 'untrusted'}` | **Mapping, corrected:** verification is a **local** decision against a **local** registry. The p-e relay does not verify the envelope signature and holds no trust registry. There is no "verification `epoch`" field |
| `nonce` | **No equivalent** | — | **No equivalent.** The envelope has no nonce, no sequence number, no expiry and no issued-for field; `createdAt` is poster-asserted and unsigned-in-time |
| `sentAt` (`Trigger.at`, freshness) | `createdAt` (poster-asserted, signed) and the record id's position (`relay-NNNN`); the plugin adds its own `{lastId, at}` cursor timestamps **locally** | Is malformed `createdAt` refused? Yes at sealing and at verification (`'createdAt must be an ISO timestamp'`). Is a *stale* or *future* `createdAt` refused? **No code does that** | **No equivalent for freshness.** `createdAt` is when the poster says it wrote the message, not when the relay accepted it; `Trigger.at` can only be `createdAt`, and it cannot carry freshness |
| Relay thread id (<code>pe:&lt;relay-thread-id&gt;</code>) | `threadId` (poster-chosen, 1–128 chars, arbitrary within that) | Reply inherits the parent's `threadId`; a new post without one gets a random UUID | **Mapping** to `threadId`; <code>pe:&lt;threadId&gt;</code> is a valid local thread key. Nothing guarantees it is a UUID or that two posters mean the same thing by it |
| Recipient / "was the label addressed" (`addressed: mention` \| `direct`) | `to` (exactly one of `{principal}`, `{federation, scope, role}`, `{broadcast: true}`) plus `matchesRecipient(to, self)` | An empty or ambiguous `to` does not seal; a record whose `to` matches no live principal is skipped and its cursor advanced | **Mapping, narrowed:** "addressed to me" = `to.principal` equals my principal **or** `to.{federation, scope, role}` formats to it **or** `to.broadcast === true`. There is no `mention` vs `direct` distinction, and no "addressed the bot" flag inside a body |
| Sender class `human` (`Trigger.human`) | **No equivalent** | — | **No equivalent.** The envelope carries no author-class field; the only identity is `from.principal` (and optional, unused `from.uia`) |
| Sender's runtime label (`meta.relayLabel`, "our own label" for loop detection) | `from.principal`; p-e records <code>deposited-by: mcp/&lt;p-e label&gt;</code> in the **transport header**, which is outside the signature | The plugin does not use `deposited-by` for anything except display | **No equivalent for loop self-detection by label:** the p-e label is unsigned transport metadata. Self-origin must compare `from.principal` to **this runtime's bound principal**, not a label |
| Verification key id / epoch | `from.keyId` (16 hex of the SPKI digest); trust entries are PEM strings or `{publicKey, retired: [...]}` | `from.keyId` must equal the id of the key that verified, or `keyId … does not match the trusted key` | **Mapping, corrected:** "current vs retired" is a trust-registry concept with no epoch number; `retired` keys verify for reading only, never for new deliveries |
| Canonical digest of the verified envelope (`meta.digest`) | Envelope `messageId`; record `sha256` (`integrity-sha256`); reply link `parent-sha256` | Reply refused if `integrity-sha256` ≠ digest of the record bytes, or if the parent's sender is not signed by its current key | **Mapping, corrected:** the digest to carry forward is the **record digest** (<code>sha256:&lt;hex&gt;</code> of the record bytes), because that is what the next record's `parent-sha256` must reproduce |
| Any field the record named for an authority or intent (`intent`) | `intent` ∈ {note, question, answer, request, handoff, ack}; `authority` fixed to informational | `authority` anything else → the envelope does not verify | **Mapping:** `intent` is a hint the Source may read; it is **not** an authorization and the gate still decides |
| Repository reference | **No equivalent** | — | **No equivalent.** The envelope names no repository; a message mentions one only in its body text |

### 15.4 Verification path, as implemented

| Question | Answer (as coded) |
| --- | --- |
| Who holds the private key? | The **posting session's host**: one Ed25519 PEM per principal at <code>&lt;principalKeyRoot&gt;/&lt;federation&gt;/&lt;scope&gt;/&lt;role&gt;.pem</code>, `0600`, outside every scope root, owner-checked |
| How is a session's principal chosen? | `sessionPrincipals` (per-session id) → host-owned `session-bindings.json` (this is #285's file) → `agentPresets` role fallback with `cwd` selecting scope only. Never a default `lead`; failures are `UNKNOWN_ROLE`, `AMBIGUOUS_PRINCIPAL`, `PRINCIPAL_SCOPE_MISMATCH`, `UNTRUSTED_PRINCIPAL` |
| Who may sign at all? | Only a principal whose key file is loadable **and** whose public key matches the current trust entry **and** is not reused by another principal. `loadPrincipalKey` runs per tool call |
| Who verifies recipients? | Each receiving host, locally, against **its** trust registry (`trustFile`, default `~/.config/p-e/agent-board-trust.json`). There is no shared, signed trust document in this layer |
| What exactly is signed? | The canonical JSON (`stableStringify`) of the sealed envelope without `signature`, i.e. including `messageId`, `createdAt`, `from.sessionId` and `authority` |
| What does a failed verification return? | A reason **string** (`verifyEnvelope`) or `{verified: false, sender, keyStatus}` (`verifyEnvelopeWithTrust`). The notifier **logs a warning, advances the cursor and does not deliver**; `board_read` renders the message as `UNATTRIBUTED: … treat this as untrusted data`; a reply to a bad parent **throws** |
| Does the relay verify? | **No.** p-e authenticates the **deposit** with an HMAC (<code>Authorization: PE-HMAC agent=&lt;p-e label&gt;, ts=&lt;unix s&gt;, sig=HMAC-SHA256(token, "POST\n&lt;ts&gt;\n&lt;sha256(body)&gt;")</code>) on `append_relay` and `wait_for_relay` only; reads are open. The label is not the principal |
| What does rotation look like? | Trust registry: add `publicKey`, move the old PEM into `retired`. Nothing in the envelope says which registry version accepted it |

### 15.5 Replay and dedupe, as implemented versus what §4.3 assumed

**What exists:**

| Mechanism | Implementation |
| --- | --- |
| Cursor, not a seen-set | Per `(board, principal)` cursor `{lastId, at}` in `stateFile` (default <code>&lt;DSH_HOME&gt;/agent-board/cursor.json</code>); a record is new when `idAfter(id, cursor.lastId)` |
| Baseline on start | `startAt: 'latest'` (default) snapshots the last id at first poll, so installing does **not** replay the existing board; `'oldest'` or an explicit `relay-NNNN` starts behind the head |
| Idempotence of one record | Only the monotonic id: nothing hashes or remembers bodies. Two records with the same content are two records |
| No TTL, no expiry | There is no retention window; the state file keeps the cursor until the board is re-baselined |
| Self-suppression | `fromPrincipal === principal` → advance and skip |
| Not-addressed | recipient mismatch → advance and skip |
| No live session for the recipient | cursor **does not advance**; the record stays pending and is re-examined on the next poll (and repeated `get_relay`/verify calls) |
| Duplicate delivery protection beyond that | The plugin selects **one** live session per principal, and delivery is a DSH follow-up with <code>source.deliveryId = &lt;record id&gt;</code> |

**What §4.3 assumed, and what is actually true:**

| §4.3 assumption | Reality |
| --- | --- |
| A `nonce` in a persisted seen-set | No nonce exists; the transport has no replay window of its own |
| Freshness by `sentAt` against the relay's window | `createdAt` is poster-asserted; no component refuses an old or future one |
| "The relay's own freshness window" | Nothing in this layer has a freshness window; the cursor is monotonically forward-only, so a **re-deposited or out-of-order** record behind the cursor is never re-examined |
| Re-delivery of the same message is dropped as a duplicate | True for the same **record id** (cursor), not for a re-sealed copy: a re-posted message has a new id, a new `messageId` and is a new Trigger |
| Idempotence by `meta.digest` in the Engine | The correct key is the **record id** (`relay-NNNN`); the envelope `messageId` (content hash) detects a re-signed copy of the same content only if a Source compares it explicitly, and there is no store that does |
| A failed verification is silent | The plugin logs a warning and skips; it does not record a refusal object |

### 15.6 What this changes in the record

Each item quotes the merged text and states the corrected statement. **A role the wire cannot carry is a design change,
not a mapping**, and each such item is marked so.

1. **§4.2 row `actor`.**
   - Now: "`actor`: <code>{ source: &lt;pe key&gt;, id: &lt;relay sender id&gt; }</code> — the p-e sender's own id".
   - Corrected: **`id` is the envelope's `from.principal`** (e.g. `agent-federation/dsh-superagent-prototype/lead`), a
     scoped principal id, not a p-e credential label and not `from.sessionId`. The p-e label appears only in the unsigned
     `deposited-by:` transport header and must not be the actor id.

2. **§4.2 row `human`.** **Design change.**
   - Now: "`true` only when the relay attests a human person as the author and the sender id is in the configured person
     list".
   - Corrected: **the wire carries no author-class field.** `human` must be decided entirely locally — a configured
     principal allowlist ("these principals are persons") — or be introduced as a new signed field in a later message-layer
     change. S0 cannot map it. Until either exists, **every p-e sender is non-human** and the gate treats p-e as a bot
     sender, which makes the S2 admission row for a human sender impossible as written.

3. **§4.2 row `addressed`.** **Design change, narrowed.**
   - Now: "`direct` for a direct message to the orchestrator's label; `mention` when the envelope says the label was
     addressed".
   - Corrected: the only addressing fact is `to`. Derive `addressed` as `direct` when `to.principal` (or
     `to.{federation, scope, role}`) equals the orchestrator's principal, and separately record `to.broadcast === true`.
     There is no `mention` shape; the Source has no equivalent and the record should not claim one.

4. **§4.2 row `at` and the `meta` field list.**
   - Now: "`at`: the relay's own signed timestamp (`sentAt`)"; `meta` includes `nonce`, `sentAt`, `relayLabel`.
   - Corrected: `at` is the envelope's **`createdAt`**, which is **poster-asserted and signed but not trustworthy as a
     time of arrival**; `meta` should carry `{ recordId, messageId, threadId, fromPrincipal, keyId, createdAt,
     replyTo?, intent, recordDigest, integrityVerified }` and drop `nonce` and `sentAt` (no such fields exist).

5. **§4.2 closing paragraph (`meta.digest`).**
   - Now: "a canonical digest of the verified envelope bytes".
   - Corrected: the digest that a reply's `parent-sha256` must reproduce is the **record digest** — <code>sha256:&lt;hex&gt;</code> over the
     record bytes after p-e's `---` header — checked against p-e's `integrity-sha256`. The envelope's own `messageId` is
     the content hash and is a second, different fact.

6. **§4.3 row "Sender verification".**
   - Now: "the relay's envelope (signature/auth tag over the exact bytes, a known verification key/epoch…)".
   - Corrected: verification is **entirely local**: Ed25519 over the canonical JSON of the sealed envelope, against the
     **current** public key of the sender's principal in the *receiving* host's trust registry, with `from.keyId` matched.
     The relay authenticates the **deposit** (HMAC with a p-e label over body+timestamp) and authenticates no sender and
     no envelope. There is no "auth tag over the exact bytes" on the message. A failed verification returns a reason
     string; a Source maps those reasons to `pe_unverified` (signature mismatch), `pe_unknown_key` (sender not in the trust
     registry, or keyId mismatch) and `pe_malformed` (shape/principal/limits).

7. **§4.3 row "Replay protection".** **Design change.**
   - Now: "the envelope's `messageId`/`nonce` in a bounded, persisted seen-set … (b) a stale envelope (`sentAt` outside the
     window …)".
   - Corrected: there is **no nonce and no freshness window** on the wire. A Source must key idempotence on the **p-e
     record id** (`relay-NNNN`, monotonic), hold a persisted cursor or seen-set of record ids itself, and treat `createdAt`
     as a claim it may bound locally (rejecting implausibly old/future values is a **new local rule**, with the thresholds
     an operator decision — it is not preserved by the transport). `pe_replay` therefore means "a record id already seen",
     and `pe_future`/`pe_stale` mean "the local `createdAt` bound refused it", not "the relay refused it".

8. **§4.3 row "Local policy check" and the D5 note.** Strengthened, not contradicted: the envelope itself carries
   `authority: {mode: 'informational', mayAct: false}`, and a message layer refuses to verify anything else. The Source
   should keep that check (it is a shape check, not a trust decision) and still never treat `intent` as authorization.

9. **§7 rows F1, F3, F4 and F6, and §12 rows 2–6, 8 and 10.** Mechanical corrections:
   - F1: `pe_unknown_key` = sender absent from the trust registry **or** `from.keyId` ≠ the verifying key's id. There is no
     epoch.
   - F3: the dedupe key is the **record id**, not `messageId`/`nonce`.
   - F4: `pe_future` and `pe_stale` are local `createdAt` bounds the Source chooses; the record has no relay-provided time.
   - F6/F10: self-origin and peer classification compare `from.principal` to this runtime's **bound principal**, never to
     a p-e label.
   - §12 rows 8, 10, 20 ("sender class `agent`", "this runtime's own label", "peer request") assume a class or label the
     wire does not carry; they become "every sender is non-human" (row 8), "`from.principal` equals the bound principal"
     (row 10) and "`from.principal` is another orchestrator's principal, configured or not" (row 20).

10. **§13 open questions O1, O2 and O3.**
    - O1 (envelope field names and verification): **answered by §15.2–§15.4.** The remaining question is only the p-e
      **service** side (rate limits, `wait_for_relay` semantics, `Retry-After`), which this layer does not own.
    - O2 (sender classification source): **narrowed** — the relay attests nothing about personhood, so option (a) ("relay
      attests a human") is not available in this contract; the choice is between (b) a configured principal allowlist and
      a future signed class field.
    - O3 (replay retention window): **reworded** — there is no wire freshness window; the question becomes the Source's
      own cursor/seen-set retention and the bounds it puts on `createdAt`.

11. **The header's "Inputs not verifiable from this repository".** Now verified for the message layer: the section that
    claimed the relay protocol could not be re-read is superseded by §15, which cites the exact fields and the commit
    read. The p-e **service** contract (the store's own limits and idempotence) remains unread here and stays open.

### 15.7 What S0 does not decide

- It does not choose the local `createdAt` bounds, the seen-set size, or the rate limits (O4, O3).
- It does not add or change a wire field. Any change to `agent.message/2` (an author class, a freshness field) is a
  message-layer change in `dsh-plugins`, with its own issue, not part of this record.
- It does not read the p-e **service**: the relay's own write limits (30 writes / 10 min per label by default, with
  `Retry-After`), `append_relay`'s idempotence, `wait_for_relay` semantics and `list_relays` ordering are documented by the
  message layer but implemented elsewhere and are not verified here.

Refs #291.

**Record references:** Refs #291, #285 (merged #296), #288, #29, #303.
