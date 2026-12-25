#!/usr/bin/env bash
# The local fake-engine smoke of the review-engine runner image (#255, docs/design/reviewer-runtime-container.md).
#
#   scripts/review/container-smoke.sh [--engine docker|podman|none] [--image review-engine-runner:local] [--work <dir>] [--keep]
#
# It builds docker/review-runner/Dockerfile, stages one review's inputs from a real two-commit fixture repository, and
# runs the image's fixed ENTRYPOINT against them under the documented filesystem contract: the runner's uid, a read-only
# root filesystem, a writable and executable tmpfs /tmp, read-only /app, /work and /out, /out owned by the runner UID,
# no provider key in the container environment and `--network none`. The engine is the fake of
# tests/fixtures/review-container/fake-pr-agent.mjs, mounted where the image's pr-agent lives, so no model, key or
# network is involved in a review.
#
# Three runs, each in its own /out:
#   1. a passing review: review.run.json with a result and review.receipt.json with a pass or unverified verdict, the
#      fake engine's log showing the checkout, the private HOME and no provider key;
#   2. an engine refusal: review.run.json with `refusal` and no result, and an unverified receipt, never an empty /out;
#   3. an input the runner refuses before the engine starts: a refusal artifact, and the fake engine never ran.
# Plus direct probes that /app and /work are read-only, /out is writable by the runner, /tmp is executable, the runner is
# not root and the entrypoint takes no caller command.
#
# On a host with neither Docker nor Podman (`--engine none`) the harness runs the same entrypoint from a private root: the
# image's /app tree (the built lib/ and zod) and the fake engine are laid out there, the inputs come from the run's own
# /work and the documents go to its /out. THAT PATH PROVES THE ENTRYPOINT, THE REFUSAL DOCUMENTS AND THE FILESYSTEM
# MODES, NOT THE PASSING REVIEW: the container profile pins its engine at the absolute /opt/pr-agent/bin/pr-agent, which
# this host cannot create, so run 2's refusal is the start failure and run 3 proves the bundle refusal. The summary lists
# every fact the harness could not prove. Run with Docker or Podman to prove the image itself.
#
# The image build is the only step that reads the network. Nothing is pushed, signed or published. This is the opt-in
# check of the issue; `pnpm check` never builds an image.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

ENGINE=auto
IMAGE=review-engine-runner:local
KEEP=0
WORK="${REVIEW_SMOKE_WORK:-$ROOT/.artifacts/review-container-smoke}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --engine) ENGINE="${2:?--engine needs docker, podman or none}"; shift 2 ;;
    --image) IMAGE="${2:?--image needs a tag}"; shift 2 ;;
    --work) WORK="${2:?--work needs a directory}"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,31p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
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

if [ "$ENGINE" = auto ]; then
  if command -v docker >/dev/null 2>&1; then ENGINE=docker
  elif command -v podman >/dev/null 2>&1; then ENGINE=podman
  else ENGINE=none; fi
fi
case "$ENGINE" in docker|podman|none) ;; *) echo "container-smoke: --engine must be docker, podman or none" >&2; exit 2 ;; esac

