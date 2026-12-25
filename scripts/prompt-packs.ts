#!/usr/bin/env node
/**
 * Read-only prompt-pack surfaces for an operator (#147 Slice A; #148; Slice B B1, #274): `list`, `inspect`, `verify` and
 * `preview`.
 *
 * Reads a pack registry checkout — `packs/<role>/<name>/<version>/{manifest.json,payload.json}` — and prints JSON. It opens no
 * other path but the files it is given, holds no lock and writes nothing: there is no install, apply, rollback, remove or pin
 * here, and it reaches no management route, main-Session tool, prompt revision or settings value. Exit status is 0 when the
 * requested answer is clean, 1 when a pack or a config is refused, and 2 when the command itself is wrong.
 *
 *   node scripts/prompt-packs.ts list --registry <dir>
 *   node scripts/prompt-packs.ts inspect <role/name/version> --registry <dir>
 *   node scripts/prompt-packs.ts verify <role/name/version> --registry <dir>
 *   node scripts/prompt-packs.ts preview <role/name/version> --registry <dir> --config <config.json> --base-revision <n>
 *                                                                     [--current-revision <n>]
 *
 * A `verify` answer is clean only when nothing failed and nothing was left unchecked; a baseline this installation cannot read
 * (an installation built into `lib/` with no `src/` checkout) is reported there, never counted as a pass.
 *
 * `preview` prints what applying the pack to the config would produce (#147 Slice B §3): the scoped result, the parts it changes,
 * removes, overwrites and preserves, and the `resultDigest` the apply step (B2) would compare. It is a prediction and reserves
 * nothing: the revision it names as `expectedRevision` does not exist until an apply writes one. `--current-revision` defaults to
 * `--base-revision`; when the two differ the answer is the `stale_base` refusal, and exit status is 1.
 */
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { PromptConfigSchema, type PromptConfig } from '../src/app/prompts.ts'
import { inspectPack, listPacks, verifyPack } from '../src/packs/index.ts'
import type { ValidatedPack } from '../src/packs/validate.ts'
import { previewPack } from '../src/packs/preview.ts'

const USAGE = `usage: prompt-packs.ts <list|inspect|verify|preview> [role/name/version] --registry <dir>
  preview also takes --config <config.json> and --base-revision <n> [--current-revision <n>]`

/** Why a `preview` could not run at all: a missing or unreadable file, or a config that is not a full `PromptConfig`. */
export class PreviewInputError extends Error {
  constructor(message: string) { super(message); this.name = 'PreviewInputError' }
}

/** A full `PromptConfig` as an operator saved it: the same schema the prompt save path takes, refused rather than defaulted. */
export function readPromptConfig(path: string): PromptConfig {
  let text: string
  try {
    // NOSONAR(S8707): `--config` is the operator's own local file, read and never written by this read-only surface; the path
    // reaches no remote input and no model, exactly as the `--registry` directory the other surfaces read.
    text = readFileSync(path, 'utf8') // NOSONAR(S8707)
  } catch (error) {
    throw new PreviewInputError(`--config ${path} cannot be read: ${error instanceof Error ? error.message : 'unreadable'}`)
  }
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new PreviewInputError(`--config ${path} is not JSON`) }
  const parsed = PromptConfigSchema.safeParse(value)
  if (!parsed.success) throw new PreviewInputError(`--config ${path} is not a full PromptConfig: ${parsed.error.issues[0]?.message ?? 'invalid'}`)
  return parsed.data
}

/** A revision number an operator types: a non-negative integer, and nothing else. */
export function readRevision(text: string, option: string): number {
  if (!/^(0|[1-9]\d{0,14})$/.test(text)) throw new PreviewInputError(`${option} ${JSON.stringify(text)} is not a revision number`)
  return Number(text)
}

/** The answer `preview` prints for a pack and a config, in the shape the contract's output example names. */
export function previewAnswer(registry: string, entry: string, config: PromptConfig, baseRevision: number, currentRevision: number) {
  // NOSONAR(S8707): `--registry` is an operator-selected local directory, read through `inspectPack` and never written.
  const inspection = inspectPack(registry, entry)
  // `inspectPack` answers with the validated pack itself once `ok`, so the preview reads the pack, never a wrapper of it.
  if (!inspection.ok) return { ok: false as const, entry, failures: inspection.failures }
  const pack: ValidatedPack = inspection
  const preview = previewPack(pack, config, baseRevision, currentRevision)
  // A computed preview already carries `ok: true`; a refusal is reported beside the entry and pack identity it refused for.
  return preview.ok ? preview : { ...preview, entry, pack: { role: pack.role, name: pack.name, version: pack.version } }
}

/** Runs one read-only surface and prints its JSON answer. */
function main(argv: readonly string[]): number {
  let values: { registry?: string; config?: string; 'base-revision'?: string; 'current-revision'?: string }
  let positionals: string[]
  try {
    ({ values, positionals } = parseArgs({ args: [...argv], allowPositionals: true,
      options: { registry: { type: 'string', short: 'r' }, config: { type: 'string' },
        'base-revision': { type: 'string' }, 'current-revision': { type: 'string' } } }))
  } catch { process.stderr.write(`${USAGE}\n`); return 2 }
  const [command, entry, ...rest] = positionals
  const preview = command === 'preview'
  // `--config`, `--base-revision` and `--current-revision` belong to `preview` and to nothing else.
  const previewOptions = values.config !== undefined || values['base-revision'] !== undefined || values['current-revision'] !== undefined
  if (rest.length > 0 || (previewOptions && !preview)) { process.stderr.write(`${USAGE}\n`); return 2 }
  switch (command) {
    case 'list': {
      if (entry !== undefined || !values.registry) { process.stderr.write(`${USAGE}\n`); return 2 }
      const listing = listPacks(values.registry)
      process.stdout.write(`${JSON.stringify(listing, null, 2)}\n`)
      return listing.packs.every(pack => pack.ok) ? 0 : 1
    }
    case 'inspect': {
      if (!entry || !values.registry) { process.stderr.write(`${USAGE}\n`); return 2 }
      const inspection = inspectPack(values.registry, entry)
      process.stdout.write(`${JSON.stringify(inspection, null, 2)}\n`)
      return inspection.ok ? 0 : 1
    }
    case 'verify': {
      if (!entry || !values.registry) { process.stderr.write(`${USAGE}\n`); return 2 }
      const verification = verifyPack(values.registry, entry)
      process.stdout.write(`${JSON.stringify(verification, null, 2)}\n`)
      return verification.ok ? 0 : 1
    }
    case 'preview': {
      if (!entry || !values.registry || values.config === undefined || values['base-revision'] === undefined) {
        process.stderr.write(`${USAGE}\n`); return 2
      }
      try {
        const baseRevision = readRevision(values['base-revision'], '--base-revision')
        const currentRevision = values['current-revision'] === undefined ? baseRevision
          : readRevision(values['current-revision'], '--current-revision')
        const answer = previewAnswer(values.registry, entry, readPromptConfig(values.config), baseRevision, currentRevision)
        process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`)
        return answer.ok ? 0 : 1
      } catch (error) {
        // An input the surface cannot read is refused with the reason on stderr; stdout still holds a JSON answer, so a redirected
        // answer file is valid JSON whatever happened. Nothing was previewed and nothing was written.
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
        process.stdout.write(`${JSON.stringify({ ok: false, entry, reason: error instanceof Error ? error.message : 'unreadable' }, null, 2)}\n`)
        return 1
      }
    }
    default: process.stderr.write(`${USAGE}\n`); return 2
  }
}
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) process.exitCode = main(process.argv.slice(2))
export { main }
