/**
 * #304 over the real container path: an Assignment workspace prepared the way a sandbox-enabled deployment
 * prepares it, started in a real rootless Docker container, and used through the in-container Worker CLI
 * (`git status`, a brokered fetch, a local commit, a brokered push) against the real broker and the real host Git
 * pipeline, plus the refusals the owner listed for a workspace the container cannot use.
 *
 * Like `tests/sandbox-docker.integration.spec.ts`, it runs only with `DSH_SANDBOX_DOCKER=1`. It builds `lib/` and
 * the U15 Worker image from this checkout (`scripts/broker/Dockerfile`), because the in-container `git` wrapper is
 * the Worker CLI built from `lib/`. When the suite cannot run, its title says why instead of passing silently.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build } from 'esbuild'
import { SandboxLedger, sandboxId, sandboxName, type SandboxGeneration } from '../src/app/sandbox.ts'
import { DockerSandbox, NodeRunner, type SandboxSpec } from '../src/app/sandbox-docker.ts'
import { SandboxBroker } from '../src/sandbox/broker.ts'
import { BrokerLayout } from '../src/sandbox/layout.ts'
import { BrokerAudit, OperationRecords } from '../src/sandbox/records.ts'
import { GrantAuthorityStore, GrantReplayCache, grantRecordFor } from '../src/sandbox/grant.ts'
import { fetchRefsOf, pushRefsOf } from '../src/sandbox/git.ts'
import { DispatchAuthority, WatermarkFileProbe } from '../src/sandbox/dispatch.ts'
import { SandboxGit, type GitGate } from '../src/sandbox/git.ts'
import { SandboxCapacity } from '../src/sandbox/capacity.ts'
import { prepareSandboxWorkspace, sandboxWorkspaceProbeScript, verifySandboxWorkspace } from '../src/sandbox/workspace.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const enabled = process.env.DSH_SANDBOX_DOCKER === '1'
const IMAGE = process.env.DSH_SANDBOX_IMAGE ?? 'dsh-superagent-worker:test'
const GIT = '/usr/bin/git'
const SAFE_PATH = '/usr/local/bin:/usr/bin:/bin'
const GIT_ENV = { PATH: SAFE_PATH, GIT_AUTHOR_NAME: 'Seed', GIT_AUTHOR_EMAIL: 'seed@example.com',
  GIT_COMMITTER_NAME: 'Seed', GIT_COMMITTER_EMAIL: 'seed@example.com', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
const git = (cwd: string, args: string[]): string => execFileSync(GIT, args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
const docker = (args: string[], options: { input?: string; timeout?: number } = {}): { code: number; stdout: string; stderr: string } => {
  const result = spawnSync('docker', args, { encoding: 'utf8', input: options.input, timeout: options.timeout ?? 120_000 })
  return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}


/** The check's source: the host-side refusal check, bundled before it runs in the image. */
const CHECK_SOURCE = join(ROOT, 'tests', 'fixtures', 'sandbox-workspace-check.ts')

/**
 * Makes a mirror the bind exposes readable for the container user, as the runtime's read-only mount serves it:
 * directories 0755, files 0644, skipping anything this user cannot change (a directory a container user created).
 */
function openMirror(root: string): void {
  const visit = (path: string): void => {
    let stats
    try { stats = lstatSync(path) } catch { return }
    if (stats.isDirectory()) {
      for (const entry of readdirSync(path)) visit(join(path, entry))
      try { chmodSync(path, 0o755) } catch { /* owner differs */ }
    } else if (stats.isFile()) {
      try { chmodSync(path, 0o644) } catch { /* owner differs */ }
    }
  }
  visit(root)
}

/** Why this machine cannot run the suite, or undefined when it can. */
function unavailable(): string | undefined {
  if (!enabled) return 'not run: set DSH_SANDBOX_DOCKER=1'
  const info = docker(['info', '--format', '{{json .SecurityOptions}}'])
  if (info.code !== 0) return 'not run: docker is unavailable'
  if (!(JSON.parse(info.stdout) as string[]).includes('name=rootless')) return 'not run: the Docker daemon is not rootless'
  return undefined
}
const skipped = unavailable()

