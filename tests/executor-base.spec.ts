/**
 * The stale-base guard at the prepare boundary (#311): a Ticket workspace is never prepared from a base clone that is
 * behind its remote, and a base at (or ahead of) the remote tip prepares normally. No Docker: the guard and the launch
 * run through a minimal subprocess service backed by real `git` and `sh` children.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { SettingsSchema } from '../src/policy.ts'
import { DshExecutor } from '../src/executor/dsh.ts'
import { WORKSPACE_BASE_STALE, baseCloneFrom, checkBaseClone, expandPath, words } from '../src/executor/base.ts'
import { gitEnv } from './fixtures/git.ts'
import { testTicket } from './fixtures/ticket.ts'

vi.setConfig({ testTimeout: 60_000 })
const exec = promisify(execFile)
let root: string
/** The deployment's lifetime signal, which the executor combines into the guard's abort signal. */
let lifetime: AbortController

/** The documented prepare command of docs/006-deployment.md, with the clone and the worktree in one repository. */
const PREPARE = [
  'r="$DSH_SUPERAGENT_GITHUB_REPOSITORY"',
  '[ -n "$r" ] || exit 0',
  'd="$HOME/src/${r#*/}"',
  'if [ ! -d "$d/.git" ]; then exec 9>"$d.lock"; flock 9; [ -d "$d/.git" ] || git clone "$HOME/remote.git" "$d"; flock -u 9; fi',
  'git -C "$d" worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR"',
].join('\n')

