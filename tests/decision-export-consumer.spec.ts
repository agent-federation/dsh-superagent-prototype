import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { registerHttp } from '../src/app/http.ts'
import { ManagementToken } from '../src/app/token.ts'
import { Store } from '../src/app/store.ts'
import { consumeExport, ConsumerError, EXPORT_SCHEMA_VERSION, ExportContractError, exportUrl, formatSummary, matchesLookup, parseExportLine,
  readManagementToken, recordIdentifiers, recordOwnId, type ExportRecord } from '../scripts/decision-export-consumer.ts'

const CONSUMER = join(import.meta.dirname, '..', 'scripts', 'decision-export-consumer.ts')
const fixture = (name: string): string => readFileSync(join(import.meta.dirname, 'fixtures', 'decision-export', name), 'utf8')
const chunks = (...values: string[]): AsyncIterable<string> => (async function* () { yield* values })()
const bytesInChunks = (value: string, size: number): AsyncIterable<Uint8Array> => (async function* () {
  const bytes = new TextEncoder().encode(value)
  for (let offset = 0; offset < bytes.length; offset += size) yield bytes.slice(offset, offset + size)
})()
async function readExport(name: string): Promise<{ records: ExportRecord[]; lines: string[]; summary: Awaited<ReturnType<typeof consumeExport>>['summary'] }> {
  const records: ExportRecord[] = []
  const lines: string[] = []
  const result = await consumeExport(chunks(fixture(name)), { onRecord: (record, line) => { records.push(record); lines.push(line) } })
  return { records, lines, summary: result.summary }
}
function rejection(promise: Promise<unknown>): Promise<ExportContractError> {
  return promise.then(() => { throw new Error('expected the consumer to reject the record') }, error => {
    expect(error).toBeInstanceOf(ExportContractError)
    return error as ExportContractError
  })
}
function rejectedLine(line: string, recordNumber = 1): ExportContractError {
  try { parseExportLine(line, recordNumber) } catch (error) {
    expect(error).toBeInstanceOf(ExportContractError)
    return error as ExportContractError
  }
  throw new Error(`expected record ${recordNumber} to violate the contract`)
}

it('validates decision fixtures and counts outcomes descriptively', async () => {
  const { records, lines, summary } = await readExport('decisions.jsonl')
  expect(records.map(record => record.type)).toEqual(['decision', 'decision'])
  expect(records[0]).toMatchObject({ schemaVersion: 1, id: 'd-accept', evalId: 'e-accept', outcome: 'accept', strength: 'explicit',
    policyVersion: 'p1', ticketId: 't1', actor: { source: 'github', id: 'alice' },
    mandate: { scope: 'Fix the header', basis: { via: 'addressed', addressed: 'mention' } },
    reason: [{ code: 'said', values: { text: 'please' } }] })
  expect(records[1]).toMatchObject({ id: 'd-ignore', outcome: 'ignore' })
  expect(lines).toHaveLength(2)
  expect(summary).toEqual({ schemaVersion: 1, total: 2, records: { decision: 2, disposition: 0 },
    decisionOutcomes: { accept: 1, ignore: 1 }, dispositionOutcomes: {} })
  const formatted = formatSummary(summary)
  expect(formatted).toContain('Decision export summary (schemaVersion 1)')
  expect(formatted).toContain('Records: 2 total (decision 2, disposition 0)')
  expect(formatted).toContain('Decision outcomes: ignore 1, accept 1')
  expect(formatted).toContain('Disposition outcomes: none')
  expect(formatted.toLowerCase()).not.toContain('trust')
  expect(formatted.toLowerCase()).not.toContain('score')
})

it('validates disposition fixtures, including linked and filtered outcomes', async () => {
  const { records, summary } = await readExport('dispositions.jsonl')
  expect(records.map(record => record.type)).toEqual(['disposition', 'disposition'])
  expect(records[0]).toMatchObject({ schemaVersion: 1, triggerId: 'mid', decisionId: 'd-accept', evalId: 'e-accept',
    fanout: ['t1'], outcome: 'accept', strength: 'explicit', policyVersion: 'p1',
    actor: { source: 'github', id: 'alice' }, trigger: { id: 'mid', text: 'fix the header' } })
  expect(records[1]).toMatchObject({ triggerId: 'spam', outcome: 'filtered', filtered: { code: 'not_a_member' }, fanout: [] })
  expect(summary).toEqual({ schemaVersion: 1, total: 2, records: { decision: 0, disposition: 2 },
    decisionOutcomes: {}, dispositionOutcomes: { accept: 1, filtered: 1 } })
  expect(formatSummary(summary)).toContain('Disposition outcomes: accept 1, filtered 1')
})

