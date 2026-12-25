/**
 * The deterministic Markdown policy compiler (`#237`, `docs/022`): one Markdown policy document in, one canonical **proposal**
 * for `Settings.policy.rules` out — and nothing written anywhere.
 *
 * The compiler is pure: it takes the document's bytes and the current rules and returns a proposal or a refusal. It reads no
 * file, runs no model, calls no settings API and adds no dependency. Applying a proposal stays the operator's existing path
 * (the panel or the management API); this module only says what the document asks for and what it would change.
 *
 * The format is closed and documented in `docs/022-policy-compiler.md`: a `## Policy` title whose section holds one
 * `<!-- policy-compiler: 1 -->` marker, one `## <rule-id> — <rule-name>` section per rule whose first body paragraph is the
 * rule's `instruction`, a `<!-- clause: P-1 -->` marker binding each rule section to a policy clause, and an optional
 * `## Out of scope` section listing the clauses the document deliberately excludes. Anything else is a diagnostic, and a
 * document with any diagnostic is refused rather than compiled into part of its rules.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { LIMITS } from './limits.ts'
import { RuleIdSchema, RuleSchema, type Rule } from './policy-rules.ts'

/** The name the proposal carries as its compiler, and its version: a reader pins both before trusting a proposal. */
export const COMPILER_NAME = 'markdown-policy-compiler' as const
export const COMPILER_VERSION = '1.0.0' as const
/** The document's format version, declared by `<!-- policy-compiler: 1 -->`; a document declaring another one is refused. */
export const FORMAT_VERSION = '1' as const
/** The document's title line: exactly one, and the first line of the file. */
export const TITLE_LINE = '## Policy' as const
/** The heading of the section that lists excluded clauses; it is the document's last heading. The document starts with the title line, so a Markdown "#" heading above it is an unsupported construct. */
export const OUT_OF_SCOPE_LINE = '## Out of scope' as const

/** The clause id grammar the markers and the `Out of scope` list must satisfy, such as `P-1` or `VIS-2`. */
export const ClauseIdSchema = z.string().regex(/^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/)
export type ClauseId = z.infer<typeof ClauseIdSchema>

/** One diagnostic: a stable `code`, the 1-based line it was found at (0 for a finding about the whole document), and English text. */
export interface Diagnostic {
  readonly code: string
  readonly line: number
  readonly message: string
}
/** The diagnostic codes, so a caller or a test names a finding rather than matching its prose. */
export const DIAGNOSTIC_CODES = {
  title: 'title',
  formatVersion: 'format-version',
  ruleId: 'rule-id',
  ruleName: 'rule-name',
  duplicateRuleId: 'duplicate-rule-id',
  ruleWithoutClause: 'rule-without-clause',
  instruction: 'instruction',
  clauseMarker: 'clause-marker',
  duplicateClause: 'duplicate-clause',
  outOfScopeLine: 'out-of-scope-line',
  outOfScopeOrder: 'out-of-scope-order',
  unknownConstruct: 'unknown-construct',
  unclosedCodeFence: 'unclosed-code-fence',
  currentRules: 'current-rules',
} as const

/** One proposed rule: exactly the settings rule fields this compiler owns (`RuleSchema` is strict, so nothing else may travel). */
export interface ProposedRule {
  readonly id: string
  readonly name: string
  readonly enabled: boolean
  readonly instruction: string
}
/** Where a clause went: a rule id, or the literal `out_of_scope`. Every clause the document declares appears exactly once. */
export type ClauseTarget = string | 'out_of_scope'
/** What one clause became, with the 1-based line that declared it (a rule's marker, or its `Out of scope` entry). */
export interface ClauseCoverage {
  readonly clause: ClauseId
  readonly target: ClauseTarget
  readonly line: number
}
/** What the proposal does to one rule id, relative to the current rules. */
export type RuleChange = 'added' | 'removed' | 'changed' | 'unchanged'
export interface RuleDiffEntry {
  readonly id: string
  readonly name: string
  readonly change: RuleChange
}
/** The reviewable diff: the per-rule summary, the textual unified diff a person reads, and that text's digest for comparison. */
export interface ProposalDiff {
  readonly changes: readonly RuleDiffEntry[]
  readonly text: string
  readonly digest: string
}
/** The proposal: canonical JSON, identical for identical document bytes and current rules, and never written by this module. */
export interface PolicyProposal {
  readonly formatVersion: typeof FORMAT_VERSION
  readonly compiler: { readonly name: typeof COMPILER_NAME; readonly version: typeof COMPILER_VERSION }
  readonly source: { readonly path: string; readonly digest: string; readonly bytes: number }
  readonly rules: readonly ProposedRule[]
  readonly coverage: readonly ClauseCoverage[]
  readonly diff: ProposalDiff
  readonly diagnostics: readonly Diagnostic[]
}
/** The compiler's answer: a proposal, or `proposal: null` with every diagnostic found. A refusal never leaves a partial proposal. */
export type CompileResult =
  | { readonly proposal: PolicyProposal; readonly diagnostics: readonly Diagnostic[] }
  | { readonly proposal: null; readonly diagnostics: readonly Diagnostic[] }
