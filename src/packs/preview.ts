/**
 * The scoped, read-only preview of a role prompt pack (#147 Slice B contract §3; #274, B1).
 *
 * A preview answers one question without changing anything: if this validated pack were applied to this full `PromptConfig` at this
 * `baseRevision`, what would the config become, and what would that cost a team's local edits? It follows OD-6 exactly: start
 * from the current config, replace only the role-owned override set — a part present in the pack is set, an allowed part the pack
 * omits loses its override, nothing outside the role's allow-list is read or written — and preserve every other field and the
 * other role's overrides as they are.
 *
 * The function is pure: it takes values, reaches no store, file, lock or network, and returns a value. It writes no prompt
 * revision, pin, audit record or settings value, reserves no revision and touches no route or tool. `expectedRevision` is a
 * prediction about the next save, not a claim on it: the revision it names does not exist until an apply (B2) writes one.
 */
import type { PromptConfig } from '../app/prompts.ts'
import { ROLE_PARTS, ROLE_OWNED_PARTS } from './contract.ts'
import type { PackRole } from './contract.ts'
import { resultDigest } from './result.ts'
import type { ValidatedPack } from './validate.ts'

/** Code-unit order, the order a preview names parts in on every machine. */
const byCode = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0

/** The pack identity a preview reports, as the contract's example spells it. */
export interface PreviewPack {
  readonly role: PackRole
  readonly name: string
  readonly version: string
  /** The manifest's verified `content_digest`, prefixed `sha256:` as the preview output names it. */
  readonly content_digest: string
  /** The payload's identity, which Slice B records beside a revision as provenance. */
  readonly config_digest: string
  /** The `name@version` the pack is filed under. */
  readonly id: string
  /** The plugin version the pack's baseline was authored against. */
  readonly plugin_version: string
}

/** The answer a preview gives: the scoped result, what it changed, and the identity of what it would write. */
export interface PackPreview {
  readonly pack: PreviewPack
  /** The revision the caller says this config is, checked against `currentRevision`; the preview refuses a disagreement. */
  readonly baseRevision: number
  /** The revision the previewed config actually was: the server-side value B2 compares and swaps against. */
  readonly currentRevision: number
  readonly role: PackRole
  /** Role-owned parts the pack sets to a text the current override did not already hold, in code-unit order. */
  readonly changedParts: readonly string[]
  /** Allowed parts the pack omits whose current override the preview removes, in code-unit order. */
  readonly removedParts: readonly string[]
  /** Role-owned parts whose current override text differs from the pack's and is replaced by it, in code-unit order. */
  readonly overwrittenLocalEdits: readonly string[]
  /** Overrides outside the role's allow-list that survive the preview unchanged, in code-unit order. */
  readonly preservedParts: readonly string[]
  /** The complete `PromptConfig` the preview computes: every field outside the role-owned set is the current one, unchanged. */
  readonly result: PromptConfig
  /** `SHA-256("dsh-prompt-result:v1" || 0x00 || JCS(result))`, as `sha256:<hex>`. */
  readonly resultDigest: string
  /** The revision a save of this result would write next; a prediction, reserved by nothing. */
  readonly expectedRevision: number
}

/** Why a preview could not be computed: the caller's `baseRevision` is not the current revision the config is read at. */
export type PreviewFailureCode = 'stale_base'
/** One typed refusal, with the current revision a caller can retry with. */
export interface PreviewFailure {
  readonly ok: false
  readonly code: PreviewFailureCode
  readonly detail: string
  readonly currentRevision: number
}
/** A computed preview, or the refusal that stopped it. Nothing is written in either case. */
export type PreviewResult = ({ readonly ok: true } & PackPreview) | PreviewFailure

/** The revision of a full config, as an ordinary prompt revision number: a non-negative integer. */
const isRevision = (value: number): boolean => Number.isSafeInteger(value) && value >= 0

/** A config's overrides, as the preview reads and writes them. */
type Overrides = NonNullable<PromptConfig['overrides']>

