/**
 * The first slice of `docs/design/per-ticket-capabilities.md` §3: a Worker's `gh` and its git credential helper act only in the
 * repositories its Ticket carries. Three states are tested apart, as the work order asks: a statement (`{owner/name}`, several, empty),
 * the transition state (no statement, which keeps the deployment's authority and says so), and a call that resolves to no Ticket.
 */
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { capabilitySetName, workerBin, workerGitConfig, workerRouteBin, workerSetBin, workerSetGitConfig, writeEnvironment,
  writeEnvironmentFor } from '../src/infra/environment.ts'
import { ghRoutingScript } from '../src/infra/routing-script.ts'
import type { Ticket } from '../src/core/model.ts'
import { carriedRepositories } from '../src/core/model.ts'

let dir: string
let cli: string
/** The routed `gh` a Worker runs first, and the CLI it ultimately reaches, which prints its words so a test can see they arrived. */
const route = (): string => join(workerRouteBin(dir), 'gh')
const deployment = () => ({ stateDir: dir, repository: '', github: { cli, login: 'agent-bot', noreply: '1+agent-bot@users.noreply.github.com' }, feishu: undefined }) as never
/**
 * Writes a Ticket into the store, so the routed shim can find it. The store is the real one, because the runtime's own
 * `store.tickets.open()` is what names the capability sets (#403).
 */
