/**
 * The `runtime/admission` composition check (#147 Slice A contract v2.2; OD-1). The allow-list keeps `runtime/admission` in the
 * orchestrator's parts and out of the worker's, but the namespace alone is not the proof the contract asks for: the composed
 * prompt must never carry that part for the worker role.
 *
 * The check runs the real `promptParts()` — the function the Runtime composes each role's System prompt with — over a configuration
 * where every part the role owns is overridden by a distinct text, so a part reaching a role's prompt is visible in the result.
 * Only the orchestrator may then hold `runtime/admission`; a worker holding it, or the orchestrator losing it, is a failure.
 */
import { promptParts, type PromptConfig } from '../app/prompts.ts'
import { ROLE_PARTS } from './contract.ts'
import type { PackRole } from './contract.ts'

/** One role's result: whether its composed prompt holds `runtime/admission`, and the parts it did compose. */
export interface RoleComposition {
  readonly role: PackRole
  readonly composesAdmission: boolean
  readonly parts: readonly string[]
}

/** The text a probe overrides a part with, unique per part so a composed section names the part it came from. */
export const probeText = (part: string): string => `PROBE ${part}`

/** A configuration in which every part either role owns carries a probe text, and nothing else is set. */
export function probeConfig(): PromptConfig {
  const overrides = Object.fromEntries([...new Set([...ROLE_PARTS.orchestrator, ...ROLE_PARTS.worker])]
    .map(part => [part, { text: probeText(part) }]))
  return { communication: '', scope: '', delivery: '', skills: {}, overrides }
}

/** Composes one role's prompt through the real `promptParts()` and reports which parts it holds. */
export function composeRole(role: PackRole, config: PromptConfig = probeConfig()): RoleComposition {
  const parts = promptParts(config, role, undefined, undefined)
  return { role, composesAdmission: parts.some(part => part.name === 'runtime/admission'), parts: parts.map(part => part.name) }
}

/**
 * Proves through the real `promptParts()` that only the orchestrator consumes `runtime/admission`, under the probe configuration
 * and under the plugin's defaults alike. Returns the compositions it observed, so a report can show what was checked.
 */
export function admissionIsOrchestratorOnly(config: PromptConfig = probeConfig()): { readonly ok: boolean;
  readonly orchestrator: RoleComposition; readonly worker: RoleComposition; readonly failures: readonly string[] } {
  const orchestrator = composeRole('orchestrator', config)
  const worker = composeRole('worker', config)
  const failures = [
    ...(orchestrator.composesAdmission ? [] : ['the orchestrator does not compose runtime/admission']),
    ...(worker.composesAdmission ? ['the worker composes runtime/admission'] : []),
  ]
  return { ok: failures.length === 0, orchestrator, worker, failures }
}