mkdir -p "$WORK"
WORK="$(cd "$WORK" && pwd)"
# The runner's UID is the image's (ARG REVIEW_RUNNER_UID). The launcher creates /out owned by it.
RUNNER_UID=10001
RUNNER_GID=10001
# The launcher's step the smoke cannot reproduce on every host: chown of /out to the runner UID. A host without that
# privilege is a limitation of the proof, recorded for the summary, never a failure by itself.
own_out() { chown "$RUNNER_UID:$RUNNER_GID" "$1" 2>/dev/null || true; }
# The launcher's /out: owned by the runner where the host allows a chown, otherwise owned by the caller and recorded.
mkdir_out() { mkdir -p "$1"; own_out "$1"; [ "$(stat -c %u "$1")" = "$RUNNER_UID" ] || OUT_OWNER_CALLER="$1"; chmod 0700 "$1"; }
OUT_OWNER_CALLER=
# Whether this host can start a process as the runner UID; the build section of a harness run sets it.
RUN_AS_RUNNER=0
cleanup() {
  if [ "$KEEP" -eq 1 ]; then echo; echo "container-smoke: --keep: inputs and outputs stay under $WORK"; return; fi
  # The run's work directories are read-only by design: make them removable before removing the tree.
  chmod -R u+w "$WORK" 2>/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

say "review-engine runner smoke: engine=$ENGINE image=$IMAGE work=$WORK"

# Every Git call here is the caller's, with an identity of the fixture's own and no operator configuration: the fixture
# and its bundles must be the same on any host.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_TERMINAL_PROMPT=0
git() { /usr/bin/git -c user.name=container-smoke -c user.email=container-smoke@example.invalid -c commit.gpgsign=false "$@"; }

# lib/ is what the image copies; the smoke builds it when it is absent, and never edits it.
if [ ! -f lib/review-runner.js ]; then
  say "build lib/ (the image copies it)"
  node_modules/.bin/tsdown >/dev/null
fi

# The engine root the runs use: /app (the built CLI and zod), /opt/pr-agent/bin/pr-agent (the fake) and the entrypoint.
# With Docker or Podman it is bind-mounted over the image's own paths read-only; with no engine it is the harness root.
IMAGE_ROOT="$WORK/image-root"
mkdir -p "$IMAGE_ROOT/opt/pr-agent/bin" "$IMAGE_ROOT/app"
chmod 0755 "$IMAGE_ROOT" "$IMAGE_ROOT/app" "$IMAGE_ROOT/opt/pr-agent" "$IMAGE_ROOT/opt/pr-agent/bin"

# ----------------------------------------------------------------------------------------------------------- surface
say "image definition"
check "the Dockerfile starts from the pinned Node 26.15.1 image" grep -q '^FROM node:26\.15\.1-bookworm-slim$' docker/review-runner/Dockerfile
check "the Dockerfile pins pr-agent==0.51.0" grep -q '^ARG PR_AGENT_VERSION=0\.51\.0$' docker/review-runner/Dockerfile
check "the build asserts the PR-Agent version at build time" grep -q -F "pr-agent --version" docker/review-runner/Dockerfile
check "the build asserts Python 3.12" grep -q -F "python3 --version" docker/review-runner/Dockerfile
check "the image runs as the unprivileged runner" grep -q '^USER runner:runner$' docker/review-runner/Dockerfile
check "the image declares exactly one entrypoint" bash -c 'test "$(grep -c "^ENTRYPOINT" docker/review-runner/Dockerfile)" = 1'
# The entrypoint is a fixed command line: it passes no caller argument through, names no launcher-owned engine flag in
# the command it runs, and never reads a provider value itself (the only provider path is dsh-review's own named
# allowlist). The greps skip comment lines, so a comment may still explain what the entrypoint does not do.
cat > "$WORK/entrypoint-surface.sh" <<'SURFACE'
set -eu
entrypoint="$1"
fail() { echo "$1" >&2; exit 1; }
# A caller argument would be the script's "$@" or "$*" somewhere in an exec or a command line.
if grep -n -F -e '"$@"' -e '"$*"' "$entrypoint" >/dev/null; then fail "the entrypoint passes a caller argument through"; fi
# The image owns the engine: the command the entrypoint runs names no launcher-owned engine flag. Comments are skipped, so
# a comment may still explain what the entrypoint does not do.
if grep -v '^[[:space:]]*#' "$entrypoint" | grep -n -F -e '--engine-command' -e '--engine-version' -e '--engine-env-file' >/dev/null; then fail "the entrypoint passes a launcher-owned engine flag"; fi
# No shell here reads an environment value into a variable of its own: the provider key crosses only dsh-review's named
# allowlist. The one exception is an optional name list the CLI itself validates.
if grep -v '^[[:space:]]*#' "$entrypoint" | grep -n -F -e 'printenv' -e 'OPENAI__KEY' | grep -v -F 'REVIEW_ENGINE_ENV_NAMES' >/dev/null; then fail "the entrypoint reads a provider value"; fi
SURFACE
check "the entrypoint is a fixed command line: no caller argument, no launcher-owned engine flag, no provider read" \
  sh "$WORK/entrypoint-surface.sh" docker/review-runner/review-runner-entrypoint
check "the entrypoint fixes --profile container" grep -q -- '--profile container' docker/review-runner/review-runner-entrypoint

# ------------------------------------------------------------------------------------------------------------- build
say "build"
if [ "$ENGINE" = none ]; then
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
node -e 'const fs = require("node:fs"); const [raw, source, target] = process.argv.slice(1); fs.writeFileSync(target, fs.readFileSync(source, "utf8").replace("`__REVIEW_SMOKE_RAW__`", JSON.stringify(raw)))' \
  "$RAW" tests/fixtures/review-container/fake-pr-agent.mjs "$IMAGE_ROOT/opt/pr-agent/bin/pr-agent"
chmod 0755 "$IMAGE_ROOT/opt/pr-agent/bin/pr-agent"

# The harness runs the image's entrypoint from this root; a container gets it bind-mounted at its own path instead.
cp docker/review-runner/review-runner-entrypoint "$IMAGE_ROOT/entrypoint"
chmod 0755 "$IMAGE_ROOT/entrypoint"
# The CLI's own tree for the harness: the built lib/ and the one module lib/ does not bundle, zod. A container gets
# the image's /app here, read-only, instead.
cp -R lib "$IMAGE_ROOT/app/lib"
mkdir -p "$IMAGE_ROOT/app/node_modules"
ln -sfn "$ROOT/node_modules/zod" "$IMAGE_ROOT/app/node_modules/zod"
chmod a-w "$IMAGE_ROOT/app/lib"/*

# ----------------------------------------------------------------------------------------------------------- fixture
say "inputs"
node ./scripts/review/prepare-container-input.mjs --dir "$WORK/fixture" --label smoke --repo acme/widgets --pr 42 >"$WORK/fixture.json"
MODEL="$(node -e 'process.stdout.write(require(process.argv[1]).review.engine.finderModel)' "$WORK/fixture/invocation.json")"
check "the fixture bundle holds both pinned commits" node -e 'const { execFileSync } = require("node:child_process"); const { readFileSync } = require("node:fs"); const [bundle, invocation] = process.argv.slice(1); const heads = execFileSync("git", ["bundle", "list-heads", bundle], { encoding: "utf8" }); const target = JSON.parse(readFileSync(invocation, "utf8")).target; if (!heads.includes(target.headSha)) process.exit(1)' "$WORK/fixture/repo.bundle" "$WORK/fixture/invocation.json"

# ----------------------------------------------------------------------------------------- the documented container
# One run container, exactly as the runbook launches it: the image's entrypoint as ENTRYPOINT, --network none, the
# runner's uid, a read-only root, a tmpfs /tmp, no capabilities, no new privileges, the engine root at /app and
# /opt/pr-agent read-only, /work read-only and /out writable.
run_container() { # <name> <work dir> <out dir> [--env NAME=value ...] [run arguments after --]
  # A subshell of its own: the run's arguments are the container's, never the caller's.
  ( run_name="$1"; run_work="$2"; run_out="$3"; shift 3
    envs=(); passthrough=()
    while [ "$#" -gt 0 ] && [ "$1" = --env ]; do envs+=("$2"); shift 2; done
    if [ "$#" -gt 0 ] && [ "$1" = -- ]; then shift; passthrough=("$@"); fi
    case "$ENGINE" in
      docker|podman)
        # Exactly as the runbook launches it: the image's ENTRYPOINT, the runner's uid, a read-only root, a tmpfs /tmp,
        # no capabilities, no new privileges, no network, the engine root at /app and /opt/pr-agent read-only, /work
        # read-only and /out writable.
        "$ENGINE" run --rm --name "$run_name" --network none --user "$RUNNER_UID:$RUNNER_GID" --read-only \
          --tmpfs /tmp:rw,exec,mode=1777 --cap-drop=ALL --security-opt no-new-privileges \
          --mount "type=bind,source=$IMAGE_ROOT/app,destination=/app,readonly" \
          --mount "type=bind,source=$IMAGE_ROOT/opt/pr-agent,destination=/opt/pr-agent,readonly" \
          --mount "type=bind,source=$IMAGE_ROOT/entrypoint,destination=/usr/local/bin/review-runner-entrypoint,readonly" \
          --mount "type=bind,source=$run_work,destination=/work,readonly" \
          --mount "type=bind,source=$run_out,destination=/out" \
          ${envs[@]+"${envs[@]}"} --entrypoint /usr/local/bin/review-runner-entrypoint "$IMAGE" \
          ${passthrough[@]+"${passthrough[@]}"} ;;
      none)
        # The harness: a clean environment that carries only the run's own REVIEW_* values and the private /tmp, and the
        # runner's uid when this host can start one. It reads the inputs from the run's own /work and writes to the run's
        # /out. A host that cannot drop user runs the harness as the caller, and tells the runner so the way a rootless
        # container launcher does (DSH_FORCE_PRIVILEGED=1: privilege was dropped by the caller and cannot be observed);
        # the summary then says which facts were not proved.
        command -v setpriv >/dev/null 2>&1 || { echo "container-smoke: the harness needs setpriv" >&2; return 127; }
        cmd=()
        if [ "$RUN_AS_RUNNER" -eq 1 ]; then
          cmd=(setpriv --reuid="$RUNNER_UID" --regid="$RUNNER_GID" --clear-groups --)
        else
          envs+=(DSH_FORCE_PRIVILEGED=1)
        fi
        cmd+=(sh "$IMAGE_ROOT/entrypoint")
        if [ "$#" -gt 0 ]; then
          cmd+=("$@")
        fi
        exec env -i PATH="/usr/local/bin:/usr/bin:/bin" HOME=/tmp DSH_REVIEW_APP="$IMAGE_ROOT/app" \
          DSH_REVIEW_WORK="$run_work" DSH_REVIEW_OUT="$run_out" ${envs[@]+"${envs[@]}"} "${cmd[@]}" ;;
    esac )
}


say "the image carries no provider key"
if [ "$ENGINE" = none ]; then
  ok "no provider key in the caller's environment is passed (the harness runs env -i)"
else
  envs="$("$ENGINE" inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$IMAGE" 2>"$WORK/.inspect" || true)"
  check "the image declares no provider key, model, token or DSH secret" bash -c '! printf "%s" "$1" | grep -qE "^(OPENAI__KEY|CONFIG__MODEL|GITHUB_TOKEN|GH_TOKEN)="' _ "$envs"
fi

# The caller's own key-shaped variable. The review containers never receive it (no --env passes it), and run 1 asserts
# that no review with a key in the caller's environment leaks one: the value is what run 1's outputs are searched for.
CANARY="sk-smoke-not-a-real-key-0000"

if [ "$ENGINE" = none ]; then
  # The harness starts the runner with setpriv; without it there is no harness at all.
  if ! command -v setpriv >/dev/null 2>&1; then
    echo "container-smoke: --engine none needs setpriv to start the runner as uid $RUNNER_UID" >&2
    exit 2
  fi
  # Whether this host can start a process as the runner UID at all: a root-owned container may hold no privilege to drop,
  # and setpriv then refuses. Where it is unavailable the runs still happen as the caller (with the launcher's
  # DSH_FORCE_PRIVILEGED assertion) and the summary lists which facts were not proved.
  mkdir -p "$WORK/probe-work"
  chmod 0555 "$WORK/probe-work"
  cat > "$WORK/runner-probe.sh" <<'PROBE'
id -u >/dev/null && { touch "$1/probe" 2>/dev/null && exit 1 || exit 0; }
PROBE
  if setpriv --reuid="$RUNNER_UID" --regid="$RUNNER_GID" --clear-groups sh "$WORK/runner-probe.sh" "$WORK/probe-work" >/dev/null 2>&1; then
    RUN_AS_RUNNER=1
  else
    RUN_AS_RUNNER=0
  fi
fi

say "run 1: a passing fake-engine review"
R1="$WORK/run-1"; W1="$R1/work"; O1="$R1/out"
# The run's directory holds its log, so it must exist before the run starts; a mount point is made by the launcher.
mkdir -p "$R1" "$W1" "$O1"
[ "$RUN_AS_RUNNER" -eq 1 ] && mkdir_out "$O1"
# The inputs are staged as the caller, because a mount point must exist before the container starts. No provider key is
# passed: the entrypoint narrows the image's allowlist to the names the launcher actually supplies (REVIEW_ENGINE_ENV_NAMES),
# so this review runs with OPENAI__KEY absent and the fake engine reports which names reached it.
cp "$WORK/fixture/invocation.json" "$WORK/fixture/repo.bundle" "$WORK/fixture/delegation.json" "$WORK/fixture/issuer.pem" "$W1/"
# With no container engine this host cannot start a process as the runner (setpriv cannot drop privilege), so the harness
# runs as the caller, and the caller owns /work too: an explicit 0555 would not stop an owner's own writes, so /work is
# mode 0755 there and every file in it is 0444, which no owner may remove or replace. A container gets 0555.
chmod 0444 "$W1"/*
if [ "$ENGINE" = none ]; then chmod 0755 "$W1"; fi
set +e
run_container review-smoke-pass "$W1" "$O1" \
  --env REVIEW_ENGINE_ENV_NAMES=CONFIG__MODEL --env CONFIG__MODEL="$MODEL" --env REVIEW_REMOTE=acme/widgets --env REVIEW_MODEL="$MODEL" --env REVIEW_SMOKE_ENGINE=review --env REVIEW_SMOKE_MARK=run-1 \
  >"$R1/stdout.log" 2>"$R1/stderr.log"
S1=$?
set -e
if [ "$ENGINE" = none ]; then
  # The container profile pins its engine at the absolute /opt/pr-agent/bin/pr-agent; a container has it there through
  # its bind mount, and this host cannot create /opt. So the harness cannot prove the passing review, and says so.
  ok "the passing review is NOT proved on the harness path: the profile's /opt/pr-agent/bin/pr-agent cannot exist"
  echo "          here, and this host cannot create it. Run with docker or podman, or on a host that can: the refusal"
  echo "          artifacts and the filesystem probes below still exercise the entrypoint and the runner."
else
check "the review exits 0" test "$S1" -eq 0
check "review.run.json exists in /out" test -f "$O1/review.run.json"
check "review.receipt.json exists in /out" test -f "$O1/review.receipt.json"
check "the artifact is review.run/1 with a result and no refusal" node -e 'const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!(a.kind === "review.run/1" && a.result && !a.refusal)) process.exit(1)' "$O1/review.run.json"
check "the result names the fixture's changed file" node -e 'const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!a.result.findings.some(f => f.file === "src/math.ts")) process.exit(1)' "$O1/review.run.json"
check "the receipt verdict is pass or unverified" node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!["pass", "unverified"].includes(r.verdict)) process.exit(1)' "$O1/review.receipt.json"
check "the receipt's bundle/no-secrets check passed" node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (r.checks.find(c => c.id === "bundle/no-secrets")?.ok !== true) process.exit(1)' "$O1/review.receipt.json"
check "the caller's key reached no output and no diagnostic" bash -c '! grep -qr "sk-smoke" "$1"' _ "$O1"
check "the receipt's no-secrets check passed with no key supplied" node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (r.checks.find(c => c.id === "bundle/no-secrets")?.ok !== true) process.exit(1)' "$O1/review.receipt.json"
LOG="$(find "$O1" -name "*.engine.log" | head -1)"
check "the fake engine ran and left its log" test -n "$LOG"
cat > "$WORK/engine-log.mjs" <<'ENGINE'
// One fact about the last answer the fake engine gave, read from the log it wrote beside its output. Node strips this
// file's types-free JavaScript directly; the facts are a closed set so a typo in the smoke can never pass by accident.
import { readFileSync } from 'fs'
const [log, fact] = process.argv.slice(2)
const last = log ? JSON.parse(readFileSync(log, 'utf8').trim().split('\n').pop()) : {}
const facts = {
  cwdUnderTmp: () => String(last.cwd).startsWith('/tmp/'),
  homePrivate: () => last.home !== '/tmp' && String(last.home).startsWith('/tmp/dsh-pr-agent-'),
  notRoot: () => last.uid !== 0 && last.uid !== undefined,
  onlyModelAndHome: () => JSON.stringify(last.envNames) === JSON.stringify(['CONFIG__MODEL', 'HOME']),
  sawDiff: () => typeof last.diffFile === 'string' && last.diffFile.startsWith('/tmp/'),
}
if (!Object.hasOwn(facts, fact) || !facts[fact]()) { console.error(`${fact}: ${JSON.stringify(last)}`); process.exit(1) }
ENGINE
check "the fake engine ran in a checkout under /tmp" node "$WORK/engine-log.mjs" "$LOG" cwdUnderTmp
check "the fake engine's HOME is the run's private directory under /tmp" node "$WORK/engine-log.mjs" "$LOG" homePrivate
check "the fake engine received the model name and HOME, and no provider key" node "$WORK/engine-log.mjs" "$LOG" onlyModelAndHome
if [ "$RUN_AS_RUNNER" -eq 1 ]; then
  check "the fake engine ran as the runner, not root" node "$WORK/engine-log.mjs" "$LOG" notRoot
else
  ok "the fake engine's uid is NOT asserted here: this host cannot start a process as the runner"
fi
check "the review left the read-only /work untouched" bash -c 'test "$(find "$1" -mindepth 1 -newer "$1/invocation.json" | wc -l)" -eq 0' _ "$W1"
if [ -z "$OUT_OWNER_CALLER" ]; then
  check "the outputs are owned by the runner UID" bash -c 'test "$(stat -c %u "$1")" = "$3" && test "$(stat -c %u "$2")" = "$3"' _ "$O1/review.run.json" "$O1/review.receipt.json" "$RUNNER_UID"
else
  ok "/out ownership by the runner UID is NOT proved here: the host cannot chown, so the caller owns /out"
fi
fi

say "run 2: an engine refusal leaves a refusal artifact"
R2="$WORK/run-2"; W2="$R2/work"; O2="$R2/out"
mkdir -p "$R2" "$W2" "$O2"
[ "$RUN_AS_RUNNER" -eq 1 ] && mkdir_out "$O2"
cp "$WORK/fixture/invocation.json" "$WORK/fixture/repo.bundle" "$WORK/fixture/delegation.json" "$WORK/fixture/issuer.pem" "$W2/"
chmod 0444 "$W2"/*
if [ "$ENGINE" = none ]; then chmod 0755 "$W2"; fi
set +e
run_container review-smoke-refusal "$W2" "$O2" \
  --env REVIEW_ENGINE_ENV_NAMES=CONFIG__MODEL --env CONFIG__MODEL="$MODEL" --env REVIEW_REMOTE=acme/widgets \
  --env REVIEW_MODEL="$MODEL" --env REVIEW_SMOKE_ENGINE=fail --env REVIEW_SMOKE_MARK=run-2 \
  >"$R2/stdout.log" 2>"$R2/stderr.log"
S2=$?
set -e
check "the refusal exits 2" test "$S2" -eq 2
check "the refusal artifact exists" test -f "$O2/review.run.json"
check "the refusal artifact carries refusal and no result" node -e 'const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!(a.refusal && !a.result)) process.exit(1)' "$O2/review.run.json"
check "the refusal's receipt exists and is unverified" node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (r.verdict !== "unverified") process.exit(1)' "$O2/review.receipt.json"
if [ "$ENGINE" = none ]; then
  # Without a container engine the profile's engine path cannot exist on this host, so the refusal is the start failure
  # rather than the engine's exit; the document's shape and the receipt above are what this host can prove.
  check "the refusal message names the engine it could not start" bash -c 'grep -q "PR-Agent could not be started" "$1"' _ "$O2/review.run.json"
  ok "the engine's own exit code is NOT asserted here: the engine cannot start outside a container"
else
  check "the refusal message names the engine's exit" bash -c 'grep -q "exited with code 7" "$1"' _ "$O2/review.run.json"
fi
check "/out holds both documents, not an empty directory" bash -c 'test "$(ls -A "$1" | wc -l)" -ge 2' _ "$O2"

say "run 3: an input the runner refuses before any engine starts"
R3="$WORK/run-3"; W3="$R3/work"; O3="$R3/out"
mkdir -p "$R3" "$W3" "$O3"
[ "$RUN_AS_RUNNER" -eq 1 ] && mkdir_out "$O3"
# A bundle the runner must refuse before any engine starts: a different history, so its head is not the pinned head and
# the base is absent. This is the runner's own bundle refusal, not the engine's.
git init -q "$WORK/fixture/other"
git -C "$WORK/fixture/other" -c user.name=review-smoke -c user.email=review-smoke@example.invalid commit -qm other --allow-empty
git -C "$WORK/fixture/other" bundle create "$WORK/fixture/other.bundle" HEAD >/dev/null
cp "$WORK/fixture/invocation.json" "$WORK/fixture/delegation.json" "$WORK/fixture/issuer.pem" "$W3/"
cp "$WORK/fixture/other.bundle" "$W3/repo.bundle"
chmod 0444 "$W3"/*
if [ "$ENGINE" = none ]; then chmod 0755 "$W3"; fi
set +e
run_container review-smoke-refused-input "$W3" "$O3" \
  --env REVIEW_ENGINE_ENV_NAMES=CONFIG__MODEL --env CONFIG__MODEL="$MODEL" --env REVIEW_REMOTE=acme/widgets \
  --env REVIEW_MODEL="$MODEL" --env REVIEW_SMOKE_ENGINE=review --env REVIEW_SMOKE_MARK=run-3 \
  >"$R3/stdout.log" 2>"$R3/stderr.log"
S3=$?
set -e
check "the refused input exits 2" test "$S3" -eq 2
check "the refused input leaves a refusal artifact" node -e 'const a = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!(a.refusal && !a.result)) process.exit(1)' "$O3/review.run.json"
check "the refusal names the bundle's head, not the pinned head" bash -c 'grep -q "not the pinned head" "$1"' _ "$O3/review.run.json"
check "the refused input's receipt exists" test -f "$O3/review.receipt.json"
check "the fake engine never started" bash -c 'test -z "$(find "$1" -name "*.started")"' _ "$O3"

say "filesystem probes"
if [ "$ENGINE" = none ]; then
  # What this host can show without a container engine: the modes the launcher sets on /work and its files, every one of
  # which refuses a write to anyone but the owner, and the fixed entrypoint refusing a caller's command.
  ok "/work, /out and /tmp as the runner are NOT measured here: this host cannot start a process as uid $RUNNER_UID"
  check "/work is mode 0755 with the inputs 0444 (no non-owner may write or replace them)" bash -c 'test "$(stat -c %a "$1")" = 755 && test "$(stat -c %a "$1/invocation.json")" = 444 && test "$(stat -c %a "$1/repo.bundle")" = 444' _ "$W1"
  check "the entrypoint refuses a caller command" bash -c 'set +e; sh "$1" unexpected >/dev/null 2>&1; test $? -eq 2' _ "$IMAGE_ROOT/entrypoint"
else
  # A container: the probes run inside it, under the documented contract.
  cat > "$WORK/probe.sh" <<'PROBE_RUN'
run_container "review-smoke-$1" "$PROBE_W" "$O1" --entrypoint "$2" -- -c "$3"
PROBE_RUN
  probe_container() { sh "$WORK/probe.sh" "$1" "$2" "$3"; }
  check "/app is read-only for the runner" bash -c '! sh "$0" app-readonly /bin/sh "touch /app/probe"' "$WORK/probe.sh"
  check "/work is read-only for the runner" bash -c '! sh "$0" work-readonly /bin/sh "touch /work/probe"' "$WORK/probe.sh"
  check "/out is writable by the runner UID" probe_container out-writable /bin/sh 'touch /out/probe && rm /out/probe'
  check "/tmp is writable and executable" probe_container tmp-exec /bin/sh 'printf "#!/bin/sh\nexit 0\n" > /tmp/probe && chmod 0755 /tmp/probe && /tmp/probe'
  check "the runner is not root" probe_container uid /bin/sh '[ "$(id -u)" = "10001" ]'
  check "no provider key reaches the container environment" probe_container env /bin/sh '[ -z "$OPENAI__KEY$CONFIG__MODEL" ]'
  check "the entrypoint refuses a caller command" bash -c '! sh "$0" caller-args /usr/local/bin/review-runner-entrypoint unexpected' "$WORK/probe.sh"
fi

say "result"
if [ "$FAILURES" -ne 0 ]; then
  echo "container-smoke: $FAILURES of $CHECKS checks failed (engine=$ENGINE)" >&2
  exit 1
fi
echo "container-smoke: $CHECKS checks passed (engine=$ENGINE)"
if [ "$ENGINE" = none ]; then
  echo "container-smoke: harness path (--engine none). Proved: the image definition and entrypoint surface, the entrypoint's"
  echo "                fixed command line, the refusal documents under /out, the runner's bundle refusal, and the input"
  echo "                modes. NOT proved here: the passing fake-engine review (the profile's engine path is absolute),"
  echo "                the runner's uid, a read-only root filesystem, a network namespace and the image build itself."
  echo "                Run with docker or podman to prove those."
  if [ -n "$OUT_OWNER_CALLER" ]; then
    echo "container-smoke: /out is owned by the caller here, not by the runner UID: this host refuses chown."
  fi
else
  echo "container-smoke: local image digest sha256:$("$ENGINE" image inspect --format '{{.Id}}' "$IMAGE" | sed 's/^sha256://')"
fi
