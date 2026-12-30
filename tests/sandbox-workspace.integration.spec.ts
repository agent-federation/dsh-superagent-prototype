/**
 * #304 over the real container path: an Assignment workspace prepared the way a sandbox-enabled deployment prepares
 * it, started in a real rootless Docker container, and used through the in-container Worker CLI (`git status`, a
 * brokered fetch, a local commit, a brokered push) against the real broker and the real host Git pipeline, plus the
 * refusal of a workspace the container cannot use and the absence of any host repository from the container.
 *
 * Like `tests/sandbox-docker.integration.spec.ts`, it runs only with `DSH_SANDBOX_DOCKER=1`. It builds `lib/` and
 * the U15 Worker image from this checkout (`scripts/broker/Dockerfile`), because the in-container `git` wrapper is
 * the Worker CLI built from `lib/`. When the suite cannot run, its title says why instead of passing silently.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync,
  statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { SandboxLedger, sandboxId, sandboxName, type SandboxGeneration } from '../src/app/sandbox.ts'
import { DockerSandbox, NodeRunner, type SandboxSpec } from '../src/app/sandbox-docker.ts'
import { SandboxBroker } from '../src/sandbox/broker.ts'
import { BrokerLayout } from '../src/sandbox/layout.ts'
import { BrokerAudit, OperationRecords } from '../src/sandbox/records.ts'
import { GrantAuthorityStore, GrantReplayCache, grantRecordFor } from '../src/sandbox/grant.ts'
import { DispatchAuthority, WatermarkFileProbe } from '../src/sandbox/dispatch.ts'
import { SandboxGit, fetchRefsOf, pushRefsOf, type GitGate } from '../src/sandbox/git.ts'
import { SandboxCapacity } from '../src/sandbox/capacity.ts'
import { prepareSandboxWorkspace, sandboxWorkspaceProbeScript, verifySandboxWorkspace } from '../src/sandbox/workspace.ts'
import { socketDir, tempRoot } from './fixtures/tmp.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const enabled = process.env.DSH_SANDBOX_DOCKER === '1'
const IMAGE = process.env.DSH_SANDBOX_IMAGE ?? 'dsh-superagent-worker:test'
const GIT = '/usr/bin/git'
const SAFE_PATH = '/usr/local/bin:/usr/bin:/bin'
const GIT_ENV = { PATH: SAFE_PATH, GIT_AUTHOR_NAME: 'Seed', GIT_AUTHOR_EMAIL: 'seed@example.com', GIT_COMMITTER_NAME: 'Seed',
  GIT_COMMITTER_EMAIL: 'seed@example.com', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
const git = (cwd: string, args: string[]): string => execFileSync(GIT, args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
const docker = (args: string[], options: { timeout?: number } = {}): { code: number; stdout: string; stderr: string } => {
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: options.timeout ?? 120_000 })
  return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}
/** The check's source: the host-side refusal check, bundled before it runs beside the image's Node. */
const CHECK_SOURCE = join(ROOT, 'tests', 'fixtures', 'sandbox-workspace-check.ts')
/** Per-run mount copies live at a world-traversable path; the rootless container user must reach them through a bind. */
const MOUNTS = tempRoot('dsh304m-')
/** The mirror's path inside the container, the runtime's mount destination. */
const MIRROR_PATH = '/run/dsh-git/origin.git'

/** Why this machine cannot run the suite, or undefined when it can. */
function unavailable(): string | undefined {
  if (!enabled) return 'not run: set DSH_SANDBOX_DOCKER=1'
  const info = docker(['info', '--format', '{{json .SecurityOptions}}'])
  if (info.code !== 0) return 'not run: docker is unavailable'
  if (!(JSON.parse(info.stdout) as string[]).includes('name=rootless')) return 'not run: the Docker daemon is not rootless'
  return undefined
}
const skipped = unavailable()

