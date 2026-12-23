/**
 * #148: the `scripts/prompt-packs.ts` entry point an operator runs. It runs the script the way the documentation shows — a child
 * `node` with the repository's TypeScript register hook — so a broken invocation fails here rather than in a runbook.
 */
import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { validOrchestratorPack, validWorkerPack, writeRegistry } from './fixtures/prompt-packs.ts'

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'prompt-packs.ts')
const REGISTER = join(import.meta.dirname, 'helpers', 'ts-register.mjs')

/** Runs the CLI and reports its exit status and stdout, as an operator's shell would see them. */
function run(args: string[]): { status: number; stdout: string } {
  try {
    return { status: 0, stdout: execFileSync(process.execPath, ['--import', REGISTER, SCRIPT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }
  } catch (error) {
    const failed = error as { status?: number; stdout?: string }
    return { status: failed.status ?? 1, stdout: failed.stdout ?? '' }
  }
}

describe('prompt-packs command line', () => {
  it('lists, inspects and verifies a registry, and refuses a wrong invocation', () => {
    const registry = writeRegistry([
      { role: 'worker', name: 'review-lens', version: '1.0.0', pack: validWorkerPack() },
      { role: 'orchestrator', name: 'dispatch-lens', version: '2.1.0', pack: validOrchestratorPack() },
    ])
    try {
      const listing = run(['list', '--registry', registry])
      expect(listing.status).toBe(0)
      expect(JSON.parse(listing.stdout).packs.map((pack: { entry: string }) => pack.entry))
        .toEqual(['orchestrator/dispatch-lens/2.1.0', 'worker/review-lens/1.0.0'])
      const inspection = run(['inspect', 'worker/review-lens/1.0.0', '--registry', registry])
      expect(inspection.status).toBe(0)
      expect(JSON.parse(inspection.stdout)).toMatchObject({ ok: true, id: 'review-lens@1.0.0' })
      const verification = run(['verify', 'orchestrator/dispatch-lens/2.1.0', '--registry', registry])
      expect(verification.status).toBe(0)
      expect(JSON.parse(verification.stdout)).toMatchObject({ ok: true, unchecked: [] })
      expect(run(['verify']).status).toBe(2)
      expect(run(['list', '--registry']).status).toBe(2)
      expect(run(['inspect', 'worker/review-lens/1.0.0', '--registry', join(registry, 'not-there')]).status).toBe(1)
    } finally { rmSync(registry, { recursive: true, force: true }) }
  // Six child processes, each loading TypeScript through the register hook.
  }, 120_000)
})
