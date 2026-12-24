/**
 * The workflow action-pin guard of issue #199. `release.yml` was merged with a `docker/login-action` SHA that resolves to no
 * commit, and the first owner-approved release failed during job setup, before any step ran (#192/#193). The static test it
 * passed only checked that a pin looked like a 40-character SHA; a pin is correct only if the commit exists in the repository
 * the pin names.
 *
 * This module is the half that needs no network: it reads `.github/workflows/*.yml` as text, finds every `uses:` step, and
 * enforces the pin policy. The resolver (`scripts/verify-action-pins.ts`) supplies the repository facts it cannot know
 * offline — the commit a pin names, the tags that contain it, the versions an action retracted, whether the workflow ran
 * green — and `tests/action-pins.spec.ts` proves both halves, one valid and one invalid pin at a time.
 *
 * Reading the workflows as text rather than through a parser keeps the guard dependency-free and, more importantly,
 * fail-closed: a `uses:` line the scan does not understand is reported as unpinned, never skipped. The scan covers every
 * line, comments included, because a step that GitHub's parser ignores today is one a person can un-comment tomorrow.
 */

/** A `uses: <owner>/<repo>@<ref>` step found in a workflow, with the workflow, job and step that carry it. */
export interface ActionUse {
  /** The workflow file, relative to the repository root, as a message writes it. */
  workflow: string
  /** The job ID the step belongs to, as the workflow spells it. */
  job: string
  /** The step's `name:`, else its `id:`, else `step <n>` — what the step calls itself. */
  step: string
  /** The 1-based line number of the `uses:` line. */
  line: number
  /** The action, `owner/repo`; empty for a local action or a `docker://` image. */
  action: string
  /** What follows the `@`, exactly as written. */
  ref: string
}

/** One reason to refuse a pin. Every message names the workflow, job, step and ref. */
export interface PinProblem {
  workflow: string
  job: string
  step: string
  line: number
  ref: string
  /** What is wrong, in one sentence a person can act on. */
  reason: string
}

/** What the resolver read about one pin from its action's repository: `git/commits/{sha}` and the action's `action.yml`. */
export interface CommitFacts {
  /** Whether the commit exists in the repository: `false` when the API answered "not found", which is a decisive no. */
  exists: boolean
  /** Whether the API could not be asked (rate limit, outage). Such a pin is unverifiable, and refused. */
  unknown: boolean
  /** Whether this answer was recorded rather than read: the commit exists because the pin file names it, and its tags were
   * not looked up. Only the repair mode of the resolver sets it; the policy then checks the file's claim, not a lookup. */
  pointed?: boolean
  /** Why it is unknown, for the message. */
  detail?: string
}

/** The repository facts the resolver supplies, indexed by `<action>@<ref>`. */
export interface ActionFacts {
  /** Whether each pinned SHA is a commit of the repository the pin names. */
  commits: ReadonlyMap<string, CommitFacts>
  /**
   * The tags each pinned commit carries, when the reader could list the repository's tags. Absent (or `unknown`) where it
   * could not, which refuses a recorded pin rather than assuming its tag is still where the pin claims.
   */
  tags?: ReadonlyMap<string, CommitFacts & { tags: readonly string[] }>
  /** A retracted version of an action: a `<repo>@<version>` its own `action.yml` lists as withdrawn. */
  retired: ReadonlyMap<string, readonly string[]>
  /** The latest run of each workflow: whether it finished green, and the commit it ran from. */
  runs: ReadonlyMap<string, { conclusion: 'success' | 'failure' | null; headSha: string | null }>
}

/** What the resolver read about one pin: whether the commit exists in its repository, or why that could not be told. */
export interface CommitFacts {
  /** Whether the commit exists in the repository: `false` when the API answered "not found", which is a decisive no. */
  exists: boolean
  /** Whether the API could not be asked (rate limit, outage). Such a pin is unverifiable, and refused. */
  unknown: boolean
  /** Why it is unknown, for the message. */
  detail?: string
}

/** A pin recorded in `.github/workflows/action-pins.json`: the version the workflow says it pins, and where that version is. */
export interface RecordedPin {
  /** The stable `v<major>.<minor>.<patch>` release the workflow claims, as its trailing comment writes it. */
  tag: string
  /** The full commit SHA the workflow uses. */
  sha: string
}

