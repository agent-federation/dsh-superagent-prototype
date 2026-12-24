# Federation trust-lifecycle design artifacts (reference only)

This branch carries the executable design record from
[#171](https://github.com/agent-federation/dsh-superagent-prototype/issues/171#issuecomment-8022742277)
so the implementation slices can use the same fixtures and reference model.

It is **not production code**. Nothing here is wired into the CLI, plugin,
Policy or `cordis.patch.yml`; `lifecycle.ts` is a pure reference model and
`federation-lifecycle.spec.ts` is a design-model test suite.

Useful files:

- `docs/018-federation-trust-lifecycle.md` — design decision, including the
  final P2 replacement-pin ordering fix.
- `src/federation/dupjson.ts` — duplicate-aware JSON member checker.
- `src/federation/lifecycle.ts` — reference model (pure, no I/O).
- `src/federation/witness.ts` — rebootstrap witness model.
- `tests/federation-lifecycle.spec.ts` — 36 design-model scenarios.
- `tests/fixtures/federation-lifecycle/` — 32 digest-committed fixtures.

The reference model imports #162 announcement/JCS code from `src/` and needs
the repository's test dependencies to run. The implementation issue #178
tracks the production slice; #179 is the first implementation PR.
