# U15 Worker toolchain image for the U16-C Worker sandbox (C-2/G3).
#
# Built by the operator, loaded into the rootless Docker store, and pinned by digest in
# sandbox.image. It contains no host credentials, no real `gh`/`lark-cli` binaries and no
# host worker-bin/worker-gitconfig: `gh` and `lark-cli` are broker clients and `git` is a
# wrapper that routes fetch/push through the broker while other git commands run locally.
#
# Build from the repository root after `pnpm build`:
#   docker build -f scripts/broker/Dockerfile -t dsh-superagent-worker:local .
# Then push to a registry (to obtain a digest) or load the image into the rootless store and
# pin the resulting image id. The digest is intentionally NOT committed: the operator records
# it together with the free-space measurement, as required by the implementation GO.
FROM node:26.15.1-bookworm-slim

ARG PNPM_VERSION=11.7.0

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "pnpm@${PNPM_VERSION}" \
 && npm cache clean --force

WORKDIR /opt/dsh-broker

# Built by `pnpm build` (lib/ includes sandbox-worker-cli.js and its shared chunks).
COPY lib/ /opt/dsh-broker/lib/
COPY scripts/broker/write-capability.sh /usr/local/bin/dsh-write-capability
COPY scripts/broker/worker/gh /usr/local/bin/gh
COPY scripts/broker/worker/lark-cli /usr/local/bin/lark-cli
COPY scripts/broker/worker/git /usr/local/bin/git

RUN chmod 0755 /usr/local/bin/dsh-write-capability /usr/local/bin/gh /usr/local/bin/lark-cli /usr/local/bin/git
