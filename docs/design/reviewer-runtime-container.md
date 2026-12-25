# Reviewer runtime container

**Status:** Proposed, design-only. No image is published, no orchestrator path launches a container, and this document
grants no new authority.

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
| reviewer runner | `dsh-review` and a pinned PR-Agent in a container | no | one fixed entrypoint | `review.run/1` + `review.receipt/1` |

Both profiles answer the same question under the same advisory authority. They differ in how the engine is packaged, not
in what the reviewer is allowed to decide. A container must not grow a shell for the caller, a write token, a comment
tool or a merge path.

## Decision

1. **One-shot, reviewer-only image.** The image contains the Node CLI/library, Python and PR-Agent, and nothing that
   writes to GitHub. One invocation, one container, one exit.
2. **The caller chooses policy, not the caller-supplied envelope.** The orchestrator selects an image digest from an
   operator-controlled allowlist and verifies its signature before launch. A peer cannot request an arbitrary image,
   command or mount through `review.invocation/0`.
3. **The container receives a read-only checkout, a read-only invocation bundle and a writable output directory.** It
   gets no Git credential, no DSH service secret, no host socket and no ambient home directory.
4. **The provider credential is an explicit exception, not a capability grant.** It is passed through a named allowlist
   (or, later, a model gateway); it is never baked into the image or written into the artifact.
5. **DSH decides.** A passing receipt is evidence, not publication authority. No container path comments, approves or
   merges.
6. **FER is an optional execution backend, not the definition of this runtime.** FER can run the image when the job is
   credential-free; a model-backed PR-Agent needs a broker or a trusted runner outside FER.

## Architecture

```text
peer / DSH orchestrator
  │  review.invocation/0 + signed delegation
  │  image digest from policy
  ▼
reviewer runner (one-shot container)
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

Proposed image name: `ghcr.io/agent-federation/dsh-reviewer`.

### Contents

- Node 26 runtime and `lib/review-runner.js` (the built `dsh-review` bin);
- Python 3.12 and a pinned `pr-agent==0.51.0` installation;
- Git and CA certificates (no credential helper, no GitHub CLI token);
- no DSH runtime, no Worker preset, no shell exposed as a caller tool.

The image must print its own version and the PR-Agent version at build/CI time, and the orchestrator should record the
image digest on the job. A runtime without a digest-pinned image is not a valid federation runner.

### Filesystem

| Path | Mode | Contents |
| --- | --- | --- |
| `/app` | read-only | Node entrypoint, `node_modules` needed by the CLI, PR-Agent venv |
| `/work` | read-only | `invocation.json`, `delegation.json`, `issuer.pem`, `repo.bundle` |
| `/tmp/repo` | writable, tmpfs | checkout created from the bundle |
| `/out` | writable | `review.run.json`, `review.receipt.json` |

Run as an unprivileged UID, with a read-only root filesystem, `tmpfs` for `/tmp`, `--cap-drop=ALL`,
`no-new-privileges`, no Docker socket and no host bind mounts beyond `/work` and `/out`.

### Entrypoint

The current CLI expects an existing checkout. The image therefore needs one small contract addition:

```sh
# proposed; not implemented
dsh-review-container \
  --invocation /work/invocation.json \
  --repo-bundle /work/repo.bundle \
  --out /out \
  --delegation /work/delegation.json \
  --issuer-key /work/issuer.pem \
  --engine-command /opt/pr-agent/bin/pr-agent \
  --engine-model gpt-4.1
```

The wrapper clones the bundle into `/tmp/repo`, then calls the existing `dsh-review --checkout /tmp/repo`. A
`--repo-bundle` option on the library/CLI is preferred over a shell wrapper because it keeps the input boundary in typed
code and testable.

The bundle is produced by the caller from a clone that holds both pinned commits. It is content-addressed as one FER
input or one mounted file; the runner must not fetch a branch, a ref or a pull-request number.

### Environment

Only named variables cross the boundary:

- the provider key variable(s) the deployment already allowlists for PR-Agent;
- `HOME` pointing at a private writable directory;
- no GitHub token, no DSH database path, no broker token, no proxy credentials.

`env` is not a capability model. The container's authority comes from the absence of a write token and from the
reviewer role, not from what happens to be exported.

### Network

- fake engine, `--dry-run` and fixture tests: `deny_all`;
- real model call: an explicit `allowlist` to the provider endpoint only;
- never `allow_all`;
- no GitHub write or Git fetch from the container.

## Supply chain and signing

The image is published only by CI, never from a developer workstation:

1. Build from the merge commit, with the base image and Python packages pinned by digest/hash.
2. Push by digest to GHCR; no `latest` is a launchable reference.
3. Sign keyless with cosign/OIDC and attach SBOM and provenance attestations.
4. The orchestrator verifies signature, identity and digest against its policy before launch.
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
    "image": "ghcr.io/agent-federation/dsh-reviewer@sha256:...",
    "digest": "sha256:...",
    "profile": "container"
  }
}
```

The receipt can only check `runner/digest` against a caller-supplied expected digest; the image signature itself is
verified by the launcher before the envelope is accepted. Without an expected digest the check is not a proof; the
artifact may still record the observed value. This is a proposal for a follow-up slice, not part of L1.1.

## Credentials and FER

### GitHub Actions on Sandcovery

Sandcovery CI is a **GitHub Actions runner**, not the FER execution API. Setting
`runs-on: sandcovery/4x16:cheapest` gives the job a fresh x64 Linux runner with Docker, Compose,
Buildx, Git, Python, GCC and Make; Node is not preinstalled, so a job that runs the CLI directly
needs `actions/setup-node` first. Runners have a one-hour TTL and are replaced after the job, so
they fit a bounded review but not a persistent agent.

