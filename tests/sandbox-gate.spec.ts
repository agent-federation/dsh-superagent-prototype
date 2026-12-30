import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildScopeCommand, classifyCgroup, confirmScopeTerminated, DEFAULT_SCOPE_LIMITS, parseFileSizeLimits,
  parseSystemdTimespan, readProcessState, scopeUnitName, ScopeRunner, spawnGateChild, systemdUserScopeAvailable,
  verifyScopeLimits, type CommandResult, type GateSpawner } from '../src/sandbox/gate.ts'
import { socketDir } from './fixtures/tmp.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tempDirs: string[] = []
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const UNIT = 'dsh-git-abc123-1-op1.scope'
const CGROUP = `/user.slice/user-1001.slice/user@1001.service/app.slice/${UNIT}`
const CGROUP_ROOT = '/sys/fs/cgroup'

/** A synthetic /proc/<pid>/stat line with the given state and starttime. */
function statLine(pid: number, state: string, starttime: string): string {
  const fields = Array.from({ length: 50 }, () => '0')
  fields[0] = state
  fields[19] = starttime
  return `${pid} (git) ${fields.join(' ')}\n`
}
const limitsLine = (soft: number, hard: number) => `Max file size             ${soft}             ${hard}             bytes\n`
type RunCommand = NonNullable<ConstructorParameters<typeof ScopeRunner>[0]['runCommand']>
/** Fake systemctl runner: records calls and answers the RuntimeMaxSec inquiry from a real scope. */
const scopeCommand = (runtimeMax = '2min', calls?: string[][]): RunCommand => async argv => {
  calls?.push(argv)
  if (argv[argv.indexOf('-p') + 1] === 'RuntimeMaxUSec') return { code: 0, stdout: `RuntimeMaxUSec=${runtimeMax}\n`, stderr: '' }
  return { code: 0, stdout: '', stderr: '' }
}

/** A readFile fake backed by a map; missing paths throw ENOENT. */
function fakeFiles(files: Record<string, string>): (path: string) => string {
  return (path) => {
    if (Object.hasOwn(files, path)) return files[path]!
    const error = new Error(`ENOENT: no such file or directory, open '${path}'`) as NodeJS.ErrnoException
    error.code = 'ENOENT'
    throw error
  }
}

describe('scope command construction', () => {
  it('names a sanitized bounded scope unit', () => {
    expect(scopeUnitName('abc123', 3, 'op1')).toBe('dsh-git-abc123-3-op1.scope')
    expect(scopeUnitName('../bad id', 1, 'x/y')).toBe('dsh-git----bad-id-1-x-y.scope')
    expect(scopeUnitName('a'.repeat(100), 1, 'b'.repeat(100)).length).toBeLessThan(100)
  })

  it('builds systemd-run with all limits, the gate and the original Git argv', () => {
    const { argv, env } = buildScopeCommand({ systemdRunPath: '/usr/bin/systemd-run', gatePath: '/opt/broker/dsh-git-gate',
      unit: UNIT, controlSocket: '/run/broker/control.sock', gitPath: '/usr/bin/git', gitArgs: ['bundle', 'verify', 'x.bundle'],
      childEnv: { HOME: '/tmp/h', GIT_CONFIG_GLOBAL: '/dev/null' } })
    expect(env).toMatchObject({ HOME: '/tmp/h', GIT_CONFIG_GLOBAL: '/dev/null', DSH_GIT_GATE_FSIZE: '268435456' })
    expect(buildScopeCommand({ systemdRunPath: '/usr/bin/systemd-run', gatePath: '/opt/broker/dsh-git-gate', unit: UNIT,
      controlSocket: '/run/broker/control.sock', gitPath: '/usr/bin/git', gitArgs: [], childEnv: {},
      limits: { ...DEFAULT_SCOPE_LIMITS, fileSizeBytes: 65536 } }).env.DSH_GIT_GATE_FSIZE).toBe('65536')
    expect(argv).toEqual([
      '/usr/bin/systemd-run', '--user', '--scope', '--quiet', `--unit=${UNIT}`,
      '-p', 'MemoryMax=1073741824', '-p', 'MemorySwapMax=0', '-p', 'CPUQuota=200%', '-p', 'TasksMax=64',
      '-p', 'KillMode=control-group', '-p', 'RuntimeMaxSec=120',
      '--', '/opt/broker/dsh-git-gate', '/run/broker/control.sock', '/usr/bin/git', 'bundle', 'verify', 'x.bundle',
    ])
  })
})

