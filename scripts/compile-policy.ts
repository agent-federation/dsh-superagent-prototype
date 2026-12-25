#!/usr/bin/env node
/**
 * Compiles one Markdown policy document into one canonical **proposal** for `Settings.policy.rules` and writes it to one JSON
 * path (`#237`, `docs/022`). The deterministic compiler lives in `src/policy-compile.ts`; this script is only its file edges.
 *
 *   node scripts/compile-policy.ts --input <policy.md> --output <proposal.json> [--current <rules.json>] [--disable]
 *
 * The proposal is diffed against the rules `--current` holds — `{ "rules": [...] }`, or the whole settings file with a
 * `policy.rules` block, read as `Settings.policy.rules` is — and against no rules when `--current` is absent, so every rule reads
 * as `added`. `--disable` proposes every rule `enabled: false`; without it every rule is proposed enabled.
 *
 * What it does not do, in this slice: no network call of any kind, no settings read or write, no settings API call, no panel
 * integration, no model. It reads its input files and writes exactly one file, the proposal. Applying a proposal is the
 * operator's existing path, and it stays a person's decision.
 *
 * Exit status: 0 a proposal was written; 1 the document was refused (each diagnostic on stderr, and no proposal written);
 * 2 bad invocation, or an input, current-rules file or output that cannot be read, parsed or written. Node runs the TypeScript
 * directly (its built-in type stripping), as the other scripts here are run.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { compilePolicy, isPolicyProposal, proposalText, type CurrentRules } from '../src/policy-compile.ts'
import { RuleSchema, type Rule } from '../src/policy-rules.ts'

/** The exit status of a refusal: the document is readable, and the compiler will not turn it into a proposal. */
export const REFUSED = 1
/** The exit status of a wrong invocation or an unreadable input: nothing was compiled. */
export const USAGE = 2

/** A wrong invocation, or an input this script cannot read: printed as one line, and the run exits with `USAGE`. */
export class UsageError extends Error {
  constructor(message: string) { super(message); this.name = 'UsageError' }
}

const USAGE_TEXT = `usage: node scripts/compile-policy.ts --input <policy.md> --output <proposal.json> [--current <rules.json>] [--disable]
  --input    the Markdown policy document to compile (required)
  --output   the proposal JSON file to write; it is never written when the document is refused (required)
  --current  the current Settings.policy.rules to diff against: {"rules": [...]} or a settings file with "policy": {"rules": [...]}
  --disable  propose every rule with "enabled": false (the default proposes every rule enabled)`

/** A `--current` file as it is read: the rules themselves, or a whole settings file carrying them. */
type CurrentFile = { rules: Rule[] } | { policy: { rules: Rule[] } }
/** The two json shapes `--current` accepts, each written out; the annotation types the parsed value, so no branch needs a cast. */
const CurrentSchema: z.ZodType<CurrentFile> = z.union([
  z.object({ rules: z.array(RuleSchema) }).strict() as z.ZodType<{ rules: Rule[] }>,
  // A whole settings file is accepted without strictness: only its policy.rules block is read.
  z.object({ policy: z.object({ rules: z.array(RuleSchema) }).loose() }).loose() as z.ZodType<{ policy: { rules: Rule[] } }>,
])

/** The rules a `--current` file holds, in the shape the compiler expects. */
export function currentRules(value: unknown): CurrentRules {
  const parsed = CurrentSchema.safeParse(value)
  if (!parsed.success) throw new UsageError(`--current is not a rules list or a settings object with policy.rules: ${parsed.error.issues[0]?.message ?? 'invalid'}`)
  return 'rules' in parsed.data ? parsed.data.rules : parsed.data.policy.rules
}

/** Print every diagnostic as one line, in the compiler's order, and say how many there were. */
export function formatDiagnostics(input: string, diagnostics: readonly { code: string; line: number; message: string }[]): string {
  return [
    ...diagnostics.map(diagnostic => `${input}:${diagnostic.line}: ${diagnostic.code}: ${diagnostic.message}`),
    `${input}: refused, ${diagnostics.length} ${diagnostics.length === 1 ? 'diagnostic' : 'diagnostics'}; no proposal was written`,
  ].join('\n')
}

/** Run one compile: returns the exit status, writes the proposal on success and prints every diagnostic on a refusal. */
export function main(argv: readonly string[], io: { stdout: (text: string) => void; stderr: (text: string) => void } = {
  stdout: text => { process.stdout.write(text) }, stderr: text => { process.stderr.write(text) },
}): number {
  let input: string, output: string, current: string | undefined, disable: boolean
  try {
    const parsed = parseArgs({ args: Array.from(argv), allowPositionals: false, strict: true, options: {
      input: { type: 'string' }, output: { type: 'string' }, current: { type: 'string' }, disable: { type: 'boolean' },
    } })
    if (parsed.values.input === undefined || parsed.values.output === undefined) throw new UsageError('--input and --output are required')
    input = parsed.values.input
    output = parsed.values.output
    current = parsed.values.current === undefined ? undefined : resolve(parsed.values.current)
    disable = parsed.values.disable === true
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n${USAGE_TEXT}\n`)
    return USAGE
  }
  let bytes: Uint8Array, rules: unknown = { rules: [] }
  try {
    bytes = readFileSync(resolve(input)) // NOSONAR(S8707): the input path is the operator's own argument to this local CLI; it reads that file and nothing is decided by it
    if (current !== undefined) rules = JSON.parse(readFileSync(resolve(current), 'utf8')) // NOSONAR(S8707): the current-rules path is the operator's own argument; it is read as the diff baseline only
  } catch (error) {
    io.stderr(`${(error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not found' : 'unreadable'}: ${error instanceof Error ? error.message : String(error)}\n`)
    return USAGE
  }
  let now: CurrentRules
  try {
    now = currentRules(rules)
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`)
    return USAGE
  }
  const result = compilePolicy(bytes, resolve(input), now, { enabled: !disable })
  if (result.proposal === null) {
    io.stderr(`${formatDiagnostics(resolve(input), result.diagnostics)}\n`)
    return REFUSED
  }
  const text = proposalText(result.proposal)
  // The text about to be written is read back through the strict proposal schema: a proposal this script would not trust is not written.
  if (!isPolicyProposal(JSON.parse(text))) {
    io.stderr(`${resolve(input)}: the proposal failed its own schema; nothing was written\n`)
    return USAGE
  }
  try {
    writeFileSync(resolve(output), text, { encoding: 'utf8' }) // NOSONAR(S8707): the output path is the operator's own argument and the one file this tool writes; nothing is applied
  } catch (error) {
    io.stderr(`cannot write ${resolve(output)}: ${error instanceof Error ? error.message : String(error)}\n`)
    return USAGE
  }
  io.stdout(`${resolve(input)} -> ${resolve(output)}: ${result.proposal.rules.length} rules, ${result.proposal.coverage.length} clauses, ${result.proposal.diff.changes.filter(change => change.change !== 'unchanged').length} changes\n`)
  return 0
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
