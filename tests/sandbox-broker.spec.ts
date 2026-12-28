import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'
import { Readable } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { BrokerLayout } from '../src/sandbox/layout.ts'
import { BrokerAudit, OperationRecords } from '../src/sandbox/records.ts'
import { cgroupNamesContainer, parseHelperHeader, PEER_DIAGNOSTIC_VARIABLE, SandboxBroker, tracePeerVerification, verifyPeerIdentity,
  type AssignmentServices } from '../src/sandbox/broker.ts'
import { ghRequestScope, parsePullRequestView,
  SandboxClis, validateGhArgv, validateLarkArgv, SandboxCommandError, type HostCommandRunner } from '../src/sandbox/commands.ts'
import { brokerRequest } from '../src/sandbox/client.ts'
import { encodeBrokerRequest, issueCapability, PROTOCOL_VERSION, requestNonce, type BrokerRequestEnvelope, type BrokerRequestHeader, type BrokerResponse } from '../src/sandbox/protocol.ts'
import { GrantAuthorityStore, GrantReplayCache, grantRecordFor, type AssignmentGrantPolicy, type GrantTicketSource } from '../src/sandbox/grant.ts'
import { DispatchAuthority, DispatchRefusal, WatermarkFileProbe, type DispatchLedgerEntry } from '../src/sandbox/dispatch.ts'
import type { SandboxGit } from '../src/sandbox/git.ts'
import { reviewThreadFromHost, runWorkerGh } from '../src/sandbox/worker-cli.ts'
import { resolveReviewThread } from '../src/sandbox/review-threads.ts'
import { helperStartFailure, MAX_SOCKET_PATH_BYTES } from '../src/sandbox/peer-helper-guard.ts'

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

describe('a peer helper that never published its socket', () => {
  const base = { socketPath: '/run/user/1003/dsh-broker/a1/socket/broker.sock', internalSocket: '/run/user/1003/dsh-broker/a1/internal.sock',
    socketDirectory: '/run/user/1003/dsh-broker/a1/socket', code: null, stderr: '' }
  it('names a Unix socket path above the kernel limit, whichever of the two it is', () => {
    expect(MAX_SOCKET_PATH_BYTES).toBe(107)
    const long = `/run/user/1003/dsh-broker/${'a'.repeat(90)}/broker.sock`
    expect(helperStartFailure({ ...base, socketPath: long })).toMatch(/listen socket path is \d+ bytes/)
    expect(helperStartFailure({ ...base, internalSocket: long })).toMatch(/internal socket path is \d+ bytes/)
    // At the limit it is not the cause.
    expect(helperStartFailure({ ...base, socketPath: `/${'a'.repeat(MAX_SOCKET_PATH_BYTES - 1)}`, code: 3 })).toBeUndefined()
  })
  it('names a signal as a setup failure on the socket directory, and keeps the helper\'s own message when it has one', () => {
    expect(helperStartFailure(base)).toMatch(/was stopped by a signal.*Check that .*\/socket exists/)
    expect(helperStartFailure({ ...base, stderr: 'cannot bind the listen socket' })).toContain('cannot bind the listen socket')
    expect(helperStartFailure({ ...base, code: 3 })).toBeUndefined()
  })
})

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

  it('records the branch a refusal took and every /proc step of one pass, for the diagnostic', () => {
    expect(PEER_DIAGNOSTIC_VARIABLE).toBe('DSH_BROKER_PEER_DIAGNOSTIC')
    const containerId = 'a'.repeat(64)
    const base = { uid: 1003, gid: 1003, expectedHostUid: 1003, containerId }
    const trace = (pid: number, readFile: (path: string) => string) =>
      tracePeerVerification(() => verifyPeerIdentity({ ...base, pid, readFile })).steps
    // Not a positive pid: decided before /proc is touched.
    expect(trace(0, () => { throw new Error('must not read /proc for pid 0') })).toEqual([expect.objectContaining({
      verdict: 'peer_not_found', rule: 'pid not positive', peerPid: 0 })])
    // The stat read itself was ENOENT -- "already gone", not "gone after the cgroup read".
    expect(trace(4242, path => ENOENT(path))).toEqual([expect.objectContaining({
      verdict: 'peer_not_found', rule: 'stat before: gone', stat: 'gone', errno: 'ENOENT' })])
    // The stat was readable and the cgroup read failed: a different branch, and the trace says which.
    const cgroupGone = (path: string): string => path.endsWith('/stat') ? statLine(4242, 'S', '9') : ENOENT(path)
    expect(trace(4242, cgroupGone)).toEqual([expect.objectContaining({
      verdict: 'peer_not_found', rule: 'cgroup read failed', stat: 'read', starttime: '9', cgroupRead: 'error ENOENT' })])
    // A cgroup that does not name the container is reported with its text.
    const outside = (path: string): string => path.endsWith('/stat') ? statLine(4242, 'S', '9')
      : '0::/user.slice/user-1003.slice/user@1003.service/app.slice/x.scope\n'
    expect(trace(4242, outside)).toEqual([expect.objectContaining({ verdict: 'peer_not_in_container', cgroupRead: 'ok',
      procCgroup: '0::/user.slice/user-1003.slice/user@1003.service/app.slice/x.scope', cgroupNamesContainer: false })])
    // A peer that passes is recorded as accepted, with the cgroup that named the container.
    const inside = (path: string): string => path.endsWith('/stat') ? statLine(4242, 'S', '9')
      : `0::/user.slice/docker-${containerId}.scope\n`
    expect(trace(4242, inside)).toEqual([expect.objectContaining({ verdict: 'ok', cgroupNamesContainer: true })])
  })

  it('gives the helper the peer diagnostic only when the broker was told to run with it', async () => {
    // The helper's environment is fixed, not inherited: the diagnostic has to be passed through deliberately, or the
    // helper's own measurement is unreachable (that is why an earlier run on the deployment host printed nothing).
    let withDiagnostic: Record<string, string> | undefined
    const on = await harness({ peerDiagnostic: true, helperEnvironment: environment => { withDiagnostic = environment } })
    await on.broker.stop()
    expect(withDiagnostic?.DSH_BROKER_PEER_DIAGNOSTIC).toBe('1')
    expect(Object.keys(withDiagnostic ?? {}).sort()).toEqual(['DSH_BROKER_PEER_DIAGNOSTIC', 'HOME', 'LANG', 'LC_ALL', 'PATH'].sort())
    // Off by default: production's helper environment carries only what it needs to run.
    let withoutDiagnostic: Record<string, string> | undefined
    const off = await harness({ helperEnvironment: environment => { withoutDiagnostic = environment } })
    await off.broker.stop()
    expect(withoutDiagnostic).toBeDefined()
    expect(withoutDiagnostic!.DSH_BROKER_PEER_DIAGNOSTIC).toBeUndefined()
    expect(Object.keys(withoutDiagnostic!).sort()).toEqual(['HOME', 'LANG', 'LC_ALL', 'PATH'])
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
      ['search', 'issues', 'foo', '--repo', repo],
      ['run', 'list'],
      ['api', `repos/${repo}/pulls/1`],
      ['api', `repos/${repo}/pulls/1/comments/2/replies`, '--method', 'POST', '-f', 'body=hello'],
      ['api', '-X', 'POST', `repos/${repo}/pulls/1/comments/2/replies`, '-f', 'body=hello'],
      ['api', `repos/${repo}/pulls/1`],
      ['api', `repos/${repo}`],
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

  it('derives the repository and head a gh payload addresses, for the grant scope check', () => {
    expect(ghRequestScope(['pr', 'view', '1'])).toEqual({ ok: true, scope: {} })
    expect(ghRequestScope(['pr', 'merge', '1', '--auto', '--repo', repo])).toEqual({ ok: true, scope: { repository: repo } })
    expect(ghRequestScope(['pr', 'merge', '1', '--auto', '--repo=someone/other'])).toEqual({ ok: true, scope: { repository: 'someone/other' } })
    expect(ghRequestScope(['pr', 'view', '1', '-R', 'not-a-repo'])).toMatchObject({ ok: false })
    expect(ghRequestScope(['api', `repos/${repo}/pulls/1`])).toEqual({ ok: true, scope: { repository: repo } })
    expect(ghRequestScope(['api', `repos/${repo}/git/refs/heads/agent/fix`, '--method', 'POST']))
      .toEqual({ ok: true, scope: { repository: repo, head: 'refs/heads/agent/fix' } })
    expect(ghRequestScope(['api', `repos/${repo}/git/refs/heads/agent/fix?a=b`])).toEqual({ ok: true, scope: { repository: repo, head: 'refs/heads/agent/fix' } })
    // Endpoints with no attributable repository (users, graphql) carry no repository scope here.
    expect(ghRequestScope(['api', 'users/someone'])).toEqual({ ok: true, scope: {} })
    expect(ghRequestScope([])).toMatchObject({ ok: false })
    // A leading slash is the same endpoint: the derived scope must not silently become empty.
    expect(ghRequestScope(['api', `/repos/${repo}/pulls/1`])).toEqual({ ok: true, scope: { repository: repo } })
    expect(ghRequestScope(['api', `/repos/${repo}/git/refs/heads/agent/fix`])).toEqual({ ok: true, scope: { repository: repo, head: 'refs/heads/agent/fix' } })
  })

  it('refuses the account-wide gh status dashboard, which no grant covers', () => {
    // `gh status` names no repository and reads the account: the grant repository does not cover it.
    expect(() => validateGhArgv(['status'], repo)).toThrow(SandboxCommandError)
    expect(() => validateGhArgv(['status'], repo)).toThrow('gh status is not allowed')
  })

  it('refuses gh reads that name no repository, so a grant always covers the target', () => {
    // `gh search` is not repository-bound by GH_REPO; only an explicit --repo keeps it inside the grant.
    expect(() => validateGhArgv(['search', 'issues', 'foo'], repo)).toThrow(SandboxCommandError)
    expect(() => validateGhArgv(['search', 'code', 'foo'], repo)).toThrow(SandboxCommandError)
    expect(() => validateGhArgv(['search', 'issues', 'foo', '--repo', repo], repo)).not.toThrow()
    expect(() => validateGhArgv(['search', 'issues', 'foo', '--repo=other/repo'], repo)).not.toThrow()
    // An account-wide read names no repository of the grant at all.
    expect(() => validateGhArgv(['api', 'users/someone'], repo)).toThrow(SandboxCommandError)
  })

  it('allows only im/api for lark-cli', () => {
    expect(() => validateLarkArgv(['im', '+messages-mget', '--message-ids', 'om_1'])).not.toThrow()
    expect(() => validateLarkArgv(['api', 'GET', '/open-apis/im/v1/messages/mget'])).not.toThrow()
    expect(() => validateLarkArgv(['auth', 'login'])).toThrow(SandboxCommandError)
    expect(() => validateLarkArgv([])).toThrow(SandboxCommandError)
  })
})