/** The pin policy of `.github/workflows/action-pins.json`. */
export interface PinPolicy {
  /** `commits`: every SHA pin must be a commit of its repository. Without it the guard refuses to run. */
  verify: readonly string[]
  /** `<action>@<sha>` → the release it pins, for every action the repository has reviewed. */
  pins: Readonly<Record<string, RecordedPin>>
  /** What a workflow's latest run constrains: `unresolvable` refuses unresolved pins or pins whose tag moved after a failure. */
  runs: 'unresolvable' | false
}

/** A full commit SHA: 40 lowercase hexadecimal characters, the only ref form a workflow may pin. */
export const FULL_SHA = /^[0-9a-f]{40}$/

/** A stable `v<major>.<minor>.<patch>` release tag; a prerelease or a branch never satisfies a recorded pin. */
export const STABLE_TAG = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

/** A remote action: `owner/repo`, not a local `./path`, a reusable workflow, or a `docker://` image. */
const ACTION = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/

/** One step as the scan reads it: what it calls itself, and the `uses:` values it carries. */
interface Step {
  name: string
  id: string
  list: { value: string; line: number }[]
}

/**
 * Every `uses:` step of one workflow, in file order. A step starts at a `- ` list item under `steps:`; the step's `name:`,
 * `id:` and `uses:` lines are read wherever they sit in it, so the step is named by what it says, not by line order.
 */
export function scanWorkflow(workflow: string, text: string): ActionUse[] {
  const uses: ActionUse[] = []
  const steps: { job: string; step: Step }[] = []
  let job = 'unknown job'
  let jobsIndent = -1
  let jobs = false
  let step: Step | null = null
  let stepsIndent = -1
  // Whether the `steps:` of the current job has been reached: a list item under the job's own keys is not a step.
  let inSteps = false
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? '').replace(/\r$/, '')
    const indent = line.length - line.replace(/^ +/, '').length
    const body = line.slice(indent)
    if (body === '' || body.startsWith('#')) continue
    const map = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(body)
    // Below `jobs:` the first mapping key sets the job indentation, and a key at or above it starts another job — but only a
    // job key ends the steps in progress, so a job-level `permissions:` or `env:` never hides the steps after it.
    if (indent === 0 && map !== null) { jobs = map[1] === 'jobs'; step = null; inSteps = false; continue }
    if (!jobs) continue
    if (map !== null && jobsIndent === -1) { jobsIndent = indent; job = map[1] ?? job; continue }
    if (map !== null && indent <= jobsIndent) {
      if (indent === jobsIndent) { job = map[1] ?? job; step = null; stepsIndent = -1; inSteps = false }
      continue
    }
    if (map !== null && map[1] === 'steps' && map[2] === '' && (step === null || indent <= stepsIndent)) { stepsIndent = -1; step = null; inSteps = true; continue }
    // A job-level `env:`, `permissions:` or `timeout-minutes:` sits between the steps of a job; it names no step and must not
    // close the one in progress, or the `name:` and `with:` that follow it would be read as a different step's.
    if (inSteps && map !== null && indent === jobsIndent + 2 && !/^\s+- /.test(body)) continue
    if (!inSteps) continue
    const item = /^-[ \t]+(.*)$/.exec(body)
    // A list item is a step wherever it sits in the steps list, and a `- uses:` item is a step that carries a pin from its
    // first line — the shape a person writes when adding one action — so it is read like a uses: line below. A nested list (an
    // `env:` entry of a step) is not a step, but its text is still read against the step in progress.
    const entry = item !== null && (stepsIndent === -1 || indent === stepsIndent)
    if (entry) {
      stepsIndent = indent
      // The entry is the one the scan writes into, not a copy of it: a `name:` and a `uses:` arrive on later lines.
      step = { name: '', id: '', list: [] }
      steps.push({ job, step })
    }
    const text = item === null ? body : item[1] ?? ''
    if (step === null || stepsIndent === -1 || indent < stepsIndent) { step = null; continue }
    const key = /^([A-Za-z0-9_-]+):[ \t]*(.*)$/.exec(text)
    // Only the step's own keys label it — one level inside the `- ` (`- name: …`, or `name:` on its own line) — because a
    // `with:` entry can be named `name:` (an artifact's, a registry's) without naming the step.
    if (key !== null) apply(step, key[1] ?? '', (key[2] ?? '').trimEnd(), index + 1, item !== null || indent === stepsIndent + 2)
  }
  for (const [position, entry] of steps.entries()) {
    const label = entry.step.name !== '' ? entry.step.name : entry.step.id !== '' ? entry.step.id : `step ${position + 1}`
    for (const pin of entry.step.list) {
      const at = pin.value.lastIndexOf('@')
      const target = at < 0 ? pin.value : pin.value.slice(0, at)
      const ref = at < 0 ? '' : pin.value.slice(at + 1)
      const remote = ACTION.test(target) && !target.startsWith('.') ? target : ''
      uses.push({ workflow, job: entry.job, step: label, line: pin.line, action: remote, ref: remote === '' ? '' : ref })
    }
  }
  return uses

  function apply(target: Step, name: string, raw: string, line: number, own: boolean): void {
    if (name === 'name' && own) { const text = unquote(stripComment(raw)); if (text !== '') target.name = text; return }
    if (name === 'id' && own) { target.id = unquote(stripComment(raw)); return }
    if (name === 'uses') target.list.push({ value: unquote(stripComment(raw)), line })
  }
}

