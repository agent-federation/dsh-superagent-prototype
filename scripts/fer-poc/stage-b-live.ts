#!/usr/bin/env node
/**
 * Stage B live orchestration for the DSH ↔ FER PoC (fer-poc#56).
 *
 *   node scripts/fer-poc/stage-b-live.ts --fer-root <checkout> --state-dir <dir> \
 *     --slug <placement> --template-id <tpl id> --key-file <0400 path>
 *
 * The DSH side builds one `fer.mvp/0` request for a real generic workload (TypeScript typecheck of
 * uploaded sources on a toolchain-only template), sends the exact bytes through the live M2b
 * backend, preserves raw evidence, and validates it with the DSH-owned Stage A validator. It makes
 * no isolation or egress-enforcement claim: the probe records what the sandbox could reach.
 *
 * Exit status: 0 ACCEPT, 1 REJECT/INCOMPLETE, 2 bad invocation or runtime failure.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { MvpRequestSchema, PocDecisionSchema, PocTicketSchema, StageARunIdSchema } from '../../src/fer-poc/contracts.ts'
import { buildDecision, writeDecision } from '../../src/fer-poc/decision.ts'
import { loadEvidenceBundle, writeEvidenceBundle } from '../../src/fer-poc/evidence.ts'
import { FerM2bLiveBackend } from '../../src/fer-poc/live-backend.ts'
import { requestDigestOf, sha256Digest } from '../../src/fer-poc/request.ts'
import { manifestDigest, validateStageAEvidence } from '../../src/fer-poc/validator.ts'

const USAGE = 'usage: stage-b-live.ts --fer-root <dir> --state-dir <dir> --slug <slug> --key-file <path> '
  + '[--template-id <id> | --image <ref>] [--spend-cap-micro-usd <n>] [--run-id <id>]'

const INPUTS = {
  'input:tsconfig': {
    path: '/home/user/fer/tsconfig.json',
    text: `${JSON.stringify({
      compilerOptions: {
        strict: true,
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        noEmit: true,
        skipLibCheck: true,
        types: [],
        lib: ['ES2022'],
      },
      include: ['src/**/*.ts'],
    }, null, 2)}\n`,
  },
  'input:math': {
    path: '/home/user/fer/src/math.ts',
    text: `export function add(a: number, b: number): number {
  return a + b
}

export function divide(a: number, b: number): number {
  if (b === 0) throw new Error('division by zero')
  return a / b
}
`,
  },
  'input:use': {
    path: '/home/user/fer/src/use.ts',
    text: `import { add, divide } from './math.js'

const total: number = add(2, 3)
const ratio: number = divide(10, 2)

export const result = { total, ratio } satisfies Record<string, number>
`,
  },
} as const

const EGRESS_PROBE = `python3 - <<'PY' > /home/user/fer/egress.json 2>&1
import json, os, platform, socket

def tcp(host, port, timeout=2):
    try:
        sock = socket.create_connection((host, port), timeout=timeout)
        sock.close()
        return "TCP_OK"
    except Exception as error:
        return "TCP_DENIED %s: %s" % (type(error).__name__, str(error)[:100])

print(json.dumps({
    "uid": str(os.getuid()),
    "uname": platform.uname().system + " " + platform.uname().release + " " + platform.uname().machine,
    "tcp_1.1.1.1_80": tcp("1.1.1.1", 80),
    "tcp_1.1.1.1_443": tcp("1.1.1.1", 443),
    "metadata_tcp_169.254.169.254_80": tcp("169.254.169.254", 80),
}, sort_keys=True))
PY
`

const COMMAND = `mkdir -p /home/user/fer /home/user/out
cd /home/user/fer
tsc --noEmit -p . > /home/user/tsc.log 2>&1
rc=$?
mkdir -p /home/user/out
printf 'tsc_exit=%s\n' "$rc" > /home/user/out/result.txt
${EGRESS_PROBE}
cat /home/user/fer/egress.json >> /home/user/out/result.txt
sleep 3
exit $rc
`

const sha256 = (bytes: Uint8Array): `sha256:${string}` =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}` as `sha256:${string}`

export interface StageBLiveOptions {
  readonly ferRoot: string
  readonly stateDir: string
  readonly slug: string
  readonly templateId?: string
  readonly image?: string
  readonly keyFile: string
  readonly spendCapMicroUsd: number
  readonly runId: string
  readonly now?: () => string
}

