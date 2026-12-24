/**
 * Operator cutover evidence, baseline inventory and conservative record classification for S1 diagnostics.
 * A verified cutover boundary never promotes an ordinary Store/KV record to trusted provenance in S1 v1:
 * `post-cutover` and `mitigated-by-m1` are never emitted, and baseline membership stays descriptive.
 */
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { BaselineMembership, HistoricalIntegrity, WorkerModifiableRisk } from './types.ts'
import { SCHEMA_VERSION } from '../store.ts'

/** Fixed cutover refusal codes; messages never contain private content. */
export type CutoverCode =
  | 'invalid-input' | 'm1-unverified' | 'baseline-mismatch' | 'baseline-not-before-cutover'
  | 'evidence-invalid' | 'interval-invalid' | 'baseline-capture-failed' | 'schema-mismatch' | 'baseline-limit' | 'sqlite-unsupported'

/** Thrown when cutover evidence fails a required invariant; the code is a fixed non-sensitive reason. */
export class CutoverError extends Error {
  readonly code: CutoverCode
  constructor(code: CutoverCode) { super(code); this.code = code }
}

export interface WorkerSandboxIdentity {
  backend: string
  imageDigest?: string
  uid?: string
  mountsDigest?: string
  networkDigest?: string
  capabilityDigest?: string
}

export interface DeploymentIdentity {
  instanceId: string
  hostIdentity: string
  stateDir: string
  dshProfile: string
  dshVersion: string
  prototypeCommit: string
  artifactDigest: string
  schemaVersion: number
  workerSandbox: WorkerSandboxIdentity
  toolCatalogDigest: string
  authConfigDigest: string
}

export interface DeploymentDescriptor extends DeploymentIdentity {
  capturedAt: string
}

export interface TableInventory { name: string; rows: number; digest: string }
export interface KvPrefixInventory { prefix: string; keys: number; digest: string }

export interface BaselineInventory {
  instanceId: string
  stateDir: string
  schemaVersion: number
  capturedAt: string
  tables: TableInventory[]
  kvPrefixes: KvPrefixInventory[]
  digest: string
}

export interface M1EvidenceSummary {
  verdict: 'PASS' | 'UNMET'
  actualWorkerContext: boolean
  evidenceRef: string
  evidenceDigest: string
  suiteDigest: string
  startedAt: string
  endedAt: string
  untestedPaths?: string[]
}

export interface CutoverInput {
  descriptor: DeploymentDescriptor
  baseline: BaselineInventory
  m1: M1EvidenceSummary
  cutoverAt: string
  verifiedInterval: { from: string; to: string }
  evidenceRef: string
  evidenceDigest: string
}

export interface CutoverRecord {
  instanceId: string
  cutoverAt: string
  descriptorDigest: string
  baselineDigest: string
  m1EvidenceRef: string
  m1EvidenceDigest: string
  evidenceRef: string
  verifiedInterval: { from: string; to: string }
}

export type CutoverInvalidationEvent =
  | { kind: 'm1-test-failure'; at?: string }
  | { kind: 'restart-gap'; at?: string }
  | { kind: 'db-restore'; at?: string }
  | { kind: 'db-migration'; at?: string }
  | { kind: 'reconfiguration'; at?: string }
  | { kind: 'evidence-invalidated'; at?: string }

export interface CutoverEvaluation {
  valid: boolean
  reasons: string[]
  invalidatedAt?: string
}

export interface RecordClassificationInput {
  baselineMembership?: BaselineMembership
  recordCreatedAt?: string
  recordUpdatedAt?: string
  cutover?: CutoverRecord
  currentDescriptor: DeploymentDescriptor
  event?: CutoverInvalidationEvent
}

export interface RecordClassification {
  baselineMembership: BaselineMembership
  historicalIntegrity: HistoricalIntegrity
  workerModifiableRisk: WorkerModifiableRisk
  cutoverValid: boolean
}

export interface TrustBoundaryProjection {
  status: 'unknown' | 'verified-boundary'
  cutoverAt?: string
  baselineRef?: string
  evidenceRef?: string
}

const HASH_PATTERN = /^[0-9a-f]{64}$/
const DEFAULT_BASELINE_MAX_BYTES = 64 * 1024 * 1024
const DEFAULT_BASELINE_MAX_VALUE_BYTES = 8 * 1024 * 1024
const DEFAULT_BASELINE_TIMEOUT_MS = 30_000
const TABLE_NAMES = ['trigger', 'disposition', 'thread', 'ticket', 'decision', 'outbox', 'effect', 'trigger_thread'] as const

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort((left, right) => left.localeCompare(right)).map(key =>
      [key, canonical((value as Record<string, unknown>)[key])]))
  }
  return value
}

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex')

