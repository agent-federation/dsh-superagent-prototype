import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SandboxLedger, sandboxId } from '../src/app/sandbox.ts'
import { DockerSandbox } from '../src/app/sandbox-docker.ts'
import { attestationRefusal, parseMountInfo, parseProbe, releaseLine,
  type ContainerInspect, type ExpectedSandbox, type ProbeFacts, type ProcessFacts } from '../src/app/sandbox-docker.ts'

const digest = (character: string) => character.repeat(64)
const expected: ExpectedSandbox = {
  containerId: 'container-id-1', image: `registry.example/worker@sha256:${digest('a')}`, imageId: `sha256:${digest('d')}`,
  entrypoint: '/run/dsh-bootstrap/bootstrap',
  args: ['/run/dsh-release/release', 'ticket-1', 'assignment-1', '1', 'nonce-1', '120'],
  labels: { 'dsh-superagent.sandbox.ticket': 'ticket-1', 'dsh-superagent.sandbox.assignment': 'assignment-1',
    'dsh-superagent.sandbox.generation': '1', 'dsh-superagent.sandbox.nonce': 'nonce-1' },
  assignmentDirectory: '/state/work/ticket-1', releaseDirectory: '/state/sandbox/sandbox-1',
  bootstrapPath: '/opt/dsh/bootstrap', bootstrapDigest: digest('b'), user: '1001:1001',
}
const inspect: ContainerInspect = {
  Id: expected.containerId, Image: expected.imageId, Name: '/dsh-sandbox-1',
  Config: { Image: expected.image, Entrypoint: [expected.entrypoint], Cmd: expected.args, OpenStdin: false, User: '1001:1001', Labels: expected.labels },
  HostConfig: { NetworkMode: 'none', PidMode: '', IpcMode: 'private', Privileged: false, CapDrop: ['ALL'],
    SecurityOpt: ['no-new-privileges'], ReadonlyRootfs: true, PidsLimit: 512, Memory: 2 * 1024 ** 3, NanoCpus: 2_000_000_000 },
  State: { Pid: 4242, Running: true, Status: 'running' },
  Mounts: [{ Type: 'bind', Source: expected.assignmentDirectory, Destination: expected.assignmentDirectory, RW: true },
    { Type: 'bind', Source: expected.releaseDirectory, Destination: '/run/dsh-release', RW: false },
    { Type: 'bind', Source: expected.bootstrapPath, Destination: '/run/dsh-bootstrap/bootstrap', RW: false },
    { Type: 'bind', Source: '/etc/resolv.conf', Destination: '/etc/resolv.conf', RW: true }],
}
const process: ProcessFacts = { pid: 4242, starttime: '12345', cgroup: `0::/user.slice/docker-${expected.containerId}.scope`, nspid: '4242', uidMap: '0 1003 1' }
const probe: ProbeFacts = {
  target: { dev: 50, ino: 123 }, uid: 1001, gid: 1001, capEff: '0000000000000000', interfaces: ['lo'], uidMap: '1001 1001 1',
  mountInfo: [`900 1 0:50 / ${expected.assignmentDirectory} rw,relatime - ext4 /dev/sda rw`,
    `901 1 0:51 / /etc/resolv.conf rw,relatime - ext4 /dev/sda rw`].join('\n'),
}
const held = { dev: 50, ino: 123 }

const hostUid = 1001
const attest = (over: Record<string, unknown> = {}) =>
  attestationRefusal({ inspect, process, probe, held, expected, hostUid, ...over } as Parameters<typeof attestationRefusal>[0])

