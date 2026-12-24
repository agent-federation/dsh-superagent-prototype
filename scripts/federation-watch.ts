#!/usr/bin/env node
/** @module federation-watch */
/**
 * The operator's federation watcher (#181, slice 3 of the #171 decision; 018 section 6).
 *
 * A reader, not an actor. It derives freshness, trust status and an alert from the accepted pin and the state store, appends one line per evaluation
 * to `federation-watch.jsonl`, and prints that line. It never accepts a pin, follows a link, notifies a peer, publishes anything, dispatches a Ticket
 * or changes Policy, and its alerts are statements for a person: "the declaration was not refreshed", never "the publisher is down".
 *
 *   federation-watch.ts (--pin <pin.json> | --pin-dir <dir>) [--now <ISO timestamp>] [--alert-hold <duration>] [--dry-run]
 *
 * - `--pin-dir` names the directory holding `trust.pin.json` and, when there is one, `trust.state.json`; `--pin` names the pin file itself, and
 *   everything else lives beside it.
 * - the log is `federation-watch.jsonl` in that directory: one JSON object per line, a [`WatchRecord`](../src/federation/watch.ts).
 * - `--alert-hold` is the minimum interval before an identical alert is reported again (`6h` by default; `30m`, `90s`, `2h30m`). A transition alert
 *   is de-duplicated per transition, so a new transition is news at once.
 * - `--dry-run` evaluates and prints without appending to the log.
 * - exit 0 when the store was read, 1 when the instance's state is missing or unreadable (the line records the refusal and repairs nothing), 2 for a
 *   bad invocation or an unreadable pin.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { readPin } from '../src/federation/trust.ts'
import { readInstanceState, readState } from '../src/federation/state.ts'
import { ALERT_HOLD_MS, WATCH_LOG_NAME, alertKey, evaluateWatch, unreadableRecord, type WatchRecord } from '../src/federation/watch.ts'
import { storeDirectory, storePaths } from '../src/federation/store.ts'

const USAGE = `usage: federation-watch.ts (--pin <pin.json> | --pin-dir <dir>) [--now <ISO timestamp>] [--alert-hold <duration>] [--dry-run]

exit status: 0 evaluated; 1 the instance state is missing or unreadable (recorded, not repaired); 2 bad invocation or unreadable pin`

/** What one watcher run did: its exit status, the line it printed and appended, and the reason it did neither. */
export interface WatchResult {
  readonly exitCode: 0 | 1 | 2
  /** The line the run printed and appended, absent when the invocation or the pin was refused. */
  readonly line?: WatchRecord & { failure?: string }
  /** `true` when the line was appended to the log (`false` with `--dry-run`). */
  readonly written: boolean
  readonly error?: string
}

/** A positive duration of `s`, `m` and `h` units, optionally repeated (`2h30m`); `undefined` when it is not one. */
export function parseDuration(value: string): number | undefined {
  let total = 0
  let index = 0
  while (index < value.length) {
    const start = index
    while (index < value.length && value[index]! >= '0' && value[index]! <= '9') index += 1
    if (index === start) return undefined
    const amount = Number(value.slice(start, index))
    const unit = value[index]
    if (unit !== 's' && unit !== 'm' && unit !== 'h') return undefined
    total += amount * (unit === 's' ? 1_000 : unit === 'm' ? 60_000 : 3_600_000)
    index += 1
  }
  return total > 0 ? total : undefined
}

/**
 * The alert instants the log already holds, one per (instance, kind, transition), the newest report winning. A line that is not a JSON object, or an
 * alert without its instant, is skipped: the log is evidence, and the watcher does not repair evidence.
 */
export function heldAlerts(lines: readonly string[]): Record<string, string> {
  const held: Record<string, string> = {}
  for (const line of lines) {
    let value: { instanceId?: unknown; transition?: unknown; alert?: { kind?: unknown; at?: unknown } } | null
    try { value = JSON.parse(line) as typeof value } catch { continue }
    const kind = value?.alert?.kind
    const at = value?.alert?.at
    if (typeof kind !== 'string' || typeof at !== 'string' || typeof value?.instanceId !== 'string') continue
    const key = alertKey({ instanceId: value.instanceId, kind: kind as never,
      ...(typeof value.transition === 'string' ? { transition: value.transition } : {}) })
    if (held[key] === undefined || held[key]! < at) held[key] = at
  }
  return held
}

