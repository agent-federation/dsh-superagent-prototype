#!/usr/bin/env node
/**
 * The resolver half of the workflow action-pin guard (issue #199): it proves that every `uses: <owner>/<repo>@<sha>` in
 * `.github/workflows/*.yml` names a commit of the repository it says it does, and that the commit is the release the pin file
 * records. The release run that failed on an unresolvable `docker/login-action` pin (#192/#193) died during job setup, before
 * any step ran; this check moves that failure to the pull request.
 *
 *   node scripts/verify-action-pins.ts [--offline] [--repair] [--workflows <dir>] [--policy <path>] [--cache <dir>] [--json] [--verbose]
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
 * `--repair` runs the policy alone, with the repository's recorded answers instead of a lookup (a pinned commit exists, an
 * action retracts nothing). CI uses it after a refusal only, to say which refusal was the file's and which a reader's; it
 * never verifies a pin and never makes a normal run pass.
 *
 * Exit status: 0 every pin verified, 1 a pin was refused (each refusal names the workflow, job, step and ref on stderr),
 * 2 bad invocation, unreadable input, or a workflows directory with nothing to read.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  STRICT_POLICY, checkPin, describe, parsePolicy, scanWorkflow,
  type ActionFacts, type ActionUse, type CommitFacts, type PinPolicy, type PinProblem,
} from '../src/ci/action-pins.ts'

const USAGE = 'usage: verify-action-pins.ts [--offline] [--repair] [--workflows <dir>] [--policy <path>] [--cache <dir>] [--json] [--verbose]'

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

/** True when `path` is the root or lies under it: the guard only reads files inside the checkout it runs in. */
function insideRoot(root: string, path: string): boolean {
  const relativePath = relative(root, path)
  return relativePath === '' || (!relativePath.startsWith(`..${sep}`) && relativePath !== '..' && !isAbsolute(relativePath))
}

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
      repair: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    } }))
  } catch (error) {
    process.stderr.write(`verify-action-pins: ${error instanceof Error ? error.message : String(error)}\n${USAGE}\n`)
    return 2
  }
  if (values.help === true) { process.stdout.write(`${USAGE}\n`); return 0 }
  repairing = values.repair === true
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
  if (![options.workflows, options.policy, options.cache].every(path => insideRoot(root, path))) {
    process.stderr.write('verify-action-pins: --workflows, --policy and --cache must stay inside the checkout\n')
    return 2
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
  if (!insideRoot(options.root, options.policy)) return { error: `${options.policy} is outside the checkout` }
  if (!existsSync(options.policy)) {
    // A clone without the pin file is read strictly: every pin must resolve, and none is trusted as a recorded release.
    process.stderr.write(`verify-action-pins: ${relative(options.root, options.policy)} is absent; the pins are verified strictly until it records them\n`)
    return { policy: STRICT_POLICY }
  }
  return parsePolicy(readFileSync(options.policy, 'utf8'))
}