function parseTime(value: string | undefined): number | undefined {
  if (typeof value !== 'string') return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : undefined
}

function identityOf(descriptor: DeploymentDescriptor): DeploymentIdentity {
  const { capturedAt: _capturedAt, ...identity } = descriptor
  return identity
}

/** Digest of a deployment identity/descriptor, ignoring its capture timestamp. */
export function deploymentDescriptorDigest(descriptor: DeploymentDescriptor): string {
  return sha256(JSON.stringify(canonical(identityOf(descriptor))))
}

function baselineDigestOf(inventory: Omit<BaselineInventory, 'digest'>): string {
  return sha256(JSON.stringify(canonical(inventory)))
}

export interface BaselineCaptureOptions {
  instanceId: string
  stateDir: string
  capturedAt?: string
  expectedSchemaVersion?: number
  /** Global processed key/value byte budget; exceeding it fails closed with `baseline-limit`. */
  maxBytes?: number
  /** Maximum single stored value byte length accepted before SQLite materializes it in JS. */
  maxValueBytes?: number
  /** Cooperative between-row deadline: checked after each row, never interrupts a single statement. */
  betweenRowTimeoutMs?: number
}

function positiveLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) throw new CutoverError('invalid-input')
  return value
}

/**
 * Captures a read-only per-table/per-KV-prefix baseline inventory and digests from a SQLite database.
 * The operator stores the returned inventory outside Worker read/write reach with the evidence record.
 */
