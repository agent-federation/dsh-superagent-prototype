/**
 * The operator-owned configuration of the host-owned session-bindings writer (design §2, §3.3, §1.4, and the owner's
 * decision on §8.1 row 7): one orchestrator mark per host, an optional exact-session override for rotating that same
 * orchestrator, and the path of the file the writer maintains.
 *
 * The configuration is read from the deployment file (or, for the operator CLI, from a JSON file with the same shape) and
 * validated strictly: an unknown key is an error, every identity field is a non-empty string without control characters,
 * `root` is absolute and resolvable, `kind` is exactly `orchestrator`, and the mark's `federation`/`scope`/`role` agree with
 * its `principal`, because the consumer rejects a binding that says otherwise (`AMBIGUOUS_PRINCIPAL`). The exact override
 * must carry an `expiresAt` date — an override without one is refused at load — and is inactive once that date has passed,
 * so it can never be a permanent bypass of the mark.
 *
 * A malformed configuration is a startup refusal (§1.4, §7 row 25): the writer does not start half-marked, the deployment
 * reports this message once at boot, and nothing is read or written.
 */
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { identityDisagreement, PRINCIPAL_GRAMMAR } from './principal.ts'

/** The one kind of mark that exists, and therefore the only way a Session can become the orchestrator (§2.3). */
export const ORCHESTRATOR_KIND = 'orchestrator'
/**
 * The host config root when the deployment does not name one: the user's home, the "host config root (the directory that
 * holds `agent-federation/`)" of §4.1, so the default file is the `~/.config/agent-federation/session-bindings.json` the
 * consumer reads. `DSH_HOME` is not used: it names DSH's own state, which is not where the consumer looks.
 */
export function defaultConfigRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir()
}

/**
 * The host config root as the file contract must open it: resolved through `realpath` once, because the root itself is the
 * one directory the `O_NOFOLLOW` walk does not refuse if it is a link — the walk checks what it holds, not what it was
 * named by. A root that cannot be resolved is returned as it is, for the loader to refuse with its own sentence.
 */
export function canonicalRoot(directory: string): string {
  try { return realpathSync(directory) } catch { return directory }
}

/** The directory under the consumer's configuration directory that holds the bindings file (§1.4). */
export const BINDINGS_DIRECTORY = 'agent-federation'

/** The directory that holds a bindings file: its own parent. */
export function bindingsDirectory(path: string): string {
  return dirname(path)
}

/** The file name, under `BINDINGS_DIRECTORY`, the writer maintains. */
export const BINDINGS_FILE = 'session-bindings.json'
/** The default file, under the host config root: the consumer's own location (§1.4, `~/.config/agent-federation/`). */
export const BINDINGS_DEFAULT_PATH = `.config/${BINDINGS_DIRECTORY}/${BINDINGS_FILE}`
/** The `issuedBy` value the writer may write on its own (§2.6). */
export const HOST_WRITER = 'host-writer'
/** The largest existing file the writer will read and rewrite (§4.1); beyond it the file is refused as `malformedFile`. */
export const MAX_BINDINGS_BYTES = 1024 * 1024

/**
 * The consumer's principal grammar, copied from `agent-board`'s `parsePrincipal` (`dsh-plugins/packages/agent-board/lib.mjs`),
 * which this repository cannot import: a federation and a role are `[a-z][a-z0-9-]{0,31}`, and a scope is
 * `[a-z][a-z0-9._-]{0,63}`. A field outside it makes every later consumer call for that Session throw `UNTRUSTED_PRINCIPAL`,
 * so the writer refuses the mark instead of writing an entry that can never be trusted. Where the consumer's grammar changes,
 * the consumer wins; a value this code accepts and the consumer does not fails closed on the consumer side, and a value the
 * consumer accepts and this code refuses is a configuration the operator fixes.
 */
const { federation: FEDERATION, role: ROLE, scope: SCOPE } = PRINCIPAL_GRAMMAR

/** How long the input keys may be: an identity, a path or a date is never longer than this, and a longer one is refused. */
const MAX_FIELD = 256
/** Control characters (C0 and DEL) never appear in a mark field, a root or a date. */
const CONTROL = /[\u0000-\u001f\u007f]/

/**
 * One field of the configuration: a non-empty, bounded string without control characters. `what` names the field in the
 * refusal sentence so an operator can find it.
 */
function field(what: string, max = MAX_FIELD): z.ZodString {
  return z.string().min(1, `${what} must be a non-empty string`).max(max, `${what} is longer than ${max} characters`)
    .refine(value => !CONTROL.test(value), `${what} must not contain control characters`)
}

