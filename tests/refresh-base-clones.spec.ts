import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { gitEnv } from './fixtures/git.ts'

/**
 * `scripts/ops/refresh-base-clones.sh` — the source of the script `dsh-base-clones-refresh.timer` runs on the host (#399).
 *
 * The clone is a real Git repository with a real bare remote, and the script runs as systemd runs it: `sh <script> <root> <state>`
 * with a temporary root and state file, so nothing here reads or writes the host's own clones under `/home/agent/src`.
 */
const SCRIPT = resolve(fileURLToPath(new URL('../scripts/ops/refresh-base-clones.sh', import.meta.url)))
const git = (cwd: string, ...args: string[]): string => {
  const run = spawnSync('git', args, { cwd, env: gitEnv(IDENTITY), encoding: 'utf8' })
  if (run.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${run.stderr}`)
  return run.stdout.trim()
}
/** The identity the fixture commits with, as the host clones carry a local one: git here has no global user. */
const IDENTITY = { GIT_AUTHOR_NAME: 'Seed', GIT_AUTHOR_EMAIL: 'seed@example.com', GIT_COMMITTER_NAME: 'Seed', GIT_COMMITTER_EMAIL: 'seed@example.com' }
const head = (clone: string): string => git(clone, 'rev-parse', '--short', 'HEAD')
const tip = (clone: string): string => git(clone, 'rev-parse', '--short', 'origin/main')

let root: string
let state: string
/** Runs the refresh as the unit does, and returns what the journal would show; with `only`, the run is restricted to that clone. */
const refresh = (only?: string): string[] =>
  execFileSync('sh', [SCRIPT, join(root, 'src'), state, ...(only ? [only] : [])], { env: gitEnv(IDENTITY), encoding: 'utf8' }).trim().split('\n')
/** The clones the script left behind on this run, as it remembered them: "<name> <count> <reason>" per line. */
const remembered = (): string[] => readFileSync(state, 'utf8').trim().split('\n').filter(line => line)

/**
 * A base clone named `name` (default `widgets`) that is one commit behind `origin/main`, so a refresh has something to
 * fast-forward — the state the stale-base guard refuses with `workspace_base_stale`.
 */
function behind(name = 'widgets'): { clone: string; remote: string } {
  const remote = join(root, 'remote', `${name}.git`)
  const clone = join(root, 'src', name)
  git(root, 'init', '-q', '--bare', remote)
  git(root, 'init', '-q', clone)
  git(clone, 'remote', 'add', 'origin', remote)
  git(clone, 'checkout', '-q', '-b', 'main')
  commit(clone, 'base.txt', 'base')
  git(clone, 'push', '-q', 'origin', 'main')
  // A second commit on the remote only: the clone cannot know it until it fetches.
  const peer = join(root, `peer-${name}`)
  git(root, 'clone', '-q', remote, peer)
  git(peer, 'checkout', '-q', '-B', 'main', 'origin/main')
  commit(peer, 'later.txt', 'later')
  git(peer, 'push', '-q', 'origin', 'main')
  return { clone, remote }
}
function commit(clone: string, file: string, text: string): void {
  writeFileSync(join(clone, file), `${text}\n`)
  git(clone, 'add', file)
  git(clone, 'commit', '-q', '-m', text)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refresh-base-clones-'))
  mkdirSync(join(root, 'src'))
  state = join(root, 'state', 'refresh-base-clones.state')
})
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('the cleanliness decision', () => {
  it('refreshes a clone whose only extra path is an untracked directory', () => {
    const { clone } = behind()
    const before = head(clone)
    // The mutation: the stray directory a worktree removed from git's records leaves on disk, as on the host on 2027-01-02.
    mkdirSync(join(clone, '.worktrees', 'some-ticket'), { recursive: true })
    writeFileSync(join(clone, '.worktrees', 'some-ticket', 'notes.md'), 'left behind\n')
    expect(git(clone, 'status', '--porcelain')).toContain('?? .worktrees/')
    expect(refresh()).toEqual([`widgets: ${before} -> ${tip(clone)}`])
    expect(head(clone)).toBe(tip(clone))
    // A fast-forward cannot lose it, which is why it is not a reason to skip: the stray path is still there afterwards.
    expect(readFileSync(join(clone, '.worktrees', 'some-ticket', 'notes.md'), 'utf8')).toBe('left behind\n')
    expect(remembered()).toEqual([])
  })
  it('skips a clone with a modified tracked file, names that file, and leaves the modification in place', () => {
    const { clone } = behind()
    const before = head(clone)
    writeFileSync(join(clone, 'base.txt'), 'edited by hand\n')
    // #406: the file is named, so an operator reads which one to clean in the journal rather than going to the clone to ask.
    expect(refresh()).toEqual(['widgets: tracked changes, skipped (base.txt)'])
    expect(head(clone)).toBe(before)
    expect(readFileSync(join(clone, 'base.txt'), 'utf8')).toBe('edited by hand\n')
  })
  it('skips a clone with a staged change and an untracked file beside it: a tracked change is what counts, and it is named', () => {
    const { clone } = behind()
    const before = head(clone)
    writeFileSync(join(clone, 'staged.txt'), 'staged\n')
    git(clone, 'add', 'staged.txt')
    writeFileSync(join(clone, 'scratch.txt'), 'untracked\n')
    expect(refresh()).toEqual(['widgets: tracked changes, skipped (staged.txt)'])
    expect(head(clone)).toBe(before)
  })
  it('names the first few changed paths and counts the rest, as the host clone of 2027-01-02 held four', () => {
    // Three paths are tracked first, so that they can be edited rather than created: a new file is untracked, and holds nothing
    // back. Then the base file the fixture tracks is edited too, and the clone stays one commit behind `origin/main` as it was.
    const { clone } = behind()
    mkdirSync(join(clone, 'src'), { recursive: true })
    for (const path of ['src/runtime.ts', 'src/dsh.ts', 'src/environment.ts']) writeFileSync(join(clone, path), 'base\n')
    git(clone, 'add', '.')
    git(clone, 'commit', '-q', '-m', 'base')
    for (const path of ['src/runtime.ts', 'src/dsh.ts', 'src/environment.ts', 'base.txt']) writeFileSync(join(clone, path), 'draft\n')
    // Git's own order, which is the path's: `base.txt` before `src/dsh.ts` and `src/environment.ts`.
    expect(refresh()).toEqual(['widgets: tracked changes, skipped (base.txt, src/dsh.ts, src/environment.ts, \u2026 and 1 more)'])
    // One file fewer and the three are named one by one: what the fourth one added was the count of the rest.
    writeFileSync(join(clone, 'base.txt'), 'base\n')
    expect(refresh()).toEqual(['widgets: tracked changes, skipped (src/dsh.ts, src/environment.ts, src/runtime.ts) (skipped on 2 consecutive runs)'])
    rmSync(join(clone, 'src', 'environment.ts'))
    expect(refresh()).toEqual(['widgets: tracked changes, skipped (src/dsh.ts, src/environment.ts, src/runtime.ts) (skipped on 3 consecutive runs)'])
    // The local commit only made the three tracked: nothing fast-forwarded the clone.
    expect(git(clone, 'rev-parse', '--short', 'HEAD')).not.toBe(tip(clone))
  })
  it('names the destination of a rename, and a deleted tracked file', () => {
    const { clone } = behind()
    writeFileSync(join(clone, 'old.txt'), 'moved\n')
    git(clone, 'add', 'old.txt')
    git(clone, 'commit', '-q', '-m', 'old')
    git(clone, 'mv', 'old.txt', 'new.txt')
    // A rename is a tracked change to both of its paths, and the script reads Git's `-z` entries, where it is those two rather
    // than one `old -> new` line: both are named, so nothing is left for a reader to infer.
    expect(refresh()).toEqual(['widgets: tracked changes, skipped (new.txt, old.txt)'])
    git(clone, 'reset', '-q', '--hard', 'HEAD')
    rmSync(join(clone, 'base.txt'))
    expect(refresh()).toEqual(['widgets: tracked changes, skipped (base.txt) (skipped on 2 consecutive runs)'])
  })
  it('keeps a file whose name holds a newline as one path: Git\'s NUL-separated entries are read to the NUL (#408)', () => {
    const { clone } = behind()
    // A newline is a legal byte of a Unix file name, and the reading must not mistake it for the end of one entry.
    writeFileSync(join(clone, 'two\nlines.txt'), 'draft\n')
    // A tracked change beside it, so the line has one readable path and one that needed the NUL.
    writeFileSync(join(clone, 'base.txt'), 'edited by hand\n')
    git(clone, 'add', 'two\nlines.txt')
    // Whole, without `-z`: a line-separated `git status` quotes this name instead of cutting it in two.
    expect(git(clone, 'status', '--porcelain', '--untracked-files=no')).toContain('"two\\nlines.txt"')
    // The helper splits the journal on lines, so the clone's one line arrives as two: joined, it is one line naming one path
    // with a newline in it, not three entries of which two are fragments of a name.
    expect(refresh().join('\n')).toBe('widgets: tracked changes, skipped (base.txt, two\nlines.txt)')
  })
  it('restricts a run to the one clone named, so one clone can be exercised without fetching the rest', () => {
    const { clone } = behind()
    // Two clones: only the named one is looked at, and the other keeps no note in the state file either.
    git(root, 'clone', '-q', join(root, 'remote', 'widgets.git'), join(root, 'src', 'gadgets'))
    writeFileSync(join(clone, 'base.txt'), 'edited by hand\n')
    expect(refresh('widgets')).toEqual(['widgets: tracked changes, skipped (base.txt)'])
    expect(remembered()).toEqual(['widgets 1 tracked'])
    // A clone the restricted run does not look at keeps its record: the restriction narrows the run, not its memory.
    expect(refresh('widgets')).toEqual(['widgets: tracked changes, skipped (base.txt) (skipped on 2 consecutive runs)'])
    expect(remembered()).toEqual(['widgets 2 tracked'])
    expect(refresh('nothing-here').join('')).toBe('')
    expect(remembered()).toEqual(['widgets 2 tracked'])
  })
  it('leaves a clone on another branch where it is, having fetched it', () => {
    const { clone } = behind()
    git(clone, 'checkout', '-q', '-b', 'side')
    const before = head(clone)
    expect(refresh()).toEqual(['widgets: on side, fetched only (not on main)'])
    expect(head(clone)).toBe(before)
  })
  it('leaves the deploy-managed checkout where it is, though it could fast-forward it', () => {
    // The runtime's own checkout moves only when a deploy moves it, so what runs is what was reviewed. A clone that is merely
    // *behind* is what makes this observable: an up-to-date one would look the same with the rule and without it.
    const { clone, remote } = behind('dsh-superagent')
    const before = head(clone)
    // Behind the remote, not behind the clone's own `origin/main`: that ref is what a fetch would move, so it still names `before`.
    expect(before).not.toBe(git(remote, 'rev-parse', '--short', 'main'))
    expect(refresh()).toEqual(['dsh-superagent: deploy-managed, skipped'])
    expect(head(clone)).toBe(before)
    // A deploy-managed checkout is deliberately left alone, not stuck, so it is not counted as a skip that lasts.
    expect(remembered()).toEqual([])
  })
})

describe('a skip that lasts', () => {
  it('counts the consecutive runs on the clone\'s own journal line, and forgets them once it refreshes', () => {
    const { clone } = behind()
    const before = head(clone)
    writeFileSync(join(clone, 'base.txt'), 'edited by hand\n')
    expect(refresh()).toEqual(['widgets: tracked changes, skipped (base.txt)'])
    expect(refresh()).toEqual(['widgets: tracked changes, skipped (base.txt) (skipped on 2 consecutive runs)'])
    expect(refresh()).toEqual(['widgets: tracked changes, skipped (base.txt) (skipped on 3 consecutive runs)'])
    expect(remembered()).toEqual(['widgets 3 tracked'])
    // The file is restored: the clone refreshes and its line leaves the state file.
    writeFileSync(join(clone, 'base.txt'), 'base\n')
    expect(refresh()).toEqual([`widgets: ${before} -> ${tip(clone)}`])
    expect(remembered()).toEqual([])
  })
  it('starts the count over when the reason changes: a different skip is not the same one lasting', () => {
    const { clone } = behind()
    writeFileSync(join(clone, 'base.txt'), 'edited by hand\n')
    expect(refresh()).toHaveLength(1)
    expect(refresh()).toEqual(['widgets: tracked changes, skipped (base.txt) (skipped on 2 consecutive runs)'])
    // A commit of its own on main, and the tracked edit undone: now it is not a fast-forward, which is a different skip.
    git(clone, 'checkout', '-q', '--', 'base.txt')
    commit(clone, 'local.txt', 'local work')
    expect(refresh()).toEqual([`widgets: not a fast-forward, left as ${head(clone)}`])
    expect(remembered()).toEqual(['widgets 1 diverged'])
    expect(refresh()).toEqual([`widgets: not a fast-forward, left as ${head(clone)} (skipped on 2 consecutive runs)`])
    expect(remembered()).toEqual(['widgets 2 diverged'])
  })
  it('counts each clone separately', () => {
    const { clone } = behind()
    writeFileSync(join(clone, 'base.txt'), 'edited by hand\n')
    // A second clone of the same remote, current, beside the skipped one.
    const other = join(root, 'src', 'gadgets')
    git(root, 'clone', '-q', join(root, 'remote', 'widgets.git'), other)
    git(other, 'checkout', '-q', '-B', 'main', 'origin/main')
    expect(refresh()).toEqual(['gadgets: current (' + head(other) + ')', 'widgets: tracked changes, skipped (base.txt)'])
    expect(refresh()).toEqual(['gadgets: current (' + head(other) + ')', 'widgets: tracked changes, skipped (base.txt) (skipped on 2 consecutive runs)'])
    expect(remembered()).toEqual(['widgets 2 tracked'])
  })
})
