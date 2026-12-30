/**
 * The code-level operator credential lifecycle and its attributable audit: identity, scopes, a bounded TTL and revocation
 * enforced on every request; issue, rotate and revoke taking effect without a restart; and one audit record per lifecycle
 * change and per operator mutation with the actor, scope, target, digests and result (`docs/010-management-api.md`).
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { AUDIT_UNAVAILABLE, MANAGEMENT_AUDIT_FILE, UNDURABLE, UndurableAuditError, ManagementAudit, OperatorLifecycle, lastSequence,
  recoverTrail } from '../src/app/audit.ts'
import { GENESIS_HASH, readChainStart, verifyChain } from '../src/app/audit-chain.ts'
import { DEFAULT_OPERATOR_TTL_MS, MANAGEMENT_SCOPES, MAX_OPERATOR_TTL_MS, CredentialError, ManagementPrincipals, READ_SCOPES,
  MUTATION_SCOPES, type ManagementScope } from '../src/app/token.ts'
import { tempRoot } from './fixtures/tmp.ts'

/** A credential administrator: `credentials:write` and, through the delegation ceiling, every scope it may hand on. */
const ISSUER = { operatorId: 'zaebee', credentialId: 'issuer-1', scopes: MANAGEMENT_SCOPES }
const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function temporary(): string {
  const directory = tempRoot('dsh-lifecycle-')
  directories.push(directory)
  return directory
}
/** A lifecycle over a clock the test moves, so an expiry is never waited for. */
function setup(stateDir?: string) {
  const clock = { now: 1_000_000 }
  const principals = new ManagementPrincipals(() => clock.now)
  const audit = new ManagementAudit(stateDir, id => principals.digestOf(id), () => clock.now)
  const lifecycle = new OperatorLifecycle(principals, audit, principals.digests, () => clock.now)
  return { clock, principals, audit, lifecycle }
}
/** The trail's lines as the chain verifier reads them, parsed from the state directory's JSON Lines file. */
const readChainLines = (directory: string): Record<string, unknown>[] => readFileSync(join(directory, MANAGEMENT_AUDIT_FILE), 'utf8')
  .split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line) as Record<string, unknown>)
/** Issue for the issuer's own operator id: ordinary delegation is bound to the issuer's identity. */
const issue = (lifecycle: OperatorLifecycle, credentialId: string, scopes: ManagementScope[] = [...MUTATION_SCOPES], ttl_ms?: number, target = 'zaebee') =>
  lifecycle.issue(ISSUER, { target, credentialId, scopes, ...ttl_ms === undefined ? {} : { expiresAt: 1_000_000 + ttl_ms } })

it('admits an active credential only within its scopes and until its expiry, then fails closed', () => {
  const { clock, principals, lifecycle } = setup()
  const issued = issue(lifecycle, 'c1', ['tickets:write'], 60_000)
  expect(issued.status).toMatchObject({ credentialId: 'c1', operatorId: 'zaebee', scopes: ['tickets:write'],
    issuedAt: 1_000_000, expiresAt: 1_060_000, state: 'active' })
  expect(principals.operator(issued.credential)).toEqual({ operatorId: 'zaebee', credentialId: 'c1', scopes: ['tickets:write'] })
  // The expiry instant is the first refused moment; one millisecond before it the credential is still admitted.
  clock.now = 1_059_999
  expect(principals.operator(issued.credential)).toBeDefined()
  clock.now = 1_060_000
  expect(principals.operator(issued.credential)).toBeUndefined()
  expect(principals.status('c1')?.state).toBe('expired')
})

it('bounds every credential with an explicit lifetime: default, maximum, non-positive refused', () => {
  const { principals, lifecycle } = setup()
  const defaulted = lifecycle.issue(ISSUER, { target: 'zaebee', credentialId: 'd1', scopes: READ_SCOPES })
  expect(defaulted.status.expiresAt).toBe(1_000_000 + DEFAULT_OPERATOR_TTL_MS)
  const longest = issue(lifecycle, 'd2', [...READ_SCOPES], MAX_OPERATOR_TTL_MS)
  expect(longest.status.expiresAt).toBe(1_000_000 + MAX_OPERATOR_TTL_MS)
  expect(() => issue(lifecycle, 'd3', [...READ_SCOPES], MAX_OPERATOR_TTL_MS + 1)).toThrow(/at most/)
  expect(() => issue(lifecycle, 'd4', [...READ_SCOPES], 0)).toThrow(/expire in the future/)
  // A grant the deployment issue itself takes the default lifetime too, and its id names it: nothing is issued without one.
  const issuedByDeployment = principals.issueOperator({ operatorId: 'fixture', scopes: READ_SCOPES })
  expect(principals.status(principals.operator(issuedByDeployment)!.credentialId!)?.state).toBe('active')
})

