/**
 * #319: DSH's `ctx.logger` writes no process log, so every notice this plugin recorded was silent in the service log.
 * The sink is exercised against DSH's own `LoggerService`, never a stand-in, and the assertion is the operator's: the
 * startup self-check line and the notices an operator must act on appear in what the process writes.
 */
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LOG_SINK_SELFTEST, LOG_SINK_UNPROVEN, LOG_SUBSYSTEM, fallbackFormat, installLogSink, logLine } from '../src/infra/log-sink.ts'

/** A root context whose logger is DSH's service, as a DSH profile provides it. */
const root = (): Context => new Context()
/** The plugin's own logger — the one named as the plugin entry is — which is what `src/index.ts` is handed. */
const named = ({ logger }: Context) => (logger as unknown as (name: string) => Context['logger'])('dsh-superagent')
/** DSH's plugin activation, typed loosely: the spec loads a minimal plugin object, not the plugin entry. */
const activate = (ctx: Context) => ctx.plugin as unknown as (plugin: object, config: object) => PromiseLike<{ restart(): Promise<unknown> }>
const guardNotice = 'dsh-superagent: the stale-base guard is inactive because neither executor.baseClone nor executor.baseCloneTemplate is set.'
const watermarkFailure = 'dsh-superagent sandbox: could not publish the authorization watermark at 5: boom'

