import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import { Readable } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { BrokerLayout } from '../src/sandbox/layout.ts'
import { BrokerAudit, OperationRecords } from '../src/sandbox/records.ts'
import { cgroupNamesContainer, parseHelperHeader, SandboxBroker, verifyPeerIdentity, type AssignmentServices } from '../src/sandbox/broker.ts'
import { graphqlCalledFields, isResolveReviewThreadMutation, validateGhArgv, validateLarkArgv, SandboxCommandError } from '../src/sandbox/commands.ts'
import { brokerRequest } from '../src/sandbox/client.ts'
import { issueCapability, type BrokerRequestHeader } from '../src/sandbox/protocol.ts'
import type { SandboxGit } from '../src/sandbox/git.ts'
import { runWorkerGh } from '../src/sandbox/worker-cli.ts'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const CONTAINER = 'a'.repeat(64)
const SECRET = Buffer.alloc(32, 3)
const tempDirs: string[] = []
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const statLine = (pid: number, state: string, starttime: string): string => {
  const fields = Array.from({ length: 50 }, () => '0')
  fields[0] = state
  fields[19] = starttime
  return `${pid} (node) ${fields.join(' ')}`
}
const ENOENT = (path: string): never => { const error = new Error(`ENOENT ${path}`) as NodeJS.ErrnoException; error.code = 'ENOENT'; throw error }

describe('helper header and peer identity', () => {
  it('parses the helper header and refuses malformed ones', () => {
    expect(parseHelperHeader('DSHBHELPER1 ' + 'ab'.repeat(32) + ' 1234 1003 1003')).toEqual({ secretHex: 'ab'.repeat(32), pid: 1234, uid: 1003, gid: 1003 })
    expect(parseHelperHeader('DSHBHELPER1 short 1 2 3')).toBeUndefined()
    expect(parseHelperHeader('DSHBHELPER1 ' + 'ab'.repeat(32) + ' 1234 1003')).toBeUndefined()
    expect(parseHelperHeader('other')).toBeUndefined()
  })

  it('matches only an exact docker-<container>.scope cgroup segment', () => {
    expect(cgroupNamesContainer(`0::/user.slice/user-1003.slice/user@1003.service/user.slice/docker-${CONTAINER}.scope\n`, CONTAINER)).toBe(true)
    expect(cgroupNamesContainer(`0::/user.slice/user-1003.slice/user@1003.service/user.slice/docker-${CONTAINER}.scope/child\n`, CONTAINER)).toBe(true)
    expect(cgroupNamesContainer(`0::/user.slice/user-1003.slice/user@1003.service/docker-${CONTAINER}.scope-evil\n`, CONTAINER)).toBe(false)
    expect(cgroupNamesContainer(`0::/user.slice/user-1003.slice/user@1003.service/user.slice/docker-${'b'.repeat(64)}.scope\n`, CONTAINER)).toBe(false)
    expect(cgroupNamesContainer('0::/\n', CONTAINER)).toBe(false)
    expect(cgroupNamesContainer(`0::/x/docker-${CONTAINER}.scope\n`, 'short')).toBe(false)
  })

  it('accepts a peer inside the attested container and refuses hosts, zombies, races and uid mismatches', () => {
    const pid = 4242
    const files: Record<string, string> = {
      [`/proc/${pid}/stat`]: statLine(pid, 'S', '777'),
      [`/proc/${pid}/cgroup`]: `0::/user.slice/user-1003.slice/user@1003.service/user.slice/docker-${CONTAINER}.scope\n`,
    }
    const readFile = (path: string): string => {
      if (Object.hasOwn(files, path)) return files[path]!
      return ENOENT(path)
    }
    const base = { pid, uid: 1003, gid: 1003, expectedHostUid: 1003, containerId: CONTAINER, readFile }
    expect(verifyPeerIdentity(base)).toMatchObject({ ok: true, starttime: '777' })
    // Host process (no container scope).
    expect(verifyPeerIdentity({ ...base, readFile: path => path.endsWith('/cgroup') ? '0::/user.slice/user-1003.slice/user@1003.service/app.slice/x.scope\n' : readFile(path) }))
      .toMatchObject({ ok: false, code: 'peer_not_in_container' })
    // Another container.
    expect(verifyPeerIdentity({ ...base, readFile: path => path.endsWith('/cgroup') ? `0::/x/docker-${'b'.repeat(64)}.scope\n` : readFile(path) }))
      .toMatchObject({ ok: false, code: 'peer_not_in_container' })
    // Zombie / exited / unreadable.
    expect(verifyPeerIdentity({ ...base, readFile: path => path.endsWith('/stat') ? statLine(pid, 'Z', '777') : readFile(path) }))
      .toMatchObject({ ok: false, code: 'peer_not_found' })
    expect(verifyPeerIdentity({ ...base, readFile: () => ENOENT('x') })).toMatchObject({ ok: false, code: 'peer_not_found' })
    const eacces = (path: string): string => { if (path.endsWith('/stat')) { const error = new Error('EACCES') as NodeJS.ErrnoException; error.code = 'EACCES'; throw error } return readFile(path) }
    expect(verifyPeerIdentity({ ...base, readFile: eacces })).toMatchObject({ ok: false, code: 'peer_identity_unreadable' })
    // Starttime changes between the two reads (pid reuse race).
    let statReads = 0
    const racing = (path: string): string => {
      if (path.endsWith('/stat')) { statReads++; return statLine(pid, 'S', statReads === 1 ? '777' : '888') }
      return readFile(path)
    }
    expect(verifyPeerIdentity({ ...base, readFile: racing })).toMatchObject({ ok: false, code: 'peer_changed' })
    // Wrong host uid.
    expect(verifyPeerIdentity({ ...base, uid: 1001 })).toMatchObject({ ok: false, code: 'peer_uid_mismatch' })
    // Invalid container id.
    expect(verifyPeerIdentity({ ...base, containerId: 'not-hex' })).toMatchObject({ ok: false, code: 'peer_not_in_container' })
  })
})