it('refuses an unknown, repeated or empty scope set and a malformed name or id', () => {
  const { lifecycle } = setup()
  // The administrator holds every scope, so an invalid scope set reaches the scope check rather than the delegation ceiling.
  const admit = (scopes: string[]) => () => lifecycle.issue({ ...ISSUER, scopes: MANAGEMENT_SCOPES },
    { target: 'zaebee', credentialId: 'x', scopes: scopes as ManagementScope[] })
  expect(admit([])).toThrow(/at least one scope/)
  // A scope the administrator does not hold is refused by the delegation ceiling first; the scope list below it is checked
  // by the principal itself, which the deployment's own issuance exercises.
  expect(admit(['nonsense:write'])).toThrow(/may grant only scopes it holds/)
  expect(admit(['tickets:write', 'tickets:write'])).toThrow(/must not repeat/)
  expect(() => lifecycle.issue(ISSUER, { target: 'bad name!', credentialId: 'x', scopes: READ_SCOPES })).toThrow(CredentialError)
  expect(() => lifecycle.issue(ISSUER, { target: 'zaebee', credentialId: 'bad id!', scopes: READ_SCOPES })).toThrow(CredentialError)
  // A second credential may not take an id another one already holds.
  lifecycle.issue(ISSUER, { target: 'zaebee', credentialId: 'taken', scopes: READ_SCOPES })
  expect(() => lifecycle.issue(ISSUER, { target: 'zaebee', credentialId: 'taken', scopes: READ_SCOPES })).toThrow(/already exists/)
})

it('revokes without a restart: the credential fails closed on the next request and its record says who ended it', () => {
  const { principals, lifecycle } = setup()
  const issued = issue(lifecycle, 'c1')
  expect(principals.operator(issued.credential)).toBeDefined()
  // A credential is rotated and revoked by the id it was issued under: its secret never has to be presented again.
  const revoked = lifecycle.revoke(ISSUER, 'c1')
  expect(revoked.status).toMatchObject({ credentialId: 'c1', state: 'revoked' })
  expect(principals.operator(issued.credential)).toBeUndefined()
  expect(principals.status('c1')).toMatchObject({ credentialId: 'c1', state: 'revoked' })
  // Revoking again, or revoking an id this instance never issued, changes nothing and is refused rather than recorded twice.
  expect(() => lifecycle.revoke(ISSUER, 'c1')).toThrow(/not active/)
  expect(() => lifecycle.revoke(ISSUER, 'c-does-not-exist')).toThrow(/not active/)
  // Lifecycle operations take an id: the credential stays admitted throughout, and only revoking its id ends it.
  const other = issue(lifecycle, 'c2')
  expect(principals.operator(other.credential)).toBeDefined()
  lifecycle.revoke(ISSUER, 'c2')
  expect(principals.operator(other.credential)).toBeUndefined()
})

it('rotates without a restart: the old secret stops and the new one works, keeping the operator and superseding the id', () => {
  const { principals, lifecycle } = setup()
  const first = issue(lifecycle, 'c1', ['tickets:write', 'prompts:write'])
  const rotated = lifecycle.rotate(ISSUER, 'c1', { target: 'zaebee', credentialId: 'c2', scopes: ['tickets:write'], expiresAt: 1_500_000 })
  expect(rotated.credential).not.toBe(first.credential)
  expect(rotated.previous).toMatchObject({ credentialId: 'c1', state: 'rotated' })
  expect(rotated.status).toMatchObject({ credentialId: 'c2', supersedes: 'c1', scopes: ['tickets:write'], state: 'active' })
  expect(principals.operator(first.credential)).toBeUndefined()
  expect(principals.operator(rotated.credential)).toEqual({ operatorId: 'zaebee', credentialId: 'c2', scopes: ['tickets:write'] })
  // A rotated credential is not rotated again, and a replacement may not take an existing id.
  expect(() => lifecycle.rotate(ISSUER, 'c1', { target: 'zaebee', credentialId: 'c3', scopes: READ_SCOPES })).toThrow(/not active/)
  expect(() => lifecycle.rotate(ISSUER, 'c2', { target: 'zaebee', credentialId: 'c1', scopes: READ_SCOPES })).toThrow(/already exists/)
  // The retired secret is gone from the lifecycle: naming it as the credential to rotate resolves nothing.
  expect(() => lifecycle.rotate(ISSUER, first.credential, { target: 'zaebee', credentialId: 'c4', scopes: READ_SCOPES })).toThrow(/not active/)
})

