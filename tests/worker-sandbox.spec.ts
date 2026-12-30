import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { WorkerSandboxes } from '../src/app/worker-sandbox.ts'
import { installLogSink } from '../src/infra/log-sink.ts'
import { WatermarkFileProbe } from '../src/sandbox/dispatch.ts'
import { resolveSandboxConfig, SandboxConfigSchema } from '../src/sandbox/config.ts'
import { testDeployment } from './fixtures/deployment.ts'
import type { Ticket } from '../src/core/index.ts'
import { socketDir, tempRoot } from './fixtures/tmp.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tempDirs: string[] = []
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function memoryStore(tickets: Ticket[]) {
  const map = new Map<string, unknown>()
  return {
    get: (key: string) => map.get(key),
    set: (key: string, value: unknown) => { map.set(key, value) },
    delete: (key: string) => { map.delete(key) },
    keys: (prefix: string | { prefix: string }) => { const p = typeof prefix === 'string' ? prefix : prefix.prefix; return [...map.keys()].filter(key => key.startsWith(p)) },
    atomic: <T,>(operation: () => T): T => operation(),
    tickets: {
      get: (id: string) => tickets.find(ticket => ticket.id === id),
      list: () => tickets,
      open: () => tickets.filter(ticket => !ticket.ended),
    },
  }
}

/** One short socket root per test process: a `sun_path` is 108 bytes, and a path under the checkout's root is longer. */
const SOCKET_ROOT = socketDir('worker-sandbox-config-')

function sandboxConfig(root: string, over: Record<string, unknown> = {}) {
  return resolveSandboxConfig(SandboxConfigSchema.parse({
    enabled: true,
    brokerFs: join(root, 'broker-fs'),
    // A unix socket must fit a `sun_path`; the deployment uses /run/user/<uid> for the same reason.
    socketRoot: SOCKET_ROOT,
    image: `worker@sha256:${'a'.repeat(64)}`,
    bootstrapPath: join(root, 'bootstrap'),
    bootstrapDigest: 'b'.repeat(64),
    helperPath: join(root, 'dsh-peer-helper'),
    gatePath: join(root, 'dsh-git-gate'),
    gitPath: join(root, 'git'),
    dockerBinary: join(root, 'docker'),
    ...over,
  }), join(root, 'state'))
}

function machine(config: ReturnType<typeof sandboxConfig>) {
  return { stateDir: join(config.brokerFs, '..', 'state'), promptMaxChars: { get: () => 100000 }, admissionContextMaxPages: { get: () => 10 },
    admissionContextTimeoutMs: { get: () => 15000 }, sandbox: config } as never
}

const ticket = (directory: string): Ticket => ({
  id: 'ticket-1', title: 'Fix it', decisionId: 'decision-1',
  mandate: { strength: 'explicit', basis: { kind: 'request', rules: [] } } as never,
  channels: [], assignments: [{ id: 'assignment-1', state: 'running', createdAt: '2026-12-22T00:00:00.000Z' }],
  inputs: [], undelivered: [], createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
  origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] },
  execution: { name: 'fix-it', directory, assignment: 'do it' },
}) as never

