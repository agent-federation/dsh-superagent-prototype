# 017 Role prompt-pack validation (Slice A)

This document describes the read-only prompt-pack validator added for #148. It implements **Slice A only** of the #147
contract (Slice A contract v2.2): parse and validate an artifact, compute its canonical identities, check its baseline, and
report through `list`, `inspect` and `verify`. It installs nothing, pins nothing and changes no prompt.

**Status:** `Implemented` for the read-only validator; `Planned` for everything Slice B and C own. [004 Prompts](004-prompts.md)
describes the prompt model this artifact carries.

Implementation does not authorize deployment, enablement or a federation claim, and it does not reopen the owner decisions
recorded in #147 (OD-1 to OD-10). Slice B — preview/apply, compare-and-swap, commit revalidation, revision provenance, audit,
rollback and remove — remains NO-GO until separately reviewed.

## What a pack is

A pack is a manifest and one canonical `PromptConfig` payload, in a registry checkout as:

```text
packs/<role>/<name>/<version>/manifest.json
packs/<role>/<name>/<version>/payload.json
```

The manifest names `schema` (`dsh-prompt-pack/v1`), `kind` (`prompt-pack`), `role`, `name`, `version`, `prompt_schema`,
`baseline` (`plugin_version` and one built-in-text hash per part it overrides) and `content_digest`; `signature` is reserved and
v1 does not verify it. The payload is the `PromptConfig` the role's parts are read from; its team sections may be omitted, which
takes their empty value.

## The role allow-list

`role` selects the whole list of parts a pack may carry, and every other part is refused by name, never applied:

| Role | Parts |
| --- | --- |
| `worker` | `runtime/worker`, `runtime/work`, `runtime/handoff/worker` |
| `orchestrator` | `runtime/orchestrator`, `runtime/dispatch`, `runtime/admission`, `runtime/handoff/orchestrator` |

Shared parts, the team sections (`communication`, `scope`, `delivery`), the generated `runtime/environment` and `runtime/policy*`,
every `skill/*` override and inline `skills` text stay outside a role pack. `reviewer` is not a role here: there is no reviewer
prompt path yet.

`runtime/admission` is accepted only for the orchestrator, and the allow-list is not the proof the contract asks for. `verify`
therefore runs the real `promptParts()`, under the plugin defaults and a probe configuration, and reports an
`admission_composition` check: the part is composed for the orchestrator and never for the worker
(`src/packs/admission.ts`, `tests/prompt-pack-admission.spec.ts`).

## Canonical bytes and identities

RFC 8785 JCS over the parsed value, UTF-8, no BOM, no trailing newline; object keys sorted by UTF-16 code units; arrays in payload
order; numbers as ECMAScript writes them. `\0` is one byte `0x00`:

```text
content_digest = SHA-256("dsh-prompt-pack:v1"   || 0x00 || JCS(manifest without content_digest and signature) || 0x00 || JCS(payload))
config_digest  = SHA-256("dsh-prompt-config:v1" || 0x00 || JCS(published PromptConfig payload))
```

`result_digest` over a resulting full `PromptConfig` is Slice B's, where a result exists; nothing here computes or claims it.
The validator does not reuse the insertion-order `stateDigest` helper. `tests/prompt-packs.spec.ts` pins the canonicalization
and identity vectors as fixed expected values, so a change to the bytes fails a test instead of silently restamping packs.

## One pin per overridden part

A baseline carries exactly one built-in hash for each part the payload overrides — no fewer and no more. A part whose built-in
text was never pinned is a part its author never read (`baseline_unpinned_part`), and a pin for a part the payload does not
carry names nothing (`baseline_extra_part`). Both refuse the pack, so the baseline is a complete record of what the pack relies
on rather than a partial one.

## Baseline before content

A pack pins the plugin version and the built-in texts it was authored against. The version comes from this plugin's
`package.json` and each part hash from the text `builtInParts()` holds — the same texts `promptParts()` composes. A mismatch is
`incompatible_baseline` and is never repaired by restamping `base` or rebasing an override; another `prompt_schema` is
`incompatible_schema`.

A baseline this installation cannot read is reported as **unchecked**, never as a pass: `verify` then answers `ok: false` with
the note naming what it could not establish, and an artifact's own `unchecked` list carries the same honesty.

## Failure codes

Every refusal is closed and names one defect:

| Code | Refused |
| --- | --- |
| `unreadable`, `oversized` | A missing file; a manifest over 64 KiB or a payload over 256 KiB, refused before parsing |
| `malformed_json` | JSON that does not parse, or nests deeper than 32 |
| `invalid_manifest`, `invalid_payload`, `unsupported_schema` | A shape the contract does not have, a field it does not name, or a role that is not `worker` or `orchestrator` |
| `cross_role_part`, `shared_part`, `generated_part`, `skill_part`, `inline_skills`, `team_section`, `unknown_part` | A part or content the role does not own |
| `content_mismatch` | A manifest, payload or digest that does not hash to the stated `content_digest` |
| `baseline_unpinned_part`, `baseline_extra_part` | A pack part with no baseline pin, or a pin for a part the pack does not carry |
| `entry_mismatch` | A manifest whose `role`, `name` or `version` is not the registry entry it is filed under |
| `symlink_escape` | A pack file that is a symlink or resolves outside the registry root |
| `incompatible_baseline`, `incompatible_schema` | A baseline or `prompt_schema` this installation does not hold |

