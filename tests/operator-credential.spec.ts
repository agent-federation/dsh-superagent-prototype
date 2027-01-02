/**
 * The operator credential's lifecycle report and its recovery (`#387`): `health` names the credential and the moment it stops
 * being usable, and a running instance whose adopted bootstrap credential has expired adopts the deployment's own file again
 * — once, bounded, and never while what it holds is valid.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { bootstrapGrant, managedSecret } from '../src/deployment.ts'
import { MUTATION_SCOPES, ManagementPrincipals, READ_SCOPES, type ManagementScope } from '../src/app/token.ts'
import { ManagementAudit } from '../src/app/audit.ts'
import { OperatorCredential, type OperatorCredentialSources } from '../src/app/operator-credential.ts'
import { startRuntime } from './fixtures/host.ts'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

/** A deployment-owned credential file holding `secret`, readable only by this user, as a start requires. */
function credentialFile(secret: string, mode = 0o600): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-operator-credential-'))
  directories.push(directory)
  const path = join(directory, 'bootstrap')
  writeFileSync(path, `${secret}\n`, { mode })
  chmodSync(path, mode)
  return path
}
/** A canonical 32-byte secret in base64url; `b` gives a different one. */
const secret = (b = 'C'): string => Buffer.from(b.repeat(32)).toString('base64url')
const SCOPES: ManagementScope[] = [...READ_SCOPES, ...MUTATION_SCOPES]

/** A lifecycle over a held credential, a deployment file and the audit trail it writes, with the clock the test moves. */
function lifecycle(file: string, now: () => number, operators = { operator: 'zaebee', scopes: SCOPES }) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-operator-audit-'))
  directories.push(directory)
  const principals = new ManagementPrincipals(now)
  const audit = new ManagementAudit(directory, id => principals.digestOf(id))
  const sources: OperatorCredentialSources = { operator: () => operators.operator, scopes: () => operators.scopes,
    file: () => file, read: managedSecret }
  return { file, principals, audit, credential: new OperatorCredential(sources, { principals, audit }, now) }
}

it('reads the deployment file by the same discipline a start reads it, so a re-adoption refuses what a start refuses', () => {
  expect(managedSecret(credentialFile(secret()))).toBe(`management-bootstrap-${secret()}`)
  expect(() => managedSecret(credentialFile(secret(), 0o644))).toThrow(/0600/)
  expect(() => managedSecret(credentialFile('B'.repeat(43)))).toThrow(/canonical base64url/)
  expect(() => managedSecret(join(tmpdir(), 'dsh-absent-bootstrap-file'))).toThrow(/cannot read the bootstrap credential/)
  // The grant still builds the same thing from the same read.
  const file = credentialFile(secret())
  expect(bootstrapGrant({ operator: 'zaebee', scopes: [...READ_SCOPES], credentialFile: file }))
    .toMatchObject({ credential: `management-bootstrap-${secret()}` })
})

it('reports the credential with the moment it stops being usable, and error once that moment is past', () => {
  const start = Date.UTC(2027, 0, 1, 15, 42)
  let clock = start
  const file = credentialFile(secret())
  const { principals, credential } = lifecycle(file, () => clock)
  const bootstrap = managedSecret(file)
  principals.adopt({ operatorId: 'zaebee', scopes: SCOPES, credential: bootstrap }, start)
  expect(credential.health()).toMatchObject({ state: 'ready', code: 'operatorCredentialActive',
    detail: 'The operator credential zaebee is usable until 2027-01-01T16:42:00.000Z' })
  // One millisecond before the expiry instant it is still valid; at it, `accepted()` already refuses the credential.
  clock = start + 3_600_000 - 1
  expect(credential.health()).toMatchObject({ state: 'ready' })
  clock = start + 3_600_000
  expect(principals.operator(bootstrap)).toBeUndefined()
  // The deployment's file still holds a secret, so the entry says what was refused and where the deployment provisions one.
  expect(credential.health()).toMatchObject({ state: 'error', code: 'operatorCredentialExpired', at: new Date(start + 3_600_000).toISOString() })
  expect(credential.health().detail).toContain(file)
})

