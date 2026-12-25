# C3 as a UIA service participant

**Status: design/pilot only. UIA-CORE-001 is Candidate Draft Normative and `uia/STATUS.md` is `NOT_READY`; UIA-CORE-003 is not implemented. This document does not create authority, a registry or a production identity.**

## 1. Why this note exists

C3 (`superagent-c3-dev`) is the control plane that accepts work, launches reviewers and will eventually produce federation-facing evidence. The tempting shortcut is to call the running C3 a "UIA identity". UIA separates four things that must not collapse:

| Layer | Meaning for C3 | Portability |
| --- | --- | --- |
| Participant | `agent-federation/superagent-c3`, a `SERVICE` participant | durable |
| IdentityVersion | the declared protocols, public credentials and `profile_ref` of that participant | durable, immutable |
| RuntimeInstance | one C3 deployment/process, bound to a release and host | ephemeral |
| AuthorityPrincipal | a separate grant; **none in this pilot** | never travels with identity |

The pilot gives C3 a *legible participant record* and a *runtime binding*, not authority. A consumer can say "this is the C3 participant" and "this is the runtime that signed now"; it cannot say "this C3 may merge, delegate or spend" from identity alone.

## 2. Participant

```json
{
  "participant_id": "participant:agent-federation/superagent-c3",
  "participant_type": "SERVICE",
  "operator": "agent-federation",
  "declared_role": "control-plane/operator",
  "authority_claims": []
}
```

`participant_id` is a stable federation-local label, not a global UUID. The operator that issues the identity owns its namespace and must document the mapping to the human/legal operator.

## 3. IdentityVersion

The first version is a declaration, not a capability:

```json
{
  "identity_version_id": "urn:uia:identity-version:sha256:<digest>",
  "participant_id": "participant:agent-federation/superagent-c3",
  "schema_version": "UIA-CORE-001/0.4",
  "declared_protocols": ["pap/0.1", "fer.mvp/0", "dsh-superagent/0.3"],
  "profile_ref": "urn:agent-federation:profile:sha256:<participant-profile-digest>",
  "public_credentials": [{ "type": "ed25519", "key_id": "c3-2026-12", "public_key": "<base64url>" }],
  "lineage": [],
  "published_at": "2026-12-25T00:00:00.000Z",
  "authority": null
}
```

- `profile_ref` points to the Participant Profile owned by `.github#47`; this note does not redefine that profile.
- `declared_protocols` are declarations, not proof; conformance evidence belongs to the profile and, later, to PAP evidence.
- `authority: null` is deliberate. UIA-CORE-003, when it exists, is the only place a grant could be described.

## 4. RuntimeInstance

Every C3 deployment gets its own descriptor:

```json
{
  "runtime_instance_id": "runtime:c3:agent-life:superagent-c3-dev:2026-12-25",
  "participant_id": "participant:agent-federation/superagent-c3",
  "identity_version_id": "urn:uia:identity-version:sha256:<digest>",
  "host": "agent-life",
  "deployment": "superagent-c3-dev",
  "release": {
    "manifest_digest": "sha256:<dsh-runtime-release-manifest>",
    "source_commit": "254c584...",
    "image_digest": "sha256:<worker-image>"
  },
  "runtime": { "dsh": "0.3.0-rc.4", "node": "26.15.1", "broker_protocol": "u15/1" },
  "started_at": "2026-12-25T00:00:00.000Z",
  "valid_until": "2026-12-25T01:00:00.000Z",
  "signature": "<operator signature over this descriptor>"
}
```

The release binding depends on #166 (signed runtime release manifest). Until #166 lands, the descriptor can carry a placeholder `manifest_digest` but must not claim production acceptance.

Restart semantics: a restart creates a new `RuntimeInstance`; it does not create a new `IdentityVersion` or `Participant`.

## 5. Key custody

- The descriptor is signed by an **operator-held Ed25519 key**, not by the C3 management token and not by the Worker broker.
- C3 receives only the public credential and a short-lived runtime descriptor; it does not mint its own identity.
- Rotation is a new public credential in a new `IdentityVersion`; old descriptors remain verifiable under their recorded version.
- Revocation is a separate record; a revoked identity version does not erase historical review or PAP evidence.

This keeps the management credential (which can mutate C3) separate from the federation identity (which only describes C3). Compromise of one must not silently become the other.

## 6. Local acceptance

A domain that wants to use this identity records a `LocalAcceptanceRecord`; it says "this domain recognized this version in this context", not "this participant may act".

Minimum fields:

- domain / acceptor principal;
- identity version and descriptor digest;
- scope/context;
- policy or assessment reference;
- validity window;
- revocation reference.

The gateway is the natural first acceptor. Its admission decision remains local policy and never issues authority (`.github#77`).

## 7. Flows

### First boot

1. Operator creates the Participant and IdentityVersion, signs with the operator key.
2. C3 writes a RuntimeInstance descriptor bound to the release manifest and signs it.
3. A gateway records LocalAcceptance for the version and context.
4. C3 may now *describe itself*; it has no new permission.

### Restart

1. New runtime descriptor with the same IdentityVersion.
2. Local acceptance remains valid if its policy allows; otherwise a new acceptance is recorded.
3. No authority change.

### Rotation / revocation

1. New public credential and IdentityVersion; old descriptors remain.
2. Revocation record is published and accepted locally.
3. Downstream evidence names the version that signed it; it is not rewritten.

## 8. Non-goals

- No UIA-CORE-003 authority, delegation, admission or revocation protocol.
- No registry, global discovery or "trusted participant" verdict.
- No replacement of management/operator credentials.
- No claim that C3 acts for a human operator.
- No production claim while UIA `STATUS.md` is `NOT_READY` and #74 remains open.

## 9. Open decisions

1. Is C3 a single `SERVICE` participant or a participant per repository/deployment?
2. Who is the issuer and what is the namespace policy for `participant_id`?
3. Is the operator key held by the human operator, the host, or a separate signer service?
4. Does restart require a new local acceptance when `valid_until` has not elapsed?
5. Which descriptor fields are mandatory before #166 lands?
6. How does a consumer pin the operator public key without a registry?

## 10. Acceptance for the pilot note

- The four layers are explicit and C3 never claims authority.
- The descriptor and `profile_ref` fields are named.
- Key custody, rotation, revocation and local acceptance are described.
- The runtime binding names #166 and states what is not yet available.
- Open decisions are recorded; no code or production action follows from this note.

## References

- `uia/docs/CORE-001.md`, `uia/docs/STATUS.md`, UIA #74.
- `.github#47` Participant Profile; `.github#77` zero-step onboarding.
- #166 signed runtime release manifest.
- #220 reviewer participant design (same participant/engine distinction).
- #235 tracking issue.
