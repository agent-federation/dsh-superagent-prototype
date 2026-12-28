/**
 * The stale-base guard (#311): the verdict is a pure function of two commits and an ancestry probe, and the Git reader
 * that feeds it is exercised against a real local remote. No Docker.
 *
 * What is not covered here, deliberately: turning the deployment's prepare command into a base clone path. That reading
 * runs inside the vitest module loader, where this repository's transform mis-evaluates the string expressions it needs
 * (documented in the PR body), so the wiring from command to `checkBaseClone` has no test yet. The refusal itself, the
 * ancestor rule and the Git reading are covered.
 */
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { WORKSPACE_BASE_STALE, baseIsBehind, checkBaseClone, staleBaseMessage } from '../src/executor/base.ts'
import { gitEnv } from './fixtures/git.ts'

vi.setConfig({ testTimeout: 30_000 })
const exec = promisify(execFile)
let root: string

/** Minimal SubprocessRuntime backed by child_process.spawn; `runAsWorker` reads what it collected. */
const subprocess = (): SubprocessRuntime => ({
  spawn: ({ argv, cwd, env }: { argv: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv }) => {
    const merged: NodeJS.ProcessEnv = { ...gitEnv(), GIT_CONFIG_NOSYSTEM: '1' }
    for (const [name, value] of Object.entries(env ?? {})) { if (value === undefined) delete merged[name]; else merged[name] = value }
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: merged })
    const output = { stdout: '', stderr: '' }
    child.stdout.on('data', chunk => { output.stdout += String(chunk) })
    child.stderr.on('data', chunk => { output.stderr += String(chunk) })
    const reader = (name: 'stdout' | 'stderr') => ({ readFrom: () => ({ text: output[name], nextOffset: 0, lossy: false }) })
    const done = new Promise(resolve => child.on('close', (code, signal) => resolve({ exitCode: code, signal })))
    return { done, collected: { stdout: reader('stdout'), stderr: reader('stderr') } }
  },
}) as unknown as SubprocessRuntime
const runner = subprocess()
const signal = new AbortController().signal
const git = (cwd: string, args: string[]) => exec('git', args, { cwd, env: gitEnv() })
const head = async (directory: string): Promise<string> => (await git(directory, ['rev-parse', 'HEAD'])).stdout.trim()

/** A bare remote `root/remote.git` with one commit on `main`, and a clone of it at `root/src/widgets`. */
async function remoteAndClone(): Promise<{ remote: string; clone: string }> {
  const remote = join(root, 'remote.git')
  const seed = join(root, 'seed')
  mkdirSync(seed)
  await git(root, ['init', '-q', '--bare', '-b', 'main', remote])
  await git(seed, ['init', '-q', '-b', 'main'])
  writeFileSync(join(seed, 'README.md'), 'one\n')
  await git(seed, ['add', '.'])
  await git(seed, ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-qm', 'one'])
  await git(seed, ['remote', 'add', 'origin', remote])
  await git(seed, ['push', '-q', 'origin', 'main'])
  const clone = join(root, 'src', 'widgets')
  mkdirSync(join(root, 'src'))
  await git(root, ['clone', '-q', remote, clone])
  return { remote, clone }
}
/** One more commit on the remote's `main`, made from its own clone so no other clone's remote-tracking ref moves with it. */
async function advanceRemote(remote: string): Promise<string> {
  const other = join(root, 'other')
  if (!(await git(root, ['rev-parse', '--verify', '--quiet', other]).then(() => true, () => false))) await git(root, ['clone', '-q', remote, other])
  writeFileSync(join(other, `change-${Date.now()}-${Math.random()}`), 'two\n')
  await git(other, ['add', '.'])
  await git(other, ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-qm', 'two'])
  await git(other, ['push', '-q', 'origin', 'main'])
  return head(other)
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'executor-base-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('baseIsBehind', () => {
  const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), D = 'd'.repeat(40)
  /** A probe answering from a parent map, so ancestry is a fact of the fixture rather than of a Git repository. */
  const graph = (parents: Record<string, string | undefined>) => (from: string, to: string): boolean | undefined => {
    for (let at: string | undefined = to; at !== undefined; at = parents[at]) if (at === from) return true
    return false
  }
  // A <- B <- C (linear), and D branched from B: D contains B but not C, and C does not contain D.
  const linear = graph({ [A]: undefined, [B]: A, [C]: B, [D]: B })
  it('reports a commit its remote contains as behind', () => {
    expect(baseIsBehind(B, C, linear)).toBe('behind')
    expect(baseIsBehind(A, C, linear)).toBe('behind')
  })
  it('does not report a base at the remote tip as behind, and needs no probe for it', () => {
    expect(baseIsBehind(C, C, linear)).toBe('current')
    expect(baseIsBehind(C, C, () => { throw new Error('an equal commit needs no ancestry probe') })).toBe('current')
  })
  it('does not report a base ahead of the remote as behind', () => {
    expect(baseIsBehind(C, B, linear)).toBe('current')
    expect(baseIsBehind(D, B, linear)).toBe('current')
  })
  it('does not report a base on an unrelated history as behind', () => {
    expect(baseIsBehind(C, D, linear)).toBe('current')
    const orphan = graph({ [A]: undefined, [B]: A, [C]: undefined, [D]: C })
    expect(baseIsBehind(B, D, orphan)).toBe('current')
  })
  it('reports nothing proven when the remote ref or the probe is missing', () => {
    expect(baseIsBehind(B, undefined, linear)).toBe('unknown')
    expect(baseIsBehind(B, C, () => undefined)).toBe('unknown')
  })
  it('asks the probe about exactly the two commits it was given', () => {
    const asked: [string, string][] = []
    baseIsBehind(B, C, (from, to) => { asked.push([from, to]); return false })
    expect(asked).toEqual([[B, C]])
  })
})

