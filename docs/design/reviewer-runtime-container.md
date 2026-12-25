# Review-engine runner container

**Status:** Proposed. Phase 1's code boundary is implemented in the CLI and library (the container profile, the
`--repo-bundle` input, the refusal artifact path and the provider seam); no image is published, no orchestrator path
launches a container, and this document grants no new authority.

**Scope:** the runtime that executes one review invocation. It does not change the `reviewer` role, the review engine,
the artifact contract or the federation identity model.

## Why this record exists

L1 and L1.1 merged a caller-facing library and CLI (`runReviewInvocation()`, `dsh-review`) that turn one
`review.invocation/0` envelope into one `review.run/1` artifact and a `review.receipt/1`. The runtime that executes them
is still undecided. The current host path runs PR-Agent as a child of the orchestrator process; it is convenient for the
agent's own pull request, but it has no per-job filesystem boundary, no pinned dependency environment, no egress policy
and no independent way to say which code produced a review.

This record proposes a **reviewer-only, one-shot container** as the next runtime. It deliberately does not turn the
reviewer into a Worker, a scheduler or an authority. The caller remains DSH; the container executes and reports; the
review receipt remains advisory.

Related work:

- #249 — the runner packaging follow-up after L1.1;
- #222 — the execution boundary, isolation, egress and cancellation;
- #220 — reviewer identity above the replaceable engine;
- #216 — the independent PAP verifier;
- `ops/019-review-invocation-contract.md` — the invocation/artifact/receipt contract;
- `docs/016-reviewer-workflow.md` — the review workflow and its refusals.

## Role versus runtime

The container is **not a new role**. In this repository the roles are:

| Role | Runtime today | Authority |
| --- | --- | --- |
| orchestrator / main Session | DSH Session | routes and decides; no direct code write |
| worker | DSH Session per Ticket | writes, verifies and may open a pull request |
| reviewer | `dsh-superagent-reviewer` Session, and the in-process review path | read-only, advisory; no write, comment, approval or merge |
| router | DSH Session | routing only |

`researcher` is not a role in this repository. A future researcher role needs its own authority model; it is not a
synonym for this container.

The reviewer role gets a second **execution profile**:

| Profile | What runs | Session | Tool surface | Output |
| --- | --- | --- | --- | --- |
| reviewer Session | the reviewer preset and its read-only tools | yes | read/search/todo/skill | a review record through the host path |
| review-engine runner | `dsh-review` and a pinned PR-Agent in a container | no | one fixed entrypoint | `review.run/1` + `review.receipt/1` |

Both profiles answer the same question under the same advisory authority. They differ in how the engine is packaged, not
in what the reviewer is allowed to decide. A container must not grow a shell for the caller, a write token, a comment
tool or a merge path.

`docs/design/worker-runtime-adr.md` already names the runtime families: `WorkerRuntime` (long-lived, credential broker)
and `RemoteExecutionBackend` (one-shot, no LLM credentials, FER). This container is a third, review-specific profile in
the one-shot family: it is **not** a `WorkerRuntime` and **not** a `RemoteExecutionBackend`. It is an execution profile
of the reviewer role, not a new runtime class.

`review.invocation/0` already has `source.runner: { id, runId }`, which attributes whatever started the invocation. The
container image does not replace that field and is not a second invocation source. The proposed image name is
`review-engine-runner`, so "runner" in this record does not collide with `source.runner`.

## Decision

1. **One-shot, review-engine-only image.** The image contains the Node CLI/library, Python and PR-Agent, and nothing that
   writes to GitHub. One invocation, one container, one exit.
2. **The caller chooses policy, not the caller-supplied envelope.** The orchestrator selects an image digest from an
   operator-controlled allowlist and verifies its signature before launch. `ReviewInvocationSchema` is a `strictObject`;
   a peer cannot add an `image`, `command` or `mount` field, and those fields stay out of the envelope. The image profile,
   not the launcher, pins `--engine-command` and the PR-Agent version.
3. **The container receives a read-only repository bundle, a read-only invocation bundle and a writable output
   directory.** It gets no Git credential, no DSH service secret, no provider config file, no host socket and no ambient
   home directory.