const storeOf = async () => new (await import('../src/app/store.ts')).Store(join(dir, 'orchestrator.sqlite'))
async function open(directory: string, capabilities?: Ticket['capabilities']): Promise<void> {
  const store = await storeOf()
  const id = directory.split('/').at(-1)!
  store.tickets.save({ id, execution: { directory }, createdAt: '', updatedAt: '', ...capabilities ? { capabilities } : {} } as never)
  store.close()
}
/** A Ticket directory the store does not know yet, as a dispatch creates one before its Ticket's statement is installed. */
function ticket(id: string, capabilities?: Ticket['capabilities']): string {
  const directory = join(dir, 'work', id)
  mkdirSync(directory, { recursive: true })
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
  // The state directory as the host has it: through any symlink of the temporary directory, the router's `pwd -P` would name a Ticket
  // directory that does not begin with the root it was given, and no Ticket would resolve.
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'per-ticket-gh-')))
  cli = join(dir, 'gh-cli')
  writeFileSync(cli, '#!/bin/sh\necho "CLI $*"\n', { mode: 0o755 })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('a Ticket\'s gh acts only in the repositories it carries', () => {
  it('answers for its own repository, its .git spelling included, and refuses another', async () => {
    const cwd = ticket('alpha', statement('owner/a'))
    await open(cwd, statement('owner/a'))
    await writeEnvironment(deployment(), [], [['owner/a']])
    expect(await gh(cwd, ['pr', 'view', '1', '--repo', 'owner/a'])).toEqual({ ok: true, text: 'CLI pr view 1 --repo owner/a' })
    expect(await gh(cwd, ['pr', 'view', '1', '--repo=owner/a.git'])).toEqual({ ok: true, text: 'CLI pr view 1 --repo=owner/a.git' })
    expect(await gh(cwd, ['pr', 'view', '1', '--repo', 'owner/b'])).toEqual({ ok: false, text: expect.stringContaining('gh: owner/b is outside this Ticket; this Ticket may act only in: owner/a') })
    expect(await gh(cwd, ['pr', 'merge', '1', '--auto', '--repo', 'owner/b'])).toEqual({ ok: false, text: expect.stringContaining('owner/b is outside this Ticket') })
  }, 60_000)

  it('decides an api call by its endpoint, and refuses one that names no repository', async () => {
    const cwd = ticket('alpha', statement('owner/a'))
    await open(cwd, statement('owner/a'))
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
    await open(cwd, statement('owner/a'))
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
    await open(cwd, statement('owner/a', 'owner/b'))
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
    await open(cwd, statement())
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
    const store = await storeOf()
    store.tickets.save({ id: 'closed', capabilities: statement('owner/a'), execution: { directory: cwd }, createdAt: '', updatedAt: '',
      ended: { at: '2027-01-01T00:00:00.000Z', by: 'executor', outcome: 'merged' } } as never)
    store.close()
    expect(await gh(cwd, ['pr', 'view', '1', '--repo', 'owner/a'])).toEqual({ ok: false, text: expect.stringContaining('not a live Ticket') })
  }, 60_000)

  it('a set that is no longer named is removed, and its Ticket reaches nothing', async () => {
    await open(ticket('alpha', statement('owner/a')), statement('owner/a'))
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
    await open(cwd, statement('owner/a'))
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
    await open(plain)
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
    await open(cwd, statement('owner/a'))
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

/**
 * #403: the Worker environment is written as a Ticket is created, in the place its capability statement is installed.
 *
 * On the live instance a Ticket created after the restart carried `agent-federation/dsh-superagent-prototype` in its statement and no
 * `/worker-bin/set-agent-federation_dsh-superagent-prototype/gh`, because the sets are read from the open Tickets when the environment
 * is written and a Ticket created afterwards is never looked at again until the next restart. The router then handed every call to a
 * directory that did not exist, and every `gh` died at `exec: not found` — not narrowed, absent. Every test above creates its set
 * *before* `writeEnvironment` runs, which is why none of them saw it; these create the Ticket afterwards, as every dispatch does.
 */
describe('a Ticket created after the environment is written (#403)', () => {
  /**
   * A start, a dispatch, and the accept that stores it — in that order, with no environment write after the accept: a start that
   * finds no Ticket, a Ticket created afterwards whose statement is installed, and the accept that stores the Ticket it prepared.
   * The set is there before anything else runs, because creating the Ticket wrote it; a restart's write is what the deployed start
   * did *not* do for the Ticket that reached production with a set name and no set shim.
   */
  async function afterTheStart() {
    const { Store } = await import('../src/app/store.ts')
    const { DshExecutor } = await import('../src/executor/dsh.ts')
    const { carriedRepositories } = await import('../src/core/model.ts')
    const { writeEnvironmentFor } = await import('../src/infra/environment.ts')
    let store = new Store(join(dir, 'orchestrator.sqlite'))
    // The setup path's write, run as the deployment's start runs it, with no open Ticket: `runtime.ts` passes the open Tickets' sets,
    // and the store has none.
    await writeEnvironment(deployment(), [], store.tickets.open().flatMap(ticket => {
      const set = carriedRepositories(ticket)
      return set === undefined ? [] : [set]
    }))
    // A dispatch: a person's message in a repository thread is accepted, and the host prepares the Ticket as the accept does, before
    // anything but that accept stores it.
    const cwd = ticket('t-after')
    store.triggers.save({ id: 'trigger-1', source: 'github', threads: [{ source: 'github', id: 'owner/a#7' }],
      actor: { id: 'alice', name: 'alice' }, human: true, at: '2027-01-02T13:20:00.000Z', text: 'please look', meta: {} } as never)
    const enved = new DshExecutor({ context: { on: () => () => {}, logger: { info: () => {}, warn: () => {} } }, get engine() { return {} },
      store, effects: { handle: () => {} }, health: { set: () => {} }, machine: { stateDir: dir }, lifetime: new AbortController().signal,
      sessions: {}, closing: () => false, paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined,
      // The host's write, as `src/app/runtime.ts` wires it: the Ticket's own statement, from the store the accept has yet to store it in.
      ticketEnvironment: (live: Ticket) => writeEnvironmentFor(deployment(), carriedRepositories(live) ?? []) } as never)
    const prepared = enved.prepare({ id: 't-after', decisionId: 'decision-1', mandate: { policyVersion: 'p1', basis: { rules: [] }, strength: 'explicit' },
      channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '2027-01-02T13:20:00.000Z', updatedAt: '2027-01-02T13:20:00.000Z',
      origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] } } as never,
    { kind: 'accept', title: 'a Ticket created after the start', name: 'after-the-start' } as never)
    // The write creating the Ticket queued, awaited as the launch awaits it; nothing else runs before the read below.
    await (enved as unknown as { environments: Promise<void> }).environments
    expect(carriedRepositories(prepared)).toEqual(['owner/a'])
    // The accept opens the store for itself and saves what `prepare` returned; the launch only follows it.
    const storePath = String(store.db.location())
    store.close()
    const accepted = new Store(storePath)
    accepted.tickets.save({ ...prepared, id: 't-after', execution: { ...prepared.execution, directory: cwd } } as never)
    expect(accepted.tickets.open().map(ticket => ticket.id)).toEqual(['t-after'])
    accepted.close()
    // Nothing else runs before this read: no start, no launch. The set is here because creating the Ticket wrote it.
    store = new Store(storePath)
    const sample = carriedRepositories(store.tickets.open()[0]!)!
    store.close()
    return { cwd, sample }
  }

  it('has its set shim written as its statement is installed, and its routed gh reaches the CLI', async () => {
    const { cwd, sample } = await afterTheStart()
    // The shim the router hands this Ticket's calls to exists, which on the live instance it did not.
    const setShim = join(workerSetBin(dir, capabilitySetName(sample)), 'gh')
    expect(readFileSync(setShim, 'utf8')).toContain('owner/a')
    // And a call from the Ticket's own directory reaches the CLI, rather than `exec: not found`.
    expect(await gh(cwd, ['api', 'repos/owner/a'])).toEqual({ ok: true, text: 'CLI api repos/owner/a' })
  }, 60_000)

  it('writes the set again at the launch, so a set a restart lost is there before the Worker runs', async () => {
    const { Store } = await import('../src/app/store.ts')
    const { DshExecutor } = await import('../src/executor/dsh.ts')
    const { carriedRepositories } = await import('../src/core/model.ts')
    const { writeEnvironmentFor } = await import('../src/infra/environment.ts')
    // The start's own write, as the deployed start ran it with no set for a Ticket created later.
    await writeEnvironment(deployment(), [], [])
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    const cwd = ticket('t-launch', statement('owner/a'))
    store.triggers.save({ id: 'trigger-2', source: 'github', threads: [{ source: 'github', id: 'owner/a#8' }],
      actor: { id: 'alice', name: 'alice' }, human: true, at: '2027-01-02T13:20:00.000Z', text: 'please look', meta: {} } as never)
    // The Ticket as a restart reads it: stored, live, with one pending Assignment and no set on disk.
    const assignment = { id: 'assignment-1', state: 'pending', createdAt: '2027-01-02T13:20:00.000Z' }
    const accepted = { id: 't-launch', title: 'a Ticket whose set a restart lost', decisionId: 'decision-2', mandate: { policyVersion: 'p1', basis: { rules: [] }, strength: 'explicit' },
      channels: [], assignments: [assignment], inputs: [], undelivered: [], createdAt: '2027-01-02T13:20:00.000Z', updatedAt: '2027-01-02T13:20:00.000Z',
      origin: { triggerId: 'trigger-2', triggerIds: ['trigger-2'] }, execution: { directory: cwd, name: 'launch-repair', assignment: '' },
      capabilities: statement('owner/a') }
    store.tickets.save(accepted as never)
    // Nothing in this runtime created it, so only the launch can see that its set is missing.
    expect(() => readFileSync(join(workerSetBin(dir, 'owner_a'), 'gh'))).toThrow()
    let launchable = false
    const executor = new DshExecutor({ context: { on: () => () => {}, logger: { info: () => {}, warn: () => {} } }, get engine() { return {} },
      store, effects: { handle: () => {} }, health: { set: () => {} }, machine: { stateDir: dir }, lifetime: new AbortController().signal,
      // The Worker Session is what a launch starts next; reaching it says the launch got past the set it needs.
      sessions: { ensure: async (): Promise<never> => { launchable = true; throw new Error('the launch reached its Worker Session') }, holds: async () => false,
        prompt: async () => undefined, promptedId: () => '', relay: () => {}, exists: () => true },
      closing: () => false, paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined,
      ticketEnvironment: (live: Ticket) => writeEnvironmentFor(deployment(), carriedRepositories(live) ?? []) } as never)
    // The Session is reached and the launch stops there: this reads the first thing a launch does, not a whole Worker.
    await expect((executor as unknown as { launch(ticket: unknown, assignment: unknown): Promise<void> }).launch(accepted, assignment))
      .rejects.toThrow('the launch reached its Worker Session')
    // The set exists now — written by the launch itself, before anything the Worker needs — and the launch went on to start its Session.
    expect(readFileSync(join(workerSetBin(dir, 'owner_a'), 'gh'), 'utf8')).toContain('owner/a')
    expect(launchable).toBe(true)
    // A Worker runs the routed shim from the Ticket's directory and reaches the CLI, not `exec: not found`.
    expect(await gh(cwd, ['api', 'repos/owner/a'])).toEqual({ ok: true, text: 'CLI api repos/owner/a' })
    store.close()
  }, 60_000)

  it('writes the set a Ticket names even when it is missing, and keeps the set an operator already wrote', async () => {
    const cwd = ticket('t-missing', statement('owner/a'))
    await open(cwd, statement('owner/a'))
    // A start whose sets an operator named but which did not include this Ticket's: the Ticket's own set is missing.
    await writeEnvironment(deployment(), [], [['owner/b']])
    expect(() => readFileSync(join(workerSetBin(dir, 'owner_a'), 'gh'))).toThrow()
    await writeEnvironmentFor(deployment(), ['owner/a'])
    expect(await gh(cwd, ['api', 'repos/owner/a'])).toEqual({ ok: true, text: 'CLI api repos/owner/a' })
    expect(await gh(cwd, ['api', 'repos/owner/b'])).toEqual({ ok: false, text: expect.stringContaining('owner/b is outside this Ticket') })
    // A set that is there is left as it is: the write is only the one {@link writeEnvironment} would have made.
    const before = readFileSync(join(workerSetBin(dir, 'owner_a'), 'gh'), 'utf8')
    await writeEnvironmentFor(deployment(), ['owner/a'])
    expect(readFileSync(join(workerSetBin(dir, 'owner_a'), 'gh'), 'utf8')).toBe(before)
  }, 60_000)
})
