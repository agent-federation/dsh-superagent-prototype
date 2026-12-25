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
#
# Three pinned sources, one per thing the image needs, and no package manager decides a runtime:
#   * the NODE_IMAGE base asks Node 26.15.1 and builds nothing: the final image copies the runtime binary from it;
#   * the same base again is the CLI stage, which installs the built lib/ and zod into /app;
#   * the PYTHON_IMAGE base is the runtime and brings Python 3.12 and a CA bundle.
# Each defaults to the tag named in the base's own assertion; a release passes a digest instead, so the tag can move
# without moving the image a release built.

# The build inputs, as build arguments so a release can pin them by digest (#257). The defaults are the tags this local
# build has always used; .github/workflows/review-image.yml resolves those tags to digests right before it builds and
# passes `--build-arg NODE_IMAGE=node@sha256:...`, so the published image records the exact bases it was built from.
# A global ARG is the only form a FROM can read, so these sit before the first stage.
ARG NODE_IMAGE=node:26.15.1-bookworm-slim
ARG PYTHON_IMAGE=python:3.12-slim-bookworm
# The one module lib/ does not bundle (dependencies.neverBundle in tsdown.config.ts). A release passes the version the
# lockfile resolves, and the install below fails rather than quietly installing another.
ARG ZOD_VERSION=4.4.3

# The pinned Node runtime. Node is the image's runtime, not the plugin's compatibility gate.
FROM ${NODE_IMAGE} AS nodebuild

# The CLI stage: `pnpm build` writes lib/; this stage installs the built CLI and the one module it does not bundle,
# `zod` (dependencies.neverBundle in tsdown.config.ts). This COPY is what the "never hand-edit lib/" rule of AGENTS.md
# means for the image.
FROM ${NODE_IMAGE} AS cli
ARG ZOD_VERSION
WORKDIR /app
COPY lib/ /app/lib/
RUN set -eux; \
    [ "$(node --version)" = "v26.15.1" ] || { echo "the CLI stage is Node $(node --version), not v26.15.1"; exit 1; }; \
    mkdir -p /app/node_modules; \
    cd /app/node_modules; \
    npm install --omit=dev --ignore-scripts --no-audit --no-fund --package-lock=false --no-save "zod@${ZOD_VERSION}"; \
    npm cache clean --force; \
    [ -f /app/lib/review-runner.js ] || { echo "/app/lib/review-runner.js is missing: run pnpm build before building the image"; exit 1; }; \
    [ -d /app/node_modules/zod ] || { echo "zod is not installed beside lib/: the built CLI would not start"; exit 1; }; \
    chmod 0755 /app/lib/review-runner.js

# The image: Python 3.12 from the official Debian bookworm image, because Debian's slim bookworm base cannot provide it
# (bookworm's own python3 is 3.11, and backports' 3.12 is only the versioned package) and three earlier revisions failed
# exactly there. The base is the same Debian release and libc as the Node stages above. Git and CA certificates are the
# tools the engine needs for a diff and for TLS; the base's own CA bundle is what https needs, so nothing bootstraps it.
# `gh`, a credential helper and every Git token stay out.
# The runtime base, by the pinned Python digest a release passes (or the tag this file defaults to).
FROM ${PYTHON_IMAGE}

ARG PR_AGENT_VERSION=0.51.0
ARG REVIEW_RUNNER_UID=10001
ARG REVIEW_RUNNER_GID=10001

COPY --from=nodebuild /usr/local/bin/node /usr/local/bin/node
COPY --from=cli /app /app

# The copied Node is Debian's own build for this release (the node image is bookworm, as this base is), but a slim base
# does not ship every library a linking binary may ask for — node asks for libatomic.so.1 — so the libraries are
# installed first and the assertion then covers the binary itself: `ldd` names any library it still cannot find, and
# the build fails on that rather than leaving "error while loading shared libraries" for the smoke.
RUN set -eux; \
    python3 --version | grep -q ' 3\.12\.'; \
    python3 -c 'import ssl, venv'; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates git libatomic1 libstdc++6; \
    rm -rf /var/lib/apt/lists/*; \
    git --version; \
    missing="$(ldd /usr/local/bin/node | grep 'not found' || true)"; \
    if [ -n "$missing" ]; then echo "the copied Node misses shared libraries: $missing"; exit 1; fi; \
    [ "$(node --version)" = "v26.15.1" ] || { echo "the copied Node is $(node --version), not v26.15.1"; exit 1; }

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
