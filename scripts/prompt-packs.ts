#!/usr/bin/env node
/**
 * Read-only prompt-pack surfaces for an operator (#147 Slice A; #148): `list`, `inspect` and `verify`.
 *
 * Reads a pack registry checkout — `packs/<role>/<name>/<version>/{manifest.json,payload.json}` — and prints JSON. It opens no
 * other path, holds no lock and writes nothing: there is no install, apply, rollback, remove or pin here, and it reaches no
 * management route, main-Session tool or prompt revision. Exit status is 0 when every requested pack verifies, 1 when one is
 * refused, and 2 when the command itself is wrong.
 *
 *   node scripts/prompt-packs.ts list --registry <dir> [--json]
 *   node scripts/prompt-packs.ts inspect <role/name/version> --registry <dir>
 *   node scripts/prompt-packs.ts verify <role/name/version> --registry <dir>
 *
 * A `verify` answer is clean only when nothing failed and nothing was left unchecked; a baseline this installation cannot read
 * (an installation built into `lib/` with no `src/` checkout) is reported there, never counted as a pass.
 */
import { parseArgs } from 'node:util'
import { inspectPack, listPacks, verifyPack } from '../src/packs/index.ts'

const USAGE = `usage: prompt-packs.ts <list|inspect|verify> [role/name/version] --registry <dir>`

/** Runs one read-only surface and prints its JSON answer. */
function main(argv: readonly string[]): number {
  let values: { registry?: string }
  let positionals: string[]
  try {
    ({ values, positionals } = parseArgs({ args: [...argv], allowPositionals: true,
      options: { registry: { type: 'string', short: 'r' } } }))
  } catch { process.stderr.write(`${USAGE}\n`); return 2 }
  const [command, entry, ...rest] = positionals
  const registry = values.registry
  if (!registry || rest.length > 0) { process.stderr.write(`${USAGE}\n`); return 2 }
  switch (command) {
    case 'list': {
      if (entry !== undefined) { process.stderr.write(`${USAGE}\n`); return 2 }
      const listing = listPacks(registry)
      process.stdout.write(`${JSON.stringify(listing, null, 2)}\n`)
      return listing.packs.every(pack => pack.ok) ? 0 : 1
    }
    case 'inspect': {
      if (!entry) { process.stderr.write(`${USAGE}\n`); return 2 }
      const inspection = inspectPack(registry, entry)
      process.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`)
      return inspection.ok ? 0 : 1
    }
    case 'verify': {
      if (!entry) { process.stderr.write(`${USAGE}\n`); return 2 }
      const verification = verifyPack(registry, entry)
      process.stdout.write(`${JSON.stringify(verification, null, 2)}\n`)
      return verification.ok ? 0 : 1
    }
    default: process.stderr.write(`${USAGE}\n`); return 2
  }
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) process.exitCode = main(process.argv.slice(2))
export { main }
