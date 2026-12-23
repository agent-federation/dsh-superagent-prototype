/**
 * The code-level operator credential lifecycle and its attributable audit: identity, scopes, a bounded TTL and revocation
 * enforced on every request; issue, rotate and revoke taking effect without a restart; and one audit record per lifecycle
 * change and per operator mutation with the actor, scope, target, digests and result (`docs/010-management-api.md`).
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { MANAGEMENT_AUDIT_FILE, ManagementAudit, OperatorLifecycle } from '../src/app/audit.ts'
import { DEFAULT_OPERATOR_TTL_MS, MAX_OPERATOR_TTL_MS, CredentialError, ManagementPrincipals, READ_SCOPES, MUTATION_SCOPES,
  type ManagementScope } from '../src/app/token.ts'

const ISSUER = { operatorId: 'zaebee', credentialId: 'issuer-1' }
const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function temporary(): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-lifecycle-'))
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
const issue = (lifecycle: OperatorLifecycle, credentialId: string, scopes: ManagementScope[] = [...MUTATION_SCOPES], ttl_ms?: number, target = 'operator-a') =>
  lifecycle.issue(ISSUER, { target, credentialId, scopes, ...ttl_ms === undefined ? {} : { expiresAt: 1_000_000 + ttl_ms } })

it('admits an active credential only within its scopes and until its expiry, then fails closed', () => {
  const { clock, principals, lifecycle } = setup()
  const issued = issue(lifecycle, 'c1', ['tickets:write'], 60_000)
  expect(issued.status).toMatchObject({ credentialId: 'c1', operatorId: 'operator-a', scopes: ['tickets:write'],
    issuedAt: 1_000_000, expiresAt: 1_060_000, state: 'active' })
  expect(principals.operator(issued.credential)).toEqual({ operatorId: 'operator-a', credentialId: 'c1', scopes: ['tickets:write'] })
  // The expiry instant is the first refused moment; one millisecond before it the credential is still admitted.
  clock.now = 1_059_999
  expect(principals.operator(issued.credential)).toBeDefined()
  clock.now = 1_060_000
  expect(principals.operator(issued.credential)).toBeUndefined()
  expect(principals.status('c1')?.state).toBe('expired')
})

it('bounds every credential with an explicit lifetime: default, maximum, non-positive refused', () => {
  const { principals, lifecycle } = setup()
  const defaulted = lifecycle.issue(ISSUER, { target: 'operator-a', credentialId: 'd1', scopes: READ_SCOPES })
  expect(defaulted.status.expiresAt).toBe(1_000_000 + DEFAULT_OPERATOR_TTL_MS)
  const longest = issue(lifecycle, 'd2', [...READ_SCOPES], MAX_OPERATOR_TTL_MS)
  expect(longest.status.expiresAt).toBe(1_000_000 + MAX_OPERATOR_TTL_MS)
  expect(() => issue(lifecycle, 'd3', [...READ_SCOPES], MAX_OPERATOR_TTL_MS + 1)).toThrow(/at most/)
  expect(() => issue(lifecycle, 'd4', [...READ_SCOPES], 0)).toThrow(/expire in the future/)
  // A grant the deployment issue itself takes the default lifetime too; nothing is issued without one.
  expect(principals.status(principals.issueOperator({ operatorId: 'fixture', scopes: READ_SCOPES }))?.state).toBe('active')
})

it('refuses an unknown, repeated or empty scope set and a malformed name or id', () => {
  const { lifecycle } = setup()
  const admit = (scopes: string[]) => () => lifecycle.issue(ISSUER, { target: 'operator-a', credentialId: 'x', scopes: scopes as ManagementScope[] })
  expect(admit([])).toThrow(/at least one scope/)
  expect(admit(['nonsense:write'])).toThrow(/Unknown management scope/)
  expect(admit(['tickets:write', 'tickets:write'])).toThrow(/must not repeat/)
  expect(() => lifecycle.issue(ISSUER, { target: 'bad name!', credentialId: 'x', scopes: READ_SCOPES })).toThrow(CredentialError)
  expect(() => lifecycle.issue(ISSUER, { target: 'operator-a', credentialId: 'bad id!', scopes: READ_SCOPES })).toThrow(CredentialError)
  // A second credential may not take an id another one already holds.
  lifecycle.issue(ISSUER, { target: 'operator-a', credentialId: 'taken', scopes: READ_SCOPES })
  expect(() => lifecycle.issue(ISSUER, { target: 'operator-b', credentialId: 'taken', scopes: READ_SCOPES })).toThrow(/already exists/)
})

it('revokes without a restart: the credential fails closed on the next request and its record says who ended it', () => {
  const { principals, lifecycle } = setup()
  const issued = issue(lifecycle, 'c1')
  expect(principals.operator(issued.credential)).toBeDefined()
  const revoked = lifecycle.revoke(ISSUER, issued.credential)
  expect(revoked.status).toMatchObject({ credentialId: 'c1', state: 'revoked' })
  expect(principals.operator(issued.credential)).toBeUndefined()
  expect(principals.status('c1')).toMatchObject({ credentialId: 'c1', state: 'revoked' })
  // Revoking again, or revoking an expired credential, changes nothing and is refused rather than recorded twice.
  expect(() => lifecycle.revoke(ISSUER, issued.credential)).toThrow(/not active/)
  expect(() => lifecycle.revoke(ISSUER, 'c-does-not-exist')).toThrow(/not active/)
  // Where a deployment revokes by id, the id is the target; the secret still stops working.
  const byId = issue(lifecycle, 'c2')
  lifecycle.revoke(ISSUER, 'c2')
  expect(principals.operator(byId.credential)).toBeUndefined()
})

it('rotates without a restart: the old secret stops and the new one works, keeping the operator and superseding the id', () => {
  const { principals, lifecycle } = setup()
  const first = issue(lifecycle, 'c1', ['tickets:write', 'prompts:write'])
  const rotated = lifecycle.rotate(ISSUER, first.credential, { target: 'operator-a', credentialId: 'c2', scopes: ['tickets:write'], expiresAt: 1_500_000 })
  expect(rotated.credential).not.toBe(first.credential)
  expect(rotated.previous).toMatchObject({ credentialId: 'c1', state: 'rotated' })
  expect(rotated.status).toMatchObject({ credentialId: 'c2', supersedes: 'c1', scopes: ['tickets:write'], state: 'active' })
  expect(principals.operator(first.credential)).toBeUndefined()
  expect(principals.operator(rotated.credential)).toEqual({ operatorId: 'operator-a', credentialId: 'c2', scopes: ['tickets:write'] })
  // A rotated credential is not rotated again, and a replacement may not take an existing id.
  expect(() => lifecycle.rotate(ISSUER, first.credential, { target: 'operator-a', credentialId: 'c3', scopes: READ_SCOPES })).toThrow(/not active/)
  expect(() => lifecycle.rotate(ISSUER, rotated.credential, { target: 'operator-a', credentialId: 'c1', scopes: READ_SCOPES })).toThrow(/already exists/)
})

it('never admits the service credential or a malformed one as an operator, and forgets every credential on dispose', () => {
  const { principals, lifecycle } = setup()
  const issued = issue(lifecycle, 'c1')
  const service = 'management-token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
  expect(principals.operator(service)).toBeUndefined()
  expect(principals.operator('management-operator-short')).toBeUndefined()
  expect(principals.operator(issued.credential.replace('management-operator-', 'management-token-'))).toBeUndefined()
  expect(principals.size).toBe(1)
  principals.dispose()
  expect(principals.operator(issued.credential)).toBeUndefined()
  expect(principals.size).toBe(0)
  expect(principals.list()).toEqual([])
})

it('records one attributable audit record per lifecycle change, naming the caller rather than the credential owner', () => {
  const { principals, audit, lifecycle } = setup()
  // A different operator rotates another operator's credential: the record names the caller, the target and both digests.
  const issued = issue(lifecycle, 'c1', [...READ_SCOPES], undefined, 'owner-b')
  expect(issued.audit).toMatchObject({ seq: 1, action: 'credential.issue', actor: 'zaebee', scope: 'credentials:write',
    target: { kind: 'credential', id: 'c1' }, result: 'applied', via: { credentialId: 'issuer-1' } })
  expect(issued.audit.newDigest).toMatch(/^[0-9a-f]{64}$/)
  // The record names no secret: neither the whole credential nor its 43-character secret appears in it.
  expect(JSON.stringify(issued.audit)).not.toContain(issued.credential)
  expect(JSON.stringify(issued.audit)).not.toContain(issued.credential.split('-').at(-1)!)
  const rotated = lifecycle.rotate(ISSUER, issued.credential, { target: 'owner-b', credentialId: 'c2', scopes: [...READ_SCOPES] })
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
  expect(refusal.error).toBe('The credential to revoke is not active')
  expect(audit.list().map(record => record.seq)).toEqual([5, 4, 3, 2, 1])
})
it('appends one JSON Lines record per action in the state directory, private and without secrets', () => {
  const directory = temporary()
  const { lifecycle } = setup(directory)
  const issued = issue(lifecycle, 'c1')
  lifecycle.revoke(ISSUER, issued.credential)
  const path = join(directory, MANAGEMENT_AUDIT_FILE)
  const lines = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>)
  expect(lines.map(line => line.action)).toEqual(['credential.issue', 'credential.revoke'])
  expect(lines[0]).toMatchObject({ seq: 1, actor: 'zaebee', target: { kind: 'credential', id: 'c1' } })
  expect((statSync(path).mode & 0o777).toString(8)).toBe('600')
  // The trail names the caller by credential id and digest, and contains neither its secret nor the new credential's.
  expect(readFileSync(path, 'utf8')).not.toContain(issued.credential)
  expect(lines[0]!.via).toMatchObject({ credentialId: 'issuer-1' })
  expect((lines[0]!.via as { credential: string }).credential).toMatch(/^[0-9a-f]{64}$/)
})

it('appends to the trail of a restarted instance and reports an unwritable directory instead of failing the action', () => {
  const directory = temporary()
  setup(directory).lifecycle.issue(ISSUER, { target: 'operator-a', credentialId: 'c1', scopes: [...READ_SCOPES] })
  // A second instance in the same state directory appends to the same trail, so the record outlives the first.
  const reopened = setup(directory)
  reopened.lifecycle.issue(ISSUER, { target: 'operator-a', credentialId: 'c2', scopes: [...READ_SCOPES] })
  expect(reopened.audit.problem).toBeUndefined()
  const lines = readFileSync(join(directory, MANAGEMENT_AUDIT_FILE), 'utf8').trim().split(/\r?\n/)
  expect(lines.map(line => (JSON.parse(line) as { target: { id: string } }).target.id)).toEqual(['c1', 'c2'])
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
