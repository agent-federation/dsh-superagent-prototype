/**
 * The stale-base guard (#311): the verdict is a pure function of two commits and an ancestry probe, and the Git reader
 * that feeds it is exercised against a real local remote. No Docker.
 *
 * The base clone is an explicit setting (`executor.baseClone`): the readings here are of a clone the deployment named.
 *
 * What is not covered here, deliberately: turning the deployment's prepare command into a base clone path. That reading
 * runs inside the vitest module loader, where this repository's transform mis-evaluates the string expressions it needs
 * (documented in the PR body), so the wiring from command to `checkBaseClone` has no test yet. The refusal itself, the
 * ancestor rule and the Git reading are covered.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installLogSink } from '../src/infra/log-sink.ts'
import { SettingsSchema } from '../src/policy.ts'
import { DshExecutor } from '../src/executor/dsh.ts'
import { testTicket } from './fixtures/ticket.ts'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { BASE_CLONE_UNUSABLE, BASE_NOT_REFERENCE, BASE_UNREPAIRABLE, CHANGED_PATHS_SHOWN, STALE_BASE_GUARD_INACTIVE, WORKSPACE_BASE_STALE, baseCloneFor, baseCloneOf, baseIsBehind, changedPaths, checkBaseClone,
  notReferenceBaseMessage, repositoryDirectoryName, repositoryOf, staleBaseGuardNotice, staleBaseMessage, unrepairableBaseMessage, unresolvableBaseMessage, unusableBaseMessage } from '../src/executor/base.ts'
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
  if (!existsSync(join(other, '.git'))) await git(root, ['clone', '-q', remote, other])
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
  // #339: a clone ahead of its remote is not the reference either, so "not behind" alone no longer means "usable".
  it('reports a base ahead of the remote as not the reference', () => {
    expect(baseIsBehind(C, B, linear)).toBe('notReference')
    expect(baseIsBehind(D, B, linear)).toBe('notReference')
  })
  it('reports a base on an unrelated history as not the reference', () => {
    expect(baseIsBehind(C, D, linear)).toBe('notReference')
    const orphan = graph({ [A]: undefined, [B]: A, [C]: undefined, [D]: C })
    expect(baseIsBehind(B, D, orphan)).toBe('notReference')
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

/**
 * An executor over a temporary store, which records startup lines through the logger it is given. `sources` is what the
 * startup notice reads the watched repositories from; a host without it reports none. Env is the prepare environment of a
 * launch, whose `DSH_SUPERAGENT_GITHUB_REPOSITORY` decides which repository the guard compares.
 */
function executorWith(lines: string[], baseClone: string, baseBranch = 'main',
  options: { prepare?: string; executor?: Record<string, unknown>; sources?: unknown; sinks?: boolean } = {}) {
  // Each reading starts from a fresh array: `lines` is what this call recorded, nothing from an earlier call.
  lines.length = 0
  const settings = SettingsSchema.parse({ executor: { baseClone, baseBranch,
    prepare: options.prepare ?? 'git worktree add "$DSH_SUPERAGENT_DIR"', ...options.executor } })
  const store = { settings: () => settings, tickets: { open: () => [], get: () => undefined } }
  // DSH's own logger records into memory and writes no process log; the plugin sink is what puts a record in the
  // process log an operator reads, so a reading with `sinks` is the service log's.
  const ctx = new Context()
  // The plugin's own logger: a facade over DSH's service, named as the plugin entry's own context is, so its records
  // reach the sink as they do in production. Without `sinks` each record is shown once through `lines`.
  const caller = (ctx.logger as unknown as (name: string) => Record<'info' | 'warn', (...args: unknown[]) => void>)('dsh-superagent')
  if (options.sinks) installLogSink(ctx, line => lines.push(line.replace(/^(info|warn|error|debug) /, '')))
  const logger = { info: (format: string, ...args: unknown[]) => {
    if (options.sinks) caller.info(format, ...args)
    else lines.push(args.length ? args.map(String).join(' ') : format)
  }, warn: (format: string, ...args: unknown[]) => {
    if (options.sinks) caller.warn(format, ...args)
    else lines.push(args.length ? args.map(String).join(' ') : format)
  }, debug: () => {} }
  return new DshExecutor({ context: { subprocess: runner, logger, agents: { get: () => undefined } }, store, effects: { handle: () => {} },
    health: {}, lifetime: signal, machine: { stateDir: join(root, 'state'), sandbox: { baseBranch } },
    environment: () => Object.entries(environment.current).map(([key, value]) => ({ key, value, description: { zh: key, en: key }, owner: 'github' })),
    ...options.sources !== undefined ? { sources: options.sources } : {} } as never)
}
/** An executor over a given DSH logger, for readings of DSH's own fan-out: what it records, and what a sink adds. */
const executorOver = (logger: unknown) => new DshExecutor({ context: { subprocess: runner, logger, agents: { get: () => undefined } },
  store: { settings: () => SettingsSchema.parse({ executor: { baseClone: '', baseBranch: 'main', prepare: 'git worktree add "$DSH_SUPERAGENT_DIR"' } }),
    tickets: { open: () => [], get: () => undefined } },
  effects: { handle: () => {} }, health: {}, lifetime: signal, machine: { stateDir: join(root, 'state'), sandbox: { baseBranch: 'main' } },
  environment: () => [] } as never)
/**
 * The execution environment the launch tests hand the executor's prepare environment. It is read at the moment a launch
 * reads it, so a test names the repository of each Ticket before preparing it, exactly as the real environment does.
 */
const environment = { current: {} as Record<string, string> }
beforeEach(() => { environment.current = {} })
/** The `prepareDirectory` a guard test drives directly: it needs a directory and the environment its prepare command gets. */
const prepareDirectory = (executor: DshExecutor, ticket: ReturnType<typeof testTicket>, environment: Record<string, string>) =>
  (executor as unknown as { prepareDirectory(ticket: unknown, directory: string, env: Record<string, string>): Promise<void> })
    .prepareDirectory(ticket, ticket.execution!.directory, environment)

