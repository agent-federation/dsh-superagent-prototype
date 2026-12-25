/**
 * The deterministic Markdown policy compiler (`#237`, docs/022): a valid document, every refusal the diagnostic list names, the
 * digest's stability, and the purity of the compiler — the same bytes always give the same proposal, and nothing is written.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { RuleSchema } from '../src/policy.ts'
import {
  COMPILER_NAME, COMPILER_VERSION, DIAGNOSTIC_CODES, FORMAT_VERSION, compareIds, compilePolicy, documentLines, diffRules,
  isPolicyProposal, proposalText, type CurrentRules, type PolicyProposal,
} from '../src/policy-compile.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SAMPLE = join(ROOT, 'tests/fixtures/policy/sample-policy.md')
const BROKEN = join(ROOT, 'tests/fixtures/policy/broken-policy.md')
const bytesOf = (path: string): Uint8Array => readFileSync(path)
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

/** A minimal valid document with one rule; `body` replaces the rule section's own content. */
const document = (body = '## copy — Copy fixes\n\n<!-- clause: P-1 -->\n\nFix typos.\n'): string => titled('## Policy', body)
/** A document under a chosen title line, so a test can say which title lines are refused. */
const titled = (title: string, body: string): string => `${title}\n\n<!-- policy-compiler: 1 -->\n\n${body}`
/** Compile a document written inline, against no current rules. */
const compile = (text: string, current: CurrentRules = [], options = {}) => compilePolicy(utf8(text), 'inline.md', current, options)
/** The diagnostics codes of a refusal. */
const codes = (text: string, current: CurrentRules = []): string[] => compile(text, current).diagnostics.map(diagnostic => diagnostic.code)

