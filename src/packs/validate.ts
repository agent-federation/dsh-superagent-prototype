/**
 * Read-only validation of a role prompt pack (#147 Slice A contract v2.2; #148). Every check refuses rather than repairs: a pack
 * that names a part its role does not own, that hashes differently from its manifest, or that was authored against another
 * baseline fails closed with a stable code, and nothing is written, restamped or dropped.
 *
 * Order matters, and follows the contract's "baseline before content": bytes are bounded before parsing, the manifest schema and
 * its `content_digest` before the payload is read, the payload's `prompt_schema` and the manifest's baseline before any part of it
 * is accepted, then the role allow-list part by part. A payload the manifest's digest already refuses is never classified part by
 * part, so a tampered artifact reports one tamper instead of a list of unrelated parts.
 */
import { z } from 'zod'
import { configDigest, contentDigest, isDigest } from './digest.ts'
import type { PackFailure } from './contract.ts'
import type { PromptBaselineFacts } from './baseline.ts'
import {
  BASELINE_FIELDS, MANIFEST_FIELDS, PACK_KIND, PACK_LIMITS, PACK_NAME, PACK_SCHEMA, PACK_VERSION, PROMPT_SCHEMA, ROLE_PARTS,
  UNOWNED_PART_REASONS,
} from './contract.ts'
import type { PackRole } from './contract.ts'

/** One artifact's bytes, as read from disk; the validator reads no file itself. */
export interface PackSources {
  readonly manifest: string
  readonly payload: string
}

/** The `role/name/version` an artifact is filed under, when the caller knows it: the manifest must agree with it. */
export interface PackExpected {
  readonly role: string
  readonly name: string
  readonly version: string
}

/** A payload part as validation reports it: its key, and the text it sets. */
export interface ValidatedPart { readonly part: string; readonly text: string }

/** What a valid pack says about itself; the payload itself is not returned, because Slice A writes nothing. */
export interface ValidatedPack {
  readonly role: PackRole
  readonly name: string
  readonly version: string
  /** The `name@version` the pack is filed under. */
  readonly id: string
  readonly schema: string
  readonly promptSchema: string
  readonly pluginVersion: string
  /** The manifest's own identity, recomputed from the artifact and equal to the one the manifest states. */
  readonly contentDigest: string
  /** The identity of the payload, which Slice B records as provenance beside a revision. */
  readonly configDigest: string
  /** The role-owned parts the payload sets, in the role allow-list's order. */
  readonly parts: readonly ValidatedPart[]
  /** What the manifest reserves but v1 does not verify: a `signature` is carried and never checked, so nothing calls it verified. */
  readonly signature: 'absent' | 'reserved_unsigned'
  /** What this validation could not establish: a reserved, unverified signature, or a baseline it could not read. */
  readonly unchecked: readonly string[]
}

/** The result of validating bytes: a valid pack, or every failure found and what could not be checked. */
export type PackValidation = { readonly ok: true; readonly pack: ValidatedPack }
  | { readonly ok: false; readonly failures: readonly PackFailure[]; readonly unchecked: readonly string[] }

/** A `PromptConfig` field the payload may not carry, which the reason names by kind. */
const unownedReason = (field: string): PackFailure['code'] => field === 'skills' ? 'inline_skills' : 'team_section'
/** Code-unit order, the order parts are reported in on every machine. */
const byCode = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0

/** The role another role owns a part by, for a refusal that names it. */
const ownerOf = (part: string): PackRole | undefined =>
  (Object.keys(ROLE_PARTS) as PackRole[]).find(role => ROLE_PARTS[role].includes(part))

/** How deeply a JSON text nests, counted by its brackets outside strings, so the parser's stack can be bounded. */
export function depthOf(text: string): number {
  let depth = 0, deepest = 0, quoted = false, escaped = false
  for (const character of text) {
    if (quoted) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') quoted = false
      continue
    }
    if (character === '"') quoted = true
    else if (character === '[' || character === '{') deepest = Math.max(deepest, ++depth)
    else if (character === ']' || character === '}') depth--
  }
  return deepest
}