describe('sandbox attestation', () => {
  it('accepts a fully matching container', () => {
    expect(attest()).toBeUndefined()
  })

  it.each([
    ['container id', (value: ContainerInspect) => { value.Id = 'other' }],
    ['image reference', (value: ContainerInspect) => { value.Config.Image = 'other' }],
    ['image id', (value: ContainerInspect) => { value.Image = 'sha256:other' }],
    ['entrypoint', (value: ContainerInspect) => { value.Config.Entrypoint = ['/bin/sh'] }],
    ['arguments', (value: ContainerInspect) => { value.Config.Cmd = ['/bin/sh'] }],
    ['user', (value: ContainerInspect) => { value.Config.User = '0:0' }],
    ['label', (value: ContainerInspect) => { value.Config.Labels['dsh-superagent.sandbox.nonce'] = 'other' }],
    ['network mode', (value: ContainerInspect) => { value.HostConfig.NetworkMode = 'bridge' }],
    ['host pid namespace', (value: ContainerInspect) => { value.HostConfig.PidMode = 'host' }],
    ['privileged', (value: ContainerInspect) => { value.HostConfig.Privileged = true }],
    ['capabilities', (value: ContainerInspect) => { value.HostConfig.CapDrop = [] }],
    ['no-new-privileges', (value: ContainerInspect) => { value.HostConfig.SecurityOpt = [] }],
    ['writable root', (value: ContainerInspect) => { value.HostConfig.ReadonlyRootfs = false }],
    ['pids limit', (value: ContainerInspect) => { value.HostConfig.PidsLimit = 1 }],
    ['memory limit', (value: ContainerInspect) => { value.HostConfig.Memory = 1 }],
    ['cpu limit', (value: ContainerInspect) => { value.HostConfig.NanoCpus = 1 }],
    ['unexpected mount', (value: ContainerInspect) => { value.Mounts.push({ Type: 'bind', Source: '/home', Destination: '/home', RW: true }) }],
    ['missing mount', (value: ContainerInspect) => { value.Mounts = value.Mounts.filter(mount => mount.Destination !== '/run/dsh-bootstrap/bootstrap') }],
    ['mount mode', (value: ContainerInspect) => { value.Mounts[0]!.RW = false }],
    ['not running', (value: ContainerInspect) => { value.State.Running = false }],
  ])('refuses a differing %s', (_name, change) => {
    const changed = structuredClone(inspect)
    change(changed)
    expect(attest({ inspect: changed })).toMatch(/^Sandbox attestation failed:/)
  })

  it('refuses a differing process identity', () => {
    expect(attest({ process: { ...process, cgroup: '0::/other' } })).toMatch(/cgroup/)
    expect(attest({ process: { ...process, pid: 1 } })).toMatch(/pid/)
    expect(attest({ process: { ...process, starttime: '' } })).toMatch(/identity/)
  })

  it('refuses a probe that disagrees with the mount, capabilities, network or user mapping', () => {
    expect(attest({ probe: { ...probe, target: { dev: 50, ino: 999 } } })).toMatch(/target differs/)
    expect(attest({ probe: { ...probe, capEff: '0000000000000001' } })).toMatch(/capabilities/)
    expect(attest({ probe: { ...probe, interfaces: ['lo', 'eth0'] } })).toMatch(/interfaces/)
    expect(attest({ probe: { ...probe, uid: 0 } })).toMatch(/user differs/)
    expect(attest({ probe: { ...probe, uidMap: '0 1000 1' } })).toMatch(/not mapped/)
    expect(attest({ probe: { ...probe, uidMap: '1001 1000 1' } })).toMatch(/does not map to the host user/)
    expect(attest({ probe: { ...probe, mountInfo: '' } })).toMatch(/one mount/)
    expect(attest({ probe: { ...probe, mountInfo: `900 1 0:50 / ${expected.assignmentDirectory} ro,relatime - ext4 /dev/sda ro` } })).toMatch(/not writable/)
  })

  it('parses mountinfo rows and unescapes mount points', () => {
    expect(parseMountInfo('900 1 0:50 / /state/work/a\\040b rw,relatime - ext4 /dev/sda rw')).toEqual([
      { mountPoint: '/state/work/a b', options: ['rw', 'relatime'], fsType: 'ext4', source: '/dev/sda', root: '/', majorMinor: '0:50' }])
  })

  it('parses the bootstrap probe report and refuses a malformed capability mask', () => {
    const lines = ['TARGETDEV=50', 'TARGETINO=123', 'UID=1001', 'GID=1001', 'CAPEFF=0000000000000000', 'IFACES=lo',
      'UIDMAP_BEGIN', '0 1001 1', 'UIDMAP_END', 'MOUNTINFO_BEGIN', '900 1 0:50 / /state/work/ticket-1 rw - ext4 /dev/sda rw', 'MOUNTINFO_END']
    expect(parseProbe(lines.join('\n'))).toEqual({ target: { dev: 50, ino: 123 }, uid: 1001, gid: 1001, capEff: '0000000000000000',
      interfaces: ['lo'], uidMap: '0 1001 1', mountInfo: '900 1 0:50 / /state/work/ticket-1 rw - ext4 /dev/sda rw' })
    for (const bad of [[], ['CAPEFF='], ['CAPEFF=xyz'], ['CAPEFF=0000']])
      expect(() => parseProbe([...lines.filter(line => !line.startsWith('CAPEFF=')), ...bad].join('\n'))).toThrow(/CAPEFF/)
  })
})

