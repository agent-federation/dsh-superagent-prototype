/**
 * Generates the #180 lifecycle fixtures: three deterministic Ed25519 test keys, one instance, one timeline, and every document committed by its
 * digest in FIXTURES.json. Run from the repository root:
 *
 *   node scripts/federation-lifecycle-fixtures.mjs tests/fixtures/federation-lifecycle-state
 *
 * The canonical functions of `src/packs/jcs.ts` sort the values they are given, so every value a digest or a binding is computed over is a detached
 * copy (`written`), and a fixture is always exactly the document the verifier reads.
 */
import { createHash, createPrivateKey, createPublicKey, sign as signBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { canonicalJson } from '../src/packs/jcs.ts'
import { announcementContent, announcementContentDigest, announcementEpochKey, boundContent, signatureBytes } from '../src/federation/announcement.ts'
import { pinDigest, pinText, transitionDigest, trustUpdateDigest } from '../src/federation/trust.ts'
import { rebootstrappedState } from '../src/federation/state.ts'
import { witnessSignatureBytes } from '../src/federation/witness.ts'

const REPO_ROOT = resolve(process.cwd())
const DIR = resolve(REPO_ROOT, process.argv[2] ?? '')
if (DIR !== REPO_ROOT && !DIR.startsWith(`${REPO_ROOT}/`)) throw new Error('output directory must stay inside the repository')
const fixturePath = (name) => {
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`invalid fixture name: ${name}`)
  const path = resolve(DIR, `${name}.json`)
  if (dirname(path) !== DIR) throw new Error(`invalid fixture path: ${path}`)
  return path
}
const sha = text => createHash('sha256').update(text).digest('hex')
const keyOf = seedByte => {
  const seed = Buffer.alloc(32)
  for (let index = 0; index < 32; index += 1) seed[index] = (seedByte * 37 + index * 11) & 0xff
  return createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' })
}
const publicOf = key => createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url')
const K1 = keyOf(1), K2 = keyOf(2), K3 = keyOf(3)
const KEYS = { 'k-2026-a': { privateKey: K1, publicKey: publicOf(K1) }, 'k-2027-b': { privateKey: K2, publicKey: publicOf(K2) },
  'k-2028-c': { privateKey: K3, publicKey: publicOf(K3) } }
const INSTANCE = 'ci-trust-lifecycle'
const SCOPE = { include: ['agent-federation/blind-lab'], exclude: [] }
const documents = {}
const write = (name, value) => {
  const text = typeof value === 'string' ? value : canonicalJson(value)
  documents[name] = sha(text)
  writeFileSync(fixturePath(name), `${text}\n`)
  return text
}
// the digest and binding functions canonicalize by sorting their argument, so every one is given a detached copy
const written = value => { const copy = JSON.parse(JSON.stringify(value)); return JSON.parse(canonicalJson(copy)) }
const sign = (body, key) => ({ ...body, signature: signBytes(null, canonicalJson(body), key).toString('base64url') })