export function buildBaselineInventory(dbPath: string, options: BaselineCaptureOptions): BaselineInventory {
  let db: DatabaseSync
  try { db = new DatabaseSync(dbPath, { readOnly: true }); db.exec('PRAGMA query_only = ON') }
  catch { throw new CutoverError('baseline-capture-failed') }
  const maxBytes = positiveLimit(options.maxBytes, DEFAULT_BASELINE_MAX_BYTES)
  const maxValueBytes = positiveLimit(options.maxValueBytes, DEFAULT_BASELINE_MAX_VALUE_BYTES)
  const betweenRowTimeoutMs = positiveLimit(options.betweenRowTimeoutMs, DEFAULT_BASELINE_TIMEOUT_MS)
  const startedAt = Date.now()
  let processedBytes = 0
  const account = (bytes: number): void => {
    /* Cooperative deadline: only checked after a row has been returned by sqlite3_step. */
    if (Date.now() - startedAt > betweenRowTimeoutMs) throw new CutoverError('baseline-limit')
    processedBytes += bytes
    if (processedBytes > maxBytes) throw new CutoverError('baseline-limit')
  }
  const checkValue = (row: { value: unknown; len: unknown }): string => {
    const len = Number(row.len)
    if (!Number.isFinite(len) || len < 0) throw new CutoverError('baseline-capture-failed')
    if (len > maxValueBytes || (row.value === null && len > 0)) throw new CutoverError('baseline-limit')
    return String(row.value)
  }
  try {
    /* octet_length() is required (SQLite >= 3.43.0) and returns byte length from the
     * column metadata/OP_Column length optimization without materializing huge TEXT. */
    let octetProbe: { bytes?: unknown } | undefined
    try { octetProbe = db.prepare("SELECT octet_length(CAST(? AS TEXT)) AS bytes").get('é') as { bytes?: unknown } | undefined }
    catch { octetProbe = undefined }
    if (Number(octetProbe?.bytes) !== 2) throw new CutoverError('sqlite-unsupported')
    const schemaRow = db.prepare("SELECT value FROM kv WHERE key = 'schema'").get() as { value?: unknown } | undefined
    const schemaVersion = Number(schemaRow?.value)
    if (!Number.isFinite(schemaVersion)) throw new CutoverError('baseline-capture-failed')
    const expected = options.expectedSchemaVersion ?? SCHEMA_VERSION
    if (schemaVersion !== expected) throw new CutoverError('schema-mismatch')
    const tables: TableInventory[] = []
    for (const name of TABLE_NAMES) {
      /* trigger_thread columns are declared TEXT: call octet_length() on the table
       * columns directly (the metadata-only OP_Column fast path) and construct the
       * composite identifier/value only inside CASE guards after byte bounds pass. */
      const query = name === 'trigger_thread'
        ? `SELECT CASE WHEN (octet_length(thread) + 1 + octet_length(id)) <= ?
              THEN thread || ':' || id ELSE NULL END AS id,
             CASE WHEN (octet_length(thread) + 1 + octet_length(id) + 1 + octet_length(at)
              + 1 + octet_length(CAST(human AS TEXT))) <= ?
              THEN thread || '|' || id || '|' || at || '|' || human ELSE NULL END AS value,
             (octet_length(thread) + 1 + octet_length(id)) AS id_len,
             (octet_length(thread) + 1 + octet_length(id) + 1 + octet_length(at)
              + 1 + octet_length(CAST(human AS TEXT))) AS len
             FROM trigger_thread ORDER BY thread, id`
        : name === 'thread'
          ? 'SELECT key AS id, octet_length(value) AS len, CASE WHEN octet_length(value) <= ? THEN value ELSE NULL END AS value FROM thread ORDER BY key'
          : name === 'effect'
            ? "SELECT kind || ':' || key AS id, octet_length(value) AS len, CASE WHEN octet_length(value) <= ? THEN value ELSE NULL END AS value FROM effect ORDER BY kind, key"
            : `SELECT id AS id, octet_length(value) AS len, CASE WHEN octet_length(value) <= ? THEN value ELSE NULL END AS value FROM ${name} ORDER BY id`
      const hash = createHash('sha256')
      let rowCount = 0
      const params = name === 'trigger_thread' ? [maxValueBytes, maxValueBytes] : [maxValueBytes]
      for (const row of db.prepare(query).iterate(...params) as Iterable<{ id: unknown; value: unknown; len: unknown; id_len?: unknown }>) {
        if (name === 'trigger_thread') {
          const idBytes = Number(row.id_len)
          if (!Number.isFinite(idBytes) || idBytes < 0) throw new CutoverError('baseline-capture-failed')
          if (idBytes > maxValueBytes) throw new CutoverError('baseline-limit')
          if (row.id === null) throw new CutoverError('baseline-capture-failed')
        }
        const id = String(row.id)
        const value = checkValue(row)
        account(Buffer.byteLength(id, 'utf8') + Number(row.len) + 2)
        hash.update(`${id}\x1f${value}\x1e`)
        rowCount += 1
      }
      tables.push({ name, rows: rowCount, digest: hash.digest('hex') })
    }
    const kvPrefixes: KvPrefixInventory[] = []
    let currentPrefix: string | null = null
    let currentKeys = 0
    let currentHash: ReturnType<typeof createHash> | null = null
    const flushPrefix = (): void => {
      if (currentPrefix !== null && currentHash !== null) {
        kvPrefixes.push({ prefix: currentPrefix, keys: currentKeys, digest: currentHash.digest('hex') })
      }
      currentPrefix = null
      currentKeys = 0
      currentHash = null
    }
    const kvQuery = 'SELECT key, octet_length(value) AS len, CASE WHEN octet_length(value) <= ? THEN value ELSE NULL END AS value FROM kv ORDER BY key'
    for (const row of db.prepare(kvQuery).iterate(maxValueBytes) as Iterable<{ key: unknown; len: unknown; value: unknown }>) {
      const key = String(row.key)
      const value = checkValue(row)
      account(Buffer.byteLength(key, 'utf8') + Number(row.len) + 2)
      const colon = key.indexOf(':')
      const prefix = colon >= 0 ? key.slice(0, colon + 1) : key
      if (prefix !== currentPrefix) {
        flushPrefix()
        currentPrefix = prefix
        currentHash = createHash('sha256')
      }
      currentKeys += 1
      currentHash!.update(`${key}\x1f${value}\x1e`)
    }
    flushPrefix()
    const capturedAt = options.capturedAt ?? new Date().toISOString()
    if (!parseTime(capturedAt)) throw new CutoverError('invalid-input')
    const unsigned = { instanceId: options.instanceId, stateDir: options.stateDir, schemaVersion, capturedAt, tables, kvPrefixes }
    return { ...unsigned, digest: baselineDigestOf(unsigned) }
  } catch (error) {
    if (error instanceof CutoverError) throw error
    throw new CutoverError('baseline-capture-failed')
  } finally {
    db.close()
  }
}

