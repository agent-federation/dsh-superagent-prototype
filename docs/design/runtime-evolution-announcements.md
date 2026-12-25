# Runtime-evolution announcements for federation agents

**Status: design draft for discussion (#263). This note defines a protocol shape, not an implementation, a registry, an authority, or an automatic updater.**

## 1. Why this note exists

A federation agent can already publish a signed runtime release. `v0.0.6` has:

- a tagged source commit;
- a Worker image pinned by digest;
- a signed `dsh-runtime-release.json`;
- a Sigstore bundle, provenance attestation and SBOM;
- a release sequence and a minimum DSH version.

What is missing is a **small, signed, discoverable statement** that tells other participants what changed, what the release is compatible with, and what a receiver would have to do to adopt it. Today that information lives in release notes and in an operator's head.

The announcement is not an update command. It is a claim that a receiver can verify. The receiver's local policy decides whether to act, and the host updater remains a separate, human-authorized step (Slice 2 in `docs/006-deployment.md`).

## 2. Boundaries

| Concept | Meaning in this note |
| --- | --- |
| Runtime release | A signed artifact set, represented by `dsh-runtime-release.json` and its assets. |
| Evolution announcement | A signed statement by a participant that a runtime release exists, what it changes, and what it is compatible with. |
| Receiver | A participant that fetches, verifies and records an announcement. |
| Adoption | A local operator decision, followed by a host update and a new `RuntimeInstance`. It is not part of this document. |
| Authority | A separate grant. An announcement never creates one. |

Three rules keep the design honest:

1. **Announcement ≠ authority.** Publishing an announcement grants nothing.
2. **Announcement ≠ adoption.** Receiving an announcement changes no runtime.
3. **Evidence over prose.** The signed release digest and its independent verification outrank a human-readable changelog.

## 3. Document shape

An announcement is a JSON document with a detached signature. It reuses the release manifest instead of restating artifact facts.

```json
{
  "schema": "agent-federation/runtime-announcement/v1",
  "announcement_id": "urn:agent-federation:announcement:sha256:<digest-of-canonical-document>",
  "publisher": {
    "participant_id": "participant:agent-federation/superagent-c3",
    "runtime_instance_id": "runtime:c3:agent-life:superagent-c3-dev:2026-12-25",
    "identity_version_id": "urn:uia:identity-version:sha256:<digest>",
    "key_id": "c3-2026-12"
  },
  "release": {
    "component": "dsh-superagent-worker",
    "version": "0.0.6",
    "source_commit": "bae17ec148302a3865f51508926e0961d14e995f",
    "manifest_digest": "sha256:<canonical dsh-runtime-release.json>",
    "image_digest": "sha256:80af0f0711c02917d98997b31bcf74d4c2bcba6c0c3d17bcc9e21b1867b484e2",
    "release_sequence": 6
  },
  "compatibility": {
    "dsh_min": "0.3.0-rc.4",
    "broker_protocol": "2",
    "platform": ["linux/amd64"],
    "uia": null,
    "pap": "0.2"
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
    "target_version": "0.0.5",
    "target_image_digest": "sha256:<previous image>",
    "sequence_floor": 5,
    "notes": "Restore the state backup if the state schema changed; otherwise revert the image pin and restart."
  },
  "issued_at": "2026-12-25T20:00:00.000Z",
  "expires_at": "2027-01-25T00:00:00.000Z",
  "evidence": {
    "release_assets": [
      "dsh-runtime-release.json",
      "dsh-runtime-release.signed.json",
      "dsh-runtime-release.sigstore.json",
      "provenance.attestation.json",
      "sbom.attestation.json"
    ],
    "verification_receipt": null
  },
  "signature": {
    "algorithm": "ed25519",
    "key_id": "c3-2026-12",
    "signature": "<base64url over canonical bytes without this field>"
  }
}
```

### 3.1 Canonical bytes and identity

- The announcement is signed over its canonical JSON bytes, excluding `announcement_id` and `signature`; `announcement_id` is the SHA-256 of those bytes.
- `manifest_digest` is the digest of the **signed manifest bytes**, not of the pretty-printed asset. A receiver must fetch the release assets and check that the bytes match before trusting a field copied from the announcement.
- `image_digest` must equal the image reference in the manifest. A mismatch is a refusal, not a warning.
- `release_sequence` must be strictly greater than the last sequence the receiver accepted for that publisher/component. This is a local monotonicity check, not a global clock.

### 3.2 Compatibility

- `dsh_min` is a minimum, not a range. A receiver whose DSH is older refuses the announcement.
- `broker_protocol` and `platform` are exact checks; an unknown required protocol refuses.
- `uia` and `pap` may be `null` when the release does not depend on them. A non-null value names the protocol version the publisher claims; the receiver checks its own support.
- Compatibility claims are **claims**. A receiver may test a candidate in its own environment and record the result; the announcement does not prove interoperability.

## 4. Discovery

The announcement must be fetchable without a central registry owning the truth.

Preferred order:

1. **Release-adjacent**: publish the announcement as a release asset or a well-known file next to the runtime release. This keeps the artifact and the statement together.
2. **Participant well-known**: `GET /.well-known/agent-federation/runtime-announcements.json` on the participant's origin, a bounded list of recent announcements.
3. **Federation registry**: a later discovery surface may index announcements by participant and component. The registry is a convenience, not an authority; receivers verify the signed document themselves.

Rules:

- Discovery returns **signed documents**, never rendered claims.
- A list has a small bound and a `next` cursor; a receiver must not be asked to fetch unbounded history.
- Absence is not a revocation. Revocation needs its own signed statement and local policy.
- Caching is allowed; expiry is advisory. A stale announcement does not authorize anything.

## 5. Verification and receipt

A receiver performs these checks in order:

1. Parse the document; reject unknown required fields, duplicate keys, malformed digests and invalid timestamps.
2. Verify the detached signature against the publisher's pinned key/identity for the announced `identity_version_id`.
3. Resolve the release assets; verify the Sigstore bundle and image signature with the receiver's own tools.
4. Check `manifest_digest` and `image_digest` against the verified assets.
5. Check `release_sequence` against the receiver's accepted record.
6. Check `dsh_min`, broker protocol, platform and declared protocol support.
7. Record a receipt: accepted/refused, reasons, observed values, the signing identity and the verification time.

The receipt is the only output that a host updater may consume. The announcement itself is never the trigger.

A refusal is recorded with the same care as an acceptance. Silent drops make equivocation and replay invisible.

## 6. Threat model

| Threat | Mitigation |
| --- | --- |
| Malicious or compromised publisher key | Pinned key/identity per participant; revocation statement; no authority from announcement. |
| Downgrade to an older signed release | Strictly increasing sequence; receiver records the floor; explicit operator rollback only. |
| Replay of an old announcement | Sequence + expiry; the receipt names the accepted sequence; old announcements do not change state. |
| Equivocation (different announcements for one version) | `announcement_id` and `manifest_digest`; receivers compare observed values and record conflicts. |
| Tampered changelog or migration advice | Signed canonical bytes; changelog remains a claim, artifacts are verified independently. |
| Announcement spam / unbounded history | Bounded lists, expiry, per-publisher rate limits at the discovery layer. |
| Confused deputy: receiver adopts because "the announcement said so" | No auto-update; host updater requires explicit operator approval and a local compatibility test. |
| Registry compromise | Registry is not authoritative; every receiver verifies signatures and digests itself. |
| Identity/authority confusion | The announcement carries a participant identity, not a grant; `authority` stays outside. |

## 7. Non-goals

- no automatic runtime replacement;
- no central trust score or ranking;
- no registry-owned truth;
- no promise that a changelog is complete;
- no host updater in the first implementation;
- no reuse of this document as an authority grant.

## 8. Open questions

1. Should the announcement be a release asset, a well-known file, or both? The release-adjacent form is simplest, but a participant may publish a release without a web origin.
2. What is the minimal signed changelog? A free-text summary plus typed change classes may be enough; a full changelog parser is probably overreach.
3. How are key rotation and revocation represented without a new authority model?
4. Should `release_sequence` be global per publisher or per component? The current release workflow uses a per-repository sequence; the announcement schema should follow the same scope.
5. Does the announcement belong in the existing `dsh-runtime-release.json`, or as a separate document? Keeping them separate avoids changing the signed release manifest and lets peers announce a release they did not build.
6. Which receiver records are durable? At minimum, accepted sequence and digest; full receipts may be exported as evidence, not stored forever.

## 9. Implementation split (after this design)

- **A. Schema and test vectors**: JSON Schema, canonicalization, signatures, negative cases; no network.
- **B. Well-known/release discovery**: bounded listing, fetch, parse, no adoption.
- **C. Verifier and receipt**: reuse `scripts/verify-release.ts` and the existing admission policy where possible.
- **D. Host updater (Slice 2)**: separate issue; explicit operator approval, compatibility test, rollback; never driven by an announcement alone.

No implementation issue should be marked `ready-for-agent` until the schema and threat model in this note are reviewed.

## 10. References

- `docs/006-deployment.md` — release assets, verification flow and the Slice 2 boundary.
- `docs/021-c3-uia-service-participant.md` — participant, IdentityVersion and RuntimeInstance separation.
- `docs/020-pap-decision-window.md` — independent verification and receipts.
- `scripts/verify-release.ts` — the existing read-only release verifier.
