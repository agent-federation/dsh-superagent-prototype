/**
 * The stale-base guard's wiring (#311, #317, #320): `checkBaseClone` against a real repository, with a real `git`, a real
 * remote-tracking ref and a base clone that is actually behind. `tests/executor-base.spec.ts` proves the decision —
 * `baseIsBehind` is a pure function, and the template resolution is pure — and the Executor's `refuseStaleBase` calls this
 * function with the subprocess service it uses everywhere else, so this file proves that call against Git itself.
 *
 * The five cases #320 lists are driven through `checkBaseClone`, never through `baseIsBehind` alone:
 *
 *  1. behind: the remote moved and the clone fetched only its remote-tracking ref,
 *  2. current: the clone fetched its checkout, so its `HEAD` is the remote tip,
 *  3. ahead: a commit made in the clone without pushing is not the reference, and is refused as `base_not_reference` (#339),
 *  4. unusable: a directory that is not a repository, a path inside another repository, and a path that does not exist,
 *     each named as configured,
 *  5. no remote ref: nothing to compare, so nothing to refuse.
 *
 * Every `git` here runs as the guard itself runs it: `runAsWorker` over the `subprocess` service, in the configured
 * directory, with the environment `agentVariables` builds. A regression in how the guard spawns `git` — a dropped working
 * directory, a repository resolved from above the configured path — therefore shows up here rather than at the first
 * Ticket the guard refuses, or fails to refuse. A bare remote and a temp root keep it off the network and out of any
 * deployment's own clone.
 *
 * The guard relies on finding the repository exactly at the configured path (`rev-parse --show-toplevel` equal to it), which
 * is what makes case 4b a refusal. It does not defend against a process-wide `GIT_DIR`: Git ignores its own discovery rules
 * for a directory named by the environment, and the Executor starts every `git` of the guard without passing one.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { agentVariables, runAsWorker } from '../src/infra/environment.ts'
import { BASE_CLONE_UNUSABLE, BASE_NOT_REFERENCE, WORKSPACE_BASE_STALE, baseCloneOf, checkBaseClone, notReferenceBaseMessage,
  staleBaseMessage, unusableBaseMessage } from '../src/executor/base.ts'
import { gitEnv } from './fixtures/git.ts'

const exec = promisify(execFile)
const signal = new AbortController().signal
let root: string

/**
 * The `subprocess` service, backed by `child_process.spawn` and built the way DSH builds it: the host's environment with
 * `agentVariables`, then the env the caller passes. An `undefined` value deletes the variable, as DSH's spawn does, so the
 * guard's own environment is what decides where its `git` acts.
 */
const subprocess = (): SubprocessRuntime => ({
  spawn: ({ argv, cwd, env }: { argv: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv }) => {
    const merged: NodeJS.ProcessEnv = { ...gitEnv(), ...agentVariables(join(root, 'state')) }
    for (const [name, value] of Object.entries(env ?? {})) {
      if (value === undefined) delete merged[name]
      else merged[name] = value
    }
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: merged })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    // A `git` that could not be spawned at all fails this command as the real service does, rather than as an unhandled event.
    const done = new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('close', (code: number | null, stopped: string | null) => resolve({ exitCode: code, signal: stopped }))
    })
    return { done, terminate: () => child.kill(), collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime
const runner = subprocess()
/** The worker environment a real launch passes to `checkBaseClone`: what `agentVariables` leaves, and nothing of this host. */
const workerEnv = () => agentVariables(join(root, 'state'))
/** Fixture `git`, which may use this host's configuration; only the guard runs through the service above. */
const git = (cwd: string, args: string[]) => exec('git', args, { cwd, env: gitEnv() })
const commit = async (directory: string, message: string) => {
  writeFileSync(join(directory, `${message}.txt`), `${message}\n`)
  await git(directory, ['add', '.'])
  await git(directory, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', message])
  return (await git(directory, ['rev-parse', 'HEAD'])).stdout.trim()
}
const head = async (directory: string): Promise<string> => (await git(directory, ['rev-parse', 'HEAD'])).stdout.trim()

/**
 * A throwaway bare remote `root/remote.git` seeded with one commit on `main`, and a clone of it below `root/src/<name>`, the
 * layout `executor.baseCloneTemplate: "/home/agent/src/{repo}"` produces. Nothing here touches a real deployment's clone.
 */
async function remoteAndClone(name = 'widgets'): Promise<{ remote: string; clone: string }> {
  const remote = join(root, 'remote.git')
  const seed = join(root, 'seed')
  mkdirSync(seed)
  await git(root, ['init', '-q', '--bare', '-b', 'main', remote])
  await git(seed, ['init', '-q', '-b', 'main'])
  await commit(seed, 'one')
  await git(seed, ['remote', 'add', 'origin', remote])
  await git(seed, ['push', '-q', 'origin', 'main'])
  const clone = join(root, 'src', name)
  mkdirSync(join(root, 'src'), { recursive: true })
  await git(root, ['clone', '-q', remote, clone])
  return { remote, clone }
}
/** One more commit on the remote's `main`, pushed from a clone of its own so no base clone's refs move with it. */
async function advanceRemote(remote: string, name: string): Promise<string> {
  const other = join(root, `other-${name}`)
  if (!existsSync(join(other, '.git'))) await git(root, ['clone', '-q', remote, other])
  await commit(other, name)
  await git(other, ['push', '-q', 'origin', 'main'])
  return head(other)
}

/** Whether `beforeEach` got as far as naming a root, so that `afterEach` knows there is one to remove. */
let made = false
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'executor-base-wiring-')); made = true })
// A `mkdtempSync` that throws leaves no root to remove: removing the undefined path would replace that setup error with a
// `TypeError` in the report, which hides the reason the test did not run. The flag, not the path, says whether there is one.
afterEach(() => { if (made) rmSync(root, { recursive: true, force: true }); made = false })

