# Review micro-agent G-spike (#221)

**Status:** spike, not production. Branch `feat/221-review-micro-agent-spike`, based on `main` at `d9a0597`.
The model is a fake executable and a captured PR-Agent v0.51.0 response; no live provider, key or GitHub write is
involved. This is the local feasibility slice for issue #221, not the #198 runtime wiring.

## What was built

| Path | Purpose |
| --- | --- |
| `scripts/review-spike/delegation.ts` | Draft `review.delegation/0` envelope, canonical JSON, digest, Ed25519 signing and verification |
| `scripts/review-spike/g-spike.ts` | Local git repo, scripted GitHub evidence, `ReviewService`, PR-Agent adapter, bundle and CLI |
| `scripts/review-spike/fake-pr-agent.mjs` | Fake PR-Agent executable: writes the captured v0.51.0 response and records the child environment |
| `scripts/review-spike/verify.ts` | Offline bundle verifier: delegation, job, producer claim, record, anchors, authority |
| `tests/review-spike.spec.ts` | Ten tests: chain, env boundary, record tamper, anchor widening, envelope tamper, expiry, scope widening, producer finding outside the change, no write operations |
| `tests/pr-agent-engine.spec.ts` | The ported adapter tests (12), green on the current `main` contract |

The adapter (`src/review/engines/pr-agent.ts`) is copied from the earlier spike branch; it is not wired into
`Runtime` here. Wiring remains #198.

## The chain

```text
signed review.delegation/0
  issuer session:orchestrator-g-spike
  subject reviewer:spike/pr-agent (pr-agent@0.51.0, fake-model)
  scope acme/widgets#42 <base>..<head>, paths from the host diff
  budget 900000 ms / 200000 tokens
  authority advisory; mayPost=false; mayMerge=false; mayApprove=false
        │
        ▼
ReviewService (host-owned job)
  reads fake GitHub evidence → git diff of the captured commits
  → checkoutHead at the head SHA → copies only src/math.ts
  → ReviewJob (repository, PR, base, head, engine, budget, graph)
        │
        ▼
PR-Agent adapter (fake executable)
  private HOME/XDG, allowlisted model env, no Git token vars
  → raw JSON producer claim + normalized ReviewResult
        │
        ▼
ReviewRecord
  engine pr-agent, engineVersion 0.51.0, engineName pr-agent@0.51.0
  findingsDigest, engineFingerprint, reviewFingerprint
        │
        ▼
bundle -> offline verifier
```

## Delegation envelope

`schemaVersion: 1`, `kind: review.delegation/0`; fields:

- `delegationId`, `issuedAt`, `expiresAt`;
- `issuer { id, kind: session|person }`;
- `subject { id, engine { name, version, model } }`;
- `scope { repository, prNumber, baseSha, headSha, paths }` — `paths` are derived from the host's diff;
- `budget { timeoutMs, maxTokens }`;
- `authority { mode: advisory, mayPost: false, mayMerge: false, mayApprove: false }`;
- `evidence { required: [...] }`.

The envelope is signed with an ephemeral Ed25519 key; the signature and public key travel in the bundle. This proves
the chain and the checks, not a production trust anchor: a deployment must pin the issuer key.

## Recorded run

Command (the CLI is bundled because Node's strip-only TypeScript mode does not support the repository's parameter
properties; `.tmp-exec/` is gitignored):

```bash
./node_modules/.bin/esbuild scripts/review-spike/g-spike.ts \
  --bundle --platform=node --format=esm --outfile=.tmp-exec/g-spike/g-spike.mjs
node .tmp-exec/g-spike/g-spike.mjs --out "$PWD/.tmp-exec/g-spike/out"
```

Result:

| Field | Value |
| --- | --- |
| Verdict | **PASS**, 21/21 checks |
| Findings | 1 (`src/math.ts:1`, `major`, confidence 90) |
| Base / head | `71587ff0f58bc4b79b315ccff7b7828b2db8a24c` / `3c62bff974fcb9dad1bcf1b1fa1138e7009b2fa1` |
| Record key | `acme/widgets#42@71587ff0f58bc4b79b315ccff7b7828b2db8a24c..3c62bff974fcb9dad1bcf1b1fa1138e7009b2fa1:43d3ab00c5f7a42b` |
| Engine fingerprint | `43d3ab00c5f7a42b` |
| `engine` / `engineVersion` / `engineName` | `pr-agent` / `0.51.0` / `pr-agent@0.51.0` |
| `findingsDigest` | `fecec408a99d97dcb9c942cc2a3ed60b540b7dc1377a999abc8309211b6b3967` |
| `reviewFingerprint` | `sha256:9456ab9e5c4cd5ada1ff71e74ef79094e4bd34066c1bbaa6066b2e89108957fb` |
| `publishable` / `status` | `true` / `findings` |