/** The current rules a proposal is diffed against: what `Settings.policy.rules` holds now. */
export type CurrentRules = readonly Pick<Rule, 'id' | 'name' | 'enabled' | 'instruction'>[]
/** One line of a section's body: its 1-based line, its text, and whether it sits inside a fenced block. */
interface BodyLine {
  readonly line: number
  readonly text: string
  readonly fenced?: boolean
}
/** One heading of the document, with the body lines that follow it up to the next heading. */
interface Section {
  /** The 1-based line of the heading. */
  readonly line: number
  /** `rule` covers every `## ` heading that is neither the title nor the exclusion list: it is then checked as one. */
  readonly kind: 'policy' | 'rule' | 'out-of-scope'
  readonly body: readonly BodyLine[]
}

const RULE_HEADING = /^## (.+?)(?: +— +(.*))?$/
const FORMAT_MARKER = /^<!-- +policy-compiler: +(.*?) +-->$/
const CLAUSE_MARKER = /^<!-- +clause: +(.*?) +-->$/
const OUT_OF_SCOPE_ENTRY = /^- +(\S+)(?: +— +\S.*)?$/
const HEADING = /^#{1,6}(?:\s|$)/
const COMMENT = /^<!--.*-->$/
const FENCE = /\s{0,3}(?<fence>`{3,}|~{3,})/
const BYTE_ORDER = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** Split a document's bytes into lines: UTF-8, a leading BOM dropped, every line ending (LF, CRLF, CR) read as one, and the
 * empty line a trailing newline leaves dropped. The digest covers the bytes themselves, so this split never moves it. */
export function documentLines(bytes: Uint8Array): string[] {
  const text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '')
  if (text === '') return []
  const lines = text.split(/\r\n|\r|\n/)
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Mark the lines of fenced code blocks, which are not parsed. An unclosed fence runs to the end of the document and is a diagnostic. */
function fenced(lines: readonly string[], diagnostics: Diagnostic[]): readonly boolean[] {
  const inside = lines.map(() => false)
  let open: { line: number; marker: string } | undefined
  for (const [index, line] of lines.entries()) {
    const marker = FENCE.exec(line)?.[1]
    if (open === undefined) {
      if (marker !== undefined) { open = { line: index, marker }; inside[index] = true }
    } else {
      inside[index] = true
      if (marker !== undefined && marker[0] === open.marker[0] && marker.length >= open.marker.length && line.trim() === marker) open = undefined
    }
  }
  if (open !== undefined) diagnostics.push({ code: DIAGNOSTIC_CODES.unclosedCodeFence, line: open.line + 1, message: 'A fenced code block opens here and never closes; close it with the same fence marker.' })
  return inside
}

/** Split the document's lines into sections: the `## Policy` title, one per `## ` rule heading, and the `## Out of scope` section. */
function sections(lines: readonly string[], diagnostics: Diagnostic[]): readonly Section[] {
  const inside = fenced(lines, diagnostics)
  const found: Section[] = []
  let body: BodyLine[] = []
  let open: { line: number; kind: Section['kind'] } | undefined
  const close = (): void => { if (open !== undefined) found.push({ line: open.line, kind: open.kind, body }); body = []; open = undefined }
  for (const [index, text] of lines.entries()) {
    if (!inside[index]) {
      let kind: Section['kind'] | undefined
      if (text === TITLE_LINE) kind = 'policy'
      else if (text === OUT_OF_SCOPE_LINE) kind = 'out-of-scope'
      else if (text.startsWith('## ') && !HEADING.test(text.slice(3))) kind = 'rule'
      if (kind !== undefined) { close(); open = { line: index + 1, kind }; continue }
      if (HEADING.test(text) || (text.trim() !== '' && open === undefined)) {
        diagnostics.push({ code: DIAGNOSTIC_CODES.unknownConstruct, line: index + 1, message: `Unsupported content ${JSON.stringify(text)}; the document has ${JSON.stringify(TITLE_LINE)}, ${JSON.stringify(OUT_OF_SCOPE_LINE)} and one "## <rule-id> — <rule-name>" per rule, and nothing outside a section.` })
        continue
      }
    }
    if (open !== undefined) body.push(inside[index] === true ? { line: index + 1, text, fenced: true } : { line: index + 1, text })
  }
  close()
  return found
}

/** A section's first paragraph: its text (non-blank lines up to the first blank line, trimmed and joined by one space) and their lines. */
function firstParagraph(body: Section['body']): { readonly text: string; readonly lines: readonly number[] } {
  const text: string[] = []
  const lines: number[] = []
  let started = false
  for (const entry of body) {
    // A fenced block is not the instruction: it is a construct the rule section may not hold here.
    if (entry.fenced) continue
    if (entry.text.trim() === '') { if (started) break; continue }
    started = true
    text.push(entry.text.trim())
    lines.push(entry.line)
  }
  return { text: text.join(' '), lines }
}

/** Order ids the way their groups read (`P-2` before `P-10`), falling back to code-unit order. */
export function compareIds(a: string, b: string): number {
  const split = (value: string): (string | number)[] => value.split('-').map(part => (/^\d+$/.test(part) ? Number(part) : part))
  const left = split(a), right = split(b)
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const x = left[index]!, y = right[index]!
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x - y
    return BYTE_ORDER(String(x), String(y))
  }
  return left.length - right.length || BYTE_ORDER(a, b)
}

