/**
 * The prompt baseline a pack pins, and whether this installation can verify it (#147 Slice A contract v2.2, § Baseline; OD-4).
 *
 * A pack records the plugin version and one hash per part it overrides, so an operator knows which built-in texts its author read.
 * The baseline is checked before the payload's content is accepted, and a mismatch refuses the pack as `incompatible_baseline`;
 * the check never restamps `base` or rebases an override. The versions and hashes come from this installation itself: the plugin
 * version from its `package.json`, and each part's hash from the built-in text `builtInParts()` holds — the same texts
 * `promptParts()` composes, not a copy parsed out of the source.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { builtInParts } from '../app/prompts.ts'

/** The built-in prompt facts a pack's baseline is checked against. */
export interface PromptBaselineFacts {
  /** The plugin version the installation runs. */
  readonly pluginVersion: string
  /** The SHA-256 of one built-in part's text; `undefined` when this installation has no such part. */
  readonly partDigest: (part: string) => string | undefined
}

/** The SHA-256 of a text, as lowercase hex. */
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** The plugin root: the nearest `package.json` named `dsh-superagent` above `from`, in the source tree or in `lib/`. */
export function pluginRoot(from: string = fileURLToPath(import.meta.url)): string {
  let directory = dirname(from)
  for (let depth = 0; depth < 6; depth++) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name?: string }
      if (manifest.name === 'dsh-superagent') return directory
    } catch { /* A directory without a readable package.json is not this package. */ }
    directory = dirname(directory)
  }
  throw new Error('dsh-superagent package root not found')
}

/** The facts this installation supplies: its plugin version, and the hash of each built-in part it holds. */
export function readBaselineFacts(root?: string): PromptBaselineFacts {
  let version = ''
  try { root ??= pluginRoot() } catch { return { pluginVersion: '', partDigest: () => undefined } }
  try { version = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }).version ?? '' }
  catch { /* A package.json this process cannot read leaves the version empty, which no pack's baseline matches. */ }
  return { pluginVersion: version, partDigest: part => {
    const parts = builtInParts()
    return Object.hasOwn(parts, part) ? sha256(parts[part as keyof typeof parts].text) : undefined
  } }
}
