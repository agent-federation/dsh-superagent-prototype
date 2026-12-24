#!/usr/bin/env node
/**
 * Stage A runner for the DSH ↔ FER protocol PoC (fer-poc#56).
 *
 *   node scripts/fer-poc/stage-a.ts --fer-root <fer-poc checkout> --state-dir <dir> [--run-id <id>]
 *
 * One bound synthetic Ticket, one `fer.mvp/0` execution through the FER M2A fake provider, raw
 * evidence preserved, then a second DSH Session validates the bytes and records its own decision.
 * It makes no isolation or egress claim and never runs Stage B.
 *
 * Exit status: 0 ACCEPT, 1 REJECT/INCOMPLETE, 2 bad invocation or runtime failure.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { PocDecisionSchema, PocTicketSchema, StageARunIdSchema, type PocDecision, type PocTicket } from '../../src/fer-poc/contracts.ts'
import { openStageASessions } from '../../src/fer-poc/contexts.ts'
import { buildDecision, writeDecision } from '../../src/fer-poc/decision.ts'
import { loadEvidenceBundle, writeEvidenceBundle } from '../../src/fer-poc/evidence.ts'
import { FerM2aBackend } from '../../src/fer-poc/fer-backend.ts'
import { encodeStageARequest, sha256Digest } from '../../src/fer-poc/request.ts'
import { manifestDigest, validateStageAEvidence, type ValidationResult } from '../../src/fer-poc/validator.ts'

const USAGE = 'usage: stage-a.ts --fer-root <fer-poc checkout> --state-dir <dir> [--run-id <id>]'

export interface StageARunOptions {
  readonly ferRoot: string
  readonly stateDir: string
  readonly runId: string
  readonly now?: () => string
}

export interface StageARunResult {
  readonly runId: string
  readonly runDir: string
  readonly evidenceDir: string
  readonly decisionPath: string
  readonly decision: PocDecision
  readonly validation: ValidationResult
}

const isoNow = (): string => new Date().toISOString()

async function writeHostTicket(runDir: string, ticket: PocTicket): Promise<string> {
  await mkdir(runDir, { recursive: true, mode: 0o700 }) // NOSONAR: operator state directory plus a validated run id; no Worker or model input.
  const path = join(runDir, 'ticket.json')
  await writeFile(path, `${JSON.stringify(ticket, null, 2)}\n`, { mode: 0o600 }) // NOSONAR: fixed file name under the same operator directory.
  return path
}

/**
 * Run one Stage A experiment and return the recorded decision.
 *
 * The host-owned Ticket is written before submission and re-read for validation; the evidence
 * directory never becomes the source of the expected Ticket.
 */