it('handles an empty export without inventing records', async () => {
  const empty = await readExport('empty.jsonl')
  expect(empty.records).toEqual([])
  expect(empty.summary).toEqual({ schemaVersion: 2, total: 0, records: { decision: 0, disposition: 0 },
    decisionOutcomes: {}, dispositionOutcomes: {} })
  const noChunks = await consumeExport((async function* () {})())
  expect(noChunks).toEqual({ summary: empty.summary, matched: 0 })
  expect(formatSummary(empty.summary)).toContain('Records: 0 total (decision 0, disposition 0)')
  expect(formatSummary(empty.summary)).toContain('Decision outcomes: none')
  expect(formatSummary(empty.summary)).toContain('Disposition outcomes: none')
})

it('preserves mixed source order across chunk boundaries and counts only observed outcomes', async () => {
  const text = fixture('mixed.jsonl')
  const seen: string[] = []
  const lines: string[] = []
  // Split inside lines and inside multi-byte UTF-8 sequences.
  const result = await consumeExport(bytesInChunks(text.replace('rename variable', '重命名变量'), 29), {
    onRecord: (record, line) => { seen.push(record.type); lines.push(line) },
  })
  expect(seen).toEqual(['disposition', 'decision', 'disposition', 'decision'])
  expect(lines.join('\n').length).toBeGreaterThan(0)
  expect(result.summary).toEqual({ schemaVersion: 1, total: 4, records: { decision: 2, disposition: 2 },
    decisionOutcomes: { accept: 1, wouldAccept: 1 }, dispositionOutcomes: { accept: 1, filtered: 1 } })
  expect(result.matched).toBe(4)
  // A single record split byte-by-byte across chunks still validates, including a multi-byte character.
  const line = lines[3]!
  const parsed = await consumeExport(bytesInChunks(`${line}\n`, 5))
  expect(parsed.summary.decisionOutcomes).toEqual({ wouldAccept: 1 })
})

it('distinguishes valid optional/absent linked data from malformed records', async () => {
  const { records, summary } = await readExport('optional-linked.jsonl')
  expect(records).toHaveLength(3)
  expect(records[0]).toMatchObject({ type: 'decision', id: 'd-orphan', triggerIds: ['missing-trigger'], triggers: [{ id: 'missing-trigger' }] })
  expect(records[0]).not.toHaveProperty('ticketId')
  expect(records[0]).not.toHaveProperty('mandate')
  expect(records[0]).not.toHaveProperty('audit')
  expect(records[1]).toEqual({ schemaVersion: 1, type: 'disposition', triggerId: 'orphan', at: '2026-09-10T00:04:00.000Z', fanout: [] })
  expect(records[2]).toMatchObject({ type: 'disposition', triggerId: 'handback', context: ['t9'], requeued: true,
    handbacks: [{ ticketId: 't7', reason: 'beyond ticket', at: '2026-09-10T00:04:05.000Z' }], acked: ['t8'],
    decisionId: 'missing-decision', evalId: 'e-missing' })
  expect(records[2]).not.toHaveProperty('outcome')
  expect(summary).toEqual({ schemaVersion: 1, total: 3, records: { decision: 1, disposition: 2 },
    decisionOutcomes: { ignore: 1 }, dispositionOutcomes: { unlinked: 2 } })
  // Bare linked absence yields no invented identifiers.
  expect(recordIdentifiers(records[1]!)).toEqual(['orphan'])
  expect(recordIdentifiers(records[0]!)).toEqual(['d-orphan', 'e-orphan', 'github:acme/widgets#gone', 'missing-trigger'])
})

it('looks up records by stable record id and by related identifiers where present', async () => {
  const { records } = await readExport('mixed.jsonl')
  const lookup = (filter: Parameters<typeof matchesLookup>[1]) => records.filter(record => matchesLookup(record, filter)).map(recordOwnId)
  expect(records.map(recordOwnId)).toEqual(['mid', 'd-accept', 'spam', 'd-observe'])
  expect(lookup({ recordIds: ['d-accept'] })).toEqual(['d-accept'])
  expect(lookup({ recordIds: ['mid'] })).toEqual(['mid'])
  expect(lookup({ recordIds: ['missing'] })).toEqual([])
  expect(lookup({ relatedIds: ['t1'] })).toEqual(['mid', 'd-accept'])
  expect(lookup({ relatedIds: ['mid'] })).toEqual(['mid', 'd-accept'])
  expect(lookup({ relatedIds: ['github:acme/widgets#mid'] })).toEqual(['mid', 'd-accept'])
  expect(lookup({ relatedIds: ['e-accept'] })).toEqual(['mid', 'd-accept'])
  expect(lookup({ relatedIds: ['d-accept'] })).toEqual(['mid', 'd-accept'])
  expect(recordIdentifiers(records[1]!)).toEqual(expect.arrayContaining(['d-accept', 'e-accept', 't1', 'mid', 'github:acme/widgets#mid', 'alice']))
  expect(lookup({ recordIds: ['mid'], relatedIds: ['t1'] })).toEqual(['mid'])
  expect(lookup({ recordIds: ['d-accept'], relatedIds: ['t1'] })).toEqual(['d-accept'])
})