4. **The provider credential is a named exception with a forced migration path.** Phase 4a runs real PR-Agent on a
   trusted host/CI runner with the key in a named environment allowlist. Phase 4b inside FER requires a model gateway or
   credential broker before the first model call; a provider key in a FER worker is forbidden, not merely discouraged.
   The key is never baked into the image, written into a file in the container or written into the artifact.
5. **DSH decides.** A passing receipt is evidence, not publication authority. No container path comments, approves or
   merges.
6. **FER is an optional execution backend, not the definition of this runtime.** FER can run the image when the job is
   credential-free. FER is the default from phase 3, but only for credential-free jobs; a model-backed PR-Agent needs
   the phase 4a trusted runner or the phase 4b gateway.

The L1.1 library/CLI, `--dry-run`, the refusal artifact and the review receipt already exist. New contract in this
record: the `--repo-bundle` input, the `--profile container` argument set, the `runner` block (including the bundle
digest), the image allowlist and the phase-4 model path. Phase 1 implemented the first two (see "Phase 1 as built"
below); the `runner` block, the image and every later phase remain design-only.

## Architecture

```text
peer / DSH orchestrator
  │  review.invocation/0 + signed delegation
  │  image digest from policy
  ▼
review-engine runner (one-shot container)
  │  read-only /work: invocation, delegation, issuer key, repo bundle
  │  read-only checkout /tmp/repo (created from the bundle)
  │  provider env allowlist, no Git token
  │  fixed entrypoint: dsh-review
  ▼
review.run/1 + review.receipt/1
  │
  ▼
consumer verifies the receipt; publication is a separate decision
```

The orchestrator is allowed to be the launcher, but it is not required to be. A CI job, a local operator or a future
federation runner can launch the same image with the same inputs. The contract is the envelope and the two output
documents, not the process tree.

## Image contract

Proposed image name: `ghcr.io/agent-federation/review-engine-runner`.

### Contents

- Node 26.15.1 and `lib/review-runner.js` (the built `dsh-review` bin); Node 24 is a compatibility
  gate for the plugin, not the image runtime;
- Python 3.12 and a pinned `pr-agent==0.51.0` installation;
- Git and CA certificates (no credential helper, no GitHub CLI token);
- no DSH runtime, no Worker preset, no shell exposed as a caller tool.

The image must print its own version and the PR-Agent version at build/CI time, and the orchestrator should record the
image digest on the job. A runtime without a digest-pinned image is not a valid federation runner. The image profile
pins the engine command (`/opt/pr-agent/bin/pr-agent`) and the engine version. `--engine-command` and
`--engine-version` have no role in the container contract; the profile owns both values.

### Filesystem

| Path | Mode | Contents |
| --- | --- | --- |
| `/app` | read-only | Node entrypoint, `node_modules` needed by the CLI, PR-Agent venv |
| `/work` | read-only | `invocation.json`, `delegation.json`, `issuer.pem`, `repo.bundle` |
| `/tmp/repo` | writable, executable, tmpfs | checkout created from the bundle |
| `/out` | writable | `review.run.json`, `review.receipt.json` |

Run as an unprivileged UID, with a read-only root filesystem, `tmpfs` for `/tmp`, `--cap-drop=ALL`,
`no-new-privileges`, no Docker socket and no host bind mounts beyond `/work` and `/out`. The launcher creates `/out`
owned by the runner UID; the refusal artifact and the final artifact are the only things that must land there.

### Entrypoint

The current CLI expects an existing checkout. The image therefore needs one small contract addition:

```sh
# proposed; not implemented
dsh-review-container \
  --profile container \
  --invocation /work/invocation.json \
  --repo-bundle /work/repo.bundle \
  --out /out \
  --delegation /work/delegation.json \
  --issuer-key /work/issuer.pem \
  --engine-model gpt-4.1
```

The wrapper clones the bundle into `/tmp/repo`, then calls the existing `dsh-review --checkout /tmp/repo`. A
`--repo-bundle` option on the library/CLI is preferred over a shell wrapper because it keeps the input boundary in typed
code and testable. `--profile container` resolves the engine command and version from the image, rejects
`--engine-command` supplied by the launcher, does not take `--engine-version` at all, and rejects
`--engine-env-file`; the only provider configuration that crosses the boundary is the named environment allowlist.

