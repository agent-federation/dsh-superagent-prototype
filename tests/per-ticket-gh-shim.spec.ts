/**
 * The first slice of `docs/design/per-ticket-capabilities.md` §3: a Worker's `gh` and its git credential helper act only in the
 * repositories its Ticket carries. Three states are tested apart, as the work order asks: a statement (`{owner/name}`, several, empty),
 * the transition state (no statement, which keeps the deployment's authority and says so), and a call that resolves to no Ticket.
 */
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { workerBin, workerGitConfig, workerRouteBin, workerSetBin, workerSetGitConfig, writeEnvironment } from '../src/infra/environment.ts'
import { ghRoutingScript } from '../src/infra/routing-script.ts'
import type { Ticket } from '../src/core/model.ts'
import { carriedRepositories } from '../src/core/model.ts'

let dir: string
let cli: string
/** The routed `gh` a Worker runs first, and the CLI it ultimately reaches, which prints its words so a test can see they arrived. */
const route = (): string => join(workerRouteBin(dir), 'gh')
const deployment = () => ({ stateDir: dir, repository: '', github: { cli, login: 'agent-bot', noreply: '1+agent-bot@users.noreply.github.com' }, feishu: undefined }) as never
/** Writes a Ticket into the store and its directory, so the routed shim can find it. */
function ticket(id: string, capabilities?: Ticket['capabilities']): string {
  const directory = join(dir, 'work', id)
  mkdirSync(directory, { recursive: true })
  const store = new DatabaseSync(join(dir, 'orchestrator.sqlite'))
  store.exec(`CREATE TABLE IF NOT EXISTS ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL, open INTEGER AS (CASE WHEN value -> '$.ended' IS NULL THEN 1 END))`)
  store.prepare('INSERT OR REPLACE INTO ticket VALUES (?,?)').run(id, JSON.stringify({ id, execution: { directory }, ...capabilities ? { capabilities } : {} }))
  store.close()
  return directory
}
const statement = (...repositories: string[]): Ticket['capabilities'] => ({
  stated: { decisionId: 'decision-1', policyVersion: 'p1', basis: 'origin' },
  connectors: { github: { grants: repositories.map(repository => ({ repository, operations: ['read' as const, 'write' as const] })) } } })
