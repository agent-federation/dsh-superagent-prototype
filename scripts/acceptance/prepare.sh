#!/bin/sh
# Builds the U16-C acceptance CLI and the host-only helper/gate binaries into <output-dir>.
# Usage: scripts/acceptance/prepare.sh <output-dir>
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo=$(CDPATH= cd -- "$here/../.." && pwd)
output=${1:?"usage: prepare.sh <output-dir>"}
mkdir -p "$output/cli" "$output/bin"
sh "$repo/scripts/broker/build.sh" "$output/bin" >/dev/null
cd "$repo"
DSH_ACCEPTANCE_OUTPUT="$output/cli" pnpm exec tsdown --config "$here/tsdown.config.ts" >/dev/null
echo "$output/cli/c2-cli.js"
