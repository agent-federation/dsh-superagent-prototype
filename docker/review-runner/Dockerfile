# review-engine-runner, the local image of docs/design/reviewer-runtime-container.md phase 1 (#255).
#
# One-shot, review-engine-only: `dsh-review --profile container` (lib/review-runner.js) with a pinned PR-Agent, and
# nothing that writes to GitHub. The image owns the engine command (`/opt/pr-agent/bin/pr-agent`) and the PR-Agent
# version (`pr-agent==0.51.0`); a launcher cannot override either, and the fixed entrypoint below is the only command
# the container runs, so there is no caller shell. Nothing here is a signed or published image: GHCR, cosign and the
# digest allowlist belong to phase 2 and are not in this file.
#
# Build from the repository root after `pnpm build` (the gitignored lib/ is what the image copies):
#
#   docker build -f docker/review-runner/Dockerfile -t review-engine-runner:local .
#
# then prove it with scripts/review/container-smoke.sh, which builds the same image and runs it. See the local container
# section of docs/runbooks/review-pr-agent.md.

FROM node:26.15.1-bookworm-slim

ARG PR_AGENT_VERSION=0.51.0
ARG REVIEW_RUNNER_UID=10001
ARG REVIEW_RUNNER_GID=10001

# Node is the image's runtime, not the plugin's compatibility gate: the base image is pinned to 26.15.1 and the build
# refuses any other major, so a future `node` tag that moved would fail here rather than ship a different runtime.
# Python is Debian bookworm's 3.12 (checked below); Git and CA certificates are the tools the engine itself needs for a
# diff and TLS. `gh`, a credential helper and every Git token stay out of the image.
RUN set -eux; \
    node_major="$(node --version | sed 's/^v\([0-9]*\)\..*/\1/')"; \
    [ "${node_major}" = "26" ] || { echo "the base image is Node ${node_major}, not 26"; exit 1; }; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates git python3 python3-venv; \
    rm -rf /var/lib/apt/lists/*; \
    python3 --version | grep -q ' 3\.12\.'; \
    git --version

# PR-Agent in a virtual environment of its own, at the path the container profile pins
# (src/review/engines/container-profile.ts: CONTAINER_ENGINE_COMMAND). The version is asserted here, so an image whose
# interpreter resolved another release never builds.
RUN set -eux; \
    python3 -m venv /opt/pr-agent; \
    /opt/pr-agent/bin/pip install --no-cache-dir --disable-pip-version-check "pr-agent==${PR_AGENT_VERSION}"; \
    /opt/pr-agent/bin/pr-agent --version | grep -F "${PR_AGENT_VERSION}"

# The unprivileged runner. Its UID is a constant of the image (the launcher creates /out owned by it) and it owns only
# what it must write: its home in the tmpfs /tmp and the output directory.
RUN set -eux; \
    groupadd --gid "${REVIEW_RUNNER_GID}" runner; \
    useradd --uid "${REVIEW_RUNNER_UID}" --gid "${REVIEW_RUNNER_GID}" --home-dir /tmp --no-create-home \
      --shell /usr/sbin/nologin runner

WORKDIR /app

# The built CLI (lib/review-runner.js and the chunks it imports) and the one dependency it is not bundled with: `zod`,
# which tsdown.config.ts lists in dependencies.neverBundle. `pnpm build` writes lib/; this COPY is what the "never
# hand-edit lib/" rule of AGENTS.md means for the image. The versions are the ones package.json and pnpm-lock.yaml pin.
COPY lib/ /app/lib/
RUN set -eux; \
    mkdir -p /app/node_modules; \
    cd /app/node_modules; \
    npm install --omit=dev --ignore-scripts --no-audit --no-fund --package-lock=false --no-save zod@4.4.3; \
    npm cache clean --force; \
    [ -f /app/lib/review-runner.js ] || { echo "/app/lib/review-runner.js is missing: run pnpm build before building the image"; exit 1; }; \
    [ -d /app/node_modules/zod ] || { echo "zod is not installed beside lib/: the built CLI would not start"; exit 1; }; \
    chmod 0755 /app/lib/review-runner.js

# The one entrypoint. It is a fixed argument list, not a shell for the caller: the container takes no command, and every
# path it names is a mount point of the documented contract.
COPY docker/review-runner/review-runner-entrypoint /usr/local/bin/review-runner-entrypoint
RUN chmod 0755 /usr/local/bin/review-runner-entrypoint

# The filesystem contract: /app and /work are read-only, /out is writable by the runner, /tmp is a writable, executable
# tmpfs (the adapter makes its mkdtemp workspace and HOME there). The modes are set here as well as by the launcher so the
# container cannot start with a writable /app or /work by accident.
RUN set -eux; \
    mkdir -p /work /out; \
    chmod 0555 /app /app/lib; \
    chown -R root:root /app/lib; \
    chmod 0555 /work; \
    chown runner:runner /out; \
    chmod 0700 /out

ENV HOME=/tmp \
    NODE_ENV=production

USER runner:runner

# No VOLUME instruction: a declared volume becomes a root-owned mount point that a launcher running as the runner
# (--user 10001) cannot write, and the documented tmpfs /tmp is the launcher's flag. The filesystem is part of the run.
ENTRYPOINT ["/usr/local/bin/review-runner-entrypoint"]