describe('the stale-base guard wiring, driven through checkBaseClone (#320)', () => {
  /**
   * Case 1, behind: the remote moved and the clone's refresh fetched its remote-tracking ref without merging it. The
   * message is asserted in full because an operator fixes a deployment from that sentence.
   */
  it('behind: names the path, the branch, the commits behind, both commits and the refresh that fixes it', async () => {
    const { remote, clone } = await remoteAndClone()
    const base = baseCloneOf(clone, 'main')
    // A fresh clone's HEAD is the remote tip: there is nothing to refuse yet.
    expect(await checkBaseClone(runner, base, signal, workerEnv())).toEqual({ state: 'current' })
    const behind = await head(clone)
    const tip = await advanceRemote(remote, 'two')
    // The operator's refresh fetched without merging: refs/remotes/origin/main moved, the checkout did not.
    await git(clone, ['fetch', '-q', 'origin'])
    expect(await head(clone)).toBe(behind)
    const check = await checkBaseClone(runner, base, signal, workerEnv())
    // The clone's working tree is clean, and the reading says so (#406) rather than leaving `changed` out of a stale base.
    expect(check).toEqual({ state: 'stale', branch: 'main', head: behind, remote: tip, behind: 1, changed: [] })
    // The message is the operator's contract: the configured path, the branch, how far behind, both commits, the refresh.
    const message = staleBaseMessage(check as Extract<typeof check, { state: 'stale' }>, clone)
    expect(message).toContain(clone)
    expect(message).toContain('executor.baseClone')
    expect(message).toContain('branch main')
    expect(message).toContain('1 commit behind its remote')
    expect(message).toContain(behind)
    expect(message).toContain(tip)
    expect(message).toContain(`refs/remotes/origin/main`)
    expect(message).toContain(`(${WORKSPACE_BASE_STALE})`)
    expect(message).toContain(`git -C ${clone} fetch --prune origin main`)
    expect(message).toContain(`git -C ${clone} merge --ff-only origin/main`)
    expect(message).toContain('Its working tree carries no tracked changes (no tracked changes).')
    // Following the message's refresh makes the same clone current: the sentence is actionable, not merely accurate.
    await git(clone, ['merge', '-q', '--ff-only', 'origin/main'])
    expect(await head(clone)).toBe(tip)
    expect(await checkBaseClone(runner, base, signal, workerEnv())).toEqual({ state: 'current' })
  })
  it('behind: counts every commit the remote has and the clone does not', async () => {
    const { remote, clone } = await remoteAndClone()
    const behind = await head(clone)
    await advanceRemote(remote, 'three')
    const tip = await advanceRemote(remote, 'four')
    await git(clone, ['fetch', '-q', 'origin'])
    const check = await checkBaseClone(runner, baseCloneOf(clone, 'main'), signal, workerEnv())
    expect(check).toEqual({ state: 'stale', branch: 'main', head: behind, remote: tip, behind: 2, changed: [] })
    expect(staleBaseMessage(check as Extract<typeof check, { state: 'stale' }>, clone)).toContain('2 commits behind its remote')
  })
})

