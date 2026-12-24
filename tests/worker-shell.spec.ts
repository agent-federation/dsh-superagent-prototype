import { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle, SubprocessOutputReader, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import { afterEach, describe, expect, it } from 'vitest'
import { ContainerBashExecutor, containerExecArgv, containerKillScript, containerScript, normalizeWorkerShellConfig, shellQuote,
  type WorkerShellConfig } from '../src/sandbox/worker-shell.ts'
import type { ShellTarget, WorkerSandboxShellHost } from '../src/sandbox/worker.ts'
import { allowlistedWorkerEnvironment, sandboxGeneration, WORKER_ENV_ALLOWLIST } from '../src/sandbox/worker.ts'

const CONTAINER = 'a'.repeat(64)
interface Behavior { stdout?: string; stderr?: string; exitCode?: number | null; signal?: NodeJS.Signals | null; completes?: boolean }
class FakeHandle implements SubprocessHandle {
  readonly stdin = undefined
  readonly stdout = undefined
  readonly stderr = undefined
  readonly control = undefined
  readonly collected: { stdout: SubprocessOutputReader; stderr: SubprocessOutputReader }
  readonly done: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
  terminated = false
  private resolveDone!: (outcome: { exitCode: number | null; signal: NodeJS.Signals | null }) => void
  constructor(readonly spec: SubprocessSpawnSpec, behavior: Behavior) {
    const reader = (text: string): SubprocessOutputReader => ({ readFrom: fromByte => ({ text: text.slice(fromByte), nextOffset: text.length, lossy: false }) })
    this.collected = { stdout: reader(behavior.stdout ?? ''), stderr: reader(behavior.stderr ?? '') }
    this.done = new Promise(resolve => { this.resolveDone = resolve })
    spec.signal?.addEventListener('abort', () => { this.terminate() }, { once: true })
    if (behavior.completes !== false) {
      setTimeout(() => this.resolveDone({ exitCode: behavior.exitCode ?? 0, signal: behavior.signal ?? null }), 5)
    }
  }
  terminate(): void {
    if (this.terminated) return
    this.terminated = true
    this.resolveDone({ exitCode: null, signal: 'SIGKILL' })
  }
  waitForExit(): Promise<boolean> { return Promise.resolve(true) }
}

function setup(host: WorkerSandboxShellHost, config: WorkerShellConfig = { timeoutMs: 5000, maxTimeoutMs: 5000 }, behavior: (spec: SubprocessSpawnSpec) => Behavior = () => ({})) {
  const root = new Context()
  const spawns: SubprocessSpawnSpec[] = []
  const handles: FakeHandle[] = []
  const subprocess = {
    spawn: (spec: SubprocessSpawnSpec) => {
      spawns.push(spec)
      const handle = new FakeHandle(spec, behavior(spec))
      handles.push(handle)
      return handle
    },
  }
  root.reflect.provide('subprocess', subprocess)
  const executor = new ContainerBashExecutor(root, config, host)
  return { root, executor, spawns, handles }
}

const containerTarget = (over: Partial<Extract<ShellTarget, { mode: 'container' }>> = {}): Extract<ShellTarget, { mode: 'container' }> => ({
  mode: 'container', containerId: CONTAINER, assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1,
  environment: {
    DSH_SUPERAGENT_TICKET: 'ticket-1', DSH_SUPERAGENT_NAME: 'fix-it', DSH_SUPERAGENT_DIR: '/state/work/ticket-1',
    DSH_SUPERAGENT_BLOCKED_COMMANDS: 'rm', DSH_SUPERAGENT_GITHUB_REPOSITORY: 'owner/name',
    DSH_SUPERAGENT_GITHUB_ACCOUNT: 'bot', DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: '1+bot@users.noreply.github.com',
    DSH_SUPERAGENT_GITHUB_NUMBER: '', DSH_SUPERAGENT_GITHUB_PR_HEAD: '',
  },
  docker: { binary: '/usr/bin/docker', host: 'unix:///run/user/1003/docker.sock' },
  hostCwd: '/state/broker-fs/assignment-1/work/control/cli-cwd', ...over,
})
const containerHost = (target = containerTarget()): WorkerSandboxShellHost => ({ targetFor: () => target })

afterEach(() => { /* no shared state */ })

describe('worker shell builtins', () => {
  it('normalizes config with defaults and overrides', () => {
    expect(normalizeWorkerShellConfig()).toMatchObject({ timeoutMs: 120_000, maxTimeoutMs: 600_000, maxOutputBytes: 64_000, graceMs: 3_000 })
    expect(normalizeWorkerShellConfig({ timeoutMs: 5000, maxTimeoutMs: 5000 })).toMatchObject({ timeoutMs: 5000, maxTimeoutMs: 5000 })
  })

  it('quotes commands and builds container scripts', () => {
    expect(shellQuote("echo 'hi'")).toBe("'echo '\\''hi'\\'''")
    expect(containerScript('echo hi', 'job1')).toContain('printf \'%s\\n\' "$$" > /tmp/dsh-jobs/job1.pid')
    expect(containerScript('echo hi', 'job1')).toContain("exec /bin/bash -c 'echo hi'")
    expect(containerKillScript('job1')).toContain('kill -TERM -"$p"')
    expect(containerKillScript('job1')).toContain('kill -KILL "$p"')
    expect(containerKillScript('job1')).toContain('rm -f /tmp/dsh-jobs/job1.pid')
  })

  it('builds docker exec argv with only the allowlisted environment', () => {
    const argv = containerExecArgv(containerTarget(), '/state/work/ticket-1', containerScript('echo hi', 'job1'), false)
    expect(argv.slice(0, 7)).toEqual(['/usr/bin/docker', '--host', 'unix:///run/user/1003/docker.sock', 'exec', '-w', '/state/work/ticket-1', '-e'])
    expect(argv).not.toContain('-i')
    for (const entry of ['HOME=/tmp', 'TMPDIR=/tmp', 'XDG_CACHE_HOME=/tmp/.cache', 'XDG_CONFIG_HOME=/tmp/.config', 'DSH_SUPERAGENT_TICKET=ticket-1', 'DSH_SUPERAGENT_GITHUB_NUMBER=']) {
      expect(argv).toContain(entry)
    }
    for (const forbidden of ['DSH_HOME', 'DSH_PROFILE_DIR', 'DSH_SESSION_ID', 'GH_TOKEN', 'GITHUB_TOKEN']) {
      expect(argv.some(arg => arg.startsWith(`${forbidden}=`))).toBe(false)
    }
    expect(argv).toContain(CONTAINER)
    const withStdin = containerExecArgv(containerTarget(), '/state/work/ticket-1', 'x', true)
    expect(withStdin.slice(3, 5)).toEqual(['exec', '-i'])
  })

  it('filters the Worker environment to the exact allowlist', () => {
    const env = allowlistedWorkerEnvironment([
      { key: 'DSH_SUPERAGENT_TICKET', value: 't1' }, { key: 'DSH_SUPERAGENT_DIR', value: '/d' },
      { key: 'DSH_HOME', value: '/home/agent/.dsh-superagent' }, { key: 'DSH_PROFILE_DIR', value: '/p' },
      { key: 'GH_TOKEN', value: 'secret' }, { key: 'HOME', value: '/home/agent' },
      { key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', value: 'o/n' }, { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', value: '7' },
    ])
    expect(env).toEqual({ DSH_SUPERAGENT_TICKET: 't1', DSH_SUPERAGENT_DIR: '/d', DSH_SUPERAGENT_GITHUB_REPOSITORY: 'o/n', DSH_SUPERAGENT_GITHUB_NUMBER: '7' })
    expect(Object.keys(env).every(name => WORKER_ENV_ALLOWLIST.includes(name))).toBe(true)
  })

  it('computes the assignment generation from the ticket assignment ordinal', () => {
    const ticket = { id: 'ticket-1', assignments: [{ id: 'a1' }, { id: 'a2' }] } as never
    expect(sandboxGeneration(ticket, 'a1')).toEqual({ ticketId: 'ticket-1', assignmentId: 'a1', generation: 1 })
    expect(sandboxGeneration(ticket, 'a2')).toEqual({ ticketId: 'ticket-1', assignmentId: 'a2', generation: 2 })
  })
})

describe('container-backed shell executor', () => {
  it('resolves and clamps timeouts and defaults the workdir', () => {
    const { executor } = setup({ targetFor: () => ({ mode: 'local' }) }, { cwd: '/state/work/t1', timeoutMs: 5000, maxTimeoutMs: 5000 })
    expect(executor.resolve({ command: 'echo hi' })).toMatchObject({ workdir: '/state/work/t1', timeoutMs: 5000, onExpiry: 'kill' })
    expect(executor.resolve({ command: 'echo hi', timeoutMs: 60_000 })).toMatchObject({ timeoutMs: 5000 })
    expect(executor.resolve({ command: 'echo hi', timeoutMs: 100 })).toMatchObject({ timeoutMs: 100 })
    expect(executor.resolve({ command: 'echo hi', workdir: '/state/work/t1/sub' })).toMatchObject({ workdir: '/state/work/t1/sub' })
    expect(executor.program).toEqual({ dialect: 'bash', executable: 'bash' })
  })

  it('executes a command through docker exec and returns collected output', async () => {
    const { executor, spawns } = setup(containerHost(), { timeoutMs: 5000, maxTimeoutMs: 5000 },
      () => ({ stdout: 'hello\n', stderr: 'warn\n', exitCode: 0 }))
    const spec = executor.resolve({ command: 'echo hello', workdir: '/state/work/ticket-1',
      dshEnv: { DSH_SESSION_ID: 'worker-ticket-1', DSH_HOME: '/home/agent/.dsh-superagent', DSH_PROFILE_DIR: '/profile' } })
    const proc = await executor.execute(spec)
    const result = await proc.result()
    await proc.done
    expect(spawns).toHaveLength(1)
    const spawn = spawns[0]!
    expect(spawn.argv.slice(0, 4)).toEqual(['/usr/bin/docker', '--host', 'unix:///run/user/1003/docker.sock', 'exec'])
    expect(spawn.argv).toContain('-w')
    expect(spawn.argv[spawn.argv.indexOf('-w') + 1]).toBe('/state/work/ticket-1')
    expect(spawn.argv).toContain('DSH_SUPERAGENT_TICKET=ticket-1')
    expect(spawn.argv.some(arg => arg.startsWith('DSH_HOME=') || arg.startsWith('DSH_SESSION_ID=') || arg.startsWith('DSH_PROFILE_DIR='))).toBe(false)
    expect(spawn.argv.includes(CONTAINER)).toBe(true)
    expect(spawn.cwd).toBe('/state/broker-fs/assignment-1/work/control/cli-cwd')
    expect(spawn.env).toMatchObject({ DOCKER_HOST: 'unix:///run/user/1003/docker.sock', DOCKER_CONTEXT: '' })
    expect(spawn.stdio.stdin).toBe('ignore')
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, aborted: false, timeoutMs: 5000 })
    expect(result.stdout.text).toBe('hello\n')
    expect(result.stderr.text).toBe('warn\n')
  })

  it('passes stdin and uses -i when stdin is present', async () => {
    const { executor, spawns } = setup(containerHost(), { timeoutMs: 5000, maxTimeoutMs: 5000 }, () => ({ stdout: 'ok' }))
    const spec = executor.resolve({ command: 'cat', workdir: '/state/work/ticket-1', stdin: 'input-data' })
    const proc = await executor.execute(spec)
    await proc.result()
    expect(spawns[0]!.argv.slice(3, 5)).toEqual(['exec', '-i'])
    expect(spawns[0]!.stdio.stdin).toEqual({ data: 'input-data' })
  })

  it('fails closed when the sandbox is enabled but no container is available', async () => {
    const { executor, spawns } = setup({ targetFor: () => ({ mode: 'unavailable', reason: 'No active Worker sandbox for this Session' }) })
    const spec = executor.resolve({ command: 'echo hi', workdir: '/state/work/ticket-1' })
    await expect(executor.execute(spec)).rejects.toThrow(/Worker sandbox unavailable: No active Worker sandbox/)
    expect(spawns).toHaveLength(0)
  })

  it('keeps the host bash behavior when the sandbox is disabled', async () => {
    const { executor, spawns } = setup({ targetFor: () => ({ mode: 'local' }) }, { timeoutMs: 5000, maxTimeoutMs: 5000 }, () => ({ stdout: 'local\n' }))
    const spec = executor.resolve({ command: 'echo local', workdir: '/state/work/ticket-1', dshEnv: { DSH_SESSION_ID: 'worker-ticket-1', DSH_HOME: '/home/agent/.dsh-superagent' } })
    const proc = await executor.execute(spec)
    const result = await proc.result()
    expect(spawns).toHaveLength(1)
    expect(spawns[0]!.argv).toEqual(['bash', '-c', 'echo local'])
    expect(spawns[0]!.cwd).toBe('/state/work/ticket-1')
    expect(spawns[0]!.env).toMatchObject({ NO_COLOR: '1', TERM: 'dumb', DSH_SESSION_ID: 'worker-ticket-1', DSH_HOME: '/home/agent/.dsh-superagent' })
    expect(result.exitCode).toBe(0)
    expect(result.stdout.text).toBe('local\n')
  })

  it('kills the in-container process and then releases the docker exec client on kill()', async () => {
    const { executor, spawns, handles } = setup(containerHost(), { timeoutMs: 5000, maxTimeoutMs: 5000 },
      spawn => spawn.argv.some(arg => String(arg).includes('kill -TERM')) ? { completes: true } : { completes: false })
    const spec = executor.resolve({ command: 'sleep 100', workdir: '/state/work/ticket-1' })
    const proc = await executor.execute(spec)
    expect(spawns).toHaveLength(1)
    expect(proc.kill()).toBe(true)
    // The kill spawn runs inside the container and targets the recorded pid file.
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
    expect(spawns.length).toBeGreaterThanOrEqual(2)
    const killSpawn = spawns[1]!
    expect(killSpawn.argv.slice(0, 4)).toEqual(['/usr/bin/docker', '--host', 'unix:///run/user/1003/docker.sock', 'exec'])
    expect(killSpawn.argv.join(' ')).toContain('kill -TERM -"$p"')
    expect(killSpawn.argv.join(' ')).toContain('kill -KILL "$p"')
    expect(handles[0]!.terminated).toBe(true)
    await proc.done
    expect(proc.status).toBe('killed')
    expect(proc.kill()).toBe(false)
  })

  it('does not reject when the subprocess service is already disposed while killing', async () => {
    const { executor } = setup(containerHost())
    const disposed = { spawn: (): never => { throw new Error('subprocess is inactive') } }
    const killInContainer = (executor as unknown as {
      killInContainer: (subprocess: typeof disposed, target: ReturnType<typeof containerTarget>, jobId: string) => Promise<void>
    }).killInContainer.bind(executor)
    await expect(killInContainer(disposed, containerTarget(), 'job-1')).resolves.toBeUndefined()
  })

  it('classifies the executor timeout as timedOut and terminates the child', async () => {
    const { executor, spawns, handles } = setup({ targetFor: () => ({ mode: 'local' }) }, { timeoutMs: 20, maxTimeoutMs: 20 },
      () => ({ completes: false }))
    const spec = executor.resolve({ command: 'sleep 100', workdir: '/state/work/ticket-1' })
    const proc = await executor.execute(spec)
    const result = await proc.result()
    await proc.done
    expect(spawns).toHaveLength(1)
    expect(handles[0]!.terminated).toBe(true)
    expect(result).toMatchObject({ timedOut: true, aborted: false, exitCode: null, signal: 'SIGKILL' })
    expect(proc.status).toBe('killed')
  })

  it('classifies a caller abort as aborted', async () => {
    const controller = new AbortController()
    const { executor } = setup({ targetFor: () => ({ mode: 'local' }) }, { timeoutMs: 5000, maxTimeoutMs: 5000 },
      () => ({ completes: false }))
    const spec = executor.resolve({ command: 'sleep 100', workdir: '/state/work/ticket-1', signal: controller.signal })
    const proc = await executor.execute(spec)
    controller.abort(new Error('cancelled'))
    const result = await proc.result()
    await proc.done
    expect(result).toMatchObject({ timedOut: false, aborted: true })
  })
})
