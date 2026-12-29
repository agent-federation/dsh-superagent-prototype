/**
 * Resolution: is this Session the orchestrator this host configured? (design §3). The inputs are the Session header and the
 * operator-owned configuration, nothing else — no message text, no model output, no inspection of the Session's directory,
 * no network. The steps run in the design's order and stop at the first refusal, and a refusal is always a no-write.
 *
 * The origin check precedes the preset check (§3.2 step 2), so a subagent is `derivedSession` even when a mark happens to
 * name its preset. A preset that matches the mark at a `cwd` outside the mark's root is `outsideScopeRoot`, never
 * `not_an_orchestrator`: it looks like a misplaced orchestrator, which is what an operator most needs to see. Nothing here
 * falls back to `lead`, to "the first Session" or to a `cwd` guess — the identity comes from the mark and nowhere else.
 */
import { isAbsolute, sep } from 'node:path'
import type { BindingReason } from './reasons.ts'
import type { ExactOverride, OrchestratorMark } from './config.ts'

/** The header fields resolution reads (§3.1). Anything else on the header is ignored. */
export interface BindingHeader {
  readonly sessionId?: unknown
  readonly cwd?: unknown
  readonly agentPreset?: unknown
  readonly origin?: unknown
}

/** What the resolver decided: the identity and root to bind, or the static reason it refused. */
export type Resolution =
  | { readonly kind: 'bind'; readonly sessionId: string; readonly root: string; readonly identity: Identity; readonly override: boolean }
  | { readonly kind: 'refuse'; readonly reason: BindingReason }

/** The identity the entry is written from, after the consumer's four-value cross-check. */
export interface Identity {
  readonly federation: string
  readonly scope: string
  readonly role: string
  readonly principal: string
}

/** The configuration resolution reads: the mark, the optional override, and the clock the override expires against. */
export interface ResolutionConfig {
  readonly mark: OrchestratorMark
  readonly override?: ExactOverride
  readonly now: number
}

/** The Session id form the writer accepts: one full id, never a pattern or a prefix (§2.2). */
const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/
/** Control characters (C0 and DEL) are refused wherever a value is used, as the design's `invalidMapping` requires. */
const CONTROL = /[\u0000-\u001f\u007f]/
/** A whitespace-only value is as absent as an empty one. */
const blank = (value: unknown): boolean => typeof value !== 'string' || value.trim() === ''

/**
 * Resolve one Session against the configuration (steps 3–7 of §3.2; the file steps belong to the writer).
 * `now` is the attempt's clock, so an override is a candidate on the attempted bind, not on a later re-read.
 */
export function resolveSession(header: BindingHeader, config: ResolutionConfig): Resolution {
  const { mark } = config
  // Step 2: a derived Session is part of its parent's execution and can never be the orchestrator, whatever its preset says.
  if (header.origin !== undefined && header.origin !== null) return { kind: 'refuse', reason: 'derivedSession' }
  // Step 3: the identity and placement keys must be complete before anything is compared.
  if (!isSessionId(header.sessionId)) return { kind: 'refuse', reason: 'incompleteHeader' }
  if (blank(header.cwd) || !isAbsolutePath(header.cwd)) return { kind: 'refuse', reason: 'incompleteHeader' }
  const sessionId = header.sessionId
  const cwd = header.cwd
  const preset = typeof header.agentPreset === 'string' ? header.agentPreset : undefined
  // Step 4: the candidate is the exact override naming this id under the mark's preset, or the mark itself.
  const override = config.override && config.override.sessionId === sessionId && config.override.replacesPreset === preset
    && config.now < config.override.expiresAt
    ? config.override : undefined
  const candidate = override ?? (preset !== undefined && preset === mark.preset ? mark : undefined)
  if (!candidate) return { kind: 'refuse', reason: 'not_an_orchestrator' }
  // Step 5: containment by path components, not by string prefix (§3.3).
  if (!contains(candidate.root, cwd)) return { kind: 'refuse', reason: 'outsideScopeRoot' }
  // Step 7: identity completeness. Ambiguity (step 6) is a configuration error caught at load, so it cannot reach here.
  const identity: Identity = { federation: candidate.federation, scope: candidate.scope, role: candidate.role, principal: candidate.principal }
  for (const value of Object.values(identity))
    if (blank(value) || CONTROL.test(value)) return { kind: 'refuse', reason: 'invalidMapping' }
  return { kind: 'bind', sessionId, root: candidate.root, identity, override: override !== undefined }
}

/** Whether `path` is `root` or lies below it, compared one component at a time so `/a/control-plane-v2` is not inside `/a/control-plane`. */
export function contains(root: string, path: string): boolean {
  const base = root.endsWith(sep) ? root.slice(0, -1) : root
  return path === base || path.startsWith(`${base}${sep}`)
}

function isSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID.test(value)
}

function isAbsolutePath(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && !CONTROL.test(value)
}
