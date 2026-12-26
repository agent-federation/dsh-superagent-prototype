#!/usr/bin/env bash
# The validator's input-contract check for the Sandcovery CI review workflow (#258, .github/workflows/review-smoke.yml):
# the documents the keyed lane prepares, generated and checked with no provider call.
#
#   scripts/review/ci-smoke.sh dry-run --work <abs-dir> [--keep]
#
# `dry-run` takes the two steps the keyed lane takes before its container, on a fixture instead of a pull request:
#
#   1. `scripts/review/prepare-ci-input.mjs` makes a two-commit fixture (a pinned identity, date and remote, one deleted
#      file) and then prepares the fixture's input contract with the workflow's own command: the full `git bundle`, the
#      `review.invocation/0` envelope and an ephemeral signed delegation;
#   2. the built CLI's container profile runs over that contract with a dummy `OPENAI__KEY` and the repository's fake
#      engine, the way `scripts/review/container-smoke.sh` runs the same profile on a host with no container engine. Two
#      roots are the harness's only substitution: the image's `/app` and `/opt/pr-agent` become a root under the work
#      directory. Every other profile constant — the engine version, the model, the provider allowlist — is the image's own.
#
#      The profile's engine command is an absolute `/opt/pr-agent/bin/pr-agent`, which this host does not have, so the
#      engine is *not* started here: the run reaches the profile's engine start and records its refusal. The fake engine
#      does start inside the image, which is what the workflow's own `review` lane is for; `docker/review-runner`'s fake
#      engine run is `scripts/review/container-smoke.sh`.
#
# What this proves, with no provider and no model reached: the input the keyed lane prepares is one the container profile
# accepts — the repository, the bundle and the chain resolve, the diff and the path set are the fixture's — and the key
# reaches the engine's named environment without being printed, written or recorded. What it does not prove: a container,
# a signed image, an engine that answers, or a model-backed review; those are the workflow's own steps and
# docs/runbooks/review-pr-agent.md, section 7.
#
# The work directory must be empty before the run, is never / or $HOME, and is removed unless `--keep` is given. The
# fixture's Git identity, dates and remote are pinned, so two runs prepare the same contract.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DUMMY_KEY='sk-dry-run-not-a-real-key'
MODEL='openai/deepseek-v4.1-flash-1017'
KEEP=0
WORK=
MODE=

usage() { sed -n '2,24p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
die() { echo "ci-smoke: $*" >&2; exit 2; }
need_value() { [[ "$#" -ge 2 ]] || die "$1 needs a value"; }

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    dry-run) MODE=dry-run; shift ;;
    --work) need_value "$@"; WORK="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done
