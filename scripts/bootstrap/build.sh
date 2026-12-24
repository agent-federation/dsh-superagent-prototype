#!/bin/sh
# Builds the static bootstrap executable reproducibly and prints its SHA-256 digest.
# The digest is pinned by the deployment (executor.sandbox.bootstrapDigest); the artifact
# lives under an operator-owned path and is verified at startup. Reproducibility needs the
# same compiler version and architecture; the flags below remove paths, timestamps and
# build ids from the output.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
output=${1:-"$here/../../lib/bootstrap"}
mkdir -p "$(dirname -- "$output")"
compiler=${CC:-cc}
export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-0}
"$compiler" -O2 -static -s -fno-ident -ffile-prefix-map="$here"=. -Wl,--build-id=none \
  -o "$output" "$here/bootstrap.c"
sha256sum "$output"
