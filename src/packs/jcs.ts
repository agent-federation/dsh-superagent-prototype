/**
 * RFC 8785 JSON Canonicalization Scheme (JCS), the one canonicalizer prompt-pack identities use (#147 Slice A contract v2.2,
 * § Canonical bytes; OD-4 as revised). The existing `stateDigest` helper hashes a JSON string in insertion order and must not be
 * reused for a pack identity: equal values must hash equal whatever order their keys were written in.
 *
 * The scheme in four rules: an object's own enumerable keys are sorted by their UTF-16 code units; strings serialize as
 * ECMAScript `JSON.stringify` escapes them; numbers serialize as `Number.prototype.toString`, so `1.0` is `1` and `1e21` is
 * `1e+21` and `-0` is `0`; `true`, `false` and `null` are literals, and arrays keep the order the payload gave them. The output
 * is UTF-8 with no BOM and no trailing newline. A lone surrogate, which UTF-8 cannot encode, is refused rather than replaced.
 */

/** A refusal of a value RFC 8785 cannot canonicalize; the code is stable and part of the pack failure vocabulary. */
export class CanonicalError extends Error {
  readonly code: 'non_finite_number' | 'lone_surrogate'
  constructor(code: 'non_finite_number' | 'lone_surrogate', message: string) { super(message); this.name = 'CanonicalError'; this.code = code }
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

/** Compares two strings by UTF-16 code units, the order RFC 8785 §3.2.3 sorts object property names in. */
const byCodeUnit = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0

/** A string as JCS writes it: `JSON.stringify` escapes, and a lone surrogate refused. */
function writeString(value: string): string {
  if (LONE_SURROGATE.test(value)) throw new CanonicalError('lone_surrogate', 'RFC 8785 cannot encode a lone surrogate')
  return JSON.stringify(value)
}

/** A number as ECMAScript writes it: finite only, and negative zero as `0`. */
function writeNumber(value: number): string {
  if (!Number.isFinite(value)) throw new CanonicalError('non_finite_number', `RFC 8785 cannot canonicalize ${String(value)}`)
  return Object.is(value, -0) ? '0' : String(value)
}

/** Appends one canonical value to `out`; `seen` refuses a cycle instead of recursing forever. */
function append(out: string[], value: unknown, seen: Set<object>): void {
  if (value === null) { out.push('null'); return }
  switch (typeof value) {
    case 'boolean': out.push(value ? 'true' : 'false'); return
    case 'number': out.push(writeNumber(value)); return
    case 'string': out.push(writeString(value)); return
    case 'object': break
    default: throw new TypeError(`RFC 8785 canonical JSON holds no ${typeof value}`)
  }
  if (seen.has(value)) throw new TypeError('RFC 8785 cannot canonicalize a cyclic value')
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      out.push('[')
      value.forEach((item, index) => { if (index > 0) out.push(','); append(out, item, seen) })
      out.push(']')
      return
    }
    const record = value as Record<string, unknown>
    out.push('{')
    Object.keys(record).sort(byCodeUnit).forEach((name, index) => {
      if (index > 0) out.push(',')
      out.push(writeString(name), ':')
      append(out, record[name], seen)
    })
    out.push('}')
  } finally { seen.delete(value) }
}

/** The canonical JSON text of `value`, as RFC 8785 defines it. */
export function canonicalJson(value: unknown): string {
  const out: string[] = []
  append(out, value, new Set())
  return out.join('')
}

/** The canonical bytes of `value`: its canonical JSON in UTF-8, with no BOM and no trailing newline. */
export const canonicalBytes = (value: unknown): Buffer => Buffer.from(canonicalJson(value), 'utf8')

/** One byte `0x00`: the domain separator the contract joins canonical bytes with, never the characters `\` and `0`. */
export const SEPARATOR: Buffer = Buffer.from([0x00])