/** Diagnostics in a stable order: by line, then code, then message, so equal findings print equally. */
function order(diagnostics: readonly Diagnostic[]): Diagnostic[] {
  return [...diagnostics].sort((a, b) => a.line - b.line || BYTE_ORDER(a.code, b.code) || BYTE_ORDER(a.message, b.message))
}

/**
 * Compile one policy document against the current rules. Pure and deterministic: equal bytes and equal current rules always
 * give an equal proposal, and a document with any diagnostic gives `proposal: null` and every diagnostic found.
 * @param bytes the document's exact bytes as read from disk; `source.digest` and `source.bytes` cover exactly these bytes
 * @param path the path recorded as `source.path` (display only: the one proposal field not derived from the content)
 * @param current the rules the proposal is diffed against, as `Settings.policy.rules` holds them now
 * @param options `enabled` proposed rules carry (`true` by default; the CLI offers `--disable`)
 */
export function compilePolicy(bytes: Uint8Array, path: string, current: CurrentRules, options: { readonly enabled?: boolean } = {}): CompileResult {
  const diagnostics: Diagnostic[] = []
  const currentCheck = RuleSchema.array().safeParse(current)
  if (!currentCheck.success) diagnostics.push({ code: DIAGNOSTIC_CODES.currentRules, line: 0, message: `The current rules are not a RuleSchema list (${currentCheck.error.message}); the diff cannot be trusted.` })
  else if (new Set(current.map(rule => rule.id)).size !== current.length) diagnostics.push({ code: DIAGNOSTIC_CODES.currentRules, line: 0, message: 'The current rules hold a duplicate rule id; the diff cannot be trusted.' })
  if (diagnostics.length > 0) return { proposal: null, diagnostics: order(diagnostics) }

  const lines = documentLines(bytes)
  const read = sections(lines, diagnostics)
  const titles = read.filter(section => section.kind === 'policy')
  const title = titles[0]
  if (title === undefined) {
    diagnostics.push({ code: DIAGNOSTIC_CODES.title, line: 1, message: `The document has no ${JSON.stringify(TITLE_LINE)} title.` })
  } else {
    if (title.line !== 1) diagnostics.push({ code: DIAGNOSTIC_CODES.title, line: title.line, message: `The ${JSON.stringify(TITLE_LINE)} title is the document's first line.` })
    for (const again of titles.slice(1)) diagnostics.push({ code: DIAGNOSTIC_CODES.title, line: again.line, message: `The document has a second ${JSON.stringify(TITLE_LINE)} title.` })
    const declared = title.body.filter(entry => FORMAT_MARKER.test(entry.text))
    if (declared.length !== 1) diagnostics.push({ code: DIAGNOSTIC_CODES.formatVersion, line: title.line, message: `The title's section holds exactly one "<!-- policy-compiler: ${FORMAT_VERSION} -->" marker; it holds ${declared.length}.` })
    for (const entry of declared) {
      const version = FORMAT_MARKER.exec(entry.text)?.[1] ?? ''
      if (version !== FORMAT_VERSION) diagnostics.push({ code: DIAGNOSTIC_CODES.formatVersion, line: entry.line, message: `This compiler reads format version ${FORMAT_VERSION}; the document declares ${JSON.stringify(version)}.` })
    }
    for (const entry of title.body) {
      if (entry.text.trim() === '' || COMMENT.test(entry.text)) continue
      if (declared.some(marker => marker.line === entry.line)) continue
      diagnostics.push({ code: DIAGNOSTIC_CODES.unknownConstruct, line: entry.line, message: `The title's section holds only its format marker; move ${JSON.stringify(entry.text.trim())} into a rule or out of the document.` })
    }
  }

  const rules = read.filter(section => section.kind === 'rule')
  const outOfScope = read.filter(section => section.kind === 'out-of-scope')
  const exclusion = outOfScope[0]
  for (const again of outOfScope.slice(1)) diagnostics.push({ code: DIAGNOSTIC_CODES.outOfScopeOrder, line: again.line, message: `The document has a second ${JSON.stringify(OUT_OF_SCOPE_LINE)} section.` })
  if (exclusion !== undefined && rules.some(rule => rule.line > exclusion.line)) diagnostics.push({ code: DIAGNOSTIC_CODES.outOfScopeOrder, line: exclusion.line, message: `The ${JSON.stringify(OUT_OF_SCOPE_LINE)} section is the document's last heading; a rule section follows it.` })

  // The two bounds RuleSchema enforces, read from the schema itself so a document is refused with the same limits the settings hold.
  const maxName = LIMITS.ruleName
  const maxInstruction = LIMITS.ruleInstruction
  const proposed: ProposedRule[] = []
  const coverage: ClauseCoverage[] = []
  const headings = new Map<string, number>()
  const bound = new Map<string, { rule: string; line: number }>()
  for (const ruleSection of rules) {
    const heading = RULE_HEADING.exec(lines[ruleSection.line - 1] ?? '')
    const id = heading?.[1] ?? ''
    const name = (heading?.[2] ?? '').trim()
    if (!RuleIdSchema.safeParse(id).success) diagnostics.push({ code: DIAGNOSTIC_CODES.ruleId, line: ruleSection.line, message: `Rule id ${JSON.stringify(id)} is not a RuleIdSchema id (1-80 letters, digits, "_" or "-").` })
    else if (headings.get(id) !== undefined) diagnostics.push({ code: DIAGNOSTIC_CODES.duplicateRuleId, line: ruleSection.line, message: `Rule id ${JSON.stringify(id)} is defined again; it was first defined on line ${headings.get(id)}.` })
    else headings.set(id, ruleSection.line)
    if (name === '') diagnostics.push({ code: DIAGNOSTIC_CODES.ruleName, line: ruleSection.line, message: `Rule ${JSON.stringify(id)} has no name; a rule heading is "## ${id} — <rule-name>".` })
    else if (name.length > maxName) diagnostics.push({ code: DIAGNOSTIC_CODES.ruleName, line: ruleSection.line, message: `Rule ${JSON.stringify(id)} names itself in ${name.length} characters; a rule name is at most ${maxName}.` })

    // A rule section holds clause markers and then exactly one instruction paragraph; anything else is refused, never dropped.
    const markers = ruleSection.body.filter(entry => CLAUSE_MARKER.test(entry.text))
    if (markers.length === 0) diagnostics.push({ code: DIAGNOSTIC_CODES.ruleWithoutClause, line: ruleSection.line, message: `Rule ${JSON.stringify(id)} binds no clause; add "<!-- clause: <CLAUSE-ID> -->" to its section.` })
    for (const entry of markers) {
      const clause = CLAUSE_MARKER.exec(entry.text)?.[1] ?? ''
      if (!ClauseIdSchema.safeParse(clause).success) { diagnostics.push({ code: DIAGNOSTIC_CODES.clauseMarker, line: entry.line, message: `Clause id ${JSON.stringify(clause)} is not a clause id such as "P-1": capitals and digits in hyphen-separated groups.` }); continue }
      const first = bound.get(clause)
      if (first !== undefined) { diagnostics.push({ code: DIAGNOSTIC_CODES.duplicateClause, line: entry.line, message: `Clause ${JSON.stringify(clause)} is already bound to rule ${JSON.stringify(first.rule)} on line ${first.line}; a clause maps to exactly one target.` }); continue }
      bound.set(clause, { rule: id, line: entry.line })
      coverage.push({ clause, target: id, line: entry.line })
    }

    const rest = ruleSection.body.filter(entry => !CLAUSE_MARKER.test(entry.text) && !COMMENT.test(entry.text))
    const paragraph = firstParagraph(rest)
    if (paragraph.text === '') diagnostics.push({ code: DIAGNOSTIC_CODES.instruction, line: ruleSection.line, message: `Rule ${JSON.stringify(id)} has no instruction; the first paragraph of its section is the instruction.` })
    else if (paragraph.text.length > maxInstruction) diagnostics.push({ code: DIAGNOSTIC_CODES.instruction, line: ruleSection.line, message: `Rule ${JSON.stringify(id)}'s instruction is ${paragraph.text.length} characters; a rule instruction is at most ${maxInstruction}.` })
    else proposed.push({ id, name, enabled: options.enabled ?? true, instruction: paragraph.text })
    for (const entry of rest) {
      const paragraphEnd = paragraph.lines[paragraph.lines.length - 1]
      const inside = paragraphEnd !== undefined && entry.line <= paragraphEnd
      if (inside || entry.text.trim() === '') continue
      const excerpt = entry.text.trim().slice(0, 60)
      diagnostics.push({ code: DIAGNOSTIC_CODES.unknownConstruct, line: entry.line, message: `Rule ${JSON.stringify(id)} holds more than its instruction paragraph; move ${JSON.stringify(excerpt)} to the "Out of scope" list or out of the document.` })
    }
  }

  if (exclusion !== undefined) for (const entry of exclusion.body) {
    if (entry.text.trim() === '' || COMMENT.test(entry.text)) continue
    const clause = OUT_OF_SCOPE_ENTRY.exec(entry.text)?.[1] ?? ''
    if (!ClauseIdSchema.safeParse(clause).success) { diagnostics.push({ code: DIAGNOSTIC_CODES.outOfScopeLine, line: entry.line, message: `An "Out of scope" line is "- <CLAUSE-ID>" or "- <CLAUSE-ID> — <reason>"; ${JSON.stringify(entry.text.trim())} is neither.` }); continue }
    const first = bound.get(clause)
    if (first !== undefined) { diagnostics.push({ code: DIAGNOSTIC_CODES.duplicateClause, line: entry.line, message: `Clause ${JSON.stringify(clause)} is bound to rule ${JSON.stringify(first.rule)} on line ${first.line} and listed as out of scope on line ${entry.line}.` }); continue }
    bound.set(clause, { rule: 'out_of_scope', line: entry.line })
    coverage.push({ clause, target: 'out_of_scope', line: entry.line })
  }

  if (diagnostics.length > 0) return { proposal: null, diagnostics: order(diagnostics) }
  return {
    proposal: {
      formatVersion: FORMAT_VERSION,
      compiler: { name: COMPILER_NAME, version: COMPILER_VERSION },
      source: { path, digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, bytes: bytes.byteLength },
      rules: [...proposed].sort((a, b) => compareIds(a.id, b.id)),
      coverage: [...coverage].sort((a, b) => compareIds(a.clause, b.clause)),
      diff: diffRules(current, proposed),
      diagnostics: [],
    },
    diagnostics: [],
  }
}