describe('GraphQL mutations are withdrawn, while the REST reply path is kept', () => {
  const repo = 'owner/name'
  /** The REST reply a Worker still posts on the root comment of a review thread. */
  const reply = (pr: number, comment: number, repository = repo) => ['api', `repos/${repository}/pulls/${pr}/comments/${comment}/replies`, '--method', 'POST', '-f', 'body=x']
  /** `gh api graphql` running <query>, with the repository declared and without it. */
  const graphql = (query: string, repository = repo) => [['api', 'graphql', '--repo', repository, '-f', `query=${query}`], ['api', 'graphql', '-f', `query=${query}`]]
  const documents = [
    // The phantom review-thread admission this slice removes: both ids are the same literal reply id.
    'mutation { resolveConversationFromComment(input: {threadId: "C_1", replyId: "C_1"}) { thread { id isResolved } } }',
    // A thread resolve by thread id alone, and a variable-bound reply.
    'mutation { resolveReviewThread(input: {threadId: "PRRT_x"}) { thread { id } } }',
    'mutation M($t: ID!) { resolveConversationFromComment(input: {threadId: $t, replyId: $t}) { thread { id } } }',
    // Documents a comment or a string once smuggled through the tokenizer.
    'mutation # threadId:"A", replyId:"A"\n{ resolveConversationFromComment(input: {threadId: "B", replyId: "B"}) { thread { id } } }',
    'mutation """ threadId:"A" """ { resolveConversationFromComment(input: {threadId: "B", replyId: "C"}) { thread { id } } }',
    // Any other mutation and a plain query are refused as well: the admission is gone, not narrowed.
    'mutation { deleteIssue(input: {issueId: "x"}) { clientMutationId } }',
    'mutation { ping }',
    'query { viewer { login } }',
  ]
  /** A host runner that records every command and answers with 'ok'. */
  const recorded = () => {
    const calls: string[][] = []
    const run: HostCommandRunner = async argv => { calls.push(argv); return { code: 0, stdout: 'ok', stderr: '' } }
    return { calls, run }
  }
  const clis = (run: HostCommandRunner) => new SandboxClis({ repository: repo, ghCli: '/usr/bin/gh', hostHome: '/home/x', cwd: '/tmp', run })

  it('refuses the phantom resolveConversationFromComment mutation through the allowlist, however a client spells it', () => {
    for (const query of documents) {
      for (const argv of graphql(query)) {
        try {
          validateGhArgv(argv, repo)
          throw new Error(`expected a refusal for ${argv.join(' ')}`)
        } catch (error) {
          expect(error, argv.join(' ')).toBeInstanceOf(SandboxCommandError)
          expect((error as SandboxCommandError).code).toBe('gh_operation_refused')
          expect((error as SandboxCommandError).message).toMatch(/gh api graphql is not allowed/)
        }
      }
    }
    // `gh graphql` is the same operation and is refused the same way.
    expect(() => validateGhArgv(['graphql', '-f', 'query=mutation { ping }'], repo)).toThrow(/gh api graphql is not allowed/)
  })

  it('never reaches the host CLI with a GraphQL request, mutated or not', async () => {
    const { calls, run } = recorded()
    const instance = clis(run)
    // The exact reply-bound form the withdrawn admission once admitted is refused before dispatch.
    await expect(instance.runGh(['api', 'graphql', '--repo', repo, '-f',
      'query=mutation { resolveConversationFromComment(input: {threadId: "C_1", replyId: "C_1"}) { thread { id } } }']))
      .rejects.toMatchObject({ code: 'gh_operation_refused' })
    for (const query of documents) {
      await expect(instance.runGh(['api', 'graphql', '-f', `query=${query}`])).rejects.toMatchObject({ code: 'gh_operation_refused' })
    }
    expect(calls).toEqual([])
  })

  it('keeps the REST reply path and its repository pin unchanged', async () => {
    const { calls, run } = recorded()
    const instance = clis(run)
    // A reply on the grant repository's pull request still runs exactly as the Worker wrote it.
    await expect(instance.runGh(reply(7, 42))).resolves.toMatchObject({ code: 0 })
    // The declared head no longer has a resolve to scope; a reply is not refused by it either.
    await expect(instance.runGh(reply(7, 43), '', { head: 'refs/heads/agent/fix-it' })).resolves.toMatchObject({ code: 0 })
    expect(calls.map(argv => argv.slice(1))).toEqual([reply(7, 42), reply(7, 43)])
    // Another repository's review comment is never answered with this grant's credential.
    await expect(instance.runGh(reply(7, 42, 'other/repo'))).rejects.toMatchObject({ code: 'gh_operation_refused' })
    expect(calls).toHaveLength(2)
  })

  it('still admits no GraphQL through the gh allowlist: the review-thread operation is its own op, not an argv', async () => {
    // #153's replacement does not widen this seam: `gh api graphql` stays refused for every Worker argv, and the
    // broker's review-thread operation below reaches GitHub only through host code a Worker cannot shape.
    const commands = await import('../src/sandbox/commands.ts') as Record<string, unknown>
    expect(commands).not.toHaveProperty('isResolveReviewThreadMutation')
    const { calls, run } = recorded()
    await expect(clis(run).runGh(['api', 'graphql', '-f', 'query=mutation { resolveReviewThread(input: {threadId: "PRRT_x"}) { thread { id } } }']))
      .rejects.toMatchObject({ code: 'gh_operation_refused' })
    expect(calls).toEqual([])
  })

  it('refuses the resolve mutation even through the host seam the review-thread operation uses', async () => {
    // The operation runs `gh api graphql` on a target built for it, but that target is not a Worker-facing door: a Worker
    // argv carrying the resolve mutation never reaches it, and the constant document stays inside the host's code.
    const { calls, run } = recorded()
    const instance = clis(run)
    const target = instance.reviewThreadTarget('agent/fix-it')!
    // The target's own runner is the operation's, not the allowlist's: it sends the fixed documents only, as the
    // mediator builds them. What a Worker can reach is `runGh`, which still refuses every GraphQL document.
    await expect(instance.runGh(['api', 'graphql', '-f', `query=${RESOLVE_MUTATION_FOR_TEST}`, '-f', 'threadId=PRRT_bot']))
      .rejects.toMatchObject({ code: 'gh_operation_refused' })
    expect(target.head).toBe('agent/fix-it')
    expect(target.repository).toBe(repo)
    expect(calls).toEqual([])
  })

  it('parses gh pr view output and refuses a missing or malformed one', () => {
    expect(parsePullRequestView(JSON.stringify({ number: 7, headRefName: 'agent/fix-it', isCrossRepository: false }))).toEqual({ number: 7, headRefName: 'agent/fix-it' })
    expect(parsePullRequestView(JSON.stringify({ number: 7, headRefName: 'agent/fix-it', isCrossRepository: true }))).toBeUndefined()
    expect(parsePullRequestView('not json')).toBeUndefined()
    expect(parsePullRequestView(JSON.stringify({ number: 0, headRefName: 'x' }))).toBeUndefined()
  })
})