/** The manifest and payload shapes, strict: a field the contract does not name is refused, never dropped. */
const BaselineSchema = z.strictObject({ plugin_version: z.string().min(1).max(64), parts: z.record(z.string(), z.string()) })
const ManifestSchema = z.strictObject({
  schema: z.literal(PACK_SCHEMA), kind: z.literal(PACK_KIND), role: z.enum(['orchestrator', 'worker']),
  name: z.string().max(64), version: z.string().max(96), prompt_schema: z.string().max(64),
  baseline: BaselineSchema, content_digest: z.string().max(96), signature: z.string().max(PACK_LIMITS.signatureChars).optional(),
})
/**
 * A payload is a `PromptConfig`, restated here so the shape it shares with a saved config stays visible: a pack may omit the
 * team sections, which then take their empty value. `skills` may be absent only; inline skill text is refused by `classify`.
 */
const PayloadSchema = z.strictObject({
  communication: z.string().optional(), scope: z.string().optional(), delivery: z.string().optional(),
  skills: z.record(z.string(), z.string()).optional(),
  overrides: z.record(z.string(), z.strictObject({ text: z.string(), base: z.string().optional() })).optional(),
})

/** Parses JSON text up to the depth bound; `undefined` carries the failure it would report. */
function parse(text: string): { value: unknown } | { failure: PackFailure } {
  if (depthOf(text) > PACK_LIMITS.jsonDepth) return { failure: { code: 'malformed_json', detail: `nests deeper than ${PACK_LIMITS.jsonDepth}` } }
  try { return { value: JSON.parse(text) } }
  catch (error) { return { failure: { code: 'malformed_json', detail: error instanceof Error ? error.message.slice(0, 160) : 'not JSON' } } }
}

/** The field names a strict schema refused, for a refusal that names them instead of repeating the parser's text. */
const strictExtra = (value: unknown, fields: readonly string[]): string[] =>
  value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).filter(name => !fields.includes(name)) : []

/**
 * Validates one pack's bytes for read-only reporting. `facts` supplies the installation's plugin version and built-in hashes; when
 * it is absent the baseline could not be checked, which is reported in `unchecked` and never treated as a pass or a refusal.
 * `expected` is the registry entry the bytes were read from, when a registry named them: a manifest that disagrees with it is
 * `entry_mismatch`, so an artifact cannot be filed, listed or inspected under a path it does not claim.
 */
