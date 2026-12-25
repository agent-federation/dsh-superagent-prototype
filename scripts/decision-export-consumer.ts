#!/usr/bin/env node
/**
 * Independent consumer for the decision export (`GET /orchestrator/api/decisions/export`).
 *
 * It streams JSON Lines with bounded memory, validates every record against the export contract (schemaVersion 1
 * or the current schemaVersion 2), and fails clearly on malformed or unsupported records instead of skipping them.
 * It reads the instance's existing management token and authenticates as the service principal, the same principal the
 * service launcher uses; it has no separate credentials and cannot mutate anything.
 */
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'

export const EXPORT_SCHEMA_VERSION = 2 as const
export const SUPPORTED_SCHEMA_VERSIONS = [1, 2] as const
export type ExportSchemaVersion = typeof SUPPORTED_SCHEMA_VERSIONS[number]
export const DECISION_KINDS = ['ignore', 'accept', 'reopen', 'stop', 'unavailable'] as const
export const DECISION_OUTCOMES = [...DECISION_KINDS, 'wouldAccept'] as const
export const DISPOSITION_OUTCOMES = [...DECISION_OUTCOMES, 'filtered'] as const
export const RECORD_TYPES = ['decision', 'disposition'] as const
export const DEFAULT_MAX_LINE_CHARS = 4 * 1024 * 1024
const MANAGEMENT_TOKEN_FILE = 'management-token'
// The token file holds the secret; the management API authenticates the service credential, the prefixed form.
const SERVICE_CREDENTIAL_PREFIX = 'management-token-'
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/
const ERROR_BODY_LIMIT = 64 * 1024
const TOKEN_READ_LIMIT = 128

export type DecisionKind = typeof DECISION_KINDS[number]
export type DecisionOutcome = typeof DECISION_OUTCOMES[number]
export type DispositionOutcome = typeof DISPOSITION_OUTCOMES[number]
export type RecordType = typeof RECORD_TYPES[number]

export class ConsumerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConsumerError'
  }
}

export type ExportErrorKind = 'malformed-json' | 'unsupported-schema-version' | 'unsupported-record-type'
  | 'contract-violation' | 'line-too-long'

/** A record-level failure with its 1-based record number; the message never needs to echo full record text. */
export class ExportContractError extends ConsumerError {
  readonly kind: ExportErrorKind
  readonly recordNumber: number
  constructor(kind: ExportErrorKind, recordNumber: number, detail: string) {
    super(`record ${recordNumber}: ${detail}`)
    this.name = 'ExportContractError'
    this.kind = kind
    this.recordNumber = recordNumber
  }
}

const reasonOf = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error)
  const cause = 'cause' in error ? (error as { cause?: unknown }).cause : undefined
  return cause === undefined ? error.message : `${error.message} (${cause instanceof Error ? cause.message : String(cause)})`
}

/** Canonical UTC ISO 8601 timestamp (`Date#toISOString`), the only form the export stores and compares. */
const IsoTimestamp = z.string().refine(value => Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value,
  { message: 'must be a canonical ISO 8601 UTC timestamp (YYYY-MM-DDTHH:mm:ss.sssZ)' })
