import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrokerLayout } from '../src/sandbox/layout.ts'
import { SandboxCapacity } from '../src/sandbox/capacity.ts'
import { SandboxGit, SandboxGitError, directTestGate, probeScopeUnit, readScopeState, scopeActive, scopeCommand, scopeStop, waitForScopeGone, type CredentialProbe, directoryBytes, fetchRefsOf, isFileSizeLimitFailure, isHostCredentialFailure, mirrorFutureReserve, pushRefsOf, type GitGate, type SandboxGitGrant } from '../src/sandbox/git.ts'
import { HOST_PATH, hostGhConfigDir, hostGitEnvironment } from '../src/sandbox/environment.ts'
import { OperationRecords } from '../src/sandbox/records.ts'
import type { GateRunInput, GateRunResult, TerminationVerdict } from '../src/sandbox/gate.ts'
import { runRealGit, runWorkerGit } from '../src/sandbox/worker-cli.ts'
import { MAX_BUNDLE_BYTES } from '../src/sandbox/bundle.ts'
import { tempRoot } from './fixtures/tmp.ts'

// The real Git binary: the deployment installs a broker `git` shim earlier on PATH that would intercept push/fetch.
const GIT = ['/usr/bin/git', '/bin/git'].find(path => existsSync(path)) ?? 'g' + 'it'
const GIT_ENV = {
  ...process.env, GIT_AUTHOR_NAME: 'Worker', GIT_AUTHOR_EMAIL: 'worker@example.com',
  GIT_COMMITTER_NAME: 'Worker', GIT_COMMITTER_EMAIL: 'worker@example.com', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
}
const git = (cwd: string, args: string[]): string => execFileSync(GIT, args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
/** True when \`git <args>\` succeeds; a refusal inside a test is an expected outcome, not an error. */
const gitSucceeds = (cwd: string, args: string[]): boolean => spawnSync(GIT, args, { cwd, env: GIT_ENV }).status === 0
const tempDirs: string[] = []
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

/** A direct (non-systemd) gate for functional tests: runs real Git with the broker's sanitized env. */
class DirectGate implements GitGate {
  readonly calls: { argv: string[]; result: GateRunResult }[] = []
  constructor(private readonly options: { termination?: TerminationVerdict; fileSizeBlocks?: number } = {}) {}
  async runGit(input: GateRunInput): Promise<GateRunResult> {
    return new Promise((resolve, reject) => {
      // When configured, run Git under a real RLIMIT_FSIZE (512-byte blocks) to exercise the OS
      // SIGXFSZ/EFBIG path the C gate sets with setrlimit.
      // Like the real spawner: a stdin file becomes the child's stdin and its descriptor 7.
      const stdin = input.stdinFile === undefined ? 'ignore' : openSync(input.stdinFile, 'r')
      const stdio: ('ignore' | 'pipe' | number)[] = [stdin, 'pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', stdin]
      let child: ChildProcess
      try {
        child = this.options.fileSizeBlocks !== undefined
          ? spawn('/bin/sh', ['-c', 'trap \'\' XFSZ; ulimit -f "$1"; shift; exec "$@"', 'sh', String(this.options.fileSizeBlocks), input.gitPath, ...input.gitArgs],
            { cwd: input.cwd, env: input.env, stdio })
          : spawn(input.gitPath, input.gitArgs, { cwd: input.cwd, env: input.env, stdio })
        if (!child.stdout || !child.stderr) throw new Error('the test gate needs piped output')
      } finally {
        if (typeof stdin === 'number') closeSync(stdin)
      }
      let stdout = '', stderr = '', stdoutAborted = false, stdoutBytes = 0
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length
        if (stdoutAborted) return
        const text = chunk.toString('utf8')
        if (input.onStdout) {
          const keep = input.onStdout(text)
          if (keep === false) {
            stdoutAborted = true
            child.kill('SIGKILL')
            return
          }
        }
        if (stdout.length < (input.maxStdoutBytes ?? 1024 * 1024)) stdout += text
      })
      child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 1024 * 1024) stderr += chunk.toString('utf8') })
      child.on('error', reject)
      child.on('close', async (code) => {
        const result: GateRunResult = { code: code ?? 1, stdout, stderr, unit: input.unit, leaderPid: child.pid ?? 0,
          leaderStarttime: '1', cgroupPath: `/user.slice/user-1001.slice/user@1001.service/app.slice/${input.unit}`,
          stdoutAborted, stdoutBytes }
        try {
          await input.onVerified?.({ unit: input.unit, leaderPid: result.leaderPid, leaderStarttime: result.leaderStarttime,
            cgroupPath: result.cgroupPath })
        } catch (error) { reject(error); return }
        this.calls.push({ argv: input.gitArgs, result })
        resolve(result)
      })
    })
  }
  async confirmTermination(): Promise<TerminationVerdict> { return this.options.termination ?? { state: 'terminated' } }
  async killScope(): Promise<void> {}
}

interface Fixture {
  root: string
  remote: string
  work: string
  brokerFs: string
  layout: ReturnType<BrokerLayout['forAssignment']>
  records: OperationRecords
  capacity: SandboxCapacity
  gate: DirectGate
  make(over?: Partial<ConstructorParameters<typeof SandboxGit>[0]>): SandboxGit
  base: string
  head: string
}

function fixture(): Fixture {
  const root = tempRoot('sandbox-git-')
  tempDirs.push(root)
  const remote = join(root, 'remote.git')
  mkdirSync(remote)
  git(remote, ['init', '-q', '--bare', '-b', 'main'])
  const seed = join(root, 'seed')
  mkdirSync(seed)
  git(seed, ['init', '-q', '-b', 'main'])
  writeFileSync(join(seed, 'README.md'), 'seed\n')
  git(seed, ['add', '.'])
  git(seed, ['commit', '-qm', 'initial'])
  const base = git(seed, ['rev-parse', 'HEAD'])
  git(seed, ['remote', 'add', 'origin', remote])
  git(seed, ['push', '-q', 'origin', 'main'])
  // An un-granted branch that must never appear in the Assignment mirror.
  git(seed, ['checkout', '-qb', 'secret-branch'])
  writeFileSync(join(seed, 'secret.txt'), 'top secret\n')
  git(seed, ['add', '.'])
  git(seed, ['commit', '-qm', 'secret'])
  git(seed, ['push', '-q', 'origin', 'secret-branch'])
  git(seed, ['checkout', '-q', 'main'])
  const work = join(root, 'work')
  git(root, ['clone', '-q', remote, work])
  git(work, ['checkout', '-qb', 'agent/fix-1'])
  writeFileSync(join(work, 'fix.txt'), 'fix\n')
  git(work, ['add', '.'])
  git(work, ['commit', '-qm', 'fix'])
  const head = git(work, ['rev-parse', 'HEAD'])
  const brokerFs = join(root, 'broker-fs')
  mkdirSync(brokerFs, { mode: 0o700 })
  const layout = new BrokerLayout(brokerFs, join(root, 'run')).forAssignment('assignment-1')
  const records = new OperationRecords(join(brokerFs, 'operations'))
  const capacity = new SandboxCapacity({ memTotal: () => 8 * 1024 ** 3, memAvailable: () => 4 * 1024 ** 3, freeBytes: () => 100 * 1024 ** 3, mirrorFuture: () => 0 })
  const gate = new DirectGate()
  const grant: SandboxGitGrant = { ticketId: 'ticket-1', generation: 1, repository: 'owner/name', baseBranch: 'main', headBranch: 'agent/fix-1' }
  return { root, remote, work, brokerFs, layout, records, capacity, gate, base, head,
    make: over => new SandboxGit({ layout, brokerFs, grant, gitPath: GIT, execution: 'direct', gate, capacity, records, instanceId: 'instance-1',
      brokerPid: process.pid, brokerStarttime: '1', githubCli: '/bin/true', host: { hostHome: join(root, 'host-home') }, remoteUrl: remote, ...over }) }
}

