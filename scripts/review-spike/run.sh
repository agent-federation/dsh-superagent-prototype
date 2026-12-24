#!/bin/sh
# One-command G-spike run (#221): bundle the TypeScript entry and execute it from a clean checkout.
set -eu
ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"
OUT=${1:-.tmp-exec/g-spike/out}
mkdir -p .tmp-exec/g-spike
umask 077
./node_modules/.bin/esbuild scripts/review-spike/g-spike.ts \
  --bundle --platform=node --format=esm --outfile=.tmp-exec/g-spike/g-spike.mjs
exec node .tmp-exec/g-spike/g-spike.mjs --out "$OUT"
