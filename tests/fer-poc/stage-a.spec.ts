/**
 * Stage A validator and integration tests (fer-poc#56).
 *
 * The control fixture is a real `fer.mvp/0` M2A response produced by the FER fake provider; the
 * tamper cases rebuild the bundle around mutated bytes and update the manifest, so they exercise
 * the bindings rather than only the file hashes.
 */
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test } from 'vitest'
import { PocTicketSchema, type PocTicket } from '../../src/fer-poc/contracts.ts'
import { openStageASessions } from '../../src/fer-poc/contexts.ts'
import { buildDecision } from '../../src/fer-poc/decision.ts'
import { EVIDENCE_LIMITS, loadEvidenceBundle, readBoundedFile, writeEvidenceBundle, type LoadedEvidence } from '../../src/fer-poc/evidence.ts'
import { FerM2aBackend } from '../../src/fer-poc/fer-backend.ts'
import { encodeStageARequest, requestDigestOf, sha256Digest } from '../../src/fer-poc/request.ts'
import { parseStrictJson } from '../../src/fer-poc/strict-json.ts'
import { manifestDigest, validateStageAEvidence, type ValidationResult } from '../../src/fer-poc/validator.ts'
import { runStageA } from '../../scripts/fer-poc/stage-a.ts'
import { tempRoot } from '../fixtures/tmp.ts'

