# Capture the panel's Source settings page (visual evidence runbook)

**Status:** CI tooling, first slice. It produces Before/After images of one panel page and attaches them to a pull
request. It applies no pixel or SSIM threshold, and it does not change what the panel renders.

**Scope:** the GitHub Source settings card (`src/client/source.tsx`, `settings.tsx`, reachable through `#175` and PR #174)
at one fixed scenario. It is not a screenshot of a live instance: the page is the repository's own panel components over a
checked-in fake management API.

## 1. What a capture is

| Part | Where | What it decides |
| --- | --- | --- |
| Scenario | `tests/fixtures/visual/harness.ts` (`SCENARIO`) | English; light theme, 1440×900 viewport, default state, no interaction |
| Sides | `.github/workflows/visual.yml` | Before is the pull request's base commit; After is its head. A base from before this fixture existed is still captured: the command's own entry is built against that base's panel components, so both sides differ only in the code under review |
| Page | `tests/fixtures/visual/main.ts` → `view.tsx` | The real `App`, `SettingsPage` and `SourceCard`, opened on Settings → Sources in a fresh page, with the operator line above every page (#344) and its **What can I change?** disclosure opened |
| Data module | `tests/fixtures/visual/entry.ts` | What the panel's own host modules resolve to inside the page, which runs no host code: the rule an approved save's reason is read by, the launch environment's commands, and the deployment fields setup reads. The capture harness resolves those module paths to this file, so they never pull `node:fs` or `node:child_process` into the bundle; a base checkout that reaches none of them is unaffected |
| Data | `tests/fixtures/visual/api.ts`, `records.ts` | The panel's management API answered by fixtures: one GitHub Source card, a read-only service principal, empty Ticket/Thread pages. Writes are refused, and a request to any other origin fails the capture |
| Theme | `tests/fixtures/visual/theme.ts` | A light-theme stand-in for DeepSeek Harness's `--dsw-alias-*` tokens, which the host normally serves |
| Driver | `tests/fixtures/visual/capture-browser.ts`, `harness.ts` | A headless Chrome/Chromium driven over the DevTools Protocol; the bundle is built with esbuild from the checkout under capture |

The fixture needs no DSH host, no management token, no credential and no network: the page is served from a loopback
port for the length of one capture, and the browser is launched with background networking off.

## 2. The local command

```sh
pnpm install                                      # once; esbuild, React and react-dom are workspace dependencies
pnpm visual:capture -- --base main --head HEAD
```

It writes `.artifacts/visual/base.png`, `.artifacts/visual/head.png` and `.artifacts/visual/summary.json`. A revision is
anything `git rev-parse` reads (a branch, a tag, `origin/main`, `HEAD~1`, a full SHA); the capture checks each one out into
a throwaway `git worktree` under `$TMPDIR` and removes it afterwards.

| Option | Meaning |
| --- | --- |
| `--base <revision>` | Capture "Before" from this revision |
| `--head <revision>` | Capture "After" from this revision (default `HEAD` when `--base` is absent) |
| `--out <dir>` | Where the PNGs go (default `.artifacts/visual`, which git ignores) |
| `--browser <path>` | The Chrome/Chromium to drive (default `$DSH_VISUAL_BROWSER`, then a Playwright cache — full or headless-only builds — then a system name) |
| `--log` | Also write what the page requested from the fixture API, next to each PNG |
| `--allow-difference` | Exit 0 when the PNGs differ; CI uses this because a difference is evidence, not a failing gate. The local default exits 1 |
| `--keep-worktree` | Keep the checkouts the capture used |
| `--describe` | Print the resolved scenario and browser candidates as JSON |

Every checkout the command makes links the dependencies it needs — React, React DOM and esbuild — from the checkout you run
it in, or from the directory `DSH_VISUAL_DEPENDENCIES` names (the CI job names the workspace's own `node_modules`, where
pnpm keeps them under `.pnpm`).

Exit status is `0` when every capture was written and, with both sides, the two PNGs are byte-identical; `1` when a
capture failed or the two differ. The difference is the finding, not a failure of the tool: compare the images.

## 3. The CI job

`.github/workflows/visual.yml` runs the same command on every pull request and on `main`:

1. checks out the commit with full history (`fetch-depth: 0`; a fork PR is checked out at its head, not the merge commit);
2. installs the workspace (`esbuild` is a pinned devDependency), locates the runner's Chrome/Chromium, and passes the
   checkout's `node_modules` as `DSH_VISUAL_DEPENDENCIES`; no browser package is added to the workspace;
3. resolves the base (`pull_request.base.sha`, or the previous push for `main`, or `--base` on a manual run) and the head
   (`pull_request.head.sha`, `github.sha`, or `--head`);
4. captures both sides in English into `artifacts/` and writes the comparison to the job summary;
5. uploads `artifacts/` as the `visual-capture-pr-<n>` (or `visual-capture-<sha>` on `main`) artifact, kept 14 days;
6. on a pull request, posts one comment marked `<!-- dsh-superagent:visual-capture -->` naming both commits, the exact
   artifact and the run summary; later runs update that same comment.

The browser is installed on the CI runner only. Nothing in this slice adds a browser, an image tool or a host credential
to a Worker's sandbox, and the capture never talks to a DSH host or to production.

## 4. What the job does and does not decide

- It decides that both commits render, that the page is the Source settings card at the fixed scenario, and that the two
  captures are the same bytes or not.
- It does not fail a pull request on a visual difference (no threshold yet), and it does not mark the captures as an
  approval.
- It does not prove the host's exact colours: the theme file is a stand-in, so a token change in DeepSeek Harness reaches
  a capture only when `tests/fixtures/visual/theme.ts` follows it.
- Fonts come from the runner image. Two runners with different font packages can differ by a few anti-aliased pixels even
  for an unchanged page; the CI job reports that difference rather than hiding it.

## 5. When a capture fails

| Symptom | Cause and fix |
| --- | --- |
| `No Chrome/Chromium to capture with` | None of the candidate paths exists. Install one (`npx playwright install chromium`) or set `DSH_VISUAL_BROWSER`. |
| `esbuild could not build …` | The checkout under capture does not compile, or its `node_modules` is missing: that side of the comparison is broken, which is itself the finding. |
| `Cannot read properties of null (reading 'useCallback')` in the page | The bundle has no React: the dependencies it was linked to are incomplete, or `DSH_VISUAL_DEPENDENCIES` names a directory without React. |
| `timed out … waiting for the Source settings card` | The panel threw while rendering. The message carries the page's error; run the capture locally with `--keep-worktree` and `--verbose` to inspect. |
| `the page tried to change state during a read-only capture` | The fixture mounted a page that issues a write. Widen `tests/fixtures/visual/api.ts` only for the reads the captured page needs. |
