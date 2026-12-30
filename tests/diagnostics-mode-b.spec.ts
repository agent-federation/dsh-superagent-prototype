/**
 * Mode B ("subprocess-os-limits") diagnostics backend tests.
 *
 * Real integration tests need Linux, user namespaces, util-linux prlimit, a
 * writable delegated cgroup v2 subtree and the helper built with cc. They also
 * need the test process itself to be able to migrate a child into that subtree:
 * cgroup v2 requires write access to the *source* cgroup as well as the
 * destination. When this harness starts vitest from a root-owned cron cgroup
 * that is impossible, so the suite re-executes itself once inside a transient
 * `systemd-run --user --scope` (owned by the host user) and asserts that the
 * inner run passed. Fail-closed unit tests always run; if the prerequisites
 * cannot be met the integration tests are skipped with a reason.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { constants as osConstants } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { executionTruncations, ModeUnavailableError, SourceReadError } from '../src/app/diagnostics/executor.ts'
import type { ExecutionLimits, ExecutionResult, PlannedSqlStep, SqlValue } from '../src/app/diagnostics/executor.ts'
import { createModeBExecutor } from '../src/app/diagnostics/mode-b.ts'
import type { ModeBOptions } from '../src/app/diagnostics/mode-b.ts'
import { SQL_STEPS } from '../src/app/diagnostics/sql-catalog.ts'
import { tempRoot } from './fixtures/tmp.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const REEXEC_ENV = 'DSH_DIAGNOSTICS_MODE_B_REEXEC'
const REQUIRE_ENV = 'DSH_DIAGNOSTICS_MODE_B_REQUIRE_INTEGRATION'
const SYSTEMD_RUN = '/usr/bin/systemd-run'
const PRLIMIT = '/usr/bin/prlimit'
const CGROUP_MOUNT = '/sys/fs/cgroup'
const ACCEPTED_CONNECT_FAILURES = ['ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EACCES', 'EPERM']
const TEST_TIMEOUT_MS = 20_000

const workRoot = tempRoot('dsh-diag-mode-b-')
const helperDir = tempRoot('dsh-diag-mode-b-helper-')
const helperPath = join(helperDir, 'diagnostics-helper')
let helperDigest: string | null = null
let helperBuildFailure: string | null = null
try {
  const output = execFileSync('bash', [join(REPO, 'scripts/diagnostics/build-helper.sh'), helperPath], {
    cwd: REPO,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const match = /^([0-9a-f]{64})\s+/m.exec(output)
  if (!match || !match[1]) throw new Error('build-helper.sh did not print a sha256 digest')
  helperDigest = match[1]
} catch (err) {
  helperBuildFailure = err instanceof Error ? err.message : String(err)
}

function isExecutable(path: string): boolean {
  try {
    const stat = statSync(path)
    return stat.isFile() && (stat.mode & 0o111) !== 0
  } catch {
    return false
  }
}

function isWritable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK)
    return true
  } catch {
    return false
  }
}

function readTrimmed(path: string): string | null {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ */
/* Environment discovery                                              */
/* ------------------------------------------------------------------ */

function isDelegatedCgroupRoot(dir: string): boolean {
  let stat
  try {
    stat = statSync(dir)
  } catch {
    return false
  }
  if (!stat.isDirectory()) return false
  if (stat.uid !== process.geteuid?.()) return false
  if (!isWritable(dir)) return false
  const controllers = (readTrimmed(join(dir, 'cgroup.controllers')) ?? '').split(/\s+/)
  for (const needed of ['cpu', 'memory', 'pids']) {
    if (!controllers.includes(needed)) return false
  }
  const subtree = (readTrimmed(join(dir, 'cgroup.subtree_control')) ?? '').split(/\s+/)
  if (['cpu', 'memory', 'pids'].every(needed => subtree.includes(`+${needed}`))) return true
  return isWritable(join(dir, 'cgroup.subtree_control'))
}

