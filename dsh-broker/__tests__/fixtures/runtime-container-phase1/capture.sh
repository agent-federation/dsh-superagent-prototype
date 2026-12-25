#!/bin/sh
# Phase-1 evidence of #254, reproducible from the repository root: the container profile's refusals, the provider seam,
# the CLI catch path's refusal artifact and the repository-bundle refusals. Everything is written under PHASE1_WORK (a
# scratch directory the caller owns) and under PHASE1_EVIDENCE; the only provider value is a dummy, nothing is printed
# from the environment, and nothing is pushed.
set -eu
: "${PHASE1_WORK:?set PHASE1_WORK to a scratch directory}"
: "${PHASE1_EVIDENCE:?set PHASE1_EVIDENCE to the directory to write the evidence into}"
ROOT=$(pwd)
FIX=dsh-broker/__tests__/fixtures/runtime-container-phase1
WORK="$PHASE1_WORK/work"; EVIDENCE="$PHASE1_EVIDENCE"
rm -rf "$WORK"; mkdir -p "$WORK" "$EVIDENCE/profile-refusals" "$EVIDENCE/bundle-refusals" "$EVIDENCE/provider-seam" "$EVIDENCE/refusal-artifact"
export LC_ALL=C GIT_AUTHOR_NAME=demo GIT_AUTHOR_EMAIL=demo@example.invalid GIT_COMMITTER_NAME=demo GIT_COMMITTER_EMAIL=demo@example.invalid
git init -q "$WORK/repo"
git -C "$WORK/repo" remote add origin https://github.com/acme/widgets.git
mkdir -p "$WORK/repo/src"
printf 'export const add = (a, b) => a + b\n' > "$WORK/repo/src/math.ts"
git -C "$WORK/repo" add -A; git -C "$WORK/repo" commit -qm base
BASE=$(git -C "$WORK/repo" rev-parse HEAD)
printf 'export const add = (a, b) => a / b\n' > "$WORK/repo/src/math.ts"
git -C "$WORK/repo" add -A; git -C "$WORK/repo" commit -qm head
HEAD=$(git -C "$WORK/repo" rev-parse HEAD)
git -C "$WORK/repo" bundle create "$WORK/repo.bundle" HEAD
node "$ROOT/$FIX/envelope.mjs" "$WORK/review.json" "$BASE" "$HEAD"
# The image's engine path, pointed at the fixture executable: what the container profile resolves without a launcher.
mkdir -p "$WORK/opt/pr-agent/bin"
cp "$FIX/fake-pr-agent.mjs" "$WORK/opt/pr-agent/bin/pr-agent"
chmod 755 "$WORK/opt/pr-agent/bin/pr-agent"
# 1. The launcher-owned flags the container profile refuses. Each is a usage error: no output directory is made.
for flag in engine-command engine-version engine-env-file; do
  case $flag in
    engine-command) extra="--engine-command $WORK/opt/pr-agent/bin/pr-agent" ;;
    engine-version) extra="--engine-version 0.51.0" ;;
    *) extra="--engine-env-file $WORK/provider.env" ;;
  esac
  # shellcheck disable=SC2086
  OPENAI__KEY=chrome-phase1-dummy-value CONFIG__MODEL=gpt-4.1 node scripts/review/run.ts --profile container --invocation "$WORK/review.json" \
    --repo-bundle "$WORK/repo.bundle" --out "$WORK/out-$flag" --engine-model gpt-4.1 $extra \
    > "$EVIDENCE/profile-refusals/$flag.stdout" 2> "$EVIDENCE/profile-refusals/$flag.stderr" || printf 'exit=%s\n' "$?" >> "$EVIDENCE/profile-refusals/$flag.stderr"
done
# 2. The profile refuses to run as root, which is the sentence this host records.
OPENAI__KEY=chrome-phase1-dummy-value CONFIG__MODEL=gpt-4.1 node scripts/review/run.ts --profile container --invocation "$WORK/review.json" \
  --repo-bundle "$WORK/repo.bundle" --out "$WORK/out-root" --engine-model gpt-4.1 \
  > "$EVIDENCE/profile-refusals/root.stdout" 2> "$EVIDENCE/profile-refusals/root.stderr" || printf 'exit=%s\n' "$?" >> "$EVIDENCE/profile-refusals/root.stderr"
