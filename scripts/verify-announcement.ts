#!/usr/bin/env node
/**
 * Read-only verifier for a runtime-evolution announcement (design record 024 §5, issue #271).
 *
 *   node scripts/verify-announcement.ts --announcement <dsh-runtime-announcement.json> \
 *     --evidence <announcement-evidence.json> --anchor <announcement-anchor.json> [--store <dir>] [--now <ts>] [--json]
 *
 * The operator discovers the announcement out of band (the release assets, or the participant's existing federation surface),
 * verifies the Sigstore evidence with its own `cosign`, records what those tools answered in the evidence file, and runs this
 * verifier. It decides whether the announcement is a verified adoption candidate for this receiver and writes one split receipt
 * into the store: `verified` facts and `claims`, kept apart (§5.6).
 *
 * What it does, exactly:
 *
 * - reads the announcement, the evidence file, the anchor and the store; it fetches nothing and runs no tool;
 * - verifies the signer anchor, the manifest and image digests, the manifest's own compatibility, the sequence with its scope, and
 *   replay/conflict against the store's retained records and adopted-release record (`src/release/announcement-policy.ts`);
 * - writes at most two files inside `--store`: one receipt, de-duplicated by `(announcement_id, publisher, signer, key_id)`, and —
 *   only for a verified outcome — one retained record. Nothing else on the host changes: no image is pulled, no container starts, no
 *   runtime restarts, no adopted-release record or pin is written, and adoption stays a person's decision.
 *
 * Exit status: 0 verified, 1 refused, 2 bad invocation or unreadable input. A refusal is still recorded with the same care as an
 * acceptance (§5.5.7), so the store gains a refused receipt and no record. `--now` defaults to the machine clock and exists so a
 * test — or an operator reproducing a decision — supplies the instant the check ran against.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { ANNOUNCEMENT_BUNDLE_ASSET, readAnnouncementText, type RuntimeAnnouncement } from '../src/release/announcement.ts'
import {
  verifyAnnouncement, type AnnouncementEvidence, type AnnouncementReading, type AnnouncementTrustAnchor, type ReceiverFacts, type VerifiedAnnouncementFacts,
} from '../src/release/announcement-policy.ts'
import {
  buildReceipt, buildVerifiedRecord, LOCAL_STORE_LIMITATION, openStore, policyRecords, readAdoptedRecord, readStore,
  RECEIPT_DIRECTORY, RECORD_DIRECTORY, documentText, receiptFileName, receiptKeyOf, storeReceipt, storeVerifiedRecord,
  ReceiptStoreError, type AnnouncementReceipt, type ReceiptStore,
} from '../src/release/announcement-receipt.ts'
import { ManifestError, parseManifestText, parseSemVer, type ReleaseManifest } from '../src/release/manifest.ts'
import { readPin } from '../src/federation/trust.ts'

/** The exit statuses the issue fixes: verified, refused, bad input. */
export const VERIFIED = 0
export const REFUSED = 1
export const USAGE = 2

const USAGE_TEXT = `usage: verify-announcement.ts --announcement <dsh-runtime-announcement.json> --evidence <announcement-evidence.json> --anchor <announcement-anchor.json> [--store <dir>] [--now <instant>] [--json]
  --announcement  the signed announcement asset (required)
  --evidence      what this receiver's own tools observed: the release manifest assets, the bundle results and the tools (required)
  --anchor        the pinned release workflow and participant key sets (required)
  --store         the announcement store to read and to write the receipt into (default: .announcements)
  --now           the instant to verify at, ISO-8601 UTC with milliseconds (default: the machine clock)
  --json          print one JSON document instead of a summary`

/** A wrong invocation or an input this tool cannot read: printed as one line, and the run exits with `USAGE`. */
export class UsageError extends Error {
  constructor(message: string) { super(message); this.name = 'UsageError' }
}

const Asset = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/, 'Use a GitHub Release asset name')
const Identity = z.string().min(1).max(400)
const Instant = z.string().refine((value) => {
  const millis = Date.parse(value)
  return Number.isFinite(millis) && new Date(millis).toISOString() === value
}, 'Use an ISO-8601 UTC timestamp with millisecond precision')

/**
 * The evidence file: the release assets as this receiver fetched them and the results its own tools reported. Every member is
 * required and strict: a missing bundle result is not an "unchecked" result, it is a file that does not say what happened.
 */