describe('WorkerSandboxes disabled', () => {
  it('does not read or adopt the watermark while the sandbox is disabled', () => {
    const root = tempRoot('worker-sandbox-off-wm-'); tempDirs.push(root)
    // An absolute state directory, still disabled: the instance must not even read the credential file.
    const config = sandboxConfig(root, { enabled: false })
    const credentials = join((machine(config) as unknown as { stateDir: string }).stateDir, 'credentials')
    mkdirSync(credentials, { recursive: true, mode: 0o700 })
    // The same signing key the service will use: a different key would make read() fail verification, so
    // both the gated and the ungated code would leave the floor at 0 and the test could not fail at all.
    const key = Buffer.alloc(32, 5)
    new WatermarkFileProbe(join(credentials, 'freshness-watermark.json'), key).publish({ revision: 4, revocationEpoch: 2 }, Date.now())
    const warnings: string[] = []
    const service = new WorkerSandboxes(new Context(), {
      machine: machine(config), store: memoryStore([]) as never, environment: () => [], deployment: () => testDeployment(),
      report: message => warnings.push(message), watermarkKey: key,
    })
    const internals = service as unknown as {
      grants: { authorization: () => { revision: number } }
      dispatch: { acceptedRevision: number }
    }
    expect(internals.grants.authorization().revision).toBe(0)
    expect(internals.dispatch.acceptedRevision).toBe(0)
    expect(warnings).toEqual([])
  })

  it('leaves every shell on the host and does nothing on ensure/stop', async () => {
    const root = tempRoot('worker-sandbox-off-'); tempDirs.push(root)
    const config = resolveSandboxConfig(SandboxConfigSchema.parse({}), join(root, 'state'))
    const service = new WorkerSandboxes(new Context(), {
      machine: machine(config), store: memoryStore([]) as never, environment: () => [], deployment: () => testDeployment(),
    })
    expect(service.enabled).toBe(false)
    expect(service.targetFor({ workdir: '/tmp/anything' })).toEqual({ mode: 'local' })
    await expect(service.ensure({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 })).resolves.toBeUndefined()
    await expect(service.stop({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 }, 'test')).resolves.toBeUndefined()
    await expect(service.start()).resolves.toBeUndefined()
  })
})