describe('scope limit verification', () => {
  const files = {
    [`${CGROUP_ROOT}${CGROUP}/memory.max`]: '1073741824\n',
    [`${CGROUP_ROOT}${CGROUP}/memory.swap.max`]: '0\n',
    [`${CGROUP_ROOT}${CGROUP}/cpu.max`]: '200000 100000\n',
    [`${CGROUP_ROOT}${CGROUP}/pids.max`]: '64\n',
    '/proc/4242/limits': limitsLine(268435456, 268435456),
  }
  const verify = (over: Record<string, string> = {}, cgroupPath = CGROUP, leaderPid = 4242, unit = UNIT) =>
    verifyScopeLimits({ readFile: fakeFiles({ ...files, ...over }), cgroupPath, unit, leaderPid, cgroupRoot: CGROUP_ROOT })

  it('accepts matching cgroup values and file-size limits', () => {
    expect(verify()).toBeUndefined()
  })

  it('refuses any mismatch or unreadable value', () => {
    expect(verify({ [`${CGROUP_ROOT}${CGROUP}/memory.max`]: '2147483648\n' })).toMatch(/memory\.max/)
    expect(verify({ [`${CGROUP_ROOT}${CGROUP}/memory.swap.max`]: '1024\n' })).toMatch(/memory\.swap\.max/)
    expect(verify({ [`${CGROUP_ROOT}${CGROUP}/cpu.max`]: '100000 100000\n' })).toMatch(/cpu\.max/)
    expect(verify({ [`${CGROUP_ROOT}${CGROUP}/pids.max`]: '128\n' })).toMatch(/pids\.max/)
    expect(verify({ '/proc/4242/limits': limitsLine(268435456, 268435456 - 1) })).toMatch(/Max file size/)
    expect(verify({ '/proc/4242/limits': 'Max processes 1 1 processes\n' })).toMatch(/no Max file size/)
    expect(verify({}, CGROUP.replace(UNIT, 'other.scope'))).toMatch(/not the/)
    expect(verify({}, '/user.slice/user-1001.slice/user@1001.service/app.slice/../escape.scope')).toMatch(/not the/)
    const missing = Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith('memory.max')))
    expect(verifyScopeLimits({ readFile: fakeFiles(missing), cgroupPath: CGROUP, unit: UNIT, leaderPid: 4242, cgroupRoot: CGROUP_ROOT })).toMatch(/memory\.max is unreadable/)
    expect(verifyScopeLimits({ readFile: fakeFiles({}), cgroupPath: CGROUP, unit: UNIT, leaderPid: 0, cgroupRoot: CGROUP_ROOT })).toMatch(/pid/)
  })

  it('parses systemd time spans for RuntimeMaxSec', () => {
    expect(parseSystemdTimespan('2min')).toBe(120_000_000)
    expect(parseSystemdTimespan('120s')).toBe(120_000_000)
    expect(parseSystemdTimespan('1min 30s')).toBe(90_000_000)
    expect(parseSystemdTimespan('120000000')).toBe(120_000_000)
    expect(parseSystemdTimespan('1500ms')).toBe(1_500_000)
    expect(parseSystemdTimespan('infinity')).toBeUndefined()
    expect(parseSystemdTimespan('')).toBeUndefined()
    expect(parseSystemdTimespan('2min junk')).toBeUndefined()
  })

  it('parses /proc/<pid>/limits Max file size', () => {
    expect(parseFileSizeLimits(limitsLine(268435456, 268435456))).toEqual({ soft: 268435456, hard: 268435456 })
    expect(parseFileSizeLimits('nothing')).toBeUndefined()
  })
})

/** A fake cgroup tree: `dirs` keys are existing cgroup directories with optional procs/threads content. */
function fakeCgroup(dirs: Record<string, { procs?: string; threads?: string }>, unreadable: string[] = []) {
  const all = Object.keys(dirs)
  return {
    readdir: (path: string): string[] => {
      if (unreadable.includes(path)) { const error = new Error('EACCES') as NodeJS.ErrnoException; error.code = 'EACCES'; throw error }
      if (!Object.hasOwn(dirs, path)) {
        const error = new Error('ENOTDIR') as NodeJS.ErrnoException
        error.code = all.some(dir => dir.startsWith(`${path}/`)) ? 'EACCES' : 'ENOTDIR'
        throw error
      }
      const children = all.filter(dir => dir.startsWith(`${path}/`) && !dir.slice(path.length + 1).includes('/'))
        .map(dir => dir.slice(path.length + 1))
      return ['cgroup.procs', 'cgroup.threads', ...children]
    },
    readFile: (path: string): string => {
      const dir = path.slice(0, path.lastIndexOf('/'))
      const file = path.slice(path.lastIndexOf('/') + 1)
      const entry = dirs[dir]
      if (!entry || (file !== 'cgroup.procs' && file !== 'cgroup.threads')) {
        const error = new Error('ENOENT') as NodeJS.ErrnoException
        error.code = 'ENOENT'
        throw error
      }
      return file === 'cgroup.procs' ? entry.procs ?? '' : entry.threads ?? ''
    },
  }
}