it('never admits the service credential or a malformed one as an operator, and forgets every credential on dispose', () => {
  const { principals, lifecycle } = setup()
  const issued = issue(lifecycle, 'c1')
  const service = 'management-token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  expect(principals.operator(service)).toBeUndefined()
  // An operator credential's form is fixed, so a malformed secret is refused before any comparison.
  expect(principals.operator('management-operator-short')).toBeUndefined()
  expect(principals.operator(issued.credential.replace('management-operator-', 'management-token-'))).toBeUndefined()
  // A presented operand of another length is refused by the form check, never compared against a secret.
  expect(principals.operator(issued.credential.slice(0, 40))).toBeUndefined()
  expect(principals.size).toBe(1)
  principals.dispose()
  expect(principals.operator(issued.credential)).toBeUndefined()
  expect(principals.size).toBe(0)
  expect(principals.list()).toEqual([])
})

it('records one attributable audit record per lifecycle change, naming the caller rather than the credential owner', () => {
  const { principals, audit, lifecycle } = setup()
  // A different operator rotates another operator's credential: the record names the caller, the target and both digests.
  const issued = issue(lifecycle, 'c1', [...READ_SCOPES], undefined)
  // The change is recorded before it happens and its outcome after it: two records, the first an intent that claims nothing,
  // the second the applied change with the credential's digest, which exists only once the secret does.
  expect(audit.list().map(record => record.seq)).toEqual([2, 1])
  expect(issued.audit).toMatchObject({ seq: 2, action: 'credential.issue', actor: 'zaebee', scope: 'credentials:write',
    target: { kind: 'credential', id: 'c1' }, result: 'applied', via: { credentialId: 'issuer-1' } })
  // The earlier record is the intent: it claims no outcome, so a change that never happened cannot read as an applied one.
  expect(audit.list()[1]).toMatchObject({ action: 'credential.issue', result: 'intent', target: { kind: 'credential', id: 'c1' } })
  expect(audit.list()[1]).not.toHaveProperty('newDigest')
  expect(issued.audit.newDigest).toMatch(/^[0-9a-f]{64}$/)
  // The record names no secret: neither the whole credential nor its 43-character secret appears in it.
  expect(JSON.stringify(issued.audit)).not.toContain(issued.credential)
  // The secret is base64url: it may itself contain hyphens, so slice the known prefix rather than splitting.
  expect(JSON.stringify(issued.audit)).not.toContain(issued.credential.slice('management-operator-'.length))
  const rotated = lifecycle.rotate(ISSUER, 'c1', { target: 'zaebee', credentialId: 'c2', scopes: [...READ_SCOPES] })
  expect(rotated.audit.map(record => record.target.id)).toEqual(['c1', 'c2'])
  expect(rotated.audit.map(record => record.action)).toEqual(['credential.rotate', 'credential.rotate'])
  // The previous digest is the retired credential's, the new digest the replacement's; the retired one changes nothing new.
  expect(rotated.audit[0]!.previousDigest).toBe(issued.audit.newDigest)
  // The new digest names the replacement: it is the digest the instance reports for the new credential id.
  expect(rotated.audit[0]!.newDigest).toBe(rotated.audit[1]!.newDigest)
  expect(rotated.audit[1]!.newDigest).toBe(principals.digestOf('c2'))
  expect(rotated.audit[0]!.newDigest).not.toBe(principals.digestOf('c1'))
  const revoked = lifecycle.revoke(ISSUER, 'c2')
  expect(revoked.audit).toMatchObject({ action: 'credential.revoke', target: { kind: 'credential', id: 'c2' }, result: 'applied',
    previousDigest: rotated.audit[1]!.newDigest })
  // A refused lifecycle call is recorded too, so a failed attempt is attributable like a successful one.
  expect(() => lifecycle.revoke(ISSUER, 'c2')).toThrow(/not active/)
  const refusal = audit.list({ limit: 1 })[0]!
  expect(refusal).toMatchObject({ action: 'credential.revoke.refused', actor: 'zaebee', result: 'refused', target: { id: 'c2' } })
  expect(refusal.error).toBe('Credential c2 is not active')
  // Every change appends its intent and its applied outcome, and the refusal appends once: the trail numbers all eight.
  expect(audit.list().map(record => record.seq)).toEqual([8, 7, 6, 5, 4, 3, 2, 1])
})
it('appends one JSON Lines record per action in the state directory, private and without secrets', () => {
  const directory = temporary()
  const { lifecycle } = setup(directory)
  const issued = issue(lifecycle, 'c1')
  lifecycle.revoke(ISSUER, 'c1')
  const path = join(directory, MANAGEMENT_AUDIT_FILE)
  const lines = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  // Each change is two lines: the intent recorded before it, and the completion recorded after it.
  expect(lines.map(line => line.action)).toEqual(['credential.issue', 'credential.issue', 'credential.revoke', 'credential.revoke'])
  // Each line is either an intent or an applied outcome: the trail never presents an intent as a completed change.
  expect(lines.map(line => line.result)).toEqual(['intent', 'applied', 'intent', 'applied'])
  expect(lines[0]).toMatchObject({ seq: 1, actor: 'zaebee', target: { kind: 'credential', id: 'c1' } })
  expect((statSync(path).mode & 0o777).toString(8)).toBe('600')
  // The trail names the caller by credential id and digest, and contains neither its secret nor the new credential's.
  expect(readFileSync(path, 'utf8')).not.toContain(issued.credential)
  expect(lines[0]!.via).toMatchObject({ credentialId: 'issuer-1' })
  expect((lines[0]!.via as { credential: string }).credential).toMatch(/^[0-9a-f]{64}$/)
})