const FIXTURES = fileURLToPath(new URL('../../fixtures/fer-poc/stage-a/', import.meta.url))
const responseFixture = (): Uint8Array => Uint8Array.from(readFileSync(join(FIXTURES, 'response.ndjson')))
const requestFixture = (): Uint8Array => Uint8Array.from(readFileSync(join(FIXTURES, 'request.ndjson')))
const lifecycleFixture = (): Uint8Array => Uint8Array.from(readFileSync(join(FIXTURES, 'lifecycle.json')))
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const tickets: string[] = []
const tempDir = (): string => {
  const dir = tempRoot('fer-poc-stage-a-')
  tickets.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tickets.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function expectedTicket(): PocTicket {
  const encoded = encodeStageARequest({ executionId: 'fer-poc-exec-1', taskId: 'fer-poc-task-1' })
  return PocTicketSchema.parse({
    schemaVersion: 1,
    ticketId: 'fer-poc-ticket-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    executionId: 'fer-poc-exec-1',
    taskId: 'fer-poc-task-1',
    requestDigest: encoded.requestDigest,
  })
}

interface BundleInput {
  request?: Uint8Array
  response?: Uint8Array
  lifecycle?: Uint8Array | null
}

async function writeBundle(dir: string, input: BundleInput = {}): Promise<string> {
  mkdirSync(dir, { recursive: true })
  const lifecycle = input.lifecycle === undefined ? lifecycleFixture() : input.lifecycle
  const lifecyclePath = join(dir, 'lifecycle.json')
  if (lifecycle !== null) writeFileSync(lifecyclePath, lifecycle, { mode: 0o600 })
  await writeEvidenceBundle(dir, {
    requestBytes: input.request ?? requestFixture(),
    responseBytes: input.response ?? responseFixture(),
    stderrBytes: new Uint8Array(),
    exitCode: 0,
    timedOut: false,
  }, lifecycle === null ? {} : { lifecyclePath })
  return dir
}

async function load(dir: string): Promise<LoadedEvidence> {
  return await loadEvidenceBundle(dir)
}

async function validate(dir: string, ticket = expectedTicket()): Promise<ValidationResult> {
  return validateStageAEvidence(ticket, await load(dir), { adapterId: 'fake' })
}

function mutateResponse(mutate: (value: Record<string, unknown>) => void): Uint8Array {
  const value = JSON.parse(decoder.decode(responseFixture())) as Record<string, unknown>
  mutate(value)
  return encoder.encode(JSON.stringify(value))
}

/** Recompute the manifest from the files on disk, as an attacker updating it would. */
function rewriteManifest(dir: string, extraFiles: string[] = []): void {
  const manifestPath = join(dir, 'manifest.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    files: Record<string, string>
    artifacts: Record<string, { file: string; digest: string; bytes: number }>
  }
  for (const extra of extraFiles) {
    manifest.files[extra] = sha256Digest(Uint8Array.from(readFileSync(join(dir, extra))))
  }
  for (const relative of Object.keys(manifest.files)) {
    manifest.files[relative] = sha256Digest(Uint8Array.from(readFileSync(join(dir, relative))))
  }
  for (const entry of Object.values(manifest.artifacts)) {
    const bytes = Uint8Array.from(readFileSync(join(dir, entry.file)))
    entry.digest = sha256Digest(bytes)
    entry.bytes = bytes.length
    manifest.files[entry.file] = entry.digest
  }
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
}

const outcome = (result: ValidationResult, id: string): string | undefined =>
  result.checks.find(check => check.id === id)?.outcome

describe('Stage A control run', () => {
  test('the captured FER response validates to ACCEPT against the host-owned Ticket', async () => {
    const encoded = encodeStageARequest({ executionId: 'fer-poc-exec-1', taskId: 'fer-poc-task-1' })
    expect(Buffer.from(encoded.lineBytes).toString('utf8')).toBe(decoder.decode(requestFixture()).trimEnd())
    const result = await validate(await writeBundle(tempDir()))
    expect(result.verdict).toBe('ACCEPT')
    expect(result.checks.filter(check => check.outcome !== 'PASS')).toEqual([])
    expect(result.ferReportVerdict).toBe('PASS')
  })

  test('a ticket.json inside the bundle cannot change the expected Ticket', async () => {
    const dir = await writeBundle(tempDir())
    const forged = { ...expectedTicket(), requestDigest: sha256Digest(encoder.encode('forged')) }
    writeFileSync(join(dir, 'ticket.json'), JSON.stringify(forged))
    rewriteManifest(dir, ['ticket.json'])
    expect((await validate(dir)).verdict).toBe('ACCEPT')
  })
})

describe('Stage A tamper matrix', () => {
  test('a modified request is rejected by the request digest', async () => {
    const dir = await writeBundle(tempDir(), {
      request: encoder.encode(decoder.decode(requestFixture()).replace('cat /sandbox/fer/input.txt', 'cat /etc/hostname')),
    })
    const result = await validate(dir)
    expect(result.verdict).toBe('REJECT')
    expect(outcome(result, 'fer-poc.check.ticket-binding/1')).toBe('FAIL')
  })

  test('a modified receipt digest is rejected by response binding', async () => {
    const dir = await writeBundle(tempDir(), {
      response: mutateResponse(value => {
        const receipt = value.receipt as Record<string, unknown>
        receipt.requestDigest = sha256Digest(encoder.encode('other request'))
      }),
    })
    const result = await validate(dir)
    expect(result.verdict).toBe('REJECT')
    expect(outcome(result, 'fer-poc.check.response-binding/1')).toBe('FAIL')
  })

  test('a workload status that disagrees with the execution receipt is rejected', async () => {
    const dir = await writeBundle(tempDir(), {
      response: mutateResponse(value => {
        const receipt = value.receipt as Record<string, unknown>
        receipt.workload = { ...(receipt.workload as Record<string, unknown>), status: 'failed' }
      }),
    })
    const result = await validate(dir)
    expect(result.verdict).toBe('REJECT')
    expect(outcome(result, 'fer-poc.check.workload-consistency/1')).toBe('FAIL')
  })

  test('a widened egress policy is rejected', async () => {
    const dir = await writeBundle(tempDir(), {
      response: mutateResponse(value => {
        const receipt = value.receipt as Record<string, unknown>
        const execution = receipt.execution as Record<string, unknown>
        execution.egress = { mode: 'allow_all' }
      }),
    })
    const result = await validate(dir)
    expect(result.verdict).toBe('REJECT')
    expect(outcome(result, 'fer-poc.check.egress/1')).toBe('FAIL')
  })

  test('a confirmed receipt against a failed lifecycle record is rejected', async () => {
    const lifecycle = JSON.parse(decoder.decode(lifecycleFixture())) as { records: { cleanup: string }[] }
    lifecycle.records[0]!.cleanup = 'cleanup_failed'
    const dir = await writeBundle(tempDir(), { lifecycle: encoder.encode(JSON.stringify(lifecycle)) })
    const result = await validate(dir)
    expect(result.verdict).toBe('REJECT')
    expect(outcome(result, 'fer-poc.check.termination/1')).toBe('FAIL')
  })

  test('a modified artifact byte is rejected even when the manifest is updated', async () => {
    const dir = await writeBundle(tempDir())
    const evidence = await load(dir)
    const entry = Object.values(evidence.manifest.artifacts)[0]!
    const path = join(dir, entry.file)
    const bytes = Uint8Array.from(readFileSync(path))
    writeFileSync(path, Uint8Array.from([...bytes, 0x21]))
    rewriteManifest(dir)
    const result = await validate(dir)
    expect(result.verdict).toBe('REJECT')
    expect(outcome(result, 'fer-poc.check.artifact-integrity/1')).toBe('FAIL')
  })

  test('a corrupted process.json is a controlled REJECT, not an exception', async () => {
    const dir = await writeBundle(tempDir())
    writeFileSync(join(dir, 'process.json'), '{"exitCode":')
    rewriteManifest(dir)
    const result = await validate(dir)
    expect(result.verdict).toBe('REJECT')
    expect(outcome(result, 'fer-poc.check.process/1')).toBe('FAIL')
    expect(result.checks.find(check => check.id === 'fer-poc.check.process/1')?.detail).toContain('process.json is unreadable')
  })

  test('a symlink in the bundle cannot read a file outside it', async () => {
    const dir = await writeBundle(tempDir())
    const outside = join(tempDir(), 'outside.txt')
    writeFileSync(outside, 'SECRET-OUTSIDE-BUNDLE')
    symlinkSync(outside, join(dir, 'leak'))
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { files: Record<string, string> }
    manifest.files['leak'] = sha256Digest(Uint8Array.from(readFileSync(outside)))
    writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    const evidence = await load(dir)
    expect(evidence.files.has('leak')).toBe(false)
    expect(evidence.problems.join(' ')).toMatch(/not a regular file|ELOOP|symbolic/i)
    const result = await validate(dir)
    expect(result.verdict).toBe('REJECT')
    expect(outcome(result, 'fer-poc.check.bundle/1')).toBe('FAIL')
  })

  test.skipIf(process.platform === 'win32')('a hardlink in the bundle is refused even though it is not a symlink', async () => {
    const dir = await writeBundle(tempDir())
    const outside = join(tempDir(), 'outside-hard.txt')
    writeFileSync(outside, 'SECRET-HARDLINK')
    linkSync(outside, join(dir, 'hard'))
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { files: Record<string, string> }
    manifest.files['hard'] = sha256Digest(Uint8Array.from(readFileSync(outside)))
    writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    const evidence = await load(dir)
    expect(evidence.files.has('hard')).toBe(false)
    expect(evidence.problems.join(' ')).toMatch(/hardlink/i)
    expect((await validate(dir)).verdict).toBe('REJECT')
  })

  test('a file that grows after the size check is reported instead of read to EOF', async () => {
    const dir = tempDir()
    const path = join(dir, 'grow.bin')
    writeFileSync(path, 'one')
    const handle = await open(path, 'r')
    try {
      const stats = await handle.stat()
      appendFileSync(path, '-and-more-than-checked')
      await expect(readBoundedFile(handle, stats.size, 'grow.bin')).rejects.toThrow(/changed size while being read/)
    } finally {
      await handle.close()
    }
  })

  test.skipIf(process.platform === 'win32')('a symlinked bundle root is refused', async () => {
    const real = await writeBundle(tempDir())
    const link = join(tempDir(), 'root-link')
    symlinkSync(real, link)
    const evidence = await load(link)
    expect(evidence.problems.join(' ')).toContain('bundle root is a symlink')
    expect((await validate(link)).verdict).toBe('REJECT')
  })

  test('a manifest entry swapped to a symlink after the first read is refused, not followed', async () => {
    const dir = await writeBundle(tempDir())
    expect((await load(dir)).problems).toEqual([])
    const outside = join(tempDir(), 'outside.bin')
    writeFileSync(outside, 'SECRET-OUTSIDE-BUNDLE')
    rmSync(join(dir, 'process.json'))
    symlinkSync(outside, join(dir, 'process.json'))
    const evidence = await load(dir)
    expect(evidence.files.has('process.json')).toBe(false)
    expect(evidence.problems.join(' ')).toMatch(/ELOOP|not a regular file|symbolic/i)
    expect((await validate(dir)).verdict).toBe('REJECT')
  })

  test('duplicate JSON members in the response are rejected', async () => {
    const bytes = encoder.encode(decoder.decode(responseFixture()).replace('"kind":"result"', '"kind":"result","kind":"result"'))
    const dir = await writeBundle(tempDir(), { response: bytes })
    const result = await validate(dir)
    expect(result.verdict).toBe('REJECT')
    expect(outcome(result, 'fer-poc.check.response-frame/1')).toBe('FAIL')
  })

  test('duplicate JSON members in the manifest are rejected', async () => {
    const dir = await writeBundle(tempDir())
    const manifestPath = join(dir, 'manifest.json')
    const text = readFileSync(manifestPath, 'utf8')
    writeFileSync(manifestPath, text.replace('"schemaVersion": 1,', '"schemaVersion": 1,\n  "schemaVersion": 1,'))
    const evidence = await load(dir)
    expect(evidence.problems.join(' ')).toContain('duplicate member')
    expect((await validate(dir)).verdict).toBe('REJECT')
  })

  test('an oversized directory listing is bounded instead of walked without limit', async () => {
    const dir = await writeBundle(tempDir())
    for (let index = 0; index <= EVIDENCE_LIMITS.maxListedEntries; index += 1) {
      writeFileSync(join(dir, `junk-${index}.txt`), 'x')
    }
    const evidence = await load(dir)
    expect(evidence.problems.join(' ')).toContain('entry cap')
    expect((await validate(dir)).verdict).toBe('REJECT')
  })

  test('a file over the per-file read cap is a controlled REJECT', async () => {
    const dir = await writeBundle(tempDir())
    const big = join(dir, 'big.bin')
    const bytes = Buffer.alloc(EVIDENCE_LIMITS.maxFileBytes + 1)
    writeFileSync(big, bytes)
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { files: Record<string, string> }
    manifest.files['big.bin'] = sha256Digest(Uint8Array.from(bytes))
    writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    const evidence = await load(dir)
    expect(evidence.problems.join(' ')).toContain('per-file cap')
    expect((await validate(dir)).verdict).toBe('REJECT')
  })

  test('a manifest naming more files than the read cap is a controlled REJECT', async () => {
    const dir = await writeBundle(tempDir())
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { files: Record<string, string> }
    for (let index = 0; index <= EVIDENCE_LIMITS.maxFiles; index += 1) {
      const name = `extra-${index}.txt`
      writeFileSync(join(dir, name), 'x')
      manifest.files[name] = sha256Digest(encoder.encode('x'))
    }
    writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    const evidence = await load(dir)
    expect(evidence.problems.join(' ')).toContain('more than 64 files')
    expect((await validate(dir)).verdict).toBe('REJECT')
  })

  test('a missing artifact file is INCOMPLETE, never ACCEPT', async () => {
    const dir = await writeBundle(tempDir())
    const evidence = await load(dir)
    const entry = Object.values(evidence.manifest.artifacts)[0]!
    rmSync(join(dir, entry.file))
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as {
      files: Record<string, string>
      artifacts: Record<string, unknown>
    }
    delete manifest.files[entry.file]
    delete manifest.artifacts[Object.keys(evidence.manifest.artifacts)[0]!]
    writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    const result = await validate(dir)
    expect(result.checks.filter(c => c.outcome === 'FAIL')).toEqual([])
    expect(result.verdict).toBe('INCOMPLETE')
  })

  test('a cleanup_unknown error keeps its evidence and is INCOMPLETE', async () => {
    const result = JSON.parse(decoder.decode(responseFixture())) as Record<string, unknown>
    const receipt = result.receipt as Record<string, unknown>
    const error = {
      mvpVersion: 'fer.mvp/0',
      kind: 'error',
      executionId: result.executionId,
      requestDigest: result.requestDigest,
      code: 'cleanup_unknown',
      message: 'Teardown unknown (ambiguous-404): HTTP 404',
      partial: { receipt: result.receipt, report: result.report, artifacts: result.artifacts },
      lifecycle: { phase: 'cleanup_unknown', cleanup: 'cleanup_unknown' },
    }
    const lifecycle = JSON.parse(decoder.decode(lifecycleFixture())) as { records: { cleanup: string }[] }
    lifecycle.records[0]!.cleanup = 'cleanup_unknown'
    expect(receipt).toBeDefined()
    const dir = await writeBundle(tempDir(), {
      response: encoder.encode(JSON.stringify(error)),
      lifecycle: encoder.encode(JSON.stringify(lifecycle)),
    })
    const validation = await validate(dir)
    expect(validation.verdict).toBe('INCOMPLETE')
    expect(outcome(validation, 'fer-poc.check.termination/1')).toBe('NOT_EVALUATED')
  })

  test('a flipped FER report verdict does not change the DSH decision', async () => {
    const dir = await writeBundle(tempDir(), {
      response: mutateResponse(value => {
        const report = value.report as Record<string, unknown>
        report.verdict = 'FAIL'
      }),
    })
    const result = await validate(dir)
    expect(result.verdict).toBe('ACCEPT')
    expect(result.ferReportVerdict).toBe('FAIL')
  })

  test('a joint replacement of request and the bundle ticket is still rejected', async () => {
    const dir = await writeBundle(tempDir())
    const altRequest = encoder.encode(decoder.decode(requestFixture()).replace('fer-poc-exec-1', 'fer-poc-exec-2'))
    writeFileSync(join(dir, 'request.ndjson'), altRequest)
    writeFileSync(join(dir, 'ticket.json'), JSON.stringify({
      ...expectedTicket(), executionId: 'fer-poc-exec-2', requestDigest: sha256Digest(altRequest),
    }))
    rewriteManifest(dir, ['ticket.json'])
    const result = await validate(dir)
    expect(result.verdict).toBe('REJECT')
    expect(outcome(result, 'fer-poc.check.ticket-binding/1')).toBe('FAIL')
  })
})

describe('Stage A bundle writer', () => {
  test('a lifecycle path outside the bundle is not included even when its prefix matches', async () => {
    const root = tempDir()
    const dir = join(root, 'run')
    const sibling = join(root, 'run-other')
    mkdirSync(dir, { recursive: true })
    mkdirSync(sibling, { recursive: true })
    writeFileSync(join(sibling, 'lifecycle.json'), '{}')
    const paths = await writeEvidenceBundle(dir, {
      requestBytes: requestFixture(),
      responseBytes: responseFixture(),
      stderrBytes: new Uint8Array(),
      exitCode: 0,
      timedOut: false,
    }, { lifecyclePath: join(sibling, 'lifecycle.json') })
    expect(paths.lifecycle).toBeUndefined()
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { files: Record<string, string> }
    expect(Object.keys(manifest.files)).not.toContain('lifecycle.json')
  })
})

describe('Stage A context separation', () => {
  test('the initiating Session cannot validate, and the validating Session cannot submit', async () => {
    const sessionDir = tempDir()
    const calls: string[] = []
    const sessions = await openStageASessions({
      stateDir: sessionDir,
      runId: 'separation-1',
      host: {
        submit: async runId => { calls.push(`submit:${runId}`); return { submitted: true } },
        validate: async runId => { calls.push(`validate:${runId}`); return { verdict: 'ACCEPT' } },
        record: async runId => { calls.push(`record:${runId}`); return { recorded: true } },
      },
    })
    try {
      await expect(sessions.initiator.call('fer_poc_validate', { runId: 'separation-1' })).rejects.toThrow()
      await expect(sessions.validator.call('fer_poc_submit', { runId: 'separation-1' })).rejects.toThrow()
      expect(calls).toEqual([])
      await sessions.initiator.call('fer_poc_submit', { runId: 'separation-1' })
      await sessions.validator.call('fer_poc_validate', { runId: 'separation-1' })
      expect(calls).toEqual(['submit:separation-1', 'validate:separation-1'])
    } finally {
      await sessions.dispose()
    }
  })
})

describe('Stage A strict JSON', () => {
  test('rejects duplicate members at any depth and accepts a clean document', () => {
    expect(() => parseStrictJson('{"a":1,"a":2}')).toThrow(/duplicate member/)
    expect(() => parseStrictJson('{"a":{"b":1,"b":2}}')).toThrow(/duplicate member/)
    expect(() => parseStrictJson('{"a":1} trailing')).toThrow(/trailing data/)
    expect(parseStrictJson('{"a":[1,2],"b":null}')).toEqual({ a: [1, 2], b: null })
  })
})

describe('Stage A backend', () => {
  const ferRoot = process.env.FER_POC_ROOT
  test.skipIf(process.platform === 'win32')('a deadline kills the process group, not only the direct child', async () => {
    const dir = tempDir()
    const marker = join(dir, 'survived.txt')
    const backend = new FerM2aBackend({
      ferRoot: dir,
      lifecyclePath: join(dir, 'lifecycle.json'),
      command: { bin: 'sh', args: ['-c', `(sleep 1; printf survived > ${JSON.stringify(marker)}) & sleep 30`] },
      timeoutMs: 300,
    })
    const encoded = encodeStageARequest({ executionId: 'fer-poc-exec-1', taskId: 'fer-poc-task-1' })
    const observation = await backend.execute({
      executionId: 'fer-poc-exec-1',
      taskId: 'fer-poc-task-1',
      requestBytes: encoded.frameBytes,
    })
    expect(observation.timedOut).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 1_500))
    expect(existsSync(marker)).toBe(false)
  }, 15_000)

  test.skipIf(!ferRoot)('an already-aborted signal ends the child process instead of running it', async () => {
    const dir = tempDir()
    const backend = new FerM2aBackend({ ferRoot: ferRoot!, lifecyclePath: join(dir, 'lifecycle.json') })
    const encoded = encodeStageARequest({ executionId: 'fer-poc-exec-1', taskId: 'fer-poc-task-1' })
    const controller = new AbortController()
    controller.abort()
    const observation = await backend.execute({
      executionId: 'fer-poc-exec-1',
      taskId: 'fer-poc-task-1',
      requestBytes: encoded.frameBytes,
    }, { signal: controller.signal, timeoutMs: 30_000 })
    expect(observation.exitCode === null || observation.exitCode !== 0).toBe(true)
  }, 60_000)
})

