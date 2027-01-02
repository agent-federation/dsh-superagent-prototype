# 006 Deployment

Use this guide to install, configure and operate dsh-superagent. It covers accounts, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **A dedicated DeepSeek Harness profile**, called `superagent` in this guide. Create it from the Web profile template. It loads the bundle and serves its panel on `127.0.0.1`. Keep it separate from the profile you work in: the plugin changes process-wide `PATH` and git settings, and its process needs independent restarts and upgrades.
- **An agent GitHub account.** The agent comments, pushes branches and opens pull requests as this account, through a GitHub CLI signed in only as that account.
- **Optional:** a Feishu bot and/or a Telegram bot for chat requests.

Plugin configuration holds the state directory and machine limits. Use the panel for everything else: Sources for the repository and accounts, Policy for allowed lists, and Execution for worker directories and commands.

### Permissions and isolation

The bundle defines `dsh-superagent-worker` for Executors and `dsh-superagent-router` for the main Session. They appear in the DeepSeek Harness preset list but are intended only for dsh-superagent. Do not select them for personal Sessions or disable their configuration rows. The application needs them to create and resume its Sessions.

Opening a blank managed Session in the Web UI can select the profile's default preset. dsh-superagent restores its role-specific preset before the first turn.

Both presets run with `danger-full-access` as the operator's OS user and read messages from subscribed Threads. Account wrappers choose the agent's credentials by default; they do not isolate the process. A worker can execute programs by path and read the operator's home directory. The main Session's `dsh-superagent-router` preset has no shell, filesystem, job, `agent-instructions` or filesystem skill discovery tools; it keeps the application `orchestrator_*` tools and runtime-registered skills only. That is tool-surface confinement (B1 partial remediation), not OS isolation: the process still runs as the same user, same-UID processes can reach the state directory and the rootless Docker socket, and U16/B1 remain deployment blockers. For isolation, use a dedicated OS account containing only the agent's credentials.

## Prerequisites

- Node.js in the `engines.node` range (`^24.22.3 || >=26.13.1`), pnpm, git 2.32+, Python 3.8+ and tmux
- GitHub CLI (`gh`) 2.48 or later. Source CLI fields must point to `gh` or `lark-cli` wrappers; the host relies on their subcommands and output formats.
- A repository on github.com; GitHub Enterprise Server is not supported. To create a checkout per Ticket, keep a local clone from which the prepare command can add worktrees. Install `git-lfs` if that repository uses Git LFS (with the U16-C Worker sandbox enabled, Git LFS is disabled in G3 v1 and LFS-requiring repositories are not supported).
- A model provider configured for DeepSeek Harness. dsh-superagent uses the profile's default model unless the Eval or Execution settings name another.
- For Feishu: `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot

## Accounts

### Agent GitHub account

1. Create a GitHub user account for the agent and give it write access to the repository. A GitHub App cannot be the agent, because dsh-superagent reads the account's notifications.
2. Give it a GitHub CLI that uses only its own credentials:

   ```sh
   mkdir -p ~/.local/bin ~/.config/gh-agent
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="${GH_CONFIG_DIR:-$HOME/.config/gh-agent}" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   Sign in as the agent account; the last command prints its login. dsh-superagent reads the login the same way.

   The wrapper uses an explicit `GH_CONFIG_DIR` when one is set and only falls back to `$HOME` otherwise; the fallback is what a person or the host `gh` sees, since host Git runs its children with a temporary `HOME` that holds no credentials. So that a host Git push can still authenticate, dsh-superagent sets `GH_CONFIG_DIR` on every host Git child explicitly: `<host home>/.config/gh-agent` — the directory above — or, when the host process sets `GH_CONFIG_DIR` itself, that directory. It is never `gh`'s default `~/.config/gh`, which belongs to the operator's own account. Keep the agent's credentials in `~/.config/gh-agent` as shown, or set `GH_CONFIG_DIR` for the dsh-superagent process to wherever the wrapper reads them, and restart dsh-superagent after moving them.

   Worker `gh` runs through the broker on the host. The Worker CLI reads `--body-file`, `--notes-file` and `--input` inside the Worker and forwards the bytes as stdin; the host refuses a non-`-` file argument rather than resolving a path in the host filesystem. Use `--body-file -`/`--input -` for stdin, or pass `--body`/`--notes` content directly in the command. When editing a PR body, read it back with `gh pr view <number> --json body` before reporting the PR ready.

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. Use a separate configuration directory: `lark-cli` allows one profile per app id, and your personal configuration may already contain a user login for that app.

   The host refuses a CLI that can act as a user. It reads the app id, Feishu/Lark brand and bot `open_id` from the bot configuration.

   Both configurations share the keychain entry for the app secret. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

### Telegram bot (optional)

