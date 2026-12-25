# Prompt-pack Slice B contract: preview, apply, rollback and provenance

**Status: proposed contract for #147. `Preview` is proposed as a separately authorizeable read-only slice; `apply`, `rollback` and `remove` remain NO-GO until this contract and the operator path are reviewed. This document authorizes no implementation.**

## 1. Scope

Slice A (#148, merged in #151) validates a pack and exposes `list`, `inspect` and `verify` without side effects. Slice B is the operator path that turns a validated pack into a new prompt revision.

It has four separately reviewable parts:

| Part | What it does | Risk |
| --- | --- | --- |
| **B1 Preview** | Compute the scoped result, diff and `result_digest`; write nothing | read-only |
| **B2 Apply** | Write the previewed result as a new `PromptVersion` with CAS | mutation |
| **B3 Rollback / remove** | Write a new revision restoring/clearing the role-owned overrides | mutation |
| **B4 Provenance / audit** | Record pack identity, baseline, actor and approval evidence | audit |

B1 is the only part that may be authorized before B2-B4. It must not write a pin, revision, audit record or settings value.

## 2. Inputs and ownership

A preview needs:

- a validated pack (`ValidatedPack` from Slice A), not raw files;
- the current `PromptConfig` and its `baseRevision`;
- the role (`worker` or `orchestrator`) and the pack's identity/digests;
- the current active pack/pin state for that role, if any.

The pack is **data**. It cannot add tools, credentials, permissions, model routing, sandbox settings, `skill/*` or inline skills. The result is a `PromptConfig`; no other runtime state changes.

## 3. Scoped preview (B1)

The preview follows OD-6 exactly:

1. Start from the current full `PromptConfig`.
2. Replace the role-owned override set with the pack's allowed-part map:
   - a part present in the pack is set to the pack value;
   - an allowed part omitted by the pack has its override removed;
   - nothing outside the role's allow-list is read, written or deleted.
3. Preserve every other field, the other role's overrides and unrelated local edits.
4. Compute `result_digest` over the deterministic validated full config:
   `SHA-256("dsh-prompt-result:v1" || 0x00 || JCS(result))`.
5. Return the expected new revision only as a prediction; it is not reserved and does not exist until apply.

Preview output:

```json
{
  "pack": { "role": "worker", "name": "default-worker", "version": "1.2.0", "content_digest": "sha256:…" },
  "baseRevision": 41,
  "currentRevision": 41,
  "role": "worker",
  "changedParts": ["runtime/worker", "runtime/work"],
  "removedParts": ["runtime/handoff/worker"],
  "overwrittenLocalEdits": ["runtime/work"],
  "preservedParts": ["runtime/orchestrator"],
  "result": "<full PromptConfig>",
  "resultDigest": "sha256:…",
  "expectedRevision": 42
}
```

`changedParts` and `removedParts` are sorted by code-unit order for deterministic output. `overwrittenLocalEdits` names role-owned parts whose current override differs from the pack and is replaced. `preservedParts` names non-target overrides that survive, including the other role's pack.

Preview must be pure: no store read beyond the current config, no file/network write, no pin change, no prompt revision.

## 4. Apply (B2)

Apply is a management-API operation, not a main-Session tool:

- requires operator identity and `prompts:write`;
- is enumerated in `MUTATION_INVENTORY`;
- consumes a preview token/digest and the previewed `baseRevision`;
- revalidates the pack identity/digest, baseline, role and current config at commit;
- computes the same `result_digest` as the preview and refuses if it differs;
- writes an ordinary prompt revision through the existing save path with `baseRevision` compare-and-swap;
- returns the new revision and the provenance record.

A stale preview, concurrent edit, changed pack bytes, changed baseline or changed role state refuses without a partial write.

No implicit merge, no three-way merge and no best-effort rebase. A local edit to a role-owned part is overwritten; a local edit outside the role is preserved. Both are visible in preview.

## 5. Pin and provenance (B4)

- At most one active pack per role. Applying a pack replaces that role's active pin; the other role is untouched.
- The new `PromptVersion` carries `source` metadata: pack role/name/version, `content_digest`, `config_digest`, baseline/merge base, preview id and `result_digest`.
- The pin is a projection of the revision, not the source of truth. A later local prompt edit marks the pin `diverged`; Sessions attribute themselves to the revision they actually loaded.
- The registry is not consulted at runtime. An unavailable registry affects no running Session.
- Audit records actor, operation, pack identity, pack digest, `baseRevision`, `result_digest`, new revision, approval reference and timestamp. No secrets or prompt text are copied into the audit record.

## 6. Rollback and remove (B3)

- **rollback** restores the previous role-owned override set from a named earlier revision; it creates a new revision and preserves every part outside the target role.
- **remove** clears the active pack's role-owned overrides and pin, returning that role to built-in values; it creates a new revision and preserves every part outside the target role.
- neither is time-travel; neither replaces the full config; both use the same CAS/commit-revalidation path and audit as apply.
- a rollback target must be a revision this deployment actually had, not an arbitrary pack from the registry.

## 7. Failure codes

| Code | Refused |
| --- | --- |
| `unauthorized` | no operator identity or `prompts:write` |
| `stale_base` | current revision differs from the previewed `baseRevision` |
| `preview_expired` | preview token outside its short lifetime |
| `preview_mismatch` | pack bytes, baseline or result digest differs from the preview |
| `pack_invalid` | Slice A validation failed |
| `role_conflict` | a role state changed since preview |
| `cas_conflict` | the prompt save's CAS refused the write |
| `provenance_missing` | the result cannot be attributed to pack + base revision |
| `rollback_target_unknown` | rollback names a revision this deployment never had |

Every refusal is typed, leaves no partial write, and is auditable.

## 8. Security boundaries

- No main-Session pack tool in v1. A Session-originated mutation would need #28 Slice 2 and a separate authorization.
- No pack execution: packs contain data only; `skill/*`, inline skills, tools, model routing and sandbox settings are outside the artifact.
- No runtime fetch or registry dependency at runtime.
- Preview is read-only and may be exposed as a read-only CLI/API; apply/rollback/remove are operator-only management operations.
- v1 is unsigned. First-seen digest pinning and operator review are limitations, not a trust claim.

## 9. Test matrix

| Case | Expected |
| --- | --- |
| preview a worker pack while orchestrator overrides exist | orchestrator config preserved byte-for-byte |
| preview an orchestrator pack while worker overrides exist | worker config preserved |
| local edit to non-target part | preserved and shown |
| local edit to role-owned part | overwritten and listed in `overwrittenLocalEdits` |
| pack omits an allowed part present in current overrides | that override removed and listed |
| preview twice with unchanged inputs | identical `resultDigest` |
| apply after a concurrent revision | `stale_base`/CAS refusal, no write |
| apply after pack bytes changed | `preview_mismatch`, no write |
| apply without operator / `prompts:write` | 401/403, no write |
| apply success | new revision, provenance and audit record |
| rollback | new revision restores only role-owned overrides |
| remove | new revision clears only role-owned overrides and pin |
| registry unavailable after apply | running Sessions unaffected |

## 10. Open decisions

1. Preview token format and lifetime (short-lived signed token vs storing a preview record).
2. Store for the active pin: settings, prompt version metadata, or both; must survive restart and mark divergence.
3. Exact management-API route names and response shape; must be added to `MUTATION_INVENTORY`.
4. Whether B1 preview can be merged before B2 and what review gate applies to it.
5. Whether eval evidence from OD-8 is required at preview, apply, or both; evidence is advisory, never authorization.

## 11. References

- #147 — owner decisions OD-1..OD-10 and Slice A contract.
- `docs/017-prompt-packs.md` — implemented Slice A validator.
- `docs/004-prompts.md` — prompt revisions, preview and save semantics.
- `src/packs/` — Slice A contract, canonicalization and validation.
- `src/app/api.ts` — existing `PUT prompts` and `POST prompts/preview` surfaces.
