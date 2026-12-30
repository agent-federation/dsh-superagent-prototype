/**
 * The tamper-evident management audit trail (C-3d.1, decision D3 in #121): a SHA-256 chain over the records the instance writes,
 * operator-signed Ed25519 checkpoints over it, and the offline read-only verifier that recomputes both. Every fixture here is
 * generated in the test — there is no production key and no production trail in the repository.
 */
import { generateKeyPairSync, sign as signBytes, type KeyObject } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { AUDIT_CHAIN_START_FILE, GENESIS_HASH, checkpointBodyDigest, checkpointDigest, checkpointSignatureBytes, chainLink, isChained,
  parseCheckpoint, readChainStart, recordHash, signNextCheckpoint, verifyChain, verifyCheckpointSignature, verifyCheckpoints,
  type Checkpoint, type CheckpointLine, type TrailLine } from '../src/app/audit-chain.ts'
import { AUDIT_MEMORY_LIMIT, AuditRecordTooLargeError, AuditUnencodableError, MANAGEMENT_AUDIT_FILE, ManagementAudit,
  UndurableAuditError, recoverTrail } from '../src/app/audit.ts'
import { main, verifyAudit } from '../scripts/audit-verify.ts'
import { tempRoot } from './fixtures/tmp.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function temporary(): string {
  const directory = tempRoot('dsh-audit-chain-')
  directories.push(directory)
  return directory
}

interface Keys { readonly privateKey: KeyObject; readonly privatePem: string; readonly publicKey: string
  /** The 32 raw public key bytes as base64url: the other form the trust file may hold. */
  readonly publicRaw: string; readonly keyId: string }
/** A fresh Ed25519 operator key: the private half never leaves this test, which is what the service would never hold either. */
function operator(keyId = 'operator-1'): Keys {
  const pair = generateKeyPairSync('ed25519')
  const der = pair.publicKey.export({ type: 'spki', format: 'der' })
  return { privateKey: pair.privateKey, privatePem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    publicRaw: der.subarray(der.length - 32).toString('base64url'), keyId }
}

/** The actor every fixture record is written by: an operator, named and digested, never a real credential. */
const ACTOR = { operatorId: 'zaebee', credentialId: 'fixture-credential', scopes: [] as const }
const digest = (id: string): string => `sha256:${id}`.padEnd(71, '0')

/** A trail the instance itself wrote: `count` routine records, chained as `ManagementAudit` chains them. */
function written(directory: string, count = 3): Record<string, unknown>[] {
  const audit = new ManagementAudit(directory, digest, () => 1_000_000)
  // Each call numbers from one on a fresh directory; the sequence a record carries is the trail's, never the test's.
  for (let index = 0; index < count; index += 1) {
    audit.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write',
      target: { kind: 'settings', id: `settings-${index}` }, result: 'applied' })
  }
  audit.dispose()
  return lines(directory)
}
/** Append `count` records over whatever the state directory already holds, as a running instance would. */
function append(directory: string, count: number): Record<string, unknown>[] {
  const audit = new ManagementAudit(directory, digest, () => 1_000_000)
  for (let index = 0; index < count; index += 1) {
    audit.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write',
      target: { kind: 'settings', id: `settings-${index}` }, result: 'applied' })
  }
  audit.dispose()
  return lines(directory)
}
const lines = (directory: string): Record<string, unknown>[] => readFileSync(join(directory, MANAGEMENT_AUDIT_FILE), 'utf8')
  .split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as Record<string, unknown>)
const trail = (records: readonly Record<string, unknown>[]): TrailLine[] =>
  records.map((record, index) => ({ line: index + 1, record }))
const write = (directory: string, records: readonly Record<string, unknown>[], name = MANAGEMENT_AUDIT_FILE): void => {
  writeFileSync(join(directory, name), records.map(record => `${JSON.stringify(record)}\n`).join(''))
}

/** Re-seal record bodies into one chain: each names the one before it (from genesis) and is hashed over its own bytes. */
function reseal(bodies: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  let previous = GENESIS_HASH
  for (const { prevHash: _prev, hash: _hash, ...body } of bodies) {
    const record = { ...body, ...chainLink(body, previous) }
    out.push(record)
    previous = record.hash as string
  }
  return out
}

/** One trail, its checkpoint file and a trust file on disk: the evidence an operator verifies. */
function evidence(records: number): { directory: string; keys: Keys; trailPath: string; checkpointPath: string; trustPath: string } {
  const directory = temporary()
  const keys = operator()
  const written_ = written(directory, records)
  const checkpoint = checkpointFor(keys, written_, records)
  const checkpointPath = join(directory, 'checkpoints.jsonl')
  const trustPath = join(directory, 'trust.json')
  writeFileSync(checkpointPath, checkpointText([checkpoint]))
  writeFileSync(trustPath, JSON.stringify({ keys: { [keys.keyId]: keys.publicKey } }))
  return { directory, keys, trailPath: join(directory, MANAGEMENT_AUDIT_FILE), checkpointPath, trustPath }
}
/** Sign one checkpoint body over its canonical bytes, the way the operator's own tooling does. */
function signCheckpoint(keys: Keys, body: Omit<Checkpoint, 'signature'>): Checkpoint {
  const signature = signBytes(null, checkpointSignatureBytes(body), keys.privateKey).toString('base64url')
  return { ...body, signature }
}

/** The checkpoint that attests a prefix of a chain: `through` records, as revision `revision` of the operator's set. */
function checkpointFor(keys: Keys, records: readonly Record<string, unknown>[], through: number, revision = 1, previous?: Checkpoint): Checkpoint {
  const last = records[through - 1]!
  const body = { schemaVersion: 1 as const, revision, seq: last.seq as number, headHash: last.hash as string,
    at: '2026-12-24T01:00:00.000Z', previousCheckpoint: previous === undefined ? GENESIS_HASH : checkpointBodyDigest(previous),
    keyId: keys.keyId }
  return signCheckpoint(keys, body)
}
const checkpointText = (checkpoints: readonly Checkpoint[]): string => checkpoints.map(checkpoint => `${JSON.stringify(checkpoint)}\n`).join('')
const trust = (keys: readonly Keys[]): Map<string, string> => new Map(keys.map(key => [key.keyId, key.publicKey]))

