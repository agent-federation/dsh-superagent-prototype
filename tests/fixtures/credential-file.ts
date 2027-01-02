/** The deployment-owned credential file a bootstrap setting names, written as a start requires it: `0600`, this user's. */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const directories: string[] = []

/** A deployment-owned credential file holding `secret`, readable only by this user; `cleanupCredentialFiles` removes it. */
export function credentialFile(secret: string, mode = 0o600): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-bootstrap-'))
  directories.push(directory)
  const path = join(directory, 'bootstrap')
  writeFileSync(path, `${secret}\n`, { mode })
  chmodSync(path, mode)
  return path
}

/** Remove every file `credentialFile` wrote, for a spec to call from its own `afterEach`. */
export function cleanupCredentialFiles(): void {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
}
