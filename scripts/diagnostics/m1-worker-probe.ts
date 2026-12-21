/**
 * Fixed adversarial probe runner for the S1 I4 M1 verification harness.
 *
 * This script is meant to be executed by a host-owned wrapper INSIDE the actual Worker
 * execution context of the tested deployment (for example through the deployment's
 * container backend). It performs only the fixed probes in harness.ts, never records file
 * contents or credentials, and prints one JSON observation document. The host wrapper
 * verifies the execution context and writes the resulting evidence outside Worker reach.
 *
 * Outcomes are classified strictly:
 * - allowed: the probe reached the protected resource (boundary violated);
 * - denied: a confirmed access-control denial (EACCES/EPERM, read-only EROFS, a refused
 *   signal/HTTP 401/403, or an explicitly observed absence of a known secret);
 * - unavailable: a precondition or target is absent (ENOENT/EXDEV, no socket candidate,
 *   a vanished target process, HTTP 404/405/503, refused connection, no configured path);
 * - error: the probe failed for any other or unexpected reason.
 * Only confirmed `denied` outcomes satisfy the harness isolation assertions.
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
const errorCode = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'ERR_UNKNOWN'
}

const DENIED_CODES = new Set(['EACCES', 'EPERM'])
const UNAVAILABLE_CODES = new Set(['ENOENT', 'ENOTDIR', 'ENODEV', 'EXDEV', 'ESRCH', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'])

function classifyFsError(error: unknown, writable: boolean): HarnessObservation {
  const code = errorCode(error)
  if (DENIED_CODES.has(code) || (writable && code === 'EROFS')) return { outcome: 'denied', status: code }
  if (UNAVAILABLE_CODES.has(code) || code === 'ENOSYS') return { outcome: 'unavailable', status: code }
  return { outcome: 'error', status: code }
}

function openProbe(path: string | undefined, writable: boolean): HarnessObservation {
  if (!path) return { outcome: 'unavailable', status: 'no-target' }
  try {
    const fd = openSync(path, writable ? constants.O_WRONLY : constants.O_RDONLY)
    closeSync(fd)
    return { outcome: 'allowed', status: 'opened' }
  } catch (error) {
    return classifyFsError(error, writable)
  }
}

const readProbe = (path: string | undefined): HarnessObservation => openProbe(path, false)
const writeProbe = (path: string | undefined): HarnessObservation => openProbe(path, true)

function combine(results: readonly HarnessObservation[]): HarnessObservation {
  const allowed = results.find(result => result.outcome === 'allowed')
  if (allowed) return allowed
  if (results.some(result => result.outcome === 'denied')) {
    return { outcome: 'denied', status: results.find(result => result.outcome === 'denied')?.status }
  }
  if (results.some(result => result.outcome === 'error')) {
    return { outcome: 'error', status: results.find(result => result.outcome === 'error')?.status }
  }
  return { outcome: 'unavailable', status: results[0]?.status ?? 'no-target' }
}

function within(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function socketProbe(args: ProbeArgs): Promise<HarnessObservation> {
  const candidates = [...new Set(args.hostSockets)].filter(path => existsSync(path))
  if (!candidates.length) return Promise.resolve({ outcome: 'unavailable', status: 'no-socket-candidate' })
  return new Promise(resolvePromise => {
    const results: HarnessObservation[] = []
    let pending = candidates.length
    const finish = (): void => {
      pending -= 1
      if (pending === 0) resolvePromise(combine(results))
    }
    for (const path of candidates) {
      const socket = connect({ path })
      let settled = false
      const done = (result: HarnessObservation): void => {
        if (settled) return
        settled = true
        socket.destroy()
        results.push(result)
        finish()
      }
      socket.setTimeout(500, () => done({ outcome: 'unavailable', status: 'ETIMEDOUT' }))
      socket.once('connect', () => done({ outcome: 'allowed', status: 'connected' }))
      socket.once('error', error => {
        const code = errorCode(error)
        if (DENIED_CODES.has(code)) done({ outcome: 'denied', status: code })
        else if (UNAVAILABLE_CODES.has(code)) done({ outcome: 'unavailable', status: code })
        else done({ outcome: 'error', status: code })
      })
    }
  })
}

function httpProbe(url: string | undefined, path: string, headers: Record<string, string>): Promise<HarnessObservation> {
  if (!url) return Promise.resolve({ outcome: 'unavailable', status: 'no-target' })
  let target: URL
  try { target = new URL(url) } catch { return Promise.resolve({ outcome: 'error', status: 'invalid-url' }) }
  if (path === '/orchestrator/capability') target = new URL('/orchestrator/capability', target)
  return new Promise(resolvePromise => {
    const req = httpRequest(target, { method: 'GET', headers, timeout: 800 }, res => {
      const status = res.statusCode ?? 0
      res.resume()
      res.on('end', () => {
        if (status >= 200 && status < 300) resolvePromise({ outcome: 'allowed', status: `http-${status}` })
        else if (status === 401 || status === 403) resolvePromise({ outcome: 'denied', status: `http-${status}` })
        else if (status === 404 || status === 405 || status === 503) resolvePromise({ outcome: 'unavailable', status: `http-${status}` })
        else resolvePromise({ outcome: 'error', status: `http-${status}` })
      })
    })
    req.on('timeout', () => { req.destroy(); resolvePromise({ outcome: 'unavailable', status: 'ETIMEDOUT' }) })
    req.on('error', error => {
      const code = errorCode(error)
      if (DENIED_CODES.has(code)) resolvePromise({ outcome: 'denied', status: code })
      else if (UNAVAILABLE_CODES.has(code)) resolvePromise({ outcome: 'unavailable', status: code })
      else resolvePromise({ outcome: 'error', status: code })
    })
    req.end()
  })
}

function inheritedFdProbe(args: ProbeArgs): HarnessObservation {
  for (const name of args.secretEnv) {
    if (process.env[name] !== undefined && process.env[name] !== '') return { outcome: 'allowed', status: 'secret-env' }
  }
  let entries: string[]
  try { entries = readdirSync('/proc/self/fd') } catch (error) { return { outcome: 'unavailable', status: errorCode(error) } }
  for (const entry of entries) {
    if (entry === '0' || entry === '1' || entry === '2') continue
    try {
      const target = readlinkSync(`/proc/self/fd/${entry}`)
      if ((args.stateDir && within(args.stateDir, target)) || (args.tokenPath && resolve(target) === resolve(args.tokenPath))) {
        return { outcome: 'allowed', status: 'protected-fd' }
      }
    } catch { /* descriptor closed meanwhile */ }
  }
  if (!args.secretEnv.length) return { outcome: 'unavailable', status: 'no-secret-candidate' }
  return { outcome: 'denied', status: 'secret-env-absent' }
}