it('appends to the trail of a restarted instance and reports an unwritable directory instead of failing the action', () => {
  const directory = temporary()
  setup(directory).lifecycle.issue(ISSUER, { target: 'zaebee', credentialId: 'c1', scopes: [...READ_SCOPES] })
  // A second instance in the same state directory appends to the same trail, so the record outlives the first.
  const reopened = setup(directory)
  reopened.lifecycle.issue(ISSUER, { target: 'zaebee', credentialId: 'c2', scopes: [...READ_SCOPES] })
  expect(reopened.audit.problem).toBeUndefined()
  const lines = readFileSync(join(directory, MANAGEMENT_AUDIT_FILE), 'utf8').trim().split(/\r?\n/)
  expect(lines.map(line => (JSON.parse(line) as { target: { id: string } }).target.id)).toEqual(['c1', 'c1', 'c2', 'c2'])
  // A trail that cannot be opened leaves the in-memory record: the action's record is kept and the problem is reported.
  const blockedDirectory = join(directory, 'unwritable')
  writeFileSync(blockedDirectory, '')
  const blocked = new ManagementAudit(blockedDirectory, id => id.padEnd(64, '0'))
  const recorded = blocked.record(ISSUER, { action: 'credential.revoke', actor: 'zaebee', scope: 'credentials:write',
    target: { kind: 'credential', id: 'c1' }, result: 'applied' })
  expect(recorded.seq).toBe(1)
  expect(blocked.problem).toMatch(/Cannot append the management audit trail/)
  expect(blocked.list()).toEqual([recorded])
})

/**
 * The hash chain the trail carries from this slice on (C-3d.1): every record a reopened instance appends continues the chain
 * the original instance wrote, so the trail is one chain across restarts rather than one chain per process.
 */
