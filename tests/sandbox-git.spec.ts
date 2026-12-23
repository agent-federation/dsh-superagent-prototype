import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BrokerLayout } from '../src/sandbox/layout.ts'
import { SandboxCapacity } from '../src/sandbox/capacity.ts'
import { SandboxGit, SandboxGitError, directoryBytes, fetchRefsOf, isFileSizeLimitFailure, mirrorFutureReserve, pushRefsOf, type GitGate, type SandboxGitGrant } from '../src/sandbox/git.ts'
import { OperationRecords } from '../src/sandbox/records.ts'
import type { GateRunInput, GateRunResult, TerminationVerdict } from '../src/sandbox/gate.ts'

// The real Git binary, not a `git` wrapper earlier on PATH (a deployment may install the Worker CLI as one).
const GIT = ['/usr/bin/git', '/bin/git', '/usr/local/bin/git', spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim()]
  .find(candidate => candidate !== '' && existsSync(candidate)) ?? '/usr/bin/git'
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
  const root = mkdtempSync(join(tmpdir(), 'sandbox-git-'))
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
    make: over => new SandboxGit({ layout, brokerFs, grant, gitPath: GIT, gate, capacity, records, instanceId: 'instance-1',
      brokerPid: process.pid, brokerStarttime: '1', githubCli: '/bin/true', remoteUrl: remote,
...over }) }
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

  it('refuses a shallow boundary the pinned remote does not hold', async () => {
    const f = fixture()
    const sandbox = f.make()
    await sandbox.fetch()
    // The checkout records a boundary commit no repository has: a forged or stale shallow file makes Git
    // walk into parents the pack does not carry, which the broker must not accept.
    const bundle = join(f.root, 'stale.bundle')
    git(f.work, ['bundle', 'create', bundle, 'refs/heads/agent/fix-1'])
    const tampered = join(f.root, 'stale-tampered.bundle')
    writeFileSync(tampered, `${readFileSync(bundle, 'latin1')}${'2'.repeat(40)}\n`, 'latin1')
    await expectRefusal(pushBundle(sandbox, 'push-stale', tampered), 'bundle_invalid')
    expect(gitSucceeds(f.remote, ['rev-parse', '--verify', '--quiet', 'refs/heads/agent/fix-1'])).toBe(false)
  })

  it('still refuses a bundle whose parent neither the mirror nor the remote holds', async () => {
    const f = fixture()
    const sandbox = f.make()
    await sandbox.fetch()
    // A bundle of commits this repository and the remote have never seen, cut at an unknown parent.
    const unrelated = join(f.root, 'unrelated')
    mkdirSync(unrelated)
    git(unrelated, ['init', '-q', '-b', 'agent/fix-1'])
    writeFileSync(join(unrelated, 'a.txt'), 'a\n')
    git(unrelated, ['add', '.'])
    git(unrelated, ['commit', '-qm', 'a'])
    const absent = git(unrelated, ['rev-parse', 'HEAD'])
    writeFileSync(join(unrelated, 'b.txt'), 'b\n')
    git(unrelated, ['add', '.'])
    git(unrelated, ['commit', '-qm', 'b'])
    const bundle = join(f.root, 'orphan.bundle')
    git(unrelated, ['bundle', 'create', bundle, 'refs/heads/agent/fix-1', `^${absent}`])
    // The parent exists nowhere, not even on the pinned remote the refresh reads, so the push is refused as a
    // missing prerequisite and never reaches the import or the remote.
    await expectRefusal(pushBundle(sandbox, 'push-orphan', bundle), 'bundle_missing_prerequisite')
    expect(gitSucceeds(f.remote, ['rev-parse', '--verify', '--quiet', 'refs/heads/agent/fix-1'])).toBe(false)
  })

  it('refuses a bundle whose shallow boundary the broker cannot read', async () => {
    const f = fixture()
    const sandbox = f.make()
    await sandbox.fetch()
    const bundle = join(f.root, 'forged.bundle')
    git(f.work, ['bundle', 'create', bundle, 'refs/heads/agent/fix-1'])
    // Append a boundary line naming a commit no repository holds, as a forged shallow file would.
    const tampered = join(f.root, 'tampered.bundle')
    writeFileSync(tampered, `${readFileSync(bundle, 'latin1')}${'1'.repeat(40)}\n`, 'latin1')
    await expectRefusal(pushBundle(sandbox, 'push-forged', tampered), 'bundle_invalid')
    expect(gitSucceeds(f.remote, ['rev-parse', '--verify', '--quiet', 'refs/heads/agent/fix-1'])).toBe(false)
  })
})

describe('grant helpers', () => {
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
