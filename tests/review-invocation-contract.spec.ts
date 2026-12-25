// The #228 review invocation contract (ops/, operational documentation): its example workflow is documentation, so nothing in
// CI would otherwise check it. These tests hold the example to the action-pin policy the repository's live workflows obey,
// to the GitHub Actions rules the record depends on (`pull_request`, least privilege, no `pull_request_target`), and to the
// documentation links in both directions.
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { checkPin, parsePolicy, scanWorkflow, type ActionFacts, type CommitFacts, type PinPolicy } from '../src/ci/action-pins.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RECORD = 'ops/019-review-invocation-contract.md'
const EXAMPLE = 'ops/examples/019-review-invocation.yml'
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')
const MARKER = '<!-- workflow-example:begin'

/** The record's workflow example: the first yaml fence holding the example marker. */
function fencedExample(): string {
  const lines = read(RECORD).split('\n')
  const start = lines.findIndex((line, index) => line === '```yaml' && lines.slice(index, index + 12).some(candidate => candidate.startsWith(MARKER)))
  expect(start).toBeGreaterThan(-1)
  const end = lines.findIndex((line, index) => index > start && line.includes('```'))
  return lines.slice(start + 1, end).join('\n')
}


it('keeps the record and ops/examples/019-review-invocation.yml byte-identical', () => {
  expect(fencedExample()).toBe(read(EXAMPLE).replace(/\n$/, ''))
})

/**
 * Facts in which every pinned commit exists, every recorded tag still names its commit, and nothing is retracted: what a
 * reader that can reach GitHub would answer for the pins this repository records.
 */
function recordedFacts(policy: PinPolicy): ActionFacts {
  const commits = new Map<string, CommitFacts>()
  const tags = new Map<string, CommitFacts & { tags: readonly string[] }>()
  for (const [pin, recorded] of Object.entries(policy.pins)) {
    const action = pin.slice(0, pin.lastIndexOf('@'))
    const key = `${action}@${recorded.sha}`
    commits.set(key, { exists: true, unknown: false })
    tags.set(key, { exists: true, unknown: false, tags: [recorded.tag] })
  }
  return { commits, tags, retired: new Map(), runs: new Map() }
}

it('pins every action of the example to a full SHA the repository already records', () => {
  const workflow = read(EXAMPLE)
  const parsed = parsePolicy(read('.github/workflows/action-pins.json'))
  if ('error' in parsed) throw new Error(parsed.error)
  const uses = scanWorkflow(EXAMPLE, workflow)
  expect(uses.length).toBeGreaterThan(0)
  for (const use of uses) {
    expect(use.ref, `${use.action} must be a full 40-character lowercase SHA`).toMatch(/^[0-9a-f]{40}$/)
    // The comment after a pin names the release it is; the policy file is where that release is recorded.
    expect(workflow).toContain(`uses: ${use.action}@${use.ref} # v`)
    expect(parsed.policy.pins[`${use.action}@${use.ref}`], `${use.action}@${use.ref} is not recorded in action-pins.json`).toBeDefined()
  }
  // The same policy and the same recorded answers pass the guard for the example as for a live workflow.
  expect(uses.flatMap(use => checkPin(use, parsed.policy, recordedFacts(parsed.policy)))).toEqual([])
})