describe('a base clone that is not behind is not refused (#320)', () => {
  /** Case 2, current: the clone fetched its checkout, so its HEAD and its remote-tracking ref are the same commit. */
  it('current: a clone at the remote tip is current', async () => {
    const { remote, clone } = await remoteAndClone()
    await advanceRemote(remote, 'five')
    // A pull is a fetch and a fast-forward: HEAD and refs/remotes/origin/main are the same commit again.
    await git(clone, ['pull', '-q', '--ff-only', 'origin', 'main'])
    expect(await head(clone)).toBe((await git(clone, ['rev-parse', 'refs/remotes/origin/main'])).stdout.trim())
    expect(await checkBaseClone(runner, baseCloneOf(clone, 'main'), signal, workerEnv())).toEqual({ state: 'current' })
  })
  /**
   * Case 3, current, and the boundary #339 draws on the same commit: an equality, and one commit more. The clone at the
   * remote tip on the base branch is the reference; the same clone with one commit of its own is not, and the two answers
   * differ by that commit alone.
   */
  it('current: at the remote tip is the reference, and one commit of its own is not', async () => {
    const { remote, clone } = await remoteAndClone()
    const tip = await advanceRemote(remote, 'ten')
    await git(clone, ['pull', '-q', '--ff-only', 'origin', 'main'])
    expect(await head(clone)).toBe(tip)
    const base = baseCloneOf(clone, 'main')
    expect(await checkBaseClone(runner, base, signal, workerEnv())).toEqual({ state: 'current' })
    const local = await commit(clone, 'one-more')
    expect(await checkBaseClone(runner, base, signal, workerEnv())).toMatchObject({ state: 'notReference', head: local, remote: tip, ahead: 1 })
  })
})

