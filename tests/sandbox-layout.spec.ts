import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BROKER_DESTINATION, BrokerLayout, CAPABILITY_PATH, MIRROR_DESTINATION } from '../src/sandbox/layout.ts'

describe('broker layout', () => {
  const layout = new BrokerLayout('/home/agent/state/broker-fs', '/run/user/1003/dsh-broker')

  it('keeps container-visible mounts separate from host-only work, operations and quarantine', () => {
    const assignment = layout.forAssignment('a1b2c3')
    expect(assignment.socketDirectory).toBe(join('/run/user/1003/dsh-broker', 'a1b2c3', 'socket'))
    expect(assignment.socketPath).toBe(join(assignment.socketDirectory, 'broker.sock'))
    expect(assignment.internalSocket).toBe(join('/run/user/1003/dsh-broker', 'a1b2c3', 'internal.sock'))
    expect(assignment.gitDirectory).toBe(join('/home/agent/state/broker-fs', 'a1b2c3', 'git'))
    expect(assignment.mirror).toBe(join(assignment.gitDirectory, 'origin.git'))
    expect(assignment.work).toBe(join('/home/agent/state/broker-fs', 'a1b2c3', 'work'))
    expect(assignment.control).toBe(join(assignment.work, 'control'))
    expect(assignment.helperSecret).toBe(join(assignment.control, 'helper-secret'))
    expect(assignment.tmp).toBe(join(assignment.work, 'tmp'))
    expect(assignment.mirrorStaging).toBe(join(assignment.work, 'mirror-staging'))
    expect(layout.operations).toBe(join('/home/agent/state/broker-fs', 'operations'))
    expect(layout.quarantine).toBe(join('/home/agent/state/broker-fs', 'quarantine'))
    // Nothing host-only may live under a mounted directory.
    for (const mounted of [assignment.socketDirectory, assignment.gitDirectory]) {
      for (const hostOnly of [assignment.work, layout.operations, layout.quarantine]) expect(hostOnly.startsWith(`${mounted}/`)).toBe(false)
    }
  })

  it('names exactly two read-only mounts: the socket directory and the mirror directory', () => {
    const assignment = layout.forAssignment('abc123')
    expect(layout.mounts(assignment)).toEqual([
      { source: assignment.socketDirectory, target: BROKER_DESTINATION, readOnly: true },
      { source: assignment.gitDirectory, target: MIRROR_DESTINATION, readOnly: true },
    ])
    expect(BROKER_DESTINATION).toBe('/run/dsh-broker')
    expect(MIRROR_DESTINATION).toBe('/run/dsh-git')
    expect(CAPABILITY_PATH).toBe('/tmp/dsh-capability')
  })

  it('keeps every Unix socket path within the 108-byte AF_UNIX limit at the provisioned deployment path', () => {
    const brokerFs = '/home/agent/.dsh-superagent-contract-builder/state/broker-fs'
    const deployment = new BrokerLayout(brokerFs, '/run/user/1003/dsh-broker')
    const assignment = deployment.forAssignment('8931f5478e2b84493f5b3af56f94f2a8')
    for (const path of [assignment.socketPath, assignment.internalSocket]) {
      expect(Buffer.byteLength(`${path}\0`)).toBeLessThanOrEqual(108)
    }
    // The old layout kept the socket under BROKER_FS, which exceeds the AF_UNIX limit with a 32-hex id.
    expect(Buffer.byteLength(`${brokerFs}/8931f5478e2b84493f5b3af56f94f2a8/socket/broker.sock\0`)).toBeGreaterThan(108)
    expect(Buffer.byteLength(`${brokerFs}/8931f5478e2b84493f5b3af56f94f2a8/work/control/broker-internal.sock\0`)).toBeGreaterThan(108)
  })

  it('refuses path traversal and non-absolute broker filesystems', () => {
    expect(() => layout.forAssignment('../escape')).toThrow(/Invalid assignment id/)
    expect(() => layout.forAssignment('a/b')).toThrow(/Invalid assignment id/)
    expect(() => layout.forAssignment('')).toThrow(/Invalid assignment id/)
    expect(() => new BrokerLayout('relative/path')).toThrow(/absolute/)
  })
})
