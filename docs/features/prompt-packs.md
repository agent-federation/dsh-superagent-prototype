# Prompt packs (read-only validation)

A prompt pack is a reviewed artifact that carries a role's prompt parts — a manifest and a `PromptConfig` payload. This
capability is the **read-only** half: it validates a pack, computes its canonical identities and checks its baseline. It does not
install, apply, roll back or remove a pack, and it writes no prompt revision, pin or audit record.

**Status:** `Implemented` for read-only validation; installation is `Planned` (Slice B of #147, not authorized). The canonical
status is the [README capability table](../../README.md#what-it-does-today).

## What it does

- Parses and strict-checks the manifest and payload, refusing a field or shape the contract does not name.
- Enforces the role allow-list: a `worker` pack may carry `runtime/worker`, `runtime/work` and `runtime/handoff/worker`; an
  `orchestrator` pack may carry `runtime/orchestrator`, `runtime/dispatch`, `runtime/admission` and
  `runtime/handoff/orchestrator`. Anything else — cross-role, shared, generated, `skill/*`, inline skills, team sections — is
  refused with a stable code.
- Computes `content_digest` and `config_digest` over RFC 8785 canonical bytes with `0x00` domain separation.
- Checks the pack's `prompt_schema` and baseline against this installation, refusing a mismatch rather than restamping it, and
  requires exactly one baseline pin for each part the pack overrides.
- Treats the registry entry as the pack's identity: a manifest that disagrees with `role/name/version` is refused, and a pack file
  that is a symlink or resolves outside the registry is never read.
- Proves through the real `promptParts()` that `runtime/admission` is composed only for the orchestrator, as a check `verify`
  reports.
- Previews (Slice B B1, #274) what applying a pack to a current `PromptConfig` would produce: the scoped result, the parts it
  changes, removes, overwrites and preserves, and its `result_digest`. It writes nothing and reserves no revision.

## How to use it

A registry checkout holds `packs/<role>/<name>/<version>/{manifest.json,payload.json}`. From the repository root:

```bash
node --import ./tests/helpers/ts-register.mjs scripts/prompt-packs.ts list --registry <dir>
node --import ./tests/helpers/ts-register.mjs scripts/prompt-packs.ts inspect worker/my-pack/1.2.0 --registry <dir>
node --import ./tests/helpers/ts-register.mjs scripts/prompt-packs.ts verify worker/my-pack/1.2.0 --registry <dir>
node --import ./tests/helpers/ts-register.mjs scripts/prompt-packs.ts preview worker/my-pack/1.2.0 --registry <dir> \
  --config <config.json> --base-revision <n>
```

Each prints JSON. `verify` exits 0 only when nothing failed and nothing was left unchecked; it reports `manifest_schema`,
`bounded_size`, `role_allow_list`, `content_digest`, `config_digest`, `prompt_schema`, `baseline`, `baseline_pins`,
`entry_identity`, `file_containment` and `admission_composition`.

## Limits

- `verify` bounds reading but never applies: there is still at most one active pack per role only as a Slice B rule.
- v1 is unsigned. A reserved `signature` field is carried and **not verified**, and the answer says so.
- A baseline this installation cannot read — there is no built-in text for a pinned part — is reported as unchecked, never as a
  pass; an installation built from `lib/` without `src/` can still check the plugin version but not a part hash.
- There is no management route, main-Session tool or prompt revision here. Installation, provenance, audit and rollback belong to
  Slice B, and OCI/TUF/signature work to Slice C.

## Where the rules live

[017 Prompt packs](../017-prompt-packs.md) is the design record: the artifact contract, the canonical byte formulas, the failure
codes and what each slice owns. [004 Prompts](../004-prompts.md) describes the prompt model the payload carries.

## The pilot pack (#242)

`packs/worker/worker-pilot/0.1.0/` is one committed **worker** pack the CI suite verifies read-only on every run:

```bash
node --import ./tests/helpers/ts-register.mjs scripts/prompt-packs.ts verify worker/worker-pilot/0.1.0 --registry .
```

It carries only `runtime/worker`, `runtime/work` and `runtime/handoff/worker`, set to the built-in texts, with a baseline pinning
the plugin version `0.1.0` and those three part hashes. Its limits are the ones above, plus two of its own:

- It is a **verification pilot**, not an installation and not a source of truth: nothing is applied, pinned or written, and the
  live prompts do not read it.
- The baseline is pinned to a fixed `plugin_version`. A `package.json` version bump makes `verify` refuse the pack as
  `incompatible_baseline` until the pack is re-pinned on purpose; it is never restamped automatically.
- v1 is unsigned, so the pilot proves digests, allow-list and baseline only — no signature, provenance or federation claim.