/** Runs the routed shim in `cwd`; `ok` is whether the CLI ran, and `text` its output or the refusal. */
function gh(cwd: string, args: string[]): Promise<{ ok: boolean; text: string }> {
  return new Promise(resolve => {
    execFile('sh', [route(), ...args], { cwd, timeout: 20_000 }, (error, stdout, stderr) => {
      resolve({ ok: !error, text: (!error ? stdout : stderr).trim() })
    })
  })
}
/** The credential request git sends a shim on stdin, and the answer or the refusal. */
function credentialRequest(cwd: string, path: string, shim = route()): Promise<{ ok: boolean; text: string }> {
  return new Promise(resolve => {
    const child = spawn('sh', [shim, 'auth', 'git-credential'], { cwd, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000 })
    let out = '', err = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('close', code => { resolve({ ok: code === 0, text: (code === 0 ? out : err).trim() }) })
    child.stdin.end(`protocol=https\nhost=github.com\npath=${path}\n\n`)
  })
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'per-ticket-gh-'))
  cli = join(dir, 'gh-cli')
  writeFileSync(cli, '#!/bin/sh\necho "CLI $*"\n', { mode: 0o755 })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('a Ticket\'s gh acts only in the repositories it carries', () => {
  it('answers for its own repository, its .git spelling included, and refuses another', async () => {
    const cwd = ticket('alpha', statement('owner/a'))
    await writeEnvironment(deployment(), [], [['owner/a']])
    expect(await gh(cwd, ['pr', 'view', '1', '--repo', 'owner/a'])).toEqual({ ok: true, text: 'CLI pr view 1 --repo owner/a' })
    expect(await gh(cwd, ['pr', 'view', '1', '--repo=owner/a.git'])).toEqual({ ok: true, text: 'CLI pr view 1 --repo=owner/a.git' })
    expect(await gh(cwd, ['pr', 'view', '1', '--repo', 'owner/b'])).toEqual({ ok: false, text: expect.stringContaining('gh: owner/b is outside this Ticket; this Ticket may act only in: owner/a') })
    expect(await gh(cwd, ['pr', 'merge', '1', '--auto', '--repo', 'owner/b'])).toEqual({ ok: false, text: expect.stringContaining('owner/b is outside this Ticket') })
  }, 60_000)

  it('decides an api call by its endpoint, and refuses one that names no repository', async () => {
    const cwd = ticket('alpha', statement('owner/a'))
    await writeEnvironment(deployment(), [], [['owner/a']])
    expect(await gh(cwd, ['api', 'repos/owner/a/pulls/1'])).toEqual({ ok: true, text: 'CLI api repos/owner/a/pulls/1' })
    expect(await gh(cwd, ['api', '--method', 'POST', 'repos/owner/a/issues/1/comments'])).toEqual({ ok: true, text: 'CLI api --method POST repos/owner/a/issues/1/comments' })
    expect(await gh(cwd, ['api', 'repos/owner/b/pulls/1'])).toEqual({ ok: false, text: expect.stringContaining('owner/b is outside this Ticket') })
    // A call that names no repository is the same case as `gh api users/<login>`: no Ticket covers it.
    expect(await gh(cwd, ['api', 'users/someone'])).toEqual({ ok: false, text: expect.stringContaining('names no repository') })
    expect(await gh(cwd, ['api', '--method', 'POST', 'users/someone', '--jq', '.id'])).toEqual({ ok: false, text: expect.stringContaining('names no repository') })
  }, 60_000)

  it('refuses the git credential request for another repository, printing nothing, and answers its own', async () => {
    const cwd = ticket('alpha', statement('owner/a'))
    await writeEnvironment(deployment(), [], [['owner/a']])
    // The request reaches the CLI on stdin, which is the whole point of buffering it: the CLI answers with a credential.
    expect((await credentialRequest(cwd, 'owner/a')).text).toContain('CLI auth git-credential')
    expect((await credentialRequest(cwd, 'owner/a.git')).text).toContain('CLI auth git-credential')
    const refused = await credentialRequest(cwd, 'owner/b')
    expect(refused.ok).toBe(false)
    expect(refused.text).toContain('owner/b is outside this Ticket')
    // A refusal is no credential at all: nothing that could read as `username=`/`password=` reaches git.
    expect(refused.text).not.toMatch(/^(username|password)=/m)
    expect((await credentialRequest(cwd, '')).text).toContain('named no repository')
    expect((await credentialRequest(cwd, '/etc')).text).toContain('/etc is outside this Ticket')
    // The set's own shim reaches the same refusal, which is the code git's helper runs (the routed shim above only chooses it).
    const setShim = join(workerSetBin(dir, 'owner_a'), 'gh')
    expect((await credentialRequest(cwd, 'owner/b', setShim)).text).toContain('owner/b is outside this Ticket')
    expect((await credentialRequest(cwd, 'owner/a', setShim)).text).toContain('CLI auth git-credential')
  }, 60_000)

  it('is the set, not the repository: one Ticket carrying two repositories reaches both through one PATH entry and one GIT config', async () => {
    const cwd = ticket('beta', statement('owner/a', 'owner/b'))
    await writeEnvironment(deployment(), [], [['owner/a', 'owner/b']])
    // One directory and one configuration serve both repositories, which is what a single PATH entry and GIT_CONFIG_GLOBAL can offer.
    const setBin = workerSetBin(dir, 'owner_a-owner_b')
    expect(readFileSync(join(setBin, 'gh'), 'utf8')).toContain('owner/a')
    expect(readFileSync(join(setBin, 'gh'), 'utf8')).toContain('owner/b')
    const config = readFileSync(workerSetGitConfig(dir, 'owner_a-owner_b'), 'utf8')
    expect(config).toContain(join(setBin, 'gh'))
    expect(await gh(cwd, ['pr', 'view', '1', '--repo', 'owner/a'])).toEqual({ ok: true, text: 'CLI pr view 1 --repo owner/a' })
    expect(await gh(cwd, ['pr', 'view', '1', '--repo', 'owner/b'])).toEqual({ ok: true, text: 'CLI pr view 1 --repo owner/b' })
    expect(await gh(cwd, ['pr', 'view', '1', '--repo', 'owner/c'])).toEqual({ ok: false, text: expect.stringContaining('owner/c is outside this Ticket') })
  }, 60_000)

  it('refuses everything for a Ticket whose statement carries no repository', async () => {
    const cwd = ticket('gamma', statement())
    await writeEnvironment(deployment(), [], [[]])
    for (const args of [['pr', 'view', '1'], ['pr', 'view', '1', '--repo', 'owner/a'], ['api', 'repos/owner/a/pulls/1'], ['auth', 'setup-git']]) {
      expect(await gh(cwd, args)).toEqual({ ok: false, text: expect.stringContaining('this Ticket carries no repository') })
    }
    expect((await credentialRequest(cwd, 'owner/a')).ok).toBe(false)
  }, 60_000)

  it('keeps the deployment\'s authority, unchanged, for a Ticket without a statement, and says so on every launch', async () => {
    const cwd = ticket('legacy')
    await writeEnvironment(deployment(), [], [])
    // No routed set exists for it, so the shim it reaches is the deployment's own: today's behaviour, byte for byte.
    expect(readFileSync(join(workerBin(dir), 'gh'), 'utf8')).toContain(`exec '${cli}' "$@"`)
    expect(readFileSync(workerGitConfig(dir), 'utf8')).toContain(`helper = "!'${cli}' auth git-credential"`)
    expect(await gh(cwd, ['pr', 'view', '1', '--repo', 'anyone/anywhere'])).toEqual({ ok: true, text: 'CLI pr view 1 --repo anyone/anywhere' })
    // The launch of such a Ticket records, once, that it runs on the deployment's authority (src/executor/dsh.ts).
    expect(readFileSync('src/executor/dsh.ts', 'utf8')).toContain('on the GitHub authority of the deployment')
  }, 60_000)

  it('defers to the deployment outside every Ticket directory, and refuses a Ticket that is no longer live', async () => {
    await writeEnvironment(deployment(), [], [['owner/a']])
    // Outside `work/` this shim is not a capability boundary: the runtime's own `gh` calls come from its checkout, and refusing them
    // here took the poller down for ten minutes on 2027-01-02. It runs the deployment's `gh` exactly as before the slice.
    expect(await gh(dir, ['pr', 'view', '1', '--repo', 'owner/a'])).toEqual({ ok: true, text: 'CLI pr view 1 --repo owner/a' })
    // A Ticket whose directory exists but which has ended is not live: the shim resolves the directory against the store, not the disk.
    const cwd = ticket('closed', statement('owner/a'))
    const store = new DatabaseSync(join(dir, 'orchestrator.sqlite'))
    store.prepare('UPDATE ticket SET value = ? WHERE id = ?').run(JSON.stringify({ id: 'closed', capabilities: statement('owner/a'), execution: { directory: cwd },
      ended: { at: '2027-01-01T00:00:00.000Z', by: 'executor', outcome: 'merged' } }), 'closed')
    store.close()
    expect(await gh(cwd, ['pr', 'view', '1', '--repo', 'owner/a'])).toEqual({ ok: false, text: expect.stringContaining('not a live Ticket') })
  }, 60_000)

  it('a set that is no longer named is removed, and its Ticket reaches nothing', async () => {
    ticket('alpha', statement('owner/a'))
    await writeEnvironment(deployment(), [], [['owner/a'], ['owner/b']])
    expect(() => readFileSync(join(workerSetBin(dir, 'owner_b'), 'gh'))).not.toThrow()
    await writeEnvironment(deployment(), [], [['owner/a']])
    expect(() => readFileSync(join(workerSetBin(dir, 'owner_b'), 'gh'))).toThrow()
  }, 60_000)
})