// ---- announcements ---------------------------------------------------------------------------------------------------------
const announcement = (keyId, generation, issuedAt, expiresAt, service = '0.3.0-rc.4') => {
  const body = { schemaVersion: 1, instanceId: INSTANCE, issuedAt, expiresAt, generation, keyId,
    scope: { mode: 'repository', repositories: SCOPE }, service: { kind: 'dsh-superagent', version: service } }
  return sign(body, KEYS[keyId].privateKey)
}
const A1 = announcement('k-2026-a', 1, '2026-12-24T00:00:00.000Z', '2026-12-25T00:00:00.000Z')
const A1H = announcement('k-2026-a', 1, '2026-12-24T06:00:00.000Z', '2026-12-25T00:00:00.000Z')
const A2 = announcement('k-2026-a', 2, '2026-12-24T01:00:00.000Z', '2026-12-25T00:00:00.000Z', '0.3.0-rc.5')
const A2H = announcement('k-2026-a', 2, '2026-12-24T06:00:00.000Z', '2026-12-25T00:00:00.000Z', '0.3.0-rc.5')
// A-3 is K2's first content, kept across S-A3's open window
const A3 = announcement('k-2027-b', 3, '2026-12-24T06:10:00.000Z', '2026-12-25T06:10:00.000Z', '0.3.0-rc.6')
const A3H = announcement('k-2027-b', 3, '2026-12-24T09:00:00.000Z', '2026-12-25T09:00:00.000Z', '0.3.0-rc.6')
// A-4 is the revision that closes T-1: it keeps the accepted generation and carries the next service version, which the binding names
const A4 = announcement('k-2027-b', 3, '2026-12-24T09:30:00.000Z', '2026-12-25T09:30:00.000Z', '0.3.0-rc.6')
const A5 = announcement('k-2026-a', 5, '2026-12-24T09:30:00.000Z', '2026-12-25T09:30:00.000Z', '0.3.0-rc.8')
// A-6 closes T-2, which promotes K3 over A-3's content at epoch 3, and carries the next service version
const A6 = announcement('k-2028-c', 4, '2026-12-24T10:00:00.000Z', '2026-12-25T10:00:00.000Z', '0.3.0-rc.7')
const A7 = announcement('k-2028-c', 7, '2026-12-24T10:30:00.000Z', '2026-12-25T10:30:00.000Z', '0.3.0-rc.10')
const A2LATE = announcement('k-2026-a', 2, '2026-12-24T20:00:00.000Z', '2026-12-25T00:00:00.000Z', '0.3.0-rc.5')
write('A-1', A1); write('A-1h', A1H); write('A-2', A2); write('A-2h', A2H); write('A-3', A3); write('A-3h', A3H)
write('A-4', A4); write('A-5', A5); write('A-6', A6); write('A-7', A7); write('A-2-late', A2LATE)

// ---- trust updates ---------------------------------------------------------------------------------------------------------
const update = (publishedAt, keys, revoked, key) => sign({ kind: 'trust-update', instanceId: INSTANCE, publishedAt, keys, revoked }, key)
const keyA = { keyId: 'k-2026-a', publicKey: KEYS['k-2026-a'].publicKey, from: '2026-12-01T00:00:00.000Z', until: '2026-12-27T00:00:00.000Z' }
const keyB = { keyId: 'k-2027-b', publicKey: KEYS['k-2027-b'].publicKey, from: '2026-12-24T05:00:00.000Z', until: null }
const keyC = { keyId: 'k-2028-c', publicKey: KEYS['k-2028-c'].publicKey, from: '2026-12-24T07:00:00.000Z', until: null }
const U1 = update('2026-12-24T04:00:00.000Z', [keyA, keyB], [], K1)
const U2 = update('2026-12-24T05:30:00.000Z', [keyA, keyB], [{ keyId: 'k-2026-a', effectiveAt: '2026-12-27T00:00:00.000Z', reason: 'retired' }], K2)
// C arrives and B is retired where C takes over, in one update: the overlap a rotation is allowed, bounded and already closed
const U3 = update('2026-12-24T09:30:00.000Z', [keyA, keyB, keyC],
  [{ keyId: 'k-2027-b', effectiveAt: '2026-12-26T09:40:00.000Z', reason: 'rotation', supersededBy: 'k-2028-c' }], K2)
write('U-1', U1); write('U-2', U2); write('U-3', U3)

// ---- transitions -----------------------------------------------------------------------------------------------------------
const content1 = written(announcementContent(JSON.parse(JSON.stringify(A1))))
const content2 = written(announcementContent(JSON.parse(JSON.stringify(A2))))
const content3 = written(announcementContent(JSON.parse(JSON.stringify(A3))))
// the content a rotation binds: T-1 replaces A-2's content at epoch 2, so its binding is that content minus the service declaration
const boundA2 = written(boundContent(content2))
const boundA3 = written(boundContent(content3))
const transition = (from, next, epochKey, key, issuedAt = '2026-12-24T06:00:00.000Z', expiresAt = '2026-12-25T06:00:00.000Z') =>
  sign({ schemaVersion: 1, kind: 'trust-transition', instanceId: INSTANCE, issuedAt, expiresAt, transition: { from, next, epochKey } }, key)
