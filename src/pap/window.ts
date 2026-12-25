/**
 * What one decision window is read from (`#216`, `docs/019`): the decision export, the Policy in force and the management-audit
 * checkpoint, each through the boundary that already owns it.
 *
 * The export is read with the same management credential and contract validation as `scripts/decision-export-consumer.ts`; the
 * Policy digest is taken over the settings blocks the host's `policyVersion` covers; the checkpoint is read from the state
 * directory's checkpoint file by the chain verifier's own `parseCheckpoint`, so this module never re-implements a format the
 * audit chain owns. Nothing here verifies the export: it reads it, and the pinned verifier is what a package is put to.
 */
import { readFileSync } from 'node:fs'
import { parseCheckpoint, type Checkpoint } from '../app/audit-chain.ts'
import { canonicalJson, digest } from './format.ts'
import type { AuditCheckpoint, DecisionWindow, ProducerPolicy } from './types.ts'

export const CHECKPOINT_FILE = 'checkpoints.jsonl' as const
/** A window read but not read: the caller's message says which boundary failed. */
export class WindowError extends Error {
  constructor(message: string) { super(message); this.name = 'WindowError' }
}

/** The window the export returned: every non-blank line in source order, and the bounds the caller asked for. */
export function windowFrom(lines: readonly string[], bounds: { since?: string; until?: string }): DecisionWindow {
  return { ...(bounds.since === undefined ? {} : { since: bounds.since }), ...(bounds.until === undefined ? {} : { until: bounds.until }), records: lines.filter(line => line.trim() !== '') }
}

/**
 * The Policy claim of one window: the version its Decisions carry and the digest of the blocks that decide a Policy version.
 * The digest is RFC 8785 canonical JSON of `{policy, eval, sources}`, so two hosts that read the same settings compute one value
 * whatever order their JSON held the members in.
 */
export function policyClaim(settings: { policy: unknown; eval: unknown; sources: unknown }, version: string): ProducerPolicy {
  return {
    version,
    digest: digest(POLICY_DOMAIN, canonicalJson({ policy: settings.policy, eval: settings.eval, sources: settings.sources })),
    basis: 'H("io.dsh-superagent.policy:v1", JCS({policy, eval, sources}))',
  }
}

/** The domain tag of the Policy digest: it separates this claim from every other digest of the same settings. */
export const POLICY_DOMAIN = 'io.dsh-superagent.policy:v1' as const

/** The Policy version the window's Decisions carry: the one every Decision names, or the empty string for none. */
export function windowPolicyVersion(window: DecisionWindow): string {
  const versions = new Set<string>()
  for (const line of window.records) {
    const record = JSON.parse(line) as { type?: unknown; policyVersion?: unknown }
    if (record.type === 'decision' && typeof record.policyVersion === 'string') versions.add(record.policyVersion)
  }
  return [...versions].sort((a, b) => a.localeCompare(b)).join(',')
}

/**
 * Reads the operator's checkpoint file (the one the audit verifier is given, docs/010) and returns the newest checkpoint that
 * parses. An empty file is a missing checkpoint: the package needs one, so packing refuses without it rather than packing a
 * window against an unattested chain.
 */
export function readCheckpoint(file: string): AuditCheckpoint {
  const path = file
  let text: string
  try { text = readFileSync(path, 'utf8') } catch (error) { // NOSONAR(S8707): operator-supplied absolute checkpoint path.
    throw new WindowError(`the management-audit checkpoint ${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`)
  }
  const parsed: Checkpoint[] = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let value: unknown
    try { value = JSON.parse(line) } catch { throw new WindowError(`the checkpoint file ${path} holds a line that is not JSON`) }
    const checkpoint = parseCheckpoint(value)
    if (typeof checkpoint === 'string') throw new WindowError(`the checkpoint file ${path} holds a checkpoint that is ${checkpoint}`)
    parsed.push(checkpoint)
  }
  const latest = parsed.sort((left, right) => left.revision - right.revision).at(-1)
  if (latest === undefined) throw new WindowError(`the checkpoint file ${path} is empty, so the window has no signed checkpoint`)
  return { raw: canonicalJson(latest), revision: latest.revision, seq: latest.seq, headHash: latest.headHash, at: latest.at }
}
