/**
 * The operator command behind the deployment's `bin` (the owner's decision on §8.1 row 4: a host CLI with `--dry-run`, not
 * a panel view). It is operator surface, not a Session tool: nothing here registers a tool or a route, and the command is
 * run by the host's owner at a shell.
 *
 * It validates the configuration with the writer's own loader and then prints, through the same validation path the writer
 * uses, what a bind would do. Without `--write` nothing is written: `--dry-run` is the default, because the operator asked to
 * see what would happen. With `--write` it is exactly the write the `agent/created` listener would make.
 *
 *   session-bindings check --config-root <dir> [--config <file>] [--session <id>] [--cwd <dir>] [--json] [--write]
 *
 * Without `--session` the CLI reports the configuration alone and touches no file. With it, `--cwd` defaults to the mark's
 * root. Exit status: 0 when the configuration is valid and the attempt would succeed, 1 when the configuration is invalid or
 * the attempt would be refused, 2 for a usage error.
 */
import { readFileSync, realpathSync } from 'node:fs'
import { createSessionBindingsWriter, describeSettings, loadSessionBindings } from './index.ts'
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
  return { argv, configRoot: process.env.HOME ?? '/', uid: typeof process.getuid === 'function' ? process.getuid() : -1, now: () => Date.now(),
    fs: nodeBindingFs, readConfig: (path: string) => readFileSync(path, 'utf8'), out: (text: string) => process.stdout.write(text),
    err: (text: string) => process.stderr.write(text) }
}

/** The flags the command knows, and whether each takes a value. `--dry-run` is accepted and is what omitting `--write` means. */
const FLAGS: Readonly<Record<string, 'value' | 'switch'>> = { '--config-root': 'value', '--config': 'value', '--session': 'value',
  '--cwd': 'value', '--json': 'switch', '--write': 'switch', '--dry-run': 'switch' }

/** A usage error: no configuration is read and no file is touched. */
class UsageError extends Error {}

const USAGE = 'usage: session-bindings check --config-root <dir> [--config <file>] [--session <id>] [--cwd <dir>] [--json] [--write]\n'

/** Parse the command line; an unknown flag, a missing value or a stray argument is a usage error (exit 2). */
function parse(argv: readonly string[]): Map<string, string | true> {
  if (argv[0] !== 'check') throw new UsageError(`expected the "check" command, got ${argv[0] ?? 'nothing'}`)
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
  if (flags.has('--write') && flags.has('--dry-run')) throw new UsageError('--write and --dry-run are exclusive')
  return flags
}

/**
 * Run the operator command and return its exit status. It never throws: a configuration error is reported as the sentence
 * the deployment reports at boot, and is exit 1.
 */
export function runOperator(io: OperatorIo): number {
  let flags: Map<string, string | true>
  try { flags = parse(io.argv) } catch (error) {
    io.err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`)
    return 2
  }
  // The root is resolved exactly as the writer's loader resolves it, so a symlinked home does not change what "inside" means.
  const configRoot = canonical(value(flags, '--config-root') ?? io.configRoot)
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
    const outcome: BindingOutcome = { kind: 'refused', reason: 'not_an_orchestrator', sessionId: session }
    io.out(flags.has('--json') ? `${JSON.stringify({ config: boot, outcome })}\n` : `${boot}: refused ${outcome.reason}\n`)
    return 1
  }
  const header: BindingHeader = { sessionId: session, cwd: value(flags, '--cwd') ?? loaded.mark.root, agentPreset: loaded.mark.preset }
  // The same writer the `agent/created` listener builds, over the operator's own clock and file system calls.
  const writer = createSessionBindingsWriter({ config: loaded, configRoot, uid: io.uid, now: io.now })
  const dryRun = !flags.has('--write')
  const outcome: PreparedWrite & { readonly sessionId?: string } | BindingOutcome =
    dryRun ? writer.dryRun(header) : writer.bind(header, { fs: io.fs })
  io.out(flags.has('--json') ? `${JSON.stringify({ config: boot, dryRun, outcome })}\n` : `${dryRun ? 'dry run: ' : ''}${describeOutcome(boot, outcome)}\n`)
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

/** One human-readable line for an outcome, naming only the static reason and the entry's own fields. */
function describeOutcome(boot: string, outcome: { kind: string; reason?: string; sessionId?: string; text?: string; entry?: unknown }): string {
  switch (outcome.kind) {
    case 'refuse': return `${boot}: refused ${outcome.reason}${outcome.sessionId ? ` (session ${outcome.sessionId})` : ''}`
    case 'noop': case 'idempotent': return `${boot}: the identical entry is already present; nothing to write`
    case 'written': return `${boot}: entry written for session ${outcome.sessionId}`
    default: return `${boot}: nothing written; it would append\n${JSON.stringify(outcome.entry, null, 2)}`
  }
}

/** The canonical form of a configured directory; one that cannot be resolved is left for the loader to refuse. */
function canonical(directory: string): string {
  try { return realpathSync(directory) } catch { return directory }
}

function value(flags: ReadonlyMap<string, string | true>, name: string): string | undefined {
  const found = flags.get(name)
  return typeof found === 'string' ? found : undefined
}