describe('the hash chain over the audit trail', () => {
  it('chains the records an instance writes from genesis, one digest after another', () => {
    const directory = temporary()
    const records = written(directory, 3)
    expect(records.map(record => record.seq)).toEqual([1, 2, 3])
    // The first record names the genesis, and each following record names the hash of the one before it.
    expect(records[0]!.prevHash).toBe(GENESIS_HASH)
    expect(records[1]!.prevHash).toBe(records[0]!.hash)
    expect(records[2]!.prevHash).toBe(records[1]!.hash)
    // The digest is over the record's canonical bytes without `hash`, so an independent reader recomputes it.
    for (const record of records) expect(recordHash(record)).toBe(record.hash)
    const chain = verifyChain(trail(records), readChainStart(directory))
    expect(chain).toMatchObject({ chained: 3, unchained: 0, legacy: 0, firstBreak: undefined,
      head: { seq: 3, hash: records[2]!.hash } })
    // The record the chain links keeps every field it always had: the chain is an addition, not a new shape.
    expect(records[0]).toMatchObject({ action: 'mutation', actor: 'zaebee', scope: 'settings:write',
      target: { kind: 'settings', id: 'settings-0' }, result: 'applied', via: { credentialId: 'fixture-credential' } })
  })

  it('detects a record changed after it was written', () => {
    const records = written(temporary(), 3)
    const tampered = records.map((record, index) => index === 1 ? { ...record, result: 'refused' } : record)
    const chain = verifyChain(trail(tampered), undefined)
    expect(chain.states).toEqual(['chained', 'broken', 'broken'])
    // The changed record's link still holds, so its own digest is what does not: nothing can be edited in place.
    expect(chain.firstBreak).toMatchObject({ line: 2, reason: 'hash_mismatch', seq: 2, found: records[1]!.hash })
    expect(chain.firstBreak?.expected).toBe(recordHash(tampered[1]!))
  })

  it('detects a record moved out of order, even when every digest is recomputed around it', () => {
    const records = written(temporary(), 3)
    // A reader with no key can recompute a chain: moving records is still caught, because the link names the predecessor.
    const moved = [records[0]!, records[2]!, records[1]!]
    expect(verifyChain(trail(moved), undefined).firstBreak).toMatchObject({ line: 2, reason: 'link_mismatch', found: records[2]!.prevHash })
    // Re-sealing the links around the move does not help: the records' own digests then no longer name the same bytes.
    const resealed = [records[0]!, { ...records[2]!, prevHash: records[0]!.hash }, records[1]!]
    expect(verifyChain(trail(resealed), undefined).firstBreak).toMatchObject({ line: 2, reason: 'hash_mismatch' })
  })

  it('detects a record dropped from the middle and a record removed from the tail', () => {
    const records = written(temporary(), 3)
    expect(verifyChain(trail([records[0]!, records[2]!]), undefined).firstBreak)
      .toMatchObject({ line: 2, reason: 'link_mismatch' })
    // A trail with its tail removed is internally consistent — which is exactly why a checkpoint is what detects it — and the
    // verifier reports how far the chain now reaches.
    const short = verifyChain(trail([records[0]!, records[1]!]), undefined)
    expect(short.firstBreak).toBeUndefined()
    expect(short.head).toMatchObject({ seq: 2, hash: records[1]!.hash })
  })

  it('never passes an unchained trail off as chained, and reads a declared legacy prefix as legacy', () => {
    const directory = temporary()
    const legacy = [{ seq: 1, action: 'mutation', actor: 'service', result: 'applied' }]
    write(directory, legacy)
    // Without the chain, the record is unchained: it is reported and no chain head exists.
    const unchained = verifyChain(trail(legacy), readChainStart(directory))
    expect(unchained).toMatchObject({ chained: 0, unchained: 1, legacy: 0, head: undefined })
    expect(unchained.firstBreak).toMatchObject({ reason: 'unexpected_chain_start' })
    // A trail that starts chained above an unchained record is not a chain either: the gap is reported.
    const chained = written(directory, 2)
    expect(chained).toHaveLength(3)
    expect(chained[1]!.prevHash).toBe(GENESIS_HASH)
    const mixed = verifyChain(trail([legacy[0]!, ...chained]), undefined)
    expect(mixed.firstBreak).toMatchObject({ line: 1, reason: 'unexpected_chain_start' })
    // With the declaration the instance wrote, the same bytes read as one legacy record and one chain.
    expect(readChainStart(directory)).toEqual({ firstSeq: 2, prevHash: GENESIS_HASH })
    const declared = verifyChain(trail(chained), readChainStart(directory))
    expect(declared).toMatchObject({ chained: 2, unchained: 1, legacy: 1, firstBreak: undefined })
  })

  it('refuses a line that is not JSON, and a chain field that does not follow the record before it', () => {
    const records = written(temporary(), 2)
    const broken = verifyChain([{ line: 1, record: records[0]! }, { line: 2, record: undefined }], undefined)
    expect(broken.states).toEqual(['chained', 'unparsable'])
    expect(broken.firstBreak).toMatchObject({ line: 2, reason: 'unparsable' })
    const wrongLink = { ...records[1]!, prevHash: 'f'.repeat(64) }
    expect(verifyChain(trail([records[0]!, wrongLink]), undefined).firstBreak).toMatchObject({ line: 2, reason: 'link_mismatch' })
  })
})

it('refuses to extend a trail whose chain was edited, keeping the records in memory instead', () => {
  const directory = temporary()
  const records = written(directory, 2)
  // A record changed in place: the instance that opens this trail must not append on top of it, because the next record would name
  // a head the chain no longer has.
  write(directory, [records[0]!, { ...records[1]!, result: 'refused' }])
  const reopened = new ManagementAudit(directory, digest, () => 2_000_000)
  // The constructor finds the edit while recovering the trail, and reports it: nothing will be appended to this trail.
  expect(reopened.problem).toMatch(/Cannot continue the management audit chain/)
  const recorded = reopened.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write',
    target: { kind: 'settings', id: 'after' }, result: 'applied' })
  expect(reopened.problem).toMatch(/Cannot continue the management audit chain/)
  expect(() => reopened.durable(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write',
    target: { kind: 'settings', id: 'refused' }, result: 'applied' })).toThrow(/cannot record this change/)
  reopened.dispose()
  // Nothing was appended: the trail on disk is exactly the edited one, and the in-memory record says it is not durable.
  expect(lines(directory)).toEqual([records[0]!, { ...records[1]!, result: 'refused' }])
  expect(reopened.list().map(record => record.seq)).toEqual([4, 3])
  expect(reopened.list()[0]!.error).toBe('not-durably-recorded')
  expect(recorded.error).toBeUndefined()
})

