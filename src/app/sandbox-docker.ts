/**
 * Rootless Docker backend for Worker execution sandboxes.
 *
 * The container is never asked to attest itself: the host compares what Docker configured
 * (inspection) with what is actually in effect for the started init process (`/proc`), and
 * with the mounted target's identity. The bootstrap is released through a host-held FIFO,
 * so host death closes the last writer and the bootstrap reads EOF.
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, readSync, rmSync, writeSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import type { SandboxGeneration, SandboxRecord } from './sandbox.ts'
import { SandboxLedger, SandboxStateError, current, reconcilePlan, sandboxId, sandboxName } from './sandbox.ts'
import { BROKER_DESTINATION, CAPABILITY_PATH, MIRROR_DESTINATION } from '../sandbox/layout.ts'

/** One completed command. A non-zero exit is a result, not a rejection. */
export interface CommandResult { code: number; stdout: string; stderr: string }
/** Runs a host command (the Docker CLI in production). `env` and `stdin` are optional additions used by the sandbox. */
export interface SandboxRunner {
  run(argv: string[], options?: { signal?: AbortSignal; timeoutMs?: number; env?: NodeJS.ProcessEnv; stdin?: string }): Promise<CommandResult>
}
/** What a container is created from. `image` is an immutable digest reference. */
export interface SandboxSpec {
  image: string
  assignmentDirectory: string
  bootstrapPath: string
  bootstrapDigest: string
  releaseDirectory: string
  releaseTimeoutSeconds: number
  /** Container user, when the deployment needs one (a rootful/userns-remap profile); unset under rootless Docker. */
  containerUser?: string
  /**
   * Per-Assignment broker mounts (U16-C): the socket directory (containing only broker.sock) is
   * mounted read-only at /run/dsh-broker, the mirror directory (containing only origin.git) at
   * /run/dsh-git. Both must already exist before the container starts.
   */
  broker?: { socketDirectory: string; gitDirectory: string }
  /** Path inside the container where the per-Assignment capability is written (default /tmp/dsh-capability). */
  capabilityPath?: string
  /** Absolute path inside the image of the host-built capability writer (default /usr/local/bin/dsh-write-capability). */
  capabilityWriter?: string
}
/** Host-side identity of the started init process, bracketed by re-reads. */
export interface ProcessFacts {
  pid: number
  starttime: string
  cgroup: string
  nspid: string
  uidMap: string
}
/** Facts the digest-pinned bootstrap reports from inside the container's namespaces. */
export interface ProbeFacts {
  target: { dev: number; ino: number }
  uid: number
  gid: number
  capEff: string
  interfaces: string[]
  uidMap: string
  mountInfo: string
}
/** The subset of `docker inspect` this backend reads. */
export interface ContainerInspect {
  Id: string
  Image: string
  Name: string
  Config: { Image: string; Entrypoint: string[] | null; Cmd: string[] | null; OpenStdin: boolean; User: string; Labels: Record<string, string> }
  HostConfig: {
    NetworkMode: string; PidMode: string; IpcMode: string; Privileged: boolean; CapDrop: string[]; SecurityOpt: string[]
    ReadonlyRootfs: boolean; PidsLimit: number | null; Memory: number; NanoCpus: number
  }
  State: { Pid: number; Running: boolean; Status: string }
  /** The mounts actually configured on the container (not HostConfig.Mounts, whose rows use Target). */
  Mounts: { Type: string; Source: string; Destination: string; RW: boolean }[]
}
/** Everything attestation compares: Docker's configuration, the host-visible process identity, the in-container probe and the held directory. */
export interface AttestationInput { inspect: ContainerInspect; process: ProcessFacts; probe: ProbeFacts; expected: ExpectedSandbox
  held: { dev: number; ino: number }; hostUid: number }
/** What the host expects the container to be. */
export interface ExpectedSandbox {
  containerId: string
  /** The immutable image reference the container was created from. */
  image: string
  /** The local image ID that reference resolved to when the container was created. */
  imageId: string
  entrypoint: string
  args: string[]
  labels: Record<string, string>
  assignmentDirectory: string
  releaseDirectory: string
  bootstrapPath: string
  bootstrapDigest: string
  user?: string
  /** Broker mount sources when the sandbox mounts the broker socket and mirror directories. */
  broker?: { socketDirectory: string; gitDirectory: string }
  /** Further mounts the container was created with, as recorded when it was created (test fixtures only). */
  extraMounts?: { source: string; target: string; rw: boolean }[]
}

/** Where the release FIFO directory is mounted in the container. */
export const RELEASE_DESTINATION = '/run/dsh-release'
/** Where the host-built bootstrap executable is mounted in the container. */
export const BOOTSTRAP_DESTINATION = '/run/dsh-bootstrap/bootstrap'
/** Fixed resource limits, applied at creation and attested on the running container. */
export const SANDBOX_LIMITS = { pids: 512, memoryBytes: 2 * 1024 ** 3, nanoCpus: 2_000_000_000 } as const
/** Default in-container capability writer, supplied by the digest-pinned Worker image (U15). */
export const DEFAULT_CAPABILITY_WRITER = '/usr/local/bin/dsh-write-capability'
/** Default path of the per-Assignment capability inside the container's existing /tmp tmpfs. */
export const DEFAULT_CAPABILITY_PATH = CAPABILITY_PATH

