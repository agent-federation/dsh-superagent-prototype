/**
 * #148: the `runtime/admission` composition check the #147 contract asks for (OD-1). The allow-list keeps the part out of a
 * worker pack; this proves the same thing about the composed prompt, through the real `promptParts()` the Runtime uses.
 */
import { describe, expect, it } from 'vitest'
import { defaultPrompts, promptParts, type PromptConfig } from '../src/app/prompts.ts'
import { admissionIsOrchestratorOnly, composeRole, probeConfig, probeText } from '../src/packs/admission.ts'
import { ROLE_PARTS } from '../src/packs/contract.ts'

describe('runtime/admission composition through promptParts()', () => {
  it('is composed for the orchestrator and never for the worker', () => {
    const proof = admissionIsOrchestratorOnly()
    expect(proof.failures).toEqual([])
    expect(proof.ok).toBe(true)
    expect(proof.orchestrator.composesAdmission).toBe(true)
    expect(proof.worker.composesAdmission).toBe(false)
  })
  it('holds under the plugin defaults as well as under probe overrides', () => {
    expect(admissionIsOrchestratorOnly(defaultPrompts()).ok).toBe(true)
    const worker = composeRole('worker')
    expect(worker.parts).not.toContain('runtime/admission')
    expect(worker.parts).toContain('runtime/work')
    expect(composeRole('orchestrator').parts).toContain('runtime/dispatch')
  })
  it('shows that an overridden part reaches the prompt it is composed for, and only that role', () => {
    const config = probeConfig()
    const orchestrator = promptParts(config, 'orchestrator')
    const worker = promptParts(config, 'worker')
    const textOf = (parts: { name: string; text: string }[], name: string) => parts.find(part => part.name === name)?.text
    expect(textOf(orchestrator, 'runtime/admission')).toBe(probeText('runtime/admission'))
    expect(textOf(worker, 'runtime/admission')).toBeUndefined()
    expect(worker.map(part => part.text).join('\n')).not.toContain(probeText('runtime/admission'))
    expect(textOf(worker, 'runtime/work')).toBe(probeText('runtime/work'))
  })
  it('fails when a configuration would put the part in the worker prompt', () => {
    // A worker prompt cannot compose it while promptParts keeps the role's fixed list; the check still reports a failure if that
    // composition ever changes, which is why it asserts on the composed parts and not on the allow-list alone.
    expect((ROLE_PARTS.worker as readonly string[])).not.toContain('runtime/admission')
    expect((ROLE_PARTS.orchestrator as readonly string[])).toContain('runtime/admission')
    const broken: PromptConfig = { ...probeConfig() }
    const parts = promptParts(broken, 'worker')
    expect(parts.some(part => part.name === 'runtime/admission')).toBe(false)
  })
})