const IdentityShape = {
  federation: field('federation').refine(value => FEDERATION.test(value), "federation must match [a-z][a-z0-9-]{0,31}, as agent-board's principal grammar requires")
    .describe('The federation the orchestrator belongs to; must agree with its principal.'),
  scope: field('scope').refine(value => SCOPE.test(value), "scope must match [a-z][a-z0-9._-]{0,63}, as agent-board's principal grammar requires")
    .describe('The scope the orchestrator speaks for; must agree with its principal.'),
  role: field('role').refine(value => ROLE.test(value), "role must match [a-z][a-z0-9-]{0,31}, as agent-board's principal grammar requires")
    .describe('The orchestrator role in that scope; must agree with its principal.'),
  principal: field('principal').describe('The orchestrator principal as <federation>/<scope>/<role>, as agent-board reads it.'),
}

/** The strict shape of the orchestrator mark: `kind: orchestrator`, the preset+root it keys on, and the identity it carries. */
const OrchestratorMarkShape = z.strictObject({
  kind: z.literal(ORCHESTRATOR_KIND, { error: `kind must be ${ORCHESTRATOR_KIND}: it is the only mark this writer accepts` })
    .describe('The only kind of binding this mark authorizes.'),
  preset: field('preset').describe('The preset the orchestrator Session is created with.'),
  root: field('root', 4096).refine(value => isAbsolute(value), 'root must be an absolute path.')
    .describe('Absolute, canonical scope root the orchestrator\'s cwd must be at or below.'),
  ...IdentityShape,
  issuedBy: z.literal(HOST_WRITER).optional()
    .describe('Who wrote the entry. Only the writer\'s own marker is accepted; any other value must be an operator-run migration.'),
})

/** The strict shape of the exact override (§2.5): one full session id, the mark it replaces, its root, and its expiry. */
const ExactOverrideShape = z.strictObject({
  kind: z.literal(ORCHESTRATOR_KIND, { error: `kind must be ${ORCHESTRATOR_KIND}: it is the only mark this writer accepts` }),
  sessionId: field('sessionId').refine(value => /^[A-Za-z0-9_-]{8,128}$/.test(value), 'sessionId must be one full session id (8-128 letters, digits, "_" or "-")')
    .describe('The exact session id this override names, matched by string equality.'),
  replacesPreset: field('replacesPreset')
    .describe('The orchestrator mark\'s preset this override stands in for; it can never introduce a second kind of orchestrator.'),
  root: field('root', 4096).refine(value => isAbsolute(value), 'root must be an absolute path.')
    .describe('Absolute scope root the Session\'s cwd must be at or below.'),
  expiresAt: field('expiresAt', 64)
    .refine(value => expiryOf(value) !== undefined, 'expiresAt must be an ISO-8601 date or date-time (2026-12-31 or 2026-12-31T00:00:00Z)')
    .describe('When the override stops applying. An override without a date is refused at load.'),
  ...IdentityShape,
  issuedBy: z.literal(HOST_WRITER).optional(),
})

/** The strict shape of the whole block (§2.1): `enabled`, the file path, one mark and at most one override. */
export const SessionBindingsSchema = z.strictObject({
  enabled: z.boolean().default(false).describe('Off unless the deployment enables it: false reads and writes nothing.'),
  path: z.string().default('').describe(`Absolute path of the bindings file. Empty takes <host config root>/${BINDINGS_DIRECTORY}/${BINDINGS_FILE}.`),
  orchestrator: OrchestratorMarkShape.nullable().optional().describe('The one mark that says which Session is this host\'s orchestrator.'),
  orchestratorSession: ExactOverrideShape.nullable().optional().describe('One-off exact-session override for rotating the orchestrator itself.'),
})

/** The raw block as a deployment file or the operator CLI writes it, before validation. */
export type SessionBindingsInput = z.input<typeof SessionBindingsSchema>
/** The block after the deployment schema parsed it: defaults applied, every key still as the operator wrote it. */
export type SessionBindingsBlock = z.output<typeof SessionBindingsSchema>

/** One validated orchestrator mark in memory: the resolved root, the identity, and the text the operator configured. */
export interface OrchestratorMark {
  readonly preset: string
  /** The configured text, kept for the dry-run report only. */
  readonly configuredRoot: string
  /** The root resolved through `realpath` once at load (§3.3). */
  readonly root: string
  readonly federation: string
  readonly scope: string
  readonly role: string
  readonly principal: string
}

/** One validated exact override in memory: resolved like a mark, and inactive from `expiresAt` on (§8.1 row 7). */
export interface ExactOverride {
  readonly sessionId: string
  readonly replacesPreset: string
  readonly configuredRoot: string
  readonly root: string
  /** The instant the override stops applying: at or after it, the override is not a candidate at all. */
  readonly expiresAt: number
  readonly federation: string
  readonly scope: string
  readonly role: string
  readonly principal: string
}