/** The FIFO creator at a fixed path; PATH is not trusted for host commands. */
const MKFIFO = ['/usr/bin/mkfifo', '/bin/mkfifo'].find(candidate => existsSync(candidate))

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')

/** Runs a host command with a timeout, never through a shell. */
export class NodeRunner implements SandboxRunner {
  async run(argv: string[], options: { signal?: AbortSignal; timeoutMs?: number; env?: NodeJS.ProcessEnv; stdin?: string } = {}): Promise<CommandResult> {
    return new Promise(resolve => {
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(argv[0]!, argv.slice(1), { env: options.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'], signal: options.signal })
      } catch (error) {
        resolve({ code: 1, stdout: '', stderr: String(error) })
        return
      }
      let stdout = '', stderr = '', settled = false
      const maxBytes = 16 * 1024 * 1024
      const finish = (code: number): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ code, stdout, stderr })
      }
      const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, options.timeoutMs ?? 60_000)
      timer.unref?.()
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < maxBytes) stdout += chunk.slice(0, maxBytes - stdout.length)
      })
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < maxBytes) stderr += chunk.slice(0, maxBytes - stderr.length)
      })
      child.on('error', error => finish(1))
      child.on('close', code => finish(typeof code === 'number' ? code : 1))
      child.stdin?.on('error', () => { /* the child may exit before reading stdin */ })
      child.stdin?.end(options.stdin !== undefined ? options.stdin : undefined)
    })
  }
}

/** One parsed `mountinfo` row. */
export interface MountInfo { mountPoint: string; options: string[]; fsType: string; source: string; root: string; majorMinor: string }

/** Parses `/proc/<pid>/mountinfo` rows, split at the ` - ` separator. */
export function parseMountInfo(text: string): MountInfo[] {
  return text.split('\n').filter(Boolean).map(line => {
    const [left = '', right = ''] = line.split(' - ')
    const [id, parent, majorMinor, root, mountPoint, options] = left.split(' ')
    const [fsType, source] = right.split(' ')
    return { mountPoint: unescape(mountPoint ?? ''), options: (options ?? '').split(','), fsType: fsType ?? '', source: unescape(source ?? ''), root: root ?? '', majorMinor: majorMinor ?? '' }
  })
}
/** mountinfo octal-escapes spaces and a few characters. */
function unescape(value: string): string { return value.replace(/\\([0-7]{3})/g, (_, code: string) => String.fromCharCode(Number.parseInt(code, 8))) }