/** The log's recorded lines; a missing log is an empty one. */
const logLines = (path: string): string[] => existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(line => line.trim() !== '') : [] // NOSONAR: operator-supplied federation state path, never Worker/model input.

/** Runs one watcher evaluation and returns what it did; the entry point prints it, so a test can call this without capturing a stream. */
export function runWatch(argv: readonly string[]): WatchResult {
  let values: { pin?: string; pinDir?: string; now?: string; 'alert-hold'?: string; 'dry-run'?: boolean }
  let positionals: string[]
  // `--pin-dir` as the operator wrote it, as `pinDir`: parseArgs names an option exactly as its key is spelt
  try {
    ({ values, positionals } = parseArgs({ args: argv.map(argument => argument === '--pin-dir' ? '--pinDir' : argument), allowPositionals: true,
      options: { pin: { type: 'string' }, pinDir: { type: 'string' }, now: { type: 'string' }, 'alert-hold': { type: 'string' },
        'dry-run': { type: 'boolean' } } }))
  } catch (error) { return { exitCode: 2, written: false, error: `${(error as Error).message}\n${USAGE}` } }
  if (positionals.length > 0) return { exitCode: 2, written: false, error: `unexpected argument ${positionals[0]}\n${USAGE}` }
  const directory = storeDirectory({ ...(values.pin === undefined ? {} : { pin: values.pin }), ...(values.pinDir === undefined ? {} : { pinDir: values.pinDir }) })
  if (directory === undefined) return { exitCode: 2, written: false, error: USAGE }
  const now = values.now === undefined ? Date.now() : Date.parse(values.now)
  if (!Number.isFinite(now)) return { exitCode: 2, written: false, error: 'federation-watch: --now is not a timestamp' }
  const holdMs = values['alert-hold'] === undefined ? ALERT_HOLD_MS : parseDuration(values['alert-hold'])
  if (holdMs === undefined) return { exitCode: 2, written: false, error: 'federation-watch: --alert-hold takes a positive duration such as 30m or 2h30m' }
  const dryRun = values['dry-run'] === true
  const store = storePaths(directory)
  // NOSONAR: directory and paths come from the operator's command line; every document read is untrusted input to a reader below.
  const pinText = existsSync(store.pinPath) ? readFileSync(store.pinPath, 'utf8') : undefined // NOSONAR
  if (pinText === undefined) return { exitCode: 2, written: false, error: `federation-watch: no pin at ${store.pinPath}` }
  const pin = readPin(pinText)
  if (!pin.ok) return { exitCode: 2, written: false, error: `federation-watch: unreadable pin: ${pin.failure}: ${pin.detail}` }
  const stateText = existsSync(store.statePath) ? readFileSync(store.statePath, 'utf8') : undefined // NOSONAR: operator path
  const stateRead = readState(stateText)
  const found = stateRead.ok ? readInstanceState(stateRead.state, pin.pin.instanceId) : undefined
  const logPath = join(directory, WATCH_LOG_NAME)
  const line = stateRead.ok && found !== undefined && found.ok
    ? evaluateWatch({ pin: pin.pin, state: found.instance, store: stateRead.state, now },
      heldAlerts(logLines(logPath).filter(entry => entry.includes(`"${pin.pin.instanceId}"`))), { holdMs }).record
    : unreadableRecord(pin.pin.instanceId, now, stateRead.ok ? 'state_missing' : stateRead.failure)
  if (!dryRun) appendFileSync(logPath, `${JSON.stringify(line)}\n`, { mode: 0o600 }) // NOSONAR: operator path
  return { exitCode: 'failure' in line ? 1 : 0, written: !dryRun, line }
}

/**
 * Runs the CLI and returns its exit status. The line is printed even when the store is missing: that line is the record of the refusal, and the exit
 * status 1 says it is not a normal evaluation.
 */
export function main(argv: readonly string[]): number {
  const result = runWatch(argv)
  if (result.line !== undefined) process.stdout.write(`${JSON.stringify(result.line, null, 2)}\n`)
  if (result.error !== undefined) process.stderr.write(`${result.error}\n`)
  return result.exitCode
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
