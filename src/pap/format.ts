/**
 * The PAP v0.1 primitives this producer needs, reimplemented from the RFC rather than imported (`#216`, `docs/020`).
 *
 * The verifier is a separate project and stays one: nothing here imports `@agent-federation/pap-verifier`, its producer or any
 * federation package, and no runtime dependency is added. What this module owns is the producer half — the strict-JSON reading
 * of the RFC's I-JSON subset, the RFC 8785 canonical form, the domain-separated digests and the length-prefixed framing of
 * section 5 — so the package this host writes is one the pinned `pap` CLI verifies rather than one this host says is fine.
 *
 * The RFC is normative where this file is terse: `H(domain, octets) = SHA-256(ASCII(domain) || 0x00 || octets)` (5.2), an
 * object member order by UTF-16 code unit (5.3.1), integers only (5.3.1), and the record framing of section 5.2.
 */
import { createHash } from 'node:crypto'

/** The PAP version this producer writes; a verifier that supports another minor refuses the package instead of guessing. */
export const PAP_VERSION = '0.1' as const
/** The one manifest file name of a v0.1 package (RFC 4.2). */
export const MANIFEST_FILE = 'assurance-package.json' as const
/** The manifest's media type, also the DSSE payload type of a signed manifest (RFC 4.4, Appendix F.10). */
export const MANIFEST_MEDIA_TYPE = 'application/vnd.pap.manifest.v0.1+json' as const
/** The claim-file contract version every claim file carries (RFC 4.7). */
export const CLAIMS_VERSION = '0.1' as const
/** The three checks v0.1 defines; a package declares which of them it asks for (RFC 8.1). */
export const CHECK_IDS = ['pap.check.digest-integrity/1', 'pap.check.source-quote/1', 'pap.check.relation-consistency/1'] as const
export type PapCheckId = typeof CHECK_IDS[number]
/** The domains (RFC 5.2) this producer uses; a digest taken without its domain is a different digest, never a compatible one. */
export const DOMAINS = {
  package: 'pap.package.v1',
  artifact: 'pap.artifact.v1',
  source: 'pap.source.raw.v1',
  inputFile: 'pap.input.file.v1',
  inputSet: 'pap.input.set.v1',
  claims: 'pap.claims.v1',
  quote: 'pap.quote.v1',
} as const

const DIGEST = /^sha256:[0-9a-f]{64}$/
/** A PAP digest as it appears in a manifest; the algorithm is always SHA-256 in v0.1 (RFC 5.2). */
export const isPapDigest = (value: unknown): value is string => typeof value === 'string' && DIGEST.test(value)

/** A refusal of a value PAP v0.1 cannot serialize or hash. `code` is stable so a caller can name the defect. */
export class PapFormatError extends Error {
  readonly code: 'not_json' | 'duplicate_member' | 'invalid_utf8' | 'fraction' | 'out_of_range' | 'lone_surrogate' | 'cycle' | 'unsupported_value'
  constructor(code: PapFormatError['code'], message: string) {
    super(message)
    this.name = 'PapFormatError'
    this.code = code
  }
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const byCodeUnit = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)
const QUOTE = String.fromCharCode(34)
const BACKSLASH = String.fromCharCode(92)
const COLON = String.fromCharCode(58)
const COMMA = String.fromCharCode(44)
const OPEN_OBJECT = String.fromCharCode(123)
const OPEN_ARRAY = String.fromCharCode(91)
const CLOSE_OBJECT = String.fromCharCode(125)
const CLOSE_ARRAY = String.fromCharCode(93)

/** RFC 8785 canonical JSON over the I-JSON subset of RFC 5.3.1: sorted members, integer numbers only, no lone surrogates. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  switch (typeof value) {
    case 'boolean': return value ? 'true' : 'false'
    case 'number':
      if (!Number.isFinite(value)) throw new PapFormatError('not_json', 'a value is not a finite number')
      if (!Number.isInteger(value) || Object.is(value, -0)) throw new PapFormatError('fraction', 'PAP allows integers only, and no -0')
      if (value > Number.MAX_SAFE_INTEGER || value < -Number.MAX_SAFE_INTEGER) throw new PapFormatError('out_of_range', 'an integer exceeds the I-JSON range')
      return String(value)
    case 'string':
      if (LONE_SURROGATE.test(value)) throw new PapFormatError('lone_surrogate', 'a string holds a lone surrogate, which PAP cannot canonicalize')
      return JSON.stringify(value)
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`
      const record = value as Record<string, unknown>
      const members = Object.keys(record).sort(byCodeUnit).map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      return `{${members.join(',')}}`
    }
    default: throw new PapFormatError('unsupported_value', `a value is a ${typeof value}, which PAP cannot serialize`)
  }
}

/** The bytes a claim file is: its canonical JSON and one terminating LF (the form of Appendix E.2 and E.4). */
export const canonicalBytes = (value: unknown): Buffer => Buffer.from(`${canonicalJson(value)}\n`, 'utf8')

/** `H(domain, octets)` of RFC 5.2. */
export function digest(domain: string, octets: Buffer | string): string {
  const bytes = typeof octets === 'string' ? Buffer.from(octets, 'utf8') : octets
  return `sha256:${createHash('sha256').update(domain, 'utf8').update(Buffer.from([0x00])).update(bytes).digest('hex')}`
}

