/**
 * Reading the window and writing the receipt: the CLI's own edges (#216, docs/020).
 *
 * The export is served by a loopback stub that answers exactly what `GET /orchestrator/api/decisions/export` answers, and the
 * settings come from a small SQLite file with the store's own `kv` layout, so no instance runs and no network leaves the host.
 * The verifier is the test double, as in `tests/pap-adapter.spec.ts`; the pinned artifact's cases are in
 * `tests/pap-real-verifier.spec.ts`.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { main, releaseIdentity, UsageError } from '../scripts/pap-decision-window.ts'
import { formatReceipt, formatRefusal } from '../src/pap/index.ts'
import { readExport, readSettings, windowPolicyVersion } from '../scripts/pap-decision-window-support.ts'
import { tempRoot } from './fixtures/tmp.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const FAKE = join(ROOT, 'tests/fixtures/pap/fake-pap.mjs')
const FIXTURE = join(ROOT, 'tests/fixtures/pap/decision-window.jsonl')
const TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 37 + 11) % 256)).toString('base64url')
const ZERO = '0'.repeat(64)

const realManifest = {
  manifest_version: 'dsh-runtime-release/v1', component: 'dsh-superagent-worker', release_version: '0.3.0', release_sequence: 4,
  runtime_kind: 'worker', platform: 'linux/amd64', node: '>=24.22.3 <25', dsh: '>=0.3.0-rc.4 <0.4.0', broker_protocol: '1.0',
  published_at: '2026-12-24T00:00:00.000Z',
  source: { repository: 'agent-federation/dsh-superagent-prototype', commit: 'a'.repeat(40), ref: 'refs/heads/main', workflow: { name: 'Release', ref: 'refs/tags/v0.3.0', path: '.github/workflows/release.yml' }, run: { id: 1, attempt: 1 } },
  build: { workflow_revision: 'b'.repeat(40), base_image: `node:26.15.1-bookworm-slim@sha256:${'c'.repeat(64)}`, lockfile_digest: `sha256:${'d'.repeat(64)}`, builder: 'release' },
  image: { reference: `ghcr.io/agent-federation/dsh-superagent-worker@sha256:${'e'.repeat(64)}`, digest: `sha256:${'e'.repeat(64)}`, tags: ['0.3.0'], labels: { 'org.opencontainers.image.source': 'https://github.com/x/y', 'org.opencontainers.image.revision': 'a'.repeat(40), 'org.opencontainers.image.version': '0.3.0', 'io.agent-federation.broker-protocol': '1.0', 'io.agent-federation.dsh-min': '0.3.0-rc.4', 'io.agent-federation.runtime-kind': 'worker' } },
  artifacts: { manifest_bundle: 'dsh-runtime-release.sigstore.json', image_signature: null, attestation: null, sbom: null },
  publisher: { id: 'dsh', identity: null, issuer: 'https://token.actions.githubusercontent.com' },
}

let work: string
let server: Server | undefined
beforeEach(() => { work = tempRoot('pap-cli-') })
afterEach(async () => {
  if (server !== undefined) { await new Promise<void>(done => { server!.close(() => done()) }); server = undefined }
  rmSync(work, { recursive: true, force: true })
})

/** A state directory the consumer's token rules accept: owner-only, a shaped token, and the store's settings snapshot. */
function stateDirectory(): string {
  const directory = join(work, 'state')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  writeFileSync(join(directory, 'management-token'), TOKEN, { mode: 0o600 })
  chmodSync(join(directory, 'management-token'), 0o600)
  const db = new DatabaseSync(join(directory, 'orchestrator.sqlite'))
  try {
    db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const settings = { policy: { rules: [{ id: 'copy', name: 'Copy', enabled: true, instruction: 'fix', direction: 'fix' }] }, eval: { mode: 'auto' }, sources: { github: { allowed: [] } } }
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('settings-revision', '2')
    db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('settings-version:2', JSON.stringify({ revision: 2, savedAt: '2026-12-24T00:00:00.000Z', source: 'panel', block: 'policy', policyVersion: 'mandate-v3', policyChanged: true, notified: [], settings }))
  } finally { db.close() }
  return directory
}

