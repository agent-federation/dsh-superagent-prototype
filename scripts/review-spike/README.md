# Review micro-agent G-spike (#221)

A local, one-day feasibility spike: one signed delegation, one host-owned review job, one fake PR-Agent execution,
one stored review record and one offline verifier. The model is a fake executable and a captured v0.51.0 response;
no provider, GitHub write or real key is used.

## Run the tests

```bash
./node_modules/.bin/vitest run tests/review-spike.spec.ts tests/pr-agent-engine.spec.ts --maxWorkers=1
```

## Run the CLI

Node's strip-only TypeScript mode cannot load `src/review/service.ts` (it uses parameter properties), so bundle the
spike first. `.tmp-exec/` is gitignored.

```bash
./node_modules/.bin/esbuild scripts/review-spike/g-spike.ts \
  --bundle --platform=node --format=esm --outfile=.tmp-exec/g-spike/g-spike.mjs
node .tmp-exec/g-spike/g-spike.mjs --out "$PWD/.tmp-exec/g-spike/out"
```

The CLI exits 0 only when every verifier check passes. It writes:

- `bundle.json` — delegation, job, raw producer claim, normalized result, record and view;
- `delegation.json` — the signed envelope;
- `record.json` — the stored review record;
- `child-environment.json` — what the fake PR-Agent actually received (the key is recorded as `<set>`, never printed);
- `summary.md` — the chain, the checks and the verdict.

## Files

| File | Purpose |
| --- | --- |
| `delegation.ts` | `review.delegation/0` schema, canonical JSON, digest, Ed25519 sign/verify |
| `g-spike.ts` | local git repo, scripted GitHub evidence, `ReviewService`, adapter, bundle export |
| `fake-pr-agent.mjs` | fake plain-diff PR-Agent; writes the captured response and records the child env |
| `verify.ts` | offline bundle verifier |

## Safety notes

- The fake key is a fixed string, never a real credential; the capture stores `<set>`, not the value.
- The adapter strips a known list of Git token variables. An unlisted variable such as `GH_CONFIG_DIR` is the
  caller's responsibility; #198 must build the child environment from scratch. The spike records this gap rather than
  claiming a credential boundary.
- The child receives the host `PATH` in this spike; production needs a fixed, minimal PATH.
- The delegation is signed with an ephemeral key; production must pin the issuer key.
- The verifier shares the review contract imports with the producer. This proves the chain and the checks, not
  independent verification; #216 is the PAP verifier path.

The recorded run and its interpretation are in
[`docs/experiments/2026-12-24-review-micro-agent-g-spike.md`](../../docs/experiments/2026-12-24-review-micro-agent-g-spike.md).
