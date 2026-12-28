/**
 * The process log DSH never writes for a plugin (#319).
 *
 * DSH's `ctx.logger` is a fan-out with no console sink: `LoggerService` ships one exporter that keeps the newest
 * records in memory (`@deepseek-ai/cordis`, its constructor), the launcher's own exporter keeps this process's warnings
 * and errors only until the startup audit ends (`@deepseek-ai/dsh-app-boot`, the diagnostics exporter in `boot()`), and
 * nothing else subscribes. A plugin's `ctx.logger.info('…')`, or even `ctx.logger.warn('…')` after startup, is
 * therefore recorded and then dropped — which is why the service log held none of the notices dsh-superagent records
 * (#311/#317 stale-base guard, #300 watermark, sandbox `report()`). Process output — `dsh web: …`, activation failures,
 * DSH's own `console.warn` lines — does reach stdout/stderr, where the service collects its log.
 *
 * This module is that sink: one exporter on the plugin's logger writes every record of this plugin's subsystem to the
 * process log, one line per record, prefixed with its level. It is deliberately the only second sink in the plugin —
 * every notice keeps calling `ctx.logger`, and nothing else in dsh-superagent writes the process log.
 *
 * Registering proves itself: the self-check record must be written by this exporter, and DSH's memory exporter must
 * hold it as the newest record, or the sink writes `LOG_SINK_UNPROVEN` instead of leaving an operator to read silence
 * as success. `tests/log-sink.spec.ts` runs the same path through DSH's own `LoggerService` under `pnpm check`, so a
 * change in DSH that drops plugin records fails the build.
 *
 * The exporter lives exactly as long as the plugin's activation, with no disposer to remember: `ctx.logger` is one
 * service per process and `logger.exporter()` registers under the effect of the Fiber that calls it — in `apply`, that
 * is the plugin's own Fiber — so DSH removes the exporter when that Fiber disposes or restarts. A restart therefore
 * never accumulates a second exporter, and a record is written once (a test drives DSH's own `Fiber.restart()`).
 */
import type { Context, Exporter, LoggerService, Message } from '@deepseek-ai/cordis'

/** The subsystem every `ctx.logger` call of this plugin, and of its Sources, names: the name this exporter serves. */
export const LOG_SUBSYSTEM = 'dsh-superagent'
/** The startup self-check: its presence tells "nothing to warn about" from "warnings go nowhere". */
export const LOG_SINK_SELFTEST = `${LOG_SUBSYSTEM}: log sink active, ctx.logger output reaches the process log; this line proves it`
/** Recorded instead of the self-check when the sink cannot prove it wrote the record. */
export const LOG_SINK_UNPROVEN = `${LOG_SUBSYSTEM}: log sink unproven: ctx.logger output did not reach the process log, so the `
  + 'notices this process records are silent; report this against the running DSH'

/** Formats one record the way `Logger.format` does; DSH supplies its implementation when the context's logger carries it. */
type Format = (exporter: unknown, message: Message) => string

/** Write one record as one line: its level first, then the formatted message, for a log read with `grep` line by line. */
export function logLine(message: Message, format: Format): string {
  return `${message.type} ${format({}, message)}`
}

/**
 * A formatter that renders the printf-style arguments of a record without DSH's logger facade. It covers what plugin
 * messages use — `%s`, `%d`/`%i`/`%f`, `%j`, `%o`/`%O` and escaped `%%` — and appends further arguments as a terminal does.
 */
export function fallbackFormat(_exporter: unknown, message: Message): string {
  const args = message.args.slice()
  if (!args.length) return ''
  if (args[0] instanceof Error) { args.unshift('%s'); args[1] = (args[1] as Error).stack ?? (args[1] as Error).message }
  else if (typeof args[0] !== 'string') args.unshift('%o')
  let text = String(args.shift() ?? '')
  text = text.replace(/%([a-zA-Z%])/g, (match, kind: string) => {
    if (match === '%%') return '%'
    if (!args.length) return match
    const value = args.shift()
    switch (kind) {
      case 's': return typeof value === 'object' && value !== null ? inspect(value) : String(value)
      case 'd': case 'i': return String(Math.trunc(Number(value)))
      case 'f': return String(Number(value))
      case 'j': try { return JSON.stringify(value) } catch { return '[Circular]' }
      case 'o': case 'O': return inspect(value)
      default: return match
    }
  })
  for (const value of args) text += ` ${typeof value === 'string' ? value : inspect(value)}`
  return text
}