function thinBundle(f: Fixture, file: string, ref = 'refs/heads/agent/fix-1'): string {
  git(f.work, ['bundle', 'create', file, ref, `^${f.base}`])
  return file
}
function fullBundle(f: Fixture, file: string, refs: string[]): string {
  git(f.work, ['bundle', 'create', file, ...refs])
  return file
}
async function pushBundle(sandbox: SandboxGit, opId: string, bundle: string, options: { dst?: string; lease?: { ref: string; expected: string } } = {}) {
  const dst = options.dst ?? 'refs/heads/agent/fix-1'
  const prepared = sandbox.preparePush(opId)
  writeFileSync(prepared.bundlePath, readFileSync(bundle))
  return sandbox.push(opId, { refspecs: [{ src: dst, dst }], ...options.lease ? { lease: options.lease } : {} })
}
async function expectRefusal(promise: Promise<unknown>, code: string) {
  try {
    await promise
    throw new Error(`expected refusal ${code}`)
  } catch (error) {
    expect(error).toBeInstanceOf(SandboxGitError)
    expect((error as SandboxGitError).code).toBe(code)
  }
}

describe('sandbox git fetch and push', () => {
  it('refuses a second concurrent operation for the same Assignment and releases the guard afterwards', async () => {
    const f = fixture()
    const originalRun = f.gate.runGit.bind(f.gate)
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    let holdFirst = true
    f.gate.runGit = async input => {
      if (holdFirst) {
        holdFirst = false
        entered()
        await held
      }
      return originalRun(input)
    }
    const git = f.make()
    const first = git.fetch()
    await started
    await expect(git.fetch()).rejects.toMatchObject({ code: 'resource_budget_exhausted' })
    release()
    await expect(first).resolves.toMatchObject({ code: 0 })
    await expect(git.fetch()).resolves.toMatchObject({ code: 0 })
  })

  it('fetches only granted refs into the per-Assignment mirror with one ls-remote and one fetch', async () => {
    const f = fixture()
    const sandbox = f.make()
    const calls: string[][] = []
    const result = await sandbox.fetch()
    calls.push(...f.gate.calls.map(call => call.argv))
    expect(calls.filter(argv => argv.includes('ls-remote'))).toHaveLength(1)
    expect(calls.filter(argv => argv.includes('fetch'))).toHaveLength(1)
    expect(calls.find(argv => argv.includes('ls-remote'))).toEqual(expect.arrayContaining(['refs/heads/main', 'refs/heads/agent/fix-1']))
    expect(result.code).toBe(0)
    const refs = git(f.layout.mirror, ['show-ref'])
    expect(refs).toContain(`${f.base} refs/heads/main`)
    expect(refs).not.toContain('secret-branch')
    expect(refs).not.toContain(f.head)
    expect(sandbox.mirrorBytes()).toBeGreaterThan(0)
    expect(existsSync(f.layout.mirror)).toBe(true)
    expect(f.records.scan().records).toEqual([])
    expect(f.capacity.activeOperations).toBe(0)
  })

  it('fetches an existing ticket branch too, and tolerates a missing one', async () => {
    const f = fixture()
    // Push the ticket branch to the remote, then refresh.
    git(f.work, ['push', '-q', 'origin', 'agent/fix-1'])
    const sandbox = f.make()
    await sandbox.fetch()
    const refs = git(f.layout.mirror, ['show-ref'])
    expect(refs).toContain(`${f.base} refs/heads/main`)
    expect(refs).toContain(`${f.head} refs/heads/agent/fix-1`)
    expect(refs).not.toContain('secret-branch')
  })

  it('imports a thin bundle using mirror alternates, pushes a new ticket branch, and cleans up', async () => {
    const f = fixture()
    const sandbox = f.make()
    await sandbox.fetch()
    const mirrorBefore = directoryBytes(f.layout.mirror)
    const bundle = thinBundle(f, join(f.root, 'push.bundle'))
    const result = await pushBundle(sandbox, 'push-1', bundle)
    expect(result.code).toBe(0)
    expect(git(f.remote, ['rev-parse', 'refs/heads/agent/fix-1'])).toBe(f.head)
    // The mirror was not modified by the import, and the new commit is not in it.
    expect(directoryBytes(f.layout.mirror)).toBe(mirrorBefore)
    expect(() => git(f.layout.mirror, ['cat-file', '-e', f.head])).toThrow()
    // Temp repository and bundle are gone; reservations are released; records removed.
    expect(existsSync(join(f.layout.tmp, 'push-1'))).toBe(false)
    expect(f.records.scan().records).toEqual([])
    expect(f.capacity.activeOperations).toBe(0)
    expect(f.capacity.activeChildren).toBe(0)
    // The final push contains neither `--force` nor a Worker-supplied URL.
    const pushCall = f.gate.calls.find(call => call.argv.includes('push'))!
    expect(pushCall.argv).not.toContain('--force')
    expect(pushCall.argv).not.toContain('-f')
    expect(pushCall.argv).toContain(f.remote)
  })

  it('passes the exact --force-with-lease to the final push and refuses a stale lease', async () => {
    const f = fixture()
    const sandbox = f.make()
    await sandbox.fetch()
    await pushBundle(sandbox, 'push-1', thinBundle(f, join(f.root, 'push1.bundle')))
    const old = git(f.remote, ['rev-parse', 'refs/heads/agent/fix-1'])
    writeFileSync(join(f.work, 'fix2.txt'), 'fix2\n')
    git(f.work, ['add', '.'])
    git(f.work, ['commit', '-qm', 'fix2'])
    const second = git(f.work, ['rev-parse', 'HEAD'])
    const bundle2 = thinBundle(f, join(f.root, 'push2.bundle'))
    const secondResult = await pushBundle(sandbox, 'push-2', bundle2, { lease: { ref: 'refs/heads/agent/fix-1', expected: old } })
    expect(secondResult.code).toBe(0)
    expect(git(f.remote, ['rev-parse', 'refs/heads/agent/fix-1'])).toBe(second)
    const leasePush = f.gate.calls.filter(call => call.argv.includes('push')).at(-1)!
    expect(leasePush.argv).toContain(`--force-with-lease=refs/heads/agent/fix-1:${old}`)
    expect(leasePush.argv).not.toContain('--force')
    // A stale lease is refused before the push; the remote stays at `second`.
    writeFileSync(join(f.work, 'fix3.txt'), 'fix3\n')
    git(f.work, ['add', '.'])
    git(f.work, ['commit', '-qm', 'fix3'])
    const bundle3 = thinBundle(f, join(f.root, 'push3.bundle'))
    await expectRefusal(pushBundle(sandbox, 'push-3', bundle3, { lease: { ref: 'refs/heads/agent/fix-1', expected: old } }), 'lease_mismatch')
    expect(git(f.remote, ['rev-parse', 'refs/heads/agent/fix-1'])).toBe(second)
    expect(existsSync(join(f.layout.tmp, 'push-3'))).toBe(false)
    expect(f.capacity.activeOperations).toBe(0)
    expect(f.records.scan().records).toEqual([])
  })

  it('returns a non-zero Git result for a rejected push and still cleans up', async () => {
    const f = fixture()
    const sandbox = f.make()
    await sandbox.fetch()
    await pushBundle(sandbox, 'push-1', thinBundle(f, join(f.root, 'push1.bundle')))
    // Build a non-fast-forward bundle from the base commit.
    git(f.work, ['checkout', '-q', '-B', 'agent/fix-1', f.base])
    writeFileSync(join(f.work, 'conflict.txt'), 'other\n')
    git(f.work, ['add', '.'])
    git(f.work, ['commit', '-qm', 'non-fast-forward'])
    const bundle = thinBundle(f, join(f.root, 'nff.bundle'))
    const result = await pushBundle(sandbox, 'push-nff', bundle)
    expect(result.code).not.toBe(0)
    expect(result.stderr).toMatch(/rejected|non-fast-forward|fetch first/i)
    expect(f.capacity.activeOperations).toBe(0)
    expect(f.records.scan().records).toEqual([])
    expect(existsSync(join(f.layout.tmp, 'push-nff'))).toBe(false)
  })

  it('refuses missing prerequisites, corrupt bundles, disallowed refs and tag refs', async () => {
    const f = fixture()
    const sandbox = f.make()
    await sandbox.fetch()
    // Missing prerequisite: a bundle based on a commit the mirror does not have.
    const unrelated = join(f.root, 'unrelated')
    mkdirSync(unrelated)
    git(unrelated, ['init', '-q', '-b', 'agent/fix-1'])
    writeFileSync(join(unrelated, 'a.txt'), 'a\n'); git(unrelated, ['add', '.']); git(unrelated, ['commit', '-qm', 'a'])
    const unrelatedA = git(unrelated, ['rev-parse', 'HEAD'])
    writeFileSync(join(unrelated, 'b.txt'), 'b\n'); git(unrelated, ['add', '.']); git(unrelated, ['commit', '-qm', 'b'])
    git(unrelated, ['bundle', 'create', join(f.root, 'missing.bundle'), 'refs/heads/agent/fix-1', `^${unrelatedA}`])
    await expectRefusal(pushBundle(sandbox, 'push-missing', join(f.root, 'missing.bundle')), 'bundle_missing_prerequisite')
    // Corrupt bundle.
    const corrupt = join(f.root, 'corrupt.bundle')
    writeFileSync(corrupt, 'this is not a bundle\n')
    await expectRefusal(pushBundle(sandbox, 'push-corrupt', corrupt), 'bundle_invalid')
    // Push to the base branch is not granted.
    await expectRefusal(pushBundle(sandbox, 'push-base', thinBundle(f, join(f.root, 'base.bundle')), { dst: 'refs/heads/main' }), 'ref_not_granted')
    // A tag ref inside the bundle is refused.
    git(f.work, ['tag', 'v1'])
    const tagBundle = fullBundle(f, join(f.root, 'tag.bundle'), ['refs/tags/v1'])
    await expectRefusal(pushBundle(sandbox, 'push-tag', tagBundle), 'bundle_ref_not_granted')
    // All refusals cleaned up.
    expect(f.records.scan().records).toEqual([])
    expect(f.capacity.activeOperations).toBe(0)
  })

  it('refuses a bundle whose pack header exceeds the test limit before importing anything', async () => {
    const f = fixture()
    const sandbox = f.make({ maxPackObjects: 5 })
    await sandbox.fetch()
    for (let index = 0; index < 7; index++) writeFileSync(join(f.work, `file-${index}.txt`), `content ${index}\n`)
    git(f.work, ['add', '.'])
    git(f.work, ['commit', '-qm', 'many objects'])
    const bundle = thinBundle(f, join(f.root, 'many.bundle'))
    const callsBefore = f.gate.calls.length
    await expectRefusal(pushBundle(sandbox, 'push-pack-limit', bundle), 'bundle_too_many_objects')
    // Refused from the pack header before any Git child ran.
    expect(f.gate.calls.length).toBe(callsBefore)
    expect(f.capacity.activeOperations).toBe(0)
    expect(f.records.scan().records).toEqual([])
    expect(existsSync(join(f.layout.tmp, 'push-pack-limit'))).toBe(false)
  })

  it('maps RLIMIT_FSIZE failures of bundle import to bundle_too_large with the EFBIG/SIGXFSZ cause', async () => {
    const f = fixture()
    writeFileSync(join(f.work, 'big.bin'), randomBytes(256 * 1024))
    git(f.work, ['add', '.'])
    git(f.work, ['commit', '-qm', 'big file'])
    const bundle = thinBundle(f, join(f.root, 'big.bundle'))
    expect(isFileSizeLimitFailure('error: index-pack died of signal 25')).toBe(true)
    expect(isFileSizeLimitFailure('fatal: unable to write loose object file: File too large')).toBe(true)
    expect(isFileSizeLimitFailure('fatal: pack is corrupted (SHA1 mismatch)')).toBe(false)
    const limitedGate = new DirectGate({ fileSizeBlocks: 64 })
    const sandbox = f.make({ gate: limitedGate })
    await sandbox.fetch()
    await expectRefusal(pushBundle(sandbox, 'push-efbig', bundle), 'bundle_too_large')
    expect(existsSync(join(f.remote, 'refs/heads/agent/fix-1'))).toBe(false)
    expect(f.capacity.activeOperations).toBe(0)
    expect(f.records.scan().records).toEqual([])
    expect(existsSync(join(f.layout.tmp, 'push-efbig'))).toBe(false)
  })

  it('maps RLIMIT_FSIZE failures of mirror fetch to mirror_too_large', async () => {
    const f = fixture()
    writeFileSync(join(f.work, 'big.bin'), randomBytes(256 * 1024))
    git(f.work, ['add', '.'])
    git(f.work, ['commit', '-qm', 'big file'])
    git(f.work, ['push', '-q', 'origin', 'HEAD:refs/heads/main'])
    const limitedGate = new DirectGate({ fileSizeBlocks: 64 })
    const sandbox = f.make({ gate: limitedGate })
    await expectRefusal(sandbox.fetch(), 'mirror_too_large')
    expect(existsSync(join(f.layout.mirror, 'HEAD'))).toBe(false)
    expect(f.capacity.activeOperations).toBe(0)
    expect(f.records.scan().records).toEqual([])
  })

  it('refuses a reachable object count over the test limit including trees and blobs', async () => {
    const f = fixture()
    const sandbox = f.make({ maxObjects: 5, maxPackObjects: 1000 })
    await sandbox.fetch()
    for (let index = 0; index < 7; index++) writeFileSync(join(f.work, `file-${index}.txt`), `content ${index}\n`)
    git(f.work, ['add', '.'])
    git(f.work, ['commit', '-qm', 'many objects'])
    const bundle = thinBundle(f, join(f.root, 'many.bundle'))
    await expectRefusal(pushBundle(sandbox, 'push-many', bundle), 'bundle_too_many_objects')
    expect(f.capacity.activeOperations).toBe(0)
    expect(f.records.scan().records).toEqual([])
    expect(existsSync(join(f.layout.tmp, 'push-many'))).toBe(false)
    expect(() => git(f.remote, ['cat-file', '-e', git(f.work, ['rev-parse', 'HEAD'])])).toThrow()
  })

  it('never runs hooks or config from a malicious Assignment directory', async () => {
    const f = fixture()
    const sandbox = f.make()
    await sandbox.fetch()
    const assignmentDirectory = join(f.root, 'assignment')
    mkdirSync(join(assignmentDirectory, '.git', 'hooks'), { recursive: true })
    const marker = join(f.root, 'hook-ran')
    writeFileSync(join(assignmentDirectory, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 })
    writeFileSync(join(assignmentDirectory, '.git', 'config'), `[core]\n\thooksPath = ${join(assignmentDirectory, '.git', 'hooks')}\n[credential]\n\thelper = !touch ${marker}\n`)
    const bundle = thinBundle(f, join(f.root, 'push.bundle'))
    const result = await pushBundle(sandbox, 'push-malicious', bundle)
    expect(result.code).toBe(0)
    expect(existsSync(marker)).toBe(false)
  })

  it('keeps temp data, record and disk reservation when scope termination is not confirmed during a push', async () => {
    const f = fixture()
    await f.make().fetch()
    const stuck = new DirectGate({ termination: { state: 'running', detail: 'a descendant is still alive' } })
    const sandbox = f.make({ gate: stuck, terminationDelayMs: 1 })
    const bundle = thinBundle(f, join(f.root, 'push-stuck.bundle'))
    await expectRefusal(pushBundle(sandbox, 'push-stuck', bundle), 'scope_not_terminated')
    const tempDirectory = join(f.layout.tmp, 'push-stuck')
    expect(existsSync(tempDirectory)).toBe(true)
    expect(f.capacity.activeOperations).toBe(1)
    expect(f.capacity.activeDiskBytes).toBe(384 * 1024 * 1024)
    expect(f.capacity.blockedReason).toMatch(/scope termination was not confirmed/)
    const record = f.records.get('push-stuck')!
    expect(record.state).toBe('quarantined')
    // The full gate identity was persisted before unlock.
    expect(record.unit).toBeDefined()
    expect(record.gatePid).toBeGreaterThan(0)
    expect(record.gateStarttime).toBe('1')
    expect(record.cgroupPath).toContain(record.unit!)
    // No new operation is admitted while degraded, and the remote branch was not created.
    expect(() => sandbox.preparePush('push-next')).toThrow()
    expect(git(f.remote, ['show-ref', '--heads'])).not.toContain('agent/fix-1')
  })

  it('keeps temp data, record and disk reservation when scope termination is not confirmed during a fetch', async () => {
    const f = fixture()
    const stuck = new DirectGate({ termination: { state: 'running', detail: 'a descendant is still alive' } })
    const sandbox = f.make({ gate: stuck, terminationDelayMs: 1 })
    await expectRefusal(sandbox.fetch(), 'scope_not_terminated')
    expect(f.capacity.activeOperations).toBe(1)
    expect(f.capacity.activeDiskBytes).toBe(384 * 1024 * 1024)
    expect(f.capacity.blockedReason).toMatch(/scope termination was not confirmed/)
    const records = f.records.scan().records
    expect(records).toHaveLength(1)
    expect(records[0]).toMatchObject({ kind: 'git.fetch', state: 'quarantined' })
    expect(records[0]!.gatePid).toBeGreaterThan(0)
    expect(existsSync(records[0]!.tempDirectory!)).toBe(true)
    expect(existsSync(join(records[0]!.tempDirectory!, 'staging.git'))).toBe(true)
  })

  it('refuses a bundle naming a ref that was not requested', async () => {
    const f = fixture()
    const sandbox = f.make({ grant: { ticketId: 'ticket-1', generation: 1, repository: 'owner/name', baseBranch: 'main', headBranch: 'agent/fix-1',
      allowedPushRefs: ['refs/heads/agent/second'] } })
    await sandbox.fetch()
    git(f.work, ['branch', 'agent/second'])
    const bundle = fullBundle(f, join(f.root, 'two.bundle'), ['refs/heads/agent/fix-1', 'refs/heads/agent/second'])
    await expectRefusal(pushBundle(sandbox, 'push-two', bundle), 'ref_not_granted')
  })

  it('refuses an oversized mirror at the mirror cap and keeps the previous mirror', async () => {
    const f = fixture()
    const first = f.make()
    await first.fetch()
    const before = git(f.layout.mirror, ['show-ref'])
    const capped = f.make({ mirrorCapBytes: 1 })
    await expectRefusal(capped.fetch(), 'mirror_too_large')
    expect(git(f.layout.mirror, ['show-ref'])).toBe(before)
    expect(existsSync(f.layout.mirror)).toBe(true)
    expect(f.capacity.activeOperations).toBe(0)
    expect(f.records.scan().records).toEqual([])
  })

  it('refreshes the mirror into staging and swaps it in without touching other refs', async () => {
    const f = fixture()
    git(f.work, ['push', '-q', 'origin', 'agent/fix-1'])
    const sandbox = f.make()
    await sandbox.fetch()
    expect(git(f.layout.mirror, ['show-ref'])).toContain(`${f.head} refs/heads/agent/fix-1`)
    writeFileSync(join(f.work, 'fix2.txt'), 'fix2\n')
    git(f.work, ['add', '.'])
    git(f.work, ['commit', '-qm', 'fix2'])
    const secondHead = git(f.work, ['rev-parse', 'HEAD'])
    git(f.work, ['push', '-q', 'origin', 'agent/fix-1'])
    await sandbox.fetch()
    const refs = git(f.layout.mirror, ['show-ref'])
    expect(refs).toContain(`${secondHead} refs/heads/agent/fix-1`)
    expect(refs).toContain(`${f.base} refs/heads/main`)
    expect(refs).not.toContain('secret-branch')
    // No staging or temp mirrors remain.
    expect(readdirSync(f.layout.tmp)).toEqual([])
  })

  it('accepts a thin bundle when only the bundle carries the missing prerequisite', async () => {
    const f = fixture()
    const sandbox = f.make()
    // The mirror is not refreshed, so it holds nothing, and the parent exists only inside the bundle: the
    // pack carries it even though it is named as a prerequisite. The import accepts it without reading the
    // prerequisite from the mirror, which is what `index-pack` on the bundle proves.
    expect(sandbox.hasMirror()).toBe(false)
    const bundle = fullBundle(f, join(f.root, 'carried.bundle'), ['refs/heads/agent/fix-1'])
    const result = await pushBundle(sandbox, 'push-carried', bundle)
    expect(result.code).toBe(0)
    expect(git(f.remote, ['rev-parse', 'refs/heads/agent/fix-1'])).toBe(f.head)
  })

  it('pushes the boundary of a shallow prepare clone once the mirror supplies it, as after a broker restart', async () => {
    const f = fixture()
    const sandbox = f.make()
    // A restarted broker has no mirror yet, and the Worker's push refreshes it before bundling, exactly as
    // the CLI does; the executor's prepare command clones shallow, so its bundle names the boundary commit.
    expect(sandbox.hasMirror()).toBe(false)
    await sandbox.fetch()
    const shallow = join(f.root, 'shallow')
    git(f.root, ['clone', '-q', '--depth=1', '--single-branch', '--branch', 'main', `file://${f.remote}`, shallow])
    expect(readFileSync(join(shallow, '.git', 'shallow'), 'utf8').trim()).toBe(f.base)
    git(shallow, ['checkout', '-qb', 'agent/fix-1'])
    writeFileSync(join(shallow, 'fix.txt'), 'fix\n')
    git(shallow, ['add', '.'])
    git(shallow, ['commit', '-qm', 'fix'])
    const head = git(shallow, ['rev-parse', 'HEAD'])
    const bundle = join(f.root, 'shallow.bundle')
    git(shallow, ['bundle', 'create', bundle, 'refs/heads/agent/fix-1'])
    // The push is accepted, the Worker's own new commit lands on the remote, and the mirror keeps only the
    // granted, fully fetched refs.
    const result = await pushBundle(sandbox, 'push-shallow', bundle)
    expect(result.code).toBe(0)
    expect(git(f.remote, ['rev-parse', 'refs/heads/agent/fix-1'])).toBe(head)
    const refs = git(f.layout.mirror, ['show-ref'])
    expect(refs).toContain(`${f.base} refs/heads/main`)
    expect(refs).not.toContain('secret-branch')
    expect(readdirSync(f.layout.tmp)).toEqual([])
    expect(f.records.scan().records).toEqual([])
  })

  it('refuses a bundle whose shallow boundary the broker cannot read', async () => {
    const f = fixture()
    const sandbox = f.make()
    await sandbox.fetch()
    const bundle = join(f.root, 'forged.bundle')
    git(f.work, ['bundle', 'create', bundle, 'refs/heads/agent/fix-1'])
    // A boundary line naming a commit no repository holds, as a forged or stale shallow file writes one: Git
    // would walk into that parent inside the host repository, so the broker must refuse it.
    const tampered = join(f.root, 'tampered.bundle')
    writeFileSync(tampered, `${readFileSync(bundle, 'latin1')}${'1'.repeat(40)}\n`, 'latin1')
    await expectRefusal(pushBundle(sandbox, 'push-forged', tampered), 'bundle_invalid')
    expect(gitSucceeds(f.remote, ['rev-parse', '--verify', '--quiet', 'refs/heads/agent/fix-1'])).toBe(false)
  })

  it('reads the shallow boundary of a bundle larger than the header window', async () => {
    const f = fixture()
    const sandbox = f.make()
    await sandbox.fetch()
    // A shallow clone whose push carries enough data for the pack to exceed the 64 KiB header read. The
    // boundary is the bundle's trailing list, so it must be found and validated at any bundle size.
    const shallow = join(f.root, 'shallow-large')
    git(f.root, ['clone', '-q', '--depth=1', '--single-branch', '--branch', 'main', `file://${f.remote}`, shallow])
    git(shallow, ['checkout', '-qb', 'agent/fix-1'])
    // Incompressible bytes, so the pack (and the bundle) really grows past the header window.
    const bytes = randomBytes(200 * 1024)
    writeFileSync(join(shallow, 'payload.bin'), bytes)
    git(shallow, ['add', '.'])
    git(shallow, ['commit', '-qm', 'large'])
    const head = git(shallow, ['rev-parse', 'HEAD'])
    const bundle = join(f.root, 'large.bundle')
    git(shallow, ['bundle', 'create', bundle, 'refs/heads/agent/fix-1'])
    expect(statSync(bundle).size).toBeGreaterThan(64 * 1024)
    const result = await pushBundle(sandbox, 'push-large', bundle)
    expect(result.code).toBe(0)
    expect(git(f.remote, ['rev-parse', 'refs/heads/agent/fix-1'])).toBe(head)
    // The same large bundle with a boundary line naming a commit nobody holds is still refused, which proves
    // the list was read rather than skipped for being past the header window.
    const forged = join(f.root, 'large-forged.bundle')
    writeFileSync(forged, `${readFileSync(bundle, 'latin1')}${'3'.repeat(40)}\n`, 'latin1')
    await expectRefusal(pushBundle(sandbox, 'push-large-forged', forged), 'bundle_invalid')
  })
})