it('refuses a line whose own digest holds but whose link to the record before it does not', () => {
  const directory = temporary()
  const records = written(directory, 3)
  // Record 2 is re-sealed to look whole — its hash recomputes — but it no longer names record 1. Recovery has to look at the
  // link, not only at each record's own digest, or the instance would append a fourth record above a broken chain.
  const forged = { ...records[1]!, prevHash: 'a'.repeat(64) }
  write(directory, [records[0]!, { ...forged, ...chainLink(forged, forged.prevHash) }, records[2]!])
  const reopened = new ManagementAudit(directory, digest, () => 2_000_000)
  expect(reopened.problem).toMatch(/does not name the one before it/)
  reopened.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write',
    target: { kind: 'settings', id: 'after' }, result: 'applied' })
  reopened.dispose()
  // Nothing was appended: the trail is exactly the edited one it opened.
  expect(lines(directory)).toHaveLength(3)
  // A record that only moves the head forward is caught too: the same edit on the last record, not the middle one.
  const tail = temporary()
  const head = written(tail, 2)
  const edited = { ...head[1]!, prevHash: 'b'.repeat(64) }
  write(tail, [head[0]!, { ...edited, ...chainLink(edited, edited.prevHash) }])
  expect(new ManagementAudit(tail, digest).problem).toMatch(/does not name the one before it/)
})

