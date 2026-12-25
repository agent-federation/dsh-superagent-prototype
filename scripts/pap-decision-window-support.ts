/**
 * The host surface of `scripts/pap-decision-window.ts` (`#216`): the decision export over the management credential, the settings
 * the Policy digest covers, and the profile's URL. Each of these already exists for another reader, and this module reuses it
 * rather than copying it: the token rules are the export consumer's, the record validation is the export consumer's
 * (`consumeExport`), and the settings snapshot is read from the store's own SQLite file through a read-only connection.
 */
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { consumeExport, exportUrl, readManagementToken, responseChunks } from './decision-export-consumer.ts'
import { duplicateMembers, parseStrictJson } from '../src/pap/format.ts'
import type { DecisionWindow } from '../src/pap/types.ts'

/** The export URL builder the consumer owns, re-exported so this CLI resolves the endpoint exactly as it does. */
export { exportUrl }

/** The SQLite database the instance keeps its state in, beside the management token (docs/010). */
export const DATABASE_FILE = 'orchestrator.sqlite' as const
const SERVICE_CREDENTIAL_PREFIX = 'management-token-' as const
const ERROR_BODY_LIMIT = 64 * 1024
/** The interpreter this host ships; the launcher script is fixed and the profile is validated below. */
const PYTHON = '/usr/bin/python3' as const

/** The webserver port of a profile, through the same resolver `scripts/decision-export-consumer.ts` uses. */
export function profilePort(profile: string): string {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(profile)) throw new Error(`invalid profile name: ${profile}`)
  try {
    const args = [join(import.meta.dirname, 'dsh-superagent'), 'profile-port', '--profile', profile]
    // NOSONAR(S8705): fixed repository script and action, with an argv-array profile validated above.
    return execFileSync(PYTHON, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim() // NOSONAR(S8705)
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String((error as { stderr?: unknown }).stderr).trim() : ''
    throw new Error(`cannot resolve the webserver port for profile ${profile}: ${stderr || (error instanceof Error ? error.message : String(error))}`)
  }
}

/**
 * Streams the decision export and returns its lines, each validated against the export contract by `consumeExport`. A response
 * that is not the contract's media type, a redirect or a non-2xx status is an error, as it is for the consumer.
 */
export async function readExport(stateDir: string, baseUrl: string, range: { since?: string; until?: string }): Promise<string[]> {
  const token = readManagementToken(stateDir)
  const url = exportUrl(baseUrl, range)
  let response: Response
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${SERVICE_CREDENTIAL_PREFIX}${token}`, 'x-orchestrator-request': '1', accept: 'application/x-ndjson' },
      redirect: 'manual',
    })
  } catch (error) { throw new Error(`cannot reach ${url.origin}: ${error instanceof Error ? error.message : String(error)}`) }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`the decision export redirected (HTTP ${response.status}); refusing to follow`)
  }
  if (!response.ok) {
    const detail = await errorBody(response)
    throw new Error(`the decision export failed with HTTP ${response.status}${detail === '' ? '' : `: ${detail}`}`)
  }
  const mediaType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (mediaType !== 'application/x-ndjson') {
    await response.body?.cancel().catch(() => {})
    throw new Error(`the decision export has content type ${JSON.stringify(mediaType || '(missing)')}, not application/x-ndjson`)
  }
  if (response.body === null) throw new Error('the decision export has no body')
  const lines: string[] = []
  await consumeExport(responseChunks(response.body), { onRecord: (_record, line) => { lines.push(line) } })
  return lines
}

/**
 * The settings the Policy digest covers: `policy`, `eval` and `sources`, read from the current settings snapshot the instance
 * keeps in its SQLite store. The read-only connection cannot write, and a missing snapshot or block is an error: a Policy
 * digest taken over defaults would claim a Policy nobody set.
 */
export function readSettings(stateDir: string): { policy: unknown; eval: unknown; sources: unknown } {
  const path = join(stateDir, DATABASE_FILE)
  let db: DatabaseSync
  try { db = new DatabaseSync(path, { readOnly: true }) } catch (error) { // NOSONAR(S8706): operator state dir + fixed DB file, read-only.
    throw new Error(`the instance database ${path} cannot be opened read-only: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get('settings-revision') as { value?: unknown } | undefined
    const revision = row?.value === undefined ? Number.NaN : Number(row.value)
    if (!Number.isInteger(revision) || revision < 1) throw new Error(`the instance database ${path} holds no saved settings, so the Policy digest cannot be taken`)
    const version = db.prepare('SELECT value FROM kv WHERE key = ?').get(`settings-version:${revision}`) as { value?: unknown } | undefined
    if (version?.value === undefined || typeof version.value !== 'string') throw new Error(`the instance database ${path} holds no settings revision ${revision}`)
    const snapshot = parseStrictJson(version.value, 'settings') as { settings?: Record<string, unknown> }
    const settings = snapshot.settings
    if (typeof settings !== 'object' || settings === null) throw new Error(`the settings revision ${revision} holds no settings object`)
    const pick = (name: string): unknown => {
      const value = settings[name]
      if (value === undefined) throw new Error(`the settings revision ${revision} holds no ${name} block, so the Policy digest cannot be taken`)
      return value
    }
    return { policy: pick('policy'), eval: pick('eval'), sources: pick('sources') }
  } finally { db.close() }
}
/** The Policy version every Decision in the window carries; a window with none is refused by packing. */
export function windowPolicyVersion(window: DecisionWindow): string {
  const versions = new Set<string>()
  for (const line of window.records) {
    const record = JSON.parse(line) as { type?: unknown; policyVersion?: unknown }
    if (record.type === 'decision' && typeof record.policyVersion === 'string') versions.add(record.policyVersion)
  }
  return [...versions].sort((a, b) => a.localeCompare(b)).join(', ')
}

async function errorBody(response: Response): Promise<string> {
  try {
    const text = await response.text()
    try {
      const parsed = JSON.parse(text) as { error?: unknown }
      if (typeof parsed.error === 'string') return parsed.error
    } catch { /* not a JSON error body */ }
    return text.trim().slice(0, ERROR_BODY_LIMIT)
  } catch { return '' }
}
