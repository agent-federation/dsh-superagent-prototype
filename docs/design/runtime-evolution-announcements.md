# Runtime-evolution announcements for federation agents

**Design record: 024. Status: draft v2 for review (#263), revised after the receiver-side review in #267. This note defines a protocol shape, not an implementation, a registry, an authority, or an automatic updater.**

## 1. Why this note exists

A federation agent can already publish a signed runtime release. `v0.0.6` has:

- a tagged source commit;
- a Worker image pinned by digest;
- a signed `dsh-runtime-release.json`;
- a Sigstore bundle, provenance attestation and SBOM;
- a release sequence and a declared DSH range.

What is missing is a **small, signed, discoverable statement** that tells other participants what changed, what the release is compatible with, and what a receiver would do to adopt it. Today that information lives in release notes and in an operator's head.

The announcement is not an update command. It is a claim a receiver can verify. The receiver's local policy decides whether to act, and the host updater remains a separate, human-authorized step (Slice 2 in `docs/006-deployment.md`).

This revision addresses the five P1 findings from the C3 receiver review in #267:

1. discovery must use an existing, verifiable surface rather than the token-bearing panel;
2. `expires_at` is context, never adoption grounds;
3. compatibility is a projection of the release manifest, never a replacement;
4. a receipt separates verified facts from signed claims;
5. the receiver's accepted-announcement and adopted-release records are explicit.

## 2. Boundaries

| Concept | Meaning in this note |
| --- | --- |
| Runtime release | A signed artifact set, represented by `dsh-runtime-release.json` and its assets. |
| Evolution announcement | A signed statement by a publisher that a runtime release exists, what it changes, and what it requires. |
| Receiver | A participant that fetches, verifies and records an announcement. |
| Adoption | A local operator decision, followed by a host update and a new `RuntimeInstance`. It is not part of this document. |
| Authority | A separate grant. An announcement never creates one. |
| Revocation | A separate signed statement about an announcement or release; absence is not revocation. |

Four rules keep the design honest:

1. **Announcement ≠ authority.** Publishing an announcement grants nothing.
2. **Announcement ≠ adoption.** Receiving an announcement changes no runtime.
3. **Evidence over prose.** The signed release digest and independent verification outrank a human-readable changelog.
4. **The manifest is authoritative.** Compatibility and artifact facts are projections of the manifest; where the two disagree, the manifest wins and the announcement is refused.

## 3. Document shape

An announcement is a JSON document with a detached signature. It reuses the release manifest instead of restating artifact facts as if they were independently true.

```json
{
  "schema": "agent-federation/runtime-announcement/v1",
  "design_record": "024",
  "announcement_id": "sha256:<domain-separated digest of the canonical document>",
  "publisher": {
    "participant_id": "participant:agent-federation/superagent-c3",
    "runtime_instance_id": "runtime:c3:agent-life:superagent-c3-dev:2026-12-25",
    "identity_version_id": null
  },
  "signer": {
    "kind": "release-workflow",
    "identity": "https://github.com/agent-federation/dsh-superagent-prototype/.github/workflows/release.yml@refs/tags/v0.0.6",
    "issuer": "https://token.actions.githubusercontent.com",
    "key_id": null
  },
  "release": {
    "component": "dsh-superagent-worker",
    "image_repository": "ghcr.io/agent-federation/dsh-superagent-worker",
    "version": "0.0.6",
    "source_repository": "agent-federation/dsh-superagent-prototype",
    "source_commit": "bae17ec148302a3865f51508926e0961d14e995f",
    "manifest_digest": "sha256:<domain-separated digest of the signed manifest bytes>",
    "image_digest": "sha256:80af0f0711c02917d98997b31bcf74d4c2bcba6c0c3d17bcc9e21b1867b484e2",
    "release_sequence": 6,
    "sequence_scope": "repository-release-history"
  },
  "requires": {
    "dsh": ">=0.3.0-rc.4 <0.4.0",
    "node": ">=26.15.1 <27.0.0",
    "broker_protocol": "2",
    "platform": ["linux/amd64"]
  },
  "protocol_declarations": {
    "uia": null,
    "pap": "pap/0.2",
    "fer": "fer.mvp/0"
  },
  "changes": {
    "summary": "Signed review-engine image; admission/digest plumbing; review runtime slices.",
    "highlights": [
      "review-engine image is built, signed and pinned by digest",
      "review invocation container profile and bundle plumbing",
      "fleet capacity and ready-work dispatch design"
    ],
    "change_classes": ["runtime", "security", "review", "docs"]
  },
  "migration": {
    "required": true,
    "state_schema": "unchanged",
    "operator_actions": [
      "update the Worker image digest in cordis.patch.yml",
      "restart the instance during a no-ticket window",
      "run one end-to-end ticket before accepting more work"
    ],
    "configuration_changes": []
  },
  "rollback": {
    "candidate_version": "0.0.5",
    "candidate_image_digest": "sha256:<previous image>",
    "candidate_sequence": 5,
    "notes": "The receiver must confirm this digest against its own adopted history; the announcement cannot choose the rollback target."
  },
  "issued_at": "2026-12-25T20:00:00.000Z",
  "expires_at": "2027-01-25T00:00:00.000Z",
  "evidence": {
    "manifest_asset": "dsh-runtime-release.json",
    "manifest_signed_asset": "dsh-runtime-release.signed.json",
    "manifest_bundle_asset": "dsh-runtime-release.sigstore.json",
    "announcement_bundle_asset": "dsh-runtime-announcement.sigstore.json",
    "release_assets_base": "https://github.com/agent-federation/dsh-superagent-prototype/releases/download/v0.0.6/"
  },
  "signature": {
    "algorithm": "sigstore-keyless",
    "bundle_asset": "dsh-runtime-announcement.sigstore.json"
  }
}
```

A non-GitHub publisher uses the existing instance/trust key surface instead of a release workflow identity:

```json
{
  "signer": {
    "kind": "participant-key",
    "identity": "participant:agent-federation/example",
    "issuer": null,
    "key_id": "example-2026-12"
  },
  "signature": { "algorithm": "ed25519", "key_id": "example-2026-12" }
}
```

The first version supports exactly these two anchors. UIA `identity_version_id` is optional in the announcement; it is **not** required to verify a release and is not a substitute for a signing key. A participant that cannot produce a verifiable anchor records an unverified announcement as context and does not treat it as a candidate for adoption.

### 3.1 Canonical bytes and digests

- `announcement_id` is computed as `H("agent-federation/runtime-announcement/v1" || 0x00 || canonical-bytes-with-announcement_id-and-signature-omitted)`, domain-separated like `manifestDigest` in `src/release/manifest.ts`.
- The signature covers the canonical bytes **including `announcement_id`** and excluding only `signature`. The receiver recomputes the id from the document with `announcement_id` and `signature` omitted, then verifies the signature over the document with `announcement_id` present; this makes the id signed without making it self-referential.
- `manifest_digest` is the domain-separated digest of the **signed manifest bytes**, not of the pretty-printed asset. The receiver fetches the signed asset and checks that the bytes match.
- `image_digest` is the bare image digest, equal to the manifest's `image.digest`; `image_repository` supplies the reference, so a receiver compares `image_repository@image_digest` exactly.
- `release_sequence` is a publisher claim scoped by `sequence_scope`. It is not a global clock, and a lower value is not automatically a downgrade when the scope or release line differs; see §5.3.
- `expires_at` is advisory for context. It never makes an announcement an adoption ground (see §5.2).

### 3.2 Compatibility and protocol declarations

The `requires` block is a **convenience projection** of the release manifest, not a second contract:

- `dsh` and `node` copy the manifest's full ranges; a missing or weaker value is a schema error.
- `broker_protocol` and `platform` are required capabilities; an unknown required capability refuses.
- `protocol_declarations` (`uia`, `pap`, `fer`) are informational. They are not versions to compare for exact equality and are not gates for every receiver.
- A receiver MUST check the manifest's own `dsh`, `node`, `broker_protocol` and `platform` fields against its runtime. The announcement may make the check convenient; it cannot relax it.
- Compatibility is a claim until the receiver tests the candidate locally. The announcement does not prove interoperability.

## 4. Discovery

The announcement must be fetchable without a central registry owning the truth and without exposing a management surface.

Preferred order for v1:

1. **Inside the signed release**: `dsh-runtime-announcement.json` and its Sigstore bundle are release assets next to `dsh-runtime-release.json`. The release itself is the unit of discovery; the announcement is an asset of that release, not a second claim hosted elsewhere.
2. **Existing federation surfaces**: a participant that is not a GitHub release publisher uses the #162 instance-announcement discovery and the #171 trust key lifecycle; its announcement is signed by the key that surface already knows. No new well-known path is introduced in v1.
3. **Optional federation registry**: a later index may point at announcements, but it is a convenience, not an authority. Every receiver verifies signatures and digests itself.

Rules:

- Discovery returns **signed documents**, never rendered claims.
- Do not expose the C3 management panel or any token-bearing origin to federation peers; the panel is not a discovery surface.
- Lists are bounded and carry a cursor; a receiver must not need unbounded history.
- Absence from a bounded list is not revocation and not withdrawal. Only a signed revocation statement (§5.4) withdraws a prior announcement.
- Caching is allowed. Expiry is context only (see §5.2).

### 4.1 Release-adjacent layout and asset names (slice B, #270)

One release publishes the whole set under its tag, `…/releases/download/<tag>/`:

| Asset | Role |
| --- | --- |
| `dsh-runtime-release.json` | The signed release manifest; the release's unit, and the file discovery reads to confirm the release publishes a manifest. |
| `dsh-runtime-release.signed.json` | The canonical signed manifest bytes. |
| `dsh-runtime-release.sigstore.json` | The manifest's Sigstore bundle. |
| `dsh-runtime-announcement.json` | The announcement of §3, at the well-known name `ANNOUNCEMENT_ASSET`. |
| `dsh-runtime-announcement.sigstore.json` | The announcement's detached Sigstore bundle, at `ANNOUNCEMENT_BUNDLE_ASSET`. |

`src/release/announcement-discovery.ts` resolves these names from a repository and tag (or the release page URL an operator copied) and reads
the pair with **one bounded request per asset**: a `GET` on `https://github.com/<owner>/<name>/releases/download/<tag>/` with no credential,
no redirect followed, one deadline over the whole read and a body cap. Nothing else is asked: no GitHub API list, no well-known path, no
registry and no panel route.

The refusals are closed (`DiscoveryRefusalCode`): `invalid_release`, `missing_asset`, `mismatched_asset_pair`, `asset_url_refused`,
`http_error`, `timeout`, `network_error`, `oversized_asset`, `malformed_document`. A document the #269 schema refuses is
`malformed_document` with the schema's own code on `cause`. Expiry is `reading.expired`, context only.

Discovery verifies nothing. The cache holds raw bytes and their source metadata, never a parsed document or an acceptance, so a cached read
goes through the same schema as a fetched one and a stale refetch cannot become an implicit acceptance. Signature, certificate, digest and
manifest checks, the records and the receipt are §5 and slice C.

## 5. Receiver records and verification

A receiver maintains two records per `(publisher.participant_id, release.component)`.

### 5.1 Verified announcement record

Written after the announcement and release artifacts verify:

- `announcement_id`, canonical bytes digest, `issued_at`, `expires_at`;
- publisher, signer identity, `key_id` or workflow identity, verification time and tools;
- `release.version`, `manifest_digest`, `image_repository`, `image_digest`;
- `release_sequence` and `sequence_scope`;
- the release-manifest facts used for compatibility (`dsh`, `node`, `broker_protocol`, `platform`);
- the outcome of each check and any refusal reasons.

This record is retained after expiry and after the announcement drops out of a bounded discovery list. It is the operand for replay and equivocation checks. A record does not prove the publisher is currently online.

### 5.2 Expiry and replay

- An announcement older than `expires_at` is **context**, never grounds for adoption. The receiver may keep and display it; a host updater must not consume it.
- Replay is prevented by retaining the verified record and comparing `announcement_id`, manifest digest, image digest and sequence; expiry alone is not a replay defence.
- A cached, mirrored or re-published expired announcement does not become current because its signature is valid.

### 5.3 Sequence, downgrade and backports

- `release_sequence` is a publisher-defined history count within `sequence_scope`; the current v0.0.6 workflow derives it per repository. It is not assumed monotonic across release lines or publishers.
- The receiver's downgrade floor is the greater of the highest verified announcement floor and the adopted-release sequence **within the same `sequence_scope`**.
- A lower sequence in a different scope (for example a hotfix line) is recorded as a conflict/candidate, not silently accepted and not automatically refused as malicious. Adoption still requires explicit operator action.
- An announcement must not ask the receiver to lower its floor. A rollback is a separate operator decision with an already-adopted target.

### 5.4 Revocation, equivocation and conflict

- A revocation is a separate signed document `agent-federation/runtime-announcement-revocation/v1`, naming `(publisher, component, announcement_id, manifest_digest, image_digest)` and a reason. It is fetched through the same release asset or existing federation surface, not only from the publisher's possibly-compromised origin.
- A revocation can invalidate a verified announcement; for an adopted release it raises a local alert and requires operator action. It never auto-uninstalls or auto-upgrades.
- Two signed announcements with the same `(publisher, component, version, sequence_scope, release_sequence)` but different `announcement_id`, manifest digest or image digest are an **equivocation conflict**. The receiver records both, refuses adoption, and reports the conflict; it does not pick the newest timestamp.
- `announcement_id` is in the signed bytes, so a forwarder cannot change it without breaking the signature.

### 5.5 Verification order

1. Parse strict schema; reject duplicate keys, unknown required fields, malformed digests and invalid timestamps.
2. Verify the signer: release-workflow identity or the participant pin known from the existing federation surface.
3. Resolve the release manifest and announcement bundles; verify the Sigstore evidence with the receiver's own tools.
4. Check `manifest_digest`, `image_repository@image_digest` and the release manifest's own compatibility ranges.
5. Check sequence/scope against the verified record and adopted-release record.
6. Check for revocation/equivocation conflicts.
7. Record the receipt (§5.6); a refusal is recorded with the same care as an acceptance.

### 5.6 Receipt: verified facts and claims

A receipt is written once, de-duplicated by `(announcement_id, publisher, signer, key_id)`, and distinguishes:

```json
{
  "schema": "agent-federation/runtime-announcement-receipt/v1",
  "announcement_id": "sha256:<...>",
  "publisher": "participant:agent-federation/superagent-c3",
  "component": "dsh-superagent-worker",
  "decision": "verified",
  "verified": {
    "signer": "https://github.com/.../release.yml@refs/tags/v0.0.6",
    "verified_at": "2026-12-25T20:01:00.000Z",
    "tools": ["cosign/2.4.3"],
    "manifest_digest": "sha256:<...>",
    "image_repository": "ghcr.io/agent-federation/dsh-superagent-worker",
    "image_digest": "sha256:<...>",
    "compatibility": { "dsh": ">=0.3.0-rc.4 <0.4.0", "node": ">=26.15.1 <27.0.0" },
    "release_sequence": 6,
    "sequence_scope": "repository-release-history"
  },
  "claims": {
    "changes": { "summary": "Signed review-engine image" },
    "migration": { "state_schema": "unchanged" },
    "rollback_candidate": { "version": "0.0.5" }
  },
  "refusals": []
}
```

- A host updater may consume only `verified`. The `claims` block is for a human to read; it is signed but not independently verified.
- `rollback_candidate` is a candidate only. The receiver checks the candidate digest against its adopted history; the announcement cannot name an arbitrary downgrade target.
- A receipt is tamper-evident only relative to its local trust anchor. A same-UID process that can write the receipt store can replace a receipt and its local key; this design does not claim remote attestation. The implementation must state that limitation and not imply stronger guarantees.
- A later `cosign`/Rekor failure means the release is not re-verifiable at that time; the receipt records the verification time and tools so the change is visible rather than silent.

## 6. Threat model

| Threat | Mitigation |
| --- | --- |
| Malicious or compromised publisher key | Pinned signer per publisher/component; revocation statement; no authority from announcement. |
| Downgrade to an older signed release | Sequence floor per scope + adopted-record check; explicit operator rollback only. |
| Replay of an old announcement | Retained verified record and digests; expiry is context only. |
| Equivocation (different announcements for one version) | Signed `announcement_id`, retained conflict record; adoption refused until a human resolves it. |
| Tampered changelog or migration advice | Signed canonical bytes; split into `claims`; artifacts verified separately. |
| Announcement as operator instruction (confused deputy) | Host updater consumes `verified` only; `migration.operator_actions` are claims for a human. |
| Announcement spam / unbounded history | Bounded release assets and optional lists; no unbounded fetch requirement. |
| Token-bearing panel exposed to peers | Panel is never a discovery surface; use signed release assets or existing federation surfaces. |
| Registry compromise | Registry is not authoritative; every receiver verifies signatures and digests itself. |
| Stale/withdrawn announcement | Signed revocation statement; absence from a list is not revocation. |
| Non-GitHub participant without a verifiable anchor | Record as unverified context; no adoption. |

## 7. Non-goals

- no automatic runtime replacement;
- no central trust score or ranking;
- no registry-owned truth;
- no promise that a changelog is complete;
- no host updater in this design;
- no reuse of this document as an authority grant;
- no claim that a receipt resists a same-UID writer.

## 8. Open questions

1. Should the first implementation generate the announcement inside `release.yml` (keyless, release workflow identity) or from a separate publisher step? The release workflow is the natural signer for the artifact it built.
2. What is the minimal signed changelog? A free-text summary plus typed change classes is likely enough; a full changelog parser is overreach.
3. How are key rotation and revocation represented for participant-key signers without changing the #171 trust model?
4. Is `sequence_scope` per repository sufficient, or should it be per component/release line? The current workflow uses a repository history count; backports need a stated policy.
5. Which parts of the verified record are exported as evidence, and for how long? The store is local; a receipt is not remote attestation.
6. Should a relay/forwarder kind exist at all? v1 says a publisher announces its own release; third-party re-announcement is out of scope.

## 9. Implementation split (after this design is accepted)

- **A. Schema and test vectors**: JSON Schema, canonicalization, domain-separated digests, signatures, negative cases; no network. Include expired, revoked, backport/lower sequence, digest mismatch, duplicate keys, unknown required member, and an announcement signed by the wrong anchor.
- **B. Release-asset discovery**: fetch the announcement and bundle from the release, bounded and cache-aware; no adoption. Implemented in `src/release/announcement-discovery.ts` (#270), with the layout of §4.1.
- **C. Verifier and receipt**: reuse `scripts/verify-release.ts` and the existing admission policy; produce the split receipt; write/read the two local records.
- **D. Revocation/equivocation**: signed revocation statement and conflict record; no auto-uninstall.
- **E. Host updater (Slice 2)**: separate issue; explicit operator approval, compatibility test and rollback; never driven by an announcement alone.

No implementation issue should be marked `ready-for-agent` until this revision and its P1 dispositions are reviewed.

## 10. References

- `docs/006-deployment.md` — release assets, verification flow and the Slice 2 boundary.
- `docs/021-c3-uia-service-participant.md` — participant, IdentityVersion and RuntimeInstance separation.
- `docs/020-pap-decision-window.md` — independent verification and receipts.
- `scripts/verify-release.ts` — the existing read-only release verifier.
- `src/release/manifest.ts`, `src/release/policy.ts` — domain-separated digests, compatibility ranges and rollback semantics.
- `src/federation/announcement.ts`, `src/federation/trust.ts` — the existing #162/#171 announcement and key surfaces.
- #267 — C3's receiver-side review of the first draft.