/** The diff of two rule lists: the per-rule summary and the unified diff of the two rule tables. */
export function diffRules(current: CurrentRules, proposed: readonly ProposedRule[]): ProposalDiff {
  const now = new Map(current.map(rule => [rule.id, rule] as const))
  const next = new Map(proposed.map(rule => [rule.id, rule] as const))
  const changes: RuleDiffEntry[] = []
  const same = (a: TableRule, b: TableRule): boolean => a.name === b.name && a.enabled === b.enabled && a.instruction === b.instruction
  for (const [id, rule] of now) {
    const after = next.get(id)
    if (after === undefined) changes.push({ id, name: rule.name, change: 'removed' })
    else changes.push({ id, name: after.name, change: same(rule, after) ? 'unchanged' : 'changed' })
  }
  for (const [id, rule] of next) if (!now.has(id)) changes.push({ id, name: rule.name, change: 'added' })
  changes.sort((a, b) => compareIds(a.id, b.id) || BYTE_ORDER(a.name, b.name) || BYTE_ORDER(a.change, b.change))
  // The current side keeps the settings' own order, so the diff reads as the change an operator would save; the proposed side is
  // the proposal's canonical order.
  const before = current.map(tableLine)
  const after = proposed.map(tableLine).sort((a, b) => compareIds(a.split(':')[0]!, b.split(':')[0]!))
  const text = unified('a/Settings.policy.rules', 'b/policy.proposal.json', before, after)
  return { changes, text, digest: `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}` }
}