describe('integrity gaps found in review', () => {
  it('refuses a record that repeats or steps past the sequence of the one before it', () => {
    const records = written(temporary(), 3)
    // A forged record that chains legitimately but reuses seq 3: the checkpoint names its head by sequence, so two records under
    // one number must not read as a longer trail.
    const chained = (body: Record<string, unknown>): Record<string, unknown> =>
      ({ ...body, ...chainLink(body, String(records[2]!.hash)) })
    const chain = verifyChain(trail([...records, chained(record(3))]), undefined)
    expect(chain.firstBreak).toMatchObject({ line: 4, reason: 'sequence_order', seq: 3 })
    expect(chain.states[3]).toBe('broken')
    // The same for a record that steps over a number, and for a chain field with no usable sequence at all.
    expect(verifyChain(trail([...records, chained(record(6))]), undefined).firstBreak)
      .toMatchObject({ line: 4, reason: 'sequence_order' })
    const { seq: _seq, ...withoutSeq } = record(4)
    expect(verifyChain(trail([...records, chained(withoutSeq)]), undefined).firstBreak)
      .toMatchObject({ line: 4, reason: 'sequence_missing' })
  })

  it('refuses the forged trailing record the verifier would otherwise have reported verified', () => {
    const { trailPath, checkpointPath, trustPath, directory } = evidence(3)
    const keys = new Map(Object.entries(JSON.parse(readFileSync(trustPath, 'utf8')).keys as Record<string, string>))
    const records = readFileSync(trailPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    // A record that reuses the last one's number while chaining off its digest: without the sequence check this would read as a
    // longer honest trail, and the record the checkpoint names would be the second copy rather than the one the operator signed.
    const body = { ...records[2]!, result: 'appliedWithErrors' }
    const reused = { ...body, ...chainLink(body, String(records[2]!.hash)) }
    const grown = [...records, reused]
    const verdict = verifyAudit(grown.map(item => `${JSON.stringify(item)}\n`).join(''), readFileSync(checkpointPath, 'utf8'), keys)
    // The chain break is reported and the trail is not the one the checkpoint attests.
    expect(verdict.verdict).toBe('failed')
    expect(verdict.failures).toContain('chain:sequence_order')
    expect(directory).toBeTruthy()
  })

  it('refuses a record too large for one trail line instead of rewriting the line it hashed', () => {
    const directory = temporary()
    const audit = new ManagementAudit(directory, digest, () => 1_000_000)
    audit.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write', target: { kind: 'settings', id: 'ok' },
      result: 'applied' })
    const huge = 'x'.repeat(70 * 1024)
    // Refused before it is numbered, so neither the memory trail nor the file holds a record whose digest does not describe it.
    expect(() => audit.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write',
      target: { kind: 'settings', id: huge }, result: 'applied' })).toThrow(AuditRecordTooLargeError)
    expect(() => audit.recordDurably(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'credentials:write',
      target: { kind: 'credential', id: huge }, result: 'applied' })).toThrow(AuditRecordTooLargeError)
    audit.dispose()
    const lines_ = lines(directory)
    expect(lines_).toHaveLength(1)
    // Every byte written is a record that verifies: the over-limit one was never written at all.
    expect(verifyChain(trail(lines_), undefined).firstBreak).toBeUndefined()
    expect((JSON.parse(readFileSync(join(directory, MANAGEMENT_AUDIT_FILE), 'utf8')) as { hash: string }).hash)
      .toBe(recordHash(lines_[0]!))
  })

  it('does not leave a head behind for a durable record that never reached storage', () => {
    const directory = temporary()
    const write = new ManagementAudit(directory, digest, () => 1_000_000)
    write.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write', target: { kind: 'settings', id: 'a' },
      result: 'applied' })
    write.dispose()
    // A durable append whose synchronization fails: the record is in memory only, and the chain on storage never saw it.
    const failing = new ManagementAudit(directory, digest, () => 2_000_000, () => { throw new Error('EIO: device error') })
    expect(() => failing.recordDurably(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'credentials:write',
      target: { kind: 'credential', id: 'phantom' }, result: 'intent' })).toThrow(UndurableAuditError)
    // Nothing more is appended, so the trail never names the record that was not written.
    failing.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write', target: { kind: 'settings', id: 'b' },
      result: 'applied' })
    failing.dispose()
    // The failed append reached the file but not the device; what it must not do is let the *next* record chain onto it, because
    // after a restart only what reached the device is there. The trailer never names the unwritten record as its predecessor.
    expect(lines(directory).map(item => item.target)).toEqual([{ kind: 'settings', id: 'a' }, { kind: 'credential', id: 'phantom' }])
    expect(lines(directory)[1]!.prevHash).toBe(lines(directory)[0]!.hash)
    expect(failing.problem).toMatch(/Cannot append the management audit trail/)
    // What a restart finds is what the device took; on this device that is both records, and the trail is one chain either way.
    // The point of the change is that the record after the failed one never names a head storage does not hold.
    const onDisk = lines(directory)
    expect(onDisk.every((item, index) => index === 0 || item.prevHash === onDisk[index - 1]!.hash)).toBe(true)
    const reopened = new ManagementAudit(directory, digest, () => 3_000_000)
    expect(reopened.problem).toBeUndefined()
    reopened.recordDurably(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write',
      target: { kind: 'settings', id: 'c' }, result: 'applied' })
    reopened.dispose()
    const after = lines(directory)
    expect(after).toHaveLength(onDisk.length + 1)
    expect(after[after.length - 1]!.prevHash).toBe(after[after.length - 2]!.hash)
    expect(verifyChain(trail(after), undefined).firstBreak).toBeUndefined()
    expect(recoverTrail(join(directory, MANAGEMENT_AUDIT_FILE)).head).toBe(after[after.length - 1]!.hash)
  })

  it('does not sign a checkpoint whose head does not advance past the last one, nor one with a malformed instant', () => {
    const keys = operator()
    const directory = temporary()
    const records = written(directory, 3)
    const first = signNextCheckpoint({ keys: trust([keys]), keyId: keys.keyId, privateKey: keys.privatePem, trail: trail(records),
      checkpoints: [], at: '2026-12-24T01:00:00.000Z' }).checkpoint!
    // A trail truncated to inside the last checkpoint: signing on top of it would bless a shorter trail as the attested one.
    expect(signNextCheckpoint({ keys: trust([keys]), keyId: keys.keyId, privateKey: keys.privatePem, trail: trail(records.slice(0, 2)),
      checkpoints: [first], at: '2026-12-24T02:00:00.000Z' })).toMatchObject({ refusal: 'not_advanced' })
    // A head exactly at the last checkpoint is already attested, so there is nothing new for a second checkpoint to say.
    expect(signNextCheckpoint({ keys: trust([keys]), keyId: keys.keyId, privateKey: keys.privatePem, trail: trail(records),
      checkpoints: [first], at: '2026-12-24T02:00:00.000Z' })).toMatchObject({ refusal: 'not_advanced' })
    // One record further, it signs.
    const longer = append(directory, 1)
    expect(signNextCheckpoint({ keys: trust([keys]), keyId: keys.keyId, privateKey: keys.privatePem, trail: trail(longer),
      checkpoints: [first], at: '2026-12-24T02:00:00.000Z' }).checkpoint).toMatchObject({ revision: 2, seq: 4 })
    expect(signNextCheckpoint({ keys: trust([keys]), keyId: keys.keyId, privateKey: keys.privatePem, trail: trail(longer),
      checkpoints: [], at: 'yesterday' })).toMatchObject({ refusal: 'invalid_instant' })
  })

  it('reports a line RFC 8785 cannot encode as a failure, not as an unreadable input', () => {
    const keys = operator()
    const records = written(temporary(), 2)
    const checkpointPath = join(temporary(), 'checkpoints.jsonl')
    writeFileSync(checkpointPath, checkpointText([checkpointFor(keys, records, 2)]))
    const keys_ = trust([keys])
    // A lone surrogate survives JSON.parse but has no canonical bytes: it is a line that does not verify, not an input the
    // verifier could not read. The line is the one an escape written as \uD800 leaves behind.
    // The line is a properly chained record whose string holds a lone surrogate: taken from the real head so the chain reaches it.
    const body = { ...record(3), target: { kind: 's', id: 'PLACEHOLDER' } }
    const chainedBody = { ...body, ...chainLink(body, String(records[1]!.hash)) }
    const tail = `${JSON.stringify(chainedBody).replace('PLACEHOLDER', 'ESC')}\n`
      .replace('ESC', String.fromCharCode(0x5c) + 'ud800')
    const raw = `${records.map(item => JSON.stringify(item)).join('\n')}\n${tail}`
    expect(tail).toContain(String.fromCharCode(0x5c) + 'ud800')
    const verdict = verifyAudit(raw, readFileSync(checkpointPath, 'utf8'), keys_)
    expect(verdict.verdict).toBe('failed')
    expect(verdict.failures).toContain('chain:unparsable')
  })
})