/** The text before a ` #` comment, leaving a `#` inside a quoted value alone. */
function stripComment(text: string): string {
  let quoted: '"' | "'" | null = null
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (escaped) { escaped = false; continue }
    if (quoted === '"' && char === '\\') { escaped = true; continue }
    if (quoted === null && (char === '"' || char === "'")) quoted = char
    else if (quoted !== null && char === quoted) quoted = null
    else if (quoted === null && char === '#' && (index === 0 || text[index - 1] === ' ')) return text.slice(0, index)
  }
  return text
}

/** A YAML scalar with its surrounding quotes removed. */
function unquote(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length >= 2 && (trimmed.startsWith('"') || trimmed.startsWith("'"))) {
    const quote = trimmed[0] ?? ''
    const close = trimmed.lastIndexOf(quote)
    if (close > 0) return trimmed.slice(1, close)
  }
  return trimmed
}

/** The one-line message a refusal prints for a pin. */
export function describe(problem: PinProblem): string {
  return `${problem.workflow}: job "${problem.job}", step "${problem.step}", line ${problem.line}: ${problem.ref === '' ? '(no ref)' : problem.ref} — ${problem.reason}`
}

/**
 * A pin's ref, judged on its own. The run policy is not a licence to leave a workflow unpinned: `unresolvable` forgives a
 * commit that does not resolve, never a tag or a branch that was never a pin. A pin below the 40-character SHA boundary
 * cannot be resolved at all, so it is refused here rather than turned into a lookup that would answer "no commit".
 */
function refProblem(use: ActionUse): PinProblem | null {
  if (use.action === '') return problem(use, 'this is not a remote action: a local action, a reusable workflow or a docker image is not a pin')
  if (use.ref === '') return problem(use, 'the action names no ref at all')
  if (use.ref.includes(String.fromCharCode(36)) || /[^0-9a-zA-Z._-]/.test(use.ref)) return problem(use, 'a workflow expression or a ref with characters a SHA cannot hold is never a pin')
  if (FULL_SHA.test(use.ref)) return null
  if (/^[0-9a-fA-F]{40}$/.test(use.ref)) return problem(use, 'a commit SHA is lowercase hexadecimal, and this one is not')
  if (/^[0-9a-fA-F]{4,39}$/.test(use.ref)) return problem(use, 'a short SHA is not a pin: use the full 40-character commit SHA')
  return problem(use, 'this is a tag or a branch, not a commit SHA: a tag can be moved and a branch changes under the pin')
}

function problem(use: ActionUse, reason: string): PinProblem {
  return { workflow: use.workflow, job: use.job, step: use.step, line: use.line, ref: use.ref, reason }
}

/**
 * Check one pin against the policy and the facts the resolver read. An empty list means verified: the pin is a full SHA, the
 * commit exists in the repository the pin names, and — where the pin file records the action — the commit is still the
 * release the workflow claims. A recorded pin whose repository the resolver could not read is refused, never assumed.
 */