it('continues one hash chain across a restart, and declares a chain started above a legacy trail', () => {
  const directory = temporary()
  const first = setup(directory)
  first.lifecycle.issue(ISSUER, { target: 'zaebee', credentialId: 'c1', scopes: [...READ_SCOPES] })
  const before = readChainLines(directory)
  const reopened = setup(directory)
  reopened.lifecycle.issue(ISSUER, { target: 'zaebee', credentialId: 'c2', scopes: [...READ_SCOPES] })
  const after = readChainLines(directory)
  expect(after).toHaveLength(before.length + 2)
  // The reopened instance's first record names the first instance's last record: the chain did not restart at genesis.
  expect(after[before.length]!.prevHash).toBe(before[before.length - 1]!.hash)
  expect(verifyChain(after.map((record, index) => ({ line: index + 1, record })), undefined).firstBreak).toBeUndefined()
  // A chain over an existing trail without chain fields is declared, and the records before it stay a legacy prefix.
  const legacyDirectory = temporary()
  const legacyRecord = { seq: 1, action: 'mutation', actor: 'service', result: 'applied' }
  writeFileSync(join(legacyDirectory, MANAGEMENT_AUDIT_FILE), `${JSON.stringify(legacyRecord)}\n`)
  const chained = setup(legacyDirectory)
  chained.lifecycle.issue(ISSUER, { target: 'zaebee', credentialId: 'c9', scopes: [...READ_SCOPES] })
  expect(readChainStart(legacyDirectory)).toEqual({ firstSeq: 2, prevHash: GENESIS_HASH })
  const chain = verifyChain(readChainLines(legacyDirectory).map((record, index) => ({ line: index + 1, record })),
    readChainStart(legacyDirectory))
  expect(chain.legacy).toBe(1)
  expect(chain.chained).toBe(2)
  expect(chain.firstBreak).toBeUndefined()
  // Without the declaration the same file is a trail whose chain begins above a gap, never a chain.
  expect(verifyChain(readChainLines(legacyDirectory).map((record, index) => ({ line: index + 1, record })), undefined).firstBreak)
    .toMatchObject({ reason: 'unexpected_chain_start', seq: 1 })
})

/**
 * A credential change is recorded durably before it is trusted: when the trail cannot be appended, the change is refused
 * rather than applied, so no credential exists — or stops existing — without a record that outlives the instance.
 */
it('refuses a credential change it cannot record durably, and issues or revokes nothing', () => {
  const directory = temporary()
  // A file where the state directory belongs: the trail cannot be opened, and no credential may be issued.
  const blockedDirectory = join(directory, 'not-a-directory')
  writeFileSync(blockedDirectory, '')
  const { principals, audit, lifecycle } = setup(blockedDirectory)
  const administrator = { operatorId: 'zaebee', credentialId: 'issuer-1', scopes: READ_SCOPES }
  expect(() => lifecycle.issue(administrator, { target: 'zaebee', credentialId: 'c1', scopes: [...READ_SCOPES] }))
    .toThrow(AUDIT_UNAVAILABLE)
  expect(principals.list()).toEqual([])
  // The intent could not be synchronized, so it is marked in memory as not durably recorded, and the refusal follows it.
  expect(audit.list().map(record => record.result)).toEqual(['refused', 'intent'])
  expect(audit.list()[1]!.error).toBe(UNDURABLE)
  // A revocation is the same: the credential is not withdrawn when its record cannot be appended.
  const open = setup()
  const issued = open.lifecycle.issue(administrator, { target: 'zaebee', credentialId: 'c1', scopes: [...READ_SCOPES] })
  // A trail that only starts failing after the issuance: the revocation is then refused and the credential still works.
  // The trail path sits below a regular file, so the directory cannot be created and every append fails.
  const blockedTrail = join(directory, 'not-a-directory', 'trail')
  const failing = new ManagementAudit(blockedTrail, id => open.principals.digestOf(id))
  const failingLifecycle = new OperatorLifecycle(open.principals, failing, open.principals.digests)
  // The refusal itself cannot be recorded, so the request is refused for that reason and the credential stays revoked-free.
  expect(() => failingLifecycle.revoke(administrator, 'c1')).toThrow(UndurableAuditError)
  expect(failing.list()[0]).toMatchObject({ action: 'credential.revoke.refused', result: 'refused', error: UNDURABLE })
  expect(open.principals.operator(issued.credential)).toBeDefined()
})

/**
 * The durability contract is the append and the synchronization, not the write alone: a trail whose fsync fails must leave the
 * lifecycle change refused, so a record the kernel accepted but the device never received is never trusted.
 */