[[ -n "$MODE" ]] || { usage >&2; exit 2; }
[[ -n "$WORK" ]] || die "--work is required"
[[ "$WORK" = /* ]] || die "--work must be an absolute path"
# The work directory holds a checkout, its bundle and a signed delegation: it must be empty before the run and owned by the
# caller after it. It is never / or $HOME, and a non-empty one is refused rather than emptied.
case "$WORK" in
  /|"${HOME:-/nonexistent}") die "--work must not be / or \$HOME: $WORK" ;;
esac
mkdir -p "$WORK"
chmod 700 "$WORK"
if [[ -n "$(ls -A "$WORK")" ]]; then die "--work must be absent or empty: $WORK"; fi
cleanup() {
  if [[ "$KEEP" -eq 1 ]]; then echo "ci-smoke: --keep: the fixture stays in $WORK" >&2
  else rm -rf "$WORK"; fi
}
trap cleanup EXIT

for required in "$ROOT/lib/review-runner.js" "$ROOT/scripts/review/prepare-ci-input.mjs"; do
  [[ -f "$required" ]] || die "$required is missing; run pnpm build first (lib/ is generated)"
done

# The engine's own directory in the image, which the harness keeps empty: the profile's engine command is the absolute
# /opt/pr-agent/bin/pr-agent, so nothing here can start an engine, and the profile records that refusal after the contract.
app="$WORK/app"
engine="$WORK/opt/pr-agent"
mkdir -p "$app/lib" "$app/node_modules" "$engine/bin"
cp "$ROOT"/lib/*.js "$app/lib/"
if [[ -d "$ROOT/node_modules/zod" ]]; then cp -a "$ROOT/node_modules/zod" "$app/node_modules/"; fi

# 1. The fixture and its input contract, with the workflow's own helpers and its own command line.
fixtureFacts="$(node "$ROOT/scripts/review/prepare-ci-input.mjs" fixture --dir "$WORK/checkout")"
node -e '
  const facts = JSON.parse(process.argv[1])
  for (const name of ["dir", "repository", "prNumber", "base", "head", "remote"])
    if (facts[name] === undefined || facts[name] === "") { console.error(`::error::the fixture reported no ${name}`); process.exit(1) }
  if (facts.paths.length < 4) { console.error(`::error::the fixture diff has ${facts.paths.length} changed path(s), not the four it makes`); process.exit(1) }
  console.log(`fixture: ${facts.repository}#${facts.prNumber} ${facts.base.slice(0, 12)}..${facts.head.slice(0, 12)}, ${facts.paths.length} changed paths`)
' "$fixtureFacts"
field() { node -e 'process.stdout.write(String(JSON.parse(process.argv[1])[process.argv[2]]))' "$fixtureFacts" "$1"; }
repository="$(field repository)"
pr="$(field prNumber)"
base="$(field base)"
head="$(field head)"

prepared="$(node "$ROOT/scripts/review/prepare-ci-input.mjs" --checkout "$WORK/checkout" --out "$WORK/contract" \
  --repository "$repository" --pr "$pr" --base "$base" --head "$head" --label review-poc --model "$MODEL")"
node -e '
  const facts = JSON.parse(process.argv[1])
  const [repository, pr, base, head] = process.argv.slice(2)
  if (facts.repository !== repository || String(facts.prNumber) !== pr) { console.error("::error::the prepared input names another pull request"); process.exit(1) }
  if (facts.base !== base || facts.head !== head) { console.error("::error::the prepared input names other commits"); process.exit(1) }
  if (!String(facts.bundleDigest ?? "").startsWith("sha256:")) { console.error("::error::the prepared bundle has no digest"); process.exit(1) }
  if (facts.paths.length !== 4) { console.error(`::error::the prepared input names ${facts.paths.length} paths, not the four the fixture makes`); process.exit(1) }
  console.log(`input: ${facts.paths.length} changed paths, bundle ${facts.bundleDigest.slice(0, 19)}…`)
' "$prepared" "$repository" "$pr" "$base" "$head"
for required in repo.bundle invocation.json delegation.json issuer.pem; do
  [[ -f "$WORK/contract/$required" ]] || die "the input contract has no $required"
done

# 2. The container profile over that contract, with the dummy key only in the engine's named environment. The profile's
# engine command is the absolute /opt/pr-agent/bin/pr-agent, and this host has neither the image's filesystem nor that
# path; the profile's own refusal is therefore the expected outcome here. It is reached after the repository, the bundle and
# the chain resolved — the contract — and before any engine exists to call a provider.
mkdir -p "$WORK/documents"
set +e
output="$(OPENAI__KEY="$DUMMY_KEY" \
  CONFIG__MODEL="$MODEL" \
  DSH_REVIEW_APP="$app" \
  DSH_REVIEW_WORK="$WORK/contract" \
  DSH_REVIEW_OUT="$WORK/documents" \
  REVIEW_REMOTE="$repository" \
  REVIEW_MODEL="$MODEL" \
  DSH_FORCE_PRIVILEGED="${DSH_FORCE_PRIVILEGED:-1}" \
  node "$app/lib/review-runner.js" --profile container \
    --invocation "$WORK/contract/invocation.json" \
    --repo-bundle "$WORK/contract/repo.bundle" \
    --delegation "$WORK/contract/delegation.json" \
    --issuer-key "$WORK/contract/issuer.pem" \
    --out "$WORK/documents" \
    --remote "$repository" \
    --engine-model "$MODEL" \
    --engine-env-names 'OPENAI__KEY,CONFIG__MODEL' 2>&1)"
status=$?
set -e
printf '%s\n' "$output"
if grep -Fq "$DUMMY_KEY" <<<"$output"; then die "the run printed the dummy key"; fi
[[ "$status" -eq 2 ]] || die "the container profile exited $status, not 2: it did not reach the engine start its refusal records"
for required in review.run.json review.receipt.json; do
  [[ -f "$WORK/documents/$required" ]] || die "the run wrote no $required"
done
node -e '
  const fs = require("node:fs")
  const directory = process.argv[1]
  const repository = process.argv[2]
  const pr = process.argv[3]
  const artifact = JSON.parse(fs.readFileSync(`${directory}/review.run.json`, "utf8"))
  const receipt = JSON.parse(fs.readFileSync(`${directory}/review.receipt.json`, "utf8"))
  const failed = receipt.checks.filter(check => !check.ok).map(check => check.id)
  if (failed.length > 0) { console.error(`::error::the receipt failed ${failed.join(", ")}`); process.exit(1) }
  if (artifact.refusal === undefined) { console.error("::error::the run reached an engine: the harness expected the profile to stop at its engine start"); process.exit(1) }
  if (!/could not be started/.test(artifact.refusal.message)) { console.error(`::error::the artifact was refused for another reason: ${artifact.refusal.message}`); process.exit(1) }
  const target = artifact.invocation.target
  if (target.repository !== repository || String(target.prNumber) !== pr) { console.error("::error::the artifact does not name the fixture pull request"); process.exit(1) }
  if (!(artifact.job.diff ?? "").includes("--- a/src/math.ts")) { console.error("::error::the artifact carries no fixture diff"); process.exit(1) }
  console.log(`receipt: ${receipt.verdict}, ${receipt.checks.length} checks, none failed; the profile reached its engine start and recorded the refusal`)
' "$WORK/documents" "$repository" "$pr"
if grep -RlFq "$DUMMY_KEY" "$WORK/documents"; then die "the dummy key appears in a document"; fi
echo "ci-smoke: the input contract is the one the container profile accepts, and nothing written holds the key; no provider call was made" >&2