export const EvidenceFileSchema = z.object({
  schema: z.literal('dsh-runtime-announcement-evidence/v1'),
  manifest: z.object({
    asset: Asset,
    /** The readable `dsh-runtime-release.json`, verbatim. */
    text: z.string().min(1).max(2_000_000),
  }).strict(),
  signed_manifest: z.object({ asset: Asset, base64: z.string().min(1).max(2_000_000) }).strict(),
  manifest_bundle: z.object({ asset: Asset, verified: z.boolean() }).strict(),
  announcement_bundle: z.object({ asset: Asset.refine(value => value === ANNOUNCEMENT_BUNDLE_ASSET, `Use ${ANNOUNCEMENT_BUNDLE_ASSET}`), verified: z.boolean() }).strict(),
  image_signature: z.object({ verified: z.boolean(), identity: Identity, issuer: Identity.nullable() }).strict().optional(),
  participant_signature: z.string().max(400).optional(),
  tools: z.array(z.string().min(1).max(200)).min(1).max(16),
}).strict()

/**
 * The anchor file: the pinned release workflow identity (or null while the release identity is unpinned, which admits no
 * release-workflow signer), the participant key pins, and this receiver's own facts. The pinned keys are `federation-pin`
 * documents read through the trust surface's own reader, so one artifact pins both surfaces.
 */