export async function runStageBLive(options: StageBLiveOptions) {
  const now = options.now ?? (() => new Date().toISOString())
  const runId = StageARunIdSchema.parse(options.runId)
  // NOSONAR: runId is StageARunIdSchema-validated and the path stays under the operator state dir.
  const runDir = join(options.stateDir, 'fer-poc', 'runs', runId)
  const evidenceDir = join(runDir, 'evidence')
  await mkdir(evidenceDir, { recursive: true, mode: 0o700 }) // NOSONAR: operator state directory plus a validated run id.

  const encoder = new TextEncoder()
  const files = Object.entries(INPUTS)
  const request = MvpRequestSchema.parse({
    mvpVersion: 'fer.mvp/0',
    kind: 'execute',
    request: {
      ferVersion: '0.1',
      executionId: `fer-live-${runId}`,
      taskId: 'fer-live-task',
      policyVersion: 'fer-mvp-0',
      inputs: files.map(([id, file]) => {
        const bytes = encoder.encode(file.text)
        return { id, path: file.path, digest: sha256(bytes), bytes: bytes.length, mediaType: 'text/plain' }
      }),
      command: COMMAND,
      cwd: '/home/user/fer',
      limits: { ttlSeconds: 300, commandTimeoutSeconds: 120, maxOutputBytes: 65_536 },
      egress: { mode: 'deny_all' },
      placement: { slug: options.slug },
      expectedOutput: { paths: ['/home/user/out/result.txt'] },
    },
    experiment: { profile: 'synthetic-public-v1', provider: 'sandcovery' },
    inputData: files.map(([id, file]) => ({
      id,
      encoding: 'base64' as const,
      data: Buffer.from(file.text, 'utf8').toString('base64'),
    })),
  })
  const lineBytes = encoder.encode(JSON.stringify(request))
  const frameBytes = new Uint8Array(lineBytes.length + 1)
  frameBytes.set(lineBytes)
  frameBytes[lineBytes.length] = 0x0a
  const requestDigest = requestDigestOf(frameBytes)

  const ticket = PocTicketSchema.parse({
    schemaVersion: 1,
    ticketId: `fer-poc-ticket-${runId}`,
    createdAt: now(),
    executionId: request.request.executionId,
    taskId: request.request.taskId,
    requestDigest,
  })
  const ticketPath = join(runDir, 'ticket.json') // NOSONAR: fixed child of the validated run directory.
  await writeFile(ticketPath, `${JSON.stringify(ticket, null, 2)}\n`, { mode: 0o600 }) // NOSONAR: path built from a validated run id under the operator state dir.

  const backend = new FerM2bLiveBackend({
    ferRoot: options.ferRoot,
    slug: options.slug,
    ...(options.templateId === undefined ? {} : { templateId: options.templateId }),
    ...(options.image === undefined ? {} : { image: options.image }),
    keyFile: options.keyFile,
    spendCapMicroUsd: options.spendCapMicroUsd,
    lifecyclePath: join(evidenceDir, 'lifecycle.json'),
  })
  const observation = await backend.execute({
    executionId: ticket.executionId,
    taskId: ticket.taskId,
    requestBytes: frameBytes,
  })
  await writeEvidenceBundle(evidenceDir, observation, { // NOSONAR: evidence dir is a fixed child of the validated run directory.
    lifecyclePath: join(evidenceDir, 'lifecycle.json'),
  })

  const storedTicket = PocTicketSchema.parse(JSON.parse(await readFile(ticketPath, 'utf8')))
  const evidence = await loadEvidenceBundle(evidenceDir)
  const result = validateStageAEvidence(storedTicket, evidence, { adapterId: 'sandcovery' })
  const requestBytes = evidence.files.get('request.ndjson') ?? new Uint8Array()
  const responseBytes = evidence.files.get('response.ndjson') ?? new Uint8Array()
  const decision = buildDecision({
    runId,
    ticketId: storedTicket.ticketId,
    executionId: storedTicket.executionId,
    requestDigest: storedTicket.requestDigest,
    validator: { sessionId: 'stage-b-validator', contextId: 'deterministic' },
    evidence: {
      manifestDigest: manifestDigest(evidence),
      requestDigest: sha256Digest(requestBytes),
      responseDigest: sha256Digest(responseBytes),
    },
    result,
    now: now(),
  })
  const decisionPath = join(runDir, 'decision.json') // NOSONAR: fixed child of the validated run directory.
  await writeDecision(decisionPath, decision) // NOSONAR: fixed child of the validated run directory.
  const decisionRecord = PocDecisionSchema.parse(JSON.parse(await readFile(decisionPath, 'utf8')))
  return { runId, runDir, evidenceDir, decisionPath, decision: decisionRecord, validation: result }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      'fer-root': { type: 'string' },
      'state-dir': { type: 'string' },
      slug: { type: 'string' },
      'template-id': { type: 'string' },
      image: { type: 'string' },
      'key-file': { type: 'string' },
      'spend-cap-micro-usd': { type: 'string' },
      'run-id': { type: 'string' },
    },
  })
  const slug = values.slug
  const keyFile = values['key-file']
  if (!values['fer-root'] || !values['state-dir'] || !slug || !keyFile) {
    process.stderr.write(`${USAGE}\n`)
    return 2
  }
  try {
    const runId = values['run-id'] ?? `stage-b-live-${new Date().toISOString().replace(/[:.]/g, '-')}`
    const result = await runStageBLive({
      ferRoot: resolve(values['fer-root']),
      stateDir: resolve(values['state-dir']),
      slug,
      ...(values['template-id'] === undefined ? {} : { templateId: values['template-id'] }),
      ...(values.image === undefined ? {} : { image: values.image }),
      keyFile: resolve(keyFile),
      spendCapMicroUsd: Number(values['spend-cap-micro-usd'] ?? '27600'),
      runId,
    })
    process.stdout.write(`${JSON.stringify({
      runId: result.runId,
      runDir: result.runDir,
      evidenceDir: result.evidenceDir,
      decisionPath: result.decisionPath,
      verdict: result.decision.verdict,
      checks: result.decision.checks.map(check => `${check.id}:${check.outcome}`),
      ferReportVerdict: result.decision.ferReportVerdict ?? null,
    }, null, 2)}\n`)
    return result.decision.verdict === 'ACCEPT' ? 0 : 1
  } catch (error) {
    process.stderr.write(`stage-b-live failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
    return 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main()
