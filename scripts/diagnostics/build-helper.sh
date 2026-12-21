#!/usr/bin/env bash
# Builds the fixed host-owned Mode B diagnostics helper and prints its sha256 digest.
# Usage: scripts/diagnostics/build-helper.sh [output-path]
# Default output: <repo>/lib/diagnostics/diagnostics-helper
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
out="${1:-$repo/lib/diagnostics/diagnostics-helper}"
cc_bin="${CC:-cc}"
node_bin="${NODE:-node}"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/dsh-diagnostics-build.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

"$node_bin" "$here/emit-sql-catalog.ts" > "$tmp/diagnostics-sql-catalog.h"

"$cc_bin" -O2 -s -std=gnu11 -Wall -Wextra \
  -I"$tmp" -I"$here" \
  -o "$tmp/diagnostics-helper" "$here/helper.c" \
  -Wl,-l:libsqlite3.so.0

mkdir -p "$(dirname "$out")"
mv -f "$tmp/diagnostics-helper" "$out"
chmod 0755 "$out"
sha256sum "$out"
