/**
 * The read-only prompt-pack surfaces (#147 Slice A contract v2.2; #148): `list`, `inspect` and `verify`, and nothing else.
 *
 * A pack lives in a registry directory as `packs/<role>/<name>/<version>/manifest.json` and `payload.json` (OD-2). These
 * functions read those bytes and report; they open no other path, hold no lock, and write nothing — no prompt revision, no pin,
 * no audit record, no file. A registry they cannot read or a directory that is not a pack is reported as a skipped entry, so a
 * registry with one bad pack still lists the others instead of failing whole.
 *
 * Every path is built from a name that passed `isRegistryName` and from the two file names the contract fixes, never from a name as
 * a caller wrote it, so neither a listed directory nor an entry argument can name a path outside the registry.
 *
 * The surfaces stay a library on purpose: Slice A adds no management route, no main-Session tool and no authority. An operator
 * calls them through a short `node` script against a registry checkout; `scripts/prompt-packs.ts` is that entry point.
 */
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { admissionIsOrchestratorOnly } from './admission.ts'
import { readBaselineFacts } from './baseline.ts'
import type { PromptBaselineFacts } from './baseline.ts'
import { PACK_FILE, PACK_FAILURES, PACK_LIMITS, PACK_ROLES, PackInvalid, isRegistryName, readBounded, registryDirectory } from './contract.ts'
import type { PackFailure, PackRole } from './contract.ts'
import { UNREADABLE_BASELINE, validatePack } from './validate.ts'
import type { PackExpected, PackValidation, ValidatedPack } from './validate.ts'

/** Where a registry keeps a pack: its role, name and version directory, refused when a segment could leave the registry. */
export const packDirectory = (registry: string, role: PackRole, name: string, version: string): string | undefined =>
  registryDirectory(registry, role, name, version)

/** One registry entry `list` reports: a valid pack's identity, or why the entry is not one. */
export type PackSummary = { readonly entry: string; readonly ok: true; readonly pack: ValidatedPack }
  | { readonly entry: string; readonly ok: false; readonly failures: readonly PackFailure[] }
/** One skipped or unchecked fact a surface reports beside its result. */
export interface PackNote { readonly entry?: string; readonly reason: string }

/** The `list` answer: every registry entry, and the directories that could not be read as a pack. */
export interface PackListing {
  readonly registry: string
  readonly packs: readonly PackSummary[]
  readonly notes: readonly PackNote[]
}

/** The `inspect` answer: the manifest's identity and the payload's parts, or the failures that refused them. */
export type PackInspection = ({ readonly ok: true } & ValidatedPack) | { readonly ok: false; readonly failures: readonly PackFailure[] }

/** One baseline fact `verify` could not confirm, and what that leaves unchecked. */
export interface BaselineCheck { readonly part: string; readonly ok: boolean; readonly reason?: string }

/** One named contract check and its result. */
export interface PackCheck { readonly check: string; readonly ok: boolean; readonly detail?: string }

/** The `verify` answer: every contract check, each with the result it had; a clean answer means none failed. */
export interface PackVerification {
  readonly entry: string
  readonly ok: boolean
  readonly checks: readonly PackCheck[]
  readonly failures: readonly PackFailure[]
  /**
   * What validation could not establish: a reserved-but-unverified signature, or a baseline it could not read. An empty list is
   * the only clean verification.
   */
  readonly unchecked: readonly string[]
  readonly baseline: { readonly pluginVersion: string; readonly parts: readonly BaselineCheck[] }
}

/** The facts a surface validates against: what the caller supplies, else what this installation holds. */
const facts = (given?: PromptBaselineFacts): PromptBaselineFacts => given ?? readBaselineFacts()
/** Code-unit order, the order a report names parts and entries in on every machine. */
const byCode = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0

/** The registry-named subdirectories of a directory, sorted; a name outside the registry set is skipped, never joined. */
function subdirectories(directory: string): string[] {
  try {
    // NOSONAR: directory is the operator-selected registry root or is assembled from PACK_ROLES and validated segments; no untrusted Worker/LLM input reaches it.
    const entries = readdirSync(directory, { withFileTypes: true }) // NOSONAR
    return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).filter(isRegistryName).sort(byCode)
  } catch { return [] }
}

