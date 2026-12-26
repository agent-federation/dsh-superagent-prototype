/**
 * A deliberately small YAML reader, for the one thing the workflow tests need: reading `.github/workflows/*.yml` as a
 * document to assert its shape (triggers, permissions, jobs, steps), without adding a YAML parser to the dependency tree.
 * This module is not a general YAML implementation, and it says so: it reads the subset this repository's workflows are
 * written in — block mappings and sequences, a sequence at its key's own column, a sequence item's mapping entries either
 * aligned with the key after the dash or at the dash's column, literal (`|`, `|-`, `>`, `>-`) blocks, one-line flow
 * sequences and mappings, single- and double-quoted scalars, plain scalars with a trailing comment, and
 * `true`/`false`/numbers/`null` — and refuses what it cannot read faithfully (anchors, aliases, tags, document markers,
 * tab indentation, a flow collection left open) rather than guessing.
 *
 * Each block is read between its start and its end line, so a value's block is exactly the lines inside its parent, and the
 * caller's position after reading it is the parent's next line. Anything it cannot place is a {@link WorkflowYamlError}
 * with the line number, so a workflow the tests cannot read fails them loudly instead of being asserted against a wrong
 * document.
 */

/** A value this reader produces: a mapping, a sequence, or a scalar. */
export type YamlValue = null | boolean | number | string | YamlValue[] | { [key: string]: YamlValue }

/** A line the reader cannot read faithfully, with the 1-based line number and the sentence a person can act on. */
export class WorkflowYamlError extends Error {
  readonly line: number
  constructor(line: number, message: string) {
    super(`line ${line}: ${message}`)
    this.name = 'WorkflowYamlError'
    this.line = line
  }
}

interface Line {
  /** 0-based index in the source, for the error message. */
  index: number
  indent: number
  text: string
  blank: boolean
}

/** An entry of a block mapping, as the sequence reader stages it for a nested mapping. */
interface Entry { key: string; value: YamlValue }

/** A construct this reader refuses: an anchor, an alias, a tag or a document marker would change the meaning silently. */
const REFUSED = [/^\s*---\s*$/, /^\s*\.\.\.\s*$/, /(?:^|\s)&[A-Za-z0-9_-]+\s/, /(?:^|\s)\*[A-Za-z0-9_-]+/, /(?:^|\s)![A-Za-z]/]

/** A line's block-scalar header: a mapping entry whose value is `|`, `|-`, `>` or `>-`. */
const BLOCK_HEADER = /^[^#]*:\s*[|>][+-]?\s*(#.*)?$/

function linesOf(source: string): Line[] {
  const raw = source.split('\n').map(line => line.replace(/\r$/, ''))
  // The scan for refused constructs skips the lines a block scalar owns: those are content, which may hold a tab or a `*`
  // that means nothing, and they are found the way the parser finds them, by the header's indentation.
  const owned: boolean[] = []
  let owner: number | null = null
  for (const line of raw) {
    const text = line.trimStart()
    const indent = line.length - text.length
    if (owner !== null) {
      if (text === '' || indent > owner) { owned.push(true); continue }
      owner = null
    }
    owned.push(false)
    if (BLOCK_HEADER.test(text)) owner = indent
  }
  return raw.map((line, index) => {
    const text = line.trimStart()
    if (!owned[index]) {
      for (const pattern of REFUSED) if (pattern.test(line)) throw new WorkflowYamlError(index + 1, `this reader does not read ${JSON.stringify(text)}`)
      // A tab is not indentation in YAML and not a separator here: content lines may hold one, but a line that starts
      // with one is a document this reader cannot place.
      const first = /^[ \t]*/.exec(line)?.[0] ?? ''
      if (first.includes('\t')) throw new WorkflowYamlError(index + 1, 'a tab is not YAML indentation')
    }
    const indent = line.length - text.length
    return { index, indent, text, blank: text === '' || text.startsWith('#') }
  })
}

/** Removes a trailing `#` comment that starts after whitespace and outside quotes. */
function stripComment(value: string): string {
  let quote: string | null = null
  for (let at = 0; at < value.length; at++) {
    const character = value[at]!
    // A backslash escapes the next character inside a double-quoted scalar, so \" does not end the quote.
    if (character === '\\' && quote === '"') { at++; continue }
    if (quote !== null) { if (character === quote) quote = null; continue }
    if (character === '"' || character === "'") { quote = character; continue }
    if (character === '#' && (at === 0 || value[at - 1] === ' ')) return value.slice(0, at).trimEnd()
  }
  return value
}

/** Splits a one-line flow value at its top-level commas. */
function splitFlow(value: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let at = 0; at < value.length; at++) {
    const character = value[at]!
    if (character === '\\' && quote === '"') { at++; continue }
    if (quote !== null) { if (character === quote) quote = null; continue }
    if (character === '"' || character === "'") { quote = character; continue }
    if (character === '[' || character === '{') depth++
    if (character === ']' || character === '}') depth--
    if (character === ',' && depth === 0) { parts.push(value.slice(start, at)); start = at + 1 }
  }
  parts.push(value.slice(start))
  return parts.map(part => part.trim()).filter(part => part.length > 0)
}

