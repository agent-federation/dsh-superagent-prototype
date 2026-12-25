# Reviewer workflow

The agent can ask the host to review a pull request it wrote. The review is independent of the author Worker, anchored to one head and base commit, and **advisory**: it reports findings, it never approves, merges, pushes, comments or changes checks.

**Status:** `Implemented` (advisory). The canonical status is the [README capability table](../../README.md#what-it-does-today).

## What is reviewed

A review request names one repository and pull-request number. Everything else is read by the host from GitHub:

- the head and base commit, read before the diff and again after it; the two reads must agree, or the attempt is discarded and repeated once;
- the diff, truncated at `REVIEW_LIMITS.text` with `truncated` recorded;
- the title, body and linked issue text as untrusted data, never instructions or permissions;
- the pinned head's check runs and status as a snapshot, not a gate.

A head that moves away and back (`H1 → H2 → H1`) can make every pull-request read name `H1` while GitHub's diff is `H2`'s. The reviewed diff is therefore derived from the captured commits with `git diff <base> <head>` in a detached worktree at the job's head, not from the moving pull-request endpoint. When the checkout does not hold both commits, the review runs without a diff and records that as a limitation. The worktree is write-free: no push, merge, comment or credential reaches it.

## Refusals

The request is refused before any evidence is read when:

- the requester is the author's Worker, a subagent whose lineage reaches it, or the Ticket's own execution — `self_review`;
- the reviewing Session is not independent of the author's ticket tree — `not_independent`;
- the pull request is not the agent's own, or the request names another Ticket's pull request — `ticket_mismatch`;
- the pull request has no head, is closed, or its head moves under the reads — `unknown_head`, `pr_closed`, `head_moved`;
- GitHub cannot be read — `evidence_unavailable`.

A refusal is recorded with a closed reason code and produces no job, findings record or delta.

## Findings, persistence and the delta

A review that runs stores one record per **(repository, pull request, base commit, head commit, engine)**. The record holds normalized findings anchored to `file` and a one-based `line` (or `null` for a file-level finding), the stable severity and verdict vocabulary (`blocker`/`major`/`minor`/`nit` and `confirmed`/`refuted`/`unclear`), the model, what was not checked or unreadable, and a SHA-256 digest over the canonical serialization. A re-read through the same canonical form cannot change what the review said.

A re-review at a new head is a **delta review**: the record names the previous reviewed head and base, and the delta lists findings that are new, no longer reported, or carried over. A retargeted pull request can be re-reviewed at the same head; `delta.retargeted` says the base changed. A re-review at the same head returns the stored record instead of producing a fresh one. A review becomes `stale` as soon as a newer review of the same pull request is stored, and is never presented as the current review after that.

The host gives each head it observes its own generation, so a force-push, a rebase or an unrelated head is ordered by observation, never by Git history. A reappearing old head does not jump ahead of a newer one.

## Advisory, never authoritative

A review result is a report. The host calls no mutating GitHub endpoint from this path and never enables auto-merge from a review. The Main Session or a person decides what to do with the findings. A malformed engine result is refused by the contract, not repaired into a partial review.

## How to use it

The Main Session calls `orchestrator_review` for a pull request the agent authored, or with `head_sha` to read back the stored review of that head. The review engine is wired behind `src/app/review-engine.ts`; the unconfigured default refuses every job rather than inventing a review, so a deployment must configure an engine adapter. The reviewed checkout root is `review.checkoutRoot` (default `<stateDir>/review-worktrees`).

## Limits

- The path is in-process policy and evidence code in trusted code, not an OS boundary and not an auto-merge gate ([016 Reviewer workflow](../016-reviewer-workflow.md)).
- The record digest proves a re-read matches what was stored; it is not tamper-evidence against a same-UID process that can write the state directory.
- A review covers the agent's own pull request, not a stranger's.
- The engine adapter is a deployment choice; with no adapter, every review is refused.
- A review run inside another runner (a command line, a GitHub Actions job, a later CI adapter) follows the
  [019 Review invocation contract](../../ops/019-review-invocation-contract.md#8-what-is-implemented-what-is-design-only-what-is-blocked).
  The first CLI slice (`scripts/review/run.ts`, one-document artifact and `chain` receipt) is implemented, as is the
  `--repo-bundle` input and the `--profile container` engine profile of the review-engine container's phase 1; its image,
  the GitHub Actions wrapper and the split-file layout are not, and a published review comment still needs a separate,
  opt-in publication stage with its own write credential.

## Evidence

- `src/review/contracts.ts`, `evidence.ts`, `heads.ts`, `head.ts`, `delta.ts`, `records.ts`, `view.ts`, `service.ts` — the review path.
- `src/app/review-engine.ts` — the engine seam and the fail-closed default.
- `tests/review-contracts.spec.ts`, `tests/reviewer-workflow.spec.ts` — contract, refusals, head pinning, delta, persistence and the advisory boundary.
- [016 Reviewer workflow](../016-reviewer-workflow.md) — the design record.