/**
 * Reads and validates one pack directory under `root`; `undefined` when the directory holds no readable `manifest.json` at all.
 * `expected` is the `role/name/version` the registry filed it under, which the manifest must claim too.
 */
function readDirectory(root: string, directory: string, expected: PackExpected, factsOf: PromptBaselineFacts): PackValidation | undefined {
  const manifest = readBounded(directory, PACK_FILE.manifest, PACK_LIMITS.manifestBytes, root)
  if (!Buffer.isBuffer(manifest)) return 'failure' in manifest && manifest.failure.code === 'unreadable' ? undefined : { ok: false, failures: [manifest.failure], unchecked: [] }
  const payload = readBounded(directory, PACK_FILE.payload, PACK_LIMITS.payloadBytes, root)
  if (!Buffer.isBuffer(payload)) return { ok: false, failures: ['failure' in payload ? payload.failure : { code: 'unreadable', detail: join(directory, PACK_FILE.payload) }], unchecked: [] }
  return validatePack({ manifest: manifest.toString('utf8'), payload: payload.toString('utf8') }, factsOf, expected)
}

/** Every pack a registry holds, by role, name and version, each validated read-only. */
export function listPacks(registry: string, given?: PromptBaselineFacts): PackListing {
  const factsOf = facts(given)
  const packs: PackSummary[] = []
  const notes: PackNote[] = []
  // The one directory the caller names: a registry they point at, read as read-only input like the artifact files themselves.
  const root = registry
  if (subdirectories(root).length === 0 && !existsSync(join(root, 'packs')))
    return { registry, packs, notes: [{ reason: 'registry directory is not readable' }] }
  for (const role of PACK_ROLES) for (const name of subdirectories(join(root, 'packs', role))) {
    for (const version of subdirectories(join(root, 'packs', role, name))) {
      const entry = `${role}/${name}/${version}`
      const directory = packDirectory(root, role, name, version)
      if (directory === undefined) { notes.push({ entry, reason: 'the directory name is not a registry name' }); continue }
      const result = readDirectory(root, directory, { role, name, version }, factsOf)
      if (!result) { notes.push({ entry, reason: 'no manifest.json' }); continue }
      packs.push(result.ok ? { entry, ok: true, pack: result.pack } : { entry, ok: false, failures: result.failures })
    }
  }
  return { registry, packs, notes }
}

/** The answer an entry that is not `role/name/version` earns: a refusal, never a path outside the registry. */
const notAnEntry = (entry: string): { ok: false; failures: readonly PackFailure[] } =>
  ({ ok: false, failures: [{ code: 'unreadable', detail: `${entry} is not a registry entry role/name/version` }] })

/** The directory an entry names, and the identity it stands for; `undefined` when it is not a `role/name/version` entry. */
function locate(registry: string, entry: string): { directory: string; expected: PackExpected } | undefined {
  const [role, name, version, ...rest] = entry.split('/')
  if (rest.length > 0 || !role || !name || !version || !(PACK_ROLES as readonly string[]).includes(role)) return undefined
  const directory = packDirectory(registry, role as PackRole, name, version)
  return directory === undefined ? undefined : { directory, expected: { role, name, version } }
}

/** The identity and parts of one pack, by its registry entry `role/name/version`. */
export function inspectPack(registry: string, entry: string, given?: PromptBaselineFacts): PackInspection {
  const located = locate(registry, entry)
  if (located === undefined) return notAnEntry(entry)
  const result = readDirectory(registry, located.directory, located.expected, facts(given))
  if (!result) return { ok: false, failures: [{ code: 'unreadable', detail: `${located.directory}/${PACK_FILE.manifest}` }] }
  return result.ok ? { ok: true, ...result.pack } : { ok: false, failures: result.failures }
}