`--out` must be writable by the runner even when the review is refused. The CLI's catch path must attempt a
refusal-shaped `review.run/1` before exiting non-zero; an empty `/out` plus a bare exit code is the failure this record
is trying to remove.

The bundle is produced by the caller from a clone that holds both pinned commits. It is content-addressed as one FER
input or one mounted file; the runner must not fetch a branch, a ref or a pull-request number.

### Environment

Only named variables cross the boundary:

- the provider key variable(s) the deployment already allowlists for PR-Agent;
- `HOME` pointing at a private writable directory;
- no GitHub token, no DSH database path, no broker token, no proxy credentials.

`env` is not a capability model. The container's authority comes from the absence of a write token and from the
reviewer role, not from what happens to be exported.

The provider key arrives only as the launcher's `--env` for the container. It is never mounted as
`--engine-env-file`, never written to `/work` or `/out`, and never exported by the entrypoint. The runner must also pass
the key as `suppliedSecrets` to `verifyArtifact`; otherwise `bundle/no-secrets` has nothing to compare and can only
pass.

Today `prAgentChildEnvironment` reads values from the literal `env` map or `--engine-env-file`; it does **not** inherit
`process.env`. Phase 1's container profile therefore has to read the named key from the process environment and put it
in `PrAgentSetting.env` before `prAgentEngine`; otherwise the container has the key but PR-Agent never receives it.

### Network

- fake engine, `--dry-run` and fixture tests: `deny_all`;
- real model call: an explicit `allowlist` to the provider endpoint only;
- never `allow_all`;
- no GitHub write or Git fetch from the container.

`prAgentEnvNameAllowed` does not reject endpoint variables such as `*_BASE_URL`, `OPENAI_API_URL` or `CONFIG__*` today.
Until the image fixes the endpoint or a gateway exists, model egress is **best-effort**, not a proven policy. That is
one more reason phase 4b waits for the gateway.

## Supply chain and signing

The image is published only by CI, never from a developer workstation:

1. Build from the merge commit, with the base image and Python packages pinned by digest/hash.
2. Push by digest to GHCR; no `latest` is a launchable reference.
3. Sign keyless with cosign/OIDC and attach SBOM and provenance attestations.
4. The orchestrator verifies signature, the workflow path and `refs/heads/main` (or the release tag), and the digest
   against its policy before launch. The digest pinned in the Dockerfile, the registry-resolved digest and the
   launcher's expected digest are distinct facts; the launcher records the one it used and refuses a disagreement.
5. The review artifact records the runner image digest that actually ran.

Three evidence layers must stay distinct:

| Layer | Proves | Does not prove |
| --- | --- | --- |
| image signature / provenance | this digest was built by this CI identity from this source | that the container behaved correctly |
| `review.receipt/1` | artifact structure, delegation, engine mapping, anchors, secrets | that the image or the host was isolated |
| FER receipt (when used) | bounded execution facts, lifecycle and declared input/output digests | semantic correctness, provider attestation or review authority |

A signature on an image is not a signature on a review. Do not collapse the layers into one `PASS`.

### Proposed artifact fact

Add an optional `runner` block to `review.run/1`:

```json
{
  "runner": {
    "image": "ghcr.io/agent-federation/review-engine-runner@sha256:...",
    "digest": "sha256:...",
    "profile": "container",
    "checkoutDigest": "sha256:...",
    "bundleDigest": "sha256:..."
  }
}
```

The `runner` block belongs only in `review.run/1`; adding it to `review.invocation/0` would break the `strictObject`
envelope and the L1.1 delegation path. It stays **optional** in `review.run/1`: `--profile container` always writes it
with `checkoutDigest`/`bundleDigest`, while the current host path may omit it, so fixtures and existing artifacts do not
start failing `bundle/schema` on an unversioned schema. The receipt can check `runner/digest` only when the launcher
supplies an explicit expected digest; `verifyArtifact` currently accepts only the repository/PR/commit expectation, so
that argument must land with the block. The image signature is verified by the launcher before the envelope is
accepted. The bundle and the reviewed checkout need their own digests for the bundle-versus-mount choice to be
verifiable; one field for each, same slice. This is phase-1 work, not L1.1.