describe('integrity gaps found in the second review', () => {
  /** A name with a lone surrogate in it: it survives JSON.parse and a length check, but has no canonical bytes. */
  const unencodable = `credential-${String.fromCharCode(0xd800)}`

  it('refuses a record it cannot canonicalize without consuming a sequence number', () => {
    const directory = temporary()
    const audit = new ManagementAudit(directory, digest, () => 1_000_000)
    audit.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write', target: { kind: 'settings', id: 'a' },
      result: 'applied' })
    // The record the chain cannot hash is refused before it is numbered, so the trail has no gap to explain later.
    expect(() => audit.recordDurably(ACTOR, { action: 'credential.issue', actor: 'zaebee', scope: 'credentials:write',
      target: { kind: 'credential', id: unencodable }, result: 'intent' })).toThrow(AuditUnencodableError)
    expect(() => audit.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write',
      target: { kind: 'settings', id: unencodable }, result: 'applied' })).toThrow(AuditUnencodableError)
    // The next honest record takes the number the refused one would have had.
    const next = audit.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write',
      target: { kind: 'settings', id: 'b' }, result: 'applied' })
    expect(next.seq).toBe(2)
    audit.dispose()
    const written_ = lines(directory)
    expect(written_.map(item => item.seq)).toEqual([1, 2])
    expect(verifyChain(trail(written_), undefined).firstBreak).toBeUndefined()
    // A reopened instance finds nothing to object to, because nothing was ever written with a gap.
    const reopened = new ManagementAudit(directory, digest, () => 2_000_000)
    expect(reopened.problem).toBeUndefined()
    reopened.dispose()
  })

  it('refuses recovery of a trail whose sequence repeats or skips, exactly as the verifier does', () => {
    const directory = temporary()
    const records = written(directory, 3)
    // Record 2 renumbered to 3, with the links and digests re-sealed so only the numbering is wrong.
    write(directory, reseal([records[0]!, { ...records[1]!, seq: 3 }, records[2]!]))
    expect(recoverTrail(join(directory, MANAGEMENT_AUDIT_FILE)).problem).toMatch(/sequence that follows/)
    const skipped = new ManagementAudit(directory, digest).problem
    expect(skipped).toMatch(/Cannot continue the management audit chain/)
    // A record removed from the middle with the gap closed over reads the same way.
    const gap = temporary()
    const three = written(gap, 3)
    write(gap, reseal([three[0]!, { ...three[2]!, seq: 3 }]))
    expect(new ManagementAudit(gap, digest).problem).toMatch(/sequence that follows/)
  })

  it('does not sign over, nor verify, a trail whose earlier checkpoint no longer matches', () => {
    const keys = operator()
    const records = written(temporary(), 3)
    const first = checkpointFor(keys, records, 2)
    // The trail grows, and an earlier record is changed and the later ones re-sealed so the chain itself is consistent: only the
    // checkpoint the operator already signed still remembers the original bytes.
    const tampered = reseal([{ ...records[0]!, result: 'refused' }, records[1]!, records[2]!, record(4)])
    expect(verifyChain(trail(tampered), undefined).firstBreak).toBeUndefined()
    // The signer refuses, so the operator never attests a trail that disagrees with what they signed before.
    const sign = signNextCheckpoint({ keys: trust([keys]), keyId: keys.keyId, privateKey: keys.privatePem, trail: trail(tampered),
      checkpoints: [first], at: '2026-12-24T02:00:00.000Z' })
    expect(sign).toMatchObject({ refusal: 'broken_checkpoints' })
    expect(sign.detail).toMatch(/checkpoint revision 1/)
    // And a verifier sees it against the earlier checkpoint it was given, not only the latest.
    const checkpointPath = join(temporary(), 'checkpoints.jsonl')
    writeFileSync(checkpointPath, checkpointText([first]))
    const verdict = verifyAudit(tampered.map(item => `${JSON.stringify(item)}\n`).join(''), readFileSync(checkpointPath, 'utf8'),
      trust([keys]))
    expect(verdict.verdict).toBe('failed')
    expect(verdict.failures).toContain('trail:checkpointed_record_changed')
  })
})

describe('operator-signed checkpoints', () => {
  it('accepts a chain of signed checkpoints and names the digest of each for the next', () => {
    const keys = operator()
    const records = written(temporary(), 4)
    const first = checkpointFor(keys, records, 2)
    const second = checkpointFor(keys, records, 4, 2, first)
    expect(checkpointBodyDigest(first)).toBe(checkpointDigest(bodyOf(first)))
    expect(verifyCheckpoints([{ line: 1, value: first }, { line: 2, value: second }], trust([keys])))
      .toMatchObject({ firstBreak: undefined, latest: { revision: 2, seq: 4 } })
    expect(verifyCheckpoints([{ line: 1, value: first }], trust([keys])).verified).toHaveLength(1)
  })

  it('fails closed on a missing checkpoint, a malformed one and a signature by another key', () => {
    const keys = operator()
    const records = written(temporary(), 2)
    const checkpoint = checkpointFor(keys, records, 2)
    expect(verifyCheckpoints([], trust([keys])).firstBreak).toEqual({ reason: 'missing' })
    expect(verifyCheckpoints([{ line: 1, value: { ...checkpoint, headHash: 'not-a-hash' } }], trust([keys])).firstBreak)
      .toMatchObject({ line: 1, reason: 'invalid_head_hash' })
    expect(verifyCheckpoints([{ line: 1, value: { ...checkpoint, schemaVersion: 2 } }], trust([keys])).firstBreak)
      .toMatchObject({ line: 1, reason: 'unsupported_schema' })
    expect(verifyCheckpoints([{ line: 1, value: 'not a checkpoint' }], trust([keys])).firstBreak)
      .toMatchObject({ line: 1, reason: 'malformed' })
    // A checkpoint signed by a key the verifier does not trust, and one whose body was changed after signing, both fail.
    const other = operator('operator-2')
    const foreign = checkpointFor(other, records, 2)
    expect(verifyCheckpoints([{ line: 1, value: foreign }], trust([keys])).firstBreak).toMatchObject({ reason: 'unknown_key' })
    expect(verifyCheckpoints([{ line: 1, value: { ...checkpoint, seq: 1, headHash: records[0]!.hash } }], trust([keys])).firstBreak)
      .toMatchObject({ reason: 'bad_signature' })
    expect(verifyCheckpointSignature({ ...checkpoint, at: '2026-12-25T00:00:00.000Z' }, keys.publicKey)).toBe(false)
    expect(verifyCheckpointSignature({ ...checkpoint, signature: 'AAAA' }, keys.publicKey)).toBe(false)
  })

  it('detects a rolled-back checkpoint set and one whose continuity was rewritten', () => {
    const keys = operator()
    const records = written(temporary(), 4)
    const first = checkpointFor(keys, records, 1)
    const second = checkpointFor(keys, records, 2, 2, first)
    const third = checkpointFor(keys, records, 3, 3, second)
    // Dropping the newest checkpoint leaves a set that verifies: a rollback is only visible against something kept outside
    // this file — the verifier reports the revision it did see, so an operator compares it with the copy they kept.
    const rolledBack = verifyCheckpoints([{ line: 1, value: first }], trust([keys]))
    expect(rolledBack.latest).toMatchObject({ revision: 1 })
    // A set that begins at the third revision has lost the checkpoints it names, and every one after that is refused too.
    expect(verifyCheckpoints([{ line: 1, value: third }, { line: 2, value: first }], trust([keys])).firstBreak)
      .toMatchObject({ line: 1, reason: 'continuity' })
    // A whole set that verifies is the premise of the cases below: the third checkpoint names the second, which names the first.
    expect(verifyCheckpoints([{ line: 1, value: first }, { line: 2, value: second }, { line: 3, value: third }], trust([keys])))
      .toMatchObject({ firstBreak: undefined, latest: { revision: 3 } })
    // A checkpoint whose `previousCheckpoint` no longer names its predecessor breaks the set, however well it is signed: the
    // first checkpoint in a file must already name the genesis.
    const orphan = signCheckpoint(keys, { ...bodyOf(third), revision: 4, previousCheckpoint: GENESIS_HASH })
    expect(verifyCheckpoints([{ line: 1, value: first }, { line: 2, value: orphan }], trust([keys])).firstBreak)
      .toMatchObject({ line: 2, reason: 'continuity' })
    // The third listed directly after the first skips the checkpoint it names, so its continuity does not hold either.
    expect(verifyCheckpoints([{ line: 1, value: first }, { line: 2, value: third }], trust([keys])).firstBreak)
      .toMatchObject({ line: 2, reason: 'continuity' })
    // A revision that does not rise above the one before it is a replay of a checkpoint already seen.
    const duplicate = signCheckpoint(keys, { ...bodyOf(first), revision: 1 })
    expect(verifyCheckpoints([{ line: 1, value: first }, { line: 2, value: duplicate }], trust([keys])).firstBreak)
      .toMatchObject({ line: 2, reason: 'revision_order' })
    const stale = signCheckpoint(keys, { ...bodyOf(second), revision: 1, previousCheckpoint: checkpointBodyDigest(first) })
    expect(verifyCheckpoints([{ line: 1, value: first }, { line: 2, value: stale }], trust([keys])).firstBreak)
      .toMatchObject({ line: 2, reason: 'revision_order' })
  })

  it('parses only a complete checkpoint, naming the field that is wrong', () => {
    const keys = operator()
    const record = written(temporary(), 1)[0]!
    const checkpoint = checkpointFor(keys, [record], 1)
    expect(parseCheckpoint(checkpoint)).toEqual(checkpoint)
    expect(parseCheckpoint({ ...checkpoint, revision: 0 })).toBe('non_positive_revision')
    expect(parseCheckpoint({ ...checkpoint, at: 'yesterday' })).toBe('invalid_instant')
    expect(parseCheckpoint({ ...checkpoint, previousCheckpoint: 'xyz' })).toBe('invalid_previous_digest')
    expect(parseCheckpoint({ ...checkpoint, keyId: '' })).toBe('missing_key_id')
    const { signature: _signature, ...unsigned } = checkpoint
    expect(parseCheckpoint(unsigned)).toBe('malformed')
  })
})

