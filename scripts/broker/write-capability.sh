#!/bin/sh
# Installed in the U15 Worker image as /usr/local/bin/dsh-write-capability.
# Reads the per-Assignment capability from stdin and writes it to the existing
# /tmp tmpfs at /tmp/dsh-capability with mode 0400, refusing to overwrite an
# existing file. The host runs it as `docker exec -i <container> /usr/local/bin/dsh-write-capability`
# after attestation and before the release line; the bootstrap verifies the file
# before any Worker code runs.
set -eu
umask 077
path=${1:-/tmp/dsh-capability}
# -e follows symlinks; -h catches a dangling symlink that [ -e ] would miss.
if [ -e "$path" ] || [ -h "$path" ]; then
  echo "dsh-write-capability: $path already exists" >&2
  exit 1
fi
# noclobber makes the redirection fail if the file appears between the check and the open.
set -C
cat > "$path"
chmod 0400 "$path"
