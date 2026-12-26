#!/usr/bin/env bash
# The early real-key smoke of #256: one real PR-Agent review of one real pull request, using the local
# review-engine-runner image. It is display-only evidence until the signed image (#257) and the Sandcovery CI workflow
# (#258) exist; it is not the production path and it never posts, comments, approves or merges.
#
#   scripts/review/real-smoke.sh --checkout /abs/repo --repository owner/name --pr 42 \
#     --base <baseSha> --head <headSha> --api-base https://provider.example/v1 \
#     [--out <abs-dir>] [--image review-engine-runner:local] [--key-file /abs/key] [--dry-run] [--keep]
#
# The checkout must be at the delegated head and hold both commits. The bundle is made from HEAD. The key is read from
# `--key-file` (mode 0600 or 0400, outside this repository) or from OPENAI__KEY in the caller's environment; it is never
# written to the repository, /work, /out or this script's output. `--dry-run` uses a dummy value and does not start an
# engine.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IMAGE=review-engine-runner:local
MODEL=openai/deepseek-v4.1-flash-1017
API_BASE="${OPENAI__API_BASE:-}"
KEEP=0
DRY_RUN=0
CHECKOUT=
REPOSITORY=
PR=
BASE=
HEAD=
OUT=
KEY_FILE=
WORK=
STATUS=0

usage() { sed -n '2,17p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
die() { echo "real-smoke: $*" >&2; exit 2; }
need_value() { [[ "$#" -ge 2 ]] || die "$1 needs a value"; }

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --checkout) need_value "$@"; CHECKOUT="$2"; shift 2 ;;
    --repository) need_value "$@"; REPOSITORY="$2"; shift 2 ;;
    --pr) need_value "$@"; PR="$2"; shift 2 ;;
    --base) need_value "$@"; BASE="$2"; shift 2 ;;
    --head) need_value "$@"; HEAD="$2"; shift 2 ;;
    --out) need_value "$@"; OUT="$2"; shift 2 ;;
    --image) need_value "$@"; IMAGE="$2"; shift 2 ;;
    --model) need_value "$@"; MODEL="$2"; shift 2 ;;
    --api-base) need_value "$@"; API_BASE="$2"; shift 2 ;;
    --key-file) need_value "$@"; KEY_FILE="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --keep) KEEP=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done

for name in CHECKOUT REPOSITORY PR BASE HEAD; do
  [[ -n "${!name}" ]] || die "--${name,,} is required"
done
[[ "$CHECKOUT" = /* ]] || die "--checkout must be an absolute path"
[[ -d "$CHECKOUT" ]] || die "--checkout is not a directory: $CHECKOUT"
[[ "$REPOSITORY" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*/[A-Za-z0-9][A-Za-z0-9.-]*$ ]] || die "--repository must be owner/name"
[[ "$PR" =~ ^[1-9][0-9]*$ ]] || die "--pr must be a positive integer"
[[ "$BASE" =~ ^[0-9a-f]{40}$ ]] || die "--base must be a full 40-character commit id"
[[ "$HEAD" =~ ^[0-9a-f]{40}$ ]] || die "--head must be a full 40-character commit id"
[[ "$MODEL" =~ ^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$ ]] || die "--model is not the contract's model identifier"
[[ -n "$API_BASE" ]] || die "--api-base or OPENAI__API_BASE is required (the provider's OpenAI-compatible /v1 URL)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/review-real-smoke.XXXXXX")"
WORK_CREATED=1
chmod 700 "$WORK"
cleanup() {
  if [[ "$KEEP" -eq 1 ]]; then echo "real-smoke: --keep: inputs stay in $WORK" >&2
  elif [[ "${WORK_CREATED:-0}" -eq 1 ]]; then rm -rf "$WORK"; fi
}
trap cleanup EXIT

[[ -f "$ROOT/lib/review-runner.js" ]] || die "lib/review-runner.js is missing; build it with node_modules/.bin/tsdown"

node "$ROOT/scripts/review/prepare-real-input.mjs" \
  --checkout "$CHECKOUT" --out "$WORK" --repository "$REPOSITORY" --pr "$PR" \
  --base "$BASE" --head "$HEAD" --model "$MODEL" >/dev/null