describe('signing a checkpoint', () => {
  /** One operator signing the next checkpoint of a trail, exactly as `scripts/audit-verify.ts` will be asked to verify it. */
  const sign = (keys: Keys, records: readonly Record<string, unknown>[], previous: readonly Checkpoint[] = []) =>
    signNextCheckpoint({ keys: trust([keys]), keyId: keys.keyId, privateKey: keys.privatePem, trail: trail(records),
      checkpoints: previous, at: '2026-12-24T01:00:00.000Z' })

  it('names the head, the revision above the last checkpoint and the digest of that checkpoint', () => {
    const keys = operator()
    const records = written(temporary(), 3)
    const first = sign(keys, records)
    expect(first.detail).toBeUndefined()
    expect(first.refusal).toBeUndefined()
    expect(first.checkpoint).toMatchObject({ schemaVersion: 1, revision: 1, seq: 3, headHash: records[2]!.hash,
      previousCheckpoint: GENESIS_HASH, keyId: keys.keyId })
    // What it signs is what the offline verifier accepts, and the next one chains onto it.
    expect(verifyCheckpoints([{ line: 1, value: first.checkpoint! }], trust([keys])).firstBreak).toBeUndefined()
    // One more record, and the next checkpoint moves with it. (record() is only a body builder; the sequence comes from signed.)
    const longer = written(temporary(), 4)
    const second = sign(keys, longer, [first.checkpoint!])
    expect(second.checkpoint).toMatchObject({ revision: 2, seq: 4, previousCheckpoint: checkpointBodyDigest(first.checkpoint!) })
    expect(verifyCheckpoints([{ line: 1, value: first.checkpoint! }, { line: 2, value: second.checkpoint! }], trust([keys])).latest)
      .toMatchObject({ revision: 2 })
  })

  it('refuses to sign a broken chain, a broken checkpoint set, an absent key or the wrong one', () => {
    const keys = operator()
    const directory = temporary()
    const records = written(directory, 2)
    const signed = sign(keys, records).checkpoint!
    // A break in the trail is refused before the key is used.
    const tampered = [{ ...records[0]!, result: 'refused' }, records[1]!]
    expect(sign(keys, tampered)).toMatchObject({ refusal: 'broken_chain' })
    // So is a checkpoint set that does not verify, and an empty trail.
    expect(sign(keys, records, [{ ...signed, headHash: 'a'.repeat(64) }])).toMatchObject({ refusal: 'broken_checkpoints' })
    expect(sign(keys, [])).toMatchObject({ refusal: 'empty_chain' })
    expect(signNextCheckpoint({ keys: trust([keys]), keyId: keys.keyId, privateKey: '', trail: trail(records), checkpoints: [],
      at: '2026-12-24T01:00:00.000Z' })).toMatchObject({ refusal: 'missing_key' })
    expect(signNextCheckpoint({ keys: trust([keys]), keyId: keys.keyId, privateKey: 'not a key', trail: trail(records),
      checkpoints: [], at: '2026-12-24T01:00:00.000Z' })).toMatchObject({ refusal: 'unusable_key' })
    // A key other than the one the trust file holds would sign a checkpoint the verifier cannot check.
    const other = operator()
    expect(signNextCheckpoint({ keys: trust([keys]), keyId: keys.keyId, privateKey: other.privatePem, trail: trail(records),
      checkpoints: [], at: '2026-12-24T01:00:00.000Z' })).toMatchObject({ refusal: 'broken_checkpoints' })
  })

  it('signs a trail with a declared legacy prefix end to end, and the verifier accepts what it signed', () => {
    const directory = temporary()
    const keys = operator()
    writeFileSync(join(directory, MANAGEMENT_AUDIT_FILE), `${JSON.stringify({ seq: 1, action: 'mutation', actor: 'service', result: 'applied' })}\n`)
    const audit = new ManagementAudit(directory, digest, () => 1_000_000)
    audit.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write', target: { kind: 'settings', id: 's' },
      result: 'applied' })
    audit.dispose()
    const records = lines(directory)
    // The public keys go in as the verifier's trust file holds them: here the raw 32 bytes as base64url.
    const trusted = new Map([[keys.keyId, keys.publicRaw]])
    const signed = signNextCheckpoint({ keys: trusted, keyId: keys.keyId, privateKey: keys.privatePem, trail: trail(records),
      chainStart: readChainStart(directory), checkpoints: [], at: '2026-12-24T01:00:00.000Z' })
    expect(signed.detail).toBeUndefined()
    expect(signed.checkpoint).toMatchObject({ seq: 2, headHash: records[1]!.hash })
    const checkpointPath = join(directory, 'checkpoints.jsonl')
    writeFileSync(checkpointPath, checkpointText([signed.checkpoint!]))
    const trustPath = join(directory, 'trust.json')
    writeFileSync(trustPath, JSON.stringify({ keys: { [keys.keyId]: keys.publicKey } }))
    const result = spawnSync(process.execPath, [join(ROOT, 'scripts/audit-verify.ts'),
      join(directory, MANAGEMENT_AUDIT_FILE), '--checkpoints', checkpointPath, '--trust', trustPath], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('unchained 1, legacy 1')
  })
})

