# Design note: dormant presence, revival and single-active (non-implementation)

**Status:** design note. Nothing here is implemented, approved, or authorized. This document does
not change UIA CORE-001, FER, the Gateway, Participant Profile, the #162 v1 announcement or #172,
and it authorizes no Habitat, checkpoint executor, provider or marketplace. No code accompanies it.

**Source:** [agent-federation/dsh-superagent-prototype#223](https://github.com/agent-federation/dsh-superagent-prototype/issues/223),
with the owner's instruction in the issue thread to keep this design-only. The note answers the
issue's five questions and its deliverable list, and it stops where the contract is not defined.

**Inputs read for this note:** #223, #162, #172, #173; this repository's
[012 Federation boundary](../012-federation-boundary.md), [federation capability page](../features/federation.md),
the v1 announcement schema in [`src/federation/announcement.ts`](../../src/federation/announcement.ts),
the read-only trust documents in [`src/federation/trust.ts`](../../src/federation/trust.ts), and the
[FER Stage A report](../experiments/2026-12-24-fer-stage-a-poc.md).

**Inputs not accessible to this write-up:** UIA CORE-001 §1.4 and §14.2, UIA STATUS, Participant
Profile §1 and §2.4, the FER architecture gate and the operating model live in
`agent-federation/.github` and the `uia`/`fer-poc` repositories. This deployment's GitHub grant
covers `agent-federation/dsh-superagent-prototype` only and the execution host has no general
network access, so those documents were **not re-read** while writing this note. Where this note
relies on them it relies on the statements this repository already records: no UIA/CORE-001 identity
or lineage exists in the agent ([012 §1](../012-federation-boundary.md)); a Participant Profile
"carries no identity, keys, credentials or authority" ([federation capability page](../features/federation.md));
the profile is attached through `profile_ref`, or the legacy URN while the 0.4.0 compatibility pin
is 0.3.3 (same page); the Gateway issues no authority and FER is not a scheduler or authority
([FER Stage A §2](../experiments/2026-12-24-fer-stage-a-poc.md) — FER produces a bounded execution
receipt, not an allocation). The owner states in the #223 thread that `uia/STATUS.md` records
**NOT_READY**, with 13 open decisions and 2 blocked cases, and that CORE-003 is not in the checkout.
**Any clause of those documents that this note contradicts must win over the note.** The first open
decision below is to have the owner confirm that summary before anything here is treated as
compatible.

**UIA is not a substrate.** By its own status it is NOT_READY and not in the checkout. Nothing in
this note treats UIA identity, UIA authority or UIA-CORE-003 as an available foundation, an
assumption to build on, or a thing whose arrival can be planned against. CORE-003 is cited here only
as a *name of a thing that does not exist*, and the undecided questions are listed as such.

## 0. Conclusion first

**The revival contract is not defined enough to implement, and this note does not define it.** What
it does define is the *shape* of the documents and the *boundary* of authority that a future
definition has to fit, plus the decisions only the owner can take.

These findings make this more than a formality:

1. **The announcement v1 has no room for the concept, and does not need room.** v1 is strict
   (`schemaVersion` is the literal `1`, every object is `.strict()`), scoped to
   `mode: 'repository'` with one canonical content digest and one signer. Presence lifecycle,
   checkpoints and revival policy do not fit, and extending v1 would change the digest inputs,
   the freshness ladder and the rollback state that #162 evidence is pinned to. New kinds are the
   only compatible route. They do **not** require a v2 announcement: they are separate documents
   with their own schema version, their own signer and their own verifier state.
2. **Revival authority has no issuer, and no substrate to come from.** UIA is NOT_READY
   (13 open decisions, 2 blocked cases) and CORE-003 is absent from the checkout; the Gateway
   issues no authority, FER does not allocate, and a Participant Profile carries no keys or
   authority. Any revival authority therefore has to come from somewhere this repository cannot
   name. The only candidate shape is *a participant's own pre-signed policy, accepted locally by the
   destination* — and that shape is **itself a grant**: a signed document that says someone may do
   something. §2.5 takes it apart and shows it cannot be completed without owner decisions on its
   signer/root key, how that root is established, its rotation, its revocation and its local
   acceptance; until then the only fully defined option is operator-only revival (§2.4 A1). A
   revival that nobody autonomously authorizes is not a missing feature; it is the current,
   correct state.

3. **The two strongest constraints in the repository already fix most of the safety envelope.**
   012 records that a local Mandate is not a federation delegation, that local reports and receipts
   are not independent evidence, and that the deployment has no host/Worker isolation edge
   (prerequisites 1 and 6 in 012 §7 are open). A revived participant would inherit exactly those
   gaps, which is a reason to keep revival manual and operator-driven, not a reason to design a
   faster path. The checkpoint layer (§8) adds its own: an archive whose confidentiality, key
   custody, deletion rule and rollback anchor are all undecided is not a state anyone can safely
   resume from.

## 1. New envelope kinds

The proposal is **three new signed document kinds plus two unsigned collections**, all separate from
the v1 announcement, each with its own `schemaVersion`, its own signer and its own verifier state.
Naming follows the area prefix this repository already uses for federation domain separators
(`dsh-federation-announcement:v1`) rather than inventing profile or UIA identifiers.

Common rules for every new kind:

- **Signing.** RFC 8785 JCS over the document without `signature`, Ed25519, exactly as
  [`announcement.ts`](../../src/federation/announcement.ts) does. Domain-separated content digest
  that excludes freshness fields, so a heartbeat never changes the digest.
- **Strictness.** Unknown fields are rejected, not ignored; an unknown `schemaVersion` is a
  distinct failure (`unsupported_schema`), never partially parsed. This copies the v1 rule that
  #162's negative cases already depend on.
- **Independence.** No new kind is read by the v1 verifier, and a valid new-kind document can
  never produce a v1 `suggested` receipt. Conversely, no v1 announcement field may later be
  reinterpreted as presence, checkpoint or revival data.
- **No authority in any kind.** Every new document is a *statement by its signer*, verified
  against a locally pinned anchor. A valid signature proves who said it and that the bytes are
  intact. It proves nothing about permission to act, and no verifier may turn it into one. The
  vocabulary for every receipt on these kinds stays the v1 one: `suggested, not authorized`, or an
  explicit refusal.

### 1.1 `participant-presence` — the dormant-lifecycle document

Proposed kind tag `dsh-federation-participant-presence:v1`, signer: **the participant's
announcement key** (the same `instanceId`/`keyId` pair the v1 announcement uses), because it is a
statement about the participant itself.

| Field | Type | Notes |
| --- | --- | --- |
| `schemaVersion` | literal `1` | Of this kind, not of the announcement. |
| `instanceId` | string | Must equal the pinned instance; never a new identity. |
| `keyId` | string | Must equal the pinned key for v1-compatible verification. |
| `lifecycle` | enum: `active`, `dormant`, `hibernating`, `recovery_requested` | Vocabulary fixed here; whether transitions are protocol state at all is D-10 (open). |
| `describedAt` | ISO-8601 UTC ms | When the signer last knew the described state. |
| `issuedAt`, `expiresAt` | ISO-8601 UTC ms | Freshness of this document, not of the described state. |
| `generation` | non-negative integer | Changes only when the described content changes. |
| `checkpoint` | object, optional | See below. Optional so a participant can be `active` without one. |
| `revivalPolicyRef` | object, optional | A *reference* to a pre-signed revival policy (§2.5), never the policy inline, and never a claim that such a policy exists. Under the only defined option (A1) the field is a pointer no verifier consults. |
| `signature` | base64url | |

`checkpoint` describes format, location and order, never content, keys or credentials:

| Field | Notes |
| --- | --- |
| `format` | Free identifier of an open set (`<family>/<version>`), agreed per peer until a registry exists. It states the shape of the state, which is itself a disclosure (§9.1). |
| `digest`, `size` | Consistency of the archived bytes as the *announcer* knows them — not authenticity, not freshness, not confidentiality, and not rollback protection (§8). Only a custodian can attest integrity (§5). |
| `locations` | Custodian-addressed *references* (custodian id + opaque locator). Never credentials, never short-lived signed URLs (those are bearer grants even when they look like locators). Publishing them leaks location and is opt-in at most (§9.1, D-14). |
| `epoch` | Optional in this document and **required** for any restorable archive: the monotonic ordering a restorer needs to refuse an older checkpoint (§8.3, D-12). |

The document deliberately carries **no** revival decision, no approver list and no "who may revive
me" field beyond `revivalPolicyRef`. Putting a grant inside the presence document would make an
announcement channel into an authority channel.

### 1.2 `habitat-offer` — provider-side availability

Proposed kind tag `dsh-federation-habitat-offer:v1`, signer: **the habitat provider's own key**,
pinned out of band exactly as a discovery anchor is. Participant presence and habitat availability
are different statements by different people, separately signed; neither may be merged into one
document.

| Field | Type | Notes |
| --- | --- | --- |
| `schemaVersion`, `providerId`, `keyId`, `issuedAt`, `expiresAt`, `generation` | as above | `providerId` is an operational identifier, not a federation identity claim. |
| `offers` | array | Each item: `storage` and/or `compute`, `checkpointFormats` (open set), `runtimes` (open set), `constraints` (bounded string list). |
| `signature` | base64url | |

Offers are **capabilities advertised, not commitments, not ranks**. There is no price, no score, no
availability guarantee and no ordering. Two offers are never compared by a verifier; a human
matches them (§5, D-8).

### 1.3 `custodian-attestation` — the one document a third party signs

Proposed kind tag `dsh-federation-custodian-attestation:v1`, signer: **the custodian's own key**,
pinned out of band by whoever relies on it. Full semantics in §5.

| Field | Notes |
| --- | --- |
| `schemaVersion`, `custodianId`, `keyId`, `issuedAt`, `expiresAt` | Standard freshness and identity. |
| `attests` | `{ instanceId, checkpointDigest, epoch, size, observedAt }` — the *claim being attested*; `epoch` is what lets a restorer refuse an older archive (§8.3). |
| `kind` | One of the closed set in §5.3: `archive_available`, `archive_integrity`, `retention_notice`. |
| `signature` | base64url |

### 1.4 Two unsigned collections (not kinds)

- **Portability package** (§3): a *manifest* of references. Unsigned or self-signed; it is data,
  not a statement, and a signature over it would only invite it to be treated as evidence.
- **Presence view**: a local, unsigned aggregation of the verified documents a participant has seen.
  It is discovery state with the same status as the v1 last-seen record — local, non-authoritative,
  never published as a fact about the network.

### 1.5 Not justified yet

A "revival-request" or "revival-approval" envelope is **not** proposed. Whether an approval is a
signed document, a local operator action recorded in local state, or nothing at all depends on
D-1, and on the §2.5 decisions that would make a pre-signed policy well-formed at all. Proposing
the envelope now would smuggle in the answer. The same applies to a "revival policy" document
(§2.5 row 9): while its signer, root and revocation are open, publishing a schema for it would be
publishing a format nobody can verify.

## 2. Revival authorization

### 2.1 What is fixed by the surrounding contracts

- **UIA provides nothing to build on.** By `uia/STATUS.md` the specification is NOT_READY, with
  13 open decisions and 2 blocked cases, and UIA-CORE-003 is not in the checkout. UIA identity and
  authority are therefore not an available substrate: they are one of the open decisions, not a
  dependency that can be worked around.
- The remaining sources issue no revival authority either: the Gateway issues none, FER is not a
  scheduler or authority, and a Participant Profile carries no keys, credentials or authority.
- So there is exactly one *candidate shape* left: **a participant's own pre-signed policy, accepted
  locally by the destination**. The participant says, in advance, who may bring it back and under
  what conditions; the destination decides, locally and at the moment, whether it accepts.
- **That shape is a grant.** A pre-signed revival policy is a signed document that lets some actor
  do something on behalf of a participant; it is authority by construction, not authority's
  receipt. Naming it does not avoid the grant issuer — it relocates it to whoever holds the signing
  key. §2.5 therefore names the signer/root key, the rotation, the revocation and the local
  acceptance that a pre-signed policy would require, and §2.6 records which of them cannot be
  decided here. **Until those are decided, the pre-signed policy does not exist and A1 (§2.4) is
  the only fully defined option.**
- A **local coordinator is optional** and holds no global allocation power. If one exists, it is a
  local runtime of one trust domain, not a federation role, and its decisions are that domain's
  local admission, not an allocation by the network. It may **not** sign, issue, hold or delegate a
  pre-signed revival policy; in §2.5's terms it can only be a *nominated constraint evaluator* at
  the destination, never the root that grants.
- **No automatic revival** in any option below.

### 2.2 Decision table

Layers, all of which must allow: *initiation* (who may start a revival), *approval* (who consents),
*execution* (who runs the restored runtime), *access* (what the restored runtime may do). A revival
has no authority until the restored runtime obtains its own credentials and is admitted again.

| Actor | May initiate | May approve | May execute | May sign a revival policy | May grant authority | Forbidden, always |
| --- | --- | --- | --- | --- | --- | --- |
| The participant's own operator (human, of that participant) | Yes (A1) | Yes (A2) | Yes, on a habitat they operate | Only as the participant's own root, under D-2 | No | Revive as a different `instanceId`; reuse credentials across instances |
| Custodian (archive provider) | No | No | No | No | No | Initiating, approving, deciding revival, presenting attestation as consent, gaining a key |
| Habitat provider | No | No | Yes, if locally accepted as executor | No | No | Granting revival or credentials; ranking; treating an offer as an approval |
| Local coordinator (optional, one trust domain) | Yes, if the participant's policy names it | Per local domain policy, never globally | Yes | **No** | No global allocation | Allocating network-wide, deciding for other domains, issuing or delegating a policy |
| Discovery transport (Git index, p2p, DHT…) | No | No | No | No | No | Changing freshness, identity, scope or authority; being a trust store |
| FER | No | No | Executes one bounded request when asked | No | No | Scheduling, allocating, issuing authority |
| Gateway | No | No | No | **No** (the issue's explicit prohibition) | Only through `evaluate_delegation` for *credentials/authority after revival* | Issuing, brokering or hosting a revival grant |
| The agent in this repository | No (not as an agent) | Only as an explicit human action it relays | No | No | No | Auto-reviving a participant; an agent autonomously deciding revival |
| Anyone at all | — | — | — | — | — | Automatic revival; revival that transfers credentials; revival that is treated as re-admission |
| A "UIA-CORE-003 issuer" | Undefined | Undefined | Undefined | Undefined | Undefined | Being assumed, invented, or used as a substitute here; it does not exist in the checkout |

### 2.3 What crosses the boundary

State references, evidence references, compatibility metadata and **credential references only**.
Never credentials, never grants, never authority (§3 is the allow-list). A revival path may carry
the *right to be asked*, never the *right to act*.

### 2.4 Revival authorization options

Three options, each with what it requires and why it stops.

- **A1 — Operator-only revival (fully defined today).** A human operator of the participant
  performs the revival on a habitat it controls. No signed policy, no approver list, no new kind.
  `revivalPolicyRef` in the presence document stays a documentation pointer that no verifier
  consults; if a future policy is signed, A1 remains its fallback and its superset.
  **Requires:** D-6 (which credentials the restored runtime obtains) and D-7 (re-admission).
  **Does not require:** a grant issuer, because no one is granted anything; the operator acts with
  its own authority in its own domain.
- **A2 — Pre-signed participant policy + destination acceptance.** The participant signs, before
  going dormant, a policy that names who may initiate revival; the destination evaluates the policy
  locally and accepts or refuses. **This is a grant.** It is only definable if A2' below is
  answered; otherwise A2 silently becomes "whoever says they have the participant's policy".
- **A3 — Wait for UIA (not an option).** Defer to CORE-003. UIA is NOT_READY with 13 open decisions
  and 2 blocked cases and CORE-003 is not in the checkout, so this is a dependency with no date and
  no shape, not a design. Recorded so it is visibly *not* chosen, and not used as a justification
  to defer A1.

### 2.5 What a pre-signed revival policy would have to define (A2')

A pre-signed policy is a signing-authority document. Each row is a thing it must contain and, where
this note cannot decide it, the options. **None of these is decided here.**

| Requirement | What it must answer | Options seen | Status |
| --- | --- | --- | --- |
| **1. Signer and root key** | Which key signs the policy, and what makes that key the participant's for this purpose? | (i) the discovery announcement key (`instanceId`/`keyId` already pinned out of band for #162); (ii) a separate, long-lived "revival root" key pinned separately; (iii) the announcement key plus a countersignature by a second, offline key | **Open (D-2a)** |
| **2. Root key establishment** | How does a destination learn that key is the participant's? | (i) out of band, as #162 already bootstraps; (ii) in the announcement, signed by itself — circular; (iii) via a Registry — which is the central authority the issue forbids | **Open (D-2b)**. Only (i) is compatible with the issue; it means every destination pins the revival root by hand. |
| **3. Rotation** | What happens to outstanding policies when the key rotates? | (i) rotate-and-republish, old key signs a successor statement; (ii) no rotation: a new key means a new policy and old ones expire; (iii) short policy lifetimes so rotation is "re-sign before expiry" | **Open (D-2c)**. #162 put key lifecycle out of scope; nothing in this repository can verify a rotation. |
| **4. Revocation** | How does a destination learn a policy was revoked while the participant is dormant (i.e. cannot publish)? | (i) short expiry + positive renewal, so "not renewed" is the only revocation signal; (ii) a revocation statement carried by the custodian or the operator and pinned out of band; (iii) none | **Open (D-2d)**. There is **no** revocation infrastructure: #162 scoped it out and UIA is NOT_READY. Without (i) or (ii) a revoked policy is indistinguishable from a live one, which makes A2 unsafe by default. |
| **5. Expiry and freshness** | Policy lifetime, and whether a policy can be renewed after the participant is dormant | Short lifetime (comparable to the 24 h announcement cap) is the only shape that gives revocation a signal without infrastructure | **Open (D-2e)**; short-lifetime renewal is the recommended shape *if* A2 is chosen |
| **6. Local acceptance** | Who at the destination evaluates the policy, and under what local rule | (i) a human operator decision, logged; (ii) the destination's own Policy (existing admission concepts), with the policy as one input; (iii) an optional local coordinator evaluating nominated constraints | **Open (D-2f)**. All three are *local*; none of them may be delegated to the Gateway, a coordinator's global role, or a transport. |
| **7. Nominated actors** | What the policy may name as initiator | Operators, a local coordinator inside one domain, an automated local job. **Not** custodians, providers, FER, the Gateway, or the agent here | Determined by §2.2; this part is decidable and set above |
| **8. What the policy may not do** | — | Grant credentials, grant authority, transfer a Mandate/Ticket, approve a provider, rank habitats, or act as an offer | Set above; not negotiable |
| **9. The policy document itself** | Its schema, signer, generation, digest | Would be a fourth kind, separate from the presence document | **Not proposed**: writing it now would fix an answer to 1–6 |

Consequence, stated plainly: **A2 is not defined enough to implement.** Its signer, rotation,
revocation and acceptance are all open owner decisions, and the one option for root-key
establishment that fits the issue (out-of-band pinning) makes each destination's trust manual, which
is compatible but expensive. Nothing here moves the grant issuer elsewhere: it names it and shows
what the owner would have to decide.

### 2.6 Other open decisions

- **D-1 Which option is adopted.** A1 is the only fully defined one. A2 needs §2.5 row by row.
  A3 is a dependency, not an option. **Open.**
- **D-3 Who is a "participant" across revival.** One `instanceId` restored on another host keeps
  its announcement key or keeps none; a new instance with inherited state is a different subject;
  both interact with 012's statement that one deployment's per-Source accounts are not one
  federation subject. **Open.** This also decides what a revival root key would be a root *of*.
- **D-5 Automatic revival.** Not proposed and not recommended. If the owner ever wants it, it needs
  D-1, all of §2.5, and the properties in §2.7 first.
- **D-6 Credentials after revival.** Credentials are never carried. The restored runtime obtains its
  own from its own operator and they are revalidated as any adapter credential: expiry, revocation,
  scope, and the fail-closed `evaluate_delegation` rule that 012 §2 lists as *Planned*.
  **Open:** which credential the restored runtime uses, and whether the old instance's credential
  survives (recommended: it does not; otherwise two runtimes hold one credential).
- **D-7 Restoration is re-admission.** A revived participant must pass the destination's own
  admission for any subsequent work. **Recommended as a hard rule**; proposed, not existing.

### 2.7 Required properties of any future revival path

Stated as requirements a later definition must satisfy, not as controls that exist.

1. Revival never carries a credential, a delegation, a Mandate, a Ticket or an Assignment.
2. A revived runtime is unadmitted until the destination admits it, and its first actions are
   bounded by that admission (012 §2, "Who may originate work").
3. The revival decision, its inputs (which documents were verified, which policy was consulted, and
   whether that policy verified against a pinned root) and its outcome are recorded locally, in the
   same class as the v1 receipt: evidence of a decision, not evidence of a right.
4. A failed, expired, revoked, ambiguously-rooted or unverifiable input fails closed: no revival,
   and no "retry with defaults".
5. No transport, provider, custodian, coordinator or FER result may satisfy 1–4 on its own.
6. A policy verification must name the root it verified against; an unverified or unpinned root is
   a refusal, not a warning.

## 3. Portability package boundary

**State portability is not authority portability.** A package moves *references and descriptions*;
it never moves a right to act.

### 3.1 Allow-list

| Item | Form | Limit |
| --- | --- | --- |
| Identity and lineage references | `instanceId`, `keyId`, participant profile `profile_ref` | References only; no private keys, no signing material, no identity assertion that a verifier could use as provenance. |
| Checkpoint references | `format`, `digest`, `epoch`, `size`, optionally custodian ids | Integrity is *claimed* by the announcer and must be attested by a custodian (§5) before anyone relies on it; `epoch` is required for any restorable archive (§8.3). Locations are not in the package: they are disclosed per D-14, not carried in a long-lived manifest. |
| Evidence references | opaque ids/digests of local decision, report and receipt records | References only. A reference does not make the evidence independent (012: reports ≠ independent evidence). |
| Contract and obligation references | identifiers of accepted contracts, obligations, deadlines | No contract content if it carries private scope disclosure rules; #162's privacy invariant applies. |
| Recovery instructions | human-readable text | Must be treated as untrusted input by any automated reader; never executed as a command. |
| Compatibility metadata | checkpoint formats, runtime versions, required capabilities | Descriptive. Must not be read as an offer or an approval. |
| Credential **references** | names/paths of credentials the restored runtime must *obtain on its own* | The reference names a place, never a value, and never names a decryption key (§8.2). A reference to a secret store is not a secret. |
| Deletion and retention references | the retention notice id a custodian signed, and the participant's own deletion rule id | References only; neither obliges the custodian until D-9 and D-13 are decided. |

### 3.2 Forbidden content

- Secrets: tokens, passwords, private keys, certificate private halves, session cookies, API keys.
- Short-lived signed URLs or any bearer material, including "just to fetch the archive" links; these
  are grants with an expiry, and a package is long-lived by definition.
- Credentials of any kind, including host-side credential references of another participant.
- Grants: delegations, revocations-in-advance, capability sets, pre-authorized scopes.
- Authority: Mandates, Tickets, Assignments, revival policies or their signing material, "who may revive me" decisions, approval records.
- Private repository names or exclusion lists not explicitly approved for disclosure (#162).
- Personal data beyond identifiers needed for the references above.
- Any document that the verifier would treat as a signed statement of the *source* participant;
  statements travel as signed documents (§1), not inside the package.

### 3.3 Package verification rules (proposed)

A package is read by a human or a local tool; it is not a trust artifact. If ever implemented, the
reader must: reconstruct every reference as a link to a signed document and verify it separately;
refuse unknown fields; never grant anything from the package; and never follow a location that
carries credentials, query-string secrets or a scheme it was not configured for. A package that
fails to verify is discarded whole, not partially used.

## 4. Single-active, replicas and lease

**Recommended: single-active is the default, and the default is a policy choice, not a protocol
guarantee.** The federation does not enforce single-active; each trust domain enforces it locally
by not running two live instances for one `instanceId` and one credential set. Replicas are
possible only as a deliberately non-serving copy (a checkpoint at rest), never as a second active
instance. This matches 012's statement that state is local and there is no shared execution
authority.

**Where the lease lives:** locally, inside one trust domain, protecting the resources and
credentials of that domain. A lease is a local coordination primitive — a fencing token that tells
a runtime "you are no longer the writer" for state this domain controls. It has the same epistemic
status as an OS lock: useful inside the boundary, meaningless to anyone outside it.

A lease is explicitly **not**: a trust token, a revival right, a proof of liveness to the
federation, or something a discovery verifier may consume. An expired or missing lease means "this
runtime writes nowhere", never "this instance may be revived". Fencing across a revival boundary
requires an anchor both sides trust; the federation has none yet, so **cross-instance fencing is
undefined** (D-8).

- **D-8 Single-active, replicas and fencing.** Whether single-active is a default or a
  policy-selected posture, and what anchors a fence if a participant ever runs in two habitats,
  is an owner decision. **Open**; no recommendation beyond "local only".
- **D-18 The handover window.** Between "the old habitat stopped" and "the new one is admitted"
  there is a window in which neither is the active instance. Whether the two habitats are ever
  allowed to overlap, and who may observe the gap, cannot be decided without D-8's anchor; the note
  records the window as undefined rather than inventing a coordinator for it.

## 5. Custodian and presence evidence

### 5.1 Who may say what

| Claim | Who signs | What a verifier may conclude |
| --- | --- | --- |
| "I am in lifecycle state X" | The participant (presence document) | The participant said so at `describedAt`; nothing about truth, reachability or authority. |
| "I have a checkpoint with format/digest/size, stored at these locations" | The participant (presence document) | What the participant believes about its own archive; not integrity. |
| "The archive at location L carries digest D at time T" | A custodian (custodian attestation) | Custodian-signed statement of availability/integrity as of `observedAt`; not consent, not permission, not liveness of the participant. |
| "I offer storage/compute of these formats, until `expiresAt`" | The habitat provider (offer) | A description of an offer; no commitment beyond the key that signed it. |

### 5.2 Custodian attestation kinds (closed set, proposed)

- `archive_available` — the custodian observed the archive at `observedAt`.
- `archive_integrity` — the bytes matched the claimed digest at `observedAt`.
- `retention_notice` — the custodian will stop holding, or has stopped holding, the archive; it
  carries no reason obligations and is not a ranking input.

A custodian may **never** attest to a participant's consent, lifecycle decision, identity
continuity, or readiness to resume. A valid custodian attestation cannot initiate a revival (§2.2).

### 5.3 Discovery must not become authority or ranking

Applied to this note's kinds, the v1 invariants carry over literally:

- a verified presence, offer or attestation enters no admission table, no Policy, no Mandate, no
  `Commands.at` path, and no revival decision without the §2 approval layer;
- no ordering, score or "preferred" mark is computed or stored; a verifier that ranks is out of
  contract;
- a stale or expired presence document lowers freshness and **never** silently refreshes;
- same instance + generation with different digests is a conflict, never a winner (as in #162).

- **D-9 Custodian contract.** What a custodian may attest, who pins custodian keys, what a
  retention claim obliges, and whether a custodian is a participant at all, are owner decisions.
  **Open**; this note fixes only the claim vocabulary above.

## 6. What would have to become true before implementation

1. **UIA status.** The owner states `uia/STATUS.md` is NOT_READY with 13 open decisions and 2
   blocked cases, and CORE-003 is not in the checkout. Revival therefore needs an explicit owner
   decision that it will be governed outside CORE-003 (§2.4 A1), or CORE-003 itself. This note
   chooses neither.
2. **A pre-signed policy, if A2 is ever chosen, must be well-formed on all of §2.5's rows** —
   signer and root, root establishment, rotation, revocation, expiry, local acceptance — none of
   which this repository or UIA currently provides. Without them A2 moves the undefined grant
   issuer into a key nobody can verify.
3. **D-6 credential revalidation**, which depends on 012 §7 prerequisite 6 (fail-closed delegation
   freshness) and on prerequisite 1 (host/Worker isolation) for any claim that surviving state is
   trustworthy at all.
4. **The checkpoint layer** (§8): encryption and key custody, rollback resistance, and deletion are
   all owner decisions, and the local state they would need does not exist.
5. **The discovery layer** (§9): existence leakage, spam and Sybil handling without ranking, and the
   liveness rule.
6. **The retrieval path and its evidence shape** (§10): what a custodian may return, and where a
   revival record anchors what it restored.
6. **D-8 and D-9** for the single-active and custodian layers.
7. **The owner confirms that the summary of the external specs in this note's header matches the
   specs**, since this write-up could not re-read them.

Until then the compatible answer is the one this note has: **discovery of dormancy is a set of new,
separate, signer-specific signed documents, none of which grants anything; revival is a local,
human-authorized act at the destination that carries references and no authority, because the only
alternative — a participant pre-signed policy — is a grant whose root, rotation and revocation are
undefined and UIA is not an available substrate for defining them; a checkpoint is only as safe as
its encryption, its rollback state and its deletion rule, none of which is defined; single-active
and leases stay inside one trust domain; and a custodian can attest to an archive, never to a
right.**

## 7. Open owner decisions, in one place

| Id | Decision | Smallest option on the table | Status |
| --- | --- | --- | --- |
| D-1 | Which revival option is adopted | A1 operator-only (fully defined today) | Open |
| D-2a | Signer and root key of a pre-signed policy | Announcement key, separate revival root, or two-key countersignature | Open |
| D-2b | How a destination learns that root | Out-of-band pinning only (others contradict the issue) | Open |
| D-2c | Rotation of that root | No rotation: new key means new policy and expiry | Open |
| D-2d | Revocation while the participant is dormant | Short expiry + positive renewal | Open |
| D-2e | Policy lifetime and renewal | Short lifetime comparable to the announcement cap | Open |
| D-2f | Local acceptance rule at the destination | Human operator decision, logged | Open |
| D-3 | Identity continuity across revival, and what a root would be a root of | — | Open |
| D-5 | Automatic revival | Not proposed; closed by this note | Closed (not proposed) |
| D-6 | Credentials after revival | Restored runtime obtains its own; old ones revoked or expired | Open |
| D-7 | Restoration is re-admission | Required | Proposed rule, needs owner sign-off |
| D-8 | Single-active default and cross-habitat fencing | Local lease only | Open |
| D-9 | Custodian contract | Claim vocabulary in §5.2 | Open |
| D-10 | Are lifecycle transitions protocol state, or only description | Description only | Open |
| D-11 | Checkpoint confidentiality model and key custody (§8.2) | Participant-held key, passed out of band at revival | Open |
| D-12 | Checkpoint rollback anchor and where it is anchored (§8.3) | New local state at the restorer, pinned out of band | Open |
| D-13 | Who may delete a checkpoint and how deletion is evidenced; whether an escrowed custodian key is acceptable (§8.2) | Deletion by the participant's operator, plus a signed retention notice from the custodian; no escrow | Open |
| D-14 | Existence-leak and minimal-metadata policy for a dormant participant (§9.1) | Minimal metadata, no locations, opt-in publication | Open |
| D-15 | Spam and Sybil handling without ranking (§9.2) | Per-source rate and size bounds, per-pinned-key quotas, no ordering | Open |
| D-16 | The liveness rule: what, if anything, archive availability says about presence (§9.3) | Nothing; they stay separate documents | Open |
| D-17 | Canonical package-manifest form, forbidden entries, and where the revived-state anchors live (§10.2) | Raw restored bytes plus digest, kept outside the member partition | Proposed; owner sign-off needed |
| D-18 | The handover window between two habitats (overlap allowed or not, who may observe the gap) (§4) | No overlap; gap visible only to the operators | Open |

## 8. Checkpoint confidentiality, integrity and rollback

The hypothesis names `format`, `digest`, `size` and `locations`. That is enough to *find* an
archive and not enough to *trust* it. A dormant checkpoint can contain memory, live secrets,
personal data and, in this repository's terms, the very state that 012 §7 prerequisite 1 says is
not yet isolated from a Worker. This section states what has to be decided; it invents no
mechanism.

### 8.1 What a digest does and does not prove

- **`digest` proves consistency with what the announcer claimed**, not authenticity and not
  freshness. A digest of an archive the announcer itself chose proves nothing about the content.
- **`digest` plus a custodian `archive_integrity` attestation** proves that *that custodian* saw
  *those bytes* at `observedAt` (§5). It still proves nothing about whether those bytes are the
  ones the participant wants restored.
- **`digest` does not stop an older, valid archive from being restored.** That is the rollback
  problem in §8.3.
- **`digest` says nothing about confidentiality.** Any of the readers on the path — custodian,
  habitat, transport — can read the bytes unless the payload is encrypted by the participant, and
  even then metadata (size, timing, instance id) leaks.

Checksum-only integrity is therefore recorded here as an **insufficient** design, not as an
option: it is the thing the hypothesis currently says, and it cannot carry the trust the word
"checkpoint" implies.

### 8.2 Confidentiality and key custody (D-11)

Concerns that must be answered, with the options as seen from here:

| Concern | Question | Options seen | Status |
| --- | --- | --- | --- |
| Payload encryption | Is the checkpoint encrypted by the participant before it leaves, or is confidentiality delegated to the custodian? | (i) participant-encrypted with a key the custodian never holds; (ii) custodian-encrypted at rest with the custodian holding the key; (iii) clear at rest, encrypted only in transit | **Open.** (i) is the only one where a custodian cannot read; it is recommended and not decided |
| Key custody | Who holds the decryption key while the participant is dormant, and where? | (i) the participant's own operator, offline; (ii) the custodian, in escrow; (iii) split between two custodians; (iv) derived from the revival root (§2.5) | **Open (D-11).** Any escrow turns the custodian into a confidentiality boundary and must then be named as one |
| Key loss | What does a lost key mean? | The archive is unreadable; the revival does not happen. Recorded as expected, not as a failure to be engineered around | **Open:** whether irrecoverable loss is acceptable is an owner decision, not a design choice |
| Key compromise | What does a compromised key mean? | Nothing in the federation can revoke it while the participant is dormant. The only lever is re-encryption before dormancy or a key the attacker does not have | **Open:** same revocation gap as §2.5 row 4 |
| Who may read | Which actors may decrypt, ever? | Participant operator, and a restored runtime acting for it. **Never** the custodian, a habitat provider, a transport, FER, the Gateway, or the agent here | Decidable part: set above |
| Deletion | Who may delete the archive, and how is deletion evidenced? | (i) the participant's operator only; (ii) the custodian under a `retention_notice` it signed (unilateral, but transparent); (iii) automatic by expiry | **Open (D-13).** A deletion that cannot be contested is a data-loss path, and custody agreements are outside this repository's scope |
| Retention claims | Does `retention_notice` oblige anyone? | No; it is a signed statement, and the custodian contract (D-9) is where any obligation would live | **Open (D-9)** |

The note does **not** propose a key-management scheme. The distance between "a digest and a
location" and "a safely stored, revocable, replay-proof, encrypted archive" is exactly the set of
decisions above.

### 8.3 Anti-rollback and replay (D-12)

A digest identifies bytes; it does not order them. An older, validly attested archive restores
cleanly and silently — the same failure class #162 already handles for announcements, where the
verifier keeps a `last-seen` generation and refuses a lower one.

The analogy is close enough to state what a checkpoint restorer would need, and to state that it
does not exist:

| #162 mechanism | Checkpoint analogue | Where it would live |
| --- | --- | --- |
| `generation` that changes only when content changes | A monotonic `epoch`/`generation` on the checkpoint, carried in the presence document and in the custodian attestation | Both documents (§1) |
| Local `last-seen` state per instance | A local *restore floor* per `instanceId`: the highest attested epoch this restorer has accepted or refused | At the restorer, new local state, never the transport and never the custodian |
| `rollback` refusal | Refuse any attested checkpoint whose epoch is below the floor, or whose epoch is not attested at all | Restorer |
| Conflict on same generation, different digest | Refuse; never choose | Restorer |
| Freshness ladder | Separate from the epoch: freshness says "the attestation is current", the epoch says "this is not an older state" | Verifier |

What this **cannot** do today, stated honestly:

- the floor is worthless if the restorer is new or has lost its state (a fresh habitat has no
  floor) — the epoch must then be anchored somewhere both the participant and the restorer pin,
  which is a trust anchor that does not exist (the same gap as the revival root, §2.5);
- a custodian that lies consistently can attest an old archive with a high epoch and there is no
  way to detect it without a second witness or a participant signature over the epoch sequence;
- **only the participant can define what "newer" means**; a habitat cannot.

**Nothing of this is implemented, and #162's `last-seen` record cannot be reused as a restore
floor** — it tracks announcements, not checkpoints, and it lives in a different verifier.

### 8.4 What is decidable here

Regardless of D-11 to D-13, a future checkpoint kind must: never carry a key or credential;
never carry a location that is also a credential (no signed URLs, §1.1); record its epoch in both
the announcement-side document and the custodian attestation, never in one only; and be refused
whole when any of its attestations is missing, expired or unanchored (fail closed, §2.7 rule 4).

## 9. Discovery privacy, spam and liveness

"Dormant remains discoverable" is itself a disclosure. A presence document tells anyone who reads
it that an instance exists, that it is not running, that it holds an archive, and — through
locations — roughly where. Weigh those disclosures against #162's privacy invariant, which already
keeps private scope out of announcements by default.

### 9.1 Existence leakage and minimal metadata (D-14)

| Disclosure | Who learns what | Options |
| --- | --- | --- |
| Existence of an instance | Anyone with read access to the transport (Git index, p2p, DHT) | (i) publish nothing absent: silence is the default and dormancy is disclosed only to pinned peers; (ii) publish a presence document with minimal metadata (instance id, lifecycle, no locations); (iii) publish fully, including locations and checkpoint digests |
| Location of the archive | Custodian identities and their locators | (i) omit from the presence document and share out of band with pinned peers; (ii) include custodian ids without locators; (iii) include locators |
| Shape of the state | Digest, size and format leak content properties | (i) omit size; (ii) bucket size; (iii) include it — the digest is much harder to remove and is still a content oracle for guessable plaintext |
| Who is dormant now | Anyone reading the transport | **Not** deducible from archive availability (§9.3) and **not** from a stale document alone |

None of these is decided. The recommended minimum is (i)/(ii): a dormant participant publishes
minimal metadata to pinned peers, and never locations. **Open (D-14).**

### 9.2 Spam and Sybil resistance without ranking (D-15)

The issue forbids ranking, and ranking is the obvious anti-spam tool, so the note separates the
two: **bounds are not ranks.**

- **Allowed, because it is not ranking:** per-source rate and size bounds; per-pinned-key quotas
  on how many offers and attestations are stored; refusing unsigned or unpinned documents
  entirely (already the v1 model); bounding stored presence views per instance; expiry that
  removes rather than demotes; keeping the *set* unordered.
- **Not allowed:** sorting, scoring, "preferred", tie-breaking by any heuristic, or a threshold
  that turns volume into trust.
- **Sybil handling without a registry:** a Sybil is indistinguishable from a new participant by
  design, because there is no identity substrate (UIA NOT_READY). The only local defence is that a
  human matches offers to habitats they already trust, and that nothing is auto-accepted. A key
  pinned out of band is one trust decision; a thousand unpinned keys are still worthless.

**Open (D-15):** the exact bounds, and whether a "many unpinned offers" condition should be
surfaced to a human as a phenomenon (not a score).

### 9.3 Liveness rule (D-16)

The rule this note proposes is a **separation**, not a heuristic:

- **Archive availability ≠ participant presence.** A custodian's `archive_available` says the
  archive is readable; it says nothing about whether the participant is dormant, dead, or already
  revived elsewhere.
- **Presence ≠ liveness.** A presence document says the participant *said* it was in a state at
  `describedAt`; after `expiresAt` it is stale and must not be silently refreshed (the v1 rule).
- **There is no liveness signal available to the federation.** The participant's own announcement
  proves it can sign and publish; that is the closest thing to it, and it is not what dormancy
  needs. No verifier may infer "dormant" or "dead" from silence; it may only report "no current
  document".
- **A revival decision never depends on availability.** Otherwise the party that keeps the archive
  controls who is believed dead.

**Open (D-16):** whether any of these separations should later be relaxed, and if so by what
independent evidence — which does not exist today.

## 10. Retrieval and presence anchoring (added during review)

Two surfaces the earlier sections imply were made explicit by the owner's review. Neither
introduces a new authority; both remove a way for a payload to become one.

### 10.1 Retrieval: locations and evidence, never rights

Requesting a checkpoint from a pinned custodian is an ordinary request, not a recovery operation.
Retrieval returns **bytes and custodian evidence only**, the same class as a #162 announcement
fetch:

| A retrieval request may carry | A retrieval request may never carry |
| --- | --- |
| opaque location handle, expected digest and epoch, a size bound | a token, credential, cookie, signed URL or any bearer material |
| the requesting party's operational id, and a free-text purpose label | a grant, approval, delegation, revival decision, or a claim that the participant may resume |
| the expected custodian attestation (kind and `observedAt` window) | a right to decrypt: the decryption key is never on this path (§8.2) |

| A retrieval result may carry | A retrieval result may never carry |
| --- | --- |
| archive bytes (encrypted as in §8.2), their digest and epoch, bounded by size | credentials, grants or authority of any kind |
| the custodian's signed attestation for those exact bytes at `observedAt` | a participant's consent, approval or readiness |
| a refusal with a reason (unavailable, digest mismatch, retention ended) | a partial result: no bytes without an attestation |

A custodian that cannot produce **both** the bytes and an attestation yields a refusal. A request
id is a correlation label, not a capability. Publishing a location decides whether anyone can fetch
the payload at all; decrypting it is a separate, participant-side decision (§8.2, D-11).

### 10.2 Presence anchoring of the portability package's evidence

After a revival, an operator reads the portability package (§3) and records what was restored. If
that record is to be checkable later, it must be anchored to **bytes**, not to a store: the local
revival record keeps the exact **restored bytes** of the package manifest and their digest, held
outside any single member's partition, so a member cannot rewrite what it published. This is the
same evidence shape as the FER Stage A bundle, where host-owned copies are authoritative and
in-bundle copies are not ([FER Stage A §3](../experiments/2026-12-24-fer-stage-a-poc.md)).

The canonical form of the manifest, the canonical forbidden entry, and where the per-file anchors
live are **D-17**; this note does not fix them.