/** The container's socket directory: the broker's published socket, reachable under a world-traversable path. */
function socketMount(brokerSocketDirectory: string): string {
  // The broker keeps its own socket directory private (`ensurePrivateDirectory` requires 0700 on a restart), so the
  // container gets another directory at the same level: a hard link shares the socket's inode, so it still reaches the
  // helper, and this directory is traversable.
  const parent = dirname(brokerSocketDirectory)
  const directory = join(parent, `container-${randomBytes(4).toString('hex')}`)
  mkdirSync(directory, { mode: 0o755 })
  chmodSync(parent, 0o755)
  linkSync(join(brokerSocketDirectory, 'broker.sock'), join(directory, 'broker.sock'))
  chmodSync(join(directory, 'broker.sock'), 0o666)
  return directory
}

/**
 * A copy of one broker mount for the fixture's container. A bind keeps host modes and the rootless container user
 * cannot read the broker's 0600/0700 files, so the copy is made readable: directories 0755, files 0644.
 */
function localMount(source: string): string {
  const copy = join(MOUNTS, `${basename(source)}-${randomBytes(4).toString('hex')}`)
  cpSync(source, copy, { recursive: true, verbatimSymlinks: true })
  const open = (path: string): void => {
    const stats = statSync(path)
    if (stats.isDirectory()) {
      for (const entry of readdirSync(path)) open(join(path, entry))
      chmodSync(path, 0o755)
    } else if (stats.isFile()) chmodSync(path, 0o644)
  }
  open(copy)
  return copy
}

