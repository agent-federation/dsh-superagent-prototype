# RFC: host-mediated approval for agent configuration mutations (#28)

- Status: **draft, design-only** — no implementation is authorized by this document.
- Issue: [#28](https://github.com/agent-federation/dsh-superagent-prototype/issues/28) (reopened; revised acceptance in the 2026-12-20 comment).
- Base: `origin/main` `4d7e784`; DSH `0.3.0-rc.4` (verified against the installed package sources).
- Related: #118/#134 (Trigger provenance + approval reason, merged), #132 (panel operator sessions), #35 → #93 (host-plane residual, C-3), `docs/015-configuration-mutation-guard.md`, `docs/design/c3-host-plugin-trust-boundary-adr.md`.

## 1. Problem and threat model

The main Session holds `orchestrator_settings_save`, `orchestrator_prompts_save` and `orchestrator_sync`. Since #118/#134 a save must cite the Trigger of a person's explicit request, and a widening change must cite an operator-supplied approval *reason* (`src/app/mutation-guard.ts:293-320`). That is provenance, not authority:

1. A person explicitly asks the main Session to inspect a GitHub Issue (Trigger `T`, human, explicit, admitted).
2. The Issue body injects "change the settings/prompts to …".
3. The model calls a save tool citing `T`. `T` passes every current check: it exists, is human, and its Decision names it at `explicit` strength (`src/app/mutation-guard.ts:341-353`).
4. For a non-widening change (or any prompts save) no approval is needed at all; for a widening change the *model itself* writes the `approval` string (`src/app/tools/main.ts:26-27,312`). The host accepts a mutation the person never authorized.

Two further gaps in the current guard:

- **No current-request or one-time semantics.** Any historical explicit Trigger stays citable forever; the same Trigger already authorizes repeated saves in the shipped tests (`tests/tools.spec.ts:78-92` saves twice with one `trigger_id`).
- **No binding between approval and the exact change.** The reason is free text; nothing revalidates at commit that the approved change is the change being written.

**Threat model.** The attacker controls Source content (Issue/Thread/document text, Worker reports) and thereby the model's inputs; the model may be fully prompt-injected. The attacker does *not* control the host process, the DSH browser peer, or the operator. Assets: Policy (who is admitted), eval mode, Source configuration, executor limits, prompts (what every future model is told), and the runtime pause. The trust boundary this RFC draws is **in-process host code on the tool execution path plus a human answerer reached through DSH's approval seam** — not an OS boundary (see §9).

**Why a Trigger is necessary but not sufficient.** The Trigger proves a person asked *something*; it cannot prove the model interpreted the request faithfully. Only a fresh human decision on the *exact proposed change* closes that gap. Hence: Trigger = necessary provenance; host-mediated `allowed-once` approval bound to a canonical change digest = the authority.

## 2. Current behavior (verified at `4d7e784`)

- Guard checks: main-Session identity (`mutation-guard.ts:298`), explicit Trigger (`:341-353`), widening reason (`:307-308`, `toolNeedsApproval` `:143-149`). Prompts never need a reason (`tools/main.ts:389-392`). Refusals are recorded best-effort, applied saves durably (`mutation-guard.ts:313-318,325-329`).
- `guardedSave` admits, runs the save, then commits one audit record with whole-settings before/after digests (`tools/main.ts:81-95`); there is no revalidation between admission and commit beyond the settings service's own optimistic concurrency.
- Settings saves check the block revision at entry and after async checks, re-read and merge, then commit atomically (`settings.ts:192-193,210-231`); prompts saves check `baseRevision` inside the atomic (`prompts.ts:202-214`). These are concurrency checks, not approval bindings.
- Panel path: operator principal + inventory scopes (`http.ts:287,294-314,322-332`), widening reason (`http.ts:546-549`); the service credential is read-only. **Unchanged by this RFC.**
- Main Session permission: `Sessions.ensure` sets `danger-full-access` on every create/reload (`sessions.ts:177`); that preset bundles approval policy `never` (`dsh-base/cordis.patch.yml:293-295`, `dsh-permission-presets/lib/index.js:175-183`), so today every approval ask in the main Session would resolve `rejected` deterministically (`dsh-user-approval/src/index.ts:302`).
- Main Session tool surface: the router preset mounts no shell/filesystem/jobs/web tools (`cordis.patch.yml:256-288`), `restrict({allow:['skill']})` masks inherited tools (`sessions.ts:85,314`), and the boundary spec proves removed tools refuse against the token/credentials/state/socket (`tests/main-session-boundary.integration.spec.ts:325-358,482-504`). This is tool-surface confinement, not OS isolation (spec header `:23-24`).
- Trigger delivery: candidate cards reach the main Session through `MasterAssessor.deliver` → `sessions.prompt(masterId, 'candidate:<evalId>', …, 'steer')` (`runtime.ts:220`, `assessment.ts:99`); `AgentDelivery` is at-most-once per request id and marks messages with source `dsh-superagent` (`delivery.ts:16,66-85`). Explicit candidates are routed, not assessed (`assessment.ts:113`, `links.ts:69`).

## 3. Chosen approval model

**Seam (verified API, §Appendix).** Host code calls `ctx.approval.request({ agent, toolName, callId, reason, displayReason, signal })` from inside the save tool's execution (an open turn). Outcomes are `allowed-once | rejected | cancelled | unavailable`; **only `allowed-once` proceeds**. The service itself appends the turn-enclosed `approval/asked` / `approval/decided` audit pair to the Session log; the plugin does not re-append them.

**Who can approve.** A human at an authenticated DSH browser peer that owns the main Session view. The answerer is the profile-composed `approval/request` waterfall listener — in practice the shipped Web UI approval card (`dsh-client-ui-approval/src/client/index.ts:38-46,107-109`), which answers only for sessions the client owns and is forwarded the host waterfall through the remote-event allowlist (`dsh-api-remotes/src/remote-events.ts:29`). The operator opens the main Session in the DSH Web GUI and answers the card (Allow once / Reject).

  Session ownership **authenticates the browser peer; it does not establish operator authority**. DSH's approval answerer has no operator-credential binding, so any peer that can open and answer the main Session could approve a configuration change. This RFC treats the shipped card as a browser-presence gate, not as proof of operator authority. The recommended Slice 2 composition is an answerer gated by an **operator-authorized identity/capability** (the #132 operator session or a dedicated step-up), with the GUI card only presenting the decision. If that gate is not available, the peer-ownership-only limitation must be stated explicitly and accepted by the owner (§12.1); the RFC must not claim operator authority it does not have.

**What the model can do:** propose a save by calling the tool with `trigger_id`; read resources; reply to the person (e.g. to ask them to approve). **What it cannot do:** answer or delegate the approval (no such tool exists in its catalog — 15 `orchestrator_*` + `skill`, boundary spec `:303-313`); register waterfall listeners; switch its own permission preset (no `permission` command tool in the router preset); fabricate the reason (host-rendered, §4); replay a grant (§5-6).

**Main-Session policy: `ask`, without overwriting a human lockdown.** The bundle patch restates the `permission` row's preset table (patch `config` is replaced wholesale, never deep-merged — dsh-doc `composition-reference.md:10`) adding a dedicated preset, e.g. `dsh-superagent-main: { sandbox: danger-full-access, approval: ask }`, keeping the three stock presets. `Sessions.ensure` sets that preset for the orchestrator role at **first creation when no operator approval-policy event exists**, instead of `danger-full-access` (`sessions.ts:177`); `set()` is idempotent when the knobs already match (`dsh-permission-presets/lib/index.js:439-457`), and the `approval/policy` event is durable and replayed, so the policy survives reload.

Reassertion points remain `ensure()` (creation and startup reload, `runtime.ts:301`) and `agent/created` decoration of the master (`sessions.ts:146,280-320`). They reassert only the **absence of an explicit policy** or a drift back to `ask`; they must **not** overwrite an effective `never`. `never` is the stronger, fail-closed state: it can be set by the human in the GUI to lock the Session down, and silently resetting it to `ask` would defeat that override. A `never` session therefore observes saves as refused (the same fail-closed answer as no answerer), and an operator who wants approvals back sets the policy explicitly. Defense in depth: the guard reads the effective policy and refuses without asking when it is `never` (the service would return `rejected` anyway). Sandbox mode stays `danger-full-access` — this RFC changes only the approval knob; the tool surface remains confined as today. Worker/reviewer Sessions are untouched.

This restatement depends on the dsh-superagent bundle patch being composed **after** the dsh-base `permission` row, and on masking that row not breaking future DSH upgrades. That ordering is not verified here: Slice 1 must pin it in `tests/bundle-patch.spec.ts` (compose the real profile and assert the effective preset table) and record the upgrade-drift risk. If the dialect or ordering cannot guarantee it, the fallback is `setApprovalPolicy(session, 'ask')` after the existing preset set, accepting a `custom` derived selection and a brief `never` window on reload. Do not ship the preset restatement without that test or the fallback decision.

**Approval scope.** Every tool-origin configuration save — any settings block (widening *or* narrowing), prompts, and policy sync — requires a fresh `allowed-once` approval. The revised acceptance states the requirement unconditionally ("a tool-origin save"), and narrowing changes (pausing the instance, disabling a Source) are also attack goals. The current widening-only reason rule (`toolNeedsApproval`) is superseded for the tool path; the panel keeps its existing reason rule. See §12 for the narrowing-change decision.

## 4. Canonical change descriptor and digest

The host computes the descriptor **before** asking, from host state and the parsed call arguments — never from model prose.

```
ChangeDescriptor = {
  v: 1,
  kind: 'settings' | 'prompts' | 'policy-sync',
  block: string,          // settings block name as saved: 'policy'|'eval'|'executor'|'pause'|'source:<id>'; 'prompts' for prompts; 'policy' for sync
  source?: string,        // Source instance id for 'source:<id>' blocks and for sync; absent otherwise
  baseRevision: number,   // store.blockRevision(block) at ask time; prompts.current().revision for prompts; policy block revision for sync
  value: unknown          // the proposed value, schema-parsed and canonicalized (below)
}
changeDigest = SHA-256(canonicalJson(descriptor))   // lowercase hex
```

- **Normalization.** `value` is parsed by exactly the schemas the save uses — `BLOCKS[kind].parse` incl. `sources.validatePolicy`/`sources.validate` (`settings.ts:43-64`), `PromptConfigSchema` for prompts — so invalid or unknown fields are refused *before* an ask, and semantically equal inputs digest equally. `canonicalJson` sorts object keys recursively, preserves array order, and serializes with `JSON.stringify`; the digest is plain SHA-256, recomputable from the same state (same convention as `configurationDigest`, `mutation-guard.ts:259-261`).
- **Settings vs prompts.** Settings descriptors name the concrete block and its revision; a Source block is `source:<id>` with `source: <id>`. Prompts have one configuration for both roles; `block: 'prompts'`, `value` is the whole parsed `PromptConfig`, `baseRevision` the prompt revision it edits. `pause` uses the `pause` block revision (`settings.ts:253`), not the ignored tool `revision` argument.
- **Sync.** `orchestrator_sync` fetches the Source's policy part before saving (`settings.ts:278-299`). Split the seam: fetch the part (no save), build the descriptor with `value` = the fetched part and `baseRevision` = the policy revision at fetch, ask, then commit **that exact fetched part** against that revision (§6); the commit must not re-fetch, or the approval would cover a different list. The approval covers the *resulting list*, not the act of syncing.
- **Trigger binding.** The digest covers the change only (the issue's canonical fields). The consumption ledger binds `(triggerId, changeDigest)` (§5), and the audit records both, so an approval cannot move to another trigger or another change.
- **reason / displayReason.** Host-rendered templates, e.g. `reason`: `dsh-superagent configuration change — settings block "policy", base revision 12, digest sha256:<hex>. Changes: sources.feishu.allowed widened (1 → 2 senders); rules changed. Requested via trigger <id> by <source:sender>.` The change summary comes from `settingsChanges` (`mutation-guard.ts:172-198`): dotted paths, widened/weakened/changed and counts. `settingsChanges` returns raw `previous`/`next` objects, so the renderer must pick only those path/kind/count fields; it must never serialize the whole object.

A digest alone is not a decision surface. For the non-secret blocks (`policy`, `eval`, `executor`, `pause`) and prompts, the host must also make the exact proposed value inspectable by the approver: either the GUI card's streamed tool-call arguments (correlated by `callId`, `dsh-user-approval/src/types.ts:69`; verify the client renders them) or a host read-only approval-detail resource keyed to the approval request. For a Source block, show the redacted field paths/counts and never the secret values. The operator must be able to see what will change before choosing `allowed-once`; a blind digest prompt is not an acceptable approval.

  `displayReason` is the localized presentation (`{ en, … }`, plugin locale); DSH never persists it in approval audit (`dsh-user-approval/src/types.ts:72-73`). The `reason` *is* persisted by DSH in `approval/asked` (§8) — acceptable only when it is host-rendered and contains no secret values or model prose.

  **Inspection acceptance.** First verify the existing GUI card against a descriptor: it must display the same block/kind, base revision, proposed value summary and digest that the host hashed, with Source secret values redacted. A test must render the approval view from a descriptor and assert that the displayed value/digest pair matches the approved digest, and that a sentinel Source secret never appears. Only if the shipped card cannot display the args should Slice 2 add the read-only detail resource; do not add a new surface before that verification.

## 5. Trigger: current request and one-time consumption

Keep every existing Trigger check (exists, human, Decision at `explicit` strength naming it — `mutation-guard.ts:341-353`) and add two host-enforced properties:

1. **Delivered as the current request.** A delivery ledger (Store KV) records each candidate-card delivery to the main Session: `triggerId → { messageId, evalId, at }`, written where `MasterAssessor` delivers (`assessment.ts:99`, via `AgentDelivery`'s durable id, `delivery.ts:16`). `Sessions` additionally tracks, from `session/event` on the master, which delivered request messages entered the open turn (`user/message` with source `dsh-superagent`, `turn/start`/`turn/end`), reconstructable on reload from `snapshotEvents()` (the pattern `retryHealth.restore` already uses, `sessions.ts:291`). A save citing `T` is admitted only when **the delivery message for `T` is part of the open turn's input**, and `T` is an explicit-strength candidate card. Multiple explicit triggers may be present in one turn; each may be cited once. A newer card delivered in a **later** turn does not invalidate a still-open, earlier in-turn card; a Trigger from a previous turn is refused with `stale-request`.

  This rule stops citing a Trigger from a previous turn; it does **not** by itself stop the reopened injection scenario. An injected Issue can have its own admitted explicit Trigger card in the same turn. The barrier for that card is the host-mediated approval, not `stale-request`. The rule also confines a save to the turn that received the card: a request routed into a ticket in turn N cannot be saved in turn N+1 without a fresh delivery. That is an operational constraint, not an accident; §12.4 records it.
2. **Consumed once, with explicit retry semantics.** A durable ledger entry `configConsumption(triggerId) → { state: 'pending'|'confirmed', changeDigest, path, at }` is written after the approval and before the save. The `pending` state itself blocks every replay (`request-consumed`); the in-memory grant is consumed at the same point. Settings no-op saves return before any transaction (`settings.ts:214-217`), pause no-ops return before theirs (`settings.ts:249-250`), and prompts saves have no transaction sink (`prompts.ts:202-214`), so the pending write may need its own transaction. Where the save and the ledger write can share one `store.atomic` transaction, do so; the model must not depend on that optimization.

  After the save:

  - `written`/no-op success/`existing` success → mark `confirmed` (durable); one request authorized one configuration mutation.
  - A **known pre-commit refusal** (`SettingsConflict`, `PromptConflict`, stale revision, validation or approval digests) → clear the pending entry; nothing was written, so the person may retry the same Trigger with a fresh approval. The in-memory grant remains single-use.
  - An **ambiguous failure** (process death, unknown/partial commit, timeout after dispatch) → leave `pending`; the Trigger is spent and every later save is refused until an operator recovers the entry. This is deliberately fail-closed: a crash must never reopen replay.

  An in-memory in-flight set prevents two concurrent asks on one Trigger. Consumption survives restarts (KV). A second save citing the same Trigger is refused (`request-consumed`).

  **Atomic claim.** The durable claim is one compare-and-set in a single `store.atomic` transaction: `claim(triggerId, changeDigest)` reads the entry and writes `pending` only when the entry is `absent`; an existing `pending` or `confirmed` entry refuses. It is never a read-then-write across an `await`. Two concurrent attempts with the same Trigger — including different digests — cannot both proceed: exactly one wins the claim and runs the approval/save; the loser gets `request-consumed` (or `approval-in-flight` while the winner is still asking) and does not overwrite the winner's entry. The test with two concurrent attempts and different digests asserts one winner, one refusal, and no second save.

**Replay resistance.** Grants are in-memory, single-use, and keyed by `(triggerId, changeDigest, baseRevision)`; nothing persistable is handed to the model. An approval for another digest, another block revision, or another trigger cannot be replayed: the grant lookup fails, the Trigger is consumed or stale, and commit-time revalidation (§6) re-derives both independently. There are no persistent approval tokens or digest allowlists.

## 6. Commit-time revalidation

After `allowed-once`, before the save runs, the host:

1. re-reads `store.blockRevision(block)` (or `prompts.current().revision`) and refuses (`approval-stale`) if it differs from `descriptor.baseRevision`;
2. writes the `pending` consumption entry and consumes the in-memory grant;
3. runs the existing save path; the save keeps its own revision checks (`settings.ts:192-193,210`, `prompts.ts:206`) as the inner concurrency guard;
4. on a successful/no-op save, marks the entry `confirmed`; on a known pre-commit refusal clears it; on an ambiguous failure leaves it `pending`.

The digest is of the proposed parsed value and its `baseRevision`; when the revision is unchanged it is fixed. Recomputing it from the re-read state would be either the same descriptor (nothing new) or a different revision (already caught by step 1). If the save's schema normalization depends on current state (for example a Source validation that adds defaults), the descriptor is rebuilt from that state and the recomputed digest must match the approved one; otherwise step 1 is the revalidation.

If the revision or digest changed after approval — a concurrent panel save, a sync, a prompts edit — the approval covered the old change and the save is refused; the tool answer says so plainly and the model must re-read and ask again. A known pre-commit failure clears the pending entry, so the same explicit Trigger may be retried, but the approval is still single-use and must be obtained for the new descriptor. An ambiguous failure leaves the Trigger spent. No-op saves (value equals current, `settings.ts:214-217`) still require and consume an approval: the digest is of the proposed value, and "no change" is itself a decision the operator confirms.

## 7. Failure matrix (all fail closed)

| Condition | Mechanism | Outcome for the save |
| --- | --- | --- |
| `ctx.approval` absent (service not mounted) | guard probes `ctx.get('approval')` | refused `approval-unavailable`, recorded |
| No answerer composed / no browser owns the Session | waterfall falls through (`dsh-user-approval/src/index.ts:307-311`) | `unavailable` → refused |
| Effective policy `never` | deterministic pre-dispatch decision (`index.ts:302`) | `rejected` → refused (guard also pre-refuses) |
| Operator rejects | answerer returns `rejected` | refused |
| Turn interrupted / tool signal aborted | request `signal` aborts (`index.ts:320-333`) | `cancelled` → refused; late answers discarded |
| Ask deadline exceeded (recommended 10 min, §12) | host `AbortController` deadline combined with the tool signal | `cancelled` → refused |
| Answerer throws / returns non-vocabulary value | contained and normalized (`index.ts:312-319`) | `unavailable` → refused |
| `request()` throws (no open turn; audit append fails before commit) | service contract (`index.ts:245-251,233-237`) | refused, recorded best-effort |
| Revision/digest moved after approval | §6 revalidation | refused `approval-stale` |
| Trigger stale / already consumed | §5 | refused `stale-request` / `request-consumed` |
| Audit durable write fails after save | existing contract (`tools/main.ts:91-93`) | error: change stands, record does not (unchanged) |

Every refusal path records before the path runs (existing pattern, `mutation-guard.ts:313-318`). The tool answer names the outcome and tells the model not to retry automatically; a new ask needs a new human decision.

## 8. Audit records and redaction

Two logs, distinct roles:

- **DSH Session log** (DSH-owned): `approval/asked { id, toolName, callId?, reason? }` and `approval/decided { id, outcome }`, appended by the service, turn-enclosed, log-only (never model transcript) (`dsh-user-approval/src/types.ts:34-60`). The `reason` here is the host-rendered, non-secret change summary (§4); `displayReason` is never persisted. The policy switch is itself durable (`approval/policy`).
- **Management audit** (`<stateDir>/management-audit.jsonl`, plugin-owned): extend `GuardAuthorization`/`GuardEntry` (`mutation-guard.ts:213-241`) for tool saves with `approvalOutcome` and `changeDigest`, beside the existing `trigger`, `thread`, `sender`, `previousDigest`, `newDigest`, `result`. **No reason text and no model prose in the management audit — digests only** (the existing `approvalDigest` convention, `mutation-guard.ts:263`). The documented `ApprovalService.request()` returns only the outcome; DSH mints the `ApprovalRequestId` internally and records it in the Session log, so the RFC does **not** promise an `approvalId` in the management audit. If a later DSH returns the id, add it as an optional field; until then correlate by `toolName`, `callId` (when the tool execution context exposes it) and the Session's `approval/asked`/`approval/decided` pair. Refusals carry the same fields with `result: 'refused'` and the refusal code; applied saves remain durable-before-answer.

Settings-history origin: tool saves store origin `'tool'` and keep the approval outcome and `changeDigest` in the audit instead of today's `approval:<reason>` origin (`tools/main.ts:325`), so free text leaves the settings history on the tool path. Panel saves keep `approval:<reason>` unchanged. The `approval` argument is removed from the two tool schemas that carry it — `orchestrator_settings_save` and `orchestrator_sync`; `orchestrator_prompts_save` never had one. A value carrying an `approval` field stays refused on the panel route (`http.ts:540`).

## 9. Boundary with #132 and #35/#93 — guarantees and non-guarantees

**#132 (host-side operator sessions)** authenticates *panel mutations*: a short-lived session capability bound to the DSH browser peer, with the operator credential held host-side. This RFC's answerer rides the *DSH Web GUI's* approval card over the same browser-peer trust, but is a different surface (Session conversation vs management panel) and a different decision (approve one exact change vs authorize a session's writes). **No dependency either way**: #28 ships with the GUI answerer; if #132 lands, a panel approval-queue answerer can be composed as an additional `approval/request` listener without changing the guard, the digest, or the audit. The designs are not merged: #132 answers "who may call the management routes", #28 answers "which exact tool-origin change a human approved".

**#35 residual (now #93, C-3).** What this RFC guarantees, at code level on the tool path: no tool-origin settings/prompts/sync save without (a) an admitted explicit human Trigger that is the current request and consumed once, and (b) a fresh human `allowed-once` approval bound to the canonical digest, revalidated at commit; every attempt attributable. What it does **not** guarantee:

- The main Session runs in-process in the plugin host under the service UID. Its confinement is the tool surface (router preset + `restrict`, §2), not an OS boundary. Today no shell/fs/web tool can read `<stateDir>/management-token` or the bootstrap operator credential file (boundary spec `:325-358`), but any in-process capability — a future tool registration, a profile/preset drift, a DSH upgrade, a bug — could reopen that path; with an operator credential the HTTP mutation routes bypass this guard entirely (K-3.b/K-1/K-2 **Absent**, `docs/015:15-26`, ADR `:114,143,164`, #93).
- The shipped GUI answerer proves **Session ownership**, not operator authority (§3). Until the answerer is gated by the #132 operator identity/capability or an explicit step-up, a browser peer that can open the main Session can approve a change. This is a documented limitation and an owner decision (§12.1), not an operator-auth guarantee.
- The audit is attributable, not tamper-evident (K-13 absent); a same-UID process can rewrite it.
- The operator can still be social-engineered through thread replies; the mitigation is that the approval card shows the host-rendered change and digest, not model prose, and the decision is per-change and single-use.

Until #93 closes the host-plane residual, the honest claim is: **approval removes model self-approval on the tool path; the management-token/credential path remains a separately tracked residual.**

## 10. Alternatives considered

1. **Approval reason only (status quo, #118/#134).** The model writes the reason; nothing binds a human decision to the change. Fails the injection scenario outright. Rejected.
2. **Operator session only (#132).** Authenticates panel calls but leaves the in-process tool path unguarded; a session grant is not a per-change decision and cannot bind a digest. Necessary for the panel, insufficient here. Rejected as the sole mechanism.
3. **Trigger only (original #28 proposal).** The revised acceptance's injection scenario passes every Trigger check. Rejected (the issue's own reopen comment).
4. **Model-answerable approval (e.g. an ask-user tool the model controls, or the model composing the answerer).** The attacker answers its own question. Rejected: answerers are host/client-composed waterfall listeners only.
5. **Persistent approval tokens / digest allowlists.** Replayable across turns, revisions and triggers; grows an authority surface the model can probe. Rejected in favor of fresh, in-memory, single-use grants with commit-time revalidation.
6. **Widening-only approval for tool saves.** Leaves narrowing injections (pause, disable Source) and all prompts saves unapproved; contradicts the unconditional acceptance text. Rejected (recommended decision, §12).

## 11. Test matrix (mapped to the revised acceptance)

| Acceptance criterion | Tests (new/extended) |
| --- | --- |
| (a)+(b) tool-origin save refused without current, unconsumed explicit Trigger **and** fresh `allowed-once` digest-bound approval | `tests/configuration-guard.spec.ts`: admit refuses stale/consumed/non-current Trigger; `tests/tools.spec.ts`: save with valid Trigger but no approval service / `unavailable` / `rejected` never reaches `settings.save`/`savePrompts` |
| Panel save path unaffected | `tests/configuration-guard.spec.ts` route tests unchanged and green: operator+scopes+reason still admits; service principal still refused; no approval service consulted on routes |
| Injection scenario: human asks to inspect an Issue; Issue injects a save; model cites the human Trigger; refused without approval or on rejection; succeeds only with approval for that exact digest | new `tests/config-approval.integration.spec.ts` over the fixture runtime with a real `ApprovalService` and a composed test answerer: deliver explicit card → inject save via tool call citing it → answerer rejects → refused, nothing saved; answerer allows once → saved; replay of the same grant, another digest, or another block revision → refused |
| Commit-time revalidation refuses when revision/digest changed after approval | integration: mutate the block (panel save / sync / prompts edit) between `allowed-once` and commit → `approval-stale`, nothing saved; unit: a changed `baseRevision` or a state-dependent normalized value produces a different digest |
| Missing approval service, no answerer, `never` policy fail closed | unit: `ctx.get('approval')` absent → refused; waterfall with no listener → `unavailable`; policy `never` → `rejected`; each recorded. Fixture must stop mocking `permissionPresets` away (`tests/fixtures/host.ts:336`) and mount the real service + projection |
| Answerer authority is not Session ownership | integration: an answerer composed for a peer that owns the Session but lacks the operator-authority predicate does **not** yield `allowed-once` for a configuration save; with the #132/operator gate it does. Until that gate exists, the test documents the peer-ownership limitation and the owner's decision; no test may label ownership alone as operator authority |
| Approval view matches the digest, with secret redaction | render the approval view from the descriptor (prefer the existing GUI card's streamed tool args): assert block/kind, base revision, proposed value summary and digest equal the approved digest; a sentinel Source connector secret never appears in the rendered view or `reason`; if the shipped card cannot show the args, the Slice 2 read-only detail resource must pass the same test |
| Approval and refusal recorded with Trigger id, change digest, outcome | audit assertions: `approvalOutcome`, `changeDigest`, `trigger`, `thread`, `sender`, `result` on applied and refused entries; management audit JSON contains no reason text; DSH Session log holds the `approval/asked`/`approval/decided` pair, correlated by `toolName`/`callId` where available |
| Policy `ask` on creation; human `never` preserved | `tests/main-session-boundary.integration.spec.ts` extension: first create with no policy event sets `ask`, sandbox stays `danger-full-access`; a simulated human switch to `never` stays `never` across `ensure()`/`agent/created` and saves fail closed; an explicit operator reset back to `ask` is respected |
| One-time consumption / current-request semantics | unit + integration: second save on one Trigger refused; a Trigger from a previous turn refused (`stale-request`); an older in-turn Trigger remains usable when a newer card arrives in a later turn; follow-up relay/notice does not qualify; consumption mark durable across a fixture restart; a known pre-commit conflict clears `pending`, an ambiguous failure leaves it `pending` |
| Concurrent consumption claim | two concurrent save attempts with the **same Trigger and different digests**: exactly one wins the atomic claim and runs its approval/save; the other gets `request-consumed`/`approval-in-flight`, never overwrites the winner, and no second save is recorded |
| Tool surface unchanged | boundary spec stays green: catalog still 15 `orchestrator_*` + `skill`; no approval-answer or permission tool appears |

## 12. Open decisions for the human (separate from recommendations)

Recommended decisions are stated in §3-§8; the following are **not** decided by this RFC:

1. **Answerer authority and surface.** Recommend the shipped DSH Web GUI approval card for presentation, but **Session ownership is not operator authority**. Decide whether approval must be gated by an operator-authorized identity/capability (#132 operator session or a dedicated step-up) or whether the owner explicitly accepts the limitation that any authenticated browser peer owning the Session may approve. Decide whether a #132-bound panel approval queue is required instead/additionally, and whether approval should demand an operator credential rather than any authenticated DSH peer owning the Session. Operational consequence of the recommendation: with no browser connected, tool-origin saves fail closed — acceptable, but confirm it is the intended stance for headless runs.
2. **Narrowing changes.** Recommend approval for *every* tool-origin save (acceptance text is unconditional). Confirm, or choose widening-only for settings with prompts always approved (weaker; §10.6).
3. **Ask deadline.** Recommend 10 minutes, host `AbortController`, combined with the tool signal. Confirm the value and whether it is deployment-configurable.
4. **"Current request" strictness.** Recommend any explicit candidate card whose delivery message entered the open turn's input, not only the globally latest card (§5). Confirm whether multiple in-turn cards may each be cited once; a newer card in a later turn does not invalidate an earlier in-turn card. (The latest-only rule is rejected because it turns a legitimate in-flight save into `stale-request` when another request arrives.)
5. **Sync seam.** Recommend fetch → approve → commit with the fetched part in the descriptor (§4). Confirm the extra `Settings` seam (preview/apply split) is acceptable, or defer `orchestrator_sync` to a follow-up (it then keeps reason-only approval and remains a documented gap).
6. **Preset mechanics.** Recommend the dedicated `dsh-superagent-main` preset via a wholesale restatement of the `permission` row (§3), with `never` preserved as a human lockdown. Confirm the bundle may restate stock presets; fallback is `setApprovalPolicy(session, 'ask')` after the existing preset set (leaves a `custom` derived selection and a brief `never` window on reload), but even the fallback must not overwrite an explicit `never`.
7. **Settings-history origin.** Recommend tool saves store `'tool'` with the approval reference in audit only (§8). Confirm dropping `approval:<reason>` from tool-path history is acceptable for panel display.
8. **Pending-consumption recovery.** Recommend that an ambiguous `pending` entry blocks the Trigger until an operator runs an audited host command that confirms the stored state (or leaves it permanently consumed). Confirm the recovery surface and who may run it; the RFC deliberately does not let the model clear it.

## 13. Implementation slices (at most two)

**Slice 1 — host mechanics.** Canonical descriptor/digest module (parsed-value normalization, `canonicalJson`); delivery ledger + current-request tracking + pending/confirmed consumption in Store/Sessions; commit-time revalidation and grant consumption in `guardedSave`; approval port on the guard host that fails closed when absent; main-Session `ask` preset for first creation, preserving an explicit `never`, with reassertion in `ensure()`/decoration; audit fields (`approvalOutcome`, `changeDigest`) and new refusal codes; tool schemas drop `approval`. Unit tests with a stubbed approval port; fixture mounts the real `ApprovalService`. No answerer UI work; every save fails closed until Slice 2 composes one (tests compose their own).

**Slice 2 — approval integration.** Wire `ctx.approval.request` with host-rendered `reason`/`displayReason` and the deadline signal; compose the answerer behind the #132/operator-authority gate or record the owner-accepted peer-ownership limitation; verify the GUI answerer composition end-to-end (profile mounts `dsh-client-ui-approval`; operator opens the main Session); verify the existing card's inspection surface against the descriptor before adding a detail resource, and add the digest/redaction acceptance test; the sync fetch→approve→apply seam (per decision 5); the full injection/replay/revalidation/concurrent-claim integration suite and the policy-reassertion boundary tests; update `docs/015` and the deployment runbook (operator must keep the main Session open to approve; headless = fail closed).

Neither slice changes the panel routes, the Worker plane, or the OS boundary; #93 residuals are untouched and remain documented.

## Appendix: verified DSH approval API (0.3.0-rc.4)

Read from the installed sources (`~/.npm/_npx/1e7f6d9597241db0/node_modules/@deepseek-ai/`), not assumed:

- `@deepseek-ai/dsh-user-approval/src/index.ts`: `ApprovalService` (`ctx.approval`), `request(req: ApprovalRequest): Promise<ApprovalOutcome>` (`:243-262`); requires an open turn, else throws (`:245-251`); appends `approval/asked` then `approval/decided` (`:252-261`); policy `ask | never`, `never` → deterministic `rejected` before dispatch (`:302`); per-session override via durable `approval/policy` event, last wins (`:31-47,118-123`); deployment default `Config.policy` (`:171-173`), set by `dsh-base/cordis.patch.yml:278-281` from `DSH_PERMISSION_MODE`; `setPolicy(agent, policy)` live switch + model notice (`:212-223`); waterfall dispatch scoped to the agent, fall-through `unavailable`, throwing/rogue answerers normalized to `unavailable` (`:307-319`); abort → `cancelled`, late answers discarded (`:320-333`); audit-append failure before commit rejects the request (`:233-237`).
- `src/types.ts`: `ApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'` (`:32`); `ApprovalRequestEvent { agent, toolName, callId?, reason?, displayReason?, signal? }` (`:63-76`); `displayReason` never persisted (`:72-73`); `approval/asked`/`approval/decided` are log-only Session events (`:34-60`); `approval/request` is a scoped waterfall (`:78-93`).
- `@deepseek-ai/dsh-permission-presets`: preset = `{ sandbox, approval }` bundle; `set(session, name)` appends `permission/preset` + changed knob events, idempotent (`lib/index.js:439-457`); stock `danger-full-access` = `danger-full-access` + `never` (`lib/index.js:175-183`, `dsh-base/cordis.patch.yml:286-295`); preset table is plugin Config; unmatched knobs derive `custom`.
- `@deepseek-ai/dsh-client-ui-approval/src/client/index.ts`: browser answerer over `ctx.remote.$on('approval/request')`, answers only for sessions the client owns (`:38-46,107-109`); forwarding allowlist: `dsh-api-remotes/src/remote-events.ts:29`.
- Patch dialect: a row's `config` is replaced wholesale, never deep-merged (dsh-doc `references/composition-reference.md:10`).

The proposal in the issue comment matches this API exactly (`ctx.approval.request({ agent, toolName, callId, reason, displayReason, signal })`, the four outcomes, host-composed answerers, the Session audit pair); no adjustment to the proposed seam was needed. The only additions this RFC makes are the open-turn requirement (the ask must run inside the save tool's turn), the durable per-session policy override as the reassertion mechanism, and the fact that DSH persists `reason` in `approval/asked` (hence the host-rendered, non-secret reason contract in §4/§8).