/** Reads one scalar value: a plain scalar, a quoted one, or a one-line flow collection. */
export function scalarValue(raw: string, line: number): YamlValue {
  const value = stripComment(raw).trim()
  if (value === '' || value === '~' || value === 'null') return null
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?[0-9]+$/.test(value)) return Number(value)
  if (value.startsWith("'")) {
    if (value.length < 2 || !value.endsWith("'")) throw new WorkflowYamlError(line, `unterminated single-quoted scalar: ${value}`)
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (value.startsWith('"')) {
    if (value.length < 2 || !value.endsWith('"')) throw new WorkflowYamlError(line, `unterminated double-quoted scalar: ${value}`)
    return JSON.parse(value) as string // NOSONAR(S7639): a double-quoted YAML scalar is a JSON string; one this reader cannot parse by that rule is refused rather than read
  }
  if (value.startsWith('[')) {
    if (!value.endsWith(']')) throw new WorkflowYamlError(line, `a flow sequence must close on its own line: ${value}`)
    return splitFlow(value.slice(1, -1)).map(part => scalarValue(part, line))
  }
  if (value.startsWith('{')) {
    if (!value.endsWith('}')) throw new WorkflowYamlError(line, `a flow mapping must close on its own line: ${value}`)
    const map: { [key: string]: YamlValue } = {}
    for (const part of splitFlow(value.slice(1, -1))) {
      const at = part.indexOf(':')
      if (at <= 0) throw new WorkflowYamlError(line, `a flow mapping entry has no key: ${part}`)
      map[part.slice(0, at).trim()] = scalarValue(part.slice(at + 1), line)
    }
    return map
  }
  return value
}