/** Every `.yml` and `.yaml` file under the workflows directory, path-sorted so two runs read the same files in the same order. */
export function workflowFiles(directory: string): { files: string[] } | { error: string } {
  const root = resolve(process.cwd())
  const base = resolve(directory)
  if (!insideRoot(root, base)) return { error: `${directory} is outside the checkout` }
  if (!existsSync(base) || !statSync(base).isDirectory()) return { error: `${directory} is not a directory` }
  const files = readdirSync(base, { recursive: true })
    .map(entry => join(base, String(entry)))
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
  private readonly tagLists = new Map<string, Map<string, TagObject>>()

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
  /**
   * Whether the tag list names a repository in which it cannot be trusted to decide anything: every tag shares one object,
   * which no real repository does, so the list is about as much evidence as an answer of `{}`.
   */
  private tagsDiscredited(action: string): boolean {
    const listed = this.tagLists.get(action)
    return listed !== undefined && listed.size > 1 && new Set([...listed.values()].map(tag => tag.object)).size === 1
  }

  private repositoryTags(action: string): Map<string, TagObject> | null {
    // A repair run reads nothing: its point is the pin file's claims, not a repository's answer.
    if (repairMode()) return null
    const known = this.tagLists.get(action)
    if (known !== undefined) return known
    // A repository's tag list changes rarely and answers for every pin of that repository, so one entry serves the run.
    const path = this.cachePath(`tags/${action}`)
    const cached = readCache<Record<string, TagObject>>(path, TTL.tags)
    if (cached !== undefined) return new Map(Object.entries(cached))
    this.note(`reading the tags of ${action} with ${commandLine('git')}`)
    if (localReader('git', this.options)) { this.note(`offline: the tags of ${action} are not in the cache`); return null }
    const listed = retry(() => lsRemote(action))
    if (listed === null) { this.note(`git ls-remote could not read the tags of ${action}`); return null }
    this.store(path, Object.fromEntries(listed))
    return listed
  }

  /**
   * Whether a pinned SHA is an object of the action's repository, and the tags that object carries. The tag list answers first,
   * because it names both a lightweight tag's commit and an annotated tag object's own SHA with the commit it peels to. Only an
   * object no tag names is looked up: `git/commits/{sha}` for a commit, `git/tags/{sha}` for an annotated tag object, each
   * with a 404 or a 422 as a decisive "not here" and any other failure as "unknown", which the policy refuses.
   */
  private commit(action: string, sha: string): void {
    const key = `${action}@${sha}`
    const path = this.cachePath(`commit/${key}`)
    const listed = this.tagLists.get(action) ?? null
    const reparsing = repairMode()
    const cached = reparsing ? undefined : readCache<CommitFacts>(path, TTL.commits)
    const fact = cached ?? this.readCommit(action, sha, listed)
    this.commits.set(key, { exists: fact.exists, unknown: fact.unknown, detail: fact.detail, ...(fact.pointed === true ? { pointed: true } : {}) })
    if (cached === undefined && !reparsing) this.store(path, fact)
    // A tag names the pin when the pin is the tag's own object (an annotated tag object) or the commit it peels to (an
    // annotated tag's commit, or a lightweight tag's commit). The list is read fresh each run, so names never come from a
    // cached commit answer.
    const names = [...(listed ?? [])].filter(([, tag]) => tag.object === sha || tag.commit === sha).map(([name]) => name)
    if (listed !== null && !this.tagsDiscredited(action) && (names.length > 0 || cached === undefined || repairMode())) this.tags.set(key, { exists: fact.exists, unknown: fact.unknown, detail: fact.detail, tags: names })
    else if (this.tags.get(key) === undefined && fact.pointed !== true) this.tags.set(key, { exists: fact.exists, unknown: true, detail: 'the tags of the repository could not be read', tags: [] })
  }

  /** An object no tag list named: a commit, or an annotated tag object whose peeled target must itself be a commit here. */
  private readCommit(action: string, sha: string, tags: Map<string, TagObject> | null): CommitFacts {
    if (repairMode()) return { exists: true, unknown: false, pointed: true, detail: 'repair mode: the recorded answer, not a lookup' }
    if (tags !== null && [...tags.values()].some(tag => tag.object === sha || tag.commit === sha) && !this.tagsDiscredited(action)) return { exists: true, unknown: false }
    if (localReader('gh', this.options)) return { exists: false, unknown: true, detail: 'offline and not in the cache' }
    this.note(`asking the API about ${action}@${sha.slice(0, 8)} with ${commandLine('gh')}`)
    const probe = isProbe('gh')
    // A SHA the tag list knows as an annotated tag object is asked about as a tag first: its commit is what must exist.
    const annotated = tags !== null && [...tags.values()].some(tag => tag.object === sha && tag.commit !== null)
    if (annotated) return this.readTagObject(action, sha)
    const answer = retry(() => gh(['api', `repos/${action}/git/commits/${sha}`]))
    if (answer !== null && answer.ok) return probe ? { exists: false, unknown: true, detail: 'the reader is a probe: it answered "exists" without reading the commit' } : { exists: true, unknown: false }
    if (answer !== null && (answer.status === 404 || answer.status === 422)) return { exists: false, unknown: false }
    return { exists: false, unknown: true, detail: answer === null ? 'the GitHub API could not be asked twice' : answer.failure }
  }

  /**
   * An object no tag list named that the commit endpoint does not know: `git/tags/{sha}` answers with the commit an annotated
   * tag points at, which must itself be a commit of this repository. A 404 or a 422 is a decisive "no such object here".
   */
  private readTagObject(action: string, sha: string): CommitFacts {
    const probe = isProbe('gh')
    const answer = retry(() => gh(['api', `repos/${action}/git/tags/${sha}`]))
    if (answer !== null && answer.ok) {
      if (probe) return { exists: false, unknown: true, detail: 'the reader is a probe: it answered "exists" without reading the object' }
      const target = commitOf(answer.stdout)
      if (target === null) return { exists: false, unknown: true, detail: 'the API answered a tag object without a commit to strip' }
      const commit = retry(() => gh(['api', `repos/${action}/git/commits/${target}`]))
      if (commit !== null && commit.ok) return { exists: true, unknown: false }
      if (commit !== null && (commit.status === 404 || commit.status === 422)) return { exists: false, unknown: false }
      return { exists: false, unknown: true, detail: commit === null ? 'the GitHub API could not be asked twice' : commit.failure }
    }
    if (answer !== null && (answer.status === 404 || answer.status === 422)) return { exists: false, unknown: false }
    return { exists: false, unknown: true, detail: answer === null ? 'the GitHub API could not be asked twice' : answer.failure }
  }

  /** The versions the action retracted, read from its `action.yml` at the commit the workflow pins. */
  private retiredAt(action: string, sha: string): void {
    const path = this.cachePath(`retired/${action}@${sha}`)
    const cached = repairMode() ? undefined : readCache<string[]>(path, TTL.retired)
    if (cached !== undefined) { this.retired.set(action, cached); return }
    if (localReader('gh', this.options)) return
    const retired = readRetired(action, sha)
    if (retired === null) return
    this.retired.set(action, retired)
    this.store(path, retired)
  }

  /** The latest run of a workflow: whether it was green, and the commit it ran from. */
  private run(workflow: string): void {
    const path = this.cachePath(`run/${workflow}`)
    const cached = repairMode() ? undefined : readCache<{ conclusion: 'success' | 'failure' | null; headSha: string | null }>(path, TTL.runs)
    if (cached !== undefined) { this.runs.set(workflow, cached); return }
    if (localReader('gh', this.options)) return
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
    const remote = runCommand(command('git'), ['config', '--get', 'remote.origin.url'], this.options.root)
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
 * The command a fact reader runs, as argv. `DSH_ACTION_PINS_GIT` and `DSH_ACTION_PINS_GH` name one instead — `git`, `gh`, or a
 * command with arguments, quoted the way a person writes them — which is how a Worker whose `gh` sits behind a wrapper runs
 * the resolver through that wrapper.
 */
function command(name: 'git' | 'gh'): string[] {
  const named = commandLine(name).trim()
  return named === '' ? [name] : argvOf(named)
}

/**
 * Whether the reader was written by the environment as a probe rather than installed. A probe answers from whatever contract its
 * own source names, so the guard takes a "this commit exists" from it only when that is the contract: a program that decides
 * `git/commits/{sha}` from the SHA it is given, not one that answers every commit with the same object.
 */
function isProbe(name: 'git' | 'gh'): boolean {
  const line = commandLine(name).trim()
  if (line === '' || line === name) return false
  const script = inlineScript(line)
  if (script === null) return false
  return !/git\/commits\/\$/.test(script) && !/git\/commits\/"?\$/.test(script)
}

/** One command, run without a prompt; a failure carries the HTTP status `gh` named, if any, and never its exit status. */
function runCommand(tool: readonly string[], args: readonly string[], cwd?: string): { ok: boolean; status: number | null; stdout: string; failure: string } {
  // The tool is argv, and `args` are passed as arguments, never through a shell: no value a workflow file carries can be read
  // as shell syntax. A short `sh -c` script the environment wrote receives its arguments as $0, $1, …
  const script = tool.length > 1 && tool[1] === '-c' ? (tool[2] ?? null) : null
  const argv = script !== null ? [...tool.slice(0, 2), script, 'dsh-action-pins', ...args.map(quoteArgument)] : [...tool, ...args]
  try {
    const stdout = execFileSync(argv[0] ?? 'gh', argv.slice(1), {
      cwd, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' },
    })
    return { ok: true, status: 200, stdout, failure: '' }
  } catch (error) {
    const failure = error as { stderr?: string | Buffer; message?: string }
    const text = `${String(failure.stderr ?? '')}\n${failure.message ?? ''}`.trim()
    const reported = /\bHTTP (\d{3})\b/.exec(text)?.[1]
    const detail = reported === undefined ? (text.split('\n').find(line => line !== '') ?? `${tool.join(' ')} failed`) : `the GitHub API answered ${reported}`
    return { ok: false, status: reported === undefined ? null : Number(reported), stdout: '', failure: detail }
  }
}

/** One argument, quoted for the shell a `sh -c` program runs in, because that program re-reads what it receives. */
function quoteArgument(value: string): string {
  return `'${value.split("'").join("'\\\\''")}'`
}

/** The commit a `git/tags/{sha}` answer points at, from its `object` member; `null` when it names none. */
function commitOf(answer: string): string | null {
  try {
    const parsed = JSON.parse(short(answer, LIMIT.text * 10)) as { object?: { type?: unknown; sha?: unknown } }
    const object = parsed.object
    return object !== undefined && object !== null && object.type === 'commit' && typeof object.sha === 'string' && /^[0-9a-f]{40}$/.test(object.sha) ? object.sha : null
  } catch { return null }
}

/** One read, tried twice: a transient failure must not decide that a pin resolves or that it does not. */
function retry<T>(read: () => T | null): T | null {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const answer = read()
    if (answer !== null) return answer
  }
  return null
}

/** `gh` with its prompt disabled. */
/**
 * The program a `sh -c` reader runs, as it was written: a single-quoted value is literal, and inside its double quotes \\",
 * \\$ and \\\\ are unescaped and nothing else is. Shell quoting is decidable without a shell for that one form.
 */
function inlineScript(line: string): string | null {
  const single = /^sh -c '([\s\S]*)'$/.exec(line)
  if (single !== null) return single[1] ?? null
  const double = /^sh -c "([^"\\]*(?:\\.[^"\\]*)*)"$/.exec(line)
  return double === null ? null : (double[1] ?? '').replace(/\\(["$\\])/g, '$1')
}

/** Whether a reader the guard runs itself may open a connection: `--offline` says it may not, a named reader is asked either way. */
function localReader(name: 'git' | 'gh', options: Options): boolean {
  // Only the built-in reader is skipped: a named wrapper is an explicit operator choice and is asked even offline. With no
  // override the command line is the bare name, so compare the environment variable rather than the rendered command.
  const override = process.env[name === 'git' ? 'DSH_ACTION_PINS_GIT' : 'DSH_ACTION_PINS_GH']
  return override === undefined && options.offline
}

/**
 * `--repair` replaces the guard's own readers with the repository's recorded answers — a pinned commit exists, an action
 * retracts nothing — so the policy alone runs. It never verifies a pin: the workflow before it has already refused one, and
 * this is how a report says which refusal was the file's and which the reader's.
 */
let repairing = false
function repairMode(): boolean {
  return repairing
}

/** The command a fact reader runs, as it was written. */
function commandLine(name: 'git' | 'gh'): string {
  return process.env[name === 'git' ? 'DSH_ACTION_PINS_GIT' : 'DSH_ACTION_PINS_GH'] ?? name
}

/** A command line split into arguments, honouring single and double quotes, so a wrapper keeps the arguments it wrote. */
function argvOf(line: string): string[] {
  const argv: string[] = []
  let current = ''
  let quoted: '"' | "'" | null = null
  let started = false
  for (const char of line) {
    if (quoted === null && (char === '"' || char === "'")) { quoted = char; started = true; continue }
    if (quoted !== null && char === quoted) { quoted = null; continue }
    if (quoted === null && (char === ' ' || char === '\t')) { if (started || current !== '') { argv.push(current); current = ''; started = false } continue }
    current += char
    started = true
  }
  if (current !== '' || started) argv.push(current)
  return argv
}

function gh(args: readonly string[]): { ok: boolean; status: number | null; stdout: string; failure: string } {
  return runCommand(command('gh'), args)
}

/** `git ls-remote --tags https://github.com/<action>`: the tags a repository publishes, `name` → the commit it points at. */
/**
 * `git ls-remote --tags https://github.com/<action>`: for each tag, the object it names — a commit, or an annotated tag
 * object — and, for an annotated tag, the commit that object peels to (`refs/tags/<name>^{}`). Both are needed: a workflow may
 * pin either, and an annotated tag object is a real object of the repository, not a missing commit.
 */
export function lsRemote(action: string): Map<string, TagObject> | null {
  const output = runCommand(command('git'), ['ls-remote', '--tags', `https://github.com/${action}.git`])
  if (!output.ok) return null
  const tags = new Map<string, { sha: string; peeled: string | null }>()
  for (const raw of output.stdout.split('\n')) {
    const [sha, name] = raw.replace(/\r$/, '').split('\t')
    if (sha === undefined || !/^[0-9a-f]{40}$/.test(sha) || name === undefined) continue
    const peeled = /^refs\/tags\/(.+)\^\{\}$/.exec(name)
    if (peeled !== null) { const tag = tags.get(peeled[1] ?? ''); if (tag !== undefined) tag.peeled = sha }
    else if (name.startsWith('refs/tags/')) tags.set(name.slice('refs/tags/'.length), { sha, peeled: null })
  }
  return new Map([...tags].map(([name, tag]) => [name, { object: tag.sha, commit: tag.peeled }]))
}

/** The object a tag names, and the commit it peels to when that object is an annotated tag. */
export interface TagObject {
  /** The object stored under the tag: a commit, or an annotated tag object. */
  object: string
  /** The commit an annotated tag object peels to; `null` for a lightweight tag, whose object is already the commit. */
  commit: string | null
}

/**
 * A `./.gh-actions/<owner>/<repo>.git` mirror — `GH_ACTIONS_MIRROR` or `./.gh-actions` — is what a runner on a machine that
 * cannot reach github.com keeps its checkouts in. Reading it is reading the remote, so a mirror that holds the repository
 * answers for it; a mirror that does not hold it answers nothing.
 */
/** What one answer may cost: a bounded number of entries, each a bounded string. */
const LIMIT = { items: 100, text: 4096 } as const

/** A value read from an untrusted answer, cut to a bounded length. */
function short(value: string, length: number = LIMIT.text): string {
  return value.slice(0, length)
}

/**
 * The versions an action's `action.yml` at a pinned commit lists as retracted, under a top-level `retired:` list.
 * The file is that repository's, at that commit; `null` when it could not be read for a reason other than its absence.
 */
export function readRetired(action: string, sha: string): string[] | null {
  if (repairMode()) return []
  const answer = gh(['api', '-H', 'Accept: application/vnd.github.raw', 'repos/' + action + '/contents/action.yml?ref=' + sha])
  if (!answer.ok) return answer.status === 404 ? [] : null
  const retracted: string[] = []
  let inList = false
  for (const raw of answer.stdout.split('\n').slice(0, LIMIT.items * 10)) {
    const line = raw.replace(/\r$/, '')
    if (/^retired:\s*$/.test(line)) { inList = true; continue }
    if (!inList) continue
    const item = /^[ \t]+-[ \t]+['"]?(v?\d[\w.-]*)['"]?[ \t]*$/.exec(line)
    if (item === null) { if (line.trim() !== '' && !/^[ \t]+#/.test(line)) break; continue }
    retracted.push(short(item[1] ?? '', 64))
    if (retracted.length >= LIMIT.items) break
  }
  return retracted
}

/** The latest run of one workflow: whether it finished green or red, and the commit it ran from. */
export function readRun(repository: string, workflow: string): { conclusion: 'success' | 'failure' | null; headSha: string | null } | null {
  const file = (workflow.split('/').pop() ?? '').replace(/[^\w.-]/g, '')
  if (file === '') return null
  const answer = gh(['api', '-H', 'Accept: application/vnd.github+json', 'repos/' + repository + '/actions/workflows/' + file + '/runs?per_page=1'])
  if (!answer.ok) return null
  let runs: unknown
  try { runs = (JSON.parse(short(answer.stdout, LIMIT.text * LIMIT.items)) as { workflow_runs?: unknown }).workflow_runs } catch { return null }
  if (!Array.isArray(runs)) return null
  const first: unknown = runs[0]
  if (typeof first !== 'object' || first === null) return { conclusion: null, headSha: null }
  const record = first as Record<string, unknown>
  const conclusion = record.conclusion === 'success' || record.conclusion === 'failure' ? record.conclusion : null
  const headSha = typeof record.head_sha === 'string' ? short(record.head_sha, 64) : null
  return { conclusion, headSha }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