describe('a base clone that is not exactly the reference is refused (#339)', () => {
  /**
   * The guard used to accept a clone that was merely not behind: a commit in the clone, a checkout of another branch, or
   * a detached `HEAD` answered `current`, and the prepare command built the next workspace from that `HEAD`. Each of the
   * three states is driven here against a real repository, with the message an operator fixes the clone from.
   */
  it('ahead: a commit made in the clone without pushing is refused, and names the branch, both commits and the reset', async () => {
    const { clone } = await remoteAndClone()
    const base = baseCloneOf(clone, 'main')
    const reference = await head(clone)
    const local = await commit(clone, 'unlanded')
    // The remote-tracking ref still names the remote tip: the clone is ahead of it by one commit of its own.
    expect((await git(clone, ['rev-parse', 'refs/remotes/origin/main'])).stdout.trim()).toBe(reference)
    const check = await checkBaseClone(runner, base, signal, workerEnv())
    expect(check).toEqual({ state: 'notReference', branch: 'main', head: local, remote: reference, ahead: 1, onBranch: 'main' })
    // The message is the operator's contract: the clone, the branch it is on, both commits, the reason, and the reset.
    const message = notReferenceBaseMessage(check as Extract<typeof check, { state: 'notReference' }>, clone)
    expect(message).toContain(clone)
    expect(message).toContain('branch main')
    expect(message).toContain('is on branch main')
    expect(message).toContain(local)
    expect(message).toContain(reference)
    expect(message).toContain('1 commit ahead of refs/remotes/origin/main')
    expect(message).toContain(`(${BASE_NOT_REFERENCE})`)
    expect(message).toContain(`git -C ${clone} checkout main`)
    expect(message).toContain(`git -C ${clone} fetch --prune origin main`)
    expect(message).toContain(`git -C ${clone} merge --ff-only origin/main`)
    // Following the message makes the same clone the reference again: the reset it names is what clears the refusal.
    await git(clone, ['reset', '-q', '--hard', 'origin/main'])
    expect(await head(clone)).toBe(reference)
    expect(await checkBaseClone(runner, base, signal, workerEnv())).toEqual({ state: 'current' })
  })
  it('another branch: a clone checked out on a branch of its own is refused, and names that branch', async () => {
    const { clone } = await remoteAndClone()
    const base = baseCloneOf(clone, 'main')
    const reference = await head(clone)
    await git(clone, ['checkout', '-q', '-b', 'fix/332-lock-fail-closed'])
    const local = await commit(clone, 'worker-work')
    const check = await checkBaseClone(runner, base, signal, workerEnv())
    expect(check).toEqual({ state: 'notReference', branch: 'main', head: local, remote: reference, ahead: 1, onBranch: 'fix/332-lock-fail-closed' })
    const message = notReferenceBaseMessage(check as Extract<typeof check, { state: 'notReference' }>, clone)
    // The branch the clone is on is the one the operator checks back out of, and it is not the base branch.
    expect(message).toContain('is on branch fix/332-lock-fail-closed')
    expect(message).toContain(`git -C ${clone} checkout main`)
    // A branch with no commit of its own, at the reference's commit, is still refused: the clone is not on the base branch,
    // and the next `git pull` in it would move that branch, not the reference. The count there is zero, which the message
    // says rather than implying the clone is level with the reference in every respect.
    await git(clone, ['checkout', '-q', '-B', 'review-copy', reference])
    const level = await checkBaseClone(runner, base, signal, workerEnv())
    expect(level).toEqual({ state: 'notReference', branch: 'main', head: reference, remote: reference, ahead: 0, level: true, onBranch: 'review-copy' })
    const levelMessage = notReferenceBaseMessage(level as Extract<typeof level, { state: 'notReference' }>, clone)
    // The message says which fact is wrong rather than calling a clone level with the remote "0 commits ahead".
    expect(levelMessage).toContain('is on branch review-copy, which is refs/remotes/origin/main')
    expect(levelMessage).not.toContain('0 commits ahead')
    expect(levelMessage).toContain(`git -C ${clone} checkout main`)
  })
  it('detached: a clone whose HEAD is detached is refused, and the message says detached rather than naming a branch', async () => {
    const { clone } = await remoteAndClone()
    const base = baseCloneOf(clone, 'main')
    const reference = await head(clone)
    // Detached, and holding one commit of its own that no branch and no remote has: ahead, but not on a branch at all.
    await git(clone, ['checkout', '-q', '--detach'])
    const local = await commit(clone, 'detached-work')
    const check = await checkBaseClone(runner, base, signal, workerEnv())
    expect(check).toEqual({ state: 'notReference', branch: 'main', head: local, remote: reference, ahead: 1, detached: true })
    const message = notReferenceBaseMessage(check as Extract<typeof check, { state: 'notReference' }>, clone)
    expect(message).toContain('is detached')
    expect(message).toContain(local)
    expect(message).toContain(reference)
    // A detached HEAD is named as such, never guessed into a branch name.
    expect(message).not.toContain('is on branch')
    expect(message).toContain(`git -C ${clone} checkout main`)
    expect(message).toContain(`(${BASE_NOT_REFERENCE})`)
    // Detached *at* the reference is not refused: a worktree added from the clone starts at the commit the reference names,
    // whatever HEAD is called. The line this guard draws is about the commit, not about the name of the symbol.
    await git(clone, ['checkout', '-q', '--detach', reference])
    expect(await head(clone)).toBe(reference)
    expect(await checkBaseClone(runner, base, signal, workerEnv())).toEqual({ state: 'current' })
  })
})