const nonEmpty = z.string().min(1)
const SchemaVersionSchema = z.union([z.literal(1), z.literal(2)])
const ActorRefSchema = z.strictObject({ source: z.string(), id: z.string() })
const ReasonSchema = z.strictObject({
  code: nonEmpty,
  values: z.record(z.string(), z.string()).optional(),
  triggerId: nonEmpty.optional(),
})
const StrengthSchema = z.enum(['explicit', 'inferred'])
const TriggerReferenceSchema = z.strictObject({
  id: nonEmpty,
  source: nonEmpty.optional(),
  at: IsoTimestamp.optional(),
  actor: ActorRefSchema.optional(),
  human: z.boolean().optional(),
  text: z.string().optional(),
  url: z.string().optional(),
  threads: z.array(nonEmpty).optional(),
})
const MandateSchema = z.strictObject({
  strength: StrengthSchema,
  policyVersion: nonEmpty,
  basis: z.looseObject({ via: nonEmpty }),
  actor: ActorRefSchema,
  scope: z.string(),
})
const DecisionRecordSchema = z.strictObject({
  schemaVersion: SchemaVersionSchema,
  type: z.literal('decision'),
  id: nonEmpty,
  evalId: nonEmpty,
  at: IsoTimestamp,
  thread: nonEmpty,
  kind: z.enum(DECISION_KINDS),
  outcome: z.enum(DECISION_OUTCOMES),
  strength: StrengthSchema,
  policyVersion: nonEmpty,
  actor: ActorRefSchema,
  triggerIds: z.array(nonEmpty),
  triggers: z.array(TriggerReferenceSchema),
  reason: z.array(ReasonSchema),
  ticketId: nonEmpty.optional(),
  mandate: MandateSchema.optional(),
  audit: z.record(z.string(), z.unknown()).optional(),
  dismissed: z.literal(true).optional(),
}).superRefine((decision, ctx) => {
  if (decision.triggerIds.length !== decision.triggers.length) {
    ctx.addIssue({ code: 'custom', path: ['triggers'],
      message: `must have the same length as triggerIds (${decision.triggerIds.length})` })
    return
  }
  decision.triggers.forEach((trigger, index) => {
    const expected = decision.triggerIds[index]
    if (trigger.id !== expected)
      ctx.addIssue({ code: 'custom', path: ['triggers', index, 'id'],
        message: `must equal triggerIds[${index}] (${JSON.stringify(expected)})` })
  })
})
const HandbackSchema = z.strictObject({ ticketId: nonEmpty, reason: z.string(), at: IsoTimestamp })
const RegretSchema = z.strictObject({
  at: IsoTimestamp,
  ticketId: nonEmpty,
  repository: nonEmpty,
  pr: z.number().int().positive(),
  sha: nonEmpty,
  url: z.string().optional(),
  message: z.string(),
})
export type RegretFact = z.infer<typeof RegretSchema>
const DispositionRecordSchema = z.strictObject({
  schemaVersion: SchemaVersionSchema,
  type: z.literal('disposition'),
  at: IsoTimestamp,
  triggerId: nonEmpty,
  filtered: ReasonSchema.optional(),
  evalId: nonEmpty.optional(),
  decisionId: nonEmpty.optional(),
  fanout: z.array(nonEmpty),
  context: z.array(nonEmpty).optional(),
  requeued: z.literal(true).optional(),
  handbacks: z.array(HandbackSchema).optional(),
  acked: z.array(nonEmpty).optional(),
  regret: RegretSchema.optional(),
  actor: ActorRefSchema.optional(),
  trigger: TriggerReferenceSchema.optional(),
  outcome: z.enum(DISPOSITION_OUTCOMES).optional(),
  strength: StrengthSchema.optional(),
  policyVersion: nonEmpty.optional(),
}).superRefine((disposition, ctx) => {
  if (disposition.schemaVersion === 1 && disposition.regret !== undefined)
    ctx.addIssue({ code: 'custom', path: ['regret'], message: 'must be absent in schemaVersion 1' })
  if (disposition.filtered !== undefined) {
    if (disposition.outcome !== 'filtered')
      ctx.addIssue({ code: 'custom', path: ['outcome'], message: 'must be "filtered" when filtered is present' })
  } else if (disposition.outcome === 'filtered') {
    ctx.addIssue({ code: 'custom', path: ['filtered'], message: 'is required when outcome is "filtered"' })
  }
  if (disposition.outcome === 'filtered') {
    if (disposition.strength !== undefined)
      ctx.addIssue({ code: 'custom', path: ['strength'], message: 'must be absent when outcome is "filtered"' })
    if (disposition.policyVersion !== undefined)
      ctx.addIssue({ code: 'custom', path: ['policyVersion'], message: 'must be absent when outcome is "filtered"' })
    return
  }
  if (disposition.outcome !== undefined) {
    if (disposition.strength === undefined)
      ctx.addIssue({ code: 'custom', path: ['strength'], message: 'is required when outcome is present' })
    if (disposition.policyVersion === undefined)
      ctx.addIssue({ code: 'custom', path: ['policyVersion'], message: 'is required when outcome is present' })
  } else {
    if (disposition.strength !== undefined)
      ctx.addIssue({ code: 'custom', path: ['strength'], message: 'requires outcome and policyVersion' })
    if (disposition.policyVersion !== undefined)
      ctx.addIssue({ code: 'custom', path: ['policyVersion'], message: 'requires outcome and strength' })
  }
})

