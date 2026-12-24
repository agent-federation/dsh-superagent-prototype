# 018 Federation trust lifecycle v1

**Status: decision (design only). No implementation, no runtime change, no trust or authority transfer.**

This record answers [agent-federation/dsh-superagent-prototype#171](https://github.com/agent-federation/dsh-superagent-prototype/issues/171) against `main` at
[`7eaa662`](https://github.com/agent-federation/dsh-superagent-prototype/commit/7eaa662). It defines the v1 trust-lifecycle contract for the
signed discovery announcement proven in [#162](https://github.com/agent-federation/dsh-superagent-prototype/issues/162) (A-side verifier
[`src/federation/verify.ts`](../src/federation/verify.ts), CLI [`scripts/federation-verify.ts`](../scripts/federation-verify.ts), vectors in
[`tests/federation-verify.spec.ts`](../tests/federation-verify.spec.ts)). Implementation is a separate slice ([section 16](#16-next-implementation-slice)).

This revision answers the final P2 review on #171 (2026-12-24, comment #8022742277) and the earlier design reviews: "Design review — Changes required", the follow-up after comment #8021689297, the review after comment #8022194107, the review after comment #8022463218, and the review after comment #8022663979.
The `tests/fixtures/federation-lifecycle/` directory holds the executable vectors, `src/federation/dupjson.ts` the duplicate-aware JSON check
and `src/federation/lifecycle.ts` the design model that runs them; none of them is wired into the CLI, the plugin or `cordis.patch.yml`, and
none of them is an integrated verifier. What changed is listed in [section 18](#18-revision-notes): one unchanged `contentDigest`, one
rotation-authorization model over a separate signed `trust-transition` document, three separately authorized revision operations
(heartbeat, content update, rotation), one overlap policy with a hard 72 h bound, a retained pin history with its guarantee stated exactly, a
rebootstrap witness whose only security condition is acceptance at verification time (its instant is a signed claim), a window clock that
runs from first successful observation, and duplicate detection on decoded member names.

The verifier discussed here is the out-of-band operator CLI of #162. Nothing in this record makes dsh-superagent a federation trust anchor, a
participant or a policy input. A receipt remains `suggested, not authorized`; a human still decides whether to follow it and the destination
still admits independently. The vocabulary is fixed here and used everywhere:

```text
assertedBy ≠ acceptedBy ≠ verifiedAgainst ≠ authorizes
```

## Status vocabulary

Every decision below carries one label from [012](012-federation-boundary.md):

| Label | Meaning |
| --- | --- |
| **Implemented** | Exists in host code at `7eaa662` and is exercised by tests. |
| **Executable** | Implemented in the model for this record and exercised by executable fixtures/tests, without a production verifier change. |
| **Decided** | Fixed by this record; nothing enforces it until the implementation slice lands. |
| **Proposed** | Suggested for a later slice or conditional; not part of the v1 contract. |
| **Open** | Deliberately not decided here; the named question is recorded instead. |

## 1. Decision summary

| # | Decision | Label |
| --- | --- | --- |
| D1 | A key and an instance are each in exactly one state ([section 5](#5-state-machine)); freshness and trust status are separate dimensions ([section 6](#6-freshness-and-trust-status-alerts-are-derivations-decided)), and every combination has one verifier decision. | Decided |
| D2 | Trust is rooted only in an **accepted pin**: a versioned, digested operator artifact. The verifier decides only against the accepted pin. | Decided |
| D3 | Two signed documents feed trust, and neither mutates it: `trust-update` (key-set **proposal**) and `trust-transition` (rotation **proposal**). The verifier validates them against the accepted pin and writes a proposal receipt; an operator accepts an update into a new pin version. | Decided |
| D4 | The #162 `contentDigest` is **unchanged byte for byte** — it still contains `keyId`. Rotation binding uses a separate domain, `epochKey` ([section 9](#9-content-identity-rotation-binding-and-replay-decided-executable)). | Decided |
| D5 | One revision-authorization model in three operations ([section 5.4](#54-the-three-revision-operations-decided-executable)): a heartbeat is signed by the key that published the accepted content, an ordinary content update by the key that owns the accepted epoch, and a rotation only by that same key's `trust-transition`, whose revision the promoted successor signs inside the window. A key without revision authority signs **nothing but** content it already published. | Decided |
| D6 | Revocation is appended and read-time effective: a publisher's `revoked[]` proposal (accepted into the pin) or an operator revocation in the pin. No unrevocation; conflicting revocation statements fail closed to a new operator pin. | Decided |
| D7 | A missing, truncated, corrupted or older pin or state store never re-bootstraps silently: the bootstrap trust root is already in the pin history, otherwise a new pin version signed by two keys is required ([section 12](#12-state-integrity-backup-pin-history-and-rebootstrap-decided)). | Decided |
| D8 | Staleness is produced by a separate `federation-watch` reader as a **derivation** of freshness and trust status; the verifier never checks the peer, and no part of this design claims liveness. | Decided |
| D9 | Multi-publisher trust is one accepted pin per instance, each with a scope; duplicate JSON member names are refused by a duplicate-aware parser; duplicate IDs across files are refused; byte-identical copies collapse. | Decided |
| D10 | Migration needs no protocol fork: the #162 trust and state files are read directly, and the first accepted pin is the A-side bootstrap artifact. | Decided |
| D11 | The JCS/Ed25519 contract is unchanged, and so is the announcement schema: no new member is added to an announcement. `trust-update`, `trust-transition` and `federation-pin` are separate strict documents over the same construction, and a #162 verifier that sees one rejects it fail-closed. | Decided |
| D12 | Digest-committed fixtures (`tests/fixtures/federation-lifecycle/`, `FIXTURES.json`) are consumed by the design model and, later, by the verifier tests; hand-edited JSON alone is not a vector. | Decided |
| D13 | Epoch rules are explicit: the epoch is verifier state (not an announcement member), it increases by exactly one per accepted rotation and never for a content update, and repeated, skipped and out-of-order documents resolve deterministically ([section 9](#9-content-identity-rotation-binding-and-replay-decided-executable)). | Decided |
| D14 | Overlap of key validity is permitted only as a bounded make-before-break handover, limited by `OVERLAP_MAX_MS` (72 h) independently of `rotationGrace`, enforced by the epoch-owner rule and by refusing a validity change without an effective revocation; pin history is retained in the pin, so its absence fails closed, and what it proves is stated exactly (digest-chain consistency, not historical contents) ([sections 8.1](#81-the-rotation-sequence), [11](#11-scope-multi-publisher-and-duplicate-handling-decided), [12.2](#122-pin-history-retention-and-verification)). | Decided |

## 2. What #162 established — Implemented

Read from the code at `7eaa662`; this is the baseline the lifecycle extends and preserves.

- **Signed bytes.** Ed25519 over `JCS(announcement without signature)`, including `issuedAt`/`expiresAt` and `keyId` ([`announcement.ts`](../src/federation/announcement.ts)).
- **Content digest.** `SHA-256("dsh-federation-announcement:v1" ‖ 0x00 ‖ JCS(announcement without signature, issuedAt, expiresAt))`. The content **contains `keyId`**. A heartbeat changes freshness, not the digest.
- **Trust anchor.** One `FederationTrust` per run: `instanceId`, `keyId`, one public key (PEM or 32 raw base64url bytes) and the single repository A accepts.
- **Order.** schema → instance → key → signature → time (`issuedAt` ≤ now + 5 min, lifetime ≤ 24 h, `expiresAt` > now) → scope → generation ladder.
- **Generation ladder.** Higher generation → `suggested`; same generation + same digest → `idempotent`; same generation + different digest → `conflict`; lower generation → `rollback`. Refused observations never advance state.
- **State.** `{ "<instanceId>": { generation, contentDigest } }`, written only on `suggested`, under an exclusive `<state>.lock`.
- **Receipt.** `decision`, `suggested`, `authorized: false`, `observedAnnouncementDigest` over the exact bytes, freshness `current`/`lagging`/`stale`/`unknown` and a stable failure code.

The gaps #171 names are what #162 deliberately left out: no rotation, no revocation, no stale alert, no multi-publisher policy. v1 fills them
**around** this baseline, never by editing it (vectors `V-1`, `V-1h` in [section 14](#14-test-vectors-executables-design-model)).

## 3. Vocabulary

| Term | Meaning | Where it lives |
| --- | --- | --- |
| Accepted pin | The operator-owned, versioned, digested trust artifact that the verifier trusts. `version` increases by one per acceptance; `previous` binds the replaced pin; `source` names the proposal it accepted. | `federation-pin` file, `P-1`… in [section 14](#14-test-vectors-executables-design-model) |
| Pin digest | `SHA-256(JCS(pin document))` over the whole pin including `version`, `updatedAt` and `source`. | Pin file |
| `trust-update` | A publisher's signed **proposal** of a key set and revocations. It never changes trust by itself. | Signed document (`V-9`, `V-10`) |
| `trust-transition` | A publisher's signed **proposal** that one key starts replacing another, with epoch rules. It never changes trust by itself. | Signed document (`V-3`, `V-4`) |
| Proposal receipt | The verifier's output for a reviewed proposal: check results, the `effect` it would have, and the expected prior pin `version`/digest it was checked against. | Verifier output |
| Key record | One published key of the accepted pin: `keyId`, `publicKey`, `from`, `until`, `acceptedAt`. | Pin |
| Revocation entry | `keyId`, `effectiveAt`, `reason`, optional `supersededBy`. Append-only. | Pin, `trust-update` |
| Overlap bound | `OVERLAP_MAX_MS` = 72 h: the longest two accepted keys may be usable together. Checked at acceptance (`overlap_unbounded`) and at verification (`overlap_expired`). | [section 8.1](#81-the-rotation-sequence) |
| Accepted chain | The ordered key records of one instance in the accepted pin, `from` ascending; the last accepted record that is not revoked is the current key. | Pin |
| Publisher binding | The content A stored and the `epochKey` a transition names over it at the new epoch: what lets the verifier know which revision a transition introduces. | `trust-transition` (`V-3`, `V-4`), state store |
| Transition window | From the moment A observes and validates a `trust-transition` whose `from` is the accepted content and whose `next.keyId` is in the pin, to the moment the revision signed by that `next.keyId` is accepted, or until `rotationGrace` elapses. It starts with the transition document, never with a field of an announcement. | State store |
| Freshness | `current` / `lagging` / `stale` / `unknown` of an observed announcement. | Receipt |
| Trust status | `active` / `expiring` / `superseded` / `rotation_pending` / `rotation_review` / `lapsed` / `revocation_pending` / `revoked` / `expired` of an instance under the accepted pin. | Receipt, watch |
| `transitionObservedAt` | The verifier's local time at the first successful validation of an open transition; the only clock `rotationGrace` runs from. Persisted with the observed transition's digest. | State store |
| Stale alert | A watch alert derived from one freshness/trust-status pair; produced by the `federation-watch` reader, owned by the operator of A. | Watch log |

## 4. Trust model: proposal, acceptance, verification

Separate the three operations the earlier draft blended ([design review P0-4](#18-revision-notes)):

| Operation | Who | Artifact | Effect on trust |
| --- | --- | --- | --- |
| Assert | Publisher | signed `trust-update` or `trust-transition` | none — a proposal |
| Accept | Operator of A | `federation-pin` version *n+1* | replaces the accepted pin; requires the authority rules of [section 7](#7-trust-updates-and-pin-acceptance-decided) |
| Verify | Verifier | receipt | decides announcements against the accepted pin only |

```text
publisher                         A (operator + verifier)
trust-update ──┐
               ├─► verifyProposal(pin) ─► proposal receipt (effect, expected prior pin)
trust-transition┘                                   │
                                                    ▼  operator accepts
                                      new pin version n+1 (previous: n, digest; history: chain)
                                                    │
announcement ─────────────────────────────────┐     ▼
                                               └─► observeAnnouncement(pin, state)
```

**Versioning, replay protection and binding (Decided).** The accepted pin is the only authority. It is a plain JSON document in `JCS`
form:

- `version` — positive integer, increments by exactly one per acceptance;
- `previous` — `{ version, digest }` of the pin it replaced, or `null` for a bootstrap pin;
- `history` — the retained ancestors, oldest first, one `{ version, digest, updatedAt, previousDigest }` per replaced pin down to the
  bootstrap pin ([section 12.2](#122-pin-history-retention-and-verification));
- `source` — `{ trustUpdate }` (the `trustUpdateDigest` it accepted) plus `{ transition }` when a transition was the evidence for a key's
  `acceptedAt`;
- `updatedAt` — the acceptance instant, and `keys[].acceptedAt` per key;
- the pin has **no signature of its own**: who accepted it is an operational statement, not a cryptographic one. `assertedBy` is the
  publisher, `acceptedBy` is the operator, and mixing them would claim an authority the artifact does not carry. The one place two
  signatures are required (a witness rebootstrap) is defined as a separate signed artifact in [section 12.3](#123-the-rebootstrap-witness).

A pin whose `previous.version` is not `version - 1`, whose `previous.digest` is not the digest of the previous pin, whose `updatedAt` goes
backwards, whose `version` does not exceed the last accepted version, or whose `history` is not the contiguous chain that ends at
`previous.digest` is refused (`pin_stale`, `pin_history_unavailable`) and never consulted. A proposal receipt records the accepted pin
`version` and digest it was produced against; accepting it against any other pin version is refused (`pin_changed`) and the operator
re-reviews. There is no "latest update wins": an older `trust-update` cannot restore a revoked key or roll back the pin because the pin only
changes through an operator acceptance and its `previous`/`history` chain is monotonic.

**Bootstrap (Decided).** The first pin (version 1) is delivered out of band, like the #162 trust file, and carries `previous: null` and
`history: []`. Its authority comes from the operator, not from any publisher document.

## 5. State machine

### 5.1 Key states (A-side, per accepted instance) — Decided

Computed from the accepted pin and `now`; there are no background transitions.

| State | Definition under the accepted pin | Usable to | Failure code |
| --- | --- | --- | --- |
| `accepted` | Key record in the pin, `from ≤ now`, no `until` or `now < until`, no effective revocation. | Sign announcements of the pinned scope; sign proposals. Its **revision authority** (who may sign new content) is decided per epoch by [section 8](#8-key-rotation-and-the-three-revision-operations-decided-executable), not by `from`. | — |
| `expiring` | `accepted` and `until`/`effectiveAt` within `anchorLagging` (15 min). Informational; still `accepted` for verification. | As `accepted`. | — |
| `revoked` | An effective revocation covers the key: `now ≥ effectiveAt`. | Nothing. | `revoked_key` |
| `ended` | `until ≤ now` and not revoked. | Nothing. | `expired_key` |
| `not_in_pin` | `keyId` is not in the accepted pin. | Nothing; a proposal naming it is a proposal, not trust. | `unknown_key` / `untrusted_key` |
| `unregistered` | A key appears in a published `trust-update` or `trust-transition` but not in the accepted pin. | Nothing. **Discovery is not acceptance.** | `untrusted_key` |

The **current** key is the key that owns the accepted epoch: `currentKey(pin, now)` returns the latest key by `from` that is accepted now.
Being current is necessary but not sufficient for signing new content; [section 8](#8-key-rotation-and-the-three-revision-operations-decided-executable)
defines which key owns the accepted epoch and which key a revision must be signed by.

### 5.2 Instance trust status — Decided

Derived from the accepted pin, the state store and `now`. Exactly one value per evaluation. The status is a *derivation*: it reports what A
believes about the instance, and the decision for one announcement is made by
[section 5.4](#54-the-three-revision-operations-decided-executable), not by this table.

| Status | Derivation | Suggestion outcome |
| --- | --- | --- |
| `rotation_pending` | The last accepted epoch's key published a well-formed `trust-transition` that names the last accepted content and a successor in the pin, the window is open, and the promoted successor's revision has not been accepted. | Heartbeats of the accepted content stay `idempotent`; a revision signed by the promoted successor inside the window is `suggested`; anything else is refused; `transition_proposed` alert. |
| `rotation_review` | The window is open and the promoted successor's revision was accepted in this evaluation, or the transition proposes a key that is not yet in the pin (then refused `untrusted_key` until the operator accepts it). | The accepted revision is reported with `trustStatus: rotation_review`; `transition_effective` alert. |
| `active` | No open window; a current accepted key exists. | Full ladder. |
| `expiring` | As `active`, with the current key `expiring`. | Full ladder, `anchor_expiring` alert. |
| `revoked` | The current key has an effective revocation and no successor is accepted. | `revoked_key`, no suggestion. |
| `expired` | Every accepted key is `ended` or `revoked`, or the instance anchor `expiresAt` passed. | `expired_anchor` / `expired_key`. |
| `lapsed` | A window stayed open longer than `rotationGrace` (6 h). | The revision that does not close it is refused (`anchor_lapsed`); the operator must accept the successor or retire the instance. |
| `revocation_pending` | Two accepted keys have overlapped longer than `OVERLAP_MAX_MS` (72 h). | The later key is refused (`overlap_expired`) until the predecessor's retirement is accepted; everything else decides as `active`. |

The transition from `rotation_pending` to `rotation_review` is the acceptance of the revision that closes the window; the transition to
`active` is the next evaluation after the window closed. Discovery of a key never moves the state by itself.

### 5.3 Decision order — Decided

Verification order (fixed, for every announcement; a step that fails never reaches the next):

1. Parse with the unmodified strict #162 schema, after the duplicate-member check on **decoded** names
   ([section 11](#11-scope-multi-publisher-and-duplicate-handling-decided)): `invalid_schema`, `duplicate_member`.
2. `instanceId` is in the accepted pin (`untrusted_instance`).
3. The signer is in the accepted pin and usable now: unknown key (`untrusted_key`), revoked (`revoked_key`), ended (`expired_key`).
4. Ed25519 signature with that accepted key (`invalid_signature`). The key is never taken from a proposal.
5. Time: `issuedAt` ≤ now + 5 min (`issued_in_future`), `expiresAt > issuedAt` (`invalid_timestamp`), lifetime ≤ 24 h (`too_long`),
   `expiresAt > now` (`expired`).
6. Which of the three operations the document is, and whether this key may perform it
   ([section 5.4](#54-the-three-revision-operations-decided-executable)).
7. Scope equals the pin's scope (`outside_scope`).
8. The generation ladder: higher → `suggested`; equal + equal digest → `idempotent`; lower → `rollback`.

### 5.4 The three revision operations — Decided, executable

One announcement is one of three operations, and each has its own authorization. Content revision and key rotation are **independent**:
rotation always needs a transition, content never does.

| Operation | What it is | Who may sign it | State effect |
| --- | --- | --- | --- |
| **Heartbeat** | Exactly the accepted content: same `generation`, same `contentDigest` (so the same key), new `issuedAt`/`expiresAt`. | The key that published the accepted content. | `idempotent`; nothing changes |
| **Content update** | Same key (same `keyId`), higher `generation`, new content. | The key that owns the accepted epoch. No transition, no window. | `suggested`; epoch unchanged; `transition` unchanged |
| **Rotation** | A `trust-transition` signed by the accepted epoch's key, observed with the revision signed by the promoted successor. | Transition: accepted epoch's key. Revision: the transition's `next.keyId`. | `suggested`; epoch + 1; `transition` = the transition digest |

| Situation | Freshness / trust status | Decision | Failure | State change |
| --- | --- | --- | --- | --- |
| First observation, no accepted content, key started | any / `active` | `suggested` | — | accept content, epoch 1 |
| Heartbeat of the accepted content by its own key | any / unchanged | `idempotent` | — | none |
| Content update by the accepted epoch's key, higher generation | any / `active` | `suggested` | — | accept content, epoch unchanged |
| Content update by the accepted epoch's key, lower generation | any / `active` | `rollback` | `rollback` | none |
| Any revision by a key that holds no authority over the accepted epoch | any | refused | `rotation_pending` (`anchor_lapsed` once the window lapsed) | none |
| Rotation: promoted successor's revision, window open, transition binds the stored content at epoch + 1 and its target generation | any / `rotation_pending` → `rotation_review` | `suggested` | — | accept content, epoch + 1 |
| Rotation: window open, transition does not bind the stored content | any | `conflict` | `transition_mismatch` | none |
| Rotation: window open, transition names another target generation | any | `conflict` | `transition_mismatch` | none |
| Promoted successor, no observed transition | any / `rotation_pending` | refused | `rotation_pending` | none |
| Successor key not in the pin | any | refused | `untrusted_key` | none |
| Accepted keys overlapped past the 72 h bound, signer is the later key | any / `revocation_pending` | refused | `overlap_expired` | none |
| Key `revoked` | — | refused | `revoked_key` | none |
| Key `ended` | — | refused | `expired_key` | none |
| Instance `lapsed` | — | refused | `anchor_lapsed` | none |
| Instance anchor expired | — | refused | `expired_anchor` | none |
| Announcement expired | `stale` / any | `expired` | `expired` | none |

Freshness never changes the decision: a `lagging` announcement decides exactly like a `current` one; a `stale` one is `expired` because of time,
not because of an alert. The heartbeat row is checked before the time rows only for *evidence* reporting; the model applies steps 1–5 first, so
an expired heartbeat is `expired`, never `idempotent`.

**Vectors.** `U1` (heartbeat `V-2h`, `idempotent`), `U2` (content update `V-17` under `b-2027-01` after E2 is accepted, `suggested`, epoch
unchanged), `U3` (rotation `V-5` + `V-3`, `suggested`, epoch + 1), with negatives `U1n` (heartbeat of superseded content → `rollback`),
`U2n` (content update signed by a key that does not own the accepted epoch → `rotation_pending`), `U3n` (`V-15` without a transition →
`rotation_pending`; `V-3b` as the transition → `transition_mismatch`).

## 6. Freshness and trust status; alerts are derivations — Decided

The earlier draft used one label for four dimensions. v1 keeps them separate:

| Dimension | Values | Source |
| --- | --- | --- |
| Freshness of an observation | `current`, `lagging` (≤ 4 h to `expiresAt`), `stale` (`expiresAt ≤ now`), `unknown` (unparsable/refused before time checks) | Receipt, from the announcement and `now` |
| Key status | `accepted`, `expiring` | Accepted pin and `now` |
| Instance trust status | `active`, `expiring`, `rotation_pending`, `rotation_review`, `revoked`, `expired`, `lapsed` | Accepted pin, state store, proposals |
| Alerts | `announcement_lagging`, `announcement_stale`, `anchor_expiring`, `transition_proposed`, `transition_effective`, `anchor_lapsed`, `anchor_expired`, `key_revoked` | `federation-watch` derivation |

**Derivation (Decided).**

| Alert | Condition |
| --- | --- |
| `announcement_lagging` | The last accepted announcement is `lagging` and nothing newer was accepted. |
| `announcement_stale` | The last accepted announcement has `expiresAt ≤ now`, and every later observation was refused. |
| `anchor_expiring` | Trust status `expiring`. |
| `transition_proposed` | Trust status `rotation_pending` with a valid `trust-transition` proposal stored. |
| `transition_effective` | Trust status `rotation_review`. |
| `anchor_lapsed` | Trust status `lapsed`. |
| `anchor_expired` | Trust status `expired`. |
| `key_revoked` | Trust status `revoked`. |

At most one alert per (instance, alert kind, transition), with a per-instance `notBefore` de-duplication in the watch store. A stale
announcement never implies that a key is untrusted: `announcement_stale` with `active` trust status is exactly what a publisher that is late looks
like, and it is also what a publisher that is down looks like; the alert says only "the declaration was not refreshed".

**Owner and observability (Decided).** Producer: the opt-in `federation-watch` reader on the federation host. Recipient: the **operator of A**. A
record per evaluation and per transition goes to an append-only `federation-watch.jsonl` (`instanceId`, pin `version`, freshness, trust
status, alert, `observedAt`, `lastAcceptedExpiresAt`); the alert leaves through the deployment's operator channel. Liveness remains unclaimed:
absence of an alert is not evidence that the publisher is alive, reachable or correct.

**Thresholds (Decided).** The #162 announcement lifetime (24 h), lagging window (4 h) and skew (5 min) stay; `anchorLagging = 15 min` and
`rotationGrace = 6 h` are v1 values, and both are configuration constants, not protocol values.

## 7. Trust updates and pin acceptance — Decided

### 7.1 `trust-update`: the proposal document

```json
{"kind":"trust-update","instanceId":"ci-ownima-dsh-c3","publishedAt":"2026-12-24T04:00:00.000Z","keys":[{"keyId":"b-2026-12","publicKey":"3OSkFL7VrZ-oxYp3mrcP8c0kyT0p8Rgldmn9pgFLUM8","from":"2026-12-01T00:00:00.000Z","until":"2026-12-27T00:00:00.000Z"},{"keyId":"b-2027-01","publicKey":"fYMVeYKiD4XKRmi3SZSWtAWfol9KT9v4jKKJfv9nGlw","from":"2026-12-24T05:00:00.000Z","until":null}],"revoked":[],"signature":"VSMSjyp2tKIflM7jB0lUtPDd8dhkCGSROYLcAqNssGFN1e4HfZlsp0d1NTsXb7LkZBB6oolkKtd1NXNZ2KtPBg"}
```

(`V-9`; the `trustUpdateDigest` is `eadfa20d…2ad0`.)

| Field | Rule |
| --- | --- |
| `kind`, `instanceId` | Strict; an instance that is not in the accepted pin yields `untrusted_instance` and no receipt. |
| `publishedAt` | #162 timestamp; ≤ the acceptance time + 5 min (`issued_in_future`). |
| `keys[]` | The **complete** proposed key set, `keyId`, `publicKey` (PEM or 32 raw base64url), `from`, `until`. |
| `revoked[]` | `keyId`, `effectiveAt`, `reason` (`rotation`, `retired`, `other`), optional `supersededBy`. |
| `signature` | By a key accepted in the pin at review time (verifyProposal step 2). |

`trustUpdateDigest = SHA-256(JCS(document without signature))` — no domain prefix, so an earlier digest stays comparable. A trust update
carries **no** prior-pin field: the prior-pin binding is created at acceptance, in the pin (`source`, `previous`). That is deliberate: a
publisher cannot know A's pin version, and a proposal that claimed one would be a claim, not evidence.

### 7.2 `verifyProposal(pin, documents[])` — Decided

Stateless; it reads the accepted pin, the state store (read-only) and the proposals, and writes one receipt per proposal and one summary:

1. **Parse** each proposal strictly (`invalid_schema`, `duplicate_member`), refuse a future `publishedAt` (`issued_in_future`).
2. **Authenticate**: the signature must verify with a key `accepted` in the pin and usable now (`untrusted_key`, `expired_key`, `revoked_key`).
   For a `trust-transition` the signer must be `from.keyId` (`transition_mismatch`) and must not be `next.keyId` — a key can never promote
   itself (`transition_mismatch`) — and must be the **current** accepted key (`not_current_key`).
3. **Content checks**:
   - one key per `publicKey` and one public key per `keyId` across the proposal and the pin (`key_set_conflict`; `V-12` registers
     `b-2027-01` with `b-2026-12`'s public key);
   - a proposal never removes an accepted key that is not in its own `revoked[]` list, and never changes `publicKey`/`from` of an
     accepted key (`key_set_conflict`);
   - a revocation is appended only; the publisher cannot un-revoke a key or move an existing `effectiveAt`; a different `effectiveAt` for
     the same key is `revocation_conflict` and the proposal is not acceptable (`V-18`);
   - a proposal may not list the same revocation twice (`revocation_conflict`, `V-19`);
   - a transition's `from` must name the last accepted key, generation and contentDigest of the state store (`transition_mismatch`), and its
     `next.keyId` must already be in the pin — a review never accepts a key and its transition in one step (`transition_order`, `V-3` alone);
4. **Compute the effect**: for `trust-update`, the new key set and revocation list as they would be stored; for `trust-transition`, the
   `acceptedAt` that would be recorded for `next.keyId` and the epoch window that opens.
5. **Bind to the prior pin**: the receipt states `checkedAgainst: { version, digest }`, and acceptance of that receipt against any other pin
   version is refused (`pin_changed`).
6. **Stale and replayed proposals**: a proposal whose effect is already contained in the pin (same key set, same revocations) is
   `already_accepted` (`V-11`) with no action; a proposal older than the pin's `source` is `stale_proposal`; a proposal that would remove
   or re-sign an accepted key is `key_set_conflict`. None of these can move the pin.

**Acceptance (Decided).** `trust-accept` writes pin *n+1* only if the proposal receipt was produced against pin *n*, the previous pin file is
unchanged (same digest), and the proposal is acceptable. It sets `previous: { version: n, digest }`, `source`, per-key `acceptedAt`. Accepting a
transition for `next.keyId` **also requires** that key to be present in the pin as accepted (a `trust-update` acceptance first, or a
pin bootstrap naming it): the operator accepts a key and a transition separately, and the verifier refuses a transition accepted for the same
acceptance as its own key (`transition_order`). Vectors: `P-1` → (review `V-9`, verify `V-3`) → `P-2` → (review `V-10`) → `P-3`.

### 7.3 What the verifier never does

It never writes the pin from a proposal, never accepts a key seen in a proposal as trusted, and never treats `trust-update` or
`trust-transition` as authority. `assertedBy` is the document's signature; `acceptedBy` is the pin. The verifier prints both in every proposal
receipt.

## 8. Key rotation and the three revision operations — Decided, executable

### 8.1 The rotation sequence

```text
(1) key proposal            (2) operator acceptance        (3) the revision that closes the window
trust-update  V-9           review V-9 (no transition)      announcement E2, signed by b-2027-01 (V-5)
b-2026-12 ────────────────► pin P-1 → P-2                   transition T1 = V-3 evaluated with it
                            (b-2027-01 accepted, not started yet: from 2026-12-24T05:00)
(4) old key withdrawn       (5) optional later revision
trust-update  V-10          content update V-17 (same key, no transition)
pin P-2 → P-3
```

1. **Publish the key.** The publisher proposes `next.keyId` in a `trust-update` (`V-9`, `b-2027-01` from `2026-12-24T05:00`).
2. **Operator accepts the key.** `verifyProposal` on `V-9` alone (`review: no transition`) and `trust-accept` produce pin *P-2*. The key is
   `accepted`; a revision from it is still refused until its transition is observed (scenario `U3n`).
3. **Publish the transition.** Only the key that owns the accepted epoch (`b-2026-12`) signs a `trust-transition` (`V-3`). It names the
   replaced content (`from.generation`, `from.contentDigest`), the successor, the successor's generation and `epochKey` — the binding of the
   replaced content at the new epoch (`d0ed62c1…391b`, [section 9](#9-content-identity-rotation-binding-and-replay-decided-executable)).
4. **Publish the revision.** The successor signs the next revision (`V-5`, a new service version) while the transition window is open
   (`rotationGrace` from `transitionObservedAt`, the window clock below). The verifier accepts it as `suggested`, records `epoch = 2` and
   closes the window.
5. **Withdraw the old key.** The publisher proposes `revoked[]` with an explicit `effectiveAt` after the successor's start (`V-10`); the
   operator accepts it into *P-3*. Until then the old key keeps its heartbeat authority for the content it published.

**The window clock (Decided; review 7).** `rotationGrace` runs from `transitionObservedAt` — the verifier's own local time at the first
successful validation of that transition — and never from `T1.issuedAt`, which the issuer controls (the vocabulary section already defined the
window that way; this section used to measure it from `issuedAt`, which the review correctly called inconsistent). `transitionObservedAt` and
the digest of the observed transition are persisted in the state store together with the accepted epoch, so:

| Event | Effect on the clock |
| --- | --- |
| First delivery, validated | the instant is recorded; the window stays open for 6 h from it (`Win1`: delivered five hours after `issuedAt`, still open) |
| Re-delivery of the same transition, any time | the recorded instant is kept; nothing is reset or extended (`Win2`) |
| A revision delivered after the grace | refused `anchor_lapsed`; the recorded instant does not move (`Win3`) |
| State store lost | the clock is lost with it and the instance follows [section 12](#12-state-integrity-backup-pin-history-and-rebootstrap-decided): no window is assumed, nothing is accepted until the operator rebootstraps or the successor re-publishes; a recovered store keeps its recorded instant |

**Overlap (Decided; one model — see [section 11](#11-scope-multi-publisher-and-duplicate-handling-decided)).** Overlap is permitted **only** as
a bounded make-before-break handover: the successor is accepted before it starts, the predecessor stays accepted until an explicit
`effectiveAt` (or its `until`), and two accepted keys may therefore overlap in one pin. Overlap never means two keys with revision
authority: exactly one key owns the accepted epoch, and only its promoted successor may sign inside the window.

**The overlap has its own hard bound, independent of the transition window (review 2).** `rotationGrace` (6 h) bounds how long one
transition proposal may stay unclosed; it says nothing about how long two accepted keys may stay usable together, and a publisher who never
proposes the retirement could otherwise keep both indefinitely. `OVERLAP_MAX_MS = 72 h` bounds the overlap itself:

| Check | Rule | Failure |
| --- | --- | --- |
| At acceptance (`verifyProposal`) | A `trust-update` that accepts a new key whose overlap with any key the pin still accepts would exceed 72 h is refused — whether that predecessor has an end or none at all (no end means unbounded). | `overlap_unbounded` |
| At verification | While two accepted keys have overlapped for longer than 72 h, the later key (the successor of the pair) is refused, and so is everything it signs, until the operator accepts the predecessor's retirement. The instance reports `trustStatus: revocation_pending` and raises `overlap_expired`. | `overlap_expired` |
| After the retirement | Once the predecessor's `effectiveAt` passes, the overlap ends and the successor is current. The bound never removes the successor's authority retroactively. | — |

A pin whose overlap is unbounded or has outlived the bound stays readable (the operator must be able to accept the retirement), but the
successor it introduced has no publishing authority until it is retired.

Who signs what, at each instant:

| Instant | `currentKey` | Revision authority | Heartbeat authority |
| --- | --- | --- | --- |
| before the successor starts | old key | old key (content updates) | old key |
| successor started, no transition observed | successor (by `from`) | old key, which still owns the accepted epoch | old key |
| window open (transition observed) | successor | successor, signing the revision that closes the window | old key |
| window open, transition lapsed | successor | nobody; the next revision is refused until the operator re-proposes | old key |
| overlap past the 72 h bound | successor | nobody; `overlap_expired` until the predecessor is retired | old key |

The boundary instants of a retirement (`effectiveAt = 2026-12-27T00:00`) are covered by the executable cases `Bnd1`–`Bnd3`: one second
before it the old key's content is still the accepted content (`idempotent`); at it and after it the same key is `revoked_key`, and its
authority is gone regardless of its own `validity` (`V-22`).

**Who publishes, who accepts.** The instance's publisher signs both documents and every announcement; the operator of A accepts them into the
pin. The publisher may ask for a key; only the operator grants it.

### 8.2 Authorized operations per key state

| Key state at `now` | Heartbeat of the content it published | Content update | `trust-update` | `trust-transition` |
| --- | --- | --- | --- | --- |
| owns the accepted epoch | `idempotent` | `suggested` ([section 5.4](#54-the-three-revision-operations-decided-executable)) | sign | sign, promoting a different key (`V-3`) |
| promoted successor, window open | it has no published content of its own yet | `suggested`: signs the revision that closes the window | sign | refused `transition_mismatch` (`V-3b`, `V-16`: a key may not promote itself) |
| `accepted`, not yet started (`from > now`) | nothing, its content is not A's yet (`untrusted_key`) | refused `rotation_pending` | sign (`V-13`) | refused `rotation_pending` |
| accepted, no revision authority over the accepted epoch | heartbeats of the accepted content only, if it published it: `idempotent` | refused (`rotation_pending`, `anchor_lapsed` once lapsed) | sign | refused `not_current_key` |
| `revoked` (an effective revocation) | refused `revoked_key` | refused `revoked_key` | no | no |
| `ended` (`until ≤ now`) | refused `expired_key` | refused `expired_key` | no | no |
| not in the pin | refused `untrusted_key` | same | not reviewable (`untrusted_key`) | same |

The P0-2 rule is unchanged and now stated as an epoch rule: **only the key that owns the accepted epoch authorizes a transition, and a
key without revision authority signs nothing but the content it already published.** A heartbeat is identified by its `contentDigest`, which
contains `keyId`, so a successor's content always has a new digest and is reachable only through the window.

### 8.3 Old announcements and delivery orders

| Document | Decision |
| --- | --- |
| Heartbeat of the accepted content, its own key | `idempotent` (`V-2h`, `V-14`) |
| Heartbeat of superseded content after a later revision is accepted | `rollback`: the generation ladder |
| Key without revision authority, new content | refused `rotation_pending` |
| Key without revision authority, first observation A never accepted | refused `rotation_pending`; `revoked_key` once revoked (`V-7` under `P-3`) |
| Successor revision before its key is accepted | refused `untrusted_key` (scenario `C2`) |
| Successor revision without an observed transition | refused `rotation_pending` (scenario `U3n`) |
| Transition delivered after the window (`T1.issuedAt + rotationGrace`) | refused `anchor_lapsed`, status `lapsed` |
| Transition signed by the promoted key (`V-3b`, `V-16`) | refused `transition_mismatch` (a key may not promote itself), `untrusted_key` when the pin does not know the signer |
| Replay of a `trust-update` whose effect the pin holds | `already_accepted`, the pin does not move (`V-11`) |
| Order of two revisions | resolved by the window and the generation ladder, never by arrival |

## 9. Content identity, rotation binding and replay — Decided, executable

**The #162 digest is untouched (P0-1).** `contentDigest = SHA-256("dsh-federation-announcement:v1" ‖ 0x00 ‖ JCS(content))` with
`content = announcement − {signature, issuedAt, expiresAt}`. It **contains `keyId`**, it is computed by the unmodified #162 function, and
`V-1` carries the #162 shared digest. A heartbeat never changes it (`V-1`/`V-1h`, `V-5`/`V-5h`); a key change does, which is what lets the
generation ladder see a new revision.

**Rotation binding is a separate domain and a separate document (P0-1).**

```text
epochKey = SHA-256("dsh-federation-announcement-epoch:v1" ‖ 0x00 ‖ JCS(content with epoch := E))
content  = the replaced announcement − {signature, issuedAt, expiresAt}   (no `epoch` member)
E        = the epoch the revision introduces (the verifier's stored epoch + 1)
```

The current key names this value in `trust-transition.epochKey` (`V-3`: `d0ed62c1…391b` over E1 at epoch 2; `V-4`: `29022748…dce3` over E2
at epoch 3). The verifier accepts the revision that closes the window only when its transition binds the content A stored, at the next epoch.
Nothing about the announcement changes: there is **no `epoch` member**, no new signed field, and `announcementContentDigest`,
`signatureBytes` and `observedAnnouncementDigest` stay the #162 functions.

**The epoch is verifier state (P0-6).** `LifecycleState.lastAccepted.epoch` is the rotation state: it starts at 1, increases by exactly one
per accepted rotation, and **never changes for a content update** (review 1). The three operations of
[section 5.4](#54-the-three-revision-operations-decided-executable) are distinguished here exactly as they are in §§5.4 and 8.1:

| Operation | Signer | Epoch | Failure, if it is not allowed |
| --- | --- | --- | --- |
| Heartbeat (accepted content, same generation and digest) | the key that published the accepted content | unchanged | `rollback` when a later generation is accepted |
| **Content update** (same epoch, higher generation) | the key that owns the accepted epoch | **unchanged; no transition is required or consulted** | `rotation_pending` when the signer holds no revision authority |
| Rotation (new content under the promoted successor) | the transition's `next.keyId`, observed with a validated `trust-transition` | + 1 | `transition_mismatch` when the transition does not bind the stored content at the next epoch, or names another target generation |

Absence of a transition is therefore **not** an error for an ordinary content update: `transition_missing` no longer exists as a
decision. Every other failure:

| Situation | Failure |
| --- | --- |
| A revision is announced with a transition that does not bind the stored content | `transition_mismatch` |
| The transition names another target generation | `transition_mismatch` |
| The revision's generation is older than the accepted one | `rollback` |
| The signer is not the accepted epoch's key and not its promoted successor | `rotation_pending` |
| The accepted keys have overlapped longer than `OVERLAP_MAX_MS` and the signer is the later one | `overlap_expired` |
| A transition named a successor that is not in the pin | `transition_order` at review |
| A new key whose overlap would exceed `OVERLAP_MAX_MS` | `overlap_unbounded` at review |

**Epoch invariants (P0 item 6).**

| Invariant | Rule |
| --- | --- |
| I1 | The accepted epoch never decreases; a revision accepted only through a transition increases it by exactly one (`C1`: 1 → 2; `D1`: 2 → 3). |
| I2 | One semantic generation may take successive epochs (`V-5` keeps E1's generation under a new key) and one epoch may carry successive generations (`V-17`): a content update keeps the epoch, a rotation moves it, and the transition window, not a generation counter, decides which. |
| I3 | Skipped epochs cannot occur: an epoch only advances by accepting the revision that closes a validated window, and a content update never advances it. |
| I4 | Repeated rotations are allowed, one window at a time; a transition that promotes its own signer is `transition_mismatch` (`V-4` as a proposal). |
| I5 | Delivery order never decides: a revision that does not close the open window is refused, and an older revision after a newer one is `rollback` (`V-14` against E3). |
| I6 | The generation ladder of #162 still runs for accepted single revisions: lower generation `rollback`, same generation + same digest `idempotent` (`A1`–`A3`). |

**Replay.** An old-but-valid announcement cannot resurrect state: the generation ladder refuses older content (`V-14` after E3 is `rollback`),
a heartbeat of the accepted content is `idempotent` and never a suggestion, a replayed `trust-update` is `already_accepted` (`V-11`) and cannot
un-revoke a key (`V-9` against `P-3` is `revocation_conflict`), and the state store keeps the latest 32 `statementDigest` values for evidence.

## 10. Revocation — Decided

**Representation.** A revocation exists in two forms with one meaning:

| Form | Shape | Authority |
| --- | --- | --- |
| Proposal | `trust-update.revoked[] = [{ keyId, effectiveAt, reason, supersededBy? }]` (`V-10`) | Publisher, signed by any accepted key |
| Accepted | `pin.revoked[]` — the same fields, copied verbatim by acceptance; **never** a property inside a key record | Operator, through pin acceptance |

**Canonicalization and merge (P0-10, Decided).** The pin keeps a flat, append-only `revoked[]` list sorted by `(keyId, effectiveAt)`. Merge
rules, applied by `verifyProposal` in this order, all fail closed:

| Situation | Result |
| --- | --- |
| An accepted revocation `R` is repeated with the same fields | `already_revoked`, no change |
| A later statement changes `effectiveAt` or `reason` for an accepted `keyId` | `revocation_conflict`, proposal not acceptable; the operator issues a new pin decision |
| A statement omits an accepted revocation | Accepted revocations are never removed by a proposal (`revocation_conflict`) |
| Unrevocation (a key returns to validity) | Impossible through a proposal; only a **new bootstrap pin** (deliberately manual, out of band) can, and that is a new trust root decision |
| A revocation whose `effectiveAt` is before the key's `acceptedAt`, or before the last accepted `issuedAt` of that key | `revocation_conflict` (no retroactive revocation into accepted state) |
| A revocation of the only accepted key with no successor | accepted, but the instance becomes `revoked` and produces no suggestions until a new pin names a successor |

**What revocation does and does not do.** `effectiveAt` ends the key's ability to sign **new** content. It never rewrites what was already
accepted: the last accepted announcement, its `contentDigest`, the receipts and the observation history remain as evidence; subsequent
observations under the revoked key are `revoked_key`. The content itself is retired only by an operator decision (a new pin scope, an instance
`expiresAt`, or acceptance of new content under a current key).

**State cleanup.** Nothing is deleted on revocation; the transition window of the old key closes at `effectiveAt`, `seenStatements` stays
bounded (32 per instance), and the watch stops emitting `transition_*` alerts for that transition.

## 11. Scope, multi-publisher and duplicate handling — Decided

| Rule | Behavior |
| --- | --- |
| One accepted pin per instance | A pin file holds exactly one instance (one file per `instanceId`, in one `--pin-dir`). Two files for one instance, or a `--pin-dir` entry duplicated by `instanceId`, is a load error (`pin_duplicate`): the operator must keep one accepted pin per instance. |
| Byte-identical copies | Two byte-identical files for one instance collapse to one and are recorded; this is a convenience, not a trust rule. |
| Duplicate JSON member names (P0-9, review 5) | Detected **before** parsing, on **decoded** member names: a tokenizer walks the raw bytes, decodes every member name (so `"inst\u0061nceId"` and `"instanceId"` are the same name), and refuses a repeated name inside any object at any depth (`duplicate_member`, with the JSON path). `JSON.parse`/Zod silently keep one of the two, so this check runs first and alone decides. Escaped and nested duplicates are covered by the executable cases `dup1`–`dup2`. |
| Duplicate logical IDs | Distinct from duplicate members: two `keys[]` entries with the same `keyId` or the same `publicKey` (`key_set_conflict`), two revocations for one `keyId` (`revocation_conflict`, `V-19`), two transitions for one epoch (`transition_accepted`). |
| **Overlap policy (reviews 1 and 2)** | Overlapping key validity is permitted only as a make-before-break handover, and it is **bounded** by `OVERLAP_MAX_MS` (72 h), independently of the 6 h transition window. An accepted key is released by its own revocation entry (`effectiveAt`) or by its own `until`, never by trimming it to make room. Overlap never grants two keys revision authority. What enforces it: (a) revision authority is decided per epoch ([section 5.4](#54-the-three-revision-operations-decided-executable)), so overlap cannot produce two signers; (b) a `trust-update` that changes an accepted key's `until` without an effective revocation is refused (`key_set_conflict`, case `F5`); (c) a `trust-update` that would accept a key overlapping an accepted one by more than 72 h is refused (`overlap_unbounded`); (d) once two accepted keys have overlapped for more than 72 h, the later key is refused (`overlap_expired`) until the predecessor is retired ([section 8.1](#81-the-rotation-sequence)); (e) review refuses a transition that promotes its own signer (`V-3b`, `V-16`). |
| One current key per instance | `currentKey(pin, now)` is the accepted key with the latest `from ≤ now`. Two records sharing one `from` are `pin_invalid`. Current is not the same as *revision authority*; see [section 8.2](#82-authorized-operations-per-key-state). |
| Scope | The pin has one scope (`include`/`exclude`). A key verifies only announcements whose scope equals it (`outside_scope`); a scope change is a new operator pin, never a publisher-side widening. |
| State store | One state file per pin (`<pin>.state.json`); `--pin-dir` refuses `--state`. Two pins never share a state file. |
| Anchor expiry | `expiresAt` on the instance is a policy bound (`expired_anchor`) that lets an operator time-box an instance. |
| Removed instance | A pin without an instance entry yields `untrusted_instance`; the state store remains for audit. |


## 12. State integrity, backup, pin history and rebootstrap — Decided

The earlier draft treated a co-located `stateDigest` as protection. It is not: an actor who can rewrite `federation-*.state.json` can rewrite
`federation-watch.jsonl` too. v1 states exactly what protects what.

| Loss or corruption | Detection | Behavior | Recovery |
| --- | --- | --- | --- |
| State store missing (first run, or deleted) | `lastAccepted` absent for the instance | **No suggestion from the missing state.** The verifier starts read-only: it verifies signatures and time, and reports `state_missing` for every announcement that would need the rollback ladder; nothing is accepted until a rebootstrap. | `federation-verify rebootstrap --pin <pin> --announcement <current>` records the current announcement as `lastAccepted` with `rebootstrap: true`; the command requires `--operator` (the person running it) and writes the evidence into the state and the watch log. |
| State store truncated or unparsable | JSON parse or schema failure | Refuse to run (`state_unreadable`, exit 2); no observation, no write. | Restore from backup; otherwise rebootstrap. |
| State store older than the pin | The state store records the pin `version` it was written against | If the pin moved forward, the store is rebased only for keys it already knew (`keys` and `epoch`); content references to keys absent from the old pin are dropped and the instance needs `state_rebase` (reported, read-only) until the operator runs `rebootstrap`. | `rebootstrap` with the current announcement. |
| State store newer than the pin (restored old pin) | `pin.version` behind the store's `pinVersion` | Refuse (`pin_rollback`); the pin must be restored from backup at the same or a newer version. | Restore pin backup. |
| Pin missing or unparsable | File read | Refuse (`pin_unreadable`, exit 2); never falls back to a #162 trust file. | Restore the pin; otherwise a **witness rebootstrap** ([section 12.3](#123-the-rebootstrap-witness)) or a fresh out-of-band bootstrap pin. |
| Pin that does not extend its chain | `previous.version`/digest mismatch, `history` that is not the contiguous chain ending at `previous.digest`, or `version` below the last version the state store saw | Refuse (`pin_stale`, `pin_rollback`, `pin_history_unavailable`). A pin without its retained history is never trusted, even if `previous` looks right. | Restore the newer pin together with its history. |
| Root-of-trust replacement (suspected compromise) | — | Requires a **witness rebootstrap**: a new pin version whose `previous` names the accepted pin and which is signed by two keys of the accepted pin (`rebootstrap_witness`). A single-key acceptance may not change the root of trust once the chain starts. | Operator action, recorded, `rebootstrap: true`. |
| Restored backup | Backup is a **set**: the pin file, its `history`, and the state file | Allowed if the restored pin's version is ≥ the current and its history matches its `previous` chain and the state store is consistent with it; an older backup is refused. | — |

### 12.1 What "protected" means here

The watch log, the state store and the pin live on the same host under the same operator; co-location is not tamper evidence (that is
[012](012-federation-boundary.md)'s evidence gap, unchanged). What v1 guarantees is narrower and stated: a missing or rewound store never
silently re-admits content; it degrades to "verify signatures and wait for an operator". An adversary holding the operator's account defeats
every local artifact, and that is recorded in [section 15](#15-open-questions-explicitly-not-decided) (OS-3).

### 12.2 Pin history retention and verification

**What the history proves, exactly (review 4).** A retained `history` chain of digests proves **digest-chain consistency**: that the pin
names the digests of its ancestors and that the chain has no gap. It does **not** prove that an ancestor's contents were the ones listed: a
digest cannot be recomputed from a digest, and this record keeps no prior pin artifacts. The guarantee is narrowed, deliberately, to:

| Claim | Proven? | By what |
| --- | --- | --- |
| The accepted pin replaced a pin of `version − 1` whose digest is `previous.digest` | Yes, against the history | `history` last entry = `previous` |
| Every version between 1 and `version − 1` existed and linked to its predecessor | Yes, as claims by the *accepted* pin | `history` contiguous, `previousDigest` chain |
| An ancestor's key set, revocations or scope were the ones listed | **No** | the artifacts are not retained (OS-7) |
| Nobody with the operator's write access edited the history | **No** | co-location (OS-3); an external append-only checkpoint is OS-8 |

The check is still worth making — it makes a truncated or rewound chain fail closed instead of silently passing — but it must not be read as
independent historical verification. Two stronger options are recorded as open questions, not decided here: retaining each prior pin artifact
(a few KiB each, and the verifier would then recompute every digest) and an external append-only checkpoint. Rules (all executable through
`readPin`):

1. **Retention is mandatory.** A pin of version *n* carries `history` with exactly `n − 1` entries, versions `1 … n − 1` in ascending order,
   each `{ version, digest, updatedAt, previousDigest }` where `previousDigest` is the digest of the entry before it (`null` for version 1).
2. **The chain must close.** The last entry's `digest` must equal `previous.digest` and its `version` must equal `previous.version`; the
   bootstrap pin (`version: 1`) has `history: []` and `previous: null`.
3. **Acceptance extends the chain.** `accept` writes `history = [...pin.history, { version, digest: pinDigest(pin), updatedAt, previousDigest }]`
   into the new pin, so the chain is produced by the protocol, not by the operator's patience.
4. **Missing or broken history fails closed.** A pin whose `history` is absent, short, out of order, does not end at `previous.digest`, or whose
   ancestor is newer than the pin is refused (`pin_history_unavailable`, exit 2). It is never "repaired" by trusting `previous` alone, so a
   replacement cannot silently cite a predecessor that was never verified.
5. **Backup and restore** keep the pin file and its state together; a restored pin is accepted only with its full history
   (`E1` covers `pin_stale`, `pin_history_unavailable` and a rewound pointer).
6. **What is not claimed.** Nothing in the history binds the operator, and nothing detects an operator who rewrites both the pin and its
   history consistently. The record says so here and in [section 12.1](#121-what-protected-means-here) rather than implying more.

### 12.3 The rebootstrap witness

A witness rebootstrap replaces the root of trust. Unlike an ordinary pin, the replacement carries signatures, in a separate artifact:

```text
federation-witness = {
  "kind": "federation-pin-witness",
  "pin": <the complete replacement pin, JCS>,      // version, previous, history: all included
  "pinDigest": SHA-256(JCS(pin)),                   // binds the exact replacement, not a summary of it
  "witnesses": [ { "keyId": …, "witnessedAt": …, "signature": … }, { "keyId": …, "witnessedAt": …, "signature": … } ]
}
```

- **What is signed.** Each witness signs `"dsh-federation-pin-witness:v1" ‖ 0x00 ‖ JCS({ kind, pin, pinDigest, witnessedAt })` with its own
  key. The bytes cover `version`, `previous`, the whole key set and the retained history, so a witness can be attached to neither another pin,
  another version nor another predecessor; the instant is a bound claim inside those bytes, not evidence of when the signature was made.
- **Who may witness, and when (review 3).** Two distinct keys of the *accepted* pin (the pin being replaced), and neither the `keyId` the
  replacement revokes. One key may not appear twice (`witness_duplicate`). "Accepted at signing time" is not a verifiable condition — a bare
  signature carries no clock — so it is replaced by two conditions a verifier can check:
  - **a local witness-freshness policy (reviews 7 and 8)**: the signed payload is `{kind, pin, pinDigest, witnessedAt}`. A signature proves
    that the witness *said* it signed at that instant; it does **not** prove the signature was created then, because a key can backdate a claim
    it signs now. `witnessedAt` is therefore a **signed assertion by the witness**, and the 24 h window is an explicit **local policy of the
    verifier that does gate acceptance**: it bounds how long an operator accepts a witness statement as usable, like the other freshness
    policies in this record, and it is a verifier configuration value, never derived from a signed field. A statement outside the window is
    refused (`witness_in_future`, `witness_expired`; case `Wt3`), which is a **policy rejection, not a forgery verdict**. Nothing here
    claims signing-time freshness: backdating inside the window is undetectable without a trusted timestamp or an append-only checkpoint, and
    that is OS-10;
  - **the cryptographic condition: acceptance at verification time**: both witness keys must still be accepted keys of the pin being replaced
    when the verifier runs — present, `from ≤ now`, not effective-revoked, not `until`-ended (`witness_invalid`) — and not revoked by the
    replacement while that revocation is effective (`witness_revoked`). A key retired since cannot witness, even with a valid old signature,
    and whether a key *was* accepted at `witnessedAt` is deliberately not claimed. This condition decides *who* may witness; the policy window
    above decides *whether* their statement is still usable.
- **How the verifier checks it** — the replacement pin is parsed before any of its fields are trusted. The order is explicit, and each
  step is a gate; no check reads a field from the unvalidated object:

| Step | Check | Refusal |
| --- | --- | --- |
| 1 | duplicate-aware parse of the delivered replacement pin, then strict schema and required fields | `rebootstrap_refused` / duplicate-member refusal |
| 2 | the parsed replacement's `previous` names the accepted pin, and its `version` is exactly `accepted.version + 1` | `witness_mismatch` |
| 3 | `pinDigest` equals `SHA-256(JCS(parsed pin))` of the replacement as delivered | `witness_mismatch` |
| 4 | exactly two witnesses, with distinct keys | `witness_duplicate` |
| 5 | every `witnessedAt` is inside the configured window (`now − 24 h ≤ witnessedAt ≤ now + 5 min`) | `witness_expired` / `witness_in_future` — **a policy gate** |
| 6 | each witness key is accepted in the pin being replaced *now*, and the signature verifies over the domain-tagged bytes (which cover `witnessedAt`) | `witness_invalid` |
| 7 | no witness key is revoked by the replacement while that revocation is effective | `witness_revoked` |
| 8 | `readPin` runs its usual chain/history checks on the parsed replacement | `pin_stale` / `pin_history_unavailable` |

The order is deliberate: a duplicate or unknown field in the replacement is refused before `previous`, `version` or `revoked[]` are read;
`readPin` is the final chain check, not a substitute for the earlier schema and semantic gates. Any refusal makes the rebootstrap fail closed
(`rebootstrap_refused` as the operator-facing outcome) and leaves the accepted pin in place. Step 5 is the policy gate the review asked to see
stated as such: out-of-window witnesses are rejected, and the reason is policy, not forgery.

- **Assumptions.** Two witnesses are sufficient only if (a) the accepted pin is not itself compromised — if the operator's pin directory is
  attacker-controlled, no local artifact helps (OS-3); (b) at most one of the two witness keys is compromised; (c) the operator ran the
  witnessed replacement deliberately, since the witness artifact is produced out of band by the two key holders. A compromise of both witness
  keys, or of the operator account, makes the signature count meaningless, and the recovery path is then an out-of-band bootstrap pin
  delivered over a channel the attacker does not control.
- **Persistence.** The witness artifact is stored next to the replacement pin (`<pin>.witness.json`) and its digest is recorded in the watch
  log; the pin carries `rebootstrap: true` and `source.witness = { pinDigest, keyIds }` so a later reader can tell a witnessed replacement
  from an ordinary acceptance.

## 13. Failure modes — Decided

| Failure | Observed as | Decision | Action |
| --- | --- | --- | --- |
| Revoked key | `revoked_key` | refused | Publisher rotates; operator accepts successor or retires instance |
| Ended key (`until`) | `expired_key` | refused | New pin with a current key |
| Expired instance anchor | `expired_anchor` | refused | New pin or retire |
| Stalled transition | status `lapsed`, alert `anchor_lapsed` | refused | Accept successor or retire |
| Stale announcement | `expired`, alert `announcement_stale` | no suggestion | Publisher republishes |
| Conflicting proposals | `key_set_conflict`, `revocation_conflict`, `transition_accepted` | proposal rejected | Operator resolves |
| Replayed proposal | `already_accepted`, `stale_proposal` | no effect on pin | none |
| Duplicate member names | `duplicate_member` | file refused before parse | fix the file |
| Missing/truncated/rewound state or pin | `state_missing`, `state_unreadable`, `pin_rollback`, `pin_stale` | refused, read-only | restore or rebootstrap |
| Partition | no observation | last accepted content ages to `expired` | alert says "not refreshed" only |
| Compromised accepted key | hostile content signed by an accepted key | indistinguishable locally; only operator pin action bounds it | new pin, revocation out of band |
| Crashed verifier | `<state>.lock` present | exit 2 | operator removes the lock (as #162) |

## 14. Test vectors — executables (design model)

The vectors are not prose: `tests/fixtures/federation-lifecycle/` holds 31 committed documents plus the raw escaped-name file `V-21`, `FIXTURES.json` commits the digest of each
(`SHA-256(JCS(document))`), and `tests/federation-lifecycle.spec.ts` drives `src/federation/lifecycle.ts` over them: 35 scenarios, all
passing in the design model. **Scope of this evidence:** the model is a standalone module; it is not wired into the CLI, the plugin or
`cordis.patch.yml`, the spec ran under a local Vitest/Zod shim, and a full `pnpm check` was not run here. This is design-model evidence, not
evidence of an integrated verifier.

Every document except the escaped-name fixture `V-21` is a single JSON value with no duplicate member and is checked against its committed
digest; every signature was produced by one of two independent Ed25519 test keys. `V-21` exists to be refused by the pre-parse check.

**Keys.** Two independent Ed25519 keypairs, test-only:

| Handle | `keyId` | Seed (PKCS#8, base64url) | Public key (32 raw bytes, base64url) |
| --- | --- | --- | --- |
| K1 | `b-2026-12` | `MC4CAQAwBQYDK2VwBCIEIF2n-R9c2srPTlxlfY4AIVqOXNbK7wnyKNoyHyBHmqjF` | `3OSkFL7VrZ-oxYp3mrcP8c0kyT0p8Rgldmn9pgFLUM8` |
| K2 | `b-2027-01` | `MC4CAQAwBQYDK2VwBCIEIHKB43cN1P1C5EIi_SmVevZIkvk72YURGIPTquxNaXdh` | `fYMVeYKiD4XKRmi3SZSWtAWfol9KT9v4jKKJfv9nGlw` |

Instance `ci-ownima-dsh-c3`, scope `agent-federation/blind-lab`.

**Digests.** `contentDigest` = #162 (`dsh-federation-announcement:v1` ‖ `0x00` ‖ JCS of the content, unmodified), `epochKey` =
`dsh-federation-announcement-epoch:v1` ‖ `0x00` ‖ JCS(content with the epoch), `transitionDigest` = SHA-256(JCS(transition without signature)),
`trustUpdateDigest` = SHA-256(JCS(trust-update without signature)), `pinDigest` = SHA-256(JCS(pin, history included)).

### 14.1 Documents

| Fixture | What it is | Signer | Digest(s) |
| --- | --- | --- | --- |
| `V-1` | the #162 announcement, generation 1 | K1 | `contentDigest` `fc9766d3…0b94b` — the #162 shared vector |
| `V-1h` | heartbeat of `V-1` | K1 | `fc9766d3…0b94b` |
| `V-2` | E1: content change, generation 2 | K1 | `contentDigest` `29c6ebbf…f64be` |
| `V-2h` | heartbeat of E1 | K1 | `29c6ebbf…f64be` |
| `V-3` | transition T1: `b-2026-12` → `b-2027-01`, replaced E1, successor generation 3 | K1 | `transitionDigest` `68fb05c1…2301f`; `epochKey` `d0ed62c1…391b` |
| `V-3b` | T1's payload re-signed by the successor | K2 | `68fb05c1…2301f` |
| `V-4` | transition T2: `b-2027-01` → `b-2027-01` (promotes its own signer) | K2 | `transitionDigest` `2a3f26f7…36525b`; `epochKey` `29022748…dce3` |
| `V-5` | E2: the revision that closes T1, generation 3 | K2 | `contentDigest` `3f5e437e…fcca7` |
| `V-5h` | heartbeat of E2 | K2 | `3f5e437e…fcca7` |
| `V-14` | E2 heartbeat late in the window | K2 | `3f5e437e…fcca7` |
| `V-15` | E2 heartbeat after E3 | K2 | `3f5e437e…fcca7` |
| `V-6` | E3: generation 4 | K2 | `contentDigest` `8d461fa6…b190ef` |
| `V-17` | E3 as an ordinary content update | K2 | `8d461fa6…b190ef` |
| `V-7` | new content signed by the superseded K1 | K1 | `contentDigest` `7545e427…5c1c` |
| `V-9` | `trust-update` proposing `b-2027-01` (no revocation) | K1 | `trustUpdateDigest` `eadfa20d…2ad0` |
| `V-10` | `trust-update` proposing the revocation of `b-2026-12` | K2 | `trustUpdateDigest` `e5268bbf…4795` |
| `V-11` | `V-9`'s content re-published later (replay) | K1 | `trustUpdateDigest` `0b223900…4db85` |
| `V-12` | `trust-update` with one public key under two `keyId`s | K1 | — |
| `V-13` | `trust-update` signed by the not-yet-current successor | K2 | `4d781e19…aa55` |
| `V-16` | T1 signed by the successor instead of the accepted epoch's key | K2 | — |
| `V-18` | `V-10` with a moved `effectiveAt` | K2 | — |
| `V-19` | `V-10` with the same revocation twice | K2 | — |
| `V-20` | a well-formed successor announcement of a **foreign instance** | K2 | `3f5e437e…fcca7` |
| `V-21` | `V-5` with `"inst\u0061nceId"` followed by `"instanceId"` (escaped duplicate, raw file) | K2 | refused before parsing |
| `V-22` | heartbeat of E1 re-issued at `2026-12-27T00:00` (K1's retirement instant) | K1 | `29c6ebbf…f64be` |
| `P-1` | accepted pin v1 (bootstrap, K1 only, `history: []`) | — | `pinDigest` `6861b18c…e66ff` |
| `P-2` | accepted pin v2 (K1, K2; `history` = [v1]) | — | `pinDigest` `62127b7f…` |
| `P-3` | accepted pin v3 (K1 revoked at `2026-12-27T00:00`; `history` = [v1, v2]) | — | `pinDigest` `8e7574d8…` |
| `W-1` | a replacement pin (version 3) a witness rebootstrap would install over `P-2` | — | its digest is what the witnesses sign |
| `V-23` | `V-5` re-issued late enough to be delivered after the grace | K2 | `3f5e437e…fcca7` (same content) |
| `S-E1` | the verifier state after E1 is accepted (kept content included) | — | — |

### 14.2 Scenarios

| Case | Inputs | Expected |
| --- | --- | --- |
| `integrity` | every fixture except `V-21` | its digest equals `FIXTURES.json` |
| `dup1`–`dup2` | `V-1` with `keyId` repeated; `V-21` with an escaped duplicate; a nested duplicate | `duplicate_member` on **decoded** names, with path |
| `P0-1a`–`b` | `V-1`, `V-1h`, `P-1` | #162 `contentDigest` `fc9766d3…`, `suggested`, then `idempotent` |
| `A1–A3` | `V-2`, `V-2h`, `P-1` | `suggested` (E1, generation 2), then `idempotent`; state `S-E1` |
| `U1` / `U1n` | `V-2h` after E1 / `V-1` after E1 | `idempotent` / `rollback` |
| `U2` / `U2n` | `V-17` under `b-2027-01` after E2 is accepted / `V-17` while E1 is the accepted epoch | `suggested`, epoch **unchanged** / refused (`rotation_pending`) |
| `U3` / `U3n` | `V-5` + `V-3` / `V-5` without a transition, `V-3b` as a transition | `suggested`, epoch + 1 / `rotation_pending`, `transition_mismatch` |
| `C1` | `V-5` under `P-2`, `S-E1`, transition `V-3`, `06:10` | `suggested`, `epoch 2`, `trustStatus rotation_review` |
| `C2` | `V-5` under `P-1`; `V-15` under `P-2` without a window; `V-15` + `V-3` | `untrusted_key`; `rotation_pending`; `suggested` |
| `D1–D5` | `V-17` (ordinary update) then `V-4` as a proposal, `V-14`, `V-7` under `P-3` | `suggested` (epoch unchanged), `transition_mismatch`, `rollback`, `revoked_key` |
| `Bnd1` | `currentKey` at `23:59:59`, `00:00:00`, `00:00:00.001` | `b-2027-01` at all three; heartbeat before the instant is `idempotent`, `V-22` at and after it is `revoked_key` |
| `Win1` | `V-5` + `V-3` first observed at `11:00` although `V-3.issuedAt` is `06:00` | `suggested`: grace runs from the observation, and `lastAccepted.transitionObservedAt` records `11:00` |
| `Win2` | the accepted revision + the same transition replayed six hours later | not `suggested`; `transitionObservedAt` unchanged at `06:10` |
| `Win3` | `V-23` (the revision re-issued later) and `V-5` against a window observed at `06:10` and delivered at `21:00`/`13:00` | both refused `anchor_lapsed`; the recorded instant never moves |
| `Wt1`–`Wt3` | two witnesses of `W-1`; a duplicate/missing witness and a mis-signed one; the witness-freshness policy: a backdated claim inside the window, claims outside it, and an artifact checked against the wrong pin | `ok`; `witness_duplicate`/`witness_invalid`; `ok` inside the window, `witness_expired` outside it (a policy rejection), `witness_mismatch` against another pin |
| `Ovl1` | `V-9` against `P-1`; the same pin with K1's `until` cleared; a proposal that accepts K2 against a K1 ending 5 days later | `add_keys`; `overlaps` reports the pair as expired; the successor's revision is `refused`/`overlap_expired` with `trustStatus: revocation_pending`; the stretched proposal is not acceptable |
| `Ovl2` | `P-2` at `06:00` | no expired pair: the 30 h overlap stays inside the 72 h bound |
| `S1` | `V-5` + `V-3` accepted, then `V-7` (K1, higher generation) and `V-17` (K2) at `09:00` | K1 is `refused`/`rotation_pending` (the installed successor owns content); K2 `suggested`, epoch still 2 |
| `Bnd2` | `V-22` one second before its `effectiveAt` | `invalid` (`issued_in_future`) |
| `E5` | `V-1h` under `P-3` at `2026-12-27T01:00` | `revoked_key` |
| `scope` | `V-1` with a widened scope | `invalid`; the pin keeps its scope |
| `instance` | `V-20` | `untrusted_instance` |
| `B1–B3` | review `V-9` + `V-3` against `P-1` | both acceptable; acceptance yields `P-2`'s keys and source |
| `B2` | `V-3b` against `P-1` / `P-2` | `untrusted_key` / `transition_mismatch` |
| `transitions` | `V-4` against `P-2` after `C1` | `transition_mismatch`; `accept` refuses |
| `F1/F2/F3/F4` | `V-11`; `V-12`; `V-10`; `V-9` under `P-3` | `already_accepted`; `key_set_conflict`; `revoke_key` → `P-3`; `revocation_conflict` |
| `F5` | a `trust-update` shortening an accepted key's validity without a revocation | `key_set_conflict` (overlap policy) |
| `G2` | `V-19` under `P-2`; `V-18` under `P-3` | refused; `revocation_conflict` |
| `E1` | `P-1` after `P-2`; a rewound `previous`; a dropped `history`; a broken chain | `pin_stale`; `pin_history_unavailable` ×3 |
| `E2/E4` | no state, a truncated state, a transition without accepted content | `state_missing`, `state_unreadable`, `rotation_pending` |
| `E3` | `rebootstrap(P-2, V-15)` | state `generation 3, epoch 1, rebootstrap: true`; then `idempotent`; a superseded key is refused |
| `H2` | freshness and trust status | `stale` + `active` alerts to `announcement_stale` only; a heartbeat stays `idempotent` |

### 14.3 Acceptance gates of the design reviews

| Gate | Where it is shown |
| --- | --- |
| 1. #162 and v1 give identical `contentDigest` | `P0-1a`, `P0-1b`; `contentDigestOf` calls the unmodified #162 function |
| 2. distinct public keys, documented signer | the key table; every signature re-checked; `V-3`/`V-3b` |
| 3. rotation succeeds and fails deterministically by delivery order | `C1`, `C2`, `U3`, `U3n`, `D1–D5`, `transitions` |
| 4. a key without revision authority cannot authorize new content or another rotation | `U2n`, `U3n`, `D1–D5`, `transitions` |
| 5. replay cannot restore a revoked key or move the pin | `F1/F2/F3/F4`, `G2` |
| 6. missing, rewound or history-less state cannot rebootstrap silently | `E1`, `E2/E4`, `E3` |
| 7. one unambiguous result per freshness × trust status | [section 5.2](#52-instance-trust-status-decided), [section 6](#6-freshness-and-trust-status-alerts-are-derivations-decided) |
| 8. (review 2) overlap is one model, consistent across text, state machine and fixtures | [section 8.1](#81-the-rotation-sequence), [section 11](#11-scope-multi-publisher-and-duplicate-handling-decided), `F5`, `Bnd1`–`Bnd3` |
| 9. (review 5) heartbeat, content update and rotation are separate operations with separate vectors | [section 5.4](#54-the-three-revision-operations-decided-executable), `U1`/`U1n`, `U2`/`U2n`, `U3`/`U3n`, `S1`, and [section 9](#9-content-identity-rotation-binding-and-replay-decided-executable) |
| 10. (review 3) the rebootstrap witness is a specified, verifiable object | [section 12.3](#123-the-rebootstrap-witness) |
| 11. (review 4) pin history is retained and missing ancestors fail closed | [section 12.2](#122-pin-history-retention-and-verification), `E1` |
| 12. (review 5) duplicate detection works on decoded member names | [section 11](#11-scope-multi-publisher-and-duplicate-handling-decided), `dup1`–`dup2`, fixture `V-21` |
| 13. (review 6) §9 does not reject same-epoch content updates | [section 9](#9-content-identity-rotation-binding-and-replay-decided-executable): `transition_missing` no longer exists; `U2`, `S1` |
| 14. (review 6) a real upper bound on accepted-key overlap, independent of the transition window | [section 8.1](#81-the-rotation-sequence), `Ovl1`–`Ovl2` |
| 15. (review 6) the witness-time condition is verifiable from signed data | [section 12.3](#123-the-rebootstrap-witness): signed `witnessedAt`, freshness window, acceptance at verification time |
| 16. (review 6) pin history states exactly what it proves | [section 12.2](#122-pin-history-retention-and-verification): digest-chain consistency, not historical contents (OS-7, OS-8) |
| 17. (review 6) the transition-window start is the validated `trust-transition` | the vocabulary table and [section 8.1](#81-the-rotation-sequence) |
| 18. (review 7) `witnessedAt` is a signed claim, not proof of signing time | [section 12.3](#123-the-rebootstrap-witness), case `Wt3`, OS-10 |
| 19. (review 7) the window clock is first successful observation, persisted, and not restartable | [section 8.1](#81-the-rotation-sequence), cases `Win1`–`Win3`, fixtures `V-23` |
| 20. (review 8) §12.3 agrees with its verifier algorithm on witness freshness | [section 12.3](#123-the-rebootstrap-witness): one model — a local witness-freshness policy that gates acceptance, with the backdating caveat kept; case `Wt3` |

## 15. Open questions (explicitly not decided)

| ID | Question | Why left open |
| --- | --- | --- |
| OS-1 | Whether a publisher may rotate into a key already in the pin without a `trust-update` (pure transition). | The v1 rule needs the successor in the pin; allowing a transition alone would let a document promote a key, which the review asked to avoid. Revisit only with a signed onboarding step. |
| OS-2 | Cross-instance trust delegation (one instance attested by another). | Needs the federation registry; out of #171 scope. |
| OS-3 | Detecting an adversary who holds an accepted key and truncates publisher history, or who holds the operator account. | Needs an out-of-band witness (publisher log, a second A, a transparency log); the pin bounds only local re-admission. |
| OS-4 | A witness statement A itself publishes. | A later slice with the watch. |
| OS-5 | Formal clock/partition guarantees, and whether `rotationGrace` should be protocol-visible. | v1 keeps it a local configuration constant. |
| OS-6 | Key material re-use across instances. | Refused in v1 (`key_set_conflict`); no exception without a ratified revocation story. |
| OS-7 | Retaining every prior pin artifact so each historical digest can be recomputed. | Costs storage and a backup format; v1 narrows the claim to digest-chain consistency instead ([section 12.2](#122-pin-history-retention-and-verification)). |
| OS-8 | Anchoring pin history in an external append-only checkpoint or transparency log. | Needs a log operator and a log trust model; out of #171 scope, recorded as the way to strengthen OS-7. |
| OS-10 | Trusted timestamps for witness artefacts, so signing-time freshness could be claimed rather than merely asserted. | v1 has no trusted time source; a timestamp authority or a log checkpoint would have to be trusted for exactly that (OS-8). |
| OS-9 | Whether ≥ 2 witnesses should be a configurable threshold. | v1 fixes two; a higher threshold needs a key-quorum policy and more operator keys. |

## 16. Next implementation slice

**Decided as the next slice (not implemented here).** Order of work, each step gated by the previous one's tests:

1. `src/federation/dupjson.ts`: the duplicate-aware member checker ([section 11](#11-scope-multi-publisher-and-duplicate-handling-decided)); tests
   distinguish duplicate members from duplicate logical IDs (`G1`, `G2`).
2. `src/federation/trust.ts`: `federation-pin` schema and chain validation (`pin_stale`, `pin_rollback`, `pin_invalid`,
   `pin_history_unavailable`), the #162 trust-file
   read-time conversion, `trust-update` and `trust-transition` strict schemas, `verifyProposal`, and the accept step with the prior-pin
   binding ([section 7](#7-trust-updates-and-pin-acceptance-decided)); fixtures `P-1`…`P-3`, `V-3`, `V-3b`, `V-9`…`V-12`.
3. [`src/federation/announcement.ts`](../src/federation/announcement.ts): **no change**. `contentDigest` stays the #162 function and the
   announcement schema gains no member; the compatibility test asserts `V-1` byte equality and `fc9766d3…`, and `epochKey` lives in the
   lifecycle module (step 4).
4. [`src/federation/verify.ts`](../src/federation/verify.ts): the fixed verification order of [5.3](#53-decision-order-decided), the three
   operations of [5.4](#54-the-three-revision-operations-decided-executable), the state-store schema (`pinVersion`, `lastAccepted {generation,
   contentDigest, keyId, epoch, epochKey, transition, acceptedAt}`, the retained `content`, bounded `seenStatements`), the pin history rules of
   [12.2](#122-pin-history-retention-and-verification) and the witness verification of [12.3](#123-the-rebootstrap-witness);
   `state_missing`/`state_unreadable`/`rebootstrap` ([section 12](#12-state-integrity-backup-pin-history-and-rebootstrap-decided)); the
   scenarios of [section 14.2](#142-scenarios).
5. `scripts/federation-verify.ts`: `--pin` / `--pin-dir`, `verify-proposal`, `trust-accept`, `rebootstrap`; exit codes 0 suggested, 1 no
   suggestion, 2 bad invocation/unreadable/refused-input (unchanged meaning).
6. `scripts/federation-watch.ts` and `src/federation/watch.ts`: the derivation of [section 6](#6-freshness-and-trust-status-alerts-are-derivations-decided),
   `federation-watch.jsonl`, alert `notBefore`.
7. Documentation: replace this record's "design model" references with the implemented paths and record the review dispositions in a new
   revision note.

**Repositories of the model.** Until steps 1–4 merge, `src/federation/lifecycle.ts` (pure functions, no I/O) is the executable reading of this
record: the operator can run `pnpm exec vitest run tests/federation-lifecycle.spec.ts` to see every scenario below pass or the record is wrong.

**Out of the slice:** plugin runtime, panel, Policy or `Commands.at` integration; p2p/DHT/gossip transport; cross-instance handoff; any change
to the JCS/signature construction; a remote or emergency trust channel; delegation (OS-2).

**Budget estimate:** ~900–1300 changed lines including tests and fixtures. Review focuses on: digest compatibility, the transition/authorization
model, the pin chain, the state-loss rules.

## 17. Does the JCS/signature contract have to change?

**No (Decided).** The #162 announcement keeps its canonical rules, signature input and `contentDigest` exactly, and its schema gains no
member: the epoch lives in the verifier's state, not in the signed bytes. What v1 adds is outside the envelope:

1. two sibling signed document kinds, `trust-update` and `trust-transition`, plus the unsigned `federation-pin`, all in strict schemas over the
   same RFC 8785/Ed25519 construction;
2. a `sign-document` helper for the publisher (signing is currently B's out-of-band work);
3. one local check the #162 reader does not have: duplicate JSON member detection before parsing, reused by every document kind.

**Stop rule.** If implementation cannot express the transition model without changing `contentDigest`, the announcement signing bytes, or the
JCS rules, it stops and raises that here as a contract change; it does not edit the digest. The design review's P0-1 is the reason this rule
exists.

## 18. Revision notes

### Design review 2026-12-24 (first review)

| Review item | Disposition | Where |
| --- | --- | --- |
| P0-1 `contentDigest` not byte-compatible | Fixed: #162 digest unchanged (contains `keyId`); rotation binding moved to a separate `epochKey` domain; compatibility fixtures `V-1`/`V-1h`; gate test 1. | [section 9](#9-content-identity-rotation-binding-and-replay-decided-executable), [section 14](#14-test-vectors-executables-design-model) |
| P0-2 rotation authorization contradictory | Fixed: one epoch-owner model; transitions are proposals; `V-3b`, `V-16`, `V-7` are the negative vectors. | [section 8.2](#82-authorized-operations-per-key-state) |
| P0-3 vectors violate key uniqueness / wrong signers | Fixed: two independent keypairs, correct signers, regenerated signatures; digest-committed fixtures consumed by tests. | [section 14.1](#141-documents) |
| P0-4 trust-update/pin/verifier conflated | Fixed: proposal vs accepted pin vs verification; pin version + digest + `previous` chain, `checkedAgainst` binding, stale/replay refusal. | [section 4](#4-trust-model-proposal-acceptance-verification), [section 7](#7-trust-updates-and-pin-acceptance-decided) |
| 5 `rotation_pending` deadlock | Fixed: explicit `rotation_pending` → `rotation_review` → `active` transitions with the triggering event named. | [section 5.2](#52-instance-trust-status-decided) |
| 6 generation/epoch invariants | Fixed: invariants I1–I6 and scenarios `C1`, `D1–D5`. | [section 9](#9-content-identity-rotation-binding-and-replay-decided-executable) |
| 7 state-file loss | Fixed: no silent rebootstrap, explicit `rebootstrap`, backup/restore rules, co-located digest stated as not tamper-proof. | [section 12](#12-state-integrity-backup-pin-history-and-rebootstrap-decided) |
| 8 freshness vs trust status | Fixed: separate dimensions with a derivation table; alerts are a projection. | [section 6](#6-freshness-and-trust-status-alerts-are-derivations-decided) |
| 9 duplicate JSON members | Fixed: duplicate-aware checker before parsing, duplicate members vs duplicate logical IDs specified and tested. | [section 11](#11-scope-multi-publisher-and-duplicate-handling-decided) |
| 10 revocation representation and merge | Fixed: one shape, append-only, no unrevocation, conflicts fail closed. | [section 10](#10-revocation-decided) |

### Follow-up review 2026-12-24 (comment #8021875229) — this revision

| Finding | Disposition | Where |
| --- | --- | --- |
| 1 (P0) rotation overlap required by §8 and forbidden by §11 `pin_invalid` | Fixed by choosing the first model and specifying it: overlap exists only as the bounded rotation window; exactly one key owns the accepted epoch and only its promoted successor signs inside the window; an accepted key is released only by its own revocation `effectiveAt` or `until`, and a `trust-update` that trims an accepted key's validity without an effective revocation is refused (`key_set_conflict`, case `F5`). The contradictory `pin_invalid` rule is gone; `E1` still covers a duplicated `from`. Boundary instants are executable: `Bnd1` (just before, exactly at, just after `effectiveAt`) and `Bnd2`, with fixture `V-22`. | [section 8.1](#81-the-rotation-sequence), [section 11](#11-scope-multi-publisher-and-duplicate-handling-decided), [section 5.4](#54-the-three-revision-operations-decided-executable) |
| 2 (P1) content updates conflated with key transitions | Fixed: the decision block is rewritten around the three operations — heartbeat (own key, `idempotent`), content update (epoch owner, higher generation, no transition, epoch unchanged), rotation (transition + promoted successor, epoch + 1) — with independent positives and negatives. The model previously demanded a transition for every generation change; `V-17` is now accepted as an ordinary update, which is what `A1–A3` and the #162 ladder always said. | [section 5.4](#54-the-three-revision-operations-decided-executable), scenarios `U1`/`U1n`, `U2`/`U2n`, `U3`/`U3n` |
| 3 (P1) rebootstrap witness not a verifiable object | Fixed: `federation-witness` is defined as a signed artifact over `{kind, pin, pinDigest}` with a dedicated domain tag, two distinct witness keys of the accepted pin, a five-step verification order, `rebootstrap: true` and `source.witness` persistence, and the explicit compromise assumptions under which two witnesses suffice. | [section 12.3](#123-the-rebootstrap-witness) |
| 4 (P1) `previous` pointer is only a claim | Fixed: mandatory retained `history` in the pin, written by `accept`, checked by `readPin`; a missing, short, out-of-order or rewound history is `pin_history_unavailable` and never repaired from `previous` alone; backup and restore carry the history. | [section 12.2](#122-pin-history-retention-and-verification), case `E1` |
| 5 (P1) duplicate detection on decoded names | Fixed: the rule says decoded member names at any depth, and the executable check covers an escaped duplicate (`"inst\u0061nceId"` + `"instanceId"`, fixture `V-21`) and a nested duplicate. | [section 11](#11-scope-multi-publisher-and-duplicate-handling-decided), cases `dup1`–`dup2` |

### Third review 2026-12-24 (comment #8022194107) — this revision

| Finding | Disposition | Where |
| --- | --- | --- |
| 1 (P1) §9 still rejected ordinary content updates as `transition_missing` | Fixed: §9 is rewritten around the same three operations as §§5.4 and 8.1, with a per-operation table (signer, epoch, failure). `transition_missing` no longer exists as a decision; a content update signed by the epoch owner keeps the epoch and needs no transition. Vectors `U2`, `S1`. | [section 9](#9-content-identity-rotation-binding-and-replay-decided-executable) |
| 2 (P1) overlap not actually bounded by the rotation window | Fixed: `OVERLAP_MAX_MS = 72 h` bounds the overlap itself, independently of `rotationGrace`. Refused at acceptance when a new key would overlap an accepted one longer than that (`overlap_unbounded`); at verification the later key is refused once the bound is passed (`overlap_expired`, `trustStatus: revocation_pending`). The vocabulary no longer calls the window the bound. Vectors `Ovl1`–`Ovl2`. | [section 8.1](#81-the-rotation-sequence), [section 11](#11-scope-multi-publisher-and-duplicate-handling-decided) |
| 3 (P1) witness condition not provable from signed data | Fixed by both means the review offered: the signed payload now carries `witnessedAt` (covered by the signature, bounded to ±5 min/24 h), and witness keys must be accepted in the replaced pin **at verification time**. "Accepted at signing time" is explicitly dropped as unverifiable. | [section 12.3](#123-the-rebootstrap-witness) |
| 4 (P1) pin history proves only digest links | Fixed by narrowing the claim explicitly: a table of what the history does and does not prove (digest-chain consistency, not historical contents, not operator tamper-evidence), plus OS-7 (retain prior artifacts) and OS-8 (external checkpoint) as the undecided stronger options. | [section 12.2](#122-pin-history-retention-and-verification) |
| 5 (P2) transition-window start referenced an announcement field that does not exist | Fixed: the window starts when A observes and validates a `trust-transition` whose `from` is the accepted content and whose `next.keyId` is in the pin, and ends when that successor's revision is accepted or after `rotationGrace`. The definition and [section 8.1](#81-the-rotation-sequence) now use the same terms. | the vocabulary table, [section 8.1](#81-the-rotation-sequence) |

### Fourth review 2026-12-24 (comment #8022463218) — this revision

| Finding | Disposition | Where |
| --- | --- | --- |
| 1 (P1) `witnessedAt` treated as proof of signing time | Fixed by the review's second option: `witnessedAt` is explicitly a **signed claim by the witness**, never evidence of when the signature was made; the freshness check bounds the claim only, and the carrying condition is acceptance of both witness keys at verification time (not effective-revoked, not ended, not revoked by the replacement). Case `Wt3` shows a backdated claim inside the window verifying and the same artefact refused against the wrong pin; trusted timestamps are OS-10. | [section 12.3](#123-the-rebootstrap-witness), fixture `W-1` |
| 2 (P1) two incompatible definitions of the window start | Fixed: `rotationGrace` runs from `transitionObservedAt`, the verifier's local time at the first successful validation, persisted in the state store together with the observed transition's digest. Re-delivery never resets or extends it; a lost store loses the clock and follows the state-integrity rules. Cases `Win1` (late first delivery), `Win2` (replay), `Win3` (`V-23` delivered after the grace). | [section 8.1](#81-the-rotation-sequence), fixture `V-23` |

### Fifth review 2026-12-24 (comment #8022663979) — this revision

| Finding | Disposition | Where |
| --- | --- | --- |
| 1 (P1) §12.3 called freshness "never a security condition" while the algorithm rejected out-of-window witnesses | Fixed by choosing the review's second model and stating it once, everywhere: the 24 h window is an explicit **local witness-freshness policy that does gate acceptance**. §12.3 now separates the policy gate (`witness_expired`/`witness_in_future`, a policy rejection, never a forgery verdict) from the cryptographic condition (the witness keys must be accepted at verification time), and the verifier steps are a table in which step 4 is labelled the policy gate. The backdating caveat is kept: a signed instant proves only what the witness claimed, undetectably backdated inside the window, and a trusted timestamp is OS-10. Fixture-level coverage: case `Wt3` — a backdated claim inside the window is accepted, claims outside it are refused by policy, and the same artifact is refused against the wrong pin. | [section 12.3](#123-the-rebootstrap-witness) |

### Final P2 review 2026-12-24 (comment #8022742277) — this revision

| Finding | Disposition | Where |
| --- | --- | --- |
| 1 (P2) §12.3 said the replacement pin was checked "before it is even read", while its steps read `previous`, `version`, `pinDigest` and `revoked[]` | Fixed: the order is now explicit and safety-first — duplicate-aware parse and strict schema first, then the semantic/cryptographic checks on the parsed pin, then `readPin` for the full chain/history check. No check reads a field from the unvalidated object. The model uses `parsed.pin` rather than a raw cast; a malformed replacement is refused as `rebootstrap_refused` before its fields are trusted. | [section 12.3](#123-the-rebootstrap-witness), gate 21 |

**Evidence boundary (unchanged, stated wherever it matters).** The model, the spec and the fixtures are design-only: the model is not wired
into the CLI, the plugin or `cordis.patch.yml`, the spec runs under a local Vitest/Zod shim, and no `pnpm check` was run in the workspace that
produced this revision. The scenario count is design-model evidence only, not evidence of an integrated verifier. Implementation approval
remains with the reviewer.

## 19. Inspected files and tests

| Area | Files | Tests |
| --- | --- | --- |
| Announcement contract (unchanged) | [`src/federation/announcement.ts`](../src/federation/announcement.ts), [`src/packs/jcs.ts`](../src/packs/jcs.ts) | [`tests/federation-verify.spec.ts`](../tests/federation-verify.spec.ts) |
| Verifier and state (#162 baseline) | [`src/federation/verify.ts`](../src/federation/verify.ts) | [`tests/federation-verify.spec.ts`](../tests/federation-verify.spec.ts) |
| Operator CLI (#162 baseline) | [`scripts/federation-verify.ts`](../scripts/federation-verify.ts) | [`tests/federation-verify.spec.ts`](../tests/federation-verify.spec.ts) |
| Duplicate-aware JSON check | [`src/federation/dupjson.ts`](../src/federation/dupjson.ts) | [`tests/federation-lifecycle.spec.ts`](../tests/federation-lifecycle.spec.ts) (`dup1`, `dup2`, escaped and nested duplicates) |
| v1 design model and fixtures | [`src/federation/lifecycle.ts`](../src/federation/lifecycle.ts), [`tests/federation-lifecycle.spec.ts`](../tests/federation-lifecycle.spec.ts), `tests/fixtures/federation-lifecycle/*.json`, `tests/fixtures/federation-lifecycle/FIXTURES.json` | [`tests/federation-lifecycle.spec.ts`](../tests/federation-lifecycle.spec.ts) |
| Federation boundary | [012](012-federation-boundary.md), [features/federation.md](features/federation.md) | [`tests/docs.spec.ts`](../tests/docs.spec.ts), [`tests/docs-index.spec.ts`](../tests/docs-index.spec.ts) |
| PoC evidence | #162 (issue), PR #164, PR #170 | — |