describe('the plugin log sink', () => {
  it('writes plugin records to the process log and proves it with one startup self-check line', async () => {
    const ctx = root()
    const lines: string[] = []
    const sink = installLogSink(ctx as never, line => lines.push(line))
    await sink.ready
    expect(lines).toEqual([`info ${LOG_SINK_SELFTEST}`])
    expect(LOG_SUBSYSTEM).toBe('dsh-superagent')
    // Every notice the plugin records afterwards reaches the same log, with its level in front.
    const log = named(ctx)
    log.warn('%s', guardNotice)
    log.info('%s', 'a detail')
    log.error('%s', watermarkFailure)
    expect(lines.slice(1)).toEqual([`warn ${guardNotice}`, 'info a detail', `error ${watermarkFailure}`])
    await ctx.fiber.dispose()
  })

  it('drops nothing: the same notice DSH keeps in memory is the one the log receives', async () => {
    const ctx = root()
    const lines: string[] = []
    const sink = installLogSink(ctx as never, line => lines.push(line))
    await sink.ready
    named(ctx).warn('%s', guardNotice)
    // DSH's memory exporter is the last word on what was recorded; the process log carries exactly that record.
    expect(ctx.logger.buffer.at(-1)?.type).toBe('warn')
    expect(lines.at(-1)).toBe(`warn ${guardNotice}`)
    await ctx.fiber.dispose()
  })

  it('stops writing when the sink is removed, which is the state the service log was in before it', async () => {
    const ctx = root()
    const log = named(ctx)
    // Without a sink DSH records the notice in memory and writes nothing to the process log.
    log.warn('%s', guardNotice)
    expect(ctx.logger.buffer.at(-1)?.args).toEqual(['%s', guardNotice])
    const lines: string[] = []
    const sink = installLogSink(ctx as never, line => lines.push(line))
    await sink.ready
    const written = lines.length
    log.warn('%s', guardNotice)
    expect(lines).toHaveLength(written + 1)
    sink.dispose()
    log.warn('%s', 'recorded after the sink was removed')
    expect(lines).toHaveLength(written + 1)
    await ctx.fiber.dispose()
  })

  it('writes one newline-terminated record per call to process.stdout, the consumer the service log reads (#325)', async () => {
    // The collector shape above is the seam; `process.stdout` is what the log file receives. Without a `write` argument
    // the sink writes there itself, so this reads exactly what an operator's `grep` would.
    const written = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const ctx = root()
      const sink = installLogSink(ctx as never)
      await sink.ready
      const log = named(ctx)
      log.warn('%s', guardNotice)
      log.info('%s', watermarkFailure)
      const chunks = written.mock.calls.map(call => String(call[0]))
      expect(chunks).toEqual([`info ${LOG_SINK_SELFTEST}\n`, `warn ${guardNotice}\n`, `info ${watermarkFailure}\n`])
      sink.dispose()
      await ctx.fiber.dispose()
    } finally { written.mockRestore() }
  })

  it('terminates the unproven record too, so the next process line is not glued to it (#325)', async () => {
    const written = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      const ctx = root()
      // A logger without the memory exporter cannot prove the self-check: the sink writes its own failure record.
      delete (ctx.logger as unknown as { buffer?: unknown }).buffer
      const sink = installLogSink(ctx as never)
      await sink.ready
      // With no buffer to read the record back from, the sink does not reach its exporter here: the one line it writes
      // is the unproven report, and it carries the terminator like every other record.
      expect(written.mock.calls.map(call => String(call[0]))).toEqual([`error ${LOG_SINK_UNPROVEN}\n`])
      sink.dispose()
      await ctx.fiber.dispose()
    } finally { written.mockRestore() }
  })

  it('reports a write that failed as unproven, in the log it could not write through', async () => {
    const ctx = root()
    // A writer that fails on the self-check, as a closed stdout does: the line reached no log, and the sink says so.
    const lines: string[] = []
    const sink = installLogSink(ctx as never, line => {
      if (line.includes(LOG_SINK_SELFTEST)) throw new Error('stdout is closed')
      lines.push(line)
    })
    await sink.ready
    expect(lines).toEqual([`error ${LOG_SINK_UNPROVEN}`])
    // The record itself did reach DSH; it is the process log that did not receive it, which is what is reported.
    expect(ctx.logger.buffer.at(-1)?.args).toEqual(['%s', LOG_SINK_SELFTEST])
    sink.dispose()
    await ctx.fiber.dispose()
  })

  it('reports an unproven sink when the logger has no memory exporter, instead of failing to start', async () => {
    const ctx = root()
    const lines: string[] = []
    // A logger without DSH's memory buffer: there is nothing to prove the record against, so the sink says so.
    delete (ctx.logger as unknown as { buffer?: unknown }).buffer
    const sink = installLogSink(ctx as never, line => { if (line.startsWith('error ')) lines.push(line) })
    await expect(sink.ready).resolves.toBeUndefined()
    expect(lines).toEqual([`error ${LOG_SINK_UNPROVEN}`])
    sink.dispose()
    await ctx.fiber.dispose()
  })

  it('writes one line per record across a plugin restart, which re-applies the sink on the same logger', async () => {
    // DSH's own restart path for a plugin: its Fiber is disposed and `apply` runs again on a new context over the same
    // logger service. The first sink's exporter must be gone with that Fiber, or every record would be written twice.
    const ctx = root()
    const lines: string[] = []
    // A plugin in the shape of the entry: `apply` registers the sink, which returns before its self-check settles.
    const plugin = { name: 'dsh-superagent', inject: [] as string[], apply: (pluginCtx: Context) => {
      installLogSink(pluginCtx, line => lines.push(line))
      return Promise.resolve()
    } }
    const fiber = await activate(ctx)(plugin, {})
    await fiber.restart()
    lines.length = 0
    named(ctx).warn('%s', guardNotice)
    expect(lines).toEqual([`warn ${guardNotice}`])
    await ctx.fiber.dispose()
  })

  it('removes its exporter with the Fiber that registered it, so a restarted plugin writes no second line', async () => {
    const first = root()
    const lines: string[] = []
    installLogSink(first as never, line => lines.push(`first:${line}`))
    await first.fiber.dispose()
    // DSH registered the exporter under the context's effect: disposing that context removed it.
    expect(first.logger.exporters.size).toBe(1)
    // A second context's sink writes each record once; the disposed one never sees it.
    const second = root()
    const sink = installLogSink(second as never, line => lines.push(line))
    await sink.ready
    const written = lines.filter(line => !line.startsWith('first:')).length
    named(second).warn('%s', guardNotice)
    expect(lines.filter(line => line === `warn ${guardNotice}`)).toHaveLength(1)
    expect(lines.filter(line => !line.startsWith('first:'))).toHaveLength(written + 1)
    sink.dispose()
    await second.fiber.dispose()
  })

  it('never breaks the reporter when writing throws', async () => {
    const ctx = root()
    const sink = installLogSink(ctx as never, () => { throw new Error('stdout is gone') })
    await expect(sink.ready).resolves.toBeUndefined()
    expect(() => named(ctx).warn('%s', guardNotice)).not.toThrow()
    sink.dispose()
    await ctx.fiber.dispose()
  })

  it('renders the messages the plugin records, with or without DSH\'s facade formatter', () => {
    const message = (type: 'info' | 'warn' | 'error', args: unknown[]) => ({ sn: 1, ts: 0, name: LOG_SUBSYSTEM, type, level: 0, args })
    // Every notice uses `ctx.logger.warn('%s', text)`; DSH's `Logger.format` renders it.
    expect(logLine(message('warn', ['%s', 'two words: kept']), fallbackFormat)).toBe('warn two words: kept')
    // A literal message keeps its `%s`; a record that carries an Error renders its stack, as DSH's formatter does.
    expect(logLine(message('error', ['a literal %s notice']), fallbackFormat)).toBe('error a literal %s notice')
    expect(logLine(message('warn', [new Error('boom')]), fallbackFormat)).toContain('at ')
    expect(logLine(message('info', ['%d of %j', 3, { a: 1 }]), fallbackFormat)).toBe('info 3 of {"a":1}')
    // An empty record renders as nothing, not as a lone `%o`.
    expect(fallbackFormat({}, message('info', []))).toBe('')
  })
})