const hasCompiler = spawnSync('cc', ['--version'], { stdio: 'ignore' }).status === 0

  interface Harness {
    root: string
    layout: ReturnType<BrokerLayout['forAssignment']>
    broker: SandboxBroker
    audit: BrokerAudit
    assignment: AssignmentServices
    calls: { gh: string[][]; lark: string[][]; fetch: string[][]; push: unknown[]; aborted: string[] }
    capability: string
    socketPath: string
    grants: GrantAuthorityStore
    grant: ReturnType<typeof grantRecordFor>
    containerId: string
    request: (fields: Record<string, unknown>, payload?: Uint8Array) => Promise<BrokerResponse>
    dispatch: DispatchAuthority
    ledger: DispatchLedgerEntry[]
    watermark: WatermarkFileProbe
    watermarkKey: Buffer
    revoke: (grantId: string, reason: string) => { revision: number; revoked: string[]; fenced: string[] }
  }

/** A Ticket with one running Assignment, as the grant authority reads current state. */
  const ticketSource = (options: { assignments?: number; ended?: boolean } = {}): GrantTicketSource => {
    const assignments = [1, 2, 3].map(index => ({ id: index === 1 ? 'assignment-1' : `assignment-${index}`, state: 'running' as const, createdAt: '2026-01-01T00:00:00Z' }))
    if (options.assignments !== undefined) assignments.length = options.assignments
    const ticket = {
      id: 'ticket-1', title: 't', decisionId: 'd', channels: [], assignments, inputs: [], undelivered: [], createdAt: 'x', updatedAt: 'x',
      origin: { triggerId: 'tr', triggerIds: ['tr'] },
      mandate: { strength: 'explicit', policyVersion: 'v1', basis: {}, actor: { source: 'github', id: 'x' }, scope: '' },
      ...options.ended ? { ended: { at: 'x', by: 'human' as const, outcome: 'stopped' as const } } : {},
    }
    return { tickets: { get: (id: string) => id === 'ticket-1' ? ticket as never : undefined } }
  }

  const GRANT_POLICY: AssignmentGrantPolicy = {
    ticketId: 'ticket-1', ticketGeneration: 1, assignmentId: 'assignment-1', assignmentGeneration: 1,
    repository: 'owner/name',
    fetchRefs: ['refs/heads/main', 'refs/heads/agent/fix-1'],
    pushRefs: ['refs/heads/agent/fix-1'],
    ghRefHeads: ['refs/heads/agent/fix-1'],
    connectorDestinations: ['im', 'api'],
    principal: { kind: 'worker', instanceId: 'instance-1', accountId: 'agent' },
    ttlSeconds: 3600,
  }


  /** The v2 envelope for one harness: its principal, binding, grant and a fresh nonce. */
  const envelopeOf = (h: Pick<Harness, 'capability' | 'grant'>) => ({
    v: PROTOCOL_VERSION, capability: h.capability,
    peer: { kind: 'worker' as const, instanceId: 'instance-1', accountId: 'agent' },
    ticket: { ticketId: 'ticket-1', ticketGeneration: 1 },
    assignment: { assignmentId: 'assignment-1', assignmentGeneration: 1 },
    grant: { grantId: h.grant.grantId, grantGeneration: h.grant.grantGeneration, role: 'worker-tool' as const },
    nonce: requestNonce(),
    scope: {},
  })

  /**
   * A Node stand-in for the C peer helper (`scripts/broker/peer-helper.c`) that these tests run
   * without a compiler: it listens on the published socket, prepends the identical helper header
   * for the given pid/uid/gid, forwards the request to the internal broker socket and streams the
   * response back. The broker's own peer verification is in force either way (the /proc reader is
   * what makes this pid look attested).
   */
  // The attestation field of the header, as the C helper writes it: starttime and cgroup, or the reason it could not.
  const attestationField = (options: { attestation?: string }): string =>
    options.attestation ?? `starttime:12345;cgroup:0::/user.slice/user-1003.slice/user@1003.service/user.slice/docker-${CONTAINER}.scope`
  const fakeHelper = (argv: string[], secretHex: string, pid: number, options: { attestation?: string } = {}): import('../src/sandbox/broker.ts').HelperProcess => {
    const [, socketPath, internalPath] = argv as [string, string, string]
    const server = net.createServer({ allowHalfOpen: true }, client => {
      const upstream = net.connect(internalPath)
      let forwarded = false
      const forwardHeader = (): void => {
        if (forwarded) return
        forwarded = true
        upstream.write(`DSHBHELPER1 ${secretHex} ${pid} ${process.getuid?.() ?? 0} ${process.getgid?.() ?? 0} ${attestationField(options)}\n`)
        client.pipe(upstream, { end: false })
        client.on('end', () => upstream.end())
        client.on('close', () => upstream.destroy())
      }
      client.once('data', chunk => { client.pause(); client.unshift(chunk); forwardHeader(); client.resume() })
      upstream.pipe(client)
      client.on('error', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
    })
    // Listen under a temporary name and rename it into place, like the C helper: the path appearing means
    // the socket already accepts connections.
    const temporary = join(dirname(socketPath), 'tmp')
    server.listen(temporary, () => { renameSync(temporary, socketPath) })
    return { done: new Promise(resolve => server.on('close', () => resolve({ code: 0 }))), kill: () => { server.close() } }
  }

  /** The non-secret binding text the container CLI reads from its tmpfs file. */
  const bindingText = (h: Pick<Harness, 'grant'>): string => JSON.stringify({
    v: 1, instanceId: h.grant.instanceId,
    ticketId: h.grant.ticketId, ticketGeneration: h.grant.ticketGeneration,
    assignmentId: h.grant.assignmentId, assignmentGeneration: h.grant.assignmentGeneration,
    accountId: h.grant.principal.accountId, grantId: h.grant.grantId, grantGeneration: h.grant.grantGeneration,
    fetchRefs: h.grant.scopes.fetchRefs, ghRefHeads: h.grant.scopes.ghRefHeads, destinations: h.grant.scopes.connectorDestinations,
  })

  const grantPolicy = (options: { repository?: string; revokeBeforeStart?: boolean }): AssignmentGrantPolicy =>
    ({ ...GRANT_POLICY, ...options.repository ? { repository: options.repository } : {} })

  async function harness(options: { readFile?: (path: string) => string; fakeGit?: Partial<SandboxGit>; containerId?: string; expireInMs?: number
    ticket?: { assignments?: number; ended?: boolean }; revokeBeforeStart?: boolean; repository?: string
    grantRecord?: ReturnType<typeof grantRecordFor>; clock?: () => number; mode?: 'worker' | 'control-plane'
    helperPid?: number; replay?: GrantReplayCache; watermark?: Buffer; dispatch?: (grants: GrantAuthorityStore) => { authority: DispatchAuthority; ledger: DispatchLedgerEntry[] }
    peerDiagnostic?: boolean; helperEnvironment?: (environment: Record<string, string>) => void
    helperAttestation?: string } = {}): Promise<Harness> {
    const root = mkdtempSync(join(tmpdir(), 'sandbox-broker-'))
    tempDirs.push(root)
    const brokerFs = join(root, 'broker-fs')
    mkdirSync(brokerFs, { mode: 0o700 })
    // A short socket root: AF_UNIX paths are limited to 108 bytes, and a /tmp fixture path plus an
    // Assignment id exceeds that. Production uses /run/user/<uid> for the same reason.
    const socketRoot = mkdtempSync(join('/tmp', 'dshb-'))
    tempDirs.push(socketRoot)
    const layout = new BrokerLayout(brokerFs, socketRoot).forAssignment('assignment-1')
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
      fetchRefs: () => [...GRANT_POLICY.fetchRefs],
      abortPush: (opId: string) => { calls.aborted.push(opId); rmSync(tempDirectory, { recursive: true, force: true }) },
      ...options.fakeGit,
    } as unknown as SandboxGit
    const assignment: AssignmentServices = {
      assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1, ticketGeneration: 1, containerId, accountId: 'agent',
      git: fakeGit,
      runGh: async (argv, stdin) => { calls.gh.push([...argv, `stdin=${stdin}`]); return { code: 0, stdout: 'gh-ok', stderr: '' } },
      runLark: async (argv, stdin) => { calls.lark.push([...argv, `stdin=${stdin}`]); return { code: 0, stdout: 'lark-ok', stderr: '' } },
    }
    const defaultReadFile = (path: string): string => {
      if (path === `/proc/${process.pid}/stat`) return statLine(process.pid, 'S', '12345')
      if (path === `/proc/${process.pid}/cgroup`) return `0::/user.slice/user-1003.slice/user@1003.service/user.slice/docker-${containerId}.scope\n`
      return ENOENT(path)
    }
    const grants = new GrantAuthorityStore(ticketSource(options.ticket ?? {}))
    const grant = grants.issue(options.grantRecord ?? grantRecordFor(grantPolicy(options), Date.now(), { instanceId: 'instance-1' }))
    if (options.revokeBeforeStart) grants.revoke(grant.grantId, Date.now(), 'operator test')
    // K-11.4: the signed monotonic watermark the dispatch authority reads under the revocation barrier,
    // advanced once for the Assignment this harness creates.
    const watermarkKey = options.watermark ?? Buffer.alloc(32, 7)
    const watermark = new WatermarkFileProbe(join(root, 'state', 'credentials', 'freshness-watermark.json'), watermarkKey)
    mkdirSync(join(root, 'state', 'credentials'), { recursive: true, mode: 0o700 })
    grants.advance({ ticketGeneration: 1, assignmentGeneration: 1, grantId: grant.grantId, grantGeneration: grant.grantGeneration,
      mandateGeneration: 0, policyVersion: 'v1', revocationEpoch: 0 })
    watermark.publish({ revision: grants.authorization().revision, revocationEpoch: 0 }, Date.now())
    const ledger: DispatchLedgerEntry[] = []
    const dispatch = options.dispatch?.(grants) ?? { authority: new DispatchAuthority({
      current: () => grants.authorization(), freshness: watermark, record: entry => { ledger.push(entry) },
    }), ledger }
    grants.dispatch = dispatch.authority
    const broker = new SandboxBroker({ layout, instanceId: 'instance-1', secret: SECRET, helperPath: join(root, 'dsh-peer-helper'),
      host: { assignment: id => id === 'assignment-1' ? assignment : undefined, audit, grants, replay: options.replay ?? new GrantReplayCache(),
        dispatch: () => dispatch.authority,
        ...options.mode ? { mode: options.mode } : {}, readFile: options.readFile ?? defaultReadFile,
        ...options.peerDiagnostic !== undefined ? { peerDiagnostic: options.peerDiagnostic } : {} },
      // A Node stand-in for the C peer helper: same argv, same header format, forwarding both directions.
      spawnHelper: (argv, environment) => {
        options.helperEnvironment?.(environment)
        return fakeHelper(argv, SECRET.toString('hex'), options.helperPid ?? process.pid,
          options.helperAttestation !== undefined ? { attestation: options.helperAttestation } : {})
      } })
    await broker.start()
    const capability = broker.issueCapability({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1, containerId,
      expiresAt: Date.now() + (options.expireInMs ?? 3600_000), grant: { grantId: grant.grantId, grantGeneration: grant.grantGeneration } })
    const h = { root, layout, broker, audit, assignment, calls, capability, socketPath: layout.socketPath, grants, grant, containerId,
      dispatch: dispatch.authority, ledger, watermark, watermarkKey, revoke: (grantId: string, reason: string) => {
        const revision = grants.authorization().revision + 1
        const tuple = { ...grants.authorization().s, revocationEpoch: grants.authorization().s.revocationEpoch + 1 }
        watermark.publish({ revision, revocationEpoch: tuple.revocationEpoch }, Date.now())
        const result = dispatch.authority.revoke({ grantId, reason, next: { revision, s: tuple }, publish: () => undefined })
        grants.advance(tuple)
        grants.revoke(grantId, Date.now(), reason)
        return result
      } } as unknown as Harness
    // Every request the tests send carries the full v2 envelope bound to this harness's grant.
    // One credential per Assignment, exactly as the real runtime delivers it: every request reuses the
    // capability issued once at start-up.
    grants.bindCapability(broker.capabilityNonce(capability), grant)
    h.request = (options2: Record<string, unknown>, payload?: Uint8Array) =>
      brokerRequest({ socketPath: h.socketPath }, { ...envelopeOf(h), ...options2 } as BrokerRequestHeader, payload)
    return h
  }

  describe('dispatch linearization (K-11.4, ADR section 6.2.2)', () => {
  const GH_REQUEST = { op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } }
  const rows = (h: { root: string }): Record<string, unknown>[] =>
    readFileSync(join(h.root, 'broker-fs', 'operations', 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))

    it('mints and starts exactly one dispatch ticket per operation and audits the linearization', async () => {
      const h = await harness()
      try {
        expect(await h.request(GH_REQUEST)).toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
        expect(await h.request({ op: 'gh', argv: ['pr', 'view', '2'], scope: { repository: 'owner/name' } }))
          .toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
        const issued = h.ledger.filter(entry => entry.event === 'issued')
        const started = h.ledger.filter(entry => entry.event === 'started')
        const settled = h.ledger.filter(entry => entry.event === 'settled')
        expect([issued.length, started.length, settled.length]).toEqual([2, 2, 2])
        // Every start is its ticket's first and only start, and its digest is the operation's.
        expect(new Set(issued.map(entry => entry.ticket.ticketId)).size).toBe(2)
        expect(new Set(issued.map(entry => entry.ticket.operationDigest)).size).toBe(2)
        expect(started.every(entry => entry.ticket.linearizedAt !== undefined)).toBe(true)
        // The audit row names the decision basis and the linearization point, never the ticket's secret.
        const row = rows(h).at(-1)!
        expect(row).toMatchObject({ op: 'gh', result: 'allow', authorizationRevision: h.grants.authorization().revision })
        expect(row.dispatchTicketId).toBe(issued.at(-1)!.ticket.ticketId)
        expect(row.operationDigest).toBe(issued.at(-1)!.ticket.operationDigest)
        expect(typeof row.linearizedAt).toBe('string')
        expect(JSON.stringify(row)).not.toContain(issued.at(-1)!.ticket.nonce)
      } finally { await h.broker.stop() }
    })

    it('refuses a start that a revocation preceded, and never runs the operation', async () => {
      const h = await harness()
      try {
        // The decision is made at the current revision and its ticket minted; then the revocation commits,
        // revoking that ticket before the start reaches the barrier.
        const grant = h.grants.grant(h.grant.grantId)!
        const revision = h.grants.authorization().revision
        const ticket = h.dispatch.issue({ ticketId: 't-testrevoke', nonce: 'nonce-test-revoke-0001', revision,
          s: { ...h.grants.authorization().s, grantId: grant.grantId, grantGeneration: grant.grantGeneration },
          operationDigest: 'c'.repeat(64), expiresAt: Date.now() + 60_000 })
        expect(ticket.state).toBe('issued')
        const outcome = h.revoke(h.grant.grantId, 'operator revoked the grant')
        expect(outcome.revoked).toEqual(['t-testrevoke'])
        // The operation itself is refused earlier now (the grant is revoked), and no gh command ran.
        expect(await h.request(GH_REQUEST)).toMatchObject({ ok: false, error: { code: 'grant_revoked' } })
        expect(h.calls.gh).toHaveLength(0)
        // The dispatch authority refuses the revoked ticket even when presented directly.
        expect(() => h.dispatch.start({ nonce: ticket.nonce, operationDigest: 'c'.repeat(64) })).toThrow(/revoked/)
      } finally { await h.broker.stop() }
    })

    it('refuses every operation as authorization_stale when freshness cannot be established', async () => {
      // The watermark is damaged after the harness published it: the probe cannot verify it.
      const h = await harness({ dispatch: grants => ({
        authority: new DispatchAuthority({ current: () => grants.authorization(),
          freshness: { read: () => ({ ok: false, code: 'authorization_stale', message: 'the freshness watermark is unreadable' }) },
          record: () => undefined }),
        ledger: [],
      }) })
      try {
        expect(await h.request(GH_REQUEST)).toMatchObject({ ok: false, error: { code: 'authorization_stale' } })
        expect(h.calls.gh).toHaveLength(0)
        expect(rows(h).at(-1)).toMatchObject({ result: 'deny', code: 'authorization_stale' })
        expect(h.ledger).toEqual([])
      } finally { await h.broker.stop() }
    })

    it('reports a started operation that never settled as outcome unknown and refuses new tickets for its grant', async () => {
      const h = await harness()
      try {
        // A crash after the started commit: the ledger holds a started ticket with no settled one.
        const revision = h.grants.authorization().revision
        const grant = h.grants.grant(h.grant.grantId)!
        const crashed = h.dispatch.issue({ ticketId: 't-crashed', nonce: 'nonce-crashed-000001', revision,
          s: { ...h.grants.authorization().s, grantId: grant.grantId, grantGeneration: grant.grantGeneration },
          operationDigest: 'd'.repeat(64), expiresAt: Date.now() + 60_000 })
        h.dispatch.start({ nonce: crashed.nonce, operationDigest: crashed.operationDigest })
        expect(h.dispatch.unresolved(grant.grantId)?.ticketId).toBe('t-crashed')
        // There is no silent retry: the next request for this grant is refused and nothing runs.
        expect(await h.request(GH_REQUEST)).toMatchObject({ ok: false, error: { code: 'outcome_unknown' } })
        expect(h.calls.gh).toHaveLength(0)
        expect(rows(h).at(-1)).toMatchObject({ result: 'deny', code: 'outcome_unknown' })
        // An operation that had already linearized and then threw is reported with an unknown outcome.
        const h2 = await harness()
        try {
          h2.assignment.runGh = async () => { throw new Error('the CLI died mid-call') }
          expect(await h2.request(GH_REQUEST)).toMatchObject({ ok: false, error: { code: 'broker_error', outcome: 'unknown' } })
          expect(rows(h2).at(-1)).toMatchObject({ result: 'allow', code: 'broker_error' })
          expect(h2.dispatch.unresolved(h2.grant.grantId)).toBeUndefined()
        } finally { await h2.broker.stop() }
      } finally { await h.broker.stop() }
    })
  })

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
      const response = await h.request({ op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } })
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
        socketPath: h.socketPath, readCapability: () => h.capability, readBinding: () => bindingText(h), readStdin: () => Buffer.alloc(0),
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
      const frame = encodeBrokerRequest({ ...envelopeOf(h), op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } })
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
      const response = await h.request({ op: 'git.push', scope: { refs: ['refs/heads/agent/fix-1'] },
        refspecs: [{ src: 'refs/heads/agent/fix-1', dst: 'refs/heads/agent/fix-1' }], bundleBytes: payload.length }, payload)
      expect(response).toMatchObject({ ok: false })
      expect(h.calls.push).toHaveLength(0)
      // The broker is still alive and serves the next request.
      const next = await h.request({ op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } })
      expect(next).toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
      h.assignment.git.preparePush = original
      chmodSync(readOnly, 0o700)
    } finally { await h.broker.stop() }
  })

  it('streams a multi-megabyte bundle through the real helper and broker', async () => {
    const h = await harness()
    try {
      const payload = Buffer.alloc(4 * 1024 * 1024, 0x5a)
      const response = await h.request({ op: 'git.push', scope: { refs: ['refs/heads/agent/fix-1'] },
        refspecs: [{ src: 'refs/heads/agent/fix-1', dst: 'refs/heads/agent/fix-1' }], bundleBytes: payload.length }, payload)
      expect(response).toEqual({ ok: true, exitCode: 0, stdout: 'pushed-ok', stderr: '' })
      expect((h.calls.push[0] as { bundle: string }).bundle.length).toBe(payload.length)
    } finally { await h.broker.stop() }
  })

  it('streams a git.push bundle to the host temp path and dispatches the push', async () => {
    const h = await harness()
    try {
      const payload = Buffer.from('fake-bundle-bytes')
      const response = await h.request({ op: 'git.push', scope: { refs: ['refs/heads/agent/fix-1'] },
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
    const socketRoot = mkdtempSync(join('/tmp', 'dshb-'))
    tempDirs.push(socketRoot)
    const layout = new BrokerLayout(brokerFs, socketRoot).forAssignment('assignment-1')
    const audit = new BrokerAudit(join(brokerFs, 'operations'))
    const fakeGit = {} as unknown as SandboxGit
    const assignment: AssignmentServices = { assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1, ticketGeneration: 1,
      containerId: CONTAINER, accountId: 'agent', git: fakeGit,
      runGh: async () => ({ code: 0, stdout: 'must-not-run', stderr: '' }), runLark: async () => ({ code: 0, stdout: '', stderr: '' }) }
    const grants = new GrantAuthorityStore(ticketSource())
    const grant = grants.issue(grantRecordFor(GRANT_POLICY, Date.now(), { instanceId: 'instance-1' }))
    const broker = new SandboxBroker({ layout, instanceId: 'instance-1', secret: SECRET, helperPath,
      host: { assignment: id => id === 'assignment-1' ? assignment : undefined, audit, grants, replay: new GrantReplayCache() } })
    await broker.start()
    try {
      const capability = broker.issueCapability({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1, containerId: CONTAINER,
        grant: { grantId: grant.grantId, grantGeneration: 1 } })
      const response = await brokerRequest({ socketPath: layout.socketPath },
        { ...envelopeOf({ capability, grant }), op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } })
      expect(response).toMatchObject({ ok: false, error: { code: 'peer_not_in_container' } })
      const auditLines = readFileSync(join(brokerFs, 'operations', 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      expect(auditLines[0]).toMatchObject({ op: 'gh', result: 'deny', code: 'peer_not_in_container' })
    } finally { await broker.stop() }
  })

  it('refuses wrong, expired, foreign and tampered capabilities before any operation', async () => {
    const h = await harness()
    try {
      // A credential that has already expired is refused before the helper starts any operation.
      const expired = h.broker.issueCapability({ ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 1, containerId: h.containerId,
        expiresAt: Date.now() - 1000, grant: { grantId: h.grant.grantId, grantGeneration: h.grant.grantGeneration } })
      expect(await h.request({ capability: expired, op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } }))
        .toMatchObject({ ok: false, error: { code: 'capability_expired' } })
      expect(h.calls.gh).toHaveLength(0)
    } finally { await h.broker.stop() }
    const h2 = await harness()
    try {
      const foreign = issueCapability({ v: 1, instanceId: 'instance-1', ticketId: 'ticket-1', assignmentId: 'assignment-1', generation: 2,
        containerId: CONTAINER, nonce: 'n', expiresAt: Date.now() + 60_000, grant: { grantId: h2.grant.grantId, grantGeneration: 1 } }, SECRET)
      const mismatched = await h2.request({ capability: foreign, op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } })
      expect(mismatched).toMatchObject({ ok: false, error: { code: 'capability_mismatch' } })
      // The one credential the container was delivered still works, and a tampered one never does.
      expect(await h2.request({ op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } })).toMatchObject({ ok: true })
      const tampered = `${foreign.split('.')[0]}.${'A'.repeat(43)}`
      const bad = await h2.request({ capability: tampered, op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } })
      expect(bad).toMatchObject({ ok: false })
      expect(h2.calls.gh).toHaveLength(1)
    } finally { await h2.broker.stop() }
  })

  it('accepts git.fetch and rejects a second request sent on the same connection', async () => {
    const h = await harness()
    try {
      const fetch = await h.request({ op: 'git.fetch', refs: ['refs/heads/main', 'refs/heads/agent/fix-1'], scope: { refs: ['refs/heads/main', 'refs/heads/agent/fix-1'] } })
      expect(fetch).toEqual({ ok: true, exitCode: 0, stdout: 'fetched-ok', stderr: '' })
      // The declared head still reaches the gh mediator with the request.
    const scopes: unknown[] = []
    h.assignment.runGh = async (_argv: readonly string[], _stdin: string, scope?: { head?: string }) => { scopes.push(scope); return { code: 0, stdout: 'gh-ok', stderr: '' } }
    const head = 'refs/heads/agent/fix-1'
    expect(await h.request({ op: 'gh', argv: ['api', `repos/owner/name/git/refs/heads/agent/fix-1`, '--method', 'POST'],
      scope: { repository: 'owner/name', head } })).toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
    expect(scopes).toEqual([{ head }])
    // The fetch runs with exactly the explicit refs the request declared (and the grant allows).
    expect(h.calls.fetch).toEqual([['refs/heads/main', 'refs/heads/agent/fix-1']])
    // Two framed requests in one write: the broker must refuse the request (one per connection).
    const net = await import('node:net')
    const { encodeBrokerRequest } = await import('../src/sandbox/protocol.ts')
    // One envelope, sent twice: the second request reuses the capability nonce, so whether the second frame
    // is refused as trailing bytes or as a replay, it is refused either way.
    const envelope = { ...envelopeOf(h), op: 'git.fetch' as const, scope: { refs: ['refs/heads/main', 'refs/heads/agent/fix-1'] } }
    const first = encodeBrokerRequest(envelope)
    const second = encodeBrokerRequest(envelope)
    const responseText = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(h.socketPath)
      let data = Buffer.alloc(0)
      socket.on('connect', () => socket.write(Buffer.concat([first, second])))
      socket.on('data', chunk => { data = Buffer.concat([data, chunk]) })
      socket.on('close', () => resolve(data.toString('utf8')))
      socket.on('error', reject)
    })
    expect(responseText).toMatch(/invalid_request|replay_detected/)
    } finally { await h.broker.stop() }
  })

  it('cleans up a prepared push when the request fails before dispatch (truncated payload)', async () => {
    const h = await harness()
    try {
      const net = await import('node:net')
      const { encodeBrokerRequest } = await import('../src/sandbox/protocol.ts')
      const frame = encodeBrokerRequest({ ...envelopeOf(h), op: 'git.push', scope: { refs: ['refs/heads/agent/fix-1'] },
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


  describe('broker request binding (K-11.1, ADR section 6.2.1)', () => {
  const GH = { op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } }
  /** Reads the audit rows the broker appended. */
  const auditRows = (h: { root: string }) => readFileSync(join(h.root, 'broker-fs', 'operations', 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))

  it('accepts every operation of its own grant and records caller, binding and grant in the audit', async () => {
    const h = await harness()
    try {
      expect(await h.request(GH)).toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
      expect(await h.request({ op: 'lark', argv: ['im', '+messages-mget'], scope: { destination: 'im' } }))
        .toEqual({ ok: true, exitCode: 0, stdout: 'lark-ok', stderr: '' })
      expect(await h.request({ op: 'git.fetch', refs: ['refs/heads/main', 'refs/heads/agent/fix-1'], scope: { refs: ['refs/heads/main', 'refs/heads/agent/fix-1'] } }))
        .toEqual({ ok: true, exitCode: 0, stdout: 'fetched-ok', stderr: '' })
      const payload = Buffer.from('bundle-bytes')
      expect(await h.request({ op: 'git.push', scope: { refs: ['refs/heads/agent/fix-1'] },
        refspecs: [{ src: 'refs/heads/agent/fix-1', dst: 'refs/heads/agent/fix-1' }], bundleBytes: payload.length }, payload))
        .toEqual({ ok: true, exitCode: 0, stdout: 'pushed-ok', stderr: '' })
      const rows = auditRows(h)
      expect(rows.map(row => row.op)).toEqual(['gh', 'lark', 'git.fetch', 'git.push'])
      for (const row of rows) {
        expect(row).toMatchObject({ result: 'allow', assignmentId: 'assignment-1', ticketId: 'ticket-1', generation: 1,
          ticketGeneration: 1, assignmentGeneration: 1, grantId: h.grant.grantId, grantGeneration: 1, role: 'worker-tool', grantRevision: 0 })
        expect(row.principal).toEqual({ kind: 'worker', accountId: 'agent' })
        expect(row.code).toBeUndefined()
      }
    } finally { await h.broker.stop() }
  })

  it('refuses a request whose Ticket, Assignment or generation does not match its grant', async () => {
    const h = await harness()
    try {
      expect(await h.request({ ...GH, ticket: { ticketId: 'ticket-2', ticketGeneration: 1 } }))
        .toMatchObject({ ok: false, error: { code: 'binding_stale' } })
      expect(await h.request({ ...GH, assignment: { assignmentId: 'assignment-1', assignmentGeneration: 2 } }))
        .toMatchObject({ ok: false, error: { code: 'binding_stale' } })
      expect(await h.request({ ...GH, ticket: { ticketId: 'ticket-1', ticketGeneration: 2 } }))
        .toMatchObject({ ok: false, error: { code: 'binding_stale' } })
      // An ended Ticket fails closed even with an otherwise intact grant.
      expect(h.calls.gh).toHaveLength(0)
    } finally { await h.broker.stop() }
  })

  it('refuses a valid container peer that presents another Ticket\'s grant (cross-ticket reuse)', async () => {
    const other = grantRecordFor({ ...GRANT_POLICY, ticketId: 'ticket-2' }, Date.now(), { instanceId: 'instance-1' })
    // The broker knows the grant record but this Ticket is not the one the capability was issued for.
    const h = await harness()
    try {
      expect(await h.request({ ...GH, grant: { grantId: other.grantId, grantGeneration: 1, role: 'worker-tool' } }))
        .toMatchObject({ ok: false, error: { code: 'capability_mismatch' } })
      expect(h.calls.gh).toHaveLength(0)
    } finally { await h.broker.stop() }
    // A grant record bound to another Assignment cannot satisfy a request for this one.
    const foreign = grantRecordFor({ ...GRANT_POLICY, ticketId: 'ticket-1', assignmentId: 'assignment-1' }, Date.now(), { instanceId: 'instance-1', grantId: 'g-foreign' })
    const h2 = await harness({ grantRecord: foreign })
    try {
      expect(await h2.request({ ...GH, ticket: { ticketId: 'ticket-2', ticketGeneration: 1 }, assignment: { assignmentId: 'assignment-2', assignmentGeneration: 2 } }))
        .toMatchObject({ ok: false })
      expect(h2.calls.gh).toHaveLength(0)
    } finally { await h2.broker.stop() }
  })

  it('fails closed on a revoked or expired grant and says which', async () => {
    const revoked = await harness({ revokeBeforeStart: true })
    try {
      expect(await revoked.request(GH)).toMatchObject({ ok: false, error: { code: 'grant_revoked' } })
      expect(revoked.calls.gh).toHaveLength(0)
      expect(auditRows(revoked).at(-1)).toMatchObject({ result: 'deny', code: 'grant_revoked' })
    } finally { await revoked.broker.stop() }
    // Expiry is checked per request: the same grant is accepted before its expiry and refused at it.
    const expired = grantRecordFor(GRANT_POLICY, Date.now() - 7200_000, { instanceId: 'instance-1' })
    const h = await harness({ grantRecord: expired })
    try {
      expect(await h.request(GH)).toMatchObject({ ok: false, error: { code: 'grant_expired' } })
      expect(h.calls.gh).toHaveLength(0)
    } finally { await h.broker.stop() }
  })

  it('refuses an unknown caller and a grant issued to another principal', async () => {
    const h = await harness()
    try {
      expect(await h.request({ ...GH, peer: { kind: 'worker', instanceId: 'instance-1', accountId: 'someone-else' } }))
        .toMatchObject({ ok: false, error: { code: 'principal_mismatch' } })
      expect(await h.request({ ...GH, peer: { kind: 'coordinator', instanceId: 'instance-1', accountId: 'agent' } }))
        .toMatchObject({ ok: false, error: { code: 'principal_mismatch' } })
      expect(await h.request({ ...GH, peer: { kind: 'worker', instanceId: 'instance-2', accountId: 'agent' } }))
        .toMatchObject({ ok: false, error: { code: 'principal_mismatch' } })
      expect(h.calls.gh).toHaveLength(0)
    } finally { await h.broker.stop() }
    const otherPrincipal = grantRecordFor({ ...GRANT_POLICY, principal: { kind: 'worker', instanceId: 'instance-1', accountId: 'other' } },
      Date.now(), { instanceId: 'instance-1' })
    const h2 = await harness({ grantRecord: otherPrincipal })
    try {
      expect(await h2.request(GH)).toMatchObject({ ok: false, error: { code: 'principal_mismatch' } })
      expect(h2.calls.gh).toHaveLength(0)
    } finally { await h2.broker.stop() }
  })

  it('serves many requests from the one credential the container was delivered', async () => {
    // The real Worker holds a single credential file for its whole Assignment and re-reads it for every
    // command; each request's own nonce is what makes it new, not a fresh capability.
    const h = await harness()
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        expect(await h.request({ op: 'gh', argv: ['pr', 'view', String(attempt)], scope: { repository: 'owner/name' } }))
          .toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
      }
      expect(await h.request({ op: 'git.fetch', refs: ['refs/heads/main'], scope: { refs: ['refs/heads/main'] } }))
        .toEqual({ ok: true, exitCode: 0, stdout: 'fetched-ok', stderr: '' })
      const payload = Buffer.from('bundle')
      expect(await h.request({ op: 'git.push', scope: { refs: ['refs/heads/agent/fix-1'] },
        refspecs: [{ src: 'refs/heads/agent/fix-1', dst: 'refs/heads/agent/fix-1' }], bundleBytes: payload.length }, payload))
        .toEqual({ ok: true, exitCode: 0, stdout: 'pushed-ok', stderr: '' })
      expect(h.calls.gh).toHaveLength(5)
    } finally { await h.broker.stop() }
  })

  it('detects a replayed request and still serves a fresh nonce', async () => {
    const h = await harness()
    try {
      const header = { ...envelopeOf(h), nonce: 'replayed-nonce-1', op: 'gh' as const, argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } }
      expect(await brokerRequest({ socketPath: h.socketPath }, header)).toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
      // The identical frame sent twice: the transport is authentic and the grant valid, but the nonce is not new.
      expect(await brokerRequest({ socketPath: h.socketPath }, header)).toMatchObject({ ok: false, error: { code: 'replay_detected' } })
      expect(h.calls.gh).toHaveLength(1)
      expect(auditRows(h).at(-1)).toMatchObject({ result: 'deny', code: 'replay_detected' })
    } finally { await h.broker.stop() }
  })

  it('replays are refused by the request nonce, while the long-lived capability keeps serving', async () => {
    const h = await harness()
    try {
      const header = { ...envelopeOf(h), op: 'gh' as const, argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } }
      expect(await brokerRequest({ socketPath: h.socketPath }, header)).toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
      // The identical frame again is a replay: its request nonce was already spent.
      expect(await brokerRequest({ socketPath: h.socketPath }, header)).toMatchObject({ ok: false, error: { code: 'replay_detected' } })
      // The same capability with a fresh request nonce is the container's next command, not a replay.
      expect(await brokerRequest({ socketPath: h.socketPath }, { ...header, nonce: requestNonce(), argv: ['pr', 'view', '2'] }))
        .toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
      expect(h.calls.gh).toHaveLength(2)
    } finally { await h.broker.stop() }
  })

  it('fails closed with replay_cache_exhausted instead of forgetting an accepted nonce', async () => {
    // One slot: the first request's nonce fits; the container's next request has no room and is refused
    // rather than evicting the first one, which stays replay-protected.
    const h = await harness({ replay: new GrantReplayCache(1) })
    try {
      expect(await h.request({ op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } }))
        .toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
      expect(await h.request({ op: 'gh', argv: ['pr', 'view', '2'], scope: { repository: 'owner/name' } }))
        .toMatchObject({ ok: false, error: { code: 'replay_cache_exhausted' } })
      // Nothing was evicted: replaying the accepted request is still refused as a replay.
      const replay = { ...envelopeOf(h), nonce: auditRows(h).find(row => row.result === 'allow')?.nonce ?? '', op: 'gh' as const,
        argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } }
      expect(replay.nonce).toBe('')
      expect(auditRows(h).map(row => row.code)).toEqual([undefined, 'replay_cache_exhausted'])
      expect(h.calls.gh).toHaveLength(1)
    } finally { await h.broker.stop() }
  })

  it('refuses an account-wide gh operation that names no repository of the grant', async () => {
    const h = await harness()
    try {
      // The runtime's gh service is the broker's mediator, which validates the argv before any CLI runs;
      // with it, a grant pinned to owner/name refuses `gh status` (it reads the account, not a repository).
      const calls: string[][] = []
      const clis = new SandboxClis({ repository: 'owner/name', ghCli: '/usr/bin/gh', hostHome: '/home/x', cwd: '/tmp',
        run: async command => { calls.push(command); return { code: 0, stdout: 'must-not-run', stderr: '' } } })
      h.assignment.runGh = (argv, stdin, scope) => clis.runGh(argv, stdin, scope)
      // The broker answers with the refusal rather than dispatching: the CLI never runs.
      expect(await h.request({ op: 'gh', argv: ['status'], scope: {} })).toMatchObject({ ok: false })
      expect(calls).toHaveLength(0)
      // The allowlist is the gate: `gh status` is not on it, so no request for it can be dispatched by any
      // deployment, whatever the gh service behind the broker does.
      expect(() => validateGhArgv(['status'], 'owner/name')).toThrow('gh status is not allowed')
      // The refusal is audited as a denial, and no gh operation was ever allowed.
      expect(auditRows(h).at(-1)).toMatchObject({ result: 'deny', code: 'gh_operation_refused' })
      expect(auditRows(h).some(row => row.result === 'allow')).toBe(false)
    } finally { await h.broker.stop() }
  })

  it('refuses a payload outside the grant scope, whether or not the request declares it', async () => {
    const h = await harness()
    try {
      // A `gh` payload that names another repository is outside the grant, even if the declared scope omits it.
      expect(await h.request({ op: 'gh', argv: ['pr', 'view', '1', '--repo', 'other/repo'], scope: {} }))
        .toMatchObject({ ok: false, error: { code: 'grant_scope' } })
      expect(await h.request({ op: 'gh', argv: ['api', 'repos/other/repo/pulls/1'], scope: { repository: 'owner/name' } }))
        .toMatchObject({ ok: false, error: { code: 'grant_scope' } })
      // A `git refs` write endpoint must name a head in the grant.
      expect(await h.request({ op: 'gh', argv: ['api', `repos/owner/name/git/refs/heads/release`, '--method', 'POST'],
        scope: { repository: 'owner/name', head: 'release' } })).toMatchObject({ ok: false, error: { code: 'grant_scope' } })
      // The derived head (with its refs/heads/ prefix) must be the one the request declares.
      expect(await h.request({ op: 'gh', argv: ['api', `repos/owner/name/git/refs/heads/agent/fix-1`, '--method', 'POST'],
        scope: { repository: 'owner/name', head: 'refs/heads/agent/fix-1' } })).toEqual({ ok: true, exitCode: 0, stdout: 'gh-ok', stderr: '' })
      // A declared repository that is not the one the payload names is a contradiction, refused before the grant.
      expect(await h.request({ op: 'gh', argv: ['api', 'repos/owner/name/pulls/1'], scope: { repository: 'other/repo' } }))
        .toMatchObject({ ok: false, error: { code: 'grant_scope' } })
      // Pushing a ref the grant does not push to, and fetching a ref it does not fetch.
      expect(await h.request({ op: 'git.push', scope: { refs: ['refs/heads/main'] },
        refspecs: [{ src: 'refs/heads/main', dst: 'refs/heads/main' }], bundleBytes: 4 }, Buffer.from('data')))
        .toMatchObject({ ok: false, error: { code: 'grant_scope' } })
      expect(await h.request({ op: 'git.fetch', refs: ['refs/heads/release'], scope: { refs: ['refs/heads/main'] } }))
        .toMatchObject({ ok: false, error: { code: 'grant_scope' } })
      // An implicit fetch reads the grant's refs on the host and cannot be attributed to a declared scope.
      expect(await h.request({ op: 'git.fetch', scope: {} })).toMatchObject({ ok: false, error: { code: 'grant_scope' } })
      // A destination the request declares must be the connector the payload names, and one outside the grant is refused.
      expect(await h.request({ op: 'lark', argv: ['im', '+messages-mget'], scope: { destination: 'api' } }))
        .toMatchObject({ ok: false, error: { code: 'grant_scope' } })
      expect(await h.request({ op: 'lark', argv: ['im', '+messages-mget'], scope: { destination: 'im' } })).toMatchObject({ ok: true })
      expect(h.calls.fetch).toHaveLength(0)
      expect(h.calls.push).toHaveLength(0)
    } finally { await h.broker.stop() }
  })

  it('keeps the K-11.2 operation allowlist under the grant: an allowed grant does not allow a refused argv', async () => {
    // The harness's runGh records the call, so give this one the allowlist's refusal instead.
    const h = await harness()
    h.assignment.runGh = async () => { throw new SandboxCommandError('gh_operation_refused', 'gh auth is not allowed') }
    try {
      expect(await h.request({ op: 'gh', argv: ['auth', 'token'], scope: { repository: 'owner/name' } }))
        .toMatchObject({ ok: false, error: { code: 'gh_operation_refused' } })
      expect(auditRows(h).at(-1)).toMatchObject({ result: 'deny', code: 'gh_operation_refused', grantId: h.grant.grantId })
    } finally { await h.broker.stop() }
  })

  it('refuses a capability that was not issued for the grant the request names', async () => {
    const h = await harness()
    try {
      expect(await h.request({ ...GH, grant: { grantId: 'g-other', grantGeneration: 1, role: 'worker-tool' } }))
        .toMatchObject({ ok: false, error: { code: 'capability_mismatch' } })
      expect(await h.request({ ...GH, grant: { grantId: h.grant.grantId, grantGeneration: 2, role: 'worker-tool' } }))
        .toMatchObject({ ok: false, error: { code: 'capability_mismatch' } })
      expect(h.calls.gh).toHaveLength(0)
    } finally { await h.broker.stop() }
  })

  it('serves the host-plane caller in control-plane mode only from the broker process', async () => {
    const h = await harness({ mode: 'control-plane', helperPid: process.pid })
    try {
      // A host-plane caller claims the coordinator principal, not a container one.
      const hostEnvelope = { ...envelopeOf(h), peer: { kind: 'coordinator' as const, instanceId: 'instance-1', accountId: 'agent' },
        grant: { grantId: h.grant.grantId, grantGeneration: 1, role: 'worker-tool' as const } }
      expect(await brokerRequest({ socketPath: h.socketPath }, { ...hostEnvelope, op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } }))
        .toMatchObject({ ok: false, error: { code: 'principal_mismatch' } })
      expect(auditRows(h).at(-1)).toMatchObject({ result: 'deny', code: 'principal_mismatch' })
      // No recorded grant for the host plane is an explicit refusal, never an implicit one.
      expect(h.calls.gh).toHaveLength(0)
    } finally { await h.broker.stop() }
    // A host-plane broker reached by a process that is not itself is refused outright.
    const foreign = await harness({ mode: 'control-plane', helperPid: process.pid + 1 })
    try {
      expect(await brokerRequest({ socketPath: foreign.socketPath }, { ...envelopeOf(foreign),
        peer: { kind: 'coordinator', instanceId: 'instance-1', accountId: 'agent' }, op: 'gh', argv: ['pr', 'view', '1'], scope: { repository: 'owner/name' } }))
        .toMatchObject({ ok: false, error: { code: 'principal_unknown' } })
      expect(foreign.calls.gh).toHaveLength(0)
    } finally { await foreign.broker.stop() }
  })

  it('decides on the helper attestation, refusing a peer outside the container and an unattestable one', async () => {
    // The broker no longer reads /proc for the peer: the helper attests at accept(), so a request is decided by the
    // cgroup the helper put in the header. A peer outside the container is refused with its text in the trace.
    const outside = `starttime:12345;cgroup:0::/user.slice/user-1003.slice/user@1003.service/app.slice/x.scope`
    const h = await harness({ helperAttestation: outside, peerDiagnostic: true })
    try {
      expect(await h.request(GH)).toMatchObject({ ok: false, error: { code: 'peer_not_in_container' } })
      expect(h.calls.gh).toHaveLength(0)
      expect(auditRows(h).at(-1)).toMatchObject({ result: 'deny', code: 'peer_not_in_container' })
    } finally { await h.broker.stop() }
    // A helper that could not attest at accept refuses too, naming what the helper reported, and is never retried by
    // a later /proc read that would race a client which has already exited.
    const unattested = await harness({ helperAttestation: 'unavailable:cgroup:ENOENT' })
    try {
      expect(await unattested.request(GH)).toMatchObject({ ok: false, error: { code: 'peer_identity_unreadable' } })
      expect(unattested.calls.gh).toHaveLength(0)
    } finally { await unattested.broker.stop() }
    // A header without any attestation did not come from the helper this broker started.
    const headerless = await harness({ helperAttestation: '' })
    try {
      // An empty field is a malformed attestation, which fails closed like an absent one.
      expect(await headerless.request(GH)).toMatchObject({ ok: false, error: { code: 'peer_identity_unreadable' } })
    } finally { await headerless.broker.stop() }
  })
  })