export type DecisionRecord = z.infer<typeof DecisionRecordSchema>
export type DispositionRecord = z.infer<typeof DispositionRecordSchema>
export type ExportRecord = DecisionRecord | DispositionRecord

const recordSchemas = { decision: DecisionRecordSchema, disposition: DispositionRecordSchema } as const

/** Validate one parsed JSON value against the explicit export contract for its schema version and record type. */
export function parseExportRecord(value: unknown, recordNumber: number): ExportRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new ExportContractError('contract-violation', recordNumber, 'record must be a JSON object')
  const object = value as Record<string, unknown>
  const version = object.schemaVersion
  if (version === undefined) throw new ExportContractError('contract-violation', recordNumber, 'missing required field schemaVersion')
  if (typeof version !== 'number' || !Number.isInteger(version))
    throw new ExportContractError('contract-violation', recordNumber, 'field schemaVersion must be an integer')
  if (!(SUPPORTED_SCHEMA_VERSIONS as readonly number[]).includes(version))
    throw new ExportContractError('unsupported-schema-version', recordNumber,
      `unsupported schemaVersion ${version} (supported: ${SUPPORTED_SCHEMA_VERSIONS.join(', ')})`)
  const type = object.type
  if (type === undefined) throw new ExportContractError('contract-violation', recordNumber, 'missing required field type')
  if (typeof type !== 'string')
    throw new ExportContractError('contract-violation', recordNumber, `field type must be one of ${RECORD_TYPES.join(', ')}`)
  if (!(RECORD_TYPES as readonly string[]).includes(type))
    throw new ExportContractError('unsupported-record-type', recordNumber,
      `unsupported record type ${JSON.stringify(type)} (supported: ${RECORD_TYPES.join(', ')})`)
  const parsed = recordSchemas[type as RecordType].safeParse(object)
  if (!parsed.success) {
    const issues = parsed.error.issues.map(issue => `${issue.path.join('.') || '<record>'}: ${issue.message}`).join('; ')
    throw new ExportContractError('contract-violation', recordNumber, `${type} record violates the contract: ${issues}`)
  }
  return parsed.data as ExportRecord
}

/** Parse one JSONL line and validate it; malformed JSON is distinguished from a valid JSON record violating the contract. */
export function parseExportLine(line: string, recordNumber: number): ExportRecord {
  let value: unknown
  try { value = JSON.parse(line) } catch (error) {
    throw new ExportContractError('malformed-json', recordNumber, `malformed JSON: ${reasonOf(error)}`)
  }
  return parseExportRecord(value, recordNumber)
}

export interface ExportSummary {
  schemaVersion: ExportSchemaVersion
  total: number
  records: Record<RecordType, number>
  decisionOutcomes: Record<string, number>
  dispositionOutcomes: Record<string, number>
}

export interface LookupFilter {
  /** Match a record's own id: a Decision's `id` or a Trigger disposition's `triggerId`. */
  recordIds?: readonly string[]
  /** Match any identifier present in the record, including its own id and related identifiers. */
  relatedIds?: readonly string[]
}

export interface ConsumeOptions {
  lookup?: LookupFilter
  /** Called for every valid record, in source order. The raw line is the exact source line without its terminating LF. */
  onRecord?: (record: ExportRecord, rawLine: string, matched: boolean) => void | Promise<void>
  maxLineChars?: number
}

export interface ConsumeResult {
  summary: ExportSummary
  matched: number
}

const emptySummary = (): ExportSummary => ({ schemaVersion: EXPORT_SCHEMA_VERSION, total: 0,
  records: { decision: 0, disposition: 0 }, decisionOutcomes: {}, dispositionOutcomes: {} })
const increment = (counts: Record<string, number>, key: string): void => { counts[key] = (counts[key] ?? 0) + 1 }

/** A record's own stable id. */
export function recordOwnId(record: ExportRecord): string {
  return record.type === 'decision' ? record.id : record.triggerId
}