function discoverCgroupRoot(): string | null {
  const fromEnv = process.env.DSH_DIAGNOSTICS_CGROUP_ROOT
  if (fromEnv) return isDelegatedCgroupRoot(fromEnv) ? fromEnv : null
  const queue: Array<{ dir: string; depth: number }> = [{ dir: CGROUP_MOUNT, depth: 0 }]
  const maxDepth = 5
  while (queue.length > 0) {
    const next = queue.shift()
    if (!next) break
    if (isDelegatedCgroupRoot(next.dir)) return next.dir
    if (next.depth >= maxDepth) continue
    let entries
    try {
      entries = readdirSync(next.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      queue.push({ dir: join(next.dir, entry.name), depth: next.depth + 1 })
    }
  }
  return null
}

function currentCgroupDir(): string | null {
  let text: string
  try {
    text = readFileSync('/proc/self/cgroup', 'utf8')
  } catch {
    return null
  }
  const line = text.split('\n').find(entry => entry.startsWith('0::'))
  if (!line) return null
  const relative = line.slice(3)
  if (!relative.startsWith('/')) return null
  return join(CGROUP_MOUNT, relative)
}

/**
 * cgroup v2 migrations need write access to the source cgroup as well as the
 * destination. A helper child inherits this process's current cgroup, so if
 * that cgroup (for example /system.slice/cron.service) is not ours, the
 * spec-required "parent writes helper pid to cgroup.procs" step cannot work.
 */
function canMigrateTo(cgroupRoot: string): boolean {
  const current = currentCgroupDir()
  if (!current) return false
  if (!isWritable(current)) return false
  if (!isWritable(join(current, 'cgroup.procs'))) return false
  return isDelegatedCgroupRoot(cgroupRoot)
}

const platformOk = process.platform === 'linux'
const usernsProbe = platformOk
  ? spawnSync('unshare', ['--user', '--map-root-user', 'true'], { stdio: 'ignore', timeout: 5_000 })
  : null
const usernsSysctl = readTrimmed('/proc/sys/kernel/unprivileged_userns_clone')
const usernsOk = platformOk
  && usernsProbe !== null && usernsProbe.status === 0
  && (usernsSysctl === null || usernsSysctl === '1')
const prlimitOk = platformOk && existsSync(PRLIMIT) && isExecutable(PRLIMIT)
const cgroupRoot = platformOk ? discoverCgroupRoot() : null
const migratable = cgroupRoot !== null && platformOk && canMigrateTo(cgroupRoot)
const prerequisitesOk = platformOk && usernsOk && prlimitOk && cgroupRoot !== null && helperDigest !== null
const canRunIntegration = prerequisitesOk && migratable

function prerequisiteReason(): string {
  if (!platformOk) return 'Mode B requires Linux'
  if (!usernsOk) return 'user namespaces are unavailable'
  if (!prlimitOk) return 'util-linux prlimit is unavailable'
  if (cgroupRoot === null) return 'no writable delegated cgroup v2 subtree with cpu, memory and pids controllers was found'
  if (helperDigest === null) return `the Mode B helper could not be built: ${helperBuildFailure ?? 'unknown build failure'}`
  if (!migratable) return `this process runs in ${currentCgroupDir() ?? 'an unknown cgroup'}, which cannot migrate a child into ${cgroupRoot}`
  return 'unknown prerequisite failure'
}

/**
 * The harness runs vitest from a root-owned cron cgroup. To exercise Mode B's
 * real cgroup delegation here, run the same file once inside a transient user
 * scope owned by the host user. Returns the inner vitest exit status, or null
 * when the re-exec could not be attempted.
 */
function tryReexecInUserScope(): number | null {
  const uid = process.getuid?.()
  if (uid === undefined) return null
  const runtimeDir = `/run/user/${uid}`
  const bus = join(runtimeDir, 'bus')
  if (!existsSync(bus)) return null
  if (!isExecutable(SYSTEMD_RUN)) return null
  const vitestEntry = join(REPO, 'node_modules', 'vitest', 'vitest.mjs')
  if (!existsSync(vitestEntry)) return null
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (key.startsWith('VITEST')) continue
    env[key] = value
  }
  env.XDG_RUNTIME_DIR = runtimeDir
  env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${bus}`
  env[REEXEC_ENV] = '1'
  env[REQUIRE_ENV] = '1'
  const result = spawnSync(
    SYSTEMD_RUN,
    ['--user', '--scope', '--quiet', process.execPath, vitestEntry, 'run', fileURLToPath(import.meta.url)],
    { cwd: REPO, env, encoding: 'utf8', timeout: 240_000, maxBuffer: 32 * 1024 * 1024 },
  )
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.error) {
    process.stderr.write(`[mode-b] user-scope re-exec failed to start: ${result.error.message}\n`)
    return result.status ?? 1
  }
  return result.status
}

const requireIntegration = process.env[REQUIRE_ENV] === '1'
const reexecStatus = prerequisitesOk && !migratable && process.env[REEXEC_ENV] !== '1'
  ? tryReexecInUserScope()
  : null
const reexecAttempted = reexecStatus !== null

/* ------------------------------------------------------------------ */
/* Test fixtures                                                      */
/* ------------------------------------------------------------------ */

const testDirs: string[] = []
const testWriters: DatabaseSync[] = []

interface WalFixture {
  dir: string
  dbPath: string
  writer: DatabaseSync
}

function createWalFixture(label: string): WalFixture {
  const dir = mkdtempSync(join(workRoot, `${label}-`))
  testDirs.push(dir)
  const dbPath = join(dir, 'orchestrator.sqlite')
  const writer = new DatabaseSync(dbPath)
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=NORMAL;')
  writer.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)')
  writer.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('capability-denied:alpha', 'old')
  testWriters.push(writer)
  if (!existsSync(`${dbPath}-wal`) || !existsSync(`${dbPath}-shm`)) {
    throw new Error('WAL fixture did not create -wal and -shm files')
  }
  return { dir, dbPath, writer }
}

function createPlainDatabase(label: string): string {
  const dir = mkdtempSync(join(workRoot, `${label}-`))
  testDirs.push(dir)
  const dbPath = join(dir, 'orchestrator.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT)')
  db.close()
  return dbPath
}

function listTransientCgroups(): string[] {
  if (cgroupRoot === null) return []
  try {
    return readdirSync(cgroupRoot).filter(name => name.startsWith(`dsh-diag-${process.pid}-`))
  } catch {
    return []
  }
}

function step(id: string, params: readonly SqlValue[] = []): PlannedSqlStep {
  const definition = SQL_STEPS[id]
  if (!definition) throw new Error(`unknown test step ${id}`)
  return { id, sql: definition.sql, params }
}

function testLimits(overrides: Partial<ExecutionLimits> = {}): ExecutionLimits {
  return { maxScanRows: 100, readBudgetBytes: 1024 * 1024, wallTimeBudgetMs: 3_000, ...overrides }
}

function executorFor(dbPath: string, hooks: Pick<ModeBOptions, 'onReady' | 'onAttestation' | 'onSpawn' | 'onSupervisor'> = {}) {
  return createModeBExecutor({
    helperPath,
    helperDigest: helperDigest ?? '0'.repeat(64),
    dbPath,
    cgroupRoot: cgroupRoot ?? '/nonexistent-cgroup-root',
    ...hooks,
  })
}

function expectProcessReaped(pid: number): void {
  expect(existsSync(`/proc/${pid}`)).toBe(false)
  expect(() => process.kill(pid, 0)).toThrow()
}

function fileDigest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function cleanupFixtures(): void {
  for (const writer of testWriters.splice(0)) {
    try { writer.close() } catch { /* already closed */ }
  }
  for (const dir of testDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

afterAll(() => {
  cleanupFixtures()
  try { rmSync(workRoot, { recursive: true, force: true }) } catch { /* best effort */ }
  try { rmSync(helperDir, { recursive: true, force: true }) } catch { /* best effort */ }
})

/* ------------------------------------------------------------------ */
/* Fail-closed unit checks (always run, no privileges needed)         */
/* ------------------------------------------------------------------ */

describe('Mode B fail-closed unit checks', () => {
  it('verify rejects a missing, non-regular, group-writable or mismatched helper before touching cgroups', async () => {
    const dir = mkdtempSync(join(workRoot, 'unit-helper-'))
    testDirs.push(dir)
    const digest = 'a'.repeat(64)
    const missing = createModeBExecutor({
      helperPath: join(dir, 'missing-helper'), helperDigest: digest, dbPath: join(dir, 'db'), cgroupRoot: dir,
    })
    await expect(missing.verify()).rejects.toBeInstanceOf(ModeUnavailableError)

    const realHelper = join(dir, 'real-helper')
    writeFileSync(realHelper, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const link = join(dir, 'link-helper')
    symlinkSync(realHelper, link)
    const viaLink = createModeBExecutor({ helperPath: link, helperDigest: digest, dbPath: join(dir, 'db'), cgroupRoot: dir })
    await expect(viaLink.verify()).rejects.toBeInstanceOf(ModeUnavailableError)

    chmodSync(realHelper, 0o775)
    const actualDigest = fileDigest(realHelper)
    const writable = createModeBExecutor({ helperPath: realHelper, helperDigest: actualDigest, dbPath: join(dir, 'db'), cgroupRoot: dir })
    await expect(writable.verify()).rejects.toBeInstanceOf(ModeUnavailableError)

    chmodSync(realHelper, 0o755)
    const mismatched = createModeBExecutor({
      helperPath: realHelper, helperDigest: 'b'.repeat(64), dbPath: join(dir, 'db'), cgroupRoot: dir,
    })
    await expect(mismatched.verify()).rejects.toBeInstanceOf(ModeUnavailableError)

    const invalidDigest = createModeBExecutor({
      helperPath: realHelper, helperDigest: 'not-a-digest', dbPath: join(dir, 'db'), cgroupRoot: dir,
    })
    await expect(invalidDigest.verify()).rejects.toBeInstanceOf(ModeUnavailableError)
  })

  it('verify rejects a missing/invalid database file pair and a non-cgroup root with a matching helper', async () => {
    const dir = mkdtempSync(join(workRoot, 'unit-prereq-'))
    testDirs.push(dir)
    const helperFile = join(dir, 'helper')
    writeFileSync(helperFile, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const digest = fileDigest(helperFile)
    const dbPath = join(dir, 'orchestrator.sqlite')
    writeFileSync(dbPath, 'not really sqlite')
    writeFileSync(`${dbPath}-wal`, '')
    // -shm is intentionally missing.
    const missingShm = createModeBExecutor({ helperPath: helperFile, helperDigest: digest, dbPath, cgroupRoot: dir })
    await expect(missingShm.verify()).rejects.toBeInstanceOf(ModeUnavailableError)

    writeFileSync(`${dbPath}-shm`, '')
    // Every database file exists and is readable, but the root is a plain tmpfs directory, not cgroup2.
    const notCgroup = createModeBExecutor({ helperPath: helperFile, helperDigest: digest, dbPath, cgroupRoot: dir })
    await expect(notCgroup.verify()).rejects.toBeInstanceOf(ModeUnavailableError)
  })

  it('never maps Mode B truncations to a VM-opcode cap', () => {
    expect(executionTruncations({ cpuTimeCapHit: true, osResourceLimitHit: true })).toEqual(['cpu_time_budget', 'os_resource_limit'])
    expect(executionTruncations({ wallTimeCapHit: true, cpuTimeCapHit: true })).toEqual(['wall_time_budget', 'cpu_time_budget'])
    expect(executionTruncations({ rowCapHit: true, readCapHit: true })).toEqual(['scan_row_cap', 'read_byte_cap'])
    expect(executionTruncations({ cpuTimeCapHit: true })).not.toContain('vm_op_cap')
  })
})

/* ------------------------------------------------------------------ */
/* Integration tests                                                  */
/* ------------------------------------------------------------------ */

if (reexecAttempted) {
  describe('Mode B integration (re-executed in a systemd user scope)', () => {
    it('passes the Mode B suite inside the delegated cgroup subtree', () => {
      expect(reexecStatus).toBe(0)
    }, 300_000)
  })
} else if (canRunIntegration) {
  describe('Mode B integration (subprocess-os-limits)', () => {
    afterEach(() => {
      cleanupFixtures()
      expect(listTransientCgroups()).toEqual([])
    })

    it('verify succeeds with a matching digest, caches success, and attests the sandbox', async () => {
      const fixture = createWalFixture('verify')
      const sentinel = `dsh-sentinel-${randomBytes(6).toString('hex')}`
      let facts: Readonly<Record<string, string>> | null = null
      let raw = ''
      let calls = 0
      const executor = executorFor(fixture.dbPath, {
        onAttestation: (observed, rawOutput) => {
          facts = observed
          raw = rawOutput
          calls++
        },
      })
      process.env.DSH_DIAGNOSTICS_SENTINEL = sentinel
      try {
        await expect(executor.verify()).resolves.toBeUndefined()
        // Cached success: a second verify neither attests nor spawns again.
        await expect(executor.verify()).resolves.toBeUndefined()
      } finally {
        delete process.env.DSH_DIAGNOSTICS_SENTINEL
      }
      expect(calls).toBe(1)
      expect(facts).not.toBeNull()
      const f = facts as unknown as Record<string, string>

      // Namespace identity: namespace root backed by the unprivileged host uid/gid.
      expect(f.uid).toBe('0')
      expect(f.gid).toBe('0')
      expect(f.uid_map).toBe(`0 ${process.getuid?.()} 1`)
      expect(f.gid_map).toBe(`0 ${process.getgid?.()} 1`)

      // Least privilege: no capabilities, no-new-privs, empty environment.
      expect(f.caps_eff).toBe('0000000000000000')
      expect(f.caps_prm).toBe('0000000000000000')
      expect(f.caps_inh).toBe('0000000000000000')
      expect(f.caps_bnd).toBe('0000000000000000')
      expect(f.nonewprivs).toBe('1')
      expect(f.env_count).toBe('0')
      expect(raw).not.toContain(sentinel)
      expect(raw).not.toContain('DSH_DIAGNOSTICS_SENTINEL')

      // Minimal descriptors: only the stdin/stdout pipes, never inherited stderr.
      expect(f.fds).toBe('0,1')

      // No network: only loopback exists and a TEST-NET-1 connect fails.
      expect(f.net_ifaces).toBe('lo')
      expect(ACCEPTED_CONNECT_FAILURES).toContain(f.connect)

      // Read-only WAL surface: all three files readable, write opens denied,
      // and the root only exposes /db with read-only bind mounts.
      expect(f.db_readable).toBe('1')
      expect(f.wal_readable).toBe('1')
      expect(f.shm_readable).toBe('1')
      expect(f.db_write_open_denied).toBe('1')
      expect(f.etc_passwd).toBe('absent')
      expect(f.root_entries).toBe('db')
      expect(f.mounts).toBe('root=tmpfs:ro;db=ro;wal=ro;shm=ro;other=0')
      expect(f.journal_mode).toBe('wal')
      expect(f.query_only).toBe('1')
      expect(f.temp_store).toBe('2')
      expect(f.snapshot).toBe('1')
      expect(f.pid).toBe('1')
      expect(f.seccomp).toBe('2')
      expect(f.pid_ns).toMatch(/^pid:\[\d+\]$/)
      expect(f.ipc_ns).toMatch(/^ipc:\[\d+\]$/)
      expect(f.pid_ns).not.toBe(readlinkSync('/proc/self/ns/pid'))
      expect(f.ipc_ns).not.toBe(readlinkSync('/proc/self/ns/ipc'))
      const forbidden = new Map((f.forbidden ?? '').split(',').map(entry => {
        const [name, value] = entry.split('=')
        return [name, value] as [string, string]
      }))
      const requiredForbidden = [
        'kill', 'ptrace', 'process_vm_readv', 'setns', 'unshare', 'mount',
        'io_uring_setup', 'io_uring_enter', 'io_uring_register',
        ...(process.arch === 'x64' ? ['x32'] : []),
      ]
      for (const syscall of requiredForbidden) {
        expect(forbidden.get(syscall), syscall).toBe('EPERM')
      }
      expect(f.ok).toBe('1')
    }, TEST_TIMEOUT_MS)

    it('places PID 1 of a new PID/IPC namespace alone in the cgroup and denies process-control/io_uring syscalls', async () => {
      const fixture = createWalFixture('namespaces')
      const observed: string[] = []
      let constrainedPid = 0
      let statusText = ''
      let supervisorFacts: Readonly<Record<string, string>> | undefined
      const executor = executorFor(fixture.dbPath, {
        onSupervisor: facts => { supervisorFacts = facts },
        onSpawn: info => {
          constrainedPid = info.pid
          for (const kind of ['pid', 'ipc', 'mnt', 'net', 'user']) {
            const child = readlinkSync(`/proc/${info.pid}/ns/${kind}`)
            const host = readlinkSync(`/proc/self/ns/${kind}`)
            expect(child, kind).not.toBe(host)
            observed.push(kind)
          }
          expect(readFileSync(join(info.cgroupPath, 'pids.current'), 'utf8').trim()).toBe('1')
          expect(readFileSync(join(info.cgroupPath, 'cgroup.procs'), 'utf8').trim()).toBe(String(info.pid))
        },
        onReady: () => {
          statusText = readFileSync(`/proc/${constrainedPid}/status`, 'utf8')
        },
      })
      await executor.verify()
      observed.length = 0
      statusText = ''
      constrainedPid = 0
      const result = await executor.run([step('diagnostic_probe.syscalls')], testLimits())
      expect(observed).toEqual(['pid', 'ipc', 'mnt', 'net', 'user'])
      expect(statusText).toMatch(/^Seccomp:\s+2$/m)
      expect(statusText).toMatch(/^NSpid:\s+\d+\s+1$/m)
      // The outer supervisor reports its fixed probe results after installing seccomp:
      // io_uring setup/enter/register plus prohibited filesystem/network syscalls are EPERM.
      expect(supervisorFacts).toMatchObject({
        io_uring_setup: 'EPERM', io_uring_enter: 'EPERM', io_uring_register: 'EPERM',
        openat: 'EPERM', socket: 'EPERM', connect: 'EPERM',
      })
      expect(result.steps[0]?.columns).toEqual(['name', 'errno'])
      expect(result.steps[0]?.complete).toBe(true)
      const rows = result.steps[0]?.rows as [string, number][]
      const expectedNames = [
        'kill', 'ptrace', 'process_vm_readv', 'setns', 'unshare', 'mount',
        'io_uring_setup', 'io_uring_enter', 'io_uring_register',
        ...(process.arch === 'x64' ? ['x32'] : []),
      ]
      expect(rows.map(([name]) => name)).toEqual(expectedNames)
      for (const [name, errno] of rows) expect(errno, name).toBe(osConstants.errno.EPERM)
      expect(result.usage.wallTimeCapHit).toBe(false)
      expect(result.usage.cpuTimeCapHit).toBe(false)
      expect(result.usage.osResourceLimitHit).toBe(false)
      expectProcessReaped(constrainedPid)
      expect(listTransientCgroups()).toEqual([])
    }, TEST_TIMEOUT_MS)

    it('bounds the parent-side row line so an oversized single Store value fails closed with read_byte_cap', async () => {
      const fixture = createWalFixture('oversized-single')
      fixture.writer.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)')
        .run('capability-denied-aggregate', 'x'.repeat(8 * 1024))
      const spawned: number[] = []
      const executor = executorFor(fixture.dbPath, { onSpawn: info => { spawned.push(info.pid) } })
      await executor.verify()
      spawned.length = 0
      const result = await executor.run([step('capability_denials.aggregate')], {
        maxScanRows: 10, readBudgetBytes: 1024, wallTimeBudgetMs: 3_000,
      })
      expect(spawned).toHaveLength(1)
      expect(result.usage.readCapHit).toBe(true)
      expect(result.usage.readBytes).toBeLessThanOrEqual(1024)
      expect(result.truncatedBy).toEqual(['read_byte_cap'])
      expect(result.steps).toHaveLength(1)
      expect(result.steps[0]?.complete).toBe(false)
      expect(result.steps[0]?.rows).toEqual([])
      expectProcessReaped(spawned[0]!)
      expect(listTransientCgroups()).toEqual([])
    }, TEST_TIMEOUT_MS)

    it('fails closed for digest mismatch and missing/unreadable -wal or -shm without fallback', async () => {
      const fixture = createWalFixture('fail-closed')
      const wrongDigest = createModeBExecutor({
        helperPath, helperDigest: '0'.repeat(64), dbPath: fixture.dbPath, cgroupRoot: cgroupRoot as string,
      })
      await expect(wrongDigest.verify()).rejects.toBeInstanceOf(ModeUnavailableError)
      expect(listTransientCgroups()).toEqual([])

      // A database without WAL files: verify and run must both fail closed.
      const plainPath = createPlainDatabase('plain')
      expect(existsSync(`${plainPath}-wal`)).toBe(false)
      expect(existsSync(`${plainPath}-shm`)).toBe(false)
      const plainExecutor = executorFor(plainPath)
      await expect(plainExecutor.verify()).rejects.toBeInstanceOf(ModeUnavailableError)
      await expect(plainExecutor.run([step('diagnostic_probe.one')], testLimits())).rejects.toBeInstanceOf(ModeUnavailableError)
      expect(listTransientCgroups()).toEqual([])

      // A WAL database whose -shm was removed (active writer still running).
      const noShm = createWalFixture('no-shm')
      rmSync(`${noShm.dbPath}-shm`)
      const noShmExecutor = executorFor(noShm.dbPath)
      await expect(noShmExecutor.verify()).rejects.toBeInstanceOf(ModeUnavailableError)
      await expect(noShmExecutor.run([step('diagnostic_probe.one')], testLimits())).rejects.toBeInstanceOf(ModeUnavailableError)
      expect(listTransientCgroups()).toEqual([])

      // A WAL database whose -wal was removed (active writer still running).
      const noWal = createWalFixture('no-wal')
      rmSync(`${noWal.dbPath}-wal`)
      const noWalExecutor = executorFor(noWal.dbPath)
      await expect(noWalExecutor.verify()).rejects.toBeInstanceOf(ModeUnavailableError)
      expect(listTransientCgroups()).toEqual([])

      if (process.geteuid?.() !== 0) {
        // Unreadable files (root would bypass chmod).
        const unreadable = createWalFixture('unreadable')
        const unreadableExecutor = executorFor(unreadable.dbPath)
        chmodSync(`${unreadable.dbPath}-wal`, 0o000)
        try {
          await expect(unreadableExecutor.verify()).rejects.toBeInstanceOf(ModeUnavailableError)
          await expect(unreadableExecutor.run([step('diagnostic_probe.one')], testLimits())).rejects.toBeInstanceOf(ModeUnavailableError)
        } finally {
          chmodSync(`${unreadable.dbPath}-wal`, 0o600)
        }
        chmodSync(`${unreadable.dbPath}-shm`, 0o000)
        try {
          await expect(unreadableExecutor.verify()).rejects.toBeInstanceOf(ModeUnavailableError)
        } finally {
          chmodSync(`${unreadable.dbPath}-shm`, 0o600)
        }
        expect(listTransientCgroups()).toEqual([])
      }
    }, TEST_TIMEOUT_MS)

    it('rejects the helper write probe and leaves database, WAL and SHM byte-identical', async () => {
      const fixture = createWalFixture('write-probe')
      const executor = executorFor(fixture.dbPath)
      await executor.verify()
      const paths = [fixture.dbPath, `${fixture.dbPath}-wal`, `${fixture.dbPath}-shm`]
      const before = paths.map(fileDigest)
      await expect(executor.run([step('diagnostic_probe.write')], testLimits())).rejects.toBeInstanceOf(SourceReadError)
      const after = paths.map(fileDigest)
      expect(after).toEqual(before)
      const tables = fixture.writer.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'diagnostics_write_probe'").all()
      expect(tables).toEqual([])
    }, TEST_TIMEOUT_MS)

    it('sleep probe hits only the parent wall-clock deadline and the helper is killed and reaped', async () => {
      const fixture = createWalFixture('sleep')
      const spawned: Array<{ pid: number; cgroupPath: string }> = []
      const executor = executorFor(fixture.dbPath, { onSpawn: info => { spawned.push(info) } })
      await executor.verify()
      spawned.length = 0
      let ticks = 0
      const ticker = setInterval(() => { ticks++ }, 5)
      let result: ExecutionResult
      try {
        result = await executor.run([step('diagnostic_probe.sleep')], {
          maxScanRows: 10, readBudgetBytes: 64 * 1024, wallTimeBudgetMs: 80,
        })
      } finally {
        clearInterval(ticker)
      }
      expect(spawned).toHaveLength(1)
      const session = spawned[0] as { pid: number; cgroupPath: string }
      expect(ticks).toBeGreaterThan(0)
      expect(result.usage.wallTimeCapHit).toBe(true)
      expect(result.usage.cpuTimeCapHit).toBe(false)
      expect(result.usage.osResourceLimitHit).toBe(false)
      expect(result.usage.rowCapHit).toBe(false)
      expect(result.usage.readCapHit).toBe(false)
      expect(result.usage.wallTimeUsedMs).toBeGreaterThanOrEqual(80)
      expect(result.usage.cpuTimeLimitSeconds).toBe(1)
      expect(result.truncatedBy).toEqual(['wall_time_budget'])
      expect(result.truncatedBy).not.toContain('cpu_time_budget')
      expect(result.truncatedBy).not.toContain('os_resource_limit')
      expect(result.truncatedBy).not.toContain('vm_op_cap')
      // The 2s sleep cannot have finished: every attempted step is incomplete.
      expect(result.steps.every(entry => !entry.complete)).toBe(true)
      expectProcessReaped(session.pid)
      expect(existsSync(session.cgroupPath)).toBe(false)
      expect(listTransientCgroups()).toEqual([])
    }, TEST_TIMEOUT_MS)

    it('expensive probe is stopped at the 1 CPU-second limit rather than the wall-clock deadline', async () => {
      const fixture = createWalFixture('cpu')
      const spawned: Array<{ pid: number; cgroupPath: string }> = []
      const executor = executorFor(fixture.dbPath, { onSpawn: info => { spawned.push(info) } })
      await executor.verify()
      spawned.length = 0
      let ticks = 0
      const ticker = setInterval(() => { ticks++ }, 10)
      let result: ExecutionResult
      try {
        result = await executor.run([step('diagnostic_probe.expensive')], {
          maxScanRows: 10, readBudgetBytes: 64 * 1024, wallTimeBudgetMs: 3_000,
        })
      } finally {
        clearInterval(ticker)
      }
      expect(spawned).toHaveLength(1)
      const session = spawned[0] as { pid: number; cgroupPath: string }
      // Parent event loop stays responsive while the helper burns CPU.
      expect(ticks).toBeGreaterThan(10)
      expect(result.usage.cpuTimeCapHit).toBe(true)
      expect(result.usage.cpuTimeLimitSeconds).toBe(1)
      expect(result.usage.cpuTimeUsedMs).not.toBeNull()
      expect(result.usage.cpuTimeUsedMs as number).toBeGreaterThanOrEqual(900)
      expect(result.usage.wallTimeCapHit).toBe(false)
      expect(result.usage.osResourceLimitHit).toBe(false)
      expect(result.usage.wallTimeUsedMs).toBeLessThan(3_000)
      expect(result.truncatedBy).toEqual(['cpu_time_budget'])
      expect(result.truncatedBy).not.toContain('wall_time_budget')
      expect(result.truncatedBy).not.toContain('os_resource_limit')
      expect(result.truncatedBy).not.toContain('vm_op_cap')
      expect(result.steps).toHaveLength(1)
      expect(result.steps[0]?.id).toBe('diagnostic_probe.expensive')
      expect(result.steps[0]?.complete).toBe(false)
      expect(result.steps[0]?.columns).toEqual(['n'])
      expectProcessReaped(session.pid)
      expect(existsSync(session.cgroupPath)).toBe(false)
      expect(listTransientCgroups()).toEqual([])
    }, TEST_TIMEOUT_MS)

    it('memory probe is OOM-killed by memory.max=256MiB and reported as an OS resource-limit hit', async () => {
      const fixture = createWalFixture('memory')
      const spawned: Array<{ pid: number; cgroupPath: string }> = []
      const executor = executorFor(fixture.dbPath, { onSpawn: info => { spawned.push(info) } })
      await executor.verify()
      spawned.length = 0
      const result = await executor.run([step('diagnostic_probe.memory')], {
        maxScanRows: 10, readBudgetBytes: 64 * 1024, wallTimeBudgetMs: 3_000,
      })
      expect(spawned).toHaveLength(1)
      const session = spawned[0] as { pid: number; cgroupPath: string }
      expect(result.usage.osResourceLimitHit).toBe(true)
      expect(result.usage.cpuTimeCapHit).toBe(false)
      expect(result.usage.wallTimeCapHit).toBe(false)
      expect(result.usage.cpuTimeLimitSeconds).toBe(1)
      expect(result.truncatedBy).toEqual(['os_resource_limit'])
      expect(result.truncatedBy).not.toContain('cpu_time_budget')
      expect(result.truncatedBy).not.toContain('wall_time_budget')
      expect(result.truncatedBy).not.toContain('vm_op_cap')
      expect(result.steps).toHaveLength(1)
      expect(result.steps[0]?.complete).toBe(false)
      expectProcessReaped(session.pid)
      expect(existsSync(session.cgroupPath)).toBe(false)
      expect(listTransientCgroups()).toEqual([])
    }, TEST_TIMEOUT_MS)

    it('fork probe fails under pids.max=1 and reports the task-creation limit', async () => {
      const fixture = createWalFixture('fork')
      const observed: Array<{ pidsCurrent: string; pidsMax: string; memoryMax: string }> = []
      const executor = executorFor(fixture.dbPath, {
        onSpawn: info => {
          observed.push({
            pidsCurrent: readFileSync(join(info.cgroupPath, 'pids.current'), 'utf8').trim(),
            pidsMax: readFileSync(join(info.cgroupPath, 'pids.max'), 'utf8').trim(),
            memoryMax: readFileSync(join(info.cgroupPath, 'memory.max'), 'utf8').trim(),
          })
        },
      })
      await executor.verify()
      observed.length = 0
      const result = await executor.run([step('diagnostic_probe.fork')], testLimits())
      // The single-threaded helper is the only task in its cgroup before release.
      expect(observed).toEqual([{ pidsCurrent: '1', pidsMax: '1', memoryMax: String(268_435_456) }])
      expect(result.usage.osResourceLimitHit).toBe(true)
      expect(result.usage.cpuTimeCapHit).toBe(false)
      expect(result.usage.wallTimeCapHit).toBe(false)
      expect(result.usage.rowCapHit).toBe(false)
      expect(result.usage.readCapHit).toBe(false)
      expect(result.truncatedBy).toEqual(['os_resource_limit'])
      expect(result.truncatedBy).not.toContain('vm_op_cap')
      const forkStep = result.steps[0]
      expect(forkStep?.id).toBe('diagnostic_probe.fork')
      expect(forkStep?.complete).toBe(true)
      expect(forkStep?.columns).toEqual(['errno'])
      expect(forkStep?.rows).toHaveLength(1)
      expect(forkStep?.rows[0]?.[0]).toBe(osConstants.errno.EAGAIN)
      expect(listTransientCgroups()).toEqual([])
    }, TEST_TIMEOUT_MS)

    it('decodes typed rows and stops on the shared row/byte budget, marking only that cap', async () => {
      const fixture = createWalFixture('budget')
      const insert = fixture.writer.prepare('INSERT INTO kv (key, value) VALUES (?, ?)')
      insert.run('capability-denied:bravo', '2')
      insert.run('capability-denied:charlie', '3')
      insert.run('capability-denied:delta', '4')
      insert.run('capability-denied:echo', '5')
      const executor = executorFor(fixture.dbPath)
      await executor.verify()

      const capped = await executor.run([step('capability_denials.counters')], {
        maxScanRows: 2, readBudgetBytes: 1024 * 1024, wallTimeBudgetMs: 3_000,
      })
      expect(capped.steps).toHaveLength(1)
      expect(capped.steps[0]?.id).toBe('capability_denials.counters')
      expect(capped.steps[0]?.columns).toEqual(['key', 'value'])
      expect(capped.steps[0]?.rows).toEqual([
        ['capability-denied:alpha', 'old'],
        ['capability-denied:bravo', '2'],
      ])
      expect(capped.steps[0]?.complete).toBe(false)
      expect(capped.usage.scannedRows).toBe(2)
      expect(capped.usage.rowCapHit).toBe(true)
      expect(capped.usage.readCapHit).toBe(false)
      expect(capped.usage.wallTimeCapHit).toBe(false)
      expect(capped.usage.cpuTimeCapHit).toBe(false)
      expect(capped.usage.osResourceLimitHit).toBe(false)
      expect(capped.truncatedBy).toEqual(['scan_row_cap'])
      expect(capped.steps[0]).not.toHaveProperty('complete', true)
      expect(listTransientCgroups()).toEqual([])

      const byteCapped = await executor.run([step('capability_denials.counters')], {
        maxScanRows: 100, readBudgetBytes: 8, wallTimeBudgetMs: 3_000,
      })
      expect(byteCapped.usage.readCapHit).toBe(true)
      expect(byteCapped.usage.rowCapHit).toBe(false)
      expect(byteCapped.usage.scannedRows).toBe(0)
      expect(byteCapped.usage.readBytes).toBe(0)
      expect(byteCapped.usage.wallTimeCapHit).toBe(false)
      expect(byteCapped.usage.cpuTimeCapHit).toBe(false)
      expect(byteCapped.usage.osResourceLimitHit).toBe(false)
      expect(byteCapped.truncatedBy).toEqual(['read_byte_cap'])
      expect(byteCapped.steps[0]?.rows).toEqual([])
      expect(byteCapped.steps[0]?.complete).toBe(false)
      expect(listTransientCgroups()).toEqual([])

      const full = await executor.run([step('capability_denials.counters'), step('diagnostic_probe.one')], testLimits())
      expect(full.steps).toHaveLength(2)
      expect(full.steps[0]?.complete).toBe(true)
      expect(full.steps[0]?.rows).toHaveLength(5)
      expect(full.steps[1]?.complete).toBe(true)
      expect(full.steps[1]?.columns).toEqual(['one'])
      expect(full.steps[1]?.rows).toEqual([[1]])
      expect(full.usage.rowCapHit).toBe(false)
      expect(full.usage.readCapHit).toBe(false)
      expect(full.usage.wallTimeCapHit).toBe(false)
      expect(full.usage.cpuTimeCapHit).toBe(false)
      expect(full.usage.osResourceLimitHit).toBe(false)
      expect(full.truncatedBy).toEqual([])
    }, TEST_TIMEOUT_MS)

    it('serves the pre-commit WAL snapshot after READY while the writer commits, and still denies helper writes', async () => {
      const fixture = createWalFixture('snapshot')
      const onReadyCalls: number[] = []
      let helperPid = 0
      const executor = executorFor(fixture.dbPath, {
        onSpawn: info => { helperPid = info.pid },
        onReady: () => {
          onReadyCalls.push(Date.now())
          if (onReadyCalls.length > 1) return
          fixture.writer.exec("UPDATE kv SET value = 'new' WHERE key = 'capability-denied:alpha'")
          fixture.writer.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('capability-denied:beta', 'beta')
        },
      })
      await executor.verify()
      helperPid = 0
      const result = await executor.run([step('capability_denials.counters')], testLimits())
      expect(onReadyCalls).toHaveLength(1)
      // The helper snapshot was established at READY, before the writer committed:
      // it sees only the pre-commit row value and not the newly committed row.
      expect(result.steps).toHaveLength(1)
      expect(result.steps[0]?.complete).toBe(true)
      expect(result.steps[0]?.rows).toEqual([['capability-denied:alpha', 'old']])
      expect(result.usage.rowCapHit).toBe(false)
      expect(result.usage.readCapHit).toBe(false)
      expect(result.truncatedBy).toEqual([])
      // The commit is visible to the writer afterwards, and the WAL grew.
      const rows = fixture.writer.prepare('SELECT key, value FROM kv ORDER BY key').all() as Array<{ key: string; value: string }>
      expect(rows).toEqual([
        { key: 'capability-denied:alpha', value: 'new' },
        { key: 'capability-denied:beta', value: 'beta' },
      ])
      expect(statSync(`${fixture.dbPath}-wal`).size).toBeGreaterThan(0)
      if (helperPid > 0) expectProcessReaped(helperPid)
      expect(listTransientCgroups()).toEqual([])

      // A later request opens a new snapshot and must observe the committed state.
      const later = await executor.run([step('capability_denials.counters')], testLimits())
      expect(later.steps[0]?.rows).toEqual([
        ['capability-denied:alpha', 'new'],
        ['capability-denied:beta', 'beta'],
      ])
    }, TEST_TIMEOUT_MS)

    it('rejects unknown ids, tampered SQL and parameter mismatches before spawning any helper or cgroup', async () => {
      const fixture = createWalFixture('plan')
      const spawned: number[] = []
      const executor = executorFor(fixture.dbPath, { onSpawn: info => { spawned.push(info.pid) } })
      await executor.verify()
      spawned.length = 0

      const unknown: PlannedSqlStep = { id: 'not_a_catalog_step', sql: 'SELECT 1 LIMIT ?', params: [] }
      await expect(executor.run([unknown], testLimits())).rejects.toBeInstanceOf(ModeUnavailableError)

      const counters = step('capability_denials.counters')
      await expect(executor.run([{ ...counters, sql: 'SELECT 1 LIMIT ?' }], testLimits())).rejects.toBeInstanceOf(ModeUnavailableError)
      await expect(executor.run([{ ...counters, params: [null] }], testLimits())).rejects.toBeInstanceOf(ModeUnavailableError)
      await expect(executor.run([{
        id: 'diagnostic_probe.one', sql: SQL_STEPS['diagnostic_probe.one']?.sql ?? '', params: [1],
      }], testLimits())).rejects.toBeInstanceOf(ModeUnavailableError)
      // Text parameter kind enforced: a number is not accepted for 'since1'.
      await expect(executor.run([step('ticket_invariants.ended_tickets', [1, null, null, null])], testLimits())).rejects.toBeInstanceOf(ModeUnavailableError)
      expect(spawned).toEqual([])
      expect(listTransientCgroups()).toEqual([])
    }, TEST_TIMEOUT_MS)

    it('Mode B results carry no VM-opcode usage fields or truncation code', async () => {
      const fixture = createWalFixture('no-vm-fields')
      const executor = executorFor(fixture.dbPath)
      await executor.verify()
      const result = await executor.run([step('diagnostic_probe.one'), step('capability_denials.counters')], testLimits())
      const usage = result.usage as unknown as Record<string, unknown>
      expect(Object.hasOwn(usage, 'vmOpBudget')).toBe(false)
      expect(Object.hasOwn(usage, 'vmOpsUsed')).toBe(false)
      expect(Object.hasOwn(usage, 'vmOpCapHit')).toBe(false)
      expect(usage.vmOpBudget).toBeUndefined()
      expect(usage.vmOpsUsed).toBeUndefined()
      expect(usage.vmOpCapHit).toBeUndefined()
      expect(result.truncatedBy).not.toContain('vm_op_cap')
      expect(usage.cpuTimeLimitSeconds).toBe(1)
      expect(usage.osResourceLimitHit).toBe(false)
      expect(JSON.parse(JSON.stringify(result.usage))).not.toHaveProperty('vmOpsUsed')
    }, TEST_TIMEOUT_MS)
  })
} else if (requireIntegration) {
  describe('Mode B integration (re-executed in a systemd user scope)', () => {
    it('can run inside the delegated cgroup subtree', () => {
      const reason = prerequisiteReason()
      expect(reason, `Mode B integration is unavailable inside the re-executed scope: ${reason}`).toBe('integration prerequisites met')
    })
  })
}
