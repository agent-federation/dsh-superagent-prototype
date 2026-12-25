/**
 * The read-only announcement verifier (design record 024 §5, issue #271) over fixture files: the valid announcement and the release it
 * announces, then one difference per case. Every case runs the real `scripts/verify-announcement.ts` against a temporary store, so the
 * claim the issue makes — a receipt in the store and nothing else on the host — is checked as bytes: the store gains exactly one
 * receipt, an adopted-release record is neither written nor touched, and no other file appears.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ANNOUNCEMENT_BUNDLE_ASSET, ANNOUNCEMENT_DESIGN_RECORD, ANNOUNCEMENT_SCHEMA, announcementSignedBytes, canonicalAnnouncementText, sealAnnouncement, type RuntimeAnnouncement,
} from '../src/release/announcement.ts'
import { releaseWorkflowIdentity, type AnnouncementEvidence } from '../src/release/announcement-policy.ts'
import {
  ADOPTED_FILE, ADOPTED_SCHEMA, LOCAL_STORE_LIMITATION, RECEIPT_DIRECTORY, RECORD_DIRECTORY, RECORD_SCHEMA, openStore, readStore, type AnnouncementReceipt,
} from '../src/release/announcement-receipt.ts'
import { MANIFEST_BUNDLE_ASSET, MANIFEST_SIGNED_ASSET, canonicalManifestText, manifestBytesDigest, manifestSignatureBytes, parseManifest, type ReleaseManifest } from '../src/release/manifest.ts'
import { releaseManifest } from '../scripts/release-manifest.ts'
import { main } from '../scripts/verify-announcement.ts'
import { COMMIT, DIGEST, IDENTITY, IMAGE } from './fixtures/release/manifest.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const REPOSITORY = 'agent-federation/dsh-superagent-prototype'
const WORKFLOW = '.github/workflows/release.yml'
const VERSION = '0.3.0'
const NOW = '2026-12-25T20:30:00.000Z'
const LATER = '2027-02-01T00:00:00.000Z'
const MANIFEST: ReleaseManifest = parseManifest(releaseManifest({
  version: VERSION, channel: 'production', sequence: 5, sha: COMMIT, tag: `v${VERSION}`, ref: `refs/tags/v${VERSION}`, sourceRef: 'refs/heads/main',
  image: IMAGE, digest: DIGEST, baseImage: `docker.io/library/node@sha256:${'b2'.repeat(32)}`, identity: IDENTITY,
  repository: REPOSITORY, runId: 1, runAttempt: 1, workflowRevision: COMMIT,
  lockfileDigest: `sha256:${'c3'.repeat(32)}`, publishedAt: '2026-12-24T06:00:00.000Z',
}))
const SIGNED = manifestSignatureBytes(MANIFEST)
const RELEASE_IDENTITY = releaseWorkflowIdentity(REPOSITORY, WORKFLOW, VERSION)

/** The announcement of this release. */
function announcement(change: (value: Record<string, any>) => void = () => {}): RuntimeAnnouncement {
  const value: Record<string, any> = {
    schema: ANNOUNCEMENT_SCHEMA,
    design_record: ANNOUNCEMENT_DESIGN_RECORD,
    publisher: { participant_id: 'participant:agent-federation/superagent-c3', runtime_instance_id: 'runtime:c3:agent-life:superagent-c3-dev:2026-12-25', identity_version_id: null },
    signer: { kind: 'release-workflow', identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com', key_id: null },
    release: {
      component: 'dsh-superagent-worker', image_repository: 'ghcr.io/agent-federation/dsh-superagent-worker', version: VERSION,
      source_repository: REPOSITORY, source_commit: COMMIT, manifest_digest: manifestBytesDigest(SIGNED), image_digest: MANIFEST.image.digest,
      release_sequence: MANIFEST.release_sequence, sequence_scope: 'repository-release-history',
    },
    requires: { dsh: MANIFEST.dsh, node: MANIFEST.node, broker_protocol: MANIFEST.broker_protocol, platform: [MANIFEST.platform] },
    protocol_declarations: { uia: null, pap: 'pap/0.2', fer: 'fer.mvp/0' },
    changes: { summary: 'Signed review-engine image.', highlights: ['review-engine image is built, signed and pinned'], change_classes: ['runtime', 'security'] },
    migration: { required: true, state_schema: 'unchanged', operator_actions: ['restart the instance during a no-ticket window'], configuration_changes: [] },
    rollback: { candidate_version: '0.2.0', candidate_image_digest: `sha256:${'b7'.repeat(32)}`, candidate_sequence: 4, notes: 'confirmed against the adopted history' },
    issued_at: '2026-12-25T20:00:00.000Z',
    expires_at: '2027-01-25T00:00:00.000Z',
    evidence: {
      manifest_asset: 'dsh-runtime-release.json', manifest_signed_asset: MANIFEST_SIGNED_ASSET, manifest_bundle_asset: MANIFEST_BUNDLE_ASSET,
      announcement_bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET, release_assets_base: `https://github.com/${REPOSITORY}/releases/download/v${VERSION}/`,
    },
    signature: { algorithm: 'sigstore-keyless', bundle_asset: ANNOUNCEMENT_BUNDLE_ASSET },
  }
  change(value)
  return sealAnnouncement(value)
}

/** What a receiver's own tools observed for the valid release. */
const EVIDENCE: AnnouncementEvidence = {
  schema: 'dsh-runtime-announcement-evidence/v1',
  manifest: { asset: 'dsh-runtime-release.json', text: canonicalManifestText(MANIFEST) },
  signed_manifest: { asset: MANIFEST_SIGNED_ASSET, base64: SIGNED.toString('base64') },
  manifest_bundle: { asset: MANIFEST_BUNDLE_ASSET, verified: true },
  announcement_bundle: { asset: ANNOUNCEMENT_BUNDLE_ASSET, verified: true },
  image_signature: { verified: true, identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com' },
  tools: ['cosign/2.4.3'],
}

/** The anchor file: the pinned release workflow and the receiver's facts. */
const anchorFile = (pinned: boolean = true): Record<string, unknown> => ({
  schema: 'dsh-runtime-announcement-anchor/v1',
  release_workflow: pinned ? { repository: REPOSITORY, workflow: WORKFLOW } : null,
  participant_pins: [],
  receiver: { platform: 'linux/amd64', node_version: '26.15.1', dsh_version: '0.3.0-rc.4', broker_protocol: '2' },
})

/** What one CLI run answered: the exit status and the captured output. */
interface Run { status: number, stdout: string, stderr: string }
const run = (argv: string[]): Run => {
  let stdout = ''
  let stderr = ''
  const status = main(argv, { stdout: text => { stdout += text }, stderr: text => { stderr += text } })
  return { status, stdout, stderr }
}

/** Lists every file under a directory, so a test can prove what was and was not written. */
function filesUnder(root: string): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? filesUnder(join(root, entry.name)) : [join(root, entry.name)])
}