## Credentials and FER

### GitHub Actions on Sandcovery

Sandcovery CI is a **GitHub Actions runner**, not the FER execution API. Setting
`runs-on: sandcovery/4x16:cheapest` gives the job a fresh x64 Linux runner with Docker, Compose,
Buildx, Git, Python, GCC and Make; Node is not preinstalled, so a job that runs the CLI directly
needs `actions/setup-node` first. Runners have a one-hour TTL and are replaced after the job, so
they fit a bounded review but not a persistent agent.

This is a usable launch path for the review-engine runner once the image exists:

- pull `ghcr.io/agent-federation/review-engine-runner@sha256:...` and run one container; the workflow is the launcher,
  so it must run `cosign verify` with the pinned workflow/ref identity and pass the **verified** digest to the
  container run, not the tag it pulled;
- keep `permissions: contents: read`, use `pull_request` (not `pull_request_target`) and do not
  give fork PRs a provider key;
- upload `review.run.json` and `review.receipt.json` as artifacts, with a bounded
  `timeout-minutes`;
- pin every action by SHA, and treat the job's network as a trusted-CI boundary, not as FER's
  explicit egress policy.

A direct-install job (setup-node + pip install + `node lib/review-runner.js`) is not a shortcut on this path: it has no
image digest and no signature to verify, so its receipt would have no `runner` block and would be display-only evidence.
Use it for fixtures and local tests, not for a trusted model-backed review.

A Sandcovery CI job produces **no FER receipt**. It is the near-term trusted-CI model path, not a
replacement for the FER execution contract; the two entry points must not be described as the same
runtime.

FER's contract says `env` is for non-secret values and its architecture gate requires a credential-free worker. PR-Agent
needs a provider key for the model call. These statements are both correct, and they conflict. The design therefore
splits the work:

| Stage | Runs where | Credential | Evidence |
| --- | --- | --- | --- |
| dry run / fake engine / static preparation | optionally FER | none | FER receipt + no review receipt (or unverified) |
| real model-backed review, near term (phase 4a) | trusted host or CI runner | provider key in a named allowlist | review receipt |
| real model-backed review inside FER (phase 4b) | FER + model gateway | no provider key in the worker; gateway holds it | FER receipt + review receipt, after a broker design |
| any review that writes to GitHub | not this runtime | — | refused by role |

The FER mapping, once attempted, should look like one `ExecutionRequest`:

- `command`: the container entrypoint with a repo bundle and invocation inputs;
- `inputs`: `invocation.json`, `delegation.json`, `issuer.pem`, `repo.bundle` (at most 16 artifacts);
- `image`: the digest-pinned review-engine image;
- `egress`: `deny_all` for credential-free runs; an allowlist to the gateway only in phase 4b; never `allow_all`;
- `limits`: TTL and command timeout matching the review budget; `maxOutputBytes` large enough for the artifact and raw
  claim, but not unbounded;
- `expectedOutput`: `/out/review.run.json`, `/out/review.receipt.json`;
- `producerClaims`: claims about the runner, never a substitute for `review.receipt/1`.

FER does not know `review.invocation/0` or the delegation. The adapter in DSH is responsible for that mapping and for
keeping the FER receipt next to the review receipt. FER must not run the DSH coordinator, and it must not become the
review authority.

Two details matter for phase 4b. `env` is not the leak; **secret values** are. A named env map is already part of the
invocation and the FER envelope, so the rule is "no provider key in the FER worker", not "no env at all". And DSH's
FER-owned validator records `fer-poc.check.egress/1`, which compares the request with the policy reported in the
receipt; it is consistency, not proof of enforcement. That is why phase 4b may allowlist only the gateway and must not
use `allow_all`.

## Failure and refusal behavior

