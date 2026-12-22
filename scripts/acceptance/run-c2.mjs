#!/usr/bin/env node
/**
 * U16-C C-2 acceptance runner.
 *
 * Implements the runner contract in docs/acceptance/issue-35-c2-acceptance-harness.md:
 *   run-c2.sh [--manifest <path>] [--only AC-43[,AC-44...]] [--run-id <id>]
 *             [--evidence-dir <path>] [--keep-going]
 *
 * For each selected manifest row it writes <AC>.stdout.log, <AC>.stderr.log and <AC>.json into
 * <evidence-dir>/<run-id>/, evaluates the row's predicates against the JSON printed on the
 * command's stdout, and writes summary.json. A row with `"command": null` is BLOCKED
 * (not-implemented) and never silently skipped.
 *
 * Exit codes: 0 every selected row PASS; 1 any row FAIL; 2 any row BLOCKED and none FAIL;
 * 3 harness error (bad arguments, unreadable manifest, build failure, no run).
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs'
import { arch, hostname, release, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = dirname(SCRIPT_PATH)
const REPO_ROOT = resolve(SCRIPT_DIR, '..', '..')

/** A usage or harness configuration error (exit 3). */
export class HarnessError extends Error {}

// ---------------------------------------------------------------------------
// Predicate expressions
// ---------------------------------------------------------------------------

/** Tokenizes a predicate expression. */
export function tokenizeExpression(expression) {
  const tokens = []
  let index = 0
  while (index < expression.length) {
    const char = expression[index]
    if (/\s/.test(char)) { index++; continue }
    const two = expression.slice(index, index + 2)
    if (['&&', '||', '==', '!=', '<=', '>='].includes(two)) { tokens.push({ kind: 'operator', value: two }); index += 2; continue }
    if ('!<>()'.includes(char)) { tokens.push({ kind: char === '(' || char === ')' ? 'paren' : 'operator', value: char }); index++; continue }
    if (char === '"') {
      let value = ''
      let closed = false
      index++
      while (index < expression.length) {
        const current = expression[index]
        if (current === '\\') {
          const next = expression[index + 1]
          const escapes = { '"': '"', '\\': '\\', n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '/': '/' }
          if (next === 'u') { value += String.fromCharCode(Number.parseInt(expression.slice(index + 2, index + 6), 16)); index += 6; continue }
          if (next in escapes) { value += escapes[next]; index += 2; continue }
          throw new HarnessError(`Invalid escape in predicate expression: ${expression}`)
        }
        if (current === '"') { index++; closed = true; break }
        value += current
        index++
      }
      if (!closed) throw new HarnessError(`Unterminated string in predicate expression: ${expression}`)
      tokens.push({ kind: 'string', value })
      continue
    }
    if (/[0-9]/.test(char) || (char === '-' && /[0-9]/.test(expression[index + 1] ?? ''))) {
      const match = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(expression.slice(index))
      tokens.push({ kind: 'number', value: Number(match[0]) })
      index += match[0].length
      continue
    }
    if (/[A-Za-z_]/.test(char)) {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(expression.slice(index))
      tokens.push({ kind: 'identifier', value: match[0] })
      index += match[0].length
      continue
    }
    if (char === '.') { tokens.push({ kind: 'dot', value: '.' }); index++; continue }
    if (char === '[' || char === ']') { tokens.push({ kind: 'bracket', value: char }); index++; continue }
    throw new HarnessError(`Unexpected character ${JSON.stringify(char)} in predicate expression: ${expression}`)
  }
  return tokens
}

