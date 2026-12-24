#!/usr/bin/env node
/**
 * A-side read-only verifier for the federation discovery PoC (#162).
 *
 * The operator fetches the Git index out of band, then runs this script against one announcement. It prints a receipt and never
 * contacts the peer, edits the index, creates a Ticket or changes Policy.
 *
 *   node scripts/federation-verify.ts <announcement.json> --trust <trust.json> [--state <state.json>] [--now <ISO timestamp>]
 *
 * The trust file is an A-side root of trust, delivered out of band:
 *   { "instanceId": "...", "keyId": "...", "publicKey": "-----BEGIN PUBLIC KEY-----...", "repository": "owner/name" }
 * The optional state file carries `{ "<instanceId>": { "generation": 1, "contentDigest": "..." } }`; without it rollback
 * detection is disabled for this run. Exit status: 0 suggested, 1 no suggestion/refusal, 2 bad invocation or unreadable input.
 * A crashed verifier can leave `<state>.lock`; after confirming that no verifier is running, remove that file by hand. The
 * verifier never removes a lock it did not acquire and never uses a timeout to guess that another process died.
 */
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { RepositorySchema } from '../src/federation/announcement.ts'
import type { FederationState, SeenGeneration } from '../src/federation/verify.ts'
import { MemoryFederationState, observeAnnouncement } from '../src/federation/verify.ts'

const USAGE = 'usage: federation-verify.ts <announcement.json> --trust <trust.json> [--state <state.json>] [--now <ISO timestamp>]'
const TrustFileSchema = z.object({
  instanceId: z.string().trim().min(1),
  keyId: z.string().trim().min(1),
  publicKey: z.string().trim().min(1),
  repository: RepositorySchema,
}).strict()
type TrustFile = z.infer<typeof TrustFileSchema>
const StateFileSchema = z.record(z.string(), z.object({ generation: z.number().int().nonnegative(),
  contentDigest: z.string().regex(/^[0-9a-f]{64}$/) }).strict())
type StateFile = Record<string, SeenGeneration>

/** One verifier at a time may own a state file; the lock is the read/check/write transaction's exclusion. */
class StateLock {
  private readonly lockPath: string
  private readonly fd: number
  constructor(statePath: string) {
    this.lockPath = `${statePath}.lock`
    // NOSONAR: lock path derives from the operator's state path; this is a host-operator CLI, not Worker/LLM input.
    try { this.fd = openSync(this.lockPath, 'wx', 0o600) } // NOSONAR
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw new Error(`state is in use by another verifier; if none is running, remove ${this.lockPath} after confirming it is stale`)
      throw error
    }
  }
  release(): void {
    try { closeSync(this.fd) } catch { /* best effort */ }
    try { unlinkSync(this.lockPath) } catch { /* best effort */ } // NOSONAR: same operator state lock.
  }
}

class FileState implements FederationState {
  private readonly values = new Map<string, SeenGeneration>()
  private readonly path: string
  constructor(path: string, values: StateFile = {}) {
    this.path = path
    for (const [key, value] of Object.entries(values)) this.values.set(key, value)
  }
  get(instanceId: string): SeenGeneration | undefined { return this.values.get(instanceId) }
  set(instanceId: string, seen: SeenGeneration): void { this.values.set(instanceId, seen) }
  persist(): void {
    const next = Object.fromEntries([...this.values.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    const temporary = `${this.path}.tmp`
    // NOSONAR: state path is an operator CLI argument, not Worker/LLM input; this verifier is host-operator only.
    writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 }) // NOSONAR
    renameSync(temporary, this.path) // NOSONAR: same operator-supplied state path.
  }
}

/** Runs the CLI and returns its exit status. */
export function main(argv: readonly string[]): number {
  let values: { trust?: string; state?: string; now?: string }
  let positionals: string[]
  try {
    ({ values, positionals } = parseArgs({ args: [...argv], allowPositionals: true,
      options: { trust: { type: 'string' }, state: { type: 'string' }, now: { type: 'string' } } }))
  } catch { process.stderr.write(`${USAGE}\n`); return 2 }
  if (positionals.length !== 1 || !values.trust) { process.stderr.write(`${USAGE}\n`); return 2 }
  const [announcementPath] = positionals
  let trust: TrustFile
  // NOSONAR: the trust path is an operator CLI argument; no model or Worker supplies it.
  try { trust = TrustFileSchema.parse(JSON.parse(readFileSync(values.trust, 'utf8'))) } // NOSONAR
  catch (error) { process.stderr.write(`federation-verify: unreadable trust file: ${error instanceof Error ? error.message : String(error)}\n`); return 2 }
  let rawAnnouncement: Buffer
  let announcement: unknown
  // NOSONAR: the announcement path is an operator CLI argument; the bytes are untrusted input to the verifier.
  try { rawAnnouncement = readFileSync(announcementPath!); announcement = JSON.parse(rawAnnouncement.toString('utf8')) } // NOSONAR
  catch (error) { process.stderr.write(`federation-verify: unreadable announcement: ${error instanceof Error ? error.message : String(error)}\n`); return 2 }
  let state: FileState | MemoryFederationState = new MemoryFederationState()
  let lock: StateLock | undefined
  if (values.state) {
    try {
      lock = new StateLock(values.state)
      // NOSONAR: the state path is an operator CLI argument; no model or Worker supplies it.
      const parsed = existsSync(values.state) ? StateFileSchema.parse(JSON.parse(readFileSync(values.state, 'utf8'))) : {} // NOSONAR
      state = new FileState(values.state, parsed)
    } catch (error) {
      lock?.release()
      process.stderr.write(`federation-verify: unreadable state: ${error instanceof Error ? error.message : String(error)}\n`)
      return 2
    }
  }
  try {
    let now = Date.now()
    if (values.now !== undefined) {
      const parsed = Date.parse(values.now)
      if (!Number.isFinite(parsed)) { process.stderr.write('federation-verify: --now is not a timestamp\n'); return 2 }
      now = parsed
    }
    const observation = observeAnnouncement(announcement, trust, state, now, rawAnnouncement)
    if (values.state && state instanceof FileState && observation.receipt.decision === 'suggested') {
      try { state.persist() } catch (error) {
        process.stderr.write(`federation-verify: failed to persist state: ${error instanceof Error ? error.message : String(error)}\n`)
        return 2
      }
    }
    process.stdout.write(`${JSON.stringify(observation.receipt, null, 2)}\n`)
    return observation.receipt.suggested ? 0 : 1
  } finally { lock?.release() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))