/**
 * Reads JSON strictly: UTF-8 only, no repeated member name anywhere, and no value outside the I-JSON subset. PAP reads only
 * JSON it can canonicalize, so a repeated member is refused before a value is chosen for it.
 */
export function parseStrictJson(bytes: Buffer | string, label = 'JSON'): unknown {
  const text = typeof bytes === 'string' ? bytes : bytes.toString('utf8')
  if (typeof bytes !== 'string' && !Buffer.from(text, 'utf8').equals(bytes)) throw new PapFormatError('invalid_utf8', `${label} is not valid UTF-8`)
  const duplicates = duplicateMembers(text)
  if (duplicates.length > 0) throw new PapFormatError('duplicate_member', `${label} repeats member ${duplicates[0]}`)
  let value: unknown
  try { value = JSON.parse(text) } catch (error) { throw new PapFormatError('not_json', `${label} is not JSON: ${error instanceof Error ? error.message : String(error)}`) }
  assertCanonical(value, label)
  return value
}

/** Refuses a parsed value the canonicalizer cannot write: a lone surrogate is the only one JSON.parse can produce. */
function assertCanonical(value: unknown, path: string): void {
  if (typeof value === 'string') {
    if (LONE_SURROGATE.test(value)) throw new PapFormatError('lone_surrogate', `${path} holds a lone surrogate`)
    return
  }
  if (value === null || typeof value !== 'object') return
  if (Array.isArray(value)) value.forEach((item, index) => assertCanonical(item, `${path}[${index}]`))
  else for (const [key, item] of Object.entries(value)) assertCanonical(item, `${path}.${key}`)
}

/** A JSON string token decoded to its value, so `"a"` and `"\\u0061"` name one member. */
const unescape = (token: string): string => { try { return JSON.parse(token) as string } catch { return token } }

/**
 * Member names repeated inside any object of a JSON text, in order of appearance. A scan, not a parse: it tracks the container
 * stack so a repeated word inside a string value or an array is not a repeat, and it never executes or materializes the text.
 */
export function duplicateMembers(text: string): string[] {
  const duplicates: string[] = []
  const objects: (Set<string> | undefined)[] = []
  let expectingKey = false
  let index = 0
  /** The index just past the string that starts at `from`. */
  const skipString = (from: number): number => {
    let at = from + 1
    while (at < text.length) {
      const char = text[at]
      if (char === BACKSLASH) { at += 2; continue }
      if (char === QUOTE) return at + 1
      at += 1
    }
    return at
  }
  /** The index of the first structural character at or after `from`. */
  const skipPrimitive = (from: number): number => {
    let at = from
    while (at < text.length && ![COMMA, CLOSE_OBJECT, CLOSE_ARRAY].includes(text[at]!)) at += 1
    return at
  }
  while (index < text.length) {
    const char = text[index]
    if (char === QUOTE) {
      const next = skipString(index)
      const current = objects[objects.length - 1]
      if (expectingKey && current !== undefined) {
        const name = unescape(String.raw`${text.slice(index, next)}`)
        if (current.has(name)) duplicates.push(name)
        current.add(name)
        expectingKey = false
      }
      index = next
      continue
    }
    if (char === OPEN_OBJECT) { objects.push(new Set()); expectingKey = true; index += 1; continue }
    if (char === OPEN_ARRAY) { objects.push(undefined); expectingKey = false; index += 1; continue }
    if (char === CLOSE_OBJECT || char === CLOSE_ARRAY) { objects.pop(); expectingKey = false; index += 1; continue }
    if (char === COLON) { expectingKey = false; index += 1; continue }
    if (char === COMMA) { expectingKey = objects[objects.length - 1] !== undefined; index += 1; continue }
    index = skipPrimitive(index)
  }
  return duplicates
}

/**
 * Frame one record of RFC 5.2: `u32be tagLength, tag, u32be partCount, partCount × (u32be partLength, part)`.
 * @param tag the record tag (`input`)
 * @param parts the text parts, written as UTF-8
 */
export function frameRecord(tag: string, parts: readonly string[]): Buffer {
  const tagBytes = Buffer.from(tag, 'utf8')
  const pieces: Buffer[] = [u32be(tagBytes.length), tagBytes, u32be(parts.length)]
  for (const part of parts) {
    const bytes = Buffer.from(part, 'utf8')
    pieces.push(u32be(bytes.length), bytes)
  }
  return Buffer.concat(pieces)
}

function u32be(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) throw new PapFormatError('out_of_range', `a framing length ${value} is outside u32`)
  const out = Buffer.alloc(4)
  out.writeUInt32BE(value)
  return out
}

/**
 * LF normalization of RFC 5.6: NUL octets or invalid UTF-8 keep the raw bytes, otherwise CRLF and lone CR become LF. Packaged
 * inputs are text this producer wrote, so the rule matters only to a reader recomputing the digest.
 */
export function normalizeInput(bytes: Buffer): Buffer {
  if (bytes.includes(0x00)) return bytes
  const text = bytes.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(bytes)) return bytes
  return Buffer.from(text.replace(/\r\n?/g, '\n'), 'utf8')
}