/** Every identifier present in a record, including its own id and linked/related identifiers. Never infers missing ones. */
export function recordIdentifiers(record: ExportRecord): string[] {
  const ids = new Set<string>()
  const add = (value: string | undefined): void => { if (value !== undefined && value !== '') ids.add(value) }
  const addActor = (actor: { source: string; id: string } | undefined): void => {
    if (!actor || actor.id === '') return
    add(actor.id)
    add(`${actor.source}:${actor.id}`)
  }
  add(recordOwnId(record))
  if (record.type === 'decision') {
    add(record.evalId)
    add(record.thread)
    add(record.ticketId)
    for (const id of record.triggerIds) add(id)
    for (const trigger of record.triggers) {
      add(trigger.id)
      for (const thread of trigger.threads ?? []) add(thread)
      addActor(trigger.actor)
    }
    addActor(record.actor)
    addActor(record.mandate?.actor)
  } else {
    add(record.decisionId)
    add(record.evalId)
    for (const id of record.fanout) add(id)
    for (const id of record.context ?? []) add(id)
    for (const id of record.acked ?? []) add(id)
    for (const handback of record.handbacks ?? []) add(handback.ticketId)
    if (record.regret) {
      add(record.regret.ticketId)
      add(record.regret.repository)
      add(record.regret.sha)
    }
    add(record.trigger?.id)
    for (const thread of record.trigger?.threads ?? []) add(thread)
    addActor(record.trigger?.actor)
    addActor(record.actor)
  }
  return [...ids]
}

export function matchesLookup(record: ExportRecord, lookup: LookupFilter | undefined): boolean {
  if (!lookup || (!lookup.recordIds?.length && !lookup.relatedIds?.length)) return true
  if (lookup.recordIds?.length && !lookup.recordIds.includes(recordOwnId(record))) return false
  if (!lookup.relatedIds?.length) return true
  const identifiers = recordIdentifiers(record)
  return lookup.relatedIds.some(id => identifiers.includes(id))
}

/** Consume an async byte/string stream of JSON Lines incrementally; only the current line and counters are kept. */
export async function consumeExport(source: AsyncIterable<string | Uint8Array>, options: ConsumeOptions = {}): Promise<ConsumeResult> {
  const maxLineChars = options.maxLineChars ?? DEFAULT_MAX_LINE_CHARS
  const summary = emptySummary()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = ''
  let recordNumber = 0
  let matched = 0
  const handleLine = async (line: string): Promise<void> => {
    recordNumber += 1
    if (line.length === 0) throw new ExportContractError('malformed-json', recordNumber, 'empty line where a JSON record was expected')
    if (line.length > maxLineChars)
      throw new ExportContractError('line-too-long', recordNumber, `line exceeds ${maxLineChars} characters`)
    const record = parseExportLine(line, recordNumber)
    if (summary.total === 0) summary.schemaVersion = record.schemaVersion
    summary.total += 1
    summary.records[record.type] += 1
    if (record.type === 'decision') increment(summary.decisionOutcomes, record.outcome)
    else increment(summary.dispositionOutcomes, record.outcome ?? 'unlinked')
    const isMatched = matchesLookup(record, options.lookup)
    if (isMatched) matched += 1
    await options.onRecord?.(record, line, isMatched)
  }
  // Scan each incoming chunk incrementally; `buffer` only ever holds the unfinished current line.
  const processText = async (text: string): Promise<void> => {
    let start = 0
    while (start < text.length) {
      const newline = text.indexOf('\n', start)
      if (newline === -1) {
        const remaining = text.length - start
        if (buffer.length + remaining > maxLineChars)
          throw new ExportContractError('line-too-long', recordNumber + 1, `line exceeds ${maxLineChars} characters`)
        buffer += text.slice(start)
        return
      }
      const segmentLength = newline - start
      if (buffer.length + segmentLength > maxLineChars)
        throw new ExportContractError('line-too-long', recordNumber + 1, `line exceeds ${maxLineChars} characters`)
      const line = buffer + text.slice(start, newline)
      buffer = ''
      start = newline + 1
      await handleLine(line)
    }
  }
  const iterator = source[Symbol.asyncIterator]()
  const readError = (error: unknown): ConsumerError => error instanceof ConsumerError ? error
    : new ConsumerError(`failed while reading the export stream: ${reasonOf(error)}`)
  try {
    while (true) {
      let next: IteratorResult<string | Uint8Array>
      try { next = await iterator.next() } catch (error) { throw readError(error) }
      if (next.done) break
      let text: string
      try { text = typeof next.value === 'string' ? next.value : decoder.decode(next.value, { stream: true }) }
      catch (error) { throw readError(error) }
      await processText(text)
    }
    let tail: string
    try { tail = decoder.decode() } catch (error) { throw readError(error) }
    await processText(tail)
    if (buffer.length > 0) await handleLine(buffer)
  } catch (error) {
    if (iterator.return !== undefined) {
      try { await iterator.return() } catch { /* Keep the original failure. */ }
    }
    throw error
  }
  return { summary, matched }
}