it('validates the schemaVersion 2 regret fact on dispositions and rejects it in schemaVersion 1 records', async () => {
  const { records, summary } = await readExport('regret.jsonl')
  expect(records).toEqual([expect.objectContaining({ schemaVersion: 2, type: 'disposition', triggerId: 'reverted', fanout: ['t1'],
    outcome: 'accept', regret: { at: '2026-09-11T00:00:00.000Z', ticketId: 't1', repository: 'acme/widgets', pr: 12,
      sha: '1'.repeat(40), url: `https://github.com/acme/widgets/commit/${'1'.repeat(40)}`,
      message: 'Revert "Fix the header" (#12)' } })])
  expect(summary).toEqual({ schemaVersion: 2, total: 1, records: { decision: 0, disposition: 1 },
    decisionOutcomes: {}, dispositionOutcomes: { accept: 1 } })
  expect(recordIdentifiers(records[0]!)).toEqual(expect.arrayContaining(['reverted', 't1', 'acme/widgets', '1'.repeat(40)]))
  const v2 = JSON.parse(fixture('regret.jsonl').trim()) as Record<string, unknown>
  const regret = v2.regret as Record<string, unknown>
  const v1Failure = rejectedLine(JSON.stringify({ ...v2, schemaVersion: 1 }))
  expect(v1Failure.kind).toBe('contract-violation')
  expect(v1Failure.message).toContain('regret: must be absent in schemaVersion 1')
  expect(rejectedLine(JSON.stringify({ ...v2, regret: { ...regret, at: '2026-09-11T00:00:00Z' } })).message)
    .toContain('regret.at: must be a canonical ISO 8601 UTC timestamp')
  expect(rejectedLine(JSON.stringify({ ...v2, regret: { ...regret, pr: 0 } })).message).toContain('regret.pr')
  expect(rejectedLine(JSON.stringify({ ...v2, regret: { ...regret, extra: true } })).message).toContain('extra')
})

it('fails clearly on malformed JSON, empty lines and non-object records instead of discarding them', async () => {
  const seen: string[] = []
  const malformed = await rejection(consumeExport(chunks(fixture('malformed.jsonl')), {
    onRecord: record => { seen.push(recordOwnId(record)) },
  }))
  expect(seen).toEqual(['d-ignore'])
  expect(malformed.kind).toBe('malformed-json')
  expect(malformed.recordNumber).toBe(2)
  expect(malformed.message).toContain('record 2: malformed JSON')

  const validLine = fixture('decisions.jsonl').split('\n')[0]!
  const blank = await rejection(consumeExport(chunks(`${validLine}\n\n`)))
  expect(blank.kind).toBe('malformed-json')
  expect(blank.recordNumber).toBe(2)
  expect(blank.message).toContain('empty line')

  const notObject = await rejection(consumeExport(chunks('[]\n')))
  expect(notObject.kind).toBe('contract-violation')
  expect(notObject.message).toContain('record must be a JSON object')
})

it('fails on unsupported record types, unsupported schema versions and contract violations', () => {
  const versionLine = fixture('unsupported-version.jsonl').trim()
  expect(() => parseExportLine(versionLine, 1)).toThrowError(ExportContractError)
  try { parseExportLine(versionLine, 1) } catch (error) {
    const failure = error as ExportContractError
    expect(failure.kind).toBe('unsupported-schema-version')
    expect(failure.message).toContain('record 1: unsupported schemaVersion 3 (supported: 1, 2)')
  }
  const typeLine = fixture('unsupported-type.jsonl').trim()
  try { parseExportLine(typeLine, 1) } catch (error) {
    const failure = error as ExportContractError
    expect(failure.kind).toBe('unsupported-record-type')
    expect(failure.message).toContain('unsupported record type "audit"')
  }
  const missingVersion = JSON.stringify({ type: 'decision', id: 'd1' })
  expect(() => parseExportLine(missingVersion, 3)).toThrow(ExportContractError)
  try { parseExportLine(missingVersion, 3) } catch (error) {
    expect((error as ExportContractError).kind).toBe('contract-violation')
    expect((error as ExportContractError).message).toContain('missing required field schemaVersion')
  }
  const stringVersion = JSON.stringify({ schemaVersion: '1', type: 'decision' })
  try { parseExportLine(stringVersion, 4) } catch (error) {
    expect((error as ExportContractError).kind).toBe('contract-violation')
    expect((error as ExportContractError).message).toContain('field schemaVersion must be an integer')
  }
  const badTimestamp = fixture('contract-violation.jsonl').trim()
  try { parseExportLine(badTimestamp, 1) } catch (error) {
    const failure = error as ExportContractError
    expect(failure.kind).toBe('contract-violation')
    expect(failure.message).toContain('at: must be a canonical ISO 8601 UTC timestamp')
  }
  const missingRequired = JSON.parse(fixture('decisions.jsonl').split('\n')[0]!) as Record<string, unknown>
  delete missingRequired.policyVersion
  try { parseExportLine(JSON.stringify(missingRequired), 5) } catch (error) {
    expect((error as ExportContractError).message).toContain('policyVersion')
  }
  const unknownField = { ...JSON.parse(fixture('decisions.jsonl').split('\n')[0]!) as Record<string, unknown>, extra: true }
  try { parseExportLine(JSON.stringify(unknownField), 6) } catch (error) {
    expect((error as ExportContractError).kind).toBe('contract-violation')
    expect((error as ExportContractError).message).toContain('extra')
  }
  const malformedLink = JSON.parse(fixture('decisions.jsonl').split('\n')[0]!) as Record<string, unknown>
  malformedLink.triggers = ['mid']
  try { parseExportLine(JSON.stringify(malformedLink), 7) } catch (error) {
    expect((error as ExportContractError).message).toContain('triggers.0')
  }
  const disposition = JSON.parse(fixture('dispositions.jsonl').split('\n')[0]!) as Record<string, unknown>
  delete disposition.fanout
  try { parseExportLine(JSON.stringify(disposition), 8) } catch (error) {
    expect((error as ExportContractError).message).toContain('fanout')
  }
})

