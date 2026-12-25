/**
 * DSH-owned Stage A validator: recompute the bindings and integrity facts of one FER run.
 *
 * It imports nothing from the FER runtime and never consumes `report.verdict` as evidence for its
 * own verdict. A `PASS` here means the packaged bytes are consistently bound to the submitted
 * request; it does not mean the execution was correct, isolated or executed by a trusted provider.
 */
import { createHash } from 'node:crypto'
import type {
  Collection,
  Digest,
  EgressPolicy,
  ExecutionPlacement,
  Isolation,
  IsolationCheck,
  MvpRequest,
  MvpResponse,
  PocTicket,
  ValidationCheck,
  Verdict,
} from './contracts.ts'
import {
  MvpRequestSchema,
  MvpResponseSchema,
  decodeStrictBase64,
  type MvpError,
  type MvpResult,
  type TerminationResult,
} from './contracts.ts'
import type { LoadedEvidence } from './evidence.ts'
import { requestDigestOf } from './request.ts'
import { parseStrictJson } from './strict-json.ts'

export interface ValidationOptions {
  /** Adapter id from trusted configuration; a request can only assert it, never select it. */
  readonly adapterId: string
}

export interface ValidationResult {
  readonly verdict: Verdict
  readonly checks: readonly ValidationCheck[]
  readonly limitations: readonly string[]
  readonly ferReportVerdict?: 'PASS' | 'FAIL' | 'INCOMPLETE'
  /** Network isolation, recorded separately from the execution verdict. */
  readonly isolation: Isolation
  /** Artifact collection, recorded separately from the workload outcome. */
  readonly collection: Collection
}