describe('the statement itself', () => {
  it('names the carried repositories canonically, and tells no statement from an empty one', () => {
    expect(carriedRepositories({} as Ticket)).toBeUndefined()
    expect(carriedRepositories({ capabilities: statement() } as Ticket)).toEqual([])
    expect(carriedRepositories({ capabilities: statement('Owner/B', 'owner/a', 'owner/a') } as Ticket)).toEqual(['owner/a', 'owner/b'])
    // The identifier grammar is applied here because the set decides a shim's allow-list: nothing but owner/name is carried.
    expect(carriedRepositories({ capabilities: statement('../etc', 'owner/a', 'owner') } as Ticket)).toEqual(['owner/a'])
  })
})

describe('the slice is reachable, and a hand-off cannot loop', () => {
  it('puts the router first on the Worker\'s PATH, or the slice is inert', async () => {
    const { applyEnvironment } = await import('../src/infra/environment.ts')
    const restore = applyEnvironment({}, dir, '/usr/bin:/bin')
    try {
      const first = (process.env.PATH ?? '').split(':')[0]
      expect(first).toBe(workerRouteBin(dir))
    } finally { restore() }
  }, 20_000)

  it('a CLI that resolves `gh` by name reaches the real one instead of re-entering the router', async () => {
    // `gh-agent` — this deployment's CLI — is `exec gh "$@"`. With a shim directory left on PATH that call resolves straight back into a
    // shim, and because every shim ends in `exec` the loop hangs instead of failing: a Worker's `gh` never answers and the turn dies as
    // stalled. The deployed slice had exactly this, and only a CLI of this shape shows it.
    const realbin = join(dir, 'realbin')
    mkdirSync(realbin, { recursive: true })
    writeFileSync(join(realbin, 'gh'), '#!/bin/sh\necho real-cli "$@"\n', { mode: 0o755 })
    const agentGh = join(dir, 'agent-gh')
    writeFileSync(agentGh, '#!/bin/sh\nexec gh "$@"\n', { mode: 0o755 })
    const cwd = ticket('t-loop', statement('owner/a'))
    const withAgentGh = { stateDir: dir, repository: '', github: { cli: agentGh, login: 'agent-bot', noreply: '1+agent-bot@users.noreply.github.com' }, feishu: undefined }
    await writeEnvironment(withAgentGh as never, [], [['owner/a']])
    const out = await new Promise<{ ok: boolean; text: string }>(resolve => {
      execFile('sh', [route(), 'api', 'repos/owner/a'], {
        cwd, timeout: 5_000,
        env: { ...process.env, PATH: [workerRouteBin(dir), realbin, process.env.PATH ?? ''].join(':') },
      }, (error, stdout, stderr) => resolve({ ok: !error, text: (!error ? stdout : `${stderr} ${error.message}`).trim() }))
    })
    expect(out.ok, out.text).toBe(true)
    expect(out.text).toContain('real-cli api repos/owner/a')
    // The transition state — a Ticket with no statement — hands off to the deployment's shim instead of a set's, so it exercises the
    // router's own strip and nothing else. Without it, `gh-agent`'s bare `gh` re-enters the router and the call hangs.
    const plain = ticket('t-loop-plain')
    const viaDeployment = await new Promise<{ ok: boolean; text: string }>(resolve => {
      execFile('sh', [route(), 'api', 'repos/owner/a'], {
        cwd: plain, timeout: 5_000,
        env: { ...process.env, PATH: [workerRouteBin(dir), realbin, process.env.PATH ?? ''].join(':') },
      }, (error, stdout, stderr) => resolve({ ok: !error, text: (!error ? stdout : `${stderr} ${error.message}`).trim() }))
    })
    expect(viaDeployment.ok, viaDeployment.text).toBe(true)
    expect(viaDeployment.text).toContain('real-cli api repos/owner/a')
  }, 30_000)
})