describe('release line', () => {
  it('names the generation and nonce in one line', () => {
    expect(releaseLine({ ticketId: 't', assignmentId: 'a', generation: 3 }, 'n')).toBe('RELEASE t a 3 n\n')
  })
})

/** The KV surface the ledger uses, in memory. */
class MemoryKV {
  readonly map = new Map<string, unknown>()
  get<V>(name: string): V | undefined { return this.map.get(name) as V | undefined }
  set<V>(name: string, value: V): void { this.map.set(name, value) }
  delete(name: string): void { this.map.delete(name) }
  keys(family: string | { prefix: string }): string[] {
    const prefix = typeof family === 'string' ? family : family.prefix
    return [...this.map.keys()].filter(name => name.startsWith(prefix))
  }
  atomic<T>(operation: () => T): T { return operation() }
}

describe('sandbox backend decisions', () => {
  it('refuses a rootful Docker daemon before creating anything', async () => {
    const calls: string[][] = []
    const runner = { run: async (argv: string[]) => { calls.push(argv); return argv[1] === 'info' ? { code: 0, stdout: '["name=seccomp"]', stderr: '' } : { code: 0, stdout: '', stderr: '' } } }
    const directory = mkdtempSync(join(tmpdir(), 'sandbox-rootless-'))
    try {
      const bootstrap = join(directory, 'bootstrap')
      writeFileSync(bootstrap, 'artifact')
      const digest = createHash('sha256').update('artifact').digest('hex')
      const ledger = new SandboxLedger(new MemoryKV() as never)
      const sandbox = new DockerSandbox({ ledger, runner,
        spec: { image: `worker@sha256:${'a'.repeat(64)}`, assignmentDirectory: directory, bootstrapPath: bootstrap,
          bootstrapDigest: digest, releaseDirectory: join(directory, 'release'), releaseTimeoutSeconds: 10 },
        generationOf: () => 1 })
      await expect(sandbox.start({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 })).rejects.toThrow(/not rootless/)
      expect(calls.some(argv => argv[1] === 'run')).toBe(false)
      expect(ledger.list()).toEqual([])
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('quarantines without deleting, repeats the pause, and needs an operator to remove', async () => {
    const calls: string[][] = []
    let paused = false
    const runner = { run: async (argv: string[]) => {
      calls.push(argv)
      if (argv[1] === 'inspect' && argv[2] === '--format') return { code: 0, stdout: `true ${paused}\n`, stderr: '' }
      if (argv[1] === 'inspect') return { code: 0, stdout: JSON.stringify([{ Id: 'cid', Config: { Labels: {
        'dsh-superagent.sandbox.ticket': 'ticket-1', 'dsh-superagent.sandbox.assignment': 'assignment-1',
        'dsh-superagent.sandbox.generation': '1', 'dsh-superagent.sandbox.nonce': 'nonce' } } }]), stderr: '' }
      if (argv[1] === 'pause') { paused = true; return { code: 0, stdout: '', stderr: '' } }
      return { code: 0, stdout: '', stderr: '' }
    } }
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const generation = { ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 }
    const record = ledger.begin(generation, 'spec', 'nonce', 'name', '/tmp/dsh-release-test')
    ledger.advance(record.id, 'created', { containerId: 'cid' })
    const quarantined = ledger.advance(record.id, 'quarantined', { detail: 'ambiguous' })
    const sandbox = new DockerSandbox({ ledger, runner,
      spec: { image: `worker@sha256:${'a'.repeat(64)}`, assignmentDirectory: '/tmp', bootstrapPath: '/tmp/bootstrap',
        bootstrapDigest: 'b'.repeat(64), releaseDirectory: '/tmp/sandbox-release', releaseTimeoutSeconds: 10 },
      generationOf: () => 1 })
    await sandbox.reconcile()
    expect(calls.filter(argv => argv[1] === 'pause')).toHaveLength(1)
    expect(calls.some(argv => argv[1] === 'rm')).toBe(false)
    const revision = ledger.get(record.id)!.revision
    await sandbox.reconcile()
    expect(calls.filter(argv => argv[1] === 'pause')).toHaveLength(1)
    expect(ledger.get(record.id)!.revision).toBe(revision)
    await sandbox.stop(quarantined, 'automatic cleanup')
    expect(calls.some(argv => argv[1] === 'rm')).toBe(false)
    await sandbox.resolveQuarantine(record.id, 'remove')
    expect(calls.some(argv => argv[1] === 'rm')).toBe(true)
    expect(ledger.get(record.id)).toBeUndefined()
  })

  it('records a created container before fencing, and removes it when the generation changed', async () => {
    const calls: string[][] = []
    let generation = 1
    const runner = { run: async (argv: string[]) => {
      calls.push(argv)
      if (argv[1] === 'info') return { code: 0, stdout: '["name=rootless"]', stderr: '' }
      if (argv[1] === 'run') { generation = 2; return { code: 0, stdout: 'cid-race', stderr: '' } }
      return { code: 0, stdout: '', stderr: '' }
    } }
    const directory = mkdtempSync(join(tmpdir(), 'sandbox-race-'))
    try {
      const bootstrap = join(directory, 'bootstrap')
      writeFileSync(bootstrap, 'artifact')
      const ledger = new SandboxLedger(new MemoryKV() as never)
      const sandbox = new DockerSandbox({ ledger, runner, spec: { image: `worker@sha256:${'a'.repeat(64)}`,
        assignmentDirectory: directory, bootstrapPath: bootstrap, bootstrapDigest: createHash('sha256').update('artifact').digest('hex'),
        releaseDirectory: join(directory, 'release'), releaseTimeoutSeconds: 10 }, generationOf: () => generation })
      await expect(sandbox.start({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 })).rejects.toThrow(/no longer current/)
      expect(calls.some(argv => argv[1] === 'rm' && argv.includes('cid-race'))).toBe(true)
      expect(ledger.list()).toEqual([])
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('keeps and quarantines a record when the daemon cannot be observed', async () => {
    const calls: string[][] = []
    const runner = { run: async (argv: string[]) => {
      calls.push(argv)
      return argv[1] === 'inspect'
        ? { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon at unix:///run/user/1003/docker.sock' }
        : { code: 0, stdout: '', stderr: '' }
    } }
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const generation = { ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 }
    const record = ledger.begin(generation, 'spec', 'nonce', 'name', '/tmp/dsh-release-test')
    const sandbox = new DockerSandbox({ ledger, runner, spec: { image: `worker@sha256:${'a'.repeat(64)}`,
      assignmentDirectory: '/tmp', bootstrapPath: '/tmp/bootstrap', bootstrapDigest: 'b'.repeat(64),
      releaseDirectory: '/tmp/sandbox-release', releaseTimeoutSeconds: 10 }, generationOf: () => 1 })
    await sandbox.reconcile()
    const after = ledger.get(record.id)!
    expect(after.state).toBe('quarantined')
    expect(after.detail).toMatch(/docker inspect failed/)
    expect(calls.some(argv => argv[1] === 'rm')).toBe(false)
  })

  it('records an operator removal before deleting and completes a failed removal later', async () => {
    let failRemove = true
    const runner = { run: async (argv: string[]) => {
      if (argv[1] === 'rm') return failRemove ? { code: 1, stdout: '', stderr: 'permission denied' } : { code: 0, stdout: '', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    } }
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const generation = { ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 }
    const record = ledger.begin(generation, 'spec', 'nonce', 'name', '/tmp/dsh-release-test')
    ledger.advance(record.id, 'created', { containerId: 'cid' })
    ledger.advance(record.id, 'quarantined', { detail: 'x' })
    const sandbox = new DockerSandbox({ ledger, runner, spec: { image: `worker@sha256:${'a'.repeat(64)}`,
      assignmentDirectory: '/tmp', bootstrapPath: '/tmp/bootstrap', bootstrapDigest: 'b'.repeat(64),
      releaseDirectory: '/tmp/sandbox-release', releaseTimeoutSeconds: 10 }, generationOf: () => 1 })
    await sandbox.resolveQuarantine(record.id, 'remove')
    expect(ledger.get(record.id)!.state).toBe('stopping')
    failRemove = false
    await sandbox.reconcile()
    expect(ledger.get(record.id)).toBeUndefined()
  })

describe('sandbox ambiguous outcomes', () => {
  const generation = { ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 }
  const labels = { 'dsh-superagent.sandbox.ticket': 'ticket-1', 'dsh-superagent.sandbox.assignment': 'assignment-1',
    'dsh-superagent.sandbox.generation': '1', 'dsh-superagent.sandbox.nonce': 'nonce' }

  it('keeps an intent when docker run fails without an id, and drops it only on a confirmed NotFound', async () => {
    let exists = true
    const calls: string[][] = []
    const runner = { run: async (argv: string[]) => {
      calls.push(argv)
      if (argv[1] === 'info') return { code: 0, stdout: '["name=rootless"]', stderr: '' }
      if (argv[1] === 'run') return { code: 1, stdout: '', stderr: 'timeout talking to daemon' }
      if (argv[1] === 'inspect') return exists
        ? { code: 0, stdout: JSON.stringify([{ Id: 'cid', Config: { Labels: labels } }]), stderr: '' }
        : { code: 1, stdout: '', stderr: 'Error: No such object: name' }
      return { code: 0, stdout: '', stderr: '' }
    } }
    const directory = mkdtempSync(join(tmpdir(), 'sandbox-ambiguous-'))
    try {
      const bootstrap = join(directory, 'bootstrap')
      writeFileSync(bootstrap, 'artifact')
      const ledger = new SandboxLedger(new MemoryKV() as never)
      const sandbox = new DockerSandbox({ ledger, runner, spec: { image: `worker@sha256:${'a'.repeat(64)}`,
        assignmentDirectory: directory, bootstrapPath: bootstrap, bootstrapDigest: createHash('sha256').update('artifact').digest('hex'),
        releaseDirectory: join(directory, 'releases'), releaseTimeoutSeconds: 10 }, generationOf: () => 1 })
      await expect(sandbox.start(generation)).rejects.toThrow(/docker run failed/)
      expect(calls.some(argv => argv[1] === 'rm')).toBe(false)
      expect(ledger.list()[0]).toMatchObject({ state: 'intent', detail: expect.stringMatching(/kept for reconciliation/) })
      exists = false
      await sandbox.reconcile()
      expect(ledger.list()).toEqual([])
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('removes a container that exists despite a failed docker run, by its deterministic name', async () => {
    const calls: string[][] = []
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const runner = { run: async (argv: string[]) => {
      calls.push(argv)
      if (argv[1] === 'info') return { code: 0, stdout: '["name=rootless"]', stderr: '' }
      if (argv[1] === 'run') return { code: 1, stdout: '', stderr: 'connection lost' }
      if (argv[1] === 'inspect') {
        const stored = ledger.list()[0]!
        return { code: 0, stdout: JSON.stringify([{ Id: 'cid', Config: { Labels: {
          'dsh-superagent.sandbox.ticket': stored.generation.ticketId, 'dsh-superagent.sandbox.assignment': stored.generation.assignmentId,
          'dsh-superagent.sandbox.generation': String(stored.generation.generation), 'dsh-superagent.sandbox.nonce': stored.nonce } } }]), stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    } }
    const directory = mkdtempSync(join(tmpdir(), 'sandbox-ambiguous-'))
    try {
      const bootstrap = join(directory, 'bootstrap')
      writeFileSync(bootstrap, 'artifact')
      const sandbox = new DockerSandbox({ ledger, runner, spec: { image: `worker@sha256:${'a'.repeat(64)}`,
        assignmentDirectory: directory, bootstrapPath: bootstrap, bootstrapDigest: createHash('sha256').update('artifact').digest('hex'),
        releaseDirectory: join(directory, 'releases'), releaseTimeoutSeconds: 10 }, generationOf: () => 1 })
      await expect(sandbox.start(generation)).rejects.toThrow(/docker run failed/)
      await sandbox.reconcile()
      expect(calls.some(argv => argv[1] === 'rm' && argv[2] === '-f')).toBe(true)
      expect(ledger.list()).toEqual([])
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('quarantines a created record when the daemon is unavailable, and an empty inspect is not absence', async () => {
    for (const inspectResult of [
      { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' },
      { code: 0, stdout: '[]', stderr: '' },
    ]) {
      const calls: string[][] = []
      const runner = { run: async (argv: string[]) => {
        calls.push(argv)
        return argv[1] === 'inspect' ? inspectResult : { code: 0, stdout: '', stderr: '' }
      } }
      const ledger = new SandboxLedger(new MemoryKV() as never)
      const record = ledger.begin(generation, 'spec', 'nonce', 'name', '/tmp/dsh-release-ambiguous')
      ledger.advance(record.id, 'created', { containerId: 'cid' })
      const sandbox = new DockerSandbox({ ledger, runner, spec: { image: `worker@sha256:${'a'.repeat(64)}`,
        assignmentDirectory: '/tmp', bootstrapPath: '/tmp/bootstrap', bootstrapDigest: 'b'.repeat(64),
        releaseDirectory: '/tmp/releases', releaseTimeoutSeconds: 10 }, generationOf: () => 1 })
      await sandbox.reconcile()
      expect(ledger.get(record.id)!.state).toBe('quarantined')
      expect(calls.some(argv => argv[1] === 'rm')).toBe(false)
      await sandbox.resolveQuarantine(record.id, 'keep')
    }
  })
})

  it('retires a confirmed-absent stale created record through its removal states', async () => {
    const calls: string[][] = []
    const runner = { run: async (argv: string[]) => {
      calls.push(argv)
      return argv[1] === 'inspect'
        ? { code: 1, stdout: '', stderr: 'Error: No such object: name' }
        : { code: 0, stdout: '', stderr: '' }
    } }
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const record = ledger.begin({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 }, 'spec', 'nonce', 'name', '/tmp/dsh-release-stale')
    ledger.advance(record.id, 'created', { containerId: 'cid' })
    const sandbox = new DockerSandbox({ ledger, runner, spec: { image: `worker@sha256:${'a'.repeat(64)}`,
      assignmentDirectory: '/tmp', bootstrapPath: '/tmp/bootstrap', bootstrapDigest: 'b'.repeat(64),
      releaseDirectory: '/tmp/releases', releaseTimeoutSeconds: 10 }, generationOf: () => 2 })
    await sandbox.reconcile()
    expect(ledger.list()).toEqual([])
    expect(calls.some(argv => argv[1] === 'rm')).toBe(false)
  })

})

describe('broker mounts and capability delivery', () => {
  const broker = { socketDirectory: '/state/broker-fs/assignment-1/socket', gitDirectory: '/state/broker-fs/assignment-1/git' }
  const brokerExpected: ExpectedSandbox = { ...expected, broker }
  const brokerInspect: ContainerInspect = {
    ...inspect,
    Mounts: [
      ...inspect.Mounts,
      { Type: 'bind', Source: broker.socketDirectory, Destination: '/run/dsh-broker', RW: false },
      { Type: 'bind', Source: broker.gitDirectory, Destination: '/run/dsh-git', RW: false },
    ],
  }
  const brokerProbe: ProbeFacts = {
    ...probe,
    mountInfo: [
      probe.mountInfo,
      `902 1 0:52 / /run/dsh-broker ro,relatime - ext4 /dev/sda ro`,
      `903 1 0:53 / /run/dsh-git ro,relatime - ext4 /dev/sda ro`,
    ].join('\n'),
  }
  const attestBroker = (over: Partial<Parameters<typeof attestationRefusal>[0]> = {}) =>
    attestationRefusal({ inspect: brokerInspect, process, probe: brokerProbe, held, expected: brokerExpected, hostUid, ...over })

  it('attests the read-only socket and mirror mounts', () => {
    expect(attestBroker()).toBeUndefined()
  })

  it('refuses missing, writable or mismatched broker mounts and mountinfo entries', () => {
    const missing = structuredClone(brokerInspect)
    missing.Mounts = missing.Mounts.filter(mount => mount.Destination !== '/run/dsh-broker')
    expect(attestBroker({ inspect: missing })).toMatch(/missing mounts.*\/run\/dsh-broker/)

    const writable = structuredClone(brokerInspect)
    writable.Mounts = writable.Mounts.map(mount => mount.Destination === '/run/dsh-git' ? { ...mount, RW: true } : mount)
    expect(attestBroker({ inspect: writable })).toMatch(/mount \/run\/dsh-git differs/)

    const wrongSource = structuredClone(brokerInspect)
    wrongSource.Mounts = wrongSource.Mounts.map(mount => mount.Destination === '/run/dsh-broker' ? { ...mount, Source: '/somewhere/else' } : mount)
    expect(attestBroker({ inspect: wrongSource })).toMatch(/mount \/run\/dsh-broker differs/)

    const missingInfo = structuredClone(brokerProbe)
    missingInfo.mountInfo = missingInfo.mountInfo.split('\n').filter(line => !line.includes('/run/dsh-git')).join('\n')
    expect(attestBroker({ probe: missingInfo })).toMatch(/expected one mount at \/run\/dsh-git/)

    const rwInfo = structuredClone(brokerProbe)
    rwInfo.mountInfo = rwInfo.mountInfo.replace('/run/dsh-broker ro,relatime', '/run/dsh-broker rw,relatime')
    expect(attestBroker({ probe: rwInfo })).toMatch(/\/run\/dsh-broker is not read-only/)
  })

  it('mounts the broker directories, delivers the capability over stdin before release, and pins the Docker endpoint', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sandbox-capability-'))
    try {
      const bootstrap = join(directory, 'bootstrap')
      writeFileSync(bootstrap, 'artifact')
      const digest = createHash('sha256').update('artifact').digest('hex')
      const assignmentDirectory = join(directory, 'assignment')
      const socketDirectory = join(directory, 'broker-fs', 'a1', 'socket')
      const gitDirectory = join(directory, 'broker-fs', 'a1', 'git')
      const releaseDirectory = join(directory, 'releases')
      for (const path of [assignmentDirectory, socketDirectory, gitDirectory]) mkdirSync(path, { recursive: true })
      const calls: { argv: string[]; options: { env?: NodeJS.ProcessEnv; stdin?: string } }[] = []
      const runner = { run: async (argv: string[], options: { env?: NodeJS.ProcessEnv; stdin?: string } = {}) => {
        calls.push({ argv, options })
        if (argv[1] === 'info') return { code: 0, stdout: '["name=rootless"]', stderr: '' }
        if (argv[1] === 'run') return { code: 0, stdout: 'cid-1', stderr: '' }
        if (argv[1] === 'start') return { code: 0, stdout: '', stderr: '' }
        if (argv[1] === 'exec' && argv.includes('/usr/local/bin/dsh-write-capability')) return { code: 0, stdout: '', stderr: '' }
        if (argv[1] === 'rm') return { code: 0, stdout: '', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      } }
      const ledger = new SandboxLedger(new MemoryKV() as never)
      const sandbox = new DockerSandbox({ ledger, runner,
        spec: { image: `worker@sha256:${'a'.repeat(64)}`, assignmentDirectory, bootstrapPath: bootstrap, bootstrapDigest: digest,
          releaseDirectory, releaseTimeoutSeconds: 10, broker: { socketDirectory, gitDirectory } },
        generationOf: () => 1, nonce: () => 'nonce-1', dockerBinary: '/usr/bin/docker',
        dockerHost: 'unix:///run/user/1003/docker.sock', capability: { token: 'capability-token' } })
      sandbox.attest = async () => 'attestation-digest'
      // Keep a reader open on the release FIFO while the sandbox starts, so the release line stays readable.
      const fifo = join(releaseDirectory, sandboxId({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 }), 'release')
      execFileSync('mkdir', ['-p', join(releaseDirectory, sandboxId({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 }))])
      execFileSync('mkfifo', ['-m', '600', fifo])
      const releaseReader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK)
      const record = await sandbox.start({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 })
      expect(record.state).toBe('released')
      const runCall = calls.find(call => call.argv[1] === 'run')!
      expect(runCall.argv).toEqual(expect.arrayContaining([
        '--mount', `type=bind,source=${socketDirectory},target=/run/dsh-broker,readonly`,
        '--mount', `type=bind,source=${gitDirectory},target=/run/dsh-git,readonly`,
        '/run/dsh-release/release', 'ticket-1', 'assignment-1', '1', 'nonce-1', '10', '/tmp/dsh-capability',
      ]))
      const writerIndex = calls.findIndex(call => call.argv[1] === 'exec' && call.argv.includes('/usr/local/bin/dsh-write-capability'))
      expect(writerIndex).toBeGreaterThan(calls.findIndex(call => call.argv[1] === 'start'))
      expect(calls[writerIndex]!.options.stdin).toBe('capability-token')
      // Every Docker call is pinned to the rootless endpoint and clears an inherited context.
      for (const call of calls) {
        expect(call.options.env?.DOCKER_HOST).toBe('unix:///run/user/1003/docker.sock')
        expect(call.options.env?.DOCKER_CONTEXT).toBe('')
        expect(call.argv[0]).toBe('/usr/bin/docker')
      }
      // The release line was written after the capability delivery.
      const buffer = Buffer.alloc(256)
      const bytes = readSync(releaseReader, buffer, 0, buffer.length, null)
      closeSync(releaseReader)
      expect(buffer.subarray(0, bytes).toString()).toBe('RELEASE ticket-1 assignment-1 1 nonce-1\n')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('fails closed without releasing the bootstrap when capability delivery fails', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sandbox-capability-fail-'))
    try {
      const bootstrap = join(directory, 'bootstrap')
      writeFileSync(bootstrap, 'artifact')
      const digest = createHash('sha256').update('artifact').digest('hex')
      const assignmentDirectory = join(directory, 'assignment')
      const socketDirectory = join(directory, 'broker-fs', 'a1', 'socket')
      const gitDirectory = join(directory, 'broker-fs', 'a1', 'git')
      const releaseDirectory = join(directory, 'releases')
      for (const path of [assignmentDirectory, socketDirectory, gitDirectory]) mkdirSync(path, { recursive: true })
      const calls: string[][] = []
      const runner = { run: async (argv: string[]) => {
        calls.push(argv)
        if (argv[1] === 'info') return { code: 0, stdout: '["name=rootless"]', stderr: '' }
        if (argv[1] === 'run') return { code: 0, stdout: 'cid-1', stderr: '' }
        if (argv[1] === 'start') return { code: 0, stdout: '', stderr: '' }
        if (argv[1] === 'exec' && argv.includes('/usr/local/bin/dsh-write-capability')) return { code: 1, stdout: '', stderr: 'ENOSPC' }
        return { code: 0, stdout: '', stderr: '' }
      } }
      const kv = new MemoryKV()
      const states: string[] = []
      const originalSet = kv.set.bind(kv)
      kv.set = <V,>(name: string, value: V): void => {
        if (name.startsWith('sandbox-record:')) states.push((value as { state: string }).state)
        originalSet(name, value)
      }
      const ledger = new SandboxLedger(kv as never)
      const sandbox = new DockerSandbox({ ledger, runner,
        spec: { image: `worker@sha256:${'a'.repeat(64)}`, assignmentDirectory, bootstrapPath: bootstrap, bootstrapDigest: digest,
          releaseDirectory, releaseTimeoutSeconds: 10, broker: { socketDirectory, gitDirectory } },
        generationOf: () => 1, nonce: () => 'nonce-1', capability: { token: 'capability-token' } })
      sandbox.attest = async () => 'attestation-digest'
      await expect(sandbox.start({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 })).rejects.toThrow(/capability delivery failed: ENOSPC/)
      expect(calls.some(argv => argv[1] === 'rm' && argv.includes('cid-1'))).toBe(true)
      expect(ledger.list()).toEqual([])
      // The record never reached `released`: the bootstrap was never unlocked.
      expect(states).toContain('attested')
      expect(states).not.toContain('released')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('refuses broker mounts without a capability and a capability without broker mounts', async () => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const runner = { run: async () => ({ code: 0, stdout: '', stderr: '' }) }
    const baseSpec = { image: `worker@sha256:${'a'.repeat(64)}`, assignmentDirectory: '/tmp', bootstrapPath: '/tmp/bootstrap',
      bootstrapDigest: 'b'.repeat(64), releaseDirectory: '/tmp/releases', releaseTimeoutSeconds: 10 }
    const withBroker = new DockerSandbox({ ledger, runner, spec: { ...baseSpec, broker }, generationOf: () => 1 })
    await expect(withBroker.start({ ticketId: 't', assignmentId: 'a', generation: 1 })).rejects.toThrow(/require a per-Assignment capability/)
    const withCapability = new DockerSandbox({ ledger, runner, spec: baseSpec, generationOf: () => 1, capability: { token: 'x' } })
    await expect(withCapability.start({ ticketId: 't', assignmentId: 'a', generation: 1 })).rejects.toThrow(/requires the broker mounts/)
  })
})
