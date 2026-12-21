import { describe, expect, it } from 'vitest'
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
    SecurityOpt: ['no-new-privileges'], ReadonlyRootfs: true },
  State: { Pid: 4242, Running: true, Status: 'running' },
  Mounts: [{ Type: 'bind', Source: expected.assignmentDirectory, Destination: expected.assignmentDirectory, RW: true },
    { Type: 'bind', Source: expected.releaseDirectory, Destination: '/run/dsh-release', RW: false },
    { Type: 'bind', Source: expected.bootstrapPath, Destination: '/run/dsh-bootstrap/bootstrap', RW: false },
    { Type: 'bind', Source: '/etc/resolv.conf', Destination: '/etc/resolv.conf', RW: true }],
}
const process: ProcessFacts = { pid: 4242, starttime: '12345', cgroup: `0::/user.slice/docker-${expected.containerId}.scope`, nspid: '4242', uidMap: '0 1003 1' }
const probe: ProbeFacts = {
  target: { dev: 50, ino: 123 }, uid: 1001, gid: 1001, capEff: '0000000000000000', interfaces: ['lo'], uidMap: '0 1001 1',
  mountInfo: [`900 1 0:50 / ${expected.assignmentDirectory} rw,relatime - ext4 /dev/sda rw`,
    `901 1 0:51 / /etc/resolv.conf rw,relatime - ext4 /dev/sda rw`].join('\n'),
}
const held = { dev: 50, ino: 123 }

describe('sandbox attestation', () => {
  it('accepts a fully matching container', () => {
    expect(attestationRefusal({ inspect, process, probe, held, expected })).toBeUndefined()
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
    ['unexpected mount', (value: ContainerInspect) => { value.Mounts.push({ Type: 'bind', Source: '/home', Destination: '/home', RW: true }) }],
    ['missing mount', (value: ContainerInspect) => { value.Mounts = value.Mounts.filter(mount => mount.Destination !== '/run/dsh-bootstrap/bootstrap') }],
    ['mount mode', (value: ContainerInspect) => { value.Mounts[0]!.RW = false }],
    ['not running', (value: ContainerInspect) => { value.State.Running = false }],
  ])('refuses a differing %s', (_name, change) => {
    const changed = structuredClone(inspect)
    change(changed)
    expect(attestationRefusal({ inspect: changed, process, probe, held, expected })).toMatch(/^Sandbox attestation failed:/)
  })

  it('refuses a differing process identity', () => {
    expect(attestationRefusal({ inspect, process: { ...process, cgroup: '0::/other' }, probe, held, expected })).toMatch(/cgroup/)
    expect(attestationRefusal({ inspect, process: { ...process, pid: 1 }, probe, held, expected })).toMatch(/pid/)
    expect(attestationRefusal({ inspect, process: { ...process, starttime: '' }, probe, held, expected })).toMatch(/identity/)
  })

  it('refuses a probe that disagrees with the mount or the sandbox profile', () => {
    expect(attestationRefusal({ inspect, process, probe: { ...probe, target: { dev: 50, ino: 999 } }, held, expected })).toMatch(/target differs/)
    expect(attestationRefusal({ inspect, process, probe: { ...probe, capEff: '0000000000000001' }, held, expected })).toMatch(/capabilities/)
    expect(attestationRefusal({ inspect, process, probe: { ...probe, interfaces: ['lo', 'eth0'] }, held, expected })).toMatch(/interfaces/)
    expect(attestationRefusal({ inspect, process, probe: { ...probe, uid: 0 }, held, expected })).toMatch(/user differs/)
    expect(attestationRefusal({ inspect, process, probe: { ...probe, mountInfo: '' }, held, expected })).toMatch(/one mount/)
    expect(attestationRefusal({ inspect, process, probe: { ...probe,
      mountInfo: `900 1 0:50 / ${expected.assignmentDirectory} ro,relatime - ext4 /dev/sda ro` }, held, expected })).toMatch(/not writable/)
  })

  it('parses mountinfo rows and unescapes mount points', () => {
    expect(parseMountInfo('900 1 0:50 / /state/work/a\\040b rw,relatime - ext4 /dev/sda rw')).toEqual([
      { mountPoint: '/state/work/a b', options: ['rw', 'relatime'], fsType: 'ext4', source: '/dev/sda', root: '/', majorMinor: '0:50' }])
  })

  it('parses the bootstrap probe report', () => {
    const text = ['TARGETDEV=50', 'TARGETINO=123', 'UID=1001', 'GID=1001', 'CAPEFF=0000000000000000', 'IFACES=lo',
      'UIDMAP_BEGIN', '0 1001 1', 'UIDMAP_END', 'MOUNTINFO_BEGIN', '900 1 0:50 / /state/work/ticket-1 rw - ext4 /dev/sda rw', 'MOUNTINFO_END'].join('\n')
    expect(parseProbe(text)).toEqual({ target: { dev: 50, ino: 123 }, uid: 1001, gid: 1001, capEff: '0000000000000000',
      interfaces: ['lo'], uidMap: '0 1001 1', mountInfo: '900 1 0:50 / /state/work/ticket-1 rw - ext4 /dev/sda rw' })
  })
})

describe('release line', () => {
  it('names the generation and nonce in one line', () => {
    expect(releaseLine({ ticketId: 't', assignmentId: 'a', generation: 3 }, 'n')).toBe('RELEASE t a 3 n\n')
  })
})
