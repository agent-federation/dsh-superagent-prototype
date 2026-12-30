/** Default deployment and machine fixtures for tests. */
import type { Volatile } from '@deepseek-ai/cordis'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Deployment, Machine } from '../../src/deployment.ts'
import { resolveSandboxConfig, SandboxConfigSchema } from '../../src/sandbox/config.ts'

/** Mutable Volatile reference for simulating live configuration updates. */
export const reference = <T>(value: T): Volatile<T> & { set(next: T): void } => {
  let current = value
  return { get: () => current as never, set: next => { current = next } }
}
const testStateDir = mkdtempSync(join(tmpdir(), 'dsh-superagent-test-'))
const defaultSandbox = resolveSandboxConfig(SandboxConfigSchema.parse({}), join(testStateDir, 'sandbox'))
export const testMachine = (overrides: Partial<Machine> = {}): Machine => ({
  stateDir: testStateDir, scratchRoot: '', promptMaxChars: reference(100000), admissionContextMaxPages: reference(10),
  admissionContextTimeoutMs: reference(15000), sandbox: defaultSandbox, bootstrap: { operator: '', scopes: [], credential: '', credentialFile: '' },
  prAgent: { command: '', commandArgs: [], model: '', engineVersion: '', timeoutMs: 600_000, tempRoot: '', envNames: [], env: {}, providerEnvFiles: [] },
  review: { checkout: '', model: { model: '', provider: '', reasoningEffort: '' } }, sessionBindings: undefined,
  ...overrides,
})
export const testDeployment = (overrides: Partial<Deployment> = {}): Deployment => ({
  ...testMachine(), repository: 'acme/widgets',
  github: { cli: '/bin/false', login: 'agent-bot', noreply: '7+agent-bot@users.noreply.github.com' },
  feishu: { cli: '/bin/false', botId: 'ou_bot', appId: 'cli_bot', brand: 'feishu', name: 'Widgets Bot' },
  ...overrides,
})
