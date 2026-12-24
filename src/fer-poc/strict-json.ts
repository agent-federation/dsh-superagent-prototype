/**
 * Duplicate-aware JSON parsing for untrusted Stage A input.
 *
 * `JSON.parse` is last-wins for duplicate member names: a payload can show one value to a
 * validator and another to a raw-bytes digest. This module rejects duplicates before parsing, so
 * every value the validator acts on has exactly one spelling in the bytes.
 */

export class StrictJsonError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StrictJsonError'
  }
}

/**
 * Parse one JSON text, rejecting duplicate object member names at any depth.
 *
 * The scan validates the shape first and then hands the same text to `JSON.parse`, so the value
 * the caller receives is the value the scan accepted.
 */
export function parseStrictJson(text: string): unknown {
  assertNoDuplicateMembers(text)
  return JSON.parse(text)
}

/** Reject duplicate member names; the scan rejects malformed structure too. */
export function assertNoDuplicateMembers(text: string): void {
  let index = 0
  const skipWhitespace = (): void => {
    while (index < text.length && ' \t\n\r'.includes(text[index]!)) index += 1
  }
  const fail = (message: string): never => {
    throw new StrictJsonError(`${message} at offset ${index}`)
  }
  const readStringToken = (): string => {
    const start = index
    index += 1
    while (index < text.length) {
      const character = text[index]!
      if (character === '\\') { index += 2; continue }
      index += 1
      if (character === '"') {
        try {
          return JSON.parse(text.slice(start, index)) as string
        } catch {
          return fail('unterminated or invalid string')
        }
      }
    }
    return fail('unterminated string')
  }
  const readPrimitive = (): void => {
    while (index < text.length && !' \t\n\r,]}'.includes(text[index]!)) index += 1
  }
  const readValue = (): void => {
    skipWhitespace()
    const character = text[index]
    if (character === '{') { readObject(); return }
    if (character === '[') { readArray(); return }
    if (character === '"') { readStringToken(); return }
    readPrimitive()
  }
  const readObject = (): void => {
    index += 1
    const members = new Set<string>()
    skipWhitespace()
    if (text[index] === '}') { index += 1; return }
    for (;;) {
      skipWhitespace()
      if (text[index] !== '"') fail('expected a member name')
      const name = readStringToken()
      if (members.has(name)) fail(`duplicate member ${JSON.stringify(name)}`)
      members.add(name)
      skipWhitespace()
      if (text[index] !== ':') fail('expected ":"')
      index += 1
      readValue()
      skipWhitespace()
      if (text[index] === ',') { index += 1; continue }
      if (text[index] === '}') { index += 1; return }
      fail('expected "," or "}"')
    }
  }
  const readArray = (): void => {
    index += 1
    skipWhitespace()
    if (text[index] === ']') { index += 1; return }
    for (;;) {
      readValue()
      skipWhitespace()
      if (text[index] === ',') { index += 1; continue }
      if (text[index] === ']') { index += 1; return }
      fail('expected "," or "]"')
    }
  }

  skipWhitespace()
  if (index >= text.length) fail('empty input')
  readValue()
  skipWhitespace()
  if (index !== text.length) fail('trailing data')
}