/** Evaluates a predicate expression against an observed result object. */
export function evaluateExpression(expression, observed) {
  const tokens = tokenizeExpression(expression)
  let position = 0
  const peek = () => tokens[position]
  const consume = () => tokens[position++]
  const expect = value => {
    const token = consume()
    if (!token || token.value !== value) throw new HarnessError(`Expected ${JSON.stringify(value)} in predicate expression: ${expression}`)
    return token
  }
  const lookup = path => {
    let value = observed
    for (const part of path) {
      if (value === null || value === undefined || typeof value !== 'object') return null
      value = value[part]
    }
    // A missing field behaves like jq's null so `.field == null` is true for an absent field.
    return value === undefined ? null : value
  }
  const parsePath = () => {
    // Both `.field` (as written in the harness document) and `field` are accepted.
    if (peek()?.kind === 'dot') consume()
    const first = consume()
    if (!first || first.kind !== 'identifier') throw new HarnessError(`Expected a field path in predicate expression: ${expression}`)
    const path = [first.value]
    for (;;) {
      const next = peek()
      if (!next) break
      if (next.kind === 'dot') {
        consume()
        const name = consume()
        if (!name || name.kind !== 'identifier') throw new HarnessError(`Expected a field name after '.' in predicate expression: ${expression}`)
        path.push(name.value)
      } else if (next.kind === 'bracket') {
        consume()
        const index = consume()
        if (!index || index.kind !== 'number' || !Number.isInteger(index.value)) throw new HarnessError(`Expected an integer index in predicate expression: ${expression}`)
        path.push(index.value)
        expect(']')
      } else break
    }
    return { kind: 'value', value: lookup(path) }
  }
  const parsePrimary = () => {
    const token = peek()
    if (!token) throw new HarnessError(`Unexpected end of predicate expression: ${expression}`)
    if (token.kind === 'paren' && token.value === '(') {
      consume()
      const value = parseOr()
      expect(')')
      return { kind: 'value', value }
    }
    if (token.kind === 'operator' && token.value === '!') {
      consume()
      const operand = parsePrimary()
      return { kind: 'value', value: !toBoolean(operand.value) }
    }
    if (token.kind === 'string' || token.kind === 'number') { consume(); return { kind: 'value', value: token.value } }
    if (token.kind === 'dot' || token.kind === 'identifier') {
      if (token.kind === 'identifier' && token.value === 'true') { consume(); return { kind: 'value', value: true } }
      if (token.kind === 'identifier' && token.value === 'false') { consume(); return { kind: 'value', value: false } }
      if (token.kind === 'identifier' && token.value === 'null') { consume(); return { kind: 'value', value: null } }
      return parsePath()
    }
    throw new HarnessError(`Unexpected token ${JSON.stringify(token.value)} in predicate expression: ${expression}`)
  }
  const compare = (left, operator, right) => {
    switch (operator) {
      case '==': return left === right
      case '!=': return left !== right
      case '<': return typeof left === typeof right && left < right
      case '<=': return typeof left === typeof right && left <= right
      case '>': return typeof left === typeof right && left > right
      case '>=': return typeof left === typeof right && left >= right
      default: throw new HarnessError(`Unknown comparison operator ${operator}`)
    }
  }
  const parseComparison = () => {
    const left = parsePrimary()
    const token = peek()
    if (token && token.kind === 'operator' && ['==', '!=', '<', '<=', '>', '>='].includes(token.value)) {
      consume()
      const right = parsePrimary()
      return { kind: 'value', value: compare(left.value, token.value, right.value) }
    }
    return left
  }
  const parseAnd = () => {
    let left = parseComparison()
    while (peek()?.kind === 'operator' && peek().value === '&&') { consume(); const right = parseComparison(); left = { kind: 'value', value: toBoolean(left.value) && toBoolean(right.value) } }
    return left
  }
  const parseOr = () => {
    let left = parseAnd()
    while (peek()?.kind === 'operator' && peek().value === '||') { consume(); const right = parseAnd(); left = { kind: 'value', value: toBoolean(left.value) || toBoolean(right.value) } }
    return left
  }
  const toBoolean = value => value === true
  const result = parseOr()
  if (position !== tokens.length) throw new HarnessError(`Trailing tokens in predicate expression: ${expression}`)
  return result.value
}

/** Normalizes a manifest predicate entry to its expression string. */
export function predicateExpression(predicate) {
  if (typeof predicate === 'string') return predicate
  if (predicate && typeof predicate === 'object' && typeof predicate.expr === 'string') return predicate.expr
  throw new HarnessError(`Invalid predicate entry: ${JSON.stringify(predicate)}`)
}

