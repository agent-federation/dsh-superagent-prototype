/**
 * Writes a built package as the directory tree of RFC 4.2 (`#216`): `assurance-package.json` at the root and every declared
 * payload at its declared path. Nothing here decides anything — the manifest is already built and its digests already taken —
 * so a writer that fails leaves a partial tree the caller can inspect rather than a tree that claims to be more than it is.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MANIFEST_FILE } from './format.ts'
import type { BuiltPackage } from './types.ts'

/** Writes one package under `parent`, in a directory named by the first 32 hex digits of its identity, and returns that path. */
export function writePackage(built: BuiltPackage, parent: string): string {
  const directory = join(parent, built.packageIdentity.slice('sha256:'.length, 'sha256:'.length + 32))
  mkdirSync(directory, { recursive: true, mode: 0o700 }) // NOSONAR(S8707): operator work directory + digest-derived child.
  writeFileSync(join(directory, MANIFEST_FILE), built.manifestBytes, { mode: 0o600 }) // NOSONAR(S8707): fixed manifest name under that child.
  for (const file of built.files) {
    const target = join(directory, ...file.path.split('/'))
    mkdirSync(join(target, '..'), { recursive: true, mode: 0o700 })
    writeFileSync(target, file.bytes, { mode: 0o600 })
  }
  return directory
}
