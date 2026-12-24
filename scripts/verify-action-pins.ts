#!/usr/bin/env node
/**
 * The resolver half of the workflow action-pin guard (issue #199): it proves that every `uses: <owner>/<repo>@<sha>` in
 * `.github/workflows/*.yml` names a commit of the repository it says it does, and that the commit is the release the pin file
 * records. The release run that failed on an unresolvable `docker/login-action` pin (#192/#193) died during job setup, before
 * any step ran; this check moves that failure to the pull request.
 *
 *   node scripts/verify-action-pins.ts [--offline] [--workflows <dir>] [--policy <path>] [--cache <dir>] [--json] [--verbose]
 *
 * The policy half lives in `src/ci/action-pins.ts`; this script only supplies it with facts, which it reads from the
 * repositories the workflows pin — never from this repository's clone:
 *
 * - `git ls-remote --tags https://github.com/<owner>/<repo>` names the tags a repository publishes and what they point at,
 *   which is how the guard learns the release a pinned commit carries. It is the primary, dependency-free reader.
 * - `gh api repos/<owner>/<repo>/git/commits/<sha>` answers for the repository itself when no tag names the commit: a 422 or
 *   a 404 is a decisive "this is not a commit here" (a typo, a SHA from another repository, a force-pushed or deleted
 *   commit), while a rate limit or an outage is "unknown", which fails the check closed.
 * - `action.yml` at the pinned commit lists the versions the action retracted; a pin to one of them is refused.
 * - `gh api repos/<owner>/<repo>/actions/workflows/<file>/runs?per_page=1` says whether the workflow's latest run was green.
 *
 * Every answer is cached in `.cache/action-pins/` (gitignored), keyed by repository and SHA, so a second run asks nothing it
 * already knows. `--offline` never opens a connection: it answers from the cache and refuses, fail-closed, whatever the cache
 * does not hold.
 *
 * Exit status: 0 every pin verified, 1 a pin was refused (each refusal names the workflow, job, step and ref on stderr),
 * 2 bad invocation, unreadable input, or a workflows directory with nothing to read.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  STRICT_POLICY, checkPin, describe, parsePolicy, scanWorkflow,
  type ActionFacts, type ActionUse, type CommitFacts, type PinPolicy, type PinProblem,
} from '../src/ci/action-pins.ts'

const USAGE = 'usage: verify-action-pins.ts [--offline] [--workflows <dir>] [--policy <path>] [--cache <dir>] [--json] [--verbose]'

/** How long one kind of answer stays usable in the cache. A commit never moves; a tag list and a run can. */
const TTL = { tags: 24 * 60 * 60 * 1000, commits: 7 * 24 * 60 * 60 * 1000, retired: 24 * 60 * 60 * 1000, runs: 10 * 60 * 1000 } as const

interface Options {
  root: string
  workflows: string
  policy: string
  cache: string
  offline: boolean
  json: boolean
  verbose: boolean
}

/** One refusal: the workflow, job, step and ref that carry the pin, and what is wrong with it. */
export type Refusal = PinProblem

