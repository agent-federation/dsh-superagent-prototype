# 019 Review invocation contract

**Status:** `Partially implemented`. The envelope, one-document artifact, CLI and `chain` receipt exist. The split-file
artifact layout, the GitHub Actions adapter, `attested` mode and publication remain design-only. Each section says what
exists and what does not.

**Type:** Contract (input/output specification plus one adapter design).

**Where it lives:** this is operational documentation (`ops/`), because an operator or a CI pipeline outside this
repository follows it as a contract; the design record it serves is [016](../docs/016-reviewer-workflow.md). Its number
019 names that record and is not a member of the `docs/` sequence — the numbered sequence keeps its own counters.

The review engine it serves is [016 Reviewer workflow](../docs/016-reviewer-workflow.md) and the `ReviewJob` / `ReviewResult`
contract in `src/review/contracts.ts`. The offline evidence chain it inherits is the
[review micro-agent G-spike](../docs/experiments/2026-12-24-review-micro-agent-g-spike.md) (#221, merged in #227). The model
boundary under the engine is #222, and the runtime wiring that a host-side deployment needs is #198.

## 1. What this contract is, and what it is not

A **runner** is whatever starts one review: the dsh-superagent host, a command line, a GitHub Actions job or a later
GitLab or Jenkins job. The contract makes the runner replaceable. It does not make the runner trusted.

| It is | It is not |
| --- | --- |
| The input envelope, the output artifact and the verification receipt of one bounded review | A new review engine, a new analysis capability or a change to `ReviewJob` / `ReviewResult` |
| Adapter-neutral: the GitHub Actions job is one producer of the envelope | A GitHub Actions Action, a published marketplace product or a required workflow |
| Explicit about who holds which credential, and which stage holds which authority | An authority to post, approve, merge or gate anything |
| Fail-closed: anything the verifier cannot prove is not a publishable review | A claim that the review is correct, complete or isolated |

Three existing contracts are reused unchanged:

- the **job** (`ReviewJob`) — repository, pull request, base commit, head commit, diff and metadata snapshots, graph,
  engine and budget; validated by `parseReviewJob`, serialized canonically by `reviewJobText`, keyed by
  `reviewJobId` / `reviewJobKey` and fingerprinted by `reviewEngineFingerprint` from `src/review/contracts.ts` (in
  `main`);
- the **result** (`ReviewResult`) — normalized findings in the stable severity and verdict vocabulary, `status`,
  `parseFailed`, `salvaged`, what was and was not checked, model, usage; validated by `parseReviewResult` (in `main`);
- the **record** (`ReviewRecord`) — the stored review with `findingsDigest`, `engine`, `engineVersion` and
  `engineName` (`src/review/records.ts`, in `main`).

Everything else below — the invocation envelope, the run artifact, the verification receipt and its modes — is defined
here. The first CLI slice implements the envelope, a one-document `review.run.json`, the CLI and `chain`; the split-file
layout, Actions adapter, `attested` and publication are still design-only.

## 2. Input contract

One invocation is described by one envelope, `schemaVersion: 1`, `kind: review.invocation/0`. The envelope is data; the
runner may store it, pass it as a file to a CLI or split it into adapter inputs. A command line, a workflow input set and
a later CI adapter all have to be able to express exactly this envelope.

```json
{
  "schemaVersion": 1,
  "kind": "review.invocation/0",
  "invocationId": "<runner-chosen id, unique to this attempt>",
  "attempt": 1,
  "source": {
    "adapter": "dsh-host | cli | github-actions | <other>",
    "runner": { "id": "<best-effort>", "runId": "<best-effort>" }
  },
  "target": {
    "repository": "owner/name",
    "repositoryId": 123456789,
    "prNumber": 42,
    "baseRef": "<40-hex commit>",
    "baseSha": "<40-hex commit>",
    "headSha": "<40-hex commit>",
    "mergeCommitSha": "<40-hex commit or null>",
    "event": "opened | synchronize | reopened"
  },
  "review": {
    "engine": { "name": "guardian | pr-agent", "version": "<pinned>", "finderModel": "<model>", "skepticModel": "<model>", "reasoningEffort": "low | medium | high" },
    "graph": { "mode": "artifact | build", "path": "<repository-relative>", "sourceRoot": "<repository-relative>" },
    "configDigest": "sha256:<hex of the canonical engine + graph objects>"
  },
  "budget": {
    "timeoutMs": 600000,
    "maxTokens": 200000,
    "maxCostUsd": 2.0,
    "toolCalls": 0,
    "onExceed": "refuse"
  },
  "delegation": {
    "ref": "sha256:<delegation digest>",
    "authority": { "mode": "advisory", "mayPost": false, "mayMerge": false, "mayApprove": false }
  },
  "verification": {
    "mode": "none | chain | attested",
    "trustAnchor": "<key id, attestation subject or null>"
  },
  "publication": {
    "mode": "artifact | comment | check",
    "authority": "<who is allowed to publish, and on what evidence>"
  }
}
```

### 2.1 Target identity

The target names one comparison: a repository (by name **and** numeric id, so a renamed or transferred repository is
visible rather than silently a different one), a pull request, the base commit, the head commit, and — for adapters that
know it — the merge commit GitHub reports for the pull request at that head.

| Rule | Why |
| --- | --- |
| `baseRef` (the base commit), `baseSha` and `headSha` are full lowercase 40-hex commit SHAs | The contract already refuses anything else (`ReviewJobSchema`); a tag, a branch or a short SHA cannot pin a review |
| `headSha` is required; `mergeCommitSha` is informational and never reviewed in place of `headSha` | A review of a merge-commit tree is a review of a different tree, and may be stale by the time it is read |
| The base is the merge base of `baseSha` and `headSha`, computed by the runner **per invocation** | GitHub reports no durable merge base: it moves after a rebase or a force-push, and a stale one reviews a diff the pull request never had |
| `repositoryId` is recorded when the adapter can read it | Name reuse: `owner/name` can point at another repository later |
| The event names why the invocation happened, not what may be done | `opened`, `synchronize` and `reopened` are the designed triggers (section 6); other events are refused by the adapter |

The reviewed **diff is not part of the envelope as caller input**. It is derived by the runner from the two commits
(`git diff <baseSha> <headSha>` from a checkout that holds both), exactly as [016](../docs/016-reviewer-workflow.md) describes.
This is what makes a head that moves away and back (`H1 → H2 → H1`) safe: the two SHAs name an immutable comparison,
while the pull-request endpoint would show `H2`'s diff.

### 2.2 Review configuration

Engine, version, models, reasoning effort and graph layout are the `ReviewJob`'s `engine` and `graph` objects, unchanged.
The job itself has no `targetId` or `repositoryId` field; those stay in the envelope and are checked against the job by
`job/scope` (F-3), so an adapter cannot invent them for the engine.
The envelope adds `configDigest`, the SHA-256 over the canonical serialization of those two objects, so the receipt can
say *which* configuration ran without repeating it in prose. The configuration is deployment data, not a request field: a
runner may not widen or narrow what a ticket, a branch or the pull request asked for.

### 2.3 Budget policy

The budget is a ceiling the runner delegates and the verifier checks, not advice.

| Field | Meaning | Checked |
| --- | --- | --- |
| `timeoutMs` | Wall clock for the whole job, within `REVIEW_LIMITS.timeoutMs` (60 s … 1 h) | Over time is a typed `timeout` refusal with its own receipt, never a partial review |
| `maxTokens` | Token ceiling, within `REVIEW_LIMITS.maxTokens` (1 000 … 10 000 000) | The job's `usage.totalTokens` must be present and at most this value |
| `maxCostUsd` | Optional provider cost ceiling for adapters that price tokens | Checked only when the provider reports a cost; an unpriced run records `cost: unpriced` and is not a pass |
| `toolCalls` | Ceiling of engine tool or subprocess calls; `0` means the engine runs once with no tools | Checked against the run artifact's `toolCalls` |
| `onExceed` | Only `refuse` in `review.invocation/0` | Any other value is refused; abort-early cancellation is #198 work |

The budget check is **post-run** today: an adapter refuses an over-budget result, it cannot stop a provider from spending
past the ceiling (the G-spike says the same). An invocation whose usage is missing, non-numeric or over the ceiling
fails closed (section 5).

### 2.4 Delegation reference

The delegation is the positive statement of bounded authority from the G-spike (`review.delegation/0`, draft): who asked
for the review, which reviewer and engine may run, which commits and paths are in scope, the budget, the expiry and
`authority.mode: advisory` with `mayPost`, `mayMerge` and `mayApprove` all `false`.

The invocation carries only a **reference** — the delegation digest — plus the authority it was given, never a fresh
assertion of authority. Rules:

- no new authority can be introduced by the invocation; the envelope's `delegation.authority` must equal the referenced
  envelope's, and a wider one fails closed;
- an expired, replayed or scope-widened delegation is refused by the verifier, not by trust in the runner;
- a delegation reference the verifier cannot read is a failed check, not an absent one;
- **this is a draft format, not a federation authority format and not a UIA grant** — the same limit the G-spike states.

A host deployment that reviews the agent's own pull requests keeps its existing in-process refusal rules
(`self_review`, `not_independent`, `ticket_mismatch`). For a stranger's pull request on a hosted runner there is no
ticket tree to be independent of; the delegated authority in the envelope replaces that in-process check and is subject
to the verifier.

### 2.5 Verification mode

The contract expects the host to make a model-backed one-shot review a `verified | unverified | failed` decision with a
base (#222). The invocation therefore states which verification it asks for:

| Mode | What the receipt claims | What it needs |
| --- | --- | --- |
| `none` | Nothing. The receipt is a run log; the review is display-only and never publishable | No trust anchor |
| `chain` | The artifact is internally consistent: the job matches the target, the result matches `findingsDigest`, usage is inside the budget, anchors are inside the reviewed paths, no secret is present | A pinned issuer key (a GitHub environment secret) |
| `attested` | `chain`, plus an execution attestation naming the runner image, the engine version and the egress policy it enforced | A builder-side attestation (design-only; no implementation exists) |

`none` is not a third failure state; it is an explicit statement that no verification happened, and section 5 treats it
as the weakest authority a producer can claim. An invocation that asks for `chain` or `attested` whose artifact cannot
satisfy it produces a **failed** verdict, never a downgraded one.

## 3. Output contract

One invocation produces a **run artifact** — one logical document, which a CLI writes to a directory and a CI job splits
into files — and one **verification receipt**. The receipt never edits the artifact; it states what was checked against
it and who held the authority to publish.

```text
review.run/1            the artifact, by the review engine (untrusted)
  invocation.json       the envelope this run answered
  job.json              the ReviewJob that ran, canonical form
  producer.raw          the engine's raw output bytes
  producer.digest       sha256 of producer.raw
  result.json           the normalized ReviewResult
  findings.digest       = ReviewRecord.findingsDigest
  usage.json            promptTokens, completionTokens, totalTokens, durationMs, optional costUsd
  engine.json           engine, engineVersion, engineName, configDigest, model
  limitations.json      what the engine could not read or check
  checkout.json         the resolved remote owner/name and whether the base is an ancestor of the head
  record.json           the stored ReviewRecord, when the runner persists one
  delegation.json       the signed envelope the invocation referenced
review.receipt/1        the verification receipt, by the verifier (trusted for what it checked)
  artifactDigests.json  the digest of every artifact file, as read
  checks.json           every check, id and result, not a single boolean
  verdict.json          pass | fail | unverified, with the mode asked for
  authority.json        what, if anything, the receipt allows: publication mode and the evidence it rests on
```

### 3.1 Normalized result and findings digest

`result.json` is the `ReviewResult` in its canonical form (`reviewResultText`), validated by `parseReviewResult`. Its
`status` vocabulary is the contract's own (`ok`, `findings`, `parse_failed`, `provider_error`, `timeout`, `cancelled`,
`graph_missing`); the adapter maps engine-specific output at its boundary and never stores the engine's words.

`findings.digest` is `ReviewRecord.findingsDigest`: SHA-256 over the canonical serialization of the *normalized* result.
It proves a re-read of the stored findings does not differ from what was stored. It is **not** a claim that two runs
produce the same bytes — the G-spike recorded two runs with the same record key and a different digest, because the
engine's reported duration differs run to run.

### 3.2 Producer claim versus host decision

The artifact keeps the two apart, as #222 requires:

- **producer claim** — `producer.raw` and its digest. The engine said this, byte for byte.
- **host decision** — `result.json`, validated by the contract, and `record.json`, written once. The mapping from the
  raw claim to the normalized result is itself checked (the G-spike's `producer/mapping` check), so editing a finding
  and recomputing the record digest fails.

A verifier that only has the normalized result cannot say what the engine actually produced. A verifier that only has
the raw claim cannot say what the review contract accepted. The artifact carries both.

### 3.3 Usage and budget

`usage.json` must be present and must be exactly the usage of the normalized result (a lower result-only value may not
bypass the ceiling — the G-spike's `budget/usage-consistency` check). A run whose engine reports no usage is a
`provider_error` with `usageMissing: true`, never a zero.

### 3.4 Verification verdict

`verdict.json` is one of:

| Verdict | Meaning | Publishable as a review |
| --- | --- | --- |
| `pass` | Every required check passed in the mode asked for | Yes, if the publication authority also allows it (section 4) |
| `fail` | At least one required check failed | No |
| `unverified` | The mode was `none`, or the verifier could not run | No — display only |

Every check has a stable id and a one-line detail, and every check is listed whether it passed or failed; a receipt is a
list, never a boolean. The check ids follow the G-spike's vocabulary (`delegation/*`, `job/*`, `budget/*`, `record/*`,
`producer/*`, `diff/*`, `findings/*`, `bundle/*`) so a later implementation can reuse the offline verifier rather than
inventing a second one.

### 3.5 Receipt and authority

`authority.json` is the receipt's statement about the future: it names the publication mode the receipt allows and the
evidence it rests on. It cannot widen what the delegation allowed. Concretely, a receipt produced from a `none` or `fail`
verdict allows `artifact` only (the artifact may be uploaded as build evidence, which is not a review of the pull
request), and a `pass` in `chain` or `attested` mode allows the publication mode the invocation asked for, bounded by
the publication authority (section 4).

## 4. Publication authority — the product decision

A verifier is not an authority. Whoever runs the verifier may also write the PR-Agent output; only a credential and a
policy above the verifier make a comment appear on the pull request. The contract fixes the *shape* and leaves the
*choice* to the deployment, with the smallest safe default named:

| Option | Who publishes | Credential | Risk | Default |
| --- | --- | --- | --- | --- |
| **A. Artifact only** | The runner uploads `review.receipt/1` as build evidence, and a person or the host reads it | None — the review job has `contents: read` and nothing else | Findings never reach the pull request by themselves | **Yes — the contract's default** |
| B. Separate publication stage | A distinct job or workflow run with `pull-requests: write`, which re-verifies the receipt and posts **only** the normalized summary | A publication-only token, restored in that stage | The publishing code runs next to a write token; a verifier bug becomes a comment | Allowed when enabled explicitly |
| C. A dedicated publisher identity | A service or App outside the workflow posts from the receipt | App with `pull-requests: write` for the watched repositories | Another moving part, another credential | Out of scope for this record |
| D. Merge gate or required check | Any of the above, plus a branch ruleset on a review check | — | Makes the review authoritative; contradicts 016's advisory rule | **Refused** |

The smallest safe default is **A**, with **B** as the opt-in shape when a repository wants the comment: a separate
workflow run, not a later step in the review job, triggered on `workflow_run: completed` after the review run's
artifact, re-verifying the receipt from the artifact rather than trusting the run's conclusion. Publication authority is
a deployment decision (an environment protection rule, an owner approval on the environment, or a repository
settings choice), never something a workflow input can turn on for a pull request. A review never sets a status, a
required check or protection that could grant merge authority, so D is refused by this contract even when a deployment
believes it wants it.

## 5. Fail-closed rules

Every rule below turns a missing, invalid or unprovable fact into a verdict that cannot be published as a review. None of
them is repaired by a default.

| Id | Situation | Result |
| --- | --- | --- |
| F-1 | `baseSha` or `headSha` is not a full 40-hex SHA, or the head moved between capture and checkout | Refused before the engine runs; no artifact |
| F-2 | The checkout does not hold both commits (`git diff` and `git cat-file -e` both fail) | No review. Never an empty diff treated as "no findings" |
| F-3 | The job's repository, PR, base, head, engine, models or budget differ from the envelope | `fail`: `job/scope` |
| F-4 | The result fails `parseReviewResult`, or `parseFailed` / `salvaged` is set | `fail`: not publishable, display only |
| F-5 | `findings.digest` does not recompute from the normalized result | `fail`: `record/findings-digest` |
| F-6 | `producer.digest` does not match `producer.raw`, or the normalized result is not the mapping of the raw claim | `fail`: `producer/mapping` |
| F-7 | `usage` is missing or not numeric | `fail`: `budget/usage` |
| F-8 | `usage.totalTokens` > `budget.maxTokens`, or `durationMs` > `timeoutMs`, or `toolCalls` > `budget.toolCalls` | `fail`: `budget/*` |
| F-9 | A finding anchors outside the changed-value paths of the delegated diff | `fail`: `findings/anchors` |
| F-10 | The delegation is expired, replayed at another head, scope-widened, or carries authority wider than advisory | `fail`: `delegation/*` |
| F-11 | A supplied secret value appears anywhere in the artifact | `fail`: `bundle/no-secrets`; and the artifact is not uploaded |
| F-12 | The engine stops without a normalized result | A typed refusal (`timeout`, `provider_error`, `cancelled`) in the artifact, a receipt with `refusal/engine`, verdict `unverified`; no review |
| F-13 | The revocation lists the verifier needs cannot be read | `fail`: an unreadable fact is not a passing one |
| F-14 | `verification.mode` is `none` | `unverified`; the artifact may be uploaded as build evidence, never published as a review |
| F-15 | The checkout's `remote.origin.url` does not name the delegated repository (and no `--remote owner/name` was supplied), or the delegated base is not an ancestor of the head | `fail`: `checkout/remote` or `checkout/ancestry`; no review |

A producer (a runner, an engine wrapper or a fork workflow) can always write a receipt saying `pass`. What it cannot do
without the trust anchor's key is produce a receipt a consumer accepts: consumer-side re-verification of the artifact
against the pinned public key is what makes F-5 … F-13 hold. Self-produced receipts are `self-attested` in
`authority.json` and never count as `pass` in `chain` or `attested` mode.

## 6. GitHub Actions adapter

A thin adapter: it produces an envelope, obtains the checkout, runs the engine, writes the artifact and the check, and
leaves publication to a separate stage.

### 6.1 Events

| Event | Action |
| --- | --- |
| `pull_request` `opened`, `reopened` | Review the reported `head.sha` against its merge base |
| `pull_request` `synchronize` | Review the new `head.sha` — this is the re-review and delta case of 016 |
| `pull_request` `ready_for_review`, `edited` | Not designed here; a later contract revision may add them |
| `pull_request_target` | **Never** to check out or execute pull-request code — see 6.4 |
| Fork pull requests | Review is allowed read-only (it has no write token); publication is not (no write token on forks) |
| `closed` | Nothing |

A review is skipped when the pull request is a draft (unless the repository enables drafts) and when no engine is
configured — the same "no adapter, every review refused" rule as [features/review](../docs/features/review.md).

### 6.2 Checkout and diff acquisition

| Requirement | Detail |
| --- | --- |
| The head comes from the event, not from a ref | `ref: ${{ github.event.pull_request.head.sha }}`; a branch name or `github.head_ref` can move |
| Both commits must be present | `fetch-depth: 0`, then `git cat-file -e <baseSha>^{commit}` and `git cat-file -e <headSha>^{commit}`; a missing commit is F-2 |
| The base is the merge base, not the target tip | `git merge-base <baseSha> <headSha>` may differ from `baseSha` after a force-push; the reviewed comparison is the merge base and the head, and the merge base is what the envelope records as `baseSha` |
| The diff is derived, never fetched | `git diff <baseSha> <headSha>`; the `pull_request.diff_url` endpoint is not used |
| The review runs in a write-free copy | The engine reads a detached worktree of the head; the checkout directory itself is not handed to the engine |

### 6.3 Permissions and credential boundary

| Stage | `permissions` | Credential | May do |
| --- | --- | --- | --- |
| Review | `contents: read` | A model-provider key from an environment secret | Read the checkout, run the engine, write files in `$RUNNER_TEMP`, upload the artifact |
| Publication (optional, separate workflow run) | `contents: read`, `pull-requests: write` | The workflow's own `GITHUB_TOKEN` | Re-verify the artifact and post one comment; no code execution |

The review job never holds a token that can write to the repository, a pull request, an issue or a check, and it never
executes a script from the pull-request checkout beyond the pinned engine invocation. Git credential helpers are pruned
before the engine starts (`git config --global --unset-all credential.helper`, `actions/checkout`'s
`persist-credentials: false`), the model key is passed in the engine's environment only, and the G-spike's `GH_CONFIG_DIR`
finding (#222) is why the engine environment is **built from scratch**, not filtered: an allowlist of
`HOME`, `PATH`, `TMPDIR`, the provider endpoint and the key, and nothing else.

### 6.4 No `pull_request_target` execution of pull-request code

`pull_request_target` runs with the base repository's token and secrets and, if it checks out the head, executes
attacker-controlled code with them. The adapter therefore:

- runs on `pull_request`, whose token is read-only and which holds no secrets on a fork;
- requires the model key through a protected environment, so a fork pull request cannot reach it;
- refuses to `checkout` a `ref` other than `github.event.pull_request.head.sha` in the review job;
- keeps everything that needs write or secrets in the separate publication stage, which checks out the **base** revision,
  never the head, and treats the artifact as untrusted bytes.

### 6.5 A minimal workflow example

Documentation example only — not a live workflow in this repository. The same text is kept as
[`ops/examples/019-review-invocation.yml`](examples/019-review-invocation.yml) so a test can hold it to the pins. Every
`uses:` is pinned to a full commit SHA that this repository already records in
[`.github/workflows/action-pins.json`](../.github/workflows/action-pins.json):
`actions/checkout@3d3c42e5…` is v7.0.1, `actions/upload-artifact@ea165f8d…` is v4.6.2, `pnpm/action-setup@9bbca1e9…` is
v6.1.1 and `actions/setup-node@8fccf151…` is v7.2.0. A live workflow would be checked by the pin guard of
[workflow action pins](../docs/runbooks/workflow-action-pins.md); because this example is not under `.github/workflows`, the
guard does not read it, and the record’s own test holds its pins to the policy file instead.

```yaml
<!-- workflow-example:begin (kept byte-identical to the yaml fence in the document by tests/review-invocation-contract.spec.ts) -->
# Documentation example for docs/019-review-invocation-contract.md — NOT a live workflow, not under .github/workflows.
# Every `uses:` is a full-SHA pin recorded in .github/workflows/action-pins.json; the pin guard does not read this file.
name: Review
on:
  pull_request:
    types: [opened, synchronize, reopened]
concurrency:
  group: review-${{ github.event.pull_request.number }}
  cancel-in-progress: true
permissions:
  contents: read
jobs:
  review:
    runs-on: ubuntu-latest
    # The model key comes from a protected environment, so a fork pull request cannot reach it.
    environment: review
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
      - name: Verify the pinned comparison
        env:
          BASE_SHA: ${{ github.event.pull_request.base.sha }}
          HEAD_SHA: ${{ github.event.pull_request.head.sha }}
        run: |
          # Both commits must be present; a missing one is refused (F-2), never reviewed as an empty diff.
          git cat-file -e "$BASE_SHA^{commit}"
          git cat-file -e "$HEAD_SHA^{commit}"
          git merge-base "$BASE_SHA" "$HEAD_SHA"
      - uses: pnpm/action-setup@9bbca1e9dc2902adb87e8780fe5c98796985a62d # v6.1.1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24
      - name: Run the review (read-only, no write token)
        env:
          PR_NUMBER: ${{ github.event.pull_request.number }}
          BASE_SHA: ${{ github.event.pull_request.base.sha }}
          HEAD_SHA: ${{ github.event.pull_request.head.sha }}
          EVENT: ${{ github.event.action }}
        # The CLI exists; the Action wrapper and split-file layout are not implemented yet.
        run: node scripts/review/run.ts --out "$RUNNER_TEMP/review.run/1"
      - uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        if: always()
        with:
          name: review.run.${{ github.event.pull_request.head.sha }}
          path: ${{ runner.temp }}/review.run/1/
          retention-days: 14
          if-no-files-found: error
```

The publication stage is deliberately **not** in this file: it must be a separate workflow run (option B), because a job
in this workflow would share the run with pull-request code. Its shape:

```yaml
name: Publish review
on:
  workflow_run:
    workflows: [Review]
    types: [completed]
permissions:
  contents: read
  pull-requests: write
jobs:
  publish:
    if: github.event.workflow_run.event == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        # The base revision only: never the pull request's head.
      - name: Download the review artifact and re-verify it
        run: node scripts/review/publish.ts --run-id "${{ github.event.workflow_run.id }}"
```

`scripts/review/run.ts` is implemented for the one-document artifact and `chain` receipt; `scripts/review/publish.ts`
is not, and the example's Action wrapper still needs the split-file layout.

### 6.6 What the example does not do

- It does not add a live workflow, a check run, a status or a required check to this repository.
- It does not post a comment: publication is a separate, opt-in run.
- It does not pass a write token or a secret into the review step for a fork.
- It does not decide whether the review is right; it runs one review and stores the receipt.

## 7. Other adapters without changing the review engine

The engine sees a `ReviewJob` and returns a `ReviewResult`; nothing above changes it. A new adapter supplies the envelope
and a verifier, and reuses the engine, the contract parsers and the artifact schema.

| Adapter | How it produces the envelope | Publication authority |
| --- | --- | --- |
| CLI (`dsh review run --invocation envelope.json --out /tmp/review.run/1`) | The operator writes or generates the envelope; the CLI resolves the SHAs from the local checkout | The operator |
| dsh-superagent host | The host already holds the job, the record and the delegation; the envelope is a serialization of them | The host's in-process refusal rules (016) |
| GitLab CI | `CI_MERGE_REQUEST_DIFF_BASE_SHA` and `CI_COMMIT_SHA`, with `rules: if: $CI_PIPELINE_SOURCE` on merge request events | Out of scope; the shape is the same |
| Jenkins | A multibranch `changeRequest()` job carrying `GIT_COMMIT` and the target branch | Out of scope; the shape is the same |

What an adapter must **not** do: add fields the contract does not have, relax the fail-closed rules, or let a
pull-request-controlled file become the envelope. The envelope is runner data.

### 7.1 The implemented CLI slice

`runReviewInvocation()` in `src/review/runner.ts` is the library entry point: it reads the envelope, resolves the two
pinned commits, runs the supplied engine and returns `{ artifact, receipt }`. The CLI `scripts/review/run.ts` (built bin
`dsh-review` at `lib/review-runner.js`) writes the two documents. It never fetches from a branch or a pull request,
posts or merges.

The repository input is exactly one of `--checkout` and `--repo-bundle`; naming both is a usage error.

```sh
node scripts/review/run.ts \
  --invocation envelope.json \
  --checkout /srv/widgets \
  --out /tmp/review.run \
  --delegation delegation.json \
  --issuer-key issuer.pem \
  --engine-command /opt/pr-agent/bin/pr-agent \
  --engine-model gpt-4.1 \
  --engine-env-file provider.env \
  --engine-env-names OPENAI__KEY,CONFIG__MODEL \
  [--profile host|container] [--remote owner/name] [--git /usr/bin/git]
```

Both paths must be absolute. The CLI resolves the checkout's `remote.origin.url` (or the explicit `--remote owner/name`
for an SSH alias or mirror) and the base/head ancestry into `checkout` facts on the artifact; `chain` checks them as
`checkout/remote` and `checkout/ancestry`. `--git` selects the absolute Git binary; the default is `/usr/bin/git`.
`--dry-run` resolves and prints the remote, ancestry, path set, engine and budget without starting the engine, and
prints the bundle digest when the input is a bundle. `--delegation` and `--issuer-key` are required for
`verification.mode: chain`. `attested` is refused. The artifact is one canonical JSON document in this slice; the
split-file layout and the GitHub Actions wrapper remain future work.

**A repository bundle.** `--repo-bundle` (and `repoBundle` on the library) takes a full, non-shallow `git bundle`
made from a clone that holds both pinned commits. The runner hashes it, clones it into a private `0700` temporary
directory it owns, verifies the clone and removes it when the run ends, whichever way it ends. The bundle must name the
delegated head, its clone must hold both pinned commits, and it must neither be shallow nor partial (blobless or
treeless); a bundle that fails any of these is refused before the engine runs. Because a bundle carries commits and not
a repository's remote configuration, the checkout facts record no remote unless the launcher passes `--remote`.

```sh
git -C /srv/widgets bundle create /tmp/repo.bundle <headSha>   # both pinned commits reachable, no depth limit
node scripts/review/run.ts --invocation envelope.json --repo-bundle /tmp/repo.bundle --remote acme/widgets ...
```

**Profiles.** `--profile host` (the default) is the operator's runner described above: it names the executable, the
version, the provider file and the allowlist. `--profile container` is the review-engine runner profile of
[`docs/design/reviewer-runtime-container.md`](../docs/design/reviewer-runtime-container.md): the image owns the engine,
so `--engine-command`, `--engine-version` and `--engine-env-file` are refused, the engine command
(`/opt/pr-agent/bin/pr-agent`) and version come from the profile, and the only provider configuration is the named
environment allowlist (`--engine-env-names`, default `OPENAI__KEY,CONFIG__MODEL`) read from the process environment.
The profile refuses to run as root unless the launcher asserts `DSH_FORCE_PRIVILEGED=1`, which states that the process already dropped privilege and cannot report it. `verifyArtifact` receives the image's secret values (`OPENAI__KEY`) as
`suppliedSecrets`, so a key that reaches the artifact fails `bundle/no-secrets`; `CONFIG__MODEL` is a model name the
artifact records on purpose and is not scanned. No value is written to a file, printed or copied into `/work` or
`/out`. No image is built or published in this slice.

**Exit status and refusals.** `0` for a `pass` or `unverified` run that produced a review, `1` for a receipt verdict of
`fail`, and `2` for a refused command line or for an accepted envelope that produced no review. An engine refusal
writes a `review.run/1` with a `refusal` and no `result` plus a `review.receipt/1` with `verdict: unverified` and
exits `2`; so does a repository input the runner refuses and an engine that could not be run. An `--out` the runner
cannot write is reported by the directory it names. A usage error before the envelope is accepted writes no artifact.

## 8. What is implemented, what is design-only, what is blocked

| Piece | State | Where |
| --- | --- | --- |
| `ReviewJob` / `ReviewResult` contract, canonical forms, ids, fingerprints | **Implemented** | `src/review/contracts.ts`, tests in `tests/review-contracts.spec.ts` |
| Review record with `findingsDigest`, engine identity | **Implemented** | `src/review/records.ts` |
| Head pinning, refusals, delta on re-review, advisory boundary | **Implemented (advisory)** | `src/review/*`, [016](../docs/016-reviewer-workflow.md) |
| Offline chain verifier over a bundle (signed delegation, job, producer claim, record, anchors, budget, secrets) | **Implemented, spike-only** | `scripts/review-spike/verify.ts` (#221 / #227) |
| PR-Agent adapter and strict output mapping | **Implemented and wired** (#198 / #232) | `src/review/engines/pr-agent.ts`, `src/review/engines/configure.ts` |
| `review.invocation/0` envelope, one-document `review.run/1`, `review.receipt/1` with `chain`, refusal artifact and dry run | **Implemented** (this record) | `src/review/invocation.ts`, `src/review/runner.ts`, `tests/review-invocation.spec.ts` |
| GitHub Actions adapter, review and publication workflows | **Design-only** (this record) | — |
| Library and CLI adapter (`runReviewInvocation`, `scripts/review/run.ts`, built `dsh-review`) | **Implemented** for the one-document artifact, `chain`, refusal artifact, dry run, the `--repo-bundle` input and `--profile container` (the image itself is phase 2) | `src/review/runner.ts`, `src/review/runner-cli.ts`, `src/review/engines/container-profile.ts`, `tests/review-invocation-cli.spec.ts`, `tests/review-invocation-container.spec.ts` |
| Publication authority options | **Open decision**, default A (artifact only) | Section 4 |
| Runtime wiring of a model-backed engine with budget enforcement and cancellation | **Implemented for configuration and timeout; cancellation remains #222** | #198 / #232 |
| Typed one-shot execution boundary, isolation and egress evidence, credential allowlist from scratch | **Blocked on #222** | #222 |
| Pinned issuer key and revocation for `review.delegation/0` | **CLI requires `--issuer-key`; revocation is not implemented** | `src/review/runner-cli.ts`, `src/review/invocation.ts` |
| Independent federation verifier path | **Blocked on #216** | #216 |
| Builder-side execution attestation (`attested` mode) | **Planned** | — |

The contract can be finalized before those blockers land because it names them: an invocation asking for `chain` today
must be produced by a runner that has a pinned key, and an invocation asking for `attested` cannot pass until the
attestation path exists.

## 9. Relations

- **#227 / #221** — the G-spike that produced the evidence this contract is built on: the signed delegation, the
  host-owned job, the budget guard and the offline verifier. This record turns its bundle into a stable contract.
- **#198** — wiring the PR-Agent `ReviewEngine` into `Runtime` with configuration, credential allowlist, version probe
  and the cancellation path. The contract names `cancelled` as a typed outcome; #198 is what can produce one.
- **#222** — the model-backed one-shot execution boundary: egress, credential exposure, `isolation: verified |
  unverified | failed`, producer claim versus host decision, and the env-built-from-scratch rule. This contract carries
  those fields in the artifact and asks for them through `verification.mode`.
- **#216** — the independent PAP verifier path; `attested` mode is where it eventually plugs in.
- **#220** — reviewer identity and dossier above the engine; a later revision can add a `reviewer` reference to the
  envelope without changing the engine.

## 10. Open decisions and the smallest next slice

Open for the owner:

1. **Publication authority** (section 4) — the default is A, artifact only; B is the opt-in shape. Choosing B for a
   repository is a settings decision, not a contract change.
2. **Trust anchor for `chain` mode** — who holds the issuer key: a repository environment secret today, an App key later.
3. **Whether a data-only contribution may be a separate capability** — a review job needs the reviewed code and the
   engine; a stranger's pull request on a fork has neither a model key nor write, so it can only produce an artifact.

The smallest useful next slice, touching no engine code:

1. Implement `review.invocation/0` as a schema next to `ReviewJobSchema`, deriving `job` from `target` and `review` and
   refusing when they disagree.
2. Port the G-spike verifier's checks into `review.receipt/1` with the check ids of section 5, and add the artifact
   digests of section 3.
3. Add a CLI that writes `review.run/1` from an envelope, with a fake engine behind the existing `ReviewEngine` seam.
4. Only then turn the section 6.5 example into a workflow, update `action-pins.json`, and let the pin guard read it.

Steps 1–3 are implemented in `src/review/invocation.ts` and `src/review/runner.ts`; step 4 remains.

## 11. Limits

- The artifact is one canonical JSON document in this slice; the split-file layout is still design-only.
- The delegation format is the G-spike's draft; the CLI requires a pinned issuer key, but revocation and nonce
  one-use are not implemented.
- The budget guard is post-run and provider-side spend is not capped (#198).
- The engine environment on GitHub-hosted runners is not isolated from the host; `attested` mode is where that would
  become evidence, and no attestation path exists.
- A fork pull request cannot be published to by this adapter by design; it can only produce an artifact.
- Review quality is not checked by this contract: a `pass` receipt says the chain holds, not that the findings are right.

## 12. Evidence

- [016 Reviewer workflow](../docs/016-reviewer-workflow.md) — the review engine and its advisory boundary.
- [Review micro-agent G-spike](../docs/experiments/2026-12-24-review-micro-agent-g-spike.md) — the delegation, bundle and
  verifier this contract is built on; `scripts/review-spike/`.
- [Reviewer workflow capability page](../docs/features/review.md) — how a review is used today.
- `src/review/contracts.ts`, `src/review/records.ts` — the reused job, result and record contracts.
- `ops/examples/019-review-invocation.yml` — the workflow example of section 6.5, kept byte-identical to this
  record’s yaml fence and held to its pins by `tests/review-invocation-contract.spec.ts`.
