# The agent-federation org runtime

**Status:** operator runbook for the deployment on this host. It records what runs today, not a
target setup.

**Scope:** the DSH runtime, its state, GitHub source, model provider, restart behaviour, sandbox flag
and fleet row. It does not cover installing dsh-superagent ([SETUP.md](../../SETUP.md)) or the
design documents in [docs/](../).

This is the deployment that runs dsh-superagent for the whole `agent-federation` organization on
the host `zaebian`. Since 2026-12-28 it is **one** runtime: one DSH profile, one home, one state
directory, one broker filesystem and one set of service binaries. It replaced the split pair
`superagent-agent-federation` (a `contract-builder` runtime whose state was borrowed) and
`superagent-c3-dev` (whose broker was borrowed from another runtime). Never point this profile at
another runtime's `stateDir`: one runtime owns exactly one state and one broker image.

Read this before restarting the service, changing a webhook or touching `state/`.

## Identity

| | |
| --- | --- |
| DSH profile | `superagent-federation`, in `~/.dsh-superagent-federation/profiles/superagent-federation/` |
| DSH home | `~/.dsh-superagent-federation` (`DSH_HOME`; `stateDir` is `<home>/state`) |
| systemd user unit | `dsh-superagent-federation.service` |
| Service command | `dsh --profile superagent-federation --no-open`, started by the unit |
| Web and API port | `127.0.0.1:3084` |
| Fleet panel | `http://100.90.123.73:8445/` (Caddy, `bind` on the tailnet address) |
| Log | `~/.dsh-superagent-federation/logs/runtime.log` (the unit appends both stdout and stderr there). Its plugin lines are written by the plugin's own log sink (#319, `src/infra/log-sink.ts`), because DSH's `ctx.logger` has no console sink; the startup self-check `grep "log sink active" …/runtime.log` proves they arrive. [006](../006-deployment.md#what-dsh-superagent-records-and-where) has the rest |
| Checkout | `/home/agent/src/dsh-superagent` (the unit's `WorkingDirectory`); today at `a351744`, DSH `0.3.0-rc.4`, Node `26.15.1` |

The unit sets `DSH_HOME`, a pinned Node `PATH` and `EnvironmentFile=~/.dsh-superagent-federation/runtime.env`
(which holds the agent's `GH_TOKEN`), and opens with an `ExecStartPre` that refuses to start unless
`state/broker-fs` is a mountpoint.

## State

Everything the runtime remembers lives under `~/.dsh-superagent-federation/state/` (mode `0700`; the
unit sets `UMask=0077`). Back it up before an upgrade.

| Path | What it is |
| --- | --- |
| `orchestrator.sqlite` | Threads, Triggers, Tickets, Decisions, settings versions. Checkpointed backups sit beside it as `orchestrator.sqlite.bak-pre-*`; they are kept by hand, not by the runtime |
| `broker-fs.img` | This runtime's own 1664 MiB ext4 broker filesystem (mounted at `state/broker-fs` as ext4). The sandbox checks `statfs.blocks * bsize` against `sandbox.brokerFsBytes` (`1678770176`) and refuses a mismatch beyond one block |
| `broker-fs/` | The mount point of `broker-fs.img`; only a mountpoint while the image is mounted |
| `bin/dsh-bootstrap` | Worker bootstrap baked into the broker; `sha256 4adc5d5c…367f6`, checked by the profile's `bootstrapDigest` |
| `bin/dsh-peer-helper` | Host-only broker helper; `sha256 87703cc8…a5a553` |
| `bin/dsh-git-gate` | Host-only git gate; `sha256 952fb2a3…0c5407` |
| `credentials/freshness-watermark.json` | The signed authorization watermark (see [Restart safety](#restart-safety)) |
| `credentials/freshness-watermark.key` | The 32-byte HMAC key that signs that watermark; both are `0600` |
| `management-token` | The service credential the fleet relay and launcher present to the management API |
| `bootstrap-credential` | The operator credential: the 43-character secret the profile's `bootstrap.credentialFile` names. The management API admits it as `management-bootstrap-<secret>`, and only together with `x-orchestrator-principal: operator`; without that header it is refused `401`, and the service token is read-only either way. The runtime adopts it at startup and the log line `dsh-superagent operator: paste the 43-character secret from …` names it, so an operator can find it after a restart |
| `work/` | One directory per Ticket; the Executor Session works in it |
| `sandbox/`, `worker-bin/`, `worker-gitconfig` | Per-Assignment sandbox and per-worker shell material, regenerated as needed |

Check the three digests with `sha256sum state/bin/*`. A `bootstrapDigest` mismatch stops the runtime
from starting; replace the file with the build from `scripts/bootstrap/build.sh` rather than editing it.

## GitHub source

| | |
| --- | --- |
| Scope | Organization mode: `organization: agent-federation`, `repository` empty |
| Repository list | Empty: every repository the App installation covers is watched. The Executor clones or reuses `~/src/<repo>` per repository |
| CLI | `/home/agent/.local/bin/gh-agent` (signed in as `it-start`) |
| Polling | Every 60 s for new issues, PRs and comments |
| Labels | `ready-for-agent` and `agent-ready`, matched exactly. With the filter on, an Issue or PR that does not mention the agent is ingested only when it carries one of them; one that does mention the agent is ingested anyway |
| Webhooks | Enabled on the App installation: ingress `127.0.0.1:8137`, path `/github/webhook`, GitHub App `6377975`, installation `196955444` |
| Public route | `https://fleet.zae.life/github/webhook`, reverse-proxied to `127.0.0.1:8137` by the root Caddy (via the Docker-bridge forwarder on `:8137`). A POST without a valid signature answers `401 {"reason":"badSignature"}` |
| Allowed senders | `zaebee`, `it-start`, `agent-federation-superlead` |

The webhook is wake-only: it starts an intake pass early, and polling remains the source of truth, so a
dropped delivery delays processing instead of losing it. A change to `port`, `path` or the App ids
restarts the runtime.

## Model provider

| | |
| --- | --- |
| Provider | `qwen-token-plan-individual` (plugin `@deepseek-ai/dsh-llm-pi-ai`, base URL `https://token-plan.maas.qwencloudapi.com/compatible-mode/v1`) |
| Default model | `deepseek-v4.1-flash-1017` (`agent-default-model`) |
| Key | `QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY`, referenced by the provider's `apiKeyEnv` and stored in `~/.dsh-superagent-federation/.credentials.yaml` (never in the repository or `runtime.env`) |
| Other models | `deepseek-v4.1-flash-1214`, `deepseek-v4.1-flash`, `glm-5.3`, `glm-5.4`, `qwen3.8-max` |

The disabled `deepseek-*` provider entries in the profile are deliberate: this runtime has one provider.

The review model is a separate, optional setting, `review.model` (with `review.model.provider` and
`review.reasoningEffort`), configured by #305. It is **empty by default**, and the profile sets no
`review:` block today, so a review follows the precedence `--model`, then `REVIEW_MODEL`, then
`review.model`, then the default model above. Set it only when reviews should run on another model.

## Administering the instance from the panel

The panel opens read-only: it reads with the instance's service credential, which may change nothing.
Above every page it says so and offers the field for an operator credential.

1. Read the secret: `cat ~/.dsh-superagent-federation/state/bootstrap-credential` (mode `0600`; the
   runtime's startup log names the same path and the form the API takes it in).
2. In the DeepSeek Harness Web UI, open **Superagent**, and in the field above the pages paste the
   secret exactly as it is. The panel presents it as `Authorization: Bearer management-bootstrap-<secret>`
   with `x-orchestrator-principal: operator` and shows the operator and the scopes the instance
   admitted. It lives in that tab's memory only: a reload asks for it again.
3. A save that widens what a Worker may run — the executor's directory, prepare command or blocked
   commands, the Policy, the accept mode, an enabled Source's configuration — asks for a reason in a
   dialog and resends the save with it (#342). The block's history then shows the approved save with
   that reason, and the audit record keeps its digest.
4. A wrong or expired secret is reported on the field and the panel stays read-only; nothing is sent
   with it. The same calls from a shell are:

   ```sh
   cd ~/.dsh-superagent-federation
   credential="management-bootstrap-$(cat state/bootstrap-credential)"
   curl -sS http://127.0.0.1:3084/orchestrator/api/settings -H "Authorization: Bearer $credential"      -H 'x-orchestrator-principal: operator' -H 'x-orchestrator-request: 1' -H 'Host: 127.0.0.1:3084'
   ```

The bootstrap credential is the deployment's, and it ends when the runtime restarts unless
re-provisioned; a longer session issues a `management-operator-…` credential with
`POST operator/credentials` (needs `credentials:write`) and pastes that instead, which the panel
presents the same way.

## Restart safety

```sh
systemctl --user restart dsh-superagent-federation
systemctl --user status  dsh-superagent-federation   # or: journalctl --user -u dsh-superagent-federation -f
```

A plain `restart` is safe since #300 (`63515a1`). Before that fix, a restart rebuilt the in-memory
authorization revision and revocation epoch from zero while `state/credentials/freshness-watermark.json`
still held revision N: the first publish after the restart was refused for not moving forward, the
tuple stayed at zero, and every dispatch was refused as `ticket_malformed` (the Ticket generation is
invalid). The watermark's signed epoch was not read back either, so the first advance after a restart
published epoch 0 over a file holding epoch N.

The **watermark** `state/credentials/freshness-watermark.json`, signed with the HMAC key in
`state/credentials/freshness-watermark.key` (both `0600`), is the only thing that carries the
published revision and epoch across a restart: a Ticket directory, branch or Session that survives it
carries neither. #300 reads it once at startup and adopts those values before the first decision, so
the next publish moves to revision N+1 instead of starting over.

Deleting, truncating or hand-writing the watermark is **not** the fix for anything. A hand-written
revision is worse than none: too high admits Sessions a revocation removed, too low refuses the next
assignment again. If it is ever lost or unreadable, restore it from its `.bak-*` predecessor on the
same host instead of inventing a value.

**With the sandbox off (today's setting) the watermark is not read at all**: a disabled instance reads
no credential directory and seeds no floors it cannot use. The revision and epoch therefore only
matter once `sandbox.enabled` is turned back on, and the file must survive untouched until then.

## Base clone freshness

Each Ticket workspace here is a `git worktree` of the shared base clone `~/src/<repo>`, made by the Execution prepare
command. That clone is never refreshed by the runtime: whatever it was left at is what the Ticket starts from. To keep a
Worker from being handed a tree older than the change it was dispatched for, name the clone in the Execution settings:

This instance serves an organization, so no single clone can be named: each Ticket belongs to its own repository. Name the
clones by template instead (#317), one expansion per repository:

| Key | Value here | Meaning |
| --- | --- | --- |
| `executor.baseCloneTemplate` | `/home/agent/src/{repo}` | `{repo}` is the Ticket repository's name without its owner, so each Ticket is compared with its own repository's clone |
| `executor.baseCloneRoots` | `/home/agent/src` | The directory every expansion must stay inside; an expansion outside it fails with `base_clone_unusable` |
| `executor.baseBranch` | `main` | The branch whose `refs/remotes/origin/<branch>` the clone's `HEAD` is compared with |

`executor.baseClone` stays empty: a single clone would be the clone of exactly one repository, and this instance prepares
every repository from its own.

Before the prepare command runs, the Executor compares that Ticket's clone's `HEAD` with `refs/remotes/origin/<branch>`. When the
`HEAD` is an ancestor of it, the Ticket fails with the reason `workspace_base_stale`, naming the clone, the branch and how
many commits behind it is; the message carries the two commands that fix it:

```sh
git -C /home/agent/src/<repo> fetch --prune origin main
git -C /home/agent/src/<repo> merge --ff-only origin/main
```

Nothing is refused when the clone has no such remote-tracking ref. A configured path that is missing or is not itself a Git
repository fails the Ticket with `base_clone_unusable`, since that is a configuration error rather than a stale base.

### A base clone that is not the reference

Being *ahead* is refused as well, with its own reason (#339). The prepare command builds the workspace from the base
clone's `HEAD` (`git worktree add "$DSH_SUPERAGENT_DIR" -b "agent/$NAME"`, with no revision), so a clone that is ahead of
`origin/main`, checked out on a branch of its own, or detached would start the next Ticket from commits nobody landed —
silently, because the workspace's branch name is new and its history looks ordinary. The guard therefore refuses any clone
whose `HEAD` is not exactly `refs/remotes/origin/<branch>`:

| Clone state | Reason | What fixes it |
| --- | --- | --- |
| behind `origin/<branch>` | `workspace_base_stale` | fetch, then `merge --ff-only` |
| ahead of it, or off its history | `base_not_reference` | check the base branch out (if on another one), then fetch and `merge --ff-only` |
| at it, but on another branch | `base_not_reference` | check the base branch out |
| detached, exactly at it | — (prepared) | nothing: the workspace starts at the reference's commit |
| exactly `origin/<branch>` | — (prepared) | nothing |
| no `origin/<branch>` ref | — (prepared) | nothing: not this guard's business |

The `base_not_reference` message names the branch the clone is on (or that it is detached), its `HEAD`, the branch it
should be at and the commit that branch is at, and carries the commands that reset the clone:

```sh
git -C /home/agent/src/<repo> checkout main
git -C /home/agent/src/<repo> fetch --prune origin main
git -C /home/agent/src/<repo> merge --ff-only origin/main
```

Which of them is needed depends on the state: a clone *ahead* of `origin/main` while on `main` needs only
`git -C <repo> reset --hard origin/main` (`merge --ff-only` would refuse instead of discarding, and discarding is the
point), while a clone on another branch needs the checkout first. If the checkout or reset refuses because the worktree is
dirty, decide where those changes belong — a branch of their own, or nowhere — before discarding them: the guard cannot
know, and resetting is the operator's call.

A contaminated clone is worth a look before it is reset. Everything it carries that `origin/main` does not is
unlanded work from a Worker that committed in the wrong directory:

```sh
git -C /home/agent/src/<repo> log --oneline origin/main..HEAD   # what the clone holds that the remote does not
git -C /home/agent/src/<repo> status --short                   # and any uncommitted leftovers
```

If the commits are a Worker's real work, land them on a branch of their own (`git -C <clone> push origin HEAD:refs/heads/<branch>`)
before resetting, and tell the Ticket's owner where they went. Then reset as above and retry the Ticket.

With the guard on, the one startup line names what it covers: for this instance, the repositories on the Source's
allow-list, each with the clone path the template expands to for it, and the statement that any other repository is not
covered. A Ticket in a repository the guard cannot name a clone for — one the template cannot expand, such as a name that is
not one directory name, or an expansion outside `executor.baseCloneRoots` — fails with `base_clone_unusable` instead of
being compared with some other repository's clone.

**With both `executor.baseClone` and `executor.baseCloneTemplate` empty the guard is off**, which is how every deployment
behaves until it opts in: preparation runs exactly as the prepare command says. The instance logs one warning at startup —
`the stale-base guard is inactive because neither executor.baseClone nor executor.baseCloneTemplate is set` — and then says
nothing more. While it is off, a stale base clone silently produces workspaces that predate the fix their Ticket was
dispatched for; refreshing the clones by hand, or setting the template and letting the refusal speak, is the only
protection.

## Sandbox status

`sandbox.enabled: false` is deliberate right now, not an oversight. Container-mode Workers cannot yet
resolve the prepared worktree's `.git`: the prepare command adds a `git worktree` whose `.git` file
points into the host base clone (`~/src/<repo>`), and the broker mirror the container sees is empty,
so a Worker's `git status` fails before any work starts. That is #304, still open.

| Key | Value today | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Workers keep the host shell, the host `git`, `gh` and `lark-cli`. No per-Assignment container is started |
| `brokerFs` | `state/broker-fs` | Mount point of `broker-fs.img`; kept mounted so the image and digests stay provisioned |
| `image` | `ghcr.io/agent-federation/dsh-superagent-worker@sha256:80af0f07…b484e2` | The pinned Worker image |
| `bootstrapPath`, `bootstrapDigest` | `state/bin/dsh-bootstrap`, `4adc5d5c…367f6` | Host-built static bootstrap |
| `helperPath`, `gatePath` | `state/bin/dsh-peer-helper`, `state/bin/dsh-git-gate` | Host-only broker helper and git gate |
| `brokerFsBytes` | `1678770176` | 1664 MiB: the mounted `statfs.blocks * bsize`, checked within one block |

Turning the sandbox back on requires #304 to be fixed first; enabling it before that only moves the
failure inside the container. The rest of the host provisioning (the filesystem, the pinned image,
the three binaries and their digests) is already in place, so the switch is the profile's
`sandbox.enabled` value plus a restart, once #304 lands.

### Losing the state-lock race

A `SIGKILL` leaves `state/state.lock` behind. A restart within the 30 s stale window cannot take that lock,
and since #332 the runtime **fails closed** instead of serving: it releases whatever it took and exits
non-zero, and `Restart=on-failure` retries with systemd's backoff until the lock is stale. This is
deliberate — a runtime that came back without its orchestrator used to answer the panel with a
`/orchestrator/api/state` 404 while `systemctl is-active` said `active`, which is exactly the state a
supervisor cannot see.

What an operator therefore sees:

| | |
| --- | --- |
| `systemctl --user status <unit>` | `activating (auto-restart)` / `failed` with `code=exited, status=1` — never `active` while the orchestrator is absent |
| `journalctl --user -u <unit>` | the plugin's own line, `error dsh-superagent could not start, so the process exits non-zero to be restarted: Error: Lock file is already being held`, followed by the plugin loader's `Error: Lock file is already being held` |
| A restart that keeps losing the race | A restart cycle of a few seconds until the lock is stale; no action needed if it settles within ~30 s |

Do **not** raise `RestartSec` for this: the backoff is the wait, and a unit that serves only after a Long
`sleep` is a unit whose failure the operator does not get to see. And do not delete `state.lock` by hand —
it is what keeps a second process off the same state directory. If the restart cycle does not settle, the
lock still has a live holder, and a stale-by-time lock cannot outlast the window: check that no other
process is running against this state directory (`systemctl --user list-units 'dsh-superagent*'`,
`ls -l <stateDir>/state.lock` for its age). A second runtime started by hand on the same directory is the
conflict to stop; then restart the unit.

## Fleet registry and supervision

Every runtime on this host is a **systemd user unit**, and has been since 2026-12-29 (#298). The tmux
launcher and its cron watchdog are retired, so no process outside systemd can start or restart one:

| Unit | Profile | Port | Panel (tailnet) | `DSH_HOME` |
| --- | --- | --- | --- | --- |
| `dsh-superagent-federation.service` | `superagent-federation` | 3084 | 8445 | `~/.dsh-superagent-federation` |
| `dsh-superagent-codegraph-brain.service` | `superagent-codegraph-brain` | 3082 | 8443 | `~/.dsh-superagent` |
| `dsh-superagent-ownima.service` | `superagent-ownima` | 3083 | 8444 | `~/.dsh-superagent` |
| `dsh-panel-proxy.service` | Caddy panel proxy | — | 8443–8445 | — |

Start, stop and restart only through `systemctl --user`. `Restart=on-failure` with `RestartSec=5`
brings a killed runtime back on its own (verified by `SIGKILL`ing each `MainPID`), and
`loginctl enable-linger agent` is set, so the units return after a reboot without a login.

`~/.superagent/instances.tsv` keeps a row per runtime, and it is kept for one reason: the hourly
`superagent-instance prune` reads it. Nothing starts a runtime from that file any more. The
federation row is

```
superagent-federation  agent-federation/*  3084  8445  /home/agent/.dsh-superagent-federation/state  3  …  org  /home/agent/.dsh-superagent-federation
```

(profile, target, service port, panel port, state directory, workers, creation time, mode and the
instance's own `DSH_HOME`).

`~/.superagent/systemd-managed.txt` names all three profiles. It used to be the marker `boot.sh` and
`monitor.sh` read to skip a systemd-managed instance; those scripts are now `*.retired-20261229` and
their cron lines are gone, so the file is a record rather than a switch — keep it accurate for any
tooling that still consults it, and never re-add a profile to it expecting a launcher to act.

`~/.dsh-superagent/RUNBOOK.md` on the host carries the unit table, the operations commands and the
procedure for adding a runtime: a new unit copied from the closest one, a Caddy site if it needs a
panel route, then `daemon-reload` and `enable --now`.

`~/.superagent/DEPLOYMENT.md` still lists the retired `superagent-agent-federation` and
`superagent-c3-dev` rows; it is generated by `superagent-instance doc` and is not the current view.

## Health

```sh
curl -fsS https://fleet.zae.life/healthz      # {"ok":true,…,"peers":3,…}
curl -sS https://fleet.zae.life/fleet/status -H "Authorization: Bearer <~/.config/fleet/relay-token>"
```

The fleet relay (`/home/agent/.local/bin/fleet-relay.mjs`, `:8450`) reports one row per registry entry
and reads each instance's management API with `<stateDir>/management-token`. The `superagent-federation`
row should show `org: agent-federation`, `agent: it-start`, `health: ok`, `paused: false`,
`problem: null` and `maxWorkers: 3`, with the deployed DSH, Node and commit versions. An `HTTP 401`
in that row means the relay failed to present the instance's token; fix the token, not the profile.
