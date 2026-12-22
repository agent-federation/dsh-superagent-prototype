#!/bin/sh
# U16-C C-2 acceptance runner entry.
# See docs/acceptance/issue-35-c2-acceptance-harness.md for the runner contract.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$here/run-c2.mjs" "$@"