describe('cgroup classification', () => {
  const start = `${CGROUP_ROOT}${CGROUP}`

  it('classifies empty, nonempty, absent and unreadable trees', () => {
    expect(classifyCgroup(CGROUP, { ...fakeCgroup({ [start]: {}, [`${start}/child`]: {} }), cgroupRoot: CGROUP_ROOT })).toBe('empty')
    expect(classifyCgroup(CGROUP, { ...fakeCgroup({ [start]: { procs: '123\n' } }), cgroupRoot: CGROUP_ROOT })).toBe('nonempty')
    expect(classifyCgroup(CGROUP, { ...fakeCgroup({ [start]: {}, [`${start}/child`]: { threads: '42\n' } }), cgroupRoot: CGROUP_ROOT })).toBe('nonempty')
    expect(classifyCgroup(CGROUP, { ...fakeCgroup({}), cgroupRoot: CGROUP_ROOT })).toBe('absent')
    expect(classifyCgroup(CGROUP, { ...fakeCgroup({ [start]: {} }, [start]), cgroupRoot: CGROUP_ROOT })).toBe('unreadable')
    expect(classifyCgroup('../x', { ...fakeCgroup({}), cgroupRoot: CGROUP_ROOT })).toBe('unreadable')
    // With isDirectory, control files are never probed with readdir.
    const probed: string[] = []
    const tree = fakeCgroup({ [start]: {}, [`${start}/child`]: { procs: '7\n' } })
    expect(classifyCgroup(CGROUP, { ...tree, isDirectory: path => path === start || path === `${start}/child`,
      readdir: path => { probed.push(path); return tree.readdir(path) }, cgroupRoot: CGROUP_ROOT })).toBe('nonempty')
    expect(probed).toEqual([start, `${start}/child`])
  })

  it('reads process state and starttime from /proc/<pid>/stat', () => {
    expect(readProcessState(4242, fakeFiles({ '/proc/4242/stat': statLine(4242, 'S', '999') }))).toEqual({ state: 'S', starttime: '999' })
    expect(readProcessState(4242, fakeFiles({}))).toBe('gone')
    expect(readProcessState(4242, fakeFiles({ '/proc/4242/stat': 'garbage' }))).toBe('unreadable')
    const eacces = () => { const error = new Error('EACCES') as NodeJS.ErrnoException; error.code = 'EACCES'; throw error }
    expect(readProcessState(4242, eacces)).toBe('unreadable')
  })
})