1. Create a bot with [@BotFather](https://t.me/BotFather) and keep its token out of configuration and chat. For group use, enable privacy mode so the bot receives only commands, mentions and replies; in forum groups, topics map to separate Threads.
2. Store the token in DeepSeek Harness's credential store under `TELEGRAM_BOT_TOKEN` (or set the matching environment variable for the host process); the Telegram Source stores only the credential reference name.
3. Enable `dsh-superagent-telegram` in the profile patch (see [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml)), then set the credential reference, chats and allowed numeric Telegram user ids on the Telegram Source and its Policy. Send the bot `/id` or `/start` in a private chat, or `/id@<bot username>` or `/start@<bot username>` in a group or forum topic (use the Current bot username shown on the Source card; Privacy Mode only delivers addressed group commands), to get the numeric chat id, topic id and your sender id without creating a ticket.

## Install

Run this block once, on a machine that has no `superagent` profile yet:

```sh
npm install -g @deepseek-ai/dsh@0.3.0-rc.4
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

The pinned version above is public; other versions must satisfy `engines.dsh` in `package.json`.
DSH 0.3.0 requires Node `^24.22.3 || >=26.13.1`; `engines.node` in `package.json` states the same range. At startup, dsh-superagent compares the running DSH and Node versions with those ranges and refuses to start with one message naming the required range and the running version when either is outside it.

The fourth command creates `~/.dsh/profiles/superagent` from the DeepSeek Harness Web template. The fifth installs this bundle. Set `DSH_HOME` to relocate the default `~/.dsh` directory.

Run the profile-creation command only for a new installation. If the profile already exists, that command replaces it and deletes its `cordis.patch.yml`, including machine configuration. Do not use it for upgrades.

## Machine configuration

Copy [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml) to `~/.dsh/profiles/superagent/cordis.patch.yml`, replacing that file, and replace every `<placeholder>`. For Feishu, also enable the `dsh-superagent-feishu` entry there; for Telegram, enable `dsh-superagent-telegram`. The `webserver` entry sets the panel's port.

| Key | Required | Meaning |
| --- | --- | --- |
| `stateDir` | yes | Absolute path: the database, the lock, the management capability token, the command shims in `worker-bin`, the agent's git configuration and, by default, the Ticket directories in `work`. It must be a private `0700` directory owned by the service user; startup fails if an existing directory has group or other permission bits. Back it up before upgrades |
| `scratchRoot` | no | Absolute path of the directory disposable Worker files are created in: each launch's own directory and the `TMPDIR` its prepare command is given, a review's run directory, and the directories a Worker CLI makes. Empty takes `<stateDir>/scratch`. Every run's directory is removed when the run ends, on success, failure or a thrown error; a startup removes what a crash left once it is older than 24 hours, so a run in flight is never collected. A root that cannot take a directory is the `scratch` health entry, which `/status` and the overview show. Name a directory on a disk with room larger than the host's tmpfs: a full `/tmp` fails every Worker command with `ENOSPC` while the disk that holds the state is nearly empty. Volatile: read on each use |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | no | The largest saved prompt configuration, and how many Thread pages one assessment reads within what time |
| `review.checkout` | no | Absolute path of the clone a reviewed head is read from; empty falls back to the Execution settings' directory root only when that root is itself the clone |
| `review.model`, `review.model.provider`, `review.reasoningEffort` | no | The model reviews run on, the provider a bare model name belongs to, and the reasoning effort. Empty takes `REVIEW_MODEL`, then the session default model. See "Review model and provider" below. Volatile: read on each review |
| `prAgent` | no | The optional PR-Agent review backend; absent, reviews run on Guardian. See "PR-Agent review backend" below |
| `sessionBindings` | no | The host-owned `session-bindings.json` writer (orchestrator identity for agent-board). Disabled by default; see "Host session-bindings writer" below |

After the first start, edit machine limits in **Settings → Deployment** or the DeepSeek Harness Plugin Manager. Changes apply without restart. `stateDir` cannot be changed there. Invalid values or unknown configuration keys prevent startup; the log identifies the key.

### Worker execution sandbox (U16-C, optional)

When the Worker sandbox is enabled, each Assignment's Worker shell, background jobs and subagent shells run inside a per-Assignment rootless Docker container, and host `git`/`gh`/`lark-cli` are used only through a per-Assignment broker. It is **disabled by default**: without `sandbox.enabled: true`, Workers keep the host shell behavior described above. Add the `sandbox` block to the `dsh-superagent` entry in the profile's `cordis.patch.yml` (see [examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml)):

| Key | Required | Meaning |
| --- | --- | --- |
| `enabled` | no | `true` turns on rootless-Docker Worker sandboxes. Default `false` |
| `brokerFs` | when enabled | Absolute path of the dedicated fixed-size filesystem (mounted at `<stateDir>/broker-fs`) that holds every host-only broker data file: mirrors, staging mirrors, temp repositories, incoming bundles, operation records and quarantine |
| `socketRoot` | no | Short absolute directory for Unix sockets (default `/run/user/<uid>/dsh-broker`). The AF_UNIX path limit is 108 bytes, so sockets are not placed under `brokerFs`; per Assignment the socket lives at `<socketRoot>/<assignmentId>/socket/broker.sock` |
| `image` | when enabled | Immutable Worker toolchain image (U15) pinned by digest: `name@sha256:<64 hex>` or `sha256:<64 hex>` |
| `bootstrapPath`, `bootstrapDigest` | when enabled | Host-built static bootstrap (`scripts/bootstrap/build.sh`) and its SHA-256 |
| `helperPath`, `gatePath` | no | Host-only binaries built by `scripts/broker/build.sh`; defaults `<stateDir>/broker/bin/dsh-peer-helper` and `<stateDir>/broker/bin/dsh-git-gate` |
| `gitPath`, `dockerBinary`, `dockerHost` | no | Absolute host Git and Docker CLI paths, and the pinned rootless Docker endpoint (default `unix:///run/user/<uid>/docker.sock`) |
| `baseBranch`, `branchPrefix` | no | Base branch mirrored into each Assignment and the prefix of the Ticket branch (`<prefix><ticket execution name>`); defaults `main` and `agent/` |
| `capabilityTtlSeconds`, `releaseTimeoutSeconds`, `brokerFsBytes`, `releaseDirectory` | no | Capability lifetime (43200 s), bootstrap release timeout (120 s), expected `BROKER_FS` size in bytes (default `1678770176`, the provisioned deployment's mounted `statfs.blocks * bsize`; must match within one block), and the host FIFO directory (`<stateDir>/sandbox/releases`) |

Enabling the sandbox requires host provisioning that `agent` cannot do itself (root/admin):

1. Create a dedicated fixed-size filesystem of `brokerFsBytes` (for example ext4 with `-m 0`, preallocated, not sparse), mounted persistently at `<stateDir>/broker-fs`, owned by the service user with mode `0700`. It must be a separate mount from `stateDir`; startup refuses otherwise. Set `brokerFsBytes` to the mounted `statfs.blocks * bsize` (the default `1678770176` is the deployment's 1664 MiB ext4 image); startup refuses a mismatch beyond one block. The default `socketRoot` is under `/run/user/<uid>`, so socket paths stay below the 108-byte AF_UNIX limit.
2. Build the host-only helper and gate: `sh scripts/broker/build.sh <stateDir>/broker/bin`.
3. Build/pin the U15 Worker image (Node `26.15.1`, pnpm `11.7.0`, Git, the broker clients built from `lib/` and `scripts/broker/write-capability.sh` installed as `/usr/local/bin/dsh-write-capability`): `scripts/broker/Dockerfile` with the wrapper scripts under `scripts/broker/worker/` builds it from the repository root after `pnpm build`. The image pre-populates a pnpm store at `/opt/pnpm-store` and a metadata cache at `/opt/pnpm-cache` from this repository's `package.json`/`pnpm-lock.yaml`/`pnpm-workspace.yaml`, and sets `pnpm_config_store_dir`, `pnpm_config_cache_dir`, `pnpm_config_offline=true` and `pnpm_config_fetch_retries=0`. Worker shell commands can therefore run `pnpm install --offline` inside the `--network none` container while pnpm's supply-chain lockfile verification stays enabled and is answered from the metadata cache for the warmed lockfile (it does NOT set `trust-lockfile`; an unwarmed lockfile fails closed). To warm another target repository, add its lockfile to the `/opt/pnpm-warm` step in the Dockerfile. The image defaults to the non-root `node` user; the sandbox starts containers with `--user 0:0`, which under rootless Docker maps to the host service user that owns the Assignment directory. Record the image's immutable digest, and keep build/load caches on `/` (not the small `/tmp` tmpfs). `lib/sandbox-worker-cli.js` is baked into that image, so a change to the in-container `git push` client (for example the complete bundle a shallow checkout sends) takes effect only after rebuilding the image and updating the pinned `image` digest; run `pnpm build` before `scripts/broker/Dockerfile`, and restart dsh-superagent afterwards so Workers start from the new image. The image copies only what `scripts/broker/Dockerfile` COPYs, so a `file:` dependency of the lockfile (there is none since #384 moved `dsh-tool-subagent` to the registry) must be among the copied paths: `node scripts/verify-docker-context.ts` checks that in seconds, the CI lane runs it before every install, and `.github/workflows/docker-smoke.yml` builds the image for a pull request that changes the package files, the lockfile, the Dockerfile or that workflow — without a registry login, push or sign, which `release.yml` keeps owning.
4. Startup fails closed when a prerequisite is missing: invalid `sandbox` values, an absent/incorrectly sized `BROKER_FS`, missing helper/gate/bootstrap/image, or an unavailable systemd user bus.

With the sandbox enabled, the **Execution** prepare command is not used (#304). Each Ticket workspace is instead a self-contained checkout the container can resolve: the Assignment mirror is refreshed through the broker first (a brokered fetch from GitHub, gated by the Assignment grant, which also creates the `/run/dsh-git` mount), and the host then clones that mirror into the Ticket directory with its Git directory inside it and the Ticket's own branch (`sandbox.branchPrefix` + the execution name) checked out; a fresh Ticket's branch is created on the base branch (`sandbox.baseBranch`) and pushed by the Worker. Because the mirror is a local path in the container, Git cannot make the clone shallow (it ignores `--depth` for local clones), so the Worker's `git push` sends a thin bundle against the mirror's tips. Provisioning fails closed: a workspace whose `.git` resolves outside the Ticket directory, a `git worktree`, a bare repository or a separate Git directory is refused before any container starts, and the Executor also runs `git status` and the workspace checks inside the started container before the Worker's first turn. There is no fallback to host preparation. A sandbox-disabled deployment is unchanged.

With the sandbox enabled, host-visible guarantees are the Worker-plane C-2/G3 boundary from the U16-C specification (revision 13): the container is rootless-only, runs with `--user 0:0` (root only inside the rootless user namespace, mapped to the host service user that owns the Assignment directory; the image itself defaults to the non-root `node` user), has `--network none` by default, no host home/state/Docker socket, only the Assignment directory writable plus read-only bootstrap, release, broker and mirror mounts, and the capability is delivered over stdin into `/tmp/dsh-capability` after attestation and before the release line, followed on the next line by the non-secret Assignment binding (Ticket/Assignment generations, grant id/generation and scope) that the container CLI sends with every request. Every broker request is checked at the point of use against the caller principal, the current Ticket/Assignment generations and a host-side Ticket/Assignment grant (K-11.1; code and protocol detail is in `docs/007-architecture.md`, section "Broker request binding"); the broker is still not a per-Ticket credential (K-11.3). If a host Git scope cannot be confirmed empty, the broker keeps the operation's temporary data and disk reservation, enters degraded mode and refuses new Git operations and sandbox starts until an operator resolves it; startup recovery does not treat an inactive unit alone as proof that a scope is empty. Host `git`/`gh`/`lark-cli` run only in sanitized host-owned contexts through the broker. The main/plugin-process residual is accepted for this gate and is not closed: a compromised process running as the service user can still reach host state and the rootless Docker socket. Runtime acceptance rows AC-36 and AC-43..AC-54 require a run on the fleet host; they are not proven by unit tests. The acceptance runner is `scripts/acceptance/run-c2.sh` (see `docs/acceptance/issue-35-c2-acceptance-harness.md` and `docs/runbooks/c2-disposable-contour.md`); a demo-instance runbook is `docs/runbooks/c2-demo-instance.md`. Admission allows at most one host Git operation per Assignment at a time, in addition to the global concurrency, memory and disk limits; `RuntimeMaxSec` is verified against the user manager before the gate is unlocked. Changes to the `sandbox` block apply after restarting dsh-superagent.

The **Settings → Deployment** page also shows a read-only version block: the running DSH, the prototype's git commit, the database schema version and the Node version. If the running DSH version cannot be read, the block shows `unknown` with a note that the `engines.dsh` startup check was skipped, and startup logs a warning. The same facts are in `GET state` under `versions`.

### Host session-bindings writer (#331, optional)

The writer gives this host's **orchestrator Session** one entry in the host-owned `session-bindings.json`, so a rotated
orchestrator is not `UNKNOWN_ROLE` until a person edits the file. It is host code, not a tool or a route: no Session can
invoke it, it creates no key, trust entry or token, calls no network and spawns nothing. Bindings are retained when a Session
ends; the only delete path is the operator editing the file. Workers, subagents, reviewers and Web-UI Sessions are refused
with `not_an_orchestrator` (or `derivedSession`) and get no entry. Disabled unless configured:

```yaml
- id: dsh-superagent
  config:
    stateDir: /home/me/.dsh/state/superagent
    sessionBindings:
      enabled: true
      orchestrator:
        kind: orchestrator
        preset: dsh-superagent-router          # the preset the orchestrator Session is created with
        root: /home/me/control-plane           # absolute, resolvable; the Session's cwd must be inside it
        federation: agent-federation           # must agree with principal below
        scope: control-plane
        role: lead
        principal: agent-federation/control-plane/lead
```

| Key | Required | Meaning |
| --- | --- | --- |
| `enabled` | no | `true` runs the writer. Default `false`, which reads and writes nothing |
| `path` | no | Absolute path of the bindings file, inside the host config root (the user's home); it must be a regular file, `0600`, in a `0700` directory this user owns (the parents are created `0700` on the first bind). Default `~/.config/agent-federation/session-bindings.json`, where the consumer reads it |
| `orchestrator.kind` | yes | Exactly `orchestrator`; any other value is a configuration error |
| `orchestrator.preset`, `orchestrator.root` | yes | The orchestrator Session's preset and its scope root, compared by path components |
| `orchestrator.federation`, `scope`, `role`, `principal` | yes | The identity written; `principal` is `<federation>/<scope>/<role>` and the other three must agree with it, or the writer refuses to start. The components must also match agent-board's principal grammar (`[a-z][a-z0-9-]{0,31}` for federation and role, `[a-z][a-z0-9._-]{0,63}` for scope), or every consumer call would reject the entry as `UNTRUSTED_PRINCIPAL` |
| `orchestratorSession` | no | The exact-session override for rotating the orchestrator: `kind`, `sessionId`, `replacesPreset` (the mark's preset), `root`, the mark's identity, and **`expiresAt`** (an ISO date or date-time). An override without a date is refused at load; once its date passes it is simply not applied (the orchestrator mark keeps working) and the host says so once at boot. An override cannot widen the mark: it must replace the mark's preset and carry the mark's identity |

A malformed block, a root that cannot be resolved, a path outside the host config root, an identity that disagrees with
its `principal` or falls outside the consumer's grammar, or an override without a date leaves the writer **unstarted** and is
reported once at boot; nothing else changes, so the host behaves exactly as without it. A refused bind is one log line naming
a static reason (`not_an_orchestrator`, `outsideScopeRoot`, `conflictingBinding`, `staleFile`, `wrongMode`, `writeFailed`, …);
the file is left untouched. Bindings are retained: when a Session ends nothing is removed, and the only delete path is the
operator editing the file.

The operator command validates the configuration and prints, without writing, what a bind would do — through the same
validation path the writer uses. **It never writes**: a command line has no Session header, and the writer's identity has to
come from the host's own header. Writing stays the operator's edit of the file.

```sh
pnpm exec session-bindings check --config-root "$HOME" --config /path/to/sessionBindings.json
pnpm exec session-bindings check --config-root "$HOME" --config /path/to/sessionBindings.json --session <session-id> [--cwd <dir>] --json
```

`--session` simulates a Session header (the mark's preset at `--cwd`, default the mark's root) and the output labels it as a
simulation; without it the command reports the configuration alone and touches no file. `--config` names a JSON file holding
the `sessionBindings` block (the JSON form, not the profile's YAML). Exit status is 0 when the configuration is valid and the
simulated attempt would succeed, 1 for an invalid configuration or a refusal, and 2 for a usage error.

### PR-Agent review backend (optional, #198)

Reviews run on Guardian unless the deployment configures PR-Agent. With no `prAgent` block nothing changes: the review
tool, its records and its refusals behave as they did before. To review with PR-Agent, install it on the host yourself,
pin the release, and add the block to the `dsh-superagent` entry in the profile's `cordis.patch.yml` (see
[examples/profile.cordis.patch.yml](../examples/profile.cordis.patch.yml)):

```yaml
- id: dsh-superagent
  config:
    stateDir: /home/me/.dsh/state/superagent
    review:
      # The clone the reviewed head is read from. It must already hold the base and head commits.
      checkout: /home/me/src/widgets
    prAgent:
      command: /home/me/.local/bin/pr-agent
      model: gpt-4.1
      engineVersion: 0.51.0
      timeoutMs: 600000
      envNames: [OPENAI__KEY, OPENAI__API_BASE, CONFIG__MODEL]
      providerEnvFiles: [/home/me/.config/dsh/pr-agent.env]
```

`review.checkout` is separate from the Execution settings' directory root: the root is the parent a Ticket's own
checkout lives under, while a review reads a detached worktree from this clone. Without the setting the host keeps the
legacy fallback to the Execution settings root, which is only correct when that root itself is the clone.

| Key | Required | Meaning |
| --- | --- | --- |
| `command` | yes, in this block | The `pr-agent` executable: a command name on the service's `PATH` or an absolute path. Empty leaves reviews on Guardian |
| `commandArgs` | no | Wrapper flags before the adapter's own. `--diff-file` and `--json-output` are the adapter's |
| `model` | no | The model recorded in the review for attribution. PR-Agent reads the model it actually uses from `CONFIG__MODEL` or its own settings |
| `engineVersion` | no | The release recorded in the review identity and checked at startup; empty takes `0.51.0`, the shape the adapter parses |
| `timeoutMs` | no | Ceiling of one run, default `600000`. The review job's own 900-second budget can still lower it |
| `tempRoot` | no | Parent of the disposable PR-Agent run directory; a run directory of the deployment's scratch root by default |
| `envNames` | no | **The whole environment allowlist.** The child starts with an empty environment; only these names reach it. A name that looks like a token, a credential or a Git/SSH variable (`GH_TOKEN`, `GIT_ASKPASS`, `GITHUB_TOKEN`, `SOME_SECRET`, …) is refused at startup |
| `env` | no | Values for allowlisted names written here. Volatile: read on each review |
| `providerEnvFiles` | no | Operator-owned `NAME=value` files. Only allowlisted names are kept, so a file that also holds a Git token hands over only what was allowlisted. Volatile: read on each review |

The child never inherits the service environment: `process.env` is not copied, so the deployment's own credentials, a Git
token or a credential helper cannot reach PR-Agent. Keep the provider key in the environment file with mode `0600`.

### Review model and provider (#299)

Which model a review runs on is configuration, not code. One precedence decides it; `scripts/review/prepare-*.mjs`
implement its flag/environment subset (`--model`, then `REVIEW_MODEL`), because a prepare script never sees this
deployment's file:

```
--model  >  review.model  >  REVIEW_MODEL  >  the session default model
```

`--model` is a prepare script's own flag, never a runtime setting. `REVIEW_MODEL` is the variable the review image and the
smoke scripts already read, and it ranks below the setting on purpose: a service that inherits it from its own launching
shell (a deploy script, a Docker `--env`, a shell profile) must not silently move every review a configured deployment runs.
A key supplied the same way (`OPENAI__KEY` in the launch environment) is read as the provider's credential, so the
container and script workflows keep working unchanged.

```yaml
- id: dsh-superagent
  config:
    review:
      checkout: /home/me/src/widgets
      model:
        # Provider-qualified, the form the review job records as `engine.finderModel`: `openai/glm-5.4`,
        # `openai/deepseek-v4.1-flash-1017`. A bare `glm-5.4` takes the provider below.
        model: openai/glm-5.4
        # Optional, and only needed for a bare model name.
        provider: openai
      reasoningEffort: high   # low, medium or high; must be one the model supports
```

| Key | Required | Meaning |
| --- | --- | --- |
| `review.model` | no | Model reviews run on, provider-qualified or bare. Empty takes `REVIEW_MODEL`, then the session default model. This is the job's `engine.finderModel` |
| `review.model.provider` | no | Provider a bare `review.model` belongs to; empty takes `REVIEW_PROVIDER`. Neither is borrowed from the session default: a model id the session runs elsewhere need not exist on that provider |
| `review.reasoningEffort` | no | `low`, `medium` or `high`, both passes' effort. Empty takes `REVIEW_REASONING_EFFORT`, then the session default's effort when the session model is the review model |

The model and effort are part of the engine identity a review is stored under, so changing either starts that
deployment's next review of a head on a new line and reads the older ones back unchanged. There is no separate skeptic
setting: the PR-Agent adapter runs one model for both passes and records no skeptic model, so a second setting would name a
model no run reads.

**Provider and credential.** The model's provider segment decides the credential a review receives. A review of
`openai/…` reads `OPENAI__KEY` (and optionally `REVIEW_API_BASE`) from the DSH credential store — the store the host's own
model calls use, `$DSH_HOME/.credentials.yaml` or the launch environment — and hands those values to the review engine's
allowlist. No key is written to a file, no key is copied next to the service token, and no key appears in a record or a
log line (the startup log names the variable set by a digest). `anthropic/…` reads `ANTHROPIC__KEY`, `deepseek/…` reads
`DEEPSEEK__KEY`; `vertex/…` and `bedrock/…` read only the base URL because their engine authenticates another way.

A missing key fails closed at the start of the request with `review_provider_unkeyed` and the sentence naming the variable
to set, and a provider outside that table is refused the same way, rather than reaching the engine and failing there as an
authentication error. A model the review job cannot accept is refused with `review_model_invalid`, also before any
evidence is read. Set the key in the DSH credential store (Models page or `.credentials.yaml`) or in the environment the
service is launched with:

```sh
# once, for this deployment's reviews
dsh credentials set OPENAI__KEY     # or add OPENAI__KEY: sk-... to $DSH_HOME/.credentials.yaml
```

**Installation and version.** This repository builds no Python environment. Install PR-Agent v0.51.0 (the release whose
plain-diff JSON the adapter parses) in its own virtual environment and point `command` at its `pr-agent` entry:

```sh
python3 -m venv /home/me/.local/venv/pr-agent
/home/me/.local/venv/pr-agent/bin/pip install 'pr-agent==0.51.0'
/home/me/.local/venv/pr-agent/bin/pr-agent --version   # pr-agent, version 0.51.0
# then set command: /home/me/.local/venv/pr-agent/bin/pr-agent
```

At startup the deployment runs `<command> --version` and logs whether it reports the configured `engineVersion`; a
different release or an executable that cannot run is a warning, not a refusal to start, and every review run against a
shape the adapter does not parse is refused closed.

**Checkout.** A review reads the reviewed head from a `git checkout` of the watched repository. Clone it on the host
and set its path as `review.checkout`; `executor.directory` remains the parent root that a Ticket's own checkout lives
under. The clone must already hold the base and head commits. Without either setting the review tool refuses a request
and names the setting.

**What this does not give you.** The PR-Agent child runs as the service user with the host's network reach and no
cancellation path; #222 owns isolation, egress control and cancellation, and this slice claims none of them. Every finding is
recorded as `major` because PR-Agent reports no per-finding severity. See `docs/016-reviewer-workflow.md`.

## Release manifest and remote admission (Slice 1)

The Worker image is released by `.github/workflows/release.yml`: a `v*` tag pushed from protected `main`, behind the `release`
environment's approval, builds the image once from that commit, pushes it to public-read
`ghcr.io/agent-federation/dsh-superagent-worker` **by digest**, signs the digest keylessly with Cosign (GitHub OIDC, no
long-lived key), attests build provenance and the SPDX SBOM, and publishes the signed `dsh-runtime-release.json` manifest —
with its `dsh-runtime-release.signed.json` (the bytes the bundle covers), its `dsh-runtime-release.sigstore.json` bundle and the
`provenance.attestation.json` / `sbom.attestation.json` DSSE attestation envelopes — as GitHub Release assets. Slice 1
publishes and verifies only: it does not pull the image, restart a runtime or write `cordis.patch.yml`. The host updater is
Slice 2.

The text claims **traceable provenance** — source commit, approving run, workflow revision, base-image digest and artifact
references are recorded — not bit-for-bit reproducible builds.

### The manifest

`dsh-runtime-release/v1`, canonical (RFC 8785) JSON, every object strict, so an unknown security-relevant field fails closed:

| Field | Meaning |
| --- | --- |
| `manifest_version` | `dsh-runtime-release/v1`; a newer version is refused, never partially read |
| `component`, `runtime_kind` | `dsh-superagent-worker`, `worker` |
| `release_version` | Strict SemVer 2.0.0 without build metadata; a prerelease is refused by the v1 admission policy |
| `release_sequence` | Positive integer, strictly increasing per release; a duplicate or lower value is a downgrade |
| `platform`, `node`, `dsh`, `broker_protocol` | `linux/amd64`; Node `>=26.15.1 <27.0.0`; DSH `>=0.3.0-rc.4 <0.4.0`; broker protocol `2` |
| Compatibility ranges | Space-separated SemVer comparators that are ANDed (`>=0.3.0-rc.4 <0.4.0`), `^` and `~` with the SemVer caret/tilde rules, and the `26` / `26.15` line shorthands; an unparsable range admits nothing |
| `source` | Repository, commit, branch ref, the workflow file and the ref its certificate carried (`refs/tags/vX.Y.Z` for a release, `refs/heads/<branch>` for a fixture), and the workflow run id and attempt |
| `build` | The workflow file's own revision, the base image pinned by digest, the lockfile digest and the builder |
| `image` | The `ghcr.io/...@sha256:<digest>` reference, the digest, discovery tags and the OCI/agent-federation labels |
| `artifacts` | The manifest bundle, the image signature's reference and identity, and the provenance and SBOM attestation assets — the published DSSE envelopes (`application/vnd.dsse.envelope.v1+json`) — each with its subject digest; a fixture names none of them (`null`), because it has none |
| `publisher` | The publisher id, its OIDC issuer, and the certificate identity (null until it is pinned) |

The signed bytes are the canonical JSON of the manifest without `publisher.identity`: the identity is the verifier's pinned
expectation, so signing it would let a manifest choose the identity it is admitted under. They are published as their own asset,
`dsh-runtime-release.signed.json`, and that is the file the Sigstore bundle covers: the readable `dsh-runtime-release.json` is
pretty-printed for people and is not itself signed. A member never compares text by hand; the verifier decodes the signed asset
and requires it to be exactly the bytes it derives from the parsed manifest. A tag is a discovery label only; the
digest is the source of truth and `latest` is never referenced.

### Verifying before anything is pulled

```sh
node scripts/verify-release.ts --manifest dsh-runtime-release.json --evidence evidence.json \
  --identity trust.json [--member member.json] [--json]
```

Remote admission is read-only and fail-closed: it pulls no image, writes no state and mutates no host. Exit status 0 admits,
1 refuses, 2 is a bad invocation or unreadable input. Three files and one optional one:

- `--identity trust.json` is the pinned trust anchor: `{ "schema": "dsh-runtime-release-trust/v1", "publisher", "repository",
  "workflow": ".github/workflows/release.yml", "identity", "pinned_version", "issuer" }`. `identity` is the **exact** certificate
  SAN, and `pinned_version` the one release version that SAN belongs to: a manifest of any other version is refused
  (`identity_refused`), so a pin for `0.3.0` does not admit a later `0.4.0` signed by the same workflow. Both are `null` while
  the identity gate is open, and nothing is admitted then. The issuer is `https://token.actions.githubusercontent.com`.
- `--evidence evidence.json` carries the `dsh-runtime-release.signed.json` asset as base64 and what the member observed with its
  own tools: the certificate identity and issuer that `cosign verify-blob` over that asset and `cosign verify` reported, the
  image reference those checks were run against, and the digest, predicate and workflow read from the image attestation and the
  SBOM. The verifier decodes the signed asset and requires it to be the bytes it derives from the parsed manifest, so a bundle
  over another document proves nothing here.
- `--member member.json` is the member's own facts: platform, Node, DSH, broker protocol, the highest `release_sequence` it
  accepted and, only as explicit operator input, a rollback target. Without it the accepted v1 defaults are assumed and no
  release is known to be accepted; the receipt names that assumption.
- `--manifest` is the release asset as published, byte for byte.

Every refusal is a closed code: `identity_unpinned`, `identity_mismatch`, `issuer_mismatch`, `workflow_mismatch`,
`ref_mismatch`, `repository_mismatch`, `bundle_missing`, `signature_invalid`, `signature_mismatch`,
`image_signature_invalid`, `attestation_mismatch`, `attestation_workflow_mismatch`, `attestation_source_mismatch`,
`sbom_mismatch`, `digest_mismatch`, `label_mismatch`, `prerelease_refused`, `platform_incompatible`, `node_incompatible`,
`dsh_incompatible`, `broker_incompatible`, `sequence_duplicate`, `sequence_lower`, `rollback_target_mismatch`, `identity_refused`, `evidence_missing`, and the
manifest's own `invalid_manifest` and `unsupported_schema`. The receipt lists every refusal that applied, not only the first.

### Rollback and downgrades

A downgrade is denied by default: a manifest whose `release_sequence` is at or below the accepted one is refused. An operator
rolls back only to a previously accepted digest by passing it explicitly in `--member` (`rollback.digest`,
`rollback.release_sequence`, `rollback.release_version`), and only when all three name that manifest. The verifier writes no
record: a host that keeps an accepted-release record writes it itself, after a successful update (Slice 2). Tag deletion is not
revocation.

### The identity gate

The certificate identity of a release is the tag ref the run was started from:
`https://github.com/agent-federation/dsh-superagent-prototype/.github/workflows/release.yml@refs/tags/vX.Y.Z`. It has not been
observed yet, so the trust anchor ships with `identity: null` and admits nothing, and release output is evidence only.

A `workflow_dispatch` run at `main` is a **fixture**: it builds and signs its image locally, writes the manifest and signs the
manifest blob, and publishes only those files as run artifacts. It opens no registry request (no login, no push, no image
signature, no attestation), creates no tag, GitHub Release, package tag or image tag, and its manifest names no image
evidence (`artifacts` members are `null`), so no member can admit it whatever identity it carries. Its signature carries the
branch identity `...@refs/heads/main`, and no dispatch can produce a tag-ref SAN.

The gate therefore closes only with a real tag push: the owner approves a tag-triggered `release.yml` run, its run summary
prints the observed certificate identity, and that exact SAN is pinned here and in the verifier fixtures. The rehearsal of
`signing-rehearsal.yml@refs/tags/rehearsal-v0.0.2` (run 51528207659) confirms only the tag-ref certificate form.

The release sequence of a tag push is the number of stable `vX.Y.Z` tags reachable from the tagged commit, this one
included; re-running a tag keeps its sequence. A downgrade is still refused by the member record of the sequence it
accepted.
## Runtime-evolution announcements (receiver side)

A publisher announces a release as a signed `dsh-runtime-announcement.json` asset: the design record is
`docs/design/runtime-evolution-announcements.md` (024), and the announcement schema is issue #269. It says what changed, what the
release requires and what a rollback candidate is.
It grants nothing and adopts nothing. This slice (issue #271) is the receiver's half: it verifies a discovered announcement against
the release artifacts, writes a split receipt into a local store, and keeps the verified-announcement record the next decision reads.
It writes no adopted-release record, changes no pin, pulls no image, restarts no runtime and adopts nothing, and revocation and
equivocation storage belong to #272.

```sh
node scripts/verify-announcement.ts --announcement dsh-runtime-announcement.json \
  --evidence announcement-evidence.json --anchor announcement-anchor.json [--store DIR] [--now INSTANT] [--json]
```

- `--announcement` is the signed asset as published; the verifier reads it through the schema, the signer bindings, the recomputed
  `announcement_id` and the instants of #269.
- `--evidence` is what the receiver's own tools observed, and the verifier trusts the file for those results rather than the
  announcement: `{ "schema": "dsh-runtime-announcement-evidence/v1", "manifest": { "asset", "text" }, "signed_manifest": {
  "asset", "base64" }, "manifest_bundle": { "asset", "verified" }, "announcement_bundle": { "asset", "verified" },
  "image_signature": { "verified", "identity", "issuer" }, "tools": ["cosign/<version>"] }`. `text` is the readable
  `dsh-runtime-release.json`; `signed_manifest` is `dsh-runtime-release.signed.json`, the bytes the manifest bundle covers. A
  participant-key announcement records its detached Ed25519 signature in `participant_signature` (base64url) instead of an image
  signature result.
- `--anchor` pins the accepted anchors and the receiver's own facts: `{ "schema": "dsh-runtime-announcement-anchor/v1",
  "release_workflow": { "repository", "workflow" } | null, "participant_pins": [{ "participant_id", "pin" }], "receiver": {
  "platform", "node_version", "dsh_version", "broker_protocol" } }`. Each `pin` is a `federation-pin` document read by the trust
  surface's own reader, so one artifact pins both surfaces; `release_workflow: null` admits no release-workflow signer.
- `--store` is the directory the receipt and the accepted records live in (default `.announcements`): `receipts/` holds one receipt
  per `(announcement_id, publisher, signer, key_id)`, written once; `records/` holds one retained verified-announcement record per
  announcement; `adopted-release.json`, when an operator keeps one, is read and never written here.
- `--now` is the instant the check runs against (default: the machine clock), so a decision can be reproduced.

Exit status 0 is verified, 1 refused, 2 a bad invocation or an unreadable input. The verified path is: the announcement's bundle
verified over its signed bytes and the release-workflow certificate is exactly the pinned repository and workflow file at this
release's tag (or the participant key is pinned, usable at that instant, and its signature holds); the signed manifest's bytes are
the announcement's `manifest_digest` and the readable manifest is that document; `image_repository@image_digest` is the manifest's
image, signed by the same identity; the announcement's `requires` and `source_commit` are the manifest's own; the **manifest's**
`dsh`, `node`, `broker_protocol` and `platform` admit this receiver; the sequence does not replay a retained record, fall below the
floor of its own scope, or conflict with another document for the same version and sequence.

The receipt keeps two blocks apart. `verified` is what this receiver checked — signer, manifest and image digests, the manifest's
compatibility, the sequence, its scope, the floor it was checked against, the tools and the instant — and is the only block a host
updater may consume. `claims` is the signed changelog, migration advice, rollback candidate and protocol declarations: prose a person
reads, never an instruction. Refusals are a closed vocabulary (`signer_unpinned`, `signer_mismatch`, `issuer_mismatch`,
`signature_invalid`, `bundle_missing`, `bundle_unverified`, `manifest_asset_mismatch`, `manifest_invalid`,
`manifest_digest_mismatch`, `image_repository_mismatch`, `image_digest_mismatch`, `image_signature_invalid`,
`projection_mismatch`, `source_commit_mismatch`, `require_unknown_capability`, `dsh_incompatible`, `node_incompatible`,
`broker_incompatible`, `platform_incompatible`, `announcement_expired`, `sequence_duplicate`, `sequence_lower`,
`sequence_scope_conflict`, `adopted_floor_lower`, and `announcement_invalid` with the schema reader's own code), and a refusal is
recorded with the same care as an acceptance.

Expiry is context, never adoption grounds: an expired announcement is refused with `announcement_expired` and kept for a person to
read. A lower sequence in another scope (a backport line) is a recorded conflict for a person, distinguishable from a same-scope
downgrade, and a replay of a verified announcement is de-duplicated rather than adopted again.

Every receipt carries its own limitation: it is tamper-evident only relative to this receiver's local anchor, a same-UID process
that can write the store can replace it, and the store is not remote attestation.

### What dsh-superagent records, and where

DeepSeek Harness's `ctx.logger` is a fan-out with no console sink. Its service (`@deepseek-ai/cordis`, the
`LoggerService` constructor) registers one exporter that keeps the newest records in memory, the launcher's own exporter
(`@deepseek-ai/dsh-app-boot`, in `boot()`) keeps this process's warnings and errors only until the startup audit ends, and
nothing else subscribes. A plugin's `ctx.logger.info()` and `ctx.logger.warn()` calls are therefore recorded and dropped:
the service log holds DSH's own process output (`dsh web: …`, activation failures, its `console.warn` lines) and none of
the plugin's notices. This is #319.

dsh-superagent installs the one sink that closes that gap, in its plugin entry (`src/index.ts`, `installLogSink` in
`src/infra/log-sink.ts`): an exporter on the plugin's own logger writes every record of the `dsh-superagent` subsystem to
the process output, one line each, prefixed with its level (`info`, `warn`, `error`, `debug`) and ending in the newline
that makes it one line rather than a continuation of DSH's previous output. It is the only logging system
in the plugin; everything else keeps calling `ctx.logger`, so the notice functions, Sources and the sandbox share one
destination. The startup guard notice, the watermark reports and the sandbox `report()` messages all appear with it.

At startup the sink writes one self-check line and then proves it arrived. Its presence is how an operator tells
"nothing to warn about" from "warnings go nowhere":

```sh
grep "log sink active" ~/.dsh-superagent-federation/logs/runtime.log   # one line per start
```

It reads `info dsh-superagent: log sink active, ctx.logger output reaches the process log; this line proves it`. If the
record does not reach the log, the plugin records `dsh-superagent: log sink unproven: …` instead: report that against the
running DSH, because it means the running DSH's logger differs from the one this sink was written for.

Every notice an operator acts on is one `grep` away, in the same file. For example:

```sh
grep "stale-base guard" ~/.dsh-superagent-federation/logs/runtime.log   # what the guard covers, or that it is off
grep "dsh-superagent sandbox:" ~/.dsh-superagent-federation/logs/runtime.log   # watermark and broker reports
grep "dsh-superagent operator:" ~/.dsh-superagent-federation/logs/runtime.log   # the operator credential's file and form
```

The operator line names the file the deployment's `bootstrap.credentialFile` points at, the `<secret>` form the management
API admits it in, and the header that makes it an operator — never the secret itself. It is how a person who has just been
handed an instance finds the credential that lets them change one; without the `bootstrap` block it says instead that the
deployment provisions none, so the panel is read-only until it does. `docs/runbooks/org-runtime.md` gives the panel's steps
with it.

No profile row turns this on: it is the plugin's own exporter, so it is reproducible from the repository alone, in every
profile that loads the bundle.

## Start and stop

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

`start` runs `dsh --profile superagent` in tmux session `dsh-superagent`, or `dsh-<profile>` for another profile. It waits up to one minute for the runtime to become ready or report a setup requirement. On a first run it prints the missing setup information. It refuses duplicate instances, including ones started outside this script.

`stop` and `restart` request graceful shutdown and wait up to five minutes for Executors. They never force-kill the process or touch other tmux sessions.

`status` prints process ids, health and setup problems. For a different profile or port, use `--profile` and `--url`, or set `DSH_SUPERAGENT_PROFILE` and `DSH_SUPERAGENT_URL`.

`status`, `start` and `restart` exit with one of four codes:

| Code | Meaning |
| --- | --- |
| 0 | The service runs normally |
| 1 | It does not run, runs twice, does not answer, or its runtime reports an error; a restart may fix it |
| 2 | It runs, but a part other than the runtime, such as a Source or a Policy sync (`sync:<source id>`), reports an error; a restart does not fix it |
| 3 | It runs and waits for setup; a restart does not fix it |

A Source that is still starting counts as normal operation. So does a Feishu bot that setup could not check.

`status` returns failed parts and their details under `errors`, and setup requirements under `setup`. `start` and `restart` print those problems as lines; they exit 1 if the service never comes up. Only an intentional `stop` pauses automatic recovery.

Each profile stores logs and control files under `.artifacts/`:

- Startup logs: `dsh-superagent-<profile>-<date>-<time>-<pid>.log`, where the pid belongs to the script. The newest 20 are kept. They hold the process output, so the plugin's lines from its log sink are there too (see [What dsh-superagent records, and where](#what-dsh-superagent-records-and-where)).
- Control files: `control/profiles/<profile>/`, containing the stop marker, lock and process id.

Open the URL printed in the log, then choose **Superagent** in the sidebar.

### Hourly check

Create the hourly check in the DeepSeek Harness profile you normally use, not in `superagent`. It must keep running when the agent service is down. Ask an agent in that profile to create an hourly schedule using this prompt, with the checkout path filled in:

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the newest .artifacts/dsh-superagent-superagent-*.log and the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` preserves an intentional stop. Only `stop` writes the marker; `start` clears it. `restart` writes no marker, so the check can recover a restart whose shutdown timed out.

## Settings

Setup must succeed before polling or work starts. Overview lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

1. **Sources.** Set the GitHub repository (`owner/name`) and agent CLI, for example `/home/me/.local/bin/gh-agent`. Requests normally arrive through the agent account's notifications. A new Issue or comment mentioning the account arrives on the next poll; adding a mention by editing an existing Issue body does not. Post a new comment instead. For Feishu, set the bot CLI, chats, each chat's receive-all or mentions-only mode, and whether to receive direct messages. For Telegram, enable its Source plugin, set the bot credential reference, chats (numeric chat ids with receive-all or mentions-only mode), other-chat handling and direct messages.
2. **Policy.** The two example rules can be edited or removed. Under **On each Source**, add the GitHub accounts, Feishu users and Telegram numeric user ids who may ask for work; until a list has someone, no request can become a Ticket. With Feishu, a chat can be chosen to sync the list from, at startup and on **Sync now**.
3. **Execution.** The directory root and a prepare command. To give each Ticket with a GitHub repository a checkout of it, and leave other Tickets' workspace empty:

   ```sh
   r="$DSH_SUPERAGENT_GITHUB_REPOSITORY"
   [ -n "$r" ] || exit 0
   git -C /home/me/src/widgets fetch --no-tags "https://github.com/$r.git" "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/me/src/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   A command that adds a worktree of a shared base clone should also name that clone: set **base clone** and **base branch** in the Execution settings to the clone's absolute path (for example `/home/me/src/widgets`) and the branch it tracks. The Executor then refuses a Ticket whose base is behind `origin/<branch>` with `workspace_base_stale`, or not on the base branch at exactly that commit (ahead of it, off its history, or checked out on another branch) with `base_not_reference`, instead of preparing a workspace from it; see `docs/003-execution.md`. A deployment whose command clones each repository into its own directory by name, as an organization-wide one does, sets **base clone template** instead (for example `/home/me/src/{repo}`, optionally bounded by **base clone roots**) and leaves **base clone** empty. Leave both empty to prepare exactly as the command says; the instance then logs one startup warning that the stale-base guard is inactive, since a base behind its remote keeps producing workspaces that predate the fix.

   `DSH_SUPERAGENT_GITHUB_REPOSITORY` is empty for a Telegram, Feishu or other Ticket without a GitHub repository, which happens in organization mode; in repository mode it names the watched repository. Guard it before deriving a clone path or passing it to git: without the check, a target such as `$HOME/src/${DSH_SUPERAGENT_GITHUB_REPOSITORY#*/}` collapses to `$HOME/src`, and `git clone` fails because that path already exists. A no-repository Ticket keeps its Ticket directory as the workspace; the worker's file tools are bound to that directory, so it reaches repositories through `gh` or the shell. The prepare command stays operator-configured. List personal CLIs, such as one signed in to your own account, as blocked commands.
4. **Prompts.** Set the team sections: the GitHub disclosure line, review bots, the commit author and the auto-merge condition.

### Management API

The panel uses a local HTTP API that agents can also call. `SETUP.md` uses it to save settings, and the service script reads `GET state`.

The plugin owns a per-instance capability token at `<stateDir>/management-token` (32 random bytes as base64url, mode `0600`). It creates the file atomically at startup if it is absent and never overwrites an existing token. To rotate it, delete that file and restart the instance.

Send requests to `http://127.0.0.1:<port>/orchestrator/api/` with `x-orchestrator-request: 1` and `Authorization: Bearer management-token-<token>`, the service credential: it may read every management route and no mutation. The host must be `127.0.0.1:<port>` or `localhost:<port>`. A missing, malformed or wrongly scoped credential receives the same generic 401 before route dispatch; missing origin headers or an `Origin` from another site receive 403 before any credential is checked. Mutations require a named operator credential. An operator issues, rotates and revokes credentials through `POST operator/credentials` and its `/rotate` and `/revoke` routes without restarting the instance, each credential carrying an explicit scope set (only scopes the issuer holds) and a lifetime of at most 24 hours, and each change and mutation recorded in `<stateDir>/management-audit.jsonl` and served by `GET audit`; every record carries its place in a SHA-256 chain, and the operator signs checkpoints of that trail out of band with a key the service never holds, then verifies a copy offline with `scripts/audit-verify.ts` (`docs/010`). Credentials live in process memory only, so a restart ends them and the deployment issues new ones; custody is code-level and not K-3.b (`docs/010`). Resolve the token directory with `scripts/dsh-superagent state-dir --profile <profile>`.

The panel fetches the token from `GET /orchestrator/capability`. DSH authenticates that route with the Browser Peer session cookie (`auth: 'required'`) and the response is `Cache-Control: no-store`; the panel keeps the token in memory only. See `docs/010-management-api.md` for the boundary and threat model.

API saves have the panel's permissions. They can change execution environment and setup account fields, unlike saves made through the main Session's tools.

Agents may rely on these routes and fields. The other routes in `src/app/api.ts` serve the panel and change with it.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem` and `feishuProblem`, each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` once setup resolved them; `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; `mode`, the accept mode as `{mode, revision}` with `blocked` (`observe` or `unsaved`), present only while that mode holds the instance back; `masterId`; `versions`, with the running `dsh` (`null` when it could not be read and the DSH check was skipped), prototype `commit`, database `schema` and Node version; and `capabilityDenied`, the compact disposition-independent Worker capability-denial aggregate read from one bounded record on every poll: `total`, per-tool totals (`tool`, `count`), and optional `other` for further distinct tool names past the aggregate bound of 128, so `total` equals the sum of tool counts plus `other`; per-Ticket counters are not part of state polling and carry no paths or arguments |
| `GET capacity` | The read-only per-instance capacity payload of `docs/023` (`schema: "dsh-fleet-instance-capacity/v1"`): `instance.id`, the configured instance id (`DSH_SUPERAGENT_INSTANCE`, else the `DSH_PROFILE` the instance was started with, else `null`; never a secret), `mode` (`repo` or `org`) and `target` (the watched `owner/name`, or owner, and `null` before setup resolves them); `service`, the runtime `state` (`starting`, `ready`, `paused` or `error`) and `port`; `load`, the Executor Sessions `running`, the Tickets `queued`, `maxWorkers` and `available` (`maxWorkers - running - queued`, never below zero); `paused`; `setup_problem`, `{place, code}` or `null`; `health`, the `github`, `delivery`, `relay` and `notice` entries as `starting`, `ready`, `paused`, `error` or `off` when no part claims them; and `budget`, always `{"state": "unknown", "remaining": null, "source": null}` until a provider ledger exists. It carries no token, provider key, prompt, credential or host path, and no host CPU/RAM/disk: host metrics, the lease store and dispatch are the fleet aggregate's, outside the instance (`docs/023`). Reading it needs the ordinary `inspection:read` service credential and it changes nothing |
| `GET settings` | `blocks`: `policy`, `eval` and `executor`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; `panelUrl`, this instance's loopback Web server origin; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone` or `channelIgnored` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting dsh-superagent: `restarting: true`. Refused when setup has nothing to fix |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults`, `sections`, the team sections in the order Sessions read them, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, and `skillPrefix`, which Sessions load a skill's name under. Or saves it: the new `revision` |
| `GET decisions/export` with optional `since` and `until` ISO 8601 timestamps | Streams the trust trail as JSON Lines (`application/x-ndjson`), oldest first: one Decision or Trigger disposition per line whose `at` is within the inclusive range. Every line has `schemaVersion: 2`, `type` (`decision` or `disposition`) and `at`; a Decision has `id`, `evalId`, `thread` and `triggers` (each with the Trigger's `id`, and `text`, `url` and other source fields when present), `kind`, `strength`, `policyVersion`, `reason`, `outcome`, and optional `mandate`, `audit`, `ticketId` and `dismissed`; a disposition has `triggerId`, `fanout`, optional `trigger`, `actor`, `regret` (the revert commit observed for its Ticket's pull request), and, when linked, its Decision's `outcome`, `strength` and `policyVersion`. A filtered disposition has `outcome: "filtered"` and its `filtered` reason. The consumer accepts schemaVersion 1 and 2 exports; the consumer-facing contract is in `docs/013-decision-export-contract.md` |
| `GET decisions/aggregate` | Exports the descriptive per-admission-rule aggregation as JSON (`schemaVersion: 2`, `rules` and `capabilityDenied`): every configured Policy rule in order (then any rule id retained on a Ticket but no longer configured, in id order), each with `ruleId`, `ruleName`, `accepted` Tickets and `regrets` (those with a `regret` fact on their disposition), plus the disposition-independent `capabilityDenied` Worker capability-denial counters with each Ticket's bounded counter. Contract in `docs/013-decision-export-contract.md` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `eval` | The accept mode. `paused` while it is `observe`, which creates no Ticket from an inferred candidate, naming the mode and whether the `eval` block was ever saved: a fresh deployment runs on the schema default and says so. `ready` for `off` and `auto` |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `github`, `feishu`, `telegram`, `history` | Source polling, Telegram events and Feishu history recovery |
| `sync:<source id>` | Allowed-list synchronization |

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:github`, `source:feishu`, `source:telegram`: `{"enabled": true, "config": {…}}`. GitHub's config has `repository` and `cli`, and the switches `observeIssues`, `observePulls`, `observeComments` and `observeCi`, off by default, which receive every new Issue, new pull request and comment in the repository and the default branch's CI; Feishu's has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, and `otherChats` as `"none"` or `"mentions"`; Telegram's has `tokenEnv` (a credential reference name), `chats` as `[{"chatId": "-100…", "listen": "mentions"}]` (or `"all"`), `directMessages`, `otherChats` as `"none"` or `"mentions"`, and `pollTimeoutSeconds`.
- `policy`: `{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}, "telegram": {"allowed": [{"id": "123456789", "name": "…"}], "admission": {"-100…": {"unlistedAddressed": "explicit"}}}}}`. `bots` lists the bots whose messages may become inferred candidates. An `admission` row is keyed by chat id, `other` or `direct` for Feishu and Telegram, and by `issues`, `pulls`, `comments` or `ci` for GitHub; an unset cell takes its default (see [002 Authorization](002-authorization.md)).
- `eval`: `mode`, `timeoutSeconds` and `model`. `mode` is `off`, `observe` or `auto`, and its schema default is `observe`: an instance whose `eval` block was never saved observes, creates no Ticket from an inferred candidate and reports that in the `eval` health entry rather than `ready`.
- `executor`: `model`, `maxWorkers`, `directory`, `prepare` and `blockedCommands`. The processing pause is a setting of its own, `paused`, which `POST executor/pause` sets.

Changing a repository or CLI runs the corresponding setup check first. A failed check returns 400 with details in `setup`. A successful account change, or any save while setup is pending, returns `restarting: true`. The API is temporarily unavailable while the application restarts.

```sh
state=$(scripts/dsh-superagent state-dir --profile superagent)
token=$(cat "$state/management-token")
api=http://127.0.0.1:3082/orchestrator/api
rev=$(curl -s -H "Authorization: Bearer $token" -H 'x-orchestrator-request: 1' $api/settings | jq '.sources[] | select(.id == "github") | .revision')
curl -s -X PUT -H "Authorization: Bearer $token" -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:github \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"repository\": \"acme/widgets\", \"cli\": \"$HOME/.local/bin/gh-agent\"}}, \"revision\": $rev}"
```

## Setup checks

Setup uses the DeepSeek Harness subprocess service, as worker shells do. It removes environment variables whose names contain KEY, PASSWORD, SECRET or TOKEN.

Setup verifies the GitHub repository and the agent's push access, writes the worker environment, and checks that git uses only the agent credentials for github.com. A Feishu setup failure disables only the Feishu Source.

The process environment that setup writes:

- **Command shims** in `<stateDir>/worker-bin`, first on `PATH`: `gh` runs the agent's CLI; `lark-cli` runs the bot's CLI; blocked commands fail. A shim removes its own directory from `PATH` before it runs its target.
- **git configuration** in `<stateDir>/worker-gitconfig`: replaces the operator's global and system git configuration. It selects the agent CLI as the github.com credential helper, rewrites GitHub SSH addresses to HTTPS and defines Git LFS filters. Personal git settings such as an HTTP proxy do not apply. No commit identity is set here, git never prompts for credentials, and `GH_TOKEN` and `GITHUB_TOKEN` are removed.

A file in `worker-bin` or `worker-gitconfig` that dsh-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

## Try it

From an allowed GitHub account, open an Issue or post a comment containing `@<agent login> <request>`. Within a polling interval (one minute by default), Overview should show a Ticket. The agent acknowledges the request, works in its own Session and directory, and delivers in the original conversation. For Feishu, mention the bot in a configured chat.

## Upgrade

1. Wait until no Executor is in the middle of a turn.
2. Back up `<stateDir>/orchestrator.sqlite`.
3. Run `git pull && pnpm install && pnpm build` (or `pnpm check`, which also runs the typecheck and the tests) in the checkout.
4. Run `scripts/dsh-superagent restart` and inspect its status.

A restart ends running Assignments and starts replacements with recovery notes. Team text and overridden prompt parts are retained; parts without overrides follow the new defaults. Review parts marked **Default updated** after upgrading.

A database migrated by a newer version cannot be opened by an older one. Rollback therefore requires the pre-upgrade backup. After upgrading DeepSeek Harness itself, restart the running instance so the panel loads matching artifacts.

### Upgrading DeepSeek Harness itself

`package.json` declares `engines.dsh` and `engines.node`; DSH 0.3.0 needs Node `^24.22.3 || >=26.13.1`. The plugin checks the running DSH and Node versions at startup and refuses to run outside either range with a message naming the required range and the running version.

1. **Install the new DSH beside the old one, not over it**:
   `npm install --prefix <new dsh prefix> @deepseek-ai/dsh@<version>`. A failed install leaves the running service untouched.
2. **Switch the launcher through symlinks.** The fleet keeps `~/.local/bin/dsh` pointing into the active prefix and selects Node with `~/.local/node/current`; switching is two `ln -sfn` calls and the rollback is the reverse. Keep the previous prefix until the fleet has been stable for a while.
3. **Rebuild this checkout** with the new runtime: `pnpm install --frozen-lockfile && pnpm check`. In a non-interactive shell set `CI=true`, otherwise pnpm stops before purging a changed `node_modules`.
4. **Back up every instance's database** before its restart. Use a SQLite backup (or copy the database, `-wal` and `-shm` while the service is stopped), not a plain `cp` of the database file while it runs.
5. **Restart one instance at a time** and verify after each: `readlink /proc/<pid>/exe` names the intended Node, `scripts/dsh-superagent --profile <profile> --url <url> status` reports `runtime: ready`, the panel answers, and `kv: schema` in `<stateDir>/orchestrator.sqlite` is the expected version.
6. **Leave the Source configuration alone until the database has opened once.** The pending migrations run against the still-configured `repository`/`organization`; changing it first can make legacy identity unresolvable.

Rollback: point both symlinks back, restore each database from its pre-upgrade backup, and restart the instance. A restart of the whole fleet is not needed for a rollback of one instance.

### Agent presets

The worker preset moves shell commands to the background after 5 seconds; the router preset has no shell. The reviewer preset (`dsh-superagent-reviewer`) has file reads/searches but no write, shell, jobs, web, subagents or application tools; a host guard refuses non-review calls. It is a tool-surface guard, not an OS boundary. A Session cannot load without its preset. Keep the `dsh-superagent-worker`, `dsh-superagent-worker-subagent`, `dsh-superagent-reviewer` and `dsh-superagent-router` rows in `cordis.patch.yml` while their Sessions are in use; otherwise resume fails with `agent-preset/not-found`.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| `The agent GitHub CLI is not set.` | Set the agent's CLI on the GitHub card |
| `The agent GitHub CLI was not found.` | Set the wrapper's absolute path, or a command name on `PATH` |
| `The agent GitHub CLI cannot read its account` | Sign the wrapper in with `auth login` |
| `@… cannot read …` or `@… cannot push to …` | Give the agent account write access to the repository |
| `The GitHub Source names no repository.` | Set the repository, `owner/name`, on the GitHub card |
| A Ticket fails with `… could not be prepared: … (base_unrepairable)` | The base clone's own config could not be read, or a key in it could not be removed, before anything was prepared from it. Fix the clone's `.git/config` (its mode, its owner), or remove the named key by hand with `git -C <clone> config --local --unset-all <key>`, and retry the Ticket |
| A Ticket fails with `… is behind its remote … (workspace_base_stale)` | The base clone named in the Execution settings is behind `origin/<base branch>`, and — when its message says so — carries tracked changes that stop a fast-forward, which it names (`#406`): commit, stash or `git -C <clone> checkout -- <path>` them first. Refresh it in place (`git -C <clone> fetch --prune origin <branch>` then `git -C <clone> merge --ff-only origin/<branch>`) and retry the Ticket. To stop the refusal entirely, clear the base clone setting, which is not recommended |
| A Ticket fails with `… is not a reference to prepare a workspace from … (base_not_reference)` | The base clone's `HEAD` is not exactly `origin/<base branch>`: it is ahead of it, on another branch, or detached. Nothing was prepared from it. Reset it to the reference (`git -C <clone> checkout <branch>`, then `git -C <clone> fetch --prune origin <branch>` and `git -C <clone> merge --ff-only origin/<branch>`), landing any real work it holds on a branch of its own first, and retry the Ticket; `docs/runbooks/org-runtime.md` has the details |
| A Ticket is logged as repaired before preparation (`Removed credential.helper from …`) | A turn left a `credential.*` or `http.*extraheader` key in the base clone's own config, and the Executor removed it before preparing, so the Ticket proceeds. Nothing needs doing; the line names the file and the key, never the value |
| A Ticket fails with `… cannot be used: … (base_clone_unusable)` | The base clone setting names a non-existent path or one that is not itself a Git repository: `executor.baseClone`, or `executor.baseCloneTemplate` for the Ticket's repository. Point it at the clone the prepare command adds worktrees to, or clear it to prepare without the guard |
| A Ticket fails with `The stale-base guard cannot name a base clone for this Ticket: … (base_clone_unusable)` | `executor.baseCloneTemplate` cannot name a usable clone for the Ticket's repository: its name is not one directory name, the template is not absolute, or the expansion is outside `executor.baseCloneRoots`. Fix the template or the roots, or clear both to prepare without the guard |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path, or a clone target that already exists because the command did not guard an empty `DSH_SUPERAGENT_GITHUB_REPOSITORY`; fix the command as in Settings, then retry the Ticket |
| `git does not read the github.com credential configuration dsh-superagent writes` | Install git 2.32 or later |
| A Ticket fails with `dsh-broker: host_credential_unresolved: …` | The host Git push could not read the agent CLI's GitHub credential: it is host credential wiring, not a broker refusal. The message names the CLI, the config directory it read and the CLI's own report. Keep the agent's credentials in `~/.config/gh-agent` as Accounts above shows, or set `GH_CONFIG_DIR` for the dsh-superagent process to the directory the wrapper reads; sign the agent CLI in again and restart dsh-superagent |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by dsh-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `status` exits 2 | A part reports an error, which a restart does not fix: `errors` names each part, as listed under Management API, with its detail; each part clears its own entry once it works again |
| `status` exits 3 | Setup waits: `setup` says what is missing, and the overview links to the setting that fixes it |
| `status` exits 1 | The service does not run, runs twice, does not answer, or its runtime reports an error; the output and the newest log say which |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as the operator's user to see its own message |
| The service log has no `log sink active` line | The plugin's records reach no log. The user unit appends stdout and stderr to that file, so check that the unit still names the service log, and that the profile loads this version of the bundle; `dsh-superagent: log sink unproven` in the same file means the running DSH dropped the record |
| The panel says dsh-superagent is not answering | It is restarting, or did not start because of its configuration; the DeepSeek Harness log names the cause |
| `dsh-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| `State directory … has insecure permissions` (log) | Make `stateDir` a `0700` directory owned by the service user (`chmod 700 <stateDir>`); the service never trusts or repairs a group- or world-accessible directory |
| The log says `dsh-superagent requires DSH …` or `… requires Node …` (startup preflight) | Install the named DSH or Node version within the range in `package.json`; the message names both the required range and the running version |
| The log says the plugin is incompatible with the running dsh | Install a DeepSeek Harness version within the `engines.dsh` range |
| The panel shows "Failed to load plugins" after a DeepSeek Harness upgrade | Restart the running instance |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. On GitHub, a mention added by editing an Issue's body is not received; mention the agent in a comment |