/**
 * #150 acceptance: the Worker's own `git push` path over real Git. The CLI's broker request is served by a
 * `SandboxGit` instance on the same host, so the bundle it sends is imported, counted and pushed by the real
 * broker pipeline; only the socket framing between them is out of scope here.
 */
describe('#150 acceptance: the Worker CLI push through the broker import', () => {
  const CLI_GIT = '/usr/bin/git'
  // Built from nothing, not from `process.env`: an enclosing checkout's GIT_DIR or GIT_BRANCH would pin every
  // Git child here to another repository or branch. Only PATH is kept, so the CLI finds its own Git.
  const GIT_ENV: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_AUTHOR_NAME: 'Worker',
    GIT_AUTHOR_EMAIL: 'worker@example.com', GIT_COMMITTER_NAME: 'Worker', GIT_COMMITTER_EMAIL: 'worker@example.com',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  /** Clones the fixture remote shallowly, as the executor's prepare clone looks: `--depth=1` on the base branch. */
  function shallowClone(f: Fixture, name: string): { dir: string; run: (args: string[]) => string } {
    const dir = join(f.root, name)
    git(f.root, ['clone', '-q', '--depth=1', '--single-branch', '--branch', 'main', `file://${f.remote}`, name])
    return { dir, run: (args: string[]): string => execFileSync(CLI_GIT, args, { cwd: dir, env: GIT_ENV, encoding: 'utf8' }).trim() }
  }
  /** Drives `runWorkerGit(['push'])` with the sandbox's own Git pipeline serving every broker operation. */
  async function cliPush(f: Fixture, sandbox: SandboxGit, checkout: string) {
    let pushOpId: string | undefined
    let pushes = 0
    const request: typeof import('../src/sandbox/client.ts').brokerRequest = async (_options, header, payload) => {
      if (header.op === 'git.fetch') {
        const result = await sandbox.fetch(header.refs)
        return { ok: true, exitCode: result.code, stdout: result.stdout, stderr: result.stderr }
      }
      if (header.op !== 'git.push') throw new Error(`unexpected operation ${header.op}`)
      pushOpId = `push-cli-${++pushes}`
      const prepared = sandbox.preparePush(pushOpId)
      if (payload === undefined) throw new Error('the push carried no bundle')
      writeFileSync(prepared.bundlePath, payload)
      const result = await sandbox.push(pushOpId, { refspecs: header.refspecs, ...header.lease ? { lease: header.lease } : {} })
      return { ok: true, exitCode: result.code, stdout: result.stdout, stderr: result.stderr }
    }
    // The CLI's Git children inherit this process's environment, so nothing that could pin them elsewhere (an
    // enclosing CI checkout sets GIT_DIR or GIT_BRANCH) may reach them while they run.
    const previous = { ...process.env }
    for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name]
    Object.assign(process.env, GIT_ENV)
    // The prepare clone's checkout is the branch the Worker pushes; the CLI pushes only the current branch.
    execFileSync(CLI_GIT, ['checkout', '-qB', 'agent/fix-1'], { cwd: checkout, env: GIT_ENV })
    const tempRoot = join(dirname(checkout), `cli-${basename(checkout)}-tmp`)
    mkdirSync(tempRoot, { recursive: true })
    let stdout = '', stderr = ''
    const here = process.cwd()
    try {
      process.chdir(checkout)
      const code = await runWorkerGit(['push', 'origin', 'agent/fix-1'], {
        socketPath: join(checkout, 'no-broker.socket'), mirrorPath: f.layout.mirror, realGit: CLI_GIT, tempRoot, request,
        readCapability: () => 'cap', readBinding: () => JSON.stringify({ v: 1, instanceId: 'instance-1', ticketId: 'ticket-1',
          ticketGeneration: 1, assignmentId: 'assignment-1', assignmentGeneration: 1, accountId: 'agent', grantId: 'g-1', grantGeneration: 1,
          fetchRefs: ['refs/heads/main', 'refs/heads/agent/fix-1'] }),
        writeStdout: text => { stdout += text }, writeStderr: text => { stderr += text },
      })
      return { code, stdout, stderr, pushes, pushOpId }
    } finally {
      process.chdir(here)
      for (const name of Object.keys(process.env)) delete process.env[name]
      Object.assign(process.env, previous)
    }
  }
  it('pushes a shallow prepare clone to a broker with no mirror at all', async () => {
    const f = fixture()
    const sandbox = f.make()
    expect(sandbox.hasMirror()).toBe(false)
    const { dir, run } = shallowClone(f, 'cli-shallow')
    run(['checkout', '-q', '-b', 'agent/fix-1'])
    writeFileSync(join(dir, 'fix.txt'), 'fix\n')
    run(['add', '.'])
    run(['commit', '-qm', 'fix'])
    const head = run(['rev-parse', 'HEAD'])
    expect(readFileSync(join(dir, '.git/shallow'), 'utf8').trim()).toBe(f.base)
    const result = await cliPush(f, sandbox, dir)
    expect(result.code).toBe(0)
    // The broker's push output is what the Worker sees; no broker refusal may appear in it.
    expect(result.stderr).not.toContain('dsh-broker:')
    expect(result.pushes).toBe(1)
    // The branch on the remote is the commit the Worker made, pushed by a complete bundle that needed no mirror.
    expect(git(f.remote, ['rev-parse', 'refs/heads/agent/fix-1'])).toBe(head)
    expect(readdirSync(f.layout.tmp)).toEqual([])
    expect(f.records.scan().records).toEqual([])
  })

  it('pushes the #150 boundary regression: the base moved on, so the clone boundary has no readable parent', async () => {
    const f = fixture()
    // Built before anything else touches the repository under test: two unrelated bases, then `main` at the second.
    const history = join(f.root, 'history')
    mkdirSync(history)
    const run = (args: string[]): string => execFileSync(CLI_GIT, args, { cwd: history, env: GIT_ENV, encoding: 'utf8' }).trim()
    run(['init', '-q', '-b', 'main'])
    writeFileSync(join(history, 'first.txt'), 'first\n')
    run(['add', '.'])
    run(['commit', '-qm', 'a base with no parent'])
    const first = run(['rev-parse', 'HEAD'])
    run(['checkout', '-q', '--orphan', 'next'])
    writeFileSync(join(history, 'second.txt'), 'second\n')
    run(['add', '.'])
    run(['commit', '-qm', 'the base as it is now'])
    const second = run(['rev-parse', 'HEAD'])
    // The remote's `main` becomes the second base; the first is what a checkout prepared earlier names.
    run(['push', '-q', '--force', f.remote, `+${second}:refs/heads/main`])
    // A shallow clone of the first base, the prepare clone #150 describes: its boundary is `first`.
    run(['push', '-q', '--force', f.remote, `+${first}:refs/heads/clone-source`])
    git(f.root, ['clone', '-q', '--depth=1', '--single-branch', '--branch', 'clone-source', `file://${f.remote}`, 'stale-clone'])
    const stale = join(f.root, 'stale-clone')
    const staleRun = (args: string[]): string => execFileSync(CLI_GIT, args, { cwd: stale, env: GIT_ENV, encoding: 'utf8' }).trim()
    expect(readFileSync(join(stale, '.git', 'shallow'), 'utf8').trim()).toBe(first)
    // The remote now serves `main` at the second base, whose history never reaches `first`.
    run(['push', '-q', '--force', f.remote, `:refs/heads/clone-source`])
    const sandbox = f.make()
    await sandbox.fetch()
    expect(git(f.layout.mirror, ['rev-parse', 'refs/heads/main'])).toBe(second)
    // Neither the mirror nor a refresh can reach `first`'s parent: the history a thin bundle's import needs is gone.
    expect(gitSucceeds(f.layout.mirror, ['rev-parse', `${first}^`])).toBe(false)
    staleRun(['checkout', '-q', '-b', 'agent/fix-1'])
    writeFileSync(join(stale, 'fix.txt'), 'fix\n')
    staleRun(['add', '.'])
    staleRun(['commit', '-qm', 'fix'])
    const head = staleRun(['rev-parse', 'HEAD'])
    // The failure #150 reports, reproduced here: the thin boundary bundle names `first`, and the broker refuses it.
    const thin = join(f.root, 'boundary-thin.bundle')
    execFileSync(CLI_GIT, ['bundle', 'create', thin, `^${first}`, 'refs/heads/agent/fix-1'], { cwd: stale, env: GIT_ENV })
    // #146 reported `bundle_invalid: git fetch from the bundle failed: Could not read …`; the refresh inside this
    // push may reach the same verdict first, so both refusals are the same failure: the boundary cannot be supplied.
    const refusal = await pushBundle(sandbox, 'push-thin-boundary', thin).then(() => undefined, error => error)
    expect(refusal).toBeInstanceOf(SandboxGitError)
    expect((refusal as SandboxGitError).code).toMatch(/^(bundle_invalid|bundle_missing_prerequisite)$/)
    expect(gitSucceeds(f.remote, ['rev-parse', '--verify', '--quiet', 'refs/heads/agent/fix-1'])).toBe(false)
    // The CLI's own push carries the complete bundle instead and lands the commit.
    const result = await cliPush(f, sandbox, stale)
    expect(result.code).toBe(0)
    expect(result.stderr).not.toContain('dsh-broker:')
    expect(git(f.remote, ['rev-parse', 'refs/heads/agent/fix-1'])).toBe(head)
  })

  it('fails closed on an oversized shallow bundle: it never reaches the broker', async () => {
    const f = fixture()
    const sandbox = f.make()
    const { dir, run } = shallowClone(f, 'cli-oversized')
    run(['checkout', '-q', '-b', 'agent/fix-1'])
    writeFileSync(join(dir, 'big.bin'), randomBytes(4096))
    run(['add', '.'])
    run(['commit', '-qm', 'big'])
    const previous = { ...process.env }
    for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name]
    Object.assign(process.env, GIT_ENV)
    const tempRoot = join(f.root, 'oversized-tmp'); mkdirSync(tempRoot, { recursive: true })
    const here = process.cwd()
    const sent: string[] = []
    let stderr = ''
    try {
      // The CLI, like the Worker's `git`, runs inside the checkout.
      process.chdir(dir)
      const code = await runWorkerGit(['push', 'origin', 'agent/fix-1'], {
        socketPath: join(dir, 'no-broker.socket'), mirrorPath: f.layout.mirror, realGit: CLI_GIT, tempRoot,
        // Real Git builds the bundles; the file a complete bundle lands in then grows past the broker's limit,
        // which is what an oversized push would send.
        runGit: async argv => {
          const result = await runRealGit(argv, CLI_GIT)
          if (argv[0] === 'bundle' && argv[1] === 'create' && result.code === 0) truncateSync(argv[2]!, MAX_BUNDLE_BYTES + 1)
          return result
        },
        request: async (_options, header) => { sent.push(header.op); return { ok: true, exitCode: 0, stdout: '', stderr: '' } },
        readCapability: () => 'cap', readBinding: () => JSON.stringify({ v: 1, instanceId: 'instance-1', ticketId: 'ticket-1',
          ticketGeneration: 1, assignmentId: 'assignment-1', assignmentGeneration: 1, accountId: 'agent', grantId: 'g-1', grantGeneration: 1,
          fetchRefs: ['refs/heads/agent/fix-1'] }),
        writeStdout: () => {}, writeStderr: text => { stderr += text },
      })
      expect(code).toBe(1)
      expect(stderr).toContain(`above the ${MAX_BUNDLE_BYTES} byte limit`)
      // Only the mirror refresh went out; the oversized bundle itself was never sent.
      expect(sent).toEqual(['git.fetch'])
      expect(gitSucceeds(f.remote, ['rev-parse', '--verify', '--quiet', 'refs/heads/agent/fix-1'])).toBe(false)
      expect(sandbox.hasMirror()).toBe(false)
    } finally {
      process.chdir(here)
      for (const name of Object.keys(process.env)) delete process.env[name]
      Object.assign(process.env, previous)
    }
  })
})

