# Phase-1 run evidence (#254)

This is the run record of the container profile, the provider seam, the refusal artifact and the repository-bundle
refusals, captured on the ticket's branch with a fake PR-Agent and a dummy provider value. It is not an image, a
publication or a real provider call.

## How it was captured

From the repository root, with a scratch directory and an evidence directory:

```sh
PHASE1_WORK=/tmp/phase1 PHASE1_EVIDENCE=/tmp/phase1-out \
  sh dsh-broker/__tests__/fixtures/runtime-container-phase1/capture.sh
```

The script builds one repository with a base and a head that touch `src/math.ts`, bundles the head, writes the
`review.invocation/0` envelope (`envelope.mjs`), and runs `scripts/review/run.ts`. Its engine is
`dsh-broker/__tests__/fixtures/runtime-container-phase1/fake-pr-agent.mjs`: a Node script that records the environment it
was handed and writes the captured PR-Agent shape, echoing the provider value into the issue text on purpose.

## What the capture shows

| Run | Result |
| --- | --- |
| `--profile container` with `--engine-command` / `--engine-version` / `--engine-env-file` | exit 2, the profile's sentence, no output directory (`profile-refusals/`) |
| `--profile container` as root on this host | exit 2, "must run as the image's unprivileged user" (`profile-refusals/root.*`) |
| A bundle input, host profile, dummy key in `--engine-env-names` | `review.run/1` with the echoed key in its raw claim; the CLI verifies it into `verdict: unverified` because the host profile supplies no secret to the scan (`provider-seam/`) |
| The same artifact re-verified with the value as a supplied secret | `bundle/no-secrets` fails, verdict `fail`; the value is absent from the receipt text (`provider-seam/no-secrets.json`) |
| The same run re-verified with no supplied secret, as the CLI itself verifies a host-profile run | `bundle/no-secrets` passes: the host profile supplies no secret unless `verification.mode: chain` runs through the CLI catch path |
| An engine that exits 7 after the envelope was accepted | `review.run.json` with a `refusal` and no `result`, `review.receipt.json` verdict `unverified`, exit 2 (`refusal-artifact/`) |
| A shallow bundle; a blobless bundle; a bundle of another repository's head | exit 2 with one sentence each, before the engine runs (`bundle-refusals/`) |

The fake engine also records the environment it was handed; that record is not kept with the evidence, because it is the only place the key, the model name and the token would be written. Nothing the token reaches is in any captured file, and the key appears only in the artifact the scan rejects.

## Limits

The container profile's success path (an unprivileged run that reaches the image's engine) is covered by
`tests/review-invocation-container.spec.ts` on an unprivileged host, and by the profile's in-process resolution here.
Nothing in this capture proves OS isolation, egress policy or a real provider call: those are phase 2 and #222.