describe('Stage A end to end', () => {
  const ferRoot = process.env.FER_POC_ROOT
  test.skipIf(!ferRoot)('runs one FER execution and records an independent ACCEPT', async () => {
    const result = await runStageA({ ferRoot: ferRoot!, stateDir: tempDir(), runId: 'e2e-1' })
    expect(result.decision.verdict).toBe('ACCEPT')
    expect(result.decision.validator.sessionId).toContain('fer-poc-validator')
    expect(result.decision.ferReportVerdict).toBe('PASS')
    expect(createHash('sha256').update('gate').digest('hex')).toHaveLength(64)
  }, 180_000)
})

describe('Stage A request-field binding', () => {
  test('request.executionId mismatch fails the request check even when the digest is rebound', async () => {
    const mutated = encoder.encode(decoder.decode(requestFixture()).replace('"fer-poc-exec-1"', '"other-exec"'))
    const ticket = { ...expectedTicket(), requestDigest: requestDigestOf(mutated) }
    const result = await validate(await writeBundle(tempDir(), { request: mutated }), ticket)
    expect(outcome(result, 'fer-poc.check.request/1')).toBe('FAIL')
    expect(result.checks.find(check => check.id === 'fer-poc.check.request/1')?.detail).toContain('executionId')
  })

  test('request.taskId mismatch fails the request check even when the digest is rebound', async () => {
    const mutated = encoder.encode(decoder.decode(requestFixture()).replace('"fer-poc-task-1"', '"other-task"'))
    const ticket = { ...expectedTicket(), requestDigest: requestDigestOf(mutated) }
    const result = await validate(await writeBundle(tempDir(), { request: mutated }), ticket)
    expect(outcome(result, 'fer-poc.check.request/1')).toBe('FAIL')
    expect(result.checks.find(check => check.id === 'fer-poc.check.request/1')?.detail).toContain('taskId')
  })
})

