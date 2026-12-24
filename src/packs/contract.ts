/**
 * The read-only artifact contract of a role prompt pack (#147 Slice A contract v2.2, owner decision OD-1).
 *
 * A pack is a manifest and one canonical `PromptConfig` payload. The manifest names its identity and the prompt baseline it was
 * authored against; the payload carries only the parts the manifest's role owns. The allow-lists below are the whole boundary: a
 * role pack may name exactly these `PromptConfig.overrides` keys and nothing else. Team sections (`communication`, `scope`,
 * `delivery`), the shared part, the generated `runtime/environment` and `runtime/policy*`, every `skill/*` override and inline
 * `skills` text stay outside a role pack, whatever the role. `reviewer` is not a prompt target here.
 *
 * This module declares the contract and its closed failure vocabulary. It validates nothing and reads nothing: `validate.ts`
 * applies the checks and `verify.ts` exposes them.
 */
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'

/** The pack roles the contract supports: `reviewer` is out until a reviewer prompt path exists (OD-1). */
export const PACK_ROLES = ['orchestrator', 'worker'] as const
export type PackRole = typeof PACK_ROLES[number]

/**
 * The `runtime/*` parts each role owns. A worker pack naming an orchestrator part, `runtime/admission` among them, is refused
 * by name rather than by a namespace rule, so the refusal names the cross-role part the pack tried to take.
 */
export const ROLE_PARTS: Readonly<Record<PackRole, readonly string[]>> = {
  worker: ['runtime/worker', 'runtime/work', 'runtime/handoff/worker'],
  orchestrator: ['runtime/orchestrator', 'runtime/dispatch', 'runtime/admission', 'runtime/handoff/orchestrator'],
}

/** Every part any role owns, each reachable by exactly one role. */
export const ROLE_OWNED_PARTS: readonly string[] = PACK_ROLES.flatMap(role => ROLE_PARTS[role])

/** The `PromptConfig.overrides` key prefixes a role pack may never carry, and why the refusal says so. */
export const UNOWNED_PART_REASONS: Readonly<Record<string, 'shared_part' | 'generated_part' | 'skill_part'>> = {
  'runtime/shared': 'shared_part',
  'runtime/environment': 'generated_part',
  'runtime/policy': 'generated_part',
  'runtime/policy/none': 'generated_part',
  'skill/': 'skill_part',
}

/** The manifest schema identifier v1 accepts: a version string, so a later schema is a refusal and not a guess. */
export const PACK_SCHEMA = 'dsh-prompt-pack/v1'
/** The artifact kind v1 accepts. */
export const PACK_KIND = 'prompt-pack'
/** The name a role pack is filed under: lowercase, digits, `.` and `-`. */
export const PACK_NAME = /^[a-z0-9][a-z0-9.-]{0,63}$/
/** The version a role pack is filed under: semver without build metadata, so `name@version` names one artifact. */
export const PACK_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[a-z-][0-9a-z-]*)(?:\.(?:0|[1-9]\d*|[a-z-][0-9a-z-]*))*)?$/
/** The `prompt_schema` a payload declares: the `PromptConfig` schema version this plugin passes it to. */
export const PROMPT_SCHEMA = /^[0-9a-z][0-9a-z.\/-]{0,63}$/

/** The manifest's field names, the whole set: an artifact naming another field is refused rather than ignored. */
export const MANIFEST_FIELDS: readonly string[] = ['schema', 'kind', 'role', 'name', 'version', 'prompt_schema', 'baseline',
  'content_digest', 'signature']
/**
 * The baseline's field names: the plugin version the pack was authored against, and exactly one built-in hash for each part the
 * payload overrides — no fewer (`baseline_unpinned_part`) and no more (`baseline_extra_part`).
 */
export const BASELINE_FIELDS: readonly string[] = ['plugin_version', 'parts']

/** Read-only artifact bounds, refused before any content is parsed or hashed. (#147 Slice A, "oversized payload" case.) */
export const PACK_LIMITS = {
  /** The most bytes a `manifest.json` may hold. */
  manifestBytes: 64 * 1024,
  /** The most bytes a `payload.json` may hold. */
  payloadBytes: 256 * 1024,
  /** The deepest an artifact's JSON may nest, so a hostile file cannot exhaust the parser's stack. */
  jsonDepth: 32,
  /** The most baseline entries a manifest may pin. */
  baselineParts: 32,
  /** The most overrides a payload may hold; it also cannot exceed the role's allow-list. */
  payloadParts: 16,
  /** The longest text one part may carry. */
  partChars: 200_000,
  /** The longest reserved `signature` the manifest may hold, ignored by v1 verification. */
  signatureChars: 8100,
} as const

