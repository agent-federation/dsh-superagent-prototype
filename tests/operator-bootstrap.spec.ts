/**
 * The deployment-provisioned bootstrap credential (C-3a.2): a fresh instance whose deployment setting names one operator can
 * obtain its first credential from that setting, uses it to issue its own short-lived credentials, and never lets the service
 * credential mutate; an instance without the setting has no operator at all (`docs/010-management-api.md`).
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { bootstrapGrant } from '../src/deployment.ts'
import { ManagementPrincipals, MUTATION_SCOPES, READ_SCOPES, type ManagementScope } from '../src/app/token.ts'
import { startRuntime } from './fixtures/host.ts'
import { tempRoot } from './fixtures/tmp.ts'

const OPERATOR_CLAIM = { 'x-orchestrator-principal': 'operator' }
const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
/** A deployment-owned credential file holding `secret`, readable only by this user. */
function credentialFile(secret: string, mode = 0o600): string {
  const directory = tempRoot('dsh-bootstrap-')
  directories.push(directory)
  const path = join(directory, 'bootstrap')
  writeFileSync(path, `${secret}\n`, { mode })
  chmodSync(path, mode)
  return path
}
/** A canonical 32-byte secret in base64url: the form a deployment writes into the bootstrap credential file. */
const SECRET = 'CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk'

it('reads the bootstrap credential with the private-file discipline the service token has', () => {
  const file = credentialFile(SECRET)
  // The grant names the file it was read from, which is what the startup line tells the operator to open; never its secret.
  expect(bootstrapGrant({ operator: 'zaebee', scopes: ['credentials:write', 'inspection:read'], credentialFile: file }))
    .toEqual({ operator: 'zaebee', scopes: ['credentials:write', 'inspection:read'], credential: `management-bootstrap-${SECRET}`,
      credentialFile: file })
  // No setting at all provisions nothing, which is an instance with no operator rather than an error.
  expect(bootstrapGrant({ operator: '', scopes: [], credentialFile: '' }))
    .toEqual({ operator: '', scopes: [], credential: '', credentialFile: '' })
  // An incomplete setting fails rather than silently running unadministered.
  expect(() => bootstrapGrant({ operator: 'zaebee', scopes: [], credentialFile: credentialFile(SECRET) })).toThrow(/at least one scope/)
  expect(() => bootstrapGrant({ operator: 'zaebee', scopes: [...READ_SCOPES], credentialFile: '' })).toThrow(/credentialFile is required/)
  expect(() => bootstrapGrant({ operator: '', scopes: [...READ_SCOPES], credentialFile: credentialFile(SECRET) })).toThrow(/operator is required/)
  // The file must be private, a regular file, and hold exactly the secret.
  expect(() => bootstrapGrant({ operator: 'zaebee', scopes: [...READ_SCOPES], credentialFile: credentialFile(SECRET, 0o644) }))
    .toThrow(/0600/)
  expect(() => bootstrapGrant({ operator: 'zaebee', scopes: [...READ_SCOPES], credentialFile: credentialFile('too-short') })).toThrow(/malformed/)
  // A 43-character secret that is not canonical base64url would never authenticate, so the file is refused at startup.
  expect(() => bootstrapGrant({ operator: 'zaebee', scopes: [...READ_SCOPES], credentialFile: credentialFile('B'.repeat(43)) }))
    .toThrow(/canonical base64url/)
})

it('admits the adopted bootstrap credential as an operator with its scopes and lifetime', () => {
  const principals = new ManagementPrincipals(() => 1_000_000)
  const grant = { operatorId: 'zaebee', scopes: [...READ_SCOPES, 'credentials:write'] as ManagementScope[],
    credential: `management-bootstrap-${SECRET}` }
  expect(principals.adopt(grant)).toBe(grant.credential)
  expect(principals.operator(grant.credential)).toEqual({ operatorId: 'zaebee', credentialId: 'bootstrap-zaebee',
    scopes: [...READ_SCOPES, 'credentials:write'] })
  // It is bounded like any other credential: admitted until its expiry instant, refused from it.
  const bounded = new ManagementPrincipals()
  expect(bounded.adopt({ ...grant, expiresAt: 5_000 }, 1_000)).toBe(grant.credential)
  expect(bounded.operator(grant.credential, 4_999)).toBeDefined()
  expect(bounded.operator(grant.credential, 5_000)).toBeUndefined()
  expect(principals.revoke('bootstrap-zaebee', { operatorId: 'zaebee', credentialId: 'bootstrap-zaebee' })).toMatchObject({ state: 'revoked' })
  expect(principals.operator(grant.credential)).toBeUndefined()
  // A malformed or non-canonical bootstrap credential fails startup instead of being adopted, as the classifier would refuse it.
  expect(() => principals.adopt({ ...grant, credential: 'management-bootstrap-short' })).toThrow(/management-bootstrap-/)
  expect(() => principals.adopt({ ...grant, credential: `management-bootstrap-${'B'.repeat(43)}` })).toThrow(/management-bootstrap-/)
})