This is a usable launch path for the reviewer runner once the image exists:

- pull `ghcr.io/agent-federation/dsh-reviewer@sha256:...` and run one container, or install Node
  and the pinned PR-Agent venv directly in the job;
- keep `permissions: contents: read`, use `pull_request` (not `pull_request_target`) and do not
  give fork PRs a provider key;
- upload `review.run.json` and `review.receipt.json` as artifacts, with a bounded
  `timeout-minutes`;
- pin every action by SHA, and treat the job's network as a trusted-CI boundary, not as FER's
  explicit egress policy.

A Sandcovery CI job produces **no FER receipt**. It is the near-term trusted-CI model path, not a
replacement for the FER execution contract; the two entry points must not be described as the same
runtime.

FER's contract says `env` is for non-secret values and its architecture gate requires a credential-free worker. PR-Agent
needs a provider key for the model call. These statements are both correct, and they conflict. The design therefore
splits the work:

| Stage | Runs where | Credential | Evidence |
| --- | --- | --- | --- |
| dry run / fake engine / static preparation | optionally FER | none | FER receipt + no review receipt (or unverified) |
| real model-backed review, near term | trusted host or CI runner | provider key in a named allowlist | review receipt |
| real model-backed review inside FER, later | FER + model gateway | no provider key in the worker; gateway holds it | FER receipt + review receipt, after a broker design |
| any review that writes to GitHub | not this runtime | — | refused by role |

The FER mapping, once attempted, should look like one `ExecutionRequest`:

- `command`: the container entrypoint with a repo bundle and invocation inputs;
- `inputs`: `invocation.json`, `delegation.json`, `issuer.pem`, `repo.bundle` (at most 16 artifacts);
- `image`: the digest-pinned reviewer image;
- `egress`: `deny_all` for credential-free runs; an allowlist only after the credential problem is solved;
- `limits`: TTL and command timeout matching the review budget; `maxOutputBytes` large enough for the artifact and raw
  claim, but not unbounded;
- `expectedOutput`: `/out/review.run.json`, `/out/review.receipt.json`;
- `producerClaims`: claims about the runner, never a substitute for `review.receipt/1`.

FER does not know `review.invocation/0` or the delegation. The adapter in DSH is responsible for that mapping and for
keeping the FER receipt next to the review receipt. FER must not run the DSH coordinator, and it must not become the
review authority.

## Failure and refusal behavior

| Condition | Result |
| --- | --- |
| image pull or signature verification fails | refuse before opening the envelope; no artifact, no review |
| invocation invalid, `attested` mode | existing usage refusal; no artifact |
| checkout remote or ancestry mismatch | `fail` receipt, no review |
| engine refusal | `unverified` artifact with `refusal`; receipt keeps `refusal/engine`; no empty directory |
| timeout / container killed | typed refusal when the runner can write one; otherwise the launcher records a failed execution and no review |
| output missing or over `maxOutputBytes` | `INCOMPLETE`/refusal; never a partial pass |
| supplied secret found in the artifact | `fail: bundle/no-secrets`, including a refusal message |
| receipt `fail` | no publication, no merge, no follow-up action from this runtime |

The runner must try to write a refusal artifact before exit, but a killed process cannot be required to do so. The
launcher's failure record covers that case and must not be presented as a review.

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
| 1 | local container with fake engine, no GHCR | non-root, read-only, `/work`/`/out`, artifact/receipt, no credentials; no push |
| 2 | signed GHCR image, digest policy | cosign verify, no `latest`, launcher refuses an unverified digest; still fake engine |
| 3 | FER credential-free POC | same image, `egress: deny_all`, repo bundle, FER receipt + review receipt; no provider key |
| 4 | model path | trusted host/CI runner with a key, or a broker/gateway design under #222; real PR-Agent |

Phase 1 and 2 do not need FER. Phase 3 does not need a provider key. Phase 4 is the only phase that needs a decision
about how a model credential reaches a worker.

## Open questions for review

1. Is `reviewer runner` the right name, or should the image be `review-engine-runner` to avoid implying a new role?
2. Should the container input be a `git bundle`, a tar archive, or a read-only mounted checkout? The bundle is smallest
   and portable; a mounted checkout is simpler locally; a tar is simplest to produce but larger.
3. Should `runner.image`/`runner.digest` be part of `review.run/1` in the same slice as the container, or a separate
   schema change?
4. Does the orchestrator launch containers directly (Docker/podman), delegate to FER, or both? Direct launch needs its
   own process/cleanup policy; FER already has lifecycle and receipts.
5. Who owns the GHCR package and the signing identity, and where is the digest allowlist stored?
6. For the model path, do we accept a provider key in a trusted runner first, or block real PR-Agent until a gateway
   exists?
7. Is a read-only repo bundle enough for the delta/deletion paths, or does the runner need the previous reviewed head
   as a second input?

## References

- [`ops/019-review-invocation-contract.md`](../../ops/019-review-invocation-contract.md)
- [`docs/016-reviewer-workflow.md`](../016-reviewer-workflow.md)
- [`docs/019-reviewer-identity.md`](../019-reviewer-identity.md)
- [FER PoC](https://github.com/agent-federation/fer-poc)
- [FER contract](https://github.com/agent-federation/fer-poc/blob/main/src/contract.ts)
- [FER architecture gate](https://github.com/agent-federation/fer-poc/blob/main/docs/architecture-gate.md)