it('runs on pull_request, never on pull_request_target, and executes no pull-request code with a write credential', () => {
  const workflow = read(EXAMPLE)
  expect(workflow).toMatch(/^on:\n\s+pull_request:\n\s+types: \[opened, synchronize, reopened\]$/m)
  expect(workflow.includes('pull_request_target')).toBe(false)
  expect(workflow).toMatch(/^permissions:\n\s+contents: read$/m)
  for (const scope of ['pull-requests', 'issues', 'actions', 'checks', 'contents: write', 'id-token', 'packages', 'statuses']) {
    expect(workflow.includes(`${scope}: write`)).toBe(false)
  }
  // The reviewed head is the event's SHA, not a branch name, and the token is not persisted into the checkout.
  expect(workflow).toContain('ref: ${{ github.event.pull_request.head.sha }}')
  expect(workflow).toContain('persist-credentials: false')
  expect(workflow).toContain('fetch-depth: 0')
  // Both commits the review names must be present before the engine runs.
  expect(workflow).toContain('git cat-file -e "$BASE_SHA^{commit}"')
  expect(workflow).toContain('git cat-file -e "$HEAD_SHA^{commit}"')
  // Publication (a comment, a check or a status) is not a step of the review job.
  for (const publishing of ['github-script', 'gh pr comment', 'issues.createComment', 'pulls.create', 'checks.write']) expect(workflow.includes(publishing)).toBe(false)
  // The review step holds no GitHub token at all.
  for (const secret of ['GITHUB_TOKEN', 'GH_TOKEN']) expect(workflow.includes(secret)).toBe(false)
})

it('separates review from publication, and leaves publication opt-in in its own workflow run', () => {
  const record = read(RECORD)
  expect(record).toContain('**A. Artifact only**')
  expect(record).toContain('| **Yes — the contract')
  // The publication shape is documented as a separate `workflow_run` run with its own write scope.
  expect(record).toContain('workflow_run:')
  expect(record).toContain('pull-requests: write')
  expect(record).toContain('never the head')
  expect(record).toContain('refused by this contract even when a deployment')
})

it('states the invocation inputs, the output artifact, the verification modes and the fail-closed rules', () => {
  const record = read(RECORD)
  for (const heading of ['## 2. Input contract', '## 3. Output contract', '### 2.5 Verification mode', '## 5. Fail-closed rules', '## 6. GitHub Actions adapter', '## 7. Other adapters without changing the review engine', '## 8. What is implemented, what is design-only, what is blocked'])
    expect(record).toContain(heading)
  for (const field of ['"baseSha"', '"headSha"', '"maxTokens"', '"timeoutMs"', '"delegation"', '"verification"', '"publication"']) expect(record).toContain(field)
  for (const artifact of ['review.run/1', 'review.receipt/1', 'producer.digest', 'result.json', 'findings.digest', 'usage.json', 'verdict.json', 'checks.json']) expect(record).toContain(artifact)
  for (const mode of ['`none`', '`chain`', '`attested`']) expect(record).toContain(mode)
  for (const rule of ['F-1', 'F-5', 'F-7', 'F-8', 'F-10', 'F-11', 'F-14']) expect(record).toContain(`| ${rule} |`)
  // The first CLI slice is implemented; the parts that are not say so, with the blockers named.
  expect(record).toContain('`Partially implemented`')
  for (const issue of ['#227', '#198', '#222', '#216']) expect(record).toContain(issue)
})

it('is linked from the documentation index, the reviewer workflow and the capability page', () => {
  expect(read('docs/README.md')).toContain('[Review invocation contract](../ops/019-review-invocation-contract.md)')
  expect(read('ops/AGENTS.md')).toContain('docs/016-reviewer-workflow.md')
  // docs/016 is an earlier numbered document; the docs ordering rule forbids a numbered link to the newer ops/019.
  // The path mention still records the contract without violating that rule.
  expect(read('docs/016-reviewer-workflow.md')).toContain('ops/019-review-invocation-contract.md')
  expect(read('docs/features/review.md')).toContain('[019 Review invocation contract](../../ops/019-review-invocation-contract.md')
  expect(read('docs/experiments/2026-12-24-review-micro-agent-g-spike.md')).toContain('[019 Review invocation contract](../../ops/019-review-invocation-contract.md)')
  // The example never enters the guard's own directory: it is documentation, not a live workflow.
  // The example is documentation: every `uses:` in it is a pin (checked above), and it is not a live workflow.
  expect(scanWorkflow(EXAMPLE, read(EXAMPLE)).length).toBe(4)
  expect(EXAMPLE.startsWith('ops/')).toBe(true)
})
