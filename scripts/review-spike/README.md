# Review micro-agent G-spike (#221)

A local, one-day feasibility spike: a seed declares a child reviewer identity, signs a bounded delegation, the host
builds and enforces a review job, a fake PR-Agent produces the artifact, the record is stored and an offline verifier
checks the chain. The model is a fake executable and a captured v0.51.0 response; no provider, GitHub write or real key
is used.

The owner review accepted #221 as the canonical G-spike and added the P0/P1 decision rule, prototype label, spawn step
and evidence requirements. The full record is in
[`docs/experiments/2026-12-24-review-micro-agent-g-spike.md`](../../docs/experiments/2026-12-24-review-micro-agent-g-spike.md).

## Decision rule

- **G** only when every **P0** check passes and a clean-state rerun from the named commit reproduces the chain.
- **D** when any P0 check fails.
- **P1** checks (expired/replayed delegation, budget refusal, attributable denial, no secrets, check-list receipt,
  independent reviewer) are recorded as explicit cuts; they block a "demo-ready" label, not the G/D rule.

## Run the tests

```bash
./node_modules/.bin/vitest run tests/review-spike.spec.ts tests/pr-agent-engine.spec.ts --maxWorkers=1
```

## Run the spike

One command from the repository root; `.tmp-exec/` is gitignored:

```bash
bash scripts/review-spike/run.sh
```

Node's strip-only TypeScript mode cannot load `src/review/service.ts` (it uses parameter properties), so the script
bundles the entry with esbuild first. The run writes:

- `bundle.json` — prototype label, source branch/commit/dirty, delegation, job, raw producer claim, result, record, view;
- `delegation.json` — the signed envelope with its canonical digest;
- `record.json` — the stored review record;
- `child-environment.json` — what the fake PR-Agent received (the key is recorded as `<set>`, never printed);
- `receipt.json` — `PASS`/`FAIL`, the full check list, `verifiedAt`, `producedAt` and `uncancellable`;
- `summary.md` — the chain, the checks and the verdict.

## Files

| File | Purpose |
| --- | --- |
| `delegation.ts` | `review.delegation/0` schema, prototype/spawn labels, canonical JSON, digest, Ed25519 sign/verify |
| `g-spike.ts` | local git repo, scripted GitHub evidence, `ReviewService`, budgeted adapter, bundle and receipt export |
| `diff.ts` | strict `diff --git` path parser; a stray `+++` line cannot widen the signed scope |
| `budget.ts` | post-run token-budget guard: an over-budget result is refused |
| `denial.ts` | attributable denial receipt: delegation id/digest, actor, subject, reason and scope |
| `fake-pr-agent.mjs` | fake plain-diff PR-Agent; writes the captured response and records the child env |
| `verify.ts` | offline bundle verifier |
| `run.sh` | one-command bundle + run |

## Safety notes

- The fake key is a fixed string, never a real credential; the capture stores `<set>`, not the value.
- The adapter strips a known list of Git token variables. An unlisted variable such as `GH_CONFIG_DIR` is the
  caller's responsibility; #198 must build the child environment from scratch. The spike records this gap rather than
  claiming a credential boundary.
- The child gets a fixed `PATH` (`/usr/local/bin:/usr/bin:/bin`); the node binary is passed as an absolute command.
- The delegation is signed with an ephemeral key; production must pin the issuer key.
- The canonical JSON form is a local draft and is not frozen; a second implementation must not assume it.
- The verifier shares the review contract imports with the producer. This proves the chain and the checks, not
  independent verification; #216 is the PAP verifier path, and an independent reviewer is still required.
- The verifier re-maps the preserved raw producer claim through `mapPrAgentOutput`; editing the normalized findings
  without changing the raw bytes fails `producer/mapping`.
- The review is `uncancellable`: `ReviewEngine` has no stop/abort path yet (#198); the receipt says so explicitly.
- `review.delegation/0` is a draft envelope around the review contract, not a federation authority format and not
  UIA-CORE-003. The `review.spawn/0` declaration is not a general agent-creation protocol.