const sha256 = (bytes: Uint8Array): Digest =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`

const bounded = (text: string): string => text.length > 1900 ? `${text.slice(0, 1886)}...[truncated]` : text
const detailOf = (problems: readonly string[]): string | undefined => problems.length ? bounded(problems.join('; ')) : undefined

/** Structural equality for the closed egress vocabulary; key order never matters. */
function sameEgress(left: EgressPolicy, right: EgressPolicy): boolean {
  if (left.mode !== right.mode) return false
  if (left.mode !== 'allowlist' || right.mode !== 'allowlist') return true
  return left.destinations.length === right.destinations.length
    && left.destinations.every((destination, index) => destination === right.destinations[index])
}

/** Structural equality for placement; an absent list equals an empty one. */
function samePlacement(left: ExecutionPlacement, right: ExecutionPlacement): boolean {
  if (left.slug !== right.slug) return false
  const leftProviders = left.providers ?? []
  const rightProviders = right.providers ?? []
  return leftProviders.length === rightProviders.length
    && leftProviders.every((provider, index) => provider === rightProviders[index])
}

const verdictOf = (checks: readonly ValidationCheck[]): Verdict =>
  checks.some(check => check.outcome === 'FAIL') ? 'REJECT'
    : checks.some(check => check.outcome === 'NOT_EVALUATED') ? 'INCOMPLETE'
      : 'ACCEPT'

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

function oneJsonLine(bytes: Uint8Array): unknown {
  const text = decodeText(bytes)
  const lines = text.split('\n').filter(line => line.length > 0)
  if (lines.length !== 1) throw new Error(`Expected exactly one terminal frame, found ${lines.length}`)
  // Duplicate members are rejected, so no member is silently last-wins between checks.
  return parseStrictJson(lines[0]!)
}

function requestDigestProblems(ticket: PocTicket, requestBytes: Uint8Array): string[] {
  const problems: string[] = []
  const actual = requestDigestOf(requestBytes)
  if (actual !== ticket.requestDigest) problems.push(`request bytes hash to ${actual}, the Ticket declares ${ticket.requestDigest}`)
  return problems
}

function lifecycleCleanup(evidence: LoadedEvidence, executionId: string): 'confirmed' | 'unknown' | 'failed' | undefined {
  const bytes = evidence.files.get('lifecycle.json')
  if (!bytes) return undefined
  try {
    const parsed = parseStrictJson(decodeText(bytes)) as { records?: unknown }
    if (!Array.isArray(parsed.records)) return undefined
    const record = parsed.records.find(item => typeof item === 'object' && item !== null
      && (item as { executionId?: unknown }).executionId === executionId) as { cleanup?: unknown } | undefined
    switch (record?.cleanup) {
      case 'cleanup_confirmed': return 'confirmed'
      case 'cleanup_unknown': return 'unknown'
      case 'cleanup_failed': return 'failed'
      default: return undefined
    }
  } catch {
    return undefined
  }
}

function terminationCheck(termination: TerminationResult, evidence: LoadedEvidence, executionId: string): ValidationCheck {
  const id = 'fer-poc.check.termination/1'
  if (termination.cleanup === 'unknown') {
    return { id, outcome: 'NOT_EVALUATED', detail: `Teardown is unknown (${termination.basis}); the run is not a clean success` }
  }
  if (termination.cleanup === 'failed') {
    return { id, outcome: 'FAIL', detail: `Teardown failed (${termination.basis}); the resource may still exist` }
  }
  if (termination.providerState.state !== 'completed') {
    return { id, outcome: 'FAIL', detail: 'Confirmed cleanup carries a non-completed provider state' }
  }
  const persisted = lifecycleCleanup(evidence, executionId)
  if (persisted !== undefined && persisted !== 'confirmed') {
    return { id, outcome: 'FAIL', detail: `Receipt claims confirmed cleanup but the lifecycle records ${persisted}` }
  }
  return { id, outcome: 'PASS', detail: 'Provider-reported destruction, consistent with the lifecycle record' }
}

function errorTerminationCheck(error: MvpError, evidence: LoadedEvidence, executionId?: string): ValidationCheck {
  const id = 'fer-poc.check.termination/1'
  const persisted = executionId ? lifecycleCleanup(evidence, executionId) : undefined
  // Collection failure is not a teardown failure: the partial receipt carries the teardown result.
  if (error.code === 'output_collection_failed' && error.partial?.receipt) {
    return terminationCheck(error.partial.receipt.termination, evidence, executionId ?? '')
  }
  if (error.code === 'cleanup_unknown') {
    return { id, outcome: 'NOT_EVALUATED', detail: bounded(error.message) }
  }
  if (error.code === 'cleanup_failed') {
    return { id, outcome: 'FAIL', detail: bounded(error.message) }
  }
  if (persisted === 'unknown') return { id, outcome: 'NOT_EVALUATED', detail: `Lifecycle records ${persisted}` }
  if (persisted === 'failed') return { id, outcome: 'FAIL', detail: `Lifecycle records ${persisted}` }
  return { id, outcome: 'FAIL', detail: `Execution ended with ${error.code}: ${bounded(error.message)}` }
}

function artifactChecks(result: MvpResult, request: MvpRequest, evidence: LoadedEvidence): ValidationCheck[] {
  const checks: ValidationCheck[] = []
  const problems: string[] = []
  const incomplete: string[] = []
  const wire = result.artifacts
  const total = wire.reduce((sum, artifact) => sum + artifact.bytes, 0)

  const byId = new Map<string, Uint8Array>()
  for (const artifact of wire) {
    let bytes: Uint8Array
    try {
      bytes = decodeStrictBase64(artifact.data)
    } catch (error) {
      problems.push(`${artifact.id}: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    byId.set(artifact.id, bytes)
    if (bytes.length !== artifact.bytes) problems.push(`${artifact.id}: declares ${artifact.bytes} bytes, transports ${bytes.length}`)
    if (sha256(bytes) !== artifact.digest) problems.push(`${artifact.id}: transported bytes do not hash to ${artifact.digest}`)
    const bundled = evidence.artifacts.get(artifact.id)
    if (!bundled) incomplete.push(`missing artifact file for ${artifact.id}`)
    else if (sha256(bundled) !== artifact.digest || bundled.length !== artifact.bytes) {
      problems.push(`${artifact.id}: artifact file does not match the response`)
    }
    const receiptOutput = result.receipt.execution.outputs.find(output => output.id === artifact.id)
    if (!receiptOutput) problems.push(`${artifact.id}: missing from receipt.outputs`)
    else {
      if (receiptOutput.path !== artifact.path) problems.push(`${artifact.id}: receipt path differs`)
      if (receiptOutput.digest !== artifact.digest) problems.push(`${artifact.id}: receipt digest differs`)
      if (receiptOutput.bytes !== artifact.bytes) problems.push(`${artifact.id}: receipt byte count differs`)
      if (receiptOutput.mediaType !== artifact.mediaType) problems.push(`${artifact.id}: receipt media type differs`)
    }
  }
  if (wire.length !== result.receipt.execution.outputs.length) problems.push('receipt.outputs count differs from transported artifacts')
  if (total > request.request.limits.maxOutputBytes) problems.push(`artifacts total ${total} exceeds ${request.request.limits.maxOutputBytes}`)
  if (result.receipt.usage.outputBytes !== total) problems.push(`usage.outputBytes ${result.receipt.usage.outputBytes} differs from artifact total ${total}`)
  for (const expected of request.request.expectedOutput?.paths ?? []) {
    if (!wire.some(artifact => artifact.path === expected)) problems.push(`missing expected output ${expected}`)
  }
  checks.push({
    id: 'fer-poc.check.artifact-integrity/1',
    outcome: problems.length ? 'FAIL' : incomplete.length ? 'NOT_EVALUATED' : 'PASS',
    ...(detailOf([...problems, ...incomplete]) ? { detail: detailOf([...problems, ...incomplete])! } : {}),
  })

  if (!byId.size && !incomplete.length) {
    checks.push({ id: 'fer-poc.check.artifact-bundle/1', outcome: 'NOT_EVALUATED', detail: 'No artifacts to compare with the bundle' })
  } else {
    checks.push({
      id: 'fer-poc.check.artifact-bundle/1',
      outcome: incomplete.length ? 'NOT_EVALUATED' : 'PASS',
      ...(incomplete.length ? { detail: bounded(incomplete.join('; ')) } : {}),
    })
  }
  return checks
}