describe('scope termination predicate', () => {
  function harness(options: { stat?: string; cgroup?: ReturnType<typeof fakeCgroup>; unit?: string } = {}) {
    const files: Record<string, string> = {}
    if (options.stat !== undefined) files['/proc/4242/stat'] = options.stat
    const statRead = fakeFiles(files)
    const cgroup = options.cgroup ?? fakeCgroup({})
    return confirmScopeTerminated({
      unit: UNIT, leaderPid: 4242, leaderStarttime: '999', cgroupPath: CGROUP, cgroupRoot: CGROUP_ROOT,
      readFile: (path: string) => path.startsWith('/proc/') ? statRead(path) : cgroup.readFile(path),
      readdir: cgroup.readdir,
      systemctl: async (args): Promise<CommandResult> => args[0] === 'show' && options.unit !== undefined
        ? { code: 0, stdout: options.unit, stderr: '' }
        : { code: 0, stdout: 'LoadState=not-found\nActiveState=inactive\nSubState=dead\n', stderr: '' },
    })
  }
  const start = `${CGROUP_ROOT}${CGROUP}`

  it('terminates only when the leader is gone, the cgroup is empty or absent, and the unit is inactive', async () => {
    expect(await harness({ stat: statLine(4242, 'Z', '999') })).toEqual({ state: 'terminated' })
    expect(await harness({ stat: statLine(4242, 'S', '1000') })).toEqual({ state: 'terminated' })
    expect(await harness({ stat: statLine(4242, 'S', '999') })).toMatchObject({ state: 'running' })
    expect(await harness({ stat: statLine(4242, 'Z', '999'), unit: 'LoadState=loaded\nActiveState=active\n' })).toMatchObject({ state: 'running' })
    const nonempty = fakeCgroup({ [start]: { procs: '999\n' } })
    expect(await harness({ stat: statLine(4242, 'Z', '999'), cgroup: nonempty })).toMatchObject({ state: 'running' })
    const unreadable = fakeCgroup({ [start]: {} }, [start])
    expect(await harness({ stat: statLine(4242, 'Z', '999'), cgroup: unreadable })).toMatchObject({ state: 'ambiguous' })
    const empty = fakeCgroup({ [start]: {} })
    expect(await harness({ stat: statLine(4242, 'Z', '999'), cgroup: empty })).toEqual({ state: 'terminated' })
  })

  it('treats an absent cgroup as empty only with the leader gone and the unit inactive', async () => {
    expect(await harness({ stat: statLine(4242, 'Z', '999') })).toEqual({ state: 'terminated' })
    expect(await harness({ stat: statLine(4242, 'S', '999') })).toMatchObject({ state: 'running' })
    expect(await harness({ stat: statLine(4242, 'Z', '999'), unit: 'LoadState=loaded\nActiveState=active\n' })).toMatchObject({ state: 'running' })
  })

  it('reports ambiguity when the unit state cannot be read', async () => {
    const cgroup = fakeCgroup({})
    const verdict = await confirmScopeTerminated({
      unit: UNIT, leaderPid: 4242, leaderStarttime: '999', cgroupPath: CGROUP, cgroupRoot: CGROUP_ROOT,
      readFile: fakeFiles({ '/proc/4242/stat': statLine(4242, 'Z', '999') }),
      readdir: cgroup.readdir,
      systemctl: async () => ({ code: 1, stdout: '', stderr: 'Failed to connect to bus' }),
    })
    expect(verdict).toMatchObject({ state: 'ambiguous' })
  })
})