describe('Stage A separate isolation and collection outcomes', () => {
  test('no probe artifact means isolation is unverified, not implied by execution success', async () => {
    const result = await validate(await writeBundle(tempDir()))
    expect(result.verdict).toBe('ACCEPT')
    expect(result.isolation.status).toBe('unverified')
    expect(result.isolation.basis.egress).toBe('not_probed')
    expect(result.isolation.reasons.join(' ')).toContain('probe')
  })

  test('a reachable numeric-IP destination is a failed isolation check, separate from the execution verdict', async () => {
    const probe = encoder.encode(JSON.stringify({
      'tcp_1.1.1.1_80': 'TCP_OK',
      'tcp_1.1.1.1_443': 'TCP_OK',
      'metadata_tcp_169.254.169.254_80': 'TCP_OK',
      'dns_example_com': 'DNS_DENIED gaierror',
      'https_example_com': 'HTTPS_DENIED URLError',
    }))
    const response = JSON.parse(decoder.decode(responseFixture()))
    response.artifacts = [...response.artifacts, {
      id: 'output:/sandbox/out/isolation.json',
      path: '/sandbox/out/isolation.json',
      digest: sha256Digest(probe),
      bytes: probe.length,
      mediaType: 'application/json',
      encoding: 'base64',
      data: Buffer.from(probe).toString('base64'),
    }]
    const result = await validate(await writeBundle(tempDir(), { response: encoder.encode(JSON.stringify(response)) }))
    expect(result.isolation.status).toBe('failed')
    expect(result.isolation.basis.egress).toBe('reachable')
    expect(result.isolation.checks.filter(check => check.outcome === 'FAIL').length).toBeGreaterThanOrEqual(3)
    expect(result.isolation.reasons.join(' ')).toContain('not evidence of network isolation')
  })

  test('a completed-but-uncollected execution is INCOMPLETE with a failed collection stage', async () => {
    const control = JSON.parse(decoder.decode(responseFixture()))
    const error = {
      mvpVersion: 'fer.mvp/0',
      kind: 'error',
      executionId: control.executionId,
      requestDigest: control.requestDigest,
      code: 'output_collection_failed',
      message: 'Output collection failed: output /sandbox/fer/out.txt could not be collected after 2 attempt(s): timeout',
      partial: {
        receipt: control.receipt,
        reconcile: { supported: false, reason: 'teardown completed before the collection error was returned' },
      },
    }
    const result = await validate(await writeBundle(tempDir(), { response: encoder.encode(JSON.stringify(error)) }))
    expect(result.verdict).toBe('INCOMPLETE')
    expect(result.collection.status).toBe('failed')
    expect(result.collection.attempts).toBe(2)
    expect(result.collection.reconcile?.supported).toBe(false)
    expect(outcome(result, 'fer-poc.check.workload/1')).toBe('NOT_EVALUATED')
    expect(outcome(result, 'fer-poc.check.collection/1')).toBe('FAIL')
  })

  test('the decision records signedBy null, isolation and collection separately', async () => {
    const dir = await writeBundle(tempDir())
    const evidence = await load(dir)
    const result = await validate(dir)
    const decision = buildDecision({
      runId: 'stage-a-run',
      ticketId: expectedTicket().ticketId,
      executionId: expectedTicket().executionId,
      requestDigest: expectedTicket().requestDigest,
      validator: { sessionId: 'validator', contextId: 'test' },
      evidence: {
        manifestDigest: manifestDigest(evidence),
        requestDigest: sha256Digest(evidence.files.get('request.ndjson')!),
        responseDigest: sha256Digest(evidence.files.get('response.ndjson')!),
      },
      result,
      now: '2026-01-01T00:00:00.000Z',
    })
    expect(decision.signedBy).toBeNull()
    expect(decision.isolation.status).toBe('unverified')
    expect(decision.collection.status).toBe('collected')
    expect(decision.limitations.join(' ')).toContain('decision: unsigned')
  })
})
