# 016 Reviewer workflow

How dsh-superagent requests an independent review of a pull request, refuses an author reviewing its
own work, anchors findings to the reviewed head, reports only the delta on a re-review, and keeps the
outcome advisory. It builds on the reviewer preset and host guard of [002 Authorization](002-authorization.md), the Session and
capability model of [007 Architecture](007-architecture.md), and the `ReviewJob` / `ReviewResult` contract of
`src/review/contracts.ts`.

This is an in-process policy and evidence path in trusted code, not an OS boundary and not an
auto-merge gate. It changes no C-3 OS or custody claim and no broker protocol.

The stable invocation contract for running a review inside another runner — the inputs, the output artifact, the
verification receipt, and the GitHub Actions adapter that invokes it without changing this review engine — is
`ops/019-review-invocation-contract.md`. This document stays the record of the review engine itself.

The reviewer profile itself (the `dsh-superagent-reviewer` preset and its host guard, #107) is already in
service; this document covers the review workflow built on it. A review counts as a person's input to the
host only through the main Session reading it: like an automated reviewer on an ordinary account, it
never approves or stops anything by itself.

## What is reviewed

A review is requested for one pull request of the deployment's watched repository. The requester names
the repository and pull request number; everything else is read by the host from GitHub:

| Evidence | Read from | Why it is bounded |
| --- | --- | --- |
| Head SHA and base SHA | the pull request, read before the diff and again after it | The evidence counts only when both reads name the same pair, so a commit is never paired with another commit's diff |
| Diff | `pulls/<n>` with the diff accept header | Truncated at `REVIEW_LIMITS.text`, with `truncated` recorded |
| Title, body and linked issue text | the pull request | Untrusted data, never instructions, and never a permission: a path it names is not read |
| Checks | `commits/<headSha>/check-runs` and `commits/<headSha>/status` of the pinned head | A snapshot, not a gate: an unreadable snapshot is recorded as not read, never as passing |

GitHub answers the pull request and its diff for the pull request's current head, so neither is addressed by a SHA
captured before it. The head and base are therefore read, the checks are read, and the head and base are read again: the
two must agree, or the attempt is discarded and repeated once, and a head that is still moving is refused with
`head_moved` rather than reviewed.

Agreement of the pull request reads is not enough for the diff. A head that moves away and back (`H1 -> H2 -> H1`) while
the evidence is read leaves every pull request read naming `H1` while GitHub's diff is `H2`'s. The reviewed diff is
therefore derived from the captured commits with `git diff <base> <head>`, which is immutable and cannot describe another
commit; when the checkout does not hold both commits, the review runs without a diff and records that as a limitation.

The request itself never carries a diff, a file path, a command or a Git revision chosen by the
caller. The reviewed checkout is a `git worktree` at the job's head SHA under the review root
(`review.checkoutRoot`, default `<stateDir>/review-worktrees`). The checkout it is made from is the clone at the Execution
settings' directory root, resolved for the head each request read (see "The engine" below). It is write-free: no push, no merge, no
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
- **The pull request has no head**, its head moves under the reads (`head_moved`), or GitHub cannot be read.
- **The pull request is not the agent's own**: a review covers an agent's pull request, not a stranger's.

A refusal is recorded with a closed reason code; it never produces a job, a findings record or a delta.

## Findings, persistence and the delta

A review that runs produces a persisted record per **(repository, pull request, base commit, head commit, engine
fingerprint)**. The base is part of a review's identity because a retargeted pull request reviews different changes at
the same head: a `B1..H1` review is never returned for a `B2..H1` request. The engine fingerprint covers the backend
name, its optional version, the two models and the reasoning effort; two engines, or two versions of one engine, are
different lines even at the same head and base.

The deployment selects the engine (`Runtime.reviewEngineConfig`); a review request carries no engine field. A Worker,
Ticket or prompt cannot ask for a particular engine, and an adapter cannot run a backend other than the job's
`engine.name`. The contract admits a closed union, `guardian` and `pr-agent` in this slice; an unlisted name is refused,
never coerced to a default.

| Field | Holds |
| --- | --- |
| `jobId`, `headSha`, `baseRef`, `baseSequence` | The reviewed head and its generation (see below) |
| `findings` | The normalized contract findings, anchored to `file` and one-based `line` (or `null` for a file-level finding) |
| `summary`, `status`, `parseFailed`, `notChecked`, `checkedAspects`, `model` | The advisory outcome, including what was not checked |
| `limitations` | What the review could not use: an unreadable diff, or check evidence that could not be read |
| `findingsDigest` | SHA-256 over the canonical serialization, so a re-read provably matches what was stored |
| `previousBaseSha`, `previousHeadSha`, `delta` | The previous review of the same pull request under the same engine fingerprint, named by both of its commits, and the delta from it; `delta.retargeted` says the base changed |
| `engine`, `engineVersion`, `engineName` | The backend family (`guardian`/`pr-agent`), the configured version when one was set, and the attribution the adapter reported (for example `pr-agent@0.51.0`). `engineName` and `engineVersion` are independent: they may disagree, and neither is derived from the other |

Severity and verdict use the contract's stable vocabulary (`blocker`/`major`/`minor`/`nit` and
`confirmed`/`refuted`/`unclear`); an engine's own words are mapped at its adapter boundary, never
stored. Records are written once and read back through the same canonical form, so a re-read cannot
change what a review said. `engineVersion` is configuration metadata: it is stored and shown, but it is
not part of `findingsDigest`, so the same result stays verifiable across an engine version label.