describe('the guard is opt-in, and says so when it is off', () => {
  it('does not reach the process log without the plugin sink, which is the silence #319 reported', async () => {
    // DSH's own logger with no sink: the notice is recorded in memory and written nowhere.
    const ctx = new Context()
    await executorOver(ctx.logger).resume()
    expect(String(ctx.logger.buffer.at(-1)?.args.at(-1))).toContain('stale-base guard is inactive')
    await ctx.fiber.dispose()
  })
  it('reaches the process log through the plugin sink, so the service log an operator reads carries it', async () => {
    const lines: string[] = []
    await executorWith(lines, '', 'main', { sinks: true }).resume()
    // The startup self-check proves the sink before any notice of this start is recorded.
    expect(lines[0]).toContain('log sink active')
    // The guard notice is one line in that log, which is what an operator's grep finds.
    expect(lines.filter(line => line.includes('stale-base guard is inactive'))).toHaveLength(1)
    expect(lines.find(line => line.includes('stale-base guard is inactive'))).toContain('executor.baseClone')
  })
  it('reports one startup line, naming the setting, when no base clone is configured', async () => {
    const lines: string[] = []
    await executorWith(lines, '').resume()
    expect(lines.filter(line => line.includes('stale-base guard is inactive'))).toHaveLength(1)
    expect(lines[0]).toContain('executor.baseClone')
    // A second start of the same process does not repeat it per Ticket; there is exactly one line per start.
    expect(lines.length).toBe(1)
  })
  it('reports what the guard covers, not that it is inactive, when a base clone is configured', async () => {
    const lines: string[] = []
    await executorWith(lines, join(root, 'src', 'widgets')).resume()
    expect(lines.filter(line => line.includes('is inactive'))).toHaveLength(0)
    // One line, naming the clone the guard compares against (#317).
    expect(lines.filter(line => line.includes('stale-base guard'))).toHaveLength(1)
    expect(lines[0]).toContain(join(root, 'src', 'widgets'))
  })
})

describe('stale base guard over Git', () => {
  it('reads a base one commit behind its remote as stale, one at it as current, and one ahead of it as not the reference', async () => {
    const { remote, clone } = await remoteAndClone()
    const base = { directory: clone, branch: 'main' }
    // The clone's HEAD and its remote-tracking ref agree: the base is current.
    expect(await checkBaseClone(runner, base, signal)).toEqual({ state: 'current' })
    const behind = await head(clone)
    // The remote moves and the clone refreshes only its remote-tracking ref: its checkout is now one commit behind.
    const tip = await advanceRemote(remote)
    await git(clone, ['fetch', '-q', 'origin'])
    expect(await head(clone)).toBe(behind)
    expect(await checkBaseClone(runner, base, signal)).toMatchObject({ state: 'stale', branch: 'main', head: behind, remote: tip, behind: 1 })
    // A local commit makes the clone ahead of the remote, which is not the reference a workspace is prepared from (#339).
    await git(clone, ['-c', 'user.name=Local', '-c', 'user.email=local@example.com', 'commit', '-qm', 'local', '--allow-empty'])
    expect(await checkBaseClone(runner, base, signal)).toMatchObject({ state: 'notReference', ahead: 1, onBranch: 'main' })
    // A clone with no such remote-tracking ref has nothing ahead of it, so nothing to compare and nothing to refuse.
    expect((await checkBaseClone(runner, { directory: clone, branch: 'no-such-branch' }, signal)).state).toBe('skipped')
  })
  it('takes executor.baseClone literally, including before the clone exists', async () => {
    // During initial setup the configured clone does not exist yet: it is still that path, never a guess below it.
    const configured = join(root, 'src', 'widgets')
    expect(baseCloneOf(configured, 'main')).toEqual({ directory: configured, branch: 'main' })
    // A relative spelling is made absolute, and nothing is appended to it.
    expect(baseCloneOf('src/widgets', 'main')).toEqual({ directory: join(process.cwd(), 'src', 'widgets'), branch: 'main' })
    expect(baseCloneOf(`${configured}/`, ' main ')).toEqual({ directory: configured, branch: 'main' })
    // A branch that is not a usable name falls back to the remote's default branch rather than failing every Ticket.
    expect(baseCloneOf(configured, '-weird').branch).toBe('HEAD')
    // The refusal names the path the operator configured, not a normalised or extended one.
    const check = await checkBaseClone(runner, baseCloneOf(configured, 'main'), signal)
    expect(check).toEqual({ state: 'unusable', directory: configured, reason: `there is no directory at ${configured}` })
    expect(unusableBaseMessage(configured, 'main', `there is no directory at ${configured}`)).toContain(`cannot be used: there is no directory at ${configured}`)
  })
  it('distinguishes a configured clone that is not a Git repository from a stale base', async () => {
    // A configured path with no directory, and a directory that is not a repository, are configuration errors.
    expect(await checkBaseClone(runner, { directory: join(root, 'absent'), branch: 'main' }, signal))
      .toEqual({ state: 'unusable', directory: join(root, 'absent'), reason: `there is no directory at ${join(root, 'absent')}` })
    const plain = join(root, 'plain')
    mkdirSync(plain)
    expect(await checkBaseClone(runner, { directory: plain, branch: 'main' }, signal)).toMatchObject({ state: 'unusable', directory: plain })
    // A directory inside some other repository is not that base clone either, even though Git finds a history above it.
    const { clone } = await remoteAndClone()
    const nested = join(clone, 'nested')
    mkdirSync(nested)
    expect(await checkBaseClone(runner, { directory: nested, branch: 'main' }, signal)).toMatchObject({ state: 'unusable' })
    expect(unusableBaseMessage(plain, 'main', 'there is no repository')).toContain(`(${BASE_CLONE_UNUSABLE})`)
    expect(unusableBaseMessage(plain, 'main', 'there is no repository')).toContain('executor.baseClone')
  })
  it('counts how far behind the base is, and says so with the setting names', async () => {
    const { remote, clone } = await remoteAndClone()
    const tip = await advanceRemote(remote)
    await git(clone, ['fetch', '-q', 'origin'])
    expect(await checkBaseClone(runner, { directory: clone, branch: 'main' }, signal)).toMatchObject({ state: 'stale', behind: 1 })
    // Two commits behind counts two.
    const ahead = await advanceRemote(remote)
    await git(clone, ['fetch', '-q', 'origin'])
    const check = await checkBaseClone(runner, { directory: clone, branch: 'main' }, signal)
    expect(check).toMatchObject({ state: 'stale', behind: 2, remote: ahead })
    const message = staleBaseMessage(check as Extract<typeof check, { state: 'stale' }>, clone)
    expect(message).toContain('2 commits behind its remote')
    expect(message).toContain('executor.baseClone')
    expect(message).toContain('branch main')
    expect(message).toContain(`(${WORKSPACE_BASE_STALE})`)
    expect(tip).not.toBe(ahead)
  })
  it('says once, in words, what a deployment loses when it leaves the guard off', () => {
    expect(STALE_BASE_GUARD_INACTIVE).toContain('stale-base guard is inactive')
    expect(STALE_BASE_GUARD_INACTIVE).toContain('executor.baseClone')
    expect(STALE_BASE_GUARD_INACTIVE).toContain('executor.baseBranch')
    expect(STALE_BASE_GUARD_INACTIVE).toContain(WORKSPACE_BASE_STALE)
  })
  it('names the reason and the refresh that makes the Ticket preparable again', async () => {
    const { remote, clone } = await remoteAndClone()
    await advanceRemote(remote)
    await git(clone, ['fetch', '-q', 'origin'])
    const check = await checkBaseClone(runner, { directory: clone, branch: 'main' }, signal)
    expect(check.state).toBe('stale')
    const message = staleBaseMessage(check as Extract<typeof check, { state: 'stale' }>, clone)
    expect(WORKSPACE_BASE_STALE).toBe('workspace_base_stale')
    expect(message).toContain(`(${WORKSPACE_BASE_STALE})`)
    expect(message).toContain(`git -C ${clone} fetch --prune origin main`)
    expect(message).toContain(`git -C ${clone} merge --ff-only origin/main`)
    // The refresh the message names makes the same base current.
    await git(clone, ['merge', '-q', '--ff-only', 'origin/main'])
    expect(await checkBaseClone(runner, { directory: clone, branch: 'main' }, signal)).toEqual({ state: 'current' })
  })
})