export async function runStageA(options: StageARunOptions): Promise<StageARunResult> {
  const now = options.now ?? isoNow
  const runId = StageARunIdSchema.parse(options.runId)
  const runDir = join(options.stateDir, 'fer-poc', 'runs', runId)
  const evidenceDir = join(runDir, 'evidence')
  await mkdir(evidenceDir, { recursive: true, mode: 0o700 }) // NOSONAR: fixed child of the operator run directory.

  const encoded = encodeStageARequest({ executionId: 'fer-poc-exec-1', taskId: 'fer-poc-task-1' })
  const ticket = PocTicketSchema.parse({
    schemaVersion: 1,
    ticketId: 'fer-poc-ticket-1',
    createdAt: now(),
    executionId: encoded.request.request.executionId,
    taskId: encoded.request.request.taskId,
    requestDigest: encoded.requestDigest,
  })
  const ticketPath = await writeHostTicket(runDir, ticket)

  const observations = new Map<string, Awaited<ReturnType<FerM2aBackend['execute']>>>()
  const validations = new Map<string, { result: ValidationResult; decision: PocDecision }>()
  const backend = new FerM2aBackend({ ferRoot: options.ferRoot, lifecyclePath: join(evidenceDir, 'lifecycle.json') })

  const readHostTicket = async (): Promise<PocTicket> => {
    const stored = PocTicketSchema.parse(JSON.parse(await readFile(ticketPath, 'utf8')))
    if (stored.requestDigest !== ticket.requestDigest || stored.ticketId !== ticket.ticketId) {
      throw new Error('The host-owned Ticket changed after submission')
    }
    return stored
  }

  const sessions = await openStageASessions({
    stateDir: options.stateDir,
    runId,
    host: {
      submit: async id => {
        if (id !== runId) throw new Error(`Unknown run ${id}`)
        const observation = await backend.execute({
          executionId: ticket.executionId,
          taskId: ticket.taskId,
          requestBytes: encoded.frameBytes,
        })
        observations.set(runId, observation)
        await writeEvidenceBundle(evidenceDir, observation, { lifecyclePath: join(evidenceDir, 'lifecycle.json') })
        return {
          runId,
          executionId: ticket.executionId,
          requestDigest: ticket.requestDigest,
          exitCode: observation.exitCode,
          timedOut: observation.timedOut,
          evidenceDir,
        }
      },
      validate: async (id, validator) => {
        if (id !== runId) throw new Error(`Unknown run ${id}`)
        if (!observations.has(runId)) throw new Error('No submission to validate')
        const expected = await readHostTicket()
        const evidence = await loadEvidenceBundle(evidenceDir)
        const result = validateStageAEvidence(expected, evidence, { adapterId: 'fake' })
        const requestBytes = evidence.files.get('request.ndjson') ?? new Uint8Array()
        const responseBytes = evidence.files.get('response.ndjson') ?? new Uint8Array()
        const decision = buildDecision({
          runId,
          ticketId: expected.ticketId,
          executionId: expected.executionId,
          requestDigest: expected.requestDigest,
          validator,
          evidence: {
            manifestDigest: manifestDigest(evidence),
            requestDigest: sha256Digest(requestBytes),
            responseDigest: sha256Digest(responseBytes),
          },
          result,
          now: now(),
        })
        validations.set(runId, { result, decision })
        return { verdict: result.verdict, checks: result.checks, ferReportVerdict: result.ferReportVerdict }
      },
      record: async (id, validator) => {
        const stored = validations.get(id)
        if (!stored) throw new Error('No validation to record')
        const decisionPath = join(runDir, 'decision.json')
        await writeDecision(decisionPath, stored.decision)
        return { recorded: true, decisionPath, verdict: stored.decision.verdict, validator }
      },
    },
  })

  try {
    await sessions.initiator.call('fer_poc_submit', { runId })
    await sessions.validator.call('fer_poc_validate', { runId })
    await sessions.validator.call('fer_poc_record_decision', { runId })
  } finally {
    await sessions.dispose()
  }

  const stored = validations.get(runId)
  if (!stored) throw new Error('The validator produced no decision')
  const decisionPath = join(runDir, 'decision.json')
  const decision = PocDecisionSchema.parse(JSON.parse(await readFile(decisionPath, 'utf8'))) // NOSONAR: fixed file name under the operator run directory.
  return { runId, runDir, evidenceDir, decisionPath, decision, validation: stored.result }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      'fer-root': { type: 'string' },
      'state-dir': { type: 'string' },
      'run-id': { type: 'string' },
    },
  })
  if (!values['fer-root'] || !values['state-dir']) {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  try {
    const runId = values['run-id'] ?? `stage-a-${new Date().toISOString().replace(/[:.]/g, '-')}`
    const result = await runStageA({
      ferRoot: resolve(values['fer-root']),
      stateDir: resolve(values['state-dir']),
      runId,
    })
    process.stdout.write(`${JSON.stringify({
      runId: result.runId,
      runDir: result.runDir,
      evidenceDir: result.evidenceDir,
      decisionPath: result.decisionPath,
      verdict: result.decision.verdict,
      checks: result.decision.checks.map(check => `${check.id}:${check.outcome}`),
      isolation: result.decision.isolation.status,
      collection: result.decision.collection.status,
      signedBy: result.decision.signedBy,
      ferReportVerdict: result.decision.ferReportVerdict ?? null,
    }, null, 2)}\n`)
    return result.decision.verdict === 'ACCEPT' ? 0 : 1
  } catch (error) {
    process.stderr.write(`stage-a failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    return 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main()