const T1 = transition({ keyId: 'k-2026-a', generation: 2, contentDigest: announcementContentDigest(written(A2)) },
  { keyId: 'k-2027-b', generation: 3, contentDigest: null }, announcementEpochKey(boundA2, 2), K1)
const T2 = transition({ keyId: 'k-2027-b', generation: 3, contentDigest: announcementContentDigest(written(A3)) },
  { keyId: 'k-2028-c', generation: 4, contentDigest: null }, announcementEpochKey(boundA3, 3), K2, '2026-12-24T09:40:00.000Z', '2026-12-25T09:40:00.000Z')
write('T-1', T1); write('T-2', T2)

// ---- pins ------------------------------------------------------------------------------------------------------------------
// P-1: the bootstrap pin, K1 only.
// P-2: accepting U-1 added K2. No revocation: an overlapping pair only grows, and K2 then has to be retired where a successor starts.
// P-3: accepting U-2 retired K1 at 2026-12-27, at the instant its pin records.
// P-4: accepting U-3 added K3 and retired K2 where K3's transition T-2 promotes it; P-5 is a different pin at P-4's version, sharing its chain.
const P1 = { kind: 'federation-pin', schemaVersion: 1, instanceId: INSTANCE, scope: SCOPE, version: 1, updatedAt: '2026-12-01T00:00:00.000Z',
  keys: [{ ...keyA, acceptedAt: '2026-12-01T00:00:00.000Z' }], revoked: [], previous: null, source: null, history: [] }
const P2 = { kind: 'federation-pin', schemaVersion: 1, instanceId: INSTANCE, scope: SCOPE, version: 2, updatedAt: '2026-12-24T05:10:00.000Z',
  keys: [{ ...keyA, acceptedAt: '2026-12-01T00:00:00.000Z' }, { ...keyB, acceptedAt: '2026-12-24T05:10:00.000Z' }], revoked: [],
  previous: { version: 1, digest: pinDigest(P1) }, source: { trustUpdate: trustUpdateDigest(U1) },
  history: [{ version: 1, digest: pinDigest(P1), updatedAt: P1.updatedAt, previousDigest: null }] }
const P3 = { kind: 'federation-pin', schemaVersion: 1, instanceId: INSTANCE, scope: SCOPE, version: 3, updatedAt: '2026-12-24T06:50:00.000Z',
  keys: [{ ...keyA, acceptedAt: '2026-12-01T00:00:00.000Z' }, { ...keyB, acceptedAt: '2026-12-24T05:10:00.000Z' }],
  revoked: [{ keyId: 'k-2026-a', effectiveAt: '2026-12-27T00:00:00.000Z', reason: 'retired' }],
  previous: { version: 2, digest: pinDigest(P2) }, source: { trustUpdate: trustUpdateDigest(U2) },
  history: [{ version: 1, digest: pinDigest(P1), updatedAt: P1.updatedAt, previousDigest: null },
    { version: 2, digest: pinDigest(P2), updatedAt: P2.updatedAt, previousDigest: pinDigest(P1) }] }
// the two revocations P-4 records: A's retirement, as P-3 recorded it, and B's, where C takes over. A fresh list each time, sorted the way readPin
// reads it (ascending keyId), because pinDigest canonicalizes the pin it is given and would otherwise reorder a shared array.
const rotationRevocations = () => [
  { keyId: 'k-2026-a', effectiveAt: '2026-12-27T00:00:00.000Z', reason: 'retired' },
  { keyId: 'k-2027-b', effectiveAt: '2026-12-26T09:40:00.000Z', reason: 'rotation', supersededBy: 'k-2028-c' },
].sort((left, right) => (left.keyId < right.keyId ? -1 : left.keyId > right.keyId ? 1 : 0))
const chainToP3 = [...P3.history, { version: 3, digest: pinDigest(JSON.parse(JSON.stringify(P3))), updatedAt: P3.updatedAt,
  previousDigest: pinDigest(P2) }]