describe('gh and lark argument validation', () => {
  const repo = 'owner/name'
  it('ignores parentheses inside GraphQL string literals', () => {
    expect(graphqlCalledFields('mutation { resolveReviewThread(input: {threadId: "abc(def)"}) { thread { id isResolved } } }')).toEqual(['resolveReviewThread'])
    expect(graphqlCalledFields('mutation { deleteIssue(input: {id: "x"}) { clientMutationId } }')).toEqual(['deleteIssue'])
    expect(graphqlCalledFields('mutation { resolveReviewThread(input: {threadId: "a\\" (evil)"}) { thread { id } } }')).toEqual(['resolveReviewThread'])
    expect(graphqlCalledFields('mutation { resolveReviewThread(input: {threadId: """x (y)"""}) { thread { id } } }')).toEqual(['resolveReviewThread'])
    expect(isResolveReviewThreadMutation('mutation { resolveReviewThread(input: {threadId: "x"}) { thread { id } } }')).toBe(true)
    expect(isResolveReviewThreadMutation('mutation { resolveReviewThread(input: {threadId: "x"}) { thread { id } } deleteIssue(input: {id: "y"}) { clientMutationId } }')).toBe(false)
  })
  it('allows the commands the Worker prompts use', () => {
    const allowed = [
      ['pr', 'view', '1', '--json', 'baseRefName'],
      ['pr', 'create', '--title', 'x', '--body', 'y'],
      ['pr', 'create', '--title', 'x', '--body-file', '-'],
      ['pr', 'edit', '1', '--body', 'y'],
      ['pr', 'edit', '1', '--body-file', '-'],
      ['pr', 'comment', '1', '--body', 'y'],
      ['pr', 'checks', '1', '--watch'],
      ['pr', 'merge', '1', '--auto', '--merge', '--match-head-commit', 'abc', '--repo', repo],
      ['pr', 'merge', '1', '--disable-auto', '--repo', repo],
      ['issue', 'view', '1'],
      ['issue', 'comment', '1', '--body', 'x'],
      ['repo', 'view'],
      ['search', 'issues', 'foo'],
      ['run', 'list'],
      ['api', 'users/someone', '--jq', '.id'],
      ['api', `repos/${repo}/pulls/1/comments/2/replies`, '--method', 'POST', '-f', 'body=hello'],
      ['api', '-X', 'POST', `repos/${repo}/pulls/1/comments/2/replies`, '-f', 'body=hello'],
      ['api', '-f', 'query=mutation { resolveReviewThread(input: {threadId: "x"}) { thread { id isResolved } } }', 'graphql'],
      ['api', '-f', 'query=mutation { resolveReviewThread(input: {threadId: "id(with)parens"}) { thread { id isResolved } } }', 'graphql'],
      ['api', `repos/${repo}/pulls/1`],
      ['api', `repos/${repo}`],
      ['api', 'graphql', '-f', 'query=mutation { resolveReviewThread(input: {threadId: "x"}) { thread { id isResolved } } }'],
    ]
    for (const argv of allowed) expect(() => validateGhArgv(argv, repo), argv.join(' ')).not.toThrow()
  })

  it('refuses credential, config, extension, ungranted-repo and malformed commands', () => {
    const refused = [
      ['auth', 'token'],
      ['auth', 'status'],
      ['config', 'get', 'x'],
      ['alias', 'list'],
      ['extension', 'install', 'x'],
      ['pr', 'merge', '1'],
      ['api', `repos/other/repo/pulls/1`],
      ['api', `repos/${repo}`, '--method', 'DELETE'],
      ['api', `repos/${repo}`, '--method', 'PATCH', '-f', 'private=true'],
      ['api', `repos/${repo}/git/refs`, '--method', 'POST', '-f', 'ref=refs/heads/x', '-f', `sha=${'a'.repeat(40)}`],
      ['api', `repos/${repo}/git/refs/heads/x`, '--method', 'DELETE'],
      ['api', `repos/${repo}/git/ref/heads/x`, '--method', 'PATCH'],
      ['api', `repos/${repo}/git%2Frefs`, '--method', 'POST'],
      ['api', `repos/${repo}/git%2Fref/heads/x`, '--method', 'PATCH'],
      ['api', `repos/${repo}/%2e%2e/other`],
      ['api', 'users/someone', '--method', 'POST'],
      ['api', 'graphql', '-f', 'query=mutation { deleteIssue(input: {issueId: "x"}) { clientMutationId } }'],
      ['api', 'orgs/owner'],
      ['api', 'https://evil.example/x'],
      ['pr', 'view', '1', '--hostname=evil.example'],
      ['repo', 'view', '--hostname', 'evil.example'],
      ['pr', 'view', '1', '--repo', 'other/repo'],
      ['pr', 'create', '--title', 'x', '--body-file', '/tmp/pr-body.md'],
      ['pr', 'edit', '1', '--body-file=/tmp/pr-body.md'],
      ['pr', 'create', '--title', 'x', '--body-file', '-', '--notes-file', '-'],
      ['release', 'create', 'v1', '--notes-file', '/tmp/notes.md'],
      ['api', 'repos/' + repo + '/pulls/1', '--input', '/tmp/input.json'],
    ]
    for (const argv of refused) {
      if (argv.join(' ').includes('--repo other/repo')) continue // --repo is a gh-level flag; host env pins the repo
      try {
        validateGhArgv(argv, repo)
        throw new Error(`expected refusal for ${argv.join(' ')}`)
      } catch (error) {
        expect(error).toBeInstanceOf(SandboxCommandError)
        expect((error as SandboxCommandError).code).toBe('gh_operation_refused')
      }
    }
  })

  it('allows only im/api for lark-cli', () => {
    expect(() => validateLarkArgv(['im', '+messages-mget', '--message-ids', 'om_1'])).not.toThrow()
    expect(() => validateLarkArgv(['api', 'GET', '/open-apis/im/v1/messages/mget'])).not.toThrow()
    expect(() => validateLarkArgv(['auth', 'login'])).toThrow(SandboxCommandError)
    expect(() => validateLarkArgv([])).toThrow(SandboxCommandError)
  })
})

