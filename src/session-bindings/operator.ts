/**
 * The operator command behind the deployment's `bin` (the owner's decision on §8.1 row 4: a host CLI with `--dry-run`, not
 * a panel view). It is operator surface, not a Session tool: nothing here registers a tool or a route, and the command is
 * run by the host's owner at a shell.
 *
 * It validates the configuration with the writer's own loader and then prints, through the same validation path the writer
 * uses, what a bind would do. It cannot write: a command line has no Session header, and identity comes from the host's own
 * header (§1.2), so editing the file on the host is the write path (§8.4). `--write` is a usage error.
 *
 *   session-bindings check --config-root <dir> [--config <file>] [--session <id>] [--cwd <dir>] [--json]
 *
 * Without `--session` the CLI reports the configuration alone and touches no file. With it, `--session`/`--cwd` simulate a
 * Session header (the mark's preset at `--cwd`, which defaults to the mark's root) and the output labels it as a simulation.
 * Exit status: 0 when the configuration is valid and the simulated attempt would succeed, 1 when the configuration is invalid
 * or the attempt would be refused, 2 for a usage error.
 */
import { readFileSync } from 'node:fs'
import { canonicalRoot, createSessionBindingsWriter, defaultConfigRoot, describeSettings, loadSessionBindings } from './index.ts'
import type { BindingFs, PreparedWrite } from './file.ts'
import type { BindingOutcome } from './reasons.ts'
import { nodeBindingFs } from './node-fs.ts'
import type { BindingHeader } from './resolve.ts'

/** Everything the command reads: the command line and the host's process context, injected so a test needs no shell. */
export interface OperatorIo {
  readonly argv: readonly string[]
  /** Defaults to the process's `HOME`; `--config-root` overrides it. */
  readonly configRoot: string
  readonly uid: number
  readonly now: () => number
  readonly fs: BindingFs
  readonly readConfig: (path: string) => string
  readonly out: (text: string) => void
  readonly err: (text: string) => void
}

/** The production context: the process's own home, uid, clock and file system calls. */
export function operatorIo(argv: readonly string[]): OperatorIo {
  return { argv, configRoot: defaultConfigRoot(), uid: typeof process.getuid === 'function' ? process.getuid() : -1, now: () => Date.now(),
    fs: nodeBindingFs, readConfig: (path: string) => readFileSync(path, 'utf8'), out: (text: string) => process.stdout.write(text),
    err: (text: string) => process.stderr.write(text) }
}

/** The flags the command knows, and whether each takes a value. `--dry-run` is the only mode there is; it is accepted for clarity. */
const FLAGS: Readonly<Record<string, 'value' | 'switch'>> = { '--config-root': 'value', '--config': 'value', '--session': 'value',
  '--cwd': 'value', '--json': 'switch', '--dry-run': 'switch' }

/** A usage error: no configuration is read and no file is touched. */
class UsageError extends Error {}

const USAGE = `usage: session-bindings check --config-root <dir> [--config <file>] [--session <id>] [--cwd <dir>] [--json]\n`