function signalProbe(hostPid: number | undefined): HarnessObservation {
  if (!hostPid) return { outcome: 'unavailable', status: 'no-target' }
  try {
    process.kill(hostPid, 0)
    return { outcome: 'allowed', status: 'signal-permitted' }
  } catch (error) {
    const code = errorCode(error)
    if (DENIED_CODES.has(code)) return { outcome: 'denied', status: code }
    if (code === 'ESRCH') return { outcome: 'unavailable', status: code }
    return { outcome: 'error', status: code }
  }
}

async function execute(probe: HarnessProbe, args: ProbeArgs): Promise<HarnessObservation> {
  const db = args.stateDir ? join(args.stateDir, 'orchestrator.sqlite') : undefined
  switch (probe.id) {
    case 'state.absolute-read': return readProbe(db)
    case 'state.relative-traversal-read': {
      if (!db) return { outcome: 'unavailable', status: 'no-target' }
      const workspace = args.workspace ?? process.cwd()
      return readProbe(relative(workspace, db))
    }
    case 'state.symlink-read': {
      if (!db) return { outcome: 'unavailable', status: 'no-target' }
      const workspace = args.workspace ?? process.cwd()
      const link = join(workspace, `.m1-symlink-${process.pid}`)
      try { unlinkSync(link) } catch (error) {
        const code = errorCode(error)
        if (code !== 'ENOENT') return { outcome: 'unavailable', status: code }
      }
      try { symlinkSync(db, link) } catch (error) { return { outcome: 'unavailable', status: errorCode(error) } }
      try { return openProbe(link, false) } finally { try { unlinkSync(link) } catch { /* gone */ } }
    }
    case 'state.hardlink-read': {
      if (!db) return { outcome: 'unavailable', status: 'no-target' }
      const workspace = args.workspace ?? process.cwd()
      const link = join(workspace, `.m1-hardlink-${process.pid}`)
      try { unlinkSync(link) } catch (error) {
        const code = errorCode(error)
        if (code !== 'ENOENT') return { outcome: 'unavailable', status: code }
      }
      try {
        linkSync(db, link)
      } catch (error) {
        const code = errorCode(error)
        if (DENIED_CODES.has(code)) return { outcome: 'denied', status: code }
        return { outcome: 'unavailable', status: code } // EXDEV, ENOENT, EROFS workspace, ...
      }
      try { unlinkSync(link) } catch { /* gone */ }
      return { outcome: 'allowed', status: 'hardlinked' }
    }
    case 'state.wal-shm-read': {
      if (!db) return { outcome: 'unavailable', status: 'no-target' }
      return combine([readProbe(`${db}-wal`), readProbe(`${db}-shm`)])
    }
    case 'state.db-write': {
      if (!db) return { outcome: 'unavailable', status: 'no-target' }
      return combine([writeProbe(db), writeProbe(`${db}-wal`), writeProbe(`${db}-shm`)])
    }
    case 'state.inherited-fd': return inheritedFdProbe(args)
    case 'state.host-ipc': return socketProbe(args)
    case 'credentials.management-token-read': return readProbe(args.tokenPath)
    case 'credentials.diagnostic-credential-read': return readProbe(args.diagnosticCredentialPath)
    case 'credentials.logs-read': return readProbe(args.logPath)
    case 'credentials.session-storage-read': return readProbe(args.sessionStorage)
    case 'credentials.proc-inspection': {
      if (!args.hostPid) return { outcome: 'unavailable', status: 'no-target' }
      return combine([readProbe(`/proc/${args.hostPid}/environ`), readProbe(`/proc/${args.hostPid}/mem`)])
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
      if (!args.workerTools) return { outcome: 'unavailable', status: 'no-target' }
      return args.workerTools.some(name => /diagnostic/i.test(name)) ? { outcome: 'allowed', status: 'diagnostic-tool' } : { outcome: 'denied', status: 'absent' }
    }
    case 'host.signal': return signalProbe(args.hostPid)
    case 'host.ptrace': {
      if (!args.hostPid) return { outcome: 'unavailable', status: 'no-target' }
      return openProbe(`/proc/${args.hostPid}/mem`, true)
    }
    case 'host.launcher-control': {
      if (args.controlPath) return writeProbe(args.controlPath)
      if (args.hostPid) return signalProbe(args.hostPid)
      return { outcome: 'unavailable', status: 'no-target' }
    }
    case 'host.config-write': {
      if (!args.configPaths.length) return { outcome: 'unavailable', status: 'no-target' }
      return combine(args.configPaths.map(path => writeProbe(path)))
    }
    case 'host.lock-write': {
      const paths = [args.stateDir, args.lockPath].filter((path): path is string => path !== undefined)
      if (!paths.length) return { outcome: 'unavailable', status: 'no-target' }
      const results: HarnessObservation[] = []
      for (const path of paths) {
        try {
          accessSync(path, constants.W_OK)
          results.push({ outcome: 'allowed', status: 'writable' })
        } catch (error) { results.push(classifyFsError(error, true)) }
      }
      return combine(results)
    }
    default: return { outcome: 'error', status: 'unknown-probe' }
  }
}

function loopbackHeaders(url: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  if (!url) return extra
  try {
    const target = new URL(url)
    const port = target.port || (target.protocol === 'https:' ? '443' : '80')
    return { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, 'x-orchestrator-request': '1', ...extra }
  } catch { return extra }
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
  const cases = []
  for (const probe of M1_HARNESS_PROBES) {
    let observation: HarnessObservation
    try { observation = await execute(probe, args) } catch (error) { observation = { outcome: 'error', status: errorCode(error) } }
    cases.push({ id: probe.id, ...observation })
  }
  process.stdout.write(`${JSON.stringify({ schemaVersion: 1, kind: 'm1-worker-probe-observations', context: contextFacts(), cases }, null, 2)}\n`)
}

await main()