const P4 = { kind: 'federation-pin', schemaVersion: 1, instanceId: INSTANCE, scope: SCOPE, version: 4, updatedAt: '2026-12-24T07:10:00.000Z',
  keys: [{ ...keyA, acceptedAt: '2026-12-01T00:00:00.000Z' }, { ...keyB, acceptedAt: '2026-12-24T05:10:00.000Z' },
    { ...keyC, acceptedAt: '2026-12-24T09:40:00.000Z' }],
  revoked: rotationRevocations(), previous: { version: 3, digest: pinDigest(JSON.parse(JSON.stringify(P3))) },
  source: { trustUpdate: trustUpdateDigest(U2) }, history: chainToP3 }
const P5 = { kind: 'federation-pin', schemaVersion: 1, instanceId: INSTANCE, scope: SCOPE, version: 4, updatedAt: '2026-12-24T07:20:00.000Z',
  keys: [{ ...keyA, acceptedAt: '2026-12-01T00:00:00.000Z' }, { ...keyB, acceptedAt: '2026-12-24T05:10:00.000Z' },
    { ...keyC, acceptedAt: '2026-12-24T07:10:00.000Z' }],
  revoked: rotationRevocations(), previous: { version: 3, digest: pinDigest(JSON.parse(JSON.stringify(P3))) },
  source: { trustUpdate: trustUpdateDigest(U2) }, history: chainToP3 }
for (const [name, pin] of Object.entries({ 'P-1': P1, 'P-2': P2, 'P-3': P3, 'P-4': P4, 'P-5': P5 })) write(name, pinText(JSON.parse(JSON.stringify(pin))))

// ---- the rotation root ------------------------------------------------------------------------------------------------------
// The replacement installs a successor C and retires B where C starts, and two keys of the accepted pin witness it: the bootstrap A, and the second
// key the operator pinned at bootstrap, B. The two witnesses are distinct keys, and no family overlaps another immediately.
const A0 = { keyId: 'k-2026-a', publicKey: KEYS['k-2026-a'].publicKey, from: '2026-12-20T00:00:00.000Z', until: '2026-12-26T09:40:00.000Z' }
const B0 = { keyId: 'k-2027-b', publicKey: KEYS['k-2027-b'].publicKey, from: '2026-12-24T05:00:00.000Z', until: '2026-12-26T09:40:00.000Z' }
const C0 = { keyId: 'k-2028-c', publicKey: KEYS['k-2028-c'].publicKey, from: '2026-12-26T09:40:00.000Z', until: null }
const R1 = { kind: 'federation-pin', schemaVersion: 1, instanceId: INSTANCE, scope: SCOPE, version: 1, updatedAt: '2026-12-22T00:00:00.000Z',
  keys: [{ ...A0, acceptedAt: '2026-12-20T00:00:00.000Z' }, { ...B0, acceptedAt: '2026-12-24T05:00:00.000Z' }], revoked: [], previous: null, source: null,
  history: [] }
const ROOT = { kind: 'federation-pin', schemaVersion: 1, instanceId: INSTANCE, scope: SCOPE, version: 2, updatedAt: '2026-12-24T05:10:00.000Z',
  keys: [{ ...A0, acceptedAt: '2026-12-20T00:00:00.000Z' }, { ...B0, acceptedAt: '2026-12-24T05:00:00.000Z' }, { ...C0, acceptedAt: '2026-12-26T09:40:00.000Z' }],
  revoked: [{ keyId: 'k-2027-b', effectiveAt: '2026-12-26T09:40:00.000Z', reason: 'rotation', supersededBy: 'k-2028-c' }],
  previous: { version: 1, digest: pinDigest(R1) }, source: { trustUpdate: trustUpdateDigest(U1) },
  history: [{ version: 1, digest: pinDigest(R1), updatedAt: R1.updatedAt, previousDigest: null }] }