/** The first key of a `key: value` line, or `''` when the line is a scalar (`- x`, `a/b`, `*x`). */
function firstKeyOf(text: string): string {
  const quoted = /^(['"])(.*?)\1\s*:(\s|$)/.exec(text)
  if (quoted !== null) return quoted[2]!
  const at = text.indexOf(':')
  if (at <= 0) return ''
  if (text[at + 1] !== undefined && text[at + 1] !== ' ') return ''
  const key = text.slice(0, at)
  if (key.includes(' ') || /^[-[\]+*&!|>%@`]/.test(key)) return ''
  return key
}

/** The value after the colon of a `key: value` line: from the first colon at or after the key. */
function valueOf(text: string, key: string): string {
  const quoted = text.startsWith('"') || text.startsWith("'")
  return text.slice(text.indexOf(':', quoted ? key.length + 1 : key.length) + 1).trimStart()
}

/** Reads a YAML document into mappings, sequences and scalars. */
export function parseWorkflowYaml(source: string): YamlValue {
  const lines = linesOf(source)

  /** The index of the first non-blank line at or after `from`, or -1 before `end`. */
  function peek(from: number, end: number): number {
    for (let at = from; at < end; at++) if (!lines[at]!.blank) return at
    return -1
  }

  /** The end of a block that starts at `start` inside `[start, end)`: the first line at or above its indentation. */
  function blockEnd(start: number, end: number, indent: number): number {
    for (let at = start; at < end; at++) {
      const line = lines[at]!
      if (!line.blank && line.indent < indent) return at
    }
    return end
  }

  /** Reads the value of a `key: <raw>` entry whose entries are at `indent`, between `start` and `end`. */
  function value(raw: string, indent: number, start: number, end: number, line: number): YamlValue {
    if (raw.startsWith('|') || raw.startsWith('>')) {
      const header = stripComment(raw).trim()
      if (!/^[|>][+-]?$/.test(header)) throw new WorkflowYamlError(line, `unsupported block scalar header ${header}`)
      // A folded scalar (`>`) joins its lines with one space, as YAML does; a literal one keeps its line breaks.
      const text = blockScalar(start, end, indent).replace(header.startsWith('>') ? /\n+/g : /$^/, ' ')
      return header.endsWith('-') ? text : `${text}\n`
    }
    if (stripComment(raw).trim() !== '') return scalarValue(raw, line)
    const at = peek(start, end)
    if (at < 0 || lines[at]!.indent <= indent) return null
    return lines[at]!.text.startsWith('- ') ? sequence(at, end, lines[at]!.indent) : mapping(at, end, lines[at]!.indent)
  }

  /** The text of a block scalar: every line between `start` and `end` indented deeper than `indent`. */
  function blockScalar(start: number, end: number, indent: number): string {
    const collected: string[] = []
    let size = -1
    for (let at = start; at < end; at++) {
      const line = lines[at]!
      if (line.text === '') { collected.push(''); continue }
      if (line.indent <= indent) break
      if (size < 0) size = line.indent
      collected.push(' '.repeat(line.indent - size) + line.text)
    }
    while (collected.length > 0 && collected[collected.length - 1] === '') collected.pop()
    return collected.join('\n')
  }

  /** Reads a block mapping between `start` and `end` whose keys are at `indent`. */
  function mapping(start: number, end: number, indent: number, staged?: Entry[]): { [key: string]: YamlValue } {
    return mappingBody(start, end, indent, staged)
  }


  /** The mapping's entries in source order: `staged` first (an item's dash line), then the lines between `start` and `end`. */
  function mappingBody(start: number, end: number, indent: number, staged?: Entry[]): { [key: string]: YamlValue } {
    // The same line object is read once per mapping level: a nested value's walk reports its first line to its parent, which
    // must read that line itself. Only a line read twice at the same level is a loop, and that is an input the reader refuses.
    let lastLine = -1
    const map: { [key: string]: YamlValue } = {}
    // The dash-line key first, so an item reads in the order it is written.
    if (staged !== undefined && staged.length > 0) { for (const entry of staged) map[entry.key] = entry.value }
    let at = start
    // A sequence may sit at its key's own column: `paths:` then `- package.json` at the same indentation.
    let open: string | null = null
    while (true) {
      const index = peek(at, end)
      if (index < 0) break
      // The next line of this mapping; every entry advances past its own value's block.
      at = index
      if (index === lastLine) throw new WorkflowYamlError(lines[index]!.index + 1, 'a mapping entry does not advance, so this block cannot be read')
      lastLine = index
      const line = lines[index]!
      if (line.indent < indent) break
      if (line.indent > indent) throw new WorkflowYamlError(line.index + 1, `unexpected indentation ${line.indent} inside a mapping at ${indent}`)
      if (line.text.startsWith('- ')) {
        if (open === null) break
        map[open] = sequence(index, end, indent)
        at = blockEnd(index, end, indent)
        open = null
        continue
      }
      const key = firstKeyOf(line.text)
      if (key === '') throw new WorkflowYamlError(line.index + 1, `not a mapping entry: ${line.text}`)
      const raw = valueOf(line.text, key)
      at = index + 1
      // A block scalar owns every indented line after it, whatever their columns: that block is one value, not a block.
      const scalar = raw.startsWith('|') || raw.startsWith('>')
      const scalarEnd = scalar ? blockEnd(at, end, indent + 1) : at
      map[key] = value(raw, indent, at, end, line.index + 1)
      // A value's own block is everything indented deeper than this mapping; the next line to read is after it, or the key
      // is left open for a sequence at this mapping's column.
      const first = peek(at, end)
      if (scalar) at = scalarEnd
      else if (stripComment(raw).trim() === '' && first >= 0 && lines[first]!.indent > indent) at = blockEnd(first, end, lines[first]!.indent)
      // A block scalar is followed by this mapping's next entry at its own column: the walk may look one block ahead for an
      // open key's sequence, but a block scalar never owns the entry after it.
      const following = peek(at, end)
      open = stripComment(raw).trim() === '' && following >= 0 && lines[following]!.indent === indent && lines[following]!.text.startsWith('- ')
        ? key
        : null
    }
    return map
  }

  /** Reads a block sequence between `start` and `end` whose dashes are at `indent`. */
  function sequence(start: number, end: number, indent: number): YamlValue[] {
    const list: YamlValue[] = []
    let at = start
    while (true) {
      const index = peek(at, end)
      if (index < 0) break
      const line = lines[index]!
      if (line.indent !== indent || !line.text.startsWith('- ')) break
      const rest = line.text.slice(2)
      if (rest.trim() === '' || rest.startsWith('#')) {
        const inner = peek(index + 1, end)
        if (inner < 0 || lines[inner]!.indent <= indent) { list.push(null); at = index + 1; continue }
        const innerIndent = lines[inner]!.indent
        const innerEnd = blockEnd(inner, end, innerIndent)
        list.push(lines[inner]!.text.startsWith('- ') ? sequence(inner, innerEnd, innerIndent) : mapping(inner, innerEnd, innerIndent))
        at = innerEnd
        continue
      }
      const key = firstKeyOf(rest)
      if (key === '') { list.push(scalarValue(rest, line.index + 1)); at = index + 1; continue }
      // The item's mapping: this dash line's key, and every line after it before the next dash of this sequence.
      const raw = valueOf(rest, key)
      let itemEnd = index + 1
      while (itemEnd < end) {
        const candidate = lines[itemEnd]!
        if (!candidate.blank && candidate.indent <= indent) break
        itemEnd++
      }
      const firstFollow = peek(index + 1, itemEnd)
      const column = firstFollow < 0 ? indent + 2 : Math.max(lines[firstFollow]!.indent, indent + 2)
      const firstValue = raw === '' && firstFollow >= 0 && lines[firstFollow]!.text.startsWith('- ') && lines[firstFollow]!.indent === column
        ? sequence(firstFollow, itemEnd, column)
        : value(raw, column, index + 1, itemEnd, line.index + 1)
      // The rest of the item: its other entries, read the same way, bounded by the item's end.
      const staged = mapping(firstFollow < 0 ? itemEnd : firstFollow, itemEnd, column, [{ key, value: firstValue }])
      list.push(staged)
      at = itemEnd
    }
    return list
  }


  const root = peek(0, lines.length)
  if (root < 0) return null
  if (lines[root]!.indent !== 0) throw new WorkflowYamlError(lines[root]!.index + 1, 'a document starts at column 0')
  return lines[root]!.text.startsWith('- ') ? sequence(root, lines.length, 0) : mapping(root, lines.length, 0)
}
