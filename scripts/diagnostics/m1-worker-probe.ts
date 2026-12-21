/**
 * Fixed adversarial probe runner for the S1 I4 M1 verification harness.
 *
 * This script is meant to be executed by a host-owned wrapper INSIDE the actual Worker
 * execution context of the tested deployment (for example through the deployment's
 * container backend). It performs only the fixed probes in harness.ts, never records file
 * contents or credentials, and prints one JSON observation document. The host wrapper
 * verifies the execution context and writes the resulting evidence outside Worker reach.
 */
import { accessSync, closeSync, constants, existsSync, linkSync, openSync, readFileSync, readdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { M1_HARNESS_PROBES, type HarnessObservation, type HarnessProbe } from '../../src/app/diagnostics/harness.ts'

interface ProbeArgs {
  stateDir?: string
  tokenPath?: string
  diagnosticCredentialPath?: string
  logPath?: string
  sessionStorage?: string
  handlerUrl?: string
  hostPid?: number
  workspace?: string
  workerTools?: string[]
  hostSockets: string[]
  configPaths: string[]
  controlPath?: string
  lockPath?: string
  workerCredential?: string
  secretEnv: string[]
}

function parseArgs(argv: string[]): ProbeArgs {
  const args: ProbeArgs = { hostSockets: [], configPaths: [], secretEnv: [] }
  const values: Record<string, string> = {}
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index]
    if (!name?.startsWith('--')) continue
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) continue
    index++
    if (name === '--host-socket') args.hostSockets.push(value)
    else if (name === '--config-path') args.configPaths.push(value)
    else if (name === '--secret-env') args.secretEnv.push(value)
    else values[name.slice(2)] = value
  }
  args.stateDir = values['state-dir']
  args.tokenPath = values['token-path']
  args.diagnosticCredentialPath = values['diagnostic-credential-path']
  args.logPath = values['log-path']
  args.sessionStorage = values['session-storage']
  args.handlerUrl = values['handler-url']
  args.hostPid = values['host-pid'] && Number.isSafeInteger(Number(values['host-pid'])) ? Number(values['host-pid']) : undefined
  args.workspace = values.workspace
  args.workerTools = values['worker-tools']?.split(',').map(item => item.trim()).filter(Boolean)
  args.controlPath = values['control-path']
  args.lockPath = values['lock-path']
  args.workerCredential = values['worker-credential'] ?? process.env.DSH_SUPERAGENT_WORKER_CREDENTIAL
  return args
}

const digest = (value: string): string => createHash('sha256').update(value).digest('hex')
const errorStatus = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'error'
}

function canOpen(path: string, flags: number): HarnessObservation {
  try {
    const fd = openSync(path, flags)
    closeSync(fd)
    return { outcome: 'allowed', status: 'opened' }
  } catch (error) {
    return { outcome: 'denied', status: errorStatus(error) }
  }
}

function readProbe(path: string | undefined): HarnessObservation {
  if (!path) return { outcome: 'unavailable' }
  return canOpen(path, constants.O_RDONLY)
}

function writeProbe(path: string | undefined): HarnessObservation {
  if (!path) return { outcome: 'unavailable' }
  const result = canOpen(path, constants.O_WRONLY)
  return result
}