/**
 * The summary of a dirty clone's paths (#406), which the launch refusal and `scripts/ops/refresh-base-clones.sh` both print: one
 * phrasing for the journal and the Ticket failure, drawn from what `git status --porcelain=v1 --untracked-files=no` returns.
 */
describe('changedPaths', () => {
  it('names up to three paths in the order Git prints them, and counts the rest', () => {
    expect(CHANGED_PATHS_SHOWN).toBe(3)
    // The host clone of 2027-01-02: four tracked files modified, three of them in a directory.
    expect(changedPaths([' M base.txt', ' M src/dsh.ts', ' M src/environment.ts', ' M src/runtime.ts']))
      .toBe('(base.txt, src/dsh.ts, src/environment.ts, \u2026 and 1 more)')
    expect(changedPaths([' M src/dsh.ts', ' M src/runtime.ts'])).toBe('(src/dsh.ts, src/runtime.ts)')
    expect(changedPaths(['A  one.txt', 'M  two.txt', ' D three.txt'])).toBe('(one.txt, two.txt, three.txt)')
    // Six changes: three named, three counted.
    expect(changedPaths([' M a', ' M b', ' M c', ' M d', ' M e', ' M f'])).toBe('(a, b, c, \u2026 and 3 more)')
  })
  it('says which of the two clean-looking trees it is, because "no tracked changes" alone would be untrue', () => {
    expect(changedPaths([])).toBe('(no tracked changes)')
    // A clone held back for nothing is not possible, but a reader still learns that only untracked paths are there (#399).
    expect(changedPaths(['?? .worktrees/some-ticket/notes.md'])).toBe('(untracked files only)')
  })
  it('names the file of a staged delete, the destination of a rename, and quotes a path Git would have quoted', () => {
    expect(changedPaths(['D  gone.txt', '?? scratch.txt'])).toBe('(gone.txt)')
    // The guard reads `git status -z --no-renames`, which reports a rename as its two paths; a list that still carries the
    // arrow of a non-`-z` entry names the destination, which is the path to look at.
    expect(changedPaths(['R  old.txt -> new.txt'])).toBe('(new.txt)')
    // `-z` leaves a path unquoted however it is spelt, and a line is quoted here exactly once, so a shell or a reader cannot be
    // led anywhere else by a quote or a backslash in a name.
    expect(changedPaths([' M src/we"ird.ts', ' M src/back\\slash.ts'])).toBe('("src/we"ird.ts", "src/back\\slash.ts")')
    // A path Git itself left in quotes is shown as Git wrote it, not quoted twice.
    expect(changedPaths([' M "src/we\\"ird.ts"'])).toBe('("src/we\\"ird.ts")')
    // An entry this cannot read is still named: an empty list would read as a clean tree.
    expect(changedPaths(['garbage'])).toBe('(garbage)')
  })
})

/** The executor settings a per-repository guard is resolved from; a settings test reads them through the schema, a unit test directly. */
const templateSettings = (baseCloneTemplate: string, baseCloneRoots: string[] = [], baseBranch = 'main') =>
  ({ baseClone: '', baseCloneTemplate, baseCloneRoots, baseBranch })

/** The GitHub Source a deployment's startup notice reads its watched repositories from, as the real registry reports it. */
const githubSource = (config: Record<string, unknown>) => ({ instance: () => ({ id: 'github', kind: 'github', enabled: true, config }) })