/** Evaluates all predicates of a row and returns the recorded predicate results. */
export function evaluatePredicates(predicates, observed) {
  return (predicates ?? []).map(predicate => {
    const expr = predicateExpression(predicate)
    let actual = false
    let error
    try {
      actual = evaluateExpression(expr, observed) === true
    } catch (caught) {
      error = String(caught instanceof Error ? caught.message : caught)
    }
    return { expr, expected: true, actual, ok: actual && error === undefined, ...error ? { error } : {} }
  })
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/** Parses command-line arguments; throws HarnessError on unknown or incomplete options. */
export function parseArgs(argv) {
  const options = { manifest: null, only: null, runId: null, evidenceDir: null, keepGoing: false, help: false, mutableEvidence: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--manifest' || arg === '--only' || arg === '--run-id' || arg === '--evidence-dir') {
      const value = argv[++index]
      if (value === undefined || value.startsWith('--')) throw new HarnessError(`Missing value for ${arg}`)
      if (arg === '--manifest') options.manifest = value
      else if (arg === '--only') options.only = value.split(',').map(item => item.trim()).filter(Boolean)
      else if (arg === '--run-id') options.runId = value
      else options.evidenceDir = value
    } else if (arg === '--keep-going') options.keepGoing = true
    else if (arg === '--mutable-evidence') options.mutableEvidence = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new HarnessError(`Unknown argument: ${arg}`)
  }
  return options
}

/** A run id is one safe path component under the evidence root (no separators, not '.' or '..'). */
export function validateRunId(runId) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId))
    throw new HarnessError(`Invalid run id ${JSON.stringify(runId)}: use 1-128 characters from [A-Za-z0-9._-], starting with a letter or digit`)
  if (runId === '.' || runId === '..') throw new HarnessError(`Invalid run id ${JSON.stringify(runId)}`)
  return runId
}

const README = `Usage: scripts/acceptance/run-c2.sh [options]

  --manifest <path>     c2-acceptance.manifest.json (default: docs/acceptance/c2-acceptance.manifest.json)
  --only <list>         comma-separated AC ids to run (e.g. AC-46,AC-48)
  --run-id <id>         evidence run id (default: c2-<UTC timestamp>)
  --evidence-dir <path> evidence root (default: docs/acceptance/evidence)
  --keep-going           keep running after a FAIL row
  --mutable-evidence    leave the evidence directory writable (default: read-only after the run)
  --help                  show this help

Exit codes: 0 all selected rows PASS; 1 any row FAIL; 2 any row BLOCKED and none FAIL; 3 harness error.`

const sha256 = text => createHash('sha256').update(text).digest('hex')

function commandOutput(command, args, timeout = 5000) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout, env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '' } })
  return result.status === 0 ? result.stdout.trim() : null
}