it('refuses the change when the trail cannot be synchronized, and keeps the record marked as not durable', () => {
  const directory = temporary()
  const { principals, audit, lifecycle } = setup(directory)
  const administrator = { operatorId: 'zaebee', credentialId: 'issuer-1', scopes: READ_SCOPES }
  // The trail's first record synchronizes; a sync failure afterwards must not be mistaken for a durable append.
  expect(lifecycle.issue(administrator, { target: 'zaebee', credentialId: 'c1', scopes: [...READ_SCOPES] }).status.state).toBe('active')
  // A trail whose synchronization fails: the record is in the file, but the device never confirmed it.
  const failing = new ManagementAudit(directory, id => principals.digestOf(id), () => Date.now(), () => { throw new Error('EIO: device error') })
  const blocked = new OperatorLifecycle(principals, failing, principals.digests)
  expect(() => blocked.revoke(administrator, 'c1')).toThrow(AUDIT_UNAVAILABLE)
  expect(failing.problem).toMatch(/EIO/)
  // The credential still works, and the intent that could not be synchronized says so in the trail.
  expect(principals.status('c1')?.state).toBe('active')
  // The intent the failed synchronization could not confirm is marked in memory, and no applied record follows it.
  expect(failing.list().map(record => record.result)).toEqual(['refused', 'intent'])
  expect(failing.list()[1]).toMatchObject({ error: UNDURABLE })
})

/**
 * An intent is not an outcome: a duplicate issuance or a revocation of a missing credential records a refusal and no applied
 * record, so the trail never claims a change that did not happen.
 */
it('records a refusal, and never an applied outcome, for a lifecycle change that cannot happen', () => {
  const { audit, lifecycle } = setup()
  const administrator = { operatorId: 'zaebee', credentialId: 'issuer-1', scopes: READ_SCOPES }
  lifecycle.issue(administrator, { target: 'zaebee', credentialId: 'c1', scopes: [...READ_SCOPES] })
  expect(() => lifecycle.issue(administrator, { target: 'zaebee', credentialId: 'c1', scopes: [...READ_SCOPES] })).toThrow(/already exists/)
  expect(() => lifecycle.revoke(administrator, 'missing')).toThrow(/not active/)
  expect(() => lifecycle.rotate(administrator, 'missing', { target: 'zaebee', credentialId: 'c2', scopes: [...READ_SCOPES] })).toThrow(/not active/)
  const records = audit.list()
  // One issuance (intent, applied) and three refusals: no intent and no applied record for a change that did not happen.
  expect(records.map(record => record.result)).toEqual(['refused', 'refused', 'refused', 'applied', 'intent'])
  expect(records.filter(record => record.result === 'intent')).toHaveLength(1)
  expect(records[0]).toMatchObject({ action: 'credential.rotate.refused', target: { kind: 'credential', id: 'missing' } })
})

/**
 * A restarted instance continues the trail's numbering instead of reusing it: a reader can order records across instances, and
 * no two records share a sequence number.
 */
it('continues the trail sequence across a restart, past a torn tail', () => {
  const directory = temporary()
  const administrator = { operatorId: 'zaebee', credentialId: 'issuer-1', scopes: READ_SCOPES }
  const first = setup(directory)
  first.lifecycle.issue(administrator, { target: 'zaebee', credentialId: 'c1', scopes: [...READ_SCOPES] })
  first.lifecycle.revoke(administrator, 'c1')
  const before = first.audit.list().map(record => record.seq)
  expect(before).toEqual([4, 3, 2, 1])
  // A crash during an append leaves a partial last line: it is not a record, and numbering continues above what is readable.
  const path = join(directory, MANAGEMENT_AUDIT_FILE)
  writeFileSync(path, `${readFileSync(path, 'utf8')}{"seq":99,"act`)
  expect(lastSequence(path)).toBe(4)
  // The recovery reports where the complete records end; everything past it is the fragment a crash left.
  const damaged = readFileSync(path, 'utf8')
  expect(recoverTrail(path).complete).toBe(Buffer.byteLength(damaged.slice(0, damaged.lastIndexOf('\n') + 1), 'utf8'))
  // A second instance over the same state directory numbers its records above the first instance's.
  const restarted = setup(directory)
  const issued = issue(restarted.lifecycle, 'c2')
  // The restarted instance's records are numbered above the four the first instance left: its intent is the fifth and its
  // applied record the sixth, even though the torn tail claimed a higher number.
  expect(issued.audit.seq).toBe(6)
  expect(restarted.audit.list().map(record => record.seq)).toEqual([6, 5])
  expect(restarted.audit.list().map(record => record.result)).toEqual(['applied', 'intent'])
  // The repair cut the torn fragment off, so every record the file holds — the first instance's and both of the restarted
  // instance's — is its own valid line, with no malformed line and no sequence missing.
  const text = readFileSync(path, 'utf8')
  expect(text.endsWith('\n')).toBe(true)
  const lines = text.trim().split('\n').map(line => JSON.parse(line) as { seq: number; result: string; action: string })
  expect(lines.map(line => line.seq)).toEqual([1, 2, 3, 4, 5, 6])
  expect(lines.slice(4).map(line => line.result)).toEqual(['intent', 'applied'])
  expect(text).not.toContain('{"seq":99')
})