describe('WorkerSandboxes enabled', () => {
  let binaryDirectory: string
  let helperPath: string
  beforeAll(() => {
    binaryDirectory = tempRoot('worker-sandbox-bin-')
    const built = spawnSync('sh', [join(ROOT, 'scripts/broker/build.sh'), binaryDirectory], { encoding: 'utf8' })
    if (built.status !== 0) throw new Error(`broker helper build failed: ${built.stderr}`)
    helperPath = join(binaryDirectory, 'dsh-peer-helper')
  })
  afterAll(() => rmSync(binaryDirectory, { recursive: true, force: true }))

  function create(root: string, options: { configOverrides?: Record<string, unknown>; tickets?: Ticket[]; report?: (message: string) => void;
    environment?: () => { key: string; value: string;
    description: { zh: string; en: string }; owner: string }[] } = {}) {
    const config = sandboxConfig(root, options.configOverrides ?? {})
    mkdirSync(config.brokerFs, { recursive: true, mode: 0o700 })
    for (const path of [config.bootstrapPath, config.gatePath, config.gitPath, config.dockerBinary]) writeFileSync(path, 'x')
    if (options.configOverrides?.helperPath === undefined) {
      copyFileSync(helperPath, config.helperPath)
      chmodSync(config.helperPath, 0o755)
    }
    const ticketDirectory = join(root, 'state', 'work', 'ticket-1')
    mkdirSync(ticketDirectory, { recursive: true })
    const tickets = options.tickets ?? [ticket(ticketDirectory)]
    const ledgerRecords: string[] = []
    const capturedOptions: unknown[] = []
    const capturedCredentials: string[] = []
    const service = new WorkerSandboxes(new Context(), {
      machine: machine(config), store: memoryStore(tickets) as never,
      environment: options.environment ?? (() => [
        { key: 'DSH_SUPERAGENT_TICKET', value: 'ticket-1', description: { zh: '', en: '' }, owner: 'executor' },
        { key: 'DSH_SUPERAGENT_NAME', value: 'fix-it', description: { zh: '', en: '' }, owner: 'executor' },
        { key: 'DSH_SUPERAGENT_DIR', value: ticketDirectory, description: { zh: '', en: '' }, owner: 'executor' },
        { key: 'DSH_HOME', value: '/home/agent/.dsh-superagent', description: { zh: '', en: '' }, owner: 'dsh' },
      ]),
      deployment: () => testDeployment({ repository: 'owner/name' }),
      ...options.report ? { report: options.report } : {},
      verifyBrokerFs: () => undefined,
      systemdAvailable: () => true,
      createSandbox: sandboxOptions => ({
        start: async (generation) => {
          capturedOptions.push(sandboxOptions)
          const credential = sandboxOptions.capability?.token
          capturedCredentials.push(typeof credential === 'function' ? credential('container-1') : credential ?? '')
          let record = sandboxOptions.ledger.begin(generation, 'spec', 'nonce', 'dsh-sandbox-test', '/tmp/release')
          record = sandboxOptions.ledger.advance(record.id, 'created', { containerId: 'container-1' })
          record = sandboxOptions.ledger.advance(record.id, 'attested', { attestationDigest: 'digest' })
          record = sandboxOptions.ledger.advance(record.id, 'released')
          ledgerRecords.push(record.id)
          return record
        },
        stop: async (record) => {
          const stopping = sandboxOptions.ledger.advance(record.id, 'stopping')
          sandboxOptions.ledger.advance(stopping.id, 'removed')
          sandboxOptions.ledger.drop(stopping.id)
        },
      }),
    })
    return { service, config, ticketDirectory, ledgerRecords, capturedOptions, capturedCredentials }
  }

  it('adopts the persisted watermark revision and epoch at construction, before the first decision (#300)', () => {
    const root = tempRoot('worker-sandbox-watermark-'); tempDirs.push(root)
    // The first instance provisions the signing key; the previous process then publishes revision 4, epoch 2.
    const first = create(root)
    const credentials = join(first.config.brokerFs, '..', 'state', 'credentials')
    const key = readFileSync(join(credentials, 'freshness-watermark.key'))
    new WatermarkFileProbe(join(credentials, 'freshness-watermark.json'), key).publish({ revision: 4, revocationEpoch: 2 }, Date.now())
    // A restart builds the service over the same state and must seed both floors from that one read.
    const { service } = create(root)
    const internals = service as unknown as {
      grants: { authorization: () => { revision: number; s: { revocationEpoch: number } } }
      dispatch: { acceptedRevision: number }
    }
    expect(internals.grants.authorization()).toMatchObject({ revision: 4, s: { revocationEpoch: 2 } })
    expect(internals.dispatch.acceptedRevision).toBe(4)
  })

  it('reports a damaged watermark after start instead of silently starting from zero', async () => {
    const root = tempRoot('worker-sandbox-badwm-'); tempDirs.push(root)
    const first = create(root)
    writeFileSync(join(first.config.brokerFs, '..', 'state', 'credentials', 'freshness-watermark.json'), '{"body":', { mode: 0o600 })
    const warnings: string[] = []
    const { service } = create(root, { report: message => warnings.push(message) })
    // Construction has no logger, so nothing is claimed there; the warning is flushed once start() runs.
    expect(warnings).toEqual([])
    await service.start()
    expect(warnings.join('\n')).toMatch(/freshness watermark is unreadable at startup/)
  })

  it('reports a degraded sandbox through the logger the service log carries, so it is not silent (#319)', async () => {
    const root = tempRoot('worker-sandbox-log-'); tempDirs.push(root)
    const first = create(root)
    writeFileSync(join(first.config.brokerFs, '..', 'state', 'credentials', 'freshness-watermark.json'), '{"body":', { mode: 0o600 })
    // DSH's logger records into memory and writes no process log; the sink installed by the plugin entry is what puts
    // this record in the service log. Here the sink's writer stands in for that log, so it is what the test reads.
    const ctx = new Context()
    const lines: string[] = []
    const sink = installLogSink(ctx, line => lines.push(line))
    await sink.ready
    const config = sandboxConfig(root)
    for (const path of [config.bootstrapPath, config.gatePath, config.gitPath, config.dockerBinary]) writeFileSync(path, 'x')
    new WorkerSandboxes(ctx, { machine: machine(config), store: memoryStore([ticket(join(root, 'state', 'work', 'ticket-1'))]) as never,
      environment: () => [], deployment: () => testDeployment(), verifyBrokerFs: () => undefined,
      systemdAvailable: () => true }).start()
    // Construction found the damage before any logger was wired; start() reports it, through the logger, into the log.
    expect(lines.join('\n')).toMatch(/^warn dsh-superagent sandbox: freshness watermark is unreadable at startup: /m)
    sink.dispose()
    await ctx.fiber.dispose()
  })

  it('starts reconciliation with no records and reports unavailable targets before any Assignment starts', async () => {
    const root = tempRoot('worker-sandbox-start-'); tempDirs.push(root)
    const { service } = create(root)
    await service.start()
    expect(service.targetFor({ workdir: join(root, 'state', 'work', 'ticket-1') })).toMatchObject({ mode: 'unavailable' })
    expect(service.targetFor({ workdir: join(root, 'state', 'work', 'ticket-1'), sessionId: 'worker-ticket-1' })).toMatchObject({ mode: 'unavailable' })
  })

  it('starts an Assignment sandbox, resolves its container and allowlisted environment, and tears it down', async () => {
    const root = tempRoot('worker-sandbox-run-'); tempDirs.push(root)
    const { service, config, ticketDirectory, ledgerRecords, capturedOptions } = create(root)
    await service.start()
    await service.ensure({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 })
    expect(ledgerRecords).toHaveLength(1)
    expect(capturedOptions[0]).toMatchObject({ spec: { containerUser: '0:0',
      broker: { socketDirectory: join(config.socketRoot, 'assignment-1', 'socket'), gitDirectory: join(config.brokerFs, 'assignment-1', 'git') } } })
    const target = service.targetFor({ workdir: ticketDirectory, sessionId: 'worker-ticket-1' })
    expect(target).toMatchObject({ mode: 'container', containerId: 'container-1', assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1,
      environment: { DSH_SUPERAGENT_TICKET: 'ticket-1', DSH_SUPERAGENT_NAME: 'fix-it', DSH_SUPERAGENT_DIR: ticketDirectory },
      docker: { binary: config.dockerBinary, host: config.dockerHost } })
    if (target.mode === 'container') {
      expect(target.environment.DSH_HOME).toBeUndefined()
      expect(target.hostCwd).toBe(join(config.brokerFs, 'assignment-1', 'work', 'control', 'cli-cwd'))
      expect(existsSync(target.hostCwd)).toBe(true)
    }
    // Resolved by working directory when no Session id is present (e.g. a subagent).
    expect(service.targetFor({ workdir: join(ticketDirectory, 'sub') })).toMatchObject({ mode: 'container', containerId: 'container-1' })
    // A directory outside the Assignment never resolves to the container.
    expect(service.targetFor({ workdir: join(root, 'elsewhere') })).toMatchObject({ mode: 'unavailable' })
    await service.stop({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 }, 'test done')
    expect(service.targetFor({ workdir: ticketDirectory })).toMatchObject({ mode: 'unavailable' })
    expect(existsSync(join(config.brokerFs, 'assignment-1'))).toBe(false)
  })

  it('names the same account in the container\'s principal and its grant, with or without the account variable', async () => {
    // With the account variable the container acts as that account; without it, as the deployment's login.
    // Either way the caller principal and the grant name one account, so requests are not principal mismatches.
    for (const [label, account, expected] of [['explicit', 'it-start', 'it-start'], ['absent', undefined, 'agent-bot']] as const) {
      const root = tempRoot(`worker-sandbox-account-${label}-`); tempDirs.push(root)
      const environment = () => [
        { key: 'DSH_SUPERAGENT_TICKET', value: 'ticket-1', description: { zh: '', en: '' }, owner: 'executor' },
        { key: 'DSH_SUPERAGENT_DIR', value: join(root, 'state', 'work', 'ticket-1'), description: { zh: '', en: '' }, owner: 'executor' },
        ...account === undefined ? [] : [{ key: 'DSH_SUPERAGENT_GITHUB_ACCOUNT', value: account, description: { zh: '', en: '' }, owner: 'source' }],
      ]
      const { service, capturedCredentials } = create(root, { environment })
      await service.start()
      await service.ensure({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 })
      // The credential file carries the capability, then the binding whose accountId the broker compares.
      const [, binding = ''] = (capturedCredentials[0] ?? '').split('\n')
      expect(JSON.parse(binding), label).toMatchObject({ accountId: expected, assignmentId: 'assignment-1', ticketId: 'ticket-1' })
      await service.stop({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 }, 'done')
    }
  })

  it('fails closed when a sandbox prerequisite is missing', async () => {
    const root = tempRoot('worker-sandbox-missing-'); tempDirs.push(root)
    const { service } = create(root, { configOverrides: { helperPath: join(root, 'missing-helper') } })
    await expect(service.start()).rejects.toThrow(`U16-C sandbox is enabled but the helper path does not exist: ${join(root, 'missing-helper')}`)
    const config = sandboxConfig(root)
    mkdirSync(config.brokerFs, { recursive: true, mode: 0o700 })
    for (const path of [config.bootstrapPath, config.gatePath, config.gitPath, config.dockerBinary]) writeFileSync(path, 'x')
    writeFileSync(config.helperPath, 'x')
    const service2 = new WorkerSandboxes(new Context(), {
      machine: machine(config), store: memoryStore([]) as never, environment: () => [], deployment: () => testDeployment(),
      verifyBrokerFs: () => undefined, systemdAvailable: () => false,
    })
    await expect(service2.start()).rejects.toThrow(/systemd user bus is not available/)
  })

  it('quarantines a record with a unit but no gate identity after a crash and blocks admissions', async () => {
    const root = tempRoot('worker-sandbox-crash-'); tempDirs.push(root)
    const { service, config } = create(root)
    const opId = 'crash-op'
    const operations = join(config.brokerFs, 'operations')
    mkdirSync(operations, { recursive: true, mode: 0o700 })
    const tempDirectory = join(config.brokerFs, 'assignment-1', 'work', 'tmp', opId)
    mkdirSync(tempDirectory, { recursive: true, mode: 0o700 })
    writeFileSync(join(tempDirectory, 'incoming.bundle'), 'bundle-data')
    writeFileSync(join(operations, `${opId}.json`), JSON.stringify({
      version: 1, opId, kind: 'git.push', assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1,
      instanceId: 'dead-broker', brokerPid: 2_147_483_647, brokerStarttime: '1',
      unit: 'dsh-git-assignment-1-1-crash-op-1.scope', tempDirectory, state: 'running',
      createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
    }))
    await service.start()
    // The missing gate identity makes the unit-only evidence insufficient: no deletion, no release.
    expect(existsSync(tempDirectory)).toBe(true)
    expect(JSON.parse(readFileSync(join(operations, `${opId}.json`), 'utf8')).state).toBe('quarantined')
    expect(service.degradedReason).toMatch(/previous broker operation/)
    await expect(service.ensure({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1 })).rejects.toThrow(/degraded/)
  })

  it('refuses a BROKER_FS without mode 0700', async () => {
    const root = tempRoot('worker-sandbox-mode-'); tempDirs.push(root)
    const config = sandboxConfig(root)
    mkdirSync(config.brokerFs, { recursive: true, mode: 0o700 })
    chmodSync(config.brokerFs, 0o755)
    const service = new WorkerSandboxes(new Context(), {
      machine: machine(config), store: memoryStore([]) as never, environment: () => [], deployment: () => testDeployment(),
      systemdAvailable: () => true,
    })
    await expect(service.start()).rejects.toThrow(/has mode 755, expected 700/)
  })

  it('refuses a BROKER_FS that is not a separate filesystem mount', async () => {
    const root = tempRoot('worker-sandbox-fs-'); tempDirs.push(root)
    const config = sandboxConfig(root)
    mkdirSync(config.brokerFs, { recursive: true, mode: 0o700 })
    const service = new WorkerSandboxes(new Context(), {
      machine: machine(config), store: memoryStore([]) as never, environment: () => [], deployment: () => testDeployment(),
      systemdAvailable: () => true,
    })
    await expect(service.start()).rejects.toThrow(/is not a separate filesystem mount/)
    expect(existsSync(config.brokerFs)).toBe(true)
  })
})
