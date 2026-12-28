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
because a bundle carries no remote configuration — needs `--remote acme/widgets` for the checkout facts. The bundle is
created from `HEAD`: the runner fetches the bundle's `HEAD` ref.

`--profile container` is the review-engine runner profile of [the container design](../design/reviewer-runtime-container.md):
the image owns the engine command and version, so `--engine-command`, `--engine-version` and `--engine-env-file` are
refused, the provider key arrives only as the container environment named by `--engine-env-names` (default
`OPENAI__KEY,CONFIG__MODEL`), and the profile refuses to run as root. Section 5 builds and runs the local image that
uses this profile with a fake engine; nothing publishes it.

`chain` requires the pinned key, a PR-Agent raw claim, a checkout whose `remote.origin.url` or explicit `--remote`
names the envelope's repository, and a base that is an ancestor of the head. `attested` is refused until #222. Exit status
is `0` for a `pass` or `unverified` review, `1` for `fail`, and `2` for a refused command line or for an envelope that
produced no review (an engine refusal, an unreadable bundle, an unwritable `--out`).

`--dry-run` prints the resolved remote, ancestry, path set, engine and budget and starts no engine. An engine refusal
still writes `review.run.json` (with `refusal` and no `result`) and `review.receipt.json` with `verdict: unverified`;
and exits `2`: the review is on disk, but a refused review is not a completed run.

## 5. The local review-engine image (fake engine, no credential)

`docker/review-runner/Dockerfile` packages the phase-1 container profile as one local image,
`review-engine-runner`: Node 26.15.1 and the built `lib/review-runner.js`, Python 3.12 and `pr-agent==0.51.0` in
`/opt/pr-agent`, an unprivileged `runner` user (uid 10001), and one fixed entrypoint. It publishes nothing: GHCR,
signing and the digest allowlist belong to phase 2. The image's limits are the ones in
[the container design](../design/reviewer-runtime-container.md): one review per container, no caller shell, no Git
token, no provider file, no network for a fake-engine run.

### Build

Build from the repository root after `pnpm build` (the image copies the gitignored `lib/`):

```sh
pnpm install --frozen-lockfile
pnpm build
docker build -f docker/review-runner/Dockerfile -t review-engine-runner:local .
docker image inspect --format '{{.Id}}' review-engine-runner:local   # the local image id
```

`podman build` with the same arguments makes the same image. Three pinned sources, one per thing the image needs:

- `node:26.15.1-bookworm-slim` twice: one `nodebuild` stage whose only job is the Node runtime binary the image copies,
  and one `cli` stage that installs `lib/` and `zod` into `/app`;
- `python:3.12-slim-bookworm`, the runtime base, which brings Python 3.12 and its CA bundle.

Python does not come from Debian's package archive: bookworm's own `python3` is 3.11, and bookworm-backports publishes
3.12 only as the versioned package, so an `apt-get install -t bookworm-backports python3` stays 3.11 (three earlier
revisions of this image failed exactly there). Neither runtime is installed by a package manager in the final image, so
no source or pin can silently change it; `apt` installs only `ca-certificates` and `git`, over the base's own https
sources. The build asserts the copied Node is `v26.15.1`, that `python3` is 3.12 with `ssl` and `venv`,
`pr-agent --version == 0.51.0` and `/app/lib/review-runner.js`; it fails rather than shipping a different
runtime. A slim base does not ship every library the copied Node links, so the build installs `libatomic1` and
`libstdc++6` and then runs `ldd` on the binary: a library it still cannot find fails the build by name.

### Run

The container's contract is three mounts and the documented environment:

| What | Where | Mode |
| --- | --- | --- |
| `invocation.json`, `repo.bundle`, `delegation.json`, `issuer.pem` | `/work` | read-only |
| the two documents | `/out` | writable by the runner uid |
| the run's scratch space and `HOME` | `/tmp` | tmpfs, writable and executable |
| the CLI, the engine and the entrypoint | `/app`, `/opt/pr-agent` | read-only |

`/work/invocation.json` may be mounted on its own as a read-only file. The container takes **no command**: its
`ENTRYPOINT` is the whole command line. A launcher names the reviewed repository and, optionally, the model and the
provider allowlist in its environment:

```sh
mkdir -p /tmp/review-run/out
git -C /home/me/src/widgets bundle create /tmp/review-run/repo.bundle <headSha>   # both pinned commits, no depth
cp envelope.json delegation.json issuer.pem /tmp/review-run/                  # beside repo.bundle
chmod -R a-w /tmp/review-run; chown 10001:10001 /tmp/review-run/out           # read-only inputs, the runner's /out

docker run --rm --network none --user 10001:10001 --read-only \
  --tmpfs /tmp:rw,exec,mode=1777 --cap-drop=ALL --security-opt no-new-privileges \
  --mount type=bind,source=/tmp/review-run,destination=/work,readonly \
  --mount type=bind,source=/tmp/review-run/out,destination=/out \
  --env REVIEW_REMOTE=acme/widgets --env REVIEW_MODEL=gpt-4.1 \
  review-engine-runner:local
```

`REVIEW_REMOTE` is required: a bundle carries no remote configuration, and the runner checks the repository it is told
against the envelope's. `REVIEW_MODEL` is the model name the artifact records. The runtime's precedence is `--model` >
`review.model` > `REVIEW_MODEL` > the session default (#299); the prepare scripts implement its flag/environment subset —
`--model`, then `REVIEW_MODEL`, then `openai/deepseek-v4.1-flash-1017` — because a script never sees a deployment's
`review.model`. A container run sets `REVIEW_MODEL`; a deployment that configures `review.model` is described in the
"Review model and provider" section of [the deployment guide](../006-deployment.md). The default provider allowlist is
`OPENAI__KEY,CONFIG__MODEL`, and the profile refuses a name it receives no value for; a run with no key passes
`--env REVIEW_ENGINE_ENV_NAMES=CONFIG__MODEL` (and no `--env OPENAI__KEY`) so the allowlist is exactly what the
launcher supplies. A key, when there is one, is a launcher `--env` only: never a file, never a mount, never in the
image. Exit status is `0` for a pass or an unverified review, `1` for a failing receipt and `2` for a refusal; a refused
envelope still leaves both documents in `/out`.

### Inspect

```sh
docker run --rm --network none --user 10001:10001 --read-only --entrypoint /bin/sh \
  --tmpfs /tmp:rw,exec,mode=1777 review-engine-runner:local -c 'pr-agent --version; node --version; id; ls -l /app/lib/review-runner.js'
cat /tmp/review-run/out/review.run.json | head -c 2000        # the review or its refusal
node -e 'console.log(require("/tmp/review-run/out/review.receipt.json").verdict)'   # pass, unverified or fail
```

The receipt proves the artifact's internal binding, not that the image or the host was isolated; the image is unsigned
and unpublished.

### Smoke

`scripts/review/container-smoke.sh` is the opt-in check of this section. It builds the image, stages a two-commit
fixture bundle with a signed envelope (`scripts/review/prepare-container-input.mjs`, which takes no path: it makes its
fixture in `fixture/` under the work directory it runs from), swaps in the fake engine of
`tests/fixtures/review-container/fake-pr-agent.mjs`
(no model, no key, no network) and runs the image's own entrypoint three times — a passing review, an engine refusal and
an input the runner refuses before the engine starts — then probes `/app`, `/work`, `/out`, `/tmp` and the entrypoint from
inside the container:

```sh
scripts/review/container-smoke.sh                    # docker if present, then podman, else the harness
scripts/review/container-smoke.sh --engine docker --keep   # keep the inputs, the outputs and the fake engine's log
```

A container run mounts only the fake engine over `/opt/pr-agent` and the entrypoint over its own path; `/app` is the
image's own, so the CLI, `zod` and Node are the ones the build installed.

On a host with neither Docker nor Podman, `--engine none` runs the image's entrypoint from a private root, with the
CLI tree staged beside it. That path proves the image definition, the entrypoint's fixed command line, the refusal
documents under `/out`, the runner's bundle refusal and the input modes. It does not prove the passing review — the
profile pins the engine at the absolute `/opt/pr-agent/bin/pr-agent`, which such a host cannot create — nor the
runner's uid, the read-only root or the network namespace; its summary says so. A `docker` or `podman` smoke is the
evidence for the image itself, and its summary prints the local image digest.

Before it builds, the smoke reads the image definition the way the build reads it: the pinned Node stage is the
only source of the Node runtime, the runtime base is the official `python:3.12-slim-bookworm` image, the build refuses any
interpreter but 3.12 (or a 3.12 without `ssl` or `venv`), and no package source or apt pin installs an interpreter. A
base that cannot give the pinned runtimes therefore fails on a host without Docker too.

The smoke keeps its scratch space in the gitignored `.tmp-exec` because this repository records that some sandboxes mount
`/tmp` noexec, and the engine it starts is an executable; `REVIEW_SMOKE_TMP` names another directory. The build stays out
of `pnpm check`: the smoke is the check.

### Early real-key smoke (local, one pull request)

`scripts/review/real-smoke.sh` is the opt-in **early** model-backed smoke of #256. It builds one full bundle from a
checkout already at the delegated head, creates a signed invocation for one real pull request, and runs the local image
once with the provider key. It is display-only evidence: the image is unsigned and unpublished, the provenance is the
local build, and this is not the Sandcovery CI path (#258) or a federation `PASS`.

Preconditions:

- a checkout at the PR head, holding both base and head commits, with an origin naming the same `owner/name` as the
  invocation;
- an **internal** pull request only; never a fork PR or an untrusted public PR;
- a dedicated provider key with a spend limit, in a file outside this repository with mode `0600` or `0400`;
- the local image built as in "Build" above.

```sh
# Dummy-key path: no engine, no model call, no artifact.
scripts/review/real-smoke.sh --checkout /home/me/src/widgets --repository acme/widgets --pr 42 \
  --base <baseSha> --head <headSha> --api-base https://provider.example/v1 --dry-run

# One real run. The key is read from the file; it is never echoed, mounted or written.
scripts/review/real-smoke.sh --checkout /home/me/src/widgets --repository acme/widgets --pr 42 \
  --base <baseSha> --head <headSha> --api-base https://provider.example/v1 \
  --model openai/deepseek-v4.1-flash-1017 --key-file /home/me/.config/dsh/review-key
```

The script pins the image's runner uid `10001:10001`; it creates the output directory and, when run as root, gives it
that owner. On a host where the operator is not root, pre-create `--out` with uid `10001` before the run; the script
refuses a directory the runner cannot write.

The real run uses `OPENAI__KEY` and `CONFIG__MODEL` as the named environment allowlist, `--profile container`, a
read-only root filesystem, a writable executable `/tmp`, no capabilities, a read-only `/work` and a writable `/out`.
It uses `--network bridge` because the provider call needs the network; this is a trusted-runner boundary, not FER's
explicit egress allowlist.
It does not pass a GitHub token, does not fetch a branch, does not post and does not merge. It prints the receipt
verdict and keeps only the artifact directory; inputs are removed unless `--keep` is given. The key is passed as
`suppliedSecrets`, so `bundle/no-secrets` can actually fail.

Prefer `--key-file`: the `OPENAI__KEY` environment fallback is not checked for origin or shell-history exposure, and a
process environment is visible to the launching user and, where applicable, `docker inspect`. The evidence recorded
above used `--key-file` with mode `0600`.

PR-Agent's model name must be **provider-qualified for LiteLLM** — for an OpenAI-compatible endpoint, use
`openai/deepseek-v4.1-flash-1017` or `openai/glm-5.3`, not the bare model id. When the model is absent from LiteLLM's
metadata, the script passes `CONFIG__CUSTOM_MODEL_MAX_TOKENS=128000` to supply a verified input limit; `CONFIG__MODEL`
carries the same qualified name. The custom limit is a configuration value, not a secret, and is the one exception to
the adapter's `TOKEN` name filter.

Record the PR, head SHA, image id/digest and receipt verdict in the issue. Rotate or remove the key after the smoke. If
the key is unavailable, complete the dry run and leave the real-run checkbox to the operator; do not substitute a
published image or a CI run for this evidence.

### Clean up

```sh
rm -rf /tmp/review-run /tmp/review-run/out
docker image rm review-engine-runner:local
```

Nothing leaves the machine: no registry push, no signature, no layer carrying a key.

## 6. The published image: signature, digest allowlist and launch gate

#255's image is built locally and is not launchable under policy. `.github/workflows/review-image.yml` publishes a signed
copy of it and `ops/reviewer-image.digests.json` is the allowlist that decides which digest any launcher may run. A
digest is never launchable because it exists in `ghcr.io`; it is launchable because a reviewer read a pull request that
added it. This section is the operator's half. The design is [the container design](../design/reviewer-runtime-container.md),
"Supply chain and signing".

### What the release does, and what it does not

A push to `main` runs the workflow. It builds `docker/review-runner/Dockerfile` from that commit with `pnpm install
--frozen-lockfile` and `pnpm build` (the image packages `lib/`), resolves the two base images and the pinned PR-Agent
version to their digests, pushes the image to `ghcr.io/agent-federation/review-engine-runner`, signs the **digest** with
cosign keyless through the job's GitHub OIDC token, attests SLSA v1 build provenance and an SPDX SBOM on the same digest,
reads both back with the identity `ops/reviewer-image.digests.json` names, and prints the allowlist entry for the digest it
just published. `workflow_dispatch` on `main` runs the same job for a re-build of the same commit.

- The only tag a push writes is `sha-<full commit>`: it names exactly one digest for that commit, so pulling it can never
  hand a launcher another image. No `latest`, and no `v1`/`v1.2`-style alias, is ever pushed.
- The signing identity is fixed in the workflow, not taken from the event: a run at any other ref fails before it signs.
  It is `https://github.com/agent-federation/dsh-superagent-prototype/.github/workflows/review-image.yml@refs/heads/main`.
- The job's permissions are `contents: read`, `packages: write` and `id-token: write`. It uses no repository secret, no
  provider key and no personal token; the image it builds is the #255 fake-engine image, and no model is called.
- It does **not** edit `ops/reviewer-image.digests.json`. The artifact `review-engine-runner-allowlist-entry` holds the
  entry a person adds in a pull request, and that review is the admission.

The signing identity is only known after a real run, so the first release is what pins it. Until a run has signed a digest,
the allowlist has no entry and admits nothing; that is the state of `ops/reviewer-image.digests.json` in this repository.

### Verify a digest before launching it

```sh
node scripts/review/verify-image.ts --image ghcr.io/agent-federation/review-engine-runner@sha256:<digest>
```

| Exit | Meaning |
| --- | --- |
| 0 | the reference is an active allowlist entry **and** cosign verified the signature and both attestations |
| 1 | the policy refuses it: a tag, `latest`, an unlisted digest, a retired digest, another repository |
| 2 | bad invocation, or `ops/reviewer-image.digests.json` is missing or invalid |
| 3 | the policy allows the digest but cosign refused it, or cosign is not installed |

`--offline` stops after the policy and prints the exact cosign commands without running them or contacting a registry; it
proves the allowlist decision, not the signature. `--json` prints the same decision as a document for a launcher.
`--allowlist <path>` and `--repository <owner/name>` point it at another checkout or fork; a fork's allowlist is checked
against the fork's own workflow identity, never this repository's.

The verifier runs `cosign verify` and `cosign verify-attestation` with exactly the identity arguments the allowlist
names, and never with a certificate-identity regexp, an issuer alone, or no policy at all:

```sh
cosign verify \
  --certificate-identity https://github.com/agent-federation/dsh-superagent-prototype/.github/workflows/review-image.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  ghcr.io/agent-federation/review-engine-runner@sha256:<digest>
cosign verify-attestation --type https://slsa.dev/provenance/v1 ... # the same identity arguments
cosign verify-attestation --type https://spdx.dev/Document ...     # the same identity arguments
```

Each failure is a refusal and each one is expected somewhere: a wrong `--certificate-identity` (any other workflow,
repository or ref) fails, a digest that was never signed fails, and a tag fails the policy before cosign runs at all. A
successful `cosign verify` of a *tag* would prove only that some digest behind the tag is signed, which is why no tag
reaches the launcher.

### Add a digest to the allowlist

1. Wait for the release run on `main` to finish green, and read its summary: it names the image reference, the signing
   identity, both base digests and the `sha-<commit>` tag.
2. Download `allowlist-entry` from the run's artifacts (`review-engine-runner-allowlist-entry`). It is one JSON entry with
   the digest, the source commit, the run and the expected identity.
3. Append it to `entries` in `ops/reviewer-image.digests.json` in a pull request, and say in the description which run it
   came from. The reader refuses an entry that names another repository, another workflow or ref, another issuer, a tag, a
   digest that is not `sha256:` with 64 lowercase hex characters, a source revision that is not a full commit SHA, or an id
   or digest another entry already holds. A file with no entry is valid and admits nothing.
4. Before opening the pull request, run `pnpm test tests/reviewer-image.spec.ts` and
   `node scripts/review/verify-image.ts --image ghcr.io/...@sha256:<digest>`; the first proves the file and the policy, the
   second proves the signature against the running network.
5. After the merge, a launcher passes the verified digest from `verify-image.ts`, never a tag.

### Roll back

A digest is withdrawn by one reviewed pull request, and the withdrawal is not a deletion:

1. Set the withdrawn entry's `"status": "retired"` and set `"status": "active"` on the entry of the earlier, still valid
   image to run instead (an entry that is already in the file, with its own digest and source commit).
2. Put the reason in the retired entry's `note`, and in the pull request.
3. Merge, then confirm with `verify-image.ts --image <the withdrawn digest>` (exit 1, naming the retired entry) and
   `verify-image.ts --image <the restored digest>` (exit 0).

Rolling back the *file* to an older active entry works the same way: the older digest must still be in `ghcr.io` and still
verify, and re-running the verifier is the check. If the older image is the one that was wrong, publish a new release of a
fixed commit and admit its new digest instead; rewriting history of a tag, or pushing a signature over a digest by hand, is
not a rollback this policy can see.

### What this section does not prove

A verified image signature proves that this repository's release workflow at `main` signed that digest from that source
commit. It proves nothing about the container's behaviour, its isolation or the review it produces; the review receipt and
(someday) a FER receipt are separate evidence layers, and none of them is a publication authority. A release builds
`linux/amd64` only. This record claims traceable provenance, not a reproducible build. No release run, image digest or
`cosign verify` output is reported for this repository yet: the workflow has not run on `main`, and no digest is invented
here.

## 7. What is not proven

No provider-side spend cap, no cancellation, no OS isolation and no egress control: #222 owns those. A `chain` receipt
proves the artifact's internal binding, not that the review is correct or isolated. Publication is a separate,
opt-in stage with its own write credential; this runbook publishes nothing.

The local image of section 5 is unsigned, unpublished and not digest-pinned by any policy: it proves the filesystem and
artifact boundary of the container profile with a fake engine, and nothing about a model-backed review. Section 6 adds the
signed, digest-allowlisted copy of it, and its own limits; phase 4a (a trusted runner with a provider key) is separate work.

## 7. The Sandcovery CI review workflow (trusted runner, real pull request)

Phase 4a (#258) is the trusted runner. `.github/workflows/review-smoke.yml` launches the signed image of section 6 on
`sandcovery/4x16:cheapest` and runs **one** model-backed review of **one internal pull request**, then leaves the two
documents as artifacts. It is a launcher, not a reviewer with a write credential: it has no GitHub write path, posts
nothing, approves nothing and merges nothing. It produces no FER receipt (see "What this lane is not", below).

### What the workflow does

Two lanes, both on the same `pull_request` event and both scoped by `REVIEW_PULL_REQUEST` to the one pull request that
delivers the file (the owner's #284; the issue it answers is not a pull request):

| Lane | Runs when | Reads a secret | Container | What it proves |
| --- | --- | --- | --- | --- |
| `check` | internal pull request #284 only | no | no | the file, the allowlist refusals, and the generated input contract |
| `review` | internal pull request #284 only, `review-poc` approved | one step, `OPENAI__KEY` | one | the review, its artifacts and the receipt's verdict |

Both declare `permissions: contents: read` and `packages: read` and `timeout-minutes: 20`; the workflow itself declares
`permissions: {}`. Neither lane is reachable from a fork: the job condition requires
`github.event.pull_request.head.repo.full_name == github.repository`, and each lane's own first shell step refuses a
fork-derived ref (and, in the keyed lane, a missing key) before the checkout runs. There is no `pull_request_target`, so a
fork's code never runs beside a secret.

The keyed lane, in order:

1. refuses anything that is not this internal pull request, and stops if `review-poc` holds no key;
2. checks out with `fetch-depth: 0`, so both pinned commits are present;
3. installs the pinned `sigstore/cosign-installer` release (`cosign-release: v2.4.3`) and checks it against that release's
   own `checksums.json` for `linux/amd64`, which must carry the `COSIGN_DIGEST` this file pins;
4. runs `scripts/review/verify-image.ts --image "$REVIEW_IMAGE_REFERENCE" --json`, which reads
   `ops/reviewer-image.digests.json`, refuses a tag, `latest`, an unlisted or retired digest or another repository, and then
   runs `cosign verify` and both `cosign verify-attestation`s with exactly the identity the allowlist names. Only exit 0
   continues, and the **verified** `repository@sha256:...` it prints is the only image `docker run` receives;
5. pulls that digest, with the registry credential in a temporary `DOCKER_CONFIG` that is removed before the container
   starts (the comment, `/work` and `/out` are not mounted, so the container has no token to reach);
6. prepares the input with `scripts/review/prepare-ci-input.mjs`: a full, non-shallow `git bundle`, the
   `review.invocation/0` envelope for the pull request's base and head, and an ephemeral signed delegation — all under
   `$RUNNER_TEMP/review-poc`, never in the checkout;
7. runs one container:

   ```sh
   docker run --rm --network bridge --read-only --tmpfs /tmp:rw,exec,mode=1777 \
     --cap-drop=ALL --security-opt no-new-privileges --add-host both:host-gateway \
     --mount type=bind,source=$input,destination=/work,readonly \
     --mount type=bind,source=$out,destination=/out \
     -e OPENAI__KEY -e OPENAI__API_BASE=... -e CONFIG__MODEL=... -e CONFIG__CUSTOM_MODEL_MAX_TOKENS=128000 \
     -e REVIEW_REMOTE=<owner/name> -e REVIEW_MODEL=... -e REVIEW_ENGINE_ENV_NAMES=... \
     <verified repository@sha256:...>
   ```

   The image runs as its own non-root `runner` user, which its build asserts; the launch does not override it. `-e OPENAI__KEY`
   with no value passes the step's environment variable, so the key never appears on a command line, in a file, in `/work`,
   in `/out` or in an artifact. Two first-party steps see the value: the container run and the document check, which needs
   it to refuse to publish a document that holds it (it scans both documents and every other file the run wrote for the
   key, in its own process, and fails closed if it cannot). No third-party action — `actions/checkout`, the toolchain
   actions, cosign, the uploader — receives it, no job-level environment names it, and every other step sees at most
   `secrets.OPENAI__KEY != ''`. `--add-host both:host-gateway` and `--network bridge` are the two departures from the
   local smoke's `--network none`: a GitHub-hosted runner gives the container the sandbox network namespace, and that
   namespace's own loopback `hosts` and `resolv.conf` are what a provider call needs. The container receives no
   `DOCKER_CONFIG`, so `docker login` cannot reach into it;
8. reads both documents: a missing `review.run.json` or `review.receipt.json`, the key's value in either — or in any
   other file the run wrote, found by an in-process scan that fails closed — and a receipt verdict other than
   `pass`/`unverified` all fail the job;
9. uploads `review.run.json` and `review.receipt.json` as `review-poc-<pr>-<run id>` only when every step before the
   upload succeeded, including the document check: a run that found the key in a document, a missing document or a refused
   receipt uploads nothing;
10. removes `$RUNNER_TEMP/review-poc` and the checkout, with `if: always()`.

`check` typechecks the repository, runs `bash -n` on the review scripts, reads every workflow as a document, refuses
`latest`/a branch tag/a bare digest through `verify-image.ts --offline`, and runs `scripts/review/ci-smoke.sh dry-run`: a
two-commit fixture and its input contract, resolved by the built CLI's container profile with a dummy key. On the runner,
as here, the profile's engine path `/opt/pr-agent/bin/pr-agent` does not exist, so the check ends at the profile's engine
start and its recorded refusal — the contract is what it proves, and the real engine run is the `review` lane's. It is the
lane a pull request that changes this file, the helper or this runbook runs.

### Setup (operator)

1. **The `review-poc` environment.** Repository settings → Environments → `review-poc`. Add the reviewers who may spend the
   key as **required reviewers**, and set a wait timer if you want the run to pause even for them.
2. **The key.** Add `OPENAI__KEY` as a secret **on `review-poc`** (Environment secrets), not as a repository secret: an
   environment secret is readable only by a run whose environment was approved. Use a dedicated key for this purpose, never
   a personal one.
3. **The spend limit.** Set the cap on the provider's dashboard for that key — the workflow cannot enforce it. A run is one
   review of one pull request with `maxTokens: 200_000` and a 600 s engine budget inside a 900 s container timeout inside a
   20-minute job; a cap of a few runs is enough for a smoke, and ten commits pushed to the pull request are ten runs.
4. **The image.** `REVIEW_IMAGE_REFERENCE` in the workflow is empty until `ops/reviewer-image.digests.json` has an active
   entry (section 6, "Add a digest to the allowlist"); set it there to that entry's `repository@sha256:<digest>` in a pull
   request. Until then the keyed lane refuses before it pulls anything, by design.
5. **The provider endpoint and model.** `REVIEW_API_BASE` and `REVIEW_MODEL` are workflow-level values, not secrets. The
   model must be provider-qualified for LiteLLM (section 5).

### The first real run

A real-key run needs the one pull request this file is bound to (`REVIEW_PULL_REQUEST`, the owner's #284) and an allowlisted
digest in `REVIEW_IMAGE_REFERENCE`. From that pull request's **Actions → Review smoke → review** run, approve the
`review-poc` deployment. Until both the environment and the digest exist, the keyed lane stops at its first step and says
which is missing. The run's summary
names the verified image, and the artifacts carry the documents. Report, in the issue that asked for the run:

- the run URL, the image digest (`repository@sha256:...` from the verified step's summary), and the artifact name;
- the receipt's verdict, its mode (`chain`) and its failed checks, if any.

One real run on one internal pull request is the evidence; it is not a review-quality claim and not a general review path.

### The key's lifecycle: rotation and removal

- **Rotate** by adding the new key to `review-poc` (environment secret `OPENAI__KEY`) and revoking the old one at the
  provider. The next approved run reads the new value; no code changes.
- **Remove** by deleting the `OPENAI__KEY` environment secret. The keyed lane then stops at its first step with
  "review-poc has no OPENAI__KEY secret" and never starts a container.
- **Review** the environment's deployment history (Settings → Environments → `review-poc` → Deployment history) — it names
  who approved which run, which is the record of every real-key run.

### Failure handling

| What you see | What it means | What to do |
| --- | --- | --- |
| `REVIEW_IMAGE_REFERENCE is empty` | no digest is allowlisted yet, or the workflow was not given it | section 6, add the digest, then set it in the workflow |
| a `verify-image.ts` exit 1 | the reference is a tag, `latest`, unlisted or retired | run `node scripts/review/verify-image.ts --image <ref>` locally; it prints the reason |
| a `verify-image.ts` exit 3 | cosign refused the signature or an attestation | the digest or its signature changed; re-release from `main` (section 6) |
| `cosign … is …, not the pinned digest` | the pinned cosign release moved or no longer carries the pinned checksum | pin a release you verified and update `COSIGN_VERSION`/`COSIGN_DIGEST` in a pull request |
| the container exited 2, `review.run.json` names a refusal | the envelope, the bundle or the chain was refused | read `refusal.message`; the document is the diagnosis |
| `the receipt verdict is fail` | the container ran and its own checks failed | read `review.receipt.json`; `failed` names the checks |
| `the run left no review.run.json` | the CLI refused before writing (a usage error) | the container's output above the step is the sentence |
| `the provider key appears in a review document` | `bundle/no-secrets` should have caught it first | treat the run as failed, rotate the key, and open an issue |
| `review-poc` holds no key | the environment secret is missing | add it (setup step 2) |

A cancelled run leaves the artifacts of an earlier attempt untouched and spends nothing further; a timed-out job is a
container or provider problem, not a policy decision, and re-running needs a new approval.

### Retiring the workflow

The workflow is bound to one pull request (`REVIEW_PULL_REQUEST`, #284): both lanes run only for it, and a
`workflow_dispatch` run cannot satisfy that condition. Merging the workflow therefore does not make it review later pull
requests. Making it a standing path — a per-pull
request run, a label gate, or a review path for every internal pull request — is the owner's decision, and the change is to
replace the `REVIEW_PULL_REQUEST` condition with the policy the owner accepts, in a reviewed pull request. Until then the default
review path of this deployment is unchanged.

### What this lane is not

- **No FER.** A Sandcovery CI job produces no FER receipt and no `ExecutionRequest`. The evidence is the two documents and
  the run; the signature, the review receipt and (someday) a FER receipt are separate layers.
- **No publication.** The workflow does not comment, approve, merge or push anything, and it holds no GitHub write token.
- **No isolation promise.** The container has a read-only root, no capabilities and no privilege escalation, and it reaches
  the network for its provider call. Provider-side spend cap, cancellation, OS isolation and egress control belong to #222.
- **No review-quality claim.** One real run is one real-run smoke.

The local image of section 5 is unsigned, unpublished and not digest-pinned by any policy: it proves the filesystem and
artifact boundary of the container profile with a fake engine, and nothing about a model-backed review. Section 6 adds the
signed, digest-allowlisted copy of it, and its own limits; section 7 is phase 4a, the trusted CI runner that launches it.