The finding was mapped to the contract's `major` severity; PR-Agent has no per-finding severity. The record's
`findingsDigest` includes the engine's reported duration, so it is an integrity value for this run, not a
deterministic output hash; `reviewFingerprint` is the hash of the raw producer JSON.

## Child environment observed

The fake executable recorded what actually reached it:

| Variable | Observed | Meaning |
| --- | --- | --- |
| `HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` | private temp under `dsh-pr-agent-*` | no operator home |
| `OPENAI__KEY` | `<set>` | the model key reaches the child; the spike never prints it |
| `OPENAI__API_BASE`, `CONFIG__MODEL` | set | model endpoint and model name |
| `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_PAT`, `GIT_ASKPASS`, `SSH_AUTH_SOCK` | null | stripped by the adapter's list |
| `GH_CONFIG_DIR` in the main run | null | the caller did not pass it |
| `GH_CONFIG_DIR` when passed by the caller | **reaches the child** | the adapter strips a fixed list, not everything; #198 must build the env from scratch (#222) |
| `PATH` | host PATH | this spike passes it; production wiring needs a fixed, minimal PATH |
| `cwd` | disposable `.../workspace` | not the reviewed head, not the repository |

The last two rows are findings, not claims of safety. The G-spike demonstrates the chain; it does not make the
adapter a credential boundary.

## What the verifier checks

The offline verifier reads only the bundle and checks:

- bundle schema; delegation schema, signature, canonical digest, expiry and advisory-only authority;
- the job's repository, PR, base and head equal the delegated scope;
- the job's engine name, version and model equal the delegated subject;
- the job budget equals the delegated budget;
- the job's changed paths (from `git diff`) equal the delegated paths;
- the record names the delegated comparison and engine, and its key and fingerprint match the job;
- `record.findingsDigest` recomputes from the normalized result;
- the producer claim is exactly the bytes that were hashed, and both the record and the normalized result carry that
  digest;
- every finding is anchored inside the delegated paths with a contract severity and verdict;
- the record is publishable, parsed cleanly, and the view is advisory.

It does not check review quality, model correctness, isolation, provider attestation or a production trust anchor.
It also imports the same contract code as the producer: this is a chain verifier, not an independent PAP verifier
(#216 is the eventual independent path).

## Tamper and scope evidence

`tests/review-spike.spec.ts` (10 tests) proves:

- changing a stored finding after the review fails `record/findings-digest`;
- moving a finding outside the delegated scope, even after recomputing the findings digest, fails `findings/anchors`;
- editing the envelope without re-signing fails `delegation/signature`;
- an expired but correctly signed envelope fails `delegation/time`;
- a correctly signed envelope that widens the job scope fails `job/paths`;
- a producer finding outside the reviewed change is refused by the adapter, not accepted;
- the review service exposes no post, merge, approve, comment or push operation;
- Git credential variables are absent from the child when the caller does not pass them, and an unlisted
  `GH_CONFIG_DIR` is not stripped — the documented boundary gap.

## Does this prove G?

**The local chain is feasible in a day.** A seed-side session can delegate one bounded review, the host builds and
enforces the job, the micro-agent produces an artifact, and an offline verifier checks the chain and catches tamper
and scope widening. That is the G shape, using existing review assets rather than a new runtime.

It does **not** yet prove the hackathon demo:

- the model is fake; a real model-backed run needs #198 wiring (or the opt-in eval harness) and a provider;
- the "console" is a JSON bundle plus `summary.md`, not a UI;
- the verifier is not independent (shared imports) and the issuer key is ephemeral;
- isolation and egress are not measured; the reviewer is a host Python process when a real engine is used;
- the delegation envelope is a draft, not a federation protocol and not a UIA grant.

Recommended next cut for G: real model on one local PR head, a small console/export of the chain, and the #216 PAP
verifier path; keep the same scope and tamper tests. If that does not fit the hackathon window, fall back to D.

## Limits

- The reviewed change is one file; the adapter sees only changed files, not the full repository.
- PR-Agent severity is `major` for every finding; strict severity is not a meaningful score yet.
- The 12 adapter tests and 10 spike tests are green on `main`; the full repository suite is the CI gate.
- The child `PATH` and the `GH_CONFIG_DIR` gap show why #198's credential wiring must build the environment from
  scratch rather than delegate that to the adapter.
- The signature is an ephemeral key; production needs a pinned issuer key and a revocation story.

## Next steps

1. #198 — wire the adapter into `Runtime` with config, checkout, allowlisted env and version probe.
2. #222 — model-backed one-shot execution boundary and the raw producer claim / isolation fields.
3. #220 — reviewer identity and dossier above the engine, with behavioural conformance.
4. #216 — PAP adapter / independent verifier path.