describe('scope runner', () => {
  const baseRunner = (over: Partial<ConstructorParameters<typeof ScopeRunner>[0]> = {}) => {
    const controlDirectory = socketDir('sandbox-gate-control-')
    tempDirs.push(controlDirectory)
    return new ScopeRunner({
      systemdRunPath: '/usr/bin/systemd-run', gatePath: '/opt/broker/dsh-git-gate',
      controlDirectory, runtimeDirectory: '/run/user/1001',
      ...over,
    })
  }

  it('handshakes with a gate, verifies limits and unlocks', async () => {
    const files: Record<string, string> = {
      [`${CGROUP_ROOT}${CGROUP}/memory.max`]: '1073741824\n',
      [`${CGROUP_ROOT}${CGROUP}/memory.swap.max`]: '0\n',
      [`${CGROUP_ROOT}${CGROUP}/cpu.max`]: '200000 100000\n',
      [`${CGROUP_ROOT}${CGROUP}/pids.max`]: '64\n',
      '/proc/4242/limits': limitsLine(268435456, 268435456),
      '/proc/4242/stat': statLine(4242, 'S', '777'),
    }
    let spawnEnv: Record<string, string> | undefined
    const spawner: GateSpawner = (argv, options) => {
      spawnEnv = options.env
      const controlSocket = argv[argv.indexOf('--') + 2]!
      const stdout = new PassThrough(), stderr = new PassThrough()
      const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        setTimeout(() => {
          const socket = net.connect(controlSocket, () => {
            socket.write(`READY 4242 ${CGROUP}\n`)
            socket.on('data', (data) => {
              if (data.toString().includes('UNLOCK')) {
                stdout.write('EXEC-OK\n')
                stdout.end(); stderr.end()
                resolve({ code: 0, signal: null })
              }
            })
          })
        }, 10)
      })
      return { stdout, stderr, done, terminate: () => undefined }
    }
    const runner = baseRunner({ spawn: spawner, readFile: fakeFiles(files), runCommand: scopeCommand() })
    const result = await runner.runGit({ unit: UNIT, gitPath: '/usr/bin/git', gitArgs: ['status'], env: { HOME: '/tmp/h', GIT_CONFIG_GLOBAL: '/dev/null' }, cwd: '/tmp' })
    expect(result).toMatchObject({ code: 0, stdout: 'EXEC-OK\n', unit: UNIT, leaderPid: 4242, leaderStarttime: '777', cgroupPath: CGROUP })
    // The user-bus environment is constructed explicitly instead of inherited from the DSH process.
    expect(spawnEnv).toMatchObject({ XDG_RUNTIME_DIR: '/run/user/1001', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1001/bus',
      HOME: '/tmp/h', GIT_CONFIG_GLOBAL: '/dev/null' })
  })

  it('calls onVerified with the verified scope identity before unlocking', async () => {
    const files: Record<string, string> = {
      [`${CGROUP_ROOT}${CGROUP}/memory.max`]: '1073741824\n',
      [`${CGROUP_ROOT}${CGROUP}/memory.swap.max`]: '0\n',
      [`${CGROUP_ROOT}${CGROUP}/cpu.max`]: '200000 100000\n',
      [`${CGROUP_ROOT}${CGROUP}/pids.max`]: '64\n',
      '/proc/4242/limits': limitsLine(268435456, 268435456),
      '/proc/4242/stat': statLine(4242, 'S', '777'),
    }
    const events: string[] = []
    let captured: unknown
    const spawner: GateSpawner = (argv) => {
      const controlSocket = argv[argv.indexOf('--') + 2]!
      const stdout = new PassThrough(), stderr = new PassThrough()
      const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        setTimeout(() => {
          const socket = net.connect(controlSocket, () => {
            socket.write(`READY 4242 ${CGROUP}\n`)
            socket.on('data', (data) => {
              if (data.toString().includes('UNLOCK')) {
                events.push('unlock')
                stdout.write('OK\n')
                stdout.end(); stderr.end()
                resolve({ code: 0, signal: null })
              }
            })
            socket.on('close', () => { stdout.end(); stderr.end(); resolve({ code: 10, signal: null }) })
          })
        }, 10)
      })
      return { stdout, stderr, done, terminate: () => { stdout.end(); stderr.end() } }
    }
    const runner = baseRunner({ spawn: spawner, readFile: fakeFiles(files), runCommand: scopeCommand() })
    const result = await runner.runGit({ unit: UNIT, gitPath: '/usr/bin/git', gitArgs: ['status'], env: {}, cwd: '/tmp',
      onVerified: (info) => { events.push('verified'); captured = info } })
    expect(result.code).toBe(0)
    expect(events).toEqual(['verified', 'unlock'])
    expect(captured).toEqual({ unit: UNIT, leaderPid: 4242, leaderStarttime: '777', cgroupPath: CGROUP })
  })

  it('refuses to unlock when onVerified fails, and kills the scope', async () => {
    const files: Record<string, string> = {
      [`${CGROUP_ROOT}${CGROUP}/memory.max`]: '1073741824\n',
      [`${CGROUP_ROOT}${CGROUP}/memory.swap.max`]: '0\n',
      [`${CGROUP_ROOT}${CGROUP}/cpu.max`]: '200000 100000\n',
      [`${CGROUP_ROOT}${CGROUP}/pids.max`]: '64\n',
      '/proc/4242/limits': limitsLine(268435456, 268435456),
      '/proc/4242/stat': statLine(4242, 'S', '777'),
    }
    const calls: string[][] = []
    let unlocked = false
    const spawner: GateSpawner = (argv) => {
      const controlSocket = argv[argv.indexOf('--') + 2]!
      const stdout = new PassThrough(), stderr = new PassThrough()
      let finish!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void
      const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => { finish = resolve })
      setTimeout(() => {
        const socket = net.connect(controlSocket, () => {
          socket.write(`READY 4242 ${CGROUP}\n`)
          socket.on('data', (data) => { if (data.toString().includes('UNLOCK')) unlocked = true })
          socket.on('close', () => { stdout.end(); stderr.end(); finish({ code: 10, signal: null }) })
        })
      }, 10)
      return { stdout, stderr, done, terminate: () => { stdout.end(); stderr.end(); finish({ code: null, signal: 'SIGKILL' }) } }
    }
    const runner = baseRunner({ spawn: spawner, readFile: fakeFiles(files), runCommand: scopeCommand('2min', calls) })
    await expect(runner.runGit({ unit: UNIT, gitPath: '/usr/bin/git', gitArgs: ['status'], env: {}, cwd: '/tmp',
      onVerified: () => { throw new Error('record identity failed') } })).rejects.toThrow('record identity failed')
    expect(unlocked).toBe(false)
    expect(calls.some(argv => argv.includes('kill'))).toBe(true)
  })

  it('refuses before unlocking when a scope limit is not applied, and kills the scope', async () => {
    const calls: string[][] = []
    let terminated = false
    const spawner: GateSpawner = (argv) => {
      const controlSocket = argv[argv.indexOf('--') + 2]!
      const stdout = new PassThrough(), stderr = new PassThrough()
      const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        setTimeout(() => {
          const socket = net.connect(controlSocket, () => {
            socket.write(`READY 4242 ${CGROUP}\n`)
            socket.on('data', () => { stdout.end(); stderr.end(); resolve({ code: 10, signal: null }) })
            socket.on('close', () => { stdout.end(); stderr.end(); resolve({ code: 10, signal: null }) })
          })
        }, 10)
      })
      return { stdout, stderr, done, terminate: () => { terminated = true } }
    }
    const files: Record<string, string> = {
      [`${CGROUP_ROOT}${CGROUP}/memory.max`]: '999\n',
      [`${CGROUP_ROOT}${CGROUP}/memory.swap.max`]: '0\n',
      [`${CGROUP_ROOT}${CGROUP}/cpu.max`]: '200000 100000\n',
      [`${CGROUP_ROOT}${CGROUP}/pids.max`]: '64\n',
      '/proc/4242/limits': limitsLine(268435456, 268435456),
    }
    const runner = baseRunner({ spawn: spawner, readFile: fakeFiles(files), runCommand: scopeCommand('2min', calls) })
    await expect(runner.runGit({ unit: UNIT, gitPath: '/usr/bin/git', gitArgs: ['status'], env: {}, cwd: '/tmp' }))
      .rejects.toMatchObject({ code: 'scope_limits_unverified' })
    expect(calls.some(argv => argv[0] === '/usr/bin/systemctl' && argv.includes('kill'))).toBe(true)
    expect(terminated).toBe(true)
  })

  it('refuses before unlocking when RuntimeMaxSec was silently dropped or changed, and kills the scope', async () => {
    const files: Record<string, string> = {
      [`${CGROUP_ROOT}${CGROUP}/memory.max`]: '1073741824\n',
      [`${CGROUP_ROOT}${CGROUP}/memory.swap.max`]: '0\n',
      [`${CGROUP_ROOT}${CGROUP}/cpu.max`]: '200000 100000\n',
      [`${CGROUP_ROOT}${CGROUP}/pids.max`]: '64\n',
      '/proc/4242/limits': limitsLine(268435456, 268435456),
    }
    const makeSpawner = (): GateSpawner => (argv) => {
      const controlSocket = argv[argv.indexOf('--') + 2]!
      const stdout = new PassThrough(), stderr = new PassThrough()
      const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        setTimeout(() => {
          const socket = net.connect(controlSocket, () => {
            socket.write(`READY 4242 ${CGROUP}\n`)
            socket.on('data', () => { stdout.end(); stderr.end(); resolve({ code: 10, signal: null }) })
            socket.on('close', () => { stdout.end(); stderr.end(); resolve({ code: 10, signal: null }) })
          })
        }, 10)
      })
      return { stdout, stderr, done, terminate: () => undefined }
    }
    for (const runtimeMax of ['infinity', '30s']) {
      const calls: string[][] = []
      const runner = baseRunner({ spawn: makeSpawner(), readFile: fakeFiles(files), runCommand: scopeCommand(runtimeMax, calls) })
      await expect(runner.runGit({ unit: UNIT, gitPath: '/usr/bin/git', gitArgs: ['status'], env: {}, cwd: '/tmp' }))
        .rejects.toMatchObject({ code: 'scope_limits_unverified' })
      expect(calls.some(argv => argv[0] === '/usr/bin/systemctl' && argv.includes('kill'))).toBe(true)
    }
  })

  it('aborts the scope when the stdout observer asks to stop', async () => {
    const calls: string[][] = []
    const files: Record<string, string> = {
      [`${CGROUP_ROOT}${CGROUP}/memory.max`]: '1073741824\n',
      [`${CGROUP_ROOT}${CGROUP}/memory.swap.max`]: '0\n',
      [`${CGROUP_ROOT}${CGROUP}/cpu.max`]: '200000 100000\n',
      [`${CGROUP_ROOT}${CGROUP}/pids.max`]: '64\n',
      '/proc/4242/limits': limitsLine(268435456, 268435456),
      '/proc/4242/stat': statLine(4242, 'S', '777'),
    }
    const spawner: GateSpawner = (argv) => {
      const controlSocket = argv[argv.indexOf('--') + 2]!
      const stdout = new PassThrough(), stderr = new PassThrough()
      const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        setTimeout(() => {
          const socket = net.connect(controlSocket, () => {
            socket.write(`READY 4242 ${CGROUP}\n`)
            socket.on('data', (data) => {
              if (data.toString().includes('UNLOCK')) {
                stdout.write('one\ntwo\nthree\n')
                socket.on('close', () => { stdout.end(); stderr.end(); resolve({ code: null, signal: 'SIGKILL' }) })
              }
            })
          })
        }, 10)
      })
      return { stdout, stderr, done, terminate: () => undefined }
    }
    const runner = baseRunner({ spawn: spawner, readFile: fakeFiles(files), runCommand: scopeCommand('2min', calls) })
    let seen = 0
    const result = await runner.runGit({ unit: UNIT, gitPath: '/usr/bin/git', gitArgs: ['rev-list', '--objects'],
      env: {}, cwd: '/tmp', onStdout: chunk => { seen += (chunk.match(/\n/g) ?? []).length; return seen < 2 } })
    expect(result.stdoutAborted).toBe(true)
    expect(result.stdoutBytes).toBeGreaterThan(0)
    expect(calls.some(argv => argv.includes('kill') && argv.includes(UNIT))).toBe(true)
  })

  it('refuses before unlocking when pressure appears, and when the scope exits early', async () => {
    const files: Record<string, string> = {
      [`${CGROUP_ROOT}${CGROUP}/memory.max`]: '1073741824\n',
      [`${CGROUP_ROOT}${CGROUP}/memory.swap.max`]: '0\n',
      [`${CGROUP_ROOT}${CGROUP}/cpu.max`]: '200000 100000\n',
      [`${CGROUP_ROOT}${CGROUP}/pids.max`]: '64\n',
      '/proc/4242/limits': limitsLine(268435456, 268435456),
      '/proc/4242/stat': statLine(4242, 'S', '777'),
    }
    const spawner: GateSpawner = (argv) => {
      const controlSocket = argv[argv.indexOf('--') + 2]!
      const stdout = new PassThrough(), stderr = new PassThrough()
      const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
        setTimeout(() => {
          const socket = net.connect(controlSocket, () => {
            socket.resume()
            socket.write(`READY 4242 ${CGROUP}\n`)
            socket.on('close', () => { stdout.end(); stderr.end(); resolve({ code: 10, signal: null }) })
          })
        }, 10)
      })
      return { stdout, stderr, done, terminate: () => undefined }
    }
    const runner = baseRunner({ spawn: spawner, readFile: fakeFiles(files), runCommand: scopeCommand() })
    await expect(runner.runGit({ unit: UNIT, gitPath: '/usr/bin/git', gitArgs: ['status'], env: {}, cwd: '/tmp', beforeUnlock: () => 'memory is low' }))
      .rejects.toMatchObject({ code: 'resource_pressure' })
    const exited = baseRunner({ spawn: () => {
      const stdout = new PassThrough(), stderr = new PassThrough()
      return { stdout, stderr, done: Promise.resolve({ code: 1, signal: null }), terminate: () => undefined }
    }, readFile: fakeFiles(files), runCommand: scopeCommand() })
    await expect(exited.runGit({ unit: UNIT, gitPath: '/usr/bin/git', gitArgs: ['status'], env: {}, cwd: '/tmp' }))
      .rejects.toMatchObject({ code: 'scope_exited' })
  })
})

