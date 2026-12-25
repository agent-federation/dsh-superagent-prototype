# 019 Reviewer identity, the portable reviewer dossier and revival

**Type:** Design record. **Status:** `Documented intent`. Nothing in this record is implemented: there is no
`reviewerId` anywhere in the code, no dossier reader or writer, no conformance runner and no reviewer-level read. The
review record keeps its exact shape, and this record changes no `ReviewJob`, `ReviewResult` or `ReviewRecord` field. The
capability that exists today — an independent, head-pinned, engine-scoped, advisory review — is
[016 Reviewer workflow](016-reviewer-workflow.md) and stays exactly as it is.

This record separates the *durable reviewer participant* from the *replaceable review engine*, the *runtime instance*
that executes one review and the *authority* that a review never carries. It defines the portable reviewer dossier, the
conformance condition that lets one reviewer survive an engine or model change, the revival and multi-active rules, and
what is still missing before a reviewer could be called zygote-compatible
([dormant presence and revival note](https://github.com/agent-federation/dsh-superagent-prototype/blob/main/docs/design/dormant-presence-and-revival.md) uses the same restraint for a participant).

**Source:** [agent-federation/dsh-superagent-prototype#220](https://github.com/agent-federation/dsh-superagent-prototype/issues/220),
with the owner's lead decisions in the issue thread. The lead decisions this record follows:

- a reviewer is a durable participant, not an engine; the exact engine fingerprint stays on every review record and
  remains the reproducibility key; `reviewerId` is a separate, issuer-scoped subject that may span engine lines;
- there is no global reviewer UUID: an id is issued by a named issuer, stable within it, with explicit rotation and a
  representable revocation, and the dossier is the artifact that names both;
- an engine upgrade is not a participant upgrade by itself: the same reviewer across a changed engine or model needs the
  dossier's conformance condition to pass, and a failed or absent result is a new reviewer version, never a silent
  continuation;
- state is portable; authority and secrets are not;
- engine-scoped reads stay exact, and a reviewer-level read is a design proposal that never presents several runs as one;
- multi-active is allowed while reviews stay idempotent by `(repository, PR, head, engineFingerprint)`, and a
  lease/fencing token is a condition on mutable, exclusive calibration state — not an implementation.

**Bounds (the issue's own non-goals, restated so a later reader does not mistake this record for a grant):**

- no implementation, API, schema, migration or runtime change; no `ReviewResult` or `ReviewRecord` change;
- no authority grant, delegation protocol, habitat or survival-budget design, and no change to UIA-CORE-001 or
  UIA-CORE-003;
- no claim that the current reviewer is a zygote, or that a zygote is needed for a review to be useful;
- a reviewer-level read is a proposal; the exact engine-scoped read remains the source of truth.

**Inputs read for this record:** #220 and its thread (lead decisions), #188, #198, #147, #216, #221, #223; this
repository's [016 Reviewer workflow](016-reviewer-workflow.md), [017 Prompt packs](017-prompt-packs.md),
[012 Federation boundary](012-federation-boundary.md), the [federation capability page](https://github.com/agent-federation/dsh-superagent-prototype/blob/main/docs/features/federation.md) "What is
missing" table, [the dormant presence and revival note](https://github.com/agent-federation/dsh-superagent-prototype/blob/main/docs/design/dormant-presence-and-revival.md), and the code that fixes
the current identity: `src/review/contracts.ts` (`reviewEngineFingerprint`, `reviewJobKey`), `src/review/records.ts`,
`src/review/service.ts`, `src/review/view.ts` and `src/review/engines/configure.ts`.

**Inputs not accessible to this write-up:** UIA `docs/CORE-001.md`, UIA `STATUS.md` and any CORE-003 text live outside
this repository and were not re-read here. Where this record relies on them, it relies on what this repository already
records: 012 has no UIA identity or lineage, and the owner states that `uia/STATUS.md` is NOT_READY with CORE-003
unimplemented (the [dormant presence note](https://github.com/agent-federation/dsh-superagent-prototype/blob/main/docs/design/dormant-presence-and-revival.md) header records the same limitation).
Any clause of those documents that this record contradicts must win over this record.

## 0. Conclusion first

1. **Four layers currently collapse into one.** Today a review is identified by its repository, pull request, base and
   head commits and an engine fingerprint. The fingerprint is the whole reproducibility key, and it is a hash of the
   engine name, the optional engine version, the finder and skeptic models and the reasoning effort
   (`reviewEngineFingerprint` in `src/review/contracts.ts`). It answers "what produced this judgment" exactly. It does
   not answer "who judged", because the same model pair can run under a different engine and the same engine can run
   under a different reviewer.
2. **The reviewer participant belongs above the engine.** A reviewer is a durable, issuer-scoped subject — a named
   review posture with a scope, a policy lineage, a prompt pack, an evaluation corpus and a conformance history. The
   engine (Guardian or PR-Agent, at a version, with a model) is how that reviewer happens to be executing now. Swapping
   the executor is a migration, not a new participant.
3. **Behaviour does not travel with identity.** An identity that survives an engine change while its judgments change
   would be a name, not a reviewer. The dossier therefore carries an evaluation corpus, a conformance threshold and the
   results that were recorded against exact engine fingerprints; the reviewer is "the same" across a change only when the
   threshold passes. Otherwise it becomes a new reviewer version.
4. **State is portable; authority and secrets are not — and neither is behaviour automatically.** The dossier carries
   references, never credentials; it grants nothing that a review does not already have (a review is advisory, always);
   it does not checkpoint model weights or mutable calibration state.
5. **Today the reviewer is not a zygote and does not need to be one for a useful review.** The review path is useful
   because of *independence from the author*, head pinning and an exact record. Durable participant identity is an
   additive layer whose value is continuity of evidence over engine churn and, later, portability. Section 13 lists the
   concrete gaps.

## 1. Four layers, one review record

| Layer | Identity | Example | Portable? | Where it lives today |
| --- | --- | --- | --- | --- |
| Reviewer participant | issuer-scoped `reviewerId` + reviewer version; policy lineage | `reviewer:acme/security@2` issued by `issuer:dsh-superagent/acme` | Yes, through the dossier (§4) | Absent |
| Review policy / prompt pack | content digest + version | the reviewer prompt and review rules, a pack with its `content_digest` (`sha256:…`) | Yes, as an artifact | Partly: prompt text in code and deployment settings, no content digest on a review |
| Review engine / toolchain | `engine` + optional `engineVersion` + models + reasoning effort | `pr-agent@0.51.0` with finder/skeptic `deepseek-v4.1`, or `guardian` unversioned | Replaceable; described by compatibility metadata in the dossier | Yes: `reviewEngineFingerprint` (§2) |
| Runtime instance | one review job/run | `review-…-<pr>-<headSha>-<fingerprint>`, a worktree, a host, a process | No, ephemeral | Yes: `ReviewJob.jobId`, the record's `jobId`/`headSha` |
| Authority | what a review may do | advisory: report only; never approve, merge, comment, push or enable auto-merge | **Never** portable | Yes: structurally, 016's "Advisory, never authoritative" |

The first four rows are facts about *how* a judgment was made; the last is what the judgment may *do*. The engine row and
the runtime row are the only ones a review record carries today, and the authority row is enforced by absence of
capability rather than by a field.

A reviewer is **not** a new override of these facts. It sits above them:

```text
reviewer  reviewer:acme/security@2   (issued by issuer:dsh-superagent/acme)
             │  dossier: scope, policy digest, prompt pack, eval corpus, threshold, evidence refs
             ├─ engagement A: engine pr-agent@0.51.0, models deepseek-v4.1, fingerprint 622461dd1fbc8697
             └─ engagement B: engine pr-agent@0.52.0, models deepseek-v4.1, fingerprint dbca578d87c207af
                       (B is the same reviewer only if the conformance result §6 records a pass)
```

Concrete examples used throughout this record, all reproducible against today's code:

| Example | Engine identity | Fingerprint (`reviewEngineFingerprint`) |
| --- | --- | --- |
| `E-g0` Guardian, unversioned, finder and skeptic `deepseek-v4.1`, effort `high` | `{ name: 'guardian', finderModel: 'deepseek-v4.1', skepticModel: 'deepseek-v4.1', reasoningEffort: 'high' }` | `0594e4ed2907c956` (pinned by `tests/review-engine-identity.spec.ts`) |
| `E-p51` PR-Agent 0.51.0, both models `deepseek-v4.1`, effort `high` | `{ name: 'pr-agent', version: '0.51.0', … }` | `622461dd1fbc8697` |
| `E-p52` PR-Agent 0.52.0, both models `deepseek-v4.1`, effort `high` | `{ name: 'pr-agent', version: '0.52.0', … }` | `dbca578d87c207af` |

The fingerprints are computed with the function as it exists in `src/review/contracts.ts` (SHA-256 over the JSON of
`name`, `finderModel`, `skepticModel`, `reasoningEffort` and, only when present, `version`, truncated to 16 hex
characters). They are examples of *values*, not fixtures: the record does not add a pinned literal for them, because
pinning is a code change and this record changes no code. `E-p52` is an illustration of an upgrade, not a claim that a
0.52.0 adapter is supported — the adapter parses 0.51.0 output and the deployment setting defaults to `0.51.0`
(016, "The engine: Guardian by default, PR-Agent when configured").

### 1.1 Why all four layers are needed and none substitutes for another

- Without the **participant**, there is no subject to say "the same reviewer" across engine lines; every engine change
  starts a new line (correct for reproducibility, useless for continuity of a reviewer's standing).
- Without the **policy/prompt-pack artifact**, the participant is a label over an unspecified behaviour: two reviewers
  with the same id and different prompts would produce incomparable judgments.
- Without the **engine identity**, a record cannot be reproduced: the fingerprint is what makes a stored review
  re-checkable, and it is what orders a review line in the current code.
- Without the **runtime instance**, two live runs could be confused for one; the job id and the head are what make a
  re-run a join rather than a duplicate.
- Without the **authority row**, everything above could be mistaken for a grant. It never is.

## 2. Why an engine upgrade is not a new participant — and why the fingerprint stays

### 2.1 The engine is a replaceable execution claim

The engine is *how* the reviewer judges: a backend, a version, a model pair and a reasoning effort. Replaceability is
already a design property of this repository: Guardian is the default and PR-Agent is a deployment-selected alternative
(#198, 016), and neither engine is named in a review request. When the deployment switches engines, the reviewer's scope,
policy, prompt pack and evidence expectations do not change; only the executor changes. To call that switch a new
participant would make participant identity a function of the operator's tooling, which is exactly the UIA distinction
between a version of a thing and the runtime that executes it (the issue's `IdentityVersion` vs `RuntimeInstance`
framing; this repository has no UIA identity version — 012 — so the distinction is applied here as design vocabulary,
not as a UIA claim).

### 2.2 The fingerprint is the reproducibility key and must not be weakened

Everything that makes a stored review *checkable* hangs off the fingerprint:

- the idempotency key and job id (`reviewJobKey`, `reviewJobId`) include it, so a re-run of the same head under the same
  engine is one job (`join`), and a different engine is a different job;
- the record key `review-record:<repository>#<pr>@<baseSha>..<headSha>:<engineFingerprint>` includes it, so two engines at
  one head are two records, never one overwritten review;
- the delta is computed against the previous review of the *same* engine line, so an engine change does not produce a
  fake delta across incompatible judgments;
- currentness and staleness are per engine line;
- `engineVersion` is deliberately *outside* `findingsDigest`, so the same findings stay verifiable while the version label
  changes, and the version participates in the fingerprint only when the deployment sets one, so unversioned keys stayed
  byte-identical across #188.

A reviewer layer must not relax any of this. A reviewer reference is **additive metadata**: it says "this stored review
was produced by reviewer R, as issued by I, under dossier D at engine fingerprint F". It never replaces F, never re-keys a
record, and never joins two engine lines into one line. If a future implementation could not add it without changing the
key, the implementation would be wrong, not the key.

### 2.3 What an engine change means, layer by layer

| Change | Engine fingerprint | Reviewer subject | Reviewer version | What a reader may conclude |
| --- | --- | --- | --- | --- |
| Same engine, same models, no version set (e.g. `E-g0` today) | unchanged | unchanged | unchanged | Nothing new |
| PR-Agent 0.51.0 → 0.52.0 (`E-p51` → `E-p52`), conformance passes (§6) | **new** | unchanged | unchanged (conformance recorded) | Same reviewer, new phenotype: read the reviews per line, compare findings through the delta of each line, and compare behaviour through the conformance record |
| PR-Agent → Guardian, conformance passes | **new** | unchanged | unchanged | Same as above; the two lines are not comparable finding-by-finding, so a reviewer-level read must not imply one run |
| Model change (`deepseek-v4.1` → another finder model), conformance passes | **new** | unchanged | unchanged | As above |
| Any engine or model change, conformance fails or is absent | **new** | unchanged | **new reviewer version** (or a new participant, §6.3) | A different reviewer's judgments; never presented as the same reviewer's continuation |
| Policy or prompt-pack change | unchanged | unchanged | **new reviewer version** (behaviour changed by configuration, not by executor) | A different reviewer version; the pack digest differs |

The last row is the mirror image of the second: if behaviour changes, the reviewer version must change, and if only the
executor changes, the reviewer version survives *because* the conformance condition was re-established.

## 3. The reviewer descriptor

A reviewer descriptor is the small, stable core every dossier carries. It is documentation-level here: the field names
below are a proposed vocabulary, not a schema, and no parser exists.

| Field | Meaning | Example |
| --- | --- | --- |
| `issuer` | the named party that issued the id; there is no global registry (§5) | `issuer:dsh-superagent/acme` |
| `reviewerId` | the subject within the issuer, stable across engine and model changes of one reviewer version | `reviewer:acme/security` |
| `reviewerVersion` | the behaviour version; changes when policy, prompt pack or conformance outcome changes it | `2` |
| `scope` | what the reviewer reviews, as data — repositories and, optionally, the aspects it is responsible for | `agent-federation/dsh-superagent-prototype`, aspects `security`, `correctness` |
| `policyDigest`, `policyVersion` | the review policy the reviewer applies, content-addressed | `sha256:…`, `3` |
| `promptPack` | pack identity, content digest and the pinned baseline the pack was validated against (017's `content_digest`, `config_digest`, `baseline`) | pack ref + `sha256:…` |
| `aliases` | explicit predecessor names that also denote this reviewer in this issuer (§5.3) | `reviewer:acme/sec` (superseded) |
| `revocation` | representable, not implemented: a revocation statement reference and whether it covers the whole reviewer or one version (§5.4) | `revoked` at `2026-…` for version `1` |

The descriptor deliberately has no engine, model or host field. Those belong to an *engagement* (one engine line on which
this reviewer has run), which the dossier records (§4.2) but the descriptor does not identify.

## 4. The portable reviewer dossier

The dossier is the artifact that makes a reviewer movable. It is a manifest of references and digests, read by a human or
a local tool; it is not a signed statement and not a grant.

### 4.1 Contents

| Section | Contents | Rules |
| --- | --- | --- |
| **Descriptor** | §3 | The only place `reviewerId` is anchored |
| **Policy and prompt pack** | policy digest/version, prompt pack manifest ref + `content_digest` + `config_digest`, the pinned baseline | Content-addressed, as 017 defines canonical identities; a pack is an artifact, never identity (#147) |
| **Evaluation corpus** | corpus identity, its content digest, its size and the fixture references it is built from | The corpus is data at rest with the reviewer, not a copy of any repository's history (§4.3) |
| **Conformance threshold** | the minimum pass condition, declared per corpus (for example, a minimum recall over fixture diffs and a maximum false-positive rate), with the metric definitions | The threshold is part of the reviewer, so lowering it is a reviewer version change |
| **Conformance results** | every recorded result: engine fingerprint it ran under, corpus digest, outcomes, pass/fail against the threshold, when and where it ran | Results are per fingerprint, append-only; a result for a fingerprint that is not in the engagement list is evidence about a migration that was not adopted |
| **Evidence references** | review record keys and their `findingsDigest` values this reviewer relies on as its standing evidence | References only (§4.3) |
| **Credential references** | names of the credentials a revived runtime must obtain *on its own* (for example a GitHub read token reference and a model provider key reference) | A reference names a place, never a value, never a key, never a signed URL |
| **Recovery instructions** | how to instantiate the reviewer elsewhere: required DSH version range, required engine executable and version, required model capabilities, the checkout root and review settings it expects | Human-readable; untrusted input to any automated reader |
| **Compatibility metadata** | every engine line the reviewer may run on, expressed as descriptor-compatible engine identities (name, version, models, effort), and what each needs | Descriptive, never an offer or an approval |
| **Checkpoint digest** | SHA-256 over the canonical (RFC 8785 JCS) dossier without `checkpointDigest` and `signature` | Same canonicalization family as 017; makes the dossier self-consistent, nothing more (§7.1) |
| `signature` | reserved by the design; **not defined here**, and not verified by anything in this repository | Signing would make the dossier an issuer statement; that is a decision for whoever issues ids (§5, §14 Q7) |

### 4.2 Engagements

An **engagement** is the pairing of one reviewer version with one engine line: the fingerprint plus the configuration that
produced it (engine block, models, effort), the conformance result for that fingerprint and the period it was in use. The
dossier lists its engagements in order. This is what lets a reader answer "which exact engines did this reviewer run on,
and what was proven for each" without a global registry, and what makes an engine change a recorded migration instead of
a silent one.

### 4.3 What is explicitly not in the dossier

| Not portable | Why |
| --- | --- |
| Secrets — tokens, private keys, API keys, cookies, provider environment values | The dossier is long-lived and exported; a secret in it is a leak by construction. `prAgent.envNames`/`providerEnvFiles` references are the existing precedent for naming a place |
| **Authority** of any kind — approve, merge, comment, post, push, change-request, auto-merge, gate a check | A review is advisory (016); nothing in a dossier can add a capability the host does not have |
| Model weights, provider state, prompt cache or session state | Model state is not checkpointable and not owned by the participant |
| Mutable calibration state (a running score ledger, a tuneable threshold value) | Not checkpointed (§9); if it ever becomes exclusive, §9.2's lease condition applies |
| Copies of the reviewed repository, diffs of private pull requests, or review bodies | Evidence crosses as *references and digests*; a copy would carry the repository's confidentiality into a portable artifact |
| Private repository names or exclusion lists not explicitly approved for disclosure | Mirrors 012's privacy invariant for announcements |
| Mandates, tickets, assignments, approval records | Local authorization is not a federation object (012) |

## 5. Issuance, scope and revocation

### 5.1 No global UUID

A `reviewerId` is meaningful only together with its `issuer`. The pair `(issuer, reviewerId)` is the subject; two issuers
may issue the same string and they are different reviewers. This mirrors how this repository already treats operational
identifiers: a deployment, a repository and a Source account are local facts, not federation subjects (012, and the [federation capability page](https://github.com/agent-federation/dsh-superagent-prototype/blob/main/docs/features/federation.md) "What is missing": "One deployment can act through several unrelated Source accounts; they are not one
federation subject").

### 5.2 What issuance is, minimally

An issuer issues an id when it decides that a named review posture exists. The minimal act is a decision plus a
descriptor; the dossier is the artifact that records it. This record does not define an issuance protocol, does not name
a registry, and does not grant anyone the right to issue: in this deployment the natural issuer is the operator of the
deployment that runs the reviewer, and the natural acceptance is a human reading the dossier (§8, local acceptance).

### 5.3 Rotation and aliases

- **Reviewer version rotation** (behaviour changed): same `reviewerId`, higher `reviewerVersion`; the previous version is
  recorded as a predecessor with the reason (policy, pack, or failed conformance).
- **Name rotation** (the issuer renames a reviewer without changing behaviour): the old name stays as an alias in the
  descriptor. An alias is one-directional and explicit; a reader resolves an alias to the current name and never the
  reverse. A review record that names an old name resolves to the same subject *at read time*, without rewriting the
  record.
- **Issuer rotation** (the reviewer changes hands): a different issuer means a different subject. The dossier may say
  "continuation of", but nothing may present the successor as the same subject.

### 5.4 Revocation is representable, not implemented

A dossier can say that a reviewer or one reviewer version is revoked, with a reference to the revocation statement and a
time. What a revoked reviewer means here is deliberately weak, because this repository has no revocation infrastructure
(012 §7 lists the missing freshness machinery; the [dormant presence note](https://github.com/agent-federation/dsh-superagent-prototype/blob/main/docs/design/dormant-presence-and-revival.md) D-2d
records the same gap for a dormant participant):

- a revoked reviewer is not *used* for new reviews by a deployment that checks the dossier;
- its already-stored reviews remain readable, exactly as they are — revocation never rewrites evidence;
- a revoked subject is never silently replaced by a same-named successor; a successor is a new participant (§5.3).

## 6. The conformance condition

### 6.1 The rule

> A reviewer remains the same reviewer across a change of engine identity (engine, version, models or reasoning effort)
> **only** when the dossier records a conformance result for the new engine fingerprint that passes the dossier's own
> threshold on the dossier's own corpus. A failed result, or no result, means a new reviewer version — never a silent
> continuation.

The rule is the reviewer-specific form of the thesis's state ≠ authority separation: **state is portable, authority is
not, and behaviour is not automatically portable either — it is re-established with evidence.**

### 6.2 What conformance measures

The corpus is a set of review fixtures — real diffs with recorded expected findings, at the granularity the current scorer
can express (file, line, severity, verdict) — and the threshold is declared per corpus. The metrics must at minimum
cover:

- **finding recall** on the corpus (a blocker the reviewer misses is the failure that matters most for a reviewer);
- **false-positive rate** on clean diffs (an over-eager reviewer burns human attention);
- **severity stability** (the stable vocabulary of 016: `blocker`/`major`/`minor`/`nit`, `confirmed`/`refuted`/`unclear`).

The current repository has the raw material and none of the runner: `tests/review-contracts.spec.ts` and
`tests/review-engine-identity.spec.ts` contain fixture diffs and findings shapes, and the G-spike
([experiment](https://github.com/agent-federation/dsh-superagent-prototype/blob/main/docs/experiments/2026-12-24-review-micro-agent-g-spike.md), #221) shows a signed, host-owned job with an offline
verifier, but nothing computes recall or agreement over a recorded corpus, and nothing records a result per engine
fingerprint. The corpus and the threshold are therefore **new artifacts this record specifies but does not create**.

### 6.3 Failure outcomes

| Outcome | Reviewer version | What must be recorded |
| --- | --- | --- |
| Pass at or above threshold | unchanged; a new engagement is appended | corpus digest, engine fingerprint, metrics, date, host class (not a host identity) |
| Pass but with the threshold material changed (a lowered bar) | **new version** | the old and new threshold, and the fact that the change was made together with the result |
| Fail | **new version**, or a new participant if the scope also changes | the failed metrics; the new version starts its own engagement history |
| Absent (no result recorded for the fingerprint) | **new version** | the absence itself; a deployment may still run the engine, but it must present its reviews as a different reviewer version |

### 6.4 Two worked examples on today's engines

**Example A — same reviewer across a PR-Agent upgrade (conformance passes).** Reviewer
`reviewer:acme/security@2` runs on `E-p51` (`622461dd1fbc8697`). The operator upgrades to `E-p52`
(`dbca578d87c207af`). The conformance run on the update corpus passes the declared threshold. The dossier gains an
engagement for `dbca578d87c207af` with the metrics; the `reviewerId` and `reviewerVersion` are unchanged. New reviews are
stored under the `dbca578d87c207af` line; the old records stay under `622461dd1fbc8697`. A re-review at a new head under
the new engine computes its delta against the previous review of the *new* line, so the first review on the new line is
the base of that line's deltas, not a delta against the old line's findings. A reader comparing the two eras compares
per-fingerprint aggregates and the conformance result, never a single "latest review" spanning both.

**Example B — a new reviewer version (conformance fails, or the engine family changes without evidence).** The operator
moves from `E-p51` to `E-g0` (`0594e4ed2907c956`). Either the conformance run fails the threshold, or no run is recorded.
Either way the outcome is a new reviewer version, `reviewer:acme/security@3`, with the failed or missing result recorded
and the previous version marked as a predecessor. Its reviews are attributable to the new version; nothing presents them
as version 2's continuation. If the operator later records a passing result for `0594e4ed2907c956` against version 3's
dossier, that is conformance *for version 3 on a Guardian line*, not a retroactive restoration of version 2.

## 7. Revival semantics

### 7.1 What revival is, and what it is not

Revival is the act of running one reviewer version somewhere else — another host, another deployment directory, another
process — from its dossier. It carries **references and descriptions**, never rights:

| Revival step | What it uses | What it may never produce |
| --- | --- | --- |
| 1. Read the dossier; check the checkpoint digest against the canonical bytes | dossier, `checkpointDigest` | any conclusion beyond "these bytes are the ones the dossier describes" |
| 2. Resolve every credential reference through the destination's own credential store | references only | a credential taken from the dossier, an inherited token, or a copied credential file |
| 3. Revalidate the required engine: the executable exists, answers its version probe, and the resulting engine identity matches one of the dossier's engagements | recovery instructions, compatibility metadata, the existing `pr-agent --version` probe | an assumption that "the same version string" means the same behaviour |
| 4. Re-establish behaviour: for the fingerprint the destination would actually run, the dossier must already record a passing conformance result (or the destination runs conformance itself) | §6 | a silent continuation on a fingerprint never proven for this reviewer |
| 5. Local acceptance: the destination's operator accepts the reviewer for that scope | the destination's own policy and a human decision | a global admission, a registry lookup, an automatic acceptance |
| 6. Record what was restored: dossier digest, destination, resolved evidence, and the reviewer version the destination will present | local state | authority, a Mandate, or a federation event |

Step 4 follows §6.1: if the destination's engine identity has no passing result for the reviewer, the restored thing is a
*new reviewer version*, and it must be presented as one, even though its name and dossier are otherwise identical.

### 7.2 State is portable; authority and secrets are not

Restated as the boundary table, because it is the part most likely to be misread as a grant:

| Portable | Not portable |
| --- | --- |
| descriptor, policy digest, prompt pack digests, eval corpus and threshold, conformance results, evidence references, credential *references*, recovery instructions, compatibility metadata, checkpoint digest | secrets of any kind; any authority (post/merge/approve/change-request/gate); model or session state; mutable calibration state; Mandates, tickets, assignments; repository copies |

A revived reviewer is **advisory exactly like the reviewer it revives**. Revival adds no capability to the host: the
review path still refuses every mutation, the review still never posts, and any future authority grant belongs to
UIA-CORE-003, which does not exist here — so nothing in this record can grant one, and nothing in it needs to.

### 7.3 Revival and the audit trail of a review

A stored review is never rewritten by revival. A review record produced after revival is a normal record on its engine
line, produced by a runtime instance the reader can distinguish (job id, time, host recorded locally if at all). The
dossier's engagement list and the local acceptance record are what allow a reader to say "this line was produced by
reviewer R, version v, after this revival". Evidence portability is therefore a *reference graph*, not a replay: the
review records stay where they were written, and the dossier points at them by key and digest (§4.1).

## 8. Local acceptance

Acceptance happens at the destination, by the destination, and is never inferred from the dossier. The minimum content
of an acceptance decision:

- which reviewer subject and version was accepted, at which dossier digest;
- for which scope (repositories) and which aspects;
- which engine fingerprints the destination will run for it, and that a passing conformance result exists for each (§6);
- when, by whom (operator identity), and the reason;
- that the accepted reviewer is advisory — always.

Without acceptance the destination may still read the dossier as documentation. It may not present new reviews as that
reviewer's. Local acceptance is simultaneously *the* issuance authority for this deployment's view of the reviewer and
the mechanism by which a revived reviewer becomes usable — which is why §14 Q1 and Q4 are the same decision seen from two ends.

## 9. Multi-active

### 9.1 Reviews stay idempotent by `(repository, PR, head, engineFingerprint)`

That is exactly the current key: `reviewJobKey` is repository, pull request, head SHA and engine fingerprint, and the
stored record adds the base SHA. Two hosts running the same engine line at the same head produce the same job and the
same record; the host that writes first wins and the other joins or reads it. Nothing about a reviewer layer changes
this: a reviewer reference is metadata on a record that is already unique by the existing key, and **review identity
never includes the reviewer**, because including it would let two reviewers double-store one judgment.

What multi-active does require is a rule for who may *attribute* a review: a record written by host A must name the same
reviewer version the dossier implies, and a host that is not locally accepted for the reviewer must not write records
attributed to it. This is a write-side check, not a new key.

### 9.2 The lease/fencing condition

A lease or fencing token is needed **only if mutable calibration state becomes exclusive** — that is, if a reviewer keeps
a score ledger or an adaptive threshold that several active instances would otherwise write. The condition, stated as a
condition and not as an implementation:

> While every piece of reviewer state in play is immutable (dossier, corpus, recorded results) or append-only and
> idempotent by its key, multi-active needs no lease. As soon as any mutable, exclusive state participates in a review
> decision, exactly one instance may hold the write for that state at a time, with a monotonic fencing token checked at
> each write; a stale holder's write is refused, not merged.

This record proposes no ledger and no lease. Model weights and prompt context are not checkpointed (§4.3), so they cannot
create the condition by themselves.

### 9.3 What multi-active does not mean

- It is not single-active and it is not a federation claim: two hosts of one trust domain, or two deployments that a
  human accepts for the same reviewer, may run it. The federation does not coordinate this, and this record does not
  make it (mirrors the [dormant presence note](https://github.com/agent-federation/dsh-superagent-prototype/blob/main/docs/design/dormant-presence-and-revival.md) §4: a lease is local).
- It does not make two reviewers one. Multi-active is *one reviewer version* on several runtimes; two reviewer versions
  are two reviewers, whatever their ids.

## 10. Review reads across engine lines

The current read is engine-scoped and exact: `orchestrator_review` with `head_sha` reads the configured engine line, and
a name-only engine read covers all versions of one engine family, newest first (016 "Currentness"). That stays the
source of truth.

A **reviewer-level read** is proposed as a view over that exact layer, never a replacement:

| Rule | Meaning |
| --- | --- |
| Group, never merge | The view groups records by `(repository, PR, head)` and by engine fingerprint; it never returns findings from two fingerprints as one review, one delta or one verdict |
| Name the producer | Every finding group names the exact engine identity and fingerprint that produced it, and the record key |
| Name the reviewer | Each group names the reviewer version the record was attributed to, and nothing if the record predates attribution |
| Per line, the line is the source of truth | Inside one fingerprint, currentness, staleness and delta are the existing per-line answers; the view does not redefine them |
| No cross-line delta | A delta across fingerprints is not computed. A reader who wants "what changed since the Guardian review" uses the conformance record and per-line aggregates, not a finding-by-finding diff |
| Attribution, not inference | A record without attribution is shown as unattributed; the view never guesses its reviewer from the current configuration |
| Advisory | The view reports; it approves nothing, and it is not a gate for anything |

A reviewer-level read is admissible only when it is visibly a *set of runs*. The moment a surface says "the latest review
by reviewer R" and shows one merged list, it has made the claim the dispatch forbids.

## 11. Mapping to #188, #198 and the federation thesis

### 11.1 #188 — engine identity

#188 made the engine a first-class persisted identity: a closed `guardian`/`pr-agent` union, an optional version, the
models, and a fingerprint that keys the line. This record does not touch any of it. It positions the reviewer *above* it:
the reviewer is the subject that may have several engine lines, and #188's identity is the exact description of the line
a reviewer was running on for a given record. Everything §2.2 protects is #188's contract, and the reviewer layer is
additive metadata that must be optional on the record (§12) precisely so that #188's key and the record schema stay
untouched.

### 11.2 #198 — PR-Agent as a deployment-selected engine

#198 wired PR-Agent as an alternative engine, which is the practical proof that engines are replaceable: the deployment
chooses the engine, the request never names one, and the engine block's `engineVersion`, `model` and the child's
environment references are all configuration, not identity. It is also the source of the upgrade case this record's
conformance condition exists for: an operator changing `prAgent.engineVersion` or `prAgent.model` re-keys the line
(`E-p51` → `E-p52`), and the reviewer either survives it on evidence (§6.4 A) or becomes a new version (§6.4 B). The
`prAgent.envNames`/`providerEnvFiles` allowlist is the existing precedent for the dossier's credential *references*: a
name, a place, never a value.

### 11.3 The federation thesis — state ≠ authority

The [federation capability page](https://github.com/agent-federation/dsh-superagent-prototype/blob/main/docs/features/federation.md) records the three non-equivalences this record depends on:
local Mandate ≠ federation delegation; report/receipt ≠ independent evidence; host repository scope ≠ worker capability
or confidentiality boundary. 012's audit shows there is no UIA identity version, no delegation evaluation and no
participant kind in this deployment.

This record applies the thesis's separation one level down, to a reviewer:

| Thesis statement | In this record |
| --- | --- |
| Identity is not a runtime | `reviewerId` is not a host, a job, a process or an engine; the runtime instance is ephemeral and the reviewer is durable |
| A toolchain version is not an identity | `engineVersion` and the model are not the reviewer; an upgrade is an engagement, not a participant |
| State is portable, authority is not | the dossier carries references and digests; it carries no authority and no secret (§4.3, §7.2) |
| Behaviour is not automatically portable | the conformance condition (§6) |
| Evidence is a reference, not a copy | evidence refs keyed by record and `findingsDigest` (§4.1) |
| Single-active is local, not protocol | multi-active is safe by idempotency; a lease is local and conditional (§9) |

The reviewer participant is therefore a *review-local* application of the thesis, not a new federation subject claim: it
does not enter an announcement, a Participant Profile, the Gateway, FER or any Policy, and nothing here makes the agent a
federation identity issuer.

## 12. Where a reviewer reference would go, without changing anything

This record proposes no field and changes no schema. It records the shape an implementation would have to take, so a
later issue does not accidentally break #188:

- the reviewer reference is **optional** on anything that carries it, so an old reader keeps working and an old record
  stays readable (`ReviewRecordSchema` is strict; 016 "Records across versions");
- it is **outside** the record key, the job key and `findingsDigest`, exactly as `engineVersion` is today, so no stored
  key moves and no digest changes;
- attribution of already-stored records is **not** retroactive; the evidence for "these records are reviewer R's" is the
  dossier's evidence references plus their digests, which is a separate, additive artifact;
- the engine-scoped read path is unchanged; a reviewer-level read would be a read-only surface that composes the
  existing one (§10);
- nothing in the reference carries authority, so no authority check changes.

Any implementation that cannot meet these five points is out of this record's scope.

## 13. What is still missing for zygote-compatibility today

"The reviewer is a zygote" would mean: a durable subject with an identity issued by someone, a portable behavioural
definition, portable evidence, and the ability to be re-established elsewhere with its behaviour re-proven and without
inheriting authority it never had. Today, concretely:

| Requirement | Status | What exists / what is missing |
| --- | --- | --- |
| A reviewer subject | **Missing** | No `reviewerId`, no issuer, no descriptor. Only the engine identity exists (#188) |
| A behavioural definition as an artifact | **Missing** | Prompt text lives in code and deployment settings; no content digest of the review policy or prompt on a review; the prompt-pack validator has no `reviewer` role (`017`: "`reviewer` is not a role here") |
| An evaluation corpus and threshold | **Missing** | Fixture diffs and expected findings exist in tests; no corpus artifact, no threshold, no scorer for a reviewer |
| Conformance per engine fingerprint | **Missing** | The G-spike verifies one run's chain (#221); nothing runs a corpus across engine lines |
| Portable evidence references | **Missing** | Records exist and are digest-sealed; no dossier references them, and the record key remains engine-scoped |
| Credential references for revival | **Partially** | The deployment already expresses credentials and provider values as references and allowlisted names (`prAgent.envNames`, `providerEnvFiles`, DSH credential store); nothing collects them for a reviewer |
| Revival procedure | **Missing** | No reader, no acceptance record, no restored-state record. The [dormant presence note](https://github.com/agent-federation/dsh-superagent-prototype/blob/main/docs/design/dormant-presence-and-revival.md) shows a participant revival is not definable yet without owner decisions |
| Revocation | **Missing** | Representable in the design (§5.4); no revocation statement or infrastructure exists (012 §7) |
| An identity substrate | **Missing** | UIA is NOT_READY and CORE-003 is unimplemented; no UIA identity version exists in this deployment (012) |
| Independence as an OS boundary | **Missing** | The review path is trusted in-process code, not an OS boundary (016, 012 K-1/K-2); a zygote claim would need isolation that does not exist (#222) |

What is **present** and worth stating: an exact, head-pinned, engine-identified, digest-sealed, advisory review record;
consent-free independence from the author Worker; the closed-engine seam; and a deployment that already treats engines and
providers as replaceable configuration. Those make the reviewer *useful* today and give the durable layer a foundation —
they do not make it a zygote.

## 14. Open questions

Each question names who must decide it and the smallest option on the table. None is decided here.

| Id | Question | Smallest option seen | Owner |
| --- | --- | --- | --- |
| Q1 | **Reviewer-id issuance and scope.** Who issues `(issuer, reviewerId)`, what stable-within-issuer tracking means operationally, and whether the scope is a repository set, an aspect set, or both? | The deployment operator issues to itself; scope is a repository list with an optional aspect list; the dossier is the artifact | Owner |
| Q2 | **Multi-active calibration.** When mutable calibration state exists, what exactly is exclusive, what fencing token orders writes, and where the token lives (local, per trust domain)? | No mutable state at all in the first slice; if ever added, a local lease with a monotonic token (§9.2) | Owner |
| Q3 | **Custody.** Who holds the dossier, the corpus and the conformance results, and what makes their copy authoritative when two exist? | Each deployment holds its own copy; a human compares digests; no custodian is named | Owner |
| Q4 | **Local acceptance.** Is acceptance a human decision, a Policy input, or both; what is the record, and may an agent ever accept a reviewer on its own? | Human operator decision recorded locally; agents never accept | Owner |
| Q5 | **Reviewer-level reads.** Which surface may present a reviewer-level view, and how strictly must the "several runs, not one" rule be enforced in its wording and shape? | Read-only, grouped by fingerprint, producer named, no cross-line delta (§10) | Owner |
| Q6 | **Conformance corpus and metric definition.** Which fixtures, which metrics, which threshold defaults, and who may change a threshold without a reviewer version change? | A small real-diff corpus, recall and false-positive rate, threshold in the dossier, any lowering is a version change (§6.3) | Owner |
| Q7 | **Signing.** Does the dossier need a signature, and if so whose key, pinned how, revoked how? | Unsigned manifest read by a human plus local acceptance (§4.1, §5) | Owner |
| Q8 | **Identity substrate.** Does the reviewer wait for UIA identity, or is a deployment-local issuer the accepted answer regardless? | Deployment-local issuer, with the dossier convertible to a UIA-compatible form if UIA lands | Owner |

## 15. Notes on this slice

- This is one numbered document in the `docs/` series. It links only to earlier numbered documents
  (000–018, `tests/docs.spec.ts` enforces this), and it is linked from the [documentation index](https://github.com/agent-federation/dsh-superagent-prototype/blob/main/docs/README.md).
- No older numbered document links to this one, per the dispatch.
- No code, API, schema, migration or runtime change is made or proposed for implementation. The dormant presence and revival note keeps its own number-free place in `docs/design/` and is unchanged.
- The engine fingerprints in §1 are computed with the existing `reviewEngineFingerprint`; the Guardian one is the literal
  the repository already pins in `tests/review-engine-identity.spec.ts`. The others are illustrations, and this record
  adds no test fixture.