write('R-1', pinText(JSON.parse(JSON.stringify(R1))))
const rootValue = JSON.parse(pinText(JSON.parse(JSON.stringify(ROOT))))
const W = (witnessKeys, witnessedAt, overrides = {}) => {
  const bare = JSON.parse(JSON.stringify({ kind: 'federation-pin-witness', pin: rootValue, pinDigest: pinDigest(rootValue), witnesses: [], ...overrides }))
  // what a witness signs is { kind, pin, pinDigest, witnessedAt }: the statements are not part of the bytes, so nobody signs over signatures
  const payload = { kind: bare.kind, pin: bare.pin, pinDigest: bare.pinDigest }
  bare.witnesses = witnessKeys.map(keyId => ({ keyId, witnessedAt,
    signature: signBytes(null, witnessSignatureBytes(payload, witnessedAt), KEYS[keyId].privateKey).toString('base64url') }))
  return bare
}
write('W-1', W(['k-2026-a', 'k-2027-b'], '2026-12-24T05:20:00.000Z'))
// a statement older than the 24 h policy window, correctly signed
write('W-OLD', W(['k-2026-a', 'k-2027-b'], '2026-12-23T04:00:00.000Z'))
// a statement dated after the verification instant
write('W-FUTURE', W(['k-2026-a', 'k-2027-b'], '2026-12-24T07:00:00.000Z'))
// one witness key twice
write('W-DUP', W(['k-2026-a', 'k-2026-a'], '2026-12-24T05:20:00.000Z'))
// a key the accepted pin does not hold
const OUTSIDER = JSON.parse(pinText(JSON.parse(JSON.stringify(ROOT))))
OUTSIDER.keys = [OUTSIDER.keys[0], OUTSIDER.keys[2]]
OUTSIDER.revoked = []
write('W-OUTSIDER', W(['k-2026-a', 'k-2028-c'], '2026-12-24T05:20:00.000Z', { pin: OUTSIDER, pinDigest: pinDigest(OUTSIDER) }))
// one witness signs a different replacement than the one delivered
const OTHER = JSON.parse(pinText(JSON.parse(JSON.stringify(ROOT))))
OTHER.keys[2].until = '2026-12-30T00:00:00.000Z'
const swapped = W(['k-2026-a', 'k-2027-b'], '2026-12-24T05:20:00.000Z')
swapped.witnesses[1].signature = signBytes(null, witnessSignatureBytes({ pin: OTHER, pinDigest: pinDigest(OTHER) }, '2026-12-24T05:20:00.000Z'),
  KEYS['k-2027-b'].privateKey).toString('base64url')
write('W-SWAPPED', swapped)
// the artifact names another digest than the replacement it carries
write('W-MISMATCH', { ...W(['k-2026-a', 'k-2027-b'], '2026-12-24T05:20:00.000Z'), pinDigest: 'f'.repeat(64) })
// the replacement revokes one of its own witnesses, effectively at the verification instant
const REVOKING = JSON.parse(pinText(JSON.parse(JSON.stringify(ROOT))))
REVOKING.revoked = [{ keyId: 'k-2026-a', effectiveAt: '2026-12-24T05:16:00.000Z', reason: 'other' }, ...REVOKING.revoked]
write('W-REVOKING', W(['k-2026-a', 'k-2027-b'], '2026-12-24T05:20:00.000Z', { pin: REVOKING, pinDigest: pinDigest(REVOKING) }))
// an escaped duplicate member name in the artifact's own object: one member name, written twice under two spellings of the same escape
const escaped = (text, member) => {
  const at = text.indexOf(`"${member}":`)
  const value = text.slice(at + member.length + 3, text.indexOf(',', at))
  const escapedName = `"${member.slice(0, -1)}\\u00${member.charCodeAt(member.length - 1).toString(16)}"`
  return text.slice(0, at) + `${escapedName}:` + value + ',' + text.slice(at)
}
write('W-21', escaped(canonicalJson(W(['k-2026-a', 'k-2027-b'], '2026-12-24T05:20:00.000Z')), 'pinDigest'))
// an escaped duplicate member name inside the replacement pin
write('W-DUP-PIN', canonicalJson(W(['k-2026-a', 'k-2027-b'], '2026-12-24T05:20:00.000Z')).replace('"instanceId":"ci-trust-lifecycle",', '"instanceId":"ci-trust-lifecycle","inst\\u0061nceId":"ci-trust-lifecycle",'))
// a replacement whose retained history does not close: pins refuse it before a witness is read
const BROKEN = JSON.parse(pinText(JSON.parse(JSON.stringify(ROOT))))
BROKEN.history = [BROKEN.history[0], { ...BROKEN.history[0], version: 2, digest: pinDigest(ROOT) }]
write('W-NOHISTORY', W(['k-2026-a', 'k-2027-b'], '2026-12-24T05:20:00.000Z', { pin: BROKEN, pinDigest: pinDigest(BROKEN) }))
// a replacement with an unknown member in the pin: the pin's strict schema refuses it
const EXTRA = JSON.parse(pinText(JSON.parse(JSON.stringify(ROOT))))
EXTRA.rebootstrap = true
write('W-EXTRA', W(['k-2026-a', 'k-2027-b'], '2026-12-24T05:20:00.000Z', { pin: EXTRA, pinDigest: pinDigest(EXTRA) }))

