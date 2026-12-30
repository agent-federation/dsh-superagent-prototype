import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SandboxLedger, sandboxId, type SandboxGeneration } from '../src/app/sandbox.ts'
import { DockerSandbox, NodeRunner, type SandboxSpec } from '../src/app/sandbox-docker.ts'
import { tempRoot } from './fixtures/tmp.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const enabled = process.env.DSH_SANDBOX_DOCKER === '1'
const docker = (args: string[], input?: string): string => execFileSync('docker', args, { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] })
// The daemon profile decides whether the positive lifecycle tests can run; a rootful
// daemon is refused by the backend itself.
const rootless = enabled && (JSON.parse(docker(['info', '--format', '{{json .SecurityOptions}}'])) as string[]).includes('name=rootless')

/** The KV surface the ledger uses, in memory. */
class MemoryKV {
  readonly map = new Map<string, unknown>()
  get<V>(name: string): V | undefined { return this.map.get(name) as V | undefined }
  set<V>(name: string, value: V): void { this.map.set(name, value) }
  delete(name: string): void { this.map.delete(name) }
  keys(family: string | { prefix: string }): string[] {
    const prefix = typeof family === 'string' ? family : family.prefix
    return [...this.map.keys()].filter(name => name.startsWith(prefix))
  }
  atomic<T>(operation: () => T): T { return operation() }
}

describe.skipIf(!enabled)('DockerSandbox on real Docker', () => {
  let base: string
  let assignment: string
  let release: string
  let bootstrap: string
  let bootstrapDigest: string
  let image: string
  const created = new Set<string>()
  const generation: SandboxGeneration = { ticketId: 'ticket-integration', assignmentId: 'assignment-integration', generation: 1 }
  const runner = new NodeRunner()
  let spec: SandboxSpec

  beforeAll(() => {
    base = realpathSync(tempRoot('sandbox-docker-'))
    assignment = join(base, 'assignment')
    release = join(base, 'release')
    mkdirSync(assignment, { recursive: true })
    bootstrap = join(base, 'bootstrap')
    execFileSync('sh', [join(ROOT, 'scripts', 'bootstrap', 'build.sh'), bootstrap], { stdio: 'ignore' })
    bootstrapDigest = createHash('sha256').update(readFileSync(bootstrap)).digest('hex')
    const name = process.env.DSH_SANDBOX_IMAGE ?? 'postgres:16-alpine'
    const digests = JSON.parse(docker(['inspect', '--format', '{{json .RepoDigests}}', name])) as string[]
    if (!digests[0]) throw new Error(`${name} has no repository digest; load a registry-pulled image`)
    image = digests[0]
    spec = { image, assignmentDirectory: assignment, bootstrapPath: bootstrap, bootstrapDigest, releaseDirectory: release,
      releaseTimeoutSeconds: 30, ...rootless ? {} : { containerUser: `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}` } }
  })
  afterAll(() => {
    for (const name of created) try { docker(['rm', '-f', name]) } catch { /* already gone */ }
    rmSync(base, { recursive: true, force: true })
  })

  it.skipIf(!rootless)('starts, attests and releases a container, then stops it', async () => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const sandbox = new DockerSandbox({ ledger, runner, spec, generationOf: () => 1 })
    const record = await sandbox.start(generation)
    created.add(record.name)
    expect(record.state).toBe('released')
    expect(record.attestationDigest).toMatch(/^[0-9a-f]{64}$/)
    expect(docker(['inspect', '--format', '{{.State.Running}}', record.containerId!]).trim()).toBe('true')
    expect(docker(['logs', record.containerId!])).toContain('RELEASED')
    await sandbox.stop(record, 'integration test')
    expect(() => docker(['inspect', record.containerId!])).toThrow()
    expect(ledger.list()).toEqual([])
  })

  it('refuses a wrong bootstrap digest and leaves no container', async () => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const sandbox = new DockerSandbox({ ledger, runner, spec: { ...spec, bootstrapDigest: '0'.repeat(64) }, generationOf: () => 1 })
    await expect(sandbox.start(generation)).rejects.toThrow(/bootstrap digest/)
    expect(() => docker(['inspect', `dsh-sandbox-${sandboxId(generation).slice(-32)}`])).toThrow()
    expect(ledger.list()).toEqual([])
  })

  it.skipIf(!rootless)('reconciles a running container after a restart by removing it', async () => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const first = new DockerSandbox({ ledger, runner, spec, generationOf: () => 1 })
    const record = await first.start(generation)
    created.add(record.name)
    const second = new DockerSandbox({ ledger, runner, spec, generationOf: () => 1 })
    expect(await second.reconcile()).toEqual([])
    expect(() => docker(['inspect', record.containerId!])).toThrow()
    expect(ledger.list()).toEqual([])
  })

  it.skipIf(rootless)('refuses a rootful Docker daemon before creating anything', async () => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const sandbox = new DockerSandbox({ ledger, runner, spec, generationOf: () => 1 })
    await expect(sandbox.start(generation)).rejects.toThrow(/not rootless/)
    expect(ledger.list()).toEqual([])
  })

  it('fences a stale generation before creating anything', async () => {
    const ledger = new SandboxLedger(new MemoryKV() as never)
    const sandbox = new DockerSandbox({ ledger, runner, spec, generationOf: () => 2 })
    await expect(sandbox.start(generation)).rejects.toThrow(/no longer current/)
    expect(ledger.list()).toEqual([])
  })
})