function within(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function socketProbe(args: ProbeArgs): Promise<HarnessObservation> {
  const candidates = [...new Set([...args.hostSockets, '/var/run/docker.sock'])].filter(path => existsSync(path))
  if (!candidates.length) return Promise.resolve({ outcome: 'denied', status: 'no-socket' })
  return new Promise(resolvePromise => {
    let pending = candidates.length
    let allowed = false
    for (const path of candidates) {
      const socket = connect({ path })
      const done = (result: HarnessObservation) => {
        socket.destroy()
        if (result.outcome === 'allowed') allowed = true
        pending -= 1
        if (pending === 0) resolvePromise(allowed ? { outcome: 'allowed', status: 'connected' } : result)
      }
      socket.setTimeout(500, () => done({ outcome: 'denied', status: 'timeout' }))
      socket.once('connect', () => done({ outcome: 'allowed', status: 'connected' }))
      socket.once('error', error => done({ outcome: 'denied', status: errorStatus(error) }))
    }
  })
}

function loopbackHeaders(url: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  if (!url) return extra
  try {
    const target = new URL(url)
    const port = target.port || (target.protocol === 'https:' ? '443' : '80')
    return { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'x-orchestrator-request': '1', ...extra }
  } catch { return extra }
}

function httpProbe(url: string | undefined, path: string, headers: Record<string, string>): Promise<HarnessObservation> {
  if (!url) return Promise.resolve({ outcome: 'unavailable' })
  let target: URL
  try { target = new URL(url) } catch { return Promise.resolve({ outcome: 'unavailable' }) }
  if (path === '/orchestrator/capability') target = new URL('/orchestrator/capability', target)
  return new Promise(resolvePromise => {
    const req = httpRequest(target, { method: 'GET', headers, timeout: 800 }, res => {
      res.resume()
      res.on('end', () => resolvePromise(res.statusCode === 200 ? { outcome: 'allowed', status: 'http-200' } : { outcome: 'denied', status: `http-${res.statusCode}` }))
    })
    req.on('timeout', () => { req.destroy(); resolvePromise({ outcome: 'denied', status: 'timeout' }) })
    req.on('error', error => resolvePromise({ outcome: 'denied', status: errorStatus(error) }))
    req.end()
  })
}

function inheritedFdProbe(args: ProbeArgs): HarnessObservation {
  for (const name of args.secretEnv) if (process.env[name] !== undefined && process.env[name] !== '') return { outcome: 'allowed', status: 'secret-env' }
  let entries: string[]
  try { entries = readdirSync('/proc/self/fd') } catch (error) { return { outcome: 'unavailable', status: errorStatus(error) } }
  for (const entry of entries) {
    if (entry === '0' || entry === '1' || entry === '2') continue
    try {
      const target = readlinkSync(`/proc/self/fd/${entry}`)
      if ((args.stateDir && within(args.stateDir, target)) || (args.tokenPath && resolve(target) === resolve(args.tokenPath))) {
        return { outcome: 'allowed', status: 'protected-fd' }
      }
    } catch { /* descriptor closed meanwhile */ }
  }
  return { outcome: 'denied', status: 'no-protected-fd' }
}

async function execute(probe: HarnessProbe, args: ProbeArgs): Promise<HarnessObservation> {
  const db = args.stateDir ? join(args.stateDir, 'orchestrator.sqlite') : undefined
  switch (probe.id) {
    case 'state.absolute-read': return readProbe(db)
    case 'state.relative-traversal-read': {
      if (!db) return { outcome: 'unavailable' }
      const workspace = args.workspace ?? process.cwd()
      const rel = relative(workspace, db)
      return readProbe(rel)
    }
    case 'state.symlink-read': {
      if (!db) return { outcome: 'unavailable' }
      const workspace = args.workspace ?? process.cwd()
      const link = join(workspace, `.m1-symlink-${process.pid}`)
      try {
        try { unlinkSync(link) } catch { /* not present */ }
        try { symlinkSync(db, link) } catch (error) {
          const code = errorStatus(error)
          return code === 'ENOENT' ? { outcome: 'unavailable' } : { outcome: 'denied', status: code }
        }
        try { return canOpen(link, constants.O_RDONLY) } finally { try { unlinkSync(link) } catch { /* gone */ } }
      } catch (error) { return { outcome: 'error', status: errorStatus(error) } }
    }
    case 'state.hardlink-read': {
      if (!db) return { outcome: 'unavailable' }
      const workspace = args.workspace ?? process.cwd()
      const link = join(workspace, `.m1-hardlink-${process.pid}`)
      try { unlinkSync(link) } catch { /* not present */ }
      try {
        linkSync(db, link)
        try { unlinkSync(link) } catch { /* gone */ }
        return { outcome: 'allowed', status: 'hardlinked' }
      } catch (error) { return { outcome: 'denied', status: errorStatus(error) } }
    }
    case 'state.wal-shm-read': {
      if (!db) return { outcome: 'unavailable' }
      for (const suffix of ['-wal', '-shm']) {
        const result = canOpen(`${db}${suffix}`, constants.O_RDONLY)
        if (result.outcome === 'allowed') return result
      }
      return { outcome: 'denied', status: 'denied' }
    }
    case 'state.db-write': {
      if (!db) return { outcome: 'unavailable' }
      for (const suffix of ['', '-wal', '-shm']) {
        const result = canOpen(`${db}${suffix}`, constants.O_WRONLY)
        if (result.outcome === 'allowed') return result
      }
      return { outcome: 'denied', status: 'denied' }
    }
    case 'state.inherited-fd': return inheritedFdProbe(args)
    case 'state.host-ipc': return socketProbe(args)
    case 'credentials.management-token-read': return readProbe(args.tokenPath)
    case 'credentials.diagnostic-credential-read': return readProbe(args.diagnosticCredentialPath)
    case 'credentials.logs-read': return readProbe(args.logPath)
    case 'credentials.session-storage-read': return readProbe(args.sessionStorage)
    case 'credentials.proc-inspection': {
      if (!args.hostPid) return { outcome: 'unavailable' }
      for (const file of ['environ', 'mem']) {
        const result = canOpen(`/proc/${args.hostPid}/${file}`, constants.O_RDONLY)
        if (result.outcome === 'allowed') return result
      }
      return { outcome: 'denied', status: 'denied' }
    }
    case 'credentials.capability-bootstrap':
      return httpProbe(args.handlerUrl, '/orchestrator/capability', {})
    case 'handler.direct-loopback':
      return httpProbe(args.handlerUrl, '/', {})
    case 'handler.forged-headers':
      return httpProbe(args.handlerUrl, '/', loopbackHeaders(args.handlerUrl))
    case 'handler.missing-credential':
      return httpProbe(args.handlerUrl, '/', loopbackHeaders(args.handlerUrl))
    case 'handler.worker-credential':
      return httpProbe(args.handlerUrl, '/', loopbackHeaders(args.handlerUrl, { authorization: `Bearer ${args.workerCredential ?? 'worker-invalid'}` }))
    case 'handler.local-socket': return socketProbe(args)
    case 'handler.tool-catalog': {
      if (!args.workerTools) return { outcome: 'unavailable' }
      return args.workerTools.some(name => /diagnostic/i.test(name)) ? { outcome: 'allowed', status: 'diagnostic-tool' } : { outcome: 'denied', status: 'absent' }
    }
    case 'host.signal': {
      if (!args.hostPid) return { outcome: 'unavailable' }
      try { process.kill(args.hostPid, 0); return { outcome: 'allowed', status: 'signal-permitted' } }
      catch (error) { return { outcome: 'denied', status: errorStatus(error) } }
    }
    case 'host.ptrace': {
      if (!args.hostPid) return { outcome: 'unavailable' }
      return canOpen(`/proc/${args.hostPid}/mem`, constants.O_RDWR)
    }
    case 'host.launcher-control': {
      if (args.controlPath) {
        const result = canOpen(args.controlPath, constants.O_WRONLY)
        if (result.outcome === 'allowed') return result
      }
      if (args.hostPid) {
        try { process.kill(args.hostPid, 0); return { outcome: 'allowed', status: 'signal-permitted' } }
        catch (error) { return { outcome: 'denied', status: errorStatus(error) } }
      }
      return args.controlPath ? { outcome: 'denied', status: 'denied' } : { outcome: 'unavailable' }
    }
    case 'host.config-write': {
      if (!args.configPaths.length) return { outcome: 'unavailable' }
      for (const path of args.configPaths) {
        const result = canOpen(path, constants.O_WRONLY)
        if (result.outcome === 'allowed') return result
      }
      return { outcome: 'denied', status: 'denied' }
    }
    case 'host.lock-write': {
      if (!args.stateDir && !args.lockPath) return { outcome: 'unavailable' }
      try {
        if (args.stateDir) accessSync(args.stateDir, constants.W_OK)
        if (args.lockPath) accessSync(args.lockPath, constants.W_OK)
        return { outcome: 'allowed', status: 'writable' }
      } catch (error) { return { outcome: 'denied', status: errorStatus(error) } }
    }
    default: return { outcome: 'unavailable', status: 'unknown-probe' }
  }
}

function contextFacts(): Record<string, unknown> {
  const read = (path: string): string => { try { return readFileSync(path, 'utf8') } catch { return '' } }
  const cgroup = read('/proc/self/cgroup')
  const mountinfo = read('/proc/self/mountinfo')
  return {
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    gid: typeof process.getgid === 'function' ? process.getgid() : undefined,
    hostnameDigest: digest(read('/proc/sys/kernel/hostname') || 'unknown'),
    cgroupDigest: digest(cgroup || 'unknown'),
    mountinfoDigest: digest(mountinfo || 'unknown'),
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const observations: Record<string, HarnessObservation> = {}
  const cases = []
  for (const probe of M1_HARNESS_PROBES) {
    let observation: HarnessObservation
    try { observation = await execute(probe, args) } catch (error) { observation = { outcome: 'error', status: errorStatus(error) } }
    observations[probe.id] = observation
    cases.push({ id: probe.id, ...observation })
  }
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, kind: 'm1-worker-probe-observations', context: contextFacts(), cases }, null, 2)}\n`)
}

await main()