describe('stale base guard over Git', () => {
  it('reads a base one commit behind its remote as stale, and one at, ahead of or off it as current', async () => {
    const { remote, clone } = await remoteAndClone()
    const base = { directory: clone, branch: 'main' }
    // The clone's HEAD and its remote-tracking ref agree: the base is current.
    expect(await checkBaseClone(runner, base, signal)).toEqual({ state: 'current' })
    const behind = await head(clone)
    // The remote moves and the clone refreshes only its remote-tracking ref: its checkout is now one commit behind.
    const tip = await advanceRemote(remote)
    await git(clone, ['fetch', '-q', 'origin'])
    expect(await head(clone)).toBe(behind)
    expect(await checkBaseClone(runner, base, signal)).toEqual({ state: 'stale', branch: 'main', head: behind, remote: tip })
    // A local commit ahead of the remote is legitimate, and is not behind it.
    await git(clone, ['-c', 'user.name=Local', '-c', 'user.email=local@example.com', 'commit', '-qm', 'local', '--allow-empty'])
    expect(await checkBaseClone(runner, base, signal)).toEqual({ state: 'current' })
    // Nothing to compare is never a refusal.
    expect((await checkBaseClone(runner, { directory: join(root, 'absent'), branch: 'main' }, signal)).state).toBe('skipped')
    expect((await checkBaseClone(runner, { directory: clone, branch: 'no-such-branch' }, signal)).state).toBe('skipped')
  })
  it('names the reason and the refresh that makes the Ticket preparable again', async () => {
    const { remote, clone } = await remoteAndClone()
    await advanceRemote(remote)
    await git(clone, ['fetch', '-q', 'origin'])
    const check = await checkBaseClone(runner, { directory: clone, branch: 'main' }, signal)
    expect(check.state).toBe('stale')
    const message = staleBaseMessage(check as Extract<typeof check, { state: 'stale' }>, clone)
    expect(WORKSPACE_BASE_STALE).toBe('workspace_base_stale')
    expect(message).toContain(`base clone ${clone} is behind its remote`)
    expect(message).toContain(`(${WORKSPACE_BASE_STALE})`)
    expect(message).toContain(`git -C ${clone} fetch --prune origin main`)
    expect(message).toContain(`git -C ${clone} merge --ff-only origin/main`)
    // The refresh the message names makes the same base current.
    await git(clone, ['merge', '-q', '--ff-only', 'origin/main'])
    expect(await checkBaseClone(runner, { directory: clone, branch: 'main' }, signal)).toEqual({ state: 'current' })
  })
})
