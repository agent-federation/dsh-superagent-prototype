#!/bin/sh
# Fast-forwards the base clones under /home/agent/src to origin/main and fetches the ones it cannot.
# The stale-base guard refuses a Ticket whose base clone is behind (workspace_base_stale, #311/#317). The refusal is right, and the fix
# is routinely one `--ff-only` — so the routine part is automated, and the guard stays for what automation cannot fix: a clone that is
# dirty, on another branch, or has diverged. Only fast-forwards: nothing is merged, rebased or discarded, and nothing outside a clone's
# .git is written.
#
# Deployed as /home/agent/.dsh-superagent/bin/refresh-base-clones.sh and run by dsh-base-clones-refresh.timer (docs/runbooks/park.md);
# this copy is the source of that file, so change it here and install it there, never the other way round.
#
#   sh scripts/ops/refresh-base-clones.sh [<root>] [<state file>] [<name>]
#
# <root> defaults to /home/agent/src, <state file> to $XDG_STATE_HOME/dsh-superagent/refresh-base-clones.state (else under
# ~/.local/state), and a <name> restricts the run to the one clone of that name, leaving the other clones' records as they are.
# The test passes a temporary root and state file.
#
# A clone left behind is named along with the tracked paths that hold it back (#406), so an operator reads which file to clean in the
# journal itself: `widgets: tracked changes, skipped (src/a.ts, src/b.ts, … and 2 more)`. The summary is one Node one-liner rather than
# an awk so that it is the Executor's own wording (`src/executor/base.ts`, `changedPaths`) from the same `git status`; Node is already
# required of whatever host runs this instance, and a host without it still gets the bare skip line it always got.
set -u
ROOT=${1:-/home/agent/src}
STATE=${2:-${XDG_STATE_HOME:-${HOME:-}/.local/state}/dsh-superagent/refresh-base-clones.state}
ONLY=${3:-}
# The runtime's own checkout is deliberately not refreshed here: it moves only when a deploy moves it, so that what
# runs is what was reviewed and deployed, never whatever upstream main happens to be.
SKIP="dsh-superagent"
# The state file remembers the clones left behind by consecutive runs — one `<name> <count> <reason>` line each — so that a skip
# which lasts is reported as lasting rather than repeated once an hour into a journal nobody reads (#399). It is written whole at
# the end of the run, through a temporary file, so a run that dies part-way leaves the previous one intact rather than half a line.
# Which tracked paths `git status` names, as the journal and the Executor's refusal spell them; when Node is missing and this cannot run,
# the line falls back to the clone's name alone, which is still the skip it always was.
CHANGED_PATHS=$(cat <<'NODE'
const SHOWN = 3
const read = (text) => {
  const paths = []
  let untracked = false
  // `-z` ends every entry with a NUL, which is the only byte a path cannot hold, so an entry is read to its NUL and a name
  // with a newline in it stays one entry (#408). Nothing here splits on a line break.
  for (const entry of String(text).split('\0').filter(Boolean)) {
    // `XY path`: `-z` keeps every path as Git wrote it, unquoted, and `--no-renames` leaves no two-path entry behind.
    const status = entry.slice(0, 2)
    const rest = entry.slice(2)
    const path = rest.startsWith(' ') ? rest.slice(1) : rest
    if (status === '??') { untracked = true; continue }
    if (status === '!!') continue
    const target = path.includes(' -> ') ? path.slice(path.lastIndexOf(' -> ') + 4) : path
    paths.push(!target.startsWith('"') && /["\\]/.test(target) ? `"${target}"` : target)
  }
  if (!paths.length) return untracked ? '(untracked files only)' : '(no tracked changes)'
  const rest = paths.length - SHOWN
  return `(${paths.slice(0, SHOWN).join(', ')}${rest > 0 ? `, \u2026 and ${rest} more` : ''})`
}
let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { raw += chunk })
process.stdin.on('end', () => process.stdout.write(read(raw)))
NODE
)
mkdir -p "$(dirname "$STATE")" 2>/dev/null
entries=
[ -f "$STATE" ] && entries=$(cat "$STATE" 2>/dev/null)
# Count a run in which the clone was left behind and record it, then say so on that clone's own line: the journal is grepped for
# `<name>: `, so the count belongs there rather than in a line an operator has to correlate by eye. <reason> is one word, so that a
# different reason starts the count over: a clone skipped for tracked changes and later for a non-fast-forward is two skips, not
# one that lasted.
left() { # left <name> <reason> <line>
  previous=$(printf '%s\n' "$entries" | awk -v name="$1" '$1 == name { print $2, $3; found = 1 } END { if (!found) print 0 }')
  count=$(printf '%s\n' "$previous" | awk -v reason="$2" '{ print ($1 > 0 && $2 == reason) ? $1 + 1 : 1 }')
  entries=$(printf '%s\n' "$entries" | awk -v name="$1" '$1 != name && NF')
  printf '%s %s %s\n' "$1" "$count" "$2" >> "${STATE}.new"
  if [ "$count" -gt 1 ]; then echo "$3 (skipped on $count consecutive runs)"; else echo "$3"; fi
}
: > "${STATE}.new" 2>/dev/null
for dir in "$ROOT"/*; do
  [ -d "$dir/.git" ] || continue
  name=$(basename "$dir")
  if [ -n "$ONLY" ] && [ "$ONLY" != "$name" ]; then
    printf '%s\n' "$entries" | awk -v name="$name" '$1 == name && NF' >> "${STATE}.new"
    continue
  fi
  case " $SKIP " in *" $name "*) echo "$name: deploy-managed, skipped"; continue ;; esac
  # Fetch whatever the clone is on: the guard compares HEAD with this clone's refs/remotes/origin/<branch>, so a ref that
  # nothing refreshes makes a current clone look behind — and a stale ref is not something the guard can tell apart.
  git -C "$dir" fetch -q origin 2>/dev/null || echo "$name: fetch failed"
  branch=$(git -C "$dir" rev-parse --abbrev-ref HEAD 2>/dev/null) || continue
  [ "$branch" = "main" ] || { echo "$name: on $branch, fetched only (not on main)"; continue; }
  # Only *tracked* changes make a clone too dirty to fast-forward. An untracked file or directory — a .worktrees/ left behind by a
  # removed worktree (#399), a scratch file — cannot be lost by a fast-forward, so it must not freeze the clone for every Ticket.
  # `status -z` separates entries with NUL, and a shell variable cannot hold a NUL: it is read once for "is there a change at all",
  # and the names are read from Git a second time, straight into the reader, so no byte of a path is dropped on the way (#408).
  changes=$(git -C "$dir" status --porcelain --untracked-files=no -z --no-renames 2>/dev/null | tr -d '\000')
  # The paths are the point of the line (#406): a skip that names no file sends the operator to `git status` in that clone, and the
  # clone stays behind until someone goes.
  [ -z "$changes" ] || {
    named=$(git -C "$dir" status --porcelain --untracked-files=no -z --no-renames 2>/dev/null | node -e "$CHANGED_PATHS" 2>/dev/null)
    # No space before the parenthesis when Node could not say: a line ending in "skipped" is what the older journal greps for.
    left "$name" tracked "$name: tracked changes, skipped${named:+ $named}"
    continue
  }
  before=$(git -C "$dir" rev-parse --short HEAD 2>/dev/null)
  # No unconditional second fetch: the one above fetched every branch, so `origin/main` already names what this merge would take.
  # Fetching it again spends a round-trip on each clean clone, every hour, for a ref that was just fetched. A clone made
  # `--single-branch` has no `origin/main` to merge, so that one case still asks the remote for it — a local check, so a round-trip only
  # where there is something to gain.
  git -C "$dir" rev-parse --verify -q origin/main >/dev/null 2>&1 \
    || { git -C "$dir" fetch -q origin main 2>/dev/null || { echo "$name: fetch failed"; continue; }; }
  git -C "$dir" merge -q --ff-only origin/main 2>/dev/null \
    || { left "$name" diverged "$name: not a fast-forward, left as $before"; continue; }
  after=$(git -C "$dir" rev-parse --short HEAD)
  # Refreshed, so whatever left it behind last time no longer describes it.
  entries=$(printf '%s\n' "$entries" | awk -v name="$name" '$1 != name && NF')
  [ "$before" = "$after" ] && echo "$name: current ($after)" || echo "$name: $before -> $after"
done
mv "${STATE}.new" "$STATE" 2>/dev/null
