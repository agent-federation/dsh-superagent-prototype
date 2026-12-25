/**
 * The domain-separated identity of a previewed prompt result (#147 Slice B contract §3; #274).
 *
 * `result_digest = SHA-256("dsh-prompt-result:v1" || 0x00 || JCS(result))`, where `result` is the complete `PromptConfig` a
 * preview computes. It lives in its own module beside `jcs.ts` and `digest.ts` because a preview must not import the store,
 * settings, versions, route or tool modules: this identity is computed over a value the caller already holds.
 */
import { createHash } from 'node:crypto'
import { SEPARATOR, canonicalBytes } from './jcs.ts'

/** The domain tag of a resulting full `PromptConfig`: no other prompt-pack identity can join the same bytes. */
export const RESULT_DOMAIN = 'dsh-prompt-result:v1'

/** The `result_digest` of a resulting full `PromptConfig`, as lowercase hexadecimal. */
export const resultDigest = (result: unknown): string =>
  createHash('sha256').update(Buffer.from(RESULT_DOMAIN, 'utf8')).update(SEPARATOR).update(canonicalBytes(result)).digest('hex')