/** The validated configuration of a writer that has started. */
export interface WriterConfig {
  readonly path: string
  readonly mark: OrchestratorMark
  readonly override?: ExactOverride
}

/**
 * The validated result: either the writer does not run (disabled, which reads and writes nothing), or it runs with a
 * validated path and mark. A configuration error is thrown, never returned as a partially valid value.
 */
export type LoadedConfig = { readonly enabled: false } | ({ readonly enabled: true } & WriterConfig)

/** The host-owned inputs a load needs: the process's uid (for the file contract) and its clock (for override expiry). */
export interface LoadContext {
  /** The host config root — the directory that holds `agent-federation/` (§4.1). */
  readonly configRoot: string
  readonly now: number
}

/**
 * Validate the `sessionBindings` block against `context` (§1.4, §2, §7 row 25).
 *
 * An override past its `expiresAt` is not a problem here: it loads, is inactive from that date on, and the mark keeps
 * binding — the resolver decides per attempt.
 * @throws Error naming every configuration problem, when the block is malformed, when the mark is missing while the writer
 *   is enabled, when the path is relative or outside the host config root, when a root cannot be resolved, when the mark's
 *   identity fields disagree with its principal or fall outside the consumer's grammar, or when the override is malformed —
 *   including one without a date, which is refused at load.
 */
export function loadSessionBindings(block: unknown, context: LoadContext): LoadedConfig {
  if (block === undefined || block === null) return { enabled: false }
  if (typeof context.configRoot !== 'string' || !isAbsolute(context.configRoot))
    throw new Error(`the host config root ${String(context.configRoot)} is not an absolute path; set --config-root or HOME`)
  const parsed = parseBlock(block)
  if (!parsed.enabled) return { enabled: false }
  const mark = parsed.orchestrator
  if (!mark) throw new Error('sessionBindings.orchestrator is required when sessionBindings.enabled is true')
  // Every static problem is reported together, before any root is resolved, so one configuration fix addresses all of them.
  const problems: string[] = []
  if ((mark as { kind?: unknown }).kind !== ORCHESTRATOR_KIND) problems.push(`sessionBindings.orchestrator.kind must be ${ORCHESTRATOR_KIND}`)
  const disagreement = identityDisagreement(mark)
  if (disagreement) problems.push(`sessionBindings.orchestrator: ${disagreement}; the binding would be rejected as AMBIGUOUS_PRINCIPAL`)
  if (parsed.orchestratorSession) problems.push(...overrideProblems(parsed.orchestratorSession, mark))
  const path = resolvePath(parsed.path, context.configRoot)
  if (problems.length) throw new Error(`sessionBindings is invalid: ${problems.join('; ')}`)
  const root = resolveRoot('sessionBindings.orchestrator.root', mark.root)
  const orchestrator: OrchestratorMark = { preset: mark.preset, configuredRoot: mark.root, root,
    federation: mark.federation, scope: mark.scope, role: mark.role, principal: mark.principal }
  const override = parsed.orchestratorSession ? resolveOverride(parsed.orchestratorSession) : undefined
  return { enabled: true, path, mark: orchestrator, override }
}

/** Parse the strict schema into its typed values; a parse error is re-thrown with every problem it found, named by key path. */
function parseBlock(block: unknown): z.output<typeof SessionBindingsSchema> {
  const known = typeof block === 'object' && block !== null && !Array.isArray(block)
    ? Object.keys(block).filter(key => !Object.hasOwn(SessionBindingsSchema.shape, key)) : undefined
  if (known?.length) throw new Error(`sessionBindings has keys the writer does not use: ${known.join(', ')}`)
  const result = SessionBindingsSchema.safeParse(block)
  if (result.success) return result.data
  throw new Error(`sessionBindings is invalid: ${result.error.issues.map(issue => `${issue.path.join('.') || '(block)'}: ${issue.message}`).join('; ')}`)
}

/**
 * Resolve a configured root once at load (§3.3). A root that cannot be resolved is a startup refusal, and a root that is a
 * symlink is replaced in memory by what it points at.
 */
function resolveRoot(what: string, configured: string): string {
  try { return realpathSync(configured) } catch (error) {
    throw new Error(`${what} ${configured} cannot be resolved: ${error instanceof Error ? (error as NodeJS.ErrnoException).code ?? error.message : String(error)}`)
  }
}

/**
 * The file path must be absolute and lie inside the host config root, compared by path components (§4.1). Empty takes the
 * design's default under `agent-federation/`.
 */