if [[ "$DRY_RUN" -eq 1 ]]; then
  dummy="sk-dry-run-not-a-real-key"
  output="$(OPENAI__KEY="$dummy" OPENAI__API_BASE="$API_BASE" CONFIG__CUSTOM_MODEL_MAX_TOKENS=128000 node "$ROOT/lib/review-runner.js" --profile container --dry-run \
    --invocation "$WORK/invocation.json" --repo-bundle "$WORK/repo.bundle" \
    --delegation "$WORK/delegation.json" --issuer-key "$WORK/issuer.pem" \
    --remote "$REPOSITORY" --engine-model "$MODEL" --engine-env-names OPENAI__KEY,OPENAI__API_BASE,CONFIG__CUSTOM_MODEL_MAX_TOKENS 2>&1)"
  if grep -Fq "$dummy" <<<"$output"; then die "the dry run echoed the dummy key"; fi
  printf '%s\n' "$output"
  echo "real-smoke: dry run only; no engine started, no artifact written" >&2
  exit 0
fi

if [[ -z "$OUT" ]]; then OUT="$ROOT/.artifacts/review-real-smoke/$(date -u +%Y%m%dT%H%M%SZ)-$PR"; fi
[[ "$OUT" = /* ]] || die "--out must be an absolute path"
if [[ -e "$OUT" ]]; then
  [[ -d "$OUT" ]] || die "--out exists and is not a directory: $OUT"
  [[ -z "$(ls -A "$OUT")" ]] || die "--out must be empty or absent: $OUT"
else
  mkdir -p "$OUT"
  chmod 700 "$OUT"
fi
if [[ "$(stat -c '%u' "$OUT")" != 10001 ]]; then
  chown 10001:10001 "$OUT" 2>/dev/null || die "the runner uid 10001 must own --out; run as root, or pre-create $OUT with uid 10001"
fi

KEY=
if [[ -n "$KEY_FILE" ]]; then
  [[ "$KEY_FILE" = /* ]] || die "--key-file must be an absolute path"
  [[ "$KEY_FILE" != "$ROOT"/* ]] || die "--key-file must be outside this repository"
  [[ -r "$KEY_FILE" ]] || die "--key-file is not readable"
  mode="$(stat -c '%a' "$KEY_FILE")"
  [[ "$mode" = 600 || "$mode" = 400 ]] || die "--key-file must have mode 0600 or 0400, found $mode"
  KEY="$(cat "$KEY_FILE")"
else
  KEY="${OPENAI__KEY:-}"
fi
[[ -n "$KEY" ]] || die "no provider key: set OPENAI__KEY or pass --key-file with mode 0600/0400"
export OPENAI__KEY="$KEY"
export OPENAI__API_BASE="$API_BASE"
export CONFIG__MODEL="$MODEL"
export CONFIG__CUSTOM_MODEL_MAX_TOKENS=128000

command -v docker >/dev/null 2>&1 || die "docker is required for the real run"
docker image inspect "$IMAGE" >/dev/null 2>&1 || die "image $IMAGE is missing; build it with: docker build -f docker/review-runner/Dockerfile -t $IMAGE ."

echo "real-smoke: one real review of $REPOSITORY#$PR at $HEAD" >&2
set +e
timeout --signal=TERM 900 docker run --rm \
  --read-only --tmpfs /tmp:rw,exec,mode=1777 \
  --cap-drop=ALL --security-opt no-new-privileges \
  --network bridge \
  --user 10001:10001 \
  -e OPENAI__KEY -e OPENAI__API_BASE -e CONFIG__MODEL -e CONFIG__CUSTOM_MODEL_MAX_TOKENS \
  -e REVIEW_REMOTE="$REPOSITORY" \
  -e REVIEW_ENGINE_ENV_NAMES=OPENAI__KEY,OPENAI__API_BASE,CONFIG__MODEL,CONFIG__CUSTOM_MODEL_MAX_TOKENS \
  -e REVIEW_MODEL="$MODEL" \
  --mount "type=bind,source=$WORK,destination=/work,readonly" \
  --mount "type=bind,source=$OUT,destination=/out" \
  "$IMAGE"
STATUS=$?
set -e

if [[ ! -f "$OUT/review.run.json" || ! -f "$OUT/review.receipt.json" ]]; then
  die "the run left no review.run.json/review.receipt.json under $OUT (docker status $STATUS)"
fi
node --input-type=module - "$OUT" "$STATUS" "$IMAGE" "$REPOSITORY" "$PR" <<'NODE'
import { readFileSync } from 'node:fs'
const [out, status, image, repository, pr] = process.argv.slice(2)
const receipt = JSON.parse(readFileSync(`${out}/review.receipt.json`, 'utf8'))
console.log(JSON.stringify({ verdict: receipt.verdict, mode: receipt.mode, dockerStatus: Number(status),
  repository, prNumber: Number(pr), image, artifact: `${out}/review.run.json`, receipt: `${out}/review.receipt.json`,
  checks: receipt.checks.length, failed: receipt.checks.filter(check => !check.ok).map(check => check.id) }, null, 2))
NODE
echo "real-smoke: artifact kept in $OUT; key was not written" >&2
exit "$STATUS"