export function main(argv: readonly string[]): number {
  let values: Record<string, unknown>
  try {
    ({ values } = parseArgs({ args: [...argv], allowPositionals: false, options: {
      offline: { type: 'boolean', default: false },
      workflows: { type: 'string', default: '.github/workflows' },
      policy: { type: 'string', default: '.github/workflows/action-pins.json' },
      cache: { type: 'string', default: '.cache/action-pins' },
      json: { type: 'boolean', default: false },
      verbose: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    } }))
  } catch (error) {
    process.stderr.write(`verify-action-pins: ${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`)
    return 2
  }
  if (values.help === true) { process.stdout.write(`${USAGE}\n`); return 0 }
  const root = process.cwd()
  const options: Options = {
    root,
    workflows: resolve(root, String(values.workflows)),
    policy: resolve(root, String(values.policy)),
    cache: resolve(root, String(values.cache)),
    offline: values.offline === true,
    json: values.json === true,
    verbose: values.verbose === true,
  }
  const result = verify(options)
  if ('error' in result) { process.stderr.write(`verify-action-pins: ${result.error}\n`); return 2 }
  const { refusals, pins, files } = result
  const files_ = `${files} workflow file${files === 1 ? '' : 's'}`
  if (options.json) process.stdout.write(`${JSON.stringify({ pins: pins.length, refusals }, null, 2)}\n`)
  else if (refusals.length === 0) process.stdout.write(`verify-action-pins: ${pins.length} pinned action${pins.length === 1 ? '' : 's'} verified in ${files_}\n`)
  else {
    for (const refusal of refusals) process.stderr.write(`::error file=${refusal.workflow},line=${refusal.line}::${describe(refusal)}\n`)
    process.stderr.write(`verify-action-pins: ${refusals.length} refused pin${refusals.length === 1 ? '' : 's'} in ${files_}\n`)
  }
  return refusals.length === 0 ? 0 : 1
}

/** Read, resolve and check every workflow under the workflows directory. */
export function verify(options: Options): { pins: ActionUse[]; refusals: Refusal[]; files: number } | { error: string } {
  const policy = readPolicy(options)
  if ('error' in policy) return policy
  const files = workflowFiles(options.workflows)
  if ('error' in files) return files
  const uses: ActionUse[] = []
  for (const file of files.files) uses.push(...scanWorkflow(relative(options.root, file).split(sep).join('/'), readFileSync(file, 'utf8')))
  if (uses.length === 0) return { error: `no uses: step found under ${relative(options.root, options.workflows)}: the guard reads nothing rather than passing silence` }
  const facts = new FactsReader(options).read(uses)
  return { pins: uses, refusals: uses.flatMap(use => checkPin(use, policy.policy, facts)), files: files.files.length }
}

function readPolicy(options: Options): { policy: PinPolicy } | { error: string } {
  if (!existsSync(options.policy)) {
    // A clone without the pin file is read strictly: every pin must resolve, and none is trusted as a recorded release.
    process.stderr.write(`verify-action-pins: ${relative(options.root, options.policy)} is absent; the pins are verified strictly until it records them\n`)
    return { policy: STRICT_POLICY }
  }
  return parsePolicy(readFileSync(options.policy, 'utf8'))
}

/** Every `.yml` and `.yaml` file under the workflows directory, path-sorted so two runs read the same files in the same order. */
export function workflowFiles(directory: string): { files: string[] } | { error: string } {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) return { error: `${directory} is not a directory` }
  const files = readdirSync(directory, { recursive: true })
    .map(entry => join(directory, String(entry)))
    .filter(file => /\.ya?ml$/.test(file) && statSync(file).isFile())
    .sort((left, right) => left.localeCompare(right))
  return files.length === 0 ? { error: `no workflow under ${directory}` } : { files }
}

/** A cached answer younger than its TTL, or `undefined`. A malformed entry is a miss. */
function readCache<T>(path: string, ttl: number): T | undefined {
  if (!existsSync(path)) return undefined
  try {
    const entry = JSON.parse(readFileSync(path, 'utf8')) as { at: string; value: T }
    const age = Date.now() - Date.parse(entry.at)
    return Number.isFinite(age) && age <= ttl ? entry.value : undefined
  } catch { return undefined }
}

/**
 * The repository facts `checkPin` needs, read from the cache first and then from `git` and `gh`. A read that fails for a
 * reason the network is responsible for is recorded as unknown, never as absent: the guard refuses either way, but the
 * message has to say which it was.
 */
export class FactsReader {
  private readonly commits = new Map<string, CommitFacts>()
  private readonly tags = new Map<string, CommitFacts & { tags: readonly string[] }>()
  private readonly retired = new Map<string, string[]>()
  private readonly runs = new Map<string, { conclusion: 'success' | 'failure' | null; headSha: string | null }>()
  private readonly tagLists = new Map<string, Map<string, string>>()