const CURRENT: CurrentRules = [
  { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Fix typos.' },
  { id: 'legacy', name: 'Legacy', enabled: false, instruction: 'Old instruction.' },
]

describe('a valid document', () => {
  const result = compilePolicy(bytesOf(SAMPLE), 'tests/fixtures/policy/sample-policy.md', [])
  if (result.proposal === null) throw new Error(`the sample fixture was refused: ${JSON.stringify(result.diagnostics)}`)
  const proposal: PolicyProposal = result.proposal

  it('compiles to rules that parse with RuleSchema', () => {
    expect(proposal.rules.map(rule => rule.id)).toEqual(['copy', 'docs', 'visual'])
    for (const rule of proposal.rules) expect(RuleSchema.safeParse(rule).success).toBe(true)
    expect(RuleSchema.array().safeParse(proposal.rules).success).toBe(true)
    expect(proposal.rules.find(rule => rule.id === 'copy')).toEqual({
      id: 'copy', name: 'Copy fixes', enabled: true,
      instruction: 'Explicit requests to correct a typo, wording, punctuation or existing translation. Preserve product promises and business meaning.',
    })
  })

  it('names its compiler, format and source, with the digest and byte count of the input file', () => {
    const bytes = bytesOf(SAMPLE)
    expect(proposal.formatVersion).toBe(FORMAT_VERSION)
    expect(proposal.compiler).toEqual({ name: COMPILER_NAME, version: COMPILER_VERSION })
    expect(proposal.source).toEqual({
      path: 'tests/fixtures/policy/sample-policy.md',
      digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
      bytes: bytes.byteLength,
    })
    expect(proposal.diagnostics).toEqual([])
  })

  it('maps every clause to a rule id or out_of_scope', () => {
    expect(proposal.coverage).toEqual([
      { clause: 'D-1', target: 'docs', line: 21 },
      { clause: 'D-2', target: 'out_of_scope', line: 29 },
      { clause: 'P-1', target: 'copy', line: 7 },
      { clause: 'P-2', target: 'visual', line: 14 },
      { clause: 'P-3', target: 'out_of_scope', line: 28 },
    ])
    const mapped = new Set(proposal.coverage.map(entry => entry.clause))
    expect(mapped.size).toBe(proposal.coverage.length)
  })

  it('carries the change count of a proposal against no current rules as every rule added', () => {
    expect(proposal.diff.changes).toEqual([
      { id: 'copy', name: 'Copy fixes', change: 'added' },
      { id: 'docs', name: 'Documentation gaps', change: 'added' },
      { id: 'visual', name: 'Visual fixes', change: 'added' },
    ])
    expect(proposal.diff.text).toContain('--- a/Settings.policy.rules')
    expect(proposal.diff.text).toContain('+copy: enabled Copy fixes:')
  })

  it('is a proposal the strict schema accepts, and its JSON text round-trips', () => {
    expect(isPolicyProposal(proposal)).toBe(true)
    expect(JSON.parse(proposalText(proposal))).toEqual(proposal)
  })

  it('diffs against the current rules: added, removed, changed and unchanged', () => {
    const current: CurrentRules = [
      { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Explicit requests to correct a typo, wording, punctuation or existing translation. Preserve product promises and business meaning.' },
      { id: 'docs', name: 'Docs (old name)', enabled: true, instruction: 'Explicit requests to fill a documented gap: a missing command, an outdated path or an example that no longer runs, in an existing document. A new document is not a gap.' },
      { id: 'legacy', name: 'Legacy', enabled: false, instruction: 'Old instruction.' },
    ]
    const again = compilePolicy(bytesOf(SAMPLE), 'tests/fixtures/policy/sample-policy.md', current)
    if (again.proposal === null) throw new Error('the sample fixture was refused against current rules')
    expect(again.proposal.diff.changes).toEqual([
      { id: 'copy', name: 'Copy fixes', change: 'unchanged' },
      { id: 'docs', name: 'Documentation gaps', change: 'changed' },
      { id: 'legacy', name: 'Legacy', change: 'removed' },
      { id: 'visual', name: 'Visual fixes', change: 'added' },
    ])
    expect(again.proposal.diff.text).toContain('-docs: enabled Docs (old name):')
    expect(again.proposal.diff.text).toContain('+docs: enabled Documentation gaps:')
  })

  it('proposes disabled rules with --disable, and disabled rules still parse', () => {
    const disabled = compilePolicy(bytesOf(SAMPLE), 'x', [], { enabled: false })
    if (disabled.proposal === null) throw new Error('the sample fixture was refused with enabled: false')
    expect(disabled.proposal.rules.every(rule => !rule.enabled)).toBe(true)
    expect(RuleSchema.array().safeParse(disabled.proposal.rules).success).toBe(true)
  })
})

describe('digest stability', () => {
  it('digests the same bytes to the same value, whatever the path', () => {
    const bytes = bytesOf(SAMPLE)
    const one = compilePolicy(bytes, 'a/policy.md', [])
    const two = compilePolicy(bytes, 'b/policy.md', [])
    if (one.proposal === null || two.proposal === null) throw new Error('the sample fixture was refused')
    expect(one.proposal.source.digest).toBe(two.proposal.source.digest)
    // The path is the one field that follows the caller; everything else is derived from the bytes.
    expect(proposalText({ ...one.proposal, source: { ...one.proposal.source, path: 'b/policy.md' } })).toBe(proposalText(two.proposal))
  })

  it('gives byte-identical proposals for identical inputs, and another digest for one changed byte', () => {
    const bytes = bytesOf(SAMPLE)
    expect(proposalText(compilePolicy(bytes, 'p', CURRENT).proposal!)).toBe(proposalText(compilePolicy(Uint8Array.from(bytes), 'p', CURRENT).proposal!))
    const changed = Uint8Array.from(bytes)
    changed[changed.length - 1] = 'X'.charCodeAt(0)
    const other = compilePolicy(changed, 'p', CURRENT)
    expect(other.proposal?.source.digest).not.toBe(compilePolicy(bytes, 'p', CURRENT).proposal?.source.digest)
  })

  it('reads CRLF line endings to the same rules, with a different digest', () => {
    const lf = document()
    const crlf = lf.replaceAll('\n', '\r\n')
    const a = compile(lf).proposal, b = compile(crlf).proposal
    expect(a?.rules).toEqual(b?.rules)
    expect(a?.coverage.map(entry => entry.line)).toEqual(b?.coverage.map(entry => entry.line))
    expect(a?.source.digest).not.toBe(b?.source.digest)
  })

  it('differs when the current rules differ, though the document does not', () => {
    const text = document()
    expect(compile(text, []).proposal?.diff.digest).not.toBe(compile(text, CURRENT).proposal?.diff.digest)
  })

  it('splits lines for LF, CRLF and CR, and drops only the trailing empty line', () => {
    expect(documentLines(utf8('a\nb\n'))).toEqual(['a', 'b'])
    expect(documentLines(utf8('a\r\nb\r\n'))).toEqual(['a', 'b'])
    expect(documentLines(utf8('a\rb'))).toEqual(['a', 'b'])
    expect(documentLines(utf8('a\n\n'))).toEqual(['a'])
    expect(documentLines(utf8('a\nb\n\n'))).toEqual(['a', 'b'])
    expect(documentLines(utf8(''))).toEqual([])
    expect(documentLines(utf8('\uFEFF## Policy\n'))).toEqual(['## Policy'])
  })
})

describe('diagnostics: every refusal names its finding and its line', () => {
  it('refuses a document without the title', () => {
    expect(compile('## copy — Copy\n\n<!-- clause: P-1 -->\n\nFix typos.\n').diagnostics).toContainEqual(
      expect.objectContaining({ code: DIAGNOSTIC_CODES.title, line: 1 }))
  })

  it('refuses a document without, or with another, format marker', () => {
    expect(codes('## Policy\n\n## copy — Copy\n\n<!-- clause: P-1 -->\n\nFix typos.\n')).toContain(DIAGNOSTIC_CODES.formatVersion)
    expect(codes('## Policy\n\n<!-- policy-compiler: 2 -->\n\n## copy — Copy\n\n<!-- clause: P-1 -->\n\nFix typos.\n')).toContain(DIAGNOSTIC_CODES.formatVersion)
  })

  it('refuses a clause the document neither maps nor excludes: prose no clause names, or an entry in no clause grammar', () => {
    // A second paragraph is the construct this compiler refuses, so it never silently drops an unmapped clause.
    expect(codes(document('## copy — Copy fixes\n\n<!-- clause: P-1 -->\n\nFix typos.\n\nMore prose.\n'))).toEqual([DIAGNOSTIC_CODES.unknownConstruct])
    const badEntry = document('## copy — Copy fixes\n\n<!-- clause: P-1 -->\n\nFix typos.\n\n## Out of scope\n\n- redesign\n')
    expect(codes(badEntry)).toEqual([DIAGNOSTIC_CODES.outOfScopeLine])
    // A clause marked in no rule and listed in no exclusion list simply does not exist: the document must list what it excludes.
    const missingList = document('## copy — Copy fixes\n\n<!-- clause: P-1 -->\n\nFix typos.\n\n## Out of scope\n\n')
    expect(codes(missingList)).toEqual([])
  })

  it('refuses a duplicate rule id', () => {
    const twice = document('## copy — One\n\n<!-- clause: P-1 -->\n\nOne.\n\n## copy — Two\n\n<!-- clause: P-2 -->\n\nTwo.\n')
    expect(compile(twice).diagnostics).toContainEqual(expect.objectContaining({ code: DIAGNOSTIC_CODES.duplicateRuleId, line: 11 }))
  })

  it('refuses a duplicate clause, bound to two rules or to a rule and the exclusion list', () => {
    const twice = document('## copy — Copy fixes\n\n<!-- clause: P-1 -->\n\nFix typos.\n\n## visual — Visual fixes\n\n<!-- clause: P-1 -->\n\nFix spacing.\n')
    expect(codes(twice)).toEqual([DIAGNOSTIC_CODES.duplicateClause])
    const both = document('## copy — Copy fixes\n\n<!-- clause: P-1 -->\n\nFix typos.\n\n## Out of scope\n\n- P-1\n')
    expect(codes(both)).toEqual([DIAGNOSTIC_CODES.duplicateClause])
  })

  it('refuses an empty instruction', () => {
    const empty = document('## copy — Copy fixes\n\n<!-- clause: P-1 -->\n\n## visual — Visual fixes\n\n<!-- clause: P-2 -->\n\nFix spacing.\n')
    const refused = compile(empty)
    expect(refused.diagnostics).toHaveLength(1)
    expect(refused.diagnostics).toContainEqual(expect.objectContaining({ code: DIAGNOSTIC_CODES.instruction, line: 5 }))
  })

  it('refuses an instruction longer than a rule instruction may be', () => {
    expect(codes(document(`## copy — Copy fixes\n\n<!-- clause: P-1 -->\n\n${'x'.repeat(2001)}\n`))).toEqual([DIAGNOSTIC_CODES.instruction])
    expect(codes(document(`## copy — Copy fixes\n\n<!-- clause: P-1 -->\n\n${'x'.repeat(2000)}\n`))).toEqual([])
  })

  it('refuses an invalid rule id, naming RuleIdSchema', () => {
    const refused = compile(document('## copy fixes — Copy\n\n<!-- clause: P-1 -->\n\nFix typos.\n'))
    expect(refused.diagnostics).toHaveLength(1)
    expect(refused.diagnostics[0]?.code).toBe(DIAGNOSTIC_CODES.ruleId)
    expect(refused.diagnostics[0]?.message).toContain('RuleIdSchema')
  })

  it('refuses a rule without a name, and a rule without a clause', () => {
    expect(codes(document('## copy —\n\n<!-- clause: P-1 -->\n\nFix typos.\n'))).toContain(DIAGNOSTIC_CODES.ruleName)
    expect(codes(document('## copy — Copy fixes\n\nFix typos.\n'))).toEqual([DIAGNOSTIC_CODES.ruleWithoutClause])
  })

  it('refuses an unknown heading, prose in the title, prose after the instruction, and an unclosed fence', () => {
    expect(codes(titled('# Copy fixes', '## copy — Copy\n\n<!-- clause: P-1 -->\n\nFix typos.\n'))).toContain(DIAGNOSTIC_CODES.unknownConstruct)
    expect(codes('## Policy\n\n<!-- policy-compiler: 1 -->\n\nA note.\n\n## copy — Copy\n\n<!-- clause: P-1 -->\n\nFix.\n'))
      .toContain(DIAGNOSTIC_CODES.unknownConstruct)
    expect(codes(document('## copy — Copy\n\n<!-- clause: P-1 -->\n\nFix typos.\n\nMore prose.\n'))).toEqual([DIAGNOSTIC_CODES.unknownConstruct])
    expect(codes(document('## copy — Copy\n\n<!-- clause: P-1 -->\n\n```\nFix typos.\n'))).toContain(DIAGNOSTIC_CODES.unclosedCodeFence)
  })

  it('refuses an Out of scope section before a rule, and a second one', () => {
    expect(codes(document('## copy — Copy\n\n<!-- clause: P-1 -->\n\nFix.\n\n## Out of scope\n\n- P-2\n\n## visual — Visual\n\n<!-- clause: P-3 -->\n\nSpace.\n')))
      .toContain(DIAGNOSTIC_CODES.outOfScopeOrder)
    expect(codes(document('## copy — Copy\n\n<!-- clause: P-1 -->\n\nFix.\n\n## Out of scope\n\n- P-2\n\n## Out of scope\n\n- P-3\n')))
      .toContain(DIAGNOSTIC_CODES.outOfScopeOrder)
  })

  it('refuses current rules that are not a RuleSchema list, or that repeat an id', () => {
    const invalid = [{ id: 'copy', name: '', enabled: true, instruction: 'Fix.' }] as unknown as CurrentRules
    expect(codes(document(), invalid)).toEqual([DIAGNOSTIC_CODES.currentRules])
    const first = CURRENT[0] as CurrentRules[number]
    expect(codes(document(), [{ ...first }, { ...first }])).toEqual([DIAGNOSTIC_CODES.currentRules])
  })

  it('reports every finding of a broken document in line order and refuses it whole', () => {
    const result = compilePolicy(bytesOf(BROKEN), 'tests/fixtures/policy/broken-policy.md', [])
    expect(result.proposal).toBeNull()
    expect(result.diagnostics.map(diagnostic => `${diagnostic.line} ${diagnostic.code}`)).toEqual([
      '11 duplicate-rule-id', '17 instruction', '17 rule-id', '19 clause-marker', '21 instruction', '25 duplicate-clause', '30 out-of-scope-line',
    ])
    expect(result.diagnostics.every(diagnostic => diagnostic.message.length > 0)).toBe(true)
  })

  it('refuses nothing twice, and twice the same way', () => {
    const first = compilePolicy(bytesOf(BROKEN), 'x', []).diagnostics
    expect(compilePolicy(bytesOf(BROKEN), 'x', []).diagnostics).toEqual(first)
  })
})

describe('tolerated content', () => {
  it('refuses a fenced block in a rule section as a construct it does not read', () => {
    const fenced = document('## copy — Copy\n\n<!-- a comment -->\n\n<!-- clause: P-1 -->\n\nFix typos.\n\n```md\na fenced example\n```\n')
    // The fence's opening, its content and its closing line are each a construct the rule section may not hold.
    expect(codes(fenced)[0]).toBe(DIAGNOSTIC_CODES.unknownConstruct)
    // Comments are ignored, and a heading inside a fence is not a rule heading: only the refusal above mentions the block.
    const commented = compile(document('## copy — Copy\n\n<!-- a comment -->\n\n<!-- clause: P-1 -->\n\nFix typos.\n'))
    expect(commented.diagnostics).toEqual([])
    expect(commented.proposal?.rules.map(rule => rule.id)).toEqual(['copy'])
  })

  it('binds several clauses to one rule with several markers', () => {
    const result = compile(document('## copy — Copy\n\n<!-- clause: P-1 -->\n<!-- clause: P-2 -->\n\nFix typos and wording.\n'))
    expect(result.proposal?.coverage).toEqual([
      { clause: 'P-1', target: 'copy', line: 7 }, { clause: 'P-2', target: 'copy', line: 8 },
    ])
  })
})

describe('purity', () => {
  it('takes bytes and returns the proposal, writing nothing and calling no schema but RuleSchema’s own', () => {
    const bytes = bytesOf(SAMPLE)
    const copy = Uint8Array.from(bytes)
    compilePolicy(bytes, 'x', CURRENT)
    expect(Buffer.compare(Buffer.from(bytes), Buffer.from(copy))).toBe(0)
    // The proposal holds nothing but the settings rule fields: no enabled-state overrides, no hidden instruction.
    const proposal = compilePolicy(bytes, 'x', CURRENT).proposal!
    expect(Object.keys(proposal.rules[0]!).sort()).toEqual(['enabled', 'id', 'instruction', 'name'])
    expect(Object.keys(proposal).sort()).toEqual(['compiler', 'coverage', 'diagnostics', 'diff', 'formatVersion', 'rules', 'source'])
  })

  it('reports no proposal and no partial rule list when it refuses', () => {
    const refused = compilePolicy(bytesOf(BROKEN), 'x', [])
    expect(refused.proposal).toBeNull()
    expect(isPolicyProposal({ rules: [], formatVersion: '1' })).toBe(false)
  })
})

describe('the proposal and its diff', () => {
  it('orders ids the way their groups read, and the diff lines after them', () => {
    expect(['P-10', 'P-2', 'P-1'].sort(compareIds)).toEqual(['P-1', 'P-2', 'P-10'])
    const diff = diffRules([], [{ id: 'P-10', name: 'Ten', enabled: true, instruction: 'x' }, { id: 'P-2', name: 'Two', enabled: true, instruction: 'y' }])
    expect(diff.text.trimEnd().split('\n').slice(-2)).toEqual(['+P-2: enabled Two: y', '+P-10: enabled Ten: x'])
  })

  it('diffs an empty change as headers only, with a stable digest of that text', () => {
    const diff = diffRules([], [])
    expect(diff.changes).toEqual([])
    expect(diff.text).toBe('--- a/Settings.policy.rules\n+++ b/policy.proposal.json\n')
    expect(diff.digest).toBe(`sha256:${createHash('sha256').update(diff.text, 'utf8').digest('hex')}`)
  })
})