it('requires Decision triggerIds and triggers to align by length and position', () => {
  const base = JSON.parse(fixture('decisions.jsonl').split('\n')[0]!) as Record<string, unknown> & {
    triggerIds: string[]; triggers: Array<{ id: string }>
  }
  expect(parseExportLine(JSON.stringify(base), 1)).toMatchObject({ type: 'decision', triggerIds: ['mid'] })
  const mismatched = { ...base, triggers: [{ ...base.triggers[0]!, id: 'other' }] }
  const mismatchedFailure = rejectedLine(JSON.stringify(mismatched))
  expect(mismatchedFailure.kind).toBe('contract-violation')
  expect(mismatchedFailure.message).toContain('triggers.0.id: must equal triggerIds[0] ("mid")')
  const second = { ...base.triggers[0]!, id: 'second' }
  const swapped = { ...base, triggerIds: ['mid', 'second'], triggers: [second, base.triggers[0]!] }
  const swappedFailure = rejectedLine(JSON.stringify(swapped))
  expect(swappedFailure.kind).toBe('contract-violation')
  expect(swappedFailure.message).toContain('triggers.0.id: must equal triggerIds[0] ("mid")')
  expect(swappedFailure.message).toContain('triggers.1.id: must equal triggerIds[1] ("second")')
  const shortTriggers = { ...base, triggerIds: ['mid', 'second'] }
  const lengthFailure = rejectedLine(JSON.stringify(shortTriggers))
  expect(lengthFailure.kind).toBe('contract-violation')
  expect(lengthFailure.message).toContain('triggers: must have the same length as triggerIds (2)')
  const noTriggers = { ...base, triggerIds: [], triggers: [] }
  expect(parseExportLine(JSON.stringify(noTriggers), 1)).toMatchObject({ triggerIds: [], triggers: [] })
  const shortIds = { ...base, triggerIds: [] }
  const shortIdsFailure = rejectedLine(JSON.stringify(shortIds))
  expect(shortIdsFailure.kind).toBe('contract-violation')
  expect(shortIdsFailure.message).toContain('triggers: must have the same length as triggerIds (0)')
})

