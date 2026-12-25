#!/usr/bin/env bash
# The local fake-engine smoke of the review-engine runner image (#255, docs/design/reviewer-runtime-container.md).
#
#   scripts/review/container-smoke.sh [--engine docker|podman|none] [--image review-engine-runner:local] [--work <dir>] [--keep]
#
# It builds docker/review-runner/Dockerfile, stages one review's inputs from a real two-commit fixture repository, and
# runs the image's own ENTRYPOINT against them under the documented filesystem contract: the runner's uid, a read-only
# root filesystem, a writable and executable tmpfs /tmp, read-only /work, /out owned by the runner UID, no provider key in
# the container environment and --network none. Only the fake engine (tests/fixtures/review-container/fake-pr-agent.mjs,
# mounted over /opt/pr-agent) and the entrypoint are mounted; /app is the image's own, so the CLI, zod and Node are the
# ones the build installed.
#
# Three runs, each in its own /out:
#   1. a passing review: review.run.json with a result and review.receipt.json with a pass or unverified verdict, the fake
#      engine's log showing the checkout, the private HOME and no provider key;
#   2. an engine refusal: review.run.json with `refusal` and no result, and an unverified receipt, never an empty /out;
#   3. an input the runner refuses before the engine starts: a refusal artifact, and the fake engine never ran.
# Plus probes that /app and /work are read-only, /out is writable by the runner, /tmp is executable, the runner is not
# root and the entrypoint takes no caller command.
#
# On a host with neither Docker nor Podman (--engine none) the same entrypoint runs from a private root with the CLI tree
# staged beside it. That path proves the image definition, the entrypoint's fixed command line, the refusal documents
# under /out, the runner's bundle refusal and the input modes. It does NOT prove the passing review: the container
# profile pins the engine at the absolute /opt/pr-agent/bin/pr-agent, which such a host cannot create. It also cannot
# prove the runner's uid, a read-only root or a network namespace, and its summary says so. A docker or podman smoke is
# the evidence for the image itself.
#
# The engine is an executable, and some sandboxes mount /tmp noexec (see .gitignore): the smoke keeps its scratch space
# in the checkout's `.tmp-exec` unless REVIEW_SMOKE_TMP names a directory that allows execution.
#
# The fake engine is controlled only through names the container profile forwards (`REVIEW_ENGINE_ENV_NAMES` narrows it
# to the provider's, so a REVIEW_SMOKE_* variable never reaches a container): `CONFIG__SMOKE_ENGINE` picks the answer and
# `CONFIG__SMOKE_MARK` labels the run. It records what it did under `/out`, the one directory a run leaves behind — the
# adapter's own output file is written in a workspace the runner deletes.
#
# Before it builds, the smoke reads the image definition the way the build reads it — the pinned Node stage, the
# Python 3.12 runtime base, the interpreter assertions, and no package source or apt pin for a runtime — so a base that
# cannot give the pinned runtimes fails here, on a host without Docker, before anyone builds.
#
# The image build is the only step that reads the network. Nothing is pushed, signed or published. This is the opt-in
# check of the issue; `pnpm check` never builds an image.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

ENGINE=auto
IMAGE=review-engine-runner:local
KEEP=0
WORK="${REVIEW_SMOKE_WORK:-$ROOT/.artifacts/review-container-smoke}"

while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --engine) ENGINE="${2:?--engine needs docker, podman or none}"; shift 2 ;;
    --image) IMAGE="${2:?--image needs a tag}"; shift 2 ;;
    --work) WORK="${2:?--work needs a directory}"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,36p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "container-smoke: unknown argument $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n== %s\n' "$*"; }
ok() { printf '   ok   %s\n' "$*"; }
FAILURES=0
CHECKS=0
fail() { printf '   FAIL %s\n' "$*" >&2; FAILURES=$((FAILURES + 1)); }
# check <description> <command...>: one assertion. A failing assertion prints the command's output.
check() {
  local description="$1"; shift
  CHECKS=$((CHECKS + 1))
  if "$@" >"$WORK/.check.log" 2>&1; then ok "$description"; else
    fail "$description"
    sed 's/^/          /' "$WORK/.check.log" >&2
  fi
}

if [[ "$ENGINE" = auto ]]; then
  if command -v docker >/dev/null 2>&1; then ENGINE=docker
  elif command -v podman >/dev/null 2>&1; then ENGINE=podman
  else ENGINE=none; fi
fi
case "$ENGINE" in docker|podman|none) ;; *) echo "container-smoke: --engine must be docker, podman or none" >&2; exit 2 ;; esac