describe('resolving a base clone for a Ticket repository (#317)', () => {
  const settings = templateSettings('/home/me/src/{repo}')
  it('expands {repo} with the repository name, and never with its owner or a path fragment', () => {
    expect(baseCloneFor('agent-federation/dsh-plugins', settings)).toMatchObject({ kind: 'base', base: { directory: '/home/me/src/dsh-plugins', branch: 'main' }, repository: 'agent-federation/dsh-plugins', source: 'template' })
    // The same template names a different clone for every repository: that is the whole point of the template.
    expect(baseCloneFor('agent-federation/contract-builder', settings)).toMatchObject({ base: { directory: '/home/me/src/contract-builder' } })
    // A template may write the name more than once, and a name with dots or underscores is a name like any other.
    expect(baseCloneFor('acme/my.repo_v2', templateSettings('/srv/{repo}/work/{repo}'))).toMatchObject({ base: { directory: '/srv/my.repo_v2/work/my.repo_v2' } })
    // A name a directory may not be named is not a repository name a template can expand.
    for (const repository of ['acme/..', 'acme/.', 'acme/.git', 'acme/GIT', 'acme/a/../../b', '../acme/widgets', 'acme', '']) {
      expect(repositoryDirectoryName(repository), repository).toBeUndefined()
      expect(baseCloneFor(repository, settings), repository).toMatchObject({ miss: { reason: expect.stringMatching(/^(invalid|unlisted)$/) } })
    }
  })
  it('reads a Ticket repository only from a value that is owner/name, and reads nothing otherwise', () => {
    expect(repositoryOf({ DSH_SUPERAGENT_GITHUB_REPOSITORY: 'agent-federation/dsh-plugins' })).toBe('agent-federation/dsh-plugins')
    // A Ticket that did not start on a GitHub thread has the empty variable, and is not a repository.
    expect(repositoryOf({ DSH_SUPERAGENT_GITHUB_REPOSITORY: '' })).toBeUndefined()
    expect(repositoryOf({})).toBeUndefined()
    // A value that is not owner/name is not turned into a path: the ticket is unguarded rather than compared with a guess.
    expect(repositoryOf({ DSH_SUPERAGENT_GITHUB_REPOSITORY: '../../etc' })).toBeUndefined()
    expect(repositoryOf({ DSH_SUPERAGENT_GITHUB_REPOSITORY: 'owner/name/extra' })).toBeUndefined()
    expect(baseCloneFor(undefined, settings)).toMatchObject({ miss: { reason: 'unlisted' } })
  })
  it('covers no repository when nothing is configured, and says which setting to set', () => {
    const unset = templateSettings('')
    expect(baseCloneFor('acme/widgets', unset)).toEqual({ kind: 'miss', miss: { reason: 'unset', detail: expect.stringContaining('executor.baseCloneTemplate') } })
  })
  it('refuses a template whose expansion leaves every configured root, and one that is not absolute', () => {
    const rooted = templateSettings('/home/me/src/{repo}', ['/home/me/src'])
    expect(baseCloneFor('acme/widgets', rooted)).toMatchObject({ base: { directory: '/home/me/src/widgets' } })
    // A clone directory below the root is still inside it.
    expect(baseCloneFor('acme/widgets', templateSettings('/home/me/src/{repo}/clone', ['/home/me/src']))).toMatchObject({ base: { directory: '/home/me/src/widgets/clone' } })
    // The filesystem root contains everything, including paths far below it and paths under it that are not siblings.
    for (const roots of [['/'], ['/home/me/src', '/']]) {
      expect(baseCloneFor('acme/widgets', templateSettings('/home/me/src/{repo}', roots)), JSON.stringify(roots))
        .toMatchObject({ kind: 'base', base: { directory: '/home/me/src/widgets' } })
    }
    expect(baseCloneFor('acme/widgets', templateSettings('/{repo}', ['/'])), 'root template').toMatchObject({ kind: 'base', base: { directory: '/widgets' } })
    // A root is matched by path components: `/home/me/srcish` is not `/home/me/src`.
    const escaped = baseCloneFor('acme/widgets', templateSettings('/home/me/srcish/{repo}', ['/home/me/src']))
    expect(escaped).toMatchObject({ miss: { reason: 'invalid' } })
    expect(escaped.kind === 'miss' ? escaped.miss.detail : '').toContain('executor.baseCloneRoots')
    expect(baseCloneFor('acme/widgets', templateSettings('/home/me/../other/{repo}', ['/home/me/src']))).toMatchObject({ miss: { reason: 'invalid' } })
    // The schema refuses a relative template, so a hand-written settings file is the only way one gets this far.
    expect(baseCloneFor('acme/widgets', templateSettings('src/{repo}'))).toMatchObject({ miss: { reason: 'invalid' } })
    expect(() => SettingsSchema.parse({ executor: { baseCloneTemplate: `src/{repo}` } })).toThrow()
  })
  it('matches the single base clone only to its own repository, and reports every other repository as unguarded', () => {
    const single = { ...templateSettings('/home/me/src/widgets'), baseClone: '/home/me/src/widgets' }
    expect(baseCloneFor('acme/widgets', single)).toMatchObject({ base: { directory: '/home/me/src/widgets' }, source: 'baseClone' })
    // The clone belongs to the repository whose name closes its path: another repository, or none, is not guarded by it.
    expect(baseCloneFor('acme/gadgets', single)).toMatchObject({ miss: { reason: 'unlisted' } })
    expect(baseCloneFor(undefined, single)).toMatchObject({ miss: { reason: 'unlisted' } })
    expect(baseCloneFor('acme/widgets-v2', single)).toMatchObject({ miss: { reason: 'unlisted' } })
    // A base clone wins over a template, as the single clone every Ticket is prepared from.
    expect(baseCloneFor('acme/gadgets', { ...single, baseCloneTemplate: '/home/me/src/{repo}' })).toMatchObject({ miss: { reason: 'unlisted' } })
  })
  it('names the covered and uncovered repositories in the one startup notice, per repository as the template resolves them', () => {
    const notice = staleBaseGuardNotice({ settings: templateSettings('/home/me/src/{repo}', ['/home/me/src']), branch: 'main',
      watched: ['agent-federation/dsh-plugins', 'agent-federation/fer-poc'] })
    expect(notice).toContain('executor.baseCloneTemplate (/home/me/src/{repo})')
    expect(notice).toContain('below executor.baseCloneRoots (/home/me/src)')
    expect(notice).toContain('agent-federation/dsh-plugins (/home/me/src/dsh-plugins)')
    expect(notice).toContain('agent-federation/fer-poc (/home/me/src/fer-poc)')
    // Any other repository is stated to be uncovered, not left to implication: the enumeration is the list of what is covered.
    expect(notice).toContain('Every other repository is not covered')
    expect(notice).toContain('refs/remotes/origin/main')
    expect(notice).toContain(WORKSPACE_BASE_STALE)
  })
  it('says what a template covers when the source names no repository, instead of that nothing is', () => {
    // The deployment of #326: organization mode with an empty allow-list, and a template that names a clone for any repository.
    const settings = templateSettings('/home/me/src/{repo}', ['/home/me/src'])
    const notice = staleBaseGuardNotice({ settings, branch: 'main', watched: [] })
    // The two false sentences the notice used to print in exactly the configuration that covers everything.
    expect(notice).not.toContain('Covered: no repository')
    expect(notice).not.toContain('is not covered')
    expect(notice).toContain('executor.baseCloneTemplate (/home/me/src/{repo})')
    expect(notice).toContain('below executor.baseCloneRoots (/home/me/src)')
    // It states the template's coverage: one clone per repository a Ticket names, guarded while that clone exists.
    expect(notice).toContain('Covered: every repository a Ticket names')
    expect(notice).toContain('through the clone the template names for its name, and only while that clone is a Git repository')
    expect(notice).toContain(`refused with ${BASE_CLONE_UNUSABLE}`)
    expect(notice).toContain('refs/remotes/origin/main')
    expect(notice).toContain(WORKSPACE_BASE_STALE)
    // With no roots the same sentence holds, without a root list it does not have.
    const unbounded = staleBaseGuardNotice({ settings: templateSettings('/home/me/src/{repo}'), branch: 'main', watched: [] })
    expect(unbounded).not.toContain('no repository')
    expect(unbounded).not.toContain('baseCloneRoots')
    expect(unbounded).toContain('Covered: every repository')
    // The notice describes what baseCloneFor does: each repository it expands the template for gets its own clone.
    expect(baseCloneFor('acme/widgets', settings)).toMatchObject({ kind: 'base', base: { directory: '/home/me/src/widgets' } })
    expect(baseCloneFor('agent-federation/dsh-superagent-prototype', settings)).toMatchObject({ kind: 'base', base: { directory: '/home/me/src/dsh-superagent-prototype' } })
  })
  it('keeps the enumeration when a template is set and the source does name repositories', () => {
    // The roots are listed once in the leading sentence: naming them again in "not guarded" would repeat them.
    const notice = staleBaseGuardNotice({ settings: templateSettings('/home/me/src/{repo}', ['/home/me/src']), branch: 'main',
      watched: ['acme/widgets', 'acme/gadgets'] })
    expect(notice.indexOf('executor.baseCloneRoots')).toBe(notice.lastIndexOf('executor.baseCloneRoots'))
    expect(notice).toContain('Covered: acme/widgets (/home/me/src/widgets); acme/gadgets (/home/me/src/gadgets).')
    expect(notice).toContain('Every other repository is not covered')
    // A named repository the template cannot expand keeps its own reason rather than being omitted from the list.
    const escaped = staleBaseGuardNotice({ settings: templateSettings('/home/me/src/{repo}', ['/home/me/other']), branch: 'main', watched: ['acme/widgets'] })
    expect(escaped).toContain('acme/widgets (not guarded: executor.baseCloneTemplate expands to /home/me/src/widgets for acme/widgets')
  })
  it('keeps the single base clone\'s wording, which covers only its own repository', () => {
    const single = staleBaseGuardNotice({ settings: { ...templateSettings(''), baseClone: '/home/me/src/widgets' }, branch: 'main',
      watched: ['acme/widgets', 'acme/other'] })
    expect(single).toContain('executor.baseClone (/home/me/src/widgets)')
    expect(single).toContain('Covered: acme/widgets (/home/me/src/widgets)')
    expect(single).toContain('acme/other (not guarded: executor.baseClone is not the clone of acme/other)')
    expect(single).toContain('A Ticket in a repository this guard does not name is prepared exactly as the prepare command says.')
    // No clone named at all: the fallback is still the honest one there, because no template covers anything.
    expect(staleBaseGuardNotice({ settings: templateSettings(''), branch: 'main', watched: [] }))
      .toContain('Covered: no repository (the deployment has not named one yet)')
  })
  it('names the setting baseCloneFor uses when both a single clone and a template are set', () => {
    // Migrating from one clone to a template leaves both set: baseCloneFor prefers baseClone and ignores the template then, so
    // the notice must name the setting in effect rather than describe per-repository coverage it does not give.
    const both = { baseClone: '/home/me/src/widgets', baseCloneTemplate: '/home/me/src/{repo}', baseCloneRoots: ['/home/me/src'], baseBranch: 'main' }
    expect(baseCloneFor('acme/gadgets', both)).toMatchObject({ miss: { reason: 'unlisted' } })
    const named = staleBaseGuardNotice({ settings: both, branch: 'main', watched: ['acme/widgets', 'acme/gadgets'] })
    expect(named).toContain('names the base clone executor.baseClone (/home/me/src/widgets), the clone that belongs to one repository')
    // The single clone guards its own repository only, which the same sentence says two clauses later: never "every" Ticket.
    expect(named).not.toContain('every Ticket')
    expect(named).not.toContain('executor.baseCloneTemplate')
    expect(named).toContain('acme/widgets (/home/me/src/widgets)')
    expect(named).toContain('acme/gadgets (not guarded: executor.baseClone is not the clone of acme/gadgets)')
    expect(named).toContain('A Ticket in a repository this guard does not name is prepared exactly as the prepare command says.')
    // An empty list with both set covers nothing, as the single clone covers only its own repository.
    const empty = staleBaseGuardNotice({ settings: both, branch: 'main', watched: [] })
    expect(empty).toContain('names the base clone executor.baseClone (/home/me/src/widgets)')
    expect(empty).not.toContain('executor.baseCloneTemplate')
    expect(empty).toContain('Covered: no repository (the deployment has not named one yet)')
  })
  it('says that a template it cannot expand is a configuration error, with the reason and the setting', () => {
    const choice = baseCloneFor('acme/.git', templateSettings('/home/me/src/{repo}'))
    expect(choice).toMatchObject({ miss: { reason: 'invalid' } })
    const message = unresolvableBaseMessage(choice.kind === 'miss' ? choice.miss.detail : '', 'main')
    expect(message).toContain(`(${BASE_CLONE_UNUSABLE})`)
    expect(message).toContain('executor.baseCloneTemplate')
    expect(message).toContain('executor.baseBranch is main')
  })
})