function resolvePath(configured: string, configRoot: string): string {
  const root = resolve(configRoot)
  if (configured !== '' && !isAbsolute(configured)) throw new Error(`sessionBindings.path ${configured} must be an absolute path`)
  const path = configured === '' ? join(root, BINDINGS_DEFAULT_PATH) : resolve(configured)
  if (path !== root && !path.startsWith(root.endsWith('/') ? root : `${root}/`))
    throw new Error(`sessionBindings.path ${path} is outside the host config root ${root}`)
  if (path === root) throw new Error(`sessionBindings.path names the host config root ${root} itself`)
  return path
}

/**
 * The static problems of an exact override against the mark it stands in for (§2.5, owner decision on §8.1 row 7): it must
 * replace the mark's preset, carry the mark's identity, name a date, and not already be past it.
 */
function overrideProblems(raw: z.output<typeof ExactOverrideShape>, mark: z.output<typeof OrchestratorMarkShape>): string[] {
  const problems: string[] = []
  if (raw.replacesPreset !== mark.preset) problems.push(`sessionBindings.orchestratorSession.replacesPreset ${JSON.stringify(raw.replacesPreset)} is not the orchestrator mark's preset ${JSON.stringify(mark.preset)}`)
  for (const name of ['federation', 'scope', 'role', 'principal'] as const)
    if (raw[name] !== mark[name]) problems.push(`sessionBindings.orchestratorSession.${name} ${JSON.stringify(raw[name])} disagrees with the orchestrator mark's ${JSON.stringify(mark[name])}`)
  // The owner's decision on §8.1 row 7: an override without a date is refused at load; one past its date is not applied (the
  // mark keeps working), which `resolveSession` decides against the attempt's clock.
  if (expiryOf(raw.expiresAt) === undefined) problems.push(`sessionBindings.orchestratorSession.expiresAt ${JSON.stringify(raw.expiresAt)} is not a date`)
  return problems
}

/** The validated override in memory, with the root resolved once (§3.3). Callers run `overrideProblems` first. */
function resolveOverride(raw: z.output<typeof ExactOverrideShape>): ExactOverride {
  const root = resolveRoot('sessionBindings.orchestratorSession.root', raw.root)
  return { sessionId: raw.sessionId, replacesPreset: raw.replacesPreset, configuredRoot: raw.root, root, expiresAt: expiryOf(raw.expiresAt)!,
    federation: raw.federation, scope: raw.scope, role: raw.role, principal: raw.principal }
}

/**
 * Parse an override expiry: a full date-time (`2026-12-31T00:00:00Z`, `2026-12-31T00:00:00+02:00`) or a bare date
 * (`2026-12-31`, which expires at the start of the next UTC day). A value without an explicit zone is read as UTC, so the
 * expiry does not depend on the host's time zone.
 */
export function expiryOf(value: string): number | undefined {
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (date) {
    const next = Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]) + 1)
    return Number.isNaN(next) || !validCalendar(date) ? undefined : next
  }
  const time = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(value)
  if (!time || !validCalendar(time)) return undefined
  const seconds = Number(time[6] ?? '0'), millis = Number((time[7] ?? '').padEnd(3, '0'))
  if (Number(time[4]) > 23 || Number(time[5]) > 59 || seconds > 59) return undefined
  const zone = time[8] === 'Z' ? 0 : (time[8] === undefined ? 0 : (time[8].startsWith('-') ? -1 : 1) * (Number(time[8].slice(1, 3)) * 60 + Number(time[8].slice(4, 6))))
  if (time[8] !== undefined && time[8] !== 'Z' && Math.abs(zone) > 14 * 60) return undefined
  const parsed = Date.UTC(Number(time[1]), Number(time[2]) - 1, Number(time[3]), Number(time[4]), Number(time[5]), seconds, millis) - zone * 60_000
  return Number.isNaN(parsed) ? undefined : parsed
}

/** Whether the calendar date is real (`2026-02-30` is not), so a typo is refused instead of rolling into March. */
function validCalendar(parts: RegExpExecArray): boolean {
  const [year, month, day] = [Number(parts[1]), Number(parts[2]), Number(parts[3])]
  const real = new Date(Date.UTC(year, month - 1, day))
  return real.getUTCFullYear() === year && real.getUTCMonth() === month - 1 && real.getUTCDate() === day
}

/**
 * The disagreement between a mark's four identity values, if any: the reason the mark is refused (`invalidMapping`), mirroring
 * `principalFromBinding`'s `AMBIGUOUS_PRINCIPAL` cross-check so the writer cannot produce a file its own reader rejects.
 */
export function markIdentityProblem(mark: Pick<OrchestratorMark, 'federation' | 'scope' | 'role' | 'principal'>): string | undefined {
  return identityDisagreement(mark)
}