const SUMMARY_OUTCOME_ORDER = DECISION_OUTCOMES
const SUMMARY_DISPOSITION_ORDER = [...DISPOSITION_OUTCOMES, 'unlinked']
const formatCounts = (counts: Record<string, number>, order: readonly string[]): string => {
  const parts = order.filter(key => (counts[key] ?? 0) > 0).map(key => `${key} ${counts[key]}`)
  for (const key of Object.keys(counts).sort((left, right) => left.localeCompare(right)))
    if (!order.includes(key) && (counts[key] ?? 0) > 0) parts.push(`${key} ${counts[key]}`)
  return parts.length ? parts.join(', ') : 'none'
}

/** A compact, descriptive summary: record counts and outcome counts only, never a trust score or correctness measure. */
export function formatSummary(summary: ExportSummary): string {
  return [
    `Decision export summary (schemaVersion ${summary.schemaVersion})`,
    `Records: ${summary.total} total (decision ${summary.records.decision}, disposition ${summary.records.disposition})`,
    `Decision outcomes: ${formatCounts(summary.decisionOutcomes, SUMMARY_OUTCOME_ORDER)}`,
    `Disposition outcomes: ${formatCounts(summary.dispositionOutcomes, SUMMARY_DISPOSITION_ORDER)}`,
  ].join('\n')
}

/** Normalize an operator-supplied state directory: absolute, no null bytes, no parent-directory segments. */
function checkedStateDir(stateDir: string): string {
  if (stateDir === '' || stateDir.includes('\0')) throw new ConsumerError('State directory must be a non-empty path without null bytes')
  if (!isAbsolute(stateDir)) throw new ConsumerError(`State directory must be an absolute path: ${stateDir}`)
  if (stateDir.split(/[\\/]/).includes('..')) throw new ConsumerError('State directory must not contain ".." segments')
  return resolve(stateDir)
}

/** Read the instance's existing management token, failing closed on missing, malformed or unsafe token state. */
export function readManagementToken(stateDir: string): string {
  const directory = checkedStateDir(stateDir)
  let dirStats
  // NOSONAR: `directory` is the operator-supplied, normalized state directory; reading its fixed management-token file is this CLI's intended access boundary.
  try { dirStats = lstatSync(directory) } catch (error) { // NOSONAR
    throw new ConsumerError(`Cannot read state directory ${directory}: ${reasonOf(error)}`)
  }
  if (!dirStats.isDirectory()) throw new ConsumerError(`State directory ${directory} is not a directory`)
  if (typeof process.getuid === 'function' && dirStats.uid !== process.getuid())
    throw new ConsumerError(`State directory ${directory} is not owned by the current user`)
  if ((dirStats.mode & 0o077) !== 0) throw new ConsumerError(`State directory ${directory} has insecure permissions`)
  const path = join(directory, MANAGEMENT_TOKEN_FILE)
  let stats
  try { stats = lstatSync(path) } catch (error) { // NOSONAR
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new ConsumerError(`Management token is missing at ${path}; is the service running?`)
    throw new ConsumerError(`Cannot read management token at ${path}: ${reasonOf(error)}`)
  }
  if (!stats.isFile()) throw new ConsumerError(`Management token at ${path} is not a regular file`)
  if (typeof process.getuid === 'function' && stats.uid !== process.getuid())
    throw new ConsumerError(`Management token at ${path} is not owned by this user`)
  if ((stats.mode & 0o077) !== 0) throw new ConsumerError(`Management token at ${path} has insecure permissions`)
  if (stats.size > TOKEN_READ_LIMIT) throw new ConsumerError(`Management token at ${path} is malformed`)
  let bytes: Buffer
  try { bytes = readFileSync(path) } catch (error) { // NOSONAR
    throw new ConsumerError(`Cannot read management token at ${path}: ${reasonOf(error)}`)
  }
  if (bytes.length > TOKEN_READ_LIMIT) throw new ConsumerError(`Management token at ${path} is malformed`)
  const token = bytes.toString('utf8')
  if (!TOKEN_PATTERN.test(token) || Buffer.from(token, 'base64url').length !== 32
    || Buffer.from(token, 'base64url').toString('base64url') !== token)
    throw new ConsumerError(`Management token at ${path} is malformed`)
  return token
}