const inspect = (value: unknown): string => {
  try { return value instanceof Error ? value.stack ?? value.message : String(value) }
  catch { return '[unprintable]' }
}

/** What DSH's logger facade renders with, read from the facade this context's logger creates, else {@link fallbackFormat}. */
function formatterOf(logger: LoggerService, name: string): Format {
  try {
    // A facade instance inherits `format` from the Logger class DSH built it with: the same formatter DSH's own
    // exporters (its terminal surfaces and the startup audit) use, so the process log reads like those lines.
    const facade = (logger as unknown as (name: string) => unknown)(name) as { format?: unknown }
    const format = Object.getPrototypeOf(facade)?.format as Format | undefined
    if (typeof format === 'function') return format
  } catch { /* a logger without facades: fall back */ }
  return fallbackFormat
}

/**
 * The production writer: one write, one record, ending in the terminator that makes it one line of the process log.
 * `logLine` stays pure and terminator-free; DSH's own process output is written with its newline, so a sink record
 * without one would be glued onto the line before or after it (`…this line proves itwarn dsh-superagent …`, #325).
 * No other flow control is written: `process.stdout` in a DSH profile is a terminal or a file the launcher opened.
 */
function writeRecord(line: string): void {
  process.stdout.write(`${line}\n`)
}

/**
 * Register the plugin's process-log exporter and prove it with the startup self-check line.
 * @param ctx the plugin context, whose `ctx.logger` is DSH's `LoggerService`.
 * @param write receives each finished record **without** its terminator and owns ending it as one line: `writeRecord`
 *   (`process.stdout.write` with the `\n`) in production, a collector in a test.
 * @returns a disposer that removes the exporter, and `ready`, which settles once the self-check has been written.
 */
export function installLogSink(ctx: Context, write: (line: string) => void = writeRecord): { dispose(): void; ready: Promise<void> } {
  const logger = ctx.logger as unknown as LoggerService
  const format = formatterOf(logger, LOG_SUBSYSTEM)
  /** The self-check record this exporter handled, and whether its write returned: together, the proof it arrived. */
  let selftest = false
  let delivered = false
  // `levels.default: 3` admits every severity. An exporter-own `name` (DSH's display label) must be absent: DSH then
  // admits records whose name equals it, which is DSH's condition for its built-in exporters — not for this sink.
  const exporter = logger.exporter({ levels: { default: 3 }, export: message => {
    // An exporter that throws is removed from DSH's fan-out mid-dispatch, so a failed write is caught and reported.
    try {
      write(logLine(message, format))
      if (message.args[1] === LOG_SINK_SELFTEST) { selftest = true; delivered = true }
    } catch { /* the self-check below states that no line of this record arrived */ }
  } } as Exporter)
  // The plugin's own logger: the same subsystem the `dsh-superagent` plugin entry's context names, so every record
  // this sink writes is one an operator would have read had DSH written a process log.
  const caller = (logger as unknown as (name: string) => Record<'info', (format: string, ...args: unknown[]) => void>)(LOG_SUBSYSTEM)
  // Written in the same turn as the exporter was registered, so nothing can evict DSH's buffer entry before it is read.
  try { caller.info('%s', LOG_SINK_SELFTEST) } catch { /* recorded as unproven below */ }
  const ready = Promise.resolve().then(() => {
    // Read now, not in the exporter: only after the call above has returned has the write run to its end.
    const recorded = logger.buffer?.at(-1)
    const retained = String(recorded?.args[0]) === '%s' && recorded?.args[1] === LOG_SINK_SELFTEST
    // A logger without DSH's memory exporter cannot hold the record: that is unproven, not a crash of this plugin.
    if (!logger.buffer || !selftest || !delivered || !retained) {
      // Written straight out: the sink itself is what failed, so it cannot be the one that reports it.
      try { write(`error ${LOG_SINK_UNPROVEN}`) } catch { /* no destination at all */ }
    }
  })
  // DSH registers the exporter with an effect of its own, which removes it when this Fiber is disposed; `dispose`
  // also removes it at once, for a caller that wants that, and is safe to call after the Fiber already removed it.
  return { ready, dispose: () => { try { exporter() } catch { /* removed with its fiber already */ } } }
}
