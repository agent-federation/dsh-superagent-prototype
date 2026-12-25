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

# One base, pinned by tag: Debian bookworm userland, Node 26.15.1 on PATH for the build, and an interpreter installed
# beside it for PR-Agent. The same base supplies both pinned runtimes, so no binary is copied across images.
#
# The CLI stage installs the built CLI into /app, from the pinned Node base of the final image. Node is the image's
# runtime, not the plugin's compatibility gate.
FROM node:26.15.1-bookworm-slim AS cli

WORKDIR /app

# The built CLI (lib/review-runner.js and the chunks it imports) and the one dependency it is not bundled with: `zod`,
# which tsdown.config.ts lists in dependencies.neverBundle. `pnpm build` writes lib/; this COPY is what the "never
# hand-edit lib/" rule of AGENTS.md means for the image. The version is the one package.json and pnpm-lock.yaml pin.
COPY lib/ /app/lib/
RUN set -eux; \
    [ "$(node --version)" = "v26.15.1" ] || { echo "the CLI stage is Node $(node --version), not v26.15.1"; exit 1; }; \
    mkdir -p /app/node_modules; \
    cd /app/node_modules; \
    npm install --omit=dev --ignore-scripts --no-audit --no-fund --package-lock=false --no-save zod@4.4.3; \
    npm cache clean --force; \
    [ -f /app/lib/review-runner.js ] || { echo "/app/lib/review-runner.js is missing: run pnpm build before building the image"; exit 1; }; \
    [ -d /app/node_modules/zod ] || { echo "zod is not installed beside lib/: the built CLI would not start"; exit 1; }; \
    chmod 0755 /app/lib/review-runner.js

# The final image runs on Python 3.12. Debian bookworm's own `python3` is 3.11 and the image failed exactly on that, so
# Python 3.12 is installed from Debian's `bookworm-backports` archive: the same distribution and libc, one interpreter,
# and no third-party repository. The base's `/etc/apt` is replaced rather than edited, because a slim image may key its
# sources to its own base tag (a `{codename}-slim` suffix) and some of them are files under `sources.list.d` that
# outlive a rewrite of `sources.list`.
#
# A slim base ships no CA bundle, so https sources cannot be validated until `ca-certificates` is installed. One http
# source exists for that bootstrap alone — Debian's own archive, which signs its lists with the key that base images
# ship — and every other source in the build is https. The build asserts the interpreter it got is really 3.12.
FROM node:26.15.1-bookworm-slim

ARG PR_AGENT_VERSION=0.51.0
ARG REVIEW_RUNNER_UID=10001
ARG REVIEW_RUNNER_GID=10001

# The build asserts every pinned runtime: Node is 26.15.1, the interpreter is 3.12, and PR-Agent is 0.51.0. Git and CA
# certificates are the tools the engine itself needs for a diff and TLS; `gh`, a credential helper and every Git token
# stay out of the image. The pinned Node is the base's own, so the CLI stage's binary is not needed here.
COPY --from=cli /app /app

RUN set -eux; \
    [ "$(node --version)" = "v26.15.1" ] || { echo "the base is Node $(node --version), not v26.15.1"; exit 1; }; \
    rm -f /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; \
    # NOSONAR (one http source): the bootstrap that makes https possible. A slim base has no CA bundle, so
    # ca-certificates has to come over http first; every other source in this file is https.
    printf '%s\n' 'deb http://deb.debian.org/debian bookworm main' > /etc/apt/sources.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates; \
    printf '%s\n' \
      'deb https://deb.debian.org/debian bookworm main' \
      'deb https://deb.debian.org/debian bookworm-updates main' \
      'deb https://deb.debian.org/debian-security bookworm-security main' \
      'deb https://deb.debian.org/debian bookworm-backports main' > /etc/apt/sources.list; \
    apt-get update; \
    apt-get install -y --no-install-recommends git; \
    apt-get install -y --no-install-recommends -t bookworm-backports python3 python3-venv; \
    rm -rf /var/lib/apt/lists/*; \
    python3 --version | grep -q ' 3\.12\.'; \
    python3 -m venv --help >/dev/null; \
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

# The one entrypoint. It is a fixed argument list, not a shell for the caller: the container takes no command, and every
# path it names is a mount point of the documented contract.
COPY docker/review-runner/review-runner-entrypoint /usr/local/bin/review-runner-entrypoint
RUN chmod 0755 /usr/local/bin/review-runner-entrypoint

# The filesystem contract: /app and /work are read-only, /out is writable by the runner, /tmp is a writable, executable
# tmpfs (the adapter makes its mkdtemp workspace and HOME there). The modes are set here as well as by the launcher so the
# container cannot start with a writable /app or /work by accident. There is no VOLUME instruction: a declared volume
# becomes a root-owned mount point that a `--user 10001` launcher cannot write, and the tmpfs /tmp is the launcher's flag.
RUN set -eux; \
    mkdir -p /work /out; \
    chmod 0555 /app /app/lib; \
    chown -R root:root /app; \
    chmod 0555 /work; \
    chown runner:runner /out; \
    chmod 0700 /out

WORKDIR /app

ENV HOME=/tmp \
    NODE_ENV=production \
    PATH=/opt/pr-agent/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

USER runner:runner

ENTRYPOINT ["/usr/local/bin/review-runner-entrypoint"]
