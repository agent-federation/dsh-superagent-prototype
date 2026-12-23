import { existsSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, type BrokerRequestEnvelope, type BrokerRequestHeader, type BrokerResponse } from '../src/sandbox/protocol.ts'
import { parseLeaseFlag, parseWorkerBinding, publishedTips, pushBranchOf, readWorkerCapability, runRealGit, runWorkerGh, runWorkerGit, runWorkerLark, WorkerCliError, type GitResult } from '../src/sandbox/worker-cli.ts'

const BASE = 'a'.repeat(40)

/** The non-secret binding file the container CLI reads next to its capability. */
const BINDING = JSON.stringify({
  v: 1, instanceId: 'instance-1', ticketId: 'ticket-1', ticketGeneration: 1,
  assignmentId: 'assignment-1', assignmentGeneration: 1, accountId: 'agent',
  grantId: 'g-1', grantGeneration: 1,
  fetchRefs: ['refs/heads/main', 'refs/heads/agent/fix-it'],
  ghRefHeads: ['refs/heads/agent/fix-it'],
  destinations: ['im', 'api'],
})
/** The envelope every request must carry, with a fresh nonce each time. */
const ENVELOPE: BrokerRequestEnvelope = {
  v: PROTOCOL_VERSION, capability: 'cap',
  peer: { kind: 'worker', instanceId: 'instance-1', accountId: 'agent' },
  ticket: { ticketId: 'ticket-1', ticketGeneration: 1 },
  assignment: { assignmentId: 'assignment-1', assignmentGeneration: 1 },
  grant: { grantId: 'g-1', grantGeneration: 1, role: 'worker-tool' },
  nonce: 'x'.repeat(36),
  scope: {},
}
/** Bundles as `git bundle create` writes them: the header, then a pack header. */
const Bundle = {
  /** A bundle whose header names `ref` and no prerequisite, with `prerequisites` written the way Git writes them. */
  of(ref: string, oid: string, prerequisites: string[] = []): Buffer {
    return Buffer.from([`# v2 git bundle`, ...prerequisites.map(oids => `-${oids} excluded`), `${oid} ${ref}`, '',
      'PACK\x00\x00\x00\x02\x00\x00\x00\x01'].join('\n'), 'latin1')
  },
  withNoPrerequisite(ref: string): Buffer { return this.of(ref, 'b'.repeat(40)) },
}

const tempDirs: string[] = []
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function recorder(response: BrokerResponse = { ok: true, exitCode: 0, stdout: 'out', stderr: '' }) {
  const requests: { header: BrokerRequestHeader; payload?: Uint8Array }[] = []
  const request: typeof import('../src/sandbox/client.ts').brokerRequest = async (_options, header, payload) => {
    requests.push({ header, payload })
    return response
  }
  return { requests, request }
}
function outputs() {
  let stdout = '', stderr = ''
  return { stdout: () => stdout, stderr: () => stderr, writeStdout: (text: string) => { stdout += text }, writeStderr: (text: string) => { stderr += text } }
}
const fakeGit = (handler: (argv: string[]) => GitResult = () => ({ code: 0, stdout: '', stderr: '' })): { calls: string[][]; run: (argv: string[]) => Promise<GitResult> } => {
  const calls: string[][] = []
  return { calls, run: async argv => { calls.push(argv); return handler(argv) } }
}

describe('worker CLI helpers', () => {
  it('parses --force-with-lease into a normalized ref and expected OID', () => {
    expect(parseLeaseFlag(['--force-with-lease=agent/fix-it:' + BASE])).toEqual({ ref: 'refs/heads/agent/fix-it', expected: BASE })
    expect(parseLeaseFlag(['--force-with-lease=refs/heads/agent/fix-it:'])).toEqual({ ref: 'refs/heads/agent/fix-it', expected: '' })
    expect(parseLeaseFlag(['--force-with-lease=origin/agent/fix-it'])).toEqual({ ref: 'refs/heads/origin/agent/fix-it', expected: '' })
    expect(parseLeaseFlag(['origin', 'HEAD:agent/fix-it'])).toBeUndefined()
    expect(() => parseLeaseFlag(['--force-with-lease=agent/fix-it:nothex'])).toThrow(WorkerCliError)
    expect(() => parseLeaseFlag(['--force-with-lease=:abc'])).toThrow(WorkerCliError)
    expect(() => parseLeaseFlag(['--force-with-lease'])).toThrow(/Bare --force-with-lease/)
  })

  it('derives the target branch from push positionals', () => {
    expect(pushBranchOf([], 'agent/fix-it')).toBe('agent/fix-it')
    expect(pushBranchOf(['origin'], 'agent/fix-it')).toBe('agent/fix-it')
    expect(pushBranchOf(['origin', 'HEAD:agent/fix-it'], 'agent/fix-it')).toBe('agent/fix-it')
    expect(pushBranchOf(['origin', 'agent/fix-it'], 'agent/fix-it')).toBe('agent/fix-it')
    expect(pushBranchOf(['origin', 'other'], 'agent/fix-it')).toBe('other')
    expect(pushBranchOf(['--force-with-lease=agent/fix-it:' + BASE, 'origin'], 'agent/fix-it')).toBe('agent/fix-it')
  })

  it('reads the capability file and refuses a missing or empty one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-')); tempDirs.push(dir)
    const path = join(dir, 'dsh-capability')
    writeFileSync(path, 'token-123\n')
    expect(readWorkerCapability(path)).toBe('token-123')
    // In the delivered form the capability is the first line and the binding the second.
    writeFileSync(path, 'token-123\n{"v":1}\n')
    expect(readWorkerCapability(path)).toBe('token-123')
    writeFileSync(path, '')
    expect(() => readWorkerCapability(path)).toThrow(/empty or malformed/)
    expect(() => readWorkerCapability(join(dir, 'missing'))).toThrow(/Cannot read the Assignment capability/)
  })
})