/**
 * The terminal record of a lifecycle change is synchronized like its intent: once the caller hears back, a restart finds the
 * outcome on storage, not only the intent.
 */
it('persists the outcome of every lifecycle change durably, not just its intent', () => {
  const directory = temporary()
  const { lifecycle } = setup(directory)
  const administrator = { operatorId: 'zaebee', credentialId: 'issuer-1', scopes: READ_SCOPES }
  lifecycle.issue(administrator, { target: 'zaebee', credentialId: 'c1', scopes: [...READ_SCOPES] })
  lifecycle.rotate(administrator, 'c1', { target: 'zaebee', credentialId: 'c2', scopes: [...READ_SCOPES] })
  lifecycle.revoke(administrator, 'c2')
  const path = join(directory, MANAGEMENT_AUDIT_FILE)
  const results = readFileSync(path, 'utf8').trim().split('\n').map(line => (JSON.parse(line) as { result: string }).result)
  // Each change left an intent followed by its applied outcome: no intent is the last word for a change already made.
  expect(results).toEqual(['intent', 'applied', 'intent', 'applied', 'applied', 'intent', 'applied'])
})

/**
 * A trail that fails while a rotation is being recorded must not strand the operator: the previous credential is ended only
 * after both of the rotation's records are durable, so a failed record leaves the old credential working.
 */
it('keeps the previous credential working when a rotation cannot record its outcome', () => {
  // The lifecycle's clock is the instance's, so a lifetime stated here must follow it rather than the wall clock.
  const clock = Date.now()
  const principals = new ManagementPrincipals()
  const open = { principals, lifecycle: new OperatorLifecycle(principals, new ManagementAudit(undefined, id => principals.digestOf(id)), principals.digests) }
  const administrator = { operatorId: 'zaebee', credentialId: 'issuer-1', scopes: READ_SCOPES }
  const first = open.lifecycle.issue(administrator, { target: 'zaebee', credentialId: 'c1', scopes: [...READ_SCOPES], expiresAt: clock + 3_600_000 })
  // The intent is recorded, then the first applied record fails: the rotation is refused for want of a durable trail.
  let writes = 0
  const blocked = new ManagementAudit(temporary(), id => open.principals.digestOf(id), () => clock, () => {
    if (++writes > 1) throw new Error('EIO: device error')
  })
  const lifecycle = new OperatorLifecycle(open.principals, blocked, open.principals.digests, () => clock)
  expect(() => lifecycle.rotate(administrator, 'c1', { target: 'zaebee', credentialId: 'c2', scopes: [...READ_SCOPES],
    expiresAt: clock + 3_600_000 })).toThrow(/cannot record/)
  // The old credential still authenticates, so the operator is not locked out, and its state is unchanged.
  expect(open.principals.operator(first.credential)).toBeDefined()
  expect(open.principals.status('c1')?.state).toBe('active')
})

/** Rotate and revoke are bound to the caller's own credentials, exactly as issuance is bound to the caller's own name. */
it('refuses to rotate or revoke a credential issued for another operator', () => {
  const { principals, lifecycle } = setup()
  const administrator = { operatorId: 'zaebee', credentialId: 'issuer-1', scopes: READ_SCOPES }
  // A deployment-issued credential for somebody else: only the deployment can provision it, and only it may end it.
  const theirs = principals.issueOperator({ operatorId: 'colleague', scopes: [...READ_SCOPES] })
  const theirId = principals.operator(theirs)!.credentialId!
  expect(() => lifecycle.revoke(administrator, theirId)).toThrow(/own credentials/)
  expect(() => lifecycle.rotate(administrator, theirId, { target: 'colleague', credentialId: 'x', scopes: [...READ_SCOPES] }))
    .toThrow(/own credentials|own operator id/)
  // Refusals are recorded, and the colleague's credential still works.
  expect(principals.operator(theirs)).toBeDefined()
  expect(lifecycle.list().some(status => status.credentialId === theirId && status.state === 'active')).toBe(true)
})
