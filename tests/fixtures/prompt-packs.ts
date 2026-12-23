/**
 * Prompt-pack fixtures for #148: valid packs, and the fixtures that depend on them. A pack is built with the real digest
 * functions, so every refusal case below starts from an artifact that passes clean, and only the named defect is introduced.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readBaselineFacts } from '../../src/packs/baseline.ts'
import type { PromptBaselineFacts } from '../../src/packs/baseline.ts'
import { contentDigest } from '../../src/packs/digest.ts'
import { PACK_SCHEMA } from '../../src/packs/contract.ts'
import type { PackRole } from '../../src/packs/contract.ts'

/** The installation's own baseline facts, which a fixture pins so the valid packs pass the baseline check. */
export const FACTS = readBaselineFacts()
/** The plugin version a pack was authored against. */
export const PLUGIN_VERSION = FACTS.pluginVersion
/** The `PromptConfig` schema name a payload declares. */
export const PROMPT_SCHEMA_NAME = 'dsh-prompt-config/v1'

export interface PackFixture {
  readonly manifest: Record<string, unknown>
  readonly payload: Record<string, unknown>
  /** The JSON files as the registry holds them: `manifest.json` and `payload.json`. */
  readonly files: { 'manifest.json': string; 'payload.json': string }
}

/** A manifest with its `content_digest` recomputed for its payload, so a fixture is canonical unless changed after building. */
/** A manifest with its `content_digest` recomputed for its payload, so a fixture is canonical unless changed after building. */
export function manifestOf(role: PackRole, name: string, version: string, payload: Record<string, unknown>,
  parts: readonly string[] = []): Record<string, unknown> {
  const baseline = { plugin_version: PLUGIN_VERSION, parts: Object.fromEntries(parts.map(part => [part, FACTS.partDigest(part) ?? '0'.repeat(64)])) }
  const identity = { schema: PACK_SCHEMA, kind: 'prompt-pack', role, name, version, prompt_schema: PROMPT_SCHEMA_NAME, baseline }
  return { ...identity, content_digest: contentDigest(identity, payload) }
}

/** A payload of the given overrides, with the team sections the contract allows to be absent. */
export const payloadOf = (overrides: Record<string, { text: string }>): Record<string, unknown> => ({ overrides })

/** The role-owned parts each fixture role carries, each pinned in its baseline. */
export const WORKER_PARTS = ['runtime/work', 'runtime/handoff/worker', 'runtime/worker'] as const
export const ORCHESTRATOR_PARTS = ['runtime/admission', 'runtime/dispatch', 'runtime/handoff/orchestrator', 'runtime/orchestrator'] as const

export function workerPayload(): Record<string, unknown> {
  return payloadOf({ 'runtime/worker': { text: 'Worker-pack worker text.  Spaces kept.' }, 'runtime/work': { text: 'Worker-pack work text.' },
    'runtime/handoff/worker': { text: 'Worker-pack handoff text.' } })
}

export function orchestratorPayload(): Record<string, unknown> {
  return payloadOf({ 'runtime/orchestrator': { text: 'Orchestrator-pack master text.' }, 'runtime/dispatch': { text: 'Orchestrator-pack dispatch text.' },
    'runtime/admission': { text: 'Orchestrator-pack admission text.' }, 'runtime/handoff/orchestrator': { text: 'Orchestrator-pack handoff text.' } })
}

/** Builds a fixture from a manifest and payload, both written as the registry would hold them. */
export function packOf(manifest: Record<string, unknown>, payload: Record<string, unknown>): PackFixture {
  return { manifest, payload, files: { 'manifest.json': `${JSON.stringify(manifest, null, 2)}\n`, 'payload.json': `${JSON.stringify(payload, null, 2)}\n` } }
}

/** A valid worker pack: role `worker`, its three owned parts, a complete baseline. */
export function validWorkerPack(): PackFixture {
  const payload = workerPayload()
  return packOf(manifestOf('worker', 'review-lens', '1.0.0', payload, WORKER_PARTS), payload)
}

/** A valid orchestrator pack: role `orchestrator`, its four owned parts including `runtime/admission`, a complete baseline. */
export function validOrchestratorPack(): PackFixture {
  const payload = orchestratorPayload()
  return packOf(manifestOf('orchestrator', 'dispatch-lens', '2.1.0', payload, ORCHESTRATOR_PARTS), payload)
}

/** Writes one pack under `packs/<role>/<name>/<version>/` of a fresh registry directory and returns the registry path. */
export function writeRegistry(packs: readonly { role: PackRole; name: string; version: string; pack: PackFixture }[]): string {
  const registry = mkdtempSync(join(tmpdir(), 'prompt-packs-'))
  for (const { role, name, version, pack } of packs) {
    const directory = join(registry, 'packs', role, name, version)
    mkdirSync(directory, { recursive: true })
    for (const [file, text] of Object.entries(pack.files)) writeFileSync(join(directory, file), text)
  }
  return registry
}

/** The facts a test passes in when it wants the installation's own baseline. */
export const REAL_FACTS: PromptBaselineFacts = FACTS