describe('a configured path that is not a repository is unusable, never compared (#320)', () => {
  /** Case 4a: an existing directory that is not a repository, named as configured rather than as a normalised guess. */
  it('names the configured path for a directory that is not a repository', async () => {
    const plain = join(root, 'plain')
    mkdirSync(plain)
    // A trailing separator and a `.` segment are what an operator types; the guard names the path as configured.
    const configured = `${join(root, 'src', '..', 'plain')}/`
    const base = baseCloneOf(configured, 'main')
    expect(base.directory).toBe(join(root, 'plain'))
    const check = await checkBaseClone(runner, base, signal, workerEnv())
    expect(check).toEqual({ state: 'unusable', directory: join(root, 'plain'), reason: `${join(root, 'plain')} is not a Git repository` })
    const message = unusableBaseMessage(base.directory, base.branch, (check as Extract<typeof check, { state: 'unusable' }>).reason)
    expect(message).toContain(`cannot be used: ${join(root, 'plain')} is not a Git repository`)
    expect(message).toContain('executor.baseClone')
    expect(message).toContain('branch executor.baseBranch (main)')
    expect(message).toContain(`(${BASE_CLONE_UNUSABLE})`)
    // A normalised or guessed path would name a directory that was never configured; this one is the configured path.
    expect(message).toContain(`Set executor.baseClone to the host path`)
    expect(message).not.toContain(`${join(root, 'plain')}plain`)
    expect(message).not.toContain('there is no directory at')
  })
  /** Case 4b: a path inside another repository, which Git would resolve to that repository's history. */
  it('refuses a path inside another repository, even though Git finds a history above it', async () => {
    const { clone } = await remoteAndClone()
    // Git finds a history above this directory: the guard must not accept it as the base clone, which is a worktree's
    // or a subdirectory's history and never the clone the prepare command adds worktrees to.
    const nested = join(clone, 'nested')
    mkdirSync(nested)
    for (const directory of [nested, join(clone, 'nested', 'deeper')]) {
      mkdirSync(directory, { recursive: true })
      const base = baseCloneOf(directory, 'main')
      const check = await checkBaseClone(runner, base, signal, workerEnv())
      expect(check).toMatchObject({ state: 'unusable', directory })
      // The reason names the configured directory, not the repository Git would have resolved above it.
      expect((check as Extract<typeof check, { state: 'unusable' }>).reason).toContain(directory)
      expect((check as Extract<typeof check, { state: 'unusable' }>).reason).not.toContain(`${clone} is not`)
    }
    // The clone itself, named as its `.git` directory, is still the clone: Git resolves the repository from it and reads
    // that repository's config, so the guard compares the clone rather than refusing the one path Git itself calls the repo.
    expect(await checkBaseClone(runner, baseCloneOf(join(clone, '.git'), 'main'), signal, workerEnv())).toEqual({ state: 'current' })
  })
  /** Case 4c: a configured path that does not exist, which is also a configuration error rather than a stale base. */
  it('names a configured path that does not exist as configured', async () => {
    const absent = join(root, 'src', 'not-cloned-yet')
    expect(await checkBaseClone(runner, baseCloneOf(absent, 'main'), signal, workerEnv()))
      .toEqual({ state: 'unusable', directory: absent, reason: `there is no directory at ${absent}` })
  })
})

describe('nothing to compare is skipped, never refused (#320)', () => {
  /** Case 5: no refs/remotes/origin/<branch>, so there is nothing ahead of the clone and nothing to refuse. */
  it('skips a clone with no remote-tracking ref for the base branch', async () => {
    const { clone } = await remoteAndClone()
    await advanceRemote(join(root, 'remote.git'), 'seven')
    await git(clone, ['fetch', '-q', 'origin'])
    // The clone is behind origin/main, and a branch it does not track is nothing to compare: a skip, not a refusal.
    expect(await checkBaseClone(runner, baseCloneOf(clone, 'main'), signal, workerEnv())).toMatchObject({ state: 'stale', behind: 1 })
    const check = await checkBaseClone(runner, baseCloneOf(clone, 'release'), signal, workerEnv())
    expect(check).toEqual({ state: 'skipped', reason: `the history of ${clone} could not be compared` })
    expect(check.state).not.toBe('unusable')
    // A clone with no remote at all has no remote-tracking ref either.
    const lone = join(root, 'lone')
    await git(root, ['init', '-q', '-b', 'main', lone])
    await commit(lone, 'only')
    expect(await checkBaseClone(runner, baseCloneOf(lone, 'main'), signal, workerEnv()))
      .toEqual({ state: 'skipped', reason: `the history of ${lone} could not be compared` })
    // A clone that has not committed yet is skipped too: there is no base to be behind.
    const empty = join(root, 'empty')
    await git(root, ['init', '-q', '-b', 'main', empty])
    expect(await checkBaseClone(runner, baseCloneOf(empty, 'main'), signal, workerEnv()))
      .toEqual({ state: 'skipped', reason: `${empty} has no commit yet` })
  })
})
