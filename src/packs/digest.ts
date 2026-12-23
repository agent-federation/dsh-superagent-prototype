/**
 * The domain-separated SHA-256 identities of a prompt pack (#147 Slice A contract v2.2, § Canonical bytes; OD-4 as revised).
 *
 * `content_digest = SHA-256("dsh-prompt-pack:v1" || 0x00 || JCS(manifest without content_digest and signature) || 0x00 || JCS(payload))`
 * `config_digest  = SHA-256("dsh-prompt-config:v1" || 0x00 || JCS(published PromptConfig payload))`
 *
 * Every `\0` above is one byte `0x00`, and each domain tag ends with one, so two kinds of input can never join into the same
 * bytes. `result_digest`, over a resulting full `PromptConfig`, belongs to Slice B, where such a result exists; nothing here
 * computes or claims it. A manifest's digest is never an input to itself.
 */
import { createHash } from 'node:crypto'
import { SEPARATOR, canonicalBytes } from './jcs.ts'

/** The domain tag of a pack's content identity: its manifest, without its own digest and signature, and its payload. */
export const PACK_DOMAIN = 'dsh-prompt-pack:v1'
/** The domain tag of a published `PromptConfig` payload. */
export const CONFIG_DOMAIN = 'dsh-prompt-config:v1'
/** The manifest fields a `content_digest` covers: it hashes the manifest without these. */
export const CONTENT_DIGEST_EXCLUDED: readonly string[] = ['content_digest', 'signature']

/** `SHA-256(tag || 0x00 || parts joined by 0x00)`: the one domain-separated construction both identities use. */
function separated(tag: string, parts: readonly Buffer[]): string {
  const hash = createHash('sha256').update(Buffer.from(tag, 'utf8')).update(SEPARATOR)
  parts.forEach((part, index) => { if (index > 0) hash.update(SEPARATOR); hash.update(part) })
  return hash.digest('hex')
}

/** A manifest copy without the fields a `content_digest` excludes, whatever order the original held them in. */
export const withoutContentIdentity = (manifest: Readonly<Record<string, unknown>>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(manifest).filter(([name]) => !CONTENT_DIGEST_EXCLUDED.includes(name)))

/** The `content_digest` of a manifest read without its own digest and signature, and the payload. */
export const contentDigest = (manifest: Readonly<Record<string, unknown>>, payload: unknown): string =>
  separated(PACK_DOMAIN, [canonicalBytes(withoutContentIdentity(manifest)), canonicalBytes(payload)])

/** The `config_digest` of a published payload: the canonical `PromptConfig` a pack carries. */
export const configDigest = (payload: unknown): string => separated(CONFIG_DOMAIN, [canonicalBytes(payload)])

/** True for a lowercase hexadecimal SHA-256 digest, and nothing else. */
export const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