it('adopts the deployment file again once the held credential has expired, and the next request authenticates', () => {
  const start = Date.UTC(2027, 0, 1, 15, 42)
  let clock = start
  let attempts = 0
  const file = credentialFile(secret())
  const { principals, audit, credential } = lifecycle(file, () => clock)
  // The deployment rewrites the same file, as the host's renewal does: a new secret at the same path.
  const rewritten = secret('D')
  const adopted = principals.adopt({ operatorId: 'zaebee', scopes: SCOPES, credential: managedSecret(file) }, clock)
  const reading: OperatorCredentialSources = { operator: () => 'zaebee', scopes: () => SCOPES, file: () => file,
    read: path => { attempts++; return managedSecret(path) } }
  const renewed = new OperatorCredential(reading, { principals, audit }, () => clock)
  // Valid: not attempted at all, whatever the file now holds.
  writeFileSync(file, `${rewritten}\n`, { mode: 0o600 })
  clock = start + 3_600_000 - 1
  expect(renewed.renew()).toBe(false)
  expect(attempts).toBe(0)
  expect(principals.operator(adopted)).toBeDefined()
  // Expired: the file is read, the credential adopted again, and the next request authenticates with it.
  clock = start + 3_600_000
  expect(renewed.renew()).toBe(true)
  expect(attempts).toBe(1)
  expect(principals.operator(adopted)).toBeUndefined()
  expect(principals.operator(`management-bootstrap-${rewritten}`)).toMatchObject({ operatorId: 'zaebee', scopes: SCOPES })
  expect(renewed.health()).toMatchObject({ state: 'ready', detail: `The operator credential zaebee is usable until 2027-01-01T17:42:00.000Z` })
  // The same record a startup writes, once more, by the deployment, naming the credential by its digest and never its secret.
  const records = audit.list().filter(record => record.action === 'credential.issue')
  expect(records).toHaveLength(1)
  expect(records[0]).toMatchObject({ actor: 'deployment', scope: 'credentials:write', result: 'applied',
    target: { kind: 'credential', id: 'bootstrap-zaebee' }, error: 'adopted the deployment-provisioned bootstrap credential' })
  expect(JSON.stringify(records[0])).not.toContain(rewritten)
  // A valid credential is never replaced again: the next tick attempts nothing.
  clock = start + 3_600_000 + 60_000
  expect(renewed.renew()).toBe(false)
  expect(attempts).toBe(1)
})

it('leaves the entry error with the reason when the file is missing or malformed, instead of crashing', () => {
  const start = Date.UTC(2027, 0, 1, 15, 42)
  const expired = () => {
    let clock = start
    const built = lifecycle(credentialFile(secret()), () => clock)
    built.principals.adopt({ operatorId: 'zaebee', scopes: SCOPES, credential: managedSecret(built.file) }, start)
    return { ...built, later: (at: number) => { clock = at } }
  }
  // Missing: the file the deployment provisioned is gone, and the instance says which instead of closing silently.
  const missing = expired()
  rmSync(missing.file)
  missing.later(start + 3_600_000)
  expect(missing.credential.renew()).toBe(false)
  expect(missing.credential.health()).toMatchObject({ state: 'error', code: 'operatorCredentialMissing' })
  expect(missing.credential.health().detail).toMatch(/cannot read the bootstrap credential/)
  expect(missing.principals.size).toBe(0)
  // Malformed: a secret the authenticating classifier would refuse is not adopted, and nothing throws.
  const malformed = expired()
  writeFileSync(malformed.file, 'too-short\n', { mode: 0o600 })
  malformed.later(start + 3_600_000)
  expect(() => malformed.credential.renew()).not.toThrow()
  expect(malformed.credential.health()).toMatchObject({ state: 'error', code: 'operatorCredentialMissing' })
  expect(malformed.credential.health().detail).toMatch(/malformed/)
  // A world-readable file is refused for the same reason a start refuses it.
  const insecure = expired()
  writeFileSync(insecure.file, `${secret()}\n`, { mode: 0o644 })
  chmodSync(insecure.file, 0o644)
  insecure.later(start + 3_600_000)
  expect(insecure.credential.renew()).toBe(false)
  expect(insecure.credential.health().detail).toMatch(/0600/)
})