/** A fresh instance with the deployment setting obtains an operator credential from it, and its service token stays read-only. */
it('lets a fresh instance obtain its first operator credential from the deployment setting', async () => {
  const bootstrap = `management-bootstrap-${SECRET}`
  const host = await startRuntime(undefined, undefined, { bootstrap: { operator: 'zaebee',
    scopes: [...READ_SCOPES, ...MUTATION_SCOPES], credential: bootstrap, credentialFile: '/srv/state/bootstrap-credential' } })
  try {
    // The bootstrap credential reads, and issues the operator's own short-lived credential for itself.
    const issued = await host.api('POST', 'operator/credentials',
      { operator_id: 'zaebee', credential_id: 'session-1', scopes: ['inspection:read', 'credentials:write'], ttl_ms: 60_000 }, bootstrap)
    expect(issued.status).toBe(200)
    // The short-lived credential works: it rotates itself into the next one, which needs credentials:write.
    const short = issued.body.credential as string
    expect((await host.api('POST', 'operator/credentials/session-1/rotate',
      { operator_id: 'zaebee', credential_id: 'session-2', scopes: ['inspection:read', 'credentials:write'] }, short)).status).toBe(200)
    // The bootstrap credential ends the short-lived one it can still see, and can itself be revoked once it is no longer needed.
    expect((await host.api('POST', 'operator/credentials/session-2/revoke', undefined, bootstrap)).status).toBe(200)
    expect((await host.api('POST', 'operator/credentials/bootstrap-zaebee/revoke', undefined, bootstrap)).status).toBe(200)
    expect(host.runtime.principals.operator(bootstrap)).toBeUndefined()
    // The instance token is the read-only service principal: it reads, and a mutation presented with it is refused for want
    // of an operator credential, exactly as before the bootstrap existed.
    const service = `management-token-${readFileSync(join(host.directory, 'management-token'), 'utf8')}`
    // The service token is presented without an operator claim, as the panel and the launcher present it.
    expect((await host.api('GET', 'state', undefined, service, false)).status).toBe(200)
    expect(await host.api('POST', 'executor/pause', { paused: true }, service, false)).toMatchObject({ status: 403,
      body: { code: 'operatorRequired' } })
    // Claiming to be an operator while presenting the instance token is refused as an unusable credential.
    expect((await host.api('POST', 'executor/pause', { paused: true }, service)).status).toBe(401)
    // The adoption is one record by the deployment, carrying the credential's digest so the trail distinguishes it.
    const adoption = host.runtime.audit.list().find(record => record.actor === 'deployment')!
    expect(adoption).toMatchObject({ action: 'credential.issue', target: { kind: 'credential', id: 'bootstrap-zaebee' }, result: 'applied' })
    expect(adoption.newDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(adoption)).not.toContain(bootstrap)
  } finally {
    await host.stop()
  }
})

/** Without the setting the runtime provisions no operator: the lifecycle is closed until the deployment does. */
it('has no operator when the deployment provisions no bootstrap credential', async () => {
  const host = await startRuntime(undefined, undefined, { bootstrap: { operator: '', scopes: [], credential: '', credentialFile: '' } })
  try {
    // The runtime provisions no operator: what the fixture itself issues stands alone, and no 'zaebee' exists.
    expect(host.runtime.principals.list().some(status => status.operatorId === 'zaebee')).toBe(false)
    // A credential shaped like a bootstrap one is not admitted, and no route issues an operator.
    const answer = await host.api('GET', 'state', undefined, `management-bootstrap-${SECRET}`)
    expect(answer.status).toBe(401)
  } finally {
    await host.stop()
  }
})