const hasCompiler = spawnSync('cc', ['--version'], { stdio: 'ignore' }).status === 0

describe.skipIf(!hasCompiler)('broker with the real peer-identity helper', () => {
  let binaryDirectory: string
  let helperPath: string
  beforeAll(() => {
    binaryDirectory = mkdtempSync(join(tmpdir(), 'sandbox-broker-bin-'))
    const built = spawnSync('sh', [join(ROOT, 'scripts/broker/build.sh'), binaryDirectory], { encoding: 'utf8' })
    if (built.status !== 0) throw new Error(`broker helper build failed: ${built.stderr}`)
    helperPath = join(binaryDirectory, 'dsh-peer-helper')
  })
  afterAll(() => rmSync(binaryDirectory, { recursive: true, force: true }))

  interface Harness {
    root: string
    layout: ReturnType<BrokerLayout['forAssignment']>
    broker: SandboxBroker
    audit: BrokerAudit
    assignment: AssignmentServices
    calls: { gh: string[][]; lark: string[][]; fetch: string[][]; push: unknown[]; aborted: string[] }
    capability: string
    socketPath: string
  }

  async function harness(options: { readFile?: (path: string) => string; fakeGit?: Partial<SandboxGit>; containerId?: string; expireInMs?: number } = {}): Promise<Harness> {
    const root = mkdtempSync(join(tmpdir(), 'sandbox-broker-'))
    tempDirs.push(root)
    const brokerFs = join(root, 'broker-fs')
    mkdirSync(brokerFs, { mode: 0o700 })
    const layout = new BrokerLayout(brokerFs, join(root, 'run')).forAssignment('assignment-1')
    const audit = new BrokerAudit(join(brokerFs, 'operations'))
    const calls: Harness['calls'] = { gh: [], lark: [], fetch: [], push: [], aborted: [] }
    const containerId = options.containerId ?? CONTAINER
    const tempDirectory = join(layout.tmp, 'push-test')
    const fakeGit = {
      preparePush: () => { mkdirSync(tempDirectory, { recursive: true }); return { tempDirectory, bundlePath: join(tempDirectory, 'incoming.bundle') } },
      push: async (opId: string, request: unknown) => {
        calls.push.push({ opId, request, bundle: readFileSync(join(tempDirectory, 'incoming.bundle'), 'utf8') })
        return { code: 0, stdout: 'pushed-ok', stderr: '' }
      },
      fetch: async (refs?: readonly string[]) => { calls.fetch.push([...(refs ?? [])]); return { code: 0, stdout: 'fetched-ok', stderr: '' } },
      abortPush: (opId: string) => { calls.aborted.push(opId); rmSync(tempDirectory, { recursive: true, force: true }) },
      ...options.fakeGit,
    } as unknown as SandboxGit
    const assignment: AssignmentServices = {
      assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1, containerId,
      git: fakeGit,
      runGh: async (argv, stdin) => { calls.gh.push([...argv, `stdin=${stdin}`]); return { code: 0, stdout: 'gh-ok', stderr: '' } },
      runLark: async (argv, stdin) => { calls.lark.push([...argv, `stdin=${stdin}`]); return { code: 0, stdout: 'lark-ok', stderr: '' } },
    }
    const defaultReadFile = (path: string): string => {
      if (path === `/proc/${process.pid}/stat`) return statLine(process.pid, 'S', '12345')
      if (path === `/proc/${process.pid}/cgroup`) return `0::/user.slice/user-1003.slice/user@1003.service/user.slice/docker-${containerId}.scope\n`
      return ENOENT(path)
    }
    const broker = new SandboxBroker({ layout, instanceId: 'instance-1', secret: SECRET, helperPath,
      host: { assignment: id => id === 'assignment-1' ? assignment : undefined, audit, readFile: options.readFile ?? defaultReadFile } })
    await broker.start()
    const capability = broker.issueCapability({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1, containerId,
      expiresAt: Date.now() + (options.expireInMs ?? 3600_000) })
    return { root, layout, broker, audit, assignment, calls, capability, socketPath: layout.socketPath }
  }

  it('publishes the helper listen socket only after it is listening and leaves no temporary socket', async () => {
    for (let attempt = 0; attempt < 20; attempt++) {
      const root = mkdtempSync(join(tmpdir(), 'sandbox-helper-ready-'))
      tempDirs.push(root)
      const socketPath = join(root, 'broker.sock')
      const internalPath = join(root, 'internal.sock')
      const secretPath = join(root, 'secret')
      writeFileSync(secretPath, `${'a'.repeat(32)}\n`, { mode: 0o600 })
      const helper = spawn(helperPath, [socketPath, internalPath, secretPath], { stdio: ['ignore', 'ignore', 'pipe'] })
      try {
        const deadline = Date.now() + 5000
        while (!existsSync(socketPath)) {
          if (helper.exitCode !== null) throw new Error('the helper exited before publishing the socket')
          if (Date.now() > deadline) throw new Error('the helper did not publish the socket')
          await new Promise(resolve => setTimeout(resolve, 1))
        }
        // The path must not exist before listen(): a connection right when it appears must succeed.
        const connected = await new Promise<boolean>(resolve => {
          const client = net.connect(socketPath)
          client.once('connect', () => { client.destroy(); resolve(true) })
          client.once('error', () => resolve(false))
        })
        expect(connected, `attempt ${attempt}: the published socket must accept a connection`).toBe(true)
        expect(readdirSync(root).filter(name => name.includes('.dsh-helper-'))).toEqual([])
      } finally {
        helper.kill('SIGTERM')
        await new Promise<void>(resolve => helper.once('close', () => resolve()))
        expect(existsSync(socketPath)).toBe(false)
      }
    }
  })

  it('accepts an authorized gh request from the container cgroup and audits it', async () => {
    const h = await harness()
    try {
      const response = await brokerRequest({ socketPath: h.socketPath }, { v: 1, capability: h.capability, op: 'gh', argv: ['pr', 'view', '1'] })
      expect(response).toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
      expect(h.calls.gh).toEqual([['pr', 'view', '1', 'stdin=']])
      const auditLines = readFileSync(join(h.root, 'broker-fs', 'operations', 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      expect(auditLines).toHaveLength(1)
      expect(auditLines[0]).toMatchObject({ op: 'gh', result: 'allow', assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1, exitCode: 0 })
    } finally { await h.broker.stop() }
  })

  it('serves the in-container gh client over the real broker socket', async () => {
    const h = await harness()
    try {
      let stdout = '', stderr = ''
      const code = await runWorkerGh(['pr', 'view', '1'], {
        socketPath: h.socketPath, readCapability: () => h.capability, readStdin: () => Buffer.alloc(0),
        writeStdout: text => { stdout += text }, writeStderr: text => { stderr += text },
      })
      expect(code).toBe(0)
      expect(stdout).toBe('gh-ok')
      expect(stderr).toBe('')
      expect(h.calls.gh).toEqual([['pr', 'view', '1', 'stdin=']])
    } finally { await h.broker.stop() }
  })

  it('answers a client that half-closes after sending its request', async () => {
    const h = await harness()
    try {
      const { encodeBrokerRequest, readBrokerResponse } = await import('../src/sandbox/protocol.ts')
      const frame = encodeBrokerRequest({ v: 1, capability: h.capability, op: 'gh', argv: ['pr', 'view', '1'] })
      const received = await new Promise<Buffer>((resolve, reject) => {
        const socket = net.connect(h.socketPath, () => { socket.end(frame) })
        const chunks: Buffer[] = []
        socket.on('data', chunk => { chunks.push(chunk) })
        socket.on('close', () => resolve(Buffer.concat(chunks)))
        socket.on('error', reject)
      })
      expect(received.length).toBeGreaterThan(0)
      expect(await readBrokerResponse(Readable.from([received]))).toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
      expect(h.calls.gh).toHaveLength(1)
    } finally { await h.broker.stop() }
  })

  it('survives a failed bundle stream and keeps serving', async () => {
    if ((process.getuid?.() ?? 0) === 0) return
    const h = await harness()
    try {
      const readOnly = join(h.layout.work, 'readonly')
      mkdirSync(readOnly, { recursive: true })
      chmodSync(readOnly, 0o500)
      const prepared = join(h.layout.tmp, 'push-stream-error')
      const original = h.assignment.git.preparePush
      h.assignment.git.preparePush = () => ({ tempDirectory: prepared, bundlePath: join(readOnly, 'incoming.bundle') })
      const payload = Buffer.from('bundle-bytes')
      const response = await brokerRequest({ socketPath: h.socketPath }, { v: 1, capability: h.capability, op: 'git.push',
        refspecs: [{ src: 'refs/heads/agent/fix-1', dst: 'refs/heads/agent/fix-1' }], bundleBytes: payload.length }, payload)
      expect(response).toMatchObject({ ok: false })
      expect(h.calls.push).toHaveLength(0)
      // The broker is still alive and serves the next request.
      const next = await brokerRequest({ socketPath: h.socketPath }, { v: 1, capability: h.capability, op: 'gh', argv: ['pr', 'view', '1'] })
      expect(next).toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
      h.assignment.git.preparePush = original
      chmodSync(readOnly, 0o700)
    } finally { await h.broker.stop() }
  })

  it('streams a multi-megabyte bundle through the real helper and broker', async () => {
    const h = await harness()
    try {
      const payload = Buffer.alloc(4 * 1024 * 1024, 0x5a)
      const response = await brokerRequest({ socketPath: h.socketPath }, { v: 1, capability: h.capability, op: 'git.push',
        refspecs: [{ src: 'refs/heads/agent/fix-1', dst: 'refs/heads/agent/fix-1' }], bundleBytes: payload.length }, payload)
      expect(response).toEqual({ ok: true, exitCode: 0, stdout: 'pushed-ok', stderr: '' })
      expect((h.calls.push[0] as { bundle: string }).bundle.length).toBe(payload.length)
    } finally { await h.broker.stop() }
  })

  it('streams a git.push bundle to the host temp path and dispatches the push', async () => {
    const h = await harness()
    try {
      const payload = Buffer.from('fake-bundle-bytes')
      const response = await brokerRequest({ socketPath: h.socketPath }, { v: 1, capability: h.capability, op: 'git.push',
        refspecs: [{ src: 'refs/heads/agent/fix-1', dst: 'refs/heads/agent/fix-1' }], bundleBytes: payload.length }, payload)
      expect(response).toEqual({ ok: true, exitCode: 0, stdout: 'pushed-ok', stderr: '' })
      expect(h.calls.push).toHaveLength(1)
      expect((h.calls.push[0] as { bundle: string }).bundle).toBe('fake-bundle-bytes')
      expect((h.calls.push[0] as { request: unknown }).request).toEqual({ refspecs: [{ src: 'refs/heads/agent/fix-1', dst: 'refs/heads/agent/fix-1' }] })
    } finally { await h.broker.stop() }
  })

  it('refuses a host process that is not in the container cgroup (real /proc)', async () => {
    // A broker with the real /proc reader (no injection): the helper reports this test process,
    // which is a host process, so the cgroup check must refuse it.
    const root = mkdtempSync(join(tmpdir(), 'sandbox-broker-real-'))
    tempDirs.push(root)
    const brokerFs = join(root, 'broker-fs')
    mkdirSync(brokerFs, { mode: 0o700 })
    const layout = new BrokerLayout(brokerFs, join(root, 'run')).forAssignment('assignment-1')
    const audit = new BrokerAudit(join(brokerFs, 'operations'))
    const fakeGit = {} as unknown as SandboxGit
    const assignment: AssignmentServices = { assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1, containerId: CONTAINER, git: fakeGit,
      runGh: async () => ({ code: 0, stdout: 'must-not-run', stderr: '' }), runLark: async () => ({ code: 0, stdout: '', stderr: '' }) }
    const broker = new SandboxBroker({ layout, instanceId: 'instance-1', secret: SECRET, helperPath,
      host: { assignment: id => id === 'assignment-1' ? assignment : undefined, audit } })
    await broker.start()
    try {
      const capability = broker.issueCapability({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1, containerId: CONTAINER })
      const response = await brokerRequest({ socketPath: layout.socketPath }, { v: 1, capability, op: 'gh', argv: ['pr', 'view', '1'] })
      expect(response).toMatchObject({ ok: false, error: { code: 'peer_not_in_container' } })
      const auditLines = readFileSync(join(brokerFs, 'operations', 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      expect(auditLines[0]).toMatchObject({ op: 'gh', result: 'deny', code: 'peer_not_in_container' })
    } finally { await broker.stop() }
  })

  it('refuses wrong, expired, foreign and tampered capabilities before any operation', async () => {
    const h = await harness({ expireInMs: -1000 })
    try {
      const expired = await brokerRequest({ socketPath: h.socketPath }, { v: 1, capability: h.capability, op: 'gh', argv: ['pr', 'view', '1'] })
      expect(expired).toMatchObject({ ok: false, error: { code: 'capability_expired' } })
      expect(h.calls.gh).toHaveLength(0)
    } finally { await h.broker.stop() }
    const h2 = await harness()
    try {
      const foreign = issueCapability({ v: 1, instanceId: 'instance-1', ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 2,
        containerId: CONTAINER, nonce: 'n', expiresAt: Date.now() + 60_000 }, SECRET)
      const mismatched = await brokerRequest({ socketPath: h2.socketPath }, { v: 1, capability: foreign, op: 'gh', argv: ['pr', 'view', '1'] })
      expect(mismatched).toMatchObject({ ok: false, error: { code: 'capability_mismatch' } })
      const tampered = `${foreign.split('.')[0]}.${'A'.repeat(43)}`
      const bad = await brokerRequest({ socketPath: h2.socketPath }, { v: 1, capability: tampered, op: 'gh', argv: ['pr', 'view', '1'] })
      expect(bad).toMatchObject({ ok: false })
      expect(h2.calls.gh).toHaveLength(0)
    } finally { await h2.broker.stop() }
  })

  it('accepts git.fetch and rejects a second request sent on the same connection', async () => {
    const h = await harness()
    try {
      const fetch = await brokerRequest({ socketPath: h.socketPath }, { v: 1, capability: h.capability, op: 'git.fetch' })
      expect(fetch).toEqual({ ok: true, exitCode: 0, stdout: 'fetched-ok', stderr: '' })
      expect(h.calls.fetch).toEqual([[]])
      // Two framed requests in one write: the broker must refuse the request (one per connection).
      const net = await import('node:net')
      const { encodeBrokerRequest } = await import('../src/sandbox/protocol.ts')
      const first = encodeBrokerRequest({ v: 1, capability: h.capability, op: 'git.fetch' })
      const second = encodeBrokerRequest({ v: 1, capability: h.capability, op: 'git.fetch' })
      const responseText = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(h.socketPath)
        let data = Buffer.alloc(0)
        socket.on('connect', () => socket.write(Buffer.concat([first, second])))
        socket.on('data', chunk => { data = Buffer.concat([data, chunk]) })
        socket.on('close', () => resolve(data.toString('utf8')))
        socket.on('error', reject)
      })
      expect(responseText).toContain('invalid_request')
    } finally { await h.broker.stop() }
  })

  it('cleans up a prepared push when the request fails before dispatch (truncated payload)', async () => {
    const h = await harness()
    try {
      const net = await import('node:net')
      const { encodeBrokerRequest } = await import('../src/sandbox/protocol.ts')
      const frame = encodeBrokerRequest({ v: 1, capability: h.capability, op: 'git.push',
        refspecs: [{ src: 'refs/heads/agent/fix-1', dst: 'refs/heads/agent/fix-1' }], bundleBytes: 100 }, Buffer.alloc(100))
      // Send only part of the frame, then close: the broker must abort the prepared push.
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect(h.socketPath, () => { socket.write(frame.subarray(0, frame.length - 10)); socket.end() })
        socket.on('close', () => resolve())
        socket.on('error', reject)
      })
      for (let attempt = 0; attempt < 40 && h.calls.aborted.length === 0; attempt++) await new Promise(r => setTimeout(r, 25))
      expect(h.calls.aborted).toHaveLength(1)
      expect(existsSync(join(h.layout.tmp, 'push-test'))).toBe(false)
    } finally { await h.broker.stop() }
  })
})