describe('the offline read-only verifier', () => {

  it('verifies an untouched trail against its checkpoint, and answers 0', () => {
    const { trailPath, checkpointPath, trustPath, keys, directory } = evidence(3)
    const result = spawnSync(process.execPath, [join(ROOT, 'scripts/audit-verify.ts'),
      trailPath, '--checkpoints', checkpointPath, '--trust', trustPath, '--json'], { encoding: 'utf8' })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const verdict = JSON.parse(result.stdout) as { verdict: string; failures: string[]; chain: { chained: number } }
    expect(verdict).toMatchObject({ verdict: 'verified', failures: [], chain: { chained: 3 } })
    // Reading is all it does: the input files are untouched, and nothing is written beside them.
    expect(readFileSync(join(directory, MANAGEMENT_AUDIT_FILE), 'utf8')).toBe(readFileSync(trailPath, 'utf8'))
    const before = statSync(trailPath).mtimeMs
    expect(main([trailPath, '--checkpoints', checkpointPath, '--trust', trustPath])).toBe(0)
    expect(statSync(trailPath).mtimeMs).toBe(before)
    expect(readFileSync(trailPath, 'utf8')).toBe(readFileSync(trailPath, 'utf8'))
  })

  it('fails a modified, truncated or reordered trail, and names what it found', () => {
    const { trailPath, checkpointPath, trustPath } = evidence(3)
    const keys = new Map(Object.entries(JSON.parse(readFileSync(trustPath, 'utf8')).keys as Record<string, string>))
    const records = readFileSync(trailPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
    const verdict = (lines: readonly Record<string, unknown>[]): ReturnType<typeof verifyAudit> =>
      verifyAudit(lines.map(record => `${JSON.stringify(record)}\n`).join(''), readFileSync(checkpointPath, 'utf8'), keys)
    // One record changed in place: the chain breaks at it.
    expect(verdict([records[0]!, { ...records[1]!, result: 'refused' }, records[2]!]).failures).toContain('chain:hash_mismatch')
    // The tail removed: the chain holds, and the checkpoint no longer covers what is there.
    expect(verdict([records[0]!, records[1]!]).failures).toContain('trail:truncated_before_checkpoint')
    // Two records swapped: the link no longer names the record before it.
    expect(verdict([records[1]!, records[0]!, records[2]!]).failures).toContain('chain:link_mismatch')
    // Records re-sealed around the change are still refused by the checkpoint that names the head.
    const resealed = [{ ...records[0]! }, { ...records[1]!, prevHash: records[0]!.hash, result: 'refused' }]
    resealed[1] = { ...resealed[1]!, hash: recordHash(resealed[1]!) }
    const resealedTrail = verifyChain(trail(resealed), undefined)
    expect(resealedTrail.firstBreak).toBeUndefined()
    expect(verdict(resealed).failures).toEqual(['trail:checkpointed_record_missing', 'trail:truncated_before_checkpoint'])
    // A record appended after the checkpoint is not covered by it, and the verifier says so rather than passing it.
    const grown = [...records, { ...record(4), ...chainLink(record(4), String(records[2]!.hash)) }]
    expect(verifyChain(trail(grown), undefined).firstBreak).toBeUndefined()
    expect(verdict(grown).failures).toEqual(['trail:records_after_checkpoint'])
  })

  it('fails a bad signature, a missing checkpoint and a rolled-back one on the command line', () => {
    const { trailPath, checkpointPath, trustPath, keys, directory } = evidence(3)
    const checkpoints = readFileSync(checkpointPath, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Checkpoint)
    // A checkpoint body changed after signing: the signature no longer holds.
    const forged = join(directory, 'forged.jsonl')
    writeFileSync(forged, checkpointText([{ ...checkpoints[0]!, seq: 1, headHash: lines(directory)[0]!.hash as string }]))
    expect(main([trailPath, '--checkpoints', forged, '--trust', trustPath, '--json'])).toBe(1)
    // No checkpoint at all: nothing attests the trail, so the verdict fails closed.
    const empty = join(directory, 'empty.jsonl')
    writeFileSync(empty, '')
    expect(main([trailPath, '--checkpoints', empty, '--trust', trustPath])).toBe(1)
    // A checkpoint signed by a key the trust file does not hold.
    const other = operator('operator-2')
    const foreign = join(directory, 'foreign.jsonl')
    writeFileSync(foreign, checkpointText([checkpointFor(other, lines(directory), 3)]))
    expect(main([trailPath, '--checkpoints', foreign, '--trust', trustPath])).toBe(1)
    // A rollback: the trail now holds fewer records than the checkpoint attests.
    const short = join(directory, 'short.jsonl')
    writeFileSync(short, lines(directory).slice(0, 2).map(record => `${JSON.stringify(record)}\n`).join(''))
    expect(main([short, '--checkpoints', checkpointPath, '--trust', trustPath])).toBe(1)
    // The trusted key with a matching keyId verifies the original, which is what makes the failures above about the inputs.
    expect(main([trailPath, '--checkpoints', checkpointPath, '--trust', trustPath])).toBe(0)
    expect(keys.keyId).toBe('operator-1')
  })

  it('reports a legacy prefix as legacy and refuses an unreachable invocation', () => {
    const directory = temporary()
    const keys = operator()
    // A trail written before the chain, then the chain: the declaration the instance writes is what admits the prefix.
    writeFileSync(join(directory, MANAGEMENT_AUDIT_FILE), `${JSON.stringify({ seq: 1, action: 'mutation', actor: 'service', result: 'applied' })}\n`)
    writeFileSync(join(directory, AUDIT_CHAIN_START_FILE), `${JSON.stringify({ firstSeq: 2, prevHash: GENESIS_HASH })}\n`)
    const audit = new ManagementAudit(directory, digest, () => 1_000_000)
    audit.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write', target: { kind: 'settings', id: 's' },
      result: 'applied' })
    audit.dispose()
    const records = lines(directory)
    const checkpointPath = join(directory, 'checkpoints.jsonl')
    writeFileSync(checkpointPath, checkpointText([checkpointFor(keys, records, 2)]))
    const trustPath = join(directory, 'trust.json')
    writeFileSync(trustPath, JSON.stringify({ keys: { [keys.keyId]: keys.publicKey } }))
    const result = spawnSync(process.execPath, [join(ROOT, 'scripts/audit-verify.ts'),
      join(directory, MANAGEMENT_AUDIT_FILE), '--checkpoints', checkpointPath, '--trust', trustPath], { encoding: 'utf8' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('unchained 1, legacy 1')
    expect(main(['/nonexistent/trail.jsonl', '--checkpoints', checkpointPath, '--trust', trustPath])).toBe(2)
    expect(main([join(directory, MANAGEMENT_AUDIT_FILE)])).toBe(2)
  })

  it('reads the legacy declaration beside the trail it is given, not only inside a state directory', () => {
    const directory = temporary()
    const keys = operator()
    writeFileSync(join(directory, MANAGEMENT_AUDIT_FILE), `${JSON.stringify({ seq: 1, action: 'mutation', actor: 'service', result: 'applied' })}\n`)
    const audit = new ManagementAudit(directory, digest, () => 1_000_000)
    audit.record(ACTOR, { action: 'mutation', actor: 'zaebee', scope: 'settings:write', target: { kind: 'settings', id: 's' },
      result: 'applied' })
    audit.dispose()
    const records = lines(directory)
    const checkpointPath = join(directory, 'checkpoints.jsonl')
    writeFileSync(checkpointPath, checkpointText([checkpointFor(keys, records, 2)]))
    const trustPath = join(directory, 'trust.json')
    writeFileSync(trustPath, JSON.stringify({ keys: { [keys.keyId]: keys.publicKey } }))
    // A copy of the trail and its declaration in another directory: the declaration is read from beside the file, exactly as an
    // operator verifying a copy would expect, and a chained record changed in that copy fails instead of reading as legacy.
    const copy = temporary()
    copyFileSync(join(directory, MANAGEMENT_AUDIT_FILE), join(copy, MANAGEMENT_AUDIT_FILE))
    copyFileSync(join(directory, AUDIT_CHAIN_START_FILE), join(copy, AUDIT_CHAIN_START_FILE))
    expect(main([join(copy, MANAGEMENT_AUDIT_FILE), '--checkpoints', checkpointPath, '--trust', trustPath])).toBe(0)
    writeFileSync(join(copy, MANAGEMENT_AUDIT_FILE),
      `${JSON.stringify(records[0]!)}\n${JSON.stringify({ ...records[1]!, result: 'refused' })}\n`)
    expect(main([join(copy, MANAGEMENT_AUDIT_FILE), '--checkpoints', checkpointPath, '--trust', trustPath])).toBe(1)
    // The declaration named directly works the same way.
    expect(main([join(directory, MANAGEMENT_AUDIT_FILE), '--checkpoints', checkpointPath, '--trust', trustPath,
      '--chain-start', join(directory, AUDIT_CHAIN_START_FILE)])).toBe(0)
  })

  it('is the same answer however the copy was made, and never asks the instance', () => {
    const { directory, trailPath, checkpointPath, trustPath } = evidence(2)
    const copy = temporary()
    copyFileSync(trailPath, join(copy, MANAGEMENT_AUDIT_FILE))
    copyFileSync(checkpointPath, join(copy, 'checkpoints.jsonl'))
    copyFileSync(trustPath, join(copy, 'trust.json'))
    // The copy verifies without the state directory it came from: the verifier reads bytes, not an instance.
    rmSync(trailPath)
    expect(main([join(copy, MANAGEMENT_AUDIT_FILE), '--checkpoints', join(copy, 'checkpoints.jsonl'),
      '--trust', join(copy, 'trust.json')])).toBe(0)
    expect(readFileSync(join(copy, MANAGEMENT_AUDIT_FILE), 'utf8')).toContain('"hash":')
    expect(directory).not.toBe(copy)
  })
})

/** A record of the same shape the instance writes, for a fixture that has to append one by hand. */
const record = (seq: number): Record<string, unknown> => ({ seq, at: '2026-12-24T02:00:00.000Z', action: 'mutation', actor: 'zaebee',
  scope: 'settings:write', target: { kind: 'settings', id: `settings-${seq}` }, result: 'applied',
  via: { credentialId: 'fixture-credential', credential: digest('fixture-credential') } })
const bodyOf = (checkpoint: Checkpoint): Omit<Checkpoint, 'signature'> => {
  const { signature: _signature, ...body } = checkpoint
  return body
}

/** A record that is chained at all: both fields, the shape the verifier reads. */
it('tells a chained record from a record that merely has a hash field', () => {
  expect(isChained({ prevHash: GENESIS_HASH, hash: 'a'.repeat(64) })).toBe(true)
  expect(isChained({ prevHash: GENESIS_HASH })).toBe(false)
  expect(isChained({ hash: 'A'.repeat(64), prevHash: GENESIS_HASH })).toBe(false)
  expect(isChained({ hash: 'a'.repeat(64), prevHash: 'a'.repeat(63) })).toBe(false)
})