/** One rule as the diff's line: every field a reviewer compares, in a fixed order. */
type TableRule = Pick<Rule, 'id' | 'name' | 'enabled' | 'instruction'>
const tableLine = (rule: TableRule): string => `${rule.id}: ${rule.enabled ? 'enabled' : 'disabled'} ${rule.name}: ${rule.instruction}`

/** A unified diff over lines with three lines of context; a rule list is short enough for the quadratic alignment. */
function unified(from: string, to: string, before: readonly string[], after: readonly string[]): string {
  const table = Array.from({ length: before.length + 1 }, () => Array.from({ length: after.length + 1 }, () => 0))
  for (let i = before.length - 1; i >= 0; i--) for (let j = after.length - 1; j >= 0; j--) {
    table[i]![j] = before[i] === after[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
  }
  const ops: { kind: ' ' | '-' | '+'; text: string }[] = []
  for (let i = 0, j = 0; i < before.length || j < after.length;) {
    if (i < before.length && j < after.length && before[i] === after[j]) { ops.push({ kind: ' ', text: before[i]! }); i++; j++ }
    else if (j < after.length && (i >= before.length || table[i]![j + 1]! >= table[i + 1]![j]!)) { ops.push({ kind: '+', text: after[j]! }); j++ }
    else { ops.push({ kind: '-', text: before[i]! }); i++ }
  }
  const lines = [`--- ${from}`, `+++ ${to}`]
  const keep = ops.map(() => false)
  for (const [index, op] of ops.entries()) if (op.kind !== ' ') for (let k = Math.max(0, index - 3); k <= Math.min(ops.length - 1, index + 3); k++) keep[k] = true
  let index = 0
  while (index < ops.length) {
    if (!keep[index]) { index++; continue }
    let end = index
    while (end + 1 < ops.length && keep[end + 1] === true) end++
    const hunk = ops.slice(index, end + 1)
    const count = (until: number, wanted: (op: { kind: string }) => boolean): number => ops.slice(0, until).filter(wanted).length
    const beforeCount = hunk.filter(op => op.kind !== '+').length, afterCount = hunk.filter(op => op.kind !== '-').length
    const beforeStart = count(index, op => op.kind !== '+'), afterStart = count(index, op => op.kind !== '-')
    lines.push(`@@ -${beforeCount === 0 ? beforeStart : beforeStart + 1},${beforeCount} +${afterCount === 0 ? afterStart : afterStart + 1},${afterCount} @@`)
    for (const op of hunk) lines.push(`${op.kind}${op.text}`)
    index = end + 1
  }
  return `${lines.join('\n')}\n`
}

/** One proposal as the text of its canonical JSON file: two proposals of equal content are byte-identical files. */
export function proposalText(proposal: PolicyProposal): string {
  return `${JSON.stringify(proposal, null, 2)}\n`
}

const ProposalSchema = z.object({
  formatVersion: z.literal(FORMAT_VERSION),
  compiler: z.object({ name: z.literal(COMPILER_NAME), version: z.string().min(1) }).strict(),
  source: z.object({ path: z.string().min(1), digest: z.string().regex(/^sha256:[0-9a-f]{64}$/), bytes: z.number().int().nonnegative() }).strict(),
  rules: z.array(RuleSchema),
  coverage: z.array(z.object({ clause: ClauseIdSchema, target: z.string().min(1), line: z.number().int().positive() }).strict()),
  diff: z.object({ changes: z.array(z.object({ id: z.string().min(1), name: z.string(), change: z.enum(['added', 'removed', 'changed', 'unchanged']) }).strict()), text: z.string(), digest: z.string().regex(/^sha256:[0-9a-f]{64}$/) }).strict(),
  diagnostics: z.array(z.never()).max(0),
}).strict()

/** Whether a value is a proposal this compiler could have written: every member known, the rules valid, each clause mapped once. */
export function isPolicyProposal(value: unknown): value is PolicyProposal {
  const parsed = ProposalSchema.safeParse(value)
  if (!parsed.success) return false
  const clauses = parsed.data.coverage.map(entry => entry.clause)
  return new Set(clauses).size === clauses.length
}