/** Minimal SubprocessRuntime backed by child_process.spawn; `runAsWorker` reads what it collected. */
const subprocess = (): SubprocessRuntime => ({
  spawn: ({ argv, cwd, env }: { argv: readonly string[]; cwd: string; env?: NodeJS.ProcessEnv }) => {
    const merged: NodeJS.ProcessEnv = { ...gitEnv(), GIT_CONFIG_NOSYSTEM: '1', PATH: process.env.PATH }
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

/** A bare remote `root/remote.git` with `main` at commit one, and the remote's tracking update in a clone at `directory`. */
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
/** One more commit on the remote's `main`, made from a separate clone so `clone`'s `refs/remotes/origin/main` stays where it was. */
async function advanceRemote(remote: string): Promise<string> {
  const other = join(root, 'other')
  if (!existsSync(other)) await git(root, ['clone', '-q', remote, other])
  writeFileSync(join(other, `change-${Date.now()}-${Math.random()}`), 'two\n')
  await git(other, ['add', '.'])
  await git(other, ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-qm', 'two'])
  await git(other, ['push', '-q', 'origin', 'main'])
  return (await git(other, ['rev-parse', 'HEAD'])).stdout.trim()
}
/** The variables a prepare command of a Ticket whose workspace is `directory` receives. */
const variables = (directory: string): Record<string, string> => ({ HOME: root, DSH_SUPERAGENT_DIR: directory, DSH_SUPERAGENT_NAME: 'ticket-1',
  DSH_SUPERAGENT_TICKET: 'ticket-1', DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets', DSH_SUPERAGENT_BASE_BRANCH: 'main' })

/**
 * A host-mode `DshExecutor` whose only dependencies are its settings store, the subprocess service and the execution
 * environment; a preparation ends before it reaches an engine, a Session or a sandbox.
 */
function executor(prepare = PREPARE) {
  const ticket = testTicket('ticket-1', join(root, 'work', 'ticket-1'))
  const settings = SettingsSchema.parse({ executor: { prepare } })
  const store = { settings: () => settings, tickets: { get: (id: string) => id === ticket.id ? ticket : undefined, open: () => [ticket] } }
  const environment = (item: Ticket) => [['HOME', root], ['DSH_SUPERAGENT_DIR', item.execution!.directory], ['DSH_SUPERAGENT_NAME', item.execution!.name],
    ['DSH_SUPERAGENT_TICKET', item.id], ['DSH_SUPERAGENT_GITHUB_REPOSITORY', 'acme/widgets']]
    .map(([key, value]) => ({ key, value, description: { en: key, zh: key }, owner: 'test' }))
  const instance = new DshExecutor({ context: { subprocess: runner }, store, effects: { handle: () => {} }, health: {},
    machine: { stateDir: join(root, 'state'), sandbox: { baseBranch: 'main' } }, lifetime: lifetime.signal, environment } as never)
  return { prepare: (item: Ticket = ticket) => (instance as unknown as { prepareDirectory(ticket: Ticket): Promise<void> }).prepareDirectory(item) }
}
/** The Ticket's workspace directory, which only a completed preparation creates. */
const workspace = (): string => join(root, 'work', 'ticket-1')

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'executor-base-')); lifetime = new AbortController() })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('stale base guard', () => {
  it('finds the base clone the documented prepare command works in', () => {
    mkdirSync(join(root, 'src', 'widgets', '.git'), { recursive: true })
    expect(baseCloneFrom(PREPARE, variables(join(root, 'work', 'ticket-1')))).toEqual({ directory: join(root, 'src', 'widgets'), branch: 'main' })
    // A clone script's `-C` applies to its clone, not to the worktree the workspace comes from.
    expect(baseCloneFrom('git -C /tmp clone "$HOME/remote.git" "$HOME/src/widgets" && git worktree add "$DSH_SUPERAGENT_DIR"',
      variables(join(root, 'work', 'ticket-1')))).toBeUndefined()
    // A command that names no repository path, and a Ticket without a repository, have no base clone to compare.
    expect(baseCloneFrom('git clone "$HOME/remote.git" "$DSH_SUPERAGENT_DIR"', variables(join(root, 'work', 'ticket-1')))).toBeUndefined()
    expect(baseCloneFrom(PREPARE, { ...variables(join(root, 'work', 'ticket-1')), DSH_SUPERAGENT_GITHUB_REPOSITORY: '' })).toBeUndefined()
  })
  it('reads a repository path named with -C, expanding HOME and the variables the command receives', () => {
    mkdirSync(join(root, 'src', 'widgets', '.git'), { recursive: true })
    const command = 'git -C "$HOME/src/widgets" worktree add "$DSH_SUPERAGENT_DIR" -b "agent/$DSH_SUPERAGENT_NAME"'
    expect(baseCloneFrom(command, variables(join(root, 'work', 'ticket-1')))?.directory).toBe(join(root, 'src', 'widgets'))
    expect(baseCloneFrom('git -C /elsewhere/src worktree add "$DSH_SUPERAGENT_DIR"', variables(join(root, 'work', 'ticket-1')))).toBeUndefined()
    expect(expandPath('$HOME/src', { HOME: '/home/me' })).toBe('/home/me/src')
    expect(expandPath('~/src', { HOME: '/home/me' })).toBe('/home/me/src')
    expect(expandPath('$(dirname "$HOME")/src', { HOME: '/home/me' })).toBeUndefined()
    expect(words('git -C "$d" worktree add \'$DSH_SUPERAGENT_DIR\' && echo done')).toEqual(['git', '-C', '$d', 'worktree', 'add', '$DSH_SUPERAGENT_DIR', 'echo', 'done'])
    expect(words('echo "unterminated')).toBeUndefined()
  })
  it('reports a base clone one commit behind its remote as stale, and one at or ahead of it as current', async () => {
    const { remote, clone } = await remoteAndClone()
    const base = { directory: clone, branch: 'main' }
    // The clone's own HEAD and its remote-tracking ref agree: the base is current.
    expect(await checkBaseClone(runner, base, signal)).toEqual({ state: 'current' })
    await advanceRemote(remote)
    const behind = await head(clone)
    // The remote-tracking ref moved with `origin`, so its `HEAD` is now an ancestor of it.
    await git(clone, ['fetch', '-q', 'origin'])
    expect(await checkBaseClone(runner, base, signal)).toEqual({ state: 'stale', branch: 'main', head: behind, remote: await head(join(root, 'other')) })
    // A base ahead of the remote is legitimate: the local commit is not behind anything.
    await git(clone, ['-c', 'user.name=Local', '-c', 'user.email=local@example.com', 'commit', '-qm', 'local', '--allow-empty'])
    expect(await checkBaseClone(runner, base, signal)).toEqual({ state: 'current' })
    // Nothing to compare is never a refusal.
    expect((await checkBaseClone(runner, { directory: join(root, 'absent'), branch: 'main' }, signal)).state).toBe('skipped')
    expect((await checkBaseClone(runner, { directory: clone, branch: 'no-such-branch' }, signal)).state).toBe('skipped')
  })
  it('refuses a launch prepared from a base clone one commit behind, and names workspace_base_stale', async () => {
    const { remote, clone } = await remoteAndClone()
    await git(clone, ['-c', 'user.name=Local', '-c', 'user.email=local@example.com', 'commit', '-qm', 'clone-tip', '--allow-empty'])
    const fetched = await head(clone)
    // A new commit on the remote, then the clone refreshes only its remote-tracking ref: its checkout is one commit behind.
    await advanceRemote(remote)
    await git(clone, ['fetch', '-q', '--prune', 'origin'])
    expect(await head(clone)).toBe(fetched)
    const { prepare: prepareDirectory, ticket } = executor()
    const failure = await prepareDirectory(ticket).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect(failure).toMatchObject({ name: 'StaleBaseError', reason: WORKSPACE_BASE_STALE })
    expect((failure as Error).message).toContain(`base clone ${clone} is behind its remote`)
    expect((failure as Error).message).toContain(`workspace_base_stale`)
    // Nothing was prepared from it: the prepare command never ran, so there is no worktree.
    expect(existsSync(workspace())).toBe(false)
    // The refusal repeats until the base is refreshed, and the refresh the message names makes the same launch work.
    expect(await prepareDirectory(ticket).catch((error: Error) => error.message)).toContain(WORKSPACE_BASE_STALE)
    await git(clone, ['merge', '-q', '--ff-only', 'origin/main'])
    await prepareDirectory(ticket)
    expect(existsSync(join(workspace(), '.git'))).toBe(true)
  })
  it('prepares a base at the remote tip and one ahead of it exactly as before', async () => {
    const { clone } = await remoteAndClone()
    const { prepare: prepareDirectory, ticket } = executor()
    await prepareDirectory(ticket)
    expect(await head(workspace())).toBe(await head(clone))
    expect((await git(workspace(), ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim()).toBe('agent/ticket-1')
    // A base ahead of its remote is legitimate: preparation succeeds on it too.
    await git(clone, ['-c', 'user.name=Local', '-c', 'user.email=local@example.com', 'commit', '-qm', 'local', '--allow-empty'])
    const ahead = testTicket('ticket-1', join(root, 'work', 'ticket-2'))
    await prepareDirectory({ ...ahead, execution: { ...ahead.execution!, name: 'ticket-2' } })
    expect(await head(join(root, 'work', 'ticket-2'))).toBe(await head(clone))
  })
  it('fails the launch with the named reason before any preparation rather than starting the Worker', async () => {
    const { remote, clone } = await remoteAndClone()
    await advanceRemote(remote)
    await git(clone, ['fetch', '-q', 'origin'])
    // An existing, already-prepared workspace of a resumed Ticket: the base clone is still stale, so its launch is refused.
    mkdirSync(workspace(), { recursive: true })
    const ticket = testTicket('ticket-1', workspace())
    const { prepare } = executor()
    const failure = await prepare(ticket).catch((error: unknown) => error)
    expect(failure).toMatchObject({ name: 'StaleBaseError', reason: WORKSPACE_BASE_STALE })
    expect((failure as Error).message).toContain('was already prepared and is reused')
  })
})
