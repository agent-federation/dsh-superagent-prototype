# Review micro-agent G-spike (#221)

**Status:** spike, not production. Branch `feat/221-review-micro-agent-spike`, based on `main` at `d9a0597`.
The model is a fake executable and a captured PR-Agent v0.51.0 response; no live provider, key or GitHub write is
involved. This is the local feasibility slice for issue #221, not the #198 runtime wiring.

## Owner review delta (2026-12-24)

The [issue review](https://github.com/agent-federation/dsh-superagent-prototype/issues/221#issuecomment-8036845783)
accepted #221 as the canonical G-spike and listed five deltas. This revision addresses them:

| Delta | Where it is addressed |
| --- | --- |
| Explicit decision rule | [Decision rule](#decision-rule-p0p1): all P0 pass and a clean rerun reproduces → G; any P0 fails → D |
| Prototype labeling | `prototype` in the signed envelope and the bundle; not a federation authority format, not UIA-CORE-003 |
| P1 checks | Expired/replayed delegation, post-run budget refusal, attributable denial, no secrets in the bundle, check-list receipt |
| Evidence list | Branch/commit in `source`, one-command run, envelope digest, record digest, tamper check ids, receipt; independent reviewer role is named and still pending |
| Dependency | The branch carries the adapter because #198 is not in `main`; the command names the branch; a fake `ReviewEngine` is the fallback |

The scope note is also addressed: the signed envelope now carries a minimal `review.spawn/0` declaration — the seed
names the child reviewer identity the delegation is for. This is a spawn *declaration*, not a general agent-creation
protocol; the spike still proves bounded delegation and offline evidence, not autonomous micro-agent creation.

## What was built

| Path | Purpose |
| --- | --- |
| `scripts/review-spike/delegation.ts` | Draft `review.delegation/0` envelope, prototype/spawn labels, canonical JSON, digest, Ed25519 sign/verify |
| `scripts/review-spike/g-spike.ts` | Local git repo, scripted GitHub evidence, `ReviewService`, budgeted PR-Agent adapter, bundle, receipt and CLI |
| `scripts/review-spike/diff.ts` | Strict `diff --git` path parser; a stray `+++ b/<path>` cannot widen the signed scope |
| `scripts/review-spike/budget.ts` | Post-run token-budget guard: a result over the delegated `maxTokens` is refused |
| `scripts/review-spike/denial.ts` | Attributable denial receipt: delegation id, actor, subject, reason and scope |
| `scripts/review-spike/fake-pr-agent.mjs` | Fake PR-Agent executable; writes the captured v0.51.0 response and records the child environment |
| `scripts/review-spike/verify.ts` | Offline bundle verifier: delegation, prototype, source, job, budget, producer claim, record, anchors, secrets |
| `scripts/review-spike/run.sh` | One-command run from a clean checkout |
| `tests/review-spike.spec.ts` | 23 tests: chain, env boundary, record tamper, anchor widening, envelope tamper, expiry, scope widening, replay, receipt/re-verification, secrets, actual denial, record provenance, nonce/scope, self-review, outside-change finding, budget, usage binding, raw-to-normalized binding, smuggled diff header, no write operations |
| `tests/pr-agent-engine.spec.ts` | The ported adapter tests (12), green on the current `main` contract |

The adapter (`src/review/engines/pr-agent.ts`) now exposes `mapPrAgentOutput` so the live run and the verifier use the
same raw-to-normalized mapping; it is not wired into
`Runtime` here. Wiring remains #198. Because #198 is not in `main`, a clean checkout must name this branch or commit;
the fallback for a reader without the branch is a fake `ReviewEngine` behind the same contract — the delegation and
verifier chain still holds.

## The chain

```text
signed review.delegation/0
  prototype draft label (not a federation authority format)
  issuer session:orchestrator-g-spike
  spawn { parent: issuer, child: reviewer:spike/pr-agent }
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
budgeted PR-Agent adapter (fake executable)
  private HOME/XDG, allowlisted model env, no Git token vars
  → raw JSON producer claim + normalized ReviewResult
  → over-budget result refused after the run
        │
        ▼
ReviewRecord
  engine pr-agent, engineVersion 0.51.0, engineName pr-agent@0.51.0
  findingsDigest, engineFingerprint, reviewFingerprint
        │
        ▼
bundle + receipt -> offline verifier
```

## Decision rule (P0/P1)

The rule is explicit, not implied by acceptance criteria.

**P0 — any failure means D, not G:**

| Id | Check |
| --- | --- |
| P0-1 | The signed delegation binds scope, budget, expiry and advisory-only authority, and labels itself a draft around the review contract |
| P0-2 | The host-owned job matches the delegated repository, PR, commit pair, engine, model, budget and diff-derived paths |
| P0-3 | The offline verifier recomputes the record digest and engine fingerprint and binds the record to the delegated head/base |
| P0-4 | A changed record, a forged anchor, an edited envelope or an expired envelope fails |
| P0-5 | A delegation that widens the path scope fails |
| P0-6 | The review service exposes no post, merge, approve, comment or push operation |
| P0-7 | A clean-state rerun from the named commit reproduces the chain (same record key and engine identity; no uncommitted state) |

**P1 — recorded and cut explicitly, not silently ignored:**

| Id | Check |
| --- | --- |
| P1-1 | An expired or replayed delegation cannot be revived against another head |
| P1-2 | A successful result whose reported usage exceeds the delegated `maxTokens`, or omits usage entirely, is refused |
| P1-3 | A denial names the actor, delegation id, subject, scope and reason |
| P1-4 | No supplied secret or credential value appears in the bundle |
| P1-5 | The receipt lists checks, not a single boolean |
| P1-6 | An independent reviewer (not the implementer) checks the evidence, not the demo |
| P1-7 | The stored record was requested by the delegation issuer inside its validity window |
| P1-8 | The receipt records the verifier clock and can be re-verified offline with `--as-of` semantics |
| P1-9 | A real refusal is captured as an attributable denial with the delegation digest, not discarded |
| P1-10 | Unknown engine usage is refused, and cancellation is explicitly marked unavailable (`uncancellable: true`) |
| P1-11 | The record usage and the normalized result usage are exactly equal, so a lower result-only value cannot bypass the budget check |
| P1-12 | The normalized result is exactly the mapping of the preserved raw producer claim, so editing findings and recomputing the record digest fails |
| P1-13 | The diff's path set comes from `diff --git` headers; a stray `+++ b/<path>` line cannot widen the signed scope |

**Decision:** all P0 checks pass and the clean rerun reproduces → **G**; any P0 fails → **D**. P1 failures are explicit
cuts and block a "demo-ready" label; they do not get hidden inside a green acceptance checklist.

## Delegation envelope

`schemaVersion: 1`, `kind: review.delegation/0`; fields:

- `prototype { name, contract, status: draft, note }` — the draft label, not a federation authority format;
- `delegationId`, `issuedAt`, `expiresAt`;
- `issuer { id, kind: session|person }`;
- `subject { id, engine { name, version, model } }`;
- `spawn { kind: review.spawn/0, parent, child, createdAt }` — the seed names the child reviewer identity;
- `scope { repository, prNumber, baseSha, headSha, paths }` — `paths` are derived from the host's diff;
- `budget { timeoutMs, maxTokens }`;
- `authority { mode: advisory, mayPost: false, mayMerge: false, mayApprove: false }`;
- `evidence { required: [...] }`.

The envelope is signed with an ephemeral Ed25519 key; the signature, canonical digest and public key travel in the
bundle. This proves the chain and the checks, not a production trust anchor: a deployment must pin the issuer key.

## Evidence and reproducibility

The bundle records `source { branch, commit, dirty }`. The first delta run was produced while the tree was dirty; the
P0-7 clean rerun is `feat/221-review-micro-agent-spike@3344615` with `dirty: false`, and it is the run recorded below.

One command from the repository root:

```bash
bash scripts/review-spike/run.sh
```

It bundles the TypeScript entry (Node's strip-only mode cannot load the repository's parameter properties), runs the
spike and writes:

- `bundle.json` — prototype label, source, delegation, job, raw producer claim, normalized result, record, view;
- `delegation.json` — the signed envelope with its canonical digest;
- `record.json` — the stored review record;
- `child-environment.json` — what the fake PR-Agent received (the key is recorded as `<set>`);
- `receipt.json` — `PASS`/`FAIL` plus the full check list, not a single boolean;
- `summary.md` — the chain, checks and limits.

The independent reviewer role is **pending**. The implementer does not self-certify: a reviewer that is not the
implementer must re-run the command from the named commit, inspect the receipt and bundle, and record PASS/FAIL plus
any disagreement. The current verifier shares the review contract imports with the producer; that is exactly why the
independent reviewer is required before the demo-ready label.

## Recorded run

Result from the run in this revision:

| Field | Value |
| --- | --- |
| Verdict | **PASS**, 32/32 checks (clean-state rerun, P0-7) |
| Findings | 1 (`src/math.ts:1`, `major`, confidence 90) |
| Base / head | `71587ff0f58bc4b79b315ccff7b7828b2db8a24c` / `3c62bff974fcb9dad1bcf1b1fa1138e7009b2fa1` |
| Record key | `acme/widgets#42@71587ff0f58bc4b79b315ccff7b7828b2db8a24c..3c62bff974fcb9dad1bcf1b1fa1138e7009b2fa1:43d3ab00c5f7a42b` |
| Engine fingerprint | `43d3ab00c5f7a42b` |
| `engine` / `engineVersion` / `engineName` | `pr-agent` / `0.51.0` / `pr-agent@0.51.0` |
| `findingsDigest` | `f31bee121bd104c44967010890fb56958fc3a9688251d6dcd9852a44be00bd0b` |
| `reviewFingerprint` | `sha256:9456ab9e5c4cd5ada1ff71e74ef79094e4bd34066c1bbaa6066b2e89108957fb` |
| Delegation digest | `sha256:f630275f8f53fb9cc94941b0f3c84745d4364535acbb433f6fd8e637c1e41446` |
| Source | `feat/221-review-micro-agent-spike@3344615`, `dirty: false` |
| Receipt clock | `verifiedAt` recorded; re-verification at that clock passes |
| Cancellation | `uncancellable: true` (no engine stop yet; #198) |
| `publishable` / `status` | `true` / `findings` |

The finding was mapped to the contract's `major` severity; PR-Agent has no per-finding severity. `findingsDigest` is an
integrity value for the stored result, not a claim that two runs produce identical bytes: the delta and clean runs
produced different digests because the engine-reported duration and the per-run delegation timestamp differ, while the
record key and `reviewFingerprint` were identical. `reviewFingerprint` is the hash of the raw producer JSON.

The receipt records `verifiedAt`; re-running the verifier with `now: new Date(receipt.verifiedAt)` reproduces the same
32/32 after the envelope has expired. The receipt also carries `producedAt` and `uncancellable: true`: the first real
run still needs the `ReviewEngine` stop/abort path (#198), so this spike refuses to claim cancellation.

## Wiring update (#198)

The adapter is now wired into the deployment's review path, and the environment gap this spike found is closed there. With
the deployment's `prAgent` block, `src/review/engines/configure.ts` builds the child environment from the explicit
`envNames` allowlist and operator-owned `providerEnvFiles` alone: `process.env` is not inherited at all, a file that also
holds a Git token hands over only the allowlisted names, and an allowlist naming a secret-like or Git/SSH variable is refused
at startup. The `GH_CONFIG_DIR` row below described the spike's caller, which passed an environment; a deployment now cannot.

The reviewed head is read the same way the spike's chain read it: the review service checks it out and hands the adapter a
copy of the changed files, drawn from the clone the Execution settings name at the head that request read.

**Not claimed by this wiring.** #222 still owns isolation, egress control and cancellation: the child runs as the service
user with the host's network reach, and the review still has no stop path, so the `uncancellable` limit below stands. A real
provider run remains an optional eval, not a merge gate: the deployment tests use a fake executable.

## Child environment observed

The fake executable recorded what actually reached it:

| Variable | Observed | Meaning |
| --- | --- | --- |
| `HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME` | private temp under `dsh-pr-agent-*` | no operator home |
| `OPENAI__KEY` | `<set>` | the model key reaches the child; the spike never prints it |
| `OPENAI__API_BASE`, `CONFIG__MODEL` | set | model endpoint and model name |
| `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_PAT`, `GIT_ASKPASS`, `SSH_AUTH_SOCK` | null | stripped by the adapter's list |
| `GH_CONFIG_DIR` in the main run | null | the caller did not pass it |
| `GH_CONFIG_DIR` when passed by the caller | **reaches the child** | the spike's caller passed it; the deployment path of #198 builds the child environment from an explicit allowlist and cannot pass it |
| `PATH` | `/usr/local/bin:/usr/bin:/bin` | fixed, minimal; the node binary is passed as an absolute command |
| `cwd` | disposable `.../workspace` | not the reviewed head, not the repository |

The `GH_CONFIG_DIR` row is a finding, not a claim of safety. The G-spike demonstrates the chain; it does not make the
adapter a credential boundary.

## What the verifier checks

The offline verifier reads only the bundle and checks:

- bundle schema and prototype label; source branch, commit and dirty flag;
- delegation schema, prototype label, spawn declaration, canonical digest, signature, expiry, advisory-only authority
  and scope;
- the job's repository, PR, base and head equal the delegated scope;
- the job's engine name, version and model equal the delegated subject;
- the job budget equals the delegated budget, the record and result usage are equal and present, and the usage does not exceed the budget;
- the job's changed paths (from `git diff`) equal the delegated paths;
- the record names the delegated comparison and engine, and its key and fingerprint match the job;
- `record.findingsDigest` recomputes from the normalized result;
- the producer claim is exactly the bytes that were hashed, and both the record and the normalized result carry that
  digest;
- the normalized result is exactly the mapping of the raw producer claim, so editing findings and recomputing the
  record digest fails;
- the diff's paths come from `diff --git` headers; a stray `+++ b/<path>` line fails `diff/integrity`;
- every finding is anchored inside the delegated paths with a contract severity and verdict;
- the record is publishable, parsed cleanly, and the view is advisory;
- no supplied secret value appears in the bundle.

It does not check review quality, model correctness, isolation, provider attestation or a production trust anchor.
It also imports the same contract code as the producer: this is a chain verifier, not an independent PAP verifier
(#216 is the eventual independent path).

## Tamper and scope evidence

`tests/review-spike.spec.ts` (23 tests) proves:

- changing a stored finding after the review fails `record/findings-digest`;
- moving a finding outside the delegated scope, even after recomputing the findings digest, fails `findings/anchors`;
- editing the envelope without re-signing fails `delegation/signature`;
- an expired but correctly signed envelope fails `delegation/time`;
- a correctly signed envelope that widens the job scope fails `job/paths`;
- an old delegation replayed against another head fails `job/scope`;
- a producer finding outside the reviewed change is refused by the adapter, not accepted;
- a result over the delegated token budget is refused after the run;
- lowering only the normalized result's usage fails `budget/usage-consistency`;
- editing a finding and recomputing the record digest fails `producer/mapping`;
- a stray `+++ b/<path>` line fails `diff/integrity`;
- a supplied secret appearing in the bundle fails `bundle/no-secrets`;
- the denial receipt names the actor, delegation id, subject and reason;
- a real refusal is captured as a denial with the delegation digest, not thrown away;
- a record requested by another session fails `delegation/record-provenance`;
- a nonce is required and a backslash path is rejected by `delegation/scope`;
- a self-review is refused before evidence is read or the engine runs;
- the receipt lists checks, not a boolean;
- the review service exposes no post, merge, approve, comment or push operation;
- Git credential variables are absent from the child when the caller does not pass them, and an unlisted
  `GH_CONFIG_DIR` is not stripped — the documented boundary gap.

## Does this prove G?

**The local chain is feasible in a day.** A seed-side session declares a child reviewer identity, delegates one
bounded review, the host builds and enforces the job, the micro-agent produces an artifact, and an offline verifier
checks the chain and catches tamper, replay, budget overrun and scope widening. That is the G shape, using existing
review assets rather than a new runtime.

It does **not** yet prove the hackathon demo:

- the model is fake; a real model-backed run needs a provider (the wiring itself landed with #198, see the wiring update);
- the "console" is a JSON bundle, receipt and `summary.md`, not a UI;
- the verifier is not independent (shared imports) and the independent reviewer role is pending;
- the issuer key is ephemeral;
- isolation and egress are not measured; the reviewer is a host Python process when a real engine is used;
- the delegation envelope is a draft, not a federation protocol and not a UIA grant;
- the spawn declaration is not a general agent-creation protocol.

Recommended next cut for G: a real model on one local PR head, a small console/export of the chain, and the #216 PAP
verifier path; keep the same P0/P1 checks. If that does not fit the hackathon window, fall back to D.

## Limits

- The reviewed change is one file; the adapter sees only changed files, not the full repository.
- PR-Agent severity is `major` for every finding; strict severity is not a meaningful score yet.
- The 12 adapter tests and 23 spike tests are green; the full repository suite is the CI gate.
- The review is explicitly `uncancellable: true`: `ReviewEngine` has no stop/abort path yet (#198).
- The token-budget guard is post-run: the adapter cannot stop a provider-side spend, it only refuses an over-budget
  result.
- The `GH_CONFIG_DIR` gap shows why #198's credential wiring must build the environment from scratch rather than
  delegate that to the adapter; the deployment path does, and its allowlist refuses a name like that.
- The signature is an ephemeral key; production needs a pinned issuer key and a revocation story.

## Next steps

1. Have an independent reviewer (not the implementer) re-run and verify the evidence; this is the remaining P1 gate.
2. #198 — done: the adapter is wired into `Runtime` with the `prAgent` config block, the Execution settings' checkout, the
   allowlisted child environment and the `--version` startup expectation (docs/006, docs/016).
3. #222 — model-backed one-shot execution boundary and the raw producer claim / isolation fields.
4. #220 — reviewer identity and dossier above the engine, with behavioural conformance.
5. #216 — PAP adapter / independent verifier path.
6. #228 — the stable invocation contract and the GitHub Actions adapter built on this spike:
   [019 Review invocation contract](../../ops/019-review-invocation-contract.md). Design-only; the spike’s bundle becomes
   `review.run/1` and its verifier becomes `review.receipt/1`.
