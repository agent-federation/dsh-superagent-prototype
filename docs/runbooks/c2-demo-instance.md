# Run a dsh-superagent demo instance with the U16-C Worker sandbox

**Status:** operator runbook. Demo only. This does not authorize a production rollout and does not
close #35.

**Scope:** one additional DSH profile and state directory on the fleet host, running the U16-C
Worker-plane sandbox (C-2/G3) with the U15 Worker image. The production instance, its state
directory and its `BROKER_FS` are never touched.

Prerequisites are described in [006 Deployment](../006-deployment.md),
[the C-2 acceptance harness](../acceptance/issue-35-c2-acceptance-harness.md) and
[c2-disposable-contour.md](c2-disposable-contour.md).

## 0. Inputs

The example values below reuse the disposable C-2 acceptance contour. Replace them with your
values.

| Value | Example |
| --- | --- |
| Repository checkout | `/home/agent/build/dsh-superagent-cce7f16` at `cce7f16` or later |
| DSH profile | `superagent-demo` |
| DSH web / panel port | `3085` (`webserver.port`; `3082` is the production panel) |
| `stateDir` | `/home/agent/.dsh-superagent-c2-acceptance/state` (reuses the disposable C-2 acceptance contour) |
| `BROKER_FS` | `/home/agent/.dsh-superagent-c2-acceptance/state/broker-fs` |
| U15 image | `<image>@sha256:<64 lowercase hex>` (for example `dsh-superagent-worker@sha256:<64 hex>`) |
| Control user | OS user `agent` (uid 1003), rootless Docker at `unix:///run/user/1003/docker.sock` |

Use a `BROKER_FS` that is a separate ext4 mount, owned by `1003:1003`, mode `0700`,
`statfs.blocks * statfs.bsize = 1678770176` for the provisioned 1664 MiB image. It must not be the
production `BROKER_FS`. If you reuse the C-2 acceptance contour
(`/home/agent/.dsh-superagent-c2-acceptance/state/broker-fs`), stop any acceptance run first:
one broker instance owns the FS at a time.

## 1. Preconditions (as `agent`, uid 1003)

```sh
# The DSH launcher must select Node 24/26. The system /usr/local/bin/node on this host is v22.22.3,
# and dsh-superagent refuses to start on it:
#   dsh-superagent requires Node ^24.22.3 || >=26.13.1; this process runs Node 22.22.3
~/.local/node/current/bin/node --version     # expect v24.22.3+ or v26.13.1+
~/.local/bin/dsh --version                  # expect ^0.3.0-rc.4

# Rootless Docker and the pinned U15 image.
DOCKER_HOST=unix:///run/user/1003/docker.sock docker version --format '{{.Server.Version}}'
DOCKER_HOST=unix:///run/user/1003/docker.sock docker image inspect \
  '<image>@sha256:<64 hex>' --format '{{.Id}} {{json .RepoDigests}}'

# BROKER_FS: separate mount, owner/mode/size.
findmnt -T /home/agent/.dsh-superagent-c2-acceptance/state/broker-fs
stat -c '%u:%g mode=%a dev=%d %n' \
  /home/agent/.dsh-superagent-c2-acceptance/state \
  /home/agent/.dsh-superagent-c2-acceptance/state/broker-fs
stat -f -c 'blocks=%b bsize=%S' /home/agent/.dsh-superagent-c2-acceptance/state/broker-fs

# Port free?
ss -ltn | grep -E ':(3085)\b' && echo 'PORT BUSY' || echo 'port 3085 free'
```

The demo process must not share `stateDir`, `BROKER_FS`, profile name or port with the production
instance.

## 2. Build the plugin checkout

```sh
cd /home/agent/build/dsh-superagent-cce7f16
git rev-parse --short HEAD            # cce7f16 or later
pnpm install --frozen-lockfile
pnpm build
test -f lib/index.js && test -f lib/sandbox-worker-cli.js && echo 'lib built'
```

The sandbox configuration is read from `cordis.patch.yml`; changes to the `sandbox` block apply
after restarting the plugin.

## 3. Create the state directory and host-only binaries

```sh
state=/home/agent/.dsh-superagent-c2-acceptance/state
install -d -m 0700 "$state"
install -d -m 0700 "$state/broker/bin"

# Host-only gate and peer-identity helper; defaults expect them in <stateDir>/broker/bin.
sh scripts/broker/build.sh "$state/broker/bin"

# Static bootstrap binary; record the printed sha256 for bootstrapDigest.
sh scripts/bootstrap/build.sh "$state/broker/bin/dsh-bootstrap"
```

`helperPath` and `gatePath` default to `<stateDir>/broker/bin/dsh-peer-helper` and
`<stateDir>/broker/bin/dsh-git-gate`. `dockerHost` defaults to
`unix:///run/user/<uid>/docker.sock` (uid 1003), `gitPath` to `/usr/bin/git` and `dockerBinary`
to `/usr/bin/docker`.

## 4. Create the DSH profile and install the plugin

Use a separate profile name; do not run `--from-default-profile` on an existing profile whose
configuration you want to keep, because it replaces the profile.

```sh
~/.local/bin/dsh superagent-demo --from-default-profile web --dump-config > /dev/null
~/.local/bin/dsh plugin --profile superagent-demo add "link:$PWD"
```

Write `~/.dsh/profiles/superagent-demo/cordis.patch.yml` (or
`$DSH_HOME/profiles/superagent-demo/cordis.patch.yml`):