/** The export endpoint as the instance serves it: NDJSON, `Cache-Control: no-store`, the bearer token and the header. */
async function exportServer(status = 200, contentType = 'application/x-ndjson; charset=utf-8'): Promise<string> {
  const body = readFileSync(FIXTURE, 'utf8')
  server = createServer((request, response) => {
    const authorized = request.headers.authorization === `Bearer management-token-${TOKEN}` && request.headers['x-orchestrator-request'] === '1'
    if (!authorized) { response.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}'); return }
    if (!request.url?.startsWith('/orchestrator/api/decisions/export')) { response.writeHead(404).end(); return }
    response.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store' }).end(body)
  })
  await new Promise<void>(done => { server!.listen(0, '127.0.0.1', () => done()) })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return `http://127.0.0.1:${address.port}`
}

describe('reading the export through the consumer contract', () => {
  it('returns every validated line in source order', async () => {
    const base = await exportServer()
    const lines = await readExport(stateDirectory(), base, { since: '2026-12-24T00:00:00.000Z', until: '2026-12-25T00:00:00.000Z' })
    expect(lines).toEqual(readFileSync(FIXTURE, 'utf8').trim().split('\n'))
    expect(windowPolicyVersion({ records: lines })).toBe('mandate-v3:7f0c')
  })
  it('refuses a response that is not the export media type', async () => {
    const base = await exportServer(200, 'application/json')
    await expect(readExport(stateDirectory(), base, {})).rejects.toThrow(/content type/)
  })
  it('refuses a non-2xx status with the endpoint\'s own message', async () => {
    const base = await exportServer(500)
    await expect(readExport(stateDirectory(), base, {})).rejects.toThrow(/HTTP 500/)
  })
  it('rejects a malformed record instead of skipping it', async () => {
    server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/x-ndjson' }).end('{"schemaVersion":2,"type":"decision","id":"x"}\n')
    })
    await new Promise<void>(done => { server!.listen(0, '127.0.0.1', () => done()) })
    const address = server.address() as { port: number }
    await expect(readExport(stateDirectory(), `http://127.0.0.1:${address.port}`, {})).rejects.toThrow(/record 1/)
  })
  it('refuses an insecurely permissioned state directory before any request', async () => {
    const directory = stateDirectory()
    chmodSync(join(directory, 'management-token'), 0o644)
    await expect(readExport(directory, 'http://127.0.0.1:1', {})).rejects.toThrow(/insecure permissions/)
  })
})

describe('the settings the Policy digest covers', () => {
  it('reads the current settings snapshot from the store', () => {
    const settings = readSettings(stateDirectory())
    expect((settings.policy as { rules: { id: string }[] }).rules[0]!.id).toBe('copy')
    expect(settings.eval).toEqual({ mode: 'auto' })
  })
  it('refuses a state directory without a saved settings snapshot', () => {
    const directory = stateDirectory()
    const db = new DatabaseSync(join(directory, 'orchestrator.sqlite'))
    db.exec('DELETE FROM kv')
    db.close()
    expect(() => readSettings(directory)).toThrow(/no saved settings/)
  })
  it('refuses a settings snapshot missing a block the Policy covers', () => {
    const directory = stateDirectory()
    const db = new DatabaseSync(join(directory, 'orchestrator.sqlite'))
    db.prepare('UPDATE kv SET value = ? WHERE key = ?').run(JSON.stringify({ revision: 2, settings: { policy: {}, eval: {} } }), 'settings-version:2')
    db.close()
    expect(() => readSettings(directory)).toThrow(/no sources block/)
  })
})

describe('the release identity', () => {
  it('takes the digest fields and the lookup facts from a valid manifest', () => {
    const file = join(work, 'dsh-runtime-release.json')
    writeFileSync(file, JSON.stringify(realManifest))
    const identity = releaseIdentity(file)
    expect(identity.manifestDigest).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(identity.facts).toMatchObject({ releaseVersion: '0.3.0', releaseSequence: 4, sourceCommit: 'a'.repeat(40), imageDigest: `sha256:${'e'.repeat(64)}` })
  })
  it('refuses a manifest the release reader would not admit, and an absent one', () => {
    const file = join(work, 'bad.json')
    writeFileSync(file, JSON.stringify({ ...realManifest, release_version: 'latest' }))
    expect(() => releaseIdentity(file)).toThrow(UsageError)
    expect(() => releaseIdentity(join(work, 'absent.json'))).toThrow(UsageError)
  })
})