/** Environment facts recorded in every row result and in summary.json. */
export function hostFingerprint(manifest, env) {
  const brokerFs = env.DSH_C2_BROKER_FS || env.DSH_ACCEPTANCE_BROKER_FS || ''
  let brokerFsInfo = null
  if (brokerFs && existsSync(brokerFs)) {
    try {
      const stats = statSync(brokerFs)
      const filesystem = statfsSync(brokerFs)
      brokerFsInfo = {
        path: brokerFs, device: stats.dev,
        totalBytes: filesystem.blocks * filesystem.bsize,
        availableBytes: filesystem.bavail * filesystem.bsize,
        freeBytes: filesystem.bfree * filesystem.bsize,
      }
    } catch { brokerFsInfo = { path: brokerFs, error: 'unreadable' } }
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  // Default to the rootless Docker endpoint of the service user; never silently report the rootful daemon.
  const dockerHost = env.DSH_C2_DOCKER_HOST || env.DOCKER_HOST || `unix:///run/user/${uid}/docker.sock`
  return {
    hostname: hostname(),
    kernel: release(),
    arch: arch(),
    cgroupVersion: existsSync('/sys/fs/cgroup/cgroup.controllers') ? 'v2' : 'unknown',
    nodeVersion: process.version,
    rootlessDockerVersion: commandOutput('/usr/bin/docker', [...dockerHost ? ['--host', dockerHost] : [], 'version', '--format', '{{.Server.Version}}']),
    brokerFs: brokerFsInfo,
    imageDigest: env.DSH_C2_U15_IMAGE || null,
    specification: manifest.specification ?? null,
  }
}

function readJsonStdout(text) {
  const trimmed = text.trim()
  if (trimmed === '') return { value: {}, error: 'stdout is empty; expected one JSON object' }
  try {
    const value = JSON.parse(trimmed)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return { value: {}, error: 'stdout must be one JSON object' }
    return { value, error: null }
  } catch (error) {
    return { value: {}, error: `stdout is not valid JSON: ${String(error)}` }
  }
}

function runShell(command, { cwd, env, timeoutSeconds, stdoutPath, stderrPath }) {
  return new Promise(resolve => {
    let stdoutFd
    let stderrFd
    let child
    try {
      stdoutFd = openSync(stdoutPath, 'w', 0o600)
      stderrFd = openSync(stderrPath, 'w', 0o600)
      child = spawn('/bin/sh', ['-c', command], {
        cwd, env, stdio: ['ignore', stdoutFd, stderrFd], detached: process.platform !== 'win32',
      })
    } catch (error) {
      if (stdoutFd !== undefined) try { closeSync(stdoutFd) } catch { /* not open */ }
      if (stderrFd !== undefined) try { closeSync(stderrFd) } catch { /* not open */ }
      resolve({ exitCode: null, signal: null, timedOut: false, spawnError: String(error) })
      return
    }
    // The child has its own copies of the descriptors; close the parent's immediately (no leak and
    // no double close when both 'error' and 'close' fire).
    try { closeSync(stdoutFd) } catch { /* not open */ }
    try { closeSync(stderrFd) } catch { /* not open */ }
    let timedOut = false
    let settled = false
    let killTimer
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer !== undefined) clearTimeout(killTimer)
      resolve(result)
    }
    const killTree = signal => {
      try {
        if (process.platform !== 'win32' && child.pid !== undefined) process.kill(-child.pid, signal)
        else child.kill(signal)
      } catch { /* already gone */ }
    }
    const timer = setTimeout(() => {
      timedOut = true
      killTree('SIGTERM')
      killTimer = setTimeout(() => killTree('SIGKILL'), 2000)
      killTimer.unref?.()
    }, Math.max(1, Number(timeoutSeconds) || 300) * 1000)
    child.on('error', error => finish({ exitCode: null, signal: null, timedOut, spawnError: String(error) }))
    child.on('close', (code, signal) => finish({ exitCode: code, signal, timedOut }))
  })
}

/** Builds the acceptance CLI and the host helper/gate binaries into a private temp directory. */
export function buildAcceptanceTools(root) {
  const prepare = spawnSync('/bin/sh', [join(REPO_ROOT, 'scripts', 'acceptance', 'prepare.sh'), root], {
    cwd: REPO_ROOT, encoding: 'utf8', timeout: 300_000,
    env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '', LANG: 'C.UTF-8' },
  })
  if (prepare.status !== 0) return { ok: false, error: (prepare.stderr || prepare.stdout || '').trim() || `prepare.sh exited ${prepare.status}` }
  return { ok: true, cli: join(root, 'cli', 'c2-cli.js'), bin: join(root, 'bin') }
}