```yaml
- id: webserver
  config:
    host: 127.0.0.1
    port: 3085
- id: dsh-superagent
  config:
    stateDir: /home/agent/.dsh-superagent-c2-acceptance/state
    sandbox:
      enabled: true
      brokerFs: /home/agent/.dsh-superagent-c2-acceptance/state/broker-fs
      image: <image>@sha256:<64 lowercase hex>
      bootstrapPath: /home/agent/.dsh-superagent-c2-acceptance/state/broker/bin/dsh-bootstrap
      bootstrapDigest: <sha256 printed by scripts/bootstrap/build.sh>
      brokerFsBytes: 1678770176
```

Keep the image digest out of the repository; it belongs only in the operator configuration.
`baseBranch` defaults to `main` and `branchPrefix` to `agent/`; set `baseBranch` if the demo
repository uses another default branch.

## 5. Start and inspect

```sh
scripts/dsh-superagent --profile superagent-demo --url http://127.0.0.1:3085 start
scripts/dsh-superagent --profile superagent-demo --url http://127.0.0.1:3085 status
```

The service log is `<checkout>/.artifacts/dsh-superagent-superagent-demo-<stamp>-<pid>.log`.
Startup fails closed when `BROKER_FS`, the helper/gate/bootstrap/docker/git paths, the systemd user
bus or the sandbox configuration is invalid.

Optional API check (from the host or through an SSH tunnel):

```sh
state=$(scripts/dsh-superagent --profile superagent-demo state-dir)
token=$(cat "$state/management-token")
curl -s -H "Authorization: Bearer $token" -H 'x-orchestrator-request: 1' \
  http://127.0.0.1:3085/orchestrator/api/state | jq '{setup, health, versions}'
```

Open `http://127.0.0.1:3085` (tunnel it if you are remote) and configure the demo from the panel:

1. **Sources → GitHub**: the demo repository (`owner/name`) and the agent CLI, for example
   `/home/agent/.local/bin/gh-agent`.
2. **Policy**: add the GitHub login that will request the demo work to the allowed list.
3. **Execution**: the directory root and a prepare command that creates the Assignment checkout.
   See [006 Deployment](../006-deployment.md) for the prepare-command shape; for example:

   ```sh
   r="$DSH_SUPERAGENT_GITHUB_REPOSITORY"
   [ -n "$r" ] || exit 0
   git -C /home/agent/src/dsh-superagent-prototype fetch --no-tags "https://github.com/$r.git" \
     "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/agent/src/dsh-superagent-prototype worktree add -b "agent/$DSH_SUPERAGENT_NAME" \
     "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   The local clone must exist under the service user's account.

The U15 image pre-populates the pnpm store and metadata cache from this repository's
`package.json`/`pnpm-lock.yaml`/`pnpm-workspace.yaml`; a Worker can run `pnpm install --offline`
in the `dsh-superagent-prototype` checkout without network. A different target repository needs
its lockfile added to the `/opt/pnpm-warm` step of `scripts/broker/Dockerfile` and the image
rebuilt; an unwarmed lockfile fails closed. The image has Node, pnpm, git and the broker wrappers,
but no Python or other language runtimes.

The digest-pinned U15 image is required; the demo cannot use a mutable tag.

## 6. Smoke ticket

From an allowed GitHub account, open an issue or comment mentioning the agent account, for
example:

```text
@<agent login> please run `node --version`, `git status` and `git log -1 --oneline` in the
workspace and report the output; do not change any files.
```

While the Assignment runs, the container is visible under rootless Docker:

```sh
DOCKER_HOST=unix:///run/user/1003/docker.sock docker ps \
  --format '{{.Names}} {{.Image}} {{.Status}}'
```

Inside the Worker shell, the sandbox contracts are: the Assignment directory only, `/run/dsh-broker`
(read-only, only `broker.sock`), `/run/dsh-git` (read-only, only `origin.git`), the capability at
`/tmp/dsh-capability` (root-owned `0400`), no host home or Docker socket, and `--network none`.
Worker `git fetch`/`git push` and `gh` go through the broker; direct `git` commands other than
fetch/push run inside the container.

To inspect the broker's own audit trail on the host:

```sh
tail -n 20 "$state/broker-fs/operations/audit.jsonl" | jq -c .
```

## 7. Stop and clean up

```sh
scripts/dsh-superagent --profile superagent-demo --url http://127.0.0.1:3085 stop
```

If the demo profile is disposable, remove the profile directory
(`~/.dsh/profiles/superagent-demo`, or `$DSH_HOME/profiles/superagent-demo` when a custom
`DSH_HOME` is used) and the demo `stateDir` after the evidence is reviewed. If `BROKER_FS` was mounted only for this run, unmount it
after stopping the service. Do not remove the production state directory or production `BROKER_FS`.

## 8. What a successful demo does and does not prove

- It proves the new plugin build starts on DSH `^0.3.0-rc.4` / Node 24/26 with the sandbox enabled,
  and that the Worker shell, broker Git and broker CLI work for one demo Assignment.
- It does not complete the U16-C C-2/G3 acceptance: AC-46 and AC-48..AC-52 passed run
  `c2-2026-12-22-node26`, but AC-36, AC-43..AC-45, AC-47, AC-53 and AC-54 are not implemented yet and
  still require a full acceptance run on the disposable contour (tracked in #35).
- It does not close #35, does not close the accepted U16 main/plugin-process residual, and does not
  change the repo/org-wide GitHub authority residual (O-C3).
- Production rollout, Worker rollout and deployment of the production instance remain separate
  operator decisions.
