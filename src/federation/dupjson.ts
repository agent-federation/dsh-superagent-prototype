/**
 * Duplicate-aware reading of the raw JSON of federation trust documents (018, section 11).
 *
 * `JSON.parse` keeps the last member of a repeated object key and silently discards the others, so Zod and every check downstream of it see a
 * value the raw bytes never described uniquely. A trust pin, a signed `trust-update` or a `trust-transition` must not be read that way: this
 * module walks the raw text first, decodes every member name (`"inst\u0061nceId"` and `"instanceId"` are the same name) and refuses a name
 * repeated inside any object at any depth before a parser can hide it. It is a checker, not a parser: it never builds values.
 */

/** A refusal of the raw text: `path` locates the offending object and `member` names the repeated member. */
export interface DuplicateMember {
  readonly path: string
  readonly member: string
}

/** Every member name seen in one object, with the offset of its first occurrence. */
interface ObjectScope {
  readonly path: string
  readonly names: Set<string>
}

const WHITESPACE = /[\t\n\r ]/
const HEX4 = /^[0-9a-fA-F]{4}$/
/** Bounds recursion, so a hostile document cannot exhaust the stack. */
const MAX_DEPTH = 64

/** Decodes one JSON string starting at `start` (the opening quote); returns its value and the index after the closing quote. */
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

/** The index of the first non-whitespace character at or after `start`. */
const skip = (text: string, start: number): number => {
  let index = start
  while (index < text.length && WHITESPACE.test(text[index]!)) index += 1
  return index
}

/**
 * Scans one value and returns the index just past it. Every object gets its own scope, so a name repeated in a nested object is refused at
 * that object's path and the same name in a sibling object is not a duplicate.
 */
function scanValue(text: string, start: number, path: string, duplicates: DuplicateMember[], depth: number): number {
  if (depth > MAX_DEPTH) throw new Error(`JSON nesting is deeper than ${MAX_DEPTH} levels`)
  const char = text[start]
  if (char === '{') {
    const scope: ObjectScope = { path, names: new Set<string>() }
    let index = skip(text, start + 1)
    if (text[index] === '}') return index + 1
    for (;;) {
      index = skip(text, index)
      if (text[index] !== '"') throw new Error(`expected an object member name at ${index}`)
      const name = readString(text, index)
      if (scope.names.has(name.value)) duplicates.push({ path, member: name.value })
      scope.names.add(name.value)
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
  if (number && !/^-?[0-9]/.test(text.slice(start + number[0].length))) return start + number[0].length
  if (number) throw new Error(`a number followed by a member character at ${start}`)
  throw new Error(`unexpected token at ${start}`)
}

/**
 * Every repeated object member name in `text`, in document order, compared on **decoded** names (empty when the text has none). Throws when the
 * text is not exactly one JSON value, so a caller that needs a parseable document can refuse it before `JSON.parse` ever runs.
 */
export function duplicateMembers(text: string): DuplicateMember[] {
  const duplicates: DuplicateMember[] = []
  const end = scanValue(text, skip(text, 0), '$', duplicates, 0)
  if (skip(text, end) !== text.length) throw new Error('trailing bytes after the JSON value')
  return duplicates
}

/** The index just past the first JSON value of `text`, which may be followed by more values. Throws when it holds none. */
export function firstValueEnd(text: string): number {
  return scanValue(text, skip(text, 0), '$', [], 0)
}