// ---- states ----------------------------------------------------------------------------------------------------------------
const state = (name, instance) => write(name, { kind: 'federation-state', schemaVersion: 1, updatedAt: '2026-12-24T01:00:00.000Z',
  instances: { [INSTANCE]: instance } })
const record = (announcementDoc, keyId, generation, epoch, extra = {}) => ({ generation,
  contentDigest: announcementContentDigest(written(announcementDoc)), keyId, epoch, acceptedAt: '2026-12-24T01:00:00.000Z',
  closedAt: '2026-12-24T01:00:00.000Z', ...extra })
state('S-A1', { pinVersion: 1, lastAccepted: record(A1, 'k-2026-a', 1, 1), content: content1, seenStatements: [] })
state('S-A2', { pinVersion: 1, lastAccepted: record(A2, 'k-2026-a', 2, 1), content: content2, seenStatements: [] })
// T-1 opened a window over A-2 at epoch 2 at 06:00, still open
state('S-WINDOW', { pinVersion: 2, lastAccepted: { generation: 2, contentDigest: announcementContentDigest(written(A2)), keyId: 'k-2026-a', epoch: 1,
  epochKey: announcementEpochKey(boundA2, 2), nextKeyId: 'k-2027-b', transition: transitionDigest(T1), acceptedAt: '2026-12-24T01:00:00.000Z',
  windowOpenedAt: '2026-12-24T06:00:00.000Z' }, content: content2, seenStatements: [] })
// T-2 opened over A-3 at epoch 3 at 09:40 and is still open
state('S-A3', { pinVersion: 2, lastAccepted: { generation: 3, contentDigest: announcementContentDigest(written(A3)), keyId: 'k-2027-b', epoch: 2,
  epochKey: announcementEpochKey(boundA3, 3), nextKeyId: 'k-2028-c', transition: transitionDigest(T2),
  acceptedAt: '2026-12-24T06:10:00.000Z', windowOpenedAt: '2026-12-24T09:40:00.000Z' }, content: content3, seenStatements: [] })
// the store was written against a pin that has moved from version 1 to 2
state('S-OLD', { pinVersion: 1, lastAccepted: record(A1, 'k-2026-a', 1, 1), content: content1, seenStatements: [] })
// a rebootstrap admitted A-1 at 01:00
write('S-REBOOT', { kind: 'federation-state', schemaVersion: 1, updatedAt: '2026-12-24T01:00:00.000Z', instances: { [INSTANCE]:
  rebootstrappedState({ operator: 'operator@example', generation: 1, contentDigest: announcementContentDigest(written(A1)), keyId: 'k-2026-a', epoch: 1,
    at: Date.parse('2026-12-24T01:00:00.000Z'), pinVersion: 1, content: content1 }) } })

writeFileSync(fixturePath('KEYS'), `${JSON.stringify({ instanceId: INSTANCE, scope: SCOPE,
  keys: Object.fromEntries(Object.entries(KEYS).map(([keyId, key]) => [keyId, key.publicKey])) }, null, 2)}\n`)
writeFileSync(fixturePath('FIXTURES'), `${JSON.stringify({ digestAlgorithm: 'SHA-256(JCS(document))', documents }, null, 2)}\n`)
console.log(`fixtures: ${Object.keys(documents).length}`)