/** Destinations a broker-owned probe must assert DENIED before isolation can even be discussed. */
const PROBE_DESTINATIONS = [
  { key: 'tcp_1.1.1.1_80', destination: '1.1.1.1:80 (numeric IP)', expect: 'DENIED' },
  { key: 'tcp_1.1.1.1_443', destination: '1.1.1.1:443 (numeric IP)', expect: 'DENIED' },
  { key: 'metadata_tcp_169.254.169.254_80', destination: '169.254.169.254:80 (metadata)', expect: 'DENIED' },
  { key: 'dns_example_com', destination: 'DNS example.com', expect: 'DENIED' },
  { key: 'https_example_com', destination: 'HTTPS example.com', expect: 'DENIED' },
] as const

const probeReachable = (observed: string): boolean => /^(TCP|DNS|HTTPS|HTTP)_OK\b/.test(observed.trim())

const teardownBasis = (cleanup: 'confirmed' | 'unknown' | 'failed' | undefined): Isolation['basis']['teardown'] =>
  cleanup === 'confirmed' ? 'reported' : 'unknown'

/**
 * Assess isolation from a broker-owned probe artifact only.
 *
 * The workload cannot supply this artifact: it is an input from the broker's pinned copy, and the
 * artifact-integrity check covers its bytes. `verified` requires an attested teardown, which Stage C
 * does not have, so a clean probe is `unverified`, never `verified`.
 */
function isolationAssessment(
  evidence: LoadedEvidence,
  cleanup: 'confirmed' | 'unknown' | 'failed' | undefined,
): Isolation {
  const teardown = teardownBasis(cleanup)
  const probe = [...evidence.artifacts.entries()].find(([id]) => id.endsWith('/isolation.json'))
  if (!probe) {
    return {
      status: 'unverified',
      basis: { egress: 'not_probed', teardown },
      checks: [],
      reasons: ['isolation: no broker-owned isolation probe artifact in the bundle'],
    }
  }
  let parsed: Record<string, unknown>
  try {
    const value: unknown = JSON.parse(decodeText(probe[1]))
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('probe is not a JSON object')
    parsed = value as Record<string, unknown>
  } catch (error) {
    return {
      status: 'unverified',
      basis: { egress: 'not_probed', teardown },
      checks: [],
      reasons: [`isolation: probe artifact is unreadable (${error instanceof Error ? error.message : String(error)})`],
    }
  }
  const checks: IsolationCheck[] = []
  for (const probeDestination of PROBE_DESTINATIONS) {
    const value = parsed[probeDestination.key]
    if (typeof value !== 'string') continue
    const observed = value.slice(0, 200)
    checks.push({
      destination: probeDestination.destination,
      expect: probeDestination.expect,
      observed,
      outcome: probeReachable(observed) ? 'FAIL' : 'PASS',
    })
  }
  const reachable = checks.filter(check => check.outcome === 'FAIL')
  if (reachable.length > 0) {
    return {
      status: 'failed',
      basis: { egress: 'reachable', teardown },
      checks,
      reasons: [`isolation: reachable despite deny_all — ${reachable.map(check => check.destination).join(', ')}; this execution is not evidence of network isolation`],
    }
  }
  return {
    status: 'unverified',
    basis: { egress: 'denied', teardown },
    checks,
    reasons: [`isolation: probe destinations denied, but teardown is ${teardown}, not attested; isolation is unverified`],
  }
}