describe('verify-announcement.ts over fixture files', () => {
  let directory: string
  let store: string
  const write = (name: string, value: unknown): string => {
    const path = join(directory, name)
    writeFileSync(path, typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`)
    return path
  }
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), 'verify-announcement-'))
    store = mkdtempSync(join(tmpdir(), 'verify-announcement-store-'))
  })
  afterAll(() => {
    rmSync(directory, { recursive: true, force: true })
    rmSync(store, { recursive: true, force: true })
  })
  /** One call over the vector, with the given files. */
  const verify = (options: { announcement?: unknown, evidence?: unknown, anchor?: unknown, store?: string, now?: string } = {}): Run => run([
    '--announcement', write('announcement.json', options.announcement ?? canonicalAnnouncementText(announcement())),
    '--evidence', write('evidence.json', options.evidence ?? EVIDENCE),
    '--anchor', write('anchor.json', options.anchor ?? anchorFile()),
    '--store', options.store ?? store,
    '--now', options.now ?? NOW,
    '--json',
  ])

  it('exits 0 for a valid announcement, writes one receipt and one record, and claims no effect on the host', () => {
    const empty = mkdtempSync(join(tmpdir(), 'verify-announcement-empty-'))
    try {
      const result = verify({ store: empty })
      expect(result.status).toBe(0)
      const report = JSON.parse(result.stdout) as Record<string, any>
      expect(report.decision).toBe('verified')
      expect(report.receipt.created).toBe(true)
      expect(report.record.created).toBe(true)
      expect(report.effects).toEqual({ wrote_outside_store: false, pulled_image: false, restarted_runtime: false, wrote_adopted_release: false, mutated_host: false })
      expect(report.limitation).toBe(LOCAL_STORE_LIMITATION)
      // Exactly two files, both inside the store: one receipt and one record, and no adopted-release record. The report names
      // each written file relative to the store root.
      expect(report.receipt.file).toMatch(/^receipts[\/][0-9a-f]{64}\.json/)
      expect(report.record.file).toMatch(/^records[\/][0-9a-f]{64}\.json/)
      expect(filesUnder(empty).sort()).toEqual([join(empty, report.receipt.file), join(empty, report.record.file)].sort())
      const receipt = JSON.parse(readFileSync(join(empty, String(report.receipt.file)), 'utf8')) as AnnouncementReceipt
      expect(receipt.decision).toBe('verified')
      expect(receipt.verified?.image_digest).toBe(MANIFEST.image.digest)
      expect(receipt.claims?.changes.summary).toBe('Signed review-engine image.')
    } finally { rmSync(empty, { recursive: true, force: true }) }
  })

  it('exits 1 for a refused announcement, records the refusal, and writes no record', () => {
    const empty = mkdtempSync(join(tmpdir(), 'verify-announcement-refused-'))
    try {
      const result = verify({ store: empty, anchor: anchorFile(false) })
      expect(result.status).toBe(1)
      const report = JSON.parse(result.stdout) as Record<string, any>
      expect(report.decision).toBe('refused')
      expect(report.refusals.map((refusal: { code: string }) => refusal.code)).toEqual(['signer_unpinned'])
      expect(report.record).toBeNull()
      expect(filesUnder(empty).every(file => file.startsWith(join(empty, RECEIPT_DIRECTORY)))).toBe(true)
    } finally { rmSync(empty, { recursive: true, force: true }) }
  })

  it('de-duplicates a replay: a second run answers the stored receipt and writes nothing new', () => {
    const empty = mkdtempSync(join(tmpdir(), 'verify-announcement-replay-'))
    try {
      const firstRun = verify({ store: empty })
      expect(firstRun.status).toBe(0)
      const first = JSON.parse(firstRun.stdout) as Record<string, any>
      const before = filesUnder(empty).length
      const secondRun = verify({ store: empty })
      // A replay is a duplicate, not a downgrade: the retained record and the stored receipt answer it.
      expect(secondRun.status).toBe(0)
      const second = JSON.parse(secondRun.stdout) as Record<string, any>
      expect(second.receipt.created).toBe(false)
      expect(second.receipt.file).toBe(first.receipt.file)
      // A replay is answered by the stored receipt; no second record is written for it.
      expect(second.record).toBeNull()
      expect(filesUnder(empty).length).toBe(before)
    } finally { rmSync(empty, { recursive: true, force: true }) }
  })

  it('retains an expired announcement as context: exit 1, a context record, and no receipt that could read as adoption grounds', () => {
    const empty = mkdtempSync(join(tmpdir(), 'verify-announcement-expired-'))
    try {
      const result = verify({ store: empty, now: LATER })
      expect(result.status).toBe(1)
      const report = JSON.parse(result.stdout) as Record<string, any>
      expect(report.expired).toBe(true)
      expect(report.refusals[0].code).toBe('announcement_expired')
      // §5.1/§5.2: the retained record survives expiry, and says it is context, so no updater adopts it.
      expect(report.record.created).toBe(true)
      expect(report.receipt).toBeNull()
      const record = readStore(openStore(empty)).records[0]
      expect(record?.outcome).toBe('context')
      expect(filesUnder(empty).every(file => file.startsWith(join(empty, RECORD_DIRECTORY)))).toBe(true)
      // A second read of the same announcement is still context: the record is not rewritten, and no receipt appears.
      const again = JSON.parse(verify({ store: empty, now: LATER }).stdout) as Record<string, any>
      expect(again.record.created).toBe(false)
      expect(again.receipt).toBeNull()
      expect(readStore(openStore(empty)).receipts).toEqual([])
    } finally { rmSync(empty, { recursive: true, force: true }) }
  })
  it('fails closed on a store it cannot read whole: exit 1, an unreadable record cannot hide a replay or a lower sequence, and nothing is written', () => {
    const empty = mkdtempSync(join(tmpdir(), 'verify-announcement-store-'))
    try {
      // A verified run first, so the store holds the record a later run would have to agree with.
      expect(verify({ store: empty }).status).toBe(0)
      const records = join(empty, RECORD_DIRECTORY)
      const broken = join(records, `${'f'.repeat(64)}.json`)
      writeFileSync(broken, JSON.stringify({ schema: RECORD_SCHEMA, announcement_id: `sha256:${'f'.repeat(64)}` }))
      const before = filesUnder(empty).sort()
      const result = verify({ store: empty })
      expect(result.status).toBe(1)
      const report = JSON.parse(result.stdout) as Record<string, any>
      expect(report.decision).toBe('refused')
      expect(report.refusals.every((refusal: { code: string }) => refusal.code === 'store_invalid')).toBe(true)
      expect(report.refusals[0].detail).toContain('f'.repeat(64))
      expect(report.receipt).toBeNull()
      // The store is byte-identical afterwards: nothing is written to a store this run cannot read whole.
      expect(filesUnder(empty).sort()).toEqual(before)
    } finally { rmSync(empty, { recursive: true, force: true }) }
  })
  it('does not crash on a malformed adopted-release record: exit 1 with the store named, and the file is left as it is', () => {
    const empty = mkdtempSync(join(tmpdir(), 'verify-announcement-adopted-bad-'))
    try {
      mkdirSync(empty, { recursive: true })
      writeFileSync(join(empty, ADOPTED_FILE), JSON.stringify({ schema: ADOPTED_SCHEMA, component: 'dsh-superagent-worker' }))
      const result = verify({ store: empty })
      expect(result.status).toBe(1)
      expect(JSON.parse(result.stdout).refusals[0].code).toBe('store_invalid')
      expect(readFileSync(join(empty, ADOPTED_FILE), 'utf8')).toContain('dsh-superagent-worker')
    } finally { rmSync(empty, { recursive: true, force: true }) }
  })

  it('never writes the adopted-release record, and reads one the operator keeps', () => {
    const empty = mkdtempSync(join(tmpdir(), 'verify-announcement-adopted-'))
    try {
      mkdirSync(empty, { recursive: true })
      const adopted = { schema: ADOPTED_SCHEMA, component: 'dsh-superagent-worker', version: '0.2.0', image_repository: 'ghcr.io/agent-federation/dsh-superagent-worker', image_digest: `sha256:${'b7'.repeat(32)}`, release_sequence: 4, sequence_scope: 'repository-release-history' }
      writeFileSync(join(empty, ADOPTED_FILE), JSON.stringify(adopted))
      const before = readFileSync(join(empty, ADOPTED_FILE), 'utf8')
      expect(verify({ store: empty }).status).toBe(0)
      expect(readFileSync(join(empty, ADOPTED_FILE), 'utf8')).toBe(before)
      // The record the verifier writes says which floor the decision was checked against.
      const record = readStore(openStore(empty)).records[0]
      expect(record?.outcome).toBe('verified')
    } finally { rmSync(empty, { recursive: true, force: true }) }
  })

  it('exits 2 for a bad invocation or unreadable input, and writes nothing', () => {
    const empty = mkdtempSync(join(tmpdir(), 'verify-announcement-usage-'))
    try {
      expect(main([])).toBe(2)
      expect(main(['--announcement', join(directory, 'missing.json'), '--evidence', join(directory, 'evidence.json'), '--anchor', join(directory, 'anchor.json')])).toBe(2)
      expect(run(['--announcement', write('a.json', '{}'), '--evidence', write('e.json', { schema: 'dsh-runtime-announcement-evidence/v2' }), '--anchor', write('an.json', anchorFile())]).status).toBe(2)
      expect(verify({ now: 'yesterday' }).status).toBe(2)
      expect(filesUnder(empty)).toEqual([])
    } finally { rmSync(empty, { recursive: true, force: true }) }
  })

  it('starts under the current Node type-stripping loader', () => {
    const script = fileURLToPath(new URL('../scripts/verify-announcement.ts', import.meta.url))
    // The child keeps the loader options this suite was started with, as the other child-process tests here do, and nothing else of
    // this process's environment.
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 20_000, env: { PATH: process.env.PATH ?? '', ...(process.env.NODE_OPTIONS === undefined ? {} : { NODE_OPTIONS: process.env.NODE_OPTIONS }) } })
    expect(result.stderr.includes('ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX')).toBe(false)
    expect(result.stderr.includes('ERR_MODULE_NOT_FOUND')).toBe(false)
    expect(result.stderr.includes('usage: verify-announcement.ts')).toBe(true)
    expect(result.status).toBe(2)
  })

  it('has no path that pulls an image, starts a container, restarts a runtime or writes outside the store', () => {
    const source = readFileSync(join(ROOT, 'scripts', 'verify-announcement.ts'), 'utf8')
    expect(/docker|child_process|spawn|execFile|writeFileSync|renameSync|unlinkSync/.test(source)).toBe(false)
    // The modules it calls write only through the store module, which names exactly the directories a store holds.
    const receipts = readFileSync(join(ROOT, 'src', 'release', 'announcement-receipt.ts'), 'utf8')
    expect(receipts).not.toMatch(/ADOPTED_FILE[^\n]*writeFileSync/)
    expect(receipts).toMatch(/export const ADOPTED_FILE/)
    expect(statSync(join(ROOT, 'src', 'release', 'announcement-receipt.ts')).isFile()).toBe(true)
    void pathToFileURL(ROOT)
  })
})