describe('host Git credentials with a temporary home', () => {
  /**
   * A GitHub CLI laid out as docs/006-deployment.md documents the `gh-agent` wrapper: its credential lives in
   * `<host home>/.config/gh-agent`, and the CLI reads it only from `GH_CONFIG_DIR`. With the child's temporary HOME
   * that variable is what the host Git child must be given, since `$HOME/.config/gh-agent` there holds nothing.
   * It is run as `sh <cli>`, so the fixture does not depend on the temp directory allowing execution.
   */
  function fakeCli(hostHome: string, login = 'agent-bot'): string {
    const directory = join(hostHome, '.config', 'gh-agent')
    mkdirSync(directory, { recursive: true })
    const cli = join(hostHome, 'gh-agent')
    writeFileSync(join(directory, 'credential'), `username=${login}\npassword=token-${login}\n`)
    writeFileSync(cli, `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ -n "$GH_CONFIG_DIR" ] && [ -f "$GH_CONFIG_DIR/credential" ]; then
    echo "Logged in to github.com account ${login} (keyring)"; exit 0
  fi
  echo "You are not logged in to any GitHub hosts." >&2; exit 1
fi
if [ "$1" = "auth" ] && [ "$2" = "git-credential" ]; then
  if [ -z "$GH_CONFIG_DIR" ] || [ ! -f "$GH_CONFIG_DIR/credential" ]; then exit 1; fi
  # Git always asks for protocol and host first; answer the same credential git-credential-store holds.
  credential="$GH_CONFIG_DIR/credential"
  while IFS= read -r line && [ -n "$line" ]; do
    case "$line" in
      protocol=*|host=*) printf '%s\n' "$line" ;;
    esac
  done
  cat "$credential"
  exit 0
fi
exit 1
`)
    return cli
  }
  /** An absolute URL no helper can answer, so Git must ask for a credential. */
  const anonymousUrl = (f: Fixture): string => `file://${f.remote}`
  /**
   * The deployment's wrapper exactly as docs/006-deployment.md writes it — `GH_CONFIG_DIR="$HOME/.config/gh-agent"` — over
   * a `gh` that answers from that directory and writes the credential file there when told to log in. Under the child's
   * temporary HOME it finds nothing on its own, which is #104; given the host config explicitly it authenticates.
   * The `gh` is a shell script and the wrapper runs it through `sh`, so no file needs its execute bit (fixtures live on
   * a possibly `noexec` temp directory).
   */
  function documentedWrapper(hostHome: string): string {
    const bin = join(hostHome, '.local', 'bin')
    const config = join(hostHome, '.config', 'gh-agent')
    mkdirSync(bin, { recursive: true })
    mkdirSync(config, { recursive: true })
    const gh = join(bin, 'gh')
    writeFileSync(gh, `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  mkdir -p "$GH_CONFIG_DIR"; printf 'username=agent-bot\\npassword=token-agent-bot\\n' > "$GH_CONFIG_DIR/credential"
  printf 'protocol=https\\nhost=github.com\\nusername=agent-bot\\npassword=token-agent-bot\\n'; exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "git-credential" ]; then
  if [ -f "$GH_CONFIG_DIR/credential" ]; then cat "$GH_CONFIG_DIR/credential"; fi
  exit 0
fi
exit 1
`)
    const wrapper = join(bin, 'gh-agent')
    // `\${GH_CONFIG_DIR:-…}`: an explicit config directory wins over the wrapper's own $HOME, as documented.
    writeFileSync(wrapper, '#!/bin/sh\nGH_CONFIG_DIR="${GH_CONFIG_DIR:-$HOME/.config/gh-agent}" exec /bin/sh "$(dirname "$0")/gh" "$@"\n')
    // `gh-agent auth login` as a person runs it: with the host home, where the wrapper's $HOME resolves its config.
    execFileSync('/bin/sh', [wrapper, 'auth', 'login'], { env: { PATH: HOST_PATH, HOME: hostHome }, encoding: 'utf8' })
    return wrapper
  }
  /** A remote that is not a Git repository: a plain failure no credential helper can change. */
  const unusableUrl = (f: Fixture): string => `file://${join(f.root, 'not-a-repository')}`
  /** Runs the configured CLI as Git's credential helper under `env`, through `sh` so the fixture needs no exec bit. */
  function runHelper(cli: string, env: Record<string, string>): string {
    // Only named variables: `execFileSync` rejects undefined values, and Git passes exactly the map it built.
    const named = Object.fromEntries(Object.entries({ ...env, PATH: HOST_PATH }).filter(([, value]) => typeof value === 'string')) as Record<string, string>
    try {
      return execFileSync('/bin/sh', ['-c', 'exec /bin/sh "$0" auth git-credential', cli], { env: named, encoding: 'utf8' })
    } catch { return '' }
  }
  /**
   * The deployment's own runner (the default one), observed. There is no GitHub here: the read-only remote is the
   * recorded repository path, and by default the credential helper is replaced by /bin/true, so the fetch succeeds
   * exactly as an anonymous public clone would. With `rewrite`, every remote command's output is replaced instead,
   * after its environment and command line have been recorded.
   */
  function observingGate(f: Fixture, seen: { home: string; configDir: string | undefined }[], rewrite?: (result: GateRunResult) => GateRunResult,
    probe?: CredentialProbe): GitGate {
    return {
      ...probe ? { probe } : {},
      runGit: async input => {
        seen.push({ home: input.env.HOME!, configDir: input.env.GH_CONFIG_DIR })
        const anonymous = rewrite === undefined
        const args = input.gitArgs.map(arg => anonymous && arg.startsWith('credential.https://github.com.helper=')
          ? 'credential.https://github.com.helper=!/bin/true' : arg)
        const result = await directTestGate.runGit({ ...input, gitArgs: args })
        return !anonymous && SandboxGit.remoteCommand(args) ? rewrite(result) : result
      },
      confirmTermination: () => directTestGate.confirmTermination({ unit: '', leaderPid: 0, leaderStarttime: '1', cgroupPath: '' }),
      killScope: () => Promise.resolve(),
    }
  }

  it('resolves the configured CLI credential while Git runs with a broker temp HOME', async () => {
    const f = fixture()
    const hostHome = join(f.root, 'host-home')
    mkdirSync(hostHome, { recursive: true })
    const cli = fakeCli(hostHome)
    const seen: { home: string; configDir: string | undefined }[] = []
    const sandbox = f.make({ githubCli: cli, host: { hostHome }, remoteUrl: anonymousUrl(f), gate: observingGate(f, seen) })
    await expect(sandbox.fetch()).resolves.toMatchObject({ code: 0 })
    expect(git(f.layout.mirror, ['show-ref'])).toContain(`${f.base} refs/heads/main`)
    // Every child ran with a broker-owned temp HOME, never the host home or the operator's own HOME, and was told
    // the deployment's CLI config explicitly, since that temp HOME's ~/.config holds no credentials.
    expect(seen).not.toHaveLength(0)
    expect(seen.every(item => item.home.startsWith(join(f.layout.tmp, 'fetch-')) && item.home !== hostHome && item.home !== process.env.HOME)).toBe(true)
    expect(seen.every(item => item.configDir === join(hostHome, '.config', 'gh-agent'))).toBe(true)
    // The helper Git runs resolves the credential from that config directory, under that temp HOME.
    const env = hostGitEnvironment({ home: seen[0]!.home, path: HOST_PATH, hostHome })
    expect(runHelper(cli, env)).toContain('username=agent-bot')
    expect(runHelper(cli, env)).toContain('password=token-agent-bot')
    // Without GH_CONFIG_DIR the same helper, under the same temp HOME, holds no credential: the #104 failure.
    const withoutConfig = { ...env }
    delete withoutConfig.GH_CONFIG_DIR
    expect(runHelper(cli, withoutConfig)).toBe('')
  })

  it('authenticates through the documented gh-agent wrapper while Git runs with a broker temp HOME', async () => {
    const f = fixture()
    const hostHome = join(f.root, 'host-home')
    mkdirSync(hostHome, { recursive: true })
    const cli = documentedWrapper(hostHome)
    const seen: { home: string; configDir: string | undefined }[] = []
    const sandbox = f.make({ githubCli: cli, host: { hostHome }, remoteUrl: anonymousUrl(f), gate: observingGate(f, seen) })
    await expect(sandbox.fetch()).resolves.toMatchObject({ code: 0 })
    expect(git(f.layout.mirror, ['show-ref'])).toContain(`${f.base} refs/heads/main`)
    // Only the host Git children's environment; a later credential probe would add its own entry.
    expect(seen.every(item => item.configDir === join(hostHome, '.config', 'gh-agent'))).toBe(true)
    const env = hostGitEnvironment({ home: seen[0]!.home, path: HOST_PATH, hostHome })
    expect(env.GH_CONFIG_DIR).toBe(join(hostHome, '.config', 'gh-agent'))
    // Run as Git runs it, with the host Git child's environment: the wrapper honours the explicit config directory and
    // answers under the temp HOME. Without it, its own $HOME — that temp home — holds nothing: the #104 failure.
    expect(runHelper(cli, env)).toContain('username=agent-bot')
    const unconfigured: Record<string, string> = { ...env }
    delete unconfigured.GH_CONFIG_DIR
    expect(runHelper(cli, unconfigured)).toBe('')
  })

  it('refuses as host_credential_unresolved, not git_invalid, when the configured credential cannot be read', async () => {
    const f = fixture()
    const hostHome = join(f.root, 'host-home')
    mkdirSync(hostHome, { recursive: true })
    const cli = fakeCli(hostHome)
    // Here the CLI keeps no credential for this host at all, which is what the credential probe asks about.
    rmSync(join(hostHome, '.config', 'gh-agent', 'credential'))
    // Stripping GH_CONFIG_DIR from the host Git environment reproduces #104: the child's temp HOME names no config
    // directory, Git asks its helper for a credential, and the helper — reading that config dir — returns none.
    const withoutConfig = (home: string): Record<string, string> => {
      const env = hostGitEnvironment({ home, path: HOST_PATH, hostHome })
      delete env.GH_CONFIG_DIR
      env.HOME = hostHome
      return env
    }
    const sandbox = f.make({ githubCli: cli, host: { hostHome }, remoteUrl: `file://${f.remote}`, environment: withoutConfig,
      // This test gate cannot produce Git's own credential failure, so it injects the last stanza of that report and
      // answers the probe as a CLI without a credential does: here the binary alone is not enough to run the fixture.
      gate: observingGate(f, [], result =>
        ({ ...result, stderr: `${result.stderr}fatal: could not read Username for 'https://github.com': No such device or address\n` }),
      async () => ({ code: 1, stdout: '', stderr: '' })) })
    const error = await sandbox.fetch().catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(SandboxGitError)
    expect((error as SandboxGitError).code).toBe('host_credential_unresolved')
    expect((error as SandboxGitError).message).toContain(cli)
    expect((error as SandboxGitError).message).toContain(join(hostHome, '.config', 'gh-agent'))
    expect((error as SandboxGitError).message).toContain('not a broker refusal')
    // The helper's own report is in the refusal, so the broker log and the Worker see why, not just that.
    expect((error as SandboxGitError).message).toMatch(/reports none|returned none|not logged in/i)
    // The failed fetch still releases its reservation and operation record.
    expect(f.capacity.activeOperations).toBe(0)
    expect(f.records.scan().records).toEqual([])
  })

  it('leaves a remote failure that is not a credential problem as a plain Git result', async () => {
    const f = fixture()
    const hostHome = join(f.root, 'host-home')
    mkdirSync(hostHome, { recursive: true })
    const sandbox = f.make({ githubCli: fakeCli(hostHome), host: { hostHome }, remoteUrl: unusableUrl(f) })
    await expect(sandbox.fetch()).rejects.toMatchObject({ code: 'mirror_fetch_failed' })
    const call = f.gate.calls.at(-1)!
    expect(call.result.code).not.toBe(0)
    expect(isHostCredentialFailure(`${call.result.stdout}\n${call.result.stderr}`)).toBe(false)
  })

  /**
   * A credential probe regression: the probe runs outside the gated Git children, so its own containment and cleanup is
   * what keeps it bounded. It is reached through a fetch whose output reports a credential failure, with the probe
   * replaced by nothing — the real `credentialProbe` runs `sh <cli>`.
   */
  function refusingFetch(f: Fixture) {
    return f.make({ githubCli: join(f.root, 'host-home', 'gh-agent'), host: { hostHome: join(f.root, 'host-home') },
      remoteUrl: `file://${f.remote}`, gate: observingGate(f, [], result =>
        ({ ...result, stderr: `${result.stderr}fatal: could not read Username for 'https://github.com': No such device or address\n` })) })
  }

  it('contains the credential probe in its own process group and reaps it with its descendants', async () => {
    const f = fixture()
    mkdirSync(join(f.root, 'host-home'), { recursive: true })
    // The helper answers no credential, starting a descendant that would outlive it, and writes its pid for the check.
    const pidFile = join(f.root, 'descendant.pid')
    const cli = join(f.root, 'host-home', 'gh-agent')
    writeFileSync(cli, `#!/bin/sh
sleep 120 &
echo $! > ${pidFile}
exit 1
`)
    const error = await refusingFetch(f).fetch().catch((failure: unknown) => failure)
    expect((error as SandboxGitError).code).toBe('host_credential_unresolved')
    const descendant = Number(readFileSync(pidFile, 'utf8').trim())
    expect(descendant).toBeGreaterThan(0)
    // The helper's own descendant is gone once the probe reports: the group was stopped, not just the leader. A
    // descendant re-parented to PID 1 lingers as a zombie until it is reaped, so terminated means "not running".
    const alive = (): boolean => {
      try { process.kill(descendant, 0) } catch { return false }
      try { const state = readFileSync(`/proc/${descendant}/stat`, 'utf8').split(' ')[2]; return state !== 'Z' && state !== 'X' } catch { return false }
    }
    const deadline = Date.now() + 3000
    while (alive() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
    expect(alive()).toBe(false)
  }, 20_000)

  it('reports no answer, never an answer, when the credential probe outlives its timeout', async () => {
    const f = fixture()
    mkdirSync(join(f.root, 'host-home'), { recursive: true })
    // A helper that never exits on its own: the probe's timeout must stop the group and report no credential, so the
    // refusal stays fail-closed and the fetch fails closed too.
    const cli = join(f.root, 'host-home', 'gh-agent')
    writeFileSync(cli, '#!/bin/sh\nexec sleep 600\n')
    const started = Date.now()
    const error = await refusingFetch(f).fetch().catch((failure: unknown) => failure)
    expect((error as SandboxGitError).code).toBe('host_credential_unresolved')
    // The bound is enforced, not waited out forever.
    expect(Date.now() - started).toBeLessThan(40_000)
  }, 60_000)

  it('stops a scope through systemctl when asked, and treats a scope that is already gone as gone', async () => {
    // A systemctl run through `sh` (the sandbox temp directory is `noexec`) that records its argv and reports the
    // scope inactive. `scopeStop` must do the work itself: a `kill`, then `reset-failed`.
    const directory = tempRoot('sandbox-scope-')
    tempDirs.push(directory)
    const record = join(directory, 'calls')
    const script = join(directory, 'systemctl.sh')
    writeFileSync(script, `printf '%s\\n' "$*" >> ${record}
case "$1 $2" in
  '--user show') echo inactive ;;
esac
exit 0
`)
    scopeStop('unit-a', script)
    expect(readFileSync(record, 'utf8').trim().split('\n')).toEqual(['--user kill --signal=SIGKILL unit-a', '--user reset-failed unit-a'])
    // A scope systemd already reports inactive is gone at the first check: the stop callback is never needed.
    let stops = 0
    expect(await waitForScopeGone('unit-a', 120, () => { stops++ }, { systemdRun: '/usr/bin/systemd-run', systemctl: script })).toBe(true)
    expect(stops).toBe(0)
  })

  it('starts the credential probe in its own transient scope when the deployment runs user scopes', () => {
    // The scope command is an exact argv: a fixed systemd-run, this probe's own unit, then the CLI and its arguments
    // after `--`, so nothing from the Worker reaches the command line.
    const command = scopeCommand('dsh-broker-probe-known', '/home/agent/.local/bin/gh-agent', ['auth', 'git-credential', 'get'])
    expect(command.program).toBe('/usr/bin/systemd-run')
    expect(command.args).toEqual(['--user', '--scope', '--quiet', '--collect', '--unit', 'dsh-broker-probe-known',
      '--', '/home/agent/.local/bin/gh-agent', 'auth', 'git-credential', 'get'])
    // Every probe gets its own unit: concurrent probes in different Assignments never share, or reset, one scope.
    const first = probeScopeUnit('/run/user/1001/dsh-broker')
    const second = probeScopeUnit('/run/user/1001/dsh-broker')
    expect(first).toMatch(/^dsh-broker-probe-[0-9a-f]{8,}$/)
    expect(second).not.toBe(first)
    expect(probeScopeUnit('/run/user/1001/dsh-broker', 'known')).toBe('dsh-broker-probe-known')
  })

  it('keeps confirming a scope fail-closed when the state read itself fails, and ends unresolved at the bound', async () => {
    let reads = 0
    const stops: number[] = []
    // Every read of the scope's state fails, as with a transient user-bus or permission problem.
    const failingRead = (): string => { reads++; throw new Error('Failed to connect to bus') }
    // A systemctl that exits non-zero on every call, as a broken user bus does.
    const tools = { systemdRun: '/usr/bin/systemd-run', systemctl: '/bin/false' }
    // The read helper itself must treat that as an error to be caught, never as an empty state.
    expect(() => readScopeState('dsh-broker-probe', tools.systemctl)).toThrow()
    const gone = await waitForScopeGone('dsh-broker-probe', 120, () => stops.push(Date.now()), tools)
    // An unreadable state never counts as "gone": the loop keeps stopping and checking until its bound and reports "not gone".
    expect(gone).toBe(false)
    expect(stops.length).toBeGreaterThan(0)
    expect(stops.length).toBeGreaterThan(0)
    // The same answer through `scopeActive`: unknown is treated as active, never as terminated.
    expect(scopeActive('dsh-broker-probe', failingRead)).toBe(true)
    expect(scopeActive('dsh-broker-probe', () => 'inactive')).toBe(false)
    expect(scopeActive('dsh-broker-probe', () => 'active')).toBe(true)
  })

  it('derives the helper config directory from the host home only, never from the child HOME', () => {
    expect(hostGhConfigDir({ hostHome: '/srv/agent' })).toBe('/srv/agent/.config/gh-agent')
    expect(hostGhConfigDir({ hostHome: '/srv/agent', ghConfigDir: '/etc/gh-agent' })).toBe('/etc/gh-agent')
    expect(hostGhConfigDir({})).toBeUndefined()
  })
})

describe('grant helpers', () => {
  it('runs every host Git child through the gate, with no execution mode that skips it', async () => {
    for (const execution of [undefined, 'scope', 'direct'] as const) {
      const f = fixture()
      const runs: string[][] = []
      const verdicts: string[] = []
      const gate: GitGate = {
        runGit: input => { runs.push(input.gitArgs); return directTestGate.runGit(input) },
        confirmTermination: () => { verdicts.push('confirmed'); return Promise.resolve({ state: 'terminated' }) },
        killScope: () => Promise.resolve(),
      }
      const sandbox = f.make({ ...execution ? { execution } : {}, gate })
      await expect(sandbox.fetch()).resolves.toMatchObject({ code: 0 })
      // The gate started every child (never a bare `spawn` from the pipeline) and confirmed each scope's termination.
      expect(runs.length).toBeGreaterThan(0)
      expect(verdicts).toHaveLength(runs.length)
      expect(git(f.layout.mirror, ['show-ref'])).toContain(`${f.base} refs/heads/main`)
    }
  })

  it('never runs Git outside a gate, and `direct` only picks which gate runs it', () => {
    for (const execution of [undefined, 'scope'] as const) {
      // No execution pass-through replaces the gate; a failing gate short-circuits the pipeline before any Git starts.
      const f = fixture()
      const refused = new SandboxGitError('scope_limits_unverified', 'the scope limits cannot be verified')
      const gate: GitGate = { runGit: () => Promise.reject(refused), confirmTermination: () => Promise.resolve({ state: 'terminated' }), killScope: () => Promise.resolve() }
      const sandbox = f.make({ ...execution ? { execution } : {}, gate })
      return expect(sandbox.fetch()).rejects.toMatchObject({ code: 'scope_limits_unverified' })
    }
    return Promise.resolve()
  })

  it('derives fetch and push refs', () => {
    const grant: SandboxGitGrant = { ticketId: 't', generation: 1, repository: 'o/n', baseBranch: 'main', headBranch: 'agent/x', pullRef: 'refs/pull/7/head' }
    expect(fetchRefsOf(grant)).toEqual(['refs/heads/main', 'refs/heads/agent/x', 'refs/pull/7/head'])
    expect(pushRefsOf(grant)).toEqual(['refs/heads/agent/x'])
    expect(pushRefsOf({ ...grant, allowedPushRefs: ['refs/heads/main', 'refs/heads/agent/y'] })).toEqual(['refs/heads/agent/x', 'refs/heads/agent/y'])
  })
  it('computes mirror future reserve', () => {
    expect(mirrorFutureReserve([{ bytes: 0 }, { bytes: 100 * 1024 * 1024 }])).toBe(256 * 1024 * 1024 + 156 * 1024 * 1024)
    expect(mirrorFutureReserve([{ bytes: 300 * 1024 * 1024 }])).toBe(0)
  })
})
