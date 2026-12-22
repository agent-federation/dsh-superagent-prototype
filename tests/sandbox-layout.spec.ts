import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BROKER_DESTINATION, BrokerLayout, CAPABILITY_PATH, MIRROR_DESTINATION } from '../src/sandbox/layout.ts'

describe('broker layout', () => {
  const layout = new BrokerLayout('/home/agent/state/broker-fs')

  it('keeps container-visible mounts separate from host-only work, operations and quarantine', () => {
    const assignment = layout.forAssignment('a1b2c3')
    expect(assignment.socketDirectory).toBe(join('/home/agent/state/broker-fs', 'a1b2c3', 'socket'))
    expect(assignment.socketPath).toBe(join(assignment.socketDirectory, 'broker.sock'))
    expect(assignment.gitDirectory).toBe(join('/home/agent/state/broker-fs', 'a1b2c3', 'git'))
    expect(assignment.mirror).toBe(join(assignment.gitDirectory, 'origin.git'))
    expect(assignment.work).toBe(join('/home/agent/state/broker-fs', 'a1b2c3', 'work'))
    expect(assignment.control).toBe(join(assignment.work, 'control'))
    expect(assignment.internalSocket).toBe(join(assignment.control, 'broker-internal.sock'))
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

  it('refuses path traversal and non-absolute broker filesystems', () => {
    expect(() => layout.forAssignment('../escape')).toThrow(/Invalid assignment id/)
    expect(() => layout.forAssignment('a/b')).toThrow(/Invalid assignment id/)
    expect(() => layout.forAssignment('')).toThrow(/Invalid assignment id/)
    expect(() => new BrokerLayout('relative/path')).toThrow(/absolute/)
  })
})