  private readonly options: Options

  constructor(options: Options) { this.options = options }

  read(uses: readonly ActionUse[]): ActionFacts {
    for (const action of [...new Set(uses.map(use => use.action).filter(Boolean))]) {
      const tags = this.repositoryTags(action)
      if (tags !== null) this.tagLists.set(action, tags)
      for (const sha of [...new Set(uses.filter(use => use.action === action && /^[0-9a-f]{40}$/.test(use.ref)).map(use => use.ref))]) {
        this.commit(action, sha)
      }
      const pinned = uses.find(use => use.action === action && /^[0-9a-f]{40}$/.test(use.ref))
      if (pinned !== undefined) this.retiredAt(action, pinned.ref)
    }
    for (const workflow of [...new Set(uses.map(use => use.workflow))]) this.run(workflow)
    return { commits: this.commits, tags: this.tags, retired: this.retired, runs: this.runs }
  }

  /** The tags of a repository, `name` → what each points at, or `null` when they could not be read. */
  private repositoryTags(action: string): Map<string, string> | null {
    const known = this.tagLists.get(action)
    if (known !== undefined) return known
    const local = readOnlyCheckout(this.options, action)
    if (local !== null) return local
    // A repository's tag list changes rarely and answers for every pin of that repository, so one entry serves the run.
    const path = this.cachePath(`tags/${action}`)
    const cached = readCache<Record<string, string>>(path, TTL.tags)
    if (cached !== undefined) return new Map(Object.entries(cached))
    if (this.options.offline) { this.note(`offline: the tags of ${action} are not in the cache`); return null }
    const listed = lsRemote(action)
    if (listed === null) { this.note(`git ls-remote could not read the tags of ${action}`); return null }
    this.store(path, Object.fromEntries(listed))
    return listed
  }

  /**
   * Whether the SHA is a commit of the action's repository, and the tags that commit carries. The commit answer is cached for
   * a week; the tags a cached answer names are only trusted when this run listed them, because a tag can move between runs.
   */
  private commit(action: string, sha: string): void {
    const key = `${action}@${sha}`
    const path = this.cachePath(`commit/${key}`)
    const listed = this.tagLists.get(action) ?? null
    const cached = readCache<CommitFacts>(path, TTL.commits)
    const fact = cached ?? this.readCommit(action, sha, listed)
    this.commits.set(key, { exists: fact.exists, unknown: fact.unknown, detail: fact.detail })
    if (cached === undefined) this.store(path, fact)
    if (listed !== null) this.tags.set(key, { exists: fact.exists, unknown: fact.unknown, detail: fact.detail, tags: [...listed].filter(([, commit]) => commit === sha).map(([name]) => name) })
    else if (cached === undefined) this.tags.set(key, { exists: fact.exists, unknown: true, detail: 'the tags of the repository could not be read', tags: [] })
  }

  private readCommit(action: string, sha: string, tags: Map<string, string> | null): CommitFacts {
    // A commit with a tag on it is a commit of that repository, and the tag list costs nothing more.
    if (tags !== null && [...tags.values()].includes(sha)) return { exists: true, unknown: false }
    if (this.options.offline) return { exists: false, unknown: true, detail: 'offline and not in the cache' }
    const answer = gh(['api', `repos/${action}/git/commits/${sha}`])
    if (answer.ok) return { exists: true, unknown: false }
    if (answer.status === 404 || answer.status === 422) return { exists: false, unknown: false }
    return { exists: false, unknown: true, detail: answer.failure }
  }

  /** The versions the action retracted, read from its `action.yml` at the commit the workflow pins. */
  private retiredAt(action: string, sha: string): void {
    const path = this.cachePath(`retired/${action}@${sha}`)
    const cached = readCache<string[]>(path, TTL.retired)
    if (cached !== undefined) { this.retired.set(action, cached); return }
    if (this.options.offline) return
    const retired = readRetired(action, sha)
    if (retired === null) return
    this.retired.set(action, retired)
    this.store(path, retired)
  }