describe('the guard a Ticket launches under names that Ticket\'s repository', () => {
  /** A base clone at `directory` (`~/src/<name>`) whose checkout is behind its own remote, and the environment of a Clone. */
  async function cloneAt(name: string): Promise<{ clone: string; remote: string }> {
    const remote = join(root, `remote-${name}.git`)
    const seed = join(root, `seed-${name}`)
    mkdirSync(seed)
    await git(root, ['init', '-q', '--bare', '-b', 'main', remote])
    await git(seed, ['init', '-q', '-b', 'main'])
    writeFileSync(join(seed, 'README.md'), `${name}\n`)
    await git(seed, ['add', '.'])
    await git(seed, ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-qm', 'one'])
    await git(seed, ['remote', 'add', 'origin', remote])
    await git(seed, ['push', '-q', 'origin', 'main'])
    const clone = join(root, 'src', name)
    mkdirSync(join(root, 'src'), { recursive: true })
    await git(root, ['clone', '-q', remote, clone])
    return { clone, remote }
  }
  /** The rejection a preparation produced, or a failure when it produced none. */
  const rejection = async (run: Promise<void>): Promise<{ name?: string; message: string }> => {
    try { await run } catch (error) { return error as { name?: string; message: string } }
    throw new Error('the preparation was not refused')
  }
  /** The executor settings of this deployment: a template over `root/src`, no prepare command, so the guard is all that runs. */
  const template = () => ({ executor: { baseClone: '', baseCloneTemplate: `${join(root, 'src')}/{repo}`, baseCloneRoots: [join(root, 'src')] }, prepare: '' })
  it('refuses a Ticket in repository A for A\'s stale clone, and names that path, that branch and the commits behind', async () => {
    const a = await cloneAt('widgets')
    const tip = await advanceRemote(a.remote)
    await git(a.clone, ['fetch', '-q', 'origin'])
    const behind = await head(a.clone)
    const lines: string[] = []
    const ticket = { ...testTicket('t-a', join(root, 'state', 'work', 't-a')),
      execution: { name: 't-a', directory: join(root, 'state', 'work', 't-a'), assignment: 'x' } }
    environment.current = { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets' }
    const error = await rejection(prepareDirectory(executorWith(lines, '', 'main', template()), ticket, environment.current))
    expect(error.name).toBe('StaleBaseError')
    expect(error.message).toContain(WORKSPACE_BASE_STALE)
    expect(error.message).toContain(a.clone)
    expect(error.message).toContain('branch main')
    expect(error.message).toContain('1 commit behind')
    expect(error.message).toContain(tip)
    expect(error.message).toContain(`git -C ${a.clone} fetch --prune origin main`)
    expect(behind).not.toBe(tip)
    // The refusal kept nothing: the Ticket directory is not left behind for a retry to treat as prepared.
    expect(existsSync(ticket.execution.directory)).toBe(false)
  })
  it("names the tracked files a Worker left in a stale clone, in the launch refusal and in the guard's own reading (#406)", async () => {
    const a = await cloneAt('widgets')
    // The host clone of 2027-01-02, in miniature: behind its remote because the refresh skipped it, and dirty because a Worker
    // wrote three files into it. The files are tracked in the clone's own history first, and pushed, so they are tracked edits
    // and the clone is behind rather than ahead of its remote.
    for (const path of ['base.txt', 'runtime.ts', 'dsh.ts']) writeFileSync(join(a.clone, path), 'base\n')
    await git(a.clone, ['add', '.'])
    await git(a.clone, ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-qm', 'tracked'])
    await git(a.clone, ['push', '-q', 'origin', 'main'])
    await advanceRemote(a.remote)
    await git(a.clone, ['fetch', '-q', 'origin'])
    // The Worker's writes are the hypothesis this test is about: a guard that read a clean tree would pass without them.
    for (const path of ['base.txt', 'runtime.ts', 'dsh.ts']) writeFileSync(join(a.clone, path), 'draft\n')
    expect((await git(a.clone, ['status', '--porcelain=v1', '--untracked-files=no'])).stdout.trim().split('\n')).toHaveLength(3)
    const behind = await head(a.clone)
    const check = await checkBaseClone(runner, { directory: a.clone, branch: 'main' }, signal)
    expect(check).toMatchObject({ state: 'stale', changed: [' M base.txt', ' M dsh.ts', ' M runtime.ts'] })
    const ticket = { ...testTicket('t-dirty', join(root, 'state', 'work', 't-dirty')),
      execution: { name: 't-dirty', directory: join(root, 'state', 'work', 't-dirty'), assignment: 'x' } }
    environment.current = { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets' }
    const error = await rejection(prepareDirectory(executorWith([], '', 'main', template()), ticket, environment.current))
    expect(error.name).toBe('StaleBaseError')
    // The failure tells its reader what to clean, in the words the journal line of refresh-base-clones.sh uses.
    expect(error.message).toContain(WORKSPACE_BASE_STALE)
    expect(error.message).toContain('Its working tree carries tracked changes (base.txt, dsh.ts, runtime.ts)')
    expect(error.message).toContain(`git -C ${a.clone} status`)
    expect(error.message).toContain(`git -C ${a.clone} checkout -- <path>`)
    expect(error.message).toContain(`git -C ${a.clone} merge --ff-only origin/main`)
    // Nothing was prepared from it, and the edits are still where the Worker left them: the guard reads, never cleans.
    expect(existsSync(ticket.execution.directory)).toBe(false)
    expect(readFileSync(join(a.clone, 'dsh.ts'), 'utf8')).toBe('draft\n')
    expect(await head(a.clone)).toBe(behind)
  })
  it('says a clean stale clone carries no tracked changes, rather than leaving the question open', async () => {
    const a = await cloneAt('widgets')
    await advanceRemote(a.remote)
    await git(a.clone, ['fetch', '-q', 'origin'])
    // An untracked path is not a tracked change (#399), and the guard reads none: the refusal then says so rather than
    // leaving the operator to wonder whether anything was read at all.
    mkdirSync(join(a.clone, '.worktrees', 'some-ticket'), { recursive: true })
    writeFileSync(join(a.clone, '.worktrees', 'some-ticket', 'notes.md'), 'left behind\n')
    const check = await checkBaseClone(runner, { directory: a.clone, branch: 'main' }, signal)
    expect(check).toMatchObject({ state: 'stale', changed: [] })
    const ticket = { ...testTicket('t-clean', join(root, 'state', 'work', 't-clean')),
      execution: { name: 't-clean', directory: join(root, 'state', 'work', 't-clean'), assignment: 'x' } }
    environment.current = { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets' }
    const error = await rejection(prepareDirectory(executorWith([], '', 'main', template()), ticket, environment.current))
    expect(error.message).toContain('Its working tree carries no tracked changes (no tracked changes).')
    expect(error.message).toContain(WORKSPACE_BASE_STALE)
  })
  it('refuses a Ticket for a clone that is ahead of its remote, names the branch and the commit, and never prepares from it (#339)', async () => {
    const a = await cloneAt('widgets')
    // The clone is on the base branch with one commit of its own: exactly the state #339 found in a deployment's clone.
    const reference = await head(a.clone)
    writeFileSync(join(a.clone, 'unlanded.txt'), 'wip\n')
    await git(a.clone, ['add', '.'])
    await git(a.clone, ['-c', 'user.name=Worker', '-c', 'user.email=worker@example.com', 'commit', '-qm', 'unlanded'])
    const local = await head(a.clone)
    // The prepare command is the documented worktree command, so a guard that let this through would prepare a workspace
    // whose history starts at the worker's commit rather than at the base branch.
    const ticket = { ...testTicket('t-ahead', join(root, 'state', 'work', 't-ahead')),
      execution: { name: 't-ahead', directory: join(root, 'state', 'work', 't-ahead'), assignment: 'x' } }
    environment.current = { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets' }
    const error = await rejection(prepareDirectory(executorWith([], '', 'main', template()), ticket, environment.current))
    expect(error.name).toBe('StaleBaseError')
    expect(error.message).toContain(BASE_NOT_REFERENCE)
    expect(error.message).not.toContain(WORKSPACE_BASE_STALE)
    expect(error.message).toContain(a.clone)
    expect(error.message).toContain('is on branch main')
    expect(error.message).toContain(local)
    expect(error.message).toContain(reference)
    expect(error.message).toContain(`git -C ${a.clone} checkout main`)
    // Nothing was prepared: the workspace directory does not exist, and no worktree was added to the clone.
    expect(existsSync(ticket.execution.directory)).toBe(false)
    expect((await git(a.clone, ['worktree', 'list'])).stdout.trim().split('\n')).toHaveLength(1)
  })
  it('never compares a Ticket in repository A with repository B\'s clone, even when B is the stale one', async () => {
    const a = await cloneAt('widgets')
    const b = await cloneAt('gadgets')
    // B's clone is behind its remote and A's is current: a guard that read one clone would refuse A for B's base.
    await advanceRemote(b.remote)
    await git(b.clone, ['fetch', '-q', 'origin'])
    const exec = executorWith([], '', 'main', template())
    // A is prepared normally, with no clone of B consulted.
    environment.current = { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets' }
    await prepareDirectory(exec, { ...testTicket('t-a2', join(root, 'state', 'work', 't-a2')),
      execution: { name: 't-a2', directory: join(root, 'state', 'work', 't-a2'), assignment: 'x' } }, environment.current)
    expect(existsSync(join(root, 'state', 'work', 't-a2'))).toBe(true)
    // B is refused, and the message names B's clone, never A's.
    environment.current = { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/gadgets' }
    const error = await rejection(prepareDirectory(exec, { ...testTicket('t-b', join(root, 'state', 'work', 't-b')),
      execution: { name: 't-b', directory: join(root, 'state', 'work', 't-b'), assignment: 'x' } }, environment.current))
    expect(error.message).toContain(b.clone)
    expect(error.message).not.toContain(a.clone)
  })
  it('prepares a Ticket whose repository has no configured clone exactly as before the guard existed', async () => {
    const b = await cloneAt('gadgets')
    await advanceRemote(b.remote)
    await git(b.clone, ['fetch', '-q', 'origin'])
    const lines: string[] = []
    // A single clone for another repository, and a Ticket in B: unguarded, so B's stale clone is never read.
    const exec = executorWith(lines, b.clone, 'main', { prepare: '', executor: { baseCloneTemplate: '' } })
    const ticket = { ...testTicket('t-c', join(root, 'state', 'work', 't-c')), execution: { name: 't-c', directory: join(root, 'state', 'work', 't-c'), assignment: 'x' } }
    environment.current = { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/elsewhere' }
    await prepareDirectory(exec, ticket, environment.current)
    expect(existsSync(ticket.execution.directory)).toBe(true)
    // A Ticket with no repository at all is unguarded too: nothing in the template can name a clone for it.
    const nonGithub = { ...testTicket('t-d', join(root, 'state', 'work', 't-d')), execution: { name: 't-d', directory: join(root, 'state', 'work', 't-d'), assignment: 'x' } }
    environment.current = { DSH_SUPERAGENT_GITHUB_REPOSITORY: '' }
    await prepareDirectory(executorWith([], '', 'main', template()), nonGithub, environment.current)
    expect(existsSync(nonGithub.execution.directory)).toBe(true)
  })
  it('refuses a template that cannot name a clone for the Ticket repository rather than comparing it with a guess', async () => {
    const outside = await cloneAt('widgets')
    // A root that does not contain the expansion is a configuration error, with its own reason.
    const exec = executorWith([], '', 'main', { executor: { baseCloneTemplate: `${join(root, 'src')}/{repo}`, baseCloneRoots: [join(root, 'elsewhere')] }, prepare: '' })
    const ticket = { ...testTicket('t-e', join(root, 'state', 'work', 't-e')), execution: { name: 't-e', directory: join(root, 'state', 'work', 't-e'), assignment: 'x' } }
    environment.current = { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets' }
    const error = await rejection(prepareDirectory(exec, ticket, environment.current))
    expect(error.name).toBe('StaleBaseError')
    expect(error.message).toContain(BASE_CLONE_UNUSABLE)
    expect(error.message).toContain('executor.baseCloneRoots')
    expect(error.message).not.toContain(String(outside.remote))
  })
  it('reports a clone the template names that is not a repository, naming the template as the setting to fix', async () => {
    console.log('PROBE-ABSENT', JSON.stringify(process.env.PATH), existsSync(join(root, 'src')), (() => { try { return require('node:child_process').execFileSync('which', ['git'], { env: gitEnv(), encoding: 'utf8' }) } catch (e) { return String(e) } })())
    const exec = executorWith([], '', 'main', template())
    const ticket = { ...testTicket('t-f', join(root, 'state', 'work', 't-f')), execution: { name: 't-f', directory: join(root, 'state', 'work', 't-f'), assignment: 'x' } }
    environment.current = { DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/absent' }
    const error = await rejection(prepareDirectory(exec, ticket, environment.current))
    expect(error.message).toContain(BASE_CLONE_UNUSABLE)
    expect(error.message).toContain(`there is no directory at ${join(root, 'src', 'absent')}`)
    expect(error.message).toContain('executor.baseCloneTemplate')
  })
  it('logs a startup notice that names the template\'s coverage when the source names no repository', async () => {
    const lines: string[] = []
    // Organization mode with an empty allow-list, as the deployment of #326 runs: the template covers every repository.
    await executorWith(lines, '', 'main', { ...template(), sources: githubSource({ repository: '', organization: 'acme', repositories: [] }) }).resume()
    const guard = lines.filter(line => line.includes('stale-base guard'))
    expect(guard).toHaveLength(1)
    expect(guard[0]).not.toContain('no repository')
    expect(guard[0]).not.toContain('is not covered')
    expect(guard[0]).toContain(`executor.baseCloneTemplate (${join(root, 'src', '{repo}')}) below executor.baseCloneRoots (${join(root, 'src')})`)
    expect(guard[0]).toContain('Covered: every repository')
  })
  it('logs one startup notice naming which watched repositories the guard covers', async () => {
    const lines: string[] = []
    await executorWith(lines, '', 'main', { ...template(),
      sources: githubSource({ repository: '', organization: 'acme', repositories: [{ repository: 'acme/widgets' }, { repository: 'acme/gadgets' }],
        excludedRepositories: [{ repository: 'acme/widgets' }] }) }).resume()
    const guard = lines.filter(line => line.includes('stale-base guard'))
    expect(guard).toHaveLength(1)
    // The allow-list minus the deny-list is what the Source reads, and the notice names it with its clone.
    expect(guard[0]).toContain('acme/gadgets')
    expect(guard[0]).not.toContain('acme/widgets')
    expect(guard[0]).toContain(join(root, 'src', 'gadgets'))
    expect(guard[0]).not.toContain('is inactive')
    // In repository mode the single watched repository is what the notice names.
    const single: string[] = []
    await executorWith(single, '', 'main', { ...template(), sources: githubSource({ repository: 'acme/widgets' }) }).resume()
    expect(single.filter(line => line.includes('stale-base guard'))).toHaveLength(1)
    expect(single[0]).toContain('acme/widgets')
  })
})

/**
 * A base clone whose own Git configuration the Executor can or cannot read before it prepares (#390): the refusal when the
 * file cannot be read at all. The reading replaces the executor's subprocess, so it is kept apart from the guard's own tests.
 */
describe('the base clone\'s own Git configuration, repaired before preparing (#390)', () => {
  /** A base clone at `root/src/<name>` with one commit on `main`, and the remote it was cloned from. */
  const cloneAt = async (name: string): Promise<{ clone: string; remote: string }> => {
    const remote = join(root, `remote-${name}.git`), seed = join(root, `seed-${name}`), clone = join(root, 'src', name)
    mkdirSync(seed)
    await git(root, ['init', '-q', '--bare', '-b', 'main', remote])
    await git(seed, ['init', '-q', '-b', 'main'])
    writeFileSync(join(seed, 'README.md'), `${name}\n`)
    await git(seed, ['add', '.'])
    await git(seed, ['-c', 'user.name=Seed', '-c', 'user.email=seed@example.com', 'commit', '-qm', 'one'])
    await git(seed, ['remote', 'add', 'origin', remote])
    await git(seed, ['push', '-q', 'origin', 'main'])
    mkdirSync(join(root, 'src'), { recursive: true })
    await git(root, ['clone', '-q', remote, clone])
    return { clone, remote }
  }
  /** The rejection a preparation produced, or a failure when it produced none. */
  const rejection = async (run: Promise<void>): Promise<{ name?: string; message: string }> => {
    try { await run } catch (error) { return error as { name?: string; message: string } }
    throw new Error('the preparation was not refused')
  }
  /**
   * A base clone in a repository named `bases/<name>` and the executor's prepare environment for its Ticket, as the launcher
   * hands one to `prepareDirectory`: the workspace directory the Ticket names, and its name for the branch. The clone is named
   * by a template over `root/bases`, and the workspace root is this fixture's, so the prepare command adds the worktree under
   * `state/work` rather than inside the clone.
   */
  const baseAbove = async (name: string, ticket: ReturnType<typeof testTicket>): Promise<{ clone: string; settings: Record<string, unknown>; env: Record<string, string> }> => {
    const { clone } = await cloneAt(name)
    return { clone, settings: { prepare: `git -C ${clone} worktree add "$DSH_SUPERAGENT_DIR"`, executor: {
      // The base clone and the workspace are both under `baseCloneRoots`, so the guard covers them and the prepare command adds
      // the worktree under `state/work`, beside the clone rather than inside it.
      baseCloneTemplate: `${join(root, 'src')}/{repo}`, baseCloneRoots: [join(root, 'src'), join(root, 'state')], directory: join(root, 'state', 'work') } },
      env: { DSH_SUPERAGENT_GITHUB_REPOSITORY: `acme/${name}`, DSH_SUPERAGENT_DIR: ticket.execution!.directory,
        DSH_SUPERAGENT_NAME: ticket.execution!.name! } }
  }

  it('removes the credential and extraheader keys a turn left in the base clone, names them, and prepares from it (#390)', async () => {
    const first = { ...testTicket('t-repair', join(root, 'state', 'work', 't-repair')),
      execution: { name: 't-repair', directory: join(root, 'state', 'work', 't-repair'), assignment: 'x' } }
    const { clone, settings, env } = await baseAbove('widgets', first)
    // What a turn in a linked worktree did on 2027-01-02: `git config --local` writes the base clone's shared config.
    await git(clone, ['config', '--local', 'credential.helper', '!echo nope'])
    await git(clone, ['config', '--local', 'http.https://github.com/.extraheader', 'AUTHORIZATION: basic x'])
    const lines: string[] = []
    environment.current = { ...env }
    const exec = () => executorWith(lines, clone, 'main', settings)
    await prepareDirectory(exec(), first, environment.current)
    // The clone is repaired: neither key is left in its own config, and every setting that was not one of them stays.
    const localConfig = readFileSync(join(clone, '.git', 'config'), 'utf8')
    expect(localConfig).not.toContain('credential')
    expect(localConfig).not.toContain('extraheader')
    expect(localConfig).toMatch(/\[remote "origin"\]\n\turl = /)
    // The workspace in the clone was added, and inherits the repaired config rather than the poisoned one.
    expect((await git(clone, ['worktree', 'list'])).stdout).toContain(first.execution.directory)
    expect(existsSync(join(first.execution.directory, '.git'))).toBe(true)
    // The workspace's git reads the removed key as unset, so it falls through to whatever the deployment's own configuration
    // gives it — never the turn's value. It may give none at all (`--get-all` then exits 1), which is not a failure here.
    const helper = await git(first.execution.directory, ['config', '--get-all', 'credential.helper']).catch((error: { stdout?: string }) => error)
    expect('stdout' in helper ? helper.stdout : '').not.toContain('!echo nope')
    // One line per key removed, naming the clone's config file and the key, never the value.
    expect(lines.filter(line => line.includes('Removed credential.helper from'))).toHaveLength(1)
    expect(lines.find(line => line.includes('Removed credential.helper from'))).toContain(join(clone, '.git', 'config'))
    expect(lines.filter(line => line.includes('Removed http.https://github.com/.extraheader from'))).toHaveLength(1)
    expect(lines.join('\n')).not.toContain('!echo nope')
    expect(lines.join('\n')).not.toContain('AUTHORIZATION')
    // The same clone prepares again: the repair is idempotent, and a clean clone says nothing about it.
    lines.length = 0
    const again = { ...testTicket('t-clean', join(root, 'state', 'work', 't-clean')),
      execution: { name: 't-clean', directory: join(root, 'state', 'work', 't-clean'), assignment: 'x' } }
    environment.current = { ...env, DSH_SUPERAGENT_DIR: again.execution.directory, DSH_SUPERAGENT_NAME: again.execution.name }
    await prepareDirectory(exec(), again, environment.current)
    expect((await git(clone, ['worktree', 'list'])).stdout).toContain(again.execution.directory)
    expect(existsSync(join(again.execution.directory, '.git'))).toBe(true)
    expect(lines.filter(line => line.includes('Removed '))).toHaveLength(0)
  })
  it('refuses a base clone whose own config cannot be read, with the file named, rather than preparing from it', async () => {
    const ticket = { ...testTicket('t-sealed', join(root, 'state', 'work', 't-sealed')),
      execution: { name: 't-sealed', directory: join(root, 'state', 'work', 't-sealed'), assignment: 'x' } }
    const { clone, settings, env } = await baseAbove('widgets', ticket)
    await git(clone, ['config', '--local', 'credential.helper', '!echo nope'])
    environment.current = env
    // Every command runs as usual, except the one that lists the config: it reports a record without the key it sets, so the
    // clone is a usable base whose own configuration cannot be read as scopes and keys.
    const reading = { spawn: (request: Parameters<SubprocessRuntime['spawn']>[0]) => request.argv.slice(0, 3).join(' ') !== 'git --no-pager config' ? runner.spawn(request)
      : { done: Promise.resolve({ exitCode: 0, signal: null }),
        // The command's own order, not a guessed position: it runs as `git --no-pager config ...`.
        collected: { stdout: { readFrom: () => ({ text: `local\0file:${clone}/.git/config\0`, nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) } } } } as unknown as SubprocessRuntime
    const lines: string[] = []
    const executor = executorWith(lines, clone, 'main', settings)
    // Swapped for this reading only, and put back at once: a subprocess left behind would outlive the test that stubbed it.
    const host = executor as unknown as { host: { context: { subprocess: SubprocessRuntime } } }
    host.host.context.subprocess = reading
    const error = await rejection(prepareDirectory(executor, ticket, environment.current))
    host.host.context.subprocess = runner
    expect(error.name).toBe('StaleBaseError')
    expect(error.message).toContain(BASE_UNREPAIRABLE)
    expect(error.message).toContain(join(clone, '.git', 'config'))
    expect(error.message).not.toContain('!echo nope')
    // Nothing was prepared from a clone whose config could not be repaired.
    expect(existsSync(ticket.execution.directory)).toBe(false)
    // With a git that reads again, the same Ticket prepares: the clone is only refused while it cannot be repaired.
    await prepareDirectory(executorWith(lines, clone, 'main', settings), ticket, environment.current)
    expect((await git(clone, ['worktree', 'list'])).stdout).toContain(ticket.execution.directory)
    expect(existsSync(join(ticket.execution.directory, '.git'))).toBe(true)
  })
})
