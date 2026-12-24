#!/bin/sh
# Builds the host-only U16-C broker helpers and prints their SHA-256 digests.
# Usage: scripts/broker/build.sh [output-directory]
# Default output: <repo>/lib/broker
# The gate and peer helper are never mounted into a Worker container; install them
# under an operator-owned 0700 path and point the deployment sandbox config at them.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
output=${1:-"$here/../../lib/broker"}
mkdir -p "$output"
compiler=${CC:-cc}
export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-0}
"$compiler" -O2 -s -static -fno-ident -ffile-prefix-map="$here"=. -Wl,--build-id=none \
  -o "$output/dsh-git-gate" "$here/gate.c"
"$compiler" -O2 -s -static -fno-ident -ffile-prefix-map="$here"=. -Wl,--build-id=none \
  -o "$output/dsh-peer-helper" "$here/peer-helper.c"
chmod 0700 "$output/dsh-git-gate" "$output/dsh-peer-helper"
sha256sum "$output/dsh-git-gate" "$output/dsh-peer-helper"