/** The failure codes a read-only check reports. Each names one artifact defect, and the set is closed. */
export const PACK_FAILURES = [
  'unreadable', 'oversized', 'malformed_json', 'invalid_manifest', 'invalid_payload', 'unsupported_schema',
  'unknown_part', 'cross_role_part', 'shared_part', 'generated_part', 'skill_part', 'inline_skills',
  'team_section', 'not_canonical', 'content_mismatch', 'baseline_unpinned_part', 'baseline_extra_part', 'incompatible_baseline',
  'incompatible_schema', 'entry_mismatch', 'symlink_escape', 'signature_unsupported',
] as const
export type PackFailureCode = typeof PACK_FAILURES[number]

/** One failed check: the stable code, and the part, manifest field or file it names. */
export interface PackFailure { readonly code: PackFailureCode; readonly detail: string }

/** An invalid artifact: the file it came from, every failure found through the checks that ran, and what was not checked. */
export class PackInvalid extends Error {
  readonly file: string
  readonly failures: readonly PackFailure[]
  readonly unchecked: readonly string[]
  constructor(file: string, failures: readonly PackFailure[], unchecked: readonly string[] = []) {
    super(`${file} is not a valid prompt pack: ${failures.map(failure => `${failure.code} (${failure.detail})`).join(', ')}`)
    this.name = 'PackInvalid'; this.file = file; this.failures = failures; this.unchecked = unchecked
  }
}

export interface PackValidationOptions {
  /** A payload may omit `communication`, `scope` and `delivery`, which then take their empty value; a saved config may not. */
  complete?: boolean
}

/**
 * The name of a directory or file inside the registry: letters, digits, `.`, `-` and `+` only, and never `.` or `..`. A name
 * outside this set is refused before it is joined into a path, so neither a registry it lists nor an entry a caller names can leave
 * the registry directory (`path_traversal`).
 */
export function isRegistryName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/.test(name)
}

/** The two files a pack consists of; a reader always joins one of these, never a name a caller supplies. */
export const PACK_FILE = { manifest: 'manifest.json', payload: 'payload.json' } as const

/**
 * Reads one of a pack's two files up to `limit` bytes, with the registry `root` its directory must stay inside. The size is
 * checked before a byte is read, so an oversized file is refused without its content ever reaching memory or a parser; the bytes
 * are read as they are, never decoded and encoded again.
 *
 * A symlink is refused, and so is a file whose real path leaves the root: a registry is untrusted input, and a link there would
 * otherwise make this a read of any file the process can open (`symlink_escape`). The file name is one of `PACK_FILE`'s
 * constants, so no caller-supplied string chooses which file is read.
 */
export function readBounded(directory: string, file: (typeof PACK_FILE)[keyof typeof PACK_FILE], limit: number,
  root: string): Buffer | { readonly failure: PackFailure } {
  const path = join(directory, file)
  try {
    // NOSONAR: file is one of two fixed PACK_FILE constants; the realpath containment below rejects escape.
    if (lstatSync(path).isSymbolicLink()) return { failure: { code: 'symlink_escape', detail: `${file} in a pack directory is a symlink` } } // NOSONAR
    const inside = realpathSync(path), base = realpathSync(root)
    if (inside !== base && !inside.startsWith(base + sep)) return { failure: { code: 'symlink_escape', detail: `${file} resolves outside the registry` } }
    const size = statSync(inside).size
    if (size > limit) return { failure: { code: 'oversized', detail: `${file} holds ${size} bytes, more than ${limit}` } }
    return readFileSync(inside)
  } catch (error) { return { failure: { code: 'unreadable', detail: `${directory}: ${error instanceof Error ? error.message.slice(0, 160) : 'unreadable'}` } } }
}

/**
 * The registry directory for a pack, `registry/packs/<role>/<name>/<version>`, or `undefined` when a segment does not pass
 * `isRegistryName`. Every path a surface reads is built here, so a name outside the registry set never becomes a path.
 */
export function registryDirectory(registry: string, role: string, name: string, version: string): string | undefined {
  return [role, name, version].every(isRegistryName) ? join(registry, 'packs', role, name, version) : undefined
}