  /** The latest run of a workflow: whether it was green, and the commit it ran from. */
  private run(workflow: string): void {
    const path = this.cachePath(`run/${workflow}`)
    const cached = readCache<{ conclusion: 'success' | 'failure' | null; headSha: string | null }>(path, TTL.runs)
    if (cached !== undefined) { this.runs.set(workflow, cached); return }
    if (this.options.offline) return
    const repository = this.repository()
    if (repository === null) return
    const answer = readRun(repository, workflow)
    if (answer === null) return
    this.runs.set(workflow, answer)
    this.store(path, answer)
  }

  /** The repository this checkout belongs to: `GITHUB_REPOSITORY`, else the `origin` remote. */
  private repository(): string | null {
    const declared = process.env.GITHUB_REPOSITORY
    if (declared !== undefined && /^[\w.-]+\/[\w.-]+$/.test(declared)) return declared
    const remote = runCommand(tool('git'), ['config', '--get', 'remote.origin.url'], this.options.root)
    if (!remote.ok) return null
    const match = /github\.com[:/]+([\w.-]+\/[\w.-]+?)(?:\.git)?\s*$/.exec(remote.stdout)
    return match === null ? null : match[1] ?? null
  }

  private cachePath(key: string): string {
    return join(this.options.cache, `${createHash('sha256').update(key).digest('hex')}.json`)
  }

  private store(key: string, value: unknown): void {
    try {
      mkdirSync(dirname(key), { recursive: true })
      writeFileSync(key, `${JSON.stringify({ at: new Date().toISOString(), value })}\n`)
    } catch (error) { this.note(`could not cache ${relative(this.options.root, key)}: ${error instanceof Error ? error.message : String(error)}`) }
  }

  private note(text: string): void {
    if (this.options.verbose) process.stderr.write(`verify-action-pins: ${text}\n`)
  }
}

/**
 * The command a fact reader runs. `DSH_ACTION_PINS_GIT` and `DSH_ACTION_PINS_GH` name one instead: `git`, `gh`, or a command
 * with arguments, split on spaces — a Worker that wraps `gh` behind a grant broker names its wrapper here.
 */
function tool(name: 'git' | 'gh'): string {
  return process.env[name === 'git' ? 'DSH_ACTION_PINS_GIT' : 'DSH_ACTION_PINS_GH'] ?? name
}

/** One command, run without a prompt; a failure carries the HTTP status `gh` named, if any, and never its exit status. */
function runCommand(command: string, args: readonly string[], cwd?: string): { ok: boolean; status: number | null; stdout: string; failure: string } {
  const argv = [...command.split(' ').filter(part => part !== ''), ...args]
  try {
    const stdout = execFileSync(argv[0] ?? command, argv.slice(1), {
      cwd, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' },
    })
    return { ok: true, status: 200, stdout, failure: '' }
  } catch (error) {
    const failure = error as { stderr?: string | Buffer; message?: string }
    const text = `${String(failure.stderr ?? '')}\n${failure.message ?? ''}`.trim()
    const reported = /\bHTTP (\d{3})\b/.exec(text)?.[1]
    const detail = reported === undefined ? (text.split('\n').find(line => line !== '') ?? `${command} failed`) : `the GitHub API answered ${reported}`
    return { ok: false, status: reported === undefined ? null : Number(reported), stdout: '', failure: detail }
  }
}

/** `gh` with its prompt disabled. */
function gh(args: readonly string[]): { ok: boolean; status: number | null; stdout: string; failure: string } {
  return runCommand(tool('gh'), args)
}