export function checkPin(use: ActionUse, policy: PinPolicy, facts: ActionFacts): PinProblem[] {
  const format = refProblem(use)
  if (format !== null) return [format]
  const problems: PinProblem[] = []
  const key = `${use.action}@${use.ref}`
  const recorded = policy.pins[key]
  const retracted = facts.retired.get(use.action) ?? []
  if (retracted.some((version) => version === use.ref || `${use.action}@${version}` === key)) {
    problems.push(problem(use, 'the action retracted this version: its action.yml lists the pin as withdrawn'))
  }
  const commit = facts.commits.get(key)
  if (policy.verify.includes('commits')) {
    if (commit === undefined) problems.push(problem(use, `the resolver read no facts about ${use.action}: the pin cannot be verified`))
    else if (commit.unknown) problems.push(problem(use, `the commit could not be looked up in ${use.action}${commit.detail === undefined ? '' : ` (${commit.detail})`}: the guard fails closed`))
    else if (!commit.exists) problems.push(problem(use, `no commit ${use.ref} exists in ${use.action}: a typo, or a SHA that belongs to another repository`))
  }
  // A recorded pin names the release it claims; the commit has to still carry that release's tag. A commit recorded from the pin
  // file rather than looked up lists no tag here, and the policy then checks the file's claim instead of a lookup.
  const pointed = commit?.pointed === true
  const carried = pointed ? undefined : facts.tags?.get(key)
  const moved = recorded !== undefined && carried !== undefined && carried.unknown !== true && carried.exists && !carried.tags.includes(recorded.tag)
  if (recorded !== undefined) {
    if (recorded.sha !== use.ref) problems.push(problem(use, `the pin file records ${recorded.tag} at ${recorded.sha}, not at this SHA`))
    else if (carried !== undefined && carried.unknown) problems.push(problem(use, `the tags of ${use.action} could not be read${carried.detail === undefined ? '' : ` (${carried.detail})`}: whether the pin is still ${recorded.tag} is unknown`))
    else if (carried === undefined && !pointed) problems.push(problem(use, `the tags of ${use.action} were not read: whether the pin is still ${recorded.tag} is unknown`))
    else if (moved) problems.push(problem(use, `this commit is no longer ${recorded.tag} of ${use.action}: the tag now points elsewhere`))
  }
  // A failed run refuses a pin that does not resolve; a green one, or none, never excuses a ref that was never a pin.
  if (policy.runs === 'unresolvable') {
    const run = facts.runs.get(use.workflow)
    const unresolved = commit === undefined || commit.unknown || !commit.exists
    if (run !== undefined) {
      if (run.conclusion === null && unresolved) problems.push(problem(use, 'the workflow has no green run to fall back on, and this pin does not resolve'))
      if (run.conclusion === 'failure' && (unresolved || moved)) problems.push(problem(use, `the workflow's latest run failed and this pin is ${unresolved ? 'unresolved' : 'no longer the recorded release'}: repair the pin before the next run`))
    }
  }
  return problems
}

/** The policy a repository without an `action-pins.json` runs under: every pin verified, no pin recorded. */
export const STRICT_POLICY: PinPolicy = { verify: ['commits'], pins: {}, runs: false }

/**
 * Parse the pin policy file. A file that asks for less than the guard's floor — a policy without commit verification — is
 * refused rather than obeyed, so the guard cannot be switched off by editing a JSON file.
 */
export function parsePolicy(text: string): { policy: PinPolicy } | { error: string } {
  let value: unknown
  try { value = JSON.parse(text) } catch (error) { return { error: `the pin file is not JSON: ${error instanceof Error ? error.message : String(error)}` } }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { error: 'the pin file must be a JSON object' }
  const record = value as Record<string, unknown>
  const verify = record.verify
  if (!Array.isArray(verify) || !verify.includes('commits')) return { error: 'the pin file must keep "commits" in verify: the guard never runs without commit verification' }
  const runs = record.runs ?? false
  if (runs !== false && runs !== 'unresolvable') return { error: 'runs must be "unresolvable" or false' }
  const raw = record.pins ?? {}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { error: 'pins must be an object' }
  const pins: Record<string, RecordedPin> = {}
  for (const [key, entry] of Object.entries(raw)) {
    const at = key.lastIndexOf('@')
    if (at <= 0 || !ACTION.test(key.slice(0, at)) || !FULL_SHA.test(key.slice(at + 1))) return { error: `pins["${key}"] must be keyed <owner>/<repo>@<full SHA>` }
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return { error: `pins["${key}"] must be an object` }
    const { tag, sha } = entry as Record<string, unknown>
    if (typeof tag !== 'string' || !STABLE_TAG.test(tag)) return { error: `pins["${key}"].tag must be a stable vX.Y.Z release tag` }
    if (typeof sha !== 'string' || !FULL_SHA.test(sha) || sha !== key.slice(at + 1)) return { error: `pins["${key}"].sha must be the commit the key pins` }
    pins[key] = { tag, sha }
  }
  return { policy: { verify: ['commits'], pins, runs } }
}