/** Establishes a deployment-specific cutover `C` only after M1 runtime tests passed in the actual Worker context and evidence/baseline are recorded. */
export function establishCutover(input: CutoverInput): CutoverRecord {
  const { descriptor, baseline, m1, cutoverAt, verifiedInterval, evidenceRef, evidenceDigest } = input
  if (!descriptor || typeof descriptor.instanceId !== 'string' || descriptor.instanceId.length === 0
    || typeof descriptor.stateDir !== 'string' || descriptor.stateDir.length === 0 || !parseTime(descriptor.capturedAt)) {
    throw new CutoverError('invalid-input')
  }
  if (!m1 || m1.verdict !== 'PASS' || m1.actualWorkerContext !== true
    || typeof m1.evidenceRef !== 'string' || m1.evidenceRef.length === 0 || !HASH_PATTERN.test(m1.evidenceDigest)
    || typeof m1.suiteDigest !== 'string' || m1.suiteDigest.length === 0
    || parseTime(m1.startedAt) === undefined || parseTime(m1.endedAt) === undefined
    || parseTime(m1.endedAt)! < parseTime(m1.startedAt)!) {
    throw new CutoverError('m1-unverified')
  }
  const cutoverTime = parseTime(cutoverAt)
  if (cutoverTime === undefined) throw new CutoverError('invalid-input')
  if (baseline.instanceId !== descriptor.instanceId || baseline.stateDir !== descriptor.stateDir
    || baseline.schemaVersion !== descriptor.schemaVersion || baseline.digest !== baselineDigestOf({
      instanceId: baseline.instanceId, stateDir: baseline.stateDir, schemaVersion: baseline.schemaVersion,
      capturedAt: baseline.capturedAt, tables: baseline.tables, kvPrefixes: baseline.kvPrefixes,
    })) {
    throw new CutoverError('baseline-mismatch')
  }
  const baselineTime = parseTime(baseline.capturedAt)
  if (baselineTime === undefined || baselineTime > cutoverTime) throw new CutoverError('baseline-not-before-cutover')
  if (parseTime(m1.endedAt)! > cutoverTime) throw new CutoverError('m1-unverified')
  if (typeof evidenceRef !== 'string' || evidenceRef.length === 0 || !HASH_PATTERN.test(evidenceDigest)) throw new CutoverError('evidence-invalid')
  const from = parseTime(verifiedInterval?.from), to = parseTime(verifiedInterval?.to)
  if (from === undefined || to === undefined || from > to || from > cutoverTime || cutoverTime > to) throw new CutoverError('interval-invalid')
  return {
    instanceId: descriptor.instanceId,
    cutoverAt: new Date(cutoverTime).toISOString(),
    descriptorDigest: deploymentDescriptorDigest(descriptor),
    baselineDigest: baseline.digest,
    m1EvidenceRef: m1.evidenceRef,
    m1EvidenceDigest: m1.evidenceDigest,
    evidenceRef,
    verifiedInterval: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
  }
}

/** Evaluates whether a cutover record is still valid for the current deployment descriptor and any invalidation event. */
export function evaluateCutover(record: CutoverRecord | undefined, currentDescriptor: DeploymentDescriptor,
  event?: CutoverInvalidationEvent): CutoverEvaluation {
  if (!record) return { valid: false, reasons: ['no-cutover'] }
  const reasons: string[] = []
  if (record.instanceId !== currentDescriptor.instanceId) reasons.push('instance-mismatch')
  if (record.descriptorDigest !== deploymentDescriptorDigest(currentDescriptor)) reasons.push('descriptor-changed')
  if (event) reasons.push(event.kind)
  return reasons.length ? {
    valid: false, reasons,
    ...(event?.at && parseTime(event.at) !== undefined ? { invalidatedAt: new Date(parseTime(event.at)!).toISOString() } : {}),
  } : { valid: true, reasons: [] }
}

/**
 * Classifies one record conservatively. Ordinary Store/KV records never become `post-cutover`/`mitigated-by-m1`:
 * pre-existing records may carry `pre-cutover`/`possible`; every other ordinary record stays `unknown`/`possible`.
 */
export function classifyRecord(input: RecordClassificationInput): RecordClassification {
  const membership: BaselineMembership = input.baselineMembership ?? 'unknown'
  const evaluation = evaluateCutover(input.cutover, input.currentDescriptor, input.event)
  const neverPromoted: Pick<RecordClassification, 'workerModifiableRisk' | 'baselineMembership'> = {
    workerModifiableRisk: 'possible', baselineMembership: membership,
  }
  if (!evaluation.valid || !input.cutover) {
    return { ...neverPromoted, historicalIntegrity: 'unknown', cutoverValid: false }
  }
  const cutoverTime = parseTime(input.cutover.cutoverAt)!
  const created = parseTime(input.recordCreatedAt)
  const updated = parseTime(input.recordUpdatedAt)
  const existedBeforeCutover = membership === 'present-at-baseline'
    || (created !== undefined && created <= cutoverTime)
    || (updated !== undefined && updated <= cutoverTime)
  return {
    ...neverPromoted,
    historicalIntegrity: existedBeforeCutover ? 'pre-cutover' : 'unknown',
    cutoverValid: true,
  }
}

/** Projects the response/finding `trustBoundary`; S1 v1 defaults to `unknown` without a valid cutover. */
export function projectTrustBoundary(record: CutoverRecord | undefined, currentDescriptor: DeploymentDescriptor,
  event?: CutoverInvalidationEvent): TrustBoundaryProjection {
  const evaluation = evaluateCutover(record, currentDescriptor, event)
  if (!evaluation.valid || !record) return { status: 'unknown' }
  return { status: 'verified-boundary', cutoverAt: record.cutoverAt, baselineRef: record.baselineDigest, evidenceRef: record.evidenceRef }
}