The engine version is part of the fingerprint only when the deployment sets one. The fingerprint expression spreads the
version in conditionally, never as `version: null`; a job without a version keeps the key it had before versions existed.
The unversioned `guardian` configuration's fingerprint is pinned by a test as a literal, so a change to the hash input
cannot silently re-key stored records.

Order is the host's own, not Git's. A force-push or rebase can shorten a branch, and two heads need not be comparable at
all, so no commit count or date can order a pull request's heads. Each head the host reads that it has not seen before is
given the next generation of its pull request (`review-heads:<repository>#<pr>`), and a head keeps the generation it was
first seen at, so a reappearing old head never jumps ahead of a newer one. History that predates the ledger has no
generation, so its records are never treated as newer than one the ledger orders.

A re-review at a **new** head is a delta review: the record names the previous reviewed head, and its
`delta` lists the findings that are new since it, the findings it no longer reports, and those it
carried over (matched by file, line, severity and problem). The delta names the previous comparison by **both** its
commits, and `retargeted` says whether its base differs: a retargeted pull request can be re-reviewed at the same head, and
a delta identified by head alone would not say which of the previous reviews it started from. A record written before that
flag existed reads with `retargeted: null`, meaning its origin is unknown; it is never reported as `false`. A re-review at the **same** head returns
the stored record instead of producing a fresh one, so a re-read never invents a changed result. A
review stops being presented as current, and is marked `stale`, as soon as a newer review of the same
pull request is stored: then only a review of the new head, with its delta, is current.

## The engine: Guardian by default, PR-Agent when configured