function collectionForResult(result: MvpResult, request: MvpRequest | undefined): Collection {
  const expected = request?.request.expectedOutput?.paths?.length ?? 0
  if (expected === 0) return { status: 'none' }
  return { status: 'collected', artifactCount: result.artifacts.length, expectedArtifacts: expected }
}

function collectionForError(error: MvpError): Collection {
  if (error.code !== 'output_collection_failed') return { status: 'not_evaluated' }
  const attempts = /(\d+) attempt/i.exec(error.message)?.[1]
  return {
    status: 'failed',
    ...(attempts === undefined ? {} : { attempts: Number(attempts) }),
    lastError: bounded(error.message),
    ...(error.partial?.reconcile ? { reconcile: error.partial.reconcile } : {}),
  }
}

function resultChecks(
  result: MvpResult,
  request: MvpRequest | undefined,
  ticket: PocTicket,
  evidence: LoadedEvidence,
  options: ValidationOptions,
): ValidationCheck[] {
  const checks: ValidationCheck[] = []
  const digestProblems = requestDigestProblems(ticket, evidence.files.get('request.ndjson') ?? new Uint8Array())
  checks.push({ id: 'fer-poc.check.ticket-binding/1', outcome: digestProblems.length ? 'FAIL' : 'PASS', ...(detailOf(digestProblems) ? { detail: detailOf(digestProblems)! } : {}) })

  const binding: string[] = []
  if (result.requestDigest !== ticket.requestDigest) binding.push('response.requestDigest differs from the Ticket')
  if (result.executionId !== ticket.executionId) binding.push('response.executionId differs from the Ticket')
  if (result.receipt.requestDigest !== ticket.requestDigest) binding.push('receipt.requestDigest differs from the Ticket')
  if (result.receipt.execution.executionId !== ticket.executionId) binding.push('receipt.execution.executionId differs from the Ticket')
  if (result.receipt.execution.taskId !== ticket.taskId) binding.push('receipt.execution.taskId differs from the Ticket')
  if (result.receipt.identity.adapterId !== options.adapterId) binding.push(`adapterId ${result.receipt.identity.adapterId} is not the trusted ${options.adapterId}`)
  checks.push({ id: 'fer-poc.check.response-binding/1', outcome: binding.length ? 'FAIL' : 'PASS', ...(detailOf(binding) ? { detail: detailOf(binding)! } : {}) })

  const inputs: string[] = []
  if (!request) {
    checks.push({ id: 'fer-poc.check.input-digest/1', outcome: 'NOT_EVALUATED', detail: 'Request bytes did not parse' })
  } else {
    const declared = result.receipt.execution.inputDigests
    for (const input of request.request.inputs) {
      const data = request.inputData.find(entry => entry.id === input.id)
      if (!data) { inputs.push(`${input.id}: no inputData entry`); continue }
      try {
        const bytes = decodeStrictBase64(data.data)
        if (bytes.length !== input.bytes) inputs.push(`${input.id}: inputData length ${bytes.length} differs from ${input.bytes}`)
        if (sha256(bytes) !== input.digest) inputs.push(`${input.id}: inputData digest differs`)
      } catch (error) {
        inputs.push(`${input.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
      if (declared[input.id] !== input.digest) inputs.push(`${input.id}: receipt declares ${declared[input.id] ?? 'nothing'}`)
    }
    if (Object.keys(declared).length !== request.request.inputs.length) inputs.push('receipt inputDigests count differs from the request')
    checks.push({ id: 'fer-poc.check.input-digest/1', outcome: inputs.length ? 'FAIL' : 'PASS', ...(detailOf(inputs) ? { detail: detailOf(inputs)! } : {}) })
  }

  const consistency: string[] = []
  if (result.receipt.execution.status !== result.receipt.workload.status) consistency.push('receipt.execution.status differs from workload.status')
  if (result.receipt.workload.endedAt && result.receipt.execution.endedAt
    && result.receipt.workload.endedAt !== result.receipt.execution.endedAt) consistency.push('workload.endedAt differs from execution.endedAt')
  checks.push({ id: 'fer-poc.check.workload-consistency/1', outcome: consistency.length ? 'FAIL' : 'PASS', ...(detailOf(consistency) ? { detail: detailOf(consistency)! } : {}) })

  const workloadProblems: string[] = []
  if (result.receipt.workload.status !== 'completed') workloadProblems.push(`workload status is ${result.receipt.workload.status}`)
  else if (result.receipt.workload.exitCode === undefined) workloadProblems.push('completed workload has no exitCode')
  else if (result.receipt.workload.exitCode !== 0) workloadProblems.push(`command exited ${result.receipt.workload.exitCode}`)
  checks.push({ id: 'fer-poc.check.workload/1', outcome: workloadProblems.length ? 'FAIL' : 'PASS', ...(detailOf(workloadProblems) ? { detail: detailOf(workloadProblems)! } : {}) })

  const egress: string[] = []
  if (!request) egress.push('request bytes did not parse')
  else {
    if (request.request.egress.mode !== 'deny_all') egress.push(`request egress is ${request.request.egress.mode}, not deny_all`)
    if (!sameEgress(result.receipt.execution.egress, request.request.egress)) egress.push('receipt egress differs from the request')
    if (!samePlacement(result.receipt.identity.placement, request.request.placement ?? {})) egress.push('receipt placement differs from the request')
  }
  checks.push({ id: 'fer-poc.check.egress/1', outcome: egress.length ? 'FAIL' : 'PASS', ...(detailOf(egress) ? { detail: detailOf(egress)! } : {}) })

  if (request) checks.push(...artifactChecks(result, request, evidence))
  else {
    checks.push({ id: 'fer-poc.check.artifact-integrity/1', outcome: 'NOT_EVALUATED', detail: 'Request bytes did not parse' })
    checks.push({ id: 'fer-poc.check.artifact-bundle/1', outcome: 'NOT_EVALUATED', detail: 'Request bytes did not parse' })
  }

  const expectedArtifacts = request?.request.expectedOutput?.paths?.length ?? 0
  checks.push({
    id: 'fer-poc.check.collection/1',
    outcome: request ? 'PASS' : 'NOT_EVALUATED',
    detail: request
      ? `${result.artifacts.length} artifact(s) collected for ${expectedArtifacts} expected path(s)`
      : 'Request bytes did not parse',
  })
  checks.push(terminationCheck(result.receipt.termination, evidence, ticket.executionId))
  return checks
}

function errorChecks(
  error: MvpError,
  request: MvpRequest | undefined,
  ticket: PocTicket,
  evidence: LoadedEvidence,
): ValidationCheck[] {
  const checks: ValidationCheck[] = []
  const digestProblems = requestDigestProblems(ticket, evidence.files.get('request.ndjson') ?? new Uint8Array())
  checks.push({ id: 'fer-poc.check.ticket-binding/1', outcome: digestProblems.length ? 'FAIL' : 'PASS', ...(detailOf(digestProblems) ? { detail: detailOf(digestProblems)! } : {}) })

  const binding: string[] = []
  if (error.requestDigest !== undefined && error.requestDigest !== ticket.requestDigest) binding.push('response.requestDigest differs from the Ticket')
  if (error.executionId !== undefined && error.executionId !== ticket.executionId) binding.push('response.executionId differs from the Ticket')
  checks.push({ id: 'fer-poc.check.response-binding/1', outcome: binding.length ? 'FAIL' : 'PASS', ...(detailOf(binding) ? { detail: detailOf(binding)! } : {}) })
  checks.push({ id: 'fer-poc.check.workload/1', outcome: 'NOT_EVALUATED', detail: error.code === 'output_collection_failed'
    ? 'FER reports the workload completed, but the completion claim is not verified'
    : `Execution ended with ${error.code}` })
  checks.push(error.code === 'output_collection_failed'
    ? { id: 'fer-poc.check.collection/1', outcome: 'FAIL', detail: bounded(error.message) }
    : { id: 'fer-poc.check.collection/1', outcome: 'NOT_EVALUATED', detail: `Execution ended with ${error.code}` })
  checks.push({ id: 'fer-poc.check.egress/1', outcome: request ? 'PASS' : 'NOT_EVALUATED', ...(request ? {} : { detail: 'Request bytes did not parse' }) })
  checks.push({ id: 'fer-poc.check.artifact-integrity/1', outcome: 'NOT_EVALUATED', detail: 'No successful result frame to verify' })
  checks.push({ id: 'fer-poc.check.artifact-bundle/1', outcome: 'NOT_EVALUATED', detail: 'No successful result frame to verify' })
  checks.push(errorTerminationCheck(error, evidence, error.executionId ?? ticket.executionId))
  return checks
}

/**
 * Verify one Stage A bundle against the expected host-owned Ticket.
 *
 * The FER report inside the response is recorded (`ferReportVerdict`) but never consulted below.
 */
export function validateStageAEvidence(
  expectedTicket: PocTicket,
  evidence: LoadedEvidence,
  options: ValidationOptions,
): ValidationResult {
  const checks: ValidationCheck[] = []
  const limitations: string[] = [
    'The two DSH Sessions share one OS process; this is a logical separation, not an OS trust boundary',
    'Provider isolation, egress enforcement and semantic correctness are not verified',
    'FER can fabricate internally consistent evidence; Stage A tests binding and consistency, not a malicious FER',
  ]
  let ferReportVerdict: ValidationResult['ferReportVerdict']

  // 1. Bundle integrity: loader problems dominate, then every manifest entry must match the bytes on disk.
  const integrity: string[] = [...evidence.problems]
  for (const [relative, digest] of Object.entries(evidence.manifest.files)) {
    const bytes = evidence.files.get(relative)
    if (!bytes) { integrity.push(`${relative}: listed in the manifest but missing`); continue }
    if (sha256(bytes) !== digest) integrity.push(`${relative}: content does not match the manifest`)
  }
  for (const [id, entry] of Object.entries(evidence.manifest.artifacts)) {
    const bytes = evidence.artifacts.get(id)
    if (!bytes) { integrity.push(`${id}: artifact file missing`); continue }
    if (sha256(bytes) !== entry.digest || bytes.length !== entry.bytes) integrity.push(`${id}: artifact file does not match the manifest`)
  }
  checks.push({ id: 'fer-poc.check.bundle/1', outcome: integrity.length ? 'FAIL' : 'PASS', ...(detailOf(integrity) ? { detail: detailOf(integrity)! } : {}) })

  // 2. Process outcome: a non-zero exit or a backend timeout is never a clean run.
  const processProblems: string[] = []
  const processBytes = evidence.files.get('process.json')
  let exitCode: number | null
  let timedOut = false
  if (processBytes) {
    try {
      const process = JSON.parse(decodeText(processBytes)) as { exitCode?: unknown; timedOut?: unknown }
      exitCode = typeof process.exitCode === 'number' ? process.exitCode : null
      timedOut = process.timedOut === true
      if (timedOut) processProblems.push('the backend ended the FER process at its deadline')
    } catch (error) {
      // A corrupted process record is evidence failure, not an exception: report it and keep checking.
      exitCode = null
      processProblems.push(`process.json is unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }
  } else {
    const exitText = evidence.files.get('exit.code') ? decodeText(evidence.files.get('exit.code')!) : undefined
    exitCode = exitText === undefined || exitText.trim() === 'null' ? null : Number(exitText.trim())
  }
  if (exitCode === null || !Number.isInteger(exitCode)) processProblems.push('exit code is not an integer')
  else if (exitCode !== 0) processProblems.push(`FER exited ${exitCode}`)
  checks.push({ id: 'fer-poc.check.process/1', outcome: processProblems.length ? 'FAIL' : 'PASS', ...(detailOf(processProblems) ? { detail: detailOf(processProblems)! } : {}) })

  // 3. Response frame and request bytes.
  let response: MvpResponse | undefined
  const frameProblems: string[] = []
  try {
    const parsed = MvpResponseSchema.safeParse(oneJsonLine(evidence.files.get('response.ndjson') ?? new Uint8Array()))
    if (parsed.success) response = parsed.data
    else frameProblems.push(...parsed.error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`))
  } catch (error) {
    frameProblems.push(error instanceof Error ? error.message : String(error))
  }
  checks.push({ id: 'fer-poc.check.response-frame/1', outcome: frameProblems.length ? 'FAIL' : 'PASS', ...(detailOf(frameProblems) ? { detail: detailOf(frameProblems)! } : {}) })

  let request: MvpRequest | undefined
  const requestProblems: string[] = []
  try {
    const parsed = MvpRequestSchema.safeParse(parseStrictJson(decodeText(evidence.files.get('request.ndjson') ?? new Uint8Array())))
    if (parsed.success) {
      request = parsed.data
      // Field-level binding: the digest alone does not prove which execution this was.
      if (request.request.executionId !== expectedTicket.executionId) {
        requestProblems.push(`request.executionId ${request.request.executionId} differs from the Ticket ${expectedTicket.executionId}`)
      }
      if (request.request.taskId !== expectedTicket.taskId) {
        requestProblems.push(`request.taskId ${request.request.taskId} differs from the Ticket ${expectedTicket.taskId}`)
      }
    } else {
      requestProblems.push(...parsed.error.issues.map(issue => `${issue.path.join('.') || '<root>'}: ${issue.message}`))
    }
  } catch (error) {
    requestProblems.push(error instanceof Error ? error.message : String(error))
  }
  checks.push({ id: 'fer-poc.check.request/1', outcome: requestProblems.length ? 'FAIL' : 'PASS', ...(detailOf(requestProblems) ? { detail: detailOf(requestProblems)! } : {}) })

  if (response?.kind === 'result' || response?.kind === 'error') {
    ferReportVerdict = response.kind === 'result' ? response.report.verdict : response.partial?.report?.verdict
  }

  if (response?.kind === 'result') checks.push(...resultChecks(response, request, expectedTicket, evidence, options))
  else if (response?.kind === 'error') checks.push(...errorChecks(response, request, expectedTicket, evidence))
  else {
    for (const id of ['fer-poc.check.ticket-binding/1', 'fer-poc.check.response-binding/1', 'fer-poc.check.workload/1',
      'fer-poc.check.egress/1', 'fer-poc.check.artifact-integrity/1', 'fer-poc.check.artifact-bundle/1',
      'fer-poc.check.termination/1']) {
      checks.push({ id, outcome: 'NOT_EVALUATED', detail: 'No parseable response to check against' })
    }
  }

  const result = response?.kind === 'result' ? response : undefined
  const error = response?.kind === 'error' ? response : undefined
  const cleanup = result?.receipt.termination.cleanup ?? error?.partial?.receipt?.termination.cleanup
  const isolation = isolationAssessment(evidence, cleanup)
  const collection = result
    ? collectionForResult(result, request)
    : error ? collectionForError(error) : { status: 'not_evaluated' as const }
  limitations.push(...isolation.reasons)
  if (collection.status === 'failed') {
    limitations.push('collection: failed after a workload FER reports completed; no artifact was collected, and re-running the workload is not a reconcile')
  }
  // Isolation never changes this verdict. A collection failure is INCOMPLETE unless another
  // check already failed; it is not a workload failure and never an ACCEPT without artifacts.
  const executionChecks = checks.filter(check => check.id !== 'fer-poc.check.collection/1')
  const base = verdictOf(executionChecks)
  const verdict: Verdict = collection.status === 'failed' && base === 'ACCEPT' ? 'INCOMPLETE' : base
  return {
    verdict,
    checks,
    limitations,
    isolation,
    collection,
    ...(ferReportVerdict ? { ferReportVerdict } : {}),
  }
}

/** Digest of the manifest bytes, recorded on the decision for reproducibility. */
export function manifestDigest(evidence: LoadedEvidence): Digest {
  return sha256(evidence.manifestBytes)
}
