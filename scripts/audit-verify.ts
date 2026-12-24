#!/usr/bin/env node
/**
 * Offline, read-only verifier for the management audit trail and its checkpoints (C-3d.1, decision D3 in #121).
 *
 * The operator runs this against a copy of the state directory (`<stateDir>/management-audit.jsonl` and its checkpoints) and an
 * out-of-band checkpoint file the operator signed. It reads files, prints a report and touches nothing: no network, no state
 * directory write, no management credential, no call into the instance. It exits
 *
 *   0  every checkpoint verified and the trail holds exactly what the latest one attests;
 *   1  the trail or the checkpoints do not verify (a modified, truncated, reordered or unchained trail, a bad or rolled-back
 *      checkpoint);
 *   2  the invocation or an input file could not be read.
 *
 *   node scripts/audit-verify.ts <trail.jsonl> --checkpoints <checkpoints.jsonl> --trust <trust.json> [--json]
 *
 * Node runs the TypeScript directly (its built-in type stripping, on every supported Node line), as `scripts/federation-verify.ts`
 * is run; the script imports `node:` modules and the project's own sources only.
 *
 * The trust file is the operator's out-of-band root of trust: `{ "keys": { "<keyId>": "<public key>" } }`, each key a PEM
 * Ed25519 public key or its 32 raw bytes as base64url. The verifier trusts only the keys it is handed; it never asks the
 * instance which key signed a checkpoint. The checkpoint file is exported out of band (see `docs/010-management-api.md`), so the
 * copy of a trail this runs on need not be the one that is live — and when it is, this verifier's answer is evidence, not the
 * instance's word.
 */
import { readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { AUDIT_CHAIN_START_FILE, parseCheckpoint, readChainStart, supersededCheckpoint, verifyChain, verifyCheckpoints,
  type ChainResult, type CheckpointBreak, type CheckpointLine, type TrailLine } from '../src/app/audit-chain.ts'

const USAGE = 'usage: audit-verify.ts <trail.jsonl> --checkpoints <checkpoints.jsonl> --trust <trust.json> [--json]'
const TrustFileSchema = z.object({
  keys: z.record(z.string().trim().min(1), z.string().trim().min(1)),
}).strict()
export type TrustFile = z.infer<typeof TrustFileSchema>

/** What the verifier concludes about one input, as the report states it. */
export interface AuditVerdict {
  /** `verified`: every checkpoint holds and the trail ends exactly where the latest one does. */
  readonly verdict: 'verified' | 'failed'
  /** The stable codes of every check that did not hold; empty for a verified trail. */
  readonly failures: readonly string[]
  readonly chain: {
    readonly records: number
    readonly chained: number
    readonly unchained: number
    readonly legacy: number
    readonly head: { readonly seq: number; readonly hash: string } | undefined
    readonly firstBreak: ChainResult['firstBreak']
    readonly chainStart: { readonly firstSeq: number; readonly prevHash: string } | undefined
  }
  readonly checkpoints: {
    readonly lines: number
    readonly verified: number
    readonly latest: { readonly revision: number; readonly seq: number; readonly headHash: string; readonly at: string } | undefined
    readonly firstBreak: CheckpointBreak | undefined
  }
  /** What this run does not claim; it never changes, and a reader is expected to repeat it. */
  readonly limits: readonly string[]
}

const LIMITS = [
  'Detects modification, truncation and reordering of the records after the first signed checkpoint that verifies; records before it, and records no checkpoint covers, are only as trustworthy as the copy read.',
  'Does not survive a compromise of the operator signing key: whoever holds it can sign a different trail.',
  'Offers no trusted timestamp and no external transparency log, so a wholly replaced trail plus a wholly replaced checkpoint set that the same key signed cannot be told apart from the original.',
  'Reads a copy: its answer is evidence about the bytes it was given, not proof that the live instance holds them.',
]

/** Split a JSON Lines file into its parsed lines, keeping the line number of each for the report. */
function jsonLines(text: string): { line: number; value: unknown }[] {
  const lines: { line: number; value: unknown }[] = []
  const parts = text.split('\n')
  // A final newline ends the last record; it does not begin an empty one.
  while (parts.length > 0 && parts[parts.length - 1]!.trim() === '') parts.pop()
  parts.forEach((raw, index) => {
    try { lines.push({ line: index + 1, value: JSON.parse(raw) }) }
    catch { lines.push({ line: index + 1, value: undefined }) }
  })
  return lines
}

/** Verify one trail against one checkpoint file and the trusted keys; the pure answer the CLI prints. */
export function verifyAudit(trailText: string, checkpointText: string, keys: ReadonlyMap<string, string>): AuditVerdict {
  return verdictOf(trailText, checkpointText, keys, undefined)
}

/**
 * Verify the way the CLI does, including the declaration a state directory carries when its chain began above a legacy trail:
 * the operator passes the state directory or the declaration file, and the trail's unchained prefix is then reported as legacy.
 */
export function verifyAuditDirectory(trailText: string, checkpointText: string, keys: ReadonlyMap<string, string>,
  start: { firstSeq: number; prevHash: string } | undefined): AuditVerdict {
  return verdictOf(trailText, checkpointText, keys, start)
}

function verdictOf(trailText: string, checkpointText: string, keys: ReadonlyMap<string, string>,
  start: { firstSeq: number; prevHash: string } | undefined): AuditVerdict {
  // A line is read as JSON data, not as a class instance: whatever a caller passed in may come from another realm.
  const trail: TrailLine[] = jsonLines(trailText).map(({ line, value }) => ({ line, record: isPlainRecord(value) ? JSON.parse(JSON.stringify(value)) as Record<string, unknown> : undefined }))
  const records = trail.filter(entry => entry.record !== undefined)
  // A line the chain cannot hold — not JSON, or a value RFC 8785 cannot encode, such as a lone surrogate — is a break the chain
  // reports, never an exception: the verifier answers "does not verify" rather than "could not read".
  const chain: ChainResult = verifyChain(trail, start)
  const checkpointLines = jsonLines(checkpointText) as CheckpointLine[]
  const checkpoints = verifyCheckpoints(checkpointLines, keys)
  const failures: string[] = []
  const unchained = records.filter(entry => !isChained(entry.record)).length
  const malformed = checkpointLines.filter(entry => typeof parseCheckpoint(entry.value) === 'string').length
  // 1. The chain itself: every record the chain holds, and where it first fails.
  if (chain.firstBreak !== undefined) failures.push(`chain:${chain.firstBreak.reason}`)
  if (chain.chained === 0) failures.push('chain:none')
  if (unchained > 0 && chain.legacy === 0) failures.push('trail:unchained_records')
  // 2. The checkpoints: every one of them has to verify, not merely the newest.
  if (checkpoints.firstBreak !== undefined) failures.push(`checkpoint:${checkpoints.firstBreak.reason}`)
  if (malformed > 0 && checkpoints.firstBreak === undefined) failures.push('checkpoint:malformed')
  // 3. The latest checkpoint against the trail: the head it names must be a record this copy still holds, at that sequence,
  //    and the trail must not have grown past it — a record written after the checkpoint is unaudited by it, and a trail that
  //    stops short of the checkpoint was truncated.
  // Every checkpoint that verified is checked against the trail, not only the newest: a later attestation does not replace what
  // an earlier one already signed, so a trail whose earlier records were changed and re-sealed is caught by the earlier checkpoint.
  const superseded = supersededCheckpoint(trail, checkpoints.verified)
  if (superseded !== undefined) failures.push(`trail:${superseded.problem === 'missing' ? 'checkpointed_record_missing' : 'checkpointed_record_changed'}`)
  const latest = checkpoints.latest
  if (latest !== undefined) {
    const atSeq = records.find(entry => isChained(entry.record) && entry.record.seq === latest.seq)
    const hash = atSeq !== undefined && isChained(atSeq.record) ? atSeq.record.hash : undefined
    if (hash === undefined) failures.push('trail:checkpointed_record_missing')
    else if (hash !== latest.headHash) failures.push('trail:checkpointed_record_changed')
    // The checkpoint attests the record at its sequence *and* that it is where the trail ends: a record chained after it, even
    // one that reuses its number, is outside what the operator signed, and a trail that stops short of it was truncated.
    const head = chain.head
    if (head === undefined) failures.push('trail:no_chain_head')
    else if (head.seq > latest.seq) failures.push('trail:records_after_checkpoint')
    else if (head.seq < latest.seq) failures.push('trail:truncated_before_checkpoint')
    else if (hash !== undefined && head.hash !== latest.headHash) failures.push('trail:checkpointed_record_changed')
  }
  return {
    verdict: failures.length === 0 ? 'verified' : 'failed',
    // The same break can be found by more than one check — the earlier checkpoints and the latest one agree — so each code is
    // reported once, in the order the checks ran.
    failures: [...new Set(failures)],
    chain: {
      records: records.length,
      chained: chain.chained,
      unchained,
      legacy: chain.legacy,
      head: chain.head,
      firstBreak: chain.firstBreak,
      chainStart: start,
    },
    checkpoints: {
      lines: checkpointLines.length,
      verified: checkpoints.verified.length,
      latest: latest === undefined ? undefined
        : { revision: latest.revision, seq: latest.seq, headHash: latest.headHash, at: latest.at },
      firstBreak: checkpoints.firstBreak,
    },
    limits: LIMITS,
  }
}

/** Runs the CLI and returns its exit status. */
export function main(argv: readonly string[]): number {
  let values: { checkpoints?: string; trust?: string; json?: boolean; 'chain-start'?: string }
  let positionals: string[]
  try {
    ({ values, positionals } = parseArgs({ args: [...argv], allowPositionals: true, options: {
      checkpoints: { type: 'string' }, trust: { type: 'string' }, json: { type: 'boolean' }, 'chain-start': { type: 'string' } } }))
  } catch { process.stderr.write(`${USAGE}\n`); return 2 }
  if (positionals.length !== 1 || !values.checkpoints || !values.trust) { process.stderr.write(`${USAGE}\n`); return 2 }
  const [trailPath] = positionals
  let trailText: string
  let checkpointText: string
  let keys: ReadonlyMap<string, string>
  let start: { firstSeq: number; prevHash: string } | undefined
  // Every path comes from the operator running this script: no model, Worker or instance supplies one.
  /* NOSONAR: operator CLI paths, not LLM-supplied arguments; this verifier's only caller is the operator at the terminal. */
  const trailFile = localPath(trailPath!)
  /* NOSONAR: operator CLI paths, not LLM-supplied arguments. */
  const checkpointFile = localPath(values.checkpoints)
  /* NOSONAR: operator CLI paths, not LLM-supplied arguments. */
  const trustFile = localPath(values.trust)
  // NOSONAR: operator CLI paths; the verifier reads only what the operator names.
  try { trailText = readFileSync(trailFile, 'utf8') } // NOSONAR
  catch (error) { process.stderr.write(`audit-verify: unreadable trail: ${reason(error)}\n`); return 2 }
  // NOSONAR: operator CLI paths.
  try { checkpointText = readFileSync(checkpointFile, 'utf8') } // NOSONAR
  catch (error) { process.stderr.write(`audit-verify: unreadable checkpoints: ${reason(error)}\n`); return 2 }
  try {
    // NOSONAR: operator CLI paths.
    const parsed = TrustFileSchema.parse(JSON.parse(readFileSync(trustFile, 'utf8'))) // NOSONAR
    keys = new Map(Object.entries(parsed.keys))
  } catch (error) { process.stderr.write(`audit-verify: unreadable trust file: ${reason(error)}\n`); return 2 }
  try {
    // The declaration is read beside the trail — from the operator's copy of the state directory, or from the declaration file
    // itself when --chain-start names it. Both are operator inputs; nothing here is read from the instance.
    const declared = values['chain-start']
    // NOSONAR: operator CLI paths, resolved relative to the file the operator named.
    start = declared === undefined ? readChainStart(dirname(trailFile)) // NOSONAR
      /* NOSONAR: operator CLI paths. */
      : readChainStart(basename(localPath(declared)) === AUDIT_CHAIN_START_FILE ? dirname(localPath(declared)) : localPath(declared)) // NOSONAR
    const verdict = verifyAuditDirectory(trailText, checkpointText, keys, start)
    if (values.json) process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`)
    else process.stdout.write(`${summary(verdict, trailPath!, values.checkpoints)}\n`)
    return verdict.verdict === 'verified' ? 0 : 1
  } catch (error) {
    process.stderr.write(`audit-verify: ${reason(error)}\n`)
    return 2
  }
}

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
/** The absolute path of a file the operator named on the command line; nothing else in this script takes a path. */
const localPath = (named: string): string => resolve(named)
const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isChained = (record: Record<string, unknown> | undefined): record is Record<string, unknown> & { seq: unknown; hash: string; prevHash: string } =>
  record !== undefined && typeof record.prevHash === 'string' && typeof record.hash === 'string'

/** The human-readable report: what was read, what held, what did not, and the limits of the claim. */
function summary(verdict: AuditVerdict, trailPath: string, checkpointPath: string): string {
  const lines = [
    `audit trail: ${trailPath}`,
    `checkpoints: ${checkpointPath}`,
    `records: ${verdict.chain.records} (chained ${verdict.chain.chained}, unchained ${verdict.chain.unchained}, legacy ${verdict.chain.legacy})`,
    `chain head: ${verdict.chain.head === undefined ? 'none' : `seq ${verdict.chain.head.seq} ${verdict.chain.head.hash}`}`,
    `checkpoints verified: ${verdict.checkpoints.verified} of ${verdict.checkpoints.lines}`,
    `latest checkpoint: ${verdict.checkpoints.latest === undefined ? 'none'
      : `revision ${verdict.checkpoints.latest.revision} at seq ${verdict.checkpoints.latest.seq} signed ${verdict.checkpoints.latest.at}`}`,
  ]
  if (verdict.chain.chainStart !== undefined) {
    lines.push(`legacy prefix: records before seq ${verdict.chain.chainStart.firstSeq} are admitted as unchained legacy records`)
  }
  if (verdict.verdict === 'verified') lines.push('verdict: verified')
  else {
    lines.push(`verdict: failed (${verdict.failures.join(', ')})`)
    if (verdict.chain.firstBreak !== undefined) {
      const broken = verdict.chain.firstBreak
      lines.push(`first chain break: line ${broken.line} ${broken.reason}${broken.seq === undefined ? '' : ` at seq ${broken.seq}`}`)
    }
    if (verdict.checkpoints.firstBreak !== undefined) {
      const broken = verdict.checkpoints.firstBreak
      lines.push(`first checkpoint break: ${broken.line === undefined ? '' : `line ${broken.line} `}${broken.reason}`)
    }
  }
  lines.push('limits:', ...verdict.limits.map(limit => `- ${limit}`))
  return lines.join('\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