describe('the CLI', () => {
  it('prints usage and exits 2 for an invocation without the required paths', async () => {
    const stderr: string[] = []
    const code = await main([], { stdout: process.stdout, stderr: { write: (chunk: string) => { stderr.push(chunk); return true } } as unknown as NodeJS.WritableStream })
    expect(code).toBe(2)
    expect(stderr.join('')).toMatch(/--state-dir must be an absolute path/)
  })
  it('refuses before reading anything when PAP_VERIFIER is unset', async () => {
    const state = stateDirectory()
    const base = await exportServer()
    const checkpoints = join(work, 'checkpoints.jsonl')
    writeFileSync(checkpoints, `{"schemaVersion":1,"revision":7,"seq":1024,"headHash":"${ZERO}","at":"2026-12-24T11:00:00.000Z","previousCheckpoint":"${ZERO}","keyId":"ops","signature":"c2ln"}\n`)
    const release = join(work, 'release.json')
    writeFileSync(release, JSON.stringify(realManifest))
    const env = process.env.PAP_VERIFIER
    delete process.env.PAP_VERIFIER
    try {
      const stderr: string[] = []
      const code = await main(['--state-dir', state, '--checkpoints', checkpoints, '--release', release, '--url', base, '--receipts', join(work, 'receipts')],
        { stdout: process.stdout, stderr: { write: (chunk: string) => { stderr.push(chunk); return true } } as unknown as NodeJS.WritableStream })
      expect(code).toBe(3)
      expect(stderr.join('')).toContain('verifier_not_configured')
      expect(stderr.join('')).toContain('No receipt')
    } finally { if (env !== undefined) process.env.PAP_VERIFIER = env }
  })
  it('refuses a release manifest that is not one the release reader admits', async () => {
    const state = stateDirectory()
    const base = await exportServer()
    const checkpoints = join(work, 'checkpoints.jsonl')
    writeFileSync(checkpoints, `${JSON.stringify({ schemaVersion: 1, revision: 7, seq: 1024, headHash: ZERO, at: '2026-12-24T11:00:00.000Z', previousCheckpoint: ZERO, keyId: 'ops', signature: 'c2ln' })}\n`)
    const release = join(work, 'release.json')
    writeFileSync(release, '{}')
    const stderr: string[] = []
    const code = await main(['--state-dir', state, '--checkpoints', checkpoints, '--release', release, '--url', base, '--receipts', join(work, 'receipts')],
      { stdout: process.stdout, stderr: { write: (chunk: string) => { stderr.push(chunk); return true } } as unknown as NodeJS.WritableStream })
    expect(code).toBe(2)
    expect(stderr.join('')).toMatch(/release manifest/)
  })
})

describe('the reports', () => {
  it('state the limits and never reduce the result to one word', async () => {
    const { artifactDigest, verifyWindow, windowFrom, policyClaim } = await import('../src/pap/index.ts')
    const lines = readFileSync(FIXTURE, 'utf8').trim().split('\n')
    const outcome = verifyWindow({
      packageId: 'urn:dsh-superagent:decision-window:cli', createdAt: '2026-12-24T12:00:00.000Z',
      window: windowFrom(lines, { since: '2026-12-24T00:00:00.000Z', until: '2026-12-25T00:00:00.000Z' }),
      policy: policyClaim({ policy: {}, eval: {}, sources: {} }, 'mandate-v3:7f0c'),
      checkpoint: { raw: '{}' },
      identity: { runtime: { producer: { name: 'dsh-superagent', version: '0.1.0' } }, release: { manifestDigest: `sha256:${'1'.repeat(64)}`, facts: {} } },
      verifierSpec: FAKE,
      pin: { artifactDigest: artifactDigest(FAKE) },
      environment: { ...process.env as Record<string, string>, FAKE_PAP_MODE: 'honest' },
    })
    if (!outcome.ok) throw new Error(outcome.refusal.code)
    const text = formatReceipt(outcome.receipt)
    expect(text).toMatch(/^Receipt \(verification result, not a trust or authorization verdict\)/)
    expect(text).toMatch(/Package identity: sha256:[0-9a-f]{64}/)
    expect(text).toMatch(/Decision window digest: sha256:[0-9a-f]{64}/)
    expect(text).toMatch(/pap\.check\.digest-integrity\/1: PASS/)
    expect(text).toMatch(/Limits: A verification result is not a trust or authorization verdict/)
    expect(formatRefusal({ code: 'verifier_not_configured', message: 'none' })).toMatch(/No receipt: nothing was verified\./)
  })
})