function checkedProfile(profile: string): string {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(profile)) throw new ConsumerError(`Invalid profile name: ${profile}`)
  return profile
}

function profileValue(action: 'state-dir' | 'profile-port', profile: string): string {
  const script = join(import.meta.dirname, 'dsh-superagent')
  const name = checkedProfile(profile)
  try {
    // NOSONAR: fixed repository script and action with an argv-array profile validated by checkedProfile; PATH finds the required python3 interpreter.
    return execFileSync('python3', [script, action, '--profile', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() // NOSONAR
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String((error as { stderr?: unknown }).stderr).trim() : ''
    const what = action === 'state-dir' ? 'state directory' : 'webserver port'
    throw new ConsumerError(`Cannot resolve the ${what} for profile ${profile}: ${stderr || reasonOf(error)}`)
  }
}

/** Build the export URL for a loopback management base URL and optional ISO date bounds. */
export function exportUrl(baseUrl: string, range: { since?: string; until?: string } = {}): URL {
  let base: URL
  try { base = new URL(baseUrl) } catch { throw new ConsumerError(`Invalid base URL: ${baseUrl}`) }
  if (base.protocol !== 'http:') throw new ConsumerError('Base URL must use http:// on loopback')
  if (base.hostname !== '127.0.0.1' && base.hostname !== 'localhost')
    throw new ConsumerError('Base URL must target loopback (127.0.0.1 or localhost)')
  if (base.username !== '' || base.password !== '') throw new ConsumerError('Base URL must not contain credentials')
  if (base.search !== '' || base.hash !== '' || (base.pathname !== '/' && base.pathname !== ''))
    throw new ConsumerError('Base URL must be an origin such as http://127.0.0.1:3082')
  const url = new URL('/orchestrator/api/decisions/export', base)
  if (range.since !== undefined) url.searchParams.set('since', range.since)
  if (range.until !== undefined) url.searchParams.set('until', range.until)
  return url
}

/** The response body as chunks, cancelling the stream when the consumer stops early: the PAP adapter reads the same export. */
export async function* responseChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader()
  let done = false
  try {
    while (true) {
      const result = await reader.read()
      if (result.done) { done = true; return }
      if (result.value !== undefined) yield result.value
    }
  } finally {
    if (!done) await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function errorBody(response: Response): Promise<string> {
  try {
    const reader = response.body?.getReader()
    if (!reader) return ''
    const decoder = new TextDecoder()
    let bytes = 0
    let text = ''
    while (bytes < ERROR_BODY_LIMIT) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      text += decoder.decode(value, { stream: true })
    }
    if (bytes >= ERROR_BODY_LIMIT) await reader.cancel().catch(() => {})
    text += decoder.decode()
    try {
      const parsed = JSON.parse(text) as { error?: unknown }
      if (typeof parsed.error === 'string') return parsed.error
    } catch { /* The failure was not a JSON error body. */ }
    return text.trim().slice(0, 200)
  } catch { return '' }
}

async function writeLine(stream: NodeJS.WritableStream, line: string): Promise<void> {
  if (!stream.write(`${line}\n`)) await once(stream, 'drain')
}

const USAGE = `Usage: node scripts/decision-export-consumer.ts [options]

Streams GET /orchestrator/api/decisions/export as JSON Lines, validates every record against export contract
schemaVersion 1 or 2 (the current endpoint emits 2), and prints a compact summary. Invalid records fail the run
clearly; none are skipped.

Options:
  --profile <name>      DSH profile (default: $DSH_SUPERAGENT_PROFILE or superagent)
  --url <origin>        Management API origin (default: $DSH_SUPERAGENT_URL or the profile's webserver port)
  --state-dir <dir>     Instance state directory holding management-token (default: resolved via the profile)
  --since <timestamp>   Inclusive ISO 8601 lower boundary for record at, forwarded to the endpoint
  --until <timestamp>   Inclusive ISO 8601 upper boundary for record at, forwarded to the endpoint
  --record-id <id>      Lookup by a record's own id (decision id or disposition triggerId); repeatable
  --related-id <id>     Lookup by any identifier in a record, including related ids; repeatable
  --help                Show this help

Without lookups the summary is printed to stdout. With lookups, matching JSON Lines records are printed to stdout
in source order and the summary is printed to stderr. The endpoint enforces the date bounds and ordering.`

export interface CliOptions {
  profile?: string
  url?: string
  stateDir?: string
  since?: string
  until?: string
  recordIds: string[]
  relatedIds: string[]
}

function parseCli(argv: string[]): CliOptions | 'help' {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        help: { type: 'boolean', short: 'h' },
        profile: { type: 'string' },
        url: { type: 'string' },
        'state-dir': { type: 'string' },
        since: { type: 'string' },
        until: { type: 'string' },
        'record-id': { type: 'string', multiple: true },
        'related-id': { type: 'string', multiple: true },
      },
    })
  } catch (error) {
    throw new ConsumerError(reasonOf(error))
  }
  if (parsed.values.help) return 'help'
  return {
    profile: parsed.values.profile,
    url: parsed.values.url,
    stateDir: parsed.values['state-dir'],
    since: parsed.values.since,
    until: parsed.values.until,
    recordIds: parsed.values['record-id'] ?? [],
    relatedIds: parsed.values['related-id'] ?? [],
  }
}

