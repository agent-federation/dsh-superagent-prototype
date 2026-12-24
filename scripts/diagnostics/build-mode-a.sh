#!/bin/sh
#
# Build the Mode A (`instrumented-binding`) diagnostics N-API addon.
#
# Usage: scripts/diagnostics/build-mode-a.sh [output.node]
#
# The default output is <repo>/lib/diagnostics/mode-a.node. On success the
# script prints the lowercase SHA-256 hex digest of the built file to stdout
# (callers use it as the expected addon digest).
#
# Node headers are found from, in order:
#   1. $NODE_INCLUDE (directory containing node_api.h)
#   2. the directory of the active `node` binary's installation prefix
#   3. `npm root -g`'s prefix
#   4. common system locations
#
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
out=${1:-"$here/../../lib/diagnostics/mode-a.node"}
src="$here/mode-a-addon.c"
cc_bin=${CC:-cc}

if [ ! -f "$src" ]; then
  echo "build-mode-a.sh: missing source $src" >&2
  exit 1
fi

find_include() {
  if [ -n "${NODE_INCLUDE:-}" ]; then
    if [ -f "$NODE_INCLUDE/node_api.h" ]; then
      printf '%s\n' "$NODE_INCLUDE"
      return 0
    fi
    echo "build-mode-a.sh: NODE_INCLUDE=$NODE_INCLUDE does not contain node_api.h" >&2
    return 1
  fi

  node_bin=$(command -v node 2>/dev/null || true)
  if [ -n "$node_bin" ]; then
    resolved=$("$node_bin" -e 'try { process.stdout.write(require("node:fs").realpathSync(process.argv[1])) } catch { process.stdout.write(process.argv[1]) }' "$node_bin" 2>/dev/null || true)
    [ -n "$resolved" ] || resolved=$node_bin
    prefix=$(dirname "$(dirname "$resolved")")
    for candidate in "$prefix/include/node" "$prefix/include" "$(dirname "$resolved")/../include/node"; do
      if [ -f "$candidate/node_api.h" ]; then
        # Normalize the path without requiring GNU readlink -f.
        (CDPATH= cd -- "$candidate" && pwd)
        return 0
      fi
    done
  fi

  if command -v npm >/dev/null 2>&1; then
    npm_root=$(npm root -g 2>/dev/null || true)
    if [ -n "$npm_root" ]; then
      for candidate in "$(dirname "$npm_root")/include/node" "$(dirname "$npm_root")/include" "$(dirname "$(dirname "$npm_root")")/include/node"; do
        if [ -f "$candidate/node_api.h" ]; then
          (CDPATH= cd -- "$candidate" && pwd)
          return 0
        fi
      done
    fi
  fi

  for candidate in /usr/include/node /usr/local/include/node /opt/homebrew/include/node /opt/local/include/node; do
    if [ -f "$candidate/node_api.h" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

if ! include_dir=$(find_include); then
  echo "build-mode-a.sh: could not locate Node headers (node_api.h); set NODE_INCLUDE" >&2
  exit 1
fi

if ! command -v "$cc_bin" >/dev/null 2>&1; then
  echo "build-mode-a.sh: C compiler '$cc_bin' not found" >&2
  exit 1
fi

mkdir -p "$(dirname -- "$out")"
tmp="$out.tmp.$$"
trap 'rm -f "$tmp"' EXIT HUP INT TERM

# Linked against the system SQLite runtime, never a bundled copy.
"$cc_bin" -shared -fPIC -O2 -std=gnu11 -Wall -Wextra \
  -I"$include_dir" -o "$tmp" "$src" \
  -Wl,-l:libsqlite3.so.0

mv -f "$tmp" "$out"
trap - EXIT HUP INT TERM

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "$out" | awk '{print $1}'
elif command -v shasum >/dev/null 2>&1; then
  shasum -a 256 "$out" | awk '{print $1}'
else
  node -e 'const c=require("node:crypto"),f=require("node:fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex")+"\n")' "$out"
fi