export function validatePack(sources: PackSources, facts: PromptBaselineFacts | undefined, expected?: PackExpected): PackValidation {
  const failures: PackFailure[] = []
  const unchecked: string[] = []
  const manifestBytes = Buffer.byteLength(sources.manifest, 'utf8'), payloadBytes = Buffer.byteLength(sources.payload, 'utf8')
  if (manifestBytes > PACK_LIMITS.manifestBytes) failures.push({ code: 'oversized', detail: `manifest.json holds ${manifestBytes} bytes, more than ${PACK_LIMITS.manifestBytes}` })
  if (payloadBytes > PACK_LIMITS.payloadBytes) failures.push({ code: 'oversized', detail: `payload.json holds ${payloadBytes} bytes, more than ${PACK_LIMITS.payloadBytes}` })
  if (failures.length > 0) return { ok: false, failures, unchecked }

  const manifestJson = parse(sources.manifest)
  if ('failure' in manifestJson) return { ok: false, failures: [{ ...manifestJson.failure, detail: `manifest.json ${manifestJson.failure.detail}` }], unchecked }
  const manifestValue = manifestJson.value
  if (manifestValue && typeof manifestValue === 'object' && !Array.isArray(manifestValue) && (manifestValue as { schema?: unknown }).schema !== PACK_SCHEMA) {
    const schema = (manifestValue as { schema?: unknown }).schema
    return { ok: false, failures: [{ code: 'unsupported_schema', detail: `schema ${typeof schema === 'string' ? schema : 'is not a string'}, not ${PACK_SCHEMA}` }], unchecked }
  }
  const extra = strictExtra(manifestValue, MANIFEST_FIELDS)
  if (extra.length > 0) return { ok: false, failures: extra.map(field => ({ code: 'invalid_manifest', detail: `unexpected field ${field}` })), unchecked }
  const parsedManifest = ManifestSchema.safeParse(manifestValue)
  if (!parsedManifest.success) return { ok: false, failures: parsedManifest.error.issues.map(issue => ({
    code: 'invalid_manifest', detail: `${issue.path.join('.') || 'manifest'}: ${issue.message}` })), unchecked }
  const manifest = parsedManifest.data

  // The registry entry is an identity claim: the manifest has to be the artifact that entry names.
  if (expected && (manifest.role !== expected.role || manifest.name !== expected.name || manifest.version !== expected.version))
    failures.push({ code: 'entry_mismatch',
      detail: `${expected.role}/${expected.name}/${expected.version} holds ${manifest.role}/${manifest.name}/${manifest.version}` })

  const naming: PackFailure[] = []
  if (!PACK_NAME.test(manifest.name)) naming.push({ code: 'invalid_manifest', detail: `name ${JSON.stringify(manifest.name)} is not lowercase letters, digits, . and -` })
  if (!PACK_VERSION.test(manifest.version)) naming.push({ code: 'invalid_manifest', detail: `version ${JSON.stringify(manifest.version)} is not a semver version` })
  if (!isDigest(manifest.content_digest)) naming.push({ code: 'invalid_manifest', detail: 'content_digest is not a lowercase hexadecimal SHA-256' })
  if (!PROMPT_SCHEMA.test(manifest.prompt_schema)) naming.push({ code: 'invalid_manifest', detail: `prompt_schema ${JSON.stringify(manifest.prompt_schema)} is not a schema name` })
  const baselineExtra = strictExtra(manifest.baseline, BASELINE_FIELDS)
  const baselineParts = Object.keys(manifest.baseline.parts)
  if (baselineExtra.length > 0) naming.push(...baselineExtra.map(field => ({ code: 'invalid_manifest' as const, detail: `unexpected baseline field ${field}` })))
  if (baselineParts.length > PACK_LIMITS.baselineParts) naming.push({ code: 'invalid_manifest', detail: `baseline pins ${baselineParts.length} parts, more than ${PACK_LIMITS.baselineParts}` })
  for (const part of baselineParts) if (!isDigest(manifest.baseline.parts[part])) naming.push({ code: 'invalid_manifest', detail: `baseline hash of ${part} is not a lowercase hexadecimal SHA-256` })
  if (naming.length > 0 || failures.length > 0) return { ok: false, failures: [...failures, ...naming], unchecked }

  const payloadJson = parse(sources.payload)
  if ('failure' in payloadJson) return { ok: false, failures: [{ ...payloadJson.failure, detail: `payload.json ${payloadJson.failure.detail}` }], unchecked }
  const payload = payloadJson.value
  // The manifest's identity covers the payload byte for byte: a payload that hashes differently is refused as tampered before its
  // parts are classified, so one tamper reports one failure.
  const content = contentDigest(manifest, payload)
  if (content !== manifest.content_digest) return { ok: false,
    failures: [{ code: 'content_mismatch', detail: `content_digest ${manifest.content_digest} does not cover this manifest and payload (${content})` }], unchecked }

  // The payload keys are the PromptConfig fields themselves, strict-checked below: an unexpected one is an invalid payload.
  const parsedPayload = PayloadSchema.safeParse(payload)
  if (!parsedPayload.success) return { ok: false, failures: parsedPayload.error.issues.map(issue => ({
    code: 'invalid_payload', detail: `${issue.path.join('.') || 'payload'}: ${issue.message}` })), unchecked }

  // The payload declares the PromptConfig schema it was written for; a saved config is another schema version.
  if (manifest.prompt_schema !== PROMPT_SCHEMA_NAME) return { ok: false,
    failures: [{ code: 'incompatible_schema', detail: `prompt_schema ${manifest.prompt_schema}, not ${PROMPT_SCHEMA_NAME}` }], unchecked }
  const config = configDigest(parsedPayload.data)

  // The baseline is checked before the parts are accepted: a plugin version or built-in hash this installation cannot confirm refuses
  // the pack, and a baseline this installation cannot read is reported as unchecked rather than as a pass.
  const baseline = checkBaseline(manifest, facts)
  if (baseline.failure) return { ok: false, failures: [baseline.failure], unchecked }
  const notChecked = baseline.unreadable

  const classification = classify(parsedPayload.data, manifest.role)
  if (classification.length > 0) return { ok: false, failures: classification, unchecked: notChecked }

  // Every part the pack carries is pinned: a part whose built-in text was never named is a part the author never read, and a pin for
  // a part the pack does not carry names nothing. Both refuse rather than pass, because a baseline is the record of what was read.
  const pins = Object.keys(manifest.baseline.parts)
  const missing = ROLE_PARTS[manifest.role].filter(part => parsedPayload.data.overrides?.[part] !== undefined && !pins.includes(part))
  const unused = pins.filter(part => parsedPayload.data.overrides?.[part] === undefined)
  const unpinned = [
    ...missing.map(part => ({ code: 'baseline_unpinned_part' as const, detail: `${part} is overridden but not pinned in the baseline` })),
    ...unused.map(part => ({ code: 'baseline_extra_part' as const, detail: `the baseline pins ${part}, which the payload does not override` })),
  ]
  if (unpinned.length > 0) return { ok: false, failures: unpinned, unchecked: notChecked }

  const parts = ROLE_PARTS[manifest.role].filter(part => parsedPayload.data.overrides?.[part] !== undefined)
    .map(part => ({ part, text: parsedPayload.data.overrides![part]!.text }))
  return { ok: true, pack: {
    role: manifest.role, name: manifest.name, version: manifest.version, id: `${manifest.name}@${manifest.version}`,
    schema: manifest.schema, promptSchema: manifest.prompt_schema, pluginVersion: manifest.baseline.plugin_version,
    contentDigest: content, configDigest: config, parts,
    signature: manifest.signature === undefined ? 'absent' : 'reserved_unsigned',
    unchecked: [ ...(manifest.signature === undefined ? [] : ['signature (reserved; v1 does not verify it)']), ...notChecked ],
  } }
}