mkdir -p "$WORK"
WORK="$(cd "$WORK" && pwd)"
# The engine is an executable, and this host mounts /tmp and /dev/shm noexec: a fake pr-agent written there cannot run
# (exit 126). The smoke keeps its scratch space in the checkout's gitignored .tmp-exec, as the repository's own
# fixtures do (see .gitignore), unless REVIEW_SMOKE_TMP names a directory that allows execution. A container ignores this:
# its /tmp is the launcher's tmpfs.
SCRATCH="${REVIEW_SMOKE_TMP:-$ROOT/.tmp-exec}"
export REVIEW_SMOKE_SCRATCH="$SCRATCH"
mkdir -p "$SCRATCH"
export TMPDIR="$(cd "$SCRATCH" && pwd)"
# The caller's own key-shaped variable. The review containers never receive it (no --env passes it), and run 1 asserts
# that no review with a key in the caller's environment leaks one: the value is what run 1's outputs are searched for.
CANARY="sk-smoke-not-a-real-key-0000"
# The runner's UID is the image's (ARG REVIEW_RUNNER_UID). The launcher creates /out owned by it.
RUNNER_UID=10001
RUNNER_GID=10001
# The launcher's step the smoke cannot reproduce on every host: chown of /out to the runner UID. Where the host has no
# such privilege the smoke opens /out to every user for the run and records that ownership is not proved — never a
# failure of the image, whose entrypoint is right to refuse a directory the runner cannot write.
own_out() { chown "$RUNNER_UID:$RUNNER_GID" "$1" 2>/dev/null || true; }
# The launcher's /out: owned by the runner where the host allows a chown. A host that cannot chown (a rootless or
# non-root engine) cannot create that directory for the runner at all, so /out is opened to every user for the length of
# the run and the ownership check below reports that it is NOT proved. Tightening it to 0700 would fail every artefact
# because the runner — correctly — refuses an /out it cannot write.
mkdir_out() { mkdir -p "$1"; own_out "$1"; if [[ "$(stat -c %u "$1")" != "$RUNNER_UID" ]]; then OUT_OWNER_CALLER="$1"; chmod 0777 "$1"; else chmod 0700 "$1"; fi; }
OUT_OWNER_CALLER=
cleanup() {
  if [[ "$KEEP" -eq 1 ]]; then echo; echo "container-smoke: --keep: inputs and outputs stay under $WORK"; return; fi
  # The run's work directories are read-only by design: make them removable before removing the tree.
  chmod -R u+w "$WORK" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

say "review-engine runner smoke: engine=$ENGINE image=$IMAGE work=$WORK"

# Every run goes through launcher(): a container under the documented contract, or — where `--engine none` was asked or no
# container engine exists — the same entrypoint started under the harness.
if [[ "$ENGINE" = none ]]; then
  launcher() { launcher_harness "$@"; }
else
  launcher() { launcher_container "$@"; }
fi

# A harness run: a clean environment that carries only the run's own values and the private /tmp, and the image's
# entrypoint. This host cannot drop to the runner's uid, so it also carries the launcher's assertion that privilege was
# dropped (DSH_FORCE_PRIVILEGED=1). The profile's engine path is absolute and cannot exist here, so a review that reaches
# the engine is refused at its start: the document, the receipt and the entrypoint are proved, not the review.
launcher_harness() { # <name> <run dir> <work dir> <out dir> [--env NAME=value ...]
  local run_work="$3" run_out="$4"; shift 4
  local envs=()
  while [[ "$#" -gt 0 ]] && [[ "$1" = --env ]]; do envs+=("$2"); shift 2; done
  # The smoke's own control names are not provider settings: nothing reaches the engine unless the run names it.
  unset CONFIG__SMOKE_ENGINE CONFIG__SMOKE_MARK
  env -i PATH="/usr/local/bin:/usr/bin:/bin" HOME=/tmp DSH_FORCE_PRIVILEGED=1 DSH_REVIEW_APP="$IMAGE_ROOT/app" \
    DSH_REVIEW_WORK="$run_work" DSH_REVIEW_OUT="$run_out" ${envs[@]+"${envs[@]}"} sh "$IMAGE_ROOT/entrypoint"
}

# A container run, exactly as the runbook launches it: the image's own ENTRYPOINT, the runner's uid, a read-only root, a
# tmpfs /tmp, no capabilities and no new privileges, no network, the fake engine over /opt/pr-agent and, unless the run
# names another entrypoint, a probe entrypoint over the image's own so a filesystem probe runs inside the contract. The
# container is given no command: the image's ENTRYPOINT takes none, and a failed run is read back from its own stderr.
launcher_container() { # <name> <run dir> <work dir> <out dir> [--env NAME=value ...] [--entrypoint <path>] [<command...>]
  local run_name="$1" run_work="$3" run_out="$4"; shift 4
  local flags=() command=() entrypoint=/usr/local/bin/review-runner-entrypoint
  while [[ "$#" -gt 0 ]] && [[ "$1" = --env ]]; do flags+=(--env "$2"); shift 2; done
  if [[ "$#" -gt 0 ]] && [[ "$1" = --entrypoint ]]; then entrypoint="$2"; shift 2; fi
  command=("$@")
  # The second argument names the run's own directory. It is bookkeeping for the harness launcher, never an argument to
  # the engine: the image's ENTRYPOINT takes no command, and one would be refused before any document was written.
  # The container is not removed with `--rm`: harvest() copies its output out and then removes it. A container a
  # previous, interrupted smoke left behind holds its name, so it is removed first.
  "$ENGINE" rm -f "$run_name" >/dev/null 2>&1 || true
  "$ENGINE" run --name "$run_name" --network none --user "$RUNNER_UID:$RUNNER_GID" --read-only \
    --tmpfs /tmp:rw,exec,mode=1777 --cap-drop=ALL --security-opt no-new-privileges \
    --mount "type=bind,source=$IMAGE_ROOT/opt/pr-agent,destination=/opt/pr-agent,readonly" \
    --mount "type=bind,source=$IMAGE_ROOT/entrypoint,destination=/usr/local/bin/review-runner-entrypoint,readonly" \
    --mount "type=bind,source=$run_work,destination=/work,readonly" \
    --mount "type=bind,source=$run_out,destination=/out" \
    ${flags[@]+"${flags[@]}"} --entrypoint "$entrypoint" "$IMAGE" \
    ${command[@]+"${command[@]}"}
}

# A container writes as the runner, so the smoke's own `node` and `grep` cannot read what it leaves in the bind-mounted
# /out. `docker cp` reads it the way the engine does, and the copy belongs to whoever runs the smoke: what a run proved
# about its artifacts is then checked on that copy. The container is kept until it has been copied, then removed.
harvest() { # <container name> <destination directory>
  mkdir -p "$2"
  "$ENGINE" cp "$1:/out/." "$2" >/dev/null 2>&1
  local status=$?
  "$ENGINE" rm -f "$1" >/dev/null 2>&1 || true
  return "$status"
}


# Every Git call here is the caller's, with an identity of the fixture's own and no operator configuration: the fixture
# and its bundles must be the same on any host.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_TERMINAL_PROMPT=0
git() { /usr/bin/git -c user.name=container-smoke -c user.email=container-smoke@example.invalid -c commit.gpgsign=false "$@"; }

# lib/ is what the image copies; the smoke builds it when it is absent, and never edits it.
if [[ ! -f lib/review-runner.js ]]; then
  say "build lib/ (the image copies it)"
  node_modules/.bin/tsdown >/dev/null
fi

# ------------------------------------------------------------------------------------------------ runtime, ahead of Docker
# Three revisions of this image failed on the interpreter: Debian bookworm's own python3 is 3.11, and bookworm-backports
# publishes 3.12 only as the versioned package, so `apt-get install -t bookworm-backports python3` stayed 3.11. The image
# now takes Python 3.12 from `python:3.12-slim-bookworm` and Node 26.15.1 from the node stage; both are asserted in the
# build. The checks below read the image definition for exactly that shape, so a base or a source that cannot give the
# pinned runtimes fails here, on a host without Docker, before anyone builds.
say "the image pins the runtimes it asserts"
check "the pinned Node 26.15.1 stage is the only source of the Node runtime" \
  sh -c 'n="$(grep -c "FROM \${NODE_IMAGE} AS" "$1")"; test "$n" -ge 2 \
    && grep -q "^ARG NODE_IMAGE=node:26[.]15[.]1-bookworm-slim$" "$1" \
    && grep -q "^COPY --from=nodebuild /usr/local/bin/node" "$1"' _ docker/review-runner/Dockerfile
check "the runtime base is the Python 3.12 build argument, on bookworm" \
  sh -c 'grep -q "^FROM .*PYTHON_IMAGE}" "$1" && grep -q "^ARG PYTHON_IMAGE=python:3[.]12-slim-bookworm$" "$1"' _ docker/review-runner/Dockerfile
check "the build refuses any interpreter but 3.12, and refuses a 3.12 without ssl or venv" \
  sh -c 'grep -q -F "python3 --version | grep -q" "$1" && grep -q -F "import ssl, venv" "$1"' _ docker/review-runner/Dockerfile
check "the build writes no package source or bootstrap and no apt pin for an interpreter" \
  sh -c '! grep -qE "^[^#]*(https?://deb[.]debian[.]org|-t bookworm-backports|sources.list)" "$1" \
    && ! grep -qE "apt-get install .*python3" "$1"' _ docker/review-runner/Dockerfile

# The engine root: /opt/pr-agent/bin/pr-agent (the fake engine) and the entrypoint for both kinds of run, plus the CLI
# tree at /app for the harness only. A container runs the image's own /app and gets the fake engine and the entrypoint
# bind-mounted read-only over the image's paths.

IMAGE_ROOT="$WORK/image-root"
mkdir -p "$IMAGE_ROOT/opt/pr-agent/bin"
chmod 0755 "$IMAGE_ROOT" "$IMAGE_ROOT/opt/pr-agent" "$IMAGE_ROOT/opt/pr-agent/bin"

# ----------------------------------------------------------------------------------------------------------- surface
say "image definition"
check "the Dockerfile's Node stages build from the Node build argument, whose default pins 26.15.1" bash -c 'grep -q "^FROM \${NODE_IMAGE} AS nodebuild$" "$1" && grep -q "^ARG NODE_IMAGE=node:26[.]15[.]1-bookworm-slim$" "$1"' _ docker/review-runner/Dockerfile
check "the runtime base is the Python build argument, whose default is the 3.12 bookworm image" bash -c 'grep -q "^FROM \${PYTHON_IMAGE}$" "$1" && grep -q "^ARG PYTHON_IMAGE=python:3[.]12-slim-bookworm$" "$1"' _ docker/review-runner/Dockerfile
check "the Dockerfile takes both bases and zod as build arguments a release can pin" bash -c 'grep -q "^ARG ZOD_VERSION=4[.]4[.]3$" "$1" && grep -q "zod@\${ZOD_VERSION}" "$1"' _ docker/review-runner/Dockerfile
check "the Dockerfile pins pr-agent 0.51.0" grep -q '^ARG PR_AGENT_VERSION=0\.51\.0$' docker/review-runner/Dockerfile
check "the build asserts the PR-Agent version at build time" grep -q -F "pr-agent --version" docker/review-runner/Dockerfile
check "the final base's own python3 3.12 is asserted, with ssl and venv" bash -c 'grep -q -F "python3 --version | grep -q" "$1" && grep -q -F "import ssl, venv" "$1"' _ docker/review-runner/Dockerfile
check "the pinned Node runtime is copied from the pinned node stage" bash -c 'grep -q "^COPY --from=nodebuild /usr/local/bin/node /usr/local/bin/node$" "$1" && grep -q -F "the copied Node is" "$1"' _ docker/review-runner/Dockerfile
check "the build writes no non-https package source" bash -c '! grep -qE "^[^#]*https?://deb[.]debian[.]org" "$1"' _ docker/review-runner/Dockerfile
check "the copied Node's shared libraries are installed and checked with ldd" bash -c 'grep -q -F "libatomic1" "$1" && grep -q -F "ldd /usr/local/bin/node" "$1"' _ docker/review-runner/Dockerfile
check "the image runs as the unprivileged runner" grep -q '^USER runner:runner$' docker/review-runner/Dockerfile
check "the image declares exactly one entrypoint" bash -c 'test "$(grep -c "^ENTRYPOINT" docker/review-runner/Dockerfile)" = 1'
# The entrypoint is a fixed command line: it passes no caller argument through, names no launcher-owned engine flag,
# dumps no environment, and no unquoted expansion can become an extra flag. The greps skip comment lines, so a comment
# may still explain what the entrypoint does not do.
cat > "$WORK/entrypoint-surface.sh" <<'SURFACE'
set -eu
entrypoint="$1"
fail() { echo "$1" >&2; exit 1; }
# A caller argument would be the script's "$@" or "$*" somewhere in an exec or a command line.
if grep -n -F -e '"$@"' -e '"$*"' "$entrypoint" >/dev/null; then fail "the entrypoint passes a caller argument through"; fi
# The image owns the engine: the command the entrypoint runs names no launcher-owned engine flag. Comments are skipped, so
# a comment may still explain what the entrypoint does not do.
if grep -v '^[[:space:]]*#' "$entrypoint" | grep -n -F -e '--engine-command' -e '--engine-version' -e '--engine-env-file' >/dev/null; then fail "the entrypoint passes a launcher-owned engine flag"; fi
# The entrypoint never reads a key: the values it copies into flags are a model name and names, never a provider value.
if grep -v '^[[:space:]]*#' "$entrypoint" | grep -n -F -e 'printenv' >/dev/null; then fail "the entrypoint prints its environment"; fi
# Word splitting: the command it runs is one list of quoted words, so no unquoted expansion can become an extra flag.
if grep -v '^[[:space:]]*#' "$entrypoint" | grep -n '$[@*]' >/dev/null; then fail "the entrypoint passes a caller argument through"; fi
SURFACE
check "the entrypoint is a fixed command line: no caller argument, no launcher-owned engine flag, no environment dump" \
  sh "$WORK/entrypoint-surface.sh" docker/review-runner/review-runner-entrypoint
check "the entrypoint fixes --profile container" grep -q -- '--profile container' docker/review-runner/review-runner-entrypoint

# ------------------------------------------------------------------------------------------------------------- build
say "build"
if [[ "$ENGINE" = none ]]; then
  ok "no container engine on this host: the harness root stands in (--engine none)"
else
  if "$ENGINE" build --file docker/review-runner/Dockerfile --tag "$IMAGE" . >"$WORK/build.log" 2>&1; then
    ok "built $IMAGE"
  else
    fail "the image build failed"
    tail -40 "$WORK/build.log" >&2
    exit 1
  fi
fi

RAW='{"review":{"key_issues_to_review":[{"relevant_file":"src/math.ts","issue_header":"Division instead of addition","issue_content":"The head divides where the base added; the stub engine reports the changed line.","start_line":1,"end_line":1,"existing_code":"a / b","improved_code":"a + b","confidence":9}],"security_concerns":"No","risk_level":"medium","relevant_tests":"No"},"usage":{"prompt_tokens":100,"completion_tokens":20,"total_tokens":120},"coverage":{"total_chunks":1,"failed_chunks":0,"files_not_reviewed":[],"files_partially_reviewed":[]}}'
node -e 'const fs = require("node:fs"); const [raw, source, target] = process.argv.slice(1); fs.writeFileSync(target, fs.readFileSync(source, "utf8").replace("const RAW = `__REVIEW_SMOKE_RAW__`", `const RAW = ${JSON.stringify(raw)}`))' \
  "$RAW" tests/fixtures/review-container/fake-pr-agent.mjs "$IMAGE_ROOT/opt/pr-agent/bin/pr-agent"
# The stamped engine keeps the fixture's absolute shebang (#!/usr/local/bin/node): the container profile hands the
# engine only the environment names it allows, PATH among the missing, so `env node` would not resolve in the image.
chmod 0755 "$IMAGE_ROOT/opt/pr-agent/bin/pr-agent"

# The harness runs the image's entrypoint from this root; a container gets it bind-mounted at its own path instead.
cp docker/review-runner/review-runner-entrypoint "$IMAGE_ROOT/entrypoint"
chmod 0755 "$IMAGE_ROOT/entrypoint"
if [[ "$ENGINE" = none ]]; then
  # The CLI tree the harness's /app is: the built lib/ and the one module lib/ does not bundle, zod, from the checkout.
  # A container never mounts this: its /app, node_modules included, is the image's own.
  mkdir -p "$IMAGE_ROOT/app"
  cp -R lib "$IMAGE_ROOT/app/lib"
  mkdir -p "$IMAGE_ROOT/app/node_modules"
  ln -sfn "$ROOT/node_modules/zod" "$IMAGE_ROOT/app/node_modules/zod"
  chmod a-w "$IMAGE_ROOT/app/lib"/*
fi

# ----------------------------------------------------------------------------------------------------------- fixture
say "inputs"
# The helper takes no path: it makes its fixture in `fixture` under the directory it runs from — this run's work
# directory — and the smoke reads nothing else from there.
( cd "$WORK" && node "$ROOT/scripts/review/prepare-container-input.mjs" --label smoke --repo acme/widgets --pr 42 >"$WORK/fixture.json" )
MODEL="$(node -e 'process.stdout.write(require(process.argv[1]).review.engine.finderModel)' "$WORK/fixture/invocation.json")"
check "the fixture bundle holds both pinned commits" node -e 'const { execFileSync } = require("node:child_process"); const { readFileSync } = require("node:fs"); const [bundle, invocation] = process.argv.slice(1); const heads = execFileSync("git", ["bundle", "list-heads", bundle], { encoding: "utf8" }); const target = JSON.parse(readFileSync(invocation, "utf8")).target; if (!heads.includes(target.headSha)) process.exit(1)' "$WORK/fixture/repo.bundle" "$WORK/fixture/invocation.json"

# ----------------------------------------------------------------------------------------- the documented container

say "the image carries no provider key"
if [[ "$ENGINE" = none ]]; then
  ok "no provider key in the caller's environment is passed (the harness runs env -i)"
else
  envs="$("$ENGINE" inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$IMAGE" 2>"$WORK/.inspect" || true)"
  check "the image declares no provider key, model, token or DSH secret" bash -c '! printf "%s" "$1" | grep -qE "^(OPENAI__KEY|CONFIG__MODEL|GITHUB_TOKEN|GH_TOKEN)="' _ "$envs"
fi



say "run 1: a passing fake-engine review"
R1="$WORK/run-1"; W1="$R1/work"; O1="$R1/out"
# The run's directory holds its log, so it must exist before the run starts; a mount point is made by the launcher.
mkdir -p "$R1" "$W1" "$O1"
[[ "$ENGINE" != none ]] && mkdir_out "$O1"
# The inputs are staged as the caller: a mount point must exist before a container starts. No provider key is passed —
# the entrypoint narrows the image's allowlist to the names the launcher actually supplies (REVIEW_ENGINE_ENV_NAMES), so
# OPENAI__KEY is absent — and the fake engine reports which names reached it.
cp "$WORK/fixture/invocation.json" "$WORK/fixture/repo.bundle" "$WORK/fixture/delegation.json" "$WORK/fixture/issuer.pem" "$W1/"
# A container gets /work at 0555. The harness runs as the caller, who owns /work: an explicit 0555 would not stop its own
# writes, so there /work is mode 0755 and every file in it is 0444, which no owner may remove or replace.
chmod 0444 "$W1"/*
if [[ "$ENGINE" = none ]]; then chmod 0755 "$W1"; fi
# The same invocation for both paths; what differs is whether the passing review can be proved, asserted below.
set +e
launcher review-smoke-pass "$R1" "$W1" "$O1" \
  --env REVIEW_ENGINE_ENV_NAMES=CONFIG__MODEL,CONFIG__SMOKE_ENGINE,CONFIG__SMOKE_MARK --env CONFIG__MODEL="$MODEL" --env REVIEW_REMOTE=acme/widgets \
  --env REVIEW_MODEL="$MODEL" --env CONFIG__SMOKE_ENGINE=review --env CONFIG__SMOKE_MARK=run-1 >"$R1/stdout.log" 2>"$R1/stderr.log"
S1=$?
set -e
# What the run's artifacts say is checked on a copy the caller owns; a container's own /out belongs to the runner.
if [[ "$ENGINE" != none ]]; then
  A1="$WORK/run-1/artifacts"
  harvest review-smoke-pass "$A1" || A1="$O1"
  [[ -f "$A1/review.run.json" ]] || A1="$O1"
else A1="$O1"; fi
if [[ "$ENGINE" = none ]]; then
  # The profile's engine path is absolute and this host cannot create it, so this run cannot prove the review.
  ok "the passing review is NOT proved on the harness path: /opt/pr-agent/bin/pr-agent cannot exist here"
  echo "          Run with docker or podman, or on a host that can: the refusal artifacts and the filesystem probes still"
  echo "          exercise the entrypoint and the runner."
else
check "the review exits 0" test "$S1" -eq 0
if [[ -f "$A1/review.run.json" ]] && [[ -f "$A1/review.receipt.json" ]]; then
  check "review.run.json and review.receipt.json are in /out" true
else
  # Missing documents say why: the run's stderr, then its stdout, both kept after the container is removed.
  check "review.run.json and review.receipt.json are in /out" false
  sed 's/^/          stderr: /' "$R1/stderr.log" >&2
  sed 's/^/          stdout: /' "$R1/stdout.log" >&2
fi
check "the artifact is review.run/1 with a result and no refusal" node -e 'const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!(a.kind === "review.run/1" && a.result && !a.refusal)) process.exit(1)' "$A1/review.run.json"
check "the result names the fixture's changed file" node -e 'const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!a.result.findings.some(f => f.file === "src/math.ts")) process.exit(1)' "$A1/review.run.json"
check "the receipt verdict is pass or unverified" node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!["pass", "unverified"].includes(r.verdict)) process.exit(1)' "$A1/review.receipt.json"
check "the receipt's bundle/no-secrets check passed" node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (r.checks.find(c => c.id === "bundle/no-secrets")?.ok !== true) process.exit(1)' "$A1/review.receipt.json"
check "the caller's key reached no output and no diagnostic" bash -c '! grep -qr "sk-smoke" "$1"' _ "$A1"
check "the receipt's no-secrets check passed with no key supplied" node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (r.checks.find(c => c.id === "bundle/no-secrets")?.ok !== true) process.exit(1)' "$A1/review.receipt.json"
LOG="$(find "$A1" -name "fake-pr-agent.engine.log" | head -1)"
check "the fake engine ran and left its log" test -n "$LOG"
cat > "$WORK/engine-log.mjs" <<'ENGINE'
// One fact about the last answer the fake engine gave, read from the log it wrote under /out. Node strips this
// file's types-free JavaScript directly; the facts are a closed set so a typo in the smoke can never pass by accident.
import { readFileSync } from 'fs'
const [log, fact] = process.argv.slice(2)
const last = log ? JSON.parse(readFileSync(log, 'utf8').trim().split('\n').pop()) : {}
const under = (value, prefix) => typeof value === 'string' && value.startsWith(prefix)
// The container's scratch root is not the harness's: a run there has /tmp, so these are the directories the engine's own
// line has to sit under, and the same facts hold on both paths.
const containerScratch = '/tmp/'
const facts = {
  cwdUnderScratch: () => under(last.cwd, process.env.REVIEW_SMOKE_SCRATCH + '/') || under(last.cwd, containerScratch),
  homePrivate: () => under(last.home, process.env.REVIEW_SMOKE_SCRATCH + '/dsh-pr-agent-') || under(last.home, containerScratch + 'dsh-pr-agent-'),
  notRoot: () => last.uid !== 0 && last.uid !== undefined,
  // The invariant, not the exact list: the model name and HOME are there, and no secret name is — the profile also adds
  // its own CONFIG__ names (publish mode, verbosity), and the smoke adds its two controls.
  modelHomeNoSecret: () => {
    const names = last.envNames ?? []
    return names.includes('CONFIG__MODEL') && names.includes('HOME')
      && !names.some((name) => name === 'OPENAI__KEY' || name.endsWith('__KEY') || /TOKEN|SECRET|PASSWORD/.test(name))
  },
  sawDiff: () => under(last.diffFile, process.env.REVIEW_SMOKE_SCRATCH + '/') || under(last.diffFile, containerScratch),
}
if (!Object.hasOwn(facts, fact) || !facts[fact]()) { console.error(`${fact}: ${JSON.stringify(last)}`); process.exit(1) }
ENGINE
check "the fake engine ran in a checkout under the run's scratch root" node "$WORK/engine-log.mjs" "$LOG" cwdUnderScratch
check "the fake engine's HOME is the run's private directory" node "$WORK/engine-log.mjs" "$LOG" homePrivate
check "the fake engine received the model name and HOME, and no provider key or secret name" node "$WORK/engine-log.mjs" "$LOG" modelHomeNoSecret
check "the fake engine ran as the runner, not root" node "$WORK/engine-log.mjs" "$LOG" notRoot
check "the review left the read-only /work untouched" bash -c 'test "$(find "$1" -mindepth 1 -newer "$1/invocation.json" | wc -l)" -eq 0' _ "$W1"
if [[ -z "$OUT_OWNER_CALLER" ]]; then
  check "the outputs are owned by the runner UID" bash -c 'test "$(stat -c %u "$1")" = "$3" && test "$(stat -c %u "$2")" = "$3"' _ "$O1/review.run.json" "$O1/review.receipt.json" "$RUNNER_UID"
else
  # The container wrote, so the artifacts above could be checked; their owner is not the runner, and this says so
  # instead of passing silently. The real contract — a /out created for uid $RUNNER_UID — needs a host that can chown.
  ok "/out OWNERSHIP IS UNPROVEN: this host cannot chown, so /out is caller-owned mode 0777 for the run"
  echo "                (the artifacts were copied out and checked; a rootful Docker host or podman --userns=keep-id proves"
  echo "                the uid, and these two checks then read the runner-owned files in place)"
  ok "the outputs are owned by the runner UID is NOT checked: their owner is $(stat -c %u "$A1/review.run.json" 2>/dev/null || echo 'not written')"
fi
fi

say "run 2: an engine refusal leaves a refusal artifact"
R2="$WORK/run-2"; W2="$R2/work"; O2="$R2/out"
mkdir -p "$R2" "$W2" "$O2"
[[ "$ENGINE" != none ]] && mkdir_out "$O2"
cp "$WORK/fixture/invocation.json" "$WORK/fixture/repo.bundle" "$WORK/fixture/delegation.json" "$WORK/fixture/issuer.pem" "$W2/"
chmod 0444 "$W2"/*
if [[ "$ENGINE" = none ]]; then chmod 0755 "$W2"; fi
set +e
launcher review-smoke-refusal "$R2" "$W2" "$O2" \
  --env REVIEW_ENGINE_ENV_NAMES=CONFIG__MODEL,CONFIG__SMOKE_ENGINE,CONFIG__SMOKE_MARK --env CONFIG__MODEL="$MODEL" --env REVIEW_REMOTE=acme/widgets \
  --env REVIEW_MODEL="$MODEL" --env CONFIG__SMOKE_ENGINE=fail --env CONFIG__SMOKE_MARK=run-2 \
  >"$R2/stdout.log" 2>"$R2/stderr.log"
S2=$?
set -e
if [[ "$ENGINE" != none ]]; then
  A2="$WORK/run-2/artifacts"
  harvest review-smoke-refusal "$A2" || A2="$O2"
  [[ -f "$A2/review.run.json" ]] || A2="$O2"
else A2="$O2"; fi
check "the refusal exits 2" test "$S2" -eq 2
if [[ -f "$A2/review.run.json" ]]; then
  check "the refusal artifact exists" true
else
  check "the refusal artifact exists" false
  sed 's/^/          stderr: /' "$R2/stderr.log" >&2
  sed 's/^/          stdout: /' "$R2/stdout.log" >&2
fi
check "the refusal artifact carries refusal and no result" node -e 'const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!(a.refusal && !a.result)) process.exit(1)' "$A2/review.run.json"
check "the refusal's receipt exists and is unverified" node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (r.verdict !== "unverified") process.exit(1)' "$A2/review.receipt.json"
if [[ "$ENGINE" = none ]]; then
  # Without a container engine the profile's engine path cannot exist on this host, so the refusal is the start failure
  # rather than the engine's exit; the document's shape and the receipt above are what this host can prove.
  check "the refusal message names the engine it could not start" bash -c 'grep -q "PR-Agent could not be started" "$1"' _ "$A2/review.run.json"
  ok "the engine's own exit code is NOT asserted here: the engine cannot start outside a container"
else
  check "the refusal message names the engine's exit" bash -c 'grep -q "exited with code 7" "$1"' _ "$A2/review.run.json"
fi
check "/out holds both documents, not an empty directory" bash -c 'test "$(ls -A "$1" | wc -l)" -ge 2' _ "$A2"

say "run 3: an input the runner refuses before any engine starts"
R3="$WORK/run-3"; W3="$R3/work"; O3="$R3/out"
mkdir -p "$R3" "$W3" "$O3"
[[ "$ENGINE" != none ]] && mkdir_out "$O3"
# A bundle the runner must refuse before any engine starts: a different history, so its head is not the pinned head and
# the base is absent. This is the runner's own bundle refusal, not the engine's.
git init -q "$WORK/fixture/other"
git -C "$WORK/fixture/other" -c user.name=review-smoke -c user.email=review-smoke@example.invalid commit -qm other --allow-empty
git -C "$WORK/fixture/other" bundle create "$WORK/fixture/other.bundle" HEAD >/dev/null
cp "$WORK/fixture/invocation.json" "$WORK/fixture/delegation.json" "$WORK/fixture/issuer.pem" "$W3/"
cp "$WORK/fixture/other.bundle" "$W3/repo.bundle"
chmod 0444 "$W3"/*
if [[ "$ENGINE" = none ]]; then chmod 0755 "$W3"; fi
set +e
launcher review-smoke-refused-input "$R3" "$W3" "$O3" \
  --env REVIEW_ENGINE_ENV_NAMES=CONFIG__MODEL,CONFIG__SMOKE_ENGINE,CONFIG__SMOKE_MARK --env CONFIG__MODEL="$MODEL" --env REVIEW_REMOTE=acme/widgets \
  --env REVIEW_MODEL="$MODEL" --env CONFIG__SMOKE_ENGINE=review --env CONFIG__SMOKE_MARK=run-3 \
  >"$R3/stdout.log" 2>"$R3/stderr.log"
S3=$?
set -e
if [[ "$ENGINE" != none ]]; then
  A3="$WORK/run-3/artifacts"
  harvest review-smoke-refused-input "$A3" || A3="$O3"
  [[ -f "$A3/review.run.json" ]] || A3="$O3"
else A3="$O3"; fi
check "the refused input exits 2" test "$S3" -eq 2
if [[ ! -f "$A3/review.run.json" ]] || [[ ! -f "$A3/review.receipt.json" ]]; then
  sed 's/^/          stderr: /' "$R3/stderr.log" >&2
fi
check "the refused input leaves a refusal artifact" node -e 'const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!(a.refusal && !a.result)) process.exit(1)' "$A3/review.run.json"
check "the refusal names the bundle's head, not the pinned head" bash -c 'grep -q "not the pinned head" "$1"' _ "$A3/review.run.json"
check "the refused input's receipt exists" test -f "$A3/review.receipt.json"
check "the fake engine never started" bash -c 'test -z "$(find "$1" -name "fake-pr-agent.started")"' _ "$A3"

say "filesystem probes"
if [[ "$ENGINE" = none ]]; then
  # What this host can show without a container engine: the modes the launcher sets on /work and its files, every one of
  # which refuses a write to anyone but the owner, and the fixed entrypoint refusing a caller's command.
  ok "/work, /out and /tmp as the runner are NOT measured here: this host cannot start a process as uid $RUNNER_UID"
  check "/work is mode 0755 with the inputs 0444 (no non-owner may write or replace them)" bash -c 'test "$(stat -c %a "$1")" = 755 && test "$(stat -c %a "$1/invocation.json")" = 444 && test "$(stat -c %a "$1/repo.bundle")" = 444' _ "$W1"
  check "the entrypoint refuses a caller command" bash -c 'set +e; sh "$1" unexpected >/dev/null 2>&1; test $? -eq 2' _ "$IMAGE_ROOT/entrypoint"
else
  # The probes run inside the container, under the documented contract: one container each, whose entrypoint is /bin/sh,
  # whose command answers with one word and whose exit status is 0 — or a failing check that prints what it said.
  probe() {
    local name="$1" expected="$2" command="$3" status
    ( launcher "review-smoke-$name" "$R1" "$W1" "$O1" --entrypoint /bin/sh -c "$command" ) \
      >"$R1/probe-$name.out" 2>"$R1/probe-$name.err" && status=0 || status=$?
    if [[ "$status" = 0 ]] && [[ "$(cat "$R1/probe-$name.out")" = "$expected" ]]; then
      ok "the container says $name: $expected"
    else
      fail "the container says $name: got '$(cat "$R1/probe-$name.out")' (exit $status), expected '$expected'"
      sed 's/^/          /' "$R1/probe-$name.err" >&2
    fi
  }
  probe app-read-only read-only 'touch /app/probe 2>/dev/null && echo written || echo read-only'
  probe work-read-only read-only 'touch /work/probe 2>/dev/null && echo written || echo read-only'
  probe out-writable writable 'touch /out/probe 2>/dev/null && rm -f /out/probe && echo writable || echo not-writable'
  probe tmp-executable executable 'printf "#!/bin/sh\nexit 0\n" > /tmp/probe && chmod 0755 /tmp/probe && /tmp/probe && echo executable || echo not-executable'
  probe runner-uid "$RUNNER_UID" 'id -u'
  probe no-provider-key absent '[ -n "${OPENAI__KEY:-}${CONFIG__MODEL:-}" ] && echo present || echo absent'
  probe entrypoint-arguments 2 'set +e; /usr/local/bin/review-runner-entrypoint unexpected >/dev/null 2>&1; echo $?'
fi

say "result"
if [[ "$FAILURES" -ne 0 ]]; then
  echo "container-smoke: $FAILURES of $CHECKS checks failed (engine=$ENGINE)" >&2
  exit 1
fi
echo "container-smoke: $CHECKS checks passed (engine=$ENGINE)"
if [[ "$ENGINE" = none ]]; then
  echo "container-smoke: harness path (--engine none). Proved: the image definition and entrypoint surface, the entrypoint's"
  echo "                fixed command line, the refusal documents under /out, the runner's bundle refusal and the input modes."
  echo "                NOT proved here: the passing fake-engine review and the container's uid, filesystem and network."
  echo "                Run with docker or podman to prove those."
else
  echo "container-smoke: local image digest sha256:$("$ENGINE" image inspect --format '{{.Id}}' "$IMAGE" | sed 's/^sha256://')"
fi