it('validates linked disposition metadata as a complete/absent group and the filtered case', () => {
  const complete = JSON.parse(fixture('dispositions.jsonl').split('\n')[0]!) as Record<string, unknown>
  const filtered = JSON.parse(fixture('dispositions.jsonl').split('\n')[1]!) as Record<string, unknown>
  const absent = JSON.parse(fixture('optional-linked.jsonl').split('\n')[1]!) as Record<string, unknown>
  expect(parseExportLine(JSON.stringify(complete), 1)).toMatchObject({ outcome: 'accept', strength: 'explicit', policyVersion: 'p1' })
  expect(parseExportLine(JSON.stringify(filtered), 1)).toMatchObject({ outcome: 'filtered', filtered: { code: 'not_a_member' } })
  expect(parseExportLine(JSON.stringify(absent), 1)).not.toHaveProperty('outcome')

  // Every non-empty proper subset of outcome/strength/policyVersion is a partial group and must fail.
  for (let mask = 1; mask < 7; mask += 1) {
    const partial = { ...complete }
    if (!(mask & 1)) delete partial.outcome
    if (!(mask & 2)) delete partial.strength
    if (!(mask & 4)) delete partial.policyVersion
    const failure = rejectedLine(JSON.stringify(partial))
    expect(failure.kind).toBe('contract-violation')
    expect(failure.message).toContain('record 1:')
  }
  const partialOutcomeOnly = { ...complete }
  delete partialOutcomeOnly.strength
  delete partialOutcomeOnly.policyVersion
  const partialFailure = rejectedLine(JSON.stringify(partialOutcomeOnly))
  expect(partialFailure.message).toContain('strength: is required')
  expect(partialFailure.message).toContain('policyVersion: is required')

  const filteredWithoutOutcome = { ...filtered }
  delete filteredWithoutOutcome.outcome
  const noOutcomeFailure = rejectedLine(JSON.stringify(filteredWithoutOutcome))
  expect(noOutcomeFailure.kind).toBe('contract-violation')
  expect(noOutcomeFailure.message).toContain('outcome: must be "filtered" when filtered is present')
  const outcomeFilteredWithoutReason = { ...filtered }
  delete outcomeFilteredWithoutReason.filtered
  const noReasonFailure = rejectedLine(JSON.stringify(outcomeFilteredWithoutReason))
  expect(noReasonFailure.kind).toBe('contract-violation')
  expect(noReasonFailure.message).toContain('filtered: is required when outcome is "filtered"')
  const filteredWithMetadata = { ...filtered, strength: 'explicit', policyVersion: 'p1' }
  const metadataFailure = rejectedLine(JSON.stringify(filteredWithMetadata))
  expect(metadataFailure.message).toContain('strength: must be absent when outcome is "filtered"')
  expect(metadataFailure.message).toContain('policyVersion: must be absent when outcome is "filtered"')
  const filteredWithDecisionOutcome = { ...complete, filtered: { code: 'not_a_member' } }
  const filteredDecisionFailure = rejectedLine(JSON.stringify(filteredWithDecisionOutcome))
  expect(filteredDecisionFailure.message).toContain('outcome: must be "filtered" when filtered is present')
})

it('enforces canonical timestamps on embedded trigger and hand-back timestamps too', () => {
  const decision = JSON.parse(fixture('decisions.jsonl').split('\n')[0]!) as {
    triggers: Array<Record<string, unknown>>
  }
  const looseTriggerTime = { ...decision, triggers: [{ ...decision.triggers[0]!, at: '2026-09-10T00:00:00Z' }] }
  const triggerTimeFailure = rejectedLine(JSON.stringify(looseTriggerTime))
  expect(triggerTimeFailure.kind).toBe('contract-violation')
  expect(triggerTimeFailure.message).toContain('triggers.0.at: must be a canonical ISO 8601 UTC timestamp')
  const unparseableTriggerTime = { ...decision, triggers: [{ ...decision.triggers[0]!, at: 'not-a-date' }] }
  expect(rejectedLine(JSON.stringify(unparseableTriggerTime)).message).toContain('triggers.0.at: must be a canonical ISO 8601 UTC timestamp')

  const disposition = JSON.parse(fixture('optional-linked.jsonl').split('\n')[2]!) as {
    handbacks: Array<Record<string, unknown>>
  }
  const looseHandback = { ...disposition, handbacks: [{ ...disposition.handbacks[0]!, at: '2026-09-10 00:04:05' }] }
  const handbackFailure = rejectedLine(JSON.stringify(looseHandback))
  expect(handbackFailure.kind).toBe('contract-violation')
  expect(handbackFailure.message).toContain('handbacks.0.at: must be a canonical ISO 8601 UTC timestamp')
})

it('validates records incrementally and bounds per-line memory', async () => {
  const [first, second] = fixture('decisions.jsonl').trimEnd().split('\n') as [string, string]
  const events: string[] = []
  const source = (async function* () {
    yield `${first}\n`
    events.push('requested-second-chunk')
    yield `${second}\n`
  })()
  const result = await consumeExport(source, { onRecord: () => { events.push('processed-record') } })
  // The first record is processed before the next chunk is requested: the stream is not buffered as a whole.
  expect(events).toEqual(['processed-record', 'requested-second-chunk', 'processed-record'])
  expect(result.summary.total).toBe(2)

  // A callback failure propagates unchanged and still closes the source iterator.
  let sourceClosed = false
  const callbackFailure = new Error('stdout write failed')
  const callbackSource = (async function* () {
    try {
      yield `${first}\n`
      yield `${second}\n`
    } finally { sourceClosed = true }
  })()
  const observedCallbackError = await consumeExport(callbackSource, { onRecord: () => { throw callbackFailure } })
    .then(() => undefined, error => error as unknown)
  expect(observedCallbackError).toBe(callbackFailure)
  expect((observedCallbackError as Error).message).toBe('stdout write failed')
  expect(sourceClosed).toBe(true)

  // Source/decoder failures are still wrapped as export stream read errors.
  const sourceFailure = await consumeExport((async function* () {
    yield `${first}\n`
    throw new Error('socket reset')
  })()).then(() => undefined, error => error as unknown)
  expect(sourceFailure).toBeInstanceOf(ConsumerError)
  expect((sourceFailure as ConsumerError).message).toContain('failed while reading the export stream: socket reset')
  const decoderFailure = await consumeExport((async function* () { yield Uint8Array.from([0xff]) })())
    .then(() => undefined, error => error as unknown)
  expect(decoderFailure).toBeInstanceOf(ConsumerError)
  expect((decoderFailure as ConsumerError).message).toContain('failed while reading the export stream')

  const tooLong = await rejection(consumeExport(chunks('12345'), { maxLineChars: 4 }))
  expect(tooLong.kind).toBe('line-too-long')
  expect(tooLong.message).toContain('line exceeds 4 characters')
  const tooLongWithNewline = await rejection(consumeExport(chunks('1234567890\n{}'), { maxLineChars: 4 }))
  expect(tooLongWithNewline.kind).toBe('line-too-long')
  expect(tooLongWithNewline.message).toContain('record 1')
  const multiChunk = await rejection(consumeExport(chunks('123', '456'), { maxLineChars: 4 }))
  expect(multiChunk.kind).toBe('line-too-long')
  expect(multiChunk.message).toContain('record 1')
})