/** Runs one manifest row and writes its evidence files. */
async function runRow({ row, runDir, repoRoot, tools, env }) {
  const ac = row.id
  const startedAt = new Date().toISOString()
  const stdoutPath = join(runDir, `${ac}.stdout.log`)
  const stderrPath = join(runDir, `${ac}.stderr.log`)
  const resultPath = join(runDir, `${ac}.json`)
  const fingerprint = hostFingerprint(env.__manifest, env)
  const base = { ac, startedAt, command: row.command ?? null, fingerprint }
  const finalize = result => {
    const completed = { ...base, ...result, finishedAt: new Date().toISOString() }
    writeFileSync(resultPath, `${JSON.stringify(completed, null, 2)}\n`, { mode: 0o600 })
    return completed
  }
  // Rows without a command are BLOCKED and never silently skipped.
  if (row.command === null || row.command === undefined || String(row.command).trim() === '') {
    writeFileSync(stdoutPath, '', { mode: 0o600 })
    writeFileSync(stderrPath, '', { mode: 0o600 })
    return finalize({ status: 'BLOCKED', reason: 'not-implemented', exitCode: null, predicates: [], artifacts: [`${ac}.stdout.log`, `${ac}.stderr.log`], observed: {}, notes: 'manifest command is null' })
  }
  const rowEnv = {
    ...env,
    DSH_ACCEPTANCE_NODE: process.execPath,
    DSH_ACCEPTANCE_REPO_ROOT: repoRoot,
    DSH_ACCEPTANCE_EVIDENCE_DIR: runDir,
    DSH_ACCEPTANCE_RUN_ID: env.DSH_ACCEPTANCE_RUN_ID ?? '',
    DSH_ACCEPTANCE_CLI: tools.cli,
    DSH_ACCEPTANCE_BIN_DIR: tools.bin,
  }
  delete rowEnv.__manifest
  const execution = await runShell(row.command, { cwd: repoRoot, env: rowEnv, timeoutSeconds: row.timeoutSeconds, stdoutPath, stderrPath })
  const stdoutText = existsSync(stdoutPath) ? readFileSync(stdoutPath, 'utf8') : ''
  const parsed = readJsonStdout(stdoutText)
  const observed = parsed.value
  // A row whose prerequisites are absent did not exercise its scenario: it is BLOCKED and its
  // predicates are not evaluated (a missing prerequisite is never PASS).
  const predicates = observed.outcome === 'prerequisite-missing' ? [] : evaluatePredicates(row.predicates, observed)
  let status = 'PASS'
  let reason = null
  if (execution.timedOut) { status = 'FAIL'; reason = 'timeout' }
  else if (observed.outcome === 'prerequisite-missing') { status = 'BLOCKED'; reason = 'prerequisite-missing' }
  else if (execution.spawnError !== undefined) { status = 'FAIL'; reason = 'harness-error' }
  else if (parsed.error !== null) { status = 'FAIL'; reason = 'harness-error' }
  else if (execution.exitCode !== 0) { status = 'FAIL'; reason = 'command-failed' }
  else if (predicates.some(predicate => !predicate.ok)) { status = 'FAIL'; reason = 'predicate-failed' }
  const artifacts = [`${ac}.stdout.log`, `${ac}.stderr.log`]
  let cleanupExitCode = null
  if (row.cleanup !== null && row.cleanup !== undefined && String(row.cleanup).trim() !== '') {
    const cleanupStdout = join(runDir, `${ac}.cleanup.stdout.log`)
    const cleanupStderr = join(runDir, `${ac}.cleanup.stderr.log`)
    const cleanup = await runShell(row.cleanup, { cwd: repoRoot, env: rowEnv, timeoutSeconds: Math.min(Number(row.timeoutSeconds) || 300, 120), stdoutPath: cleanupStdout, stderrPath: cleanupStderr })
    cleanupExitCode = cleanup.exitCode
    artifacts.push(`${ac}.cleanup.stdout.log`, `${ac}.cleanup.stderr.log`)
    if (status === 'PASS' && (cleanup.timedOut || cleanup.exitCode !== 0)) { status = 'FAIL'; reason = 'cleanup-failed' }
  }
  return finalize({
    status, reason, exitCode: execution.exitCode, signal: execution.signal, timedOut: execution.timedOut,
    predicates, observed, artifacts,
    ...parsed.error !== null ? { notes: parsed.error } : {},
    ...cleanupExitCode !== null ? { cleanupExitCode } : {},
  })
}

/** Marks an evidence directory read-only after a completed run. */
export function makeEvidenceReadOnly(runDir) {
  for (const entry of readdirSync(runDir, { withFileTypes: true })) {
    const path = join(runDir, entry.name)
    if (entry.isDirectory()) makeEvidenceReadOnly(path)
    chmodSync(path, entry.isDirectory() ? 0o500 : 0o400)
  }
  chmodSync(runDir, 0o500)
}

