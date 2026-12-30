import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { atomicWriteFile, BrokerAudit, ensurePrivateDirectory, isBrokerTempPath, OperationRecords, quarantinePath,
  sweepOperations, type OperationRecord } from '../src/sandbox/records.ts'
import type { TerminationVerdict } from '../src/sandbox/gate.ts'
import { tempRoot } from './fixtures/tmp.ts'

const dirs: string[] = []
const temp = (): string => { const dir = tempRoot('sandbox-records-'); dirs.push(dir); return dir }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const statLine = (pid: number, state: string, starttime: string): string => {
  const fields = Array.from({ length: 50 }, () => '0')
  fields[0] = state
  fields[19] = starttime
  return `${pid} (node) ${fields.join(' ')}\n`
}
const record = (over: Partial<OperationRecord> = {}): OperationRecord => ({
  version: 1, opId: 'op1', kind: 'git.push', assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1,
  instanceId: 'instance-old', brokerPid: 111, brokerStarttime: '500', state: 'running',
  createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', ...over,
})

describe('operation records and audit', () => {
  it('writes atomic records with private modes and updates them', () => {
    const root = temp()
    const records = new OperationRecords(join(root, 'operations'))
    records.create(record())
    expect((lstatSync(join(root, 'operations')).mode & 0o777).toString(8)).toBe('700')
    expect((lstatSync(join(root, 'operations', 'op1.json')).mode & 0o777).toString(8)).toBe('600')
    expect(records.get('op1')).toMatchObject({ opId: 'op1', state: 'running' })
    records.update('op1', { state: 'quarantined', detail: 'still running' })
    expect(records.get('op1')).toMatchObject({ state: 'quarantined', detail: 'still running' })
    records.remove('op1')
    expect(records.get('op1')).toBeUndefined()
  })

  it('refuses a symlink as a record target and wrong directory modes', () => {
    const root = temp()
    mkdirSync(join(root, 'operations'), { mode: 0o755 })
    chmodSync(join(root, 'operations'), 0o755)
    expect(() => ensurePrivateDirectory(join(root, 'operations'), 0o700)).toThrow(/mode/)
    const dir = join(root, 'ok')
    ensurePrivateDirectory(dir, 0o700)
    writeFileSync(join(root, 'target'), 'x')
    const link = join(dir, 'link.json')
    symlinkSync(join(root, 'target'), link)
    expect(() => atomicWriteFile(link, 'data')).toThrow(/symlink/)
  })

  it('reports malformed records instead of dropping them', () => {
    const root = temp()
    const records = new OperationRecords(join(root, 'operations'))
    records.create(record())
    writeFileSync(join(root, 'operations', 'broken.json'), '{not json')
    const scan = records.scan()
    expect(scan.records.map(item => item.opId)).toEqual(['op1'])
    expect(scan.malformed).toEqual([join(root, 'operations', 'broken.json')])
  })

  it('appends JSON-lines audit entries with private mode', async () => {
    const root = temp()
    const audit = new BrokerAudit(join(root, 'operations'))
    await audit.append({ at: '2026-12-22T00:00:00.000Z', op: 'gh', result: 'allow', assignmentId: 'a1', exitCode: 0 })
    await audit.append({ at: '2026-12-22T00:00:01.000Z', op: 'git.push', result: 'deny', code: 'lease_mismatch' })
    const lines = readFileSync(join(root, 'operations', 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(lines).toEqual([
      { at: '2026-12-22T00:00:00.000Z', op: 'gh', result: 'allow', assignmentId: 'a1', exitCode: 0 },
      { at: '2026-12-22T00:00:01.000Z', op: 'git.push', result: 'deny', code: 'lease_mismatch' },
    ])
    expect((lstatSync(join(root, 'operations', 'audit.jsonl')).mode & 0o777).toString(8)).toBe('600')
  })

  it('quarantines by rename and never deletes', () => {
    const root = temp()
    const source = join(root, 'leftover')
    mkdirSync(source)
    writeFileSync(join(source, 'file'), 'x')
    const moved = quarantinePath(source, join(root, 'quarantine'), 'leftover')
    expect(moved.ok).toBe(true)
    expect(existsSync(source)).toBe(false)
    expect(existsSync((moved as { path: string }).path)).toBe(true)
  })
})

describe('startup sweep', () => {
  const brokerFs = '/broker-fs'

  function setup() {
    const root = temp()
    const recordsRoot = join(root, 'operations'), quarantine = join(root, 'quarantine')
    const assignmentTmp = join(root, 'a1', 'work', 'tmp')
    mkdirSync(assignmentTmp, { recursive: true })
    const records = new OperationRecords(recordsRoot)
    return { root, records, quarantine, assignmentTmp, recordsRoot }
  }

  it('keeps active operations and operations of a live broker', async () => {
    const { root, records, quarantine, assignmentTmp } = setup()
    const activeTmp = join(assignmentTmp, 'active')
    mkdirSync(activeTmp)
    records.create(record({ opId: 'active', tempDirectory: activeTmp, instanceId: 'current', brokerPid: 222, brokerStarttime: '900' }))
    const liveTmp = join(assignmentTmp, 'live')
    mkdirSync(liveTmp)
    records.create(record({ opId: 'live', tempDirectory: liveTmp, instanceId: 'other', brokerPid: 333, brokerStarttime: '901' }))
    const result = await sweepOperations({
      records, brokerFs: root, quarantineRoot: quarantine, instanceId: 'current', brokerPid: 222, brokerStarttime: '900',
      readFile: path => path === '/proc/333/stat' ? statLine(333, 'S', '901') : statLine(999, 'S', '1'),
      confirmTermination: async () => ({ state: 'terminated' }), killUnit: async () => undefined, report: () => undefined,
    })
    expect(result.kept.sort()).toEqual(['active', 'live'])
    expect(result.removed).toEqual([])
    expect(existsSync(activeTmp)).toBe(true)
    expect(existsSync(liveTmp)).toBe(true)
  })

  it('recovers a dead broker only after confirming scope termination, then removes temp and record', async () => {
    const { root, records, quarantine, assignmentTmp } = setup()
    const tempDir = join(assignmentTmp, 'dead')
    mkdirSync(tempDir)
    records.create(record({ opId: 'dead', tempDirectory: tempDir, instanceId: 'old', brokerPid: 111, brokerStarttime: '500', unit: 'dsh-git-x.scope' }))
    const killed: string[] = []
    const result = await sweepOperations({
      records, brokerFs: root, quarantineRoot: quarantine, instanceId: 'current', brokerPid: 222, brokerStarttime: '900',
      readFile: path => path === '/proc/111/stat' ? statLine(111, 'Z', '500') : statLine(999, 'S', '1'),
      confirmTermination: async () => ({ state: 'terminated' }), killUnit: async unit => { killed.push(unit) }, report: () => undefined,
    })
    expect(killed).toEqual(['dsh-git-x.scope'])
    expect(result.removed).toEqual(['dead'])
    expect(existsSync(tempDir)).toBe(false)
    expect(records.get('dead')).toBeUndefined()
  })

  it('quarantines and keeps data when the scope is not confirmed terminated; never deletes', async () => {
    for (const verdict of [{ state: 'running', detail: 'cgroup still holds a process' }, { state: 'ambiguous', detail: 'unreadable' }] as TerminationVerdict[]) {
      const { root, records, quarantine, assignmentTmp } = setup()
      const tempDir = join(assignmentTmp, 'stuck')
      mkdirSync(tempDir)
      records.create(record({ opId: 'stuck', tempDirectory: tempDir, instanceId: 'old', brokerPid: 111, brokerStarttime: '500', unit: 'dsh-git-y.scope' }))
      const result = await sweepOperations({
        records, brokerFs: root, quarantineRoot: quarantine, instanceId: 'current', brokerPid: 222, brokerStarttime: '900',
        readFile: path => path === '/proc/111/stat' ? statLine(111, 'Z', '500') : statLine(999, 'S', '1'),
        confirmTermination: async () => verdict, killUnit: async () => undefined, report: () => undefined,
      })
      expect(result.kept).toEqual(['stuck'])
      expect(existsSync(tempDir)).toBe(true)
      expect(records.get('stuck')).toMatchObject({ state: 'quarantined' })
    }
  })

  it('quarantines malformed records and unrecorded temp directories without deleting them', async () => {
    const { root, records, quarantine, assignmentTmp } = setup()
    mkdirSync(join(records.directory), { recursive: true })
    writeFileSync(join(records.directory, 'broken.json'), 'not json')
    const orphan = join(assignmentTmp, 'orphan')
    mkdirSync(orphan)
    const result = await sweepOperations({
      records, brokerFs: root, quarantineRoot: quarantine, instanceId: 'current', brokerPid: 222, brokerStarttime: '900',
      readFile: () => statLine(999, 'S', '1'),
      confirmTermination: async () => ({ state: 'terminated' }), killUnit: async () => undefined, report: () => undefined,
    })
    expect(result.quarantined).toContain(orphan)
    expect(existsSync(orphan)).toBe(false)
    expect(existsSync(quarantine)).toBe(true)
    expect(readdirSync(quarantine).length).toBeGreaterThanOrEqual(2)
  })

  it('refuses to touch a recorded temp directory outside the broker temp root', async () => {
    const { root, records, quarantine } = setup()
    const outside = temp()
    const target = join(outside, 'keep')
    mkdirSync(target)
    records.create(record({ opId: 'outside', tempDirectory: target, instanceId: 'old', brokerPid: 111, brokerStarttime: '500' }))
    const result = await sweepOperations({
      records, brokerFs: root, quarantineRoot: quarantine, instanceId: 'current', brokerPid: 222, brokerStarttime: '900',
      readFile: path => path === '/proc/111/stat' ? statLine(111, 'Z', '500') : statLine(999, 'S', '1'),
      confirmTermination: async () => ({ state: 'terminated' }), killUnit: async () => undefined, report: () => undefined,
    })
    expect(result.kept).toEqual(['outside'])
    expect(existsSync(target)).toBe(true)
    expect(isBrokerTempPath(target, root)).toBe(false)
    expect(isBrokerTempPath(join(root, 'a1', 'work', 'tmp', 'op'), root)).toBe(true)
    expect(isBrokerTempPath(join(root, 'a1', 'work', 'tmp', '..', 'control'), root)).toBe(false)
    expect(isBrokerTempPath(join(root, 'a1', 'socket', 'broker.sock'), root)).toBe(false)
  })
})


describe('fetch mirror swap crash recovery', () => {
  interface CrashOptions { staging?: boolean; old?: boolean; swap?: boolean; mirror?: boolean }
  function crashSetup(options: CrashOptions = {}) {
    const root = temp()
    const brokerFs = join(root, 'broker-fs')
    const assignmentId = 'assignment-1'
    const mirror = join(brokerFs, assignmentId, 'git', 'origin.git')
    const tempDirectory = join(brokerFs, assignmentId, 'work', 'tmp', 'fetch-crash')
    mkdirSync(tempDirectory, { recursive: true, mode: 0o700 })
    if (options.mirror) { mkdirSync(mirror, { recursive: true }); writeFileSync(join(mirror, 'content'), 'existing') }
    if (options.old) { mkdirSync(join(tempDirectory, 'old.git')); writeFileSync(join(tempDirectory, 'old.git', 'content'), 'old') }
    if (options.staging) { mkdirSync(join(tempDirectory, 'staging.git')); writeFileSync(join(tempDirectory, 'staging.git', 'content'), 'new') }
    if (options.swap !== false) writeFileSync(join(tempDirectory, 'swap'), 'swap-started\n')
    const records = new OperationRecords(join(brokerFs, 'operations'))
    records.create(record({ opId: 'fetch-crash', kind: 'git.fetch', assignmentId, instanceId: 'old', brokerPid: 111,
      brokerStarttime: '500', tempDirectory }))
    return { root, brokerFs, mirror, tempDirectory, records }
  }
  async function sweepOf(setup: ReturnType<typeof crashSetup>) {
    const reports: string[] = []
    const result = await sweepOperations({
      records: setup.records, brokerFs: setup.brokerFs, quarantineRoot: join(setup.brokerFs, 'quarantine'),
      instanceId: 'current', brokerPid: 222, brokerStarttime: '900',
      readFile: path => path === '/proc/111/stat' ? statLine(111, 'Z', '500') : statLine(999, 'S', '1'),
      confirmTermination: async () => ({ state: 'terminated' }), killUnit: async () => undefined, report: message => { reports.push(message) },
    })
    return { result, reports }
  }

  it('restores the refreshed mirror after a crash between the two swap renames', async () => {
    const setup = crashSetup({ staging: true, old: true })
    const { result, reports } = await sweepOf(setup)
    expect(existsSync(setup.mirror)).toBe(true)
    expect(readFileSync(join(setup.mirror, 'content'), 'utf8')).toBe('new')
    expect(existsSync(join(setup.mirror, 'other'))).toBe(false)
    expect(existsSync(setup.tempDirectory)).toBe(false)
    expect(setup.records.scan().records).toEqual([])
    expect(result.removed).toEqual(['fetch-crash'])
    expect(reports.join('\n')).toMatch(/restored the refreshed mirror/)
  })

  it('falls back to the previous mirror when only old.git survived', async () => {
    const setup = crashSetup({ old: true })
    await sweepOf(setup)
    expect(readFileSync(join(setup.mirror, 'content'), 'utf8')).toBe('old')
    expect(existsSync(setup.tempDirectory)).toBe(false)
  })

  it('restores the previous mirror from old.git even when the swap marker is absent', async () => {
    const setup = crashSetup({ old: true, staging: true, swap: false })
    await sweepOf(setup)
    expect(readFileSync(join(setup.mirror, 'content'), 'utf8')).toBe('old')
    expect(existsSync(setup.tempDirectory)).toBe(false)
  })

  it('never promotes a partial staging mirror when the swap never started', async () => {
    const setup = crashSetup({ staging: true, swap: false })
    await sweepOf(setup)
    expect(existsSync(setup.mirror)).toBe(false)
    expect(existsSync(setup.tempDirectory)).toBe(false)
    expect(setup.records.scan().records).toEqual([])
  })

  it('keeps an existing mirror and discards the swap copies', async () => {
    const setup = crashSetup({ mirror: true, staging: true, old: true })
    await sweepOf(setup)
    expect(readFileSync(join(setup.mirror, 'content'), 'utf8')).toBe('existing')
    expect(existsSync(setup.tempDirectory)).toBe(false)
  })

  it('keeps the record and temp data when the mirror parent has an insecure mode', async () => {
    const setup = crashSetup({ old: true })
    const gitParent = join(setup.brokerFs, 'assignment-1', 'git')
    mkdirSync(gitParent, { recursive: true })
    chmodSync(gitParent, 0o755)
    const reports: string[] = []
    const result = await sweepOperations({
      records: setup.records, brokerFs: setup.brokerFs, quarantineRoot: join(setup.brokerFs, 'quarantine'),
      instanceId: 'current', brokerPid: 222, brokerStarttime: '900',
      readFile: path => path === '/proc/111/stat' ? statLine(111, 'Z', '500') : statLine(999, 'S', '1'),
      confirmTermination: async () => ({ state: 'terminated' }), killUnit: async () => undefined, report: message => { reports.push(message) },
    })
    expect(result.kept).toEqual(['fetch-crash'])
    expect(existsSync(setup.tempDirectory)).toBe(true)
    expect(existsSync(setup.mirror)).toBe(false)
    expect(reports.join('\n')).toMatch(/mode 755, expected 700/)
  })

  it('treats a record of an earlier service instance in the same process as dead, not as a live broker', async () => {
    const setup = crashSetup({ staging: true })
    const records = new OperationRecords(join(setup.brokerFs, 'operations'))
    records.create(record({ opId: 'same-process', kind: 'git.fetch', assignmentId: 'assignment-1', instanceId: 'old-instance',
      brokerPid: 222, brokerStarttime: '900', tempDirectory: setup.tempDirectory }))
    // Drop the record created by crashSetup so only the same-process one remains.
    records.remove('fetch-crash')
    const result = await sweepOperations({
      records, brokerFs: setup.brokerFs, quarantineRoot: join(setup.brokerFs, 'quarantine'),
      instanceId: 'current', brokerPid: 222, brokerStarttime: '900',
      // The record's pid/starttime are still alive: they are this very process.
      readFile: path => path === '/proc/222/stat' ? statLine(222, 'S', '900') : statLine(999, 'S', '1'),
      confirmTermination: async () => ({ state: 'terminated' }), killUnit: async () => undefined, report: () => undefined,
    })
    expect(result.kept).toEqual([])
    expect(result.removed).toEqual(['same-process'])
    expect(existsSync(setup.tempDirectory)).toBe(false)
  })
})


describe('acceptance test hooks', () => {
  it('lets an injected beforeWrite hook simulate ENOSPC on create and update without writing', () => {
    const root = temp()
    const actions: string[] = []
    const records = new OperationRecords(join(root, 'operations'), {
      beforeWrite: action => { actions.push(action); if (action === 'create' || action === 'update') throw new Error('ENOSPC: no space left on device') },
    })
    expect(() => records.create(record())).toThrow(/ENOSPC/)
    expect(existsSync(join(root, 'operations', 'op1.json'))).toBe(false)
    expect(records.scan().records).toEqual([])
    expect(actions).toEqual(['create'])

    const ok = new OperationRecords(join(root, 'ok'))
    ok.create(record())
    const guarded = new OperationRecords(join(root, 'ok'), {
      beforeWrite: action => { actions.push(action); if (action === 'update') throw new Error('ENOSPC: no space left on device') },
    })
    expect(() => guarded.update('op1', { state: 'quarantined' })).toThrow(/ENOSPC/)
    expect(guarded.get('op1')?.state).toBe('running')
    expect(actions).toEqual(['create', 'update'])
  })

  it('uses an injected quarantine function and keeps the data when it fails', async () => {
    const root = temp()
    const brokerFs = join(root, 'broker-fs')
    const orphan = join(brokerFs, 'assignment-1', 'work', 'tmp', 'leftover')
    mkdirSync(orphan, { recursive: true, mode: 0o700 })
    writeFileSync(join(orphan, 'data.txt'), 'kept')
    const records = new OperationRecords(join(brokerFs, 'operations'))
    const reports: string[] = []
    const failed = await sweepOperations({
      records, brokerFs, quarantineRoot: join(brokerFs, 'quarantine'), instanceId: 'current',
      brokerPid: process.pid, brokerStarttime: '1',
      quarantine: () => ({ ok: false, error: 'ENOSPC: no space left on device' }),
      confirmTermination: async () => ({ state: 'terminated' }), killUnit: async () => undefined,
      report: message => { reports.push(message) },
    })
    expect(failed.quarantined).toEqual([])
    expect(existsSync(join(orphan, 'data.txt'))).toBe(true)
    expect(reports.join('\n')).toMatch(/ENOSPC/)

    const quarantined: string[] = []
    const succeeded = await sweepOperations({
      records, brokerFs, quarantineRoot: join(brokerFs, 'quarantine'), instanceId: 'current',
      brokerPid: process.pid, brokerStarttime: '1',
      quarantine: (source, quarantineRoot, name) => { quarantined.push(`${source}|${quarantineRoot}|${name}`); return { ok: true, path: name } },
      confirmTermination: async () => ({ state: 'terminated' }), killUnit: async () => undefined, report: () => undefined,
    })
    expect(succeeded.quarantined).toEqual([orphan])
    expect(quarantined).toEqual([`${orphan}|${join(brokerFs, 'quarantine')}|assignment-1-leftover`])
  })
})