# 3. The provider seam: the allowlisted value reaches the child and a token the allowlist does not name does not; the raw
#    claim carries the value, so the receipt's bundle/no-secrets check has to fail.
# The launcher exports a token the profile does not read and passes no provider file, so this is a host-profile run of the seam.
PR_AGENT_AUDIT="$WORK/engine-audit.txt" PR_AGENT_ENV_RECORD="$WORK/child-env.txt" OPENAI__KEY=chrome-phase1-dummy-value CONFIG__MODEL=gpt-4.1 GITHUB_TOKEN=ghs-not-for-the-child \
  node scripts/review/run.ts --invocation "$WORK/review.json" --repo-bundle "$WORK/repo.bundle" --remote acme/widgets \
  --out "$WORK/leaky" --engine-command "$ROOT/$FIX/fake-pr-agent.mjs" --engine-model gpt-4.1 --engine-env-names OPENAI__KEY,CONFIG__MODEL \
  > "$EVIDENCE/provider-seam/run.stdout" 2> "$EVIDENCE/provider-seam/run.stderr" || printf 'exit=%s\n' "$?" >> "$EVIDENCE/provider-seam/run.stderr"
if [ -f "$WORK/child-env.txt" ]; then cp "$WORK/child-env.txt" "$EVIDENCE/provider-seam/child-env.txt"; fi
cp "$WORK/leaky/review.run.json" "$WORK/leaky/review.receipt.json" "$EVIDENCE/provider-seam/" || true
set +e
node "$ROOT/$FIX/verify-secret.mjs" "$WORK/leaky/review.run.json" chrome-phase1-dummy-value > "$EVIDENCE/provider-seam/no-secrets.json"
set -e
# 4. The CLI catch path: an engine that exits non-zero after the envelope was accepted. A refusal artifact and the receipt
#    it verifies into are written, and the exit status is 2.
printf '#!/usr/local/bin/node\nprocess.exit(7)\n' > "$WORK/refusing-engine.mjs"; chmod 755 "$WORK/refusing-engine.mjs"
node scripts/review/run.ts --invocation "$WORK/review.json" --repo-bundle "$WORK/repo.bundle" --remote acme/widgets \
  --out "$EVIDENCE/refusal-artifact" --engine-command "$WORK/refusing-engine.mjs" --engine-model gpt-4.1 \
  > "$WORK/refusal.stdout" 2> "$EVIDENCE/refusal-artifact/stderr" || printf 'exit=%s\n' "$?" >> "$EVIDENCE/refusal-artifact/stderr"
# 5. Bundle refusals: shallow (from a --depth=1 clone), partial (blob:none) and a wrong range (another repository's head).
git clone -q --no-checkout --depth=1 "file://$WORK/repo" "$WORK/shallow.repo"
git -C "$WORK/shallow.repo" bundle create "$WORK/shallow.bundle" HEAD
git -C "$WORK/repo" bundle create "$WORK/partial.bundle" --filter=blob:none HEAD
git init -q "$WORK/other"; mkdir -p "$WORK/other/src"
printf 'export const add = (a, b) => a - b\n' > "$WORK/other/src/math.ts"
git -C "$WORK/other" add -A; git -C "$WORK/other" commit -qm base
printf 'export const add = (a, b) => a * b\n' > "$WORK/other/src/math.ts"
git -C "$WORK/other" add -A; git -C "$WORK/other" commit -qm head
git -C "$WORK/other" bundle create "$WORK/other.bundle" HEAD
for case in shallow partial other; do
  node scripts/review/run.ts --invocation "$WORK/review.json" --repo-bundle "$WORK/$case.bundle" --remote acme/widgets \
    --out "$WORK/refused-$case" --engine-command "$WORK/opt/pr-agent/bin/pr-agent" --engine-model gpt-4.1 \
    > "$EVIDENCE/bundle-refusals/$case.stdout" 2> "$EVIDENCE/bundle-refusals/$case.stderr" || printf 'exit=%s\n' "$?" >> "$EVIDENCE/bundle-refusals/$case.stderr"
done
printf 'base=%s\nhead=%s\n' "$BASE" "$HEAD" > "$EVIDENCE/.run"
echo "evidence written under $EVIDENCE"