describe.skipIf(skipped !== undefined)(`#304 sandbox workspace over the real container path (${skipped ?? 'DSH_SANDBOX_DOCKER=1'})`, () => {
  const created = new Set<string>()
  let base: string
  let remote: string
  let layout: ReturnType<BrokerLayout['forAssignment']>
  let brokerFs: string
  let containerId: string
  let ticketId: string
  let assignmentId: string
  let directory: string
  const generation: SandboxGeneration = { ticketId: 'ticket304', assignmentId: 'assignment304', generation: 1 }
  let broker: SandboxBroker
  let secret: Buffer
  let binding: string
  const headBranch = 'agent/fix-304'
  /**
   * Where the container sees the mirror: the runtime's `/run/dsh-git/origin.git`, under a fixture root mounted as
   * the container's `/run` (Docker's own `/run` is a root-owned tmpfs the container user cannot traverse).
   */
  const mirrorPath = '/run/dsh-git/origin.git'
  const probePlan = () => ({ directory, base: { branch: 'main' }, branch: headBranch,
    mirror: { host: layout?.mirror ?? '', container: mirrorPath } })

  afterAll(() => {
    for (const name of created) docker(['rm', '-f', name])
    if (base) {
      if (!process.env.DSH304_KEEP) rmSync(base, { recursive: true, force: true })
    }
  })

  beforeAll(async () => {
    // A container this fixed generation left behind (a killed run) would block the deterministic name.
    for (const name of docker(['ps', '-aq', '--filter', 'name=dsh-sandbox']).stdout.split('\n').filter(Boolean)) docker(['rm', '-f', name])
    base = realpathSync(mkdtempSync(join('/tmp', 'dsh304-')))
    // The fixture's containers run as this user inside the rootless user namespace; they must be able to traverse
    // and bind the fixture directory, so it is not the private 0700 a temp directory starts with.
    chmodSync(base, 0o755)
    ticketId = generation.ticketId
    assignmentId = generation.assignmentId
    // The deployment's repository: a bare remote on a host path the container never sees.
    remote = join(base, 'remote.git')
    execFileSync(GIT, ['init', '-q', '--bare', '-b', 'main', remote])
    const seed = join(base, 'seed')
    mkdirSync(seed)
    git(seed, ['init', '-q', '-b', 'main'])
    writeFileSync(join(seed, 'README.md'), 'seed\n')
    git(seed, ['add', '.'])
    git(seed, ['commit', '-qm', 'initial'])
    git(seed, ['remote', 'add', 'origin', remote])
    git(seed, ['push', '-q', 'origin', 'main'])
    // The Worker image from this checkout: its git wrapper is the Worker CLI built from lib/.
    const built = spawnSync('pnpm', ['build'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, PATH: `${process.env.HOME}/.local/bin:${process.env.PATH}` } })
    expect(built.status, built.stderr).toBe(0)
    // Not `-q`: the quiet build's progress stream stalls when its output is piped by the test runner.
    const image = spawnSync('docker', ['build', '-f', join(ROOT, 'scripts', 'broker', 'Dockerfile'), '-t', IMAGE, ROOT],
      { encoding: 'utf8', env: { ...process.env, BUILDKIT_PROGRESS: 'plain' }, timeout: 900_000 })
    expect(image.status, image.stderr).toBe(0)
    // The broker layout, as the runtime lays it out per Assignment.
    brokerFs = join(base, 'broker-fs')
    mkdirSync(brokerFs, { mode: 0o700 })
    // The broker layout, as the runtime lays it out, with the Assignment mirror at the container's own path
    // (`mirrorPath`): the container mounts the directory behind it at `/run` (a fixture root, see `docker-run`), so the preparation reads the
    // mirror, and its refs, at exactly the path it will use inside the container.
    // A bind mount keeps the source's modes, but the container user inside the rootless user namespace may not
    // traverse a directory the fixture's user created with 0700. The two directories the container walks to reach
    // the mirror are made world-traversable here; the checkout the preparation creates in the Assignment directory
    // is not touched.
    const mirrorRoot = join(base, 'docker-run')
    mkdirSync(mirrorRoot, { recursive: true, mode: 0o755 })
    chmodSync(mirrorRoot, 0o755)
    layout = { ...new BrokerLayout(brokerFs, mkdtempSync(join('/tmp', 'dsh304sock-'))).forAssignment(assignmentId),
      gitDirectory: join(mirrorRoot, 'dsh-git'), mirror: join(mirrorRoot, 'dsh-git', 'origin.git') }

    const binaries = join(base, 'binaries')
    execFileSync('sh', [join(ROOT, 'scripts', 'broker', 'build.sh'), binaries], { stdio: 'ignore' })
    execFileSync('sh', [join(ROOT, 'scripts', 'bootstrap', 'build.sh'), join(binaries, 'bootstrap')], { stdio: 'ignore' })
    // The container's entrypoint runs as a non-root user here; the bootstrap is executable for it.
    chmodSync(join(binaries, 'bootstrap'), 0o755)
    // `prepareSandboxDirectory` creates the Ticket directory before the preparation runs, as the executor does.
    directory = join(base, 'state', 'work', ticketId)
    mkdirSync(directory, { recursive: true })
    // The container user has to reach the directory through the bind; the runtime's own directories are traversable.
    for (const path of [join(base, 'state'), join(base, 'state', 'work'), directory]) chmodSync(path, 0o755)
    // The host Git pipeline of the Assignment, pinned to the fixture remote instead of github.com.
    const gate: GitGate = {
      runGit: async input => {
        const child = spawnSync(input.gitPath, input.gitArgs, { cwd: input.cwd, env: input.env, encoding: 'utf8' })
        return { code: child.status ?? 1, stdout: child.stdout ?? '', stderr: child.stderr ?? '', unit: input.unit, leaderPid: 0,
          leaderStarttime: '1', cgroupPath: input.unit, stdoutAborted: false, stdoutBytes: (child.stdout ?? '').length }
      },
      confirmTermination: async () => ({ state: 'terminated' }),
      killScope: async () => {},
    }
    const gitGrant = { ticketId, generation: 1, repository: 'owner/name', baseBranch: 'main', headBranch }
    // `keepDirectoryModes`: the fixture's container user must read the mirror through the bind, so the fixture itself
    // sets the modes (see `openMirror`); production always has the broker own 0700 directories.
    const pipeline = new SandboxGit({
      layout, brokerFs, grant: gitGrant, gitPath: GIT, execution: 'direct', gate, keepDirectoryModes: true,
      capacity: new SandboxCapacity({ memTotal: () => 8 * 1024 ** 3, memAvailable: () => 4 * 1024 ** 3, freeBytes: () => 64 * 1024 ** 3, mirrorFuture: () => 0 }),
      records: new OperationRecords(join(brokerFs, 'operations')), instanceId: 'instance304', brokerPid: process.pid,
      brokerStarttime: '1', githubCli: '/bin/true', host: { hostHome: join(base, 'host-home') }, remoteUrl: remote,
    })
    // The preparation's first step, as `WorkerSandboxes.refreshMirror` performs it: the host pipeline fetches the
    // granted refs into the Assignment mirror the container reads, creating the mount directory with it.
    await pipeline.fetch(fetchRefsOf(gitGrant), { mount: true })
    expect(existsSync(join(layout.mirror, 'objects'))).toBe(true)
    // The runtime serves the mirror from a read-only mount the container user can read. A bind keeps host modes
    // instead, so the fixture makes the mirror world-readable; a directory the container user created inside the
    // rootless user namespace is not readable by the fixture's host user and is left alone.
    openMirror(layout.gitDirectory)
    // The preparation, as the deployment runs it on the host in the Worker's environment: its Git children are the
    // Worker image's own Git, run here inside the image with the mounts the container gets, so the mirror is at
    // `/run/dsh-git/origin.git` exactly as the Worker will read it. (A deployment whose host Git reads the host path
    // of the mount has the same view of that directory.)
    await prepareSandboxWorkspace({ plan: probePlan(), run: async (argv) => {
      // Absolute sources: the Docker CLI resolves a relative `-v` source against the daemon's root, not this cwd.
      // The preparation's children run as the sandbox's own root (uid 0 inside the rootless user namespace, which
      // owns everything the fixture's user created), as the U16-C container is started with `--user 0:0`.
      const result = docker(['run', '--rm', '--user', '0:0',
        '-v', `${resolve(base)}:${base}`, '-v', `${resolve(join(base, 'docker-run'))}:/run`, '-w', '/', '-e', 'HOME=/tmp',
        ...Object.entries(GIT_ENV).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
        IMAGE, '/bin/sh', '-c', argv[2]!])
      if (result.code !== 0) throw new Error(result.stderr.trim() || `preparation exited with ${result.code}`)
      return result.stdout
    } })
    // The refusal checks run before any container exists, as the service user: inside this fixture's user namespace
    // everything the Worker containers write belongs to the container user, so the fixture checks from that side.
    // One bundled file: the Worker image ships no package for this checkout's modules, and `verifySandboxWorkspace`
    // needs none of them.
    const bundle = join(base, 'check.mjs')
    await build({ entryPoints: [CHECK_SOURCE], bundle: true, platform: 'node', format: 'esm', outfile: bundle, logLevel: 'silent' })
    const check = (target: string) => docker(['run', '--rm', '--user', '0:0',
      '-v', `${resolve(base)}:${base}`, '-v', `${bundle}:${bundle}:ro`, '--entrypoint', 'node', IMAGE, bundle, target])
    const hostCheck = check(directory)
    expect(hostCheck.stderr, hostCheck.stdout).toBe('')
    expect(hostCheck.code).toBe(0)
    // A host worktree — the workspace #304 reported — is refused at provisioning, with no container involved.
    const worktree = join(base, 'missing-worktree')
    execFileSync(GIT, ['-C', join(base, 'seed'), 'worktree', 'add', '-q', '-b', 'agent/host-worktree', worktree])
    const refused = check(worktree)
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('cannot be used by the Worker sandbox')
    // A real broker on the socket the container mounts (the peer helper needs the DSH host process, which this
    // fixture is not, so the helper process is a stand-in that reports this attested-for-test pid).
    secret = Buffer.alloc(32, 9)
    // The Ticket source the grant authority and the dispatch authority re-read on every request: a live Ticket with
    // this Assignment, so the binding is current.
    const grants = new GrantAuthorityStore({ tickets: { get: (id: string) => id === ticketId ? {
      id: ticketId, title: 't', decisionId: 'd', channels: [], inputs: [], undelivered: [], createdAt: 'x', updatedAt: 'x',
      origin: { triggerId: 'tr', triggerIds: ['tr'] },
      assignments: [{ id: assignmentId, state: 'running', createdAt: 'x' }],
      mandate: { strength: 'explicit', policyVersion: 'v1', basis: {} },
    } as never : undefined } })
    const policy = { ticketId, ticketGeneration: 1, assignmentId, assignmentGeneration: 1, repository: 'owner/name',
      fetchRefs: fetchRefsOf(gitGrant), pushRefs: pushRefsOf(gitGrant), ghRefHeads: [`refs/heads/${headBranch}`],
      principal: { kind: 'worker' as const, instanceId: 'instance304', accountId: 'agent' }, ttlSeconds: 3600 }
    const grant = grants.issue(grantRecordFor(policy, Date.now(), { instanceId: 'instance304' }))
    const watermark = new WatermarkFileProbe(join(base, 'credentials', 'watermark.json'), Buffer.alloc(32, 3))
    mkdirSync(join(base, 'credentials'), { recursive: true, mode: 0o700 })
    grants.advance({ ticketId, ticketGeneration: 1, assignmentGeneration: 1, grantId: grant.grantId, grantGeneration: 1,
      mandateGeneration: 0, policyVersion: 'v1', revocationEpoch: 0 })
    watermark.publish({ revision: grants.authorization().revision, revocationEpoch: 0 }, Date.now())
    const dispatch = new DispatchAuthority({ current: () => grants.authorization(), freshness: watermark, record: () => {} })
    grants.dispatch = dispatch
    // The services the broker resolves for this Assignment; its container id is set once the container exists.
    const services = { assignmentId, ticketId, generation: 1, ticketGeneration: 1, containerId: '', accountId: 'agent',
      git: pipeline, runGh: async () => ({ code: 0, stdout: '', stderr: '' }), runLark: async () => ({ code: 0, stdout: '', stderr: '' }) }
    broker = new SandboxBroker({ layout, instanceId: 'instance304', secret, helperPath: join(binaries, 'dsh-peer-helper'),
      host: { assignment: id => id === assignmentId ? services : undefined, audit: new BrokerAudit(join(brokerFs, 'operations')),
        report() { /* reported to the test's console only when diagnosing the fixture */ },
        grants, replay: new GrantReplayCache(), dispatch: () => dispatch },
      // The real peer-identity helper daemon (`scripts/broker/peer-helper.c`), so the broker verifies the container's
      // own SO_PEERCRED as it does in production.
    })
    // The binding the container's CLI reads next to its capability (the second line of its credential file).
    binding = JSON.stringify({ v: 1, instanceId: 'instance304', ticketId, ticketGeneration: 1, assignmentId, assignmentGeneration: 1,
      accountId: 'agent', grantId: grant.grantId, grantGeneration: 1, fetchRefs: fetchRefsOf(gitGrant), ghRefHeads: [`refs/heads/${headBranch}`] })
    // The broker is started after the container exists (below): the capability and the peer check both name its id.
    const issueCapability = (id: string): string => broker.issueCapability({ ticketId, assignmentId, generation: 1, containerId: id,
      grant: { grantId: grant.grantId, grantGeneration: 1 } })
    // The container, with the mounts the runtime gives it.
    const spec: SandboxSpec = {
      image: (JSON.parse(docker(['image', 'inspect', IMAGE, '--format', '{{json .Id}}']).stdout) as string),
      assignmentDirectory: directory, releaseDirectory: join(base, 'release'), bootstrapPath: join(binaries, 'bootstrap'),
      bootstrapDigest: createHash('sha256').update(readFileSync(join(binaries, 'bootstrap'))).digest('hex'),
      // Root, as the runtime starts a U16-C container: uid 0 inside the user namespace owns what the fixture's user
      // created, so the bootstrap reaches the host's release FIFO and the Worker's `git fetch` reaches the mirror.
      releaseTimeoutSeconds: 60, broker: { socketDirectory: layout.socketDirectory, gitDirectory: layout.gitDirectory },
      containerUser: '0:0',
    }
    const ledger = new SandboxLedger(new class {
      readonly map = new Map<string, unknown>()
      get<V>(name: string): V | undefined { return this.map.get(name) as V | undefined }
      set<V>(name: string, value: V): void { this.map.set(name, value) }
      delete(name: string): void { this.map.delete(name) }
      keys(family: string | { prefix: string }): string[] { const prefix = typeof family === 'string' ? family : family.prefix; return [...this.map.keys()].filter(name => name.startsWith(prefix)) }
      atomic<T>(operation: () => T): T { return operation() }
    }() as never)
    // The runtime's own mounts, plus one the fixture needs: the directory holding the Assignment mirror is the
    // container's `/run`, so `/run/dsh-git/origin.git` is where the host pipeline wrote it.
    const sandbox = new DockerSandbox({ ledger, runner: new NodeRunner(), spec, generationOf: () => 1,
      capability: { token: id => `${issueCapability(id)}\n${binding}`, path: '/tmp/dsh-capability' },
      extraMounts: [{ source: join(base, 'docker-run'), target: '/run' }] })
    // Registered before the start, so a failure anywhere after the container exists still removes it.
    created.add(sandboxName(sandboxId(generation)))
    // The runtime mounts the assignment, release and bootstrap under `/run`; the container here also gets the
    // fixture's mirror root mounted first as `/run`, so the Assignment mirror is at its runtime destination.
    const record = await sandbox.start(generation)
    created.add(record.name)
    containerId = record.containerId!
    // Now the broker serving that container.
    services.containerId = containerId
    await broker.start()
  }, 1_200_000)

  it('runs git status inside the container in the prepared, self-contained checkout', () => {
    const status = docker(['exec', '-w', directory, containerId, 'sh', '-c', 'git status'])
    expect(status.stderr).toBe('')
    expect(status.stdout).toContain(`On branch ${headBranch}`)
    expect(status.stdout).toContain('nothing to commit')
    // The in-container workspace check the Executor runs after the container starts.
    const probe = docker(['exec', '-w', directory, containerId, 'sh', '-c', sandboxWorkspaceProbeScript(probePlan())])
    expect(probe.stderr).toBe('')
    expect(probe.code).toBe(0)
  })

  it('cannot reach the host base clone: nothing of the host repository is mounted or visible', () => {
    const mounts = JSON.parse(docker(['inspect', containerId, '--format', '{{json .Mounts}}']).stdout) as { Source: string }[]
    const sources = mounts.map(mount => realpathSync(mount.Source))
    expect(sources).toContain(realpathSync(directory))
    for (const hostOnly of [remote, join(base, 'seed'), join(base, 'host-home')])
      expect(sources.some(source => hostOnly === source || hostOnly.startsWith(`${source}/`))).toBe(false)
    expect(docker(['exec', containerId, 'sh', '-c', `test -e ${remote} && echo present || echo absent`]).stdout.trim()).toBe('absent')
  })

  it('registers a brokered fetch that populates the local checkout, a local commit, and a brokered push', () => {
    const fetchResult = docker(['exec', '-w', directory, containerId, 'sh', '-c', 'timeout 60 git fetch origin'], { timeout: 90_000 })
    expect(fetchResult.stderr, fetchResult.stdout).toBe('')
    expect(fetchResult.code).toBe(0)
    const commit = docker(['exec', '-w', directory, containerId, 'sh', '-c',
      `git config user.email worker@example.com && git config user.name Worker && echo fix > fix.txt && git add fix.txt && git commit -qm fix && git rev-parse HEAD`])
    expect(commit.stderr).toBe('')
    const head = commit.stdout.trim()
    const pushed = docker(['exec', '-w', directory, containerId, 'sh', '-c', `git push origin ${headBranch}`])
    expect(pushed.stderr, pushed.stdout).toBe('')
    expect(pushed.code).toBe(0)
    // The push landed on the deployment's remote, through the broker's import.
    expect(git(remote, ['rev-parse', `refs/heads/${headBranch}`])).toBe(head)
  })
})
