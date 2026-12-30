import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Config, machineOf } from '../src/deployment.ts'
import { DEFAULT_BROKER_FS_BYTES, resolveSandboxConfig, SandboxConfigSchema, validateSandboxConfig } from '../src/sandbox/config.ts'
import { tempRoot } from './fixtures/tmp.ts'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const temp = (): string => { const dir = tempRoot('sandbox-config-'); dirs.push(dir); return dir }

const stateDir = '/tmp/dsh-sandbox-config-state'
const validEnabled = () => resolveSandboxConfig(SandboxConfigSchema.parse({
  enabled: true,
  brokerFs: '/tmp/dsh-sandbox-config-state/broker-fs',
  image: `registry.example/worker@sha256:${'a'.repeat(64)}`,
  bootstrapPath: '/opt/dsh/bootstrap',
  bootstrapDigest: 'b'.repeat(64),
}), stateDir)

describe('sandbox configuration', () => {
  it('is disabled by default and fills stateDir-derived defaults', () => {
    const resolved = resolveSandboxConfig(SandboxConfigSchema.parse({}), stateDir)
    expect(resolved).toMatchObject({
      enabled: false, brokerFs: '', image: '', bootstrapPath: '', bootstrapDigest: '',
      helperPath: `${stateDir}/broker/bin/dsh-peer-helper`, gatePath: `${stateDir}/broker/bin/dsh-git-gate`,
      gitPath: '/usr/bin/git', dockerBinary: '/usr/bin/docker', dockerHost: `unix:///run/user/${process.getuid?.() ?? 0}/docker.sock`,
      baseBranch: 'main', branchPrefix: 'agent/', capabilityTtlSeconds: 12 * 3600, releaseTimeoutSeconds: 120,
      brokerFsBytes: DEFAULT_BROKER_FS_BYTES, releaseDirectory: `${stateDir}/sandbox/releases`,
      socketRoot: `/run/user/${process.getuid?.() ?? 0}/dsh-broker`,
    })
    expect(DEFAULT_BROKER_FS_BYTES).toBe(1_678_770_176)
    expect(validateSandboxConfig(resolved)).toEqual([])
  })

  it('accepts a valid enabled configuration with immutable image digests', () => {
    expect(validateSandboxConfig(validEnabled())).toEqual([])
    expect(validateSandboxConfig({ ...validEnabled(), image: `sha256:${'c'.repeat(64)}` })).toEqual([])
  })

  it('names every problem of an invalid enabled configuration', () => {
    const problems = validateSandboxConfig({
      ...validEnabled(), brokerFs: 'relative/broker-fs', socketRoot: 'relative/run', image: 'worker:latest', bootstrapPath: 'bootstrap',
      bootstrapDigest: 'xyz', helperPath: 'helper', gatePath: 'gate', gitPath: 'git', dockerBinary: 'docker',
      dockerHost: 'tcp://127.0.0.1:2375', baseBranch: 'bad..branch', branchPrefix: '',
    })
    const text = problems.join('\n')
    expect(text).toMatch(/sandbox\.brokerFs must be an absolute path/)
    expect(text).toMatch(/sandbox\.socketRoot must be an absolute path/)
    expect(text).toMatch(/sandbox\.image must be pinned to an immutable digest/)
    expect(text).toMatch(/sandbox\.bootstrapPath must be an absolute path/)
    expect(text).toMatch(/sandbox\.bootstrapDigest must be 64 lowercase hex/)
    expect(text).toMatch(/sandbox\.helperPath must be an absolute path/)
    expect(text).toMatch(/sandbox\.gatePath must be an absolute path/)
    expect(text).toMatch(/sandbox\.gitPath must be an absolute path/)
    expect(text).toMatch(/sandbox\.dockerBinary must be an absolute path/)
    expect(text).toMatch(/sandbox\.dockerHost must be a unix:\/\/\/ rootless Docker endpoint/)
    expect(text).toMatch(/sandbox\.baseBranch must be a valid branch name/)
    expect(text).toMatch(/sandbox\.branchPrefix must be a non-empty valid branch prefix/)
  })

  it('keeps the plugin configuration valid when disabled, and rejects an invalid sandbox block once enabled', () => {
    const dir = temp()
    const disabled = machineOf(Config({ stateDir: dir }))
    expect(disabled.sandbox).toMatchObject({ enabled: false, brokerFs: '' })
    expect(() => machineOf(Config({ stateDir: dir, sandbox: { enabled: true } }))).toThrow(/sandbox configuration is invalid/)
    const valid = machineOf(Config({
      stateDir: dir,
      sandbox: {
        enabled: true, brokerFs: join(dir, 'broker-fs'), image: `worker@sha256:${'a'.repeat(64)}`,
        bootstrapPath: join(dir, 'bootstrap'), bootstrapDigest: 'b'.repeat(64),
      },
    }))
    expect(valid.sandbox).toMatchObject({ enabled: true, brokerFs: join(dir, 'broker-fs'), helperPath: join(dir, 'broker', 'bin', 'dsh-peer-helper') })
    expect(() => machineOf(Config({ stateDir: dir, sandbox: { enabled: true, extra: 1 } }))).toThrow()
  })
})