it('bounds retained line buffering for one oversized chunk of many short records', async () => {
  const lineFor = (index: number): string => JSON.stringify({ schemaVersion: 1, type: 'disposition', triggerId: `t-${index}`,
    at: '2026-09-10T00:00:00.000Z', fanout: [] })
  const recordCount = 2000
  const lineLength = lineFor(0).length
  const maxLineChars = lineLength + 8
  const body = `${Array.from({ length: recordCount }, (_, index) => lineFor(index)).join('\n')}\n`
  // The chunk is far larger than the line limit, but every individual record fits the limit.
  expect(body.length).toBeGreaterThan(maxLineChars * 100)
  const seen: string[] = []
  const result = await consumeExport(chunks(body), { maxLineChars, onRecord: (record) => { seen.push(recordOwnId(record)) } })
  expect(result.summary.total).toBe(recordCount)
  expect(result.summary.records).toEqual({ decision: 0, disposition: recordCount })
  expect(seen[0]).toBe('t-0')
  expect(seen.at(-1)).toBe(`t-${recordCount - 1}`)
})

it('builds loopback export URLs and reads the existing management token with fail-closed checks', () => {
  expect(exportUrl('http://127.0.0.1:3082', { since: '2026-09-01T00:00:00.000Z' }).toString())
    .toBe('http://127.0.0.1:3082/orchestrator/api/decisions/export?since=2026-09-01T00%3A00%3A00.000Z')
  expect(() => exportUrl('http://example.com:3082')).toThrow('loopback')
  expect(() => exportUrl('https://127.0.0.1:3082')).toThrow('http://')
  expect(() => exportUrl('http://user:pass@127.0.0.1:3082')).toThrow('credentials')
  expect(() => exportUrl('http://127.0.0.1:3082/some/path')).toThrow('origin')

  const directory = mkdtempSync(join(tmpdir(), 'export-consumer-token-'))
  try {
    const stateDir = join(directory, 'state')
    mkdirSync(stateDir, { mode: 0o700 })
    const token = Buffer.alloc(32, 5).toString('base64url')
    expect(() => readManagementToken('relative/state')).toThrow('absolute path')
    expect(() => readManagementToken(`${stateDir}/../state`)).toThrow('..')
    expect(() => readManagementToken(stateDir)).toThrow('missing')
    const path = join(stateDir, 'management-token')
    writeFileSync(path, token, { mode: 0o600 })
    chmodSync(path, 0o600)
    expect(readManagementToken(stateDir)).toBe(token)
    chmodSync(path, 0o644)
    expect(() => readManagementToken(stateDir)).toThrow('insecure permissions')
    chmodSync(path, 0o600)
    writeFileSync(path, 'a'.repeat(129), { mode: 0o600 })
    chmodSync(path, 0o600)
    expect(() => readManagementToken(stateDir)).toThrow('malformed')
    writeFileSync(path, token, { mode: 0o600 })
    chmodSync(path, 0o600)
    chmodSync(stateDir, 0o755)
    expect(() => readManagementToken(stateDir)).toThrow(/state directory .*insecure permissions/i)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    execFile(process.execPath, [CONSUMER, ...args], { timeout: 20_000, env: {
      ...process.env, DSH_SUPERAGENT_PROFILE: '', DSH_SUPERAGENT_URL: '',
    } }, (error, stdout, stderr) => resolve({
      code: typeof error?.code === 'number' ? error.code : 0, stdout, stderr,
    }))
  })
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
type MountedRoute = { kind: string; path: string; handler: Handler }

it('streams and validates the real export endpoint over HTTP with the existing token boundary', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'decision-export-consumer-'))
  const stateDir = join(directory, 'state')
  mkdirSync(stateDir, { mode: 0o700 })
  const store = new Store(join(stateDir, 'orchestrator.sqlite'))
  const managementToken = new ManagementToken(stateDir)
  managementToken.initialize()
  const routes: MountedRoute[] = []
  let server: ReturnType<typeof createServer> | undefined
  try {
    const alice = { source: 'github', id: 'alice' }
    const trigger = (id: string, at: string, text: string) => ({ id, source: 'github',
      threads: [{ source: 'github', id: `acme/widgets#${id}` }], actor: alice, human: true, at, text,
      url: `https://github.com/acme/widgets/issues/${id}`, meta: {} })
    store.triggers.save(trigger('early', '2026-08-01T00:00:00.000Z', 'early request'))
    store.triggers.saveDisposition('early', { filtered: { code: 'not_a_member' }, fanout: [], at: '2026-08-01T00:00:01.000Z' })
    store.triggers.save(trigger('mid', '2026-09-10T00:00:00.000Z', 'fix the header'))
    store.triggers.saveDisposition('mid', { decisionId: 'd-mid', evalId: 'e-mid', fanout: ['t1'], at: '2026-09-10T00:00:01.000Z',
      regret: { at: '2026-09-12T00:00:00.000Z', ticketId: 't1', repository: 'acme/widgets', pr: 10,
        sha: 'a'.repeat(40), message: 'Revert "fix the header" (#10)' } })
    store.decisions.save({ id: 'd-mid', evalId: 'e-mid', threadKey: 'github:acme/widgets#mid', triggerIds: ['mid'],
      policyVersion: 'p1', at: '2026-09-10T00:01:00.000Z', kind: 'accept',
      reason: [{ code: 'said', values: { text: 'please' } }], strength: 'explicit', ticketId: 't1',
      mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'mention' },
        actor: alice, scope: 'Fix the header' } })
    store.triggers.save(trigger('late', '2026-10-20T00:00:00.000Z', 'later request'))
    store.decisions.save({ id: 'd-late', evalId: 'e-late', threadKey: 'github:acme/widgets#late', triggerIds: ['late'],
      policyVersion: 'p2', at: '2026-10-20T00:01:00.000Z', kind: 'ignore', reason: [{ code: 'noRuleMatched' }], strength: 'inferred' })

    server = createServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
      const route = routes.find(item => item.kind === 'exact' && item.path === pathname)
        ?? routes.filter(item => item.kind === 'prefix' && (pathname === item.path || pathname.startsWith(`${item.path}/`)))
          .sort((left, right) => right.path.length - left.path.length)[0]
      if (!route) { res.writeHead(404); res.end(); return }
      void route.handler(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); if (!res.writableEnded) res.end() })
    })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const ctx = { webServer: { host: '127.0.0.1', port, getOrigin: () => `http://127.0.0.1:${port}`, register: (route: MountedRoute) => { routes.push(route); return () => {} } } }
    registerHttp(ctx as never, { ready: Promise.resolve(), managementToken, store } as never)
    const url = `http://127.0.0.1:${port}`
    const range = ['--since', '2026-09-01T00:00:00.000Z', '--until', '2026-10-01T00:00:00.000Z']

    const summary = await runCli(['--url', url, '--state-dir', stateDir, ...range])
    expect(summary.stderr).toBe('')
    expect(summary.code).toBe(0)
    expect(summary.stdout).toContain('Decision export summary (schemaVersion 2)')
    expect(summary.stdout).toContain('Records: 2 total (decision 1, disposition 1)')
    expect(summary.stdout).toContain('Decision outcomes: accept 1')
    expect(summary.stdout).toContain('Disposition outcomes: accept 1')

    const recordLookup = await runCli(['--url', url, '--state-dir', stateDir, ...range, '--record-id', 'd-mid'])
    expect(recordLookup.code).toBe(0)
    const recordLines = recordLookup.stdout.trimEnd().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    expect(recordLines).toHaveLength(1)
    expect(recordLines[0]).toMatchObject({ schemaVersion: 2, type: 'decision', id: 'd-mid', outcome: 'accept' })
    expect(recordLookup.stderr).toContain('Matched 1 of 2 records.')
    expect(recordLookup.stderr).toContain('Decision export summary (schemaVersion 2)')

    const relatedLookup = await runCli(['--url', url, '--state-dir', stateDir, ...range, '--related-id', 't1'])
    expect(relatedLookup.code).toBe(0)
    const relatedLines = relatedLookup.stdout.trimEnd().split('\n').map(line => JSON.parse(line) as { type: string; at: string
      regret?: Record<string, unknown> })
    expect(relatedLines.map(line => line.type)).toEqual(['disposition', 'decision'])
    expect(relatedLines[0]!.at <= relatedLines[1]!.at).toBe(true)
    expect(relatedLines[0]!.regret).toMatchObject({ ticketId: 't1', pr: 10, sha: 'a'.repeat(40) })
    expect(relatedLookup.stderr).toContain('Matched 2 of 2 records.')

    // A wrong token is rejected by the existing endpoint boundary; the token itself never appears in the error.
    const wrongState = join(directory, 'wrong-state')
    mkdirSync(wrongState, { mode: 0o700 })
    const wrongToken = Buffer.alloc(32, 9).toString('base64url')
    writeFileSync(join(wrongState, 'management-token'), wrongToken, { mode: 0o600 })
    chmodSync(join(wrongState, 'management-token'), 0o600)
    const unauthorized = await runCli(['--url', url, '--state-dir', wrongState, ...range])
    expect(unauthorized.code).toBe(1)
    expect(unauthorized.stdout).toBe('')
    expect(unauthorized.stderr).toContain('failed with HTTP 401')
    expect(unauthorized.stderr).not.toContain(wrongToken)
    expect(unauthorized.stderr).not.toContain(managementToken.read())
  } finally {
    store.close()
    if (server) {
      server.closeAllConnections()
      await new Promise<void>(resolve => server!.close(() => resolve()))
    }
    rmSync(directory, { recursive: true, force: true })
  }
})