/** What an artifact reports when its baseline names a part this installation cannot supply. */
export const UNREADABLE_BASELINE = 'baseline part (this installation cannot supply its built-in text)'

/** The `PromptConfig` schema name this plugin takes: the one `PromptConfigSchema` declares, as `dsh-prompt-config/v1`. */
const PROMPT_SCHEMA_NAME = 'dsh-prompt-config/v1'

/** Checks the manifest's baseline against the installation's facts; a missing fact is `unreadable`, never a mismatch. */
function checkBaseline(manifest: z.infer<typeof ManifestSchema>, facts: PromptBaselineFacts | undefined):
  { failure?: PackFailure; unreadable: string[] } {
  if (!facts) return { unreadable: ['baseline (no source checkout to compare with)'] }
  if (facts.pluginVersion !== manifest.baseline.plugin_version) return { unreadable: [],
    failure: { code: 'incompatible_baseline', detail: `plugin_version ${manifest.baseline.plugin_version}, not ${facts.pluginVersion}` } }
  const unreadable: string[] = []
  for (const part of Object.keys(manifest.baseline.parts)) {
    const digest = facts.partDigest(part)
    // One note for every unreadable pin, not one per part: the note says the baseline was not fully checked, not which part is missing.
    if (digest === undefined) { if (!unreadable.includes(UNREADABLE_BASELINE)) unreadable.push(UNREADABLE_BASELINE); continue }
    if (digest !== manifest.baseline.parts[part]) return { unreadable: [],
      failure: { code: 'incompatible_baseline', detail: `baseline hash of ${part} does not match this installation` } }
  }
  return { unreadable }
}

/** Every refusal a payload earns from its role: cross-role, unowned, team sections, skills, unknown parts and part bounds. */
function classify(payload: z.infer<typeof PayloadSchema>, role: PackRole): PackFailure[] {
  const failures: PackFailure[] = []
  for (const field of ['communication', 'scope', 'delivery'] as const) if (payload[field] !== undefined)
    failures.push({ code: unownedReason(field), detail: `team section ${field}` })
  if (payload.skills !== undefined && Object.keys(payload.skills).length > 0) failures.push({ code: 'inline_skills', detail: 'skills' })
  const overrides = payload.overrides ?? {}
  const entries = Object.entries(overrides)
  if (entries.length > PACK_LIMITS.payloadParts) failures.push({ code: 'invalid_payload', detail: `${entries.length} overrides, more than ${PACK_LIMITS.payloadParts}` })
  for (const [part, override] of entries) {
    if ((ROLE_PARTS[role] as readonly string[]).includes(part)) {
      if (override.text.length > PACK_LIMITS.partChars) failures.push({ code: 'invalid_payload', detail: `${part} holds ${override.text.length} characters, more than ${PACK_LIMITS.partChars}` })
      continue
    }
    const owner = ownerOf(part)
    if (owner) { failures.push({ code: 'cross_role_part', detail: `${part} is owned by ${owner}, not ${role}` }); continue }
    const prefix = Object.keys(UNOWNED_PART_REASONS).sort((left, right) => right.length - left.length).find(candidate => part === candidate || candidate.endsWith('/') && part.startsWith(candidate))
    failures.push(prefix ? { code: UNOWNED_PART_REASONS[prefix]!, detail: part } : { code: 'unknown_part', detail: part })
  }
  return failures
}
