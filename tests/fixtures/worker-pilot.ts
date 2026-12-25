/**
 * #242: the pilot worker pack at `packs/worker/worker-pilot/0.1.0`, built from this installation's own built-in worker texts.
 *
 * The pack is a fixture the repository commits, not an installable artifact: it is what the read-only `verify` surface runs in CI
 * so the validator is exercised on the artifact shape a pack registry will hold, and not only on packs a test builds in memory.
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The repository root, the registry the pilot pack is filed under. */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
/** The pilot's registry entry, the `role/name/version` the CLI takes. */
export const PILOT_ENTRY = 'worker/worker-pilot/0.1.0'
/** The worker parts the pilot carries: exactly the role allow-list's worker parts, no more. */
export const PILOT_PARTS = ['runtime/handoff/worker', 'runtime/work', 'runtime/worker'] as const
/** The directory the pilot pack is filed in. */
export const PILOT_DIRECTORY = join(ROOT, 'packs', 'worker', 'worker-pilot', '0.1.0')

/** The pack's two files as the registry holds them: `manifest.json` and `payload.json`. */
export function pilotFiles(directory: string = PILOT_DIRECTORY): { 'manifest.json': string; 'payload.json': string } {
  return { 'manifest.json': readFileSync(join(directory, 'manifest.json'), 'utf8'), 'payload.json': readFileSync(join(directory, 'payload.json'), 'utf8') }
}
