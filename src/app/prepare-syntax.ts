/**
 * The save-time check of `executor.prepare`: the script the Executor runs before a Ticket's workspace exists must parse
 * (#345), so an operator who saved a broken script learns it from the save instead of from every later Ticket failing
 * inside the preparation, which reads as a workspace problem rather than as the script it is.
 *
 * This is a syntax check, not a sandbox. Nothing in the script runs: `sh -n` reads it and reports what its parser rejects,
 * and every other effect of the text — a command it would run, a path it would write — is left for the Ticket that runs it.
 *
 * The shell is `sh` with the host's `PATH`, and that is the shell the Executor itself uses: its host-mode preparation runs
 * `sh -c <prepare>` through the same subprocess service (`DshExecutor.prepareDirectory`), so a script this check admits is one
 * that preparation can parse. `sh -n` therefore checks the executor's own shell and not some other login shell: a script only
 * the Worker's shell accepts is one the preparation rejects anyway, and telling the operator so at save time is the point.
 *
 * The value goes to the child as data — argv names the program and its flags, and the script arrives on stdin — never
 * interpolated into a command line. The child is bounded by a deadline and a captured stderr, and the only environment it
 * gets is a `PATH` without the deployment's worker shims, so it cannot pick up a `sh` the deployment shims in place.
 */
import { tmpdir } from 'node:os'
import type { SubprocessOutputReader, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { LIMITS } from '../limits.ts'
import { UserError } from '../core/errors.ts'

/** How long a syntax check may take. A parser on a bounded script is instant; a deadline keeps a pathological one from holding a save. */
export const PREPARE_SYNTAX_TIMEOUT_MS = 5_000
/** How much of the parser's stderr a refusal quotes: enough for the line and the reason, never an unbounded read. */
const STDERR_MAX_BYTES = 4_096

/** `path` without the deployment's worker shim directory (`<stateDir>/worker-bin`), which is what `applyEnvironment` prepends. */
const withoutShims = (path: string): string => path.split(':').filter(entry => !/(^|\/)worker-bin\/?$/.test(entry)).join(':')

/**
 * The parse failure `sh -n` reports for `script`, or `undefined` when it parses. The script is handed to the parser on stdin,
 * so nothing is written to disk; the child gets an empty environment, and runs with the host's temporary directory as its
 * (unused) working directory.
 * @param timeoutMs - how long the parser may take before the check refuses; the save uses the default.
 * @throws Error when the parser could not be run at all, which is not a verdict on the script and is never turned into a refusal.
 */
export async function prepareParseFailure(subprocess: SubprocessRuntime, script: string, signal?: AbortSignal,
  timeoutMs: number = PREPARE_SYNTAX_TIMEOUT_MS): Promise<string | undefined> {
  const deadline = AbortSignal.timeout(timeoutMs)
  const handle = subprocess.spawn({ argv: ['sh', '-n'], cwd: tmpdir(), graceMs: 2_000,
    signal: signal === undefined ? deadline : AbortSignal.any([signal, deadline]),
    // The host's PATH without the worker shims, so `sh` resolves as the executor's own preparation resolves it.
    env: { PATH: withoutShims(process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin') },
    stdio: { stdin: { data: script }, stdout: { maxBytes: STDERR_MAX_BYTES }, stderr: { maxBytes: STDERR_MAX_BYTES } } })
  const { exitCode } = await handle.done
  // A parser the deadline stopped has produced no verdict, but a save that cannot finish checking must not store the script:
  // the timeout is a refusal, and it is read before the exit status because the terminated child exits with no code at all.
  if (deadline.aborted && !signal?.aborted) return `the syntax check did not finish within ${timeoutMs / 1000} seconds`
  if (exitCode === 0) return undefined
  const read = (reader: SubprocessOutputReader | undefined): string => reader?.readFrom(0).text ?? ''
  const reported = read(handle.collected.stderr).trim() || read(handle.collected.stdout).trim()
  // `sh` exits 2 for a syntax error; anything else is the parser not running as expected, which is not a verdict.
  if (exitCode !== 2) throw new Error(`sh -n exited with ${exitCode === null ? 'no code' : exitCode}: ${reported || 'no output'}`)
  // A parser that reports nothing has given no reason to refuse: the script is admitted as it was before the check existed.
  return reported ? `sh rejects it: ${reported}` : undefined
}

/**
 * Refuse the `executor` block when its `prepare` does not parse, before anything is stored.
 * A value that already failed this save's schema is left to the schema, so one broken field is reported once, by its own rule.
 * @throws UserError (`prepareSyntax`) with the parser's message.
 */
export async function checkPrepareSyntax(subprocess: SubprocessRuntime, value: unknown, signal?: AbortSignal): Promise<void> {
  if (!value || typeof value !== 'object' || !('prepare' in value)) return
  const prepare = (value as { prepare?: unknown }).prepare
  if (typeof prepare !== 'string' || prepare.trim() === '' || prepare.length > LIMITS.prepareCommand) return
  const failure = await prepareParseFailure(subprocess, prepare, signal)
  if (failure !== undefined) throw new UserError('prepareSyntax', { error: failure })
}