/** The manifest fields `verify` reports beside the validation: the baseline it pinned, as far as it could be read. */
function readManifestFacts(root: string, directory: string): { readonly parts: string[]; readonly pinned: Record<string, string> } {
  const bytes = readBounded(directory, PACK_FILE.manifest, PACK_LIMITS.manifestBytes, root)
  if (!Buffer.isBuffer(bytes)) return { parts: [], pinned: {} }
  try {
    const pinned = (JSON.parse(bytes.toString('utf8')) as { baseline?: { parts?: Record<string, string> } }).baseline?.parts ?? {}
    return { parts: Object.keys(pinned).sort(byCode), pinned }
  } catch { return { parts: [], pinned: {} } }
}

/** Every contract check on one pack, each reported with its result; `checks` names what was established, not what was claimed. */
export function verifyPack(registry: string, entry: string, given?: PromptBaselineFacts): PackVerification {
  const factsOf = facts(given)
  const located = locate(registry, entry)
  if (located === undefined) return { entry, ok: false, checks: [], failures: notAnEntry(entry).failures,
    unchecked: ['the entry is not a pack'], baseline: { pluginVersion: factsOf.pluginVersion, parts: [] } }
  const result = readDirectory(registry, located.directory, located.expected, factsOf)
  const failures = result && !result.ok ? [...result.failures] : []
  const unchecked = result && !result.ok ? [...result.unchecked] : result?.ok ? [...result.pack.unchecked] : ['the pack is unreadable']
  const manifest = readManifestFacts(registry, located.directory)
  // A baseline this installation cannot read is unchecked: the check is not established, and the answer is therefore unclean.
  const sparse = manifest.parts.some(part => factsOf.partDigest(part) === undefined)
  if (sparse && !unchecked.some(note => note.startsWith('baseline'))) unchecked.push(UNREADABLE_BASELINE)
  const holds = (...codes: readonly PackFailure['code'][]): boolean => failures.some(failure => codes.includes(failure.code))
  const checks: PackCheck[] = [
    check('manifest_schema', !holds('invalid_manifest', 'unsupported_schema', 'malformed_json'), failures),
    check('bounded_size', !holds('oversized'), failures),
    check('role_allow_list', !holds('cross_role_part', 'shared_part', 'generated_part', 'skill_part', 'inline_skills', 'team_section', 'unknown_part'), failures),
    check('content_digest', !holds('content_mismatch'), failures),
    check('config_digest', !holds('invalid_payload', 'malformed_json') && result?.ok === true, failures),
    check('prompt_schema', !holds('incompatible_schema'), failures),
    check('baseline', !sparse && !unchecked.some(note => note.startsWith('baseline')), failures),
    check('baseline_pins', !holds('baseline_unpinned_part', 'baseline_extra_part'), failures),
    check('entry_identity', !holds('entry_mismatch'), failures),
    check('file_containment', !holds('symlink_escape'), failures),
    // The role allow-list keeps runtime/admission out of a worker pack; this proves the composed prompt agrees, by running the real
    // promptParts() the Runtime uses, under both the plugin defaults and a probe configuration.
    check('admission_composition', admissionIsOrchestratorOnly().ok, []),
  ]
  return {
    entry, ok: failures.length === 0 && unchecked.length === 0 && checks.every(entry => entry.ok), checks, failures, unchecked,
    baseline: { pluginVersion: factsOf.pluginVersion, parts: manifest.parts.map(part => {
      const expected = factsOf.partDigest(part)
      return expected === undefined ? { part, ok: false, reason: 'this installation cannot supply the built-in text' }
        : { part, ok: expected === manifest.pinned[part], ...(expected === manifest.pinned[part] ? {} : { reason: 'baseline hash does not match this installation' }) }
    }) },
  }
}

/** One named check and whether its failures are absent. */
const check = (name: string, ok: boolean, failures: readonly PackFailure[]): PackCheck => ({
  check: name, ok, ...(ok ? {} : { detail: failures.map(failure => failure.code).join(', ') }) })

export { PACK_FAILURES, PACK_ROLES, PackInvalid }
export type { PackFailure, PackRole, PackValidation, ValidatedPack, PromptBaselineFacts }
