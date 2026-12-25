# PR-Agent review runbook

This runbook brings the optional PR-Agent backend up on one deployment and runs one review through the L1 CLI. It does
not create a provider key, publish a comment or claim isolation; the limits are in [016 Reviewer workflow](../016-reviewer-workflow.md)
and [019 Review invocation contract](../../ops/019-review-invocation-contract.md).

## 1. Install the pinned executable

The adapter parses PR-Agent v0.51.0 plain-diff JSON. Install it in its own virtual environment:

```sh
python3 -m venv /home/me/.local/venv/pr-agent
/home/me/.local/venv/pr-agent/bin/pip install 'pr-agent==0.51.0'
/home/me/.local/venv/pr-agent/bin/pr-agent --version   # pr-agent 0.51.0
```

The adapter probes `--version` once at startup and logs a mismatch as a warning, not a refusal. The executable is named
by `prAgent.command`; it is never installed by this repository.

## 2. Configure the deployment

```yaml
- id: dsh-superagent
  config:
    stateDir: /home/me/.dsh/state/superagent
    review:
      checkout: /home/me/src/widgets
    prAgent:
      command: /home/me/.local/venv/pr-agent/bin/pr-agent
      model: gpt-4.1
      engineVersion: 0.51.0
      envNames: [OPENAI__KEY, OPENAI__API_BASE, CONFIG__MODEL]
      providerEnvFiles: [/home/me/.config/dsh/pr-agent.env]
```

`review.checkout` must be a clone holding the reviewed base and head commits. `executor.directory` stays the parent
root for Ticket checkouts; the legacy fallback only works when that root is itself the clone. `providerEnvFiles` is
`0600`; only names in `envNames` reach the child, and token-like names are refused at startup.

## 3. Run one host review

Restart the deployment, then have an independent Session call `orchestrator_review` for a pull request the agent
authored. The record is stored under the PR-Agent engine line. A missing executable, a model failure, a timeout, partial
coverage or an out-of-scope finding is a closed refusal, not a partial review. This path is advisory and never posts.

## 4. Run one CLI review

The L1 CLI is for a runner outside the host. It needs a signed delegation, a pinned issuer public key and either an
existing clone or a full, non-shallow `git bundle`; it writes `review.run.json` and `review.receipt.json` and never
fetches a branch, posts or merges.

```sh
# or the built bin: dsh-review
node scripts/review/run.ts \
  --invocation envelope.json \
  --checkout /home/me/src/widgets \
  --out /tmp/review.run \
  --delegation delegation.json \
  --issuer-key issuer.pem \
  --engine-command /home/me/.local/venv/pr-agent/bin/pr-agent \
  --engine-model gpt-4.1 \
  --engine-env-file /home/me/.config/dsh/pr-agent.env \
  --engine-env-names OPENAI__KEY,CONFIG__MODEL \
  --remote acme/widgets
```

A `--repo-bundle repo.bundle` takes the place of `--checkout`: bundle from a clone that holds both pinned commits
(`git -C /home/me/src/widgets bundle create /tmp/repo.bundle <headSha>`, with no depth limit). The runner clones it into
a private temporary directory it removes afterwards, refuses a shallow or partial bundle before the engine runs, and —
because a bundle carries no remote configuration — needs `--remote acme/widgets` for the checkout facts.

`--profile container` is the review-engine runner profile of [the container design](../design/reviewer-runtime-container.md):
the image owns the engine command and version, so `--engine-command`, `--engine-version` and `--engine-env-file` are
refused, the provider key arrives only as the container environment named by `--engine-env-names` (default
`OPENAI__KEY,CONFIG__MODEL`), and the profile refuses to run as root. It is testable locally with a fake engine and a
dummy value; no image exists in this repository yet.

`chain` requires the pinned key, a PR-Agent raw claim, a checkout whose `remote.origin.url` or explicit `--remote`
names the envelope's repository, and a base that is an ancestor of the head. `attested` is refused until #222. Exit status
is `0` for a `pass` or `unverified` review, `1` for `fail`, and `2` for a refused command line or for an envelope that
produced no review (an engine refusal, an unreadable bundle, an unwritable `--out`).

`--dry-run` prints the resolved remote, ancestry, path set, engine and budget and starts no engine. An engine refusal
still writes `review.run.json` (with `refusal` and no `result`) and `review.receipt.json` with `verdict: unverified`;
and exits `2`: the review is on disk, but a refused review is not a completed run.

## 5. What is not proven

No provider-side spend cap, no cancellation, no OS isolation and no egress control: #222 owns those. A `chain` receipt
proves the artifact's internal binding, not that the review is correct or isolated. Publication is a separate,
opt-in stage with its own write credential; this runbook publishes nothing.