describe('what the review caught, kept caught', () => {
  it('reads a malformed statement as no repository instead of throwing inside a Worker call', () => {
    // A stored statement can be corrupt — written by an older version, hand-edited, half migrated. This function decides a shim's
    // allow-list and runs inside a Worker's `gh`, so it answers rather than raising.
    const stated = statement()!.stated
    expect(carriedRepositories({ capabilities: { stated, connectors: {} } } as Ticket)).toEqual([])
    const noRepository = { stated, connectors: { github: { grants: [{ operations: ['read'] }] } } }
    expect(carriedRepositories({ capabilities: noRepository as unknown as Ticket['capabilities'] })).toEqual([])
    expect(carriedRepositories({ capabilities: statement() } as Ticket)).toEqual([])
  })

  it('a word it cannot attribute to the set is refused, never allowed', async () => {
    const cwd = ticket('t-flag', statement('owner/a'))
    await writeEnvironment(deployment(), [], [['owner/a']])
    // `gh pr list --head other/repo` names a branch, not a repository to act in, but the shim cannot tell the two apart: the design's
    // rule is that a word it cannot attribute is refused rather than allowed, so this is the promised behaviour and it over-refuses
    // safely. The same word from the set is answered, which is what keeps a working call working.
    const outside = await gh(cwd, ['pr', 'list', '--head', 'other/repo'])
    expect(outside.ok).toBe(false)
    expect(outside.text).toContain('outside this Ticket')
    const inside = await gh(cwd, ['pr', 'list', '--head', 'owner/a'])
    expect(inside.ok).toBe(true)
  })

  it('refuses on a platform that cannot run the script, instead of answering nothing and exiting 0', () => {
    const body = ghRoutingScript(cli, ['owner/a'], '', 'win32')
    expect(body).toContain('cannot run on Windows')
    expect(body).toContain('exit 1')
    expect(body).not.toContain('exec ')
  })
})

describe('the routing script', () => {
  it('renders a POSIX script for each set, and refuses to guess when it cannot decide', () => {
    const body = ghRoutingScript(cli, ['owner/a'], "self='/nowhere'")
    expect(body).toContain(`cli='${cli}'`)
    expect(body).toContain('auth git-credential')
    expect(ghRoutingScript(cli, [], '')).toContain('this Ticket carries no repository')
  })
})