| Condition | Result |
| --- | --- |
| image pull or signature verification fails | refuse before opening the envelope; no artifact, no review |
| invocation invalid, `attested` mode | existing usage refusal; no artifact |
| checkout remote or ancestry mismatch | `fail` receipt, no review |
| engine refusal | `unverified` artifact with `refusal`; receipt keeps `refusal/engine`; no empty directory |
| `--out` unwritable or the CLI catches a refusal | phase 1 must attempt a refusal-shaped `review.run/1` and exit non-zero; an empty `/out` plus exit 2 is not acceptable |
| timeout / container killed | typed refusal when the runner can write one; otherwise the launcher records a failed execution and no review |
| output missing or over `maxOutputBytes` | `INCOMPLETE`/refusal; never a partial pass |
| supplied secret found in the artifact | `fail: bundle/no-secrets`, including a refusal message |
| receipt `fail` | no publication, no merge, no follow-up action from this runtime |

The runner must try to write a refusal artifact before exit, but a killed process cannot be required to do so. The
launcher's failure record covers that case and must not be presented as a review.

## Phase 1 as built

`dsh-review` (and `runReviewInvocation()`) take exactly one repository input, `--checkout` or `--repo-bundle`, and an
engine profile, `--profile host` (the default, the operator's own runner) or `--profile container`.

- **The container profile owns the engine.** `--engine-command`, `--engine-version` and `--engine-env-file` are
  refused; the command (`/opt/pr-agent/bin/pr-agent`) and the PR-Agent version are constants of
  `src/review/engines/container-profile.ts`. The launcher still chooses `--engine-model`, the timeout from the
  envelope's budget, and the provider allowlist names.
- **The provider key crosses as the environment only.** The profile reads the allowlisted names (`--engine-env-names`,
  default `OPENAI__KEY,CONFIG__MODEL`) from the container process environment into `PrAgentSetting.env`, refuses a name
  `prAgentEnvNameAllowed` rejects, an empty value and a value over the limit. It writes no provider file, and it refuses
  to run as root; every temporary directory it makes is `0700` and removed with the run.
- **The secret scan is the image's list, not the engine's.** `verifyArtifact` receives as `suppliedSecrets` only the
  values of the image's secret names (`OPENAI__KEY`), never a configuration value: `CONFIG__MODEL` is a model name the
  artifact records on purpose (`job.engine.finderModel`), so scanning for it would fail every ordinary container review at
  `bundle/no-secrets`, while a key that reached the artifact is always found. Both lists are constants of the profile
  module, so a launcher can widen neither and narrow neither.
- **A repository bundle is refused before the engine runs** when it is not a bundle, when its clone leaves it shallow,
  when the clone is partial (promisor, blobless or treeless), when its head is not the delegated head, or when a pinned
  commit is absent from the clone. The runner fetches with the local-clone optimisation disabled
  (`clone.local=false`), so an object the bundle does not carry cannot appear in the clone through a hardlink to the
  caller's repository. It clones into a private directory, checks out the head as a worktree of the bare clone, and
  removes both afterwards on success, on a refusal and on a thrown error.
- **A refusal always leaves an artifact for an accepted envelope.** The CLI catch path writes a refusal-shaped
  `review.run/1` (the envelope, a `job` without a diff, no `result`, a `refusal`) and the receipt it verifies into,
  and exits `2`; an unwritable `--out` is reported by the directory it names. A usage error before the envelope is
  accepted still writes nothing.
- **Not built here:** the image, GHCR, cosign, the `runner` block and its expected-digest argument, FER, and the
  endpoint refusal (`*_BASE_URL`-style names remain allowlistable). The network stays best-effort until phase 4b.
- **As built locally (#255):** `docker/review-runner/Dockerfile` packages this profile as `review-engine-runner` — Node
  26.15.1 and `lib/review-runner.js` (from the `node:26.15.1-bookworm-slim` CLI stage), Python 3.12 (bookworm-backports,
  because bookworm's own `python3` is 3.11) and `pr-agent==0.51.0` in `/opt/pr-agent`, an unprivileged `runner`
  (uid 10001), `/app` and `/work` read-only, `/out` writable by the runner, `/tmp` a writable and executable tmpfs, and
  the fixed entrypoint `docker/review-runner/review-runner-entrypoint` that runs `dsh-review --profile container` with no
  caller argument. The entrypoint takes three values from the launcher's environment: `REVIEW_REMOTE` (required, the
  repository a bundle cannot assert itself), `REVIEW_MODEL` and `REVIEW_ENGINE_ENV_NAMES` (the provider allowlist,
  narrowed to the names the launcher actually supplies — the CLI refuses an allowlisted name with no value, so a
  credential-free run passes `CONFIG__MODEL` alone). `scripts/review/container-smoke.sh` builds the image and runs a
  fake engine through it; `docs/runbooks/review-pr-agent.md` section 5 has the commands. Still not built: GHCR, cosign,
  the `runner` block and its expected-digest argument, FER, the endpoint refusal, and any provider key.

## Phase 2 as built (#257)

The image of #255 is published, signed and admitted by policy, and by nothing else:

- **Publication.** `.github/workflows/review-image.yml` runs on a push to `main` (and on an operator `workflow_dispatch`
  of `main`). It builds `docker/review-runner/Dockerfile` from that commit, resolves the two base tags to the digests they
  name and passes them as build arguments, pushes to `ghcr.io/agent-federation/review-engine-runner` with the one tag
  `sha-<full commit>` and by digest, and signs the digest with cosign keyless through the job's OIDC token. No `latest` and
  no moving alias is ever pushed. The signing identity is `…/.github/workflows/review-image.yml@refs/heads/main` and is
  fixed in the workflow, not taken from the event; a run at another ref fails before signing. The job's permissions are
  `contents: read`, `packages: write` and `id-token: write`; it reads no repository secret, no provider key and no personal
  token, and it calls no model.
- **Evidence.** SLSA v1 build provenance and an SPDX SBOM are attested on the same digest with the same identity and read
  back with `cosign verify-attestation` before the run ends. Both describe the build inputs; neither is a vulnerability
  inventory nor a statement about the container's behaviour.
- **The allowlist.** `ops/reviewer-image.digests.json` is read by `src/ci/reviewer-image.ts` and enforced by
  `scripts/review/verify-image.ts` (`pnpm verify:review-image`). It names only this repository, only
  `review-image.yml@refs/heads/main` and only the GitHub OIDC issuer, and refuses a tag, `latest`, an unlisted digest, a
  retired digest, another repository, another workflow or ref, another issuer, a malformed digest or source revision, a
  duplicate id and a duplicate digest. The release workflow prints the entry for the digest it just published but never
  writes the file: an entry becomes active in a reviewed pull request. A launcher verifies the digest with the identity
  arguments the allowlist names before it runs anything, and runs the verified digest, never a tag.
- **Rollback** is a reviewed status change — the withdrawn entry becomes `retired`, the earlier image's entry becomes
  active again — documented in `docs/runbooks/review-pr-agent.md` section 6.
- **Not built here:** no run has published a digest yet, so the allowlist ships empty and admits nothing; the `runner`
  block and its expected-digest argument, FER, the endpoint refusal, the provider key and the Sandcovery CI workflow
  (#258) remain open. `docs/design/reviewer-runtime-container.md` phase 3 therefore has an image to pull and a policy to
  satisfy, and no admitted digest until a human adds one.


## Non-goals

- A general-purpose container runtime, scheduler, queue or worker pool.
- A Worker or a researcher role.
- Posting, approving, merging, pushing or commenting.
- Proving OS isolation, provider attestation or egress enforcement. FER `PASS` and the image signature do not prove
  those either.
- A credential broker. That is a separate design; until it exists, model-backed PR-Agent does not run in FER.
- Replacing `review.receipt/1` with a container signature or a FER receipt.

## Rollout

| Phase | Work | Gate |
| --- | --- | --- |
| 0 | this record | review by AI lead and `@it-start`; no code |
| 1 | local container with fake engine, no GHCR | non-root, read-only, bundle→worktree, `/out` owned by the runner, artifact/receipt, no credentials; no push |
| 2 | signed GHCR image, digest policy (**built in #257**: workflow, allowlist, verifier) | cosign verify, no `latest`, launcher refuses an unverified digest; still fake engine. Open until a `main` run has published a signed digest that a reviewed pull request has admitted |
| 3 | FER credential-free POC | same image, `egress: deny_all`, repo bundle, FER receipt + review receipt; no provider key |
| 4a | trusted host/CI real PR-Agent | provider key only in the trusted runner; review receipt; no FER |
| 4b | FER + model gateway | mandatory gateway/broker before the first model call; no provider key in the worker; #222 |

Phase 1 is code-only in this repository; the image it describes is the phase-2 build. Phase 1 and 2 do not need FER. Phase 3 does not need a provider key. Phase 4a starts real reviews without FER; phase 4b
is blocked until a gateway/broker exists.

## Decisions taken from the design review

1. The image/profile is **`review-engine-runner`**; `source.runner` keeps its existing meaning and is not replaced.
2. The input is a **full, non-shallow `git bundle`**. The caller's clone must hold both commits; the bundle and the
   extracted worktree must be one repository; `.git` is reachable read-only inside the tmpfs. No partial/blobless/
   treeless bundles. `runReviewInvocation` needs `cat-file -e`, `merge-base --is-ancestor` and `diff`; a shallow or
   partial bundle fails at the worktree/diff step.
3. The `runner` block belongs only in `review.run/1`, with phase 1, an explicit expected-digest argument, and bundle and
   checkout digests. It is not added to `review.invocation/0`.
4. Direct Docker/podman for phases 1–2; **FER is the default from phase 3**. Direct launch is not the long-term
   default; process/cleanup policy is what FER already owns.
5. GHCR package is owned by this repository. The signing identity is the release workflow on `refs/heads/main` (or the
   release tag); the digest allowlist is checked in (#257: `ops/reviewer-image.digests.json`, whose reader refuses any
   other ref than `refs/heads/main`) and updated by a reviewable pull request, never by a bot pushing a digest directly.
6. A provider key in the trusted runner comes first (phase 4a). A gateway/broker is **mandatory** before any model call
   inside FER (phase 4b).
7. No second input for the deletion path; missing paths are already `limitations`. A previous reviewed head for an
   unchanged delta can be a later envelope field, never a phase 1–3 prerequisite.

## Blocking before phase-1 code

1. The image profile pins `/opt/pr-agent/bin/pr-agent` and the PR-Agent version; the launcher cannot override
   `--engine-command` or `--engine-version`.
2. `--engine-env-file` is not mountable in the container. The provider key arrives only as launcher `--env`, and the
   entrypoint never writes it to disk.
3. `--engine-env-names` cannot today block endpoint variables such as `*_BASE_URL`/`OPENAI_API_URL`/`CONFIG__*`. The
   image fixes the endpoint, or model egress stays best-effort until the gateway.
4. The CLI catch path writes a refusal-shaped `review.run/1` and exits non-zero; an empty `/out` plus exit 2 is not a
   refusal.
5. The runner passes the provider key as `suppliedSecrets` to `verifyArtifact`, so `bundle/no-secrets` can actually
   fail.
6. `/tmp` is executable (the adapter creates its `mkdtemp` workspace and `HOME` there); Node is pinned at 26.15.1 in the
   image, while 24 remains only the plugin compatibility gate. The bundle is full and non-shallow, and the extracted
   worktree is the same repository as the bundle. The launcher creates `/out` owned by the runner UID.

## Decision requested from the AI lead

Approve phase 1 as a **local, fake-engine container POC with no GHCR publication and no provider key**, with the six
blocking amendments above as its acceptance criteria, including the bundle-to-worktree step and `/out` ownership. That
proves the image/filesystem/artifact boundary without settling the model path; phase 4a can follow on a trusted runner
while phase 4b waits for #222.

## References

- [`ops/019-review-invocation-contract.md`](../../ops/019-review-invocation-contract.md)
- [`docs/016-reviewer-workflow.md`](../016-reviewer-workflow.md)
- [`docs/019-reviewer-identity.md`](../019-reviewer-identity.md)
- [FER PoC](https://github.com/agent-federation/fer-poc)
- [FER contract](https://github.com/agent-federation/fer-poc/blob/main/src/contract.ts)
- [FER architecture gate](https://github.com/agent-federation/fer-poc/blob/main/docs/architecture-gate.md)
