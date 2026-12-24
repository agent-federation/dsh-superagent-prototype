/**
 * Duplicate-member detection for the federation trust documents (018, section 11).
 *
 * `JSON.parse` keeps the last member of a repeated object key and silently discards the others, so Zod and every check downstream of it see
 * a value that the raw bytes never described uniquely. A trust pin or a signed trust document must not be read that way: this tokenizer walks the
 * raw bytes first and refuses a repeated member name inside any object. It is a validator, not a parser; it does not build values.
 */

/** A refusal of the raw text; `path` locates the offending object and `member` names the repeated key. */
export interface DuplicateMember {
  readonly path: string
  readonly member: string
}

const WHITESPACE = /[\t\n\r ]/
const HEX4 = /^[0-9a-fA-F]{4}$/

/** Reads one JSON string starting at `start` (which holds the opening quote) and returns its decoded value and the next index. */
function readString(text: string, start: number): { value: string; next: number } {
  let index = start + 1
  let value = ''
  let chunkStart = index
  while (index < text.length) {
    const char = text[index]!
    if (char === '"') {
      value += text.slice(chunkStart, index)
      return { value, next: index + 1 }
    }
    if (char === '\\') {
      value += text.slice(chunkStart, index)
      const escape = text[index + 1]
      if (escape === undefined) throw new Error('unterminated escape in a JSON string')
      if (escape === 'u') {
        const hex = text.slice(index + 2, index + 6)
        if (!HEX4.test(hex)) throw new Error('malformed \\u escape in a JSON string')
        value += String.fromCharCode(Number.parseInt(hex, 16))
        index += 6
      } else if ('"\\/bfnrt'.includes(escape)) {
        value += escape === 'b' ? '\b' : escape === 'f' ? '\f' : escape === 'n' ? '\n' : escape === 'r' ? '\r' : escape === 't' ? '\t' : escape
        index += 2
      } else throw new Error('unknown escape in a JSON string')
      chunkStart = index
      continue
    }
    if (char < ' ') throw new Error('unescaped control character in a JSON string')
    index += 1
  }
  throw new Error('unterminated JSON string')
}

const skip = (text: string, start: number): number => {
  let index = start
  while (index < text.length && WHITESPACE.test(text[index]!)) index += 1
  return index
}

/** Scans one value; returns the next index. Objects are scanned for duplicate members, every object is a new scope. */
function scanValue(text: string, start: number, path: string, duplicates: DuplicateMember[], depth: number): number {
  if (depth > 64) throw new Error('JSON nesting is deeper than 64 levels')
  const char = text[start]
  if (char === '{') {
    const members = new Set<string>()
    let index = skip(text, start + 1)
    if (text[index] === '}') return index + 1
    for (;;) {
      index = skip(text, index)
      if (text[index] !== '"') throw new Error(`expected an object member name at ${index}`)
      const name = readString(text, index)
      if (members.has(name.value)) duplicates.push({ path, member: name.value })
      members.add(name.value)
      index = skip(text, name.next)
      if (text[index] !== ':') throw new Error(`expected ':' at ${index}`)
      index = scanValue(text, skip(text, index + 1), `${path}.${name.value}`, duplicates, depth + 1)
      index = skip(text, index)
      if (text[index] === ',') { index += 1; continue }
      if (text[index] === '}') return index + 1
      throw new Error(`expected ',' or '}' at ${index}`)
    }
  }
  if (char === '[') {
    let index = skip(text, start + 1)
    if (text[index] === ']') return index + 1
    for (let item = 0; ; item += 1) {
      index = scanValue(text, skip(text, index), `${path}[${item}]`, duplicates, depth + 1)
      index = skip(text, index)
      if (text[index] === ',') { index = skip(text, index + 1); continue }
      if (text[index] === ']') return index + 1
      throw new Error(`expected ',' or ']' at ${index}`)
    }
  }
  if (char === '"') return readString(text, start).next
  if (text.startsWith('true', start)) return start + 4
  if (text.startsWith('false', start)) return start + 5
  if (text.startsWith('null', start)) return start + 4
  const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(start))
  if (number) return start + number[0].length
  throw new Error(`unexpected token at ${start}`)
}

/**
 * Returns every repeated object member name in `text` (empty when the text has none). Throws when the text is not one JSON value, so a caller
 * that needs a parseable document can treat the throw as `invalid_schema` before `JSON.parse` ever runs.
 */
export function duplicateMembers(text: string): DuplicateMember[] {
  const duplicates: DuplicateMember[] = []
  const start = skip(text, 0)
  const end = scanValue(text, start, '$', duplicates, 0)
  if (skip(text, end) !== text.length) throw new Error('trailing bytes after the JSON value')
  return duplicates
}

/** One object of a JSON text that may hold several concatenated values (as the fixtures directory does). */
export function firstValueEnd(text: string): number {
  return scanValue(text, skip(text, 0), '$', [], 0)
}