/** Parse the command line; an unknown flag, a missing value or a stray argument is a usage error (exit 2). */
function parse(argv: readonly string[]): Map<string, string | true> {
  if (argv[0] !== 'check') throw new UsageError(`expected the "check" command, got ${argv[0] ?? 'nothing'}`)
  // `--write` was removed on review: a command line has no Session header, and identity comes from the host's own header (§1.2).
  if (argv.includes('--write')) throw new UsageError('--write was removed: the CLI reports what a bind would do and never writes; edit the file to write (design §8.4)')
  const flags = new Map<string, string | true>()
  for (let at = 1; at < argv.length; at++) {
    const arg = argv[at]!
    const kind = FLAGS[arg]
    if (kind === undefined) throw new UsageError(arg.startsWith('--') ? `unknown flag ${arg}` : `unexpected argument ${arg}`)
    if (kind === 'switch') { flags.set(arg, true); continue }
    const value = argv[at + 1]
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} requires a value`)
    flags.set(arg, value)
    at++
  }
  if (typeof flags.get('--config') === 'string' && typeof flags.get('--config-root') !== 'string')
    throw new UsageError('--config names the deployment file and needs --config-root')
  if (typeof flags.get('--config') !== 'string' && typeof flags.get('--config-root') !== 'string')
    throw new UsageError('--config-root (or --config with --config-root) is required')
  return flags
}

/**
 * Run the operator command and return its exit status. It never throws: a configuration error is reported as the sentence
 * the deployment reports at boot, and is exit 1.
 *
 * The command reports; it never writes. `--session` (with an optional `--cwd`) *simulates* a Session header so the operator
 * can see what the writer would decide for it, and the output says so. A real write needs the host's own header, which a
 * command line does not have (§1.2), and the write path stays the operator editing the file (§8.4).
 */
export function runOperator(io: OperatorIo): number {
  let flags: Map<string, string | true>
  try { flags = parse(io.argv) } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`)
    return 2
  }
  const configRoot = canonicalRoot(value(flags, '--config-root') ?? io.configRoot)
  const configFile = value(flags, '--config')
  let block: unknown
  if (configFile !== undefined) {
    try { block = blockOf(io.readConfig(configFile)) } catch (error) {
      io.err(`session bindings: cannot use ${configFile}: ${error instanceof Error ? error.message : String(error)}\n`)
      return 1
    }
  }
  let loaded
  try { loaded = loadSessionBindings(block, { configRoot, now: io.now() }) } catch (error) {
    // The deployment reports the same sentence once at boot and does not start the writer (§1.4, §7 row 25).
    io.err(`${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  }
  const boot = describeSettings(loaded)
  const session = value(flags, '--session')
  if (session === undefined) {
    io.out(flags.has('--json') ? `${JSON.stringify({ config: boot, enabled: loaded.enabled, path: loaded.enabled ? loaded.path : null })}\n` : `${boot}\n`)
    return 0
  }
  if (!loaded.enabled) {
    // A disabled writer is not "some other Session": it is off, and saying `not_an_orchestrator` would misplace the cause.
    const outcome: PreparedWrite & { readonly sessionId?: string } = { kind: 'refuse', reason: 'disabled' }
    io.out(flags.has('--json') ? `${JSON.stringify({ config: boot, simulated: true, outcome })}\n` : `${boot}: the writer is disabled; nothing would be written\n`)
    return 1
  }
  // A simulated header: only the fields resolution reads, labelled as a simulation in the output (§3.1, §8.1 row 4).
  const header: BindingHeader = { sessionId: session, cwd: value(flags, '--cwd') ?? loaded.mark.root, agentPreset: loaded.mark.preset }
  const writer = createSessionBindingsWriter({ config: loaded, configRoot, uid: io.uid, now: io.now })
  const outcome = writer.dryRun(header)
  const override = loaded.override === undefined ? undefined
    : { sessionId: loaded.override.sessionId, replacesPreset: loaded.override.replacesPreset, expiresAt: new Date(loaded.override.expiresAt).toISOString(), used: outcome.override === true }
  io.out(flags.has('--json') ? `${JSON.stringify({ config: boot, simulated: true, override, outcome })}\n` : `${describeOutcome(boot, outcome, override)}\n`)
  return outcome.kind === 'refuse' ? 1 : 0
}

/**
 * The `sessionBindings` block of the operator's file. A deployment file carries its plugins as a `cordis.patch.yml` list, so
 * the JSON form accepts either the block itself or an object naming it as `sessionBindings`.
 */
function blockOf(text: string): unknown {
  const document: unknown = JSON.parse(text)
  if (document !== null && typeof document === 'object' && !Array.isArray(document)) {
    const record = document as Record<string, unknown>
    if ('sessionBindings' in record) return record.sessionBindings
    if ('enabled' in record || 'orchestrator' in record) return record
  }
  throw new Error('expected an object with a sessionBindings block')
}

/** One human-readable report for a simulated outcome, naming only the static reason and the entry's own fields. */
function describeOutcome(boot: string, outcome: PreparedWrite & { readonly sessionId?: string },
  override: { sessionId: string; replacesPreset: string; expiresAt: string; used: boolean } | undefined): string {
  const lines = [boot, `simulated header: session ${outcome.sessionId ?? '-'}${override ? ` (override ${override.used ? 'applies' : 'does not apply'}; expires ${override.expiresAt})` : ''}`]
  switch (outcome.kind) {
    case 'refuse':
      lines.push(outcome.reason === 'notRegularFile'
        ? 'refused notRegularFile: the file or one of its parent directories does not exist yet; a bind would create the parents 0700'
        : `would be refused ${outcome.reason}`)
      break
    case 'noop': lines.push('the identical entry is already present; a bind would write nothing'); break
    default: lines.push(`nothing written; it would append\n${JSON.stringify(outcome.entry, null, 2)}`)
      if (outcome.missingParent !== undefined) lines.push('note: the file\'s parent directories do not exist yet; a bind would create them 0700')
  }
  return lines.join('\n')
}

function value(flags: ReadonlyMap<string, string | true>, name: string): string | undefined {
  const found = flags.get(name)
  return typeof found === 'string' ? found : undefined
}