async function main(argv) {
  let options
  try { options = parseArgs(argv) } catch (error) { console.error(error.message); return 3 }
  if (options.help) { console.log(README); return 0 }
  const manifestPath = resolve(options.manifest ?? join(REPO_ROOT, 'docs', 'acceptance', 'c2-acceptance.manifest.json'))
  let manifest
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) } catch (error) { console.error(`Cannot read manifest ${manifestPath}: ${String(error)}`); return 3 }
  if (!Array.isArray(manifest.rows)) { console.error(`Manifest ${manifestPath} has no rows array`); return 3 }
  const allIds = manifest.rows.map(row => row.id)
  let rows = manifest.rows
  if (options.only !== null) {
    if (options.only.length === 0) { console.error('--only needs at least one AC id'); return 3 }
    const unknown = options.only.filter(id => !allIds.includes(id))
    if (unknown.length > 0) { console.error(`Unknown AC id(s): ${unknown.join(', ')}; known: ${allIds.join(', ')}`); return 3 }
    rows = rows.filter(row => options.only.includes(row.id))
  }
  if (rows.length === 0) { console.error('No rows selected'); return 3 }
  const evidenceRoot = resolve(options.evidenceDir ?? join(REPO_ROOT, 'docs', 'acceptance', 'evidence'))
  const runId = options.runId ?? `c2-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`
  try { validateRunId(runId) } catch (error) { console.error(error.message); return 3 }
  const runDir = resolve(evidenceRoot, runId)
  const insideRoot = relative(evidenceRoot, runDir)
  if (insideRoot === '' || insideRoot.startsWith('..') || isAbsolute(insideRoot)) {
    console.error(`The run id ${JSON.stringify(runId)} resolves outside the evidence root ${evidenceRoot}`)
    return 3
  }
  if (existsSync(runDir)) { console.error(`Evidence directory already exists (reruns need a new --run-id): ${runDir}`); return 3 }
  mkdirSync(runDir, { recursive: true, mode: 0o700 })
  const startedAt = new Date().toISOString()
  const manifestText = readFileSync(manifestPath, 'utf8')
  // Built under the repository's gitignored .artifacts/ so the bundled CLI resolves the repo's
  // node_modules (external @deepseek-ai/* packages are not bundled).
  const artifactsRoot = join(REPO_ROOT, '.artifacts')
  mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 })
  const toolsRoot = mkdtempSync(join(artifactsRoot, 'c2-tools-'))
  let exitCode = 3
  const results = []
  try {
    const needsTools = rows.some(row => /DSH_ACCEPTANCE_(?:CLI|BIN_DIR)/.test(`${row.command ?? ''}\n${row.cleanup ?? ''}`))
    let tools = { ok: false, error: 'the acceptance tools were not built', cli: '', bin: '' }
    if (needsTools) {
      tools = buildAcceptanceTools(toolsRoot)
      if (!tools.ok) { console.error(`Cannot build the acceptance tools: ${tools.error}`); return 3 }
    }
    const passThrough = Object.fromEntries(Object.entries(process.env).filter(([name, value]) => value !== undefined && (name.startsWith('DSH_C2_') || name.startsWith('DSH_ACCEPTANCE_') || name === 'DOCKER_HOST')))
    const env = {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '', LANG: process.env.LANG ?? 'C.UTF-8',
      LC_ALL: process.env.LC_ALL ?? 'C.UTF-8', TMPDIR: process.env.TMPDIR ?? tmpdir(), // NOSONAR(S5443): passed as TMPDIR only; every row creates its own private mkdtemp directory
      ...passThrough, __manifest: manifest,
    }
    for (const row of rows) {
      const result = await runRow({ row, runDir, repoRoot: REPO_ROOT, tools, env })
      results.push(result)
      console.error(`[run-c2] ${row.id}: ${result.status}${result.reason ? ` (${result.reason})` : ''}`)
      if (result.status === 'FAIL' && !options.keepGoing) break
    }
    const failed = results.some(result => result.status === 'FAIL')
    const blocked = results.some(result => result.status === 'BLOCKED')
    exitCode = failed ? 1 : blocked ? 2 : 0
    const summary = {
      runId, manifest: manifestPath, manifestSha256: sha256(manifestText), specification: manifest.specification ?? null,
      startedAt, finishedAt: new Date().toISOString(), exitCode,
      rows: results.map(result => ({ ac: result.ac, status: result.status, reason: result.reason ?? null })),
      fingerprint: hostFingerprint(manifest, env),
    }
    writeFileSync(join(runDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, { mode: 0o600 })
    // Raw evidence is immutable after the run: files 0400, directories 0500 (the owner can still
    // chmod them back). A rerun always uses a new run-id.
    if (!options.mutableEvidence) makeEvidenceReadOnly(runDir)
    return exitCode
  } finally {
    rmSync(toolsRoot, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === SCRIPT_PATH) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code }).catch(error => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 3
  })
}
