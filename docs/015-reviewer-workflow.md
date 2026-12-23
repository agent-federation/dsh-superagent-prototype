# 015 Reviewer workflow

How dsh-superagent requests an independent review of a pull request, refuses an author reviewing its
own work, anchors findings to the reviewed head, reports only the delta on a re-review, and keeps the
outcome advisory. It builds on the reviewer preset and host guard of [002 Authorization](002-authorization.md), the Session and
capability model of [007 Architecture](007-architecture.md), and the `ReviewJob` / `ReviewResult` contract of
`src/review/contracts.ts`.

This is an in-process policy and evidence path in trusted code, not an OS boundary and not an
auto-merge gate. It changes no C-3 OS or custody claim and no broker protocol.

The reviewer profile itself (the `dsh-superagent-reviewer` preset and its host guard, #107) is already in
service; this document covers the review workflow built on it. A review counts as a person's input to the
host only through the main Session reading it: like an automated reviewer on an ordinary account, it
never approves or stops anything by itself.

## What is reviewed

A review is requested for one pull request of the deployment's watched repository. The requester names
the repository and pull request number; everything else is read by the host from GitHub:

| Evidence | Read from | Why it is bounded |
| --- | --- | --- |
| Head SHA and base SHA | the pull request | The head is read before the diff, so the job pins a commit rather than a moving branch |
| Diff | `pulls/<n>` with the JSON accept header, at that head | Truncated at `REVIEW_LIMITS.text`, with `truncated` recorded |
| Title, body and linked issue text | the pull request | This is untrusted data, never instructions |
| Checks | the head's check runs and statuses | A snapshot, not a gate: a missing check read is recorded, not retried into a mutation |

The request itself never carries a diff, a file path, a command or a Git revision chosen by the
caller. The reviewed checkout is a `git worktree` at the job's head SHA under the review root
(`review.checkoutRoot`, default `<stateDir>/review-worktrees`). It is write-free: no push, no merge, no
comment and no credential reaches it, and the reviewer's own tool surface is still only the
read/search/`todo_write`/`skill` set that the host guard of the preset already enforces.

## Refusals

A request is refused before any evidence is read when:

- **The requester is the author's Worker.** A Worker Session id is `worker-<ticketId>`; a request that
  arrives from one, from a subagent whose lineage walks back to one, or for a ticket whose own
  execution issued the request is refused with `self_review`. This covers "the author Worker cannot
  invoke its own PR review".
- **The reviewing Session is not independent of the author.** A review is never accepted from the
  author's own ticket session tree.
- **The pull request is not the agent's own**, or a request names a Ticket other than the one the pull
  request is bound to, so a review cannot be steered onto another Ticket's pull request.
- **The pull request has no head**, or GitHub cannot be read.

A refusal is recorded with a closed reason code; it never produces a job, a findings record or a delta.

## Findings, persistence and the delta

A review that runs produces a persisted record per (repository, pull request, head SHA):

| Field | Holds |
| --- | --- |
| `jobId`, `headSha`, `baseSha`, `baseSequence` | The reviewed head and the generation that produced it |
| `findings` | The normalized contract findings, anchored to `file` and one-based `line` (or `null` for a file-level finding) |
| `summary`, `status`, `parseFailed`, `notChecked`, `checkedAspects`, `model` | The advisory outcome, including what was not checked |
| `findingsDigest` | SHA-256 over the canonical serialization, so a re-read provably matches what was stored |
| `previousHeadSha`, `delta` | The previous review of the same pull request under the same engine, and the delta from it |

Severity and verdict use the contract's stable vocabulary (`blocker`/`major`/`minor`/`nit` and
`confirmed`/`refuted`/`unclear`); an engine's own words are mapped at its adapter boundary, never
stored. Records are written once and read back through the same canonical form, so a re-read cannot
change what a review said.

A re-review at a **new** head is a delta review: the record names the previous reviewed head, and its
`delta` lists the findings that are new since it, the findings it no longer reports, and those it
carried over (matched by file, line, severity and problem). A re-review at the **same** head returns
the stored record instead of producing a fresh one, so a re-read never invents a changed result. A
review stops being presented as current, and is marked `stale`, as soon as a newer review of the same
pull request is stored: then only a review of the new head, with its delta, is current.

## Advisory, never authoritative

A review result is a report. Nothing in this path approves, merges, pushes, comments, labels or changes
checks on the reviewed pull request; the host never calls a mutating GitHub endpoint and never enables
auto-merge from a review. A review is recorded and read back by the host and the main Session, and the
main Session or a person decides what to do with it. A malformed engine result is refused by the
contract rather than repaired into a partial review; a salvaged parse is kept for display but is marked
as not publishable by `publishable()`.
