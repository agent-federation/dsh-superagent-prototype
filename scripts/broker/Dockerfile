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
ARG PNPM_STORE_DIR=/opt/pnpm-store
ARG PNPM_CACHE_DIR=/opt/pnpm-cache

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --ignore-scripts "pnpm@${PNPM_VERSION}" \
 && npm cache clean --force

# Pre-populated pnpm store and metadata cache so Worker shell commands can run
# `pnpm install --offline` inside the --network none container. Both are warmed from this
# repository's lockfile; pnpm's lockfile verification stays enabled and is answered from the
# metadata cache for this lockfile instead of the network. To warm another target project, add
# its package.json/pnpm-lock.yaml/pnpm-workspace.yaml to /opt/pnpm-warm as well and rerun the
# same install step during the image build. A lockfile that was not warmed still fails closed.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml /opt/pnpm-warm/
# Every dependency the lockfile names is a registry package again (#384 dropped the vendored
# `dsh-tool-subagent` fork), so nothing beyond the manifests has to be in the context. A `file:`
# dependency added later is caught by `scripts/verify-docker-context.ts` before a build.
RUN pnpm_config_store_dir="${PNPM_STORE_DIR}" pnpm_config_cache_dir="${PNPM_CACHE_DIR}" \
    pnpm --dir /opt/pnpm-warm install --frozen-lockfile --ignore-scripts \
 && rm -rf /opt/pnpm-warm

# Worker shell commands use the warm store/cache and never attempt network access. The lockfile
# is NOT trusted: pnpm's supply-chain verification stays active (do not set
# pnpm_config_trust_lockfile=true here).
ENV pnpm_config_store_dir="${PNPM_STORE_DIR}" \
    pnpm_config_cache_dir="${PNPM_CACHE_DIR}" \
    pnpm_config_offline=true \
    pnpm_config_fetch_retries=0

WORKDIR /opt/dsh-broker

# Built by `pnpm build` (lib/ includes sandbox-worker-cli.js and its shared chunks).
COPY lib/ /opt/dsh-broker/lib/
COPY scripts/broker/write-capability.sh /usr/local/bin/dsh-write-capability
COPY scripts/broker/worker/gh /usr/local/bin/gh
COPY scripts/broker/worker/lark-cli /usr/local/bin/lark-cli
COPY scripts/broker/worker/git /usr/local/bin/git

RUN chmod 0755 /usr/local/bin/dsh-write-capability /usr/local/bin/gh /usr/local/bin/lark-cli /usr/local/bin/git

# The image itself defaults to the non-root `node` user. The U16-C sandbox starts the container
# explicitly with `--user 0:0`: under rootless Docker that uid 0 is root only inside the user
# namespace and maps to the host service user, which owns the Assignment directory. The
# attestation verifies that mapping.
USER node