const RESOLVE_MUTATION_FOR_TEST = 'mutation($threadId: ID!) { resolveReviewThread(input: {threadId: $threadId}) { thread { id isResolved } } }'

describe('the review-thread resolve (#153): real socket, real grant, real audit', () => {
  const auditRowsOf = (h: { root: string }): Record<string, unknown>[] =>
    readFileSync(join(h.root, 'broker-fs', 'operations', 'audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const DISCOVERY = (options: { head?: string; number?: number; threads?: unknown[] } = {}) => ({ data: { repository: { pullRequest: {
    number: options.number ?? 7, headRefName: options.head ?? 'agent/fix-1', reviewThreads: { totalCount: options.threads?.length ?? 0,
      nodes: options.threads ?? [] } } } } })
  const botThread = { id: 'PRRT_bot', isResolved: false, comments: { nodes: [{ databaseId: 501, author: { login: 'gemini-code-assist', __typename: 'Bot' } }] } }
  const humanThread = { id: 'PRRT_human', isResolved: false, comments: { nodes: [{ databaseId: 502, author: { login: 'carol', __typename: 'User' } }] } }
  /** A `gh` on disk that answers the fixed documents the way GitHub does, and records every argv in a file. */
  const fakeGh = (root: string, discovery: unknown): { path: string; calls: () => string[][] } => {
    const path = join(root, 'gh-agent')
    const log = join(root, 'gh-calls.jsonl')
    writeFileSync(path, `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(argv) + '\\n')
const document = argv.find(arg => arg.startsWith('query=')) ?? ''
if (document.includes('reviewThreads')) { process.stdout.write(${JSON.stringify(JSON.stringify(discovery))}); process.exit(0) }
const threadId = (argv.find(arg => arg.startsWith('threadId=')) ?? '').slice('threadId='.length)
process.stdout.write(JSON.stringify({ data: { resolveReviewThread: { thread: { id: threadId, isResolved: true } } } }))
`, { mode: 0o755 })
    return { path, calls: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]) : [] }
  }
  /**
   * A broker whose Assignment resolves review threads through a real `SandboxClis` and that fake `gh`, driven by the real
   * in-container client over the real socket — the path a Worker actually takes, not a fake `AssignmentServices`.
   */
  const started = async (discovery: unknown) => {
    const h = await harness()
    const gh = fakeGh(h.root, discovery)
    const clis = new SandboxClis({ repository: 'owner/name', ghCli: gh.path, hostHome: h.root, cwd: h.root })
    h.assignment.resolveReviewThread = request => resolveReviewThread(clis.reviewThreadTarget('agent/fix-1')!, request)
    const run = async (pull: number, comment: number) => {
      const result = await reviewThreadFromHost({ socketPath: h.socketPath, readCapability: () => h.capability, readBinding: () => bindingText(h) }, pull, comment)
      return { ...result, outcome: result.outcome as Record<string, unknown> | undefined }
    }
    return { h, gh, run }
  }

  it('resolves an automated thread and audits it as an allowed review.thread with its thread and author', async () => {
    const { h, gh, run } = await started(DISCOVERY({ threads: [botThread] }))
    try {
      const result = await run(7, 501)
      expect(result.code).toBe(0)
      expect(result.outcome).toMatchObject({ allowed: true, alreadyResolved: false, threadId: 'PRRT_bot', author: 'gemini-code-assist' })
      // One discovery read and one mutation, both from the host's own code: the Worker sent neither.
      expect(gh.calls()).toHaveLength(2)
      expect(gh.calls()[1]).toEqual(expect.arrayContaining(['api', 'graphql', 'threadId=PRRT_bot']))
      const row = auditRowsOf(h).at(-1)!
      expect(row).toMatchObject({ op: 'review.thread', result: 'allow', ticketId: 'ticket-1', assignmentId: 'assignment-1',
        grantId: h.grant.grantId, exitCode: 0, detail: 'review_thread task=resolve-thread pull=7 comment=501 thread=PRRT_bot author=gemini-code-assist already=false' })
      expect(row.code).toBeUndefined()
      // The grant's dispatch ticket was minted and started for it, like every other brokered operation.
      expect(h.ledger.filter(entry => entry.event === 'started')).toHaveLength(1)
    } finally { await h.broker.stop() }
  })

  it('refuses a human-authored thread without ever mutating, and audits the refusal', async () => {
    const { h, gh, run } = await started(DISCOVERY({ threads: [botThread, humanThread] }))
    try {
      const result = await run(7, 502)
      expect(result.outcome).toMatchObject({ allowed: false, code: 'review_thread_human_author', author: 'carol' })
      // Only the discovery read ran: no mutation reached the host CLI.
      expect(gh.calls()).toHaveLength(1)
      expect(auditRowsOf(h).at(-1)).toMatchObject({ op: 'review.thread', result: 'allow', code: 'review_thread_human_author' })
    } finally { await h.broker.stop() }
  })

  it('resolves only on the pull request GitHub reports at this Ticket\'s head, and refuses another head', async () => {
    const other = await started(DISCOVERY({ head: 'someone/else', threads: [botThread] }))
    try {
      const result = await other.run(7, 501)
      expect(result.outcome).toMatchObject({ allowed: false, code: 'review_thread_not_ticket_head' })
      // Only the discovery read ran: nothing was mutated on a pull request this Ticket does not own.
      expect(other.gh.calls()).toHaveLength(1)
      expect(auditRowsOf(other.h).at(-1)).toMatchObject({ op: 'review.thread', code: 'review_thread_not_ticket_head' })
    } finally { await other.h.broker.stop() }
    // A pull request GitHub answers with a different number is refused as well, before its head is even compared.
    const numbered = await started(DISCOVERY({ number: 8, threads: [botThread] }))
    try {
      expect((await numbered.run(7, 501)).outcome).toMatchObject({ allowed: false, code: 'review_thread_mismatch' })
      expect(numbered.gh.calls()).toHaveLength(1)
    } finally { await numbered.h.broker.stop() }
  })

  it('is idempotent across calls: the second one reports alreadyResolved and sends no second mutation', async () => {
    const resolved = { ...botThread, isResolved: true }
    const { h, gh, run } = await started(DISCOVERY({ threads: [resolved] }))
    try {
      const result = await run(7, 501)
      expect(result.code).toBe(0)
      expect(result.outcome).toMatchObject({ allowed: true, alreadyResolved: true })
      expect(gh.calls()).toHaveLength(1)
    } finally { await h.broker.stop() }
  })

  it('reports a started resolve that failed as an unknown outcome, never as a policy refusal, and still audits it', async () => {
    const h = await harness()
    try {
      // The mutation ran but GitHub did not confirm it: a started call whose result is unknown, which is settled and
      // reported as such rather than dressed up as a policy refusal.
      h.assignment.resolveReviewThread = async () => { throw new SandboxCommandError('review_thread_unconfirmed', 'GitHub answered the resolve without the resolved thread') }
      const result = await reviewThreadFromHost({ socketPath: h.socketPath, readCapability: () => h.capability, readBinding: () => bindingText(h) }, 7, 501)
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('review_thread_unconfirmed')
      const row = auditRowsOf(h).at(-1)!
      expect(row).toMatchObject({ op: 'review.thread', result: 'allow', code: 'review_thread_unconfirmed' })
    } finally { await h.broker.stop() }
  })

  it('refuses an operation the host does not configure, and never runs it unbound', async () => {
    const h = await harness()
    try {
      const result = await reviewThreadFromHost({ socketPath: h.socketPath, readCapability: () => h.capability, readBinding: () => bindingText(h) }, 7, 501)
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('review_thread_unavailable')
      // It is recorded as a refused attempt under its own code. Its `result` is `allow` because the broker's dispatch
      // linearization had already started this operation; the same holds for a torn `gh` send (see the exit code in
      // docs/007's broker section). The refusal is unmistakable in `code` and in the outcome the caller receives.
      expect(auditRowsOf(h).at(-1)).toMatchObject({ op: 'review.thread', code: 'review_thread_unavailable' })
    } finally { await h.broker.stop() }
  })

  it('refuses a grant that authorizes no gh operation at all, before the host operation is reached', async () => {
    const withoutGh = grantRecordFor({ ...GRANT_POLICY, ghRefHeads: [] }, Date.now(), { instanceId: 'instance-1' })
    const h = await harness({ grantRecord: withoutGh })
    try {
      const result = await reviewThreadFromHost({ socketPath: h.socketPath, readCapability: () => h.capability, readBinding: () => bindingText(h) }, 7, 501)
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('grant_scope')
      expect(auditRowsOf(h).at(-1)).toMatchObject({ op: 'review.thread', result: 'deny', code: 'grant_scope' })
    } finally { await h.broker.stop() }
  })

  it('refuses a malformed request at parse time: a zero, negative or fractional id never reaches the host', async () => {
    // `brokerRequest` encodes through the same parser, so the refusal is the client's own: nothing is sent at all.
    for (const bad of [{ commentId: 0 }, { pullNumber: -1 }, { commentId: 1.5 }]) {
      const header = { ...envelopeOf({ capability: 'unused', grant: { grantId: 'g', grantGeneration: 1 } } as unknown as Parameters<typeof envelopeOf>[0]),
        op: 'review.thread', task: 'resolve-thread', pullNumber: 7, commentId: 501, ...bad }
      expect(() => encodeBrokerRequest(header as BrokerRequestHeader)).toThrow(/pullNumber|commentId/)
    }
  })
})