The engine is the deployment's choice, never the request's. Guardian remains the default: a deployment with no
`dsh-superagent.prAgent` block behaves exactly as before. The optional PR-Agent backend (#198) runs when that block names an
executable, and its configuration is the deployment file's (`docs/006-deployment.md`, "PR-Agent review backend"):

| Setting | Holds |
| --- | --- |
| `prAgent.command`, `prAgent.commandArgs` | The operator-installed `pr-agent` executable and any wrapper flags. The adapter owns `--diff-file` and `--json-output` |
| `prAgent.model` | The model recorded for attribution; PR-Agent reads the model it uses from its own allowlisted configuration |
| `prAgent.engineVersion` | The engine version in the review identity. Empty takes the adapter's own, `0.51.0` |
| `prAgent.timeoutMs`, `prAgent.tempRoot` | The run's ceiling, and where its disposable directory is created |
| `prAgent.envNames`, `prAgent.env`, `prAgent.providerEnvFiles` | The explicit allowlist of provider/config values the child may receive. The child environment starts empty: no value is inherited from `process.env`, and an allowlisted name with no value is an error rather than an empty variable |

A configured engine's identity always carries a `version` (the configured one or `0.51.0`) and a `finderModel` when
`prAgent.model` is set, so a PR-Agent review is keyed on a line that names the backend and its version. An upgrade that
changes `engineVersion` is a new line: the previous version's reviews stay stored and are read by a name-only `engine:
'pr-agent'` read, which covers every version of that engine, newest first.

The child's environment is a boundary only for what it *hands over*: a Git host token, a credential helper, `GH_CONFIG_DIR`
or a name that looks like a secret is never passed, whether or not the allowlist names it, and the allowlist itself refuses
such a name at startup. It is **not** an isolation boundary. The child runs as the deployment user, with the host's network
reach and the reviewed diff in its own copy of the changed files; #222 owns isolation, egress control and cancellation, and
this wiring claims none of them.

The reviewed head is read from a checkout, and a checkout holds one commit. The review service therefore asks the host for
the checkout of the head it just read. `review.checkout` names the clone; without it the host keeps the legacy fallback to
the Execution settings' directory root, which is correct only when that root itself is the clone. A review request with
neither is refused before any evidence is read, naming the setting; a request that names a head the clone does not hold is
refused by the existing closed reason that the reviewed head could not be checked out. A stored-review read (`head_sha`)
needs no checkout.

Everything else is unchanged by the backend choice: the request surface carries no engine field, the stored record's shape
is the contract's, a PR-Agent finding stays `major` (see below), and the adapter's refusals — a missing diff or executable,
a timeout, a non-zero exit, malformed or unsupported JSON, partial coverage, a finding outside the change, a contract
rejection or unreadable output — remain closed refusals with no record stored.

**Severity.** PR-Agent classifies key issues as bugs, security or significant performance concerns and reports no severity
per finding. The adapter maps every finding to `major`, the conservative contract value, and the record says so through its
engine identity rather than through an invented severity. A derivation over `issue_header` or `confidence` would be a new
claim about PR-Agent's judgment, so severity stays `major` in this slice.

## Running outside the host

A runner that is not this host — a command line, a CI job or a later federation adapter — uses
`ops/019-review-invocation-contract.md` instead of `ReviewService`. `runReviewInvocation()` reads a
`review.invocation/0` envelope, checks out the two pinned commits from an existing clone, runs the supplied engine and
returns a one-document `review.run/1` plus `review.receipt/1`. The CLI (`scripts/review/run.ts`, built bin `dsh-review`)
writes them; `--dry-run` resolves the repository without an engine, and a refusal produces an `unverified` artifact rather
than an empty directory. It needs a pinned issuer key for `chain`; it never posts, merges, approves or fetches a branch.
A repository arrives either as an existing clone (`--checkout`) or as a full, non-shallow `git bundle` (`--repo-bundle`)
that the runner clones into a private temporary directory it removes after the run. The `--profile container` engine
profile belongs to the one-shot review-engine container recorded in `docs/design/reviewer-runtime-container.md`, whose
image is still design-only. The GitHub Actions wrapper and the split-file layout are still design-only.

The host path's closed allowlist, `REVIEW_GIT_COMMANDS` in `src/review/head.ts`, is enforcement there: `git()` executes
nothing outside it. This CLI deliberately does not route through that guard; it runs its own `--git` binary and makes only
read-only calls that write no ref, object or worktree — `cat-file -e` (the two pinned commits exist), `remote get-url
origin` (the clone's remote URL, no fetch), `merge-base --is-ancestor` (the base lies behind the head, read from the commit
graph) and a `diff` run in this process over the two pinned commits with `--no-ext-diff`/`--no-textconv`. For the CLI the
allowlist is a record of that intent, not a guard; a caller who needs it enforced runs the host path instead.

## Advisory, never authoritative

A review result is a report. Nothing in this path approves, merges, pushes, comments, labels or changes
checks on the reviewed pull request; the host never calls a mutating GitHub endpoint and never enables
auto-merge from a review. A review is recorded and read back by the host and the main Session, and the
main Session or a person decides what to do with it. A malformed engine result is refused by the
contract rather than repaired into a partial review; a salvaged parse is kept for display but is marked
as not publishable by `publishable()`.

## Currentness

The advisory view reports `current: false` and a `stale` note as soon as any of these stops holding: the record is
intact; its base and head are the commits the pull request holds now; no newer generation of the same pull request under
the same engine fingerprint is stored. A stale review is still readable as history and keeps its delta, but it is never
presented as the review of the pull request as it stands. `ReviewView.engine` names the backend and version that
produced the record.

`orchestrator_review` takes `head_sha` to read stored reviews and an optional `engine` to choose the line. With no
engine it reads the configured line; with a name it reads that backend's line, and a name-only read of another engine
covers all of that engine's versions. An empty answer means "no review on that engine line"; it is distinct from a name
outside the closed union (a field refusal) and from reviews not configured at all (the existing closed error). The
message names the requested engine when it was explicit.

## Records across versions

The guarantee is one-directional: **a newer reader reads older records; an older reader is not promised to read newer
records.** `ReviewRecordSchema` is strict, so a record carrying a field this version does not know is refused rather than
silently reinterpreted, and a field an older record lacks is read as unknown rather than as a default that changes its
meaning (`retargeted: null`). A field added to the record in future must therefore be optional for old readers to keep
working.

A value at a review key that this version cannot parse is not treated as a missing review. It stays where it is and
`writeReview` reports the conflict (`unreadable`) instead of writing, because replacing it would destroy a review this
version cannot read. A request that would have produced a review for that comparison is refused with `record_conflict`
rather than presenting a review that was never stored. The same rule applies to reads: `reviewsOf` and the engine-family
read `reviewsOfEngine` fail with `ReviewReadConflict` if they meet an unreadable record, instead of omitting it and
reporting the line as empty. An unreadable value cannot prove which engine or version wrote it, so a family read fails
closed rather than assuming it is irrelevant. A request that meets `ReviewReadConflict` is refused with
`record_conflict`, the same closed reason a write conflict uses; the stored-review tool maps the same conflict to a
`record_conflict` refusal at its boundary rather than a raw exception. Such records are readable again once a version whose schema accepts
them runs.