/** `git ls-remote --tags https://github.com/<action>`: the tags a repository publishes, `name` → the commit it points at. */
export function lsRemote(action: string): Map<string, string> | null {
  const output = runCommand(tool('git'), ['ls-remote', '--tags', `https://github.com/${action}.git`])
  if (!output.ok) return null
  const tags = new Map<string, { sha: string; peeled: string | null }>()
  for (const line of output.stdout.split('\n')) {
    const [sha, name] = line.split('\t')
    if (sha === undefined || name === undefined) continue
    const peeled = /^refs\/tags\/(.+)\^\{\}$/.exec(name)
    if (peeled !== null) { const tag = tags.get(peeled[1] ?? ''); if (tag !== undefined) tag.peeled = sha }
    else if (name.startsWith('refs/tags/')) tags.set(name.slice('refs/tags/'.length), { sha, peeled: null })
  }
  return new Map([...tags].map(([name, tag]) => [name, tag.peeled ?? tag.sha]))
}

/**
 * A `./.gh-actions/<owner>/<repo>.git` mirror — `GH_ACTIONS_MIRROR` or `./.gh-actions` — is what a runner on a machine that
 * cannot reach github.com keeps its checkouts in. Reading it is reading the remote, so a mirror that holds the repository
 * answers for it; a mirror that does not hold it answers nothing.
 */
export function readOnlyCheckout(options: Options, action: string): Map<string, string> | null {
  const base = process.env.GH_ACTIONS_MIRROR ?? resolve(options.root, '.gh-actions')
  const directory = join(base, ...`${action}.git`.split('/'))
  if (!existsSync(join(directory, '.git'))) return null
  const tags = new Map<string, string>()
  const packed = join(directory, '.git', 'packed-refs')
  if (existsSync(packed)) {
    for (const line of readFileSync(packed, 'utf8').split('\n')) {
      const match = /^([0-9a-f]{40}) refs\/tags\/(.+?)(\^\{\})?$/.exec(line)
      if (match !== null && match[3] === undefined) tags.set(match[2] ?? '', match[1] ?? '')
    }
  }
  const loose = join(directory, '.git', 'refs', 'tags')
  if (existsSync(loose)) {
    for (const entry of readdirSync(loose, { recursive: true }).map(item => join(loose, String(item)))) {
      if (statSync(entry).isFile()) tags.set(relative(loose, entry).split(sep).join('/'), readFileSync(entry, 'utf8').trim())
    }
  }
  return tags.size === 0 ? null : tags
}

/** The versions an action's `action.yml` at a commit lists as retracted: a top-level `retired:` list. `null` if unreadable. */
export function readRetired(action: string, sha: string): string[] | null {
  const answer = gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/${action}/contents/action.yml?ref=${sha}`])
  if (!answer.ok) return answer.status === 404 ? [] : null
  const block = /^retired:\s*\n((?:[ \t]+-\s+.*\n?)+)/m.exec(answer.stdout)
  if (block === null) return []
  return [...(block[1] ?? '').matchAll(/^[ \t]+-\s+['"]?(v?\d[^'"\s]*?)['"]?\s*$/gm)].map(match => match[1] ?? '')
}

/** The latest run of one workflow: `gh api repos/<repository>/actions/workflows/<file>/runs?per_page=1`. */
export function readRun(repository: string, workflow: string): { conclusion: 'success' | 'failure' | null; headSha: string | null } | null {
  const answer = gh(['api', `repos/${repository}/actions/workflows/${encodeURIComponent(workflow.split('/').pop() ?? workflow)}/runs?per_page=1`])
  if (!answer.ok) return null
  try {
    const run = (JSON.parse(answer.stdout) as { workflow_runs?: { conclusion?: string | null; head_sha?: string }[] }).workflow_runs?.[0]
    if (run === undefined) return { conclusion: null, headSha: null }
    const conclusion = run.conclusion === 'success' || run.conclusion === 'failure' ? run.conclusion : null
    return { conclusion, headSha: typeof run.head_sha === 'string' ? run.head_sha : null }
  } catch { return null }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