/** Whether `target` is `root` or lies below it. */
export function within(root: string, target: string): boolean {
  const path = relative(resolve(root), resolve(target))
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`))
}
/** realpath when the path exists, else a resolved spelling: mount sources must compare by identity. */
function canonicalOrResolved(path: string): string {
  try { return realpathSync.native(path) } catch { return resolve(path) }
}

/**
 * The refusal of an attestation, or undefined when every check holds. Pure over its input so
 * the comparison table is unit-testable; the caller collects the facts.
 */
export function attestationRefusal({ inspect, process, probe, expected, held, hostUid }: AttestationInput): string | undefined {
  const refuse = (why: string) => `Sandbox attestation failed: ${why}`
  if (inspect.Id !== expected.containerId) return refuse('container id differs')
  if (inspect.Config.Image !== expected.image) return refuse('image reference differs')
  if (inspect.Image !== expected.imageId) return refuse('image id differs')
  if (JSON.stringify(inspect.Config.Entrypoint) !== JSON.stringify([expected.entrypoint])) return refuse('entrypoint differs')
  if (JSON.stringify(inspect.Config.Cmd) !== JSON.stringify(expected.args)) return refuse('arguments differ')
  if (expected.user !== undefined && inspect.Config.User !== expected.user) return refuse('container user differs')
  for (const [name, value] of Object.entries(expected.labels)) if (inspect.Config.Labels[name] !== value) return refuse(`label ${name} differs`)
  const host = inspect.HostConfig
  if (host.NetworkMode !== 'none') return refuse('network mode is not none')
  if (host.PidMode === 'host' || host.IpcMode === 'host' || host.Privileged) return refuse('shares a host namespace or is privileged')
  if (!host.CapDrop.includes('ALL')) return refuse('capabilities are not dropped')
  if (!host.SecurityOpt.some(option => option.includes('no-new-privileges'))) return refuse('no-new-privileges is missing')
  if (!host.ReadonlyRootfs) return refuse('root filesystem is writable')
  if (host.PidsLimit !== SANDBOX_LIMITS.pids) return refuse('pids limit differs')
  if (host.Memory !== SANDBOX_LIMITS.memoryBytes) return refuse('memory limit differs')
  if (host.NanoCpus !== SANDBOX_LIMITS.nanoCpus) return refuse('cpu limit differs')
  const expectedMounts = new Map<string, { source: string; rw: boolean }>([
    [expected.assignmentDirectory, { source: expected.assignmentDirectory, rw: true }],
    [RELEASE_DESTINATION, { source: expected.releaseDirectory, rw: false }],
    [BOOTSTRAP_DESTINATION, { source: expected.bootstrapPath, rw: false }],
    ...expected.broker ? [
      [BROKER_DESTINATION, { source: expected.broker.socketDirectory, rw: false }] as const,
      [MIRROR_DESTINATION, { source: expected.broker.gitDirectory, rw: false }] as const,
    ] : [],
    ...(expected.extraMounts ?? []).map(mount => [mount.target, { source: mount.source, rw: mount.rw }] as const),
  ])
  /** Mounts Docker itself adds; anything else must be one of the expected three. */
  const standardMounts = new Set(['/proc', '/dev', '/sys', '/etc/resolv.conf', '/etc/hostname', '/etc/hosts',
    '/dev/mqueue', '/dev/shm', '/sys/fs/cgroup', '/run/.containerenv'])
  for (const mount of inspect.Mounts) {
    const wanted = expectedMounts.get(mount.Destination)
    if (wanted) {
      if (canonicalOrResolved(mount.Source) !== canonicalOrResolved(wanted.source) || mount.RW !== wanted.rw) return refuse(`mount ${mount.Destination} differs`)
      expectedMounts.delete(mount.Destination)
    } else if (!standardMounts.has(mount.Destination)) return refuse(`unexpected mount ${mount.Destination}`)
  }
  if (expectedMounts.size) return refuse(`missing mounts: ${[...expectedMounts.keys()].join(', ')}`)
  if (!inspect.State.Running || inspect.State.Pid <= 0) return refuse('init process is not running')
  if (process.pid !== inspect.State.Pid) return refuse('init process pid differs')
  if (!process.cgroup.includes(expected.containerId)) return refuse('init process cgroup does not name the container')
  if (!process.starttime || !process.nspid || !process.uidMap) return refuse('init process identity is unreadable')
  const mounts = parseMountInfo(probe.mountInfo)
  const at = mounts.filter(mount => mount.mountPoint === expected.assignmentDirectory)
  if (at.length !== 1) return refuse(`expected one mount at ${expected.assignmentDirectory}, found ${at.length}`)
  if (!at[0]!.options.includes('rw')) return refuse('Assignment mount is not writable')
  if (probe.target.dev !== held.dev || probe.target.ino !== held.ino) return refuse('mounted Assignment target differs from the held directory')
  if (expected.broker) {
    for (const destination of [BROKER_DESTINATION, MIRROR_DESTINATION]) {
      const mounted = mounts.filter(mount => mount.mountPoint === destination)
      if (mounted.length !== 1) return refuse(`expected one mount at ${destination}, found ${mounted.length}`)
      if (!mounted[0]!.options.includes('ro') || mounted[0]!.options.includes('rw')) return refuse(`${destination} is not read-only`)
    }
  }
  if (!/^0+$/.test(probe.capEff)) return refuse(`effective capabilities are not empty (${probe.capEff})`)
  if (probe.interfaces.join(',') !== 'lo') return refuse(`unexpected network interfaces: ${probe.interfaces.join(',')}`)
  const expectedUser = expected.user === undefined ? undefined : expected.user.split(':')
  const expectedUid = expectedUser === undefined ? undefined : Number(expectedUser[0])
  const expectedGid = expectedUser === undefined ? undefined : Number(expectedUser[1] ?? expectedUser[0])
  if (expectedUid !== undefined && (probe.uid !== expectedUid || probe.gid !== expectedGid)) return refuse('probe user differs')
  const mapping = probe.uidMap.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
    .find(([inside = -1, , count = 0]) => probe.uid >= inside && probe.uid < inside + count)
  if (!mapping) return refuse('probe uid is not mapped')
  const [, outside = -1, count = 0] = mapping
  if (!(hostUid >= outside && hostUid < outside + count)) return refuse('probe uid does not map to the host user')
  return undefined
}

/** Opens `path` as a directory without following a final symlink, resolving the existing ancestors. */
export function openDirectory(path: string): number {
  const resolved = resolve(path)
  const fd = openSync(resolved, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  return fd
}

/** Host-side identity fields of `pid`, re-read around the in-container probe to catch pid reuse. */
export function processIdentity(pid: number): ProcessFacts {
  // `comm` is parenthesized and may contain spaces: parse from the last ')' and
  // then read field 22 (starttime) by its position among the remaining fields.
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const close = stat.lastIndexOf(')')
  const starttime = close < 0 ? '' : stat.slice(close + 2).split(' ')[19] ?? ''
  return { pid,
    starttime,
    cgroup: readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim(),
    nspid: (() => {
      const line = readFileSync(`/proc/${pid}/status`, 'utf8').split('\n').find(entry => entry.startsWith('NSpid:'))
      return line === undefined ? '' : line.slice('NSpid:'.length).trim()
    })(),
    uidMap: readFileSync(`/proc/${pid}/uid_map`, 'utf8').trim() }
}

/** Parses the bootstrap probe's line format; throws on a malformed report. */
export function parseProbe(text: string): ProbeFacts {
  const values = new Map<string, string>()
  const sections = new Map<string, string>()
  for (const chunk of text.split(/(?=^[A-Z]+_BEGIN$)/m)) {
    const match = /^([A-Z]+)_BEGIN\n([\s\S]*?)\n?\1_END$/m.exec(chunk.trim())
    if (match) sections.set(match[1]!, match[2]!)
  }
  for (const line of text.split('\n')) {
    const at = line.indexOf('=')
    if (at > 0 && !line.endsWith('_BEGIN')) values.set(line.slice(0, at), line.slice(at + 1))
  }
  const number = (name: string): number => {
    const value = Number(values.get(name))
    if (!Number.isSafeInteger(value)) throw new SandboxStateError(`Probe report has no valid ${name}`)
    return value
  }
  const interfaces = (values.get('IFACES') ?? '').split(',').filter(Boolean)
  const capEff = (values.get('CAPEFF') ?? '').trim()
  // A missing or malformed capability mask must not read as "no capabilities".
  if (!/^[0-9a-f]{8,16}$/.test(capEff)) throw new SandboxStateError('Probe report has no valid CAPEFF')
  return { target: { dev: number('TARGETDEV'), ino: number('TARGETINO') }, uid: number('UID'), gid: number('GID'),
    capEff, interfaces, uidMap: sections.get('UIDMAP') ?? '',
    mountInfo: sections.get('MOUNTINFO') ?? '' }
}

/** Writes a release line to the host-held FIFO and closes it, so the bootstrap sees EOF afterwards. */
export function releaseThroughFifo(path: string, line: string): void {
  const fd = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK)
  try { writeSync(fd, line) } finally { closeSync(fd) }
}

/** The canonical release line for one generation. */
export const releaseLine = (generation: SandboxGeneration, nonce: string): string =>
  `RELEASE ${generation.ticketId} ${generation.assignmentId} ${generation.generation} ${nonce}\n`

/** Options a deployment provides to the backend. */
export interface DockerSandboxOptions {
  ledger: SandboxLedger
  runner: SandboxRunner
  spec: SandboxSpec
  generationOf(ticketId: string): number | undefined
  now?: () => string
  nonce?: () => string
  /** Absolute path of the Docker CLI (default /usr/bin/docker). */
  dockerBinary?: string
  /**
   * Pinned Docker endpoint (for example unix:///run/user/1003/docker.sock). When set, every Docker
   * command runs with this DOCKER_HOST and an empty DOCKER_CONTEXT instead of an inherited default.
   */
  dockerHost?: string
  /**
   * Per-Assignment capability delivered into the container after attestation and before the release
   * line, through `docker exec -i` stdin. Required when the spec mounts the broker directories.
   */
  capability?: { token: string | ((containerId: string) => string); path?: string; writer?: string }
  /**
   * Mounts a caller adds at creation, for a test fixture that stands up an environment the production start
   * assumes (such as the directory behind the mirror's container path). Never used by the runtime.
   */
  extraMounts?: { source: string; target: string; readOnly?: boolean }[]
}

const LABEL = 'dsh-superagent.sandbox'

/** Rootless Docker implementation of the sandbox lifecycle. */
export class DockerSandbox {
  private readonly nonce: () => string
  /** Host-held write ends of release FIFOs and their directories, by record id. Closing one delivers EOF. */
  private readonly releases = new Map<string, { fd: number; directory: string }>()
  constructor(private readonly options: DockerSandboxOptions) { this.nonce = options.nonce ?? (() => randomBytes(16).toString('hex')) }

  private async docker(argv: string[], timeoutMs = 60_000, options: { stdin?: string } = {}): Promise<CommandResult> {
    const binary = this.options.dockerBinary ?? '/usr/bin/docker'
    const env = this.options.dockerHost !== undefined
      ? { ...process.env, DOCKER_HOST: this.options.dockerHost, DOCKER_CONTEXT: '' }
      : process.env
    return this.options.runner.run([binary, ...argv], { timeoutMs, env,
      ...options.stdin !== undefined ? { stdin: options.stdin } : {} })
  }

  /** Fences an operation: a generation that is no longer current may not start, attest, release or stop anything. */
  private fence(generation: SandboxGeneration): void {
    if (!current({ generation } as SandboxRecord, this.options.generationOf)) throw new SandboxStateError(`Assignment generation ${generation.generation} of ${generation.ticketId} is no longer current`)
  }
  /** Fences a stored record by its own generation. */
  private fenceRecord(generation: SandboxGeneration): boolean {
    return current({ generation } as SandboxRecord, this.options.generationOf)
  }

  /** Creates, starts, attests and releases one Assignment sandbox, or fails closed and tears it down. */
  async start(generation: SandboxGeneration): Promise<SandboxRecord> {
    this.fence(generation)
    const broker = this.options.spec.broker
    const capability = this.options.capability
    if (broker && !capability) throw new SandboxStateError('The sandbox broker mounts require a per-Assignment capability')
    if (!broker && capability) throw new SandboxStateError('A per-Assignment capability requires the broker mounts')
    // The --mount syntax is comma-separated: a comma in a host path would split it.
    for (const path of [this.options.spec.assignmentDirectory, this.options.spec.releaseDirectory, this.options.spec.bootstrapPath,
      ...broker ? [broker.socketDirectory, broker.gitDirectory] : []])
      if (/[,\n]/.test(path)) throw new SandboxStateError(`Sandbox path contains a comma or newline: ${path}`)
    // The pinned digest is the trust anchor for the artifact that becomes the container's
    // entrypoint and probe; a mismatch must refuse before any container exists.
    const artifactDigest = createHash('sha256').update(readFileSync(this.options.spec.bootstrapPath)).digest('hex')
    if (artifactDigest !== this.options.spec.bootstrapDigest)
      throw new SandboxStateError(`bootstrap digest differs: ${artifactDigest} != ${this.options.spec.bootstrapDigest}`)
    // The backend's profile is rootless-only; a rootful daemon would give container root
    // the host's authority, so it is refused before anything is written or created.
    const daemon = await this.docker(['info', '--format', '{{json .SecurityOptions}}'])
    if (daemon.code !== 0) throw new SandboxStateError(`docker info failed: ${daemon.stderr.trim()}`)
    let security: string[] = []
    try { security = JSON.parse(daemon.stdout) as string[] } catch { security = [] }
    if (!security.includes('name=rootless')) throw new SandboxStateError('The Docker daemon is not rootless; the sandbox refuses to create a container')
    if (this.options.ledger.list().some(record => record.generation.ticketId === generation.ticketId && record.state === 'quarantined'))
      throw new SandboxStateError(`Ticket ${generation.ticketId} has a quarantined sandbox; an operator must resolve it first`)
    const id = sandboxId(generation)
    const name = sandboxName(id)
    const nonce = this.nonce()
    const specDigest = sha256(JSON.stringify(this.options.spec))
    // One release directory per record: concurrent Assignments never share a FIFO, and a
    // teardown removes only its own.
    const releaseDirectory = join(this.options.spec.releaseDirectory, id)
    let record = this.options.ledger.begin(generation, specDigest, nonce, name, releaseDirectory,
      candidate => this.fenceRecord(candidate))
    mkdirSync(releaseDirectory, { recursive: true, mode: 0o700 })
    const fifo = join(releaseDirectory, 'release')
    if (!existsSync(fifo)) {
      // A fixed executable path, not a PATH lookup that a writable directory could shadow.
      if (!MKFIFO) throw new SandboxStateError('mkfifo is not available at a fixed path')
      execFileSync(MKFIFO, ['-m', '600', fifo])
    }
    // Opened before the container starts: the bootstrap's open() succeeds, and host death
    // closes the last writer so its read() sees EOF. O_RDWR never blocks on a FIFO.
    const releaseFd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK)
    this.releases.set(record.id, { fd: releaseFd, directory: releaseDirectory })
    const assignment = this.options.spec.assignmentDirectory
    const args = ['run', '--detach', '--name', name,
      '--label', `${LABEL}=1`, '--label', `${LABEL}.ticket=${generation.ticketId}`,
      '--label', `${LABEL}.assignment=${generation.assignmentId}`, '--label', `${LABEL}.generation=${generation.generation}`,
      '--label', `${LABEL}.nonce=${nonce}`,
      ...this.options.spec.containerUser ? ['--user', this.options.spec.containerUser] : [],
      '--network', 'none', '--ipc', 'private', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
      '--read-only', '--tmpfs', '/tmp', '--pids-limit', String(SANDBOX_LIMITS.pids), '--memory', String(SANDBOX_LIMITS.memoryBytes),
      '--cpus', String(SANDBOX_LIMITS.nanoCpus / 1_000_000_000),
      '--mount', `type=bind,source=${assignment},target=${assignment}`,
      '--mount', `type=bind,source=${releaseDirectory},target=/run/dsh-release,readonly`,
      '--mount', `type=bind,source=${this.options.spec.bootstrapPath},target=/run/dsh-bootstrap/bootstrap,readonly`,
      ...(this.options.extraMounts ?? []).flatMap(mount => ['--mount',
        `type=bind,source=${mount.source},target=${mount.target}${mount.readOnly ? ',readonly' : ''}`]),
      ...broker ? [
        '--mount', `type=bind,source=${broker.socketDirectory},target=${BROKER_DESTINATION},readonly`,
        '--mount', `type=bind,source=${broker.gitDirectory},target=${MIRROR_DESTINATION},readonly`,
      ] : [],
      '--entrypoint', '/run/dsh-bootstrap/bootstrap', this.options.spec.image,
      '/run/dsh-release/release', generation.ticketId, generation.assignmentId, String(generation.generation), nonce,
      String(this.options.spec.releaseTimeoutSeconds), ...capability ? [this.capabilityPath()] : []]
    let containerId: string | undefined
    // The mounts a caller adds are recorded with the container, so attestation can expect exactly them.
    const extraMounts = (this.options.extraMounts ?? []).map(mount => ({ source: canonicalOrResolved(mount.source), target: mount.target,
      rw: mount.readOnly !== true }))
    try {
      const created = await this.docker(args)
      if (created.code !== 0) throw new SandboxStateError(`docker run failed: ${created.stderr.trim()}`)
      containerId = created.stdout.trim()
      // Record the container before any generation-dependent step. If the generation is
      // already stale, the catch path and later reconciliation still have a durable
      // locator; a record kept for cleanup is not an authority for the stale generation.
      record = this.options.ledger.advance(record.id, 'created', { containerId, configDigest: sha256(args.join('\0')),
        ...extraMounts.length ? { extraMounts } : {} },
        { revision: record.revision })
      this.fence(generation)
      const started = await this.docker(['start', containerId])
      if (started.code !== 0) throw new SandboxStateError(`docker start failed: ${started.stderr.trim()}`)
      const attestationDigest = await this.attest(record)
      this.fence(generation)
      record = this.options.ledger.advance(record.id, 'attested', { attestationDigest },
        { revision: record.revision, fence: candidate => this.fenceRecord(candidate.generation) })
      if (capability) {
        // Delivered after attestation and before the release line, over stdin only: never argv or env.
        const writer = capability.writer ?? this.options.spec.capabilityWriter ?? DEFAULT_CAPABILITY_WRITER
        const token = typeof capability.token === 'function' ? capability.token(containerId) : capability.token
        const delivered = await this.docker(['exec', '-i', containerId, writer], 30_000, { stdin: token })
        if (delivered.code !== 0) throw new SandboxStateError(`capability delivery failed: ${delivered.stderr.trim()}`)
        this.fence(generation)
      }
      writeSync(releaseFd, releaseLine(generation, nonce))
      closeSync(releaseFd)
      this.releases.delete(record.id)
      this.fence(generation)
      return this.options.ledger.advance(record.id, 'released', {}, { revision: record.revision, fence: candidate => this.fenceRecord(candidate.generation) })
    } catch (error) {
      this.closeRelease(record.id)
      // If the container exists but its id could not be recorded, remove it by its
      // confirmed identity first; if that fails, keep a record so reconciliation can
      // find it by its deterministic name instead of dropping the only locator.
      const stored = this.options.ledger.get(record.id)
      if (!containerId) {
        // `docker run` may have failed after the daemon created the container but before
        // it printed the id (timeout, lost connection). An immediate inspect could still
        // miss it, so the intent is kept for reconciliation by its deterministic name;
        // it is dropped only after a confirmed NotFound (or removed by identity).
        this.options.ledger.patch(record.id, { detail: `docker run outcome unknown; kept for reconciliation: ${String(error)}` })
        throw error
      }
      if (stored) await this.stop(stored, String(error)).catch(() => {})
      throw error
    }
  }

  /** The in-container path the capability is written to. */
  private capabilityPath(): string {
    return this.options.capability?.path ?? this.options.spec.capabilityPath ?? DEFAULT_CAPABILITY_PATH
  }

  /** Collects host-side facts for a started container and returns their digest, or throws on any mismatch. */
  async attest(record: SandboxRecord): Promise<string> {
    const containerId = record.containerId
    if (!containerId) throw new SandboxStateError('No container id to attest')
    const inspected = await this.docker(['inspect', containerId])
    if (inspected.code !== 0) throw new SandboxStateError(`docker inspect failed: ${inspected.stderr.trim()}`)
    const inspect = (JSON.parse(inspected.stdout) as ContainerInspect[])[0]
    if (!inspect) throw new SandboxStateError('docker inspect returned nothing')
    // The pinned reference must still resolve to the image the container runs.
    const image = await this.docker(['image', 'inspect', this.options.spec.image, '--format', '{{.Id}}'])
    const imageId = image.stdout.trim()
    if (image.code !== 0 || !imageId) throw new SandboxStateError(`Cannot resolve the pinned image ${this.options.spec.image}: ${image.stderr.trim()}`)
    if (!inspect.State.Running || inspect.State.Pid <= 0) throw new SandboxStateError('Sandbox attestation failed: init process is not running')
    const pid = inspect.State.Pid
    const assignmentFd = openDirectory(this.options.spec.assignmentDirectory)
    try {
      const held = fstatSync(assignmentFd)
      const before = processIdentity(pid)
      // The probe is this same digest-pinned bootstrap binary, mounted read-only; it
      // reports what the Worker will see from inside the namespaces.
      const probed = await this.docker(['exec', containerId, '/run/dsh-bootstrap/bootstrap', '--probe', this.options.spec.assignmentDirectory])
      if (probed.code !== 0) throw new SandboxStateError(`Bootstrap probe failed: ${probed.stderr.trim()}`)
      const after = processIdentity(pid)
      if (JSON.stringify(before) !== JSON.stringify(after)) throw new SandboxStateError(`Process ${pid} changed identity during attestation`)
      const probe = parseProbe(probed.stdout)
      const refusal = attestationRefusal({ inspect, process: before, probe, held: { dev: held.dev, ino: held.ino },
        hostUid: process.getuid?.() ?? 0, expected: {
        containerId, image: this.options.spec.image, imageId, entrypoint: '/run/dsh-bootstrap/bootstrap',
        args: ['/run/dsh-release/release', record.generation.ticketId, record.generation.assignmentId, String(record.generation.generation), record.nonce,
          String(this.options.spec.releaseTimeoutSeconds), ...this.options.capability ? [this.capabilityPath()] : []],
        ...this.options.spec.broker ? { broker: this.options.spec.broker } : {},
        ...record.extraMounts ? { extraMounts: record.extraMounts } : {},
        labels: { [`${LABEL}.ticket`]: record.generation.ticketId, [`${LABEL}.assignment`]: record.generation.assignmentId,
          [`${LABEL}.generation`]: String(record.generation.generation), [`${LABEL}.nonce`]: record.nonce },
        assignmentDirectory: this.options.spec.assignmentDirectory, releaseDirectory: record.releaseDirectory,
        bootstrapPath: this.options.spec.bootstrapPath, bootstrapDigest: this.options.spec.bootstrapDigest,
        ...this.options.spec.containerUser ? { user: this.options.spec.containerUser } : {} } })
      if (refusal) throw new SandboxStateError(refusal)
      return sha256(JSON.stringify({ inspect: { id: inspect.Id, pid }, process: before, probe }))
    } finally { closeSync(assignmentFd) }
  }

  /** Closes a held release write end, which the bootstrap reads as EOF. */
  private closeRelease(id: string): void {
    const held = this.releases.get(id)
    if (held === undefined) return
    this.releases.delete(id)
    try { closeSync(held.fd) } catch { /* already closed */ }
  }

  /** Stops and removes a record's container, then records `removed`. Idempotent. */
  async stop(record: SandboxRecord, reason: string): Promise<void> {
    this.closeRelease(record.id)
    let latest = this.options.ledger.get(record.id)
    if (!latest) return
    if (latest.state === 'released' || latest.state === 'attested' || latest.state === 'created' || latest.state === 'failed')
      latest = this.options.ledger.advance(latest.id, 'stopping', { detail: reason })
    if (latest.state === 'intent') {
      // An intent may name a container whose id was never recorded: resolve the
      // deterministic name before dropping the record.
      const observation = await this.observe(latest)
      if (observation.kind === 'ambiguous') { this.options.ledger.patch(latest.id, { detail: observation.detail }); return }
      if (observation.kind === 'matching') {
        const removed = await this.docker(['rm', '-f', latest.name])
        if (removed.code !== 0 && !/No such/i.test(removed.stderr)) {
          this.options.ledger.patch(latest.id, { detail: `removal failed: ${removed.stderr.trim()}` })
          return
        }
      }
      this.options.ledger.discard(latest.id)
      this.removeReleaseDirectory(latest.releaseDirectory)
      return
    }
    // Quarantine is terminal for automatic cleanup: only an explicit operator resolution
    // may remove the container (resolveQuarantine). The host-side release directory is no
    // longer needed by a paused container and is removed here.
    if (latest.state === 'quarantined') { this.removeReleaseDirectory(latest.releaseDirectory); return }
    if (latest.state !== 'stopping') return
    await this.finishRemoval(latest)
  }

  /** Removes a container whose removal is already recorded, completing the transition after a crash. */
  private async finishRemoval(record: SandboxRecord): Promise<void> {
    const removed = await this.docker(['rm', '-f', record.containerId ?? record.name])
    if (removed.code !== 0 && !/No such/i.test(removed.stderr)) {
      this.options.ledger.patch(record.id, { detail: `removal failed: ${removed.stderr.trim()}` })
      return
    }
    this.options.ledger.advance(record.id, 'removed')
    this.options.ledger.drop(record.id)
    this.removeReleaseDirectory(record.releaseDirectory)
  }
  /** Removes one record's host-owned FIFO directory. */
  private removeReleaseDirectory(directory: string): void {
    try { rmSync(directory, { recursive: true, force: true }) } catch { /* best effort */ }
  }

  /**
   * The explicit operator resolution of a quarantined record. Automatic paths never delete
   * a quarantined container; `keep` records the decision, `remove` tears it down.
   */
  async resolveQuarantine(id: string, action: 'remove' | 'keep', note = ''): Promise<void> {
    const record = this.options.ledger.get(id)
    if (!record || record.state !== 'quarantined') throw new SandboxStateError(`Sandbox ${id} is not quarantined`)
    if (action === 'keep') { const kept = this.options.ledger.patch(id, { detail: note || 'Kept by an operator' }); this.removeReleaseDirectory(kept.releaseDirectory); return }
    // Record the operator's decision first: a crash before or after the removal is then
    // completed by reconciliation, and the container is never removed without a record.
    const stopping = this.options.ledger.advance(id, 'stopping', { detail: note || 'Removal approved by an operator' })
    await this.finishRemoval(stopping)
  }

  /** Inspects one record's container and decides what to do without ever deleting an unidentifiable one. */
  private async observe(record: SandboxRecord): Promise<{ kind: 'absent' } | { kind: 'matching' } | { kind: 'ambiguous'; detail: string }> {
    const reference = record.containerId ?? record.name
    const inspected = await this.docker(['inspect', reference])
    if (inspected.code !== 0) {
      // Only Docker's own "no such container" is an absence. A dead daemon, a timeout,
      // a permission error or a bad context must keep the record for a later pass.
      return /No such (object|container)/i.test(inspected.stderr)
        ? { kind: 'absent' }
        : { kind: 'ambiguous', detail: `docker inspect failed: ${inspected.stderr.trim()}` }
    }
    let list: ContainerInspect[]
    try { list = JSON.parse(inspected.stdout) as ContainerInspect[] } catch { return { kind: 'ambiguous', detail: 'unreadable inspect' } }
    const inspect = list[0]
    // A successful inspect with no entry is not Docker's NotFound answer: refuse to read
    // it as proof that nothing exists.
    if (!inspect) return { kind: 'ambiguous', detail: 'docker inspect returned no container' }
    const labels = inspect.Config?.Labels ?? {}
    const matches = (record.containerId === undefined || inspect.Id === record.containerId)
      && labels[`${LABEL}.ticket`] === record.generation.ticketId
      && labels[`${LABEL}.assignment`] === record.generation.assignmentId
      && labels[`${LABEL}.generation`] === String(record.generation.generation)
      && labels[`${LABEL}.nonce`] === record.nonce
    return matches ? { kind: 'matching' } : { kind: 'ambiguous', detail: `container ${inspect.Id} does not match the record` }
  }

  /** Reconciles every record at startup: removes identified containers, quarantines ambiguous ones, never deletes them. */
  async reconcile(): Promise<SandboxRecord[]> {
    const kept: SandboxRecord[] = []
    for (const record of this.options.ledger.list()) {
      // A recorded removal is completed, not re-decided: the durable decision does not
      // depend on whether the container can be observed now.
      if (record.state === 'stopping') { await this.finishRemoval(record); continue }
      const observation = await this.observe(record)
      const plan = reconcilePlan(record, observation, this.options.generationOf)
      switch (plan) {
        case 'drop-record': {
          const latest = this.options.ledger.get(record.id)
          if (!latest) break
          // A confirmed-absent intent never had a container; any later record is retired
          // through its removal states before it is dropped.
          if (latest.state === 'intent') this.options.ledger.discard(latest.id)
          else {
            if (latest.state !== 'removed') {
              const stopping = latest.state === 'stopping' ? latest : this.options.ledger.advance(latest.id, 'stopping')
              if (stopping.state !== 'removed') this.options.ledger.advance(stopping.id, 'removed')
            }
            this.options.ledger.drop(latest.id)
            this.removeReleaseDirectory(latest.releaseDirectory)
          }
          break
        }
        case 'remove': await this.stop(record, 'reconciled after restart'); break
        case 'quarantine': {
          const latest = this.options.ledger.get(record.id)!
          // Repeat the safe action on every pass: a crash between recording the quarantine
          // and pausing must be repaired, and a container that cannot be paused stays an
          // explicit unresolved condition rather than a silent success.
          let action: 'paused' | 'unresolved' | 'none' = 'none'
          let detail = observation.kind === 'ambiguous' ? observation.detail : 'container identity is not established'
          if (observation.kind === 'matching') {
            const reference = latest.containerId ?? latest.name
            const state = await this.docker(['inspect', '--format', '{{.State.Running}} {{.State.Paused}}', reference])
            const [running, paused] = state.stdout.trim().split(' ')
            if (state.code !== 0) { action = 'unresolved'; detail = 'cannot inspect the container' }
            else if (paused === 'true') { action = 'paused'; detail = 'container is paused and reported' }
            else if (running === 'true') {
              const pause = await this.docker(['pause', reference])
              action = pause.code === 0 ? 'paused' : 'unresolved'
              detail = pause.code === 0 ? 'container is paused and reported' : `pause failed: ${pause.stderr.trim()}`
            } else { action = 'unresolved'; detail = 'container is not running; quarantine remains reported' }
          }
          const at = (this.options.now ?? (() => new Date().toISOString()))()
          const patch = { quarantine: { action, detail, at }, detail }
          const prior = latest.quarantine
          if (prior?.action !== action || prior.detail !== detail) {
            if (latest.state === 'quarantined') this.options.ledger.patch(latest.id, patch)
            else this.options.ledger.advance(latest.id, 'quarantined', patch)
          }
          kept.push(this.options.ledger.get(record.id)!)
          break
        }
        case 'keep': kept.push(record); break
      }
    }
    return kept
  }
}