export async function runConsumer(options: CliOptions, io?: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream }): Promise<number> {
  const stdout = io?.stdout ?? process.stdout
  const stderr = io?.stderr ?? process.stderr
  try {
    const profile = checkedProfile(options.profile ?? (process.env.DSH_SUPERAGENT_PROFILE || 'superagent'))
    const stateDir = options.stateDir ?? profileValue('state-dir', profile)
    const baseUrl = options.url ?? (process.env.DSH_SUPERAGENT_URL || `http://127.0.0.1:${profileValue('profile-port', profile)}`)
    const token = readManagementToken(checkedStateDir(stateDir))
    const url = exportUrl(baseUrl, { since: options.since, until: options.until })
    const lookupActive = options.recordIds.length > 0 || options.relatedIds.length > 0
    const lookup: LookupFilter = { recordIds: options.recordIds, relatedIds: options.relatedIds }
    let response: Response
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${SERVICE_CREDENTIAL_PREFIX}${token}`, 'x-orchestrator-request': '1', accept: 'application/x-ndjson' },
        redirect: 'manual',
      })
    } catch (error) {
      throw new ConsumerError(`Cannot reach ${url.origin}: ${reasonOf(error)}`)
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {})
      throw new ConsumerError(`GET /orchestrator/api/decisions/export was redirected (HTTP ${response.status}); refusing to follow`)
    }
    if (!response.ok) {
      const detail = await errorBody(response)
      throw new ConsumerError(`GET /orchestrator/api/decisions/export failed with HTTP ${response.status}`
        + `${response.statusText ? ` ${response.statusText}` : ''}${detail ? `: ${detail}` : ''}`)
    }
    const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
    if (mediaType !== 'application/x-ndjson') {
      await response.body?.cancel().catch(() => {})
      throw new ConsumerError(`Unexpected response content type ${JSON.stringify(mediaType || '(missing)')}; expected application/x-ndjson`)
    }
    if (!response.body) throw new ConsumerError('The export response has no body')
    const result = await consumeExport(responseChunks(response.body), {
      lookup,
      onRecord: async (record, line, matched) => {
        if (lookupActive && matched) await writeLine(stdout, line)
      },
    })
    if (lookupActive) {
      await writeLine(stderr, `Matched ${result.matched} of ${result.summary.total} records.`)
      await writeLine(stderr, formatSummary(result.summary))
    } else {
      await writeLine(stdout, formatSummary(result.summary))
    }
    return 0
  } catch (error) {
    await writeLine(stderr, `decision-export-consumer: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

async function main(): Promise<number> {
  const parsed = parseCli(process.argv.slice(2))
  if (parsed === 'help') {
    process.stdout.write(`${USAGE}\n`)
    return 0
  }
  return runConsumer(parsed)
}

function invokedDirectly(): boolean {
  const entry = process.argv[1]
  return entry !== undefined && pathToFileURL(entry).href === import.meta.url
}

if (invokedDirectly()) {
  main().then(code => { process.exitCode = code }, error => {
    process.stderr.write(`decision-export-consumer: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