/** The overrides a preview leaves untouched: every key the role does not own, in the order the config held them. */
const outsideRole = (overrides: Overrides, role: PackRole): [string, Overrides[string]][] =>
  Object.entries(overrides).filter(([part]) => !ROLE_PARTS[role].includes(part))

/** Whether an override's `text` is exactly the pack's: only the text is the team's edit, so a differing `base` alone is no edit. */
const holdsText = (override: unknown, text: string): boolean =>
  !!override && typeof override === 'object' && (override as { text?: unknown }).text === text

/**
 * Computes the scoped preview of `pack` against `config`, read at `baseRevision`.
 *
 * A preview refuses only what a caller can fix without writing anything. A `baseRevision` or `currentRevision` that is not a
 * revision number, and a `baseRevision` that is not the `currentRevision` the caller also supplies, are `stale_base`: a preview
 * of a config that has moved on would describe a result nobody would save. Both refusals carry the `currentRevision` a caller can
 * retry with, and neither writes. A preview never merges: a role-owned override whose text differs from the pack's is replaced
 * and named in `overwrittenLocalEdits`, so the caller sees the local edit it would cost before asking for an apply.
 */
export function previewPack(pack: ValidatedPack, config: PromptConfig, baseRevision: number,
  currentRevision: number = baseRevision): PreviewResult {
  if (!isRevision(baseRevision) || !isRevision(currentRevision))
    return { ok: false, code: 'stale_base', currentRevision,
      detail: `baseRevision ${baseRevision} and currentRevision ${currentRevision} must be non-negative integers` }
  if (baseRevision !== currentRevision)
    return { ok: false, code: 'stale_base', currentRevision,
      detail: `the preview names baseRevision ${baseRevision}, but the current revision is ${currentRevision}` }

  // A validated pack carries only its role's parts; the map is built from those and nothing else, so a pack built by hand can
  // never put a part into a role's override set that the role does not own.
  const allowed = new Set(ROLE_OWNED_PARTS)
  const fromPack = new Map(pack.parts.filter(part => allowed.has(part.part)).map(part => [part.part, part.text]))
  const current = config.overrides ?? {}
  const changed: string[] = [], removed: string[] = [], overwritten: string[] = []

  // The result's overrides: every key outside the role's allow-list, untouched and in the order the config held it, then the
  // role-owned set as the pack leaves it, in the role allow-list's order.
  const overrides: Overrides = Object.fromEntries(outsideRole(current, pack.role))
  for (const part of ROLE_PARTS[pack.role]) {
    // An allowed part the pack omits loses its override; a part the pack sets takes its text, in place of any local edit.
    if (!fromPack.has(part)) { if (Object.hasOwn(current, part)) removed.push(part); continue }
    const held = current[part], text = fromPack.get(part)!
    // The pack's text replaces the held one; the held override's own `base` says which built-in text the team edited from, so a
    // replacement keeps it. An override already holding the pack's text is unchanged and no local edit is lost.
    overrides[part] = held ? { ...held, text } : { text }
    if (holdsText(held, text)) continue
    changed.push(part)
    if (held !== undefined) overwritten.push(part)
  }

  const result: PromptConfig = { ...config, overrides }
  return {
    ok: true,
    pack: { role: pack.role, name: pack.name, version: pack.version, id: pack.id, plugin_version: pack.pluginVersion,
      content_digest: prefixed(pack.contentDigest), config_digest: prefixed(pack.configDigest) },
    baseRevision, currentRevision, role: pack.role,
    changedParts: changed.sort(byCode), removedParts: removed.sort(byCode), overwrittenLocalEdits: overwritten.sort(byCode),
    preservedParts: outsideRole(current, pack.role).map(([part]) => part).sort(byCode),
    result, resultDigest: prefixed(resultDigest(result)), expectedRevision: currentRevision + 1,
  }
}

/** A hexadecimal digest as the preview output writes it: `sha256:<hex>`. */
const prefixed = (digest: string): string => `sha256:${digest}`