it('fails closed from the CLI on redirects and unexpected media types', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'decision-export-http-errors-'))
  const stateDir = join(directory, 'state')
  mkdirSync(stateDir, { mode: 0o700 })
  const token = Buffer.alloc(32, 4).toString('base64url')
  writeFileSync(join(stateDir, 'management-token'), token, { mode: 0o600 })
  chmodSync(join(stateDir, 'management-token'), 0o600)
  let mode: 'redirect' | 'json' = 'redirect'
  let requests = 0
  const server = createServer((req, res) => {
    // The consumer presents the token file's secret as the service credential.
    expect(req.headers.authorization).toBe(`Bearer management-token-${token}`)
    requests += 1
    if (mode === 'redirect') {
      res.writeHead(302, { location: '/elsewhere' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const redirected = await runCli(['--url', url, '--state-dir', stateDir])
    expect(redirected.code).toBe(1)
    expect(redirected.stdout).toBe('')
    expect(redirected.stderr).toContain('was redirected (HTTP 302); refusing to follow')
    expect(requests).toBe(1)
    mode = 'json'
    requests = 0
    const wrongType = await runCli(['--url', url, '--state-dir', stateDir])
    expect(wrongType.code).toBe(1)
    expect(wrongType.stdout).toBe('')
    expect(wrongType.stderr).toContain('Unexpected response content type "application/json"; expected application/x-ndjson')
    expect(requests).toBe(1)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
})

it('fails clearly from the CLI on malformed or unsupported records without printing a false summary', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'decision-export-bad-server-'))
  const stateDir = join(directory, 'state')
  mkdirSync(stateDir, { mode: 0o700 })
  const token = Buffer.alloc(32, 3).toString('base64url')
  writeFileSync(join(stateDir, 'management-token'), token, { mode: 0o600 })
  chmodSync(join(stateDir, 'management-token'), 0o600)
  const responses = [fixture('malformed.jsonl'), fixture('unsupported-version.jsonl'), fixture('unsupported-type.jsonl'), fixture('contract-violation.jsonl')]
  let index = 0
  const server = createServer((req, res) => {
    // The consumer presents the token file's secret as the service credential.
    expect(req.headers.authorization).toBe(`Bearer management-token-${token}`)
    expect(req.headers['x-orchestrator-request']).toBe('1')
    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' })
    res.end(responses[index++] ?? '')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    const badProfile = await runCli(['--profile', 'bad/name', '--url', url, '--state-dir', stateDir])
    expect(badProfile.code).toBe(1)
    expect(badProfile.stderr).toContain('Invalid profile name')
    const malformed = await runCli(['--url', url, '--state-dir', stateDir])
    expect(malformed.code).toBe(1)
    expect(malformed.stdout).toBe('')
    expect(malformed.stderr).toContain('record 2: malformed JSON')
    const unsupportedVersion = await runCli(['--url', url, '--state-dir', stateDir])
    expect(unsupportedVersion.code).toBe(1)
    expect(unsupportedVersion.stderr).toContain('record 1: unsupported schemaVersion 3 (supported: 1, 2)')
    const unsupportedType = await runCli(['--url', url, '--state-dir', stateDir])
    expect(unsupportedType.code).toBe(1)
    expect(unsupportedType.stderr).toContain('unsupported record type "audit"')
    const violation = await runCli(['--url', url, '--state-dir', stateDir])
    expect(violation.code).toBe(1)
    expect(violation.stderr).toContain('at: must be a canonical ISO 8601 UTC timestamp')
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
})
