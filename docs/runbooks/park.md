# The park

**Status:** operator runbook for the three dsh-superagent instances on this host. It records the deployment as it
is, verified command by command on 2027-01-02, not a target setup.

**Scope:** the instances, the one checkout all three run, the base clones their Tickets are prepared from, the
refresh timer, the operator credentials, and the identity each instance acts as. It does not cover installing
dsh-superagent ([SETUP.md](../../SETUP.md)), what one instance keeps and how it restarts
([org-runtime](org-runtime.md) for `superagent-federation`), or the design documents in [docs/](../).

The park is three DSH runtime instances that supervise themselves. On this host every runtime is a **systemd user
unit** started by the user manager (`loginctl enable-linger agent` is set, so the units return after a reboot
without a login). Nothing starts one from a shell script, a tmux session or a file on disk; start, stop and restart
go through `systemctl --user`, and [org-runtime](org-runtime.md#fleet-registry-and-supervision) records how the
launcher and its cron watchdog were retired on 2026-12-29.

Reading this document does not require the shell history of whoever built the park. Each section states what is
true and names the command that shows it.

## The three instances

```sh
systemctl --user list-units 'dsh-superagent*' --all --no-pager
systemctl --user show dsh-superagent-federation.service dsh-superagent-codegraph-brain.service \
  dsh-superagent-ownima.service -p Id -p Environment -p ExecStart -p MainPID
```

| Unit | Profile | `DSH_HOME` | `stateDir` | Port | Workers | GitHub identity |
| --- | --- | --- | --- | --- | --- | --- |
| `dsh-superagent-federation.service` | `superagent-federation` | `/home/agent/.dsh-superagent-federation` | `/home/agent/.dsh-superagent-federation/state` | `127.0.0.1:3084` | 3 | org `agent-federation`, `it-start` |
| `dsh-superagent-codegraph-brain.service` | `superagent-codegraph-brain` | `/home/agent/.dsh-superagent` | `/home/agent/.dsh-superagent-codegraph-brain/state` | `127.0.0.1:3082` | 2 | repo `zaebee/codegraph-brain`, `it-start` |
| `dsh-superagent-ownima.service` | `superagent-ownima` | `/home/agent/.dsh-superagent` | `/home/agent/.dsh-superagent-owner-api/state` | `127.0.0.1:3083` | 3 | org `Ownima`, `it-start` |

Where each column comes from:

- **Unit and `DSH_HOME`** — `~/.config/systemd/user/<unit>.service`; the `Environment=` line.
- **Port and `stateDir`** — `webserver.port` and `dsh-superagent.config.stateDir` in
  `<DSH_HOME>/profiles/<profile>/cordis.patch.yml`. The two `~/.dsh-superagent` profiles put their state outside
  the home: `superagent-codegraph-brain` writes `/home/agent/.dsh-superagent-codegraph-brain/state` and
  `superagent-ownima` `/home/agent/.dsh-superagent-owner-api/state`, each its own commit of the 2026-11 provisioning.
  That is allowed (`stateDir` is a path, not `<home>/state`) but it is the setting to read, not the home.
- **Workers** — `executor.maxWorkers` in the same file's live settings (`GET /orchestrator/api/settings`, below).
- **Base clone** — see [Base clones](#base-clones-the-clone-each-repository-is-prepared-from).

The ports are this host's; nothing else listens on them:

```sh
ss -ltnp | grep -E ':(3082|3083|3084)\b'
```

Each line names the PID of that unit's `MainPID`. Do not infer a port from a profile name: read `webserver.port`.

### Home and state are not the same directory

`DSH_HOME` holds the profile (`profiles/<profile>/`), the DSH credential store (`.credentials.yaml`), the sessions
and, for the federation instance, `/home/agent/.dsh-superagent-federation/runtime.env`. `stateDir` holds what the
plugin owns: `orchestrator.sqlite`, `management-token`, `bootstrap-credential`, `work/` and the broker filesystem.
Two instances never share either: one runtime owns exactly one state and one broker image.

### What each unit sets

The unit files, not the profile, decide the process. Each of the three:

| Setting | Value | Why it is there |
| --- | --- | --- |
| `WorkingDirectory` | `/home/agent/src/dsh-superagent` | the one checkout (below) |
| `Environment=DSH_HOME=…` | per unit, as tabled | so the start never depends on an inherited home; this is exactly what the 2026-12-24 incident lost (see the [last section](#why-the-start-lines-below-look-the-way-they-do)) |
| `Environment=PATH=…` | `/home/agent/.local/node/v26.15.1/bin:…` | a pinned Node, because the runtime needs `^24.22.3 \|\| >=26.13.1` |
| `ExecStart` | `/home/agent/.local/dsh-0.4.0-rc.2/node_modules/.bin/dsh --profile <profile> --no-open` | from the drop-in, below |
| `Restart=on-failure`, `RestartSec=5` | | a killed runtime comes back by itself |
| `UMask=0077` | | state files are private by default |
| `StandardOutput`/`StandardError` | `append:` a log file | see [Logs](#logs) |

The two `~/.dsh-superagent` units additionally set `TMPDIR=/home/agent/tmp`; the federation unit does not, so
`/tmp` stays its temporary directory. Only the federation unit sets
`EnvironmentFile=/home/agent/.dsh-superagent-federation/runtime.env` and opens with an `ExecStartPre` that refuses
to start unless `state/broker-fs` is mounted:

```sh
grep -H '^Environment' ~/.config/systemd/user/dsh-superagent-*.service
```

`runtime.env` holds one variable, `GH_TOKEN` (the `it-start` token the parking lot's `gh` wrapper delegates to). Read
it without printing the secret:

```sh
cut -d= -f1 ~/.dsh-superagent-federation/runtime.env            # GH_TOKEN
```

## One checkout, three processes

All three units run dsh-superagent from **one** checkout, `/home/agent/src/dsh-superagent`, on one commit, through
the plugin's built `lib/` directory. Their profiles link to it rather than to a copy:

```sh
readlink ~/.dsh-superagent-federation/profiles/superagent-federation/node_modules/dsh-superagent
readlink ~/.dsh-superagent/profiles/superagent-codegraph-brain/node_modules/dsh-superagent
readlink ~/.dsh-superagent/profiles/superagent-ownima/node_modules/dsh-superagent
```

All three print `/home/agent/src/dsh-superagent`, and `jq '.dependencies["dsh-superagent"]'` in each profile's
`package.json` reads `"link:/home/agent/src/dsh-superagent"`.

How a unit reaches it:

1. The unit file's own `ExecStart` is `/home/agent/.local/bin/dsh`.
2. A drop-in per unit, `10-dsh-0.4.conf`, empties `ExecStart=` and replaces it with
   `/home/agent/.local/dsh-0.4.0-rc.2/node_modules/.bin/dsh --profile <profile> --no-open`, and repeats
   `WorkingDirectory` for the two units whose home is shared. **The drop-in wins**: its `ExecStart=` with no value
   resets the unit's own line before its replacement is set. A drop-in's `Environment=` is **additive**: it adds
   variables and overrides the ones it names, and the unit's other entries stay. That is why
   `dsh-superagent-codegraph-brain.service.d/10-dsh-0.4.conf` can repeat `DSH_HOME` while the unit keeps its `PATH`
   and `TMPDIR`, and why `dsh-superagent-federation.service.d/10-dsh-0.4.conf` states no environment at all and
   inherits the unit's `DSH_HOME=/home/agent/.dsh-superagent-federation`. Read the merged value from systemd:

   ```sh
   systemctl --user show dsh-superagent-federation.service -p Environment --value
   # DSH_HOME=/home/agent/.dsh-superagent-federation PATH=/home/agent/.local/node/v26.15.1/bin:/usr/local/bin:/usr/bin:/bin
   tr '\0' '\n' < /proc/$(systemctl --user show -p MainPID --value dsh-superagent-federation.service)/environ | grep DSH_HOME
   ```

```sh
systemctl --user cat dsh-superagent-federation.service      # the unit and both drop-ins, in the order systemd applies them
systemctl --user show dsh-superagent-federation.service -p ExecStart -p Environment -p WorkingDirectory
```

The second command's `ExecStart` is the fact; the first shows where it came from. The profile's DSH bundles are the
profile's own (`package.json`, `dsh.profile.bundles`) — `@deepseek-ai/dsh-base`, `@deepseek-ai/dsh-web-app`,
`dsh-superagent`, plus `@agent-federation/agent-board` and `@agent-federation/cost-meter` for the federation profile
only, linked from `/home/agent/src/dsh-plugins`.

The DSH a unit runs is `/home/agent/.local/dsh-0.4.0-rc.2` (the drop-in's `ExecStart`), and the plugin it loads is
the checkout's build — a checkout on `main` with a current `lib/`. There is no per-instance build: build once,
then restart. State of both at the time of writing:

```sh
git -C /home/agent/src/dsh-superagent log -1 --format='%h %ad %s' --date=iso
stat -c '%y' /home/agent/src/dsh-superagent/lib/index.js
```

### What a deploy means here

One checkout and one `lib/` serve three processes, so:

- **One pull builds for everyone.** The deploy is: land the change on `main`, then in the checkout
  `git -C /home/agent/src/dsh-superagent fetch --prune origin main && git -C /home/agent/src/dsh-superagent merge --ff-only origin/main`,
  then `pnpm install --frozen-lockfile && pnpm build`. The build must finish before any restart: a restart in the
  middle of a build loads a half-written `lib/`.
- **Three restarts, in the order that fails loudest first.** Restart `dsh-superagent-federation.service` first:
  it is the instance that takes the organization's GitHub traffic, and its log is the one an operator reads. Follow
  it with `dsh-superagent-codegraph-brain.service` and `dsh-superagent-ownima.service` after the first is `active`
  and its `/orchestrator/api/state` answers `200` (see [Health](#health)). Nothing orders the three automatically;
  they share no lock and no state, only the code.
- **There is no rollback selector.** Rolling back is a second deploy: `git -C … checkout <previous-commit>` (or a
  reset to it), `pnpm build`, restart the three. The drop-in `10-dsh-0.4.conf` names the DSH installation, not the
  plugin commit; it does not change per deploy.
- **The restart is itself a deploy event for credentials** — see [Operator credentials](#operator-credentials).

Start them together, deliberately, when the change touches all three:

```sh
for u in dsh-superagent-federation dsh-superagent-codegraph-brain dsh-superagent-ownima; do systemctl --user restart "$u"; done
```

Read `Restart safety` and `Losing the state-lock race` in [org-runtime](org-runtime.md) before restarting the
federation unit by hand: a restart inside the 30 s stale-lock window fails closed, on purpose, and retries by itself.

## Base clones: the clone each repository is prepared from

Each Ticket's workspace is a `git worktree` of a **base clone** under `/home/agent/src`, one clone per repository
name. The prepare command writes it:

```sh
curl -sS -H "Authorization: Bearer management-token-$(cat <stateDir>/management-token)" \
  -H 'x-orchestrator-request: 1' -H "Host: 127.0.0.1:<port>" \
  "http://127.0.0.1:<port>/orchestrator/api/settings" | jq '.blocks.executor.value.prepare'
```

The federation instance's command (`r` is the Ticket repository, `owner/name`):

```sh
r="$DSH_SUPERAGENT_GITHUB_REPOSITORY"
if [ -n "$r" ]; then
  d="$HOME/src/${r#*/}"
  mkdir -p "$HOME/src"
  if [ ! -d "$d/.git" ]; then
    exec 9>"$d.lock"; flock 9
    [ -d "$d/.git" ] || git clone "https://github.com/$r" "$d"
    flock -u 9
  fi
  [ -d "$d/.git" ] || { echo "cannot clone $r" >&2; exit 1; }
  git -C "$d" fetch -q origin main || echo "fetch failed; using the clone's existing origin/main" >&2
  git -C "$d" worktree add "$DSH_SUPERAGENT_DIR" -b "agent/$DSH_SUPERAGENT_NAME" origin/main
fi
```

| Instance | The clone its Tickets come from |
| --- | --- |
| `superagent-federation` | `/home/agent/src/<name>` — the repository the Ticket belongs to, without its owner: a Ticket in `agent-federation/dsh-superagent-prototype` is prepared from `/home/agent/src/dsh-superagent-prototype` |
| `superagent-codegraph-brain` | `/home/agent/src/codegraph-brain` |
| `superagent-ownima` | `/home/agent/src/owner-api` — the prepare command names this path literally, so every Ticket that instance launches uses it, whichever repository it came from |

The federation instance's settings are the guard's, not only the command's:

| Setting | Value |
| --- | --- |
| `executor.baseClone` | empty |
| `executor.baseCloneTemplate` | `/home/agent/src/{repo}` |
| `executor.baseCloneRoots` | `/home/agent/src` |
| `executor.baseBranch` | `main` |

`baseClone` stays empty because the instance serves every repository on the organization: one clone would be exactly
one repository's. The template expands `{repo}` to the Ticket repository's name without its owner, and the expansion
must stay inside the one root. The two `~/.dsh-superagent` instances leave `baseClone`, `baseCloneTemplate` and
`baseCloneRoots` empty, so **their guard is off**; each still starts from its one clone, and the runtime logs one
warning per start:

```sh
grep -h "stale-base guard" ~/.dsh-superagent-federation/logs/runtime.log ~/.dsh-superagent/logs/runtime-*.log | tail -3
```

The federation instance's line names the template and the root and says what it covers; the other two say the guard
"is inactive because neither executor.baseClone nor executor.baseCloneTemplate is set".

### The rule: `main`, exactly at `origin/main`, no local Git configuration

The guard compares the clone's `HEAD` with `refs/remotes/origin/main` **before** the prepare command runs
(`src/executor/base.ts`, `src/executor/dsh.ts`) and refuses the Ticket with, in order of what it finds:

| What the clone is | Reason on the Ticket | What fixes it |
| --- | --- | --- |
| behind `origin/main` | `workspace_base_stale` | fetch, `merge --ff-only` |
| ahead of it, off its history, or on another branch | `base_not_reference` | land the extra commits on a branch, then check out `main` and reset/merge |
| not a Git repository, or a template expansion outside the roots | `base_clone_unusable` | fix the path or the settings |
| detached, exactly at `origin/main` | — prepared | nothing |

The guard never fetches: it compares what the last refresh left in the clone. The refusal is right, and the routine
fix is one fast-forward — which is what the timer below automates.

**No local Git configuration that a Worker could act on.** The guard above does not read a repository's own
`.git/config`; a separate check does. A prepared worktree inherits the base clone's *common* config, so a
`credential.helper` or `http.<url>.extraheader` left in the clone's local config would reach every Worker that runs
`git` there. After the prepare command, `verifyDirectory` (`src/infra/environment.ts`) reads the new worktree's
`credential.*` and `http.*extraheader` keys with `git config --show-scope --show-origin` and **fails the Ticket** if a
`local` (or `worktree`) scope sets any of them, naming each key with the file that sets it
(`.../src/<repo>/.git/config: credential.helper`) and never its value. In a linked worktree that is the base clone's
config, which is the file to edit: `git -C /home/agent/src/<repo> config --local --unset <key>`. The two safeguards
behind it:

- the deployment's own GitHub token never lives inside a clone: it is in `runtime.env` and in
  `~/.config/git/refresh-base-clones.gitconfig`, and neither is read by a Worker, whose git runs with
  `GIT_CONFIG_GLOBAL=<stateDir>/worker-gitconfig`;
- that `worker-gitconfig` clears the credential helpers and sets `user.useConfigOnly = true`, so a Worker's commit
  identity comes from the prompt, not from a clone.

Read a clone's local section, which should hold only what cloning creates (`core.*`, `remote.origin.*`,
`branch.main.*`):

```sh
git -C /home/agent/src/<repo> config --local --list | grep -vE '^(core\.|remote\.|branch\.)'
```

On this host it currently also prints `user.name=it-start` and `user.email=199481349+it-start@users.noreply.github.com`
in seven clones — `agent-loop`, `codegraph-brain`, `contract-builder`, `dsh-superagent-prototype`, `owner-api`,
`trust-aware-agent-gateway`, `uia`. A local `credential.helper` or `http.*extraheader` is what
`verifyDirectory` refuses; an identity key is not, so it passes. Its provenance is not recorded on the host, so it
is observed here rather than explained.

### Refresh: the timer

```sh
systemctl --user list-timers 'dsh-base-clones-refresh.timer' --all --no-pager
systemctl --user cat dsh-base-clones-refresh.service dsh-base-clones-refresh.timer
journalctl --user -u dsh-base-clones-refresh.service --since '1 hour ago' --no-pager | tail -20
```

| | |
| --- | --- |
| Timer | `dsh-base-clones-refresh.timer`: `OnBootSec=5min`, then `OnUnitActiveSec=10min`, `AccuracySec=30s` |
| Job | `dsh-base-clones-refresh.service` (oneshot) runs `/home/agent/.dsh-superagent/bin/refresh-base-clones.sh` |
| Exception | the script skips `dsh-superagent` — the checkout is deploy-managed, so it moves only when a deploy moves it |
| Scope | every directory under `/home/agent/src` that has a `.git`; fetches `origin`, then fast-forwards **only** a clean clone sitting on `main`. A clone on another branch is fetched and left; a dirty one is skipped |

The service's drop-in `10-token.conf` supplies the two things a private clone needs, and without them the refresh
fails silently — a fetch that cannot authenticate leaves the clone where it was, which is exactly the stale base the
guard then refuses:

| Setting | Value | Why |
| --- | --- | --- |
| `EnvironmentFile` | `/home/agent/.dsh-superagent-federation/runtime.env` | holds `GH_TOKEN` — the token every private repository's fetch authenticates with |
| `GIT_CONFIG_GLOBAL` | `/home/agent/.config/git/refresh-base-clones.gitconfig` | the *whole* global git config for this job: `credential.https://github.com.helper = !/usr/bin/gh auth git-credential` |

Both are needed, and each closes one half of the failure:

- **the token** — the helper in that gitconfig is the *system* `gh` credential helper (`!/usr/bin/gh auth
  git-credential`), and `/usr/bin/gh` is not signed in here (`gh auth status` → `You are not logged into any GitHub
  hosts`); it finds its credential only in `GH_TOKEN`. Private clones are unreadable without it: a fetch of a private
  repository with no credential stops at `could not read Username for 'https://github.com'`, which is a clone that
  silently ages;
- **the `GIT_CONFIG_GLOBAL`** — without it the job would read the operator's `~/.gitconfig`, whose helper is the
  signed-in `gh-agent` wrapper. Same user, different file: the knob makes which helper runs a property of the unit
  instead of of the operator's home directory.

The token itself only has to read the repositories: a public clone fetches without any credential (verified against
`agent-federation/dsh-superagent-prototype` with `GIT_CONFIG_GLOBAL=/dev/null`), and only the private ones depend on
`GH_TOKEN` being able to read them. A token that has expired or lost access therefore ages the private clones
silently while the public ones keep moving.

Reproduce the refresh by hand (this is the same job systemd runs, so it exercises the drop-in too):

```sh
systemctl --user start dsh-base-clones-refresh.service
journalctl --user -u dsh-base-clones-refresh.service --since '2 min ago' --no-pager | grep refresh-base-clones
```

A line per clone: `current (<sha>)`, `<old> -> <new>`, `on <branch>, fetched only`, `tracked changes, skipped (<paths>)`,
`not a fast-forward, left as <sha>`, `fetch failed`, or `dsh-superagent: deploy-managed, skipped`.

A **`tracked changes, skipped`** line names the changed paths — the first three, then `… and N more` — so the clone that
is stuck says which file to clean without a `git status` in it (`#406`): commit, stash or `git checkout -- <path>` them,
and the next run fast-forwards. A Ticket prepared from that clone meanwhile fails with `workspace_base_stale`, whose
message names the same paths in the same words.

A **`not a fast-forward`** line matters to the federation instance: the clone has commits of its own on `main`, so it
is not the reference, and the guard refuses the next Ticket prepared from it with `base_not_reference` rather than
hand its Worker unlanded work. That is the refresh doing its job — it never resets or merges — and the fix is a
human one: land the commits on a branch of their own if they are real work, then reset the clone to `origin/main`.

To read a clone's standing directly:

```sh
git -C /home/agent/src/<repo> rev-parse --abbrev-ref HEAD
git -C /home/agent/src/<repo> rev-parse --short HEAD refs/remotes/origin/main
```

## Operator credentials

Every instance provisions one **operator** credential from a file, and every other operator credential is minted
from it. The two lifetimes are compiled into the plugin (`src/app/token.ts`), not settings:

| | Value | Where |
| --- | --- | --- |
| Default lifetime of any operator credential with no stated expiry | `60 * 60 * 1000` — **one hour** | `DEFAULT_OPERATOR_TTL_MS`, `src/app/token.ts:225` |
| Longest lifetime `POST operator/credentials` will issue | `24 * 60 * 60 * 1000` — **24 hours** | `MAX_OPERATOR_TTL_MS`, `src/app/token.ts:220`; refused in `checkedCall` (`token.ts:311`) and in the audit lifecycle (`audit.ts:700`) |
| Lifetime of the adopted bootstrap credential | one hour from the start, because `bootstrap` takes no expiry | `ManagementPrincipals.adopt`, `src/app/token.ts:391` |
| Lifetime the park's mint uses | 24 hours (`"ttl_ms":86400000`) | `mint-operator-credential.sh` |

Both bounds are enforced by the live instance, not only by the source (this was run against `:3084` with its
bootstrap credential; neither request issued anything):

```sh
H=/home/agent/.dsh-superagent-federation
S=$(cat "$H/state/bootstrap-credential")
curl -sS -X POST -H "Authorization: Bearer management-bootstrap-$S" \
  -H 'x-orchestrator-principal: operator' -H 'x-orchestrator-request: 1' \
  -H 'Origin: http://127.0.0.1:3084' -H 'Content-Type: application/json' \
  -d '{"operator_id":"zaebee","credential_id":"probe","scopes":["inspection:read"],"ttl_ms":86400001}' \
  "http://127.0.0.1:3084/orchestrator/api/operator/credentials"
# {"error":"An operator credential may live at most 86400000 ms"}          HTTP 400
# with "ttl_ms":0
# {"error":"An operator credential must expire in the future"}             HTTP 400
```

The service token (`management-token-…`) is not admitted on this route at all: `403 {"error":"Operator credential
required","code":"operatorRequired"}`. An operator request needs `x-orchestrator-principal: operator`, and the
bootstrap needs `management-bootstrap-` prefixed to the file's text.

### Where the credentials are

| | |
| --- | --- |
| Bootstrap secret | `<stateDir>/bootstrap-credential` (`0600`, 43 characters), named by the profile's `bootstrap.credentialFile` |
| Minted credential | `/home/agent/.config/agent-federation/operator-credential` for the federation instance, `…-codegraph` and `…-ownima` for the others (`0600`, one line, the full `management-operator-…` string) |
| Which minted credential is current | `<stateDir>/operator-credential.id`, the credential id; `<stateDir>/operator-credential.id.previous` keeps the preceding one |
| What the instance holds | in process memory only — a restart empties it except for the bootstrap, which it re-adopts. `GET /orchestrator/api/operator/credentials` lists them with `active`, `revoked` or `expired` and their `expiresAt` |

The files under `/home/agent/.config/agent-federation/` are readable only by the service user, and the secret itself
must never be pasted into an Issue, a comment or this document. To present one:

```sh
C=$(cat ~/.config/agent-federation/operator-credential)
curl -sS -H "Authorization: Bearer $C" -H 'x-orchestrator-principal: operator' \
  -H 'x-orchestrator-request: 1' -H 'Origin: http://127.0.0.1:3084' \
  -H 'Host: 127.0.0.1:3084' http://127.0.0.1:3084/orchestrator/api/operator/credentials | jq '.credentials[-1]'
```

### The mint unit

Each runtime unit has a companion oneshot that runs **after each start**, 20 seconds in, and mints. The
`After=` in the oneshot orders it behind the runtime, and the `Wants=` in the runtime's drop-in
`20-operator-credential.conf` is what starts it with the unit; without that `Wants=` the oneshot would exist and never
run, because nothing enables it on a timer:

```sh
systemctl --user list-units 'dsh-operator-credential*' --all --no-pager
systemctl --user cat dsh-operator-credential.service          # after the drop-in 20-operator-credential.conf that Wants it
tail -20 ~/.dsh-superagent/logs/operator-credential.log
```

| Unit | Instance | Runs |
| --- | --- | --- |
| `dsh-operator-credential.service` | federation, `:3084` | `mint-operator-credential.sh /home/agent/.dsh-superagent-federation/state 3084 <profile>/cordis.patch.yml /home/agent/.config/agent-federation/operator-credential` |
| `dsh-operator-credential-codegraph.service` | codegraph-brain, `:3082` | same script, `/home/agent/.dsh-superagent-codegraph-brain/state`, `:3082`, `…-codegraph` |
| `dsh-operator-credential-ownima.service` | ownima, `:3083` | same script, `/home/agent/.dsh-superagent-owner-api/state`, `:3083`, `…-ownima` |

The script (`/home/agent/.local/bin/mint-operator-credential.sh`) waits for `/orchestrator/api/state` to answer,
reads the bootstrap operator from the profile's `bootstrap:` block (`zaebee` in all three), and issues
`loop-<UTC timestamp>` with `tickets:write`, `executor:write`, `inspection:read`, `diagnostics:read` and
`ttl_ms: 86400000`. It then **retires the credential the previous mint issued** — which is why the log shows two
lines per start, `issued …` and `retired …`:

```text
mint-operator-credential[3084]: issued loop-20270101T234248 for zaebee, expires 1798933368467
2027-01-01T23:42:48Z mint-operator-credential[3084]: retired loop-20270101T233809
```

The retirement is the bootstrap's job, not the minted credential's: the minted one holds four scopes and may not
mint or revoke itself. The audit log records both halves (`credential.issue applied`, `credential.revoke applied`)
with the credential ids and never their secrets.

### The closed-hour limiter, and its consequence

Adopting the bootstrap at every start gives the instance exactly one hour of operator access per start. The mint
only runs **after a start**, so a person administering the instance more than one hour after it started:

- finds every operator route answering `{"error":"Unauthorized"}` — the bootstrap has expired and the minted one
  was revoked when the mint replaced it or never existed — and
- can restore access only by restarting the instance inside the window and letting the mint run, or by restarting
  and presenting the bootstrap by hand within the hour.

The park does not work around that; #387 owns it. What an operator can do meanwhile is check before relying on
access (`GET /orchestrator/api/operator/credentials` with the service token, above) and treat "restart, then mint"
as the recovery.

## Identity

### GitHub account

| | |
| --- | --- |
| CLI | `/home/agent/.local/bin/gh-agent` — the wrapper the profiles' `github.cli` names, signed in as `it-start` |
| Polling | the federation instance polls the organization `agent-federation` every 60 s and follows issues, PRs and comments; the others poll their one repository/org every 180 s and 300 s and follow neither |
| Webhooks | federation only: `127.0.0.1:8137`, `/github/webhook`, App `6377975`, installation `196955444`; the other two have `webhooks.enabled: false` |
| Allowed senders | the Policy's admission table, not the Source: `agent-federation-superlead`, `it-start`, `zaebee` for the federation instance (see [002](../002-authorization.md)) |

Polling stays the source of truth; the webhook only wakes intake early, so a dropped delivery delays processing
instead of losing it.

### Which account authors commits

Workers commit as `it-start` with `199481349+it-start@users.noreply.github.com`
(`DSH_SUPERAGENT_GITHUB_ACCOUNT` and `DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL` in each Ticket's execution environment,
from the Source's own deployment facts), and push through `gh-agent`. The runtime supplies no git identity of its
own: a Worker sets the one its Delivery requirements name when it commits, and a local `user.name` in a base clone
only matters when a command commits there by hand, outside a Ticket.

### A repository belongs to one instance

Three instances are three Sources, and the repository behind a Ticket decides two things at once: which instance
polls and answers for it, and which base clone it is compared against. A repository may therefore be watched by
one instance only:

- the federation instance watches the whole `agent-federation` organization, so **no other instance may watch a
  repository under `agent-federation`**: `superagent-codegraph-brain` watches `zaebee/codegraph-brain` and
  `superagent-ownima` the organization `Ownima`, and neither overlaps it today.
- the expansion of `{repo}` makes the last path segment alone name the clone, so two organizations with a
  repository of the same name would share `/home/agent/src/<name>` and silently compare one against the other's
  `origin/main`. The startup notice names what the template covers; keep the repositories of the watched
  organizations distinct in name.

The federation instance's excluded list is empty and its allow-list (`github.repositories`) is empty too: in
organization mode an empty allow-list watches every repository the App installation covers, which is why the
template, not a list, is what bounds the clones.

Check the three Sources side by side, not from memory:

```sh
for pair in "$HOME/.dsh-superagent-federation/state 3084" "$HOME/.dsh-superagent-codegraph-brain/state 3082" \
            "$HOME/.dsh-superagent-owner-api/state 3083"; do
  set -- $pair
  curl -sS -H "Authorization: Bearer management-token-$(cat "$1/management-token")" -H 'x-orchestrator-request: 1' \
    -H "Host: 127.0.0.1:$2" "http://127.0.0.1:$2/orchestrator/api/settings" \
    | jq -c --arg p "$2" '{port:$p, github:(.sources[]|select(.id=="github")|.value.config|{repository,organization,repositories,excludedRepositories})}'
done
```

It prints, today: `{"port":"3084","github":{"repository":"","organization":"agent-federation","repositories":[],"excludedRepositories":[]}}`,
`{"port":"3082",…"repository":"zaebee/codegraph-brain","organization":""…}` and
`{"port":"3083",…"organization":"Ownima","excludedRepositories":[{"repository":"Ownima/owner-web"},…],"repository":""…}`.

## Health

```sh
for u in dsh-superagent-federation dsh-superagent-codegraph-brain dsh-superagent-ownima; do
  printf '%s: ' "$u"; systemctl --user is-active "$u"
done
systemctl --user show -p MainPID --value dsh-superagent-federation.service
```

`active` alone is not readiness: since #332 a runtime that lost the state-lock race exits non-zero and
`systemctl --user status` shows `activating (auto-restart)`, never `active` with no orchestrator. The invariant an
operator checks is the management API answering `200` — the HTTP code each line prints is the fact, and `000` is no
answer at all:

```sh
for pair in "$HOME/.dsh-superagent-federation/state 3084" "$HOME/.dsh-superagent-codegraph-brain/state 3082" "$HOME/.dsh-superagent-owner-api/state 3083"; do
  set -- $pair
  printf '%s: ' "$2"
  curl -s -o /dev/null -w '%{http_code} ' -H "Authorization: Bearer management-token-$(cat "$1/management-token")" \
    -H 'x-orchestrator-request: 1' -H "Host: 127.0.0.1:$2" "http://127.0.0.1:$2/orchestrator/api/state"
done
```

`200` is healthy; `401`/`403` is a credential problem (or a missing header) a restart does not fix; `404` or no
answer is the degraded start the probe `/home/agent/.dsh-superagent/bin/health-probe.sh` exists for (it waits out
the 30 s stale-lock window and restarts the unit; `--dry-run` reports only). **That probe is not scheduled on this
host:** `dsh-superagent-health.timer` is installed but `disabled` and `inactive` (last run 2026-12-29 12:59;
`systemctl --user is-enabled dsh-superagent-health.timer`), and its script is written for the federation instance's
directory layout. Nothing restarts a degraded unit today; the probe above, run by hand, is the check.

The fleet relay (`fleet-relay.service`, `:8450`) reads each instance with its `management-token` and reports one row
each; [org-runtime](org-runtime.md#health) has the fleet view.

## Logs

| Instance | Log |
| --- | --- |
| federation | `/home/agent/.dsh-superagent-federation/logs/runtime.log` |
| codegraph-brain | `/home/agent/.dsh-superagent/logs/runtime-codegraph-brain.log` |
| ownima | `/home/agent/.dsh-superagent/logs/runtime-ownima.log` |
| every mint | `/home/agent/.dsh-superagent/logs/operator-credential.log` (all three, appended) |
| the refresh job | the journal: `journalctl --user -u dsh-base-clones-refresh.service` |

The unit appends both stdout and stderr; DSH's own startup lines stay in the journal
(`journalctl --user -u <unit>`), and the same `journalctl` shows a unit's `Starting`/`Stopped` lines, which the log
does not have. The plugin's lines are written by its own log sink, and one line per start proves the sink works:

```sh
grep -c "log sink active" /home/agent/.dsh-superagent-federation/logs/runtime.log
```

## What this document verified, and what it does not claim

Every fact above was read from the host on 2027-01-02 with the command shown beside it, or from the source file it
names. Deliberately observed but not explained: the local commit identity in the seven base clones above is present,
and nothing on the host records why it was added.

The incident is not restated as current behaviour: nothing on this host reproduces
`dsh: profile "superagent-c3-dev" does not exist` today, because neither the profile nor the launcher that lost its
home exists. One oddity was seen and is not reproduced here: a few consecutive start lines in
`/home/agent/.dsh-superagent-federation/logs/runtime.log` name another instance's state directory (owner-api's
scratch root in the federation log). It changes the wording of a readiness line, not what the instance does.

## Why the start lines look the way they do

Before 2026-12-29 the park was started by a launcher and a monitor, and the launcher exported
`DSH_HOME=$HOME/.dsh-superagent` while the monitor inferred the home from the launcher instead of from an instance
registry. On 2026-12-24 that made every restart of `superagent-c3-dev` fail with
`dsh: profile "superagent-c3-dev" does not exist`, with the profile present under `/home/agent/.dsh-c3`. The
profiles were then deleted — nothing lives under `~/.dsh-c3` now, and where `superagent-federation`,
`superagent-codegraph-brain` and `superagent-ownima` live is a fresh set of three.

Today's shape makes the failure unreachable rather than reported: each unit states its own `Environment=DSH_HOME`, no
process derives it from another, and `superagent-c3-dev` does not exist. That is why `~/.superagent/instances.tsv` is
read by nothing that starts a runtime. `~/.superagent/systemd-managed.txt` names the three profiles and is a record,
not a switch.