describe.skipIf(skipped !== undefined)(`#304 sandbox workspace over the real container path (${skipped ?? 'DSH_SANDBOX_DOCKER=1'})`, () => {
  const created = new Set<string>()
  const generation: SandboxGeneration = { ticketId: 'ticket304', assignmentId: 'assignment304', generation: 1 }
  const headBranch = 'agent/fix-304'
  let base: string
  let remote: string
  let seed: string
  let brokerFs: string
  let layout: ReturnType<BrokerLayout['forAssignment']>
  let directory: string

  /** The plan the Executor hands the preparation: the host mirror path and the container's mirror path. */
  const plan = () => ({ directory, base: { branch: 'main' }, branch: headBranch, mirror: { host: layout.mirror, container: MIRROR_PATH } })

  /**
   * Removes this fixture's container before each scenario. Every scenario starts a container under the Assignment's
   * deterministic name, so a container left by a failed scenario would otherwise fail the next one with a name
   * conflict; removing it here makes each scenario independent and makes a concurrent run of the same suite fail
   * loudly instead of interleaving records.
   */
  beforeEach(() => {
    const name = sandboxName(sandboxId(generation))
    docker(['rm', '-f', name])
    for (let attempt = 0; attempt < 50 && docker(['inspect', name]).code === 0; attempt++) spawnSync('sleep', ['0.1'])
  })

  afterAll(() => {
    for (const name of created) docker(['rm', '-f', name])
    rmSync(MOUNTS, { recursive: true, force: true })
    if (base) rmSync(base, { recursive: true, force: true })
  })

  beforeAll(async () => {
    // A container this fixed generation left behind (a killed run) would block the deterministic name.
    for (const name of docker(['ps', '-aq', '--filter', 'name=dsh-sandbox']).stdout.split('\n').filter(Boolean)) docker(['rm', '-f', name])
    base = realpathSync(tempRoot('dsh304-'))
    // The fixture's containers run as this user inside the rootless user namespace; they must traverse and bind it.
    chmodSync(base, 0o755)
    // The deployment's repository: a bare remote on a host path the container never sees.
    remote = join(base, 'remote.git')
    execFileSync(GIT, ['init', '-q', '--bare', '-b', 'main', remote])
    seed = join(base, 'seed')
    mkdirSync(seed)
    git(seed, ['init', '-q', '-b', 'main'])
    writeFileSync(join(seed, 'README.md'), 'seed\n')
    git(seed, ['add', '.'])
    git(seed, ['commit', '-qm', 'initial'])
    git(seed, ['remote', 'add', 'origin', remote])
    git(seed, ['push', '-q', 'origin', 'main'])
    // Phase markers on stderr: a hang in this hook is otherwise indistinguishable from a slow build.
    const phase = (name: string): void => { process.stderr.write(`phase: ${name}\n`) }
    phase('git-fixture')
    // The Worker image from this checkout: its git wrapper is the Worker CLI built from lib/.
    phase('lib')
    const built = spawnSync('pnpm', ['build'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, PATH: `${process.env.HOME}/.local/bin:${process.env.PATH}` } })
    expect(built.status, built.stderr).toBe(0)
    phase('image')
    // Not `-q`: the quiet build's progress stream stalls when its output is piped by the test runner.
    const image = spawnSync('docker', ['build', '-f', join(ROOT, 'scripts', 'broker', 'Dockerfile'), '-t', IMAGE, ROOT],
      { encoding: 'utf8', env: { ...process.env, BUILDKIT_PROGRESS: 'plain' }, timeout: 900_000 })
    expect(image.status, image.stderr).toBe(0)
    phase('binaries')
    // The broker layout, as the runtime lays it out: the Assignment mirror at its host path, served at `/run/dsh-git`.
    brokerFs = join(base, 'broker-fs')
    mkdirSync(brokerFs, { mode: 0o700, recursive: true })
    layout = new BrokerLayout(brokerFs, socketDir('dsh304sock-')).forAssignment(generation.assignmentId)
    const binaries = join(base, 'binaries')
    execFileSync('sh', [join(ROOT, 'scripts', 'broker', 'build.sh'), binaries], { stdio: 'ignore' })
    execFileSync('sh', [join(ROOT, 'scripts', 'bootstrap', 'build.sh'), join(binaries, 'bootstrap')], { stdio: 'ignore' })
    phase('binaries-built')
    // The container's entrypoint here runs as the container root of the rootless user namespace; the bootstrap must
    // be executable for it, and the fixture's own directories traversable.
    chmodSync(join(binaries, 'bootstrap'), 0o755)
    directory = join(base, 'state', 'work', generation.ticketId)
    mkdirSync(directory, { recursive: true })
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
    const gitGrant = { ticketId: generation.ticketId, generation: 1, repository: 'owner/name', baseBranch: 'main', headBranch }
    const pipeline = new SandboxGit({
      layout, brokerFs, grant: gitGrant, gitPath: GIT, execution: 'direct', gate,
      capacity: new SandboxCapacity({ memTotal: () => 8 * 1024 ** 3, memAvailable: () => 4 * 1024 ** 3, freeBytes: () => 64 * 1024 ** 3, mirrorFuture: () => 0 }),
      records: new OperationRecords(join(brokerFs, 'operations')), instanceId: 'instance304', brokerPid: process.pid,
      brokerStarttime: '1', githubCli: '/bin/true', host: { hostHome: join(base, 'host-home') }, remoteUrl: remote,
    })
    // The preparation's first step, as `WorkerSandboxes.refreshMirror` performs it: the host pipeline fetches the
    // granted refs into the Assignment mirror, creating the directory the container mounts with it.
    await pipeline.fetch(fetchRefsOf(gitGrant), { mount: true })
    expect(existsSync(join(layout.mirror, 'objects'))).toBe(true)
    // The preparation, exactly as the deployment runs it: on the host, as this user, reading the mirror at its host
    // path and recording the container's path as origin.
    await prepareSandboxWorkspace({ plan: plan(), run: async (argv) => execFileSync('/bin/sh', ['-c', argv[2]!],
      { cwd: '/', env: { ...process.env, ...GIT_ENV, DSH_SUPERAGENT_DIR: directory }, encoding: 'utf8' }) })
    verifySandboxWorkspace(directory)
    // The refusal checks run with the image's Node beside this checkout's build: a prepared workspace passes, and a
    // host worktree — the workspace #304 reported — is refused before any container exists.
    const bundle = join(base, 'check.mjs')
    await build({ entryPoints: [CHECK_SOURCE], bundle: true, platform: 'node', format: 'esm', outfile: bundle, logLevel: 'silent' })
    const check = (target: string) => docker(['run', '--rm', '--user', '0:0', '-v', `${resolve(base)}:${base}`,
      '-v', `${bundle}:${bundle}:ro`, '--entrypoint', 'node', IMAGE, bundle, target])
    const worktree = join(base, 'host-worktree')
    execFileSync(GIT, ['-C', seed, 'worktree', 'add', '-q', '-b', 'agent/host-worktree', worktree])
    // The host view refuses it outright, and so does the image's Node; neither needs a container of the Assignment.
    expect(() => verifySandboxWorkspace(worktree)).toThrow(/cannot be used by the Worker sandbox/)
    const refused = check(worktree)
    expect(refused.code).not.toBe(0)
    expect(refused.stderr).toContain('cannot be used by the Worker sandbox')
    // The prepared workspace passes the same check where it will be used: through the image's Node, inside the
    // container's view of the mounts (a short-lived container holding the Assignment directory).
    const checked = docker(['run', '--rm', '--user', '0:0', '-v', `${resolve(base)}:${base}`, '-v', `${bundle}:${bundle}:ro`,
      '--entrypoint', 'node', IMAGE, bundle, directory])
    expect(checked.stderr, checked.stdout).toBe('')
    expect(checked.code).toBe(0)
    // The broker state a container acts under: a live Ticket/Assignment, one grant, and the dispatch authority.
    secret = Buffer.alloc(32, 9)
    grants = new GrantAuthorityStore({ tickets: { get: (id: string) => id === generation.ticketId ? {
      id: generation.ticketId, title: 't', decisionId: 'd', channels: [], inputs: [], undelivered: [], createdAt: 'x', updatedAt: 'x',
      origin: { triggerId: 'tr', triggerIds: ['tr'] }, assignments: [{ id: generation.assignmentId, state: 'running', createdAt: 'x' }],
      mandate: { strength: 'explicit', policyVersion: 'v1', basis: {} },
    } as never : undefined } })
    const policy = { ticketId: generation.ticketId, ticketGeneration: 1, assignmentId: generation.assignmentId, assignmentGeneration: 1,
      repository: 'owner/name', fetchRefs: fetchRefsOf(gitGrant), pushRefs: pushRefsOf(gitGrant), ghRefHeads: [`refs/heads/${headBranch}`],
      principal: { kind: 'worker' as const, instanceId: 'instance304', accountId: 'agent' }, ttlSeconds: 3600 }
    grant = grants.issue(grantRecordFor(policy, Date.now(), { instanceId: 'instance304' }))
    const watermark = new WatermarkFileProbe(join(base, 'credentials', 'watermark.json'), Buffer.alloc(32, 3))
    mkdirSync(join(base, 'credentials'), { recursive: true, mode: 0o700 })
    grants.advance({ ticketId: generation.ticketId, ticketGeneration: 1, assignmentGeneration: 1, grantId: grant.grantId, grantGeneration: 1,
      mandateGeneration: 0, policyVersion: 'v1', revocationEpoch: 0 })
    watermark.publish({ revision: grants.authorization().revision, revocationEpoch: 0 }, Date.now())
    dispatch = new DispatchAuthority({ current: () => grants!.authorization(), freshness: watermark, record: () => {} })
    grants.dispatch = dispatch
    // The broker services of the Assignment: the gate is pinned to the fixture remote, so these are tests' own copies of
    // what `WorkerSandboxes.servicesFor` builds.
    services = { assignmentId: generation.assignmentId, ticketId: generation.ticketId, generation: 1, ticketGeneration: 1, containerId: 'a'.repeat(64),
      accountId: 'agent', git: pipeline, runGh: async () => ({ code: 0, stdout: '', stderr: '' }), runLark: async () => ({ code: 0, stdout: '', stderr: '' }) }
    binding = JSON.stringify({ v: 1, instanceId: 'instance304', ticketId: generation.ticketId, ticketGeneration: 1,
      assignmentId: generation.assignmentId, assignmentGeneration: 1, accountId: 'agent', grantId: grant.grantId, grantGeneration: 1,
      fetchRefs: fetchRefsOf(gitGrant), ghRefHeads: [`refs/heads/${headBranch}`] })
  }, 1_200_000)

  let secret: Buffer
  let grants: GrantAuthorityStore
  let dispatch: DispatchAuthority
  let services: { containerId: string } & Record<string, unknown>
  let binding: string
  let grant: ReturnType<GrantAuthorityStore['issue']>

  /**
   * Starts the broker of one Assignment and, once its helper publishes the socket, a container with the mounts the
   * runtime gives it. The socket and the mirror are copied at creation, as the runtime binds them there.
   */
  async function open(): Promise<{ id: string; broker: SandboxBroker }> {
    // The broker starts first: the capability delivered at start is one it issued, and the socket it publishes is the
    // one the container's mount copy holds.
    const serving = new SandboxBroker({ layout, instanceId: 'instance304', secret, helperPath: join(base, 'binaries', 'dsh-peer-helper'),
      // The helper's environment is the broker's, plus the diagnostic when this run asked for it, so a run with
      // DSH_BROKER_PEER_DIAGNOSTIC=1 prints the helper's own accept-time record and the broker's trace together.
      host: { peerDiagnostic: process.env.DSH_BROKER_PEER_DIAGNOSTIC === '1',
        assignment: id => id === generation.assignmentId ? services as never : undefined,
        audit: new BrokerAudit(join(brokerFs, 'operations')), grants, replay: new GrantReplayCache(), dispatch: () => dispatch } })
    process.stderr.write('phase: broker-start\n')
    await serving.start()
    process.stderr.write('phase: broker-started\n')
    // The socket directory exists from here on (start creates it before the helper publishes the socket).
    const spec: SandboxSpec = {
      image: JSON.parse(docker(['image', 'inspect', IMAGE, '--format', '{{json .Id}}']).stdout) as string,
      assignmentDirectory: directory, releaseDirectory: join(base, 'release'), bootstrapPath: join(base, 'binaries', 'bootstrap'),
      bootstrapDigest: createHash('sha256').update(readFileSync(join(base, 'binaries', 'bootstrap'))).digest('hex'),
      // Root, as the runtime starts a U16-C container: uid 0 inside the user namespace owns what this user created.
      releaseTimeoutSeconds: 60, containerUser: '0:0',
      // The socket directory the container gets: the broker's published socket, hard-linked (a copied socket file is
      // dead) into a world-traversable directory, because a bind keeps the broker's 0700 socket directory unreadable.
      // The mirror gets a readable copy, since a bind keeps its host modes too.
      broker: { socketDirectory: socketMount(layout.socketDirectory), gitDirectory: localMount(layout.gitDirectory) },
    }
    const ledger = new SandboxLedger(new class {
      readonly map = new Map<string, unknown>()
      get<V>(name: string): V | undefined { return this.map.get(name) as V | undefined }
      set<V>(name: string, value: V): void { this.map.set(name, value) }
      delete(name: string): void { this.map.delete(name) }
      keys(family: string | { prefix: string }): string[] { const prefix = typeof family === 'string' ? family : family.prefix; return [...this.map.keys()].filter(name => name.startsWith(prefix)) }
      atomic<T>(operation: () => T): T { return operation() }
    }() as never)
    // Registered before the start, so a failure anywhere after the container exists still removes it.
    created.add(sandboxName(sandboxId(generation)))
    const id = await new DockerSandbox({ ledger, runner: new NodeRunner(), spec, generationOf: () => 1,
      capability: { token: container => `${serving.issueCapability({ ticketId: generation.ticketId, assignmentId: generation.assignmentId,
        generation: 1, containerId: container, grant: { grantId: grant.grantId, grantGeneration: 1 } })}\n${binding}`, path: '/tmp/dsh-capability' } })
      .start(generation).then(record => { created.add(record.name); return record.containerId! })
    services.containerId = id
    process.stderr.write('phase: container-started\n')
    return { id, broker: serving }
  }


  it('runs git status inside the container, in the prepared self-contained checkout', async () => {
    const { id, broker } = await open()
    try {
      const status = docker(['exec', '-w', directory, id, 'sh', '-c', 'git status'])
      expect(status.stderr).toBe('')
      expect(status.stdout).toContain(`On branch ${headBranch}`)
      expect(status.stdout).toContain('nothing to commit')
      // The in-container workspace check the Executor runs after the container starts.
      const probe = docker(['exec', '-w', directory, id, 'sh', '-c', sandboxWorkspaceProbeScript(plan(), { recovered: true })])
      expect(probe.stderr).toBe('')
      expect(probe.code).toBe(0)
    } finally {
      // Each scenario starts its own container for the same Assignment generation: it is removed before the next.
      await broker.stop()
      docker(['rm', '-f', id])
    }
  })

  it('cannot reach the host base clone: no host repository is mounted, and its path does not exist inside', async () => {
    const { id, broker } = await open()
    try {
      const mounts = JSON.parse(docker(['inspect', id, '--format', '{{json .Mounts}}']).stdout) as { Source: string }[]
      const sources = mounts.map(mount => realpathSync(mount.Source))
      expect(sources).toContain(realpathSync(directory))
      for (const hostOnly of [remote, seed, join(base, 'host-home')])
        expect(sources.some(source => hostOnly === source || hostOnly.startsWith(`${source}/`))).toBe(false)
      expect(docker(['exec', id, 'sh', '-c', `test -e ${remote} && echo present || echo absent`]).stdout.trim()).toBe('absent')
      // The base clone the host-mode prepare command would have used is nowhere inside either.
      expect(docker(['exec', id, 'sh', '-c', `find / -maxdepth 4 -name '*.git' 2>/dev/null | head -3`]).stdout).not.toContain(remote)
    } finally {
      // Each scenario starts its own container for the same Assignment generation: it is removed before the next.
      await broker.stop()
      docker(['rm', '-f', id])
    }
  })

  it('a brokered fetch populates the checkout, a local commit succeeds, and a brokered push succeeds', { timeout: 300_000 }, async () => {
    const { id, broker } = await open()
    try {
      // The Worker CLI in the image asks the broker to refresh the Assignment mirror, then fetches from the mount.
      const fetched = docker(['exec', '-w', directory, id, 'sh', '-c', 'timeout 30 git fetch origin'], { timeout: 60_000 })
      // The refusal names what the broker decided, so a failure here says which side refused (the broker's peer
      // verification reports `dsh-broker: peer_not_found: …` where the kernel reports no host-visible peer). With
      // `DSH_BROKER_PEER_DIAGNOSTIC=1` the broker also logs the peer facts it received (pid, uid, cgroup).
      expect(fetched.stderr, fetched.stdout).toBe('')
      expect(fetched.code).toBe(0)
      expect(docker(['exec', '-w', directory, id, 'sh', '-c', 'git rev-parse --verify refs/remotes/origin/main']).code).toBe(0)
      // A local commit, as a Worker makes one.
      const commit = docker(['exec', '-w', directory, id, 'sh', '-c', 'git config user.email worker@example.com && '
        + 'git config user.name Worker && echo fix > fix.txt && git add fix.txt && git commit -qm fix && git rev-parse HEAD'])
      expect(commit.stderr).toBe('')
      const head = commit.stdout.trim()
      // The brokered push carries the branch through the broker's bundle import to the deployment's remote.
      const pushed = docker(['exec', '-w', directory, id, 'sh', '-c', `timeout 60 git push origin ${headBranch}`], { timeout: 90_000 })
      expect(pushed.stderr, pushed.stdout).toBe('')
      expect(pushed.code).toBe(0)
      expect(git(remote, ['rev-parse', `refs/heads/${headBranch}`])).toBe(head)
    } finally {
      // Each scenario starts its own container for the same Assignment generation: it is removed before the next.
      await broker.stop()
      docker(['rm', '-f', id])
    }
  })
})