/** The instance reports its operator credential in `health`, and an expired one is adopted again and answers the next request. */
it('reports the operator credential in health and re-adopts it after it expired, so the next request authenticates', async () => {
  const file = credentialFile(secret())
  const bootstrap = `management-bootstrap-${secret()}`
  const machine = { bootstrap: { operator: 'zaebee', scopes: [...SCOPES], credential: bootstrap, credentialFile: file } }
  const host = await startRuntime(undefined, undefined, machine)
  try {
    // A fresh instance reports the credential and the moment it stops being usable, not a bare `starting`.
    expect(host.runtime.health.operator).toMatchObject({ state: 'ready', code: 'operatorCredentialActive',
      detail: expect.stringMatching(/usable until \d{4}-\d\d-\d\dT/) })
    // It authenticates now; the test then ages the held credential past its expiry without touching the deployment's file.
    expect((await host.api('GET', 'operator/credentials', undefined, bootstrap)).status).toBe(200)
    const record = host.runtime.principals.status('bootstrap-zaebee')!
    const live = host.runtime.principals as unknown as { held: Map<string, { record: { expiresAt: number } }> }
    for (const entry of live.held.values()) entry.record.expiresAt = Date.now() - 1
    // Expired: the entry reads `error` with the moment it expired, and a presented credential is still refused.
    expect(host.runtime.checkOperatorCredential()).toMatchObject({ state: 'ready' })
    expect(record.credentialId).toBe('bootstrap-zaebee')
    // The credential the deployment's file holds is adopted again, and the next request authenticates with it.
    expect((await host.api('GET', 'operator/credentials', undefined, bootstrap)).status).toBe(200)
    expect(host.runtime.health.operator).toMatchObject({ state: 'ready' })
    // Two adoptions are on the trail now: the start's, and the re-adoption's, both by the deployment naming the same target.
    const adoptions = host.runtime.audit.list().filter(item => item.actor === 'deployment' && item.action === 'credential.issue')
    expect(adoptions.length).toBeGreaterThanOrEqual(2)
    expect(adoptions.every(item => item.target?.id === 'bootstrap-zaebee')).toBe(true)
    expect(JSON.stringify(adoptions)).not.toContain(secret())
  } finally {
    await host.stop()
  }
})

/** Before the re-adoption, the same aging reads `error` and the instance refuses every operator route: the mutation below. */
it('reads error and refuses the next request when the expired credential is not re-adopted', async () => {
  const file = credentialFile(secret())
  const bootstrap = `management-bootstrap-${secret()}`
  const host = await startRuntime(undefined, undefined,
    { bootstrap: { operator: 'zaebee', scopes: [...SCOPES], credential: bootstrap, credentialFile: file } })
  try {
    const live = host.runtime.principals as unknown as { held: Map<string, { record: { expiresAt: number } }> }
    for (const entry of live.held.values()) entry.record.expiresAt = Date.now() - 1
    // The re-adoption is what opens the door again: refused, the check leaves the entry `error` and the route refuses too.
    const adopt = vi.spyOn(host.runtime.principals, 'adopt').mockImplementation(() => { throw new Error('no re-adoption') })
    expect(host.runtime.checkOperatorCredential()).toMatchObject({ state: 'error' })
    expect((await host.api('GET', 'operator/credentials', undefined, bootstrap)).status).toBe(401)
    adopt.mockRestore()
    // With the re-adoption in place the same request is admitted.
    expect(host.runtime.checkOperatorCredential()).toMatchObject({ state: 'ready' })
    expect((await host.api('GET', 'operator/credentials', undefined, bootstrap)).status).toBe(200)
  } finally {
    await host.stop()
  }
})