describe('worker real git runner', () => {
  it('caps collected stdout and stderr bytes', async () => {
    const result = await runRealGit(['-c', 'head -c 4096 /dev/zero | tr "\\0" "x"'], '/bin/sh', 32)
    expect(result.code).toBe(0)
    expect(result.stdout.length).toBe(32)
  })
})

describe('worker gh and lark clients', () => {
  it('reads a gh body file in the Worker and sends it as stdin instead of a host path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-')); tempDirs.push(dir)
    const body = join(dir, 'pr-body.md')
    writeFileSync(body, 'correct body\n')
    const { requests, request } = recorder()
    const out = outputs()
    const code = await runWorkerGh(['pr', 'create', '--title', 'x', '--body-file', body], { request, readCapability: () => 'cap', readBinding: () => BINDING,
      readStdin: () => Buffer.alloc(0), writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(0)
    expect(requests[0]!.header).toEqual({ ...ENVELOPE, nonce: expect.any(String), scope: {}, op: 'gh', argv: ['pr', 'create', '--title', 'x', '--body-file', '-'],
      stdinBytes: 13 })
    expect(Buffer.from(requests[0]!.payload!).toString()).toBe('correct body\n')
  })

  it('reads the --body-file=<path> spelling too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-')); tempDirs.push(dir)
    const body = join(dir, 'pr-body.md')
    writeFileSync(body, 'correct body\n')
    const { requests, request } = recorder()
    const out = outputs()
    const code = await runWorkerGh(['pr', 'edit', '1', `--body-file=${body}`], { request, readCapability: () => 'cap', readBinding: () => BINDING,
      readStdin: () => Buffer.alloc(0), writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(0)
    expect(requests[0]!.header).toMatchObject({ argv: ['pr', 'edit', '1', '--body-file=-'], stdinBytes: 13 })
    expect(Buffer.from(requests[0]!.payload!).toString()).toBe('correct body\n')
  })

  it('refuses a missing body file instead of passing its path to the host', async () => {
    const { requests, request } = recorder()
    const out = outputs()
    const code = await runWorkerGh(['pr', 'create', '--title', 'x', '--body-file', '/tmp/does-not-exist'], { request,
      readCapability: () => 'cap', readBinding: () => BINDING, readStdin: () => Buffer.alloc(0), writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(1)
    expect(requests).toHaveLength(0)
    expect(out.stderr()).toMatch(/cannot read .* in the Worker/)
  })

  it('refuses a body file combined with piped stdin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-')); tempDirs.push(dir)
    const body = join(dir, 'pr-body.md')
    writeFileSync(body, 'file body\n')
    const { requests, request } = recorder()
    const out = outputs()
    const code = await runWorkerGh(['pr', 'create', '--title', 'x', '--body-file', body], { request, readCapability: () => 'cap', readBinding: () => BINDING,
      readStdin: () => Buffer.from('stdin body\n'), writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(1)
    expect(requests).toHaveLength(0)
    expect(out.stderr()).toMatch(/cannot be combined with piped stdin/)
  })

  it('refuses two file-valued gh arguments even when both name stdin', async () => {
    const { requests, request } = recorder()
    const out = outputs()
    const code = await runWorkerGh(['pr', 'create', '--title', 'x', '--body-file', '-', '--notes-file', '-'], { request,
      readCapability: () => 'cap', readBinding: () => BINDING, readStdin: () => Buffer.alloc(0), writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(1)
    expect(requests).toHaveLength(0)
    expect(out.stderr()).toMatch(/at most one file-valued gh argument/)
  })

  it('sends an allowlisted gh request with stdin and prints the host result', async () => {
    const { requests, request } = recorder({ ok: true, exitCode: 0, stdout: 'gh-out\n', stderr: 'gh-err\n' })
    const out = outputs()
    const code = await runWorkerGh(['pr', 'view', '1'], { request, readCapability: () => 'cap', readBinding: () => BINDING, readStdin: () => Buffer.from('body'),
      writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(0)
    expect(out.stdout()).toBe('gh-out\n')
    expect(out.stderr()).toBe('gh-err\n')
    expect(requests).toHaveLength(1)
    expect(requests[0]!.header).toEqual({ ...ENVELOPE, nonce: expect.any(String), scope: {}, op: 'gh', argv: ['pr', 'view', '1'], stdinBytes: 4 })
    expect(Buffer.from(requests[0]!.payload!).toString()).toBe('body')
  })

  it('reports a broker refusal and returns a non-zero exit code', async () => {
    const { request } = recorder({ ok: false, error: { code: 'gh_operation_refused', message: 'not allowed' } })
    const out = outputs()
    const code = await runWorkerGh(['auth', 'token'], { request, readCapability: () => 'cap', readBinding: () => BINDING, readStdin: () => Buffer.alloc(0),
      writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(1)
    expect(out.stdout()).toBe('')
    expect(out.stderr()).toContain('gh_operation_refused')
  })

  it('sends a lark request and honors the host exit code', async () => {
    const { requests, request } = recorder({ ok: true, exitCode: 3, stdout: 'lark-out', stderr: '' })
    const out = outputs()
    const code = await runWorkerLark(['im', '+messages-mget'], { request, readCapability: () => 'cap', readBinding: () => BINDING, readStdin: () => Buffer.alloc(0),
      writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(3)
    expect(requests[0]!.header).toMatchObject({ op: 'lark', argv: ['im', '+messages-mget'] })
    expect(out.stdout()).toBe('lark-out')
  })

  it('refuses stdin above the configured bound', async () => {
    const { requests, request } = recorder()
    const out = outputs()
    const code = await runWorkerGh(['pr', 'view', '1'], { request, readCapability: () => 'cap', readBinding: () => BINDING, readStdin: () => Buffer.alloc(11), maxStdinBytes: 10,
      writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(1)
    expect(requests).toHaveLength(0)
    expect(out.stderr()).toMatch(/above the 10 byte limit/)
  })
})

describe('worker git client', () => {
  it('passes ordinary git commands to the real image git', async () => {
    const git = fakeGit(argv => ({ code: 0, stdout: `ran ${argv.join(' ')}\n`, stderr: '' }))
    const out = outputs()
    const code = await runWorkerGit(['status', '--short'], { runGit: git.run, writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(0)
    expect(git.calls).toEqual([['status', '--short']])
    expect(out.stdout()).toBe('ran status --short\n')
  })

  it('refreshes the broker mirror on fetch and fetches from the read-only mirror mount', async () => {
    const { requests, request } = recorder({ ok: true, exitCode: 0, stdout: '', stderr: '' })
    const git = fakeGit(() => ({ code: 0, stdout: 'fetched\n', stderr: '' }))
    const out = outputs()
    const code = await runWorkerGit(['fetch', 'origin'], { request, mirrorPath: '/run/dsh-git/origin.git', runGit: git.run,
      readCapability: () => 'cap', readBinding: () => BINDING, writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(0)
    expect(requests.map(item => item.header.op)).toEqual(['git.fetch'])
    expect(git.calls).toEqual([['fetch', '--no-tags', '/run/dsh-git/origin.git', '+refs/heads/*:refs/remotes/origin/*']])
    expect(out.stdout()).toBe('fetched\n')
    // Explicit refspecs are passed through.
    const second = outputs()
    await runWorkerGit(['fetch', 'origin', 'main'], { request, mirrorPath: '/run/dsh-git/origin.git', runGit: git.run,
      readCapability: () => 'cap', readBinding: () => BINDING, writeStdout: second.writeStdout, writeStderr: second.writeStderr })
    expect(git.calls.at(-1)).toEqual(['fetch', '--no-tags', '/run/dsh-git/origin.git', 'main'])
  })

  it('refreshes the mirror, then creates a thin bundle of the current branch and sends it with the exact lease', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-git-')); tempDirs.push(dir)
    const { requests, request } = recorder({ ok: true, exitCode: 0, stdout: 'pushed\n', stderr: '' })
    const git = fakeGit(argv => {
      if (argv[0] === 'symbolic-ref') return { code: 0, stdout: 'agent/fix-it\n', stderr: '' }
      // A full checkout: only a proven non-shallow one sends the thin bundle.
      if (argv[0] === 'rev-parse') return { code: 0, stdout: 'false\n', stderr: '' }
      if (argv[0] === '--git-dir' && argv.includes('show-ref')) return { code: 0, stdout: `${BASE} refs/heads/main\n`, stderr: '' }
      if (argv[0] === 'for-each-ref') return { code: 0, stdout: `${BASE} refs/remotes/origin/main\n`, stderr: '' }
      if (argv[0] === 'bundle' && argv[1] === 'create') {
        // What Git writes for this bundle: a header naming the branch and no prerequisite, then its pack.
        writeFileSync(argv[2]!, Bundle.withNoPrerequisite('refs/heads/agent/fix-it'))
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    const out = outputs()
    const code = await runWorkerGit(['push', `--force-with-lease=agent/fix-it:${BASE}`, 'origin'], {
      request, mirrorPath: '/run/dsh-git/origin.git', realGit: '/usr/bin/git', tempRoot: dir, runGit: git.run,
      readCapability: () => 'cap', readBinding: () => BINDING, writeStdout: out.writeStdout, writeStderr: out.writeStderr,
    })
    expect(code).toBe(0)
    expect(out.stdout()).toBe('pushed\n')
    // The mirror is refreshed first, so the bundle's exclusions describe the state the broker holds.
    expect(requests.map(item => item.header.op)).toEqual(['git.fetch', 'git.push'])
    expect(git.calls.filter(argv => argv[0] === 'bundle' && argv[1] === 'create')).toHaveLength(1)
    const bundleCall = git.calls.find(argv => argv[0] === 'bundle')!
    expect(bundleCall.slice(0, 3)).toEqual(['bundle', 'create', bundleCall[2]])
    expect(bundleCall[3]).toBe(`^${BASE}`)
    expect(bundleCall[4]).toBe('refs/heads/agent/fix-it')
    expect(requests[1]!.header).toEqual({ ...ENVELOPE, nonce: expect.any(String), scope: { refs: ['refs/heads/agent/fix-it'] }, op: 'git.push',
      refspecs: [{ src: 'refs/heads/agent/fix-it', dst: 'refs/heads/agent/fix-it' }],
      lease: { ref: 'refs/heads/agent/fix-it', expected: BASE }, bundleBytes: Bundle.withNoPrerequisite('refs/heads/agent/fix-it').length })
    // The temporary bundle directory is cleaned up.
    expect(existsSync(join(dir, 'push.bundle'))).toBe(false)
  })

  it('refuses an oversized push bundle by file size before reading it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-big-')); tempDirs.push(dir)
    const { requests, request } = recorder()
    const git = fakeGit(argv => {
      if (argv[0] === 'symbolic-ref') return { code: 0, stdout: 'agent/fix-it\n', stderr: '' }
      if (argv[0] === 'bundle' && argv[1] === 'create') {
        writeFileSync(argv[2]!, '')
        truncateSync(argv[2]!, 64 * 1024 * 1024 + 1)
        return { code: 0, stdout: '', stderr: '' }
      }
      return { code: 0, stdout: '', stderr: '' }
    })
    const out = outputs()
    const code = await runWorkerGit(['push', 'origin'], { request, tempRoot: dir, runGit: git.run, readCapability: () => 'cap', readBinding: () => BINDING,
      writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(1)
    expect(out.stderr()).toMatch(/above the 67108864 byte limit/)
    // Only the mirror refresh was sent; the oversized bundle never reached the broker, and a refusal the
    // Worker decides itself is not retried.
    expect(requests.map(item => item.header.op)).toEqual(['git.fetch'])
  })

  it('refuses bare --force and bare --force-with-lease, and surfaces a broker refusal', async () => {
    const out = outputs()
    const noForce = await runWorkerGit(['push', '--force', 'origin'], { runGit: fakeGit().run, writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(noForce).toBe(1)
    expect(out.stderr()).toMatch(/bare --force is not allowed/)
    const noBareLease = outputs()
    const bareLease = await runWorkerGit(['push', '--force-with-lease', 'origin'], { runGit: fakeGit().run,
      writeStdout: noBareLease.writeStdout, writeStderr: noBareLease.writeStderr })
    expect(bareLease).toBe(1)
    expect(noBareLease.stderr()).toMatch(/Bare --force-with-lease is not supported/)
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-git-')); tempDirs.push(dir)
    const { request } = recorder({ ok: false, error: { code: 'lease_mismatch', message: 'The remote ref changed' } })
    const git = fakeGit(argv => {
      if (argv[0] === 'symbolic-ref') return { code: 0, stdout: 'agent/fix-it\n', stderr: '' }
      if (argv[0] === 'bundle') { writeFileSync(argv[2]!, 'B'); return { code: 0, stdout: '', stderr: '' } }
      if (argv[0] === 'rev-list') return { code: 0, stdout: '', stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    })
    const refused = outputs()
    const code = await runWorkerGit(['push', 'origin'], { request, tempRoot: dir, runGit: git.run, readCapability: () => 'cap', readBinding: () => BINDING,
      writeStdout: refused.writeStdout, writeStderr: refused.writeStderr })
    expect(code).toBe(1)
    expect(refused.stderr()).toContain('lease_mismatch')
  })
  it('retries once after a bundle_invalid refusal and succeeds against the refreshed mirror', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-retry-')); tempDirs.push(dir)
    const requests: { header: BrokerRequestHeader; payload?: Uint8Array }[] = []
    const request: typeof import('../src/sandbox/client.ts').brokerRequest = async (_options, header, payload) => {
      requests.push({ header, payload })
      if (header.op === 'git.fetch') return { ok: true, exitCode: 0, stdout: '', stderr: '' }
      // The first bundle is refused as if the mirror changed after this clone read it; the second is accepted.
      return requests.filter(item => item.header.op === 'git.push').length === 1
        ? { ok: false, error: { code: 'bundle_invalid', message: 'The bundle needs 0000000000000000000000000000000000000000' } }
        : { ok: true, exitCode: 0, stdout: 'pushed\\n', stderr: '' }
    }
    const git = fakeGit(argv => {
      if (argv[0] === 'symbolic-ref') return { code: 0, stdout: 'agent/fix-it\\n', stderr: '' }
      if (argv[0] === '--git-dir' && argv.includes('show-ref')) return { code: 0, stdout: '', stderr: '' }
      if (argv[0] === 'for-each-ref') return { code: 0, stdout: '', stderr: '' }
      if (argv[0] === 'bundle' && argv[1] === 'create') { writeFileSync(argv[2]!, 'BUNDLE-BYTES'); return { code: 0, stdout: '', stderr: '' } }
      return { code: 0, stdout: '', stderr: '' }
    })
    const out = outputs()
    const code = await runWorkerGit(['push', 'origin'], { request, mirrorPath: '/run/dsh-git/origin.git', tempRoot: dir, runGit: git.run,
      readCapability: () => 'cap', readBinding: () => BINDING, writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(0)
    expect(out.stdout()).toBe('pushed\\n')
    expect(out.stderr()).toContain('refused the push bundle (The bundle needs 0000000000000000000000000000000000000000); retrying after refreshing the mirror')
    // The mirror is refreshed again before the second attempt, so its bundle is built from the state the
    // broker really holds, and each attempt sends its own bundle.
    expect(requests.map(item => item.header.op)).toEqual(['git.fetch', 'git.push', 'git.fetch', 'git.push'])
    expect(git.calls.filter(argv => argv[0] === 'bundle' && argv[1] === 'create')).toHaveLength(2)
  })

  it('does not retry other refusals', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-noretry-')); tempDirs.push(dir)
    const requests: BrokerRequestHeader[] = []
    const request: typeof import('../src/sandbox/client.ts').brokerRequest = async (_options, header) => {
      requests.push(header)
      return header.op === 'git.fetch' ? { ok: true, exitCode: 0, stdout: '', stderr: '' } : { ok: false, error: { code: 'lease_mismatch', message: 'the remote ref moved' } }
    }
    const git = fakeGit(argv => {
      if (argv[0] === 'symbolic-ref') return { code: 0, stdout: 'agent/fix-it\\n', stderr: '' }
      if (argv[0] === 'bundle' && argv[1] === 'create') { writeFileSync(argv[2]!, 'B'); return { code: 0, stdout: '', stderr: '' } }
      return { code: 0, stdout: '', stderr: '' }
    })
    const out = outputs()
    const code = await runWorkerGit(['push', 'origin'], { request, tempRoot: dir, runGit: git.run, readCapability: () => 'cap', readBinding: () => BINDING,
      writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(1)
    expect(out.stderr()).toContain('lease_mismatch')
    expect(requests.map(item => item.op)).toEqual(['git.fetch', 'git.push'])
  })

  it('refuses to push when the mirror refresh itself is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-refresh-')); tempDirs.push(dir)
    const { requests, request } = recorder({ ok: false, error: { code: 'mirror_fetch_failed', message: 'ls-remote failed' } })
    const git = fakeGit(argv => ({ code: 0, stdout: argv[0] === 'symbolic-ref' ? 'agent/fix-it\n' : '', stderr: '' }))
    const out = outputs()
    const code = await runWorkerGit(['push', 'origin'], { request, tempRoot: dir, runGit: git.run, readCapability: () => 'cap', readBinding: () => BINDING,
      writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(1)
    expect(out.stderr()).toContain('mirror_fetch_failed')
    expect(requests).toHaveLength(1)
    expect(git.calls.some(argv => argv[0] === 'bundle')).toBe(false)
  })

  it('ignores local-only refs when collecting published tips', () => {
    const MAIN = 'a'.repeat(40)
    const NOTES = 'b'.repeat(40)
    const BACKUP = 'c'.repeat(40)
    const tips = publishedTips([
      `${MAIN} refs/heads/main`, `${MAIN} refs/remotes/origin/main`, `${NOTES} refs/notes/commits`,
      `${BACKUP} refs/original/refs/heads/main`, `${'d'.repeat(40)} refs/stash`, 'not-a-tip refs/heads/x',
    ].join('\n'))
    expect(tips).toEqual([MAIN])
  })

describe('push bundles and the depth of the checkout', () => {
  const HEAD_OID = 'b'.repeat(40)
  /**
   * A bundle as `git bundle create` writes it: the header, then a pack header. `prerequisites` are written the
   * way Git writes them, as `-<oid>` lines followed by the short subject of that commit.
   */
  /**
   * A Git child answering the push queries. `bundle create` writes what Git would: a header naming the ref and
   * the exclusions, then a pack header. `keeps` names exclusions Git records as prerequisites anyway, as a push
   * above its `bundle.create.maxPrerequisites` cap does.
   */
  const pushGit = (options: { shallow: boolean | string | number; keeps?: boolean; header?: Buffer }) => fakeGit(argv => {
    if (argv[0] === 'symbolic-ref') return { code: 0, stdout: 'agent/fix-it\n', stderr: '' }
    // The depth query: `false` or `true`, or any other answer a broken Git might give.
    if (argv[0] === 'rev-parse') return typeof options.shallow === 'number'
      ? { code: options.shallow, stdout: '', stderr: 'fatal: cannot read the repository\n' }
      : { code: 0, stdout: `${options.shallow}\n`, stderr: '' }
    // A missing mirror mount, which is the empty mirror of a restarted broker.
    if (argv[0] === '--git-dir' && argv.includes('show-ref')) return { code: 128, stdout: '', stderr: 'fatal: not a git repository\n' }
    if (argv[0] === 'for-each-ref') return { code: 0, stdout: `${BASE} refs/remotes/origin/main\n`, stderr: '' }
    if (argv[0] === 'bundle' && argv[1] === 'create') {
      // Exclusions the mirror holds leave no prerequisite in the pack, which is the normal thin bundle; `keeps`
      // adds one Git recorded anyway, and `header` stands in for a thin bundle whose header this client cannot read.
      const excluded = argv.slice(3).filter(arg => arg.startsWith('^'))
      const thin = options.header !== undefined && excluded.length > 0
      writeFileSync(argv[2]!, thin ? options.header!
        : Bundle.of('refs/heads/agent/fix-it', HEAD_OID, options.keeps && excluded.length > 0 ? ['c'.repeat(40)] : []))
      return { code: 0, stdout: '', stderr: '' }
    }
    return { code: 0, stdout: '', stderr: '' }
  })
  const push = async (git: { run: (argv: string[]) => Promise<GitResult> }, request: typeof import('../src/sandbox/client.ts').brokerRequest,
    dir: string, out: ReturnType<typeof outputs>) =>
    runWorkerGit(['push', 'origin'], { request, mirrorPath: '/run/dsh-git/origin.git', tempRoot: dir, runGit: git.run,
      readCapability: () => 'cap', readBinding: () => BINDING, writeStdout: out.writeStdout, writeStderr: out.writeStderr })

  it('sends a complete bundle, with no prerequisite to supply, from a shallow checkout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-shallow-')); tempDirs.push(dir)
    const { requests, request } = recorder({ ok: true, exitCode: 0, stdout: 'pushed\n', stderr: '' })
    const git = pushGit({ shallow: true })
    const out = outputs()
    expect(await push(git, request, dir, out)).toBe(0)
    expect(out.stdout()).toBe('pushed\n')
    // One bundle, naming only the branch: a boundary commit would be a prerequisite the mirror may not hold.
    expect(git.calls).toContainEqual(['bundle', 'create', expect.any(String), 'refs/heads/agent/fix-it'])
    expect(git.calls.filter(argv => argv[0] === 'bundle' && argv[1] === 'create')).toHaveLength(1)
    expect(git.calls.some(argv => argv[0] === '--git-dir' || argv[0] === 'for-each-ref')).toBe(false)
    expect(requests.map(item => item.header.op)).toEqual(['git.fetch', 'git.push'])
    // What the broker receives is that complete bundle: a header naming no prerequisite, then the pack.
    const sent = Buffer.from(requests[1]!.payload!).toString('latin1')
    expect(sent.split('\n').slice(0, 3)).toEqual(['# v2 git bundle', `${HEAD_OID} refs/heads/agent/fix-it`, ''])
    // No prerequisite line (`-<oid> ...`) precedes the ref line.
  })

  it('keeps the thin bundle and its retry for a checkout that is not shallow', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-deep-')); tempDirs.push(dir)
    const requests: { header: BrokerRequestHeader }[] = []
    const request: typeof import('../src/sandbox/client.ts').brokerRequest = async (_options, header) => {
      requests.push({ header })
      if (header.op === 'git.fetch') return { ok: true, exitCode: 0, stdout: '', stderr: '' }
      return requests.filter(item => item.header.op === 'git.push').length === 1
        ? { ok: false, error: { code: 'bundle_invalid', message: 'the mirror changed' } }
        : { ok: true, exitCode: 0, stdout: 'pushed\n', stderr: '' }
    }
    const git = pushGit({ shallow: false })
    const out = outputs()
    expect(await push(git, request, dir, out)).toBe(0)
    expect(git.calls).toContainEqual(['rev-parse', '--is-shallow-repository'])
    // Each attempt builds its own thin bundle, and its header names the mirror tip as its prerequisite.
    const creates = git.calls.filter(argv => argv[0] === 'bundle' && argv[1] === 'create')
    expect(creates).toHaveLength(2)
    for (const argv of creates) expect(argv.slice(3)).toEqual([`^${BASE}`, 'refs/heads/agent/fix-it'])
    expect(requests.map(item => item.header.op)).toEqual(['git.fetch', 'git.push', 'git.fetch', 'git.push'])
    expect(out.stderr()).toContain('retrying after refreshing the mirror')
  })

  it('falls back to the complete bundle when an exclusion still leaves a prerequisite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-prereq-')); tempDirs.push(dir)
    const { requests, request } = recorder({ ok: true, exitCode: 0, stdout: 'pushed\n', stderr: '' })
    // A prerequisite the bundle kept anyway, as a push above `bundle.create.maxPrerequisites` produces: the
    // broker refuses a bundle naming more than its prerequisite budget, so it is never sent.
    const git = pushGit({ shallow: false, keeps: true })
    const out = outputs()
    expect(await push(git, request, dir, out)).toBe(0)
    const complete = git.calls.filter(argv => argv[0] === 'bundle' && argv[1] === 'create').at(-1)!
    expect(complete.slice(3)).toEqual(['refs/heads/agent/fix-it'])
    expect(out.stderr()).toContain('sending a complete bundle')
    expect(requests.map(item => item.header.op)).toEqual(['git.fetch', 'git.push'])
    // The complete bundle names neither the kept prerequisite nor the mirror tip, and it is what is sent.
    expect(Buffer.from(requests[1]!.payload!).toString('latin1').split('\n').slice(0, 2))
      .toEqual(['# v2 git bundle', `${HEAD_OID} refs/heads/agent/fix-it`])
  })

  it('reports a shallow checkout that adds nothing as nothing to push', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-shallow-empty-')); tempDirs.push(dir)
    const { requests, request } = recorder()
    const git = fakeGit(argv => {
      if (argv[0] === 'symbolic-ref') return { code: 0, stdout: 'agent/fix-it\n', stderr: '' }
      if (argv[0] === 'rev-parse') return { code: 0, stdout: 'true\n', stderr: '' }
      if (argv[0] === 'bundle' && argv[1] === 'create')
        return { code: 128, stdout: '', stderr: 'Refusing to create empty bundle.\n' }
      return { code: 0, stdout: '', stderr: '' }
    })
    const out = outputs()
    expect(await push(git, request, dir, out)).toBe(1)
    expect(out.stderr()).toContain('nothing to push')
    // A bundle this attempt could not build is retried under the same terms as a `bundle_invalid` refusal.
    expect(requests.map(item => item.header.op)).toEqual(['git.fetch', 'git.fetch'])
  })

  it('sends the complete bundle when the checkout depth cannot be established', async () => {
    for (const shallow of [128, 'yes', '', 'True'] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'worker-cli-depth-')); tempDirs.push(dir)
      const { requests, request } = recorder({ ok: true, exitCode: 0, stdout: 'pushed\n', stderr: '' })
      const git = pushGit({ shallow })
      const out = outputs()
      // A failed query or any answer other than `false` is unknown depth, never "not shallow": only a checkout
      // Git proves non-shallow may send a thin bundle that needs the mirror to supply its prerequisite.
      expect(await push(git, request, dir, out), String(shallow)).toBe(0)
      const creates = git.calls.filter(argv => argv[0] === 'bundle' && argv[1] === 'create')
      expect(creates).toHaveLength(1)
      expect(creates[0]!.slice(3)).toEqual(['refs/heads/agent/fix-it'])
      expect(git.calls.some(argv => argv[0] === '--git-dir' || argv[0] === 'for-each-ref')).toBe(false)
      expect(requests.map(item => item.header.op)).toEqual(['git.fetch', 'git.push'])
      expect(out.stderr()).toContain('sending a complete bundle')
      expect(Buffer.from(requests[1]!.payload!).toString('latin1').split('\n').slice(0, 2))
        .toEqual(['# v2 git bundle', `${HEAD_OID} refs/heads/agent/fix-it`])
    }
  })

  it('does not treat a push bundle whose header cannot be read as one with no prerequisites', async () => {
    for (const header of [Buffer.from('not a bundle'), Bundle.withNoPrerequisite('refs/heads/agent/fix-it').subarray(0, 20)]) {
      const dir = mkdtempSync(join(tmpdir(), 'worker-cli-header-')); tempDirs.push(dir)
      const { requests, request } = recorder({ ok: true, exitCode: 0, stdout: 'pushed\n', stderr: '' })
      const git = pushGit({ shallow: false, header })
      const out = outputs()
      expect(await push(git, request, dir, out)).toBe(0)
      // The unreadable thin bundle is never sent: the complete bundle is, which names no prerequisite.
      expect(git.calls.filter(argv => argv[0] === 'bundle' && argv[1] === 'create').at(-1)!.slice(3)).toEqual(['refs/heads/agent/fix-it'])
      expect(out.stderr()).toContain("cannot read the push bundle's prerequisites, so refs/heads/agent/fix-it is sent as a complete bundle")
      expect(requests.map(item => item.header.op)).toEqual(['git.fetch', 'git.push'])
      expect(Buffer.from(requests[1]!.payload!).toString('latin1').split('\n').slice(0, 2))
        .toEqual(['# v2 git bundle', `${HEAD_OID} refs/heads/agent/fix-it`])
    }
  })
})

})

describe('worker binding file', () => {
  const VALID = {
    v: 1, instanceId: 'instance-1', ticketId: 'ticket-1', ticketGeneration: 2,
    assignmentId: 'assignment-1', assignmentGeneration: 2, accountId: 'agent',
    grantId: 'g-1', grantGeneration: 1, fetchRefs: ['refs/heads/main'], ghRefHeads: ['refs/heads/agent/x'], destinations: ['im'],
  }

  it('parses a complete binding into the claim every request carries', () => {
    expect(parseWorkerBinding(JSON.stringify(VALID))).toEqual({
      peer: { kind: 'worker', instanceId: 'instance-1', accountId: 'agent' },
      ticket: { ticketId: 'ticket-1', ticketGeneration: 2 },
      assignment: { assignmentId: 'assignment-1', assignmentGeneration: 2 },
      grant: { grantId: 'g-1', grantGeneration: 1, role: 'worker-tool' },
      fetchRefs: ['refs/heads/main'], ghRefHeads: ['refs/heads/agent/x'], destinations: ['im'],
    })
  })

  it('fails closed on a malformed or incomplete binding instead of sending a request it cannot bind', () => {
    for (const value of [
      'not json', '[]', JSON.stringify({ ...VALID, v: 2 }), JSON.stringify({ ...VALID, ticketId: '' }),
      JSON.stringify({ ...VALID, grantGeneration: 0 }), JSON.stringify({ ...VALID, instanceId: undefined }),
      JSON.stringify({ ...VALID, assignmentGeneration: 'two' }),
    ]) expect(() => parseWorkerBinding(value), value.slice(0, 40)).toThrow(WorkerCliError)
    // Unknown extra fields are ignored; unknown destinations are dropped rather than forwarded.
    const parsed = parseWorkerBinding(JSON.stringify({ ...VALID, destinations: ['im', 'web'], fetchRefs: ['refs/heads/main', 'nope'] }))
    expect(parsed.destinations).toEqual(['im'])
    expect(parsed.fetchRefs).toEqual(['refs/heads/main'])
  })

  it('reads the capability and binding lines and refuses to build a request without them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'worker-cli-binding-')); tempDirs.push(dir)
    const { requests, request } = recorder()
    const out = outputs()
    // A missing credential file is a local refusal (the capability line comes first): nothing reaches the broker.
    await expect(runWorkerGh(['pr', 'view', '1'], { request, bindingPath: join(dir, 'absent'), capabilityPath: join(dir, 'absent'),
      readStdin: () => Buffer.alloc(0), writeStdout: out.writeStdout, writeStderr: out.writeStderr }))
      .rejects.toMatchObject({ code: 'capability_unavailable' })
    expect(requests).toHaveLength(0)
    // The credential file's second line is the binding; together they produce a fully bound request.
    const path = join(dir, 'credential')
    writeFileSync(path, `cap\n${JSON.stringify(VALID)}\n`)
    const code = await runWorkerGh(['pr', 'view', '1'], { request, bindingPath: path, capabilityPath: path,
      readStdin: () => Buffer.alloc(0), writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    expect(code).toBe(0)
    // A credential file without a binding line is refused locally as well.
    const bare = join(dir, 'bare')
    writeFileSync(bare, 'cap\n')
    await expect(runWorkerGh(['pr', 'view', '1'], { request, bindingPath: bare, capabilityPath: bare,
      readStdin: () => Buffer.alloc(0), writeStdout: out.writeStdout, writeStderr: out.writeStderr }))
      .rejects.toMatchObject({ code: 'binding_unavailable' })
    expect(requests[0]!.header).toMatchObject({ v: PROTOCOL_VERSION, ticket: VALID.ticketId ? { ticketId: VALID.ticketId } : {},
      grant: { grantId: 'g-1', grantGeneration: 1, role: 'worker-tool' }, peer: { kind: 'worker', accountId: 'agent' } })
  })

  it('sends a fresh nonce per request', async () => {
    const { requests, request } = recorder()
    const out = outputs()
    for (let index = 0; index < 3; index++) {
      await runWorkerGh(['pr', 'view', '1'], { request, readCapability: () => 'cap', readBinding: () => JSON.stringify(VALID),
        readStdin: () => Buffer.alloc(0), writeStdout: out.writeStdout, writeStderr: out.writeStderr })
    }
    const nonces = requests.map(item => (item.header as { nonce: string }).nonce)
    expect(new Set(nonces).size).toBe(3)
  })
})