const hasCompiler = spawnSync('cc', ['--version'], { stdio: 'ignore' }).status === 0
const canUseSystemd = systemdUserScopeAvailable()

describe.skipIf(!hasCompiler || !canUseSystemd)('real gate under a real systemd user scope', () => {
  let directory: string
  let gatePath: string
  beforeAll(() => {
    directory = socketDir('sandbox-gate-real-')
    const built = spawnSync('sh', [join(ROOT, 'scripts/broker/build.sh'), join(directory, 'bin')], { encoding: 'utf8' })
    if (built.status !== 0) throw new Error(`broker helper build failed: ${built.stderr}`)
    gatePath = join(directory, 'bin', 'dsh-git-gate')
  })
  afterAll(() => rmSync(directory, { recursive: true, force: true }))

  it('reports a scope still holding a descendant as running and terminates only after the whole scope is empty', async () => {
    const uid = process.getuid?.() ?? 0
    const runner = new ScopeRunner({
      systemdRunPath: '/usr/bin/systemd-run', systemctlPath: '/usr/bin/systemctl', gatePath,
      controlDirectory: join(directory, 'control'), runtimeDirectory: `/run/user/${uid}`,
      readFile: path => readFileSync(path, 'utf8'), readdir: path => readdirSync(path),
      spawn: spawnGateChild,
    })
    const unit = `dsh-git-ac54-${process.pid}-${Date.now()}.scope`
    const pidFile = join(directory, `child-${Date.now()}.pid`)
    try {
      // The leader exits at once, a background descendant stays in the same scope.
      const result = await runner.runGit({
        unit, gitPath: '/bin/sh', gitArgs: ['-c', `sleep 30 & echo $! > ${pidFile}; echo LEADER-DONE`],
        env: { HOME: directory, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C' }, cwd: directory,
      })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('LEADER-DONE')
      const verdict = await runner.confirmTermination(result)
      expect(verdict.state).toBe('running')
      await runner.killScope(unit)
      let after = await runner.confirmTermination(result)
      for (let attempt = 0; attempt < 40 && after.state !== 'terminated'; attempt++) {
        await new Promise(resolveWait => setTimeout(resolveWait, 100))
        after = await runner.confirmTermination(result)
      }
      expect(after.state).toBe('terminated')
    } finally {
      await runner.killScope(unit)
      try { process.kill(Number(readFileSync(pidFile, 'utf8').trim()), 'SIGKILL') } catch { /* already gone */ }
    }
  }, 30_000)

  it('applies a configured lower file-size limit and refuses an over-limit write', async () => {
    const uid = process.getuid?.() ?? 0
    const runner = new ScopeRunner({
      systemdRunPath: '/usr/bin/systemd-run', systemctlPath: '/usr/bin/systemctl', gatePath,
      controlDirectory: join(directory, 'control'), runtimeDirectory: `/run/user/${uid}`,
      readFile: path => readFileSync(path, 'utf8'), readdir: path => readdirSync(path),
      spawn: spawnGateChild, limits: { ...DEFAULT_SCOPE_LIMITS, fileSizeBytes: 64 * 1024 },
    })
    const unit = `dsh-git-ac46-limit-${process.pid}-${Date.now()}.scope`
    const target = join(directory, 'over-limit.bin')
    try {
      const result = await runner.runGit({
        unit, gitPath: '/bin/sh',
        gitArgs: ['-c', `head -c 131072 /dev/zero > ${JSON.stringify(target)} || echo WRITE-REFUSED; echo SIZE=$(wc -c < ${JSON.stringify(target)})`],
        env: { HOME: directory, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C' },
        cwd: directory,
      })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('WRITE-REFUSED')
      expect(result.stdout).toMatch(/SIZE=(\d+)/)
      const size = Number(/SIZE=(\d+)/.exec(result.stdout)![1])
      expect(size).toBeLessThanOrEqual(64 * 1024)
    } finally {
      await runner.killScope(unit)
      rmSync(target, { force: true })
    }
  }, 30_000)

  it('sets limits, reports cgroup, unlocks and lets the command run', async () => {
    const uid = process.getuid?.() ?? 0
    const runner = new ScopeRunner({
      systemdRunPath: '/usr/bin/systemd-run', systemctlPath: '/usr/bin/systemctl', gatePath,
      controlDirectory: join(directory, 'control'), runtimeDirectory: `/run/user/${uid}`,
      readFile: path => readFileSync(path, 'utf8'), readdir: path => readdirSync(path),
      spawn: spawnGateChild,
    })
    const unit = `dsh-git-real-${process.pid}-${Date.now()}.scope`
    try {
      const result = await runner.runGit({
        unit, gitPath: '/bin/sh',
        gitArgs: ['-c', 'echo EXEC-OK; cat /proc/self/cgroup; grep "Max file size" /proc/self/limits; echo XDG=${XDG_RUNTIME_DIR:-unset}'],
        env: { HOME: directory, PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
        cwd: directory,
      })
      expect(result.code).toBe(0)
      expect(result.stdout).toContain('EXEC-OK')
      expect(result.stdout).toContain(`0::${result.cgroupPath}`)
      expect(result.stdout).toMatch(/Max file size\s+268435456\s+268435456\s+bytes/)
      expect(result.stdout).toContain('XDG=unset')
      expect(result.cgroupPath.endsWith(`/${unit}`)).toBe(true)
      expect(result.leaderStarttime).toMatch(/^\d+$/)
      let verdict = await runner.confirmTermination(result)
      for (let attempt = 0; attempt < 20 && verdict.state === 'running'; attempt++) {
        await new Promise(resolveWait => setTimeout(resolveWait, 100))
        verdict = await runner.confirmTermination(result)
      }
      expect(verdict.state).toBe('terminated')
    } finally {
      await runner.killScope(unit)
    }
  }, 30_000)
})

void DEFAULT_SCOPE_LIMITS
