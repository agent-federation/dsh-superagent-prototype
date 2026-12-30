import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  MAX_WORKSPACE_REF_BYTES, WorkspaceError, branchFitsWorkspace, plainCheckout, prepareSandboxWorkspace, sandboxPrepareScript,
  sandboxWorkspaceProbeScript, selfContainedGitDirectory, verifySandboxWorkspace, workspaceMode, type SandboxWorkspacePlan,
} from '../src/sandbox/workspace.ts'
import { MIRROR_NAME } from '../src/sandbox/layout.ts'
import { tempRoot } from './fixtures/tmp.ts'

// A fixed PATH with /bin, so `sh`, `grep` and `git` resolve exactly as the preparation expects them.
const PATH = '/usr/local/bin:/usr/bin:/bin'
const GIT_BIN = join(PATH.split(':')[1]!, 'git')
const GIT_ENV = { PATH, GIT_AUTHOR_NAME: 'Seed', GIT_AUTHOR_EMAIL: 'seed@example.com',
  GIT_COMMITTER_NAME: 'Seed', GIT_COMMITTER_EMAIL: 'seed@example.com', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
const git = (cwd: string, args: string[]): string => execFileSync(GIT_BIN, args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
/**
 * The mirror fixture's parent. The preparation script reads the mirror at the path the container mounts, so the
 * unit fixture puts it at a container-like path once per run (the integration test drives the real broker instead).
 */
const MIRROR_BASE = tempRoot('dsh-git-')
const tempDirs: string[] = []
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
afterAll(() => rmSync(MIRROR_BASE, { recursive: true, force: true }))
const temp = (prefix: string): string => { const dir = realpathSync(tempRoot(prefix)); tempDirs.push(dir); return dir }

/** A remote, a bare mirror of it at the path the container mounts, and the plan of one Assignment directory. */
function workspaceFixture(options: { ticketBranch?: boolean } = {}) {
  const root = temp('sandbox-workspace-')
  const remote = join(root, 'remote.git')
  mkdirSync(remote)
  git(remote, ['init', '-q', '--bare', '-b', 'main'])
  const seed = join(root, 'seed')
  mkdirSync(seed)
  git(seed, ['init', '-q', '-b', 'main'])
  writeFileSync(join(seed, 'README.md'), 'seed\n')
  git(seed, ['add', '.'])
  git(seed, ['commit', '-qm', 'initial'])
  git(seed, ['remote', 'add', 'origin', remote])
  git(seed, ['push', '-q', 'origin', 'main'])
  if (options.ticketBranch) { git(seed, ['checkout', '-qb', 'agent/fix-it']); git(seed, ['push', '-q', 'origin', 'agent/fix-it']) }
  // The Assignment mirror, as a fully container-like host provides it: at the path the container mounts. (The
  // integration test drives the real broker, whose mirror lives at the host path behind that mount.)
  // A bare copy of the granted refs, as the broker's swap leaves the Assignment mirror (a mirror clone of a mirror
  // clone would not honor --depth, so the fixture copies the remote's refs into a plain bare repository).
  const mirror = join(MIRROR_BASE, `${basename(root)}-${MIRROR_NAME}`)
  git(root, ['clone', '-q', '--bare', remote, mirror])
  const directory = join(root, 'state', 'work', 'ticket-1')
  const plan: SandboxWorkspacePlan = { directory, base: { branch: 'main' }, branch: 'agent/fix-it',
    mirror: { host: mirror, container: mirror } }
  return { root, remote, mirror, directory, plan, seed }
}

/** Runs the preparation the way the executor does: `/bin/sh -c <script>` from the parent of the directory. */
const runPrepare = async (plan: SandboxWorkspacePlan): Promise<void> => {
  await prepareSandboxWorkspace({ plan, run: async (argv, cwd) => execFileSync('/bin/sh', ['-c', argv[2]!],
    { cwd: '/', env: { ...process.env, ...GIT_ENV, DSH_SUPERAGENT_DIR: plan.directory }, encoding: 'utf8' }) })
}

describe('workspace mode', () => {
  it('is sandbox whenever the sandbox is enabled, so host preparation is never used instead', () => {
    expect(workspaceMode({ sandboxEnabled: true })).toBe('sandbox')
    expect(workspaceMode({ sandboxEnabled: false })).toBe('host')
  })
})

describe('sandbox workspace refusal', () => {
  it('refuses a host worktree, whose .git points into another repository (#304)', () => {
    const root = temp('sandbox-workspace-worktree-')
    const clone = join(root, 'clone')
    mkdirSync(clone)
    git(clone, ['init', '-q', '-b', 'main'])
    writeFileSync(join(clone, 'README.md'), 'x\n')
    git(clone, ['add', '.'])
    git(clone, ['commit', '-qm', 'initial'])
    const worktree = join(root, 'work', 'ticket-1')
    git(clone, ['worktree', 'add', '-q', '-b', 'agent/fix-it', worktree])
    // The pointer resolves on the host, which is exactly why the host check used to pass.
    expect(selfContainedGitDirectory(worktree)).toBe(false)
    expect(() => verifySandboxWorkspace(worktree)).toThrow(WorkspaceError)
    expect(() => verifySandboxWorkspace(worktree)).toThrow(/cannot be used by the Worker sandbox/)
  })

  it('refuses .git that resolves outside the Assignment directory by file, symbolic link or ancestor', () => {
    const root = temp('sandbox-workspace-pointers-')
    const outside = join(root, 'outside.git')
    mkdirSync(outside)
    git(outside, ['init', '-q', '--bare'])
    for (const make of [
      (dir: string) => writeFileSync(join(dir, '.git'), `gitdir: ${outside}\n`),
      (dir: string) => symlinkSync(outside, join(dir, '.git')),
    ]) {
      const dir = join(root, `dir-${Math.random().toString(16).slice(2)}`)
      mkdirSync(dir)
      make(dir)
      expect(selfContainedGitDirectory(dir)).toBe(false)
      expect(() => verifySandboxWorkspace(dir)).toThrow(/cannot be used by the Worker sandbox/)
    }
    // A repository whose own Git directory is a sibling of the Ticket directory, as a separate git dir leaves it.
    const parent = join(root, 'work')
    const dir = join(parent, 'ticket-1')
    mkdirSync(dir, { recursive: true })
    const separate = join(parent, 'ticket-1.git')
    git(parent, ['init', '-q', '--separate-git-dir', separate, dir])
    expect(plainCheckout(dir)).toBe(false)
    expect(() => verifySandboxWorkspace(dir)).toThrow(/cannot be used by the Worker sandbox/)
  })

  it('refuses a .git whose path resolves outside through a symbolic-link chain, which resolve() alone would accept', () => {
    const root = temp('sandbox-workspace-chain-')
    const outside = join(root, 'outside.git')
    mkdirSync(outside)
    git(outside, ['init', '-q', '--bare'])
    const dir = join(root, 'ticket-1')
    mkdirSync(dir)
    // Lexically inside the directory; only the real path leaves it.
    symlinkSync(root, join(dir, 'link'))
    writeFileSync(join(dir, '.git'), `gitdir: ${join(dir, 'link', 'outside.git')}\n`)
    expect(selfContainedGitDirectory(dir)).toBe(false)
    expect(() => verifySandboxWorkspace(dir)).toThrow(/resolves outside/)
  })

  it('accepts a Git directory inside the Assignment directory, and a directory that holds no repository', () => {
    const root = temp('sandbox-workspace-accept-')
    const inside = join(root, 'ticket-1')
    mkdirSync(join(inside, 'nested'), { recursive: true })
    git(inside, ['init', '-q', '-b', 'main'])
    // A `gitdir:` file inside the directory is self-contained too.
    const pointer = join(root, 'ticket-2')
    mkdirSync(join(pointer, 'meta'), { recursive: true })
    git(join(pointer, 'meta'), ['init', '-q', '--bare'])
    writeFileSync(join(pointer, '.git'), 'gitdir: ./meta\n')
    expect(selfContainedGitDirectory(inside)).toBe(true)
    expect(selfContainedGitDirectory(pointer)).toBe(true)
    expect(() => verifySandboxWorkspace(inside)).not.toThrow()
    // Not a Git Ticket: an empty workspace is allowed as it is.
    expect(() => verifySandboxWorkspace(join(root, 'empty'))).not.toThrow()
  })

  it('accepts only branch names whose loose ref stays inside the checkout', () => {
    expect(branchFitsWorkspace('agent/fix-it')).toBe(true)
    expect(branchFitsWorkspace('')).toBe(false)
    expect(branchFitsWorkspace('x'.repeat(MAX_WORKSPACE_REF_BYTES - 'refs/heads/'.length))).toBe(true)
    expect(branchFitsWorkspace('x'.repeat(MAX_WORKSPACE_REF_BYTES - 'refs/heads/'.length + 1))).toBe(false)
  })
})

describe('sandbox workspace preparation', () => {
  it('clones the Assignment mirror into the Assignment directory and points the checkout at the container path', async () => {
    const f = workspaceFixture({ ticketBranch: true })
    await runPrepare(f.plan)
    // The repository is self-contained inside the Assignment directory and on the branch the mirror serves.
    expect(plainCheckout(f.directory)).toBe(true)
    expect(git(f.directory, ['rev-parse', '--show-toplevel'])).toBe(f.directory)
    expect(git(f.directory, ['rev-parse', '--absolute-git-dir'])).toBe(join(f.directory, '.git'))
    expect(git(f.directory, ['symbolic-ref', '--short', 'HEAD'])).toBe('agent/fix-it')
    expect(git(f.directory, ['rev-parse', 'HEAD'])).toBe(git(f.mirror, ['rev-parse', 'refs/heads/agent/fix-it']))
    // The origin is the mirror as the container sees it, never the host path or a host repository.
    expect(git(f.directory, ['config', '--get', 'remote.origin.url'])).toBe(f.mirror)
    expect(git(f.directory, ['config', '--get', 'branch.agent/fix-it.remote'])).toBe('origin')
    expect(git(f.directory, ['config', '--get', 'branch.agent/fix-it.merge'])).toBe('refs/heads/agent/fix-it')
    // No reflog is left, and no file of the checkout names the host path of the repository: the Worker sees the
    // mirror only at its mount, and never a base clone.
    expect(existsSync(join(f.directory, '.git', 'logs'))).toBe(false)
    // The URL is the mirror's path, which here is its container path (the fixture puts the mirror at it), never a
    // host repository or a base clone.
    expect(git(f.directory, ['config', '--get', 'remote.origin.url'])).toBe(f.mirror)
  })

  it('creates a fresh Ticket branch on the base branch when the mirror does not serve it yet', async () => {
    const f = workspaceFixture()
    await runPrepare(f.plan)
    // The base branch's history, on the Ticket branch the Worker pushes.
    expect(git(f.directory, ['symbolic-ref', '--short', 'HEAD'])).toBe('agent/fix-it')
    expect(git(f.directory, ['rev-parse', 'HEAD'])).toBe(git(f.mirror, ['rev-parse', 'refs/heads/main']))
    expect(git(f.directory, ['config', '--get', 'branch.agent/fix-it.merge'])).toBe('refs/heads/agent/fix-it')
    expect(spawnSync(GIT_BIN, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/agent/fix-it'], { cwd: f.directory, env: GIT_ENV }).status).toBe(1)
  })

  it('clones into the Ticket directory the executor has already created, as an empty directory', async () => {
    const f = workspaceFixture()
    // `prepareSandboxDirectory` creates the directory with `mkdir -p` before the preparation runs.
    mkdirSync(f.directory, { recursive: true })
    await runPrepare(f.plan)
    expect(git(f.directory, ['rev-parse', '--show-toplevel'])).toBe(f.directory)
    expect(plainCheckout(f.directory)).toBe(true)
  })

  it('leaves an existing checkout of the Assignment alone, as a restarted Assignment reuses it', async () => {
    const f = workspaceFixture()
    await runPrepare(f.plan)
    writeFileSync(join(f.directory, 'work-in-progress.txt'), 'wip\n')
    const head = git(f.directory, ['rev-parse', 'HEAD'])
    await runPrepare(f.plan)
    expect(git(f.directory, ['rev-parse', 'HEAD'])).toBe(head)
    expect(existsSync(join(f.directory, 'work-in-progress.txt'))).toBe(true)
  })

  it('refuses a non-empty directory that holds no checkout, and a missing mirror, before anything is written', async () => {
    const f = workspaceFixture()
    mkdirSync(f.directory, { recursive: true })
    writeFileSync(join(f.directory, 'notes.md'), 'not a checkout\n')
    await expect(runPrepare(f.plan)).rejects.toThrow(/not empty and holds no checkout/)
    expect(existsSync(join(f.directory, '.git'))).toBe(false)
    expect(existsSync(join(f.directory, 'notes.md'))).toBe(true)
    const missing = workspaceFixture()
    rmSync(missing.mirror, { recursive: true, force: true })
    await expect(runPrepare(missing.plan)).rejects.toThrow(/Assignment mirror .* is missing/)
    expect(existsSync(join(missing.directory, '.git'))).toBe(false)
  })

  it('quotes the directory so a path with spaces and quotes is still used verbatim', async () => {
    const f = workspaceFixture()
    const directory = join(f.root, "work dir's", 'ticket-1')
    await runPrepare({ ...f.plan, directory })
    expect(git(directory, ['rev-parse', '--show-toplevel'])).toBe(directory)
  })
})

describe('sandbox workspace probe', () => {
  it('accepts the checkout preparation created and refuses a worktree the container cannot use', async () => {
    const f = workspaceFixture()
    await runPrepare(f.plan)
    // The probe runs here instead of in a container, so it checks the same directory and mirror paths.
    const plan = f.plan
    const probe = (script: string): { code: number; stderr: string } => {
      try { execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8', env: { ...process.env, ...GIT_ENV } }); return { code: 0, stderr: '' } }
      catch (error) { return { code: (error as { status?: number }).status ?? -1, stderr: String((error as { stderr?: string }).stderr ?? '') } }
    }
    // The mirror does not serve the Ticket branch yet, so the preparation checks the workspace out on that fresh
    // branch with the base branch's history: both checks accept it.
    const freshResult = probe(sandboxWorkspaceProbeScript(plan))
    expect(freshResult.code, freshResult.stderr).toBe(0)
    expect(probe(sandboxWorkspaceProbeScript(plan, { recovered: true })).code).toBe(0)
    // A checkout this process did not prepare must be on a branch the preparation can leave: a repository on some
    // other branch is refused, whether or not it counts as recovered.
    git(plan.directory, ['checkout', '-q', '-b', 'feature/other'])
    expect(probe(sandboxWorkspaceProbeScript(plan, { recovered: true })).code).toBe(13)
    git(plan.directory, ['checkout', '-q', 'agent/fix-it'])
    expect(probe(sandboxWorkspaceProbeScript(plan, { recovered: true })).code).toBe(0)
    // A host worktree — the workspace #304 reported — fails the workspace check itself, on the very branch the
    // preparation leaves the checkout on.
    const worktree = join(f.root, 'worktree')
    git(f.seed, ['worktree', 'add', '-q', '-b', 'agent/fix-it', worktree])
    const refused = probe(sandboxWorkspaceProbeScript({ ...plan, directory: worktree }))
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toMatch(/git worktree/)
    // The worktree's own history is intact on the host, which is exactly the workspace the container cannot use.
    expect(git(worktree, ['rev-parse', '--short', 'HEAD'])).not.toBe('')
  })

  it('clones from the mirror host path and names only the container path as origin', async () => {
    const f = workspaceFixture()
    // The host path and the container path of the mirror differ, as they do on a deployment.
    const containerMirror = '/run/dsh-git/origin.git'
    await runPrepare({ ...f.plan, mirror: { host: f.mirror, container: containerMirror } })
    expect(plainCheckout(f.directory)).toBe(true)
    expect(git(f.directory, ['config', '--get', 'remote.origin.url'])).toBe(containerMirror)
    // Nothing of the checkout names the host path the preparation cloned from.
    expect(spawnSync('grep', ['-rl', f.mirror, join(f.directory, '.git')], { env: { ...process.env, ...GIT_ENV } }).stdout.toString()).toBe('')
  })

  it('reads the mirror at its host path and sets the container path as origin only (the script runs on the host)', () => {
    const script = sandboxPrepareScript({ directory: '/work/t', base: { branch: 'main' }, branch: 'agent/x', mirror: { host: '/host/mirror', container: '/run/dsh-git/origin.git' } })
    // The existence check and the clone source are host paths; the container path is what the checkout records.
    expect(script).toContain('[ -d \'/host/mirror\'/objects ]')
    expect(script).toContain('git clone --quiet --single-branch --branch \'main\' --origin origin -- \'/host/mirror\' "$dir"')
    expect(script).toContain("git config remote.origin.url '/run/dsh-git/origin.git'")
    expect(script).not.toMatch(/clone[^\n]*\/run\/dsh-git/)
  })
})
