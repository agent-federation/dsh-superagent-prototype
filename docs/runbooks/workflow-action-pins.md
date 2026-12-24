# Verify that every workflow action pin resolves (CI guard runbook)

**Status:** CI gate. It reads `.github/workflows/*.yml` and refuses a `uses: <owner>/<repo>@<sha>` that names no commit of
that repository — before a release finds out during job setup. Issue #199; the release run it answers failed on an
unresolvable `docker/login-action` pin (issues #192 and #193).

**Scope:** the pin of every `uses:` step in this repository's workflows. It changes no workflow's steps, and it never
writes outside its own cache.

## 1. Why it exists

`release.yml` was merged with `docker/login-action@5e57cd118135c172c67f5ea0e0c5ac3c6a9b8f9c`. The static test it passed
only asked whether a pin *looked* like a 40-character SHA; that commit exists in no repository, so the first
owner-approved release failed during job setup, before any step ran. A 40-character SHA can be wrong in four ways that
only the repository knows: a typo, a SHA from another action, a commit that was force-pushed or deleted, and a tag or a
branch where a pin belongs.

## 2. What is checked

| Check | Refused when |
| --- | --- |
| Pin form | A `uses:` ref is not a full, lowercase 40-character SHA: a tag, a branch, a short SHA, an expression, or no ref at all. `docker://` images and local actions are refused as not being pinned by a commit |
| Commit | `git ls-remote --tags` and `gh api repos/<repo>/git/commits/<sha>` do not find the SHA in the repository the pin names |
| Recorded release | `.github/workflows/action-pins.json` records the pin's release (its trailing `# vX.Y.Z` comment), and the commit no longer carries that tag: the tag moved to another commit |
| Retracted version | The action's own `action.yml` at the pinned commit lists the version under `retired:` |
| Unreadable | The network or the API could not be asked, or the tags were not read: the guard fails closed rather than pass a pin it could not verify |
| Failed run | With `"runs": "unresolvable"`, the workflow's latest run failed **and** one of its pins is unresolved or no longer the recorded release |

Every refusal names the workflow, the job, the step and the ref, and is printed as a GitHub error annotation:

```text
::error file=.github/workflows/release.yml,line=208::.github/workflows/release.yml: job "release", step "Log in to GHCR", line 208: 5e57cd11… — no commit 5e57cd11… exists in docker/login-action: a typo, or a SHA that belongs to another repository
```

The step is named by its `name:`, else its `id:`, else its position in the job.

## 3. The local command

```sh
pnpm verify:workflow-pins                 # resolve every pin, online, through git ls-remote and gh
pnpm verify:workflow-pins --offline       # answer from the cache only; anything else is refused
pnpm verify:workflow-pins --json          # the same result as `{ pins, refusals }`
```

| Option | Meaning |
| --- | --- |
| `--workflows <dir>` | The directory to read (default `.github/workflows`) |
| `--policy <path>` | The pin file (default `.github/workflows/action-pins.json`); without it every pin is verified strictly, and none is trusted as a recorded release |
| `--cache <dir>` | Where the answers are cached (default `.cache/action-pins`, gitignored) |
| `--offline` | Open no connection; a fact the cache does not hold is a refusal |
| `--repair` | Run the policy alone, with the pin file's recorded answers instead of a lookup. It never verifies a pin: CI uses it after a refusal to say whether the file or the reader was at fault |

### Annotated tags

A tag can be lightweight (the ref is the commit) or annotated (the ref is its own tag object, which points at a commit, and has
its own SHA). `git ls-remote --tags` reports both, and for an annotated tag it also reports the commit the ref peels to. A
workflow may pin either kind, so the guard treats a pin as an object of the repository when it is a commit the tag list names,
or an annotated tag object the list names — in the annotated case the peeled commit is what must be a commit of that
repository, which the tag object is asked about directly. A SHA the repository does not hold stays a refusal.

If a reader answers every repository the same way (for example, `git ls-remote` against a stub that prints one line for every
tag), the guard does not take that list as evidence: it falls back to the commit endpoint and refuses what it cannot read.
| `--json` | Print `{ pins, refusals }` |

Exit status: `0` every pin verified, `1` at least one pin refused, `2` bad invocation or a directory with no workflow.

`DSH_ACTION_PINS_GIT` and `DSH_ACTION_PINS_GH` name the `git` and `gh` to run, which is how a host whose `gh` is behind a
wrapper runs the resolver through that wrapper. `GH_ACTIONS_MIRROR` (or a `./.gh-actions` directory) names a runner's
own action checkouts; reading one is reading the remote.

## 4. The CI lane

`check.yml` runs the guard on both Node lines before the install, so a bad pin fails the job before anything is built. Node runs
the script directly, so the guard's own exit status decides the step:

1. **Restore the answers** — `actions/cache` restores `.cache/action-pins`. A run asks a repository about a commit, a tag
   list or a run conclusion only when the cache has no fresh answer.
2. **Verify** — `node scripts/verify-action-pins.ts --verbose`, with `GH_TOKEN` for the Actions API. The verbose lines name the reader
   each fact came from.
3. **Verify offline** — `node scripts/verify-action-pins.ts --offline`. This is what proves the cache is complete: whatever the
   first run learned is enough to verify every pin again with no network.
4. **Diagnose a refusal** — after a failure only, `node scripts/verify-action-pins.ts --repair --offline` runs the policy against the
   pin file's recorded answers. A pin it still refuses is the workflow's own problem; a pin it accepts means the reader or its
   credential failed for that repository, and the verbose lines say which reader was asked.

The existing gate is unchanged: the same `pnpm install --frozen-lockfile` and the same `pnpm check`.

## 5. The pin file

`.github/workflows/action-pins.json` records the release each pin claims — the tag its own comment writes — so a moved
tag is caught as well as a missing commit. The file must keep `"commits"` in `verify`: a policy that would switch commit
verification off is refused, not obeyed.

```json
{
  "verify": ["commits"],
  "runs": "unresolvable",
  "pins": {
    "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1": { "tag": "v7.0.1", "sha": "3d3c42e5aac5ba805825da76410c181273ba90b1" }
  }
}
```

To bump or add an action: put the new full SHA and its release comment in the workflow, add or update the matching
entry in the pin file, and run `pnpm verify:workflow-pins --offline` after an online run to confirm the cache now holds
the new answers. A pin the file does not record is still checked for its commit, so forgetting the file fails no more
quietly than a wrong SHA — but it loses the moved-tag check until it is recorded.

## 6. What this guard does and does not decide

- It verifies that a pin **is** a commit of its repository, and that a recorded pin still names its release. It does not
  decide whether that release is the right one for the job; that stays a review question.
- It reads workflows as text, not through a YAML parser, so a `uses:` line the scan does not understand is refused as
  unpinned rather than skipped. Commented lines are read too: a step GitHub ignores today is one someone can un-comment.
- A first run on a cold cache needs the network. In CI that is the `git ls-remote` and `gh` calls the runner can make; a
  Worker whose `gh` is restricted to its own repository will see the guard fail closed with the restriction in the
  message.