The checks run in contract order — bytes, manifest, digest, `prompt_schema`, baseline, parts, then the pins — so a tampered
artifact reports one tamper, not a list of unrelated parts.

## A registry entry is an identity

A pack is filed under `packs/<role>/<name>/<version>/`, and its manifest has to claim that same `role`, `name` and `version`.
A manifest that disagrees with its directory is `entry_mismatch`, for `list`, `inspect` and `verify` alike, so the same
artifact cannot be listed or inspected under a path it does not claim.

Reading is confined to the registry: a `manifest.json` or `payload.json` that is a symlink, or whose real path leaves the
registry root, is refused as `symlink_escape` and its bytes are never read. A registry is untrusted input, and a link there would
otherwise turn a read-only surface into a read of any file the process can open.

## Read-only surfaces

`list`, `inspect` and `verify` live in `src/packs/index.ts`, and the Slice B B1 `preview` in `src/packs/preview.ts`; all are
reached through `scripts/prompt-packs.ts`:

```bash
node --import ./tests/helpers/ts-register.mjs scripts/prompt-packs.ts list --registry <dir>
node --import ./tests/helpers/ts-register.mjs scripts/prompt-packs.ts inspect <role/name/version> --registry <dir>
node --import ./tests/helpers/ts-register.mjs scripts/prompt-packs.ts verify <role/name/version> --registry <dir>
node --import ./tests/helpers/ts-register.mjs scripts/prompt-packs.ts preview <role/name/version> --registry <dir> \
  --config <config.json> --base-revision <n> [--current-revision <n>]
```

There is no management route, no main-Session tool and no write: `src/packs` imports no store, settings, versions, route, tool or
audit module and calls no filesystem write; a test holds that boundary. A surface reads a registry directory and reports; it
opens no path outside it, holds no lock and leaves no state behind.

`preview` computes what applying a validated pack to a full `PromptConfig` would produce (Slice B §3, OD-6): it replaces only
the role-owned override set — a part the pack carries is set, an allowed part it omits loses its override, nothing outside the
role's allow-list is read or written — and reports `changedParts`, `removedParts`, `overwrittenLocalEdits` and
`preservedParts` in code-unit order, the full `result`, its `resultDigest`, and `expectedRevision` as a prediction the preview
does not reserve. A `--base-revision` that differs from `--current-revision` is the `stale_base` refusal; nothing is written in
either case.

## What is not here

Slice B owns apply (B2), rollback and remove (B3) and provenance and audit (B4): the operator-only mutation path, `baseRevision`
compare-and-swap and commit revalidation, revision provenance, audit, rollback and remove. Of `result_digest`, only the
read-only computation is here (#274, B1); nothing writes a revision, pin, audit record or settings value. Slice C owns OCI/ORAS, TUF/Sigstore, signatures, attestations
and key rotation. None of them is authorized by this slice.

## Pilot: one worker pack, verified in CI (#242)

`packs/worker/worker-pilot/0.1.0/` is a committed pack a read-only `verify` runs against the repository itself in CI. It is a
**verification pilot**: it proves the validator on the artifact shape a registry will hold, and nothing else.

- **Parts.** The payload carries exactly the worker allow-list — `runtime/worker`, `runtime/work`, `runtime/handoff/worker` — each
  set to this installation's built-in text, so the pack is the built-in worker prompt carried as an artifact and changes nothing.
- **Baseline.** `baseline.plugin_version` is pinned to the plugin version the pack was authored against (`0.1.0`) and
  `baseline.parts` to the SHA-256 of each of those three built-in texts, computed with the same `builtInParts()` text the validator
  compares against. The pilot's own `version` (`0.1.0` here) is independent of the plugin version; a bumped `package.json` makes the
  pack `incompatible_baseline` until it is **re-pinned deliberately**, never restamped by the validator.
- **CI.** `tests/prompt-pack-pilot.spec.ts` runs `scripts/prompt-packs.ts verify worker/worker-pilot/0.1.0 --registry <repo root>`
  and requires exit 0, `admission_composition` clean and `unchecked: []`; it then copies the same committed bytes into a scratch
  registry and requires that one changed payload byte is refused as `content_mismatch`, a baseline hash this installation does not
  hold as `incompatible_baseline`, and an unknown `plugin_version` as `incompatible_baseline`. It also holds that verifying leaves
  every pack file byte-identical: no prompt revision, pin, audit record or settings write is produced.
- **Not an installation.** Nothing installs, applies or pins this pack; no prompt revision, audit record or settings value is
  written, and the live prompts are unchanged. The pack is not a source of truth: the built-in texts remain the source, and the pack
  is one artifact validated against them. v1 is unsigned, and this pilot claims no signature or provenance beyond its digests.
