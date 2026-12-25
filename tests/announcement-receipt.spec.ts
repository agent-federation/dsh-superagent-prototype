/**
 * The split receipt and the receiver's two records of design record 024 §5.1/§5.6 (issue #271). Every case builds a receipt from a
 * real announcement document over a real generated manifest, so the digests in it are the document's own; the store is a temporary
 * directory, and a case reads the bytes back to prove what was — and was not — written.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ANNOUNCEMENT_BUNDLE_ASSET, ANNOUNCEMENT_DESIGN_RECORD, ANNOUNCEMENT_SCHEMA, canonicalAnnouncementText, sealAnnouncement, type RuntimeAnnouncement,
} from '../src/release/announcement.ts'
import {
  policyRefusalCodes, releaseWorkflowIdentity, verifyAnnouncement, type AnnouncementEvidence, type AnnouncementTrustAnchor, type ReceiverFacts, type VerifiedAnnouncementFacts,
} from '../src/release/announcement-policy.ts'
import {
  ADOPTED_FILE, ADOPTED_SCHEMA, LOCAL_STORE_LIMITATION, RECEIPT_DIRECTORY, RECEIPT_SCHEMA, RECORD_DIRECTORY, RECORD_SCHEMA, ReceiptSchema,
  VerifiedRecordSchema, buildReceipt, buildVerifiedRecord, documentText, openStore, policyRecords, readAdoptedRecord, readStore, receiptDigest,
  receiptFileName, receiptKeyOf, recordFileName, storeReceipt, storeVerifiedRecord, type AnnouncementReceipt, type ReceiptInput, type VerifiedAnnouncementDocument,
} from '../src/release/announcement-receipt.ts'
import { MANIFEST_BUNDLE_ASSET, MANIFEST_SIGNED_ASSET, canonicalManifestText, manifestBytesDigest, manifestSignatureBytes, parseManifest, type ReleaseManifest } from '../src/release/manifest.ts'
import { releaseManifest } from '../scripts/release-manifest.ts'
import { COMMIT, DIGEST, IDENTITY, IMAGE } from './fixtures/release/manifest.ts'

const REPOSITORY = 'agent-federation/dsh-superagent-prototype'
const WORKFLOW = '.github/workflows/release.yml'
const VERSION = '0.3.0'
const OBSERVED = '2026-12-25T20:30:00.000Z'
const MANIFEST: ReleaseManifest = parseManifest(releaseManifest({
  version: VERSION, channel: 'production', sequence: 5, sha: COMMIT, tag: `v${VERSION}`, ref: `refs/tags/v${VERSION}`, sourceRef: 'refs/heads/main',
  image: IMAGE, digest: DIGEST, baseImage: `docker.io/library/node@sha256:${'b2'.repeat(32)}`, identity: IDENTITY,
  repository: REPOSITORY, runId: 1, runAttempt: 1, workflowRevision: COMMIT,
  lockfileDigest: `sha256:${'c3'.repeat(32)}`, publishedAt: '2026-12-24T06:00:00.000Z',
}))
const SIGNED = manifestSignatureBytes(MANIFEST)
const MANIFEST_DIGEST = manifestBytesDigest(SIGNED)
const RELEASE_IDENTITY = releaseWorkflowIdentity(REPOSITORY, WORKFLOW, VERSION)

/** The announcement body of exactly this release. */
function body(change: (value: Record<string, any>) => void = () => {}): Record<string, any> {
  const value: Record<string, any> = {
    schema: ANNOUNCEMENT_SCHEMA,
    design_record: ANNOUNCEMENT_DESIGN_RECORD,
    publisher: { participant_id: 'participant:agent-federation/superagent-c3', runtime_instance_id: 'runtime:c3:agent-life:superagent-c3-dev:2026-12-25', identity_version_id: null },
    signer: { kind: 'release-workflow', identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com', key_id: null },
    release: {
      component: 'dsh-superagent-worker', image_repository: 'ghcr.io/agent-federation/dsh-superagent-worker', version: VERSION,
      source_repository: REPOSITORY, source_commit: COMMIT, manifest_digest: MANIFEST_DIGEST, image_digest: MANIFEST.image.digest,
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
  return value
}
const announcement = (change: (value: Record<string, any>) => void = () => {}): RuntimeAnnouncement => sealAnnouncement(body(change))

const EVIDENCE: AnnouncementEvidence = {
  manifest: { asset: 'dsh-runtime-release.json', text: canonicalManifestText(MANIFEST) },
  signed_manifest: { asset: MANIFEST_SIGNED_ASSET, base64: SIGNED.toString('base64') },
  manifest_bundle: { asset: MANIFEST_BUNDLE_ASSET, verified: true },
  announcement_bundle: { asset: ANNOUNCEMENT_BUNDLE_ASSET, verified: true },
  image_signature: { verified: true, identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com' },
  tools: ['cosign/2.4.3'],
}
const ANCHOR: AnnouncementTrustAnchor = { release_workflow: { repository: REPOSITORY, workflow: WORKFLOW }, participant_pins: {} }
const RECEIVER: ReceiverFacts = { observed_at: OBSERVED, platform: 'linux/amd64', node_version: '26.15.1', dsh_version: '0.3.0-rc.4', broker_protocol: '2', verified_records: [], adopted: null }

/** A verified receipt of the valid announcement, as the CLI builds it from one verification. */
function verifiedReceipt(document: RuntimeAnnouncement = announcement()): AnnouncementReceipt {
  const reading = verifyAnnouncement({ announcement: canonicalAnnouncementText(document), evidence: EVIDENCE, anchor: ANCHOR, receiver: RECEIVER })
  if (!reading.verified) throw new Error(`the vector was refused: ${JSON.stringify(reading.refusals)}`)
  return buildReceipt({ announcement: reading.announcement, signer: reading.facts.signer, facts: reading.facts, refusals: [], expired: reading.expired })
}

/** A refused receipt: the valid document read by a receiver with no pinned release identity. */
function refusedReceipt(document: RuntimeAnnouncement = announcement()): AnnouncementReceipt {
  const reading = verifyAnnouncement({ announcement: canonicalAnnouncementText(document), evidence: EVIDENCE, anchor: { release_workflow: null, participant_pins: {} }, receiver: RECEIVER })
  if (reading.verified || reading.announcement === null) throw new Error('the vector was not refused as expected')
  return buildReceipt({ announcement: reading.announcement, signer: { kind: 'release-workflow', identity: RELEASE_IDENTITY, issuer: 'https://token.actions.githubusercontent.com', key_id: null }, facts: null, refusals: reading.refusals, expired: reading.expired })
}

describe('the split receipt', () => {
  it('keeps verified facts and claims apart, and states its own limitation', () => {
    const receipt = verifiedReceipt()
    expect(receipt.schema).toBe(RECEIPT_SCHEMA)
    expect(receipt.decision).toBe('verified')
    expect(receipt.verified?.manifest_digest).toBe(MANIFEST_DIGEST)
    expect(receipt.verified?.image_digest).toBe(MANIFEST.image.digest)
    expect(receipt.claims?.changes.summary).toBe('Signed review-engine image.')
    expect(receipt.claims?.migration.operator_actions).toEqual(['restart the instance during a no-ticket window'])
    expect(receipt.limitation).toBe(LOCAL_STORE_LIMITATION)
    expect(receipt.limitation).toMatch(/not remote attestation/)
    expect(receipt.limitation).toMatch(/same-UID/)
    // The verified block is machine facts only: no changelog prose, no migration advice, no rollback candidate.
    const verified = JSON.stringify(receipt.verified)
    for (const prose of ['Signed review-engine image', 'restart the instance', 'confirmed against the adopted history', '0.2.0']) expect(verified).not.toContain(prose)
  })
  it('records a refusal with its named codes and no verified facts', () => {
    const receipt = refusedReceipt()
    expect(receipt.decision).toBe('refused')
    expect(receipt.verified).toBeNull()
    expect(receipt.refusals.map(refusal => refusal.code)).toEqual(['signer_unpinned'])
    expect(receipt.claims).not.toBeNull()
    expect(ReceiptSchema.safeParse(receipt).success).toBe(true)
  })
  it('serializes canonically: sorted members, two-space indentation, one final newline', () => {
    const text = documentText(verifiedReceipt())
    expect(text.endsWith('}\n')).toBe(true)
    expect(text.split('\n')[1]?.startsWith('  "announcement_id"')).toBe(true)
    expect(ReceiptSchema.safeParse(JSON.parse(text)).success).toBe(true)
  })
  it('refuses a refusal code outside the policy vocabulary, and the receipt reader accepts every code the policy produces', () => {
    const receipt = verifiedReceipt()
    expect(policyRefusalCodes.every(code => ReceiptSchema.safeParse({ ...receipt, decision: 'refused', verified: null, refusals: [{ code, detail: code }] }).success)).toBe(true)
    // A code this slice does not produce is not a receipt this receiver wrote: a later or forged vocabulary is refused, not stored.
    expect(ReceiptSchema.safeParse({ ...receipt, decision: 'refused', verified: null, refusals: [{ code: 'looks_reasonable', detail: 'invented' }] }).success).toBe(false)
  })
  it('refuses a receipt that does not satisfy its own schema', () => {
    const broken = { ...verifiedReceipt(), limitation: 'trust me' }
    expect(ReceiptSchema.safeParse(broken).success).toBe(false)
  })
})

describe('de-duplication by (announcement_id, publisher, signer, key_id)', () => {
  it('names one file per tuple, stably and without a member choosing the name', () => {
    const key = receiptKeyOf({ announcement_id: announcement().announcement_id, publisher: 'participant:agent-federation/superagent-c3', signer: { identity: RELEASE_IDENTITY, key_id: null } })
    expect(receiptFileName(key)).toBe(receiptFileName({ ...key }))
    expect(receiptFileName(key)).toMatch(/^[0-9a-f]{64}\.json$/)
    // Each member of the tuple changes the name: a different publisher, signer or key is a different receipt.
    expect(receiptFileName({ ...key, publisher: 'participant:agent-federation/other' })).not.toBe(receiptFileName(key))
    expect(receiptFileName({ ...key, signer: `https://example.com/${key.signer}` })).not.toBe(receiptFileName(key))
    expect(receiptFileName({ ...key, key_id: 'example-2026-12' })).not.toBe(receiptFileName(key))
    expect(recordFileName(key.announcement_id)).toBe(`${announcement().announcement_id.replace('sha256:', '')}.json`)
  })
  it('writes a receipt once and answers the stored one for a duplicate', () => {
    let store = 'not started'
    store = mkdtempSync(join(tmpdir(), 'announcement-receipt-'))
    try {
      const opened = openStore(store)
      const receipt = verifiedReceipt()
      const first = storeReceipt(opened, receipt)
      expect(first.created).toBe(true)
      const second = storeReceipt(opened, receipt)
      expect(second.created).toBe(false)
      expect(second.file).toBe(first.file)
      expect(second.receipt).toEqual(first.receipt)
      // Exactly one receipt file, holding the first verification: a second call never rewrites the history it recorded.
      expect(readdirSync(join(store, RECEIPT_DIRECTORY))).toEqual([first.file])
      const onDisk = JSON.parse(readFileSync(join(store, RECEIPT_DIRECTORY, first.file), 'utf8')) as AnnouncementReceipt
      expect(receiptDigest(onDisk)).toBe(receiptDigest(receipt))
    } finally { rmSync(store, { recursive: true, force: true }) }
  })
  it('keeps the reasons distinguishable when two refusals differ', () => {
    let store = 'not started'
    store = mkdtempSync(join(tmpdir(), 'announcement-receipt-'))
    try {
      const opened = openStore(store)
      const unpinned = storeReceipt(opened, refusedReceipt())
      // A second document — the same release announced with another summary — is another announcement, so another receipt.
      const other = storeReceipt(opened, refusedReceipt(announcement(value => { value.changes.summary = 'another document' })))
      expect(other.file).not.toBe(unpinned.file)
      const contents = readStore(opened)
      expect(contents.receipts).toHaveLength(2)
      expect(contents.receipts.every(receipt => receipt.decision === 'refused')).toBe(true)
      expect(contents.invalid).toEqual([])
    } finally { rmSync(store, { recursive: true, force: true }) }
  })
})

describe('the retained records', () => {
  const facts = (): VerifiedAnnouncementFacts => {
    const reading = verifyAnnouncement({ announcement: canonicalAnnouncementText(announcement()), evidence: EVIDENCE, anchor: ANCHOR, receiver: RECEIVER })
    if (!reading.verified) throw new Error('refused')
    return reading.facts
  }
  it('writes a verified record that is the operand of the next replay check', () => {
    let store = 'not started'
    store = mkdtempSync(join(tmpdir(), 'announcement-receipt-'))
    try {
      const opened = openStore(store)
      const document = announcement()
      const record: VerifiedAnnouncementDocument = buildVerifiedRecord({ announcement: document, facts: facts(), outcome: 'verified' })
      expect(record.schema).toBe(RECORD_SCHEMA)
      expect(VerifiedRecordSchema.safeParse(record).success).toBe(true)
      const written = storeVerifiedRecord(opened, record)
      expect(written.created).toBe(true)
      // The same record twice is not rewritten either.
      expect(storeVerifiedRecord(opened, record).created).toBe(false)
      const contents = readStore(opened)
      expect(contents.records).toHaveLength(1)
      const policy = policyRecords(contents.records)
      expect(policy).toEqual([{
        announcement_id: document.announcement_id, publisher: 'participant:agent-federation/superagent-c3', component: 'dsh-superagent-worker',
        version: VERSION, manifest_digest: MANIFEST_DIGEST, image_digest: MANIFEST.image.digest, release_sequence: 5,
        sequence_scope: 'repository-release-history', outcome: 'verified', verified_at: OBSERVED,
      }])
      expect(contents.records[0]?.limitation).toBe(LOCAL_STORE_LIMITATION)
    } finally { rmSync(store, { recursive: true, force: true }) }
  })
  it('never writes the adopted-release record, and reads one an operator keeps', () => {
    let store = 'not started'
    store = mkdtempSync(join(tmpdir(), 'announcement-receipt-'))
    try {
      const opened = openStore(store)
      storeReceipt(opened, verifiedReceipt())
      storeVerifiedRecord(opened, buildVerifiedRecord({ announcement: announcement(), facts: facts(), outcome: 'verified' }))
      expect(readAdoptedRecord(opened)).toBeNull()
      expect(readdirSync(store).sort()).toEqual([RECEIPT_DIRECTORY, RECORD_DIRECTORY])
      writeFileSync(join(store, ADOPTED_FILE), JSON.stringify({
        schema: ADOPTED_SCHEMA, component: 'dsh-superagent-worker', version: '0.2.0', image_repository: 'ghcr.io/agent-federation/dsh-superagent-worker',
        image_digest: `sha256:${'b7'.repeat(32)}`, release_sequence: 4, sequence_scope: 'repository-release-history',
      }))
      expect(readAdoptedRecord(opened)?.release_sequence).toBe(4)
      // The tool that reads it never touches the file it read.
      expect(readAdoptedRecord(opened)?.version).toBe('0.2.0')
      expect(readdirSync(store).sort()).toEqual([ADOPTED_FILE, RECEIPT_DIRECTORY, RECORD_DIRECTORY])
    } finally { rmSync(store, { recursive: true, force: true }) }
  })
  it('fails closed on a file that is not the document it should be', () => {
    let store = 'not started'
    store = mkdtempSync(join(tmpdir(), 'announcement-receipt-'))
    try {
      const opened = openStore(store)
      writeFileSync(join(store, ADOPTED_FILE), JSON.stringify({ schema: ADOPTED_SCHEMA, component: 'dsh-superagent-worker' }))
      expect(() => readAdoptedRecord(opened)).toThrow(/adopted-release\.json/)
      // A receipt file that does not parse is listed rather than silently ignored: a store reads as ambiguous, never as empty.
      writeFileSync(join(store, RECEIPT_DIRECTORY, `${'0'.repeat(64)}.json`), '{"schema":"not a receipt"}')
      const contents = readStore(opened)
      expect(contents.receipts).toEqual([])
      expect(contents.invalid).toHaveLength(1)
    } finally { rmSync(store, { recursive: true, force: true }) }
  })
})