export const AnchorFileSchema = z.object({
  schema: z.literal('dsh-runtime-announcement-anchor/v1'),
  release_workflow: z.object({
    repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Use owner/name'),
    workflow: z.string().regex(/^\.github\/workflows\/[A-Za-z0-9._-]+\.ya?ml$/, 'Use .github/workflows/<file>.yml'),
  }).strict().nullable(),
  participant_pins: z.array(z.object({
    participant_id: z.string().regex(/^participant:[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/, 'Use participant:<owner>/<name>'),
    pin: z.unknown(),
  }).strict()).max(64),
  receiver: z.object({
    platform: z.string().min(1).max(40),
    node_version: z.string().min(1).max(40).refine(value => parseSemVer(value) !== null, 'Use a SemVer version'),
    dsh_version: z.string().min(1).max(40).refine(value => parseSemVer(value) !== null, 'Use a SemVer version'),
    broker_protocol: z.string().regex(/^(0|[1-9]\d*)(?:\.(0|[1-9]\d*)){0,2}$/, 'Use a dot-separated numeric protocol version'),
  }).strict(),
}).strict()
export type AnchorFile = z.infer<typeof AnchorFileSchema>

/** What one run decided and what it wrote; the `--json` document. */
export interface Report {
  schema: 'dsh-runtime-announcement-verification/v1'
  decision: 'verified' | 'refused'
  announcement_id: string | null
  expired: boolean
  /** Whether the announcement was retained as context: an expired document, recorded and never grounds for adoption. */
  context: boolean
  refusals: { code: string, detail: string }[]
  /** The receipt the store answers for this tuple, read back through its schema: stored now or found already there. */
  /** The receipt the store answers for this tuple; null for an expired announcement, which is retained as a context record only. */
  receipt: { file: string, created: boolean, repeated: boolean, document: AnnouncementReceipt } | null
  record: { file: string, created: boolean } | null
  store: string
  effects: { wrote_outside_store: false, pulled_image: false, restarted_runtime: false, wrote_adopted_release: false, mutated_host: false }
  limitation: typeof LOCAL_STORE_LIMITATION
}

/** One input file, read by the operator's own command-line path and named in its refusals. */
export function readText(path: string, name: string): string {
  // NOSONAR(S8707): the path is the operator's own command-line argument to this local read-only CLI, never remote or model-supplied
  // content; this function reads that file and decides nothing by the path itself.
  try { return readFileSync(path, 'utf8') } // NOSONAR(S8707)
  catch (error) { throw new UsageError(`${name}: unreadable (${error instanceof Error ? error.message : String(error)})`) }
}

export function parseJson(text: string, name: string): unknown {
  try { return JSON.parse(text) }
  catch { throw new UsageError(`${name}: not JSON`) }
}

/** The first issue of a schema failure, as one sentence naming the member. */
const firstIssue = (error: { issues?: { path: PropertyKey[], message: string }[] }, name: string): string => {
  const issue = error.issues?.[0]
  return `${name}: ${issue?.path.map(String).join('.') || 'document'}: ${issue?.message ?? 'invalid'}`
}

/** Reads one input through its schema, naming the first member that failed. */
function readDocument<T>(path: string, name: string, schema: z.ZodType<T>): T {
  const text = readText(path, name)
  const value = parseJson(text, name)
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new UsageError(firstIssue(parsed.error, name))
  return parsed.data
}

/** The anchor file as the policy's anchors: each participant pin is read by the trust surface, and an unreadable pin is a usage error. */
export function anchorOf(anchor: AnchorFile): AnnouncementTrustAnchor {
  const participantPins: AnnouncementTrustAnchor['participant_pins'] = {}
  for (const entry of anchor.participant_pins) {
    const read = readPin(entry.pin)
    if (!read.ok) throw new UsageError(`anchor: participant ${entry.participant_id}: the pin is not readable (${read.failure}: ${read.detail})`)
    if (entry.participant_id in participantPins) throw new UsageError(`anchor: participant ${entry.participant_id} is pinned twice`)
    participantPins[entry.participant_id] = read.pin
  }
  return { release_workflow: anchor.release_workflow === null ? null : { ...anchor.release_workflow }, participant_pins: participantPins }
}

/** Runs one verification over files: reads, decides, writes the receipt (and a record for a verified outcome) and reports. */
/** What one run needs to decide: the inputs, parsed, and the receiver's facts. */
interface Prepared {
  evidence: AnnouncementEvidence
  anchor: AnnouncementTrustAnchor
  store: ReceiptStore
  receiver: ReceiverFacts
}

/**
 * Prepares one run: the inputs through their schemas, the store opened and read whole, and the receiver's facts from what the store keeps.
 * It answers a refusal report instead of the prepared run when the store cannot be read whole, because the records are the operands of
 * every sequence check and an ambiguous store decides nothing (§5.1).
 */
function prepare(options: { evidence: unknown, anchor: AnchorFile, store: string, now: string }): Prepared | Report {
  const evidence: AnnouncementEvidence = EvidenceFileSchema.parse(options.evidence)
  const anchor = anchorOf(options.anchor)
  const store = openStore(resolve(options.store))
  const contents = readStore(store)
  // A store that refuses this run names the document it was about, when the store already knows one: the report keeps an id a reader can
  // look up, and an expired context record still resolves.
  const announced = contents.records[0]?.announcement_id ?? null
  if (contents.invalid.length > 0) return { ...emptyReport(options.store), announcement_id: announced, refusals: contents.invalid.map(entry => ({ code: 'store_invalid' as const, detail: `${entry.file}: ${entry.reason}` })) }
  try {
    const receiver: ReceiverFacts = {
      observed_at: options.now,
      platform: options.anchor.receiver.platform,
      node_version: options.anchor.receiver.node_version,
      dsh_version: options.anchor.receiver.dsh_version,
      broker_protocol: options.anchor.receiver.broker_protocol,
      verified_records: policyRecords(contents.records),
      adopted: readAdoptedRecord(store),
    }
    return { evidence, anchor, store, receiver }
  } catch (error) {
    if (!(error instanceof ReceiptStoreError)) throw error
    return { ...emptyReport(options.store), announcement_id: announced, refusals: [{ code: 'store_invalid', detail: error.message }] }
  }
}

/** Runs one verification over files: reads, decides, writes the receipt (and the record) and reports. */
export function verifyAnnouncementFiles(options: {
  announcement: string
  evidence: unknown
  anchor: AnchorFile
  store: string
  now: string
}): Report {
  const prepared = prepare({ evidence: options.evidence, anchor: options.anchor, store: options.store, now: options.now })
  if (!('receiver' in prepared)) return prepared
  const { evidence, anchor, store, receiver } = prepared
  const outcome = verifyAnnouncement({ announcement: options.announcement, evidence, anchor, receiver })
  if (outcome.announcement === null) {
    return { ...emptyReport(options.store), announcement_id: null, refusals: (outcome.verified ? [] : outcome.refusals).map(refusal => ({ ...refusal })) }
  }
  return decide(outcome, evidence, receiver, store, options.store)
}

/**
 * The facts an expired announcement is retained as context with (§5.1, §5.2): the document's own signer and digests, the manifest's
 * compatibility and the floor the sequence checks read. Its record says `context`, which no updater adopts, and the receipt that would
 * have been adoption grounds is never written. The manifest is read again here rather than carried from the policy's refusal, which
 * keeps its own internals private; a manifest the schema refuses was already a refusal of the document.
 */
function contextFacts(announcement: RuntimeAnnouncement, manifest: ReleaseManifest, evidence: AnnouncementEvidence, receiver: ReceiverFacts, floor: VerifiedAnnouncementFacts['floor']): VerifiedAnnouncementFacts {
  return {
    verification: 'announcement-signature+release-manifest',
    signer: { kind: announcement.signer.kind, identity: announcement.signer.identity, issuer: announcement.signer.issuer, key_id: announcement.signer.kind === 'participant-key' ? announcement.signer.key_id : null },
    verified_at: new Date(Math.max(Date.parse(announcement.issued_at), Date.parse(receiver.observed_at))).toISOString(),
    tools: [...evidence.tools],
    manifest_digest: announcement.release.manifest_digest,
    image_repository: announcement.release.image_repository,
    image_digest: announcement.release.image_digest,
    compatibility: { dsh: manifest.dsh, node: manifest.node, broker_protocol: manifest.broker_protocol, platform: manifest.platform },
    release_sequence: announcement.release.release_sequence,
    sequence_scope: announcement.release.sequence_scope,
    floor: floor.map(entry => ({ ...entry })),
  }
}

/**
 * The decision over one observed reading, and what it leaves in the store: a verified receipt and record, a refused receipt, an answered
 * replay, or a context record for an expired announcement (§5.1, §5.2, §5.6).
 */
function decide(outcome: AnnouncementReading, evidence: AnnouncementEvidence, receiver: ReceiverFacts, store: ReceiptStore, root: string): Report {
  const announcement = outcome.announcement
  if (announcement === null) return { ...emptyReport(root), announcement_id: null, refusals: [] }
  const observations = outcome.verified ? [] : outcome.refusals
  // §5.2: an expired announcement is context. A document whose only reasons are the expiry and a replay of the record it already has is
  // retained as a `context` record (the record survives expiry, §5.1), and no receipt that could read as adoption grounds is written for
  // it. A document that fails anything else has already been refused for that reason and gets no record.
  const expired = observations.some(refusal => refusal.code === 'announcement_expired')
  const context = expired && observations.every(refusal => refusal.code === 'announcement_expired' || refusal.code === 'sequence_duplicate')
  const signer = {
    kind: announcement.signer.kind,
    identity: announcement.signer.identity,
    issuer: announcement.signer.issuer,
    key_id: announcement.signer.kind === 'participant-key' ? announcement.signer.key_id : null,
  }
  const facts = outcome.verified ? outcome.facts : null
  // A replay of a verified announcement is the same outcome, not a second adoption: the stored verified receipt answers it and nothing is
  // written again (§5.6), while the reason is still reported. A document that now fails another check is refused for that reason, so a
  // stored receipt answers only a document whose one refusal is the replay itself.
  const replayOnly = !outcome.verified && !context && observations.length === 1 && observations[0]?.code === 'sequence_duplicate'
  const answered = replayOnly ? storedReceipt(store, announcement) : null
  const replay = answered !== null && answered.decision === 'verified'
  const decision: 'verified' | 'refused' = outcome.verified || replay ? 'verified' : 'refused'
  // The receipt this outcome would store: a replay keeps the one already there, and an expired announcement has none (it is context).
  const receipt: AnnouncementReceipt | null = context ? null : outcome.verified || answered === null
    ? buildReceipt({ announcement, signer, facts, refusals: observations, expired: outcome.expired })
    : answered
  // A replay is answered by the receipt already stored; every other outcome stores its receipt once, so a second run never rewrites the
  // history the first one recorded.
  let stored: { file: string, created: boolean, document: AnnouncementReceipt } | null = null
  if (receipt !== null && !replay) {
    const written = storeReceipt(store, receipt)
    stored = { file: written.file, created: written.created, document: written.receipt }
  } else if (receipt !== null) {
    stored = { file: receiptFileName(receiptKeyOf({ announcement_id: receipt.announcement_id, publisher: receipt.publisher, signer: { identity: receipt.signer.identity, key_id: receipt.signer.key_id } })), created: false, document: receipt }
  }
  // A refused document is duplicated against the refusal already stored for it: the same code, the same reason.
  const repeated = receipt !== null && stored !== null && receipt.decision === 'refused' && documentText(stored.document) === documentText(receipt)
  const record = recordOf({ announcement, facts, context, evidence, receiver, store })
  return {
    schema: 'dsh-runtime-announcement-verification/v1',
    decision,
    announcement_id: announcement.announcement_id,
    expired,
    context,
    refusals: observations.map(refusal => ({ ...refusal })),
    receipt: stored === null ? null : { file: `${RECEIPT_DIRECTORY}/${stored.file}`, created: stored.created, repeated, document: stored.document },
    record,
    store: resolve(root),
    effects: { wrote_outside_store: false, pulled_image: false, restarted_runtime: false, wrote_adopted_release: false, mutated_host: false },
    limitation: LOCAL_STORE_LIMITATION,
  }
}

/** The record of one outcome: a `verified` record of a verified reading, a `context` record of an expired one, nothing for a refusal. */
function recordOf(input: { announcement: RuntimeAnnouncement, facts: VerifiedAnnouncementFacts | null, context: boolean, evidence: AnnouncementEvidence, receiver: ReceiverFacts, store: ReceiptStore }): Report['record'] {
  if (input.context) {
    // §5.1: the record of an expired announcement survives expiry and says so. Its facts are the document's own digests and signer and the
    // manifest's compatibility, and the record says `context`: a host updater never adopts it.
    const manifest = parseManifestText(input.evidence.manifest.text)
    const written = storeVerifiedRecord(input.store, buildVerifiedRecord({ announcement: input.announcement, facts: contextFacts(input.announcement, manifest, input.evidence, input.receiver, []), outcome: 'context' }))
    return { file: written.path, created: written.created }
  }
  if (input.facts === null) return null
  const written = storeVerifiedRecord(input.store, buildVerifiedRecord({ announcement: input.announcement, facts: input.facts, outcome: 'verified' }))
  return { file: written.path, created: written.created }
}

/** The announced subject of a document, or null when even its schema refuses it: used to name the store-invalid report. */
function readSubject(text: string): RuntimeAnnouncement | null {
  try { return readAnnouncementText(text, { observed_at: new Date(0).toISOString() }).announcement }
  catch { return null }
}

/** The report of a run that decided nothing: it wrote nothing, and every effect is false. */
function emptyReport(store: string): Report {
  return {
    schema: 'dsh-runtime-announcement-verification/v1',
    decision: 'refused',
    announcement_id: null,
    expired: false,
    context: false,
    refusals: [],
    receipt: null,
    record: null,
    store: resolve(store),
    effects: { wrote_outside_store: false, pulled_image: false, restarted_runtime: false, wrote_adopted_release: false, mutated_host: false },
    limitation: LOCAL_STORE_LIMITATION,
  }
}

/** The receipt a store already holds for this announcement's de-duplication tuple, or null. */
function storedReceipt(store: ReceiptStore, announcement: RuntimeAnnouncement): AnnouncementReceipt | null {
  const key = receiptFileName(receiptKeyOf({
    announcement_id: announcement.announcement_id,
    publisher: announcement.publisher.participant_id,
    signer: { identity: announcement.signer.identity, key_id: announcement.signer.kind === 'participant-key' ? announcement.signer.key_id : null },
  }))
  return readStore(store).receipts.find(candidate => receiptFileName(receiptKeyOf({
    announcement_id: candidate.announcement_id,
    publisher: candidate.publisher,
    signer: { identity: candidate.signer.identity, key_id: candidate.signer.key_id },
  })) === key) ?? null
}

/** The report as text: one JSON document, or a short human summary that keeps the verified/claims split visible. */
export function formatReport(report: Report, receipt: AnnouncementReceipt | null, json: boolean): string {
  if (json) return `${JSON.stringify({ ...report, receipt_document: receipt }, null, 2)}\n`
  const lines = [`${report.decision === 'verified' ? 'VERIFIED' : 'REFUSED'} ${report.announcement_id ?? '(unreadable announcement)'}`]
  const verified = receipt?.decision === 'verified' ? receipt.verified : null
  if (verified !== null) {
    lines.push(`  signer ${verified.signer.identity}${verified.signer.key_id === null ? '' : ` (key ${verified.signer.key_id})`}`)
    lines.push(`  manifest ${verified.manifest_digest}`)
    lines.push(`  image ${verified.image_repository}@${verified.image_digest}`)
    lines.push(`  sequence ${verified.release_sequence} in ${verified.sequence_scope}, manifest requires DSH ${verified.compatibility.dsh}, Node ${verified.compatibility.node}, broker ${verified.compatibility.broker_protocol}, ${verified.compatibility.platform}`)
    lines.push(`  verified with ${verified.tools.join(', ')} at ${verified.verified_at}`)
    if (receipt !== null && receipt.claims !== null) lines.push(`  claims (signed, not verified): ${receipt.claims.changes.summary}`)
  }
  for (const refusal of report.refusals) lines.push(`  refused ${refusal.code}: ${refusal.detail}`)
  if (report.expired) lines.push('  the announcement has expired: it is retained as a context record and is never adoption grounds')
  if (report.receipt !== null && report.decision === 'verified' && !report.receipt.created) lines.push('  the receipt was already stored: this announcement was verified before and is not adopted twice')
  const receiptText = report.receipt === null
    ? (report.announcement_id === null ? '(none: the document could not be read)' : '(none: no receipt, as the store this run cannot read refuses to be written to or as the announcement is context only)')
    : `${report.receipt.file} ${report.receipt.created ? 'written' : report.receipt.repeated ? 'already stored with this refusal' : 'already stored, and the reason this run found differs'}`
  lines.push(`  receipt ${receiptText}${report.record === null ? '' : `, record ${report.record.file} ${report.record.created ? 'written' : 'already stored'}`}`)
  lines.push('  no image pulled, no runtime restarted, no adopted-release record or pin written, nothing outside the store changed')
  lines.push(`  limitation: ${report.limitation}`)
  return `${lines.join('\n')}\n`
}

/** The two output streams a run writes to; a test supplies its own to capture them. */
export interface Output { stdout: (text: string) => void, stderr: (text: string) => void }

/** The process's own streams: the default a real run writes to. */
const PROCESS_OUTPUT: Output = {
  stdout: text => { process.stdout.write(text) },
  stderr: text => { process.stderr.write(text) },
}

/** Runs the CLI and answers its exit status. */
export function main(argv: readonly string[], io: Output = PROCESS_OUTPUT): number {
  let values: { announcement?: string, evidence?: string, anchor?: string, store?: string, now?: string, json?: boolean }
  try {
    const parsed = parseArgs({
      args: Array.from(argv),
      allowPositionals: false,
      strict: true,
      options: {
        announcement: { type: 'string' },
        evidence: { type: 'string' },
        anchor: { type: 'string' },
        store: { type: 'string' },
        now: { type: 'string' },
        json: { type: 'boolean' },
      },
    })
    values = parsed.values
  } catch {
    io.stderr(`${USAGE_TEXT}\n`)
    return USAGE
  }
  if (values.announcement === undefined || values.evidence === undefined || values.anchor === undefined) {
    io.stderr(`${USAGE_TEXT}\n`)
    return USAGE
  }
  const now = values.now ?? new Date().toISOString()
  try {
    const instant = Instant.safeParse(now)
    if (!instant.success) throw new UsageError('--now: use an ISO-8601 UTC timestamp with millisecond precision')
    const announcement = readText(values.announcement, 'announcement')
    const evidenceText = readText(values.evidence, 'evidence')
    const evidence = parseJson(evidenceText, 'evidence')
    // The file is read through the evidence schema here rather than inside verifyAnnouncementFiles, so a malformed file is a usage
    // error (exit 2) before any store is created.
    const parsedEvidence = EvidenceFileSchema.safeParse(evidence)
    if (!parsedEvidence.success) throw new UsageError(firstIssue(parsedEvidence.error, 'evidence'))
    const anchor = readDocument(values.anchor, 'anchor', AnchorFileSchema)
    const report = verifyAnnouncementFiles({ announcement, evidence: parsedEvidence.data, anchor, store: values.store ?? '.announcements', now })

    io.stdout(formatReport(report, report.receipt?.document ?? null, values.json === true))
    return report.decision === 'verified' ? VERIFIED : REFUSED
  } catch (error) {
    // A schema failure is recognised by its issues rather than by a class name, so the CLI reads the same whether zod answers a
    // schema error its own way or through a wrapper around it.
    if (error instanceof UsageError || (typeof error === 'object' && error !== null && Array.isArray((error as { issues?: unknown }).issues))) {
      const issues = (error as { issues?: { path: PropertyKey[], message: string }[] }).issues
      io.stderr(`verify-announcement: ${issues === undefined ? (error as Error).message : issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')}\n`)
      return USAGE
    }
    if (error instanceof ManifestError) {
      io.stderr(`verify-announcement: ${error.code}: ${error.message}\n`)
      return USAGE
    }
    throw error
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
